import { DEFAULTS, preferences, validatePreferences } from "./settings.js";
import { MAX_EXTERNAL_OFFSET_MS, MAX_SUBTITLE_OFFSET_MS, MAX_VOICE_OFFSET_MS, validRange } from "./segments.js";
import { audioExtension } from "./recording.js";

export const APP_ID = "shadow-dub-studio";
const DATABASE_VERSION = 2;
const SCHEMA_VERSION = 1;
const PREF_KEY = `${APP_ID}:preferences`;
const BACKUP_KEY = `${APP_ID}:last-backup`;
export const MAX_BACKUP_BYTES = 48 * 1024 * 1024;
const MAX_TAKE_BYTES = Math.floor(MAX_BACKUP_BYTES * 3 / 4);

const integer = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const numeric = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isFinite(value) && value >= min && value <= max;
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const fields = (source, keys) => Object.fromEntries(keys.map(key => [key, source[key]]));
const validDate = value => typeof value === "string" && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const validId = value => typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

export function sourceMetadata(file, duration) {
  const { name, size, lastModified: modified } = file;
  const source = { id: JSON.stringify([name, size, modified]), name, size, modified };
  if (duration !== undefined) source.duration = duration;
  return source;
}

export function projectId(video, subtitle) {
  return JSON.stringify([video?.id ?? null, subtitle?.id ?? null]);
}

export function plausibleSource(take, video) {
  if (!video || !validRange(take.range, video.duration, take.recordingRange === "free" ? Infinity : undefined)) return false;
  const tolerance = Math.max(0.5, Math.min(2, take.video.duration * 0.02));
  return Math.abs(take.video.duration - video.duration) <= tolerance;
}

export function sameSource(take, video) {
  return Boolean(take && video && take.video.id === video.id && plausibleSource(take, video));
}

export function createTake(parts, id = crypto.randomUUID(), createdAt = new Date().toISOString()) {
  return { ...parts, id, createdAt, label: "", offsetMs: 0, favorite: false };
}

export function readPreferences(storage) {
  try { return preferences(JSON.parse(storage.getItem(PREF_KEY))); } catch { return { ...DEFAULTS }; }
}

export function writePreferences(storage, settings) {
  storage.setItem(PREF_KEY, JSON.stringify(preferences(settings)));
}

export function lastBackup(storage) {
  try {
    const value = storage.getItem(BACKUP_KEY);
    return validDate(value) ? value : null;
  } catch {
    return null;
  }
}

export function rememberBackup(storage, stamp) {
  storage.setItem(BACKUP_KEY, stamp);
}

export function resetPreferences(storage) {
  storage.removeItem(PREF_KEY);
  storage.removeItem(BACKUP_KEY);
}

function openLibrary(indexedDB) {
  return new Promise((resolve, reject) => {
    if (!indexedDB) return reject(new Error("IndexedDB is unavailable."));
    const request = indexedDB.open(APP_ID, DATABASE_VERSION);
    request.onupgradeneeded = event => {
      const db = request.result;
      db.createObjectStore("drafts", { keyPath: "id" });
      db.createObjectStore("chunks", { keyPath: ["id", "sequence"] });
      if (!event?.oldVersion) for (const name of ["takes", "projects"]) {
        db.createObjectStore(name, { keyPath: "id" }).createIndex("video", "video.id");
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onblocked = () => reject(new Error("Close other studio tabs and reopen the library."));
    request.onerror = () => reject(request.error);
  });
}

function chunkRange(id) {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

export class Library {
  constructor(indexedDB = globalThis.indexedDB) {
    this.connection = openLibrary(indexedDB).then(db => {
      this.db = db;
      return db;
    });
    this.connection.catch(() => {});
  }

  async transact(names, mode, action) {
    const db = this.db ?? await this.connection;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(names, mode);
      let result;
      transaction.oncomplete = () => resolve(result?.result);
      transaction.onabort = () => reject(transaction.error || new Error("A library transaction was cancelled."));
      try {
        result = action(transaction);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  }

  getAll(name) {
    return this.transact([name], "readonly", tx => tx.objectStore(name).getAll());
  }

  // A committed header always describes a contiguous prefix including chunk zero.
  appendChunk(header, sequence, blob) {
    return this.transact(["drafts", "chunks"], "readwrite", tx => {
      tx.objectStore("chunks").add({ id: header.id, sequence, blob });
      tx.objectStore("drafts").put({ ...header, count: sequence + 1 });
    });
  }

  async recover({ count, ...header }) {
    const parts = await this.transact(["chunks"], "readonly", tx =>
      tx.objectStore("chunks").getAll(chunkRange(header.id)));
    if (!count || parts.length !== count || parts.some((part, i) => part.sequence !== i)) {
      throw new Error("Some audio chunks are missing. The stored data has been kept.");
    }
    return { ...header, blob: new Blob(parts.map(part => part.blob), { type: header.mimeType }) };
  }

  finishDraft(id, take) {
    return this.transact(["drafts", "chunks", "takes"], "readwrite", tx => {
      if (take) tx.objectStore("takes").put(take);
      tx.objectStore("drafts").delete(id);
      tx.objectStore("chunks").delete(chunkRange(id));
    });
  }

  putTake(take) {
    return this.transact(["takes"], "readwrite", tx => tx.objectStore("takes").put(take));
  }

  updateTake(id, changes) {
    let found = false;
    return this.transact(["takes"], "readwrite", tx => {
      const store = tx.objectStore("takes");
      const request = store.get(id);
      request.onsuccess = () => {
        if (request.result) {
          found = true;
          store.put({ ...request.result, ...changes });
        }
      };
    }).then(() => {
      if (!found) throw new Error("This take was removed from the library.");
    });
  }

  putProject(project) {
    return this.transact(["projects"], "readwrite", tx => tx.objectStore("projects").put(project));
  }

  deleteTakes(ids) {
    return this.transact(["takes"], "readwrite", tx => {
      for (const id of ids) tx.objectStore("takes").delete(id);
    });
  }

  importBackup(backup) {
    let conflict;
    return this.transact(["takes", "projects"], "readwrite", tx => {
      const takes = tx.objectStore("takes");
      const projects = tx.objectStore("projects");
      if (backup.scope === "recording") {
        const { bytes, ...take } = backup.takes[0];
        takes.put(take);
        return;
      }
      replaceRecords(projects, backup.videoId, backup.projects);
      if (backup.includesAudio) {
        if (backup.videoId !== null) {
          for (const take of backup.takes) {
            const request = takes.get(take.id);
            request.onsuccess = () => {
              if (request.result && request.result.video.id !== backup.videoId) {
                conflict = new Error("A take in this backup is linked to a different video in your library. The current library was preserved.");
                tx.abort();
              }
            };
          }
        }
        replaceRecords(takes, backup.videoId, backup.takes.map(({ bytes, ...take }) => take));
      } else {
        for (const { bytes, ...take } of backup.takes) {
          const request = takes.get(take.id);
          request.onsuccess = () => {
            const existing = request.result;
            if (existing?.createdAt === take.createdAt && existing.blob.size === bytes &&
                existing.mimeType === take.mimeType && (backup.videoId === null || existing.video.id === backup.videoId)) {
              takes.put({ ...take, blob: existing.blob });
            }
          };
        }
      }
    }).catch(error => { throw conflict ?? error; });
  }

  reset() {
    return this.transact(["takes", "projects", "drafts", "chunks"], "readwrite", tx => {
      tx.objectStore("drafts").clear();
      tx.objectStore("chunks").clear();
      tx.objectStore("takes").clear();
      tx.objectStore("projects").clear();
    });
  }
}

function replaceRecords(store, videoId, records) {
  const putRecords = () => { for (const record of records) store.put(record); };
  if (videoId === null) {
    store.clear();
    putRecords();
    return;
  }
  const cursorRequest = store.index("video").openKeyCursor(videoId);
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (cursor) {
      store.delete(cursor.primaryKey);
      cursor.continue();
    } else putRecords();
  };
}

export function storageError(error) {
  return error?.name === "QuotaExceededError"
    ? "Browser storage is full. Download your take or remove saved takes to free space."
    : "The browser could not write to the recording library. Keep this tab open and download any unsaved take.";
}

function backupHeader({ settings, projects, videoId, includesAudio, exportedAt, scope }) {
  return {
    app: APP_ID, version: SCHEMA_VERSION, exportedAt, scope: scope ?? (videoId === null ? "complete" : "project"),
    videoId, includesAudio, preferences: preferences(settings), projects,
  };
}

export function backupEstimate({ scope, settings, projects, takes, videoId = null, includesAudio = true, exportedAt = new Date().toISOString() }) {
  const header = backupHeader({ settings, projects, videoId, includesAudio, exportedAt, scope });
  const encoder = new TextEncoder();
  const size = json => encoder.encode(JSON.stringify(json)).byteLength;
  return size(header) + takes.reduce((total, { blob, ...metadata }) =>
    total + size({ ...metadata, bytes: blob.size }) + (includesAudio ? Math.ceil(blob.size / 3) * 4 + 11 : 0) + 1, 0) + 12;
}

function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const parts = [];
  for (let position = 0; position < bytes.length; position += 24576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(position, position + 24576))));
  }
  return parts.join("");
}

export async function exportBackup({ scope, settings, projects, takes, videoId = null, includesAudio = true, exportedAt = new Date().toISOString() }) {
  const input = { scope, settings, projects, takes, videoId, includesAudio, exportedAt };
  if (backupEstimate(input) > MAX_BACKUP_BYTES || (includesAudio && takes.some(take => take.blob.size > MAX_TAKE_BYTES))) {
    throw new Error("This backup exceeds the export limit. Export a single project or choose metadata only.");
  }
  const header = JSON.stringify(backupHeader(input));
  const parts = [header.slice(0, -1), ',"takes":['];
  for (const [index, { blob, ...take }] of takes.entries()) {
    if (index) parts.push(",");
    const metadata = JSON.stringify({ ...take, bytes: blob.size });
    if (!includesAudio) parts.push(metadata);
    else {
      parts.push(metadata.slice(0, -1), ',"audio":"');
      // Multiples of three keep intermediate base64 blocks unpadded.
      const step = 3 * 256 * 1024;
      for (let at = 0; at < blob.size; at += step) {
        parts.push(new Blob([encode(new Uint8Array(await blob.slice(at, at + step).arrayBuffer()))]));
      }
      parts.push('"}');
    }
  }
  parts.push("]}");
  return { blob: new Blob(parts, { type: "application/json" }), exportedAt };
}

function checkedSource(source, video) {
  if (!object(source) || typeof source.name !== "string" || !source.name.length || source.name.length > 600 ||
      !integer(source.size, 0) || !integer(source.modified, -Number.MAX_SAFE_INTEGER) ||
      source.id !== JSON.stringify([source.name, source.size, source.modified]) ||
      (video && !numeric(source.duration, Number.MIN_VALUE))) throw new Error("Invalid source file metadata.");
  return fields(source, video ? ["id", "name", "size", "modified", "duration"] : ["id", "name", "size", "modified"]);
}

function validSourceId(id) {
  if (typeof id !== "string" || id.length > 4000) return false;
  try {
    const [name, size, modified] = JSON.parse(id);
    checkedSource({ id, name, size, modified }, false);
    return true;
  } catch {
    return false;
  }
}

function checkedSelection(selection) {
  if (selection === null) return null;
  if (object(selection)) {
    if (selection.type === "cues" && integer(selection.first, 0, 1000000) &&
        integer(selection.last, selection.first, 1000000)) return fields(selection, ["type", "first", "last"]);
    if (selection.type === "manual" && [selection.start, selection.end].every(value => value === null || numeric(value, 0))) {
      return fields(selection, ["type", "start", "end"]);
    }
  }
  throw new Error("Invalid practice selection.");
}

function checkedProject(project) {
  if (!object(project) || !validDate(project.updatedAt) || !validatePreferences(project.settings) ||
      !integer(project.subtitleOffset, -MAX_SUBTITLE_OFFSET_MS, MAX_SUBTITLE_OFFSET_MS) ||
      !Array.isArray(project.bookmarks) || project.bookmarks.length > 1000000 ||
      !project.bookmarks.every(bookmark => integer(bookmark, 0, 1000000)) || !numeric(project.position, 0)) {
    throw new Error("Invalid practice project.");
  }
  const video = project.video === null ? null : checkedSource(project.video, true);
  const subtitle = project.subtitle === null ? null : checkedSource(project.subtitle, false);
  if ((!video && !subtitle) || project.id !== projectId(video, subtitle) ||
      project.position > (video?.duration ?? 0)) throw new Error("Invalid practice project association.");
  const reference = {};
  if (Object.hasOwn(project, "externalOffsetMs")) {
    if (!integer(project.externalOffsetMs, -MAX_EXTERNAL_OFFSET_MS, MAX_EXTERNAL_OFFSET_MS)) throw new Error("Invalid external audio offset.");
    reference.externalOffsetMs = project.externalOffsetMs;
  }
  if (Object.hasOwn(project, "externalName")) {
    if (project.externalName !== null && (typeof project.externalName !== "string" || project.externalName.length > 600)) {
      throw new Error("Invalid external audio filename.");
    }
    reference.externalName = project.externalName;
  }
  return {
    ...fields(project, ["id", "updatedAt", "subtitleOffset", "position"]), ...reference,
    video, subtitle, settings: preferences(project.settings),
    selection: checkedSelection(project.selection), bookmarks: [...new Set(project.bookmarks)],
  };
}

function validAudioHeader(binary, extension) {
  switch (extension) {
    case "webm": return binary.startsWith("\x1a\x45\xdf\xa3");
    case "ogg": return binary.startsWith("OggS");
    case "m4a": return binary.slice(4, 8) === "ftyp";
    case "wav": return binary.startsWith("RIFF") && binary.slice(8, 12) === "WAVE";
    case "flac": return binary.startsWith("fLaC");
    case "aac": return binary.startsWith("ID3") || (binary.charCodeAt(0) === 255 && (binary.charCodeAt(1) & 246) === 240);
    case "mp3": return binary.startsWith("ID3") || (binary.charCodeAt(0) === 255 && (binary.charCodeAt(1) & 224) === 224);
    default: return false;
  }
}

function decodeAudio(audio, mimeType, bytes) {
  if (typeof audio !== "string" || audio.length !== Math.ceil(bytes / 3) * 4 ||
      /[^A-Za-z0-9+/=]/.test(audio) || /=[^=]|===/.test(audio)) throw new Error("Invalid encoded voice recording.");
  const binary = atob(audio);
  if (binary.length !== bytes || !validAudioHeader(binary, audioExtension(mimeType))) throw new Error("Invalid encoded voice recording.");
  const buffer = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) buffer[index] = binary.charCodeAt(index);
  return new Blob([buffer], { type: mimeType });
}

function checkedTake(take, includesAudio) {
  if (!object(take) || !validId(take.id) || !validDate(take.createdAt) ||
      typeof take.label !== "string" || take.label.length > 80 ||
      !["dub", "own", "along"].includes(take.mode) || typeof take.favorite !== "boolean" ||
      !audioExtension(take.mimeType) || take.mimeType.length > 120 ||
      !integer(take.offsetMs, -MAX_VOICE_OFFSET_MS, MAX_VOICE_OFFSET_MS) ||
      !integer(take.onsetMs, -15000, 120000) || !integer(take.startupMs, 0, 5000) ||
      !integer(take.durationMs, 1) || !integer(take.bytes, 1, includesAudio ? MAX_TAKE_BYTES : Number.MAX_SAFE_INTEGER)) {
    throw new Error("Invalid recording metadata.");
  }
  const video = checkedSource(take.video, true);
  const subtitle = take.subtitle === null ? null : checkedSource(take.subtitle, false);
  if (!validRange(take.range, video.duration, take.recordingRange === "free" ? Infinity : undefined)) {
    throw new Error("Invalid recorded segment.");
  }
  const optional = {
    rate: value => numeric(value, 0.25, 4),
    recordingRange: value => value === "scene" || (value === "free" && ["along", "dub"].includes(take.mode)),
    referenceType: value => ["embedded", "extracted", "external"].includes(value),
    referenceLanguage: value => typeof value === "string" && /^(?:[a-z]{2,3})?$/.test(value),
    externalOffsetMs: value => integer(value, -MAX_EXTERNAL_OFFSET_MS, MAX_EXTERNAL_OFFSET_MS),
    sceneEnd: value => take.recordingRange !== "free" && value >= take.range.end &&
      validRange({ start: take.range.start, end: value }, video.duration),
  };
  const result = {
    ...fields(take, ["id", "createdAt", "label", "mode", "favorite", "mimeType", "offsetMs", "onsetMs", "startupMs", "durationMs", "bytes"]),
    video, subtitle, range: fields(take.range, ["start", "end"]),
  };
  for (const [key, check] of Object.entries(optional)) {
    if (!Object.hasOwn(take, key)) continue;
    if (!check(take[key])) throw new Error("Invalid recording metadata.");
    result[key] = take[key];
  }
  if (Object.hasOwn(take, "timeline")) {
    const points = take.timeline;
    if (!Array.isArray(points) || !points.length || points.length > 100000 ||
        points.some((point, i) => !object(point) || !numeric(point.source, take.range.start, take.range.end) ||
          !integer(point.elapsedMs, 0, take.durationMs) || !numeric(point.rate, .25, 4) ||
          (i === 0 ? point.source !== take.range.start || point.rate !== take.rate :
            point.source <= points[i - 1].source || point.elapsedMs < points[i - 1].elapsedMs))) {
      throw new Error("Invalid recording timeline.");
    }
    result.timeline = points.map(point => fields(point, ["source", "elapsedMs", "rate"]));
  }
  if (includesAudio) result.blob = decodeAudio(take.audio, take.mimeType, take.bytes);
  else if (Object.hasOwn(take, "audio")) throw new Error("Unexpected audio in a metadata-only backup.");
  return result;
}

export async function inspectBackup(file) {
  if (file.size > MAX_BACKUP_BYTES) throw new Error("This backup exceeds the 48 MB import limit.");
  let input;
  try { input = JSON.parse(await file.text()); } catch { throw new Error("This file is not a valid JSON backup."); }
  if (!object(input) || input.app !== APP_ID || input.version !== SCHEMA_VERSION) {
    throw new Error("This file is not a compatible Shadow Dub Studio backup.");
  }
  if (!validDate(input.exportedAt) || !validatePreferences(input.preferences) ||
      typeof input.includesAudio !== "boolean" || !Array.isArray(input.projects) || !Array.isArray(input.takes) ||
      input.projects.length > 20000 || input.takes.length > 20000 ||
      (input.scope === "complete" ? input.videoId !== null :
        input.scope === "recording" ? input.videoId !== null || !input.includesAudio ||
          input.projects.length !== 0 || input.takes.length !== 1 :
          input.scope !== "project" || !validSourceId(input.videoId))) {
    throw new Error("The backup metadata is invalid.");
  }
  const projects = input.projects.map(checkedProject);
  const takes = input.takes.map(take => checkedTake(take, input.includesAudio));
  for (const records of [projects, takes]) {
    if (new Set(records.map(record => record.id)).size !== records.length ||
        (input.videoId !== null && records.some(record => record.video?.id !== input.videoId))) {
      throw new Error("The backup contains duplicate IDs or mismatched projects.");
    }
  }
  return { ...fields(input, ["scope", "exportedAt", "videoId", "includesAudio"]), preferences: preferences(input.preferences), projects, takes };
}
