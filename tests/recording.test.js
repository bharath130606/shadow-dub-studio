import test from "node:test";
import assert from "node:assert/strict";
import { audioExtension, Microphone, recordingFilename, recordingType, VoiceCapture } from "../js/recording.js";
import { Clock, fakeStream, settle } from "./media-mock.js";

const opus = "audio/webm;codecs=opus";

function recorderClass({ chunks = ["body", "tail"], type = opus, broken = false } = {}) {
  return class Recorder extends EventTarget {
    static isTypeSupported(mimeType) { return mimeType === opus; }
    constructor(stream, options) {
      super();
      this.mimeType = options?.mimeType ?? type;
      this.state = "inactive";
      this.stream = stream;
    }

    start() {
      if (broken) throw new DOMException("Failed to open", "NotReadableError");
      this.state = "recording";
      queueMicrotask(() => {
        if (this.state === "recording") this.dispatchEvent(new Event("start"));
      });
    }

    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        for (const chunk of chunks) {
          const event = new Event("dataavailable");
          event.data = new Blob([chunk], { type });
          this.dispatchEvent(event);
        }
        this.dispatchEvent(new Event("stop"));
      });
    }
  };
}

const controller = () => new AbortController();
const environment = getUserMedia => ({ isSecureContext: true, navigator: { mediaDevices: { getUserMedia } } });

test("prefers WebM Opus, then Ogg Opus, then MP4, with a browser default fallback", () => {
  assert.equal(recordingType(recorderClass()), opus);
  assert.equal(recordingType({ isTypeSupported: value => value.startsWith("audio/ogg") }), "audio/ogg;codecs=opus");
  assert.equal(recordingType({ isTypeSupported: value => value.startsWith("audio/mp4") }), "audio/mp4");
  assert.equal(recordingType({ isTypeSupported: () => false }), "");
  assert.equal(recordingType({}), "");
});

test("maps actual output containers to filenames and sanitizes a user label", () => {
  assert.equal(recordingFilename("Scene: / take", opus), "Scene- - take.webm");
  assert.equal(recordingFilename("Scene", "audio/ogg;codecs=opus"), "Scene.ogg");
  assert.equal(recordingFilename("Scene", "audio/mp4"), "Scene.m4a");
  assert.equal(audioExtension("text/plain"), null);
  assert.equal(audioExtension('audio/webm;x=<script>'), null);
});

test("reports secure context and unavailable microphone APIs without requesting access", async () => {
  let requested = 0;
  const insecure = environment(async () => { requested += 1; });
  insecure.isSecureContext = false;
  await assert.rejects(new Microphone(insecure).acquire(controller().signal), /HTTPS or on localhost/);
  await assert.rejects(new Microphone({ isSecureContext: true }).acquire(controller().signal), /does not provide/);
  assert.equal(requested, 0);
});

test("handles denied, missing and busy input with distinct recovery messages", async () => {
  for (const [name, message] of [
    ["NotAllowedError", /denied or dismissed/], ["NotFoundError", /No microphone/], ["NotReadableError", /busy or unavailable/],
  ]) {
    const mic = new Microphone(environment(async constraints => {
      assert.deepEqual(constraints, { audio: true, video: false });
      throw new DOMException("Device failure", name);
    }));
    await assert.rejects(mic.acquire(controller().signal), message);
  }
});

test("requests one audio-only stream and stops the track when the test closes", async () => {
  const stream = fakeStream();
  let calls = 0;
  const input = new Microphone(environment(async constraints => {
    calls += 1;
    assert.deepEqual(constraints, { audio: true, video: false });
    return stream;
  }));
  const session = await input.acquire(controller().signal);
  await assert.rejects(input.acquire(controller().signal), /already in use/);
  session.close();
  session.close();
  assert.equal(calls, 1);
  assert.equal(stream.track.readyState, "ended");
  assert.equal(stream.track.stops, 1);
});

test("stops a late permission grant after cancellation and prevents overlapping prompts", async () => {
  let grant;
  const input = new Microphone(environment(() => new Promise(resolve => { grant = resolve; })));
  const abort = controller();
  const pending = input.acquire(abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(input.acquire(controller().signal), /permission request is still open/);
  const stream = fakeStream();
  grant(stream);
  await settle();
  assert.equal(stream.track.readyState, "ended");
  assert.equal(input.pending, null);
});

test("closes tracks and signals device disconnection", async () => {
  const stream = fakeStream();
  const messages = [];
  const input = new Microphone(environment(async () => stream));
  await input.acquire(controller().signal, { interrupted: message => messages.push(message) });
  stream.track.dispatchEvent(new Event("ended"));
  assert.equal(input.session, null);
  assert.equal(stream.track.stops, 1);
  assert.match(messages[0], /disconnected/);
});

test("starts once, includes final data chunks, and reports the actual recorded MIME type", async () => {
  const clock = new Clock();
  const capture = new VoiceCapture(fakeStream(), { Recorder: recorderClass({ type: "audio/ogg" }), clock });
  await capture.start(controller().signal);
  await assert.rejects(capture.start(controller().signal), /already in use/);
  await clock.advance(640);
  const firstFinish = capture.finish();
  assert.equal(capture.finish(), firstFinish);
  const recorded = await firstFinish;
  assert.equal(recorded.mimeType, "audio/ogg");
  assert.equal(await recorded.blob.text(), "bodytail");
  assert.equal(recorded.durationMs, 640);
});

test("rejects empty recordings and recovers after recorder startup failure", async () => {
  const clock = new Clock();
  const empty = new VoiceCapture(fakeStream(), { Recorder: recorderClass({ chunks: [] }), clock });
  await empty.start(controller().signal);
  await assert.rejects(empty.finish(), /no usable audio/);
  const broken = new VoiceCapture(fakeStream(), { Recorder: recorderClass({ broken: true }), clock });
  await assert.rejects(broken.start(controller().signal), /could not start/);
  const next = new VoiceCapture(fakeStream(), { Recorder: recorderClass(), clock });
  await next.start(controller().signal);
  assert.equal((await next.finish()).blob.size, 8);
});

test("cancels interrupted retakes without replacing a previously completed recording", async () => {
  const clock = new Clock();
  const first = new VoiceCapture(fakeStream(), { Recorder: recorderClass(), clock });
  await first.start(controller().signal);
  let accepted = await first.finish();
  const interruptions = [];
  const retake = new VoiceCapture(fakeStream(), { Recorder: recorderClass({ chunks: ["different"] }),
    clock, onInterrupt: message => interruptions.push(message) });
  await retake.start(controller().signal);
  retake.recorder.dispatchEvent(new Event("pause"));
  await assert.rejects(async () => { accepted = await retake.finish(); }, /suspended/);
  assert.equal(await accepted.blob.text(), "bodytail");
  assert.match(interruptions[0], /suspended/);
  const validRetake = new VoiceCapture(fakeStream(), { Recorder: recorderClass({ chunks: ["different"] }), clock });
  await validRetake.start(controller().signal);
  accepted = await validRetake.finish();
  assert.equal(await accepted.blob.text(), "different");
});

test("selects a granted microphone with supported processing and isolates its audio track", async () => {
  const raw = fakeStream();
  const camera = fakeStream().track;
  raw.getTracks = () => [raw.track, camera];
  raw.track.getSettings = () => ({ deviceId: "headset" });
  let requested;
  let permission = "prompt";
  const env = environment(async constraints => { requested = constraints; return raw; });
  env.navigator.mediaDevices.getSupportedConstraints = () => ({ echoCancellation: true, autoGainControl: true });
  env.navigator.mediaDevices.enumerateDevices = async () => [
    { kind: "audioinput", deviceId: "laptop", label: "Laptop" },
    { kind: "audioinput", deviceId: "headset", label: "Headset" },
    { kind: "videoinput", deviceId: "camera", label: "Camera" },
  ];
  env.navigator.permissions = { query: async () => ({ state: permission }) };
  env.MediaStream = class {
    constructor(tracks) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
  };
  const mic = new Microphone(env);
  assert.deepEqual(await mic.devices(), []);
  permission = "granted";
  assert.deepEqual((await mic.devices()).map(item => item.deviceId), ["laptop", "headset"]);
  const session = await mic.acquire(controller().signal, { deviceId: "headset" });
  assert.deepEqual(requested, {
    audio: { echoCancellation: true, autoGainControl: true, deviceId: { exact: "headset" } }, video: false,
  });
  assert.equal(camera.readyState, "ended");
  const recording = new VoiceCapture(session.stream, { Recorder: recorderClass() });
  assert.deepEqual(recording.recorder.stream.getTracks(), [raw.track]);
  session.close();
  assert.equal(raw.track.readyState, "ended");
});

test("a microphone that resolves to a different device is closed instead of silently changing inputs", async () => {
  const raw = fakeStream();
  raw.track.getSettings = () => ({ deviceId: "laptop" });
  const mic = new Microphone(environment(async () => raw));
  await assert.rejects(mic.acquire(controller().signal, { deviceId: "headset" }), /selected microphone/);
  assert.equal(raw.track.readyState, "ended");
});
