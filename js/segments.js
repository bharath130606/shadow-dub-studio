export const MAX_SEGMENT_SECONDS = 120;
export const MAX_VOICE_OFFSET_MS = 3000;
export const MAX_EXTERNAL_OFFSET_MS = 10000;
export const MAX_SUBTITLE_OFFSET_MS = 2_147_483_647;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function validRange(range, duration = Infinity, maxLength = MAX_SEGMENT_SECONDS) {
  if (!range) return false;
  const { start, end } = range;
  return Number.isFinite(start) && Number.isFinite(end) &&
    start >= 0 && end > start && end <= duration && end - start <= maxLength;
}

export function practiceRange(selection, cues, duration, offsetMs, before, after) {
  if (!selection || !Number.isFinite(duration) || duration <= 0) return null;
  if (selection.type === "manual") return validRange(selection, duration)
    ? { start: selection.start, end: selection.end } : null;
  if (selection.type !== "cues" || !cues[selection.first] || !cues[selection.last] ||
      selection.first > selection.last) return null;
  const offset = offsetMs / 1000;
  const first = cues[selection.first];
  let end = first.end;
  for (let i = selection.first + 1; i <= selection.last; i += 1) end = Math.max(end, cues[i].end);
  if (end + offset <= 0 || first.start + offset >= duration) return null;
  const range = {
    start: clamp(first.start + offset - before, 0, duration),
    end: clamp(end + offset + after, 0, duration),
  };
  return validRange(range, duration) ? range : null;
}

export function cycleCount(settings) {
  return settings.loop ? (settings.repeats === "continuous" ? Infinity : settings.repeats) : 1;
}

export function speakingWindow(range, speed, extra) {
  return (range.end - range.start) / speed + 1 + extra;
}

export function voiceTime(videoTime, start, onsetMs, offsetMs, rate = 1) {
  return (videoTime - start) / rate - (onsetMs + offsetMs) / 1000;
}

export function recordingOnset(captureStartedAt, videoStartedAt) {
  return Math.round(captureStartedAt - videoStartedAt);
}

export function formatTime(seconds, milliseconds = false) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const totalMs = Math.floor(seconds * 1000);
  const totalSeconds = Math.floor(totalMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const sec = String(totalSeconds % 60).padStart(2, "0");
  const clock = hours ? `${hours}:${String(minutes).padStart(2, "0")}:${sec}` : `${minutes}:${sec}`;
  return milliseconds ? `${clock}.${String(totalMs % 1000).padStart(3, "0")}` : clock;
}
