// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. `createActionClient` returns a proxy that POSTs `{action, args}`
// to `./actions` and returns the typed response.
//
// `import type { Actions }` is type-only by design: the client bundle never
// pulls in any server runtime (bun:sqlite, file APIs, etc.). With
// `verbatimModuleSyntax: true`, dropping `type` is a compile error.

import type { Actions } from "../../server/src/actions";
import { createActionClient } from "@hatch/space-sdk/client";

const rawApi = createActionClient<typeof Actions>();

// Run 22 exactly-once: every mutating call carries a stable requestId
// (one per user intent). Identical calls already in flight (double-tap)
// share one promise and one requestId, so the server receipt layer can
// replay instead of re-executing after a disconnect. Reads pass through.
const inFlight = new Map<string, Promise<unknown>>();
export const api = new Proxy(rawApi, {
  get(target, prop, receiver) {
    const fn = Reflect.get(target, prop, receiver) as (args: Record<string, unknown>) => Promise<unknown>;
    if (typeof fn !== "function" || prop === "getWorld" || prop === "worldStats") return fn;
    return (args: Record<string, unknown> = {}) => {
      if (!args || typeof args !== "object" || !("token" in args)) return fn(args);
      const { token: _token, ...keyArgs } = args as Record<string, unknown>;
      const key = `${String(prop)}:${JSON.stringify(keyArgs)}`;
      const existing = inFlight.get(key);
      if (existing) return existing;
      // Persist the request id per intent in sessionStorage: if the
      // response is lost (disconnect after the server committed), the
      // next press of the same control reuses the same id and the
      // server replays the stored result instead of re-executing.
      const storeKey = `parlementer-req:${key}`;
      let requestId = "";
      try { requestId = sessionStorage.getItem(storeKey) ?? ""; } catch { requestId = ""; }
      if (!requestId) {
        requestId = `r${Date.now().toString(36)}${crypto.randomUUID().replace(/-/g, "")}`;
        try { sessionStorage.setItem(storeKey, requestId); } catch { /* private mode */ }
      }
      const clearStored = () => { try { sessionStorage.removeItem(storeKey); } catch { /* ignore */ } };
      const promise = fn({ ...args, requestId }).then(
        (v) => { clearStored(); inFlight.delete(key); return v; },
        (err: unknown) => {
          inFlight.delete(key);
          // Run38: NEVER mint a fresh requestId for the same intent
          // after an error — a post-commit fault replayed under a new
          // id double-charges. Same args + same id is the same intent:
          // transient rejections delete their receipt server-side (the
          // retry re-executes), committed faults replay the recorded
          // success delta-0, deterministic failures replay the error.
          // Changing the args changes the key and mints a new intent.
          // Ambiguous failures (network, post-commit fault, rate/
          // transient) keep the stored id — a fresh id could
          // double-charge a committed action. A definitive server
          // rejection (nothing committed) clears it, so a later
          // press after conditions change is a new intent.
          const msg = err instanceof Error ? err.message : String(err);
          if (!/FAULT-INJECTED|network|fetch|timeout|timed out|Terlalu cepat|Coba lagi sesaat|sedang diselesaikan|sedang diterima/i.test(msg)) clearStored();
          throw err;
        },
      );
      inFlight.set(key, promise);
      return promise;
    };
  },
}) as typeof rawApi;

// Re-exported for convenience so client code can do
//
//     import { api, type ApiResponse } from "./api";
//     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
//
// They are also available directly from "@hatch/space-sdk/client".
export type { ApiRequest, ApiResponse } from "@hatch/space-sdk/client";
