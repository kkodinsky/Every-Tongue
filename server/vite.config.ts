import { resolve } from "node:path";
import { defineConfig } from "vite";

// The Vite app (operator console) lives in web/; api/ stays a plain Vercel
// functions directory outside Vite's world. In local dev, /api/* is proxied
// to the deployed token server so the console can mint real client secrets
// without running Vercel locally.
//
// Three entries: the console at /, the public landing page at /landing.html,
// and a diagnostic at /background-audio-test.html. The landing page is a static
// Persuade surface with its own visual world; it deliberately imports nothing
// from the console bundle. The diagnostic is a standalone spike page that has
// to be reachable over HTTPS from a phone, so it ships with the build rather
// than living in docs/.
export default defineConfig({
  root: "web",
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
      "/api": {
        target: "https://church-translate-token-nine.vercel.app",
        changeOrigin: true,
      },
    },
  },
});
