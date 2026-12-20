import { formatTime } from "./segments.js";


export const $ = id => document.getElementById(id);
export const text = (id, value) => {
  const element = $(id);
  if (element.textContent !== value) element.textContent = value;
};

let noticeTimer;

export function notice(message, kind = "") {
  clearTimeout(noticeTimer);
  if (message) noticeTimer = setTimeout(() => notice(""), kind === "error" ? 10000 : 3500);
  text("message", message);
  $("message").hidden = !message;
  $("message").dataset.kind = kind;
}

export function bytesLabel(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MiB";
}

export function localDate(date) {
  return new Date(date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function ask({ title, message, actions, input }) {
  const dialog = $("prompt");
  if (dialog.open) return Promise.resolve({ action: "cancel" });
  text("prompt-title", title);
  text("prompt-text", message);
  const field = $("prompt-input");
  $("prompt-label").hidden = !input;
  field.value = input?.value ?? "";
  text("prompt-input-label", input?.label ?? "");
  const buttons = actions.map(({ action, label, danger }) => {
    const button = document.createElement("button");
    button.textContent = label;
    if (danger) button.className = "danger";
    button.addEventListener("click", () => dialog.close(action));
    return button;
  });
  $("prompt-actions").replaceChildren(...buttons);
  const validate = () => {
    if (input?.check) buttons[0].disabled = !input.check(field.value);
  };
  const submit = event => {
    if (event.key === "Enter" && !buttons[0].disabled) {
      event.preventDefault();
      buttons[0].click();
    }
  };
  field.addEventListener("input", validate);
  if (input) field.addEventListener("keydown", submit);
  validate();
  dialog.returnValue = "cancel";
  dialog.showModal();
  if (input) {
    field.focus();
    field.select();
  } else buttons.at(-1)?.focus();
  return new Promise(resolve => dialog.addEventListener("close", () => {
    field.removeEventListener("input", validate);
    field.removeEventListener("keydown", submit);
    resolve({ action: dialog.returnValue, value: field.value });
  }, { once: true }));
}

export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function renderTakes(takes, shown, selected, hasVideo) {
  const list = $("take-list");
  const fragment = document.createDocumentFragment();
  for (const take of shown) {
    const row = document.createElement("li");
    row.dataset.take = take.id;
    const detail = document.createElement("div");
    detail.className = "take-detail";
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.selectTake = take.id;
    checkbox.checked = selected.has(take.id);
    const name = document.createElement("span");
    name.textContent = take.label || (take.mode === "along" ? "Record Along take" :
      "Dub take");
    label.append(checkbox, name);
    const info = document.createElement("p");
    info.className = "small";
    info.textContent = [
      take.video.name, formatTime(take.range.start, true) + "–" + formatTime(take.range.end, true),
      localDate(take.createdAt),
    ].join(" · ");
    detail.append(label, info);
    const actions = document.createElement("div");
    actions.className = "transport take-actions";
    for (const [action, title] of [
      ["voice", "Voice Only"], ["use", "Use for Comparison"], ["rename", "Rename"],
      ["favorite", take.favorite ? "Favorited" : "Favorite"], ["download", "Download"], ["backup", "Backup"], ["delete", "Delete"],
    ]) {
      const button = document.createElement("button");
      button.textContent = title;
      button.dataset.action = action;
      if (action === "favorite") button.setAttribute("aria-pressed", String(take.favorite));
      if (action === "use" && !hasVideo) button.title = "Open the source video to play a synced comparison";
      actions.append(button);
    }
    row.append(detail, actions);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
  $("library-empty").hidden = shown.length > 0;
  text("library-empty", takes.length ? "No saved takes match this filter." : "Save a recording to keep it in this browser.");
  text("saved-count", String(takes.length));
  text("storage-usage", "Saved audio " + bytesLabel(takes.reduce((sum, take) => sum + take.blob.size, 0)));
  $("delete-selected").disabled = selected.size === 0;
}
