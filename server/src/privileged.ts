// Host-only capabilities for Parlementer 2D Multiplayer: password hashing and
// session-token generation use node:crypto, which action code may not import.
// Actions reach these through ctx.executePrivileged with the contracts below.

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

export const Contracts = definePrivilegedContracts({
  hashPassword: {
    request: z.object({ password: z.string().min(1).max(200) }),
    response: z.object({ hash: z.string() }),
    capabilities: ["crypto"],
  },
  verifyPassword: {
    request: z.object({ password: z.string().min(1).max(200), stored: z.string().min(1).max(500) }),
    response: z.object({ ok: z.boolean() }),
    capabilities: ["crypto"],
  },
  newToken: {
    request: z.object({}),
    response: z.object({ token: z.string() }),
    capabilities: ["crypto"],
  },
  // Run 23: real environment identity for the sandbox probe gate. The
  // action worker is told its database path via HATCH_SPACE_DB_PATH; the
  // durable live world is <spaceDir>/app.db while every sandbox/audit
  // copy lives under .space-build/data-workspaces/<session>/app.db.
  // Only a boolean verdict leaves this handler — never the raw path.
  probeEnvironment: {
    request: z.object({ spaceDir: z.string().min(1).max(500) }),
    response: z.object({ sandbox: z.boolean(), kind: z.string() }),
    capabilities: ["crypto"],
  },
  sha256: {
    request: z.object({ text: z.string().max(20000) }),
    response: z.object({ hash: z.string() }),
    capabilities: ["crypto"],
  },
});

export const Handlers = definePrivilegedHandlers(Contracts, {
  async hashPassword({ password }) {
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 32);
    return { hash: `${salt.toString("hex")}:${hash.toString("hex")}` };
  },
  async verifyPassword({ password, stored }) {
    const [saltHex, hashHex] = stored.split(":");
    if (!saltHex || !hashHex) return { ok: false };
    const expected = Buffer.from(hashHex, "hex");
    const actual = scryptSync(password, Buffer.from(saltHex, "hex"), 32);
    return { ok: expected.length === actual.length && timingSafeEqual(expected, actual) };
  },
  async newToken() {
    const raw = randomBytes(24).toString("hex");
    return { token: createHash("sha256").update(raw).digest("hex").slice(0, 48) };
  },
  async probeEnvironment({ spaceDir }) {
    const dbPath = process.env.HATCH_SPACE_DB_PATH ?? "";
    const flag = process.env.PARLEMENTER_PROBE_SANDBOX ?? "";
    if (flag === "1") return { sandbox: true, kind: "env-flag" };
    if (dbPath.includes("/.space-build/data-workspaces/")) return { sandbox: true, kind: "sandbox-db" };
    if (dbPath === `${spaceDir}/app.db`) return { sandbox: false, kind: "live-db" };
    if (!dbPath) return { sandbox: false, kind: "no-db-path" };
    return { sandbox: false, kind: "other-db" };
  },
  async sha256({ text }) {
    return { hash: createHash("sha256").update(text).digest("hex") };
  },
});
