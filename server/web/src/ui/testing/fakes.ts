/// Store dependencies for tests: the things an AppStore would otherwise reach
/// for that a test host does not have — a signalling server, an AudioContext,
/// localStorage. One copy, typed against the real interfaces, so a fake cannot
/// quietly fall behind the thing it stands in for: two hand-rolled router fakes
/// once disagreed on whether schedulePcm returns anything, and the casts that
/// let them compile hid it.
///
/// Not a test file itself (no `.test.` in the name), so vitest never runs it;
/// imported by nothing in the shipped bundle.
import { afterEach } from "vitest";
import type { OutputRouter } from "../../channel/outputRouter";
import { AppStore } from "../store";
import { SignalClient } from "../../lib/signaling";
import type { KeyValueStorage } from "../../lib/settings";

export function fakeStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
  };
}

/// A signalling server that answers every request with an empty room. A store
/// with listeners enabled polls it; without this the default client would POST
/// to happy-dom's localhost:3000 and spend the test logging refused connections.
export function offlineSignal(): SignalClient {
  return new SignalClient(
    "/api/signal",
    async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ offers: [] }),
      }) as unknown as Response,
  );
}

/// The router's public surface with no AudioContext behind it. `satisfies`
/// rather than a cast: a method the real router gains or changes fails here
/// at typecheck instead of drifting.
type RouterSurface = Pick<
  OutputRouter,
  "onError" | "onDiagnostic" | "state" | "init" | "setVolume" | "enqueue" | "schedulePcm" | "listenerStream" | "close"
>;

export function silentRouter(): OutputRouter {
  const router = {
    onError: null,
    onDiagnostic: null,
    state: "test",
    init: async () => {},
    setVolume: () => {},
    enqueue: () => {},
    // Says it took the chunk, the way a working router does — a test that reads
    // the OUTPUT readout through this fake must see the feed counted.
    schedulePcm: () => true,
    listenerStream: async () => null,
    close: () => {},
  } satisfies RouterSurface;
  return router as unknown as OutputRouter;
}

/// Ends every session and control room a test file's stores opened, after each
/// test. A store that goes live opens the phone room, and every store's remote
/// polls, on real timers; a test that failed before its own cleanup used to
/// leave those loops running into the next test (and, it seems, keep a whole
/// run from finishing). Call once at the top of a test file.
export function stopStoresAfterEach(): void {
  const touched = new Set<AppStore>();
  const proto = AppStore.prototype as unknown as Record<string, (...args: unknown[]) => unknown> & {
    __tracked?: Set<AppStore>;
  };
  if (!proto.__tracked) {
    for (const method of ["goLive", "startRemote", "startListeners"]) {
      const original = proto[method]!;
      proto[method] = function (this: AppStore, ...args: unknown[]) {
        proto.__tracked?.add(this);
        return original.apply(this, args);
      };
    }
  }
  proto.__tracked = touched;
  afterEach(() => {
    for (const store of touched) {
      if (store.sessionOpen) store.stopLive();
      store.stopRemote();
    }
    touched.clear();
  });
}
