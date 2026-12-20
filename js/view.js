import { formatTime } from "./segments.js";
import { searchCues } from "./subtitles.js";

export const $ = id => document.getElementById(id);
export const text = (id, value) => {
  const element = $(id);
  if (element.textContent !== value) element.textContent = value;
};

export function toggleButton(id, pressed, label) {
  $(id).setAttribute("aria-pressed", String(pressed));
  text(id, label);
}

export function notice(message, kind = "") {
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

export class TranscriptView {
  constructor(onSelect) {
    this.list = $("cue-list");
    this.rows = new Map();
    this.lastActive = new Set();
    this.manualUntil = 0;
    const suspendFollow = () => { this.manualUntil = performance.now() + 8000; };
    for (const event of ["wheel", "pointerdown", "touchstart", "keydown"]) {
      this.list.addEventListener(event, suspendFollow, { passive: true });
    }
    this.list.addEventListener("click", event => {
      const row = event.target.closest("button[data-cue]");
      if (row) onSelect(Number(row.dataset.cue), event.shiftKey);
    });
  }

  build(cues, { search, bookmarks, bookmarkedOnly, hidden }) {
    const fragment = document.createDocumentFragment();
    this.rows.clear();
    this.lastActive.clear();
    const matches = searchCues(cues, hidden ? "" : search, bookmarks, bookmarkedOnly);
    for (const cue of matches) {
      const item = document.createElement("li");
      const row = document.createElement("button");
      row.dataset.cue = cue.index;
      const time = document.createElement("time");
      time.textContent = formatTime(cue.start, true);
      const dialogue = document.createElement("span");
      dialogue.className = "cue-text";
      dialogue.textContent = hidden ? "Line " + (cue.index + 1) : cue.text;
      const mark = document.createElement("span");
      mark.className = "cue-mark";
      mark.textContent = bookmarks.has(cue.index) ? "★" : "";
      if (mark.textContent) mark.setAttribute("aria-label", "Bookmarked");
      row.append(time, dialogue, mark);
      item.append(row);
      fragment.append(item);
      this.rows.set(cue.index, row);
    }
    this.list.replaceChildren(fragment);
    $("cue-empty").hidden = matches.length > 0;
    text("cue-empty", cues.length ? "No lines match this filter." : "Open SRT or WebVTT subtitles to browse dialogue.");
    text("cue-count", cues.length ? (matches.length === cues.length ? cues.length + " lines" : matches.length + " of " + cues.length) : "");
  }

  select(selection, bookmarks) {
    for (const [index, row] of this.rows) {
      const selected = selection?.type === "cues" && index >= selection.first && index <= selection.last;
      row.classList.toggle("selected", selected);
      row.setAttribute("aria-pressed", String(selected));
      const mark = row.lastElementChild;
      mark.textContent = bookmarks.has(index) ? "★" : "";
      if (mark.textContent) mark.setAttribute("aria-label", "Bookmarked");
      else mark.removeAttribute("aria-label");
    }
  }

  active(cues, follow) {
    const next = new Set(cues.map(cue => cue.index));
    const changed = next.size !== this.lastActive.size || [...next].some(index => !this.lastActive.has(index));
    if (!changed) return;
    for (const index of this.lastActive) this.rows.get(index)?.removeAttribute("aria-current");
    for (const index of next) this.rows.get(index)?.setAttribute("aria-current", "true");
    this.lastActive = next;
    if (follow && performance.now() >= this.manualUntil && $("transcript").open) this.reveal(cues.at(-1)?.index);
  }

  reveal(index) {
    const row = this.rows.get(index);
    if (!row || !this.list.clientHeight) return;
    const view = this.list.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    if (bounds.top < view.top || bounds.bottom > view.bottom) {
      this.list.scrollTop += bounds.top - view.top - view.height / 3;
    }
  }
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
      take.mode === "own" ? "Own Words take" : "Dub take");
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
      ["favorite", take.favorite ? "Favorited" : "Favorite"], ["download", "Download"], ["delete", "Delete"],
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
