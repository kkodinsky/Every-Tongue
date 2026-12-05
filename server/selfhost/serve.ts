/// Every Tongue as one program: the built pages, the `api/` functions, and an
/// in-memory store, on one port. No Vercel, no Upstash, no Supabase.
///
///   npm run selfhost              build, then serve on http://localhost:8080
///   npm run selfhost -- --tunnel  the same, plus a public https address
///
/// It runs anywhere Node 22 runs: the sound-desk laptop itself, a small server,
/// or the Docker image (Dockerfile beside package.json). See docs/SELF-HOSTING.md
/// for the organizer's version of this.
///
/// What each piece is, and why:
///
/// - The pages are the same `vite build` output Vercel serves, with the same
///   rewrites and security headers (read from vercel.json, so the two cannot
///   drift apart).
/// - `/api/<name>` calls the same handler Vercel would, unchanged. Each one
///   reads its configuration from the environment, so a self-hosted copy with
///   no Supabase, Stripe or Gemini key simply has those features switched off
///   (accounts, billing, included time), exactly as a Vercel deploy without
///   them does. Translation runs on the organization's own key in the browser.
/// - The store is selfhost/memoryStore.ts unless UPSTASH_REDIS_REST_URL is set,
///   in which case the real one is used (several processes need a shared one).
///
/// The address the QR code carries. The console makes its listener QR from its
/// own address, and the console has to run on `localhost` (browsers only give
/// the microphone to https or localhost). A phone cannot open "localhost", so
/// when the console is opened on localhost this tells it which address phones
/// should use instead: the public tunnel if one is up, PUBLIC_URL if set, or
/// this machine's address on the local network. Opened at any other address,
/// the console already has the right one and nothing is added.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import vercel from "../vercel.json";
import * as billing from "../api/billing";
import * as geminiToken from "../api/gemini-token";
import * as signal from "../api/signal";
import * as stripeWebhook from "../api/stripe-webhook";
import { installMemoryStore, MemoryStore } from "./memoryStore";

type Handler = (request: Request) => Promise<Response>;

/// Every function Vercel would deploy from api/. Each answers 501 (or its own
/// "not configured") when the environment it needs is missing.
export const API: Record<string, Handler> = {
  signal: signal.POST,
  "gemini-token": geminiToken.POST,
  billing: billing.POST,
  "stripe-webhook": stripeWebhook.POST,
};

/// Larger than anything api/ accepts (an SDP is at most 64 KB, a Stripe event
/// tens), small enough that a stranger cannot make this buffer much.
const MAX_BODY_BYTES = 128 * 1024;
/// A real request body arrives in milliseconds. One trickled in slower than
/// this is holding a connection open on purpose.
const BODY_DEADLINE_MS = 5_000;
/// Open connections one address may hold. A phone keeps one or two; a whole
/// congregation on one Wi-Fi shares an address, but only when it reaches this
/// server directly (through the tunnel or a proxy, every caller is that
/// proxy, which is not limited here).
const MAX_CONNECTIONS_PER_ADDRESS = 256;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

const REWRITES = new Map<string, string>(
  (vercel.rewrites as { source: string; destination: string }[]).map((r) => [r.source, r.destination]),
);
const HEADERS = (vercel.headers as { source: string; headers: { key: string; value: string }[] }[]).flatMap(
  (h) => h.headers,
);

export interface ServeOptions {
  /// The built site (vite build's web/dist).
  root: string;
  /// The address phones should be given when the console is on localhost.
  /// Called per request, because a tunnel's address arrives after start.
  joinOrigin: () => string | null;
  /// This server's public origin, when it has one (PUBLIC_URL). Handlers build
  /// return links from the request's origin, which would otherwise be
  /// whatever Host header the caller sent.
  publicOrigin?: string | null;
  /// Whose word to take for the real client's address, which api/ rate-limits
  /// by. "off": nobody's, the connection's own address counts. "loopback": a
  /// tunnel or proxy on this machine (cloudflared). "any": every peer, for a
  /// server reachable ONLY through its reverse proxy (compose.https.yaml).
  /// Trusting a peer that is not a proxy lets a caller claim any address, and
  /// so dodge, or use up, someone else's limit.
  trustProxy: "off" | "loopback" | "any";
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/// The caller's address, as api/ expects to find it in x-forwarded-for.
export function callerAddress(req: IncomingMessage, trustProxy: ServeOptions["trustProxy"]): string {
  const socket = req.socket.remoteAddress ?? "unknown";
  // Only the header the trusted proxy itself sets. Any other a caller can
  // send through it unchanged, and would pick their own address with.
  if (trustProxy === "loopback" && isLoopback(socket)) {
    // cloudflared: Cloudflare's edge sets Cf-Connecting-Ip, overwriting any
    // the caller sent.
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim();
  }
  if (trustProxy === "any") {
    // A reverse proxy (Caddy, nginx) APPENDS the address it saw to
    // X-Forwarded-For, so the last entry is the one it vouches for; anything
    // before it may be the caller's own invention.
    const forwarded = req.headers["x-forwarded-for"];
    const list = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",");
    const last = list[list.length - 1]?.trim();
    if (last) return last;
  }
  return socket.replace(/^::ffff:/, "");
}

async function readBody(req: IncomingMessage): Promise<Buffer | "too_large"> {
  const chunks: Buffer[] = [];
  let size = 0;
  const deadline = setTimeout(() => req.destroy(), BODY_DEADLINE_MS);
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return "too_large";
      chunks.push(chunk as Buffer);
    }
  } finally {
    clearTimeout(deadline);
  }
  return Buffer.concat(chunks);
}

/// Whether the request comes from this computer itself (the console on
/// localhost), not through a tunnel or proxy that also connects from here.
function fromThisMachine(req: IncomingMessage): boolean {
  return (
    isLoopback(req.socket.remoteAddress) &&
    req.headers["cf-connecting-ip"] === undefined &&
    req.headers["x-forwarded-for"] === undefined
  );
}

/// Whether api/signal.ts would hand relay credentials to anyone who asks: a
/// relay is configured and there are no accounts to tie them to, so it can
/// only count by caller address. Each set is six hours of relay traffic
/// billed to the operator with no cap on volume.
function relayOpenToAll(): boolean {
  const turn = process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN;
  const accounts =
    (process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL) &&
    (process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY);
  return Boolean(turn) && !accounts;
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body?: string | Buffer): void {
  for (const { key, value } of HEADERS) res.setHeader(key, value);
  res.writeHead(status, headers);
  res.end(body);
}

async function api(req: IncomingMessage, res: ServerResponse, handler: Handler, options: ServeOptions): Promise<void> {
  if (req.method !== "POST") {
    send(res, 405, { Allow: "POST", "Content-Type": "application/json" }, '{"error":"method_not_allowed"}');
    return;
  }
  const body = await readBody(req);
  if (body === "too_large") {
    // The rest of the body is not wanted, so the connection cannot be reused.
    send(res, 413, { "Content-Type": "application/json", Connection: "close" }, '{"error":"too_large"}');
    res.once("finish", () => req.socket?.destroy());
    return;
  }
  // With no accounts, relay credentials go only to the console on this
  // computer, unless the operator chose otherwise (RELAY_OPEN=true). Anyone
  // else gets the answer a server with no relay gives.
  if (handler === API.signal && relayOpenToAll() && process.env.RELAY_OPEN !== "true" && !fromThisMachine(req)) {
    let action: unknown;
    try {
      action = (JSON.parse(body.toString("utf8")) as { action?: unknown }).action;
    } catch {
      action = undefined;
    }
    if (action === "ice") {
      send(res, 200, { "Content-Type": "application/json" }, '{"iceServers":null}');
      return;
    }
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name === "x-forwarded-for" || name === "x-real-ip") continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  headers.set("x-forwarded-for", callerAddress(req, options.trustProxy));
  const host = req.headers.host ?? "localhost";
  const proxied =
    options.trustProxy === "any" || (options.trustProxy === "loopback" && isLoopback(req.socket.remoteAddress));
  const proto = req.headers["x-forwarded-proto"] === "https" && proxied ? "https" : "http";
  const origin = options.publicOrigin ?? `${proto}://${host}`;
  const request = new Request(`${origin}${req.url ?? "/"}`, {
    method: "POST",
    headers,
    body: new Uint8Array(body),
  });
  let response: Response;
  try {
    response = await handler(request);
  } catch (e) {
    console.error(`[selfhost] ${req.url} failed:`, e instanceof Error ? e.message : e);
    send(res, 500, { "Content-Type": "application/json" }, '{"error":"internal"}');
    return;
  }
  const out: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    out[name] = value;
  });
  send(res, response.status, out, Buffer.from(await response.arrayBuffer()));
}

/// The file a path names inside `root`, or null. Never outside `root`.
export function resolveStatic(root: string, pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path.includes("\0")) return null;
  const bare = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const rewritten = REWRITES.get(bare) ?? (path.endsWith("/") ? `${path}index.html` : path);
  const full = normalize(join(root, rewritten));
  return full === root || full.startsWith(root.endsWith(sep) ? root : root + sep) ? full : null;
}

const JOIN_META = "every-tongue-join-origin";

function isLocalHost(host: string | undefined): boolean {
  const name = (host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, options: ServeOptions) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, { Allow: "GET, HEAD" });
    return;
  }
  let file = resolveStatic(options.root, pathname);
  if (file) {
    const info = await stat(file).catch(() => null);
    if (info?.isDirectory()) file = join(file, "index.html");
    else if (!info?.isFile()) file = null;
  }
  const body = file ? await readFile(file).catch(() => null) : null;
  if (!file || !body) {
    send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found");
    return;
  }
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  // Vite fingerprints everything under /assets/, so it can be kept for good.
  const cache = pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
  let out: Buffer = body;
  if (type.startsWith("text/html") && isLocalHost(req.headers.host)) {
    const origin = options.joinOrigin();
    if (origin) {
      const meta = `<meta name="${JOIN_META}" content="${origin.replace(/[^A-Za-z0-9:/.\-\[\]]/g, "")}">`;
      out = Buffer.from(body.toString("utf8").replace(/<head>/i, (head) => `${head}\n    ${meta}`));
    }
  }
  send(res, 200, { "Content-Type": type, "Cache-Control": cache }, req.method === "HEAD" ? undefined : out);
}

export function createSelfHostServer(options: ServeOptions) {
  // Checked every few seconds rather than Node's 30, so a held-open
  // connection is let go close to its deadline.
  const server = createServer({ connectionsCheckingInterval: 2_000 }, (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const match = /^\/api\/([a-z-]+)$/.exec(pathname);
    const handler = match ? API[match[1]!] : undefined;
    const work = match
      ? handler
        ? api(req, res, handler, options)
        : Promise.resolve(send(res, 404, { "Content-Type": "application/json" }, '{"error":"not_found"}'))
      : serveStatic(req, res, pathname, options);
    work.catch((e: unknown) => {
      console.error("[selfhost] request failed:", e instanceof Error ? e.message : e);
      if (!res.headersSent) send(res, 500, { "Content-Type": "text/plain" }, "Internal error");
      else res.end();
    });
  });
  // Vercel bounded these for us. A request here is a few kilobytes, so a
  // connection that takes longer than this is not a phone, and idle ones held
  // open on purpose must not use up the laptop's file handles.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 2_000;
  const open = new Map<string, number>();
  server.on("connection", (socket) => {
    const address = socket.remoteAddress ?? "";
    if (isLoopback(address)) return; // the tunnel, a local proxy, this computer
    const count = (open.get(address) ?? 0) + 1;
    if (count > MAX_CONNECTIONS_PER_ADDRESS) {
      socket.destroy();
      return;
    }
    open.set(address, count);
    socket.once("close", () => {
      const left = (open.get(address) ?? 1) - 1;
      if (left <= 0) open.delete(address);
      else open.set(address, left);
    });
  });
  return server;
}

/// Adapters that are never the Wi-Fi or Ethernet phones share: virtual
/// machines, containers, VPNs.
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|utun|tun|tap|wg|tailscale|zt|ham)/i;

function privateIPv4(address: string): boolean {
  const [a, b] = address.split(".").map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/// This machine's addresses phones on the same network could reach, best
/// first: private addresses on real adapters, then any other.
export function lanAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const found: { address: string; rank: number }[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const net of list ?? []) {
      if (net.family !== "IPv4" || net.internal || net.address.startsWith("169.254.")) continue;
      const rank = (VIRTUAL.test(name) ? 2 : 0) + (privateIPv4(net.address) ? 0 : 1);
      found.push({ address: net.address, rank });
    }
  }
  return found.sort((x, y) => x.rank - y.rank).map((f) => f.address);
}

/// PUBLIC_URL as a bare origin, or an error that says what is wrong with it.
export function parsePublicUrl(value: string | undefined): string | null | Error {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if ((url.protocol === "http:" || url.protocol === "https:") && (url.pathname === "/" || url.pathname === "") && !url.search && !url.username) {
      return url.origin;
    }
  } catch {
    // Said below.
  }
  return new Error(
    `PUBLIC_URL must be an address with nothing after it, like https://translate.example.org or http://192.168.1.20:8080 (got "${raw}").`,
  );
}

/// Starts a Cloudflare quick tunnel (no account needed) and reports its
/// https address once cloudflared prints it. The address is new every start.
function startTunnel(port: number, onUrl: (url: string | null) => void): void {
  const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let found = false;
  const scan = (chunk: Buffer) => {
    // Every match, not the first: cloudflared's own errors name
    // https://api.trycloudflare.com, which is not a tunnel.
    for (const [url] of chunk.toString().matchAll(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g)) {
      if (found || url === "https://api.trycloudflare.com") continue;
      found = true;
      onUrl(url);
    }
  };
  child.stdout.on("data", scan);
  child.stderr.on("data", scan);
  child.on("error", () => {
    console.error(
      "\n  The tunnel needs cloudflared, which is not installed.\n" +
        "  Install it (free): https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/\n" +
        "  Then run this again. Without it, only phones on this network can join.\n",
    );
  });
  child.on("exit", (code) => {
    if (code === null) return;
    console.error(
      `\n  The public address stopped (cloudflared exited ${code}). Only phones on this network can join now.\n` +
        "  Reload the console so its QR code points at the address that still works.\n",
    );
    onUrl(null);
  });
  process.once("exit", () => child.kill());
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const port = Number(process.env.PORT ?? 8080);
  const bind = process.env.HOST ?? "0.0.0.0";
  const tunnel = args.has("--tunnel") || process.env.TUNNEL === "cloudflare";
  const here = fileURLToPath(new URL(".", import.meta.url));
  // Bundled to selfhost/dist/serve.mjs, so the site is two folders up.
  const root = resolve(process.env.SITE_DIR ?? join(here, "..", "..", "web", "dist"));

  if (!process.env.UPSTASH_REDIS_REST_URL && !process.env.KV_REST_API_URL) {
    const mb = Number(process.env.STORE_MAX_MB);
    installMemoryStore(new MemoryStore(Date.now, undefined, Number.isInteger(mb) && mb > 0 ? mb * 1024 * 1024 : undefined));
  }

  const parsed = parsePublicUrl(process.env.PUBLIC_URL);
  if (parsed instanceof Error) {
    console.error(`\n  ${parsed.message}\n`);
    process.exit(1);
  }
  const publicUrl = parsed;
  // Inside a container its own address is a private bridge no phone can
  // reach, so it is never guessed there: PUBLIC_URL says it instead.
  const inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  const lans = inContainer ? [] : lanAddresses();
  const lan = lans[0] ?? null;
  let tunnelUrl: string | null = null;
  const joinOrigin = () => tunnelUrl ?? publicUrl ?? (lan ? `http://${lan}:${port}` : null);

  const server = createSelfHostServer({
    root,
    joinOrigin,
    publicOrigin: publicUrl,
    // A tunnel on this machine forwards for its callers; TRUST_PROXY=true is
    // for a server whose only way in is its reverse proxy.
    trustProxy: process.env.TRUST_PROXY === "true" ? "any" : tunnel ? "loopback" : "off",
  });
  server.listen(port, bind, () => {
    const lines = [
      "",
      "  Every Tongue is running.",
      "",
      `  Console (open on this computer):  http://localhost:${port}/console`,
    ];
    if (publicUrl) lines.push(`  Phones join at:                   ${publicUrl}/listen`);
    else if (lan) {
      lines.push(`  Phones on this Wi-Fi join at:     http://${lan}:${port}/listen`);
      if (lans.length > 1) {
        lines.push(
          `  (Other addresses here: ${lans.slice(1).join(", ")}. If phones cannot open the one above,`,
          `  start with PUBLIC_URL=http://<the right one>:${port} instead.)`,
        );
      }
    }
    else if (inContainer && !tunnel) {
      lines.push(
        "  Set PUBLIC_URL to the address phones use (for example http://192.168.1.20:8080)",
        "  so the console's QR code points there.",
      );
    }
    if (tunnel) {
      lines.push(
        "",
        "  Starting a public https address for phones on any network…",
        "  Open (or reload) the console once it says the address is ready.",
      );
    }
    lines.push("", "  The QR code in the console already points at the right address.", "  Stop with Ctrl+C.", "");
    console.log(lines.join("\n"));
    if (tunnel) {
      startTunnel(port, (url) => {
        tunnelUrl = url;
        if (!url) return;
        console.log(
          `\n  Public address ready: ${url}\n` +
            `  Phones on any network join at ${url}/listen\n` +
            "  This address changes each time you start. Reload the console to update its QR.\n",
        );
      });
    }
  });
  // Stop cleanly on Ctrl+C and on `docker stop` (node is PID 1 there and
  // ignores signals it has no handler for).
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
