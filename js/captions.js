import { $, text } from "./view.js";
import { clamp, formatTime } from "./segments.js";
import { cueWindow, searchCues } from "./subtitles.js";

const key = "shadow-dub-studio:appearance";
const defaults = { size: 0, count: 7, ink: "#000000", highlight: "#ffe331", outline: 2,
  position: "Right", timestamps: true };
const colors = { Black: "#000000", White: "#ffffff", Yellow: "#ffe331", Green: "#30ec72", Cyan: "#32f4ff", Red: "#ff3045" };
const contrast = hex => {
  const [r, g, b] = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16));
  return .299 * r + .587 * g + .114 * b > 135 ? "black" : "white";
};

function line(cue, timestamps, tag) {
  const row = document.createElement(tag);
  row.dataset.cue = cue.index;
  if (timestamps) {
    const time = document.createElement("time");
    time.textContent = formatTime(cue.start).padStart(5, "0");
    row.append(time);
  }
  const words = document.createElement("span");
  words.textContent = cue.text;
  row.append(words);
  return row;
}

export function captions({ storage, enabled, toggle, seek, bookmarks, save }) {
  const overlay = $("subtitle-overlay");
  const list = $("cue-list");
  let style = { ...defaults };
  try {
    const saved = JSON.parse(storage.getItem(key));
    if (saved && [5,6,7,8].includes(saved.count) && [saved.ink, saved.highlight].every(c => /^#[\da-f]{6}$/i.test(c))) {
      style = { ...style, ...saved };
    }
  } catch { /* Local preferences are optional. */ }
  let last, current, focus, manual = false;
  const size = () => style.size || clamp(Math.round(Math.min(innerWidth / 53, innerHeight / 27)), 16, 32);

  function apply() {
    $("show-overlay").checked = enabled();
    $("timestamps").checked = style.timestamps;
    for (const id of ["position", "count", "outline"]) $(id).value = style[id];
    $("size").value = size();
    text("pixels", size() + "px");
    for (const id of ["ink", "highlight"]) {
      $(id).querySelector("input").value = style[id];
      for (const button of $(id).querySelectorAll("button")) {
        button.setAttribute("aria-pressed", button.dataset.hex === style[id]);
      }
      overlay.style.setProperty("--" + id, style[id]);
    }
    overlay.style.setProperty("--size", size() + "px");
    overlay.style.setProperty("--outline", style.outline + "px");
    overlay.style.setProperty("--contrast", contrast(style.ink));
    overlay.style.setProperty("--accent-contrast", contrast(style.highlight));
    overlay.dataset.side = style.position;
    if (last) render(...last, true);
  }
  function change(patch) {
    style = { ...style, ...patch };
    try { storage.setItem(key, JSON.stringify(style)); } catch { /* Use in this tab. */ }
    apply();
  }
  for (const id of ["ink", "highlight"]) {
    const label = $(id).textContent;
    for (const [name, hex] of Object.entries(colors)) {
      const button = document.createElement("button");
      button.title = label + " · " + name;
      button.setAttribute("aria-label", button.title);
      button.dataset.hex = button.style.backgroundColor = hex;
      button.onclick = () => change({ [id]: hex });
      $(id).append(button);
    }
    const custom = document.createElement("input");
    custom.type = "color";
    custom.setAttribute("aria-label", "Custom " + label);
    custom.oninput = () => change({ [id]: custom.value });
    $(id).append(custom);
  }
  for (const id of ["count", "size", "outline"]) $(id).oninput = () => change({ [id]: +$(id).value });
  $("position").onchange = () => change({ position: $("position").value });
  $("timestamps").onchange = () => change({ timestamps: $("timestamps").checked });
  $("show-overlay").onchange = toggle;
  $("reset-appearance").onclick = () => { if (!enabled()) toggle(); change(defaults); };
  $("larger").onclick = () => change({ size: Math.min(52, size() + 2) });
  $("smaller").onclick = () => change({ size: Math.max(16, size() - 2) });
  window.addEventListener("resize", apply);
  function follow() {
    const row = list.querySelector('[data-cue="' + focus + '"]');
    if (!row || !list.clientHeight) return;
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
  }
  for (const type of ["wheel", "touchmove", "keydown"]) {
    list.addEventListener(type, () => { manual = true; $("follow").hidden = false; }, { passive: true });
  }
  list.onpointerdown = event => {
    if (event.target === list) { manual = true; $("follow").hidden = false; }
  };
  $("follow").onclick = () => { manual = false; $("follow").hidden = true; follow(); };
  $("transcript").ontoggle = follow;
  list.onclick = event => {
    const row = event.target.closest("[data-cue]");
    if (row) { seek(+row.dataset.cue); $("follow").click(); }
  };
  function filter() {
    if (!last) return;
    build(last[0].cues);
    render(...last, true);
  }
  $("find").onclick = () => {
    $("filters").hidden = !$("filters").hidden;
    if ($("filters").hidden) {
      $("search-dialogue").value = "";
      $("bookmarked-only").checked = false;
      filter();
    } else $("search-dialogue").focus();
  };
  $("search-dialogue").oninput = filter;
  $("bookmarked-only").onchange = filter;
  $("bookmark").onclick = () => {
    if (focus < 0) return;
    if (bookmarks().has(focus)) bookmarks().delete(focus);
    else bookmarks().add(focus);
    save();
    filter();
  };
  function build(cues) {
    const fragment = document.createDocumentFragment();
    const shown = searchCues(cues, $("search-dialogue").value, bookmarks(), $("bookmarked-only").checked);
    $("find").hidden = !cues.length;
    for (const cue of shown) {
      const item = document.createElement("li");
      item.append(line(cue, true, "button"));
      fragment.append(item);
    }
    list.replaceChildren(fragment);
    $("cue-empty").hidden = !!cues.length;
    text("cue-count", cues.length ? cues.length + " lines" : "");
    current = null;
    manual = false;
    $("follow").hidden = true;
  }

  function render(timeline, time, offset, force = false) {
    last = [timeline, time, offset];
    const { active, focus: index, visible } = cueWindow(timeline, time, offset, style.count);
    const signature = index + "/" + active.map(cue => cue.index).join(",");
    if (!force && current === signature) return;
    current = signature;
    focus = index;
    for (const old of list.querySelectorAll("[aria-current]")) old.removeAttribute("aria-current");
    for (const cue of active) list.querySelector('[data-cue="' + cue.index + '"]')?.setAttribute("aria-current", "true");
    text("bookmark", bookmarks().has(focus) ? "Remove Bookmark" : "Bookmark Line");
    const wide = $("player").classList.contains("wide");
    if (!manual && !wide) follow();
    const cues = wide ? visible : active;
    overlay.hidden = !enabled() || !cues.length;
    if (overlay.hidden) return;
    const rows = cues.map(cue => {
      const row = line(cue, wide && style.timestamps, "div");
      if (active.includes(cue)) row.className = "speaking";
      return row;
    });
    overlay.replaceChildren(...rows);
    overlay.style.fontSize = "";
    if (!wide) return;
    const height = overlay.clientHeight;
    const gap = parseFloat(getComputedStyle(overlay).rowGap);
    let used = rows.reduce((sum, row) => sum + row.offsetHeight, (rows.length - 1) * gap);
    // Trim the furthest context first, never the current cue.
    while (used > height && rows.length > 1) {
      const first = index - Number(rows[0].dataset.cue);
      const end = Number(rows.at(-1).dataset.cue) - index;
      const remove = first >= end ? rows.shift() : rows.pop();
      used -= remove.offsetHeight + gap;
      remove.remove();
    }
    let pixels = size();
    while (rows[0].offsetHeight > height && pixels > 12) overlay.style.fontSize = --pixels + "px";
  }
  apply();
  return { build, render, apply, reset() {
    style = { ...defaults };
    try { storage.removeItem(key); } catch { /* Session only. */ }
    apply();
  } };
}
