import { waitForEvent } from "./media-utils.js";
import { parseSubtitles } from "./subtitles.js";
import { sourceMetadata } from "./storage.js";

export const isSubtitle = file => /\.(srt|vtt)$/i.test(file.name);

export async function readSubtitles(file) {
  if (!isSubtitle(file)) throw new Error("Choose an SRT or WebVTT subtitle file.");
  if (file.size > 12 * 1024 * 1024) throw new Error("Choose a subtitle file smaller than 12 MB.");
  const parsed = parseSubtitles(await file.text(), file.name);
  if (!parsed.cues.length) {
    throw new Error(`No usable dialogue lines in ${file.name}.${parsed.skipped ? ` Skipped ${parsed.skipped} malformed cues.` : ""}`);
  }
  return { ...parsed, source: sourceMetadata(file) };
}

export async function checkVoiceBlob(blob, signal) {
  const probe = new Audio();
  const url = URL.createObjectURL(blob);
  try {
    probe.preload = "metadata";
    await waitForEvent(probe, "loadedmetadata", {
      signal, timeout: 5000, error: "This take does not contain playable audio. Check your input and record again.",
      action: () => { probe.src = url; probe.load(); },
    });
    if (probe.duration === 0) throw new Error("This take is empty. Record again to capture your voice.");
  } finally {
    probe.removeAttribute("src");
    probe.load();
    URL.revokeObjectURL(url);
  }
}

export class LocalVideo {
  constructor(video) {
    this.video = video;
    this.url = null;
  }

  close() {
    if (!this.url) return;
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    URL.revokeObjectURL(this.url);
    this.url = null;
  }

  async open(file) {
    this.close();
    this.url = URL.createObjectURL(file);
    try {
      await waitForEvent(this.video, "loadedmetadata", {
        error: "This video could not be opened. Try MP4 with H.264 video and AAC audio, or WebM supported by your browser.",
        action: () => { this.video.src = this.url; this.video.load(); },
      });
      if (this.video.duration === Infinity) {
        // Some browser-recorded WebM files only expose their duration after an end seek.
        await waitForEvent(this.video, "seeked", {
          timeout: 5000, error: "The browser could not determine the video duration.",
          action: () => { this.video.currentTime = 1e9; },
        });
      }
      if (!Number.isFinite(this.video.duration) || this.video.duration <= 0) {
        throw new Error("This video has no usable duration. Try a locally saved MP4 or WebM.");
      }
      if (!this.video.videoWidth || !this.video.videoHeight) {
        throw new Error("This file does not contain a playable video track.");
      }
      return sourceMetadata(file, this.video.duration);
    } catch (error) {
      this.close();
      throw error;
    }
  }
}
