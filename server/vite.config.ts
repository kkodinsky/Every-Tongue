import { defineConfig } from "vite";

// The Vite app (operator console) lives in web/; api/ stays a plain Vercel
// functions directory outside Vite's world. In local dev, /api/* is proxied
// to the deployed token server so the console can mint real client secrets
// without running Vercel locally.
export default defineConfig({
  root: "web",
  build: {
    outDir: "dist",
    emptyOutDir: true,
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
