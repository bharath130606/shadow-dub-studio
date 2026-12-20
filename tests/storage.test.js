import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS } from "../js/settings.js";
import {
  APP_ID, Library, backupEstimate, createTake, exportBackup, inspectBackup, lastBackup, plausibleSource,
  projectId, readPreferences, rememberBackup, resetPreferences, sameSource, sourceMetadata, storageError, writePreferences,
} from "../js/storage.js";
import { memoryIndexedDB } from "./idb-mock.js";

const createdAt = "2026-01-01T10:00:00.000Z";
const video = sourceMetadata({ name: "scene.webm", size: 8901, lastModified: 10 }, 8.3);
const subtitle = sourceMetadata({ name: "scene.srt", size: 307, lastModified: 11 });
const binary = Uint8Array.of(26, 69, 223, 163, 1, 2, 3, 201, 211, 0, 255);
const mimeType = "audio/webm;codecs=opus";
const project = {
  id: projectId(video, subtitle), video, subtitle, position: 1.57, selection: { type: "cues", first: 1, last: 2 },
  subtitleOffset: -100, bookmarks: [1, 3], settings: { ...DEFAULTS, speed: .75, loop: true }, updatedAt: createdAt,
};

function sampleTake(id = crypto.randomUUID(), source = video) {
  return createTake({
    video: source, subtitle, range: { start: 1.1, end: 2.4 }, mode: "dub",
    mimeType, blob: new Blob([binary], { type: mimeType }), durationMs: 1415, onsetMs: -112, startupMs: 18,
  }, id, createdAt);
}

async function packed(takes = [sampleTake()], options = {}) {
  return exportBackup({ settings: DEFAULTS, projects: [project], takes, exportedAt: createdAt, ...options });
}

async function mutateBackup(mutator) {
  const { blob } = await packed();
  const input = JSON.parse(await blob.text());
  mutator(input);
  return new Blob([JSON.stringify(input)]);
}

test("keeps stable recording metadata, exact timing and lightweight video association", () => {
  const take = sampleTake();
  assert.equal(take.offsetMs, 0);
  assert.equal(take.createdAt, createdAt);
  assert.equal(take.video.id, '["scene.webm",8901,10]');
  assert.equal(take.subtitle.id, '["scene.srt",307,11]');
  assert.equal(take.mimeType, take.blob.type);
  assert.deepEqual(take.range, { start: 1.1, end: 2.4 });
  assert.equal(sameSource(take, { ...video }), true);
  const renamed = sourceMetadata({ name: "renamed.webm", size: 8901, lastModified: 10 }, 8.3);
  assert.equal(sameSource(take, renamed), false);
  assert.equal(plausibleSource(take, renamed), true);
  assert.equal(plausibleSource(take, { ...renamed, duration: 20.1 }), false);
  assert.equal(plausibleSource(take, { ...renamed, duration: 1.5 }), false);
});

test("stores multiple takes and persists project bookmarks and timing across library connections", async () => {
  const idb = memoryIndexedDB();
  const original = new Library(idb);
  const first = sampleTake();
  const second = sampleTake();
  await original.putTake(first);
  await original.putTake(second);
  await original.putProject(project);
  const reopened = new Library(idb);
  assert.deepEqual((await reopened.getAll("takes")).map(take => take.id), [first.id, second.id]);
  assert.deepEqual(await reopened.getAll("projects"), [project]);
  await reopened.updateTake(first.id, { label: "Another version", favorite: true, offsetMs: 50 });
  const [saved] = await original.getAll("takes");
  assert.equal(saved.label, "Another version");
  assert.equal(saved.favorite, true);
  assert.equal(saved.offsetMs, 50);
});

test("round trips complete metadata, settings, bookmarks and binary audio", async () => {
  const take = { ...sampleTake(), offsetMs: -75, favorite: true, label: "My take" };
  const { blob } = await packed([take]);
  const estimate = backupEstimate({ settings: DEFAULTS, projects: [project], takes: [take], exportedAt: createdAt });
  assert.ok(estimate >= blob.size);
  const backup = await inspectBackup(blob);
  assert.equal(backup.exportedAt, createdAt);
  assert.equal(backup.videoId, null);
  assert.equal(backup.includesAudio, true);
  assert.deepEqual(backup.preferences, DEFAULTS);
  assert.deepEqual(backup.projects, [project]);
  const [{ bytes, blob: decoded, ...metadata }] = backup.takes;
  const { blob: original, ...originalMetadata } = take;
  assert.deepEqual(metadata, originalMetadata);
  assert.equal(bytes, original.size);
  assert.deepEqual(new Uint8Array(await decoded.arrayBuffer()), binary);
});

test("metadata-only restores timing and labels for takes already present and retains their audio", async () => {
  const original = sampleTake();
  const newer = { ...original, offsetMs: 425, label: "Changed label" };
  const missing = sampleTake();
  const { blob } = await packed([newer, missing], { includesAudio: false });
  const backup = await inspectBackup(blob);
  assert.equal(backup.includesAudio, false);
  assert.equal(backup.takes[0].blob, undefined);
  const library = new Library(memoryIndexedDB());
  await library.putTake(original);
  await library.importBackup(backup);
  const [updated] = await library.getAll("takes");
  assert.equal((await library.getAll("takes")).length, 1);
  assert.equal(updated.offsetMs, 425);
  assert.equal(updated.label, "Changed label");
  assert.deepEqual(new Uint8Array(await updated.blob.arrayBuffer()), binary);
});

test("rejects invalid JSON and incompatible app IDs or schema versions", async () => {
  await assert.rejects(inspectBackup(new Blob(["not JSON"])), /not a valid JSON/);
  for (const [key, value] of [["version", 2], ["app", "different-app"]]) {
    const blob = await mutateBackup(input => { input[key] = value; });
    await assert.rejects(inspectBackup(blob), /not a compatible/);
  }
});

test("rejects malformed IDs, durations, offsets, timestamps, associations and preferences", async () => {
  const changes = [
    input => { input.takes[0].id = "invalid"; },
    input => { input.takes[0].offsetMs = 3001; },
    input => { input.takes[0].createdAt = "yesterday"; },
    input => { input.takes[0].range.end = 100; },
    input => { input.takes[0].video.id = "something else"; },
    input => { input.preferences.speed = 2; },
    input => { input.projects[0].bookmarks = [1, -1]; },
    input => { input.takes.push(input.takes[0]); },
    input => { input.scope = "project"; input.videoId = "invalid"; },
  ];
  for (const change of changes) await assert.rejects(inspectBackup(await mutateBackup(change)), /Invalid|invalid|duplicate/);
});

test("rejects unapproved audio types, illegal Base64 and mismatched audio header or byte length", async () => {
  const changes = [
    input => { input.takes[0].mimeType = "text/html"; },
    input => { input.takes[0].audio = "!!!!" + input.takes[0].audio.slice(4); },
    input => { input.takes[0].audio = "AAAA" + input.takes[0].audio.slice(4); },
    input => { input.takes[0].bytes += 1; },
  ];
  for (const change of changes) await assert.rejects(inspectBackup(await mutateBackup(change)), /Invalid/);
});

test("bounds backup size before allocating or reading oversized recordings", async () => {
  const tooLarge = { ...sampleTake(), blob: { size: 40 * 1024 * 1024 } };
  await assert.rejects(packed([tooLarge]), /export limit/);
  await assert.rejects(inspectBackup({ size: 49 * 1024 * 1024 }), /import limit/);
});

test("replaces one video project while preserving other saved video projects", async () => {
  const other = sourceMetadata({ name: "other.webm", size: 300, lastModified: 13 }, 10);
  const current = sampleTake();
  const unrelatedTake = sampleTake(undefined, other);
  const unrelatedProject = { ...project, video: other, id: projectId(other, subtitle) };
  const library = new Library(memoryIndexedDB());
  await library.putTake(current);
  await library.putTake(unrelatedTake);
  await library.putProject(unrelatedProject);
  const replacement = sampleTake();
  const { blob } = await packed([replacement], { videoId: video.id });
  await library.importBackup(await inspectBackup(blob));
  assert.deepEqual((await library.getAll("takes")).map(take => take.id).sort(), [unrelatedTake.id, replacement.id].sort());
  assert.deepEqual((await library.getAll("projects")).map(item => item.id).sort(), [unrelatedProject.id, project.id].sort());
});

test("reports storage quota and preserves existing recordings and bookmarks if a backup transaction fails", async () => {
  const idb = memoryIndexedDB();
  const library = new Library(idb);
  const existing = sampleTake();
  await library.putTake(existing);
  await library.putProject(project);
  const backup = await inspectBackup((await packed([sampleTake()], { projects: [{ ...project, bookmarks: [] }] })).blob);
  const quota = new DOMException("Full", "QuotaExceededError");
  idb.failNextWrite(quota);
  await assert.rejects(library.importBackup(backup), /Full/);
  assert.deepEqual(await library.getAll("projects"), [project]);
  const saved = await library.getAll("takes");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, existing.id);
  assert.match(storageError(quota), /Download your take/);
});

test("preserves a take relinked to another video when its old project backup is restored", async () => {
  const library = new Library(memoryIndexedDB());
  const original = sampleTake();
  const renamed = sourceMetadata({ name: "renamed.webm", size: 8901, lastModified: 10 }, 8.3);
  await library.putTake({ ...original, video: renamed });
  const backup = await inspectBackup((await packed([original], { videoId: video.id })).blob);
  await assert.rejects(library.importBackup(backup), /linked to a different video/);
  const [preserved] = await library.getAll("takes");
  assert.equal(preserved.video.id, renamed.id);
  assert.deepEqual(await library.getAll("projects"), []);
});

test("resets only namespaced browser preferences and backup metadata", () => {
  const values = new Map([["elsewhere", "preserve me"]]);
  const storage = {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key), clear: () => assert.fail("Unrelated data would be removed"),
  };
  writePreferences(storage, { ...DEFAULTS, loop: true });
  rememberBackup(storage, createdAt);
  assert.equal(readPreferences(storage).loop, true);
  assert.equal(lastBackup(storage), createdAt);
  assert.ok([...values.keys()].some(key => key.startsWith(APP_ID + ":")));
  resetPreferences(storage);
  assert.deepEqual([...values], [["elsewhere", "preserve me"]]);
  assert.deepEqual(readPreferences(storage), DEFAULTS);
});

test("loads v1.0 preferences and a v1.0 JSON backup without losing their takes and bookmarks", async () => {
  const legacy = Object.fromEntries(Object.entries(DEFAULTS)
    .filter(([key]) => !["preferredAudioLanguage", "autoAudioLanguage", "recordingRange"].includes(key)));
  legacy.speed = .85;
  legacy.muted = true;
  const stored = readPreferences({ getItem: () => JSON.stringify(legacy) });
  assert.equal(stored.speed, .85);
  assert.equal(stored.muted, true);
  assert.equal(stored.preferredAudioLanguage, "en");
  const backup = await inspectBackup(await mutateBackup(input => {
    input.preferences = legacy;
    input.projects[0].settings = legacy;
  }));
  assert.deepEqual(backup.projects[0].bookmarks, [1, 3]);
  assert.equal(backup.projects[0].subtitleOffset, -100);
  assert.equal(backup.preferences.recordingRange, "scene");
  const library = new Library(memoryIndexedDB());
  await library.importBackup(backup);
  const [old] = await library.getAll("takes");
  assert.equal(old.mode, "dub");
  assert.equal(old.rate ?? 1, 1);
  assert.equal(sameSource(old, video), true);
  assert.deepEqual(new Uint8Array(await old.blob.arrayBuffer()), binary);
});

test("restores long Free Recording metadata and independent offsets without including source media", async () => {
  const episode = { ...video, duration: 1800 };
  const take = {
    ...sampleTake(undefined, episode), mode: "along", recordingRange: "free", rate: .85,
    referenceType: "external", referenceLanguage: "", externalOffsetMs: 450, offsetMs: -125,
    range: { start: 16.25, end: 910.6 }, durationMs: 1053000,
  };
  const settings = { ...DEFAULTS, preferredAudioLanguage: "ja", autoAudioLanguage: false, recordingRange: "free" };
  const projects = [{ ...project, video: episode, externalOffsetMs: 450, externalName: "English.wav" }];
  const { blob } = await packed([take], { settings, projects });
  const backup = await inspectBackup(blob);
  const library = new Library(memoryIndexedDB());
  await library.importBackup(backup);
  const [restored] = await library.getAll("takes");
  assert.deepEqual(restored, take);
  assert.deepEqual(await library.getAll("projects"), projects);
  assert.deepEqual(backup.preferences, settings);
  assert.equal(sameSource(restored, episode), true);
  const plain = JSON.parse(await blob.text());
  assert.deepEqual(Object.keys(plain.takes[0].video).sort(), ["duration", "id", "modified", "name", "size"]);
  assert.equal(plain.projects[0].externalName, "English.wav");
  assert.deepEqual(Object.keys(plain.projects[0]).filter(key => key.startsWith("external")).sort(), ["externalName", "externalOffsetMs"]);
  await assert.rejects(inspectBackup(await mutateBackup(input => { input.takes[0].rate = 0; })), /Invalid recording metadata/);
});

test("a partial selected-scene take preserves the full scene for retakes", async () => {
  const take = { ...sampleTake(), mode: "along", recordingRange: "scene", rate: .75, sceneEnd: 3.2 };
  const { blob } = await packed([take]);
  const backup = await inspectBackup(blob);
  assert.deepEqual(backup.takes[0].range, { start: 1.1, end: 2.4 });
  assert.equal(backup.takes[0].sceneEnd, 3.2);
  await assert.rejects(inspectBackup(await mutateBackup(input => { input.takes[0].sceneEnd = 1.6; })), /Invalid recording metadata/);
});

test("a single recording backup restores a variable-rate dub without replacing other records", async () => {
  const library = new Library(memoryIndexedDB());
  const other = sampleTake();
  await library.putTake(other);
  await library.putProject(project);
  const take = {
    ...sampleTake(), rate: .75, recordingRange: "free",
    timeline: [{ source: 1.1, elapsedMs: 20, rate: .75 }, { source: 1.85, elapsedMs: 1020, rate: 1.5 }],
  };
  const { blob } = await exportBackup({ scope: "recording", settings: DEFAULTS, projects: [], takes: [take] });
  await library.importBackup(await inspectBackup(blob));
  const restored = await library.getAll("takes");
  assert.deepEqual(restored.map(item => item.id), [other.id, take.id]);
  assert.deepEqual(restored[1].timeline, take.timeline);
  assert.deepEqual(await library.getAll("projects"), [project]);
  for (const patch of [{ source: 1 }, { elapsedMs: -1 }, { elapsedMs: 5000 }, { rate: 0 }]) {
    const input = JSON.parse(await blob.text());
    Object.assign(input.takes[0].timeline[1], patch);
    await assert.rejects(inspectBackup(new Blob([JSON.stringify(input)])), /timeline/);
  }
});
