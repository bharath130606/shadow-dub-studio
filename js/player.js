import { markRate, anchorAt, mappedTime } from "./sync-map.js";
import { TimelineAudio } from "./timeline-audio.js";
import { cycleCount, recordingOnset, speakingWindow, validRange, voiceTime } from "./segments.js";
import { abortable, browserClock, cancelled, seekTo, waitForEvent } from "./media-utils.js";

const interruptMessage = "Scene playback was interrupted. The previous take is still available.";

export class PracticePlayer {
  constructor(video, audio, { settings, onState, onError, reference, clock = browserClock, urls = URL }) {
    Object.assign(this, { video, audio, settings, onState, onError, reference, clock, urls });
    this.run = null;
    this.audioUrl = null;
  }

  applySettings() {
    const settings = this.settings();
    const muted = this.run?.mute ?? settings.muted;
    const volume = this.run?.mute ? 0 : settings.volume;
    if (this.reference) this.reference.route({ muted, volume });
    else {
      this.video.muted = muted;
      this.video.volume = volume;
    }
    this.video.playbackRate = this.run?.rate ?? settings.speed;
    this.video.preservesPitch = true;
    if ("webkitPreservesPitch" in this.video) this.video.webkitPreservesPitch = true;
  }

  stop({ keepVideo = false } = {}) {
    const previous = this.run;
    this.run = null;
    previous?.controller.abort();
    if (!keepVideo) this.video.pause();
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

  start(task, options) {
    this.stop(options);
    const controller = new AbortController();
    const run = { controller, signal: controller.signal, state: { phase: "loading", keepVideo: options?.keepVideo } };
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

  record(range, { countdown, capture, mode = "dub", free = false, rate, start }) {
    const along = mode === "along";
    const keepVideo = free && start === undefined && !this.video.paused &&
      !this.video.seeking && !this.run?.mute;
    const recordingRate = free || along ? rate ?? (keepVideo ? this.video.playbackRate : this.settings().speed) : 1;
    return this.start(async run => {
      run.mute = !along;
      run.rate = recordingRate;
      this.applySettings();
      if (countdown && !free) await this.delay(run, 3000, "countdown");
      if (free && start !== undefined) await seekTo(this.video, start, run.signal);

      const beforePlay = () => capture.start(run.signal);
      const onPlaying = videoStartedAt => {
        capture.onsetMs = recordingOnset(capture.startedAt, videoStartedAt);
        if (recording.capture) {
          capture.timeline = [];
          markRate(capture.timeline, range.start, Math.max(0, -capture.onsetMs), recordingRate);
          capture.range = { ...range, end: range.start };
        }
      };
      const recording = { along, rate: recordingRate, capture: free && capture.elapsed ? capture : null };
      if (free) {
        if (this.video.ended) throw new Error("Seek to a position before the end of the video.");
        if (this.video.seeking) await waitForEvent(this.video, "seeked", { signal: run.signal });
        await beforePlay();
        range = { start: this.video.currentTime, end: this.video.duration };
      }
      const result = await this.segment(run, range, {
        phase: "recording", mute: !along, rate: recordingRate, long: free, keepVideo: free,
        beforePlay: free ? undefined : beforePlay, onPlaying, recording,
      });
      capture.range = { start: range.start, end: result.end };
      capture.rate = recordingRate;
      capture.stopReason = result.reason;
    }, { keepVideo });
  }

  finishRecording() {
    return this.run?.finishRecording?.() ?? false;
  }

  compare(range, take, kind, gap) {
    return this.start(async run => {
      const rate = take?.rate ?? 1;
      const long = take?.recordingRange === "free";
      if (kind !== "original") await this.loadVoice(run, take);
      if (kind === "original" || kind === "sequence") {
        await this.segment(run, range, { phase: "original", mute: false, rate, long, timeline: take?.timeline });
      }
      if (kind === "sequence") await this.delay(run, gap * 1000, "compare-gap");
      if (kind === "dub" || kind === "sequence") {
        await this.segment(run, range, { phase: "dub", mute: true, rate, take, long });
      }
    });
  }

  voiceOnly(take) {
    return this.start(async run => {
      run.mute = true;
      this.applySettings();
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
    this.audio.playbackRate = 1;
  }

  async segment(run, range, {
    phase, rate, mute, detail, take, beforePlay, onPlaying, long, keepVideo, recording, timeline = take?.timeline,
  }) {
    if (!validRange(range, this.video.duration, long ? Infinity : undefined)) {
      throw new Error(long ? "Seek to a playable position before recording." : "Select a playable segment of up to 120 seconds.");
    }
    if (run.signal.aborted) throw cancelled();
    if (!keepVideo) this.video.pause();
    run.mute = mute;
    run.rate = rate;
    this.applySettings();
    if (!keepVideo) await seekTo(this.video, range.start, run.signal);
    if (beforePlay) await beforePlay();
    if (run.signal.aborted) throw cancelled();
    this.state(run, phase, detail);
    if (this.video.paused || this.video.readyState < 3) {
      const ready = waitForEvent(this.video, "playing", {
        signal: run.signal, error: "The video could not start playing.",
      });
      const playing = Promise.resolve().then(() => {
        if (run.signal.aborted) throw cancelled();
        return this.video.play();
      });
      await Promise.all([ready, abortable(playing, run.signal)]);
    }
    onPlaying?.(this.clock.now() - Math.max(0, this.video.currentTime - range.start) * 1000 / rate);
    const result = await this.monitor(run, range, { phase, detail, take, recording, timeline });
    this.video.pause();
    return result;
  }

  monitor(run, range, { phase, detail, take, recording, timeline }) {
    const capture = recording?.capture;
    const { video, audio, clock } = this;
    return new Promise((resolve, reject) => {
      if (run.signal.aborted) return reject(cancelled());
      let frame;
      let timer;
      let stalled = false;
      let finished = false;
      let lastPosition = range.start;
      const requestFrame = typeof video.requestVideoFrameCallback === "function"
        ? callback => video.requestVideoFrameCallback(callback)
        : globalThis.requestAnimationFrame?.bind(globalThis);
      const cancelFrame = typeof video.cancelVideoFrameCallback === "function"
        ? id => video.cancelVideoFrameCallback(id)
        : globalThis.cancelAnimationFrame?.bind(globalThis);
      const sync = take && new TimelineAudio(audio, {
        clock, duration: take.durationMs / 1000,
        time: media => timeline ? mappedTime(take, media.currentTime) : voiceTime(media.currentTime, range.start, take.onsetMs, take.offsetMs, take.rate),
        rate: media => timeline ? 1 : media.playbackRate / (take.rate ?? 1),
        onError: () => finish(new Error("The recorded audio could not play with the scene. Try My Voice Only.")),
      });
      const listeners = {
        timeupdate: check, ended: check, pause: onPause, playing: onPlay,
        seeking: onSeeking, seeked: onSeeked, waiting: onWaiting,
        ratechange: () => {
          if (capture && !video.seeking) {
            run.rate = video.playbackRate;
            markRate(capture.timeline, video.currentTime, capture.elapsed(), run.rate);
          } else if (recording && video.playbackRate !== recording.rate) interrupt("speed changed");
        },
        error: () => finish(new Error("Video playback failed. Reopen the source video.")),
      };
      function finish(error, end = range.end, reason) {
        if (finished) return;
        finished = true;
        for (const [name, handler] of Object.entries(listeners)) video.removeEventListener(name, handler);
        run.signal.removeEventListener("abort", abort);
        delete run.finishRecording;
        if (frame !== undefined) cancelFrame?.(frame);
        clock.clear(timer);
        sync?.close();
        if (error) reject(error);
        else resolve({ end, reason });
      }
      const abort = () => finish(cancelled());
      const report = paused => this.state(run, phase, { ...detail, paused });
      function check() {
        if (finished || video.seeking) return;
        if (video.currentTime >= range.end || video.ended) {
          finish();
          return;
        }
        lastPosition = Math.max(lastPosition, video.currentTime);
        if (capture) capture.range.end = lastPosition;
        if (timeline) {
          run.rate = anchorAt(timeline, video.currentTime).rate;
          if (video.playbackRate !== run.rate) video.playbackRate = run.rate;
        }
        if (!stalled) sync?.update(video);
      }
      function interrupt(reason) {
        if ((capture || recording?.along) && lastPosition > range.start) finish(null, lastPosition, reason);
        else finish(new Error(interruptMessage));
      }
      function onPause() {
        sync?.hold();
        check();
        if (finished) return;
        if (capture?.canPause) {
          try { capture.pause(); report(true); } catch { interrupt("video paused"); }
        } else if (recording) interrupt("video paused");
        else report(true);
      }
      function onPlay() {
        if (capture?.pausedAt != null) {
          try {
            capture.resume();
            markRate(capture.timeline, video.currentTime, capture.elapsed(), video.playbackRate);
          } catch { interrupt("recorder could not resume"); return; }
        }
        stalled = false;
        report(false);
        check();
      }
      function onSeeking() {
        sync?.hold(true);
        if (recording) interrupt("video seeked");
        else if (video.currentTime < range.start - 0.01 || video.currentTime > range.end + 0.01) finish(cancelled());
      }
      function onSeeked() {
        stalled = video.readyState < 3 && !video.paused;
        check();
      }
      function onWaiting() {
        stalled = true;
        sync?.hold();
        if (recording && !video.seeking) {
          check();
          if (!finished && capture?.canPause) {
            try { capture.pause(); } catch { interrupt("video buffered"); }
          } else if (!finished) interrupt("video buffered");
        }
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
      if (recording) {
        run.finishRecording = () => {
          check();
          if (!finished) {
            if (lastPosition <= range.start) finish(new Error("The scene had not started. Record again to capture a take."));
            else finish(null, lastPosition);
          }
          return true;
        };
      }
      for (const [name, handler] of Object.entries(listeners)) video.addEventListener(name, handler);
      run.signal.addEventListener("abort", abort, { once: true });
      watchdog();
      if (!finished && requestFrame) frame = requestFrame(frameCheck);
    });
  }
}
