import { inspectAudio } from "./audio-demux.js";
import { browserClock, waitForEvent } from "./media-utils.js";
import { TimelineAudio } from "./timeline-audio.js";

const aliases = {
  eng: "en", english: "en", jpn: "ja", japanese: "ja", hin: "hi", hindi: "hi",
  spa: "es", spanish: "es", fre: "fr", fra: "fr", french: "fr", ger: "de", deu: "de", german: "de",
  chi: "zh", zho: "zh", chinese: "zh", kor: "ko", korean: "ko", por: "pt", portuguese: "pt",
  ita: "it", italian: "it", rus: "ru", russian: "ru", ara: "ar", arabic: "ar",
};

export function normalizeLanguage(value) {
  const text = String(value ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(text) && !Object.hasOwn(aliases, text)) return "";
  const primary = text.split("-")[0];
  if (["und", "mul", "zxx", "mis", "unk"].includes(primary)) return "";
  return Object.hasOwn(aliases, primary) ? aliases[primary] : primary;
}

const languageNames = typeof Intl.DisplayNames === "function"
  ? new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }) : null;

export function languageName(language) {
  return language && (languageNames?.of(language) || Object.keys(aliases).find(name => name.length > 3 &&
    aliases[name] === language)?.replace(/^./, initial => initial.toUpperCase()) || "");
}

function describe(track, index) {
  const title = String(track.label ?? "").trim().slice(0, 120);
  const prefix = title.match(/^[a-z]+(?=$|[\s—–:/([\-])/i)?.[0].toLowerCase() ?? "";
  const language = normalizeLanguage(track.language) || (Object.hasOwn(aliases, prefix) ? aliases[prefix] : "");
  const name = languageName(language);
  const commentary = track.kind === "commentary" || /\bcommentary\b/i.test(title);
  const label = title && name && !title.toLowerCase().startsWith(name.toLowerCase()) ? name + " — " + title
    : title || (name && commentary ? name + " — Commentary" : name) || "Audio Track " + (index + 1);
  return { ...track, language, label, commentary };
}

function nativeList(video) {
  if (!("audioTracks" in video)) return null;
  const list = video.audioTracks;
  return list && Number.isInteger(list.length) ? list : null;
}

function optionsFor(list, inspected) {
  const native = Array.from(list ?? []).filter(Boolean).map((track, index) =>
    describe({ key: "native:" + (track.id || "index-" + index), native: track, id: String(track.id ?? ""),
      language: track.language, label: track.label, kind: track.kind }, index));
  const local = inspected.map((track, index) => describe({ ...track, key: "local:" + index }, index));
  const unmatched = local.filter(track => {
    let match = native.find(item => item.id && item.id === track.id &&
      (!item.language || !track.language || item.language === track.language));
    if (!match && track.language && local.filter(item => item.language === track.language).length === 1) {
      const peers = native.filter(item => item.language === track.language);
      if (peers.length === 1) match = peers[0];
    }
    if (!match || match.matched) return true;
    match.matched = true;
    if (!match.native.label) match.label = track.label;
    match.language ||= track.language;
    match.commentary ||= track.commentary;
    match.channels = track.channels;
    return false;
  });
  const options = [...native, ...unmatched];
  const labelCounts = () => {
    const counts = new Map();
    for (const track of options) counts.set(track.label, (counts.get(track.label) ?? 0) + 1);
    return counts;
  };
  const repeated = labelCounts();
  for (const track of options) {
    if (track.channels && repeated.get(track.label) > 1) {
      track.label += " — " + ({ 1: "Mono", 2: "Stereo" }[track.channels] ?? track.channels + " channels");
    }
  }
  const ambiguous = labelCounts();
  options.forEach((track, index) => {
    if (ambiguous.get(track.label) > 1) track.label += " — Track " + (index + 1);
  });
  return options;
}

export class ReferenceAudio {
  constructor(video, audio, { preferences, onChange, onLanguage = () => {}, clock = browserClock,
    urls = URL, inspect = inspectAudio, probe = () => new Audio(), locked = () => false, onPlaybackError = () => {} }) {
    Object.assign(this, { video, audio, preferences, onChange, onLanguage, clock, urls, inspect, probe, locked, onPlaybackError });
    this.muted = video.muted;
    this.volume = video.volume;
    this.offsetMs = 0;
    this.options = [];
    this.inspected = [];
    this.side = null;
    this.stalled = true;
    this.trackListener = () => this.discoverNative();
    for (const event of ["loadedmetadata", "loadeddata", "canplay"]) {
      video.addEventListener(event, this.trackListener);
    }
    video.addEventListener("playing", () => { this.stalled = false; this.update(); });
    for (const event of ["pause", "ended", "waiting", "seeking", "emptied"]) {
      video.addEventListener(event, () => {
        this.stalled = true;
        this.hold(event === "seeking" || event === "emptied" || event === "ended");
      });
    }
    video.addEventListener("seeked", () => {
      this.stalled = video.readyState < 3 || video.paused;
      this.update();
    });
    for (const event of ["ratechange", "timeupdate"]) video.addEventListener(event, () => this.update());
    audio.addEventListener("loadedmetadata", () => this.update());
  }

  get hasSide() { return Boolean(this.side); }
  get busy() { return Boolean(this.pending); }

  info() {
    if (this.side?.type === "external") return { referenceType: "external", referenceLanguage: "", label: this.side.name };
    let track = this.options.find(option => option.key === this.embeddedKey);
    track ??= this.options.find(option => option.native?.enabled);
    if (!track && this.inspectionComplete && this.inspected.length === 1) track = this.options[0];
    return {
      referenceType: this.side?.type ?? "embedded", referenceLanguage: track?.language ?? "",
      label: track?.label ?? "Original video audio",
    };
  }

  reset() {
    this.inspectController?.abort();
    this.inspectController = null;
    this.cancelPending();
    this.bindList(null);
    this.clearSide();
    this.file = null;
    this.external = null;
    this.inspected = [];
    this.options = [];
    this.embeddedKey = "";
    this.manual = false;
    this.autoAttempt = "";
    this.inspectionComplete = false;
    this.inspectionFailed = false;
    this.inspectionPending = false;
    this.offsetMs = 0;
    this.message = "";
    this.onChange();
  }

  async open(file) {
    this.file = file;
    const controller = new AbortController();
    this.inspectController = controller;
    this.inspectionPending = true;
    this.discoverNative();
    try {
      const result = await this.inspect(file, controller.signal);
      if (controller.signal.aborted) return;
      this.inspected = result.tracks;
      this.inspectionComplete = result.complete;
    } catch {
      if (controller.signal.aborted) return;
      this.inspectionFailed = true;
    }
    this.inspectionPending = false;
    this.discoverNative();
  }

  bindList(list) {
    if (list === this.list) return;
    for (const event of ["addtrack", "removetrack", "change"]) {
      this.list?.removeEventListener?.(event, this.trackListener);
      list?.addEventListener?.(event, this.trackListener);
    }
    this.list = list;
  }

  discoverNative() {
    if (!this.file || this.switchingNative) return;
    const previous = this.options.find(option => option.key === this.embeddedKey);
    this.bindList(nativeList(this.video));
    this.options = optionsFor(this.list, this.inspected);
    if (!this.embeddedKey || previous?.native) {
      const enabled = this.options.filter(option => option.native?.enabled);
      const current = enabled.find(option => option.native === previous?.native) ?? enabled[0];
      this.embeddedKey = current?.key ?? "";
      if (enabled.length > 1 && !this.enableNative(current.native)) {
        this.message = "The browser could not disable competing tracks. Try external audio.";
      }
    }
    this.onChange();
    this.autoSelect();
  }

  status() {
    if (!this.file) return "";
    const count = Math.max(this.inspected.length, this.list?.length ?? 0);
    if (this.inspectionPending && !count) return "Checking embedded audio tracks…";
    if (count > 1) {
      const hidden = (this.list?.length ?? 0) < this.inspected.length;
      return count + " audio tracks detected." + (hidden ? " Some tracks require local extraction in this browser." : "");
    }
    if (this.inspectionComplete && count === 1) return "Only one detectable audio track.";
    if (this.inspectionComplete && !count) return "No embedded audio tracks were detected.";
    return (count === 1 ? "Only one detectable audio track. " : "") +
      (this.inspectionFailed ? "Local inspection could not read this container. " : "") +
      "This browser does not expose additional tracks for this file. You can load external audio.";
  }

  autoSelect() {
    const { autoAudioLanguage, preferredAudioLanguage } = this.preferences();
    if (!autoAudioLanguage || this.manual || this.busy || this.side?.type === "external" || this.locked()) return;
    const candidates = this.options.filter(option => option.language === preferredAudioLanguage &&
      (option.native || (option.extract && this.inspected.length > 1 && this.audio.canPlayType(option.mime))));
    const choice = candidates.find(option => !option.commentary) ?? candidates[0];
    if (choice && choice.key !== this.autoAttempt && (choice.key !== this.embeddedKey || !this.message)) {
      const file = this.file;
      this.autoAttempt = choice.key;
      void this.select(choice.key, false).then(switched => {
        if (switched && this.file === file && this.autoAttempt === choice.key) this.autoAttempt = "";
      });
    }
  }

  cancelPending() {
    this.pending?.abort();
    this.pending = null;
  }

  setAutomatic(enabled) {
    this.manual = !enabled;
    if (!enabled && this.pending?.automatic) {
      this.cancelPending();
      this.message = "";
      this.onChange();
    }
    if (enabled) {
      this.autoAttempt = "";
      this.autoSelect();
    }
  }

  enableNative(selected) {
    const tracks = Array.from(this.list);
    const enabled = tracks.map(track => track.enabled);
    this.switchingNative = true;
    let switched = false;
    try {
      selected.enabled = true;
      for (const track of tracks) if (track !== selected) track.enabled = false;
      switched = selected.enabled && tracks.every(track => track === selected || !track.enabled);
    } catch { /* The browser rejected a change. */ }
    if (!switched) {
      tracks.forEach((track, index) => {
        try { track.enabled = enabled[index]; } catch { /* The browser refused audio track changes. */ }
      });
    }
    this.switchingNative = false;
    return switched;
  }

  async select(key, manual = true) {
    if (this.locked()) return false;
    this.cancelPending();
    this.manual ||= manual;
    const choice = this.options.find(option => option.key === key);
    if (!choice) {
      this.clearSide();
      this.embeddedKey = "";
      this.message = "Original video audio selected.";
      this.onChange();
      return true;
    }
    if (choice.native) {
      if (!this.enableNative(choice.native)) {
        this.message = "The browser could not switch this track. Try external audio.";
        this.onChange();
        return false;
      }
      this.clearSide();
    } else {
      if (!choice.extract || !this.audio.canPlayType(choice.mime)) {
        this.message = choice.limitation || "Unsupported embedded audio codec for local playback (" + choice.codec + "). Try external audio.";
        this.onChange();
        return false;
      }
      const loaded = await this.loadSide("extracted", choice.label, async signal => choice.extract(signal),
        "This embedded track could not be extracted or played safely. Try external audio.", !manual && !this.manual);
      if (!loaded) return false;
    }
    this.embeddedKey = key;
    if (manual && choice.language) this.onLanguage(choice.language);
    this.message = choice.language === "en"
      ? "English audio selected" + (choice.label === "English" ? "." : " · " + choice.label)
      : choice.label + " selected.";
    this.onChange();
    return true;
  }

  async useExternal(file = this.external) {
    if (!file || !this.file || this.locked()) return false;
    const active = await this.loadSide("external", file.name, async () => ({ blob: file, offsetMs: 0 }),
      "This external audio file could not be played. Choose a browser-supported audio file.");
    if (!active) return false;
    this.external = file;
    this.message = "";
    this.onChange();
    return true;
  }

  async returnToEmbedded() {
    if (this.locked()) return;
    const previous = this.embeddedKey;
    this.manual = true;
    this.cancelPending();
    this.clearSide();
    if (!await this.select(previous, false)) {
      this.embeddedKey = this.options.find(option => option.native?.enabled)?.key ?? "";
      this.onChange();
    }
  }

  async removeExternal() {
    if (this.locked()) return;
    this.external = null;
    if (this.pending?.sourceType === "external") {
      this.cancelPending();
      this.message = "";
    }
    if (this.side?.type === "external") await this.returnToEmbedded();
    else this.onChange();
  }

  async loadSide(type, name, create, error, automatic = false) {
    this.cancelPending();
    const controller = new AbortController();
    controller.automatic = automatic;
    controller.sourceType = type;
    this.pending = controller;
    this.message = type === "external" ? "Opening external audio…" : "Preparing " + name + " locally…";
    this.onChange();
    let url;
    try {
      const result = await create(controller.signal);
      if (controller.signal.aborted) return false;
      url = this.urls.createObjectURL(result.blob);
      const probe = this.probe();
      try {
        probe.preload = "metadata";
        await waitForEvent(probe, "loadedmetadata", {
          signal: controller.signal, error, timeout: 10000,
          action: () => { probe.src = url; probe.load(); },
        });
        if (!(probe.duration > 0)) throw new Error(error);
      } finally {
        probe.removeAttribute("src");
        probe.load();
      }
      if (controller.signal.aborted) return false;
      this.clearSide(false);
      this.side = { type, name, url, offsetMs: result.offsetMs };
      url = null;
      this.sync = new TimelineAudio(this.audio, {
        clock: this.clock,
        time: video => video.currentTime - (type === "external" ? this.offsetMs : result.offsetMs) / 1000,
        rate: video => video.playbackRate,
        onError: () => {
          this.clearSide();
          this.embeddedKey = this.options.find(option => option.native?.enabled)?.key ?? "";
          this.message = "The selected audio could not play. Original video audio has resumed. You can select a track or load external audio.";
          this.onChange();
          this.onPlaybackError();
        },
      });
      this.route({ muted: this.muted, volume: this.volume });
      this.audio.src = this.side.url;
      this.audio.load();
      return Boolean(this.side);
    } catch {
      if (!controller.signal.aborted) this.message = error;
      return false;
    } finally {
      if (url) this.urls.revokeObjectURL(url);
      if (this.pending === controller) {
        this.pending = null;
        this.onChange();
      }
    }
  }

  clearSide(reroute = true) {
    this.hold(true);
    this.sync?.close();
    this.sync = null;
    if (this.side) {
      this.audio.removeAttribute("src");
      this.audio.load();
      this.urls.revokeObjectURL(this.side.url);
      this.side = null;
      if (reroute) this.route({ muted: this.muted, volume: this.volume });
    }
  }

  route({ muted, volume }) {
    this.muted = muted;
    this.volume = volume;
    this.video.muted = muted || this.hasSide;
    if (this.video.volume !== volume) this.video.volume = volume;
    this.audio.muted = muted;
    if (this.audio.volume !== volume) this.audio.volume = volume;
    if (muted || this.video.paused) this.hold();
    else this.update();
  }

  setOffset(offsetMs) {
    if (this.offsetMs === offsetMs) return;
    this.offsetMs = offsetMs;
    if (this.side?.type === "external") {
      this.hold(true);
      this.update();
    }
  }

  hold(seek = false) {
    this.clock.clear(this.tick);
    this.tick = undefined;
    this.sync?.hold(seek);
  }

  update() {
    if (!this.sync || this.muted || this.stalled || this.video.paused || this.video.seeking || this.video.ended) return;
    this.sync.update(this.video);
    if (this.sync && !this.sync.finished && this.tick === undefined) {
      this.tick = this.clock.set(() => {
        this.tick = undefined;
        this.update();
      }, 55);
    }
  }
}
