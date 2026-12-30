import { resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { isTestSite, markTestSite } from "./web/src/lib/testSite";

/// Serves /listen and /console at their pages in dev, matching the rewrites
/// production gets from vercel.json.
///
/// Without this, /listen is a 404 that only appears locally — and the one URL
/// it is most important not to get wrong is the one printed on a sign in a
/// church foyer. A route that exists in production and not in dev is a route
/// nobody tests. /console is the same story one door in: without its rewrite
/// the dev server's SPA fallback answers `/console` with the LANDING page, so
/// the URL README gives for the console opened the wrong surface locally.
function pageRoutes(): Plugin {
  const pages: Record<string, string> = {
    "/listen": "/listen.html",
    "/console": "/console/index.html",
    "/remote": "/remote.html",
  };
  return {
    name: "page-routes",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const path = req.url?.split("?")[0] ?? "";
        const bare = path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path;
        const target = pages[bare];
        if (target) req.url = target + (req.url!.slice(path.length) || "");
        next();
      });
    },
  };
}

// The Vite app (operator console) lives in web/; api/ stays a plain Vercel
// functions directory outside Vite's world. In local dev, /api/* is proxied
// only when VITE_DEV_API_TARGET is set — to a local `vercel dev`, for example.
// Unset, nothing is proxied. This never forwards to a hosted deployment.
//
// Four production entries: the landing page at /, the console at /console, the
// listener page at /listen, and the console's paired remote at /remote. The
// landing page is a static Persuade surface with its own visual world; it
// deliberately imports nothing from the console bundle. The remote does share
// the console's lib/ — it renders the console's own state, and a second
// implementation of that reading is precisely what must not exist. Two more
// entries, the test rigs, build only outside production — see the note beside
// them.
/// The landing page's mailto. Same rule as web/src/lib/site.ts: a real address
/// when the build set one, otherwise a generic placeholder.
function contactEmail(value: string | undefined): string {
  const email = value?.trim() ?? "";
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email) ? email : "hello@example.com";
}

function htmlContact(email: string): Plugin {
  return {
    name: "html-contact",
    transformIndexHtml(html) {
      return html.replaceAll("__CONTACT_EMAIL__", email);
    },
  };
}

/// A testing copy says so on every page (web/src/lib/testSite.ts).
function htmlTestSite(on: boolean): Plugin {
  return {
    name: "html-test-site",
    transformIndexHtml(html) {
      return on ? markTestSite(html) : html;
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, "");
  const apiTarget = env.VITE_DEV_API_TARGET?.trim() ?? "";
  return {
  root: "web",
  plugins: [pageRoutes(), htmlContact(contactEmail(env.VITE_CONTACT_EMAIL)), htmlTestSite(isTestSite(env.VITE_TEST_SITE))],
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
        listen: resolve(__dirname, "web/listen.html"),
        // The paired remote surface. A production entry rather than a rig: it
        // is opened by scanning a code off the booth screen, on the church's
        // own phone or tablet, during a service.
        remote: resolve(__dirname, "web/remote.html"),
        // The two test rigs — a phone-side background-audio diagnostic and a
        // blip-tone broadcaster — measure things; neither is the service, and
        // OPERATOR-NOTES has had to warn volunteers off /broadcast.html because
        // it shipped to production alongside the real pages. They now build
        // only outside production: `npm run dev`, or
        // `npx vite build --mode development`. A Vercel preview deploy builds
        // in production mode too, so reaching a rig over HTTPS from a phone
        // means a development build behind a tunnel or `vite preview --host`.
        ...(mode === "production"
          ? {}
          : {
              backgroundAudioTest: resolve(__dirname, "web/background-audio-test.html"),
              broadcast: resolve(__dirname, "web/broadcast.html"),
            }),
      },
    },
  },
  // No proxy unless VITE_DEV_API_TARGET names one. A local target such as
  // http://127.0.0.1:3000 is the usual value, where `vercel dev` is serving
  // the functions. The default is to leave /api alone.
  ...(apiTarget
    ? {
        server: {
          proxy: {
            "/api": {
              target: apiTarget,
              changeOrigin: true,
            },
          },
        },
      }
    : {}),
  };
});
