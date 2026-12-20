import { DEFAULTS, MODES, preferences, validatePreferences } from "./settings.js";
import { CueTimeline } from "./subtitles.js";
import { clamp, formatTime, MAX_EXTERNAL_OFFSET_MS, MAX_SUBTITLE_OFFSET_MS, MAX_VOICE_OFFSET_MS, practiceRange } from "./segments.js";
import { ReferenceAudio, languageName } from "./reference-audio.js";
import { PracticePlayer } from "./player.js";
import { Microphone, VoiceCapture, recordingFilename } from "./recording.js";
import { Library, createTake, plausibleSource, projectId, readPreferences, resetPreferences, sameSource, storageError, writePreferences } from "./storage.js";
import { LocalVideo, checkVoiceBlob, isSubtitle, readSubtitles } from "./local-media.js";
import { $, TranscriptView, ask, download, notice, renderTakes, text, toggleButton } from "./view.js";
import { attachBackups } from "./backup-view.js";

const video = $("video");
const audio = $("voice");
const localVideo = new LocalVideo(video);
const microphone = new Microphone();
const library = new Library();
const storage = (() => { try { return localStorage; } catch { return null; } })();
const settingFields = [...document.querySelectorAll("[data-setting]")];
const transcript = new TranscriptView((index, extend) => selectCue(index, extend));

let globalSettings = readPreferences(storage);
let settings = { ...globalSettings };
let projects = [];
let takes = [];
let selectedTakes = new Set();
let videoSource = null;
let subtitleSource = null;
let skippedCues = 0;
let timeline = new CueTimeline([]);
let selection = null;
let focusCue = null;
let rangeAnchor = null;
let bookmarks = new Set();
let subtitleOffset = 0;
let externalOffsetMs = 0;
let externalName = null;
let microphoneDevice = "";
let ownWordsRevealed = false;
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
let lastNavigationCue = null;

const instructions = {
  imitate: "Listen for rhythm and stress, then speak along with the original.",
  repeat: "Listen to the line, then say it aloud during your turn.",
  dub: "Match the character’s delivery while recording over the muted scene.",
  own: "Say what the character means in your own words over the muted scene.",
};

const reference = new ReferenceAudio(video, $("reference-audio"), {
  preferences: () => settings,
  onChange: renderReference,
  onLanguage: preferredAudioLanguage => updateSettings({ preferredAudioLanguage }),
  locked: () => mic?.kind === "record",
  onPlaybackError: () => {
    if (mic?.kind === "record") cancelMicrophone("The reference audio failed. The previous take is still available.", "error");
  },
});

const player = new PracticePlayer(video, audio, {
  reference,
  settings: () => settings,
  onState: state => { playback = state; renderActivity(); renderControls(); },
  onError: message => notice(message, "error"),
});

const cues = () => timeline.cues;
const concealed = () => settings.mode === "own" && !ownWordsRevealed;
const segment = () => practiceRange(selection, cues(), videoSource?.duration, subtitleOffset, settings.before, settings.after);
const comparisonRange = () => sameSource(activeTake, videoSource) ? activeTake.range : segment();

function currentCue() {
  const playingCue = timeline.activeAt(video.currentTime, subtitleOffset).at(-1)?.index;
  if (!video.paused && playingCue !== undefined) return playingCue;
  if (selection?.type === "cues" && focusCue !== null) return focusCue;
  return playingCue ?? focusCue ?? (cues().length ? 0 : null);
}

function formatRange(range) {
  return formatTime(range.start, true) + "–" + formatTime(range.end, true);
}

function renderDialogue() {
  const hidden = concealed();
  const active = videoSource ? timeline.activeAt(video.currentTime, subtitleOffset) : [];
  transcript.active(active, settings.autoScroll && !video.paused && !$("search-dialogue").value && !$("bookmarked-only").checked);
  const preferred = !video.paused ? active.at(-1)?.index ?? currentCue() : currentCue();
  if (preferred === null) text("line-info", "Current dialogue");
  else text("line-info", "Line " + (preferred + 1) + " of " + cues().length);
  const overlay = active.map(cue => cue.text).join("\n");
  $("subtitle-overlay").hidden = hidden || !settings.subtitles || !overlay;
  text("subtitle-overlay", hidden || !settings.subtitles ? "" : overlay);
  const prompt = cues().length ? cues()[preferred]?.text || "Select a subtitle line." :
    "Load subtitles to practice a line, or use Set A and Set B to mark a segment.";
  text("current-dialogue", hidden ? "Dialogue hidden for Own Words Challenge." :
    (!video.paused && overlay ? overlay : prompt));
  $("reveal-dialogue").hidden = settings.mode !== "own";
  text("reveal-dialogue", ownWordsRevealed ? "Hide Dialogue" : "Reveal Dialogue");
}

function renderTranscript() {
  $("search-dialogue").hidden = concealed();
  transcript.build(cues(), {
    search: $("search-dialogue").value, bookmarks, bookmarkedOnly: $("bookmarked-only").checked, hidden: concealed(),
  });
  transcript.select(selection, bookmarks);
  renderDialogue();
}

function renderSettings() {
  for (const field of settingFields) {
    const value = settings[field.dataset.setting];
    if (field.type === "checkbox") field.checked = value;
    else field.value = value;
  }
  $("subtitle-offset").value = subtitleOffset;
  text("audio-preference", "Automatically prefer " + (languageName(settings.preferredAudioLanguage) ||
    settings.preferredAudioLanguage) + " audio");
  $("voice-offset").value = activeTake?.offsetMs ?? 0;
  text("mode-instruction", instructions[settings.mode]);
  renderControls();
}

function renderControls() {
  const range = segment();
  const current = currentCue();
  lastNavigationCue = current;
  const ready = Boolean(videoSource);
  const locked = navigationBusy || libraryBusy;
  const capturing = mic?.kind === "record";
  const activity = playback.phase !== "idle";
  const canDub = sameSource(activeTake, videoSource);
  const mark = current !== null && bookmarks.has(current);
  const playsVoice = playback.phase === "voice";
  const canPlay = !locked && !capturing && (ready || playsVoice || activity);
  const canChangeScene = !locked && ready && !capturing;
  const canRecord = canChangeScene && !mic && !reference.busy;
  const free = settings.recordingRange === "free";
  const lockedAudio = !canChangeScene;
  const disabled = {
    "open-video": locked, "open-subtitles": locked, "play-segment": !canPlay,
    "replay-segment": !canChangeScene || !range, "stop-activity": !activity && !mic && video.paused,
    "full-video": !canChangeScene, loop: capturing, repeats: capturing, speed: capturing,
    mode: locked || capturing, mute: capturing, "toggle-subtitles": concealed(),
    previous: locked || current === null || current <= 0,
    next: locked || current === null || current >= cues().length - 1,
    "set-a": !canChangeScene, "set-b": !canChangeScene,
    bookmark: locked || current === null, "range-start": locked || current === null,
    "range-end": locked || current === null || rangeAnchor === null,
    record: !canRecord || (!range && !(canDub && activeTake.recordingRange !== "free")),
    "record-along": !canRecord || (free ? video.ended : !range && !(canDub && activeTake.recordingRange !== "free")),
    "record-again": !canRecord || !canDub, "recording-range": locked || capturing,
    "microphone-device": Boolean(mic) || locked, "test-microphone": locked || capturing,
    "audio-track": lockedAudio || reference.options.length === 0, "load-external": lockedAudio,
    "use-external": lockedAudio, "return-embedded": lockedAudio, "remove-external": lockedAudio,
    "original-volume": locked || capturing, "external-offset": lockedAudio,
    "external-earlier": lockedAudio, "external-later": lockedAudio, "external-reset": lockedAudio,
    "stop-recording": mic?.finishing || mic?.capture?.state !== "recording",
    original: !canChangeScene || !comparisonRange(), "my-dub": !canChangeScene || !canDub,
    "voice-only": locked || capturing || !activeTake, compare: !canChangeScene || !canDub,
    "save-take": takeSaved || locked || capturing, "download-take": !activeTake,
    "discard-take": locked || capturing, "relink-take": !plausibleSource(activeTake ?? {}, videoSource) || locked || capturing,
    "voice-settings": locked || capturing,
  };
  for (const [id, value] of Object.entries(disabled)) $(id).disabled = Boolean(value);
  const paused = playback.paused ?? (playsVoice ? audio.paused : (activity ? false : video.paused));
  text("play-segment", (activity || !video.paused) ? (paused ? "Resume" : "Pause") : (range ? "Play Segment" : "Play Video"));
  text("record", settings.mode === "own" ? "Record Own Words" : "Record Dub");
  text("test-microphone", mic?.kind === "test" ? "Stop Mic Test" : "Test Microphone");
  $("stop-recording").hidden = !capturing || mic.finishing || mic.capture?.state !== "recording";
  $("cancel-recording").hidden = !capturing;
  $("level-label").hidden = !mic;
  $("voice-settings").hidden = !activeTake;
  $("active-take").hidden = !activeTake;
  $("relink-take").hidden = !activeTake || !videoSource || canDub;
  text("save-take", takeSaved ? "Saved" : "Save Recording");
  text("discard-take", takeSaved ? "Close Take" : "Discard Recording");
  text("take-info", activeTake ? [
    activeTake.label || (takeSaved ? "Saved take" : "Unsaved take"),
    activeTake.video.name, formatRange(activeTake.range),
    activeTake.mode === "along" ? "Record Along · " + (activeTake.recordingRange === "free" ? "Free Recording" : "Selected Scene") +
      " · " + (activeTake.rate ?? 1).toFixed(2) + "×" : "",
    canDub ? "" : "Open the source video for comparison",
  ].filter(Boolean).join(" · ") : "");
  toggleButton("bookmark", mark, mark ? "Remove Bookmark" : "Bookmark Line");
  toggleButton("loop", settings.loop, settings.loop ? "Loop On" : "Loop Off");
  toggleButton("mute", settings.muted, settings.muted ? "Original Muted" : "Mute Original");
  toggleButton("toggle-subtitles", !settings.subtitles, settings.subtitles ? "Hide Subtitles" : "Show Subtitles");
  let description = range ? formatRange(range) : "No segment selected";
  if (selection?.type === "manual") {
    description = ["A " + formatTime(selection.start, true), "B " + formatTime(selection.end, true)].join(" · ");
    if (!range && selection.start !== null && selection.end !== null) description += " · Set B after A within 120 seconds";
  } else if (selection?.type === "cues" && !ready) description = "Open a video to play the selected lines";
  else if (selection?.type === "cues" && !range) description = "Select lines within the video and a 120-second range";
  if (rangeAnchor !== null) description += " · Range start at line " + (rangeAnchor + 1);
  text("segment-info", description);
}

function renderActivity() {
  const { phase, seconds, cycle, cycles, paused } = playback;
  let label = {
    idle: video.paused ? "Ready" : "Playing video",
    loading: "Preparing media", listen: "Listen", turn: "Your turn",
    gap: "Next repetition", countdown: "Get ready", recording: "Recording",
    original: "A · Original", dub: "B · My Dub", "compare-gap": "Switching to My Dub", voice: "My Voice Only",
  }[phase];
  let visualPhase = phase;
  if (phase === "idle" && mic) {
    label = mic.finishing ? "Finishing recording" : mic.kind === "record" ? "Preparing microphone" :
      mic.session ? "Testing microphone" : "Waiting for microphone";
    visualPhase = mic.finishing ? "finalizing" : mic.kind === "test" && mic.session ? "mic-test" : "mic-request";
  }
  if (mic?.kind === "record" && ["recording", "countdown"].includes(phase)) {
    label += (mic.mode === "along" ? " Along" : mic.mode === "own" ? " Own Words" : " Dub") +
      " · " + mic.reference.label + (mic.mode === "along" ? "" : " muted");
  }
  audio.hidden = phase !== "voice";
  if (paused) label += " · Paused";
  if (cycle && cycles > 1) label += " · " + (Number.isFinite(cycles) ? cycle + "/" + cycles : "Repeat " + cycle);
  if (seconds !== undefined) label += " · " + seconds + " s";
  $("activity").dataset.phase = visualPhase;
  text("activity", label);
  $("countdown").hidden = phase !== "countdown";
  text("countdown", phase === "countdown" ? String(seconds) : "");
}

function renderSources() {
  $("empty-video").hidden = Boolean(videoSource) || navigationBusy;
  text("video-info", videoSource ? videoSource.name + " · " + formatTime(videoSource.duration) : "No video loaded");
  text("subtitle-info", subtitleSource ? subtitleSource.name + " · " + cues().length + " usable lines" +
    (skippedCues ? " · Skipped " + skippedCues + " malformed cues" : "") : "No subtitles loaded");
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
  $("microphone-label").hidden = !devices.length && !microphoneDevice;
}

function refreshTakes() {
  const range = comparisonRange();
  const filter = $("take-filter").value;
  const shown = takes.filter(take => {
    if (filter === "favorite") return take.favorite;
    if (filter === "video") return sameSource(take, videoSource);
    if (filter === "segment") return sameSource(take, videoSource) && range &&
      Math.abs(take.range.start - range.start) < 0.005 && Math.abs(take.range.end - range.end) < 0.005;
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
  notice("Saved data is unavailable in this browser. You can still practice and download new takes. " + error.message, "error");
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
  const track = match ?? subtitleOnly;
  settings = preferences(match?.settings ?? latestForVideo?.settings ?? settings);
  settings.autoAudioLanguage = globalSettings.autoAudioLanguage;
  settings.preferredAudioLanguage = globalSettings.preferredAudioLanguage;
  subtitleOffset = track?.subtitleOffset ?? 0;
  externalOffsetMs = latestForVideo?.externalOffsetMs ?? 0;
  externalName = reference.external?.name ?? latestForVideo?.externalName ?? null;
  $("external-offset").value = externalOffsetMs;
  reference.setOffset(externalOffsetMs);
  renderReference();
  bookmarks = new Set((track?.bookmarks ?? []).filter(index => cues()[index]));
  selection = match?.selection ?? (track?.selection?.type === "cues" ? track.selection : null);
  if (selection?.type === "cues" && (!cues()[selection.first] || !cues()[selection.last])) selection = null;
  if (!selection && cues().length) selection = { type: "cues", first: 0, last: 0 };
  focusCue = selection?.type === "cues" ? selection.first : null;
  rangeAnchor = null;
  if (restorePosition && videoSource) {
    video.currentTime = clamp(latestForVideo?.position ?? 0, 0, videoSource.duration);
    storedPosition = video.currentTime;
  }
  if (sameSource(activeTake, videoSource)) selection = { type: "manual", ...activeTake.range };
  if (settings.mode !== "own") ownWordsRevealed = false;
  player.applySettings();
  renderSources();
  renderSettings();
  renderTranscript();
  refreshTakes();
}

function updateSettings(changes) {
  const next = { ...settings, ...changes };
  if (!validatePreferences(next)) {
    renderSettings();
    return;
  }
  if (next.mode !== settings.mode) {
    player.stop();
    ownWordsRevealed = false;
  }
  settings = next;
  globalSettings = { ...globalSettings, ...changes };
  try { writePreferences(storage, globalSettings); } catch { /* Preferences remain available in this tab. */ }
  player.applySettings();
  renderSettings();
  if (Object.hasOwn(changes, "mode")) renderTranscript();
  else renderDialogue();
  if (["before", "after"].some(key => Object.hasOwn(changes, key)) && $("take-filter").value === "segment") refreshTakes();
  if (Object.hasOwn(changes, "autoAudioLanguage")) reference.setAutomatic(settings.autoAudioLanguage);
  void flushProject();
}

function setTake(take, saved = false) {
  activeTake = take;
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
    await library.putTake(take);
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
      "Save or discard your current recording before changing the practice selection.",
    actions: [
      { action: "save", label: "Save and Continue" },
      { action: "discard", label: keepUntilSuccess ? "Replace on Success" : "Discard and Continue", danger: true },
      { action: "cancel", label: "Keep Practicing" },
    ],
  });
  if (action === "save") return saveTake();
  if (action !== "discard") return false;
  if (!keepUntilSuccess) setTake(null);
  return true;
}

async function navigate(task, { protect = true } = {}) {
  if (navigationBusy || libraryBusy) return;
  navigationBusy = true;
  renderControls();
  try {
    if (protect && !await protectTake()) return;
    cancelMicrophone();
    player.stop();
    await task();
    void flushProject();
  } catch (error) {
    notice(error.message, "error");
  } finally {
    navigationBusy = false;
    renderSources();
    renderControls();
    renderDialogue();
  }
}

function selectCue(index, extend = false) {
  if (!cues()[index] || mic?.kind === "record") return;
  const anchor = extend ? (rangeAnchor ?? currentCue() ?? index) : index;
  const next = { type: "cues", first: Math.min(anchor, index), last: Math.max(anchor, index) };
  const changed = selection?.type !== "cues" || selection.first !== next.first || selection.last !== next.last;
  return navigate(() => {
    if (changed) setTake(null);
    selection = next;
    focusCue = index;
    if (extend) rangeAnchor = null;
    if (videoSource) video.currentTime = clamp(cues()[index].start + subtitleOffset / 1000, 0, videoSource.duration);
    transcript.select(selection, bookmarks);
    transcript.reveal(index);
    if ($("take-filter").value === "segment") refreshTakes();
  }, { protect: changed });
}

function stepCue(direction) {
  const index = currentCue();
  if (index !== null) return selectCue(index + direction);
}

function markBoundary(key) {
  if (!videoSource || mic?.kind === "record") return;
  const time = video.currentTime;
  return navigate(() => {
    setTake(null);
    const marks = selection?.type === "manual" ? selection : { type: "manual", start: null, end: null };
    selection = { ...marks, [key]: time };
    rangeAnchor = null;
    transcript.select(selection, bookmarks);
    if ($("take-filter").value === "segment") refreshTakes();
  });
}

function bookmarkLine() {
  const index = currentCue();
  if (index === null) return;
  if (bookmarks.has(index)) bookmarks.delete(index);
  else bookmarks.add(index);
  if ($("bookmarked-only").checked) renderTranscript();
  else transcript.select(selection, bookmarks);
  renderControls();
  void flushProject();
}

function changeSubtitleOffset(value) {
  if (!Number.isFinite(value)) {
    $("subtitle-offset").value = subtitleOffset;
    return;
  }
  if (mic?.kind === "record") return;
  player.stop();
  subtitleOffset = clamp(Math.round(value), -MAX_SUBTITLE_OFFSET_MS, MAX_SUBTITLE_OFFSET_MS);
  $("subtitle-offset").value = subtitleOffset;
  renderDialogue();
  renderControls();
  if ($("take-filter").value === "segment") refreshTakes();
  void flushProject();
}

async function loadFiles(videoFile, subtitlesFile) {
  if (!videoFile && !subtitlesFile) return;
  await loadedLibrary;
  return navigate(async () => {
    notice("");
    await flushProject();
    const errors = [];
    let changed = false;
    if (subtitlesFile) {
      try {
        const subtitles = await readSubtitles(subtitlesFile);
        subtitleSource = subtitles.source;
        skippedCues = subtitles.skipped;
        timeline = new CueTimeline(subtitles.cues);
        $("search-dialogue").value = "";
        $("bookmarked-only").checked = false;
        changed = true;
      } catch (error) { errors.push(error.message); }
    }
    if (videoFile) {
      videoSource = null;
      externalName = null;
      externalOffsetMs = 0;
      reference.reset();
      changed = true;
      renderSources();
      try { videoSource = await localVideo.open(videoFile); } catch (error) { errors.push(error.message); }
    }
    if (changed) restoreProject({ restorePosition: Boolean(videoFile) });
    if (videoFile && videoSource) void reference.open(videoFile);
    if (errors.length) notice(errors.join(" "), "error");
  });
}

function startPractice() {
  const range = segment();
  if (!range || navigationBusy || mic?.kind === "record") return;
  cancelMicrophone();
  notice("");
  void player.practice(range);
}

function playFullVideo() {
  if (!videoSource || navigationBusy || mic?.kind === "record") return;
  cancelMicrophone();
  player.stop();
  notice("");
  video.play().catch(error => {
    if (error.name !== "AbortError") notice("The browser could not start video playback.", "error");
  });
}

function togglePlayback() {
  if (mic?.kind === "record" || navigationBusy) return;
  if (player.run || !video.paused) player.toggle();
  else if (segment()) startPractice();
  else playFullVideo();
}

function compare(kind) {
  if (navigationBusy || mic?.kind === "record") return;
  if (kind !== "original" && !sameSource(activeTake, videoSource)) return;
  const range = comparisonRange();
  if (!range) return;
  cancelMicrophone();
  notice("");
  void player.compare(range, sameSource(activeTake, videoSource) ? activeTake : null, kind, settings.compareGap);
}

function playVoice(take) {
  if (!take || navigationBusy || mic?.kind === "record") return;
  cancelMicrophone();
  notice("");
  void player.voiceOnly(take);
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
  $("elapsed").hidden = true;
  if (old.kind === "record") player.stop();
  if (message) notice(message, kind);
  renderActivity();
  renderControls();
}

function stopEverything() {
  cancelMicrophone();
  player.stop();
}

function requestMic(state) {
  return microphone.acquire(state.controller.signal, {
    deviceId: microphoneDevice,
    level: value => { $("mic-level").value = value; },
    interrupted: message => {
      if (mic === state) cancelMicrophone(message, "error");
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
  renderActivity();
  renderControls();
  try {
    state.session = await requestMic(state);
    if (mic !== state) return;
    void refreshMicrophones();
    renderActivity();
    notice("Speak into the microphone and watch the level. The test ends after eight seconds.");
    state.timer = setTimeout(() => cancelMicrophone("Microphone test ended."), 8000);
  } catch (error) {
    if (mic === state) cancelMicrophone(error.message, "error");
  }
}

async function startRecording(kind = "dub", retake = null) {
  const free = kind === "along" && (retake?.recordingRange ?? settings.recordingRange) === "free";
  const sameVideoTake = sameSource(activeTake, videoSource) && activeTake.recordingRange !== "free";
  const range = retake ? { start: retake.range.start, end: retake.sceneEnd ?? retake.range.end } :
    segment() ?? (sameVideoTake ? activeTake.range : null);
  if (!videoSource || (!free && !range) || (free && video.ended && !retake) ||
      mic || reference.busy || navigationBusy || libraryBusy) return;
  if (typeof MediaRecorder !== "function") {
    notice("This browser does not support microphone recording. You can still use the listening modes.", "error");
    return;
  }
  navigationBusy = true;
  renderControls();
  let approved;
  try {
    approved = await protectTake(true);
  } finally {
    navigationBusy = false;
  }
  if (!approved || reference.busy) { renderControls(); return; }
  const mode = kind === "along" ? "along" : (retake?.mode ?? (settings.mode === "own" ? "own" : "dub"));
  if (mode !== "along" && settings.mode !== mode) updateSettings({ mode });
  const source = videoSource;
  const subtitle = subtitleSource;
  const keepVideo = free && !retake && !video.paused && !player.run?.mute;
  player.stop({ keepVideo });
  notice("");
  const state = { kind: "record", mode, reference: reference.info(), controller: new AbortController() };
  mic = state;
  renderActivity();
  renderControls();
  try {
    state.session = await requestMic(state);
    if (mic !== state) return;
    void refreshMicrophones();
    state.capture = new VoiceCapture(state.session.stream, {
      onInterrupt: message => { if (mic === state) cancelMicrophone(message, "error"); },
    });
    state.elapsed = setInterval(() => {
      const started = state.capture.startedAt;
      if (started === null || state.finishing) return;
      $("elapsed").hidden = false;
      text("elapsed", formatTime(Math.max(0, (performance.now() - started) / 1000)));
      $("stop-recording").hidden = state.capture.state !== "recording";
      $("stop-recording").disabled = state.capture.state !== "recording";
    }, 110);
    const played = await player.record(range, {
      countdown: settings.countdown, capture: state.capture, mode, free, rate: retake?.rate,
      start: free ? retake?.range.start : undefined,
    });
    if (mic !== state || !played) return;
    state.finishing = true;
    renderActivity();
    renderControls();
    const finished = state.capture.finish();
    state.session.close();
    const recorded = await finished;
    if (mic !== state) return;
    await checkVoiceBlob(recorded.blob, state.controller.signal);
    if (mic !== state) return;
    const { range: captured, rate, stopReason } = state.capture;
    const { referenceType, referenceLanguage } = state.reference;
    setTake(createTake({
      ...recorded, video: source, subtitle, range: captured, rate, mode, referenceType, referenceLanguage,
      recordingRange: free ? "free" : "scene", externalOffsetMs: referenceType === "external" ? externalOffsetMs : 0,
      ...(!free && captured.end < range.end ? { sceneEnd: range.end } : {}),
    }));
    notice((stopReason ? "Recording stopped because the " + stopReason + ". " : "") +
      "Take ready. Listen to it, compare it with the original, or save it.");
  } catch (error) {
    if (mic === state && error.name !== "AbortError") notice(error.message, "error");
  } finally {
    if (mic === state) cancelMicrophone();
  }
}

function stopRecording() {
  if (mic?.finishing || mic?.capture?.state !== "recording") return;
  if (!player.finishRecording()) cancelMicrophone("The scene had not started. Record again to capture a take.");
}

function recordShortcut() {
  if (mic?.kind !== "record") return startRecording();
  if (mic.finishing) return;
  if (mic.capture?.state === "recording") stopRecording();
  else cancelMicrophone("Recording cancelled.");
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
  }
  player.stop();
  setTake(null);
  if ($("take-filter").value === "segment") refreshTakes();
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
  selection = { type: "manual", ...take.range };
  video.currentTime = take.range.start;
  renderControls();
  transcript.select(selection, bookmarks);
  void flushProject();
  notice("Take relinked to the open video.");
}

function useForComparison(take) {
  return navigate(() => {
    setTake(take, true);
    if (sameSource(take, videoSource)) {
      selection = { type: "manual", ...take.range };
      video.currentTime = take.range.start;
      transcript.select(selection, bookmarks);
      notice("Take selected for comparison.");
    } else {
      notice("Open " + take.video.name + " to compare this take. You can play Voice Only now.");
    }
    $("activity").scrollIntoView({ block: "nearest" });
    if ($("take-filter").value === "segment") refreshTakes();
  }, { protect: activeTake?.id !== take.id });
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

for (const id of ["loop-gap", "speaking-gap", "compare-gap"]) {
  for (const seconds of [0, 0.5, 1, 2, 3]) $(id).add(new Option(seconds + " s", seconds));
}
for (const field of settingFields) {
  field.addEventListener("change", () => {
    const key = field.dataset.setting;
    if (mic?.kind === "record" && key !== "subtitles") {
      renderSettings();
      return;
    }
    let value = field.value;
    if (field.type === "checkbox") value = field.checked;
    else if (typeof DEFAULTS[key] === "number" && value !== "continuous") value = field.value ? Number(value) : NaN;
    updateSettings({ [key]: value });
  });
}

const bind = (id, action) => $(id).addEventListener("click", action);
const selectFile = (id, action) => $(id).addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) void action(file);
});
bind("open-video", () => $("video-file").click());
bind("open-subtitles", () => $("subtitle-file").click());
selectFile("video-file", file => loadFiles(file, null));
selectFile("subtitle-file", file => loadFiles(null, file));
bind("settings-button", () => { renderSettings(); $("settings-dialog").showModal(); });
bind("voice-settings", () => { renderSettings(); $("voice-dialog").showModal(); });
for (const button of document.querySelectorAll("[data-close]")) button.addEventListener("click", () => button.closest("dialog").close());

bind("play-segment", togglePlayback);
bind("replay-segment", startPractice);
bind("stop-activity", stopEverything);
bind("full-video", playFullVideo);
bind("previous", () => stepCue(-1));
bind("next", () => stepCue(1));
bind("set-a", () => markBoundary("start"));
bind("set-b", () => markBoundary("end"));
bind("loop", () => updateSettings({ loop: !settings.loop }));
bind("mute", () => updateSettings({ muted: !settings.muted }));
bind("toggle-subtitles", () => updateSettings({ subtitles: !settings.subtitles }));
bind("reveal-dialogue", () => {
  ownWordsRevealed = !ownWordsRevealed;
  renderTranscript();
  renderControls();
});
bind("range-start", () => { rangeAnchor = currentCue(); renderControls(); });
bind("range-end", () => selectCue(currentCue(), true));
bind("bookmark", bookmarkLine);
$("search-dialogue").addEventListener("input", renderTranscript);
$("bookmarked-only").addEventListener("change", renderTranscript);

bind("sub-earlier", () => changeSubtitleOffset(subtitleOffset - 100));
bind("sub-later", () => changeSubtitleOffset(subtitleOffset + 100));
bind("sub-reset", () => changeSubtitleOffset(0));
$("subtitle-offset").addEventListener("change", event => changeSubtitleOffset(event.target.valueAsNumber));
bind("voice-earlier", () => changeVoiceOffset((activeTake?.offsetMs ?? 0) - 50));
bind("voice-later", () => changeVoiceOffset((activeTake?.offsetMs ?? 0) + 50));
bind("voice-reset", () => changeVoiceOffset(0));
$("voice-offset").addEventListener("change", event => changeVoiceOffset(event.target.valueAsNumber));

bind("record", () => startRecording());
bind("record-along", () => startRecording("along"));
bind("record-again", () => activeTake && startRecording(activeTake.mode === "along" ? "along" : "dub", activeTake));
bind("test-microphone", testMicrophone);
$("microphone-device").addEventListener("change", event => {
  if (!mic) microphoneDevice = event.target.value;
});
navigator.mediaDevices?.addEventListener?.("devicechange", refreshMicrophones);

async function openExternal(file) {
  if (navigationBusy || mic?.kind === "record") return;
  if (await reference.useExternal(file)) {
    externalName = reference.external.name.slice(0, 600);
    renderReference();
    void flushProject();
  }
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
bind("stop-recording", stopRecording);
bind("cancel-recording", () => cancelMicrophone("Recording cancelled."));
bind("original", () => compare("original"));
bind("my-dub", () => compare("dub"));
bind("voice-only", () => playVoice(activeTake));
bind("compare", () => compare("sequence"));
bind("save-take", saveTake);
bind("download-take", () => downloadTake(activeTake));
bind("discard-take", discardTake);
bind("relink-take", relinkTake);

bind("takes-button", () => {
  const section = $("saved-takes");
  section.open = !section.open;
  if (section.open) section.scrollIntoView({ block: "nearest" });
});
$("saved-takes").addEventListener("toggle", () => $("takes-button").setAttribute("aria-expanded", String($("saved-takes").open)));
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
    case "use": return useForComparison(take);
    case "voice": return playVoice(take);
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
        if (backup.videoId === null) {
          globalSettings = backup.preferences;
          settings = { ...globalSettings };
          try { writePreferences(storage, globalSettings); } catch { /* Preferences remain available in the current tab. */ }
        }
      } else {
        await library.reset();
        setTake(null);
        try { resetPreferences(storage); } catch { /* The library reset has already completed. */ }
        globalSettings = { ...DEFAULTS };
        settings = { ...globalSettings };
        selectedTakes.clear();
        videoSource = null;
        subtitleSource = null;
        skippedCues = 0;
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
      ownWordsRevealed = false;
      restoreProject({ restorePosition: Boolean(backup) });
    } finally {
      navigationBusy = false;
      renderControls();
    }
  },
});

video.addEventListener("timeupdate", () => {
  renderDialogue();
  if (lastNavigationCue !== currentCue()) renderControls();
  if (Math.abs(video.currentTime - storedPosition) > 0.15) scheduleProject();
});
video.addEventListener("seeked", () => {
  renderDialogue();
  if (selection?.type !== "cues") renderControls();
});
video.addEventListener("play", () => {
  if (["loading", "voice", "turn", "gap", "countdown", "compare-gap"].includes(playback.phase) &&
      !player.run?.keepVideo) video.pause();
  renderActivity();
  renderControls();
});
video.addEventListener("pause", () => {
  renderActivity();
  renderControls();
  renderDialogue();
  scheduleProject();
});
video.addEventListener("volumechange", () => {
  if (!videoSource || navigationBusy) return;
  const runMute = player.run?.mute;
  const expectedMute = reference.hasSide || (runMute ?? settings.muted);
  const expectedVolume = runMute === true ? 0 : settings.volume;
  if (video.volume !== expectedVolume && runMute !== true && mic?.kind !== "record") {
    updateSettings({ volume: video.volume });
  } else if (video.muted !== expectedMute || video.volume !== expectedVolume) {
    if (reference.hasSide || runMute !== undefined || mic?.kind === "record") player.applySettings();
    else updateSettings({ muted: video.muted });
  }
});
video.addEventListener("ratechange", () => {
  if (player.run?.rate && video.playbackRate !== player.run.rate && mic?.kind !== "record") player.applySettings();
});
video.addEventListener("error", () => {
  if (!videoSource || navigationBusy) return;
  stopEverything();
  notice("Video playback failed. Reopen the file or try MP4 with H.264 video and AAC audio.", "error");
});

const layout = matchMedia("(max-width: 760px)");
const setLayout = () => {
  $("transcript").open = !layout.matches;
  $("playback-options").open = !layout.matches;
};
layout.addEventListener("change", setLayout);
setLayout();

let dragDepth = 0;
const fileDrag = event => [...(event.dataTransfer?.types ?? [])].includes("Files");
document.addEventListener("dragenter", event => {
  if (!fileDrag(event)) return;
  event.preventDefault();
  dragDepth += 1;
  document.body.classList.add("dragging");
});
document.addEventListener("dragleave", event => {
  if (!fileDrag(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove("dragging");
});
document.addEventListener("dragover", event => { if (fileDrag(event)) event.preventDefault(); });
document.addEventListener("drop", event => {
  if (!fileDrag(event)) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const files = [...event.dataTransfer.files];
  void loadFiles(files.find(file => !isSubtitle(file)), files.find(isSubtitle));
});

const shortcuts = {
  " ": togglePlayback, ArrowLeft: () => stepCue(-1), ArrowRight: () => stepCue(1),
  r: startPractice, l: () => $("loop").click(), m: () => $("mute").click(),
  s: () => $("toggle-subtitles").click(),
  d: recordShortcut, a: () => startRecording("along"), x: stopRecording, v: () => playVoice(activeTake),
  "1": () => compare("original"), "2": () => compare("dub"), "3": () => compare("sequence"),
  f: bookmarkLine, Escape: stopEverything,
};
document.addEventListener("keydown", event => {
  const path = event.composedPath();
  if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.altKey || event.metaKey ||
      document.querySelector("dialog[open]") ||
      path.some(node => node.matches?.("input, select, textarea, video, audio, [contenteditable]:not([contenteditable=false])")) ||
      (event.key === " " && path.some(node => node.matches?.("button, summary, a")))) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (!Object.hasOwn(shortcuts, key)) return;
  event.preventDefault();
  shortcuts[key]();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  if (mic) cancelMicrophone("The microphone stopped when the studio went into the background.");
  if (storeTimer) void flushProject();
});
window.addEventListener("pagehide", event => {
  void flushProject();
  leavingPage = true;
  stopEverything();
  if (!event.persisted) {
    reference.reset();
    localVideo.close();
  }
});
window.addEventListener("pageshow", () => { leavingPage = false; });

renderSettings();
renderSources();
renderReference();
renderTranscript();
renderActivity();
void refreshMicrophones();
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("./sw.js").catch(() => {
    notice("Offline setup did not finish. Reload while online to try again.", "error");
  });
}
