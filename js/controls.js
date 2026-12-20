import { $ } from "./view.js";

const paths = {
  search: "M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0 M15 15l6 6",
  video: "M3 5h12v14H3z M15 10l6-4v12l-6-4",
  music: "M9 17V5l11-2v12 M9 9l11-2 M9 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M20 15a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  cc: "M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2 M10 10a2.5 2.5 0 1 0 0 4 M18 10a2.5 2.5 0 1 0 0 4",
  library: "M3 4v16 M8 4v16 M13 4v16 M17 4l4 16",
  settings: "M9 4l1-2h4l1 2 2 1 2.5-.2 2 3.5L20 11v2l1.5 2.7-2 3.5L17 19l-2 1-1 2h-4l-1-2-2-1-2.5.2-2-3.5L4 13v-2L2.5 8.3l2-3.5L7 5z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0",
  open: "M2 18V5h7l3 3h7v2 M2 19l3-8h17l-3 8z",
  play: "M6 4l13 8-13 8z", pause: "M6 5h3v14H6z M15 5h3v14h-3z",
  volume: "M3 9h4l5-5v16l-5-5H3z M16 8q4 4 0 8 M19 5q6 7 0 14",
  muted: "M3 9h4l5-5v16l-5-5H3z M16 9l6 6m0-6-6 6",
  sound: "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4",
  expand: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  shrink: "M9 4v5H4m11-5v5h5M4 15h5v5m6 0v-5h5",
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0z M5 11a7 7 0 0 0 14 0 M12 18v4m-3 0h6",
  dot: "M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  stop: "M6 6h12v12H6z", again: "M3 4v6h6 M3 10a9 9 0 1 1 1 7",
  save: "M4 3h13l4 4v14H3V3z M8 3v6h8V3 M8 21v-7h8v7",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  more: "M5 12h.5m6.5 0h.5m6.5 0h.5", close: "M6 6l12 12M18 6 6 18",
  lines: "M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12",
};

export function icon(node, name, label) {

  if (label) {
    node.title = label;
    node.setAttribute("aria-label", label);
  }
  if (node.querySelector("svg") && node.dataset.icon === name) return;
  node.dataset.icon = name;
  node.querySelector("svg")?.remove();
  const solid = ["play", "pause", "stop", "dot"].includes(name);
  node.insertAdjacentHTML("afterbegin", `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${solid ? "currentColor" : "none"}" stroke="currentColor" stroke-width="${name === "more" ? 3 : 1.8}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`);
}

export function setupControls({ redraw, toggle, endTest, playing }) {
  const root = $("player");
  const stage = root.querySelector(".stage");
  let panel;
  let timeout;
  for (const node of document.querySelectorAll("[data-icon]")) icon(node, node.dataset.icon);

  function show() {
    clearTimeout(timeout);
    root.classList.remove("asleep");
    if (playing() && !panel && root.classList.contains("wide")) {
      timeout = setTimeout(() => {
        if (playing() && !panel && !root.matches(":has(:focus-visible)")) root.classList.add("asleep");
      }, 3000);
    }
  }
  function close() {
    if (!panel) return;
    const button = document.querySelector('[data-panel="' + panel.id + '"]');
    button.setAttribute("aria-expanded", "false");
    panel.hidden = true;
    panel = null;
    endTest();
    show();
  }
  for (const button of root.querySelectorAll("[data-panel]")) {
    button.setAttribute("aria-expanded", "false");
    button.onclick = () => {
      const same = panel?.id === button.dataset.panel;
      close();
      if (same) return;
      panel = $(button.dataset.panel);
      panel.hidden = false;
      button.setAttribute("aria-expanded", "true");
      show();
    };
  }
  document.addEventListener("pointerdown", event => {
    if (!event.target.closest(".panel,[data-panel]")) close();
  });
  root.querySelector("[data-dismiss]").onclick = close;
  function layout() {
    document.documentElement.style.setProperty("--stage-height", stage.clientHeight + "px");
    root.style.setProperty("--top", ($("dock").offsetHeight + 26) + "px");
    root.style.setProperty("--bottom", ($("transport").offsetHeight + 10) + "px");
    redraw(true);
  }
  const observer = new ResizeObserver(layout);
  for (const element of [stage, $("dock"), $("transport")]) observer.observe(element);
  const full = () => document.fullscreenElement || document.webkitFullscreenElement;
  function resize(wide) {
    root.classList.toggle("wide", wide);
    document.querySelector("header").inert = wide;
    $("transcript").inert = wide;
    icon($("fullscreen"), wide ? "shrink" : "expand", wide ? "Exit fullscreen" : "Fullscreen");
    show();
    layout();
  }
  for (const event of ["fullscreenchange", "webkitfullscreenchange"]) {
    document.addEventListener(event, () => resize(full() === root));
  }
  $("fullscreen").onclick = async () => {
    close();
    if (full()) {
      await (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
    } else if (root.classList.contains("wide")) resize(false);
    else {
      try { await (root.requestFullscreen ?? root.webkitRequestFullscreen).call(root); }
      catch { resize(true); }
    }
  };
  for (const event of ["pointermove", "pointerdown", "focusin", "keydown"]) root.addEventListener(event, show);
  $("video").onclick = event => {
    if (!root.classList.contains("wide") || event.pointerType !== "touch") toggle();
  };
  document.addEventListener("keydown", event => {
    show();
    if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
    if (panel) close();
    else if (!full()) resize(false);
  });
  const compact = matchMedia("(max-width:860px)");
  const collapse = () => { $("transcript").open = !compact.matches; };
  compact.onchange = collapse;
  collapse();
  $("transcript").querySelector("summary").onclick = event => {
    if (!compact.matches) event.preventDefault();
  };
  return { show, close };
}
