import { resolve } from "node:path";
import { defineConfig } from "vite";

// The Vite app (operator console) lives in web/; api/ stays a plain Vercel
// functions directory outside Vite's world. In local dev, /api/* is proxied
// to the deployed token server so the console can mint real client secrets
// without running Vercel locally.
//
// Two entries: the console at / and the public landing page at /landing.html.
// The landing page is a static Persuade surface with its own visual world; it
// deliberately imports nothing from the console bundle.
export default defineConfig({
  root: "web",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        console: resolve(__dirname, "web/index.html"),
        landing: resolve(__dirname, "web/landing.html"),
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
