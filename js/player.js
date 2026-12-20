import { cycleCount, recordingOnset, speakingWindow, validRange, voiceTime } from "./segments.js";
import { abortable, browserClock, cancelled, seekTo, waitForEvent } from "./media-utils.js";

const interruptMessage = "Scene playback was interrupted. The previous take is still available.";

class VoiceSync {
  constructor(audio, take, range, clock, fail) {
    Object.assign(this, { audio, take, range, clock, fail });
    this.finished = false;
    this.align = true;
    this.lastCorrection = -Infinity;
    this.pending = false;
    this.stopped = false;
    this.onEnded = () => { this.finished = true; };
    this.onError = () => fail(new Error("The recorded audio could not play with the scene. Try Voice Only."));
    audio.addEventListener("ended", this.onEnded);
    audio.addEventListener("error", this.onError);
  }

  hold(seek = false) {
    this.audio.pause();
    this.align = true;
    if (seek) this.finished = false;
  }

  update(video) {
    if (this.stopped || this.finished) return;
    const { audio, take, range } = this;
    const target = voiceTime(video.currentTime, range.start, take.onsetMs, take.offsetMs);
    const duration = Number.isFinite(audio.duration) ? audio.duration : take.durationMs / 1000;
    if (target < 0 || target >= duration || video.paused || video.seeking) {
      if (!audio.paused) this.hold();
      return;
    }
    const now = this.clock.now();
    try {
      if (this.align || (!audio.seeking && now - this.lastCorrection > 750 &&
          Math.abs(audio.currentTime - target) > 0.18)) {
        if (Math.abs(audio.currentTime - target) > 0.025 || this.align) audio.currentTime = target;
        this.lastCorrection = now;
        this.align = false;
      }
      if (audio.paused && !this.pending) {
        this.pending = true;
        Promise.resolve(audio.play()).catch(error => {
          if (!this.stopped && error.name !== "AbortError") this.onError();
        }).finally(() => { this.pending = false; });
      }
    } catch {
      this.onError();
    }
  }

  close() {
    this.stopped = true;
    this.audio.pause();
    this.audio.removeEventListener("ended", this.onEnded);
    this.audio.removeEventListener("error", this.onError);
  }
}

export class PracticePlayer {
  constructor(video, audio, { settings, onState, onError, clock = browserClock, urls = URL }) {
    Object.assign(this, { video, audio, settings, onState, onError, clock, urls });
    this.run = null;
    this.audioUrl = null;
  }

  applySettings() {
    const settings = this.settings();
    this.video.muted = this.run?.mute ?? settings.muted;
    this.video.volume = this.run?.mute ? 0 : settings.volume;
    this.video.playbackRate = this.run?.rate ?? settings.speed;
    this.video.preservesPitch = true;
    if ("webkitPreservesPitch" in this.video) this.video.webkitPreservesPitch = true;
  }

  stop() {
    const previous = this.run;
    this.run = null;
    previous?.controller.abort();
    this.video.pause();
    this.audio.pause();
    if (this.audioUrl) {
      this.audio.removeAttribute("src");
      this.audio.load();
      this.urls.revokeObjectURL(this.audioUrl);
      this.audioUrl = null;
    }
    this.applySettings();
    this.onState({ phase: "idle" });
  }

  start(task) {
    this.stop();
    const controller = new AbortController();
    const run = { controller, signal: controller.signal, state: { phase: "loading" } };
    this.run = run;
    this.onState(run.state);
    return (async () => {
      try {
        await task(run);
        return !run.signal.aborted;
      } catch (error) {
        if (!run.signal.aborted && error.name !== "AbortError") this.onError(error.message);
        return false;
      } finally {
        if (this.run === run) this.stop();
      }
    })();
  }

  state(run, phase, detail = {}) {
    if (this.run !== run) return;
    run.state = { phase, ...detail };
    this.onState(run.state);
  }

  toggle() {
    const { run } = this;
    if (run?.timer) {
      run.timer.toggle();
      return;
    }
    if (run?.state.phase === "loading") {
      this.stop();
      return;
    }
    const media = run?.state.phase === "voice" ? this.audio : this.video;
    if (media.paused) {
      Promise.resolve(media.play()).catch(error => {
        if (error.name !== "AbortError") this.onError("The browser could not start playback.");
      });
    } else media.pause();
  }

  delay(run, milliseconds, phase, detail = {}) {
    if (run.signal.aborted) return Promise.reject(cancelled());
    if (milliseconds <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let remaining = milliseconds;
      let deadline = this.clock.now() + remaining;
      let paused = false;
      let timer;
      let lastSeconds;
      const clean = () => {
        this.clock.clear(timer);
        run.signal.removeEventListener("abort", abort);
        delete run.timer;
      };
      const abort = () => { clean(); reject(cancelled()); };
      const tick = () => {
        remaining = Math.max(0, deadline - this.clock.now());
        if (!remaining) {
          clean();
          resolve();
          return;
        }
        const seconds = Math.ceil(remaining / 1000);
        if (seconds !== lastSeconds) {
          lastSeconds = seconds;
          this.state(run, phase, { ...detail, seconds });
        }
        timer = this.clock.set(tick, remaining - (seconds - 1) * 1000);
      };
      run.timer = {
        toggle: () => {
          if (paused) {
            paused = false;
            lastSeconds = undefined;
            deadline = this.clock.now() + remaining;
            tick();
          } else {
            paused = true;
            this.clock.clear(timer);
            remaining = Math.max(0, deadline - this.clock.now());
            this.state(run, phase, { ...detail, seconds: Math.ceil(remaining / 1000), paused });
          }
        },
      };
      run.signal.addEventListener("abort", abort, { once: true });
      tick();
    });
  }

  practice(range, getSettings = this.settings) {
    return this.start(async run => {
      for (let cycle = 1; cycle <= cycleCount(getSettings()); cycle += 1) {
        const settings = getSettings();
        const cycles = cycleCount(settings);
        const detail = { cycle, cycles };
        await this.segment(run, range, { phase: "listen", detail });
        if (settings.mode === "repeat") {
          const current = getSettings();
          const seconds = speakingWindow(range, current.speed, current.speakingGap);
          await this.delay(run, seconds * 1000, "turn", detail);
        }
        const current = getSettings();
        if (cycle < cycleCount(current)) await this.delay(run, current.gap * 1000, "gap", detail);
      }
    });
  }

  record(range, { countdown, capture }) {
    return this.start(async run => {
      run.mute = true;
      run.rate = 1;
      this.applySettings();
      if (countdown) await this.delay(run, 3000, "countdown");
      await this.segment(run, range, {
        phase: "recording", mute: true, rate: 1,
        beforePlay: () => capture.start(run.signal),
        onPlaying: videoStartedAt => {
          capture.onsetMs = recordingOnset(capture.startedAt, videoStartedAt);
          capture.aligned = true;
        },
      });
    });
  }

  compare(range, take, kind, gap) {
    return this.start(async run => {
      if (kind !== "original") await this.loadVoice(run, take);
      if (kind === "original" || kind === "sequence") {
        await this.segment(run, range, { phase: "original", mute: false, rate: 1 });
      }
      if (kind === "sequence") await this.delay(run, gap * 1000, "compare-gap");
      if (kind === "dub" || kind === "sequence") {
        await this.segment(run, range, { phase: "dub", mute: true, rate: 1, take });
      }
    });
  }

  voiceOnly(take) {
    return this.start(async run => {
      await this.loadVoice(run, take);
      this.state(run, "voice");
      const report = () => this.state(run, "voice", { paused: this.audio.paused });
      this.audio.addEventListener("pause", report);
      this.audio.addEventListener("playing", report);
      try {
        await waitForEvent(this.audio, "ended", {
          signal: run.signal, timeout: null, error: "The voice recording could not play.",
          action: () => {
            abortable(Promise.resolve(this.audio.play()), run.signal).catch(error => {
              if (error.name !== "AbortError" && this.run === run) {
                this.onError("The browser could not play this recording. Download it to use a local audio player.");
                this.stop();
              }
            });
          },
        });
      } finally {
        this.audio.removeEventListener("pause", report);
        this.audio.removeEventListener("playing", report);
      }
    });
  }

  async loadVoice(run, take) {
    if (!take?.blob?.size) throw new Error("Select a voice recording first.");
    this.audioUrl = this.urls.createObjectURL(take.blob);
    await waitForEvent(this.audio, "loadedmetadata", {
      signal: run.signal, error: "The browser could not open this recording.",
      action: () => { this.audio.src = this.audioUrl; this.audio.load(); },
    });
  }

  async segment(run, range, { phase, rate, mute, detail, take, beforePlay, onPlaying }) {
    if (!validRange(range, this.video.duration)) throw new Error("Select a playable segment of up to 120 seconds.");
    if (run.signal.aborted) throw cancelled();
    this.video.pause();
    run.mute = mute;
    run.rate = rate;
    this.applySettings();
    await seekTo(this.video, range.start, run.signal);
    if (beforePlay) await beforePlay();
    if (run.signal.aborted) throw cancelled();
    this.state(run, phase, detail);
    const ready = waitForEvent(this.video, "playing", {
      signal: run.signal, error: "The video could not start playing.",
    });
    const playing = Promise.resolve().then(() => {
      if (run.signal.aborted) throw cancelled();
      return this.video.play();
    });
    await Promise.all([ready, abortable(playing, run.signal)]);
    onPlaying?.(this.clock.now() - Math.max(0, this.video.currentTime - range.start) * 1000 / rate);
    await this.monitor(run, range, { phase, detail, take });
    this.video.pause();
  }

  monitor(run, range, { phase, detail, take }) {
    const { video, audio } = this;
    return new Promise((resolve, reject) => {
      if (run.signal.aborted) return reject(cancelled());
      let frame;
      let timer;
      let stalled = false;
      let finished = false;
      const requestFrame = typeof video.requestVideoFrameCallback === "function"
        ? callback => video.requestVideoFrameCallback(callback)
        : globalThis.requestAnimationFrame?.bind(globalThis);
      const cancelFrame = typeof video.cancelVideoFrameCallback === "function"
        ? id => video.cancelVideoFrameCallback(id)
        : globalThis.cancelAnimationFrame?.bind(globalThis);
      const sync = take && new VoiceSync(audio, take, range, this.clock, error => finish(error));
      const listeners = {
        timeupdate: check, ended: check, pause: onPause, playing: onPlay,
        seeking: onSeeking, seeked: onSeeked, waiting: onWaiting,
        error: () => finish(new Error("Video playback failed. Reopen the source video.")),
      };
      function finish(error) {
        if (finished) return;
        finished = true;
        for (const [name, handler] of Object.entries(listeners)) video.removeEventListener(name, handler);
        run.signal.removeEventListener("abort", abort);
        if (frame !== undefined) cancelFrame?.(frame);
        clock.clear(timer);
        sync?.close();
        if (error) reject(error);
        else resolve();
      }
      const { clock } = this;
      const abort = () => finish(cancelled());
      const report = paused => this.state(run, phase, { ...detail, paused });
      function check() {
        if (finished) return;
        if (video.currentTime >= range.end || video.ended) {
          finish();
          return;
        }
        if (!stalled) sync?.update(video);
      }
      function onPause() {
        sync?.hold();
        check();
        if (finished) return;
        if (phase === "recording") finish(new Error(interruptMessage));
        else report(true);
      }
      function onPlay() {
        stalled = false;
        report(false);
        check();
      }
      function onSeeking() {
        sync?.hold(true);
        if (phase === "recording") finish(new Error(interruptMessage));
        else if (video.currentTime < range.start - 0.01 || video.currentTime > range.end + 0.01) finish(cancelled());
      }
      function onSeeked() {
        stalled = video.readyState < 3 && !video.paused;
        check();
      }
      function onWaiting() {
        stalled = true;
        sync?.hold();
        if (phase === "recording" && !video.seeking) finish(new Error(interruptMessage));
      }
      function frameCheck() {
        frame = undefined;
        check();
        if (!finished) frame = requestFrame(frameCheck);
      }
      function watchdog() {
        check();
        if (!finished) timer = clock.set(watchdog, 35);
      }
      for (const [name, handler] of Object.entries(listeners)) video.addEventListener(name, handler);
      run.signal.addEventListener("abort", abort, { once: true });
      watchdog();
      if (!finished && requestFrame) frame = requestFrame(frameCheck);
    });
  }
}
