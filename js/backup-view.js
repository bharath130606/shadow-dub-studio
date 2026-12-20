import { MAX_BACKUP_BYTES, backupEstimate, exportBackup, inspectBackup, lastBackup, rememberBackup } from "./storage.js";
import { $, ask, bytesLabel, download, localDate, text } from "./view.js";

export function attachBackups({ library, storage, getSettings, currentVideo, flush, apply }) {
  const dialog = $("backup-dialog");
  const scope = $("backup-scope");
  const metadata = $("metadata-only");
  let projects = [];
  let takes = [];
  let busy = false;

  function chosen() {
    const videoId = scope.value || null;
    return {
      videoId, includesAudio: !metadata.checked, settings: getSettings(),
      projects: videoId ? projects.filter(project => project.video?.id === videoId) : projects,
      takes: videoId ? takes.filter(take => take.video.id === videoId) : takes,
    };
  }

  function render() {
    const data = chosen();
    const size = backupEstimate(data);
    const last = lastBackup(storage);
    text("backup-last", last ? "Last backup export " + localDate(last) : "No backup exported yet.");
    text("backup-estimate", data.takes.length + " saved takes · estimated " + bytesLabel(size) +
      (size > MAX_BACKUP_BYTES ? " · Choose one project or metadata only." : ""));
    $("export-backup").disabled = busy || size > MAX_BACKUP_BYTES;
    $("import-backup").disabled = busy;
    $("reset-data").disabled = busy;
  }

  async function refresh() {
    await (await flush)();
    [projects, takes] = await Promise.all([library.getAll("projects"), library.getAll("takes")]);
    const videos = new Map();
    const current = currentVideo();
    if (current) videos.set(current.id, current.name);
    for (const { video } of [...projects, ...takes]) if (video) videos.set(video.id, video.name);
    const selected = scope.value;
    scope.replaceChildren(new Option("Complete library", ""), ...Array.from(videos, ([id, name]) => new Option("Project · " + name, id)));
    scope.value = videos.has(selected) ? selected : "";
  }

  async function run(task) {
    if (busy) return;
    busy = true;
    text("backup-message", "");
    render();
    try {
      await task();
    } catch (error) {
      text("backup-message", error.name === "QuotaExceededError" ? "Browser storage is full. The previous library remains available." : error.message);
    } finally {
      busy = false;
      render();
    }
  }

  $("backup-button").addEventListener("click", () => {
    dialog.showModal();
    void run(refresh);
  });
  scope.addEventListener("change", render);
  metadata.addEventListener("change", render);
  $("export-backup").addEventListener("click", () => run(async () => {
    await refresh();
    const data = chosen();
    const backup = await exportBackup(data);
    const name = data.videoId ? "shadow-dub-studio-project" : "shadow-dub-studio-backup";
    download(backup.blob, name + "-" + backup.exportedAt.slice(0, 10) + ".json");
    try { rememberBackup(storage, backup.exportedAt); } catch { /* The file download has already started. */ }
    text("backup-message", "Backup downloaded. Store it somewhere private.");
  }));
  $("import-backup").addEventListener("click", () => $("backup-file").click());
  $("backup-file").addEventListener("change", event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    void run(async () => {
      const backup = await inspectBackup(file);
      const size = bytesLabel(file.size);
      const scopeText = backup.videoId ? "this video project" : "the complete library";
      const replacement = backup.scope === "recording" ? "Restore only this recording, replacing the same recording if present." : backup.includesAudio ?
        "Replace " + scopeText + " with this backup. Reopen the original video to compare restored recordings." :
        "Replace metadata for " + scopeText + ". Existing audio will be kept and matching take metadata will be updated.";
      const { action } = await ask({
        title: "Restore backup?",
        message: backup.projects.length + " projects · " + backup.takes.length + " take records · " + size +
          ". " + (backup.includesAudio ? "" : "This backup contains no audio. ") + replacement,
        actions: [{ action: "restore", label: "Restore Backup", danger: true }, { action: "cancel", label: "Cancel" }],
      });
      if (action !== "restore") return;
      await apply(backup);
      await refresh();
      text("backup-message", "Backup restored. Reopen local videos and subtitles as needed.");
    });
  });
  $("reset-data").addEventListener("click", () => run(async () => {
    const { action } = await ask({
      title: "Reset Shadow Dub Studio?",
      message: "This removes your saved and unsaved takes, projects, bookmarks and preferences from this browser. Type RESET to confirm.",
      actions: [{ action: "reset", label: "Reset Studio Data", danger: true }, { action: "cancel", label: "Cancel" }],
      input: { label: "Type RESET", check: value => value === "RESET" },
    });
    if (action !== "reset") return;
    await apply(null);
    await refresh();
    text("backup-message", "Studio data reset.");
  }));
}
