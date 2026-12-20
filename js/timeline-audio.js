// The video owns time. Scheduled alignment handles seeks and transport changes,
// while infrequent drift correction lets the audio decoder run between them.
export class TimelineAudio {
  constructor(audio, { clock, time, rate, duration = Infinity, onError }) {
    Object.assign(this, { audio, clock, time, rate, duration, onError });
    this.align = true;
    this.lastCorrection = -Infinity;
    this.pending = false;
    this.stopped = false;
    this.finished = false;
    this.ended = () => { this.finished = true; };
    audio.addEventListener("ended", this.ended);
    audio.addEventListener("error", onError);
  }

  hold(seek = false) {
    this.audio.pause();
    this.align = true;
    if (seek) this.finished = false;
  }

  update(video) {
    const { audio } = this;
    if (this.stopped || this.finished || audio.readyState < 1) return;
    const target = this.time(video);
    const duration = Number.isFinite(audio.duration) ? audio.duration : this.duration;
    if (target < 0 || target >= duration || video.paused || video.ended || video.seeking) {
      if (!audio.paused) this.hold();
      return;
    }
    const now = this.clock.now();
    try {
      const rate = this.rate(video);
      if (audio.playbackRate !== rate) audio.playbackRate = rate;
      const drift = Math.abs(audio.currentTime - target);
      if (this.align || (!audio.seeking && now - this.lastCorrection >= 450 && drift > 0.09)) {
        if (drift > 0.015) audio.currentTime = target;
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
    this.audio.removeEventListener("ended", this.ended);
    this.audio.removeEventListener("error", this.onError);
  }
}
