export async function settle() {
  for (let turn = 0; turn < 16; turn += 1) await Promise.resolve();
}

export class Clock {
  time = 0;
  next = 0;
  timers = new Map();
  now = () => this.time;
  set = (callback, delay) => {
    const id = ++this.next;
    this.timers.set(id, { at: this.time + delay, callback });
    return id;
  };
  clear = id => this.timers.delete(id);

  async advance(ms) {
    await settle();
    const stop = this.time + ms;
    while (true) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= stop).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      this.timers.delete(id);
      this.time = timer.at;
      timer.callback();
      await settle();
    }
    this.time = stop;
    await settle();
  }
}

export class FakeMedia extends EventTarget {
  duration = 10;
  readyState = 4;
  seeks = [];
  plays = [];
  muted = false;
  volume = 1;
  paused = true;
  seeking = false;
  ended = false;
  time = 0;
  frames = new Map();
  nextFrame = 0;
  stallSeek = false;
  src = "";

  get currentTime() { return this.time; }
  set currentTime(value) {
    this.time = value;
    this.ended = false;
    this.seeks.push(value);
    this.seeking = true;
    this.dispatchEvent(new Event("seeking"));
    if (!this.stallSeek) this.completeSeek();
  }

  completeSeek() {
    this.seeking = false;
    this.dispatchEvent(new Event("seeked"));
  }

  play() {
    this.paused = false;
    this.plays.push({ time: this.time, muted: this.muted, volume: this.volume, rate: this.playbackRate });
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }

  at(time, { end = false, frame = true } = {}) {
    this.time = time;
    if (end) {
      this.ended = true;
      this.paused = true;
      this.dispatchEvent(new Event("ended"));
    } else if (frame && this.frames.size) {
      const callbacks = [...this.frames.values()];
      this.frames.clear();
      for (const callback of callbacks) callback(0, { mediaTime: time });
    } else this.dispatchEvent(new Event("timeupdate"));
  }

  requestVideoFrameCallback(callback) {
    const id = ++this.nextFrame;
    this.frames.set(id, callback);
    return id;
  }
  cancelVideoFrameCallback(id) { this.frames.delete(id); }
  removeAttribute(name) { this[name] = ""; }
  load() { if (this.src) this.dispatchEvent(new Event("loadedmetadata")); }
}

export class FakeTrack extends EventTarget {
  readyState = "live";
  stops = 0;
  stop() {
    this.readyState = "ended";
    this.stops += 1;
  }
}

export function fakeStream(track = new FakeTrack()) {
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
}
