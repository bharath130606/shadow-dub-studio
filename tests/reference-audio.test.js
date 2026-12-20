import test from "node:test";
import assert from "node:assert/strict";
import { inspectAudio } from "../js/audio-demux.js";
import { PracticePlayer } from "../js/player.js";
import { normalizeLanguage, ReferenceAudio } from "../js/reference-audio.js";
import { DEFAULTS } from "../js/settings.js";
import { Clock, FakeMedia, settle } from "./media-mock.js";

class TrackList extends EventTarget {
  constructor(...tracks) {
    super();
    tracks.forEach((track, index) => { this[index] = track; });
    this.length = tracks.length;
  }

  add(track) {
    this[this.length++] = track;
    this.dispatchEvent(new Event("addtrack"));
  }

  removeLast() {
    delete this[--this.length];
    this.dispatchEvent(new Event("removetrack"));
  }
}

function sound(name) {
  return Object.assign(new Blob([name], { type: "audio/mp4" }), { name });
}

function studio({ native, tracks = [], complete = true, settings = {}, duration = 4 } = {}) {
  const video = new FakeMedia();
  if (native) video.audioTracks = native;
  const side = new FakeMedia();
  side.canPlayType = () => "probably";
  side.duration = duration;
  const voice = new FakeMedia();
  const clock = new Clock();
  const created = [];
  const revoked = [];
  const urls = {
    createObjectURL: blob => {
      created.push(blob);
      return "blob:test-" + created.length;
    },
    revokeObjectURL: url => revoked.push(url),
  };
  const current = { ...DEFAULTS, ...settings };
  const reference = new ReferenceAudio(video, side, {
    preferences: () => current, inspect: async () => ({ tracks, complete }),
    onChange: () => {}, onLanguage: language => { current.preferredAudioLanguage = language; },
    probe: () => new FakeMedia(), clock, urls,
  });
  const states = [];
  const errors = [];
  const player = new PracticePlayer(video, voice, {
    settings: () => current, reference, clock, urls,
    onState: state => states.push(state), onError: error => errors.push(error),
  });
  return { video, side, voice, reference, player, clock, created, revoked, current, states, errors };
}

const track = (id, language, enabled = false, label = "") => ({ id: String(id), language, label, enabled });
const capture = () => ({ startedAt: 0, onsetMs: 0, start: async () => {} });
const take = { blob: sound("voice"), onsetMs: -120, durationMs: 4300, offsetMs: 50 };
const range = { start: 1, end: 3 };

test("normalizes English aliases and uses an honest label for unknown audio", async () => {
  for (const language of ["en", "eng", "EN-us", "English"]) assert.equal(normalizeLanguage(language), "en");
  for (const language of ["und", "unknown", "", "Track 3"]) assert.equal(normalizeLanguage(language), "");
  const { reference } = studio({ native: new TrackList(track(1, "und", true), track(2, "", false, "Dub")) });
  await reference.open({});
  assert.deepEqual(reference.options.map(option => [option.label, option.language]), [["Audio Track 1", ""], ["Dub", ""]]);
});

test("reports one detectable track without manufacturing selectable languages", async () => {
  const { reference } = studio({ tracks: [{ id: "1", language: "", codec: "AAC" }] });
  await reference.open({});
  assert.equal(reference.options.length, 1);
  assert.equal(reference.options[0].label, "Audio Track 1");
  assert.match(reference.status(), /Only one detectable/);
});

test("prefers an English main track added after metadata, handles list removal, and preserves transport", async () => {
  const japanese = track(2, "jpn", true);
  const commentary = track(3, "en", false, "Commentary");
  const english = track(4, "eng");
  const list = new TrackList(japanese);
  const { video, reference } = studio({ native: list });
  video.currentTime = 3;
  video.playbackRate = .85;
  video.volume = .32;
  await video.play();
  await reference.open({});
  list.add(commentary);
  list.add(english);
  assert.deepEqual([japanese, commentary, english].map(item => item.enabled), [false, false, true]);
  assert.equal(reference.options.find(option => option.native === commentary).label, "English — Commentary");
  assert.match(reference.message, /English audio selected/);
  assert.match(reference.status(), /3 audio tracks detected/);
  assert.deepEqual([video.currentTime, video.playbackRate, video.volume, video.paused], [3, .85, .32, false]);
  await reference.select(reference.options[0].key);
  assert.deepEqual([japanese, commentary, english].map(item => item.enabled), [true, false, false]);
  list.removeLast();
  assert.equal(reference.options.length, 2);
  reference.reset();
  list.add(english);
  assert.equal(reference.options.length, 0);
});

test("disabling automatic preference leaves the enabled track unchanged", async () => {
  const japanese = track(2, "ja", true);
  const english = track(3, "en");
  const { reference, current } = studio({ native: new TrackList(japanese, english), settings: { autoAudioLanguage: false } });
  await reference.open({});
  assert.equal(japanese.enabled, true);
  await reference.select(reference.options[1].key);
  assert.equal(japanese.enabled, false);
  await reference.select(reference.options[0].key);
  assert.equal(current.preferredAudioLanguage, "ja");
});

test("discovers locally hidden tracks without the native API and rejects unsupported alternatives", async () => {
  const english = sound("english AAC");
  const { reference, video, side, revoked } = studio({
    tracks: [
      { id: "2", language: "ja", codec: "DTS" },
      { id: "3", language: "en-US", codec: "AAC", mime: "audio/mp4", extract: async () => ({ blob: english, offsetMs: 80 }) },
    ],
  });
  await reference.open({});
  await settle();
  assert.equal(reference.info().referenceType, "extracted");
  assert.match(reference.message, /English audio selected/);
  assert.equal(video.muted, true);
  assert.equal(await reference.select(reference.options[0].key), false);
  assert.match(reference.message, /Unsupported embedded audio codec.*DTS/);
  assert.equal(reference.info().referenceLanguage, "en");
  await video.play();
  video.currentTime = 1;
  assert.equal(side.paused, false);
  assert.ok(Math.abs(side.currentTime - .92) < 1e-9);
  await reference.select("");
  assert.equal(video.muted, false);
  assert.equal(side.paused, true);
  assert.deepEqual(revoked, ["blob:test-1"]);
});

test("reports missing browser exposure separately from a known single track", async () => {
  const { reference } = studio({ complete: false });
  await reference.open({});
  assert.match(reference.status(), /browser does not expose additional tracks/);
  assert.doesNotMatch(reference.status(), /Only one/);
  const unknown = new Blob(["unrecognized"]);
  assert.deepEqual(await inspectAudio(unknown), { tracks: [], complete: false });
});

test("synchronizes external audio on play, pause, speed change, seeks and replay with signed offsets", async () => {
  const { reference, video, side, clock, player, current } = studio();
  await reference.open({});
  await reference.useExternal(sound("English.wav"));
  assert.equal(reference.info().label, "English.wav");
  reference.setOffset(500);
  await video.play();
  assert.equal(side.paused, true);
  video.at(.8);
  assert.ok(Math.abs(side.currentTime - .3) < 1e-9);
  assert.equal(side.paused, false);
  video.pause();
  assert.equal(side.paused, true);
  video.currentTime = 2;
  assert.equal(side.paused, true);
  current.speed = .75;
  player.applySettings();
  await video.play();
  await settle();
  assert.equal(side.playbackRate, .75);
  assert.equal(side.currentTime, 1.5);
  reference.setOffset(-250);
  assert.equal(side.currentTime, 2.25);
  const seeks = side.seeks.length;
  video.at(2.04);
  await clock.advance(110);
  assert.equal(side.seeks.length, seeks);
  video.at(5);
  assert.equal(side.paused, true);
  video.at(10, { end: true });
  video.currentTime = 0;
  await video.play();
  assert.equal(side.currentTime, .25);
  assert.equal(side.paused, false);
  assert.equal(video.muted, true);
});

test("loops the selected scene with external audio, updates volume and cleans up replaced sources", async () => {
  const { reference, side, video, player, clock, current, revoked } = studio({
    settings: { loop: true, repeats: 3, gap: .5 },
  });
  await reference.open({});
  await reference.useExternal(sound("first.wav"));
  const playing = player.practice(range);
  await settle();
  assert.equal(side.currentTime, 1);
  assert.equal(video.muted, true);
  current.volume = .32;
  player.applySettings();
  assert.equal(side.volume, .32);
  video.at(3);
  await settle();
  assert.equal(side.paused, true);
  await clock.advance(500);
  assert.equal(side.currentTime, 1);
  assert.equal(side.paused, false);
  player.stop();
  assert.equal(await playing, false);
  await reference.useExternal(sound("replacement.wav"));
  assert.deepEqual(revoked, ["blob:test-1"]);
  await reference.returnToEmbedded();
  assert.deepEqual(revoked, ["blob:test-1", "blob:test-2"]);
  assert.equal(reference.info().referenceType, "embedded");
  assert.equal(video.muted, false);
  assert.equal(side.paused, true);
  await reference.useExternal();
  reference.reset();
  assert.deepEqual(revoked, ["blob:test-1", "blob:test-2", "blob:test-3"]);
});

test("cancels a late extracted track when a new video replaces the source", async () => {
  let resolve;
  const { reference, video, created } = studio({
    tracks: [
      { id: "2", language: "jpn", codec: "DTS" },
      { id: "3", language: "eng", codec: "AAC", mime: "audio/mp4", extract: () => new Promise(done => { resolve = done; }) },
    ],
  });
  await reference.open({});
  assert.equal(reference.busy, true);
  reference.reset();
  resolve({ blob: sound("old AAC"), offsetMs: 0 });
  await settle();
  assert.equal(video.muted, false);
  assert.equal(reference.options.length, 0);
  assert.deepEqual(created, []);
});

test("Record Along retains the original or external soundtrack and Record Dub silences either", async () => {
  for (const external of [false, true]) {
    const { reference, video, side, player, current } = studio({ settings: { speed: .85 } });
    await reference.open({});
    if (external) await reference.useExternal(sound("English.wav"));
    const voiceCapture = capture();
    const recording = player.record(range, { capture: voiceCapture, mode: "along" });
    await settle();
    assert.equal(video.playbackRate, .85);
    assert.equal(video.muted, external);
    assert.equal(side.paused, !external);
    video.at(3);
    assert.equal(await recording, true);
    assert.deepEqual(voiceCapture.range, range);
    assert.equal(voiceCapture.rate, .85);
    const dub = player.record(range, { capture: capture() });
    await settle();
    assert.equal(video.muted, true);
    assert.equal(side.paused, true);
    assert.equal(video.playbackRate, 1);
    video.at(3);
    assert.equal(await dub, true);
    assert.equal(video.playbackRate, current.speed);
  }
});

test("free recording continues from the current position and can stop manually or on video completion", async () => {
  const { player, video } = studio();
  video.currentTime = 2.5;
  await video.play();
  const start = capture();
  const recording = player.record(null, { capture: start, mode: "along", free: true });
  await settle();
  assert.equal(video.plays.length, 1);
  assert.deepEqual(video.seeks, [2.5]);
  video.at(3.4);
  assert.equal(player.finishRecording(), true);
  assert.equal(await recording, true);
  assert.deepEqual(start.range, { start: 2.5, end: 3.4 });
  const end = capture();
  const ending = player.record(null, { capture: end, mode: "along", free: true });
  await settle();
  video.at(10, { end: true });
  assert.equal(await ending, true);
  assert.deepEqual(end.range, { start: 3.4, end: 10 });
});

test("free recording finalizes valid boundaries before a pause, seek or rate interruption", async () => {
  const interrupts = {
    "video paused": video => video.pause(),
    "video seeked": video => { video.currentTime = 8; },
    "speed changed": video => { video.playbackRate = .5; video.dispatchEvent(new Event("ratechange")); },
  };
  for (const [reason, interrupt] of Object.entries(interrupts)) {
    const { player, video } = studio();
    video.currentTime = 2;
    const recording = capture();
    const done = player.record(null, { capture: recording, mode: "along", free: true });
    await settle();
    video.at(2.7);
    interrupt(video);
    assert.equal(await done, true);
    assert.deepEqual(recording.range, { start: 2, end: 2.7 });
    assert.equal(recording.stopReason, reason);
  }
});

test("review isolates sources and compares at the captured speed with independent timing", async () => {
  const { player, video, voice, reference, side, clock, states } = studio({ settings: { speed: 1 } });
  await reference.open({});
  await reference.useExternal(sound("English.wav"));
  reference.setOffset(200);
  const saved = { ...take, rate: .75 };
  const compared = player.compare(range, saved, "sequence", .5);
  await settle();
  assert.equal(video.playbackRate, .75);
  assert.equal(side.currentTime, .8);
  assert.equal(voice.paused, true);
  video.at(3);
  await settle();
  assert.equal(states.at(-1).phase, "compare-gap");
  assert.equal(side.paused, true);
  await clock.advance(500);
  assert.equal(states.at(-1).phase, "dub");
  assert.equal(video.muted, true);
  assert.equal(side.paused, true);
  assert.equal(voice.playbackRate, 1);
  video.currentTime = 1.375;
  assert.ok(Math.abs(voice.currentTime - .57) < 1e-9);
  video.at(3);
  assert.equal(await compared, true);
  const voiceOnly = player.voiceOnly(saved);
  await settle();
  assert.equal(video.paused, true);
  assert.equal(side.paused, true);
  assert.equal(voice.paused, false);
  voice.at(2, { end: true });
  assert.equal(await voiceOnly, true);
});

test("distinguishes same-language tracks by channel metadata and disables competing native tracks", async () => {
  const stereo = track(1, "eng", true);
  const surround = track(2, "en", true);
  const { reference } = studio({
    native: new TrackList(stereo, surround),
    tracks: [
      { id: "1", language: "en", channels: 2 },
      { id: "2", language: "en", channels: 6 },
    ],
  });
  await reference.open({});
  assert.deepEqual(reference.options.map(option => option.label), ["English — Stereo", "English — 6 channels"]);
  assert.equal(stereo.enabled, true);
  assert.equal(surround.enabled, false);
  await reference.select(reference.options[1].key);
  assert.equal(stereo.enabled, false);
  assert.equal(surround.enabled, true);
});

test("a failed automatic extraction stays on ordinary playback until the user retries", async () => {
  let attempts = 0;
  const { reference, video } = studio({
    tracks: [
      { id: "1", language: "ja", codec: "AAC" },
      { id: "2", language: "en", codec: "AAC", mime: "audio/mp4", extract: async () => {
        attempts += 1;
        throw new Error("Unsafe timestamps");
      } },
    ],
  });
  await reference.open({});
  await settle();
  assert.equal(attempts, 1);
  assert.match(reference.message, /could not be extracted or played safely/);
  video.dispatchEvent(new Event("canplay"));
  await settle();
  assert.equal(attempts, 1);
  assert.equal(video.muted, false);
  assert.equal(await reference.select(reference.options[1].key), false);
  assert.equal(attempts, 2);
});
