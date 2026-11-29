// Minimal pass-through service worker for Every Tongue PWA installability.
// Deliberately caches nothing: deploys must reach congregants immediately
// without stale HTML, JS, or signalling logic surviving in a phone's cache.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", () => {
  // Pass through to the network without interception.
});
