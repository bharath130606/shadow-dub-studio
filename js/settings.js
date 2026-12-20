export const MODES = Object.freeze({
  imitate: "Listen & Imitate",
  repeat: "Listen & Repeat",
  dub: "Dub the Scene",
  own: "Own Words Challenge",
});

export const SPEEDS = [0.5, 0.75, 0.85, 1, 1.1, 1.25, 1.5];

const choices = {
  mode: Object.keys(MODES),
  speed: SPEEDS,
  repeats: [1, 3, 5, "continuous"],
  gap: [0, 0.5, 1, 2, 3],
  speakingGap: [0, 0.5, 1, 2, 3],
  compareGap: [0, 0.5, 1, 2, 3],
  recordingRange: ["scene", "free"],
};
const bounds = { before: [0, 2], after: [0, 2], volume: [0, 1] };

export const DEFAULTS = Object.freeze({
  mode: "imitate", speed: 1, repeats: 3, loop: false, gap: 0,
  speakingGap: 0, compareGap: 0.5, before: 0.25, after: 0.25,
  volume: 1, muted: false, subtitles: true, autoScroll: true, countdown: true,
  autoAudioLanguage: true, preferredAudioLanguage: "en", recordingRange: "scene",
});

const addedPreferences = ["autoAudioLanguage", "preferredAudioLanguage", "recordingRange"];

export function validatePreferences(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(DEFAULTS).every(([key, fallback]) => {
    if (!Object.hasOwn(value, key) && addedPreferences.includes(key)) return true;
    const setting = value[key];
    if (key in choices) return choices[key].includes(setting);
    if (key === "preferredAudioLanguage") return typeof setting === "string" && /^[a-z]{2,3}$/.test(setting);
    if (key in bounds) {
      const [min, max] = bounds[key];
      return Number.isFinite(setting) && setting >= min && setting <= max;
    }
    return typeof setting === typeof fallback;
  });
}

export function preferences(value) {
  const settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (value && Object.hasOwn(value, key)) settings[key] = value[key];
  }
  return validatePreferences(settings) ? settings : { ...DEFAULTS };
}
