import { abortable, browserClock, cancelled } from "./media-utils.js";

const formats = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"];
const extensions = {
  "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a",
  "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/wav": "wav",
  "audio/wave": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3",
  "audio/aac": "aac", "audio/flac": "flac",
};

export function recordingType(Recorder) {
  return formats.find(type => Recorder.isTypeSupported?.(type)) ?? "";
}

export function audioExtension(type) {
  if (typeof type !== "string" || !/^audio\/[a-z0-9.-]+(?:\s*;[a-z0-9 .,"=+_-]+)*$/i.test(type)) return null;
  const base = type.split(";")[0].trim().toLowerCase();
  return Object.hasOwn(extensions, base) ? extensions[base] : null;
}

export function recordingFilename(label, mimeType) {
  const safe = label.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").trim().replace(/[. ]+$/, "").slice(0, 85);
  const extension = audioExtension(mimeType);
  return `${safe || "Shadow Dub take"}${extension ? `.${extension}` : ""}`;
}

export function microphoneError(error) {
  switch (error.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "Microphone permission was denied or dismissed. Allow the microphone in your browser’s site settings and try again.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "No microphone was found. Connect a microphone and try again.";
    case "NotReadableError":
    case "TrackStartError":
      return "The microphone is busy or unavailable. Close other recording apps, check your device settings, and try again.";
    case "OverconstrainedError":
      return "The microphone could not supply audio. Select another input in your browser or device settings.";
    default:
      return "The browser could not open the microphone. Check your input device and browser permissions.";
  }
}

export class Microphone {
  constructor(environment = globalThis) {
    this.environment = environment;
    this.pending = null;
    this.session = null;
  }

  async devices() {
    const { mediaDevices, permissions } = this.environment.navigator ?? {};
    if (!mediaDevices?.enumerateDevices) return [];
    try {
      let state;
      try { state = (await permissions?.query({ name: "microphone" }))?.state; } catch { /* Safari may omit this permission. */ }
      if (!this.session && (state ? state !== "granted" : !this.granted)) return [];
      return (await mediaDevices.enumerateDevices()).filter(device => device.kind === "audioinput" &&
        device.deviceId && !["default", "communications"].includes(device.deviceId));
    } catch {
      return [];
    }
  }

  async acquire(signal, { level, interrupted, deviceId } = {}) {
    const environment = this.environment;
    if (signal.aborted) throw cancelled();
    if (!environment.isSecureContext) throw new Error("Open the studio over HTTPS or on localhost to use a microphone.");
    if (!environment.navigator?.mediaDevices?.getUserMedia) throw new Error("This browser does not provide microphone access.");
    if (this.pending) throw new Error("A microphone permission request is still open. Respond in your browser and try again.");
    if (this.session) throw new Error("The microphone is already in use by the studio.");
    const mediaDevices = environment.navigator.mediaDevices;
    let stream;
    try {
      const supported = mediaDevices.getSupportedConstraints?.() ?? {};
      const options = {};
      for (const key of ["echoCancellation", "noiseSuppression", "autoGainControl"]) {
        if (supported[key]) options[key] = true;
      }
      if (deviceId) options.deviceId = { exact: deviceId };
      const request = mediaDevices.getUserMedia({ audio: Object.keys(options).length ? options : true, video: false });
      this.pending = request;
      request.then(lateStream => {
        if (signal.aborted) for (const track of lateStream.getTracks()) track.stop();
      }, () => {}).finally(() => { if (this.pending === request) this.pending = null; });
      stream = await abortable(request, signal);
    } catch (error) {
      if (signal.aborted) throw cancelled();
      throw new Error(microphoneError(error));
    }
    if (signal.aborted) {
      for (const track of stream.getTracks()) track.stop();
      throw cancelled();
    }
    const tracks = stream.getTracks();
    const inputs = stream.getAudioTracks().filter(track => track.readyState === "live");
    const selected = inputs.find(track => !deviceId || !track.getSettings?.().deviceId || track.getSettings().deviceId === deviceId);
    if (!selected) {
      for (const track of tracks) track.stop();
      throw new Error("The selected microphone did not provide a live audio track. Reconnect it or select another input.");
    }
    const otherTracks = tracks.filter(track => track !== selected);
    for (const track of otherTracks) track.stop();
    if (otherTracks.length && typeof environment.MediaStream !== "function") {
      selected.stop();
      throw new Error("The browser could not isolate the microphone input.");
    }
    let input;
    try {
      input = typeof environment.MediaStream === "function" ? new environment.MediaStream([selected]) : stream;
    } catch {
      selected.stop();
      throw new Error("The browser could not isolate the microphone input.");
    }
    this.granted = true;
    let context;
    let timer;
    let closed = false;
    const onEnded = () => {
      close();
      interrupted?.("The microphone disconnected. Reconnect it and try again.");
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      signal.removeEventListener("abort", close);
      selected.removeEventListener("ended", onEnded);
      selected.stop();
      if (context && context.state !== "closed") context.close().catch(() => {});
      level?.(0);
      this.session = null;
    };
    this.session = { stream: input, close };
    signal.addEventListener("abort", close, { once: true });
    selected.addEventListener("ended", onEnded);
    const AudioContext = environment.AudioContext ?? environment.webkitAudioContext;
    if (level && AudioContext) {
      try {
        context = new AudioContext();
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        context.createMediaStreamSource(input).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        context.resume().catch(() => {});
        timer = setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          for (const sample of samples) sum += sample * sample;
          level(Math.min(1, Math.sqrt(sum / samples.length) * 4));
        }, 80);
      } catch {
        level(0);
      }
    }
    return this.session;
  }
}

export class VoiceCapture {
  constructor(stream, { Recorder = globalThis.MediaRecorder, clock = browserClock, onChunk, onInterrupt = () => {} } = {}) {
    if (typeof Recorder !== "function") throw new Error("This browser does not support recording microphone audio.");
    const type = recordingType(Recorder);
    try {
      const options = { audioBitsPerSecond: 64000 };
      if (type) options.mimeType = type;
      this.recorder = new Recorder(stream, options);
    } catch {
      try {
        this.recorder = new Recorder(stream);
      } catch {
        throw new Error("The browser could not create an audio recorder. Try a different browser.");
      }
    }
    Object.assign(this, { clock, onInterrupt, onChunk });
    this.pausedAt = null;
    this.pausedMs = 0;
    this.expectedPauses = 0;
    this.startedAt = null;
    this.onsetMs = 0;
    this.state = "idle";
    this.chunks = [];
    this.final = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.final.catch(() => {});
    this.listeners = {
      start: event => this.started(event),
      dataavailable: event => {
        if (!event.data?.size) return;
        // Keep immutable compressed Blob handles for final assembly, including
        // any tail that the browser could not commit after quota exhaustion.
        this.chunks.push(event.data);
        this.onChunk?.(event.data, this.chunks.length - 1);
      },
      stop: () => this.stopped(),
      error: () => this.fail(new Error("The audio recorder stopped unexpectedly."), true),
      pause: () => {
        if (this.expectedPauses) this.expectedPauses--;
        else this.fail(new Error("The browser suspended microphone recording."), true);
      },
    };
    for (const [name, listener] of Object.entries(this.listeners)) this.recorder.addEventListener(name, listener);
  }

  start(signal) {
    if (this.state !== "idle") return Promise.reject(new Error("The recorder is already in use."));
    if (signal.aborted) return Promise.reject(cancelled());
    this.state = "starting";
    this.requestedAt = this.clock.now();
    const started = new Promise((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    this.timer = this.clock.set(() => this.fail(new Error("The audio recorder did not start.")), 4000);
    try {
      this.recorder.start(2000);
    } catch {
      this.fail(new Error("The audio recorder could not start. Check the microphone and try again."));
    }
    return abortable(started, signal);
  }

  started(event) {
    if (this.state !== "starting") return;
    this.clock.clear(this.timer);
    const now = this.clock.now();
    this.startedAt = event.timeStamp >= this.requestedAt && event.timeStamp <= now ? event.timeStamp : now;
    this.state = "recording";
    this.resolveStart();
  }

  get canPause() {
    return typeof this.recorder.pause === "function" && typeof this.recorder.resume === "function";
  }

  elapsed() {
    if (this.startedAt === null) return 0;
    return Math.max(0, (this.pausedAt ?? this.endedAt ?? this.clock.now()) - this.startedAt - this.pausedMs);
  }

  pause() {
    if (this.pausedAt !== null) return;
    this.recorder.pause();
    this.expectedPauses++;
    this.pausedAt = this.clock.now();
  }

  resume() {
    if (this.pausedAt === null) return;
    this.recorder.resume();
    this.pausedMs += this.clock.now() - this.pausedAt;
    this.pausedAt = null;
  }

  finish() {
    if (this.state === "finishing" || this.state === "done") return this.final;
    if (this.state !== "recording") return Promise.reject(new Error("The microphone did not have time to record audio."));
    this.state = "finishing";
    this.endedAt = this.clock.now();
    this.timer = this.clock.set(() => this.fail(new Error("The recorder did not finish saving its audio.")), 5000);
    try {
      this.recorder.stop();
    } catch {
      this.fail(new Error("The audio recorder could not finish."));
    }
    return this.final;
  }

  stopped() {
    if (this.state !== "finishing") {
      this.fail(new Error("The microphone recording was interrupted."), true);
      return;
    }
    const mimeType = this.chunks.find(chunk => chunk.type)?.type || this.recorder.mimeType;
    if (!this.chunks.length || !audioExtension(mimeType)) {
      this.fail(new Error("The browser produced no usable audio. Check the microphone and record again."));
      return;
    }
    const blob = new Blob(this.chunks, { type: mimeType });
    this.state = "done";
    this.clean();
    this.resolve({
      blob, mimeType: blob.type, durationMs: Math.max(1, Math.round(this.elapsed())),
      onsetMs: this.onsetMs, startupMs: Math.round(this.startedAt - this.requestedAt),
    });
  }

  fail(error, interrupted = false) {
    if (this.state === "done") return;
    this.state = "done";
    this.clean();
    if (this.recorder.state !== "inactive") {
      try { this.recorder.stop(); } catch { /* The device may already be gone. */ }
    }
    this.rejectStart?.(error);
    this.reject(error);
    if (interrupted) this.onInterrupt(error.message);
  }

  cancel() {
    this.fail(cancelled());
  }

  clean() {
    this.clock.clear(this.timer);
    this.chunks = [];
    for (const [name, listener] of Object.entries(this.listeners)) this.recorder.removeEventListener(name, listener);
  }
}
