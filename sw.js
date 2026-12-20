const prefix = "shadow-dub-studio:" + self.registration.scope + ":";
const cacheName = prefix + "1.2.0";
const shell = [
  "./", "./index.html", "./styles.css", "./manifest.webmanifest",
  "./icons/icon-192.png", "./icons/icon-512.png",
  "./js/app.js", "./js/backup-view.js", "./js/local-media.js", "./js/media-utils.js", "./js/player.js",
  "./js/recording.js", "./js/segments.js", "./js/settings.js", "./js/storage.js", "./js/subtitles.js", "./js/view.js",
  "./js/captions.js", "./js/sync-map.js", "./js/controls.js",
  "./js/audio-demux.js", "./js/reference-audio.js", "./js/timeline-audio.js",
].map(path => new URL(path, self.registration.scope).href);
const assets = new Set(shell);

self.addEventListener("install", event => {
  const requests = shell.map(url => new Request(url, { cache: "reload" }));
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(requests)));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(key => key.startsWith(prefix) && key !== cacheName).map(key => caches.delete(key))),
  ).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (event.request.mode === "navigate") url.search = "";
  if (!assets.has(url.href)) return;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(url.href)) ?? fetch(event.request)));
});
