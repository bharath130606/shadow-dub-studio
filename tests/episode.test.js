import test from "node:test";
import assert from "node:assert/strict";
import { PracticePlayer } from "../js/player.js";
import { VoiceCapture } from "../js/recording.js";
import { DEFAULTS } from "../js/settings.js";
import { CueTimeline, cueWindow } from "../js/subtitles.js";
import { mappedTime } from "../js/sync-map.js";
import { Clock, FakeMedia, fakeStream, settle } from "./media-mock.js";

test("context stays full at boundaries, follows overlaps and skips highlights in silence", () => {
  const cues = Array.from({ length: 14 }, (_, index) => ({
    index, start: index * 2, end: index * 2 + (index === 5 ? 3 : 1),
  }));
  const timeline = new CueTimeline(cues);
  for (const count of [5, 6, 7, 8]) {
    assert.deepEqual(cueWindow(timeline, 0, 0, count).visible, cues.slice(0, count));
    assert.deepEqual(cueWindow(timeline, 40, 0, count).visible, cues.slice(-count));
    const middle = cueWindow(timeline, 12.5, 0, count);
    assert.deepEqual(middle.active, cues.slice(5, 7));
    assert.equal(middle.visible[Math.floor(count / 2)].index, 6);
    assert.equal(middle.visible.length, count);
  }
  const gap = cueWindow(timeline, 13.4, 0, 7);
  assert.deepEqual(gap.active, []);
  assert.equal(gap.focus, 7);
  assert.deepEqual(cueWindow(timeline, 13.4, 800, 7).active, cues.slice(5, 7));
  assert.deepEqual(cueWindow(timeline, 13.4, -700, 7).active, [cues[7]]);
});

class ChunkRecorder extends EventTarget {
  state = "inactive";
  mimeType = "audio/webm";
  start(interval) {
    assert.equal(interval, 2000);
    this.state = "recording";
    this.dispatchEvent(new Event("start"));
  }
  emit(bytes) {
    const data = new Blob([bytes], { type: this.mimeType });
    this.dispatchEvent(Object.assign(new Event("dataavailable"), { data }));
  }
  pause() { this.state = "paused"; queueMicrotask(() => this.dispatchEvent(new Event("pause"))); }
  resume() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.emit("tail");
    this.dispatchEvent(new Event("stop"));
  }
}

for (const minutes of [30, 90]) {
  test(minutes + " minute take preserves ordered chunks, rate changes, pauses and late seeks", async () => {
    const clock = new Clock();
    const video = new FakeMedia();
    const audio = new FakeMedia();
    video.duration = 8000;
    video.currentTime = 600;
    audio.duration = minutes * 60;
    const player = new PracticePlayer(video, audio, {
      clock, settings: () => ({ ...DEFAULTS, speed: .75 }), onState() {}, onError: assert.fail,
    });
    const journal = [];
    const capture = new VoiceCapture(fakeStream(), {
      clock, Recorder: ChunkRecorder,
      onChunk(blob, index) { assert.equal(index, journal.length); journal.push(blob); },
    });
    const recording = player.record(null, { capture, free: true, mode: "along" });
    await settle();
    const chunks = minutes * 30;
    for (let i = 0; i < chunks; i++) {
      // Drive the frame callback directly every two seconds of virtual time.
      clock.time += 2000;
      video.at(video.currentTime + 2 * video.playbackRate);
      capture.recorder.emit(i ? i + "," : "header,");
      if (i === 19) {
        assert.equal(video.currentTime, 630);
        video.playbackRate = 1;
        video.dispatchEvent(new Event("ratechange"));
      }
      if (i === 29 || i === 99) {
        if (i === 29) video.pause();
        else video.dispatchEvent(new Event("waiting"));
        assert.equal(capture.recorder.state, "paused");
        clock.time += 17000;
        await video.play();
        assert.equal(capture.elapsed(), (i + 1) * 2000);
      }
    }
    assert.ok(player.finishRecording());
    assert.ok(await recording);
    const take = { ...await capture.finish(), timeline: capture.timeline, offsetMs: 0, rate: .75, recordingRange: "free" };
    assert.equal(take.durationMs, minutes * 60000);
    assert.equal(capture.range.end, 600 + minutes * 60 - 10);
    assert.equal(journal.length, chunks + 1);
    assert.equal(await take.blob.text(), "header," + Array.from({ length: chunks - 1 }, (_, i) => i + 1).join(",") + ",tail");
    assert.equal(mappedTime(take, 650), 60);
    const review = player.compare(capture.range, take, "dub", 0);
    await settle();
    assert.equal(video.playbackRate, .75);
    assert.equal(audio.playbackRate, 1);
    video.currentTime = capture.range.end - 16;
    assert.equal(video.playbackRate, 1);
    assert.equal(audio.currentTime, minutes * 60 - 16);
    video.currentTime = 615;
    assert.equal(video.playbackRate, .75);
    assert.equal(audio.currentTime, 20);
    video.at(capture.range.end);
    assert.ok(await review);
    assert.ok(video.paused && audio.paused);
  });
}
