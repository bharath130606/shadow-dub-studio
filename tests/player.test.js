import test from "node:test";
import assert from "node:assert/strict";
import { PracticePlayer } from "../js/player.js";
import { DEFAULTS } from "../js/settings.js";
import { cycleCount, practiceRange, recordingOnset, speakingWindow, validRange, voiceTime } from "../js/segments.js";
import { Clock, FakeMedia, settle } from "./media-mock.js";

const range = { start: 0.5, end: 2 };
const take = { range, blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1300, onsetMs: -150, offsetMs: 50 };

function studio(prefs = {}) {
  const video = new FakeMedia();
  const audio = new FakeMedia();
  const clock = new Clock();
  const states = [];
  const errors = [];
  const revoked = [];
  const settings = { ...DEFAULTS, ...prefs };
  const player = new PracticePlayer(video, audio, {
    clock, settings: () => settings, onState: state => states.push(state), onError: error => errors.push(error),
    urls: { createObjectURL: () => "blob:voice", revokeObjectURL: url => revoked.push(url) },
  });
  return { player, video, audio, clock, states, errors, settings, revoked };
}

test("selects a single cue, and pads both ends by the configured amount", () => {
  const cues = [{ start: 1, end: 2.5 }];
  assert.deepEqual(practiceRange({ type: "cues", first: 0, last: 0 }, cues, 20, 0, .25, .5), { start: .75, end: 3 });
});

test("selects a contiguous range and accounts for an overlapping cue ending last", () => {
  const cues = [{ start: 1, end: 4 }, { start: 2, end: 3 }, { start: 8, end: 9 }];
  assert.deepEqual(practiceRange({ type: "cues", first: 0, last: 1 }, cues, 10, 0, 0, 0), { start: 1, end: 4 });
});

test("uses exact manual A/B without subtitle offset or padding and rejects invalid ranges", () => {
  assert.deepEqual(practiceRange({ type: "manual", ...range }, [], 3, 100, 2, 2), range);
  for (const invalid of [{ start: 2, end: 1 }, { start: -1, end: 1 }, { start: 0, end: 121 }, { start: null, end: 1 }]) {
    assert.equal(practiceRange({ type: "manual", ...invalid }, [], 200, 0, 0, 0), null);
  }
  assert.equal(validRange({ start: 0, end: 120 }, 120), true);
  assert.equal(validRange(range, 1.9), false);
});

test("calculates repeat duration at all supported playback speeds and resolves repeat options", () => {
  assert.equal(speakingWindow(range, .5, .5), 4.5);
  assert.equal(speakingWindow(range, .75, 0), 3);
  assert.equal(speakingWindow(range, .85, 0), 1 + 1.5 / .85);
  assert.equal(speakingWindow(range, 1, 2), 4.5);
  assert.equal(cycleCount({ loop: false, repeats: 5 }), 1);
  for (const repeats of [1, 3, 5]) assert.equal(cycleCount({ loop: true, repeats }), repeats);
  assert.equal(cycleCount({ loop: true, repeats: "continuous" }), Infinity);
});

test("loops precisely using media position and honors repetition gaps", async () => {
  const { player, video, clock, states } = studio({ loop: true, repeats: 3, gap: .5, speed: .75 });
  const done = player.practice(range);
  await settle();
  assert.equal(video.plays[0].rate, .75);
  video.at(1.9);
  assert.equal(video.paused, false);
  video.at(2.01);
  await settle();
  assert.equal(states.at(-1).phase, "gap");
  assert.equal(video.paused, true);
  await clock.advance(499);
  assert.equal(video.plays.length, 1);
  await clock.advance(1);
  assert.equal(video.plays.length, 2);
  video.at(2);
  await clock.advance(500);
  assert.equal(video.plays.length, 3);
  video.at(2);
  assert.equal(await done, true);
  assert.deepEqual(video.plays.map(play => play.time), [.5, .5, .5]);
  assert.equal(video.frames.size, 0);
});

test("turning looping off stops an active continuous loop at the segment boundary", async () => {
  const { player, video, settings } = studio({ loop: true, repeats: "continuous" });
  const done = player.practice(range);
  await settle();
  video.at(2);
  await settle();
  assert.equal(video.plays.length, 2);
  settings.loop = false;
  video.at(2);
  assert.equal(await done, true);
  assert.equal(video.plays.length, 2);
});

test("Listen & Repeat holds a pausable speaking turn without opening a microphone", async () => {
  const { player, video, clock, states } = studio({ mode: "repeat", speed: .75, speakingGap: .5 });
  const done = player.practice(range);
  await settle();
  video.at(2);
  await settle();
  assert.equal(states.at(-1).phase, "turn");
  assert.equal(states.at(-1).seconds, 4);
  await clock.advance(1000);
  player.toggle();
  await clock.advance(5000);
  assert.equal(states.at(-1).paused, true);
  player.toggle();
  await clock.advance(2499);
  assert.equal(states.at(-1).phase, "turn");
  await clock.advance(1);
  assert.equal(await done, true);
  assert.equal(video.plays.length, 1);
});

test("cancels gap timers and frame callbacks on rapid selection or mode changes", async () => {
  const { player, video, clock, settings } = studio({ mode: "repeat", loop: true, repeats: "continuous" });
  const obsolete = player.practice(range);
  await settle();
  video.at(2);
  await settle();
  const next = { start: 3, end: 4.5 };
  const intermediate = player.practice(next, () => ({ ...settings, mode: "imitate" }));
  const latest = player.practice(next, () => ({ ...settings, mode: "dub", loop: false }));
  await settle();
  await clock.advance(9000);
  assert.equal(await obsolete, false);
  assert.equal(await intermediate, false);
  assert.equal(video.currentTime, 3);
  video.at(4.5);
  assert.equal(await latest, true);
  assert.equal(video.frames.size, 0);
  assert.equal(clock.timers.size, 0);
});

test("waits for seek completion and ignores a stale seek when replacing a run", async () => {
  const { player, video } = studio();
  video.stallSeek = true;
  const old = player.practice(range);
  await settle();
  assert.equal(video.plays.length, 0);
  const next = player.practice({ start: 4, end: 5 });
  await settle();
  assert.equal(await old, false);
  video.completeSeek();
  await settle();
  assert.deepEqual(video.plays.map(play => play.time), [4]);
  video.at(5);
  assert.equal(await next, true);
});

test("uses the watchdog when video frames stop and completes at the end of the file", async () => {
  const { player, video, clock } = studio();
  const done = player.practice({ start: 8, end: 10 });
  await settle();
  video.time = 10;
  await clock.advance(35);
  assert.equal(await done, true);
  assert.equal(video.paused, true);
  const replay = player.practice({ start: 8, end: 10 });
  await settle();
  video.at(10, { end: true });
  assert.equal(await replay, true);
});

test("mutes all original audio during recording, uses normal speed and measures startup lead-in", async () => {
  const { player, video, clock, settings } = studio({ speed: .5 });
  const capture = {
    startedAt: null, onsetMs: 0,
    async start() {
      await new Promise(resolve => clock.set(resolve, 95));
      this.startedAt = 81;
    },
  };
  const done = player.record(range, { countdown: true, capture });
  await clock.advance(2999);
  assert.equal(video.plays.length, 0);
  await clock.advance(96);
  assert.deepEqual(video.plays.at(-1), { time: .5, muted: true, volume: 0, rate: 1 });
  assert.equal(capture.onsetMs, -3014);
  video.at(2);
  assert.equal(await done, true);
  assert.equal(video.muted, settings.muted);
  assert.equal(video.playbackRate, .5);
});

test("computes voice offsets independently of subtitle corrections and compensates startup lead-in", () => {
  assert.equal(recordingOnset(100, 220), -120);
  assert.equal(recordingOnset(250, 220), 30);
  assert.ok(Math.abs(voiceTime(1, .5, -120, 50) - .57) < 1e-9);
  assert.ok(Math.abs(voiceTime(1, .5, -120, -50) - .67) < 1e-9);
  assert.equal(voiceTime(.5, .5, 0, 200), -.2);
  assert.ok(voiceTime(.5, .5, 0, -200) > 0);
});

test("plays identical boundaries in A → B, with exclusive audio routing and restored settings", async () => {
  const { player, video, audio, clock, states, revoked } = studio({ speed: .85, muted: true, volume: .65 });
  const done = player.compare(range, take, "sequence", .5);
  await settle();
  assert.deepEqual(video.plays[0], { time: .5, muted: false, volume: .65, rate: 1 });
  assert.equal(audio.plays.length, 0);
  video.at(2);
  await settle();
  assert.equal(states.at(-1).phase, "compare-gap");
  await clock.advance(500);
  assert.deepEqual(video.plays[1], { time: .5, muted: true, volume: 0, rate: 1 });
  assert.ok(Math.abs(audio.plays[0].time - .1) < 1e-9);
  assert.equal(audio.paused, false);
  video.at(2);
  assert.equal(await done, true);
  assert.equal(video.paused, true);
  assert.equal(audio.paused, true);
  assert.equal(video.muted, true);
  assert.equal(video.volume, .65);
  assert.equal(video.playbackRate, .85);
  assert.deepEqual(revoked, ["blob:voice"]);
});

test("pauses and realigns the voice on a seek or resume without seeking each frame", async () => {
  const { player, video, audio } = studio();
  const done = player.compare(range, take, "dub", 0);
  await settle();
  video.at(.6);
  video.at(.7);
  video.at(.75);
  assert.equal(audio.seeks.length, 1);
  player.toggle();
  assert.equal(audio.paused, true);
  video.currentTime = 1.2;
  assert.equal(audio.paused, true);
  player.toggle();
  await settle();
  assert.equal(audio.paused, false);
  assert.ok(Math.abs(audio.currentTime - .8) < 1e-9);
  assert.equal(audio.seeks.length, 2);
  video.at(2);
  assert.equal(await done, true);
});

test("lets the scene finish after the voice ends and stops playback when another comparison starts", async () => {
  const { player, video, audio } = studio();
  audio.duration = .3;
  const dub = player.compare(range, take, "dub", 0);
  await settle();
  audio.at(.3, { end: true });
  video.at(1);
  assert.equal(video.paused, false);
  assert.equal(audio.paused, true);
  assert.equal(audio.plays.length, 1);
  const original = player.compare(range, take, "original", 0);
  await settle();
  assert.equal(await dub, false);
  assert.equal(video.muted, false);
  assert.equal(audio.paused, true);
  video.at(2);
  assert.equal(await original, true);
});

test("interrupts recording on a source seek and preserves voice-only playback", async () => {
  const { player, video, audio, errors } = studio();
  const done = player.record(range, { countdown: false, capture: { startedAt: 0, start: async () => {} } });
  await settle();
  video.currentTime = 1.1;
  assert.equal(await done, false);
  assert.match(errors[0], /interrupted/);
  const voice = player.voiceOnly(take);
  await settle();
  assert.equal(video.paused, true);
  assert.equal(audio.paused, false);
  audio.at(1.3, { end: true });
  assert.equal(await voice, true);
});
