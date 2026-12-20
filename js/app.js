import { captions } from "./captions.js";
import { icon, setupControls } from "./controls.js";
import { seekTo } from "./media-utils.js";
import { DEFAULTS, SPEEDS, preferences, validatePreferences } from "./settings.js";
import { CueTimeline } from "./subtitles.js";
import { clamp, formatTime, MAX_EXTERNAL_OFFSET_MS, MAX_SUBTITLE_OFFSET_MS, MAX_VOICE_OFFSET_MS } from "./segments.js";
import { ReferenceAudio, languageName } from "./reference-audio.js";
import { PracticePlayer } from "./player.js";
import { Microphone, VoiceCapture, recordingFilename } from "./recording.js";
import { Library, createTake, exportBackup, plausibleSource, projectId, readPreferences, resetPreferences, sameSource, storageError, writePreferences } from "./storage.js";
import { LocalVideo, checkVoiceBlob, isSubtitle, readSubtitles } from "./local-media.js";
import { $, ask, download, notice, renderTakes, text } from "./view.js";
import { attachBackups } from "./backup-view.js";

const video = $("video");
const audio = $("voice");
const localVideo = new LocalVideo(video);
const microphone = new Microphone();
const library = new Library();
const storage = (() => { try { return localStorage; } catch { return null; } })();
let globalSettings = readPreferences(storage);
let settings = { ...globalSettings };
let projects = [];
let takes = [];
let selectedTakes = new Set();
let videoSource = null;
let subtitleSource = null;
let timeline = new CueTimeline([]);
let selection = null;
let bookmarks = new Set();
let subtitleOffset = 0;
let externalOffsetMs = 0;
let externalName = null;
let microphoneDevice = "";
let activeTake = null;
let takeSaved = false;
let libraryBusy = false;
let navigationBusy = false;
let leavingPage = false;
let storeTimer;
let storedPosition = 0;
let storeWarning = false;
let mic = null;
let playback = { phase: "idle" };

let pendingAudio = null;
let reviewing = false;
let comparison;
let drafts = [];
const capturing = () => mic?.kind === "record";
const ready = () => !navigationBusy && !libraryBusy && !capturing();
const voiceOnly = () => playback.phase === "voice";
const media = () => voiceOnly() ? audio : video;
const reviewingVideo = () => ["original", "dub"].includes(playback.phase);
const bind = (id, handler) => $(id).addEventListener("click", handler);
const autoLanguage = document.querySelector("[data-setting=autoAudioLanguage]");
const renderDialogue = (force = false) => transcript.render(timeline, video.currentTime, subtitleOffset, force);
const toggleSubs = () => updateSettings({ subtitles: !settings.subtitles });
const transcript = captions({
  bookmarks: () => bookmarks, save: flushProject,
  storage, enabled: () => settings.subtitles, toggle: toggleSubs,
  seek: index => {
    if (!ready() || !videoSource) return;
    if (player.run) player.stop();
    video.currentTime = clamp(timeline.cues[index].start + subtitleOffset / 1000, 0, videoSource.duration);
    // The decoder may still be seeking when the user bookmarks this line.
    renderDialogue(true);
  },
});
const controls = setupControls({
  redraw: renderDialogue, toggle: togglePlayback, playing: () => !media().paused,
  endTest: () => { if (mic?.kind === "test") cancelMicrophone(); },
});

const reference = new ReferenceAudio(video, $("reference-audio"), {
  preferences: () => settings,
  onChange: renderReference,
  onLanguage: preferredAudioLanguage => updateSettings({ preferredAudioLanguage }),
  locked: () => mic?.kind === "record",
  onPlaybackError: () => {
    if (capturing()) stopRecording("Reference audio failed.");
  },
});

const player = new PracticePlayer(video, audio, {
  reference,
  settings: () => settings,
  onState: state => { playback = state; renderControls(); controls.show(); },
  onError: message => notice(message, "error"),
});

function progress() {
  const track = media();
  const min = reviewingVideo() ? activeTake.range.start : 0;
  const max = voiceOnly() ? (Number.isFinite(audio.duration) ? audio.duration : activeTake.durationMs / 1000)
    : reviewingVideo() ? activeTake.range.end : videoSource?.duration ?? 0;
  const time = track.currentTime;
  text("current", formatTime(time));
  text("total", formatTime(max));
  const seek = $("seek");
  if (+seek.min !== min) seek.min = min;
  if (+seek.max !== (max || 1)) seek.max = max || 1;
  if (!seek.matches(":active")) seek.value = time;
  const description = formatTime(time) + " of " + formatTime(max);
  if (seek.getAttribute("aria-valuetext") !== description) seek.setAttribute("aria-valuetext", description);
  renderDialogue();
}

function renderControls() {
  const recording = capturing();
  const locked = !ready();
  const review = reviewing && !!activeTake && !recording;
  const synced = sameSource(activeTake, videoSource);
  const canRecord = videoSource && !locked && !mic && !reference.busy;
  const disabled = {
    "open-video": locked, "open-subtitles": locked, "drop-video": locked, "browse-subtitles": locked,
    "load-external": locked, "takes-button": locked, "settings-button": locked,
    play: (!voiceOnly() && !videoSource) || navigationBusy || (recording &&
      (!mic.capture?.canPause || playback.phase !== "recording" || mic.finishing)),
    seek: locked || (!videoSource && !voiceOnly()) || playback.phase === "loading",
    speed: !!player.run && !recording || recording && playback.phase !== "recording",
    "record-along": !canRecord || video.ended, record: !canRecord || video.ended,
    "record-again": !canRecord || !synced, "stop-recording": mic?.finishing,
    "microphone-device": Boolean(mic), "audio-track": locked || !reference.options.length,
    "use-external": locked, "return-embedded": locked, "remove-external": locked,
    "external-offset": locked, "external-earlier": locked, "external-later": locked, "external-reset": locked,
    original: locked || !synced, "my-dub": locked || !synced, compare: locked || !synced,
    "voice-only": locked, "save-take": locked || takeSaved, "more": locked, continue: locked,
    "relink-take": !plausibleSource(activeTake ?? {}, videoSource),
  };
  for (const [id, value] of Object.entries(disabled)) $(id).disabled = Boolean(value);
  $("ready-actions").hidden = recording || review;
  $("review").hidden = !review;
  $("live").hidden = !recording;
  $("relink-take").hidden = !videoSource || synced;
  $("continue").hidden = !synced && !takeSaved;
  text("continue", synced ? "Continue Watching" : "Close");
  text("discard-take", takeSaved ? "Close Recording" : "Discard Recording");
  text("save-take", takeSaved ? "Saved" : "Save Recording");
  text("compare", comparison && player.run === comparison ? "Stop Compare" : "Compare A → B");
  text("test-microphone", mic?.kind === "test" ? "Stop Mic Test" : "Test Microphone");
  const paused = media().paused;
  icon($("play"), paused ? "play" : "pause", recording ? (paused ? "Resume Recording" : "Pause Recording") : paused ? "Play" : "Pause");
  const muted = (!voiceOnly() && playback.phase !== "dub" ? player.run?.mute ?? settings.muted : audio.muted) || !settings.volume;
  icon($("mute"), muted ? "muted" : "volume", muted ? "Unmute" : "Mute");
  $("mute").disabled = recording && mic.mode === "dub";
  for (const id of ["volume", "mobile-volume"]) $(id).value = muted ? 0 : settings.volume;
  $("speed").value = reviewingVideo() ? video.playbackRate : settings.speed;
  const status = $("activity");
  status.dataset.phase = mic?.finishing ? "finalizing" : playback.phase;
  text("activity", mic?.finishing ? "Saving audio…" : recording ?
    (playback.phase !== "recording" ? "Preparing…" : paused ? "Paused" : mic.mode === "along" ? "Recording Along" : "Recording Dub")
    : mic ? "Testing microphone" : playback.phase === "idle" ? (paused ? "Ready" : "Playing") : playback.phase);
  for (const [id, phase] of [["my-dub", "dub"], ["voice-only", "voice"], ["original", "original"]]) {
    $(id).setAttribute("aria-pressed", playback.phase === phase);
  }
  if (activeTake) {
    text("take-info", (takeSaved ? "Saved" : "Unsaved take") + " · " +
      formatTime(activeTake.range.start, true) + "–" + formatTime(activeTake.range.end, true));
  }
  progress();
}

function filename(id, file, fallback = "") {
  const node = $(id);
  node.hidden = !file;
  text(id, file?.name ?? fallback);
  node.parentElement.title = file?.name ?? "";
}
function renderSources() {
  $("empty-video").hidden = Boolean(videoSource);
  filename("video-info", videoSource, "No video loaded");
  filename("subtitle-info", subtitleSource);
  filename("audio-info", pendingAudio || reference.external);
}

function renderReference() {
  const select = $("audio-track");
  const options = reference.options.map(option => new Option(option.label +
    (!option.native && (!option.extract || !$("reference-audio").canPlayType(option.mime))
      ? " · " + option.codec + " (unavailable)" : ""), option.key));
  const selected = options.some(option => option.value === reference.embeddedKey) ? reference.embeddedKey : "";
  if (!selected) options.unshift(new Option("Video default", ""));
  if (select.length !== options.length || options.some((option, index) =>
    select.options[index].value !== option.value || select.options[index].text !== option.text)) {
    select.replaceChildren(...options);
  }
  if (select.value !== selected) select.value = selected;

  const status = reference.status();
  const active = reference.side?.type === "external";
  const reselection = externalName && !reference.external ? "Reselect external audio: " + externalName + "." : "";
  const source = active ? "External audio active · " + reference.side.name : reselection;
  const message = [source, reference.message].filter(Boolean).join(" ");
  text("track-status", status);
  $("track-status").hidden = !status;
  text("reference-status", message);
  $("reference-status").hidden = !message;
  $("use-external").hidden = !reference.external || active;
  $("return-embedded").hidden = !active;
  $("remove-external").hidden = !reference.external && !externalName;
  $("external-timing").hidden = !reference.external && !externalName;
  renderSources();
  renderControls();
}

async function refreshMicrophones() {
  const devices = await microphone.devices();
  const select = $("microphone-device");
  const options = [new Option("System default", ""), ...devices.map((device, index) =>
    new Option(device.label || "Microphone " + (index + 1), device.deviceId))];
  if (microphoneDevice && !devices.some(device => device.deviceId === microphoneDevice)) {
    options.push(new Option("Selected microphone unavailable", microphoneDevice));
  }
  select.replaceChildren(...options);
  select.value = microphoneDevice;
}

function refreshTakes() {
  const filter = $("take-filter").value;
  const shown = takes.filter(take => {
    if (filter === "favorite") return take.favorite;
    if (filter === "video") return sameSource(take, videoSource);
    return true;
  });
  selectedTakes = new Set([...selectedTakes].filter(id => shown.some(take => take.id === id)));
  renderTakes(takes, shown, selectedTakes, Boolean(videoSource));
}

async function readLibrary() {
  const [storedProjects, storedTakes] = await Promise.all([library.getAll("projects"), library.getAll("takes")]);
  projects = storedProjects;
  takes = storedTakes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  refreshTakes();
}

const loadedLibrary = readLibrary().catch(error => {
  notice("Saved data is unavailable in this browser. You can still play videos and download new takes. " + error.message, "error");
});

function scheduleProject() {
  if (storeTimer || navigationBusy || leavingPage || (!videoSource && !subtitleSource)) return;
  storeTimer = setTimeout(() => { void flushProject(); }, 400);
}

async function flushProject() {
  clearTimeout(storeTimer);
  storeTimer = undefined;
  if (leavingPage || (!videoSource && !subtitleSource)) return;
  const position = videoSource ? clamp(video.currentTime, 0, videoSource.duration) : 0;
  const snapshot = {
    id: projectId(videoSource, subtitleSource), video: videoSource, subtitle: subtitleSource, position,
    selection, subtitleOffset, bookmarks: [...bookmarks], settings: { ...settings }, updatedAt: new Date().toISOString(),
    ...(videoSource ? { externalOffsetMs, externalName } : {}),
  };
  storedPosition = position;
  projects = [snapshot, ...projects.filter(project => project.id !== snapshot.id)];
  try {
    await library.putProject(snapshot);
  } catch (error) {
    if (!storeWarning) {
      storeWarning = true;
      notice(storageError(error), "error");
    }
  }
}

function restoreProject({ restorePosition = false } = {}) {
  const match = projects.find(project => project.id === projectId(videoSource, subtitleSource));
  const latestForVideo = videoSource && projects.filter(project => project.video?.id === videoSource.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const subtitleOnly = subtitleSource && projects.find(project => project.id === projectId(null, subtitleSource));
  const track = match ?? subtitleOnly ?? latestForVideo;
  if (restorePosition) settings = preferences(latestForVideo?.settings ?? globalSettings);
  settings.subtitles = globalSettings.subtitles;
  settings.autoAudioLanguage = globalSettings.autoAudioLanguage;
  settings.preferredAudioLanguage = globalSettings.preferredAudioLanguage;
  subtitleOffset = track?.subtitleOffset ?? 0;
  externalOffsetMs = latestForVideo?.externalOffsetMs ?? 0;
  externalName = reference.external?.name ?? latestForVideo?.externalName ?? null;
  $("external-offset").value = externalOffsetMs;
  reference.setOffset(externalOffsetMs);
  renderReference();
  bookmarks = new Set(track?.bookmarks ?? []);
  selection = match?.selection ?? (track?.selection?.type === "cues" ? track.selection : null);
  if (restorePosition && videoSource) {
    video.currentTime = clamp(latestForVideo?.position ?? 0, 0, videoSource.duration);
    storedPosition = video.currentTime;
  }

  player.applySettings();
  transcript.build(timeline.cues);
  transcript.apply();
  $("subtitle-offset").value = subtitleOffset;
  autoLanguage.checked = settings.autoAudioLanguage;
  renderSources();
  refreshTakes();
  renderControls();
}

function updateSettings(changes) {
  const next = { ...settings, ...changes };
  if (!validatePreferences(next)) return;
  settings = next;
  globalSettings = { ...globalSettings, ...changes };
  try { writePreferences(storage, globalSettings); } catch { /* Session only. */ }
  if (changes.speed && capturing() && player.run) player.run.rate = changes.speed;
  if (Object.hasOwn(changes, "autoAudioLanguage")) reference.setAutomatic(settings.autoAudioLanguage);
  if (Object.hasOwn(changes, "subtitles")) transcript.apply();
  else player.applySettings();
  audio.volume = settings.volume;
  renderControls();
  scheduleProject();
}

function setTake(take, saved = false) {
  activeTake = take;
  reviewing = !!take;
  takeSaved = saved;
  $("voice-offset").value = take?.offsetMs ?? 0;
  renderControls();
}

function saveIntoList(take) {
  takes = [take, ...takes.filter(item => item.id !== take.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  refreshTakes();
}

async function saveTake() {
  if (!activeTake || takeSaved) return true;
  if (libraryBusy) return false;
  libraryBusy = true;
  const take = activeTake;
  renderControls();
  try {
    await library.finishDraft(take.id, take);
    saveIntoList(take);
    if (activeTake === take) setTake(take, true);
    notice("Recording saved in this browser.");
    return true;
  } catch (error) {
    notice(storageError(error), "error");
    return false;
  } finally {
    libraryBusy = false;
    renderControls();
  }
}

async function protectTake(keepUntilSuccess = false) {
  if (!activeTake || takeSaved) return true;
  const { action } = await ask({
    title: "Keep this recording?",
    message: keepUntilSuccess ? "Save the current take or replace it when your next recording succeeds." :
      "Save or discard your current recording before opening another recording.",
    actions: [
      { action: "save", label: "Save and Continue" },
      { action: "discard", label: keepUntilSuccess ? "Replace on Success" : "Discard and Continue", danger: true },
      { action: "cancel", label: "Cancel" },
    ],
  });
  if (action === "save") return saveTake();
  if (action !== "discard") return false;
  if (!keepUntilSuccess) { await removeDraft(activeTake.id); setTake(null); }
  return true;
}

function changeSubtitleOffset(value) {
  if (Number.isFinite(value)) subtitleOffset = clamp(Math.round(value), -MAX_SUBTITLE_OFFSET_MS, MAX_SUBTITLE_OFFSET_MS);
  $("subtitle-offset").value = subtitleOffset;
  renderDialogue(true);
  void flushProject();
}

async function loadFiles(videoFile, subtitlesFile, soundtrack) {
  if (!ready()) return;
  navigationBusy = true;
  controls.close();
  renderControls();
  try {
    await loadedLibrary;
    await flushProject();
    notice("");
    const errors = [];
    if (subtitlesFile) {
      try {
        $("search-dialogue").value = "";
        $("bookmarked-only").checked = false;
        $("filters").hidden = true;
        const subtitles = await readSubtitles(subtitlesFile);
        subtitleSource = subtitles.source;
        timeline = new CueTimeline(subtitles.cues);
        if (subtitles.skipped) errors.push("Skipped " + subtitles.skipped + " malformed cues.");
      } catch (error) { errors.push(error.message); }
    }
    if (videoFile) {
      player.stop();
      videoSource = null;
      reference.reset();
      try { videoSource = await localVideo.open(videoFile); } catch (error) { errors.push(error.message); }
    }
    restoreProject({ restorePosition: Boolean(videoFile) });
    if (videoFile && videoSource) void reference.open(videoFile);
    if (soundtrack || pendingAudio) await openExternal(soundtrack || pendingAudio);
    if (errors.length) notice(errors.join(" "), "error");
    void flushProject();
  } finally {
    navigationBusy = false;
    renderSources();
    renderControls();
  }
}

function togglePlayback() {
  if (!$("play").disabled) player.toggle();
}

function compare(kind) {
  if (!ready() || !sameSource(activeTake, videoSource)) return;
  controls.close();
  reviewing = true;
  notice("");
  if (kind === "sequence" && comparison && player.run === comparison) {
    player.stop();
    return;
  }
  audio.muted = false;
  audio.volume = settings.volume;
  void player.compare(activeTake.range, activeTake, kind, settings.compareGap);
  comparison = kind === "sequence" ? player.run : null;
  renderControls();
}
function playVoice() {
  if (!ready() || !activeTake) return;
  controls.close();
  reviewing = true;
  notice("");
  audio.muted = false;
  audio.volume = settings.volume;
  void player.voiceOnly(activeTake);
}

function cancelMicrophone(message = "", kind = "") {
  if (!mic) return;
  const old = mic;
  mic = null;
  old.capture?.cancel();
  old.controller.abort();
  old.session?.close();
  clearTimeout(old.timer);
  clearInterval(old.elapsed);
  $("mic-level").value = 0;
  void old.wake?.release().catch(() => {});
  if (old.kind === "record") player.stop();
  if (message) notice(message, kind);

  renderControls();
}

function stopEverything() {
  cancelMicrophone();
  player.stop();
}

function requestMic(state) {
  return microphone.acquire(state.controller.signal, {
    deviceId: microphoneDevice,
    level: value => { $("test-level").value = $("mic-level").value = value; },
    interrupted: message => {
      if (mic === state) state.capture ? stopRecording(message) : cancelMicrophone(message, "error");
    },
  });
}

async function testMicrophone() {
  if (mic?.kind === "test") { cancelMicrophone("Microphone test ended."); return; }
  if (mic || navigationBusy) return;
  player.stop();
  notice("");
  const state = { kind: "test", controller: new AbortController() };
  mic = state;

  renderControls();
  try {
    state.session = await requestMic(state);
    if (mic !== state) return;
    void refreshMicrophones();
    state.timer = setTimeout(() => cancelMicrophone("Microphone test ended."), 8000);
  } catch (error) {
    if (mic === state) cancelMicrophone(error.message, "error");
  }
}

async function checkSpace() {
  try {
    const estimate = await navigator.storage?.estimate();
    if (estimate && estimate.quota - estimate.usage < 64 * 1024 * 1024) {
      notice("Low storage. Stop and download your recording soon.", "error");
    }
  } catch { /* Storage estimates are optional. */ }
}

async function wake(state) {
  try {
    const lock = await navigator.wakeLock?.request("screen");
    if (mic === state) state.wake = lock;
    else await lock?.release();
  } catch { /* Recording does not depend on a wake lock. */ }
}

async function removeDraft(id) {
  try { await library.finishDraft(id); }
  catch { notice("Could not remove temporary data. Check Saved Recordings.", "error"); }
}

function checkpoint(state, blob, sequence) {
  const { capture, take } = state;
  if (!capture.timeline || state.storageFailed) return;
  const header = {
    ...take, mimeType: blob.type || capture.recorder.mimeType, range: { ...capture.range },
    timeline: capture.timeline.map(point => ({ ...point })), rate: capture.timeline[0].rate,
    durationMs: Math.max(1, Math.round(capture.elapsed())), onsetMs: capture.onsetMs,
    startupMs: Math.round(capture.startedAt - capture.requestedAt),
  };
  state.writes = state.writes.then(async () => {
    if (state.storageFailed) return;
    try {
      await library.appendChunk(header, sequence, blob);
    } catch (error) {
      state.storageFailed = true;
      if (mic === state) stopRecording(storageError(error));
    }
  });
  if (sequence % 30 === 29) void checkSpace();
}

async function startRecording(mode, retake) {
  if (!videoSource || !ready() || mic || reference.busy || (video.ended && !retake)) return;
  const requested = retake?.range.start ?? video.currentTime;
  navigationBusy = true;
  let approved;
  try { approved = await protectTake(true); }
  finally { navigationBusy = false; }
  if (!approved || reference.busy) { renderControls(); return; }
  const previous = takeSaved ? null : activeTake;
  controls.close();
  player.stop({ keepVideo: !retake && !player.run });
  notice("");
  const { referenceType, referenceLanguage } = reference.info();
  const take = createTake({
    video: videoSource, subtitle: subtitleSource, mode, recordingRange: "free",
    referenceType, referenceLanguage, externalOffsetMs: referenceType === "external" ? externalOffsetMs : 0,
  });
  const state = { kind: "record", mode, take, controller: new AbortController(), writes: Promise.resolve() };
  mic = state;
  text("elapsed", "0:00");
  renderControls();
  try {
    void checkSpace();
    // Hold the requested frame during a permission prompt. With an already
    // granted input keep playback running unless opening the device stalls.
    if (!video.paused) {
      let granted = false;
      try { granted = (await navigator.permissions.query({ name: "microphone" })).state === "granted"; } catch { /* Prompt. */ }
      if (!granted) video.pause();
    }
    state.session = await requestMic(state);
    if (mic !== state) return;
    void wake(state);
    void refreshMicrophones();
    if (Math.abs(video.currentTime - requested) > .08 || retake) {
      if (retake) video.pause();
      await seekTo(video, requested, state.controller.signal);
    }
    const capture = state.capture = new VoiceCapture(state.session.stream, {
      onInterrupt: message => { if (mic === state) stopRecording(message); },
      onChunk: (blob, sequence) => checkpoint(state, blob, sequence),
    });
    state.elapsed = setInterval(() => text("elapsed", formatTime(capture.elapsed() / 1000)), 180);
    const played = await player.record(null, { capture, mode, free: true });
    if (mic !== state || !played) return;
    state.finishing = true;
    renderControls();
    const finished = capture.finish();
    state.session.close();
    const recorded = await finished;
    await state.writes;
    const { range, timeline, stopReason } = capture;
    const result = { ...take, ...recorded, range, rate: timeline[0].rate, timeline };
    setTake(result);
    try {
      await checkVoiceBlob(recorded.blob, state.controller.signal);
      if (previous) await removeDraft(previous.id);
    } catch { state.warning = "This browser could not verify playback. Download the recording to keep it."; }
    if (state.storageFailed) state.warning = "Temporary storage unavailable. Download your recording before leaving.";
    if (stopReason || state.warning) notice(state.warning || "Recording stopped because the " + stopReason + ".", "error");
    void flushProject();
  } catch (error) {
    if (mic === state && error.name !== "AbortError") notice(error.message + " Check Saved Recordings for recoverable audio.", "error");
  } finally {
    if (mic === state) cancelMicrophone();
  }
}

function stopRecording(warning) {
  if (!capturing() || mic.finishing) return;
  mic.warning = warning;
  if (!player.finishRecording()) cancelMicrophone(warning || "Recording cancelled.");
}
async function modifyTake(take, changes) {
  if (libraryBusy) return;
  libraryBusy = true;
  renderControls();
  try {
    const updated = { ...take, ...changes };
    await library.updateTake(take.id, changes);
    saveIntoList(updated);
    if (activeTake?.id === updated.id) setTake(updated, true);
    return updated;
  } catch (error) {
    notice(storageError(error), "error");
  } finally {
    libraryBusy = false;
    renderControls();
  }
}

async function changeVoiceOffset(value) {
  if (!activeTake || !Number.isFinite(value) || mic?.kind === "record") {
    $("voice-offset").value = activeTake?.offsetMs ?? 0;
    return;
  }
  player.stop();
  const offsetMs = clamp(Math.round(value), -MAX_VOICE_OFFSET_MS, MAX_VOICE_OFFSET_MS);
  if (takeSaved) await modifyTake(activeTake, { offsetMs });
  else setTake({ ...activeTake, offsetMs });
  $("voice-offset").value = activeTake?.offsetMs ?? 0;
}

function downloadTake(take) {
  if (take) download(take.blob, recordingFilename(take.label || take.video.name + " take", take.mimeType));
}

async function discardTake() {
  if (!activeTake) return;
  if (!takeSaved) {
    const { action } = await ask({
      title: "Discard this take?", message: "Discarding removes this unsaved recording from the current tab.",
      actions: [{ action: "discard", label: "Discard Recording", danger: true }, { action: "cancel", label: "Keep Take" }],
    });
    if (action !== "discard") return;
    await removeDraft(activeTake.id);
  }
  player.stop();
  controls.close();
  setTake(null);
}

async function relinkTake() {
  const take = activeTake;
  const source = videoSource;
  if (!take || !plausibleSource(take, source)) return;
  const { action } = await ask({
    title: "Relink this take?",
    message: "Associate this recording with " + source.name + " (" + formatTime(source.duration) + "). Its saved time range will stay the same.",
    actions: [{ action: "relink", label: "Relink" }, { action: "cancel", label: "Cancel" }],
  });
  if (action !== "relink" || source !== videoSource || take !== activeTake) return;
  player.stop();
  if (takeSaved) {
    if (!await modifyTake(take, { video: source })) return;
  } else setTake({ ...take, video: source });
  controls.close();
  renderControls();
}

async function selectTake(take, saved, voice = false) {
  if (!ready() || (take.id !== activeTake?.id && !await protectTake())) return;
  player.stop();
  $("saved-takes").close();
  setTake(take, saved);
  if (voice) playVoice();
  else if (sameSource(take, videoSource)) video.currentTime = take.range.start;
  else notice("Open " + take.video.name + " for video playback or choose My Voice Only.");
}

async function listDrafts() {
  try {
    drafts = await library.getAll("drafts");
    $("draft-list").replaceChildren(...drafts.map(draft => {
      const row = document.createElement("div");
      const recover = document.createElement("button");
      recover.textContent = "Review unsaved audio";
      recover.onclick = async () => {
        try {
          const take = activeTake?.id === draft.id ? activeTake : await library.recover(draft);
          await selectTake(take, false);
        } catch (error) { row.append(error.message); }
      };
      row.append(recover, " " + draft.video.name + " · " + formatTime(draft.durationMs / 1000));
      return row;
    }));
  } catch { notice("Unable to check temporary recordings.", "error"); }
}

async function deleteTakes(ids) {
  if (!ids.length || libraryBusy) return;
  const count = ids.length;
  const { action } = await ask({
    title: count === 1 ? "Delete saved take?" : "Delete saved takes?",
    message: "Remove " + count + (count === 1 ? " recording" : " recordings") + " from this browser’s library.",
    actions: [{ action: "delete", label: "Delete", danger: true }, { action: "cancel", label: "Cancel" }],
  });
  if (action !== "delete" || libraryBusy) return;
  libraryBusy = true;
  renderControls();
  try {
    await library.deleteTakes(ids);
    takes = takes.filter(take => !ids.includes(take.id));
    if (takeSaved && ids.includes(activeTake?.id)) {
      if (mic?.kind !== "record") player.stop();
      setTake(null);
    }
    refreshTakes();
    notice(count + (count === 1 ? " take deleted." : " takes deleted."));
  } catch (error) {
    notice(storageError(error), "error");
  } finally {
    libraryBusy = false;
    renderControls();
  }
}

const selectFile = (id, action) => $(id).addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) void action(file);
});
bind("open-video", () => $("video-file").click());
bind("open-subtitles", () => $("subtitle-file").click());
selectFile("video-file", file => loadFiles(file, null));
selectFile("subtitle-file", file => loadFiles(null, file));

bind("drop-video", () => $("video-file").click());
bind("browse-subtitles", () => $("subtitle-file").click());
bind("settings-button", () => {
  text("audio-preference", "Automatically prefer " + (languageName(settings.preferredAudioLanguage) ||
    settings.preferredAudioLanguage) + " audio");
  $("settings-dialog").showModal();
});
autoLanguage.onchange = () => updateSettings({ autoAudioLanguage: autoLanguage.checked });
for (const button of document.querySelectorAll("[data-close]")) button.onclick = () => button.closest("dialog").close();

bind("play", togglePlayback);
function volumeChange(volume, muted) {
  if (voiceOnly() || playback.phase === "dub") audio.muted = muted;
  else if (player.run && (playback.phase === "original" || mic?.mode === "along")) player.run.mute = muted;
  updateSettings({ volume, muted: player.run ? settings.muted : muted });
}
bind("mute", () => volumeChange(settings.volume || 1, $("mute").dataset.icon === "volume"));
for (const id of ["volume", "mobile-volume"]) {
  $(id).oninput = () => volumeChange(+$(id).value, false);
}
for (const speed of SPEEDS) $("speed").add(new Option(speed.toFixed(2) + "×", speed));
$("speed").onchange = () => updateSettings({ speed: +$("speed").value });
function seek(time) {
  const slider = $("seek");
  if (!slider.disabled) media().currentTime = clamp(time, +slider.min, +slider.max);
}
$("seek").oninput = () => seek(+$("seek").value);
bind("sub-earlier", () => changeSubtitleOffset(subtitleOffset - 100));
bind("sub-later", () => changeSubtitleOffset(subtitleOffset + 100));
bind("sub-reset", () => changeSubtitleOffset(0));
$("subtitle-offset").addEventListener("change", event => changeSubtitleOffset(event.target.valueAsNumber));
bind("voice-earlier", () => changeVoiceOffset((activeTake?.offsetMs ?? 0) - 50));
bind("voice-later", () => changeVoiceOffset((activeTake?.offsetMs ?? 0) + 50));
bind("voice-reset", () => changeVoiceOffset(0));
$("voice-offset").addEventListener("change", event => changeVoiceOffset(event.target.valueAsNumber));

bind("record", () => startRecording("dub"));
bind("record-along", () => startRecording("along"));
bind("record-again", () => activeTake && startRecording(activeTake.mode === "along" ? "along" : "dub", activeTake));
bind("test-microphone", testMicrophone);
$("microphone-device").addEventListener("change", event => {
  if (!mic) microphoneDevice = event.target.value;
});
navigator.mediaDevices?.addEventListener?.("devicechange", refreshMicrophones);

async function openExternal(file) {
  if (capturing()) return;
  if (!videoSource) {
    pendingAudio = file;
    renderSources();
    return;
  }
  pendingAudio = null;
  if (await reference.useExternal(file)) {
    externalName = reference.external.name.slice(0, 600);
    renderReference();
    void flushProject();
  } else notice(reference.message, "error");
}

function changeExternalOffset(value) {
  if (!videoSource || !Number.isFinite(value) || mic?.kind === "record") {
    $("external-offset").value = externalOffsetMs;
    return;
  }
  externalOffsetMs = clamp(Math.round(value), -MAX_EXTERNAL_OFFSET_MS, MAX_EXTERNAL_OFFSET_MS);
  reference.setOffset(externalOffsetMs);
  $("external-offset").value = externalOffsetMs;
  void flushProject();
}

$("audio-track").addEventListener("change", event => void reference.select(event.target.value));
bind("load-external", () => $("external-file").click());
selectFile("external-file", openExternal);
bind("use-external", () => openExternal(reference.external));
bind("return-embedded", () => reference.returnToEmbedded());
bind("remove-external", async () => {
  externalName = null;
  await reference.removeExternal();
  renderReference();
  void flushProject();
});
bind("external-earlier", () => changeExternalOffset(externalOffsetMs - 50));
bind("external-later", () => changeExternalOffset(externalOffsetMs + 50));
bind("external-reset", () => changeExternalOffset(0));
$("external-offset").addEventListener("change", event => changeExternalOffset(event.target.valueAsNumber));

bind("stop-recording", () => stopRecording());
bind("continue", () => {
  player.stop();
  reviewing = false;
  renderControls();
  if (sameSource(activeTake, videoSource)) {
    video.currentTime = activeTake.range.end;
    if (activeTake.range.end < videoSource.duration) player.toggle();
  }
});
bind("original", () => compare("original"));
bind("my-dub", () => compare("dub"));
bind("voice-only", playVoice);
bind("compare", () => compare("sequence"));
bind("save-take", saveTake);
bind("download-take", () => downloadTake(activeTake));
bind("discard-take", discardTake);
bind("relink-take", relinkTake);

bind("takes-button", () => {
  void listDrafts();
  $("saved-takes").showModal();
});
$("take-filter").addEventListener("change", refreshTakes);
bind("delete-selected", () => deleteTakes([...selectedTakes]));
$("take-list").addEventListener("change", event => {
  const id = event.target.dataset.selectTake;
  if (!id) return;
  if (event.target.checked) selectedTakes.add(id);
  else selectedTakes.delete(id);
  $("delete-selected").disabled = selectedTakes.size === 0;
});
$("take-list").addEventListener("click", async event => {
  const button = event.target.closest("button[data-action]");
  const take = takes.find(item => item.id === button?.closest("[data-take]").dataset.take);
  if (!take || libraryBusy) return;
  switch (button.dataset.action) {
    case "use": return selectTake(take, true);
    case "voice": return selectTake(take, true, true);
    case "backup":
      try {
        const backup = await exportBackup({ scope: "recording", settings, projects: [], takes: [take] });
        download(backup.blob, "recording-" + take.id + ".json");
      } catch (error) {
        await ask({ title: "Backup unavailable", message: error.message + " Use Download for the original audio.",
          actions: [{ action: "close", label: "Close" }] });
      }
      return;
    case "download": return downloadTake(take);
    case "favorite": return modifyTake(take, { favorite: !take.favorite });
    case "delete": return deleteTakes([take.id]);
    case "rename": {
      const { action, value } = await ask({
        title: "Rename take", message: "Use a short label to identify this recording.",
        actions: [{ action: "rename", label: "Save Label" }, { action: "cancel", label: "Cancel" }],
        input: { label: "Take label", value: take.label },
      });
      if (action === "rename") await modifyTake(take, { label: value.trim().slice(0, 80) });
      break;
    }
  }
});

attachBackups({
  library, storage,
  getSettings: () => globalSettings,
  currentVideo: () => videoSource,
  flush: loadedLibrary.then(() => () => flushProject()),
  async apply(backup) {
    if (navigationBusy || libraryBusy) throw new Error("Finish the current library operation and try again.");
    navigationBusy = true;
    stopEverything();
    try {
      await flushProject();
      if (backup) {
        await library.importBackup(backup);
        if (backup.scope === "complete") {
          globalSettings = backup.preferences;
          settings = { ...globalSettings };
          try { writePreferences(storage, globalSettings); } catch { /* Preferences remain available in the current tab. */ }
        }
      } else {
        await library.reset();
        setTake(null);
        transcript.reset();
        try { resetPreferences(storage); } catch { /* The library reset has already completed. */ }
        globalSettings = { ...DEFAULTS };
        settings = { ...globalSettings };
        selectedTakes.clear();
        videoSource = null;
        subtitleSource = null;
        pendingAudio = null;
        timeline = new CueTimeline([]);
        externalName = null;
        externalOffsetMs = 0;
        reference.reset();
        localVideo.close();
      }
      await readLibrary();
      if (activeTake && takeSaved) {
        const importedTake = takes.find(take => take.id === activeTake.id);
        setTake(importedTake ?? activeTake, Boolean(importedTake));
      }

      restoreProject({ restorePosition: Boolean(backup) });
    } finally {
      navigationBusy = false;
      renderControls();
    }
  },
});

let frame;
function animate() {
  progress();
  frame = requestAnimationFrame(animate);
}
for (const element of [video, audio]) {
  for (const event of ["play", "pause", "ended", "seeked", "ratechange"]) {
    element.addEventListener(event, () => {
      renderControls();
      controls.show();
      cancelAnimationFrame(frame);
      if (!media().paused) animate();
    });
  }
}
video.addEventListener("timeupdate", () => {
  if (Math.abs(video.currentTime - storedPosition) > 1) scheduleProject();
});
video.addEventListener("pause", scheduleProject);
video.addEventListener("error", () => {
  if (!videoSource || navigationBusy) return;
  if (capturing()) stopRecording("Video playback failed.");
  else { player.stop(); notice("Video playback failed. Try a supported MP4 or WebM file.", "error"); }
});
for (const event of ["dragover", "drop"]) document.addEventListener(event, e => e.preventDefault());
document.addEventListener("drop", event => {
  const files = [...event.dataTransfer.files];
  const sound = file => file.type.startsWith("audio/") || /\.(mp3|m4a|wav|flac|aac|opus)$/i.test(file.name);
  void loadFiles(files.find(file => !sound(file) && !isSubtitle(file)), files.find(isSubtitle), files.find(sound));
});
function speedStep(step) {
  if (!$("speed").disabled) updateSettings({ speed: SPEEDS[clamp(SPEEDS.indexOf(settings.speed) + step, 0, SPEEDS.length - 1)] });
}
const shortcuts = {
  " ": togglePlayback, f: () => $("fullscreen").click(),
  ArrowLeft: () => seek(media().currentTime - 5), ArrowRight: () => seek(media().currentTime + 5),
  r: () => capturing() ? stopRecording() : startRecording("along"),
  d: () => startRecording("dub"), s: toggleSubs,
  v: () => compare("dub"), m: playVoice,
  "+": () => $("larger").click(), "-": () => $("smaller").click(),
  "[": () => speedStep(-1), "]": () => speedStep(1),
};
document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.altKey || event.metaKey ||
      document.querySelector("dialog[open]") || event.target.closest("input,select,textarea,[contenteditable]") ||
      (event.key === " " && event.target.closest("button,summary,a"))) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (!Object.hasOwn(shortcuts, key)) return;
  event.preventDefault();
  shortcuts[key]();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (mic?.kind === "test") cancelMicrophone();
    if (storeTimer) void flushProject();
  } else if (capturing()) void wake(mic);
});
window.addEventListener("beforeunload", event => {
  if (capturing() || (activeTake && !takeSaved)) {
    event.preventDefault();
    event.returnValue = true;
  }
});
window.addEventListener("pagehide", () => {
  void flushProject();
  leavingPage = true;
  if (capturing()) stopRecording();
  else stopEverything();
});
window.addEventListener("pageshow", () => { leavingPage = false; });

restoreProject();
void loadedLibrary.then(async () => {
  await listDrafts();
  if (drafts.length) notice("Unsaved audio is available in Saved Recordings.");
});
void refreshMicrophones();
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("./sw.js").catch(() => {
    notice("Offline setup did not finish. Reload while online to try again.", "error");
  });
}
