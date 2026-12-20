const entities = { amp: "&", lt: "<", gt: ">", nbsp: " ", quot: '"', apos: "'", lrm: "\u200e", rlm: "\u200f" };

function plainText(text) {
  return text
    .replace(/<\/?(?:b|i|u|c|v|lang|ruby|rt|font|span)(?=[\s.>])[^>]*>/gi, "")
    .replace(/<\d{2,}:\d{2}(?::\d{2})?\.\d{3}>|\{\\an[1-9]\}/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&(amp|lt|gt|nbsp|quot|apos|lrm|rlm|#\d+|#x[\da-f]+);/gi, (match, entity) => {
      const key = entity.toLowerCase();
      if (Object.hasOwn(entities, key)) return entities[key];
      const number = key.startsWith("#x") ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
      return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff)
        ? String.fromCodePoint(number) : match;
    }).trim();
}

function timestamp(value, vtt) {
  const parts = vtt
    ? /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(value)
    : /^(\d+):([0-5]\d):([0-5]\d),(\d{3})$/.exec(value);
  if (!parts) return NaN;
  const [, hours = "0", minutes, seconds, milliseconds] = parts;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds) + Number(milliseconds) / 1000;
}

export function parseSubtitles(source, filename = "") {
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  const header = /^WEBVTT(?:[ \t][^\n]*)?(?=\n|$)/.test(lines);
  const vtt = header || /\.vtt$/i.test(filename);
  if (vtt && !header) return { cues: [], skipped: lines ? 1 : 0 };
  const blocks = lines ? lines.split(/\n(?:[ \t]*\n)+/) : [];
  if (header) blocks.shift();
  let skipped = 0;
  const cues = [];
  for (const block of blocks) {
    if (vtt && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block.trimStart())) continue;
    const rows = block.trim().split("\n");
    const timingIndex = rows[0].includes("-->") ? 0 : 1;
    const timing = /^\s*(\S+)\s*-->\s*(\S+)(?:\s+.*)?$/.exec(rows[timingIndex] ?? "");
    const start = timing ? timestamp(timing[1], vtt) : NaN;
    const end = timing ? timestamp(timing[2], vtt) : NaN;
    const text = plainText(rows.slice(timingIndex + 1).join("\n"));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !text) {
      skipped += 1;
      continue;
    }
    cues.push({ start, end, text });
  }
  cues.sort((a, b) => a.start - b.start);
  return { cues: cues.map((cue, index) => ({ ...cue, index })), skipped };
}

export function searchCues(cues, query, bookmarks, bookmarkedOnly) {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return cues.filter(cue =>
    (!bookmarkedOnly || bookmarks.has(cue.index)) &&
    words.every(word => cue.text.toLocaleLowerCase().includes(word)));
}

export class CueTimeline {
  constructor(cues) {
    this.cues = cues;
    let end = 0;
    this.ends = cues.map(cue => (end = Math.max(end, cue.end)));
  }

  activeAt(time, offsetMs = 0) {
    const localTime = time - offsetMs / 1000;
    let low = 0;
    let high = this.cues.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.ends[middle] <= localTime) low = middle + 1;
      else high = middle;
    }
    const active = [];
    for (let index = low; index < this.cues.length; index += 1) {
      const cue = this.cues[index];
      if (cue.start > localTime) break;
      if (cue.end > localTime) active.push(cue);
    }
    return active;
  }
}

// In a gap, center on the next cue without marking it as spoken.
export function cueWindow(timeline, time, offsetMs, count) {
  const { cues } = timeline;
  const active = timeline.activeAt(time, offsetMs);
  let focus = active.at(-1)?.index;
  if (focus === undefined) {
    let low = 0, high = cues.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (cues[middle].start < time - offsetMs / 1000) low = middle + 1;
      else high = middle;
    }
    focus = Math.min(low, cues.length - 1);
  }
  const start = Math.max(0, Math.min(focus - Math.floor(count / 2), cues.length - count));
  return { active, focus, visible: cues.slice(start, start + count) };
}
