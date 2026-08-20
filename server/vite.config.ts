import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/// Serves /listen at the listener page in dev, matching the rewrite production
/// gets from vercel.json.
///
/// Without this, /listen is a 404 that only appears locally — and the one URL
/// it is most important not to get wrong is the one printed on a sign in a
/// church foyer. A route that exists in production and not in dev is a route
/// nobody tests.
function listenerRoute(): Plugin {
  return {
    name: "listener-route",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const path = req.url?.split("?")[0];
        if (path === "/listen" || path === "/listen/") {
          req.url = "/listen.html" + (req.url!.slice(path.length) || "");
        }
        next();
      });
    },
  };
}

// The Vite app (operator console) lives in web/; api/ stays a plain Vercel
// functions directory outside Vite's world. In local dev, /api/* is proxied to
// the deployment so listener signalling works without running Vercel locally.
//
// Three entries: the console at /, the public landing page at /landing.html,
// and a diagnostic at /background-audio-test.html. The landing page is a static
// Persuade surface with its own visual world; it deliberately imports nothing
// from the console bundle. The diagnostic is a standalone spike page that has
// to be reachable over HTTPS from a phone, so it ships with the build rather
// than living in docs/.
export default defineConfig({
  root: "web",
  plugins: [listenerRoute()],
  // Env files live beside package.json, not inside web/, so the one gitignored
  // secrets file this project has (server/.env.local, per DEPLOY.md) is also
  // the one Vite reads. Absolute, because a relative envDir resolves against
  // `root` (web/) and would quietly find nothing. Only VITE_-prefixed values
  // reach the browser.
  envDir: __dirname,
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        // The landing page is the front door — what a church finds by
        // searching — so it holds `/`, and the console it sells sits one door
        // in at `/console`. Before 2026-08-16 these were the other way round,
        // which left the page meant to be discovered at a URL you had to
        // already know.
        landing: resolve(__dirname, "web/index.html"),
        console: resolve(__dirname, "web/console/index.html"),
        backgroundAudioTest: resolve(__dirname, "web/background-audio-test.html"),
        broadcast: resolve(__dirname, "web/broadcast.html"),
        listen: resolve(__dirname, "web/listen.html"),
      },
    },
  },
  server: {
    proxy: {
      // Only /api/signal is left to proxy — the two token-minting routes were
      // deleted on 2026-08-19 when the console became bring-your-own-key only,
      // and a church's API key goes straight to its provider from the browser.
      "/api": {
        target: "https://every-tongue.com",
        changeOrigin: true,
      },
    },
  },
});
