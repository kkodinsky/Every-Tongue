import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installMemoryStore, MemoryStore } from "./memoryStore";
import { createSelfHostServer, lanAddresses, parsePublicUrl, resolveStatic } from "./serve";

const root = mkdtempSync(join(tmpdir(), "et-site-"));
mkdirSync(join(root, "console"));
mkdirSync(join(root, "assets"));
writeFileSync(join(root, "index.html"), "<html><head></head><body>landing</body></html>");
writeFileSync(join(root, "console", "index.html"), "<html><head></head><body>console</body></html>");
writeFileSync(join(root, "listen.html"), "<html><head></head><body>listen</body></html>");
writeFileSync(join(root, "assets", "app-1234.js"), "console.log(1)");
writeFileSync(join(tmpdir(), "et-secret.txt"), "secret");

let joinOrigin: string | null = "https://abc-def.trycloudflare.com";
let trustProxy: "off" | "loopback" | "any" = "off";
const server = createSelfHostServer({ root, joinOrigin: () => joinOrigin, get trustProxy() { return trustProxy; } });
let port = 0;

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
});

/// Raw HTTP, so the Host header and odd paths are sent exactly as written.
function get(
  path: string,
  opts: { host?: string; method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        headers: { Host: opts.host ?? `localhost:${port}`, ...opts.headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("self-host server pages", () => {
  it("serves the four routes the way vercel.json rewrites them, with its headers", async () => {
    for (const [path, text] of [
      ["/", "landing"],
      ["/console", "console"],
      ["/console/", "console"],
      ["/listen", "listen"],
    ] as const) {
      const res = await get(path, { host: "translate.example.org" });
      expect(res.status, path).toBe(200);
      expect(res.body).toContain(text);
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["permissions-policy"]).toContain("microphone=(self)");
    }
    const asset = await get("/assets/app-1234.js");
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect(asset.headers["content-type"]).toContain("javascript");
  });

  it("never serves a file outside the site", async () => {
    for (const path of ["/../et-secret.txt", "/%2e%2e/et-secret.txt", "/..%2fet-secret.txt", "/%00"]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(res.body).not.toContain("secret");
    }
    expect(resolveStatic(root, "/../../etc/passwd")).toBeNull();
    expect(resolveStatic(root, "/..%2f..%2fetc/passwd")).toBeNull();
  });

  it("tells a console on localhost where phones should go, and nobody else", async () => {
    const local = await get("/console");
    expect(local.body).toContain('<meta name="every-tongue-join-origin" content="https://abc-def.trycloudflare.com">');
    const remote = await get("/console", { host: "abc-def.trycloudflare.com" });
    expect(remote.body).not.toContain("every-tongue-join-origin");
    joinOrigin = 'http://x"><script>alert(1)</script>';
    const hostile = await get("/console");
    expect(hostile.body).not.toContain("<script>");
    joinOrigin = null;
    expect((await get("/console")).body).not.toContain("every-tongue-join-origin");
    joinOrigin = "https://abc-def.trycloudflare.com";
  });
});

describe("self-host server api", () => {
  const env = { ...process.env };
  let uninstall: () => void;
  beforeEach(() => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    uninstall = installMemoryStore(new MemoryStore());
  });
  afterEach(() => {
    uninstall();
    process.env = { ...env };
    trustProxy = "off";
  });

  const signal = (body: unknown, headers: Record<string, string> = {}) =>
    get("/api/signal", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  it("runs api/signal.ts and the other functions, answering unknown ones 404", async () => {
    const res = await signal({ action: "feeds", room: "ABCDEF" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ feeds: null });
    expect((await get("/api/signal")).status).toBe(405);
    expect((await get("/api/nope", { method: "POST", body: "{}" })).status).toBe(404);
    // No Stripe, no Supabase, billing off: nothing to sell.
    expect((await get("/api/billing", { method: "POST", body: "{}" })).status).toBe(501);
    expect((await get("/api/gemini-token", { method: "POST", body: '{"action":"issue"}' })).status).toBe(501);
  });

  it("with a relay and no accounts, gives relay credentials only to the console on this computer", async () => {
    process.env.CLOUDFLARE_TURN_KEY_ID = "key";
    process.env.CLOUDFLARE_TURN_API_TOKEN = "token";
    const ice = { action: "ice", room: "ABCDEF", host: "0f1e2d3c4b5a69788796a5b4c3d2e1f0" };
    // Through a tunnel or proxy: the answer a server without a relay gives.
    const forwarded: Record<string, string>[] = [{ "cf-connecting-ip": "203.0.113.7" }, { "x-forwarded-for": "203.0.113.7" }];
    for (const headers of forwarded) {
      const res = await signal(ice, headers);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ iceServers: null });
    }
    // From this computer it reaches api/signal.ts and the relay.
    const inner = globalThis.fetch;
    const servers = [{ urls: ["turn:turn.example.com:3478"], username: "u", credential: "c" }];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("rtc.live.cloudflare.com")
        ? Response.json({ iceServers: servers }, { status: 201 })
        : inner(input, init)) as typeof fetch;
    try {
      expect((await signal({ action: "claim-room", room: ice.room, host: ice.host })).status).toBe(200);
      expect(JSON.parse((await signal(ice)).body)).toEqual({ iceServers: servers });
      // The operator can open it up deliberately.
      process.env.RELAY_OPEN = "true";
      const away = { "x-forwarded-for": "203.0.113.7" };
      const other = { ...ice, room: "BCDEFG" };
      expect((await signal({ ...other, action: "claim-room" }, away)).status).toBe(200);
      expect(JSON.parse((await signal(other, away)).body)).toEqual({ iceServers: servers });
    } finally {
      globalThis.fetch = inner;
    }
  });

  it("refuses a body far larger than any request needs", async () => {
    const res = await get("/api/signal", { method: "POST", body: "x".repeat(300 * 1024) });
    expect(res.status).toBe(413);
  });

  it("rate-limits by the real caller: a forged x-forwarded-for counts only behind a trusted proxy", async () => {
    process.env.SIGNAL_RATE_LIMIT_MAX = "2";
    const ask = (headers: Record<string, string>) => signal({ action: "feeds", room: "ABCDEF" }, headers);
    // Not trusted: every request is 127.0.0.1, whatever it claims.
    expect((await ask({ "x-forwarded-for": "10.0.0.1" })).status).toBe(200);
    expect((await ask({ "x-forwarded-for": "10.0.0.2" })).status).toBe(200);
    expect((await ask({ "x-forwarded-for": "10.0.0.3" })).status).toBe(429);
    // Trusted (a tunnel on this machine): each phone is its own address.
    trustProxy = "loopback";
    expect((await ask({ "cf-connecting-ip": "203.0.113.7" })).status).toBe(200);
    expect((await ask({ "cf-connecting-ip": "203.0.113.8" })).status).toBe(200);
    // Behind Caddy only the entry Caddy appended counts. A forged
    // Cf-Connecting-Ip, or a forged first entry, changes nothing.
    trustProxy = "any";
    expect((await ask({ "x-forwarded-for": "198.51.100.1, 10.0.0.9" })).status).toBe(200);
    expect((await ask({ "x-forwarded-for": "198.51.100.2, 10.0.0.9", "cf-connecting-ip": "1.1.1.1" })).status).toBe(200);
    expect((await ask({ "x-forwarded-for": "198.51.100.3, 10.0.0.9", "cf-connecting-ip": "1.1.1.2" })).status).toBe(429);
  });
});

describe("self-host server settings", () => {
  it("puts the Wi-Fi's private address before virtual adapters and VPNs", () => {
    const net = (address: string) => ({
      address,
      family: "IPv4" as const,
      internal: false,
      netmask: "255.255.255.0",
      mac: "00:00:00:00:00:00",
      cidr: null,
    });
    expect(
      lanAddresses({
        "vEthernet (WSL)": [net("172.20.0.1")],
        utun3: [net("100.64.0.5")],
        en0: [net("169.254.3.4"), net("192.168.1.20")],
        lo: [{ ...net("127.0.0.1"), internal: true }],
      }),
    ).toEqual(["192.168.1.20", "172.20.0.1", "100.64.0.5"]);
  });

  it("takes PUBLIC_URL only as a bare origin, and says what is wrong otherwise", () => {
    expect(parsePublicUrl(undefined)).toBeNull();
    expect(parsePublicUrl(" https://translate.example.org/ ")).toBe("https://translate.example.org");
    expect(parsePublicUrl("http://192.168.1.20:8080")).toBe("http://192.168.1.20:8080");
    for (const bad of ["192.168.1.20:8080", "https://x.org/path", "ftp://x.org", "https://x.org/?a=1"]) {
      expect(parsePublicUrl(bad), bad).toBeInstanceOf(Error);
    }
  });
});
