// Parlementer 2D Multiplayer — server actions.
// The server is the only authority: every cost, level gate, ownership check,
// cooldown and balance is re-validated here. Client requests are never trusted.

import { defineAction as defineActionRaw, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, gte, lt, lte, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
ADMIN_POSTS,
CITY_JOBS,
COMPANY_KINDS,
CRIMES,
ITEMS,
KIND_PRODUCTS,
RECIPES,
REGIONS,
addXp,
changeInventory,
debitInventory,
courseByKey,
durationText,
educationBonuses,
energyCap,
getInventory,
levelOf,
lifeCap,
loadCitizen,
nerveCap,
logEvent,
prerequisiteOf,
publicCitizen,
randFloat,
randInt,
rateGate,
taxCeil,
STAT_CAP,
saveCitizen,
settleCitizen,
shuffle,
trackOfCourse,
xpForLevel,
ensureWorld, commitPayoutIntent, creditViaLedger, recordPayoutIntent, fundAndCommit, voidPayoutIntentForce,
faultPoint,
resumePayouts, sellerTaxQuote, sellerTaxCarryStmt,
type Citizen,
type Db,
type LoadedCitizen
} from "./game";
import {
applyClaim,
applyReroll,
impossibleMissions,
bumpMission,
ensureMissions,
gameDay,
missionsView, missionStateCasStmt
} from "./missions";
import {
ACHIEVEMENTS,
achievementsView,
bumpAchievement,
evaluateAchievements,
flagAchievement,
unlockNotice,
} from "./achievements";
import {
ARTICLE_BODY_MAX,
ARTICLE_TITLE_MAX,
KORAN_CATEGORIES,
NEWSPAPER_COST_GOLD,
NEWSPAPER_MIN_LEVEL,
koranView,
} from "./koran";
import {
CUSTOM_ENTRY_FEES,
CUSTOM_WAIT_MINUTES,
LICENSE_COST_GOLD,
LICENSE_MIN_LEVEL,
OFFICIAL_LAPS,
OFFICIAL_MAX_RACERS,
OFFICIAL_WAIT_MS,
RACE_COOLDOWN_MS,
TRACKS,
UPGRADE_SLOTS,
carModel,
carStats,
classOf,
ensureProfile,
getProfile,
lockedRaceWeather,
myOpenEntry,
racingView,
settleRaces,
trackOf,
upgradeLevel,
type UpgradeSlotKey,
} from "./racing";
import {
AUCTION_MAX_START_MULT,
AUCTION_MIN_START,
MAX_PURCHASED_PROPERTIES,
activeAuctionOf,
agentValue,
bidsOf,
minNextBid,
ownedProperties,
propertyView,
settlePropertyAuctions,
tierOf,
} from "./property";
import {
MAX_ACTIVE_OFFERS,
TRADE_TTL_MS,
activeOffersOf, describeSide,
isActiveStatus,
loadOffer,
normalizeSide,
parseSide, sideIntentKeys,
refundIntentKeys,
recordRefundIntents,
recordSideIntents, debitSideWithLegCommits,
creditSideIntents,
refundEscrow,
settleExpiredTrades,
sideIsEmpty,
tradingView,
validateSide
} from "./trading";
import {
benefitReserveFor,
benefitViewsFor,
bursaEventView,
ensureBursaEvent,
poolShareForEvent,
settleBenefitHolds,
taxRateForEvent,
} from "./bursa-events";
import {
ensureWeatherDay,
pctText,
regionWeatherView,
weatherToday,
weatherView,
} from "./weather";
import { educationView, settleEducation } from "./education";
import {
assertGrounded,
assertTargetGrounded,
journeyView,
recordVisit,
regionName,
settleAllTravel,
settleTravel,
travelEstimate,
} from "./travel";
import {
activePartyWarOf,
declarePartyWar as declarePartyWarImpl,
partyWarWinsByParty,
partyWarsView,
scorePartyWarHit,
settlePartyWars,
} from "./party-war";
import { Contracts } from "@space/privileged";
import {
PVC_GAMES,
actHand,
cardLabel,
countDoubles,
dominoSet,
gaplePips,
pairValue,
qiuCompare,
qiuEvaluate,
qiuPairings,
resolveOneShot,
resolveRouletteBets,
rouletteBetPayout,
isValidRouletteChoice,
startHand,
tilePips,
type HandState,
type Tile,
} from "./casino";

// Run 21 concurrency hardening: every action handler runs inside one
// process-wide FIFO queue. The game is a single shared world whose
// handlers are read-check-then-write over many tables; rateGate only
// spaces ONE citizen's calls, so cross-citizen races (two bidders, a
// poll settling an auction while a bid lands, president+minister
// debiting the same treasury) could interleave at any await and
// double-pay or strand escrow. Serialising handlers makes each action
// atomic with respect to every other action; the CAS/conditional
// updates already in the code remain as defence in depth. Handlers are
// all short DB work (no inference/media), and no handler invokes
// another action, so the queue cannot deadlock. A failed handler never
// poisons the queue.
let actionQueue: Promise<unknown> = Promise.resolve();
function enqueueAction<T>(fn: () => Promise<T>): Promise<T> {
  const run = actionQueue.then(fn, fn);
  actionQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
// Run 22 exactly-once layer, hardened Run 23:
// - Receipts are bound to the action name AND a SHA-256 hash of the
//   canonical args (minus token/requestId). Reusing a request id for a
//   different action or different args is rejected as a mismatch —
//   never replayed as a false success for an intent that never ran.
// - getWorld/worldStats are reads: they never write receipts, even if a
//   caller sends a requestId (no stale-snapshot replay, no snapshot
//   JSON growth).
// - Every mutating token action REQUIRES a requestId server-side; the
//   official client always sends one per intent (client/src/api.ts).
//   Omitting it no longer bypasses exactly-once.
// - Receipts expire: done/failed rows older than 7 days are pruned
//   (at most hourly per process); a 'processing' row older than
//   10 minutes is a crashed handler — it is reclaimed to 'failed'
//   with an honest message instead of locking the id forever, and is
//   never silently re-executed (its effects may have committed).
const READ_ONLY_ACTIONS = new Set(["getWorld", "worldStats"]);
const RECEIPT_TTL_MS = 7 * 24 * 3600_000;
// Run 27 tombstone: 'done' money receipts are kept 90 days so a replay
// after the old 7-day prune can never re-execute; 'failed' prunes at
// 7 days; 'processing' is never pruned.
const RECEIPT_DONE_TTL_MS = 90 * 24 * 3600_000;
const RECEIPT_PROCESSING_STALE_MS = 10 * 60_000;
let lastReceiptPruneAt = 0;
let lastWorldStatsSettleAt = 0;
function canonicalArgs(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    // Run38 fingerprint canonicalization: trade legs are a multiset —
    // duplicate {item|companyId, qty} legs merge ({3+3} == {6}) and
    // leg order does not change the intent. Other object arrays sort
    // by canonical form; primitive arrays keep order (holds/picks).
    const objs = value.filter((v) => v !== null && typeof v === "object" && !Array.isArray(v)) as Record<string, unknown>[];
    if (objs.length === value.length && objs.length > 0) {
      const merged = new Map<string, Record<string, unknown>>();
      let mergeable = true;
      for (const o of objs) {
        const legKey = typeof o.item === "string" ? `item:${o.item}` : typeof o.companyId === "number" ? `company:${o.companyId}` : null;
        if (!legKey || typeof o.qty !== "number" || Object.keys(o).length !== 2) { mergeable = false; break; }
        const prev = merged.get(legKey);
        if (prev) prev.qty = (prev.qty as number) + o.qty;
        else merged.set(legKey, { ...o });
      }
      const parts = (mergeable ? [...merged.values()] : objs).map(canonicalArgs).sort();
      return `[${parts.join(",")}]`;
    }
    return `[${value.map(canonicalArgs).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    // Run38: null/undefined == omitted (same intent); 0 stays distinct.
    .filter(([k, v]) => k !== "token" && k !== "requestId" && v !== null && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalArgs(v)}`).join(",")}}`;
}
// Run38 replay contract: a post-commit fault (FAULT-INJECTED points all
// fire after their batch committed) must replay as the committed
// success, delta-0 — never as the recorded error, which invited a
// fresh-requestId retry and a double charge. The original message is
// lost with the fault, so the recorded result says so honestly and
// points at the snapshot; rich numeric fields are zeroed, not invented
// as the real payout.
function committedFaultResult(response: unknown): Record<string, unknown> {
  const message = "Permintaan itu sudah tercatat dan dieksekusi server (respons aslinya terputus sesudah commit) — tidak dijalankan dua kali. Periksa snapshot terakhir untuk hasil persisnya.";
  const shape = (response as { shape?: Record<string, unknown> })?.shape;
  if (!shape) return { ok: true, message };
  const fill = (schema: unknown, key: string): unknown => {
    const def = (schema as { def?: { type?: string; value?: unknown; values?: unknown[]; innerType?: unknown; shape?: Record<string, unknown> } })?.def;
    switch (def?.type) {
      case "literal": return def.values?.[0] ?? def.value;
      case "string": return key === "message" ? message : "";
      case "number": return 0;
      case "boolean": return key === "ok" ? true : false;
      case "array": return [];
      case "record": return {};
      case "nullable": case "optional": return null;
      case "enum": return def.values?.[0] ?? "";
      case "object": return Object.fromEntries(Object.entries(def.shape ?? {}).map(([k, v]) => [k, fill(v, k)]));
      default: return null;
    }
  };
  return Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, fill(v, k)]));
}
const defineAction = <Req extends z.ZodType, Res extends z.ZodType>(
  name: string,
  spec: Parameters<typeof defineActionRaw<Req, Res>>[0],
) =>
  defineActionRaw({
    ...spec,
    privileged: [...(spec.privileged ?? []), Contracts.sha256, Contracts.probeEnvironment],
    handler: (ctx, args) =>
      enqueueAction(async () => {
        const a = args as { token?: unknown; requestId?: unknown };
        const requestId = typeof a?.requestId === "string" ? a.requestId : "";
        const token = typeof a?.token === "string" ? a.token : "";
        if (READ_ONLY_ACTIONS.has(name) || !token) return spec.handler(ctx, args);
        if (!requestId) {
          throw new Error("Permintaan tanpa requestId ditolak — setiap aksi yang mengubah keadaan wajib membawa requestId unik per niat agar tidak pernah dieksekusi dua kali. Muat ulang halaman untuk klien terbaru.");
        }
        const db = ctx.db<typeof schema>();
        const [session] = await db.select().from(schema.sessions).where(eq(schema.sessions.token, token));
        if (!session) return spec.handler(ctx, args);
        const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.accountId, session.accountId));
        if (!citizen) return spec.handler(ctx, args);
        const { hash: argsHash } = await ctx.executePrivileged(Contracts.sha256, { text: `${name}:${canonicalArgs(args)}` });
        if (Date.now() - lastReceiptPruneAt > 3600_000) {
          // Never prune 'processing' receipts (re-execution risk); only
          // stamp the prune clock after the delete succeeds.
          await db.delete(schema.requestReceipts).where(sql`(${schema.requestReceipts.status} = 'failed' AND ${schema.requestReceipts.createdAt} < ${Date.now() - RECEIPT_TTL_MS}) OR (${schema.requestReceipts.status} = 'done' AND ${schema.requestReceipts.createdAt} < ${Date.now() - RECEIPT_DONE_TTL_MS})`);
          lastReceiptPruneAt = Date.now();
        }
        const inserted = await db
          .insert(schema.requestReceipts)
          .values({ citizenId: citizen.id, requestId, action: name, argsHash, status: "processing", createdAt: Date.now() })
          .onConflictDoNothing()
          .returning({ citizenId: schema.requestReceipts.citizenId });
        if (inserted.length === 0) {
          const [receipt] = await db
            .select()
            .from(schema.requestReceipts)
            .where(and(eq(schema.requestReceipts.citizenId, citizen.id), eq(schema.requestReceipts.requestId, requestId)));
          if (receipt && (receipt.action !== name || receipt.argsHash !== argsHash)) {
            throw new Error("requestId itu sudah dipakai untuk permintaan lain (aksi/parameter berbeda) — permintaan ini TIDAK dijalankan. Buat permintaan baru dengan requestId baru.");
          }
          if (receipt && receipt.status === "done" && receipt.resultJson) {
            return JSON.parse(receipt.resultJson) as Awaited<ReturnType<typeof spec.handler>>;
          }
          if (receipt && receipt.status === "failed") {
            throw new Error(receipt.resultJson || "Permintaan itu sudah pernah gagal — buat permintaan baru.");
          }
          if (receipt && receipt.status === "processing" && Date.now() - receipt.createdAt > RECEIPT_PROCESSING_STALE_MS) {
            const msg = "Permintaan sebelumnya terputus di tengah jalan dan hasilnya tidak tercatat — periksa keadaan terakhir di snapshot, lalu buat permintaan baru bila masih perlu. Aksi tidak dijalankan ulang otomatis.";
            await db
              .update(schema.requestReceipts)
              .set({ status: "failed", resultJson: msg })
              .where(and(eq(schema.requestReceipts.citizenId, citizen.id), eq(schema.requestReceipts.requestId, requestId), eq(schema.requestReceipts.status, "processing")));
            throw new Error(msg);
          }
          throw new Error("Permintaan yang sama sedang diproses / hasilnya belum tercatat — muat ulang snapshot untuk melihat keadaan terakhir; aksi tidak dijalankan dua kali.");
        }
        try {
          const result = await spec.handler(ctx, args);
          await db
            .update(schema.requestReceipts)
            .set({ status: "done", resultJson: JSON.stringify(result ?? null) })
            .where(and(eq(schema.requestReceipts.citizenId, citizen.id), eq(schema.requestReceipts.requestId, requestId)));
          return result;
        } catch (err) {
          // Run 24: transient pre-write failures (rate gate, jail/
          // hospital, airborne, insufficient balance/energy/nerve,
          // cooldown, cap reached) are NOT cached for 7 days — the
          // receipt is deleted so the same intent can succeed once the
          // transient state clears. These messages are all thrown by
          // guards before any money write in their handlers.
          // Deterministic/ambiguous failures stay 'failed' and replay.
          const msg = err instanceof Error ? err.message : "Aksi gagal.";
          // Run 27: narrowed — generic fragments (tidak cukup|kurang
          // dari|saldo|sudah.*hari ini) matched post-write throws and
          // deleted the receipt, allowing re-execution. Only specific
          // pre-write guard phrases are transient now.
          if (msg.startsWith("FAULT-INJECTED")) {
            // Post-commit fault: record the committed success so a
            // same-requestId replay returns it delta-0 (Run38 P0).
            await db
              .update(schema.requestReceipts)
              .set({ status: "done", resultJson: JSON.stringify(committedFaultResult(spec.response)) })
              .where(and(eq(schema.requestReceipts.citizenId, citizen.id), eq(schema.requestReceipts.requestId, requestId)));
            throw err;
          }
          const transient = /Terlalu cepat|di penjara|perlindungan korban|Life-mu di bawah|tidak bisa diserang saat ini|tidak sedang di penjara|daerah lain|sedang di penjara|di rumah sakit|sedang dalam perjalanan|dalam penerbangan|sedang terbang|baru mendarat|tarif berubah|durasi berubah|Energi kurang|Energi tidak cukup|Nerve tidak cukup|Nerve kurang|KNC kurang|gold kurang|Gold kurang|masih cooldown|Cooldown|masih berjalan|batas maksimum|sudah tidak bisa beraksi|terlalu lemah|daerah yang sama|belum selesai|belum memenuhi|kas negara tidak cukup|tidak bisa bayar upah/i.test(msg);
          if (transient) {
            await db.delete(schema.requestReceipts)
              .where(and(eq(schema.requestReceipts.citizenId, citizen.id), eq(schema.requestReceipts.requestId, requestId), eq(schema.requestReceipts.status, "processing")));
          } else {
            await db
              .update(schema.requestReceipts)
              .set({ status: "failed", resultJson: msg })
              .where(and(eq(schema.requestReceipts.citizenId, citizen.id), eq(schema.requestReceipts.requestId, requestId)));
          }
          throw err;
        }
      }),
  });

// Build identifier surfaced in the snapshot and the landing stats so an
// audit can cite exactly which build it inspected.
export const BUILD_ID = "2026-12-14-review76-r1";
// Run54 (report 01 B1): global monotonic snapshot sequence. Assigned
// at getWorld handler start; the client drops any response whose seq
// is below its cached snapshot's, so an out-of-order poll can never
// roll me/countries/parties back or poison the delta section hashes
// (per-section seq guards only covered players/companies/listings/
// regions). Encoding ms*1000+within-ms counter: the counter resets
// every millisecond and can never run ahead of wall-clock time, so
// after a server restart the first seq (newer ms) always exceeds
// any seq a still-open tab cached — no frozen tab. (ms*1000 stays
// below 2^53 until year 2255; >999 polls in one ms would need the
// heavy snapshot handler to run 1000x/ms, and even then only the
// within-ms tail saturates, never the ms part.)
let snapshotSeqMs = 0;
let snapshotSeqInMs = 0;
function nextSnapshotSeq(): number {
  const ms = Date.now();
  if (ms !== snapshotSeqMs) { snapshotSeqMs = ms; snapshotSeqInMs = 0; }
  else if (snapshotSeqInMs < 999) snapshotSeqInMs++;
  return snapshotSeqMs * 1000 + snapshotSeqInMs;
}
// Run 32: ledger keys that embedded now() could collide within one
// millisecond (placer/fill/wage) — append a short random nonce.
const nonce8 = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);
// The ONE presence window for the whole app: a citizen is online when any
// of their sessions (or their citizens.onlineAt stamp) was seen within
// this window. getWorld, worldStats and publicCitizen all use it, so the
// header count, the roster dots and the landing count can never disagree.
export const ONLINE_WINDOW_MS = 120_000;

const ok = z.object({ ok: z.literal(true), message: z.string() });
type Ok = z.infer<typeof ok>;
const done = (message: string): Ok => ({ ok: true as const, message });

const FLOOR_PRICES: Record<string, number> = {
  gandum: 1, kapas: 1, kayu: 1, besi: 1, batubara: 1, tembaga: 1, minyak: 1,
  roti: 12, senjata: 12, tiket: 25, listrik: 3,
  bahanbangunan: 12, bahanbakar: 12, elektronik: 12, drone: 60, kapal: 60,
};
const DAY = 24 * 3600_000;
// Run67 tooling note: a frozen-clock / global now-offset probe fixture
// deliberately does NOT exist. now() is read by every module and the
// action worker process is shared, so an in-memory offset set by a
// sandbox probe could leak into live requests served by the same
// process (and dayKey/weekKey/gameDay read Date directly, so a partial
// offset would split subsystems inconsistently). Boundary cells are
// staged instead with per-row deadline-offset fixtures
// (probeShiftDeadline kinds, probeSeedAdmin exact-ms anchors), which
// are sandbox+Uji+code gated and touch only the caller's own rows;
// exact +/-1ms predicates that tool latency cannot hit stay
// code-verified and are labelled as such in the run log.
const now = () => Date.now();
const dayKey = () => new Date().toISOString().slice(0, 10);
const weekKey = () => {
  const d = new Date();
  const onejan = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - onejan.getTime()) / DAY + onejan.getUTCDay() + 1) / 7);
  return `${d.getUTCFullYear()}-W${week}`;
};

// Orphan-hand gate (review18 P1): while a stateful PvC hand is open on the
// server, NO other casino entry or play is allowed — one-shot games, new
// hands, opening/joining PvP tables, starting rounds and in-round PvP
// actions all reject here, server-side, never trusting the client. The
// only ways forward are casinoActHand (Lanjutkan) and casinoCancelHand
// (Batalkan, full wagered refund); leaving a lobby table stays allowed.
async function assertNoPendingCasinoHand(db: Db, citizenId: number): Promise<void> {
  const [existing] = await db.select().from(schema.casinoHands).where(eq(schema.casinoHands.citizenId, citizenId));
  if (existing) {
    throw new Error(
      `Kamu masih punya tangan ${PVC_GAMES[existing.game]?.name ?? existing.game} yang belum selesai (taruhan ${existing.bet} chip) — selesaikan dulu lewat Lanjutkan tangan atau Batalkan di panel Kasino sebelum duduk atau bermain di meja lain. Tangan lama tidak pernah ditimpa diam-diam.`,
    );
  }
}

// While seated at a PvP table (lobby or mid-round) no PvC play either:
// one casino commitment at a time, so tickets/loss-cap cannot be drained
// from the other floor while an ante is escrowed.
async function assertNotSeatedAtPvp(db: Db, citizenId: number): Promise<void> {
  const all = await db.select().from(schema.casinoTables);
  for (const t of all) {
    const st = JSON.parse(t.stateJson) as TableState;
    if (st.seats.some((seat) => seat.citizenId === citizenId)) {
      throw new Error("Kamu sedang duduk di meja kasino PvP — berdiri dulu dari meja itu sebelum bermain melawan rumah.");
    }
  }
}

// ---------------- auth ----------------
async function auth(ctx: Ctx, token: string): Promise<{ accountId: number; loaded: LoadedCitizen }> {
  const db = ctx.db<typeof schema>();
  const [session] = await db.select().from(schema.sessions).where(eq(schema.sessions.token, token));
  if (!session) throw new Error("Sesi berakhir — silakan masuk lagi.");
  await db.update(schema.sessions).set({ lastSeenAt: new Date() }).where(eq(schema.sessions.token, token));
  const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.accountId, session.accountId));
  if (!citizen) throw new Error("Tidak ada warga untuk akun ini.");
  const loaded = await settleCitizen(db, citizen);
  await db.update(schema.citizens).set({ onlineAt: now() }).where(eq(schema.citizens.id, citizen.id));
  return { accountId: session.accountId, loaded: { ...loaded, row: { ...loaded.row, onlineAt: now() } } };
}

async function authRaw(ctx: Ctx, token: string): Promise<{ db: Db; loaded: LoadedCitizen }> {
  const db = ctx.db<typeof schema>();
  // Run41 (report 09 Y1/Y3): validate the session, then settle due
  // wars GLOBALLY (endsAt,warId order inside settleWars) BEFORE
  // loading the actor — a handler never acts on a pre-settlement
  // snapshot of its own citizenship/presidency/kas (a dissolved
  // actor's stale row cannot drain kas or exercise power).
  const [session] = await db.select().from(schema.sessions).where(eq(schema.sessions.token, token));
  if (!session) throw new Error("Sesi berakhir — silakan masuk lagi.");
  await settleWars(db);
  // Run54 r2 (report 03 B4, proven numeric): a due course must
  // graduate BEFORE the acting handler reads perks — settle was
  // getWorld/studyCourse-only, so a gym/crime/company-shift action
  // taken after endsAt but before the next poll silently ran
  // without the earned perk (business shift carry 0,16 vs 0,30).
  // Settle before auth() loads the row so XP/gold grants are in
  // the snapshot the handler saves from. Exactly-once is the
  // enrollment-row delete inside settleEducation.
  const [actor] = await db.select({ id: schema.citizens.id }).from(schema.citizens).where(eq(schema.citizens.accountId, session.accountId));
  if (actor) await settleEducation(db, actor.id);
  const { loaded } = await auth(ctx, token);
  return { db, loaded };
}

// ---------------- lazy world settlement ----------------

// Run 23: dissolve a country that holds no daerah. Citizen ids are
// captured BEFORE countryId is nulled, so vote deletion is scoped to
// exactly the dissolved country's citizens — the old code deleted the
// votes of every stateless citizen in the world.
async function dissolveCountry(db: Db, countryId: number, reason: string): Promise<void> {
  const [country] = await db.select().from(schema.countries).where(eq(schema.countries.id, countryId));
  if (!country) return;
  const ownedRegions = await db.select().from(schema.regions).where(eq(schema.regions.countryId, countryId));
  for (const r of ownedRegions) {
    for (const sup of await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, r.id))) {
      const claimedDis = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, sup.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
      if (claimedDis.length > 0) await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${sup.citizenId}:${sup.createdAt}`}`, sup.citizenId, 50, "gold");
    }
    await db.update(schema.regions).set({ rebellionPoints: 0 }).where(eq(schema.regions.id, r.id));
  }
  if (country.treasuryGold > 0) {
    await db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${country.treasuryGold}` }).where(eq(schema.world.id, 1));
  }
  const members = await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, countryId));
  const memberIds = members.map((c) => c.id);
  // Run 27: shield does not outlive the dissolved country.
  await db.update(schema.regions).set({ countryId: null, rebellionPoints: 0, shieldUntil: 0 }).where(eq(schema.regions.countryId, countryId));
  await db.update(schema.citizens).set({ countryId: null }).where(eq(schema.citizens.countryId, countryId));
  await db.update(schema.parties).set({ countryId: null }).where(eq(schema.parties.countryId, countryId));
  await db.delete(schema.parliamentSeats).where(eq(schema.parliamentSeats.countryId, countryId));
  for (const cid of memberIds) await db.delete(schema.votes).where(eq(schema.votes.citizenId, cid));
  // Run 28: stranded half-gold carry is NOT rounded up — that
  // minted 0.5 gold per dissolution. The half gold vanishes with
  // the country (declared), never created from nothing.
  await db.delete(schema.countries).where(eq(schema.countries.id, countryId));
  await logEvent(db, "war", `${country.name} ${reason} — warganya kini tanpa kewarganegaraan.`);
}

async function refundSupportsInRegion(db: Db, regionId: string): Promise<void> {
  for (const sup of await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, regionId))) {
    const claimed = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, sup.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
    if (claimed.length > 0) await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${sup.citizenId}:${sup.createdAt}`}`, sup.citizenId, 50, "gold");
  }
}
// Run35 W2/W3: pay recorded stake intents + respect plans for a
// settled war (catch + region-pending resume share this). Respect
// catch rows use citizen_id = -partyId: distinct from the party-war
// sentinel 0, so the war cap (10/party/day, citizen_id != 0 sum)
// counts them — the old 0 sentinel bypassed the cap. Cap day is
// the war's endsAt day, and a capped-to-0 plan still gets its
// applied marker (no orphan plan, no retry mint).
async function payWarIntentsAndRespect(db: Db, war: typeof schema.wars.$inferSelect): Promise<void> {
  const leftStakes = await db.select().from(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
  for (const st of leftStakes) {
    const key = `war:${war.id}:stake:${st.id}`;
    const [intent] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
    if (intent && intent.paidAt === 0) await creditViaLedger(db, key, intent.citizenId, intent.amount, "kncMilli");
  }
  const respectPlans = (await db.select().from(schema.payoutLedger)
    .where(sql`${schema.payoutLedger.ledgerKey} LIKE ${`war:${war.id}:respect:%`}`))
    .filter((r) => !r.ledgerKey.includes(":respect-applied:"));
  for (const plan of respectPlans) {
    const pid = plan.citizenId;
    const [applied] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:respect-applied:${pid}`));
    if (applied) continue;
    const day = Math.floor(war.endsAt / DAY);
    const partyLedger = await db.select().from(schema.respectDaily).where(and(eq(schema.respectDaily.partyId, pid), eq(schema.respectDaily.day, day)));
    const partyPaidToday = partyLedger.filter((r) => r.citizenId !== 0).reduce((t, r) => t + r.amount, 0);
    const combinedPaidToday = partyLedger.reduce((t, r) => t + r.amount, 0);
    const respect = Math.max(0, Math.min(plan.amount, 10 - partyPaidToday, 50 - combinedPaidToday));
    if (respect > 0) {
      // Run36: applied-marker FIRST (exactly-once claim), then the
      // cap is re-checked inside the respect_daily insert statement
      // (parallel wars for one party cannot both pass 10/50), party
      // credit gated on that insert. If the cap gate rejects, the
      // marker is removed so a later poll recomputes a smaller
      // amount instead of losing the plan. A deleted party still
      // gets its marker (party update matches 0 rows, daily row and
      // marker stand — no retry mint).
      const respectResults = await db.batch([
        db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:respect-applied:${pid}`, citizenId: pid, amount: respect, currency: "respect", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
        db.run(sql`INSERT INTO respect_daily (party_id, citizen_id, day, amount)
          SELECT ${pid}, ${-pid}, ${day}, ${respect} WHERE changes() > 0
            AND COALESCE((SELECT SUM(amount) FROM respect_daily WHERE party_id = ${pid} AND day = ${day} AND citizen_id != 0), 0) + ${respect} <= 10
            AND COALESCE((SELECT SUM(amount) FROM respect_daily WHERE party_id = ${pid} AND day = ${day}), 0) + ${respect} <= 50
          ON CONFLICT(party_id, citizen_id, day) DO UPDATE SET amount = amount + ${respect} RETURNING party_id`),
        db.update(schema.parties).set({ respect: sql`${schema.parties.respect} + ${respect}` }).where(and(eq(schema.parties.id, pid), sql`changes() > 0`)),
      ] as never) as unknown[];
      const dailyLanded = ((respectResults[1] as { rows?: unknown[] }).rows ?? respectResults[1]) as unknown[];
      if ((respectResults[0] as unknown[]).length > 0 && dailyLanded.length === 0) {
        await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:respect-applied:${pid}`));
      }
    } else {
      await db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:respect-applied:${pid}`, citizenId: pid, amount: 0, currency: "respect", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing();
    }
  }
  await db.delete(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
  await db.delete(schema.warSideLocks).where(eq(schema.warSideLocks.warId, war.id));
}
// Run35 W3: region/citizenship/loot/dissolve outcome, resumable.
// Idempotent legs (region update, support claim-delete, citizenship
// scoped update, loot marker) so a post-CAS crash resume re-applies
// exactly what is missing and nothing twice.
// Run38 war-loot escrow destination completeness: escrow debited
// pre-CAS must land somewhere exactly once in EVERY outcome. Attacker
// win credits the winner (below); defender win / tie / ghost flip /
// rebellion refunds the loser country (world treasury if dissolved).
// Marker loot-refunded gates the refund; loot-applied gates the credit.
async function refundWarLootEscrow(db: Db, warId: number): Promise<void> {
  const [escrow] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${warId}:loot-escrow`));
  if (!escrow || escrow.amount <= 0) return;
  const [applied] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${warId}:loot-applied`));
  if (applied) return;
  const loserId = escrow.citizenId;
  const [loser] = loserId ? await db.select().from(schema.countries).where(eq(schema.countries.id, loserId)) : [undefined];
  await db.batch([
    db.insert(schema.payoutLedger).values({ ledgerKey: `war:${warId}:loot-refunded`, citizenId: loserId, amount: escrow.amount, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
    loser
      ? db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} + ${escrow.amount}` }).where(and(eq(schema.countries.id, loser.id), sql`changes() > 0`))
      : db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${escrow.amount}` }).where(and(eq(schema.world.id, 1), sql`changes() > 0`)),
  ] as never);
}
async function applyWarRegionOutcome(db: Db, war: typeof schema.wars.$inferSelect, region: typeof schema.regions.$inferSelect, attackerWon: boolean): Promise<void> {
// Run36 X1: resume must use the loser/loot recorded in the
// region-pending marker BEFORE the region row moved — reading the
// fresh region.countryId on resume made the winner its own loser
// (loot netted to zero, citizenship/dissolve aimed at the winner).
const [outcomeMarker] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:region-pending`));
const storedLoserId = outcomeMarker && outcomeMarker.currency.startsWith("war-outcome:") ? Number(outcomeMarker.currency.split(":")[1] ?? 0) || null : region.countryId;
const storedLoot = outcomeMarker && outcomeMarker.currency.startsWith("war-outcome:") ? Number(outcomeMarker.currency.split(":")[2] ?? 0) : null;
if (war.kind === "rebellion") {
  await refundWarLootEscrow(db, war.id);
  if (attackerWon) {
    await db
      .update(schema.regions)
      .set({ countryId: null, rebellionPoints: 0, shieldUntil: sql`max(${schema.regions.shieldUntil}, ${war.endsAt + 7 * DAY})` /* Run36: never shorten an existing longer shield; late settlement does not extend past endsAt+7d */ })
      .where(eq(schema.regions.id, war.regionId));
    // Only citizens standing in the rebel daerah lose that
    // citizenship — the rest of the origin country is untouched.
    await db
      .update(schema.citizens)
      .set({ countryId: null })
      .where(and(eq(schema.citizens.countryId, storedLoserId ?? -1), eq(schema.citizens.regionId, war.regionId)));
    await refundSupportsInRegion(db, war.regionId);
    await logEvent(db, "war", `Pemberontakan di ${region.name} berhasil — daerah itu merdeka dan berpelindung sampai ${new Date(Math.max(region.shieldUntil, war.endsAt + 7 * DAY)).toISOString()} (pendirian negara menunggu pelindung berakhir). Kas negara asal tetap milik negara asal — pemberontakan tidak mengambil rampasan kas.`);
    // Run 23 headless guard: if that was the origin country's last
    // daerah (its capital may have been relocated onto the rebel
    // daerah mid-war), the country dissolves instead of surviving
    // with 0 daerah and a capital pointing at independent land.
    if (storedLoserId) {
      const left = await db.select().from(schema.regions).where(eq(schema.regions.countryId, storedLoserId)).orderBy(asc(schema.regions.id));
      if (left.length === 0) await dissolveCountry(db, storedLoserId, "kehilangan daerah terakhirnya lewat pemberontakan dan bubar");
      else {
        const [origin] = await db.select().from(schema.countries).where(eq(schema.countries.id, storedLoserId));
        if (origin && origin.capitalRegionId === war.regionId) {
          const busy = new Set((await db.select().from(schema.wars).where(eq(schema.wars.status, "active"))).map((x) => x.regionId));
          const dest = left.find((r) => !busy.has(r.id) && r.shieldUntil <= now()) ?? left.find((r) => !busy.has(r.id)) ?? left[0]!;
          await db.update(schema.countries).set({ capitalRegionId: dest.id }).where(eq(schema.countries.id, origin.id));
          await logEvent(db, "war", `Ibu kota ${origin.name} pindah ke ${dest.name} setelah ${region.name} merdeka.`);
        }
      }
    }
  } else {
    // Run 27 S2: shield refresh requires real rebel damage —
    // a zero-damage rebellion no longer cycles +7d shield for 250g.
    const shielded = war.attackerDamage >= 100 && war.defenderDamage >= 100; // Run 33: contested only — BOTH sides >=100, one-sided damage cannot buy shield
    await db
      .update(schema.regions)
      .set({ rebellionPoints: 0, shieldUntil: shielded ? sql`max(${schema.regions.shieldUntil}, ${war.endsAt + 7 * DAY})` : region.shieldUntil })
      .where(eq(schema.regions.id, war.regionId));
    await refundSupportsInRegion(db, war.regionId);
    await logEvent(db, "war", `Pemberontakan di ${region.name} dihancurkan.${shielded ? " Daerah itu tidak bisa memberontak lagi selama 7 hari." : " Pelindung tidak diperbarui — perlu kerusakan kedua pihak masing-masing minimal 100."}`);
  }
} else if (attackerWon && war.attackerCountryId) {
  const loserCountryId = storedLoserId;
  await db.update(schema.regions).set({ countryId: war.attackerCountryId, rebellionPoints: 0, shieldUntil: sql`max(${schema.regions.shieldUntil}, ${war.endsAt + 7 * DAY})` /* Run36: never shorten an existing longer shield; late settlement does not extend past endsAt+7d */ }).where(eq(schema.regions.id, war.regionId));
  await refundSupportsInRegion(db, war.regionId);
  if (loserCountryId) {
    // Citizenship follows the land ONLY for citizens standing in the
    // conquered daerah — never the whole losing country.
    await db
      .update(schema.citizens)
      .set({ countryId: war.attackerCountryId, citizenshipAt: now() })
      .where(and(eq(schema.citizens.countryId, loserCountryId), eq(schema.citizens.regionId, war.regionId)));
    // War has an economic stake: 10% of the loser's treasury is
    // reparations to the winner (existing treasuries, no new money).
    const [loser] = await db.select().from(schema.countries).where(eq(schema.countries.id, loserCountryId));
    const [winnerC] = await db.select().from(schema.countries).where(eq(schema.countries.id, war.attackerCountryId));
    const [lootEscrow] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:loot-escrow`));
    if (lootEscrow && lootEscrow.amount > 0 && (!loser || !winnerC || loser.id !== winnerC.id)) {
      // Run37: loot already debited pre-CAS into escrow — credit the
      // winner exactly once (loot-applied marker gates); a dissolved
      // winner's share lands in the world treasury, never burned.
      await faultPoint(db, "war.afterRegionBeforeLoot");
      const creditResults = await db.batch([
        db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:loot-applied`, citizenId: loserCountryId, amount: lootEscrow.amount, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
        winnerC
          ? db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} + ${lootEscrow.amount}` }).where(and(eq(schema.countries.id, winnerC.id), sql`changes() > 0`))
          : db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${lootEscrow.amount}` }).where(and(eq(schema.world.id, 1), sql`changes() > 0`)),
      ] as never) as unknown[];
      void creditResults;
      await faultPoint(db, "war.afterLootBeforePendingClear");
    } else if (loser && winnerC && loser.id !== winnerC.id) {
      // Run36: loot amount is the one recorded pre-CAS (storedLoot);
      // a loot-applied marker inserted FIRST in the same batch gates
      // debit+credit, so crash-after-region-before-loot resumes the
      // exact loot once and crash-after-loot never pays twice.
      const reparations = storedLoot ?? Math.floor(loser.treasuryGold * 0.1);
      if (reparations > 0) {
        await faultPoint(db, "war.afterRegionBeforeLoot");
        const lootResults = await db.batch([
          db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:loot-applied`, citizenId: loser.id, amount: reparations, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
          db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} - ${reparations}` }).where(and(eq(schema.countries.id, loser.id), gte(schema.countries.treasuryGold, reparations), sql`changes() > 0`)).returning({ id: schema.countries.id }),
          db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} + ${reparations}` }).where(and(eq(schema.countries.id, winnerC.id), sql`changes() > 0`)),
        ] as never) as unknown[];
        // Marker landed but loser treasury had moved below loot:
        // remove the marker so a later poll retries instead of
        // silently burning the reparations.
        if ((lootResults[0] as unknown[]).length > 0 && (lootResults[1] as unknown[]).length === 0) {
          await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:loot-applied`));
          throw new Error("Kas negara kalah berubah — rampasan perang dicoba lagi pada poll berikutnya.");
        }
        await faultPoint(db, "war.afterLootBeforePendingClear");
      }
    }
  }
  // Capital conquered (Run 21): move the loser's capital to a
  // remaining daerah; a country left with no daerah is dissolved
  // (citizens stateless, parties unlinked) instead of headless.
  if (loserCountryId) {
    const [loserC] = await db.select().from(schema.countries).where(eq(schema.countries.id, loserCountryId));
    if (loserC) {
      const remaining = await db.select().from(schema.regions).where(eq(schema.regions.countryId, loserCountryId)).orderBy(asc(schema.regions.id));
      if (remaining.length === 0) {
        await dissolveCountry(db, loserCountryId, "kehilangan daerah terakhirnya dan bubar");
      } else if (loserC.capitalRegionId === war.regionId) {
        const busy = new Set((await db.select().from(schema.wars).where(eq(schema.wars.status, "active"))).map((x) => x.regionId));
        const dest = remaining.find((r) => !busy.has(r.id) && r.shieldUntil <= now()) ?? remaining.find((r) => !busy.has(r.id)) ?? remaining[0]!;
        await db.update(schema.countries).set({ capitalRegionId: dest.id }).where(eq(schema.countries.id, loserCountryId));
        await logEvent(db, "war", `Ibu kota ${loserC.name} pindah ke ${dest.name} setelah ${region.name} jatuh.`);
      }
    }
  }
  await logEvent(db, "war", `${war.attackerName} menaklukkan ${region.name} (${Math.round(war.attackerDamage)} vs ${Math.round(war.defenderDamage)} kerusakan).`);
} else {
  await refundWarLootEscrow(db, war.id);
  // Defender win (Run 21): same 7-day shield + rebellion-meter reset
  // as every other settlement branch — previously the attacker could
  // re-declare the same daerah the moment the war ended.
  // Run 26 R3: a zero-damage attacker cannot refresh the shield
  // (friendly-war shield farming); real attacks still shield 7d.
  await db.update(schema.regions).set({ rebellionPoints: 0, shieldUntil: war.attackerDamage >= 100 && war.defenderDamage >= 100 ? sql`max(${schema.regions.shieldUntil}, ${war.endsAt + 7 * DAY})` : region.shieldUntil }).where(eq(schema.regions.id, war.regionId));
  await refundSupportsInRegion(db, war.regionId);
  await logEvent(db, "war", `${war.defenderName} mempertahankan ${region.name} dari ${war.attackerName} (${Math.round(war.defenderDamage)} vs ${Math.round(war.attackerDamage)} kerusakan).${war.attackerDamage >= 100 && war.defenderDamage >= 100 ? " Daerah itu berpelindung 7 hari." : " Pelindung tidak diperbarui — perlu kerusakan kedua pihak masing-masing minimal 100."}`);
}
}

async function settleWars(db: Db): Promise<void> {
  // Run38 resume from the escrow marker ALONE: a settled war whose
  // region-pending marker is gone but loot escrow was never applied
  // or refunded (crash between escrow debit and CAS, CAS loser) is
  // finished here — attacker win credits winner, else refund loser.
  {
    const escrows = (await db.select().from(schema.payoutLedger)).filter((r) => r.ledgerKey.startsWith("war:") && r.ledgerKey.endsWith(":loot-escrow") && r.amount > 0);
    for (const escrow of escrows) {
      const warId = Number(escrow.ledgerKey.split(":")[1] ?? 0);
      const [war] = await db.select().from(schema.wars).where(eq(schema.wars.id, warId));
      if (!war || war.status === "active") continue;
      const [applied] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${warId}:loot-applied`));
      const [refunded] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${warId}:loot-refunded`));
      const [pending] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${warId}:region-pending`));
      if (applied || refunded || pending) continue;
      try {
        if (war.status === "attacker" && war.kind !== "rebellion" && war.attackerCountryId) {
          const [winnerC] = await db.select().from(schema.countries).where(eq(schema.countries.id, war.attackerCountryId));
          await db.batch([
            db.insert(schema.payoutLedger).values({ ledgerKey: `war:${warId}:loot-applied`, citizenId: escrow.citizenId, amount: escrow.amount, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
            winnerC
              ? db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} + ${escrow.amount}` }).where(and(eq(schema.countries.id, winnerC.id), sql`changes() > 0`))
              : db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${escrow.amount}` }).where(and(eq(schema.world.id, 1), sql`changes() > 0`)),
          ] as never);
        } else {
          await refundWarLootEscrow(db, warId);
        }
      } catch { /* retry next poll */ }
    }
  }
  // Run35 W3 resume: settled wars still carrying region-pending
  // (post-CAS crash) finish region outcome + recorded intents +
  // respect plans exactly once, then clear the marker.
  {
    const pendings = (await db.select().from(schema.payoutLedger)).filter((r) => r.ledgerKey.startsWith("war:") && r.ledgerKey.endsWith(":region-pending"));
    for (const marker of pendings) {
      const warId = Number(marker.ledgerKey.split(":")[1] ?? 0);
      const [war] = await db.select().from(schema.wars).where(eq(schema.wars.id, warId));
      if (!war || war.status === "active") continue;
      try {
        const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, war.regionId));
        if (region) await applyWarRegionOutcome(db, war, region, war.status === "attacker");
        await payWarIntentsAndRespect(db, war);
        await db.batch([
          db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, marker.ledgerKey)),
          db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:region-applied`, citizenId: 0, amount: 0, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing(),
        ] as never);
      } catch { /* retry next poll; marker stays */ }
    }
  }
  const active = await db
    .select()
    .from(schema.wars)
    .where(and(eq(schema.wars.status, "active"), gt(schema.wars.endsAt, 0)))
    .orderBy(asc(schema.wars.endsAt), asc(schema.wars.id)); // Run34 Z8 declared order
  for (const war of active) {
   // Run 26 R1: payout phase tracking so compensation never refunds
   // losers (or double-pays winners) after the outcome is applied.
   try {
    if (war.endsAt > now()) continue;
    let attackerWon = war.attackerDamage > war.defenderDamage;
    let ghostAttacker = false;
    // Run 23 ghost guard: the attacking country may have been dissolved
    // by another war while this one ran. A dissolved attacker cannot
    // receive the daerah (that left regions/citizens owned by a deleted
    // country id) — the outcome falls to the defender, stakes included.
    if (attackerWon && war.kind === "war" && war.attackerCountryId) {
      const [attackerCountry] = await db.select().from(schema.countries).where(eq(schema.countries.id, war.attackerCountryId));
      if (!attackerCountry) { attackerWon = false; ghostAttacker = true; }
    }
    // Run 28 P0: record every stake payout intent BEFORE the CAS
    // flip (outcome is already final: endsAt passed, strikes are
    // rejected after endsAt). Ghost = all stakes refunded; normal =
    // winners principal+share. A fault after the first credit now
    // resumes the rest via resumePayouts instead of losing them.
    {
      const preStakes = await db.select().from(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
      const preWinSide = attackerWon ? "attacker" : "defender";
      const preWinners = preStakes.filter((s) => s.side === preWinSide);
      const preWinTotal = preWinners.reduce((t, s) => t + s.amountMilli, 0);
      const preLoseTotal = preStakes.filter((s) => s.side !== preWinSide).reduce((t, s) => t + s.amountMilli, 0);
      const preShare = new Map<number, number>();
      if (preWinTotal > 0 && preLoseTotal > 0) {
        // Run58: per-CITIZEN largest-remainder, identical to the
        // post-CAS share calc below — the pre-CAS intent amounts are
        // the funded truth compensation pays, so a per-row calc here
        // would silently override the per-citizen rule (split-stake
        // remainder harvest, proven numeric H572 vs H571 milli).
        const byCitizenPre = new Map<number, { total: number; firstStakeId: number }>();
        for (const s of preWinners) {
          const cur = byCitizenPre.get(s.citizenId);
          if (cur) cur.total += s.amountMilli;
          else byCitizenPre.set(s.citizenId, { total: s.amountMilli, firstStakeId: s.id });
        }
        let assignedPre = 0;
        const shareByCitizenPre = new Map<number, number>();
        for (const [cid, agg] of byCitizenPre) {
          const sh = Math.floor((preLoseTotal * agg.total) / preWinTotal);
          shareByCitizenPre.set(cid, sh); assignedPre += sh;
        }
        let remPre = preLoseTotal - assignedPre;
        for (const [cid] of [...byCitizenPre.entries()].sort((a, b) =>
          ((preLoseTotal * b[1].total) / preWinTotal % 1) - ((preLoseTotal * a[1].total) / preWinTotal % 1) || a[0] - b[0])) {
          if (remPre <= 0) break;
          shareByCitizenPre.set(cid, (shareByCitizenPre.get(cid) ?? 0) + 1); remPre--;
        }
        for (const [cid, agg] of byCitizenPre) preShare.set(agg.firstStakeId, shareByCitizenPre.get(cid) ?? 0);
      }
      for (const s of preStakes) {
        const stakeKey0 = `war:${war.id}:stake:${s.id}`;
        if (ghostAttacker) {
          // Run 33 ghost freeze: a pre-CAS winner intent (principal+
          // share) from before the attacker dissolved must not wedge
          // settlement on amount-mismatch for ~1h. Replace only an
          // UNCOMMITTED unpaid row; committed rows are funded truth.
          await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, stakeKey0), eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0),
            sql`${schema.payoutLedger.amount} != ${s.amountMilli}`));
          await recordPayoutIntent(db, stakeKey0, s.citizenId, s.amountMilli, "kncMilli");
        }
        else if (s.side === preWinSide) await recordPayoutIntent(db, stakeKey0, s.citizenId, s.amountMilli + (preShare.get(s.id) ?? 0), "kncMilli");
      }
      // Run 33 respect plan markers pre-CAS (paidAt=now so resume
      // ignores them; applied-marker sweep below pays exactly once).
      {
        const respectPool0 = !ghostAttacker && preLoseTotal >= 10_000 && war.attackerDamage >= 100 && war.defenderDamage >= 100 ? 10 : 0;
        if (respectPool0 > 0 && preWinTotal > 0) {
          const partyStake0 = new Map<number, number>();
          for (const s of preWinners) partyStake0.set(s.partyId, (partyStake0.get(s.partyId) ?? 0) + s.amountMilli);
          const respect0 = new Map<number, number>(); let assigned0 = 0;
          for (const [pid, amt] of [...partyStake0.entries()].sort((a, b) => a[0] - b[0])) { const sh = Math.floor((respectPool0 * amt) / preWinTotal); respect0.set(pid, sh); assigned0 += sh; }
          let rem0 = respectPool0 - assigned0;
          // Run65: partyId tie-break — equal stakes get 4/3/3 by
          // lowest partyId, never by stake insertion order.
          for (const [pid] of [...partyStake0.entries()].sort((a, b) => ((respectPool0 * b[1]) / preWinTotal % 1) - ((respectPool0 * a[1]) / preWinTotal % 1) || b[1] - a[1] || a[0] - b[0])) { if (rem0 <= 0) break; respect0.set(pid, (respect0.get(pid) ?? 0) + 1); rem0--; }
          for (const [pid, amt] of respect0) if (amt > 0) await db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:respect:${pid}`, citizenId: pid, amount: amt, currency: "respect", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing();
        }
      }
      await faultPoint(db, "war.afterIntentsBeforeCas");
    }
    // Run 30 (reports 06 F2 / 09 V1): payout phase + win side are set
    // BEFORE the CAS, and the CAS + intent commits land in ONE batch.
    // A throw before the CAS leaves war+stakes untouched for retry —
    // compensation never refunds losers or re-opens staking after
    // final damage is known.
    // Run 31: commit chain (changes()) must only include keys with a
    // recorded intent — loser keys have no row and would break the
    // chain for winners after them. Losers forfeit: no intent, ever.
    const stakeKeys = (await db.select().from(schema.warStakes).where(eq(schema.warStakes.warId, war.id)))
      .filter((st) => ghostAttacker || st.side === (attackerWon ? "attacker" : "defender"))
      .map((st) => `war:${war.id}:stake:${st.id}`);
    // Run35 W3: region-pending marker BEFORE the CAS — a post-CAS
    // crash leaves it behind and settleWars resume (below) finishes
    // region/loot/citizenship instead of stranding the outcome.
    {
      const [region0] = await db.select().from(schema.regions).where(eq(schema.regions.id, war.regionId));
      const loser0 = region0?.countryId ?? null;
      const [loserC0] = loser0 ? await db.select().from(schema.countries).where(eq(schema.countries.id, loser0)) : [undefined];
      const loot0 = attackerWon && war.kind !== "rebellion" && loserC0 ? Math.floor(loserC0.treasuryGold * 0.1) : 0;
      await db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:region-pending`, citizenId: loser0 ?? 0, amount: loot0, currency: `war-outcome:${loser0 ?? 0}:${loot0}`, paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing();
      // Run37 war-loot escrow pre-CAS: debit the recorded loot out of
      // the loser treasury NOW (marker-gated, exactly once) so drain /
      // top-up / dissolve in the pending window can neither mint,
      // burn, nor stick the loot. Resume credits the winner (or the
      // world treasury if the winner dissolved) from this escrow.
      if (loot0 > 0 && loser0) {
        const escrowResults = await db.batch([
          db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:loot-escrow`, citizenId: loser0, amount: loot0, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
          db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} - ${loot0}` }).where(and(eq(schema.countries.id, loser0), gte(schema.countries.treasuryGold, loot0), sql`changes() > 0`)).returning({ id: schema.countries.id }),
        ] as never) as unknown[];
        if ((escrowResults[0] as unknown[]).length > 0 && (escrowResults[1] as unknown[]).length === 0) {
          // Treasury drained below the recorded loot in the same
          // instant: drop the escrow marker and re-record loot as
          // 10% of what actually stands, then escrow that.
          await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:loot-escrow`));
          const [freshLoser] = await db.select().from(schema.countries).where(eq(schema.countries.id, loser0));
          const loot1 = Math.floor(Math.max(0, freshLoser?.treasuryGold ?? 0) * 0.1);
          await db.update(schema.payoutLedger).set({ amount: loot1, currency: `war-outcome:${loser0}:${loot1}` }).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:region-pending`));
          if (loot1 > 0) {
            const retry = await db.batch([
              db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:loot-escrow`, citizenId: loser0, amount: loot1, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey }),
              db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} - ${loot1}` }).where(and(eq(schema.countries.id, loser0), gte(schema.countries.treasuryGold, loot1), sql`changes() > 0`)).returning({ id: schema.countries.id }),
            ] as never) as unknown[];
            if ((retry[0] as unknown[]).length > 0 && (retry[1] as unknown[]).length === 0) {
              await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:loot-escrow`));
              throw new Error("Kas negara kalah berubah — rampasan perang dicoba lagi pada poll berikutnya.");
            }
          }
        }
      }
    }
    const [claimedRows] = await fundAndCommit(db, [
      db.update(schema.wars)
        .set({ status: attackerWon ? "attacker" : "defender" })
        .where(and(eq(schema.wars.id, war.id), eq(schema.wars.status, "active")))
        .returning({ id: schema.wars.id }),
    ], stakeKeys);
    const claimed = claimedRows as { id: number }[];
    if (claimed.length === 0) continue; // already settled by a parallel poll
    const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, war.regionId));
    if (!region) {
      // Claimed but region row gone: pay only recorded intents
      // (winners/ghost); losers forfeit as ruled (report 06 F2).
      const orphanStakes = await db.select().from(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
      for (const st of orphanStakes) {
        const [intent] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:stake:${st.id}`));
        if (intent) await creditViaLedger(db, intent.ledgerKey, intent.citizenId, intent.amount, "kncMilli");
      }
      await db.delete(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
      await db.delete(schema.warSideLocks).where(eq(schema.warSideLocks.warId, war.id));
      continue;
    }
    await faultPoint(db, "war.afterCasBeforeRegion"); // Run35 W3 sandbox fault
    await applyWarRegionOutcome(db, war, region, attackerWon);
    await db.batch([
      db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:region-pending`)),
      db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:region-applied`, citizenId: 0, amount: 0, currency: "gold", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing(),
    ] as never);
    // War-chest stakes: winners split the losing pool pro-rata; losers forfeit.
    const stakes = await db.select().from(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
    const winSide = attackerWon ? "attacker" : "defender";
    const winners = stakes.filter((s) => s.side === winSide);
    const losers = stakes.filter((s) => s.side !== winSide);
    const respectPaid = new Set<number>();
    const winTotal = winners.reduce((t, s) => t + s.amountMilli, 0);
    const loseTotal = losers.reduce((t, s) => t + s.amountMilli, 0);
    // Run 26: losing-pool shares use largest-remainder so dust milli
    // are distributed, not burned.
    // Run58 (report 06 F3): remainder is computed PER CITIZEN, not per
    // stake row — splitting one stake into many rows (1+1+1… KNC)
    // used to harvest extra remainder milli from every row's
    // fractional part. Aggregate each winner's rows first, run
    // largest-remainder over citizens, then land the citizen's whole
    // share on their first stake row (ledger keys stay per-stake;
    // other rows pay principal only). Σ shares = loseTotal exactly.
    const shareByStake = new Map<number, number>();
    if (winTotal > 0 && loseTotal > 0) {
      const byCitizen = new Map<number, { total: number; firstStakeId: number }>();
      for (const s of winners) {
        const cur = byCitizen.get(s.citizenId);
        if (cur) cur.total += s.amountMilli;
        else byCitizen.set(s.citizenId, { total: s.amountMilli, firstStakeId: s.id });
      }
      let assignedShare = 0;
      const shareByCitizen = new Map<number, number>();
      for (const [cid, agg] of byCitizen) {
        const sh = Math.floor((loseTotal * agg.total) / winTotal);
        shareByCitizen.set(cid, sh); assignedShare += sh;
      }
      let remShare = loseTotal - assignedShare;
      const byFrac = [...byCitizen.entries()].sort((a, b) =>
        ((loseTotal * b[1].total) / winTotal % 1) - ((loseTotal * a[1].total) / winTotal % 1) || a[0] - b[0]);
      for (const [cid] of byFrac) {
        if (remShare <= 0) break;
        shareByCitizen.set(cid, (shareByCitizen.get(cid) ?? 0) + 1); remShare--;
      }
      for (const [cid, agg] of byCitizen) shareByStake.set(agg.firstStakeId, shareByCitizen.get(cid) ?? 0);
    }
    if (ghostAttacker) {
      // Declared ruling (Run 24): attacking country dissolved mid-war —
      // defender keeps the daerah, ALL stakes refunded, no respect.
      for (const s of stakes) {
        await creditViaLedger(db, `war:${war.id}:stake:${s.id}`, s.citizenId, s.amountMilli, "kncMilli");
        await faultPoint(db, "war.afterCredit");
        await db.delete(schema.warStakes).where(eq(schema.warStakes.id, s.id));
      }
      await logEvent(db, "knc", `Peti perang ${region.name}: negara penyerang bubar di tengah perang — semua taruhan KNC dikembalikan, tanpa respek.`);
    } else {
      // Respect pool cap (Run 24): at most +10 TOTAL per war, split
      // pro-rata by winning stake, and only when the losing pool is at
      // least 10 KNC. 10 alt parties @1 + opponent @1 mints 0.
      const respectPool = loseTotal >= 10_000 && war.attackerDamage >= 100 && war.defenderDamage >= 100 ? 10 : 0; // Run 28: contested front only — manufactured net-0 stakes on an unfought war mint no respect
      const respectByParty = new Map<number, number>();
      if (respectPool > 0 && winTotal > 0) {
        let assigned = 0;
        const partyStake = new Map<number, number>();
        for (const s of winners) partyStake.set(s.partyId, (partyStake.get(s.partyId) ?? 0) + s.amountMilli);
        for (const [pid, amt] of [...partyStake.entries()].sort((a, b) => a[0] - b[0])) {
          const share = Math.floor((respectPool * amt) / winTotal);
          respectByParty.set(pid, share); assigned += share;
        }
        let rem = respectPool - assigned;
        const byFrac = [...partyStake.entries()].sort((a, b) => ((respectPool * b[1]) / winTotal % 1) - ((respectPool * a[1]) / winTotal % 1) || b[1] - a[1] || a[0] - b[0]); // Run65 partyId tie-break, matches pre-CAS plan
        for (const [pid] of byFrac) {
          if (rem <= 0) break;
          respectByParty.set(pid, (respectByParty.get(pid) ?? 0) + 1); rem--;
        }
      }
      for (const s of winners) {
        const share = shareByStake.get(s.id) ?? 0;
        await creditViaLedger(db, `war:${war.id}:stake:${s.id}`, s.citizenId, s.amountMilli + share, "kncMilli");
        // Run 26 R1 paid-state: the stake row is deleted the moment it
        // is paid, so compensation can never pay it a second time.
        // Run 28: respect (below) applies BEFORE the fault point, so
        // a crash cannot strand respect for an already-paid stake.
        await db.delete(schema.warStakes).where(eq(schema.warStakes.id, s.id));
        if (!respectPaid.has(s.partyId)) {
          respectPaid.add(s.partyId);
          let respect = respectByParty.get(s.partyId) ?? 0;
          const [respectApplied0] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `war:${war.id}:respect-applied:${s.partyId}`));
          if (respectApplied0) respect = 0;
          if (respect > 0) {
            const day = Math.floor(war.endsAt / DAY); // Run35 W2 cap day = endsAt
            // Run 26 R2: daily cap is per PARTY (aggregated across
            // stakers) — rotating the staking citizen no longer resets it.
            const partyLedger = await db.select().from(schema.respectDaily).where(and(eq(schema.respectDaily.partyId, s.partyId), eq(schema.respectDaily.day, day)));
            const partyPaidToday = partyLedger.filter((r) => r.citizenId !== 0).reduce((t, r) => t + r.amount, 0);
            // Run 27 S3: combined daily cap across war-chest (10) and
            // party-war (50) buckets — total respect/day/party <= 50.
            const combinedPaidToday = partyLedger.reduce((t, r) => t + r.amount, 0);
            const [ledger] = await db.select().from(schema.respectDaily).where(and(eq(schema.respectDaily.partyId, s.partyId), eq(schema.respectDaily.citizenId, s.citizenId), eq(schema.respectDaily.day, day)));
            respect = Math.max(0, Math.min(respect, 10 - partyPaidToday, 50 - combinedPaidToday));
            if (respect === 0) {
              // Run35 W2: capped-to-0 still writes the applied marker.
              await db.insert(schema.payoutLedger).values({ ledgerKey: `war:${war.id}:respect-applied:${s.partyId}`, citizenId: s.partyId, amount: 0, currency: "respect", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing();
            }
            if (respect > 0) {
              // Run 32: cap ledger + party respect one batch.
              await db.batch([
                db.run(sql`INSERT INTO respect_daily (party_id, citizen_id, day, amount) VALUES (${s.partyId}, ${s.citizenId}, ${day}, ${respect})
                  ON CONFLICT(party_id, citizen_id, day) DO UPDATE SET amount = amount + ${respect}`),
                db.update(schema.parties).set({ respect: sql`${schema.parties.respect} + ${respect}` }).where(and(eq(schema.parties.id, s.partyId), sql`changes() > 0`)),
                db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
                  SELECT ${`war:${war.id}:respect-applied:${s.partyId}`}, ${s.partyId}, ${respect}, 'respect', ${now()}, 1, ${now()} WHERE changes() > 0 ON CONFLICT DO NOTHING`),
              ] as never);
              void ledger;
            }
          }
        }
        await faultPoint(db, "war.afterCredit");
      }
    }
    if (!ghostAttacker && loseTotal > 0 && winners.length === 0) {
      // No winning stake: the losing KNC pool is BURNED (stated rule),
      // never silently converted 1 KNC = 1 gold into the world treasury.
      await logEvent(db, "knc", `Peti perang ${war.regionId}: tidak ada taruhan pihak menang, jadi ${loseTotal / 1000} KNC pihak kalah dibakar.`);
    }
    await db.delete(schema.warStakes).where(eq(schema.warStakes.warId, war.id));
    await db.delete(schema.warSideLocks).where(eq(schema.warSideLocks.warId, war.id));
   } catch (err) {
     // Run 30 (reports 06 F2 / 09 V1): compensation NEVER refunds
     // pre-CAS (war still active = stakes stay locked, settlement
     // retries next poll; losers cannot escape forfeit or re-stake
     // after final damage). Post-CAS it pays only RECORDED intents
     // at their stored amount (winner principal+share / ghost
     // principal) — never principal for everyone, which minted the
     // losing pool and threw amount-mismatch on winners.
     try {
       const [freshWar] = await db.select().from(schema.wars).where(eq(schema.wars.id, war.id));
       if (freshWar && freshWar.status !== "active") {
         await payWarIntentsAndRespect(db, freshWar);
         await logEvent(db, "war", `Penyelesaian perang #${war.id} terganggu sesudah hasil tercatat — hanya taruhan berintent tercatat (pemenang/hantu) yang dibayar sesuai jumlah intent; pihak kalah tetap hangus.`);
       }
     } catch { /* compensation best-effort; sweep retries */ }
     void err;
   }
  }
}
async function snapshotCandidates(db: Db, cycle: number, ballot: string): Promise<void> {
  const countries = await db.select().from(schema.countries).orderBy(asc(schema.countries.id));
  for (const country of countries) {
    // Run35 B1: do NOT skip countries with an existing snapshot —
    // a country founded / party founded mid-ballot must enter the
    // ACTIVE ballot candidate list (first ballot no longer empty
    // for 14 days). Inserts are onConflictDoNothing per candidate.
    if (ballot === "parliament") {
      const parties = await db.select().from(schema.parties).where(eq(schema.parties.countryId, country.id));
      for (const party of parties) {
        const members = await db.select().from(schema.citizens).where(eq(schema.citizens.partyId, party.id));
        if (members.length === 0) continue;
        await db.insert(schema.electionCandidates).values({ cycle, ballot, countryId: country.id, choiceId: party.id }).onConflictDoNothing();
      }
    } else {
      const leaders = await db.select().from(schema.parties).orderBy(asc(schema.parties.id));
      const citizens = await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, country.id));
      const ids = new Set(citizens.map((c) => c.id));
      const choices = new Set<number>([country.presidentId]);
      for (const party of leaders) if (ids.has(party.leaderId)) choices.add(party.leaderId);
      for (const choiceId of choices) if (ids.has(choiceId)) await db.insert(schema.electionCandidates).values({ cycle, ballot, countryId: country.id, choiceId }).onConflictDoNothing();
    }
  }
}

// Run42 (report 08 B2): election settlement applies seats/president +
// Chronicle log BEFORE the world CAS, each step idempotent (seat
// delete+reinsert deterministic; log gated by a payout-ledger marker
// insert). A crash after the CAS can no longer lose the log/seats
// permanently, and a crash before it retries without double-logging.
async function logElectionOnce(db: Db, markerKey: string, text: string, meta: Record<string, unknown>): Promise<void> {
  const marked = await db.insert(schema.payoutLedger).values({
    ledgerKey: markerKey, citizenId: 0, amount: 0, currency: "gold", paidAt: now(), committed: 1, createdAt: now(),
  }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
  if (marked.length > 0) await logEvent(db, "election", text, undefined, meta);
}
async function settleElections(db: Db): Promise<void> {
  for (let iter = 0; iter < 4; iter++) {
    const before = (await db.select().from(schema.world))[0];
    await settleElectionsOnce(db);
    const after = (await db.select().from(schema.world))[0];
    if (!before || !after || (before.ballot === after.ballot && before.cycle === after.cycle && before.ballotEndsAt === after.ballotEndsAt && before.nextBallotAt === after.nextBallotAt)) break;
    if (after.ballot !== "closed" && after.ballotEndsAt > now()) break;
    if (after.ballot === "closed" && after.nextBallotAt > now()) break;
  }
}
// Run40: next cycle start strictly in the future — a wedge/downtime
// spanning multiple 14-day cycles skips missed cycles instead of
// scheduling nextBallotAt in the past (T+30d wedge -> next T+42d).
function nextCycleStart(endsAt: number, t: number): number {
  let n = endsAt + 14 * DAY;
  while (n <= t) n += 14 * DAY;
  return n;
}
async function settleElectionsOnce(db: Db): Promise<void> {
  const [w] = await db.select().from(schema.world);
  if (!w) return;
  const t = now();
  if (w.ballot !== "closed" && w.ballotEndsAt > 0 && t >= w.ballotEndsAt) {
    if (w.ballot === "parliament") {
      // Allocate 20 seats per country, proportional to party votes.
      const ballotVotes = await db
        .select()
        .from(schema.votes)
        .where(and(eq(schema.votes.cycle, w.cycle), eq(schema.votes.ballot, "parliament")));
      const countries = await db.select().from(schema.countries);
      // Run41: tally plans first; seat writes + Chronicle logs land
      // ONLY after the world CAS wins — a fault/retry between tally
      // and CAS previously logged the settlement twice (probe ids
      // 59+60) even though seats were idempotent.
      const parliamentPlans: { country: typeof countries[number]; total: number; eligible: number; seatMap: Map<number, number>; tally: Map<number, number> }[] = [];
      for (const country of countries) {
        const countryCitizens = await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, country.id));
        const ids = new Set(countryCitizens.map((c) => c.id));
        const tally = new Map<number, number>();
        const countryParties = new Set((await db.select().from(schema.parties).where(eq(schema.parties.countryId, country.id))).map((p) => p.id));
        const snap = new Set((await db.select().from(schema.electionCandidates).where(and(eq(schema.electionCandidates.cycle, w.cycle), eq(schema.electionCandidates.ballot, "parliament"), eq(schema.electionCandidates.countryId, country.id)))).map((r) => r.choiceId));
        for (const v of ballotVotes) if (ids.has(v.citizenId) && countryParties.has(v.choiceId) && (snap.size === 0 || snap.has(v.choiceId))) tally.set(v.choiceId, (tally.get(v.choiceId) ?? 0) + 1);
        const total = [...tally.values()].reduce((a, b) => a + b, 0);
        if (total > 0) {
          // Largest-remainder: seats always sum to exactly 20.
          const raw = [...tally.entries()].map(([partyId, count]) => ({ partyId, count, exact: (count / total) * 20 }));
          const seatMap = new Map(raw.map((r) => [r.partyId, Math.floor(r.exact)]));
          let left = 20 - [...seatMap.values()].reduce((a, b) => a + b, 0);
          for (const r of [...raw].sort((a, b) => (b.exact % 1) - (a.exact % 1) || b.count - a.count || a.partyId - b.partyId)) {
            if (left <= 0) break;
            seatMap.set(r.partyId, (seatMap.get(r.partyId) ?? 0) + 1);
            left--;
          }
          parliamentPlans.push({ country, total, eligible: countryCitizens.filter((c) => levelOf(c.xp) >= 5).length, seatMap, tally });
        } else {
          parliamentPlans.push({ country, total: 0, eligible: countryCitizens.filter((c) => levelOf(c.xp) >= 5).length, seatMap: new Map(), tally });
        }
      }
      await faultPoint(db, "election.afterTallyBeforeCas");
      // Run42: apply seats + log idempotently BEFORE the CAS (see
      // logElectionOnce) — crash-after-CAS no longer loses them.
      {
        for (const plan of parliamentPlans) {
          await db.delete(schema.parliamentSeats).where(eq(schema.parliamentSeats.countryId, plan.country.id));
          for (const [partyId, seats] of plan.seatMap) {
            if (seats > 0) await db.insert(schema.parliamentSeats).values({ cycle: w.cycle, countryId: plan.country.id, partyId, seats });
          }
          if (plan.total > 0) {
            await logElectionOnce(db, `election-log:parliament:${w.cycle}:${plan.country.id}`, `Pemilu parlemen selesai di ${plan.country.name}: ${plan.total} suara masuk, kursi dibagikan (papan skor saja — kursi tidak memberi kekuasaan).`, {
              settlement: "parliament", cycle: w.cycle, countryId: plan.country.id, countryName: plan.country.name,
              totalVotes: plan.total, eligibleVoters: plan.eligible,
              seats: [...plan.seatMap.entries()].map(([partyId, seats]) => ({ partyId, votes: plan.tally.get(partyId) ?? 0, seats })).filter((s) => s.seats > 0),
            });
          } else {
            await logElectionOnce(db, `election-log:parliament:${w.cycle}:${plan.country.id}`, `Pemilu parlemen di ${plan.country.name}: 0 suara masuk — kursi parlemen kosong siklus ini (papan skor saja).`, { settlement: "parliament", cycle: w.cycle, countryId: plan.country.id, totalVotes: 0 });
          }
        }
        await snapshotCandidates(db, w.cycle, "president");
      }
      await faultPoint(db, "election.afterApplyBeforeCas");
      await db.update(schema.world).set({ ballot: "president", ballotEndsAt: w.ballotEndsAt + DAY })
        .where(and(eq(schema.world.id, 1), eq(schema.world.cycle, w.cycle), eq(schema.world.ballot, "parliament"), eq(schema.world.ballotEndsAt, w.ballotEndsAt))).returning({ id: schema.world.id });
    } else if (w.ballot === "president") {
      const ballotVotes = await db
        .select()
        .from(schema.votes)
        .where(and(eq(schema.votes.cycle, w.cycle), eq(schema.votes.ballot, "president")));
      const countries = await db.select().from(schema.countries);
      const presidentPlans: { country: typeof countries[number]; winnerId: number; best: number; total: number; eligible: number; tally: Map<number, number> }[] = [];
      for (const country of countries) {
        const countryCitizens = await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, country.id));
        const ids = new Set(countryCitizens.map((c) => c.id));
        const tally = new Map<number, number>();
        const snapP = new Set((await db.select().from(schema.electionCandidates).where(and(eq(schema.electionCandidates.cycle, w.cycle), eq(schema.electionCandidates.ballot, "president"), eq(schema.electionCandidates.countryId, country.id)))).map((r) => r.choiceId));
        for (const v of ballotVotes) if (ids.has(v.citizenId) && ids.has(v.choiceId) && (snapP.size === 0 || snapP.has(v.choiceId))) tally.set(v.choiceId, (tally.get(v.choiceId) ?? 0) + 1);
        let winnerId = 0;
        let best = 0;
        // Tie-break: most votes, then lowest citizen id (deterministic).
        for (const [cid, count] of [...tally.entries()].sort((a, b) => a[0] - b[0])) if (count > best) { best = count; winnerId = cid; }
        presidentPlans.push({ country, winnerId, best, total: [...tally.values()].reduce((a, b) => a + b, 0), eligible: countryCitizens.filter((c) => levelOf(c.xp) >= 5).length, tally });
      }
      await faultPoint(db, "election.afterTallyBeforeCas");
      // Run42: install president + log idempotently BEFORE the CAS.
      // Minister/policy reset only on an actual change of president,
      // so a retry after installing the same winner never re-resets.
      {
        for (const plan of presidentPlans) {
          if (plan.winnerId > 0) {
            const changed = plan.winnerId !== plan.country.presidentId;
            await db.update(schema.countries).set(changed
              ? { presidentId: plan.winnerId, ministerEconomyId: null, ministerForeignId: null, ministerInteriorId: null, ministerDefenseId: null, policy: "", policyUntil: 0, mobilisationUntil: 0, holidayUntil: 0 }
              : { presidentId: plan.winnerId }).where(eq(schema.countries.id, plan.country.id));
            const [winner] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, plan.winnerId));
            await logElectionOnce(db, `election-log:president:${w.cycle}:${plan.country.id}`, `${winner?.name ?? "Seorang warga"} memenangkan pemilu presiden di ${plan.country.name} dengan ${plan.best} suara.`, {
              settlement: "president", cycle: w.cycle, countryId: plan.country.id, countryName: plan.country.name,
              winnerId: plan.winnerId, winnerName: winner?.name ?? null, winnerVotes: plan.best,
              totalVotes: plan.total, eligibleVoters: plan.eligible,
              tallies: [...plan.tally.entries()].map(([choiceId, votes]) => ({ choiceId, votes })),
            });
            await flagAchievement(db, plan.winnerId, "president");
          } else {
            await logElectionOnce(db, `election-log:president:${w.cycle}:${plan.country.id}`, `Pemilu presiden di ${plan.country.name}: 0 suara masuk — presiden petahana tetap menjabat.`, { settlement: "president", cycle: w.cycle, countryId: plan.country.id, totalVotes: 0 });
          }
        }
      }
      await faultPoint(db, "election.afterApplyBeforeCas");
      await db
        .update(schema.world)
        .set({ ballot: "closed", ballotEndsAt: 0, nextBallotAt: nextCycleStart(w.ballotEndsAt, t) })
        .where(and(eq(schema.world.id, 1), eq(schema.world.cycle, w.cycle), eq(schema.world.ballot, "president"), eq(schema.world.ballotEndsAt, w.ballotEndsAt)))
        .returning({ id: schema.world.id });
    }
  }
  const [w2] = await db.select().from(schema.world);
  if (w2 && w2.ballot === "closed" && (!w2.nextBallotAt || w2.nextBallotAt <= 0)) {
    // Never leave the world without a scheduled ballot: the Politics tab
    // would otherwise show a bare dash instead of a countdown.
    await db.update(schema.world).set({ nextBallotAt: t + 14 * DAY }).where(eq(schema.world.id, 1));
    w2.nextBallotAt = t + 14 * DAY;
  }
  if (w2 && w2.ballot === "closed" && w2.nextBallotAt > 0 && t >= w2.nextBallotAt) {
    const opened = await db
      .update(schema.world)
      .set({ cycle: w2.cycle + 1, ballot: "parliament", ballotEndsAt: w2.nextBallotAt + DAY, nextBallotAt: 0 })
      .where(and(eq(schema.world.id, 1), eq(schema.world.cycle, w2.cycle), eq(schema.world.ballot, "closed"), eq(schema.world.nextBallotAt, w2.nextBallotAt)))
      .returning({ id: schema.world.id });
    if (opened.length > 0) {
      await snapshotCandidates(db, w2.cycle + 1, "parliament");
      await logEvent(db, "election", `Siklus pemilu ${w2.cycle + 1} dibuka: ballot parlemen berlangsung selama 24 jam.`);
    }
  }
}

// Run37 deadline-crossing: power actions settle first (above), then
// refuse if a ballot is STILL past endsAt (settlement CAS lost /
// wedged) — an expired president/minister never exercises power in
// the gap between endsAt and settlement.
async function assertElectionSettled(db: Db): Promise<void> {
  const [w] = await db.select().from(schema.world);
  // Run38 scope: only an expired PRESIDENT ballot holds presidential
  // power — a parliament ballot does not replace the president, so it
  // must not hold kas/power hostage while it settles.
  if (w && w.ballot === "president" && w.ballotEndsAt > 0 && now() >= w.ballotEndsAt) {
    // Bounded wedge escape: if settlement has failed for >24h past
    // endsAt, force-close the ballot keeping the incumbent, ledger
    // the escape, and schedule the next cycle — power is never held
    // forever by a wedged settle, and the escape is never silent.
    if (now() - w.ballotEndsAt > DAY) {
      const closed = await db.update(schema.world)
        .set({ ballot: "closed", ballotEndsAt: 0, nextBallotAt: nextCycleStart(w.ballotEndsAt, now()) })
        .where(and(eq(schema.world.id, 1), eq(schema.world.ballot, "president"), eq(schema.world.ballotEndsAt, w.ballotEndsAt)))
        .returning({ id: schema.world.id });
      if (closed.length > 0) {
        await logEvent(db, "election", `Ballot presiden siklus ${w.cycle} tidak bisa diselesaikan lebih dari 24 jam sesudah batasnya — ballot ditutup paksa, presiden petahana tetap menjabat, siklus berikutnya dijadwalkan. Kejadian ini tercatat agar tidak diam-diam.`);
        return;
      }
      const [w2] = await db.select().from(schema.world);
      if (!w2 || w2.ballot !== "president" || now() < w2.ballotEndsAt) return;
    }
    throw new Error("Ballot pemilu baru saja berakhir dan sedang diselesaikan — kuasa presiden/menteri ditahan sampai presiden hasil pemilu terpasang. Coba lagi sesaat.");
  }
}
async function settleDividends(db: Db): Promise<void> {
  const wk = weekKey();
  // Run 33 cross-week recovery: uncommitted div intents from an older
  // week pay their snapshot from the pool exactly once (pool-zero CAS
  // + commit batch), instead of stranding behind the new week's claim.
  {
    const stale = (await db.select().from(schema.payoutLedger).where(and(eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0))))
      .filter((r) => r.ledgerKey.startsWith("div:") && !r.ledgerKey.startsWith(`div:${""}`) && r.ledgerKey.split(":")[2] !== wk);
    const byCompany = new Map<number, typeof stale>();
    for (const r of stale) {
      const cid = Number(r.ledgerKey.split(":")[1] ?? 0);
      if (!cid) continue;
      byCompany.set(cid, [...(byCompany.get(cid) ?? []), r]);
    }
    for (const [companyId, rows] of byCompany) {
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, companyId));
      if (!company) continue;
      const poolTotal = company.profitPool + (company.dividendCarry ?? 0);
      const total = rows.reduce((t, r) => t + r.amount, 0);
      if (Math.floor(poolTotal) < total) continue;
      const remainder = Math.max(0, Math.floor(poolTotal) - total);
      const [zeroed] = await fundAndCommit(db, [
        db.update(schema.companies).set({ profitPool: 0, dividendCarry: remainder })
          .where(and(eq(schema.companies.id, companyId), eq(schema.companies.profitPool, company.profitPool), eq(schema.companies.dividendCarry, company.dividendCarry ?? 0)))
          .returning({ id: schema.companies.id }),
      ], rows.map((r) => r.ledgerKey));
      if ((zeroed as unknown[]).length === 0) continue;
      for (const r of rows) await creditViaLedger(db, r.ledgerKey, r.citizenId, r.amount, "gold");
    }
  }
  const today = gameDay();
  const listed = await db.select().from(schema.companies).where(eq(schema.companies.ipo, 1));
  for (const company of listed) {
    const poolTotal = company.profitPool + (company.dividendCarry ?? 0); // Run 28: integer remainder lives in dividend_carry, pool_carry is sale fraction only
    if (poolTotal <= 0) continue;
    // Run 30 (report 05#1): a week claimed by a crashed settlement
    // whose pool was never zeroed is RECOVERED same-week (holders at
    // recovery time), not burned until next week. If committed
    // unpaid div intents for this week exist, resumePayouts owns them.
    let recoveryPays: { cid: number; pay: number }[] | null = null;
    if (company.dividendWeek === wk) {
      // Run 31 P0 (report 05#1): same-week re-entry is ONLY crash
      // recovery when uncommitted intents from the interrupted
      // settlement exist (pool not yet zeroed). A normally settled
      // week (intents paid, or committed pending owned by
      // resumePayouts) must be a no-op: a second share sale adding
      // to the pool waits for next week instead of re-settling with
      // paid keys (amount-mismatch throw = getWorld DoS, or pool
      // zeroed without credit = burn).
      const weekIntents = (await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.paidAt, 0)))
        .filter((r) => r.ledgerKey.startsWith(`div:${company.id}:${wk}:`));
      if (!weekIntents.some((r) => r.committed === 0)) continue;
      if (weekIntents.some((r) => r.committed === 1)) continue;
      // Run 32 (report 05): recovery pays the SNAPSHOT amounts from
      // the crashed settlement's intents, never a recomputation — a
      // second sale in the recovery window (pool 3.000 -> 3.300)
      // used to mismatch-void every intent and strand the pool.
      // The extra pool carries into dividend_carry via remainder.
      recoveryPays = weekIntents.filter((r) => r.committed === 0)
        .map((r) => ({ cid: r.citizenId, pay: r.amount }));
    } else {
      // CAS claim the week first: exactly one settlement pays this pool.
      const claimed = await db
        .update(schema.companies)
        .set({ dividendWeek: wk })
        .where(and(eq(schema.companies.id, company.id), sql`${schema.companies.dividendWeek} != ${wk}`))
        .returning({ id: schema.companies.id });
      if (claimed.length === 0) continue;
    }
    const holdings = await db.select().from(schema.shareHoldings).where(eq(schema.shareHoldings.companyId, company.id));
    // Denominator is the issued float (1.000), never the free-holdings
    // sum: ask-escrowed shares still belong to their seller (paid via
    // the escrow add-back below) and must not inflate everyone else.
    const totalShares = company.sharesTotal > 0 ? company.sharesTotal : 1000;
    const askEscrow = new Map<number, number>();
    const openAsks = await db
      .select()
      .from(schema.bursaOrders)
      .where(and(eq(schema.bursaOrders.companyId, company.id), eq(schema.bursaOrders.side, "ask"), gt(schema.bursaOrders.remaining, 0)));
    for (const o of openAsks) askEscrow.set(o.citizenId, (askEscrow.get(o.citizenId) ?? 0) + o.escrowShares);
    // Run 27: trade-escrow shares count exactly like ask-escrow —
    // a lot-less holder who escrowed everything into a trade offer
    // was invisible to the uncovered remainder and paid 0.
    const tradeEscrow = new Map<number, number>();
    for (const o of await db.select().from(schema.tradeOffers)) {
      if (o.status !== "pending" && o.status !== "accepted-locked") continue;
      for (const [cid, sideJson] of [[o.initiatorId, o.initiatorOfferJson], [o.counterpartyId, o.counterpartyOfferJson]] as [number, string][]) {
        if (o.status === "pending" && cid === o.counterpartyId) continue;
        try {
          const side = JSON.parse(sideJson) as { shares?: { companyId: number; qty: number }[] };
          for (const sh of side.shares ?? []) if (sh.companyId === company.id) tradeEscrow.set(cid, (tradeEscrow.get(cid) ?? 0) + sh.qty);
        } catch { /* malformed legacy side */ }
      }
    }
    const escrowOf = (cid: number) => (askEscrow.get(cid) ?? 0) + (tradeEscrow.get(cid) ?? 0);
    const effective = new Map<number, number>();
    const lots = await db.select().from(schema.shareLots).where(eq(schema.shareLots.companyId, company.id));
    if (lots.length > 0) {
      // Run 29 (report 05#1 ghost lots): a lot only counts up to the
      // citizen's actual holding+escrow. Direct-trade delivery moves
      // lots, but any legacy/crash-orphaned lot beyond the position
      // is trimmed (youngest first) and never paid.
      const ownedOf = (cid: number) => (holdings.find((x) => x.citizenId === cid)?.qty ?? 0) + escrowOf(cid);
      const lotsByCitizen = new Map<number, typeof lots>();
      for (const lot of lots) lotsByCitizen.set(lot.citizenId, [...(lotsByCitizen.get(lot.citizenId) ?? []), lot]);
      for (const [cid, mine] of lotsByCitizen) {
        let excess = mine.reduce((t, l) => t + l.qty, 0) - ownedOf(cid);
        if (excess <= 0) continue;
        for (const lot of [...mine].sort((a, b) => b.acquiredDay - a.acquiredDay || b.id - a.id)) {
          if (excess <= 0) break;
          const cut = Math.min(lot.qty, excess);
          excess -= cut;
          lot.qty -= cut;
          if (lot.qty <= 0) await db.delete(schema.shareLots).where(eq(schema.shareLots.id, lot.id));
          else await db.update(schema.shareLots).set({ qty: lot.qty }).where(eq(schema.shareLots.id, lot.id));
        }
      }
      const lotQty = new Map<number, number>();
      for (const lot of lots) {
        if (lot.qty <= 0) continue;
        lotQty.set(lot.citizenId, (lotQty.get(lot.citizenId) ?? 0) + lot.qty);
        if (lot.acquiredDay > 0 && today - lot.acquiredDay < 3) continue;
        effective.set(lot.citizenId, (effective.get(lot.citizenId) ?? 0) + lot.qty);
      }
      const holderIds = new Set<number>([...holdings.map((h) => h.citizenId), ...askEscrow.keys(), ...tradeEscrow.keys()]);
      for (const cid of holderIds) {
        const h = holdings.find((x) => x.citizenId === cid);
        const uncovered = (h?.qty ?? 0) + escrowOf(cid) - (lotQty.get(cid) ?? 0);
        if (uncovered <= 0) continue;
        if (h && h.acquiredDay > 0 && today - h.acquiredDay < 3) continue;
        effective.set(cid, (effective.get(cid) ?? 0) + uncovered);
      }
    } else {
      const holderIds = new Set<number>([...holdings.map((h) => h.citizenId), ...askEscrow.keys(), ...tradeEscrow.keys()]);
      for (const cid of holderIds) {
        const h = holdings.find((x) => x.citizenId === cid);
        if (h && h.acquiredDay > 0 && today - h.acquiredDay < 3) continue;
        effective.set(cid, (effective.get(cid) ?? 0) + (h?.qty ?? 0) + escrowOf(cid));
      }
    }
    // Run 27: paidOut can never exceed the pool. If legacy lots sum
    // above the issued float, scale every position pro-rata first.
    const effTotal = [...effective.values()].reduce((t, q) => t + q, 0);
    const scale = effTotal > totalShares ? totalShares / effTotal : 1;
    // Run 28 P0: compute every pay, record ALL intents, and zero the
    // pool (remainder -> dividend_carry) BEFORE the first credit or
    // fault. A cross-week crash can never repay the same pool under
    // next week's keys.
    let divPays: { cid: number; pay: number }[] = [];
    let paidOut = 0;
    if (recoveryPays) {
      const snapTotal = recoveryPays.reduce((t, x) => t + x.pay, 0);
      if (Math.floor(poolTotal) < snapTotal) continue; // never mint beyond the pool
      divPays = recoveryPays;
      paidOut = snapTotal;
    } else {
      for (const [cid, qty] of effective) {
        const pay = Math.min(Math.floor(poolTotal) - paidOut, Math.floor((poolTotal * qty * scale) / totalShares));
        if (pay <= 0) continue;
        paidOut += pay;
        divPays.push({ cid, pay });
      }
    }
    try {
      // Run 33: ALL snapshot intents in ONE batch — a crash mid-loop
      // can no longer leave a partial snapshot that recovery pays
      // as if complete.
      if (divPays.length > 0) {
        const intentStmts = divPays.map(({ cid, pay }) => db.insert(schema.payoutLedger).values({
          ledgerKey: `div:${company.id}:${wk}:${cid}`, citizenId: cid, amount: pay, currency: "gold", paidAt: 0, committed: 0, createdAt: now(),
        }).onConflictDoNothing());
        const [firstIntent, ...restIntents] = intentStmts;
        if (firstIntent) await db.batch([firstIntent, ...restIntents] as never);
        for (const { cid, pay } of divPays) await recordPayoutIntent(db, `div:${company.id}:${wk}:${cid}`, cid, pay, "gold");
      }
    } catch (err) {
      // Run 33: mismatch = existing snapshot is truth; never void
      // (voiding stranded the pool until next week). Recovery on a
      // later poll pays the stored snapshot exactly once.
      if (err instanceof Error && err.message.startsWith("FAULT-INJECTED")) throw err;
      continue;
    }
    await faultPoint(db, "dividend.afterIntentsBeforePoolZero");
    // Run 30 (report 05#1/#2): pool-zero is CONDITIONAL on the exact
    // snapshot (a concurrent stock sale crediting the pool is never
    // wiped) and commits land in the SAME batch. If the snapshot
    // moved, intents are voided and settlement retries next poll
    // via the same-week recovery above.
    const remainder = Math.max(0, Math.floor(poolTotal) - paidOut);
    const [zeroedRows] = await fundAndCommit(db, [
      db.update(schema.companies).set({ profitPool: 0, dividendCarry: remainder })
        .where(and(eq(schema.companies.id, company.id), eq(schema.companies.profitPool, company.profitPool), eq(schema.companies.dividendCarry, company.dividendCarry ?? 0)))
        .returning({ id: schema.companies.id }),
    ], divPays.map(({ cid }) => `div:${company.id}:${wk}:${cid}`));
    if ((zeroedRows as { id: number }[]).length === 0) {
      // Run 33: pool snapshot moved — keep intents for recovery,
      // never void (that stranded the pool).
      continue;
    }
    await faultPoint(db, "dividend.afterPoolZeroBeforeCommit");
    for (const { cid, pay } of divPays) {
      await creditViaLedger(db, `div:${company.id}:${wk}:${cid}`, cid, pay, "gold");
      await faultPoint(db, "dividend.afterCredit");
    }
    if (paidOut > 0) {
      await logEvent(db, "bursa", `${company.name} membagikan dividen mingguan sebesar ${paidOut} gold dari laba nyata (${(poolTotal / totalShares).toFixed(2)} gold per saham dari 1.000 lembar; posisi yang baru dibeli <3 hari belum ikut).`);
    }
    // Remainder already carried into dividend_carry above (Run 28).
  }
}

// Bursa/KNC order expiry (Run 21): resting orders live 7 days, like
// market listings and bounties. Lazy-settled in settleAll AND before
// matching in placeBursaOrder/placeKncOrder, so an expired order can
// never be filled by a latecomer. CAS on remaining>0 refunds exactly
// the unfilled remainder, once.
async function expireStaleOrders(db: Db): Promise<void> {
  const cutoff = new Date(now() - 7 * DAY);
  const staleBursa = await db
    .select()
    .from(schema.bursaOrders)
    .where(and(gt(schema.bursaOrders.remaining, 0), lt(schema.bursaOrders.createdAt, cutoff)));
  for (const o of staleBursa) {
    // Run 28: intent BEFORE the claim CAS on both sides.
    if (o.side === "bid" && o.escrowGold > 0) await recordPayoutIntent(db, `expiry:bursa:${o.id}`, o.citizenId, o.escrowGold, "gold");
    if (o.side === "ask" && o.escrowShares > 0) await recordPayoutIntent(db, `expiry:bursa:${o.id}`, o.citizenId, o.escrowShares, `shares:${o.companyId}`);
    // Run 30: amount-equality CAS + commit in same batch.
    const [claimedRows] = await fundAndCommit(db, [
      db.update(schema.bursaOrders)
        .set({ remaining: 0, escrowGold: 0, escrowShares: 0 })
        .where(and(eq(schema.bursaOrders.id, o.id), eq(schema.bursaOrders.remaining, o.remaining), eq(schema.bursaOrders.escrowGold, o.escrowGold), eq(schema.bursaOrders.escrowShares, o.escrowShares)))
        .returning({ id: schema.bursaOrders.id }),
    ], [`expiry:bursa:${o.id}`]);
    if ((claimedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `expiry:bursa:${o.id}`); continue; }
    await faultPoint(db, "expiry.afterCasBeforeCommit");
    await faultPoint(db, "expiry.afterCas");
    if (o.side === "bid" && o.escrowGold > 0) await creditViaLedger(db, `expiry:bursa:${o.id}`, o.citizenId, o.escrowGold, "gold");
    if (o.side === "ask" && o.escrowShares > 0) await creditViaLedger(db, `expiry:bursa:${o.id}`, o.citizenId, o.escrowShares, `shares:${o.companyId}`);
    await logEvent(db, "bursa", `Order Bursa ${o.side === "bid" ? "bid" : "ask"} kedaluwarsa setelah 7 hari — sisa escrow dikembalikan ke pemiliknya.`, o.citizenId);
  }
  const staleKnc = await db
    .select()
    .from(schema.kncOrders)
    .where(and(gt(schema.kncOrders.remainingMilli, 0), lt(schema.kncOrders.createdAt, cutoff)));
  for (const o of staleKnc) {
    if (o.side === "bid" && o.escrowGold > 0) await recordPayoutIntent(db, `expiry:knc:${o.id}`, o.citizenId, o.escrowGold, "gold");
    if (o.side === "ask" && o.remainingMilli > 0) await recordPayoutIntent(db, `expiry:knc:${o.id}`, o.citizenId, o.remainingMilli, "kncMilli");
    const [claimedRows] = await fundAndCommit(db, [
      db.update(schema.kncOrders)
        .set({ remainingMilli: 0, escrowGold: 0 })
        .where(and(eq(schema.kncOrders.id, o.id), eq(schema.kncOrders.remainingMilli, o.remainingMilli), eq(schema.kncOrders.escrowGold, o.escrowGold)))
        .returning({ id: schema.kncOrders.id }),
    ], [`expiry:knc:${o.id}`]);
    if ((claimedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `expiry:knc:${o.id}`); continue; }
    await faultPoint(db, "expiry.afterCasBeforeCommit");
    await faultPoint(db, "expiry.afterCas");
    if (o.side === "bid" && o.escrowGold > 0) await creditViaLedger(db, `expiry:knc:${o.id}`, o.citizenId, o.escrowGold, "gold");
    if (o.side === "ask" && o.remainingMilli > 0) await creditViaLedger(db, `expiry:knc:${o.id}`, o.citizenId, o.remainingMilli, "kncMilli");
    await logEvent(db, "knc", `Order KNC ${o.side === "bid" ? "bid" : "ask"} kedaluwarsa setelah 7 hari — sisa escrow dikembalikan ke pemiliknya.`, o.citizenId);
  }
}

// Run 25 canonical share pipeline: ONE order before every
// share/vault/pool mutation — expiry refunds, benefit obligations,
// dividends. Path-dependent settlement (20 vs 80 on identical state)
// is closed by routing every entry point through here.
async function settleSharePipeline(db: Db): Promise<{ citizenId: number; companyId: number; gold: number }[]> {
  await ensureBursaEvent(db);
  await expireStaleOrders(db);
  const payouts = await settleBenefitHolds(db);
  for (const p of payouts) {
    // Run 32: marker-first bump — a crash at benefit.afterVaultDebit
    // is reconciled in settleAll from the paid intent, exactly once.
    const marked = await db.insert(schema.payoutLedger).values({
      ledgerKey: `benefit-bumped:${p.key}`, citizenId: p.citizenId, amount: 1,
      currency: "gold", paidAt: now(), committed: 1, createdAt: now(),
    }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
    if (marked.length > 0) await bumpAchievement(db, p.citizenId, { benefitPayouts: 1 });
  }
  await settleDividends(db);
  return payouts;
}
// Dividend lots helpers (Run 25).
async function addLot(db: Db, citizenId: number, companyId: number, qty: number): Promise<void> {
  if (qty <= 0) return;
  await db.insert(schema.shareLots).values({ citizenId, companyId, qty, acquiredDay: gameDay() });
}
async function moveLots(db: Db, fromId: number, toId: number, companyId: number, qty: number): Promise<void> {
  let left = qty;
  // Run 26: youngest lots move first, so a partial sale preserves the
  // seller's dividend-eligible old lots instead of destroying them.
  const lots = (await db.select().from(schema.shareLots).where(and(eq(schema.shareLots.citizenId, fromId), eq(schema.shareLots.companyId, companyId)))).sort((a, b) => b.acquiredDay - a.acquiredDay || b.id - a.id);
  for (const lot of lots) {
    if (left <= 0) break;
    const take = Math.min(lot.qty, left);
    if (take >= lot.qty) await db.delete(schema.shareLots).where(eq(schema.shareLots.id, lot.id));
    else await db.update(schema.shareLots).set({ qty: lot.qty - take }).where(eq(schema.shareLots.id, lot.id));
    left -= take;
  }
  // Never mint lots: buyer receives at most what the seller's lots held.
  await addLot(db, toId, companyId, qty - left);
}

// A PvP lobby that sits unfilled for this long expires server-side: every
// seated player's escrowed ante is refunded and the table row is removed.
// The client only ever displays the countdown — the refund happens here.
export const LOBBY_TTL_MS = 10 * 60_000;

async function expireStaleLobbies(db: Db): Promise<void> {
  const rows = await db.select().from(schema.casinoTables);
  for (const t of rows) {
    // Normalise first: legacy rows can carry a placeholder code, and the
    // expiry event must name the real room code players saw.
    const state = normalizeTableState(JSON.parse(t.stateJson) as TableState);
    if (state.phase !== "lobby") continue;
    // TTL runs from the last table activity, not creation — a table that
    // just finished a long match is not instantly expired in its lobby.
    if (now() - t.updatedAt < LOBBY_TTL_MS) continue;
    // Run 28: chip intents before the delete CAS.
    for (const seat of state.seats) {
      const ticketRefund0 = state.tickets.includes(seat.citizenId) ? state.ticketPrice : 0;
      await recordPayoutIntent(db, `lobby:${t.id}:${seat.citizenId}`, seat.citizenId, state.ante + ticketRefund0, "chips");
    }
    const [claimedRows] = await fundAndCommit(db, [
      db.delete(schema.casinoTables).where(and(eq(schema.casinoTables.id, t.id), eq(schema.casinoTables.stateJson, t.stateJson))).returning({ id: schema.casinoTables.id }),
    ], state.seats.map((seat) => `lobby:${t.id}:${seat.citizenId}`));
    if ((claimedRows as { id: number }[]).length === 0) {
      for (const seat of state.seats) await voidPayoutIntentForce(db, `lobby:${t.id}:${seat.citizenId}`);
      continue;
    }
    await faultPoint(db, "expiry.afterCas");
    for (const seat of state.seats) {
      const ticketRefund = state.tickets.includes(seat.citizenId) ? state.ticketPrice : 0;
      if (ticketRefund > 0) {
        state.jackpot = Math.max(0, state.jackpot - ticketRefund);
        if (state.jackpotBuyers) state.jackpotBuyers[String(seat.citizenId)] = Math.max(0, (state.jackpotBuyers[String(seat.citizenId)] ?? 0) - ticketRefund);
      }
      await creditViaLedger(db, `lobby:${t.id}:${seat.citizenId}`, seat.citizenId, state.ante + ticketRefund, "chips");
      if (state.pendingNonce) { // Run34 F5 daily ticket back on expiry
        const tk = `table:${t.id}:${state.pendingNonce}:ticket:${seat.citizenId}`;
        const [marker] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, tk));
        if (marker) {
          await db.batch([
            db.update(schema.citizens).set({ ticketsLeft: sql`min(75, ${schema.citizens.ticketsLeft} + 1)` }).where(eq(schema.citizens.id, seat.citizenId)),
            db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, tk)),
          ] as never);
        }
      }
    }
    // Run 26 B4: remaining pool returns to ticket buyers, not seated.
    await refundJackpotToBuyers(db, state, t.id);
    // The event must ALWAYS name the real room code — never "undefined".
    // normalizeTableState guarantees a valid code; the id fallback is a
    // last-resort guard so no template here can interpolate undefined.
    const codeLabel = state.code && /^[A-Z2-9]{4,8}$/.test(state.code) ? state.code : `#${t.id}`;
    await logEvent(db, "casino", `Meja ${codeLabel} kedaluwarsa — lobi tak terisi selama 10 menit, ante ${state.ante} chip dikembalikan ke ${state.seats.length} pemain.`);
  }
}

// Chronicle display guard: rows written by older builds can still hold
// English templates or a raw game key ("qiuqiu"). The feed is Indonesian
// only, so those legacy rows are translated at read time — the stored
// text and the structured meta_json (KNC prices) are never touched.
export function displayEventText(text: string): string {
  let out = text;
  out = out.replace(/^(.+) sat down at the (qiuqiu|gaple) table (.+)\.$/, "$1 duduk di meja $2 $3.");
  out = out.replace(/^(.+) arrived in (.+) as a new citizen\.$/, "$1 tiba di $2 sebagai warga baru.");
  out = out.replace(/^(.+) opened a Domino QiuQiu table.*$/, "$1 membuka meja Domino QiuQiu.");
  out = out.replace(/^(.+) opened a Gaple table.*$/, "$1 membuka meja Gaple.");
  // Variants without the "Domino" prefix / with different table phrasing,
  // seen in the oldest stored rows.
  out = out.replace(/^(.+) opened a QiuQiu table.*$/, "$1 membuka meja Domino QiuQiu.");
  out = out.replace(/^(.+) opened a qiuqiu table.*$/, "$1 membuka meja Domino QiuQiu.");
  out = out.replace(/^(.+) opened a gaple table.*$/, "$1 membuka meja Gaple.");
  out = out.replace(/^(.+) joined the (qiuqiu|gaple) table (.+)\.$/, "$1 duduk di meja $2 $3.");
  // Same two seat events with the capitalised game names some builds used.
  out = out.replace(/^(.+) sat down at the (QiuQiu|Gaple) table (.+)\.$/, "$1 duduk di meja $2 $3.");
  out = out.replace(/^(.+) joined the (QiuQiu|Gaple) table (.+)\.$/, "$1 duduk di meja $2 $3.");
  out = out.replace(/^(.+) took an ADMIN post.*$/, "$1 mengambil pos ADMIN.");
  // ADMIN post titles were renamed to Indonesian; legacy rows still carry
  // the English titles inside otherwise-Indonesian sentences.
  out = out.replace(/\bPublic-Works Technician\b/g, "Teknisi Pekerjaan Umum");
  out = out.replace(/\bRegistry Clerk\b/g, "Petugas Registrasi");
  out = out.replace(/\bState Courier\b/g, "Kurir Negara");
  out = out.replace(/\bCensus Officer\b/g, "Petugas Sensus");
  out = out.replace(/^(.+) took the ADMIN post of (.+)\.$/, "$1 mengambil pos ADMIN $2.");
  out = out.replace(/\bmeja qiuqiu\b/gi, "meja Domino QiuQiu");
  out = out.replace(/\bmeja gaple\b/gi, "meja Gaple");
  out = out.replace(/^(.+) founded the country (.+)\.$/, "$1 mendirikan negara $2.");
  out = out.replace(/^(.+) founded the party (.+)\.$/, "$1 mendirikan partai $2.");
  out = out.replace(/^(.+) joined (.+)\.$/, "$1 bergabung dengan $2.");
  out = out.replace(/^(.+) declared war on (.+)\.$/, "$1 menyatakan perang atas $2.");
  out = out.replace(/^(.+) won the presidential election in (.+) with (\d+) votes\.$/, "$1 memenangkan pemilu presiden di $2 dengan $3 suara.");
  out = out.replace(/^Parliament election finished in (.+): (\d+) votes.*$/, "Pemilu parlemen selesai di $1: $2 suara masuk, kursi dibagikan.");
  out = out.replace(/\bRebels of\b/g, "Pemberontak");
  out = out.replace(/\bthe state\b/g, "negara");
  out = out.replace(/\bits holders\b/g, "pemegangnya");
  out = out.replace(/\bmenteri economy\b/g, "Menteri Ekonomi");
  out = out.replace(/\bmenteri foreign\b/g, "Menteri Luar Negeri");
  out = out.replace(/\bmenteri interior\b/g, "Menteri Dalam Negeri");
  out = out.replace(/\bmenteri defense\b/g, "Menteri Pertahanan");
  out = out.replace(/(\d+) chips\b/g, "$1 chip kasino");
  out = out.replace(/^(.+) busted (.+) out of jail\.$/, "$1 membebaskan $2 dari penjara.");
  out = out.replace(/^(.+) broke out of jail\.$/, "$1 membebaskan dirinya dari penjara.");
  out = out.replace(/\bundefined\b/g, "—");
  out = out.replace(/\bnull\b/g, "—");
  return out;
}

// Run 27: prune a citizen's rebellion supports with the 50g fee
// refunded (travel departure / joining a third country / founding).
async function pruneSupportsOf(db: Db, citizenId: number): Promise<void> {
  const rows = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.citizenId, citizenId));
  for (const sup of rows) {
    const claimed = await db.delete(schema.rebellionSupports)
      .where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, citizenId)))
      .returning({ regionId: schema.rebellionSupports.regionId });
    if (claimed.length > 0) {
      await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${citizenId}:${sup.createdAt}`}`, citizenId, 50, "gold");
      const left = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, sup.regionId));
      await db.update(schema.regions).set({ rebellionPoints: left.length }).where(eq(schema.regions.id, sup.regionId));
    }
  }
}

// Run34 Z5: holiday grants are committed intents (currency "happy",
// paidAt=0 until granted); sweep grants leftovers regardless of the
// UTC day rolling over, keyed by the declaration's holidayUntil.
async function resumeHolidayGrants(db: Db): Promise<number> {
  const markers = await db.select().from(schema.payoutLedger)
    .where(and(sql`${schema.payoutLedger.ledgerKey} LIKE 'holiday-grant:%'`, eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 1)));
  let granted = 0;
  for (const m of markers) {
    const parts = m.ledgerKey.split(":");
    const day = Number(parts[3] ?? -1);
    const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, m.citizenId));
    if (!citizen) continue;
    if (citizen.holidayDay === day) {
      await db.update(schema.payoutLedger).set({ paidAt: now() }).where(eq(schema.payoutLedger.ledgerKey, m.ledgerKey));
      continue;
    }
    const results = await db.batch([
      db.update(schema.citizens).set({ happy: sql`min(100, ${schema.citizens.happy} + 20)`, holidayDay: day })
        .where(and(eq(schema.citizens.id, m.citizenId), sql`${schema.citizens.holidayDay} != ${day}`)).returning({ id: schema.citizens.id }),
      db.update(schema.payoutLedger).set({ paidAt: now() })
        .where(and(eq(schema.payoutLedger.ledgerKey, m.ledgerKey), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`)),
    ] as never) as unknown[];
    if ((results[0] as unknown[]).length > 0) granted++;
  }
  return granted;
}
// Run68 (report 06): bounty expiry sweep extracted so placeBounty
// can run it before its cap/funds checks — a stale escrow refunds
// inside the new place action instead of waiting for the next poll,
// while the 50-KNC target cap already ignored the expired row.
// Intent-before-CAS + amount-equality claim: refund exactly once.
async function expireStaleBounties(db: Db): Promise<void> {
  const staleBounties = (await db.select().from(schema.bounties).where(eq(schema.bounties.active, 1)))
    .filter((b) => (b.expiresAt > 0 ? b.expiresAt <= now() : b.createdAt.getTime() < now() - 7 * DAY)); // Run45: sweep at the same instant collectability ends (expiresAt == now)
  for (const b of staleBounties) {
    await recordPayoutIntent(db, `expiry:bounty:${b.id}:${b.amountMilli}`, b.placerId, b.amountMilli, "kncMilli");
    const [claimedRows] = await fundAndCommit(db, [
      db.update(schema.bounties).set({ active: 0 }).where(and(eq(schema.bounties.id, b.id), eq(schema.bounties.active, 1), eq(schema.bounties.amountMilli, b.amountMilli))).returning({ id: schema.bounties.id }),
    ], [`expiry:bounty:${b.id}:${b.amountMilli}`]);
    if ((claimedRows as { id: number }[]).length > 0) {
      await faultPoint(db, "expiry.afterCas");
      await creditViaLedger(db, `expiry:bounty:${b.id}:${b.amountMilli}`, b.placerId, b.amountMilli, "kncMilli");
      await logEvent(db, "knc", `Hadiah buruan ${b.amountMilli / 1000} KNC kedaluwarsa setelah 7 hari — escrow kembali ke pemasangnya.`, b.placerId);
    }
  }
}
async function settleAll(db: Db): Promise<{ citizenId: number; companyId: number; gold: number }[]> {
  await ensureWorld(db);
  // Run 28: backfill legacy empty name_norm rows (best-effort per
  // row; a duplicate legacy norm keeps its empty value and is still
  // caught by assertOrgNameFree comparing stored names).
  for (const [table, rows] of [
    [schema.countries, await db.select().from(schema.countries).where(eq(schema.countries.nameNorm, ""))],
    [schema.parties, await db.select().from(schema.parties).where(eq(schema.parties.nameNorm, ""))],
    [schema.companies, await db.select().from(schema.companies).where(eq(schema.companies.nameNorm, ""))],
  ] as const) {
    for (const row of rows) {
      try { await db.update(table).set({ nameNorm: normName(row.name) } as never).where(eq((table as typeof schema.countries).id, row.id)); } catch { /* duplicate legacy norm */ }
    }
  }
  // Run 27 crash recovery: settle any unpaid payout-ledger rows a
  // crashed handler left behind (dividend/benefit/war/expiry/...).
  await resumePayouts(db);
  await resumeHolidayGrants(db); // Run34 Z5 sweep
  // Run35 B1: refresh candidate snapshot for the open ballot so
  // newly founded countries/parties are votable this ballot.
  {
    const [wSnap] = await db.select().from(schema.world);
    if (wSnap && wSnap.ballot !== "closed" && (wSnap.ballotEndsAt === 0 || now() < wSnap.ballotEndsAt)) {
      await snapshotCandidates(db, wSnap.cycle, wSnap.ballot);
    }
  }
  // Run 33 founding crash sweep: country whose capital is not owned
  // by it = orphan (kas/name locked) -> dissolve; capital owned but
  // founder-president stateless -> auto-citizenship.
  {
    const allCountries = await db.select().from(schema.countries);
    const allRegions = await db.select().from(schema.regions);
    const regionById = new Map(allRegions.map((r) => [r.id, r]));
    for (const c of allCountries) {
      const cap = regionById.get(c.capitalRegionId);
      if (!cap || cap.countryId !== c.id) {
        const owned = allRegions.filter((r) => r.countryId === c.id);
        const ageMs = c.createdAt ? now() - c.createdAt.getTime() : Number.MAX_SAFE_INTEGER;
        if (owned.length === 0 && ageMs > 5 * 60000) { // Run34 Z4: never sweep mid-founding
          // Run35 W1 P0: ONE refund path. If resumePayouts already
          // paid the found-country intent (+100 to founder), the
          // 100g treasury seed is NOT refunded again (that was a
          // +100 mint); seed+excess go to the world treasury.
          // Only when no intent was paid does the founder get
          // min(kas,100) here; tax excess never lands in a
          // personal pocket.
          const paidIntents = (await db.select().from(schema.payoutLedger)
            .where(and(eq(schema.payoutLedger.citizenId, c.founderId), gt(schema.payoutLedger.paidAt, 0))))
            .filter((r) => r.ledgerKey.startsWith("found-country:"));
          const intentPaid = paidIntents.length > 0;
          const founderRefund = intentPaid ? 0 : Math.min(Math.max(0, c.treasuryGold), 100);
          const toWorld = Math.max(0, c.treasuryGold - founderRefund);
          if (founderRefund > 0) await creditViaLedger(db, `founding-orphan:${c.id}`, c.founderId, founderRefund, "gold");
          if (toWorld > 0) await db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${toWorld}` }).where(eq(schema.world.id, 1));
          const memberIds = (await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, c.id))).map((x) => x.id);
          await db.update(schema.parties).set({ countryId: null }).where(eq(schema.parties.countryId, c.id));
          await db.update(schema.citizens).set({ countryId: null }).where(eq(schema.citizens.countryId, c.id));
          await db.delete(schema.parliamentSeats).where(eq(schema.parliamentSeats.countryId, c.id));
          for (const cid of memberIds) await db.delete(schema.votes).where(eq(schema.votes.citizenId, cid));
          await refundSupportsInRegion(db, c.capitalRegionId);
          await db.delete(schema.countries).where(eq(schema.countries.id, c.id));
          await logEvent(db, "country", `Negara yatim ${c.name} dibubarkan (ibu kota tidak dimiliki — sisa crash pendirian); kas ${c.treasuryGold} gold: ${founderRefund} kembali ke pendiri lewat ledger, ${toWorld} ke kas dunia (satu jalur refund, tanpa mint).`);
          continue;
        }
        if (owned.length > 0 && ageMs > 5 * 60000) {
          // Run35 W1: deterministic relocation — lowest id first,
          // preferring unshielded, non-war daerah.
          const busyRegions = new Set((await db.select().from(schema.wars).where(eq(schema.wars.status, "active"))).map((x) => x.regionId));
          const sortedOwned = [...owned].sort((a, b) => a.id < b.id ? -1 : 1);
          const dest = sortedOwned.find((r) => !busyRegions.has(r.id) && r.shieldUntil <= now()) ?? sortedOwned.find((r) => !busyRegions.has(r.id)) ?? sortedOwned[0]!;
          await db.update(schema.countries).set({ capitalRegionId: dest.id }).where(eq(schema.countries.id, c.id));
          await logEvent(db, "country", `Ibu kota ${c.name} dipindah ke ${dest.name} (ibu kota lama tidak dimiliki negara itu).`);
        }
      }
      const [pres] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, c.presidentId));
      if (pres && pres.countryId === null) {
        await db.update(schema.citizens).set({ countryId: c.id, citizenshipAt: now() })
          .where(and(eq(schema.citizens.id, pres.id), sql`${schema.citizens.countryId} IS NULL`));
      }
    }
  }
  // Run 32: reconcile benefit achievement bumps lost to a crash
  // after the vault debit (paid intent, no bump marker). 7-day
  // window so legacy paid rows are not retro-bumped.
  {
    const paidBenefit = (await db.select().from(schema.payoutLedger)
      .where(and(sql`${schema.payoutLedger.ledgerKey} LIKE 'benefit:%'`, gt(schema.payoutLedger.paidAt, now() - 7 * DAY))));
    for (const r of paidBenefit) {
      const marked = await db.insert(schema.payoutLedger).values({
        ledgerKey: `benefit-bumped:${r.ledgerKey}`, citizenId: r.citizenId, amount: 1,
        currency: "gold", paidAt: now(), committed: 1, createdAt: now(),
      }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
      if (marked.length > 0) await bumpAchievement(db, r.citizenId, { benefitPayouts: 1 });
    }
  }
  // Perjalanan Dalam Transit: every due flight lands here, exactly once
  // (journey-row delete guard), including offline citizens — so
  // citizensHere, players[].travelingTo and the arrival credits
  // (Terbang Sekali, Penjelajah/Lintas Nusantara/Penerbang Badai) are
  // already settled in this snapshot.
  await settleAllTravel(db);
  for (const e of await db.select().from(schema.educationEnrollments).where(lte(schema.educationEnrollments.endsAt, now()))) await settleEducation(db, e.citizenId);
  // Run 28: sweep orphan war stakes (settled/missing wars) with
  // ledger refund so they cannot eat the 100 KNC cap forever.
  {
    // Run 29 (reports 06 F2 / 09 U1): the sweep must NOT refund
    // losers of a settled war — their pool already paid the winners,
    // refunding principal mints. Settled-war stake with a ledger
    // intent = winner/ghost (resume pays it); without intent =
    // forfeit, delete unpaid. Stake whose war row is gone entirely
    // was never settled: refund principal.
    const allStakes = await db.select().from(schema.warStakes);
    if (allStakes.length > 0) {
      const warRows = await db.select().from(schema.wars);
      const warById = new Map(warRows.map((x) => [x.id, x]));
      for (const st of allStakes) {
        const war = warById.get(st.warId);
        if (war?.status === "active") continue;
        const key = `war:${st.warId}:stake:${st.id}`;
        const [intent] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
        await db.delete(schema.warStakes).where(eq(schema.warStakes.id, st.id));
        if (intent && intent.paidAt === 0) {
          await commitPayoutIntent(db, key);
          await creditViaLedger(db, key, intent.citizenId, intent.amount, "kncMilli");
        } else if (!war && !intent) {
          await creditViaLedger(db, key, st.citizenId, st.amountMilli, "kncMilli");
        }
        // settled + no intent = loser forfeit; settled + paid = done.
      }
    }
  }
  await settleWars(db);
  // Perang Partai: due party wars settle lazily here, beside the 24h
  // country wars — status-guarded, so respect/pot pay exactly once.
  await settlePartyWars(db);
  await settleElections(db);
  // Canonical order (Run 24): benefit obligations first, then expiry
  // refunds, then dividends; matching only inside order placement.
  await ensureBursaEvent(db);
  await ensureWeatherDay(db);
  const benefitPayoutsThisPoll = await settleSharePipeline(db);
  // Peristiwa Bursa: today's event is drawn + Kronik-logged exactly once
  // (bursa_events PK on the day), then Blok Manfaat clocks are evaluated
  // — payouts feed the Pencapaian hooks (Pemegang Setia counter).
  await expireStaleLobbies(db);
  // Market listings expire after 7 days: unsold items return to the seller.
  const staleListings = await db.select().from(schema.marketListings).where(lt(schema.marketListings.createdAt, new Date(now() - 7 * DAY)));
  for (const l of staleListings) {
    await recordPayoutIntent(db, `expiry:listing:${l.id}:${l.qty}`, l.sellerId, l.qty, `item:${l.item}`);
    const [claimedRows] = await fundAndCommit(db, [
      db.delete(schema.marketListings).where(and(eq(schema.marketListings.id, l.id), eq(schema.marketListings.qty, l.qty))).returning({ id: schema.marketListings.id }),
    ], [`expiry:listing:${l.id}:${l.qty}`]);
    if ((claimedRows as { id: number }[]).length > 0) {
      await faultPoint(db, "expiry.afterCas");
      await creditViaLedger(db, `expiry:listing:${l.id}:${l.qty}`, l.sellerId, l.qty, `item:${l.item}`);
      await logEvent(db, "market", `Pasangan pasar ${ITEMS[l.item]?.name ?? l.item} x${l.qty} kedaluwarsa setelah 7 hari dan kembali ke penjual.`, l.sellerId);
    }
  }
  // Bounties expire after 7 days: escrowed KNC returns to the placer.
  // Legacy rows with expiresAt=0 (pre-expiry builds) expire 7 days
  // after creation like every other bounty — they used to live (and
  // bypass the 50-KNC cap) forever.
  await expireStaleBounties(db);
  // Rebellion support decays: supporters older than 7 days fall off.
  const staleSupports = await db.select().from(schema.rebellionSupports).where(lt(schema.rebellionSupports.createdAt, now() - 7 * DAY));
  if (staleSupports.length > 0) {
    const affected = [...new Set(staleSupports.map((x) => x.regionId))];
    // Run 28 declared ruling: decayed support REFUNDS the 50g fee
    // exactly once (uid ledger key), like every other prune path.
    for (const sup of staleSupports) {
      const claimedSup = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, sup.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
      if (claimedSup.length > 0) await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${sup.citizenId}:${sup.createdAt}`}`, sup.citizenId, 50, "gold");
    }
    for (const regionId of affected) {
      const left = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, regionId));
      await db.update(schema.regions).set({ rebellionPoints: left.length }).where(eq(schema.regions.id, regionId));
    }
  }
  // Run 26 R5: rebellion supports by citizens who now belong to the
  // owning country (conquest transfer / hop) are pruned, meter recomputed.
  {
    const allSupports = await db.select().from(schema.rebellionSupports);
    if (allSupports.length > 0) {
      const regionCountry = new Map((await db.select().from(schema.regions)).map((r) => [r.id, r.countryId]));
      const citizenCountry = new Map((await db.select().from(schema.citizens)).map((c) => [c.id, c.countryId]));
      const affected = new Set<string>();
      for (const sup of allSupports) {
        const owner = regionCountry.get(sup.regionId);
        if (owner && citizenCountry.get(sup.citizenId) === owner) {
          const claimedOwn = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, sup.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
          if (claimedOwn.length > 0) await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${sup.citizenId}:${sup.createdAt}`}`, sup.citizenId, 50, "gold");
          affected.add(sup.regionId);
        }
      }
      for (const regionId of affected) {
        const left = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, regionId));
        await db.update(schema.regions).set({ rebellionPoints: left.length }).where(eq(schema.regions.id, regionId));
      }
    }
  }
  // Run 27: supports stranded on a region that became a capital are
  // pruned with the 50g support fee refunded (capital cannot rebel).
  {
    const capitalIds = new Set((await db.select().from(schema.countries)).map((c) => c.capitalRegionId));
    const stranded = (await db.select().from(schema.rebellionSupports)).filter((x) => capitalIds.has(x.regionId));
    for (const sup of stranded) {
      const claimed = await db.delete(schema.rebellionSupports)
        .where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, sup.citizenId)))
        .returning({ regionId: schema.rebellionSupports.regionId });
      if (claimed.length > 0) {
        await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${sup.citizenId}:${sup.createdAt}`}`, sup.citizenId, 50, "gold");
        const left = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, sup.regionId));
        await db.update(schema.regions).set({ rebellionPoints: left.length }).where(eq(schema.regions.id, sup.regionId));
      }
    }
  }
  // Run 27 orphan PvC hand expiry: a hand open >24h forfeits its
  // wagered chips (disclosed in the casino panel) instead of blocking
  // casino/travel forever. Legacy rows (createdAt=0) are stamped now.
  {
    const hands = await db.select().from(schema.casinoHands);
    for (const h of hands) {
      if (!h.createdAt) { await db.update(schema.casinoHands).set({ createdAt: now() }).where(eq(schema.casinoHands.citizenId, h.citizenId)); continue; }
      if (now() - h.createdAt > DAY) {
        let wagered = h.bet;
        try { const st = JSON.parse(h.stateJson) as { wagered?: number }; if (typeof st.wagered === "number" && st.wagered > 0) wagered = st.wagered; } catch { /* legacy */ }
        await loadCitizen(db, h.citizenId);
        // Run 34 F7: delete + lossToday increment ONE batch — crash
        // between them can no longer undercount the daily loss cap.
        const expiryResults = await db.batch([
          db.delete(schema.casinoHands).where(eq(schema.casinoHands.citizenId, h.citizenId)).returning({ citizenId: schema.casinoHands.citizenId }),
          db.update(schema.citizens).set({ lossToday: sql`${schema.citizens.lossToday} + ${wagered}` })
            .where(and(eq(schema.citizens.id, h.citizenId), sql`changes() > 0`)),
        ] as never) as unknown[];
        if ((expiryResults[0] as unknown[]).length > 0) {
          await logEvent(db, "casino", `Tangan kasino yang ditinggal lebih dari 24 jam kedaluwarsa — ${wagered} chip yang dipertaruhkan hangus dan dihitung ke batas rugi harian.`, h.citizenId);
        }
      }
    }
  }
  await settleRaces(db);
  await settlePropertyAuctions(db);
  await settleExpiredTrades(db);
  // Run 28: idle employees (no shift in 14 days) free their slot.
  for (const e of await db.select().from(schema.employees)) {
    if (e.hiredAt === 0 && e.lastShiftAt === 0) await db.update(schema.employees).set({ hiredAt: now() }).where(eq(schema.employees.id, e.id));
    const idleAnchor = Math.max(e.lastShiftAt, e.hiredAt);
    if (idleAnchor > 0 && now() - idleAnchor > 14 * DAY) {
      // Run65 (report 03 B1): leftAt is the idle DEADLINE, not the
      // detection poll — offline 30 days must not restart the 1h
      // rehire cooldown / 24h wage-restore window at detection.
      const leftAt = idleAnchor + 14 * DAY;
      await db.delete(schema.employees).where(eq(schema.employees.id, e.id));
      await db.insert(schema.staffLedger).values({ citizenId: e.citizenId, companyId: e.companyId, day: gameDay(leftAt), wagePaid: 0, leftAt })
        .onConflictDoUpdate({ target: [schema.staffLedger.citizenId, schema.staffLedger.companyId, schema.staffLedger.day], set: { leftAt } });
    }
  }
  // Run 23 ADMIN sweep on every settle (was takeAdminPost-only, so the
  // snapshot showed idle/Lv10 holders as "full" indefinitely, and a
  // legacy holder with onlineAt=0 was never swept). Also reconciles
  // citizens.adminPost with the assignment row both ways.
  {
    const assignments = await db.select().from(schema.adminAssignments);
    const assignedIds = new Set(assignments.map((a) => a.citizenId));
    for (const a of assignments) {
      const [holder] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, a.citizenId));
      const lastShift = Math.max(a.lastShiftAt, holder?.adminLastShiftAt ?? 0);
      // Run 27: tenure/idle anchors persist on the citizen — resign +
      // retake no longer resets takenAt to defeat the sweeps.
      const tenureStart = holder?.adminTenureStartAt && holder.adminTenureStartAt > 0 ? holder.adminTenureStartAt : a.takenAt;
      // Squat guard (Run 24): presence polling does not keep a post —
      // no shift within 48h of taking it / last shift frees the slot.
      const idleAnchor = Math.max(lastShift, tenureStart);
      const shiftStale = idleAnchor > 0 ? now() - idleAnchor > 48 * 3600_000 : now() - (holder?.onlineAt ?? 0) > 48 * 3600_000;
      // Run 26 B3: tenure cap — a post rotates after 14 days even if
      // the holder keeps shifting, so slots cannot be squatted forever.
      const tenureExpired = tenureStart > 0 && now() - tenureStart > 14 * DAY;
      if (!holder || levelOf(holder.xp) >= 10 || holder.onlineAt === 0 || shiftStale || tenureExpired) {
        await db.delete(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, a.citizenId));
        // Run65 (report 03 B1): resign stamp = sweep DEADLINE
        // (tenure+14d / idle+48h, earliest), not detection time —
        // a 30-day-offline holder's 24h rotation lockout ended
        // 15 days ago, it does not restart at the first poll.
        const deadlines = [
          ...(tenureExpired ? [tenureStart + 14 * DAY] : []),
          ...(shiftStale && idleAnchor > 0 ? [idleAnchor + 48 * 3600_000] : []),
        ];
        const resignAt = deadlines.length > 0 ? Math.min(now(), Math.min(...deadlines)) : now();
        if (holder) await db.update(schema.citizens).set({ adminPost: null, adminLastResignAt: resignAt }).where(eq(schema.citizens.id, holder.id));
      } else if (holder.adminPost !== a.postKey) {
        await db.update(schema.citizens).set({ adminPost: a.postKey }).where(eq(schema.citizens.id, holder.id));
      }
    }
    const stalePost = await db.select().from(schema.citizens).where(sql`${schema.citizens.adminPost} IS NOT NULL`);
    for (const c of stalePost) {
      if (!assignedIds.has(c.id)) await db.update(schema.citizens).set({ adminPost: null }).where(eq(schema.citizens.id, c.id));
    }
  }
  return benefitPayoutsThisPoll;
}

function assertFree(row: Citizen): void {
  const t = now();
  if (row.jailedUntil > t) throw new Error(`Kamu di penjara selama ${Math.ceil((row.jailedUntil - t) / 60000)} menit lagi. Bebaskan diri atau tunggu.`);
  if (row.hospitalUntil > t) throw new Error(`Kamu di rumah sakit selama ${Math.ceil((row.hospitalUntil - t) / 60000)} menit lagi.`);
}

const tokenReq = z.object({ token: z.string().min(10).max(100), requestId: z.string().min(8).max(64).optional() });

// Run 20 shared guards -------------------------------------------------
export const DAILY_LOSS_CAP = 2000;
function assertNotSelfExcluded(row: Citizen): void {
  if (row.selfExclUntil > now()) throw new Error("Kamu sedang dalam pengecualian diri (self-exclusion) — semua pintu kasino tertutup sampai masa itu berakhir.");
}
/** Exposure cap: no single commitment may exceed the remaining daily
 *  loss allowance, on any casino path (bet, double/raise extra, PvP
 *  ante/all-in, jackpot ticket). */
function assertLossExposure(row: Citizen, exposure: number): void {
  const remaining = DAILY_LOSS_CAP - row.lossToday;
  if (remaining <= 0) throw new Error("Batas rugi harian tercapai (2.000 chip). Rumah menutup tabmu sampai besok.");
  if (exposure > remaining) throw new Error(`Taruhan ${exposure} chip melebihi sisa batas rugi harianmu (${remaining} dari 2.000 chip) — turunkan taruhanmu.`);
}
const HOMOGLYPHS: Record<string, string> = { "а":"a","е":"e","о":"o","р":"p","с":"c","у":"y","х":"x","к":"k","м":"m","н":"h","т":"t","в":"b","і":"i","ј":"j","ѕ":"s","α":"a","ο":"o","ρ":"p","τ":"t","ν":"v","κ":"k","χ":"x","ι":"i","ε":"e","υ":"u","ω":"w","ꭰ":"a","ꭱ":"b","ꭲ":"c","ꭳ":"d","ꭴ":"e","ꭵ":"f","ꭶ":"g","ꭷ":"h","ꭸ":"i","ꭹ":"j","ꭺ":"k","ꭻ":"l","ꭼ":"m","ꭽ":"n","ꭾ":"o","ꭿ":"p","ꮀ":"q","ꮁ":"r","ꮂ":"s","ꮃ":"t","ꮄ":"u","ꮅ":"v","ꮆ":"w","ꮇ":"x","ꮈ":"y","ꮉ":"z","ᴀ":"a","ʙ":"b","ᴄ":"c","ᴅ":"d","ᴇ":"e","ꜰ":"f","ɢ":"g","ʜ":"h","ɪ":"i","ᴊ":"j","ᴋ":"k","ʟ":"l","ᴍ":"m","ɴ":"n","ᴏ":"o","ᴘ":"p","ꞯ":"q","ʀ":"r","ꜱ":"s","ᴛ":"t","ᴜ":"u","ᴠ":"v","ᴡ":"w","ʏ":"y","ᴢ":"z","а́":"a" };
// Run 27: punctuation folds away too ("Aceh!" == "Aceh") and extra
// confusables (Armenian/Cherokee lookalikes, small caps via NFKD)
// map onto Latin.
const normName = (n: string) => n.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[\u200B-\u200D\uFEFF\u00AD\u202A-\u202E\u2066-\u2069]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ").split("").map((ch) => HOMOGLYPHS[ch] ?? ({ "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "ա": "a", "ե": "e", "ո": "o", "ր": "p", "ս": "u", "խ": "x", "Ꭺ": "a", "Ꮯ": "c", "Ꭼ": "e", "Ꮋ": "h", "Ꮟ": "i", "Ꭻ": "j", "Ꮮ": "l", "Ꮇ": "m", "Ꮲ": "p", "Ꮪ": "s", "Ꭲ": "t", "Ꮩ": "v", "Ꮤ": "w", "Ꮓ": "z" } as Record<string, string>)[ch] ?? ch).join("");
const RESERVED_ORG_NAMES = new Set(["admin", "administrator", "system", "sistem", "parlementer", "bank dunia", "world bank", "kas negara", "pemerintah"]);
function assertValidOrgName(name: string): void {
  if (!/[\p{L}]/u.test(name)) throw new Error("Nama harus mengandung huruf — nama hanya emoji/simbol ditolak.");
  if (/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(name)) throw new Error("Nama mengandung karakter kontrol/arah teks tersembunyi — ditolak.");
  const norm = normName(name);
  // Run 27: reserved exact + prefix/suffix, and every daerah name is
  // reserved (a country/party/company cannot impersonate "Aceh").
  const daerahNorms = new Set(REGIONS.map((r) => normName(r.name)));
  // Run 29 (reports 08C/09 U7): no-space concatenations ("AcehBaru",
  // "BankDunia", "admin123"), region ids/abbreviations ("sumut")
  // and reserved prefixes are reserved too.
  const compact = norm.replace(/ /g, "");
  const reservedCompact = new Set([
    ...[...RESERVED_ORG_NAMES, ...daerahNorms].map((r) => r.replace(/ /g, "")),
    ...REGIONS.map((r) => r.id),
  ]);
  if (RESERVED_ORG_NAMES.has(norm) || daerahNorms.has(norm)
    || [...RESERVED_ORG_NAMES, ...daerahNorms].some((r) => norm.startsWith(`${r} `) || norm.endsWith(` ${r}`))
    || [...reservedCompact].some((r) => r.length >= 4 && (compact === r || compact.startsWith(r)))) {
    throw new Error("Nama itu dicadangkan sistem/daerah — pilih nama lain.");
  }
}
// Run 28 cross-type impersonation: a name taken by ANY org type
// (country/party/company) is taken for all — normName compared
// against stored names, so legacy empty name_norm cannot bypass.
async function assertOrgNameFree(db: Db, name: string): Promise<void> {
  const norm = normName(name);
  // Run63 (report 09 W3, proven): spacing variants impersonated too —
  // "Negara Uji63" vs "NegaraUji63" both founded. Compare the compact
  // (space-free) form as well as the spaced norm, cross-type.
  const compact = norm.replace(/ /g, "");
  const sameName = (other: string) => {
    const o = normName(other);
    return o === norm || o.replace(/ /g, "") === compact;
  };
  const [countries, parties, companies, papers] = await Promise.all([
    db.select().from(schema.countries), db.select().from(schema.parties), db.select().from(schema.companies), db.select().from(schema.newspapers),
  ]);
  if ([...countries, ...parties, ...companies, ...papers].some((x) => sameName(x.name))
    || parties.some((x) => sameName(x.abbr))) {
    throw new Error("Nama itu sudah dipakai organisasi lain (negara/partai/perusahaan/koran/singkatan partai) — peniruan lintas jenis ditolak.");
  }
}
async function countryOfPresident(db: Db, me: Citizen) {
  const [c] = await db.select().from(schema.countries).where(eq(schema.countries.presidentId, me.id));
  if (!c || me.countryId !== c.id) return null;
  return c;
}
async function ministerCountry(db: Db, me: Citizen, seat: "economy" | "foreign" | "interior" | "defense") {
  const pres = await countryOfPresident(db, me);
  // Run35 W1: an orphan country (0 daerah, founding crash) cannot
  // spend its seed treasury via mobilise/declare/holiday/policy
  // before the orphan sweep — kas belongs to the refund path.
  const ownedGate = async (c: typeof pres) => {
    if (!c) return null;
    const owned = await db.select().from(schema.regions).where(eq(schema.regions.countryId, c.id));
    return owned.length > 0 ? c : null;
  };
  if (pres) return ownedGate(pres);
  const col = { economy: schema.countries.ministerEconomyId, foreign: schema.countries.ministerForeignId, interior: schema.countries.ministerInteriorId, defense: schema.countries.ministerDefenseId }[seat];
  const [c] = await db.select().from(schema.countries).where(eq(col, me.id));
  if (!c || me.countryId !== c.id) return null;
  return ownedGate(c);
}

// Trader Pass incidence (Run 21): trade tax is deducted from the
// SELLER's proceeds, so the pass that halves it is the seller's — in
// every book (Pasar, Bursa, KNC). The old placer-based rate meant a
// buyer's pass enriched the seller and a resting seller's own pass did
// nothing when a bidder crossed.
async function hasTraderPass(db: Db, citizenId: number): Promise<boolean> {
  const inv = await getInventory(db, citizenId);
  return (inv["traderpass"] ?? 0) > now();
}

// Country treasury inflow (Run 21): half of every trade tax (Pasar 5%,
// Bursa, KNC) goes to the seller's country treasury, the rest to the
// world treasury. Before this, a founded country's treasury could
// never be filled (founding fee burned, taxes went to the world), so
// policy/mobilisation/holiday/declare-war were dead on arrival.
// One side of a Perdagangan offer (see server/src/trading.ts). KNC is
// given in whole/fractional KNC and converted to milli server-side;
// shares are capped at 1.000 lembar per line — a company's whole float.
const tradeSideReq = z.object({
  gold: z.number().int().min(0).max(1000000),
  knc: z.number().min(0).max(100000),
  shares: z
    .array(z.object({ companyId: z.number().int().positive(), qty: z.number().int().positive().max(1000) }))
    .max(8),
  items: z
    .array(z.object({ item: z.string().min(1).max(20), qty: z.number().int().positive().max(100000) }))
    .max(16),
});

function tradeStatusLabel(status: string): string {
  switch (status) {
    case "completed":
      return "selesai";
    case "cancelled":
      return "dibatalkan";
    case "rejected":
      return "ditolak";
    case "expired":
      return "kedaluwarsa";
    default:
      return status;
  }
}

const authResponse = z.object({
  token: z.string(),
  citizen: z.object({ id: z.number(), name: z.string() }),
});



// Run 23 wash-resistant reference price: qty-weighted median first, then
// VWAP of fills within [median/4, median*4] only, and only once at
// least minQty has actually traded. A 1-share/1-KNC wash print at
// 1.000.000 (or at 1) is excluded as an outlier and cannot move the
// valuation of everyone else's holdings; a thin market reports null
// (unpriced) instead of an invented/manipulated price.
function trimmedVwap(fills: { price: number; qty: number; at?: number; pair?: string; buyer?: number; seller?: number }[], minQty: number): number | null {
  const cutoff = Date.now() - 7 * DAY;
  // Chronological: oldest honest fills consume caps first, a later
  // flood cannot evict them.
  const recent = fills.filter((f) => f.price > 0 && f.qty > 0 && (f.at === undefined || f.at >= cutoff)).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  // Run 25 wash resistance: pair cap minQty/4, per-buyer and
  // per-seller caps minQty/2, >=3 distinct buyers AND sellers.
  // Legacy fills without pair data share one capped "legacy" bucket
  // and earn no distinct-party credit.
  const pairCap = Math.max(1, Math.floor(minQty / 4));
  const sideCap = Math.max(1, Math.floor(minQty / 2));
  const pairUsed = new Map<string, number>();
  const buyerUsed = new Map<number, number>();
  const sellerUsed = new Map<number, number>();
  const citizenUsed = new Map<number, number>();
  const valid: { price: number; qty: number; at?: number }[] = [];
  for (const f of recent) {
    const pairKey = f.pair ?? "legacy";
    let eff = Math.min(f.qty, Math.max(0, pairCap - (pairUsed.get(pairKey) ?? 0)));
    if (f.buyer !== undefined) eff = Math.min(eff, Math.max(0, sideCap - (buyerUsed.get(f.buyer) ?? 0)), Math.max(0, sideCap - (citizenUsed.get(f.buyer) ?? 0)));
    if (f.seller !== undefined) eff = Math.min(eff, Math.max(0, sideCap - (sellerUsed.get(f.seller) ?? 0)), Math.max(0, sideCap - (citizenUsed.get(f.seller) ?? 0)));
    if (eff <= 0) continue;
    pairUsed.set(pairKey, (pairUsed.get(pairKey) ?? 0) + eff);
    if (f.buyer !== undefined) { buyerUsed.set(f.buyer, (buyerUsed.get(f.buyer) ?? 0) + eff); citizenUsed.set(f.buyer, (citizenUsed.get(f.buyer) ?? 0) + eff); }
    if (f.seller !== undefined) { sellerUsed.set(f.seller, (sellerUsed.get(f.seller) ?? 0) + eff); citizenUsed.set(f.seller, (citizenUsed.get(f.seller) ?? 0) + eff); }
    valid.push({ price: f.price, qty: eff, at: f.at });
  }
  // Run 26: a dust third party does not count toward the 3+3 rule —
  // each counted party must contribute >=5% of minQty effectively.
  const partyFloor = Math.max(1, Math.ceil(minQty * 0.05));
  const realBuyers = [...buyerUsed.values()].filter((q) => q >= partyFloor).length;
  const realSellers = [...sellerUsed.values()].filter((q) => q >= partyFloor).length;
  if (recent.some((f) => f.pair) && (realBuyers < 3 || realSellers < 3)) return null;
  // Run 26: fills must span >=12h — a same-hour wash cycle cannot set
  // the reference price; honest volume over half a day can.
  const ats = valid.map((f) => f.at).filter((x): x is number => x !== undefined);
  if (ats.length > 0 && Math.max(...ats) - Math.min(...ats) < 12 * 3600_000) return null;
  // Run 27: the 12h span must be WEIGHTED — at least 25% of the
  // effective qty in each half of the span window. A 1-unit dust
  // bookend 12h before an instant wash no longer satisfies it.
  if (ats.length > 0) {
    const t0 = Math.min(...ats); const t1 = Math.max(...ats); const mid = t0 + (t1 - t0) / 2;
    const effTotal = valid.reduce((t, f) => t + f.qty, 0);
    const early = valid.filter((f) => (f.at ?? t1) <= mid).reduce((t, f) => t + f.qty, 0);
    const late = effTotal - early;
    if (early < effTotal * 0.25 || late < effTotal * 0.25) return null;
  }
  if (!recent.some((f) => f.pair)) return null;
  const totalQty = valid.reduce((t, f) => t + f.qty, 0);
  if (totalQty < minQty) return null;
  const sorted = [...valid].sort((a, b) => a.price - b.price);
  let acc = 0;
  let median = sorted[sorted.length - 1]!.price;
  for (const f of sorted) {
    acc += f.qty;
    if (acc >= totalQty / 2) { median = f.price; break; }
  }
  let num = 0;
  let den = 0;
  for (const f of valid) {
    if (f.price > median * 4 || f.price < median / 4) continue;
    num += f.price * f.qty;
    den += f.qty;
  }
  if (den < minQty) return null;
  return Math.floor(num / den);
}

// Run 23 sandbox environment gate for probe actions (see the probe
// section comment). Throws unless BOTH the environment signal and the
// Uji-name + probe-code layers pass.
async function assertProbeSandbox(ctx: Ctx, me: Citizen, code: string): Promise<void> {
  if (!me.name.startsWith("Uji") || code !== "uji-probe-sandbox-2026") {
    throw new Error("Jalur seed probe tidak tersedia.");
  }
  const env = await ctx.executePrivileged(Contracts.probeEnvironment, { spaceDir: ctx.spaceDir });
  if (env.kind === "live-db") {
    throw new Error("Jalur seed probe hanya tersedia di sandbox builder — ditolak di dunia live.");
  }
  const sandboxChannel = !ctx.viewer && ctx.invocationId.startsWith("artifact-action-tool-");
  if (!env.sandbox && !sandboxChannel) {
    throw new Error("Jalur seed probe hanya tersedia di sandbox builder — ditolak di dunia live.");
  }
}

// Run 24 density buckets refresh at most every 5 minutes per process,
// so a bucket flip is never a real-time arrival signal.
let densityCache: { at: number; buckets: Map<string, number> } | null = null;
function densityBuckets(citizenRows: Citizen[], journeyByCitizen: Map<number, unknown>, regionIds: string[]): Map<string, number> {
  if (densityCache && Date.now() - densityCache.at < 5 * 60_000) return densityCache.buckets;
  const buckets = new Map<string, number>();
  for (const id of regionIds) {
    // Run 26 L3: citizens inside the arrival-reveal window are not
    // counted at the destination yet — density must not signal arrival.
    const n = citizenRows.filter((c) => c.regionId === id && !journeyByCitizen.has(c.id) && !(c.arrivalRevealAt > Date.now())).length;
    buckets.set(id, n === 0 ? 0 : n <= 5 ? 1 : n <= 15 ? 6 : 16);
  }
  densityCache = { at: Date.now(), buckets };
  return buckets;
}

// Run37 payload: per-citizen players delta. Server keeps the last 64
// roster snapshots keyed by their 64-bit hash; a client presenting a
// known hash receives only changed tuples + tombstone ids + seq.
// Unknown/stale hash (restart, spoof, build change) = full resync.
const rosterCache = new Map<string, { seq: number; byId: Map<number, string> }>();
let rosterSeq = 0;
// Run38 resync anti-amplification: a citizen who just received a full
// roster and immediately presents an unknown hash again (spoof loop)
// waits out a 30s cooldown with an empty delta echoing their claimed
// hash — the full roster cannot be forced every 2.5s poll. A first
// unknown hash (restart/eviction/sleeping tab) still resyncs at once.
// Run56 r2 (report 01): cooldowns keyed by SESSION, not citizen — a
// second device/tab presenting an unknown hash (restart, eviction,
// stale cache) must resync at once even if the first device just
// received a full section; per-citizen keying ghost-locked it for
// up to 30s with an echoed claimed hash. Spoof-loop protection is
// unchanged per session.
const lastFullRosterAt = new Map<string, number>();
export const PLAYERS_TUPLE_LEGEND = ["id","name","level","regionId","countryId","partyId","online","traveling","jailed","hospital","jailedUntil","hospitalUntil","totalStats"] as const;
function hash64(text: string): string {
  let h1 = 2166136261, h2 = 4242424242;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); h1 ^= c; h1 = Math.imul(h1, 16777619); h2 ^= c + i; h2 = Math.imul(h2, 16777619); h2 ^= h2 >>> 13; }
  return `${(h1 >>> 0).toString(36)}.${(h2 >>> 0).toString(36)}`;
}

// Run39 payload: companies/listings changed-only, same contract as
// players (hash + seq + tombstones + 30s resync cooldown). Rows are
// viewer-specific slim records; cache keyed section:hash, bounded.
const sectionCache = new Map<string, { seq: number; byId: Map<number, string> }>();
let sectionSeq = 0;
const lastFullSectionAt = new Map<string, number>();
// Run49 (report 01 B1): sparse-id full-row encoding. A full resync of
// companies/listings tuples sorted by id ships idDelta (first row
// absolute) instead of absolute ids, and — only when it actually
// shrinks the wire — an owner/seller dictionary with per-row indices
// (all-distinct owners would grow the payload, so the server picks
// the smaller encoding by measured JSON bytes). Delta rows stay
// absolute-id/absolute-owner; hash/cache identity is unchanged
// (sectionDelta hashes the canonical absolute rows).
function encodeSparseFull(rows: unknown[][]): { rows: unknown[][]; owners: number[] | null } {
  const sorted = [...rows].sort((a, b) => Number(a[0]) - Number(b[0]));
  const deltaRows = sorted.map((r, i) => [i === 0 ? Number(r[0]) : Number(r[0]) - Number(sorted[i - 1]![0]), ...r.slice(1)]);
  const owners: number[] = [];
  const ownerIdx = new Map<number, number>();
  for (const r of sorted) { const o = Number(r[1]); if (!ownerIdx.has(o)) { ownerIdx.set(o, owners.length); owners.push(o); } }
  const dictRows = deltaRows.map((r, i) => [r[0], ownerIdx.get(Number(sorted[i]![1])) ?? 0, ...r.slice(2)]);
  const plainBytes = JSON.stringify(deltaRows).length;
  const dictBytes = JSON.stringify(dictRows).length + JSON.stringify(owners).length;
  return dictBytes < plainBytes ? { rows: dictRows, owners } : { rows: deltaRows, owners: null };
}

function sectionDelta<T>(section: string, slimRows: T[], fullRows: T[], delta: boolean, claimedHash: string | undefined, sessionKey: string, idOf: (r: T) => number = (r) => (r as { id: number }).id): { hash: string; seq: number; removed: number[]; full: boolean; rows: T[] } {
  const hash = hash64(JSON.stringify(slimRows));
  const key = `${section}:${hash}`;
  let entry = sectionCache.get(key);
  if (!entry) {
    entry = { seq: ++sectionSeq, byId: new Map(slimRows.map((r) => [idOf(r), JSON.stringify(r)])) };
    sectionCache.set(key, entry);
    while (sectionCache.size > 128) { const k = sectionCache.keys().next().value as string; sectionCache.delete(k); }
  }
  const coolKey = `${sessionKey}:${section}`;
  if (!delta) { lastFullSectionAt.set(coolKey, now()); while (lastFullSectionAt.size > 8192) { const k = lastFullSectionAt.keys().next().value as string; lastFullSectionAt.delete(k); } return { hash, seq: entry.seq, removed: [], full: true, rows: slimRows }; } // Run51: first load ships slim tuples too (was full objects ~998B/company row); client decodes from bundled catalogs
  if (claimedHash === hash) return { hash, seq: entry.seq, removed: [], full: false, rows: [] };
  const base = claimedHash ? sectionCache.get(`${section}:${claimedHash}`) : undefined;
  if (!base) {
    const lastFull = lastFullSectionAt.get(coolKey) ?? 0;
    if (claimedHash && now() - lastFull < 30_000) return { hash: claimedHash, seq: entry.seq, removed: [], full: false, rows: [] };
    lastFullSectionAt.set(coolKey, now()); while (lastFullSectionAt.size > 8192) { const k = lastFullSectionAt.keys().next().value as string; lastFullSectionAt.delete(k); }
    return { hash, seq: entry.seq, removed: [], full: true, rows: slimRows };
  }
  const changed = slimRows.filter((r) => base.byId.get(idOf(r)) !== JSON.stringify(r));
  const removed = [...base.byId.keys()].filter((id) => !entry!.byId.has(id));
  return { hash, seq: entry.seq, removed, full: false, rows: changed };
}

export const Actions = {
  register: defineAction("register", {
    description: "Creates an account with a server-hashed password and a fresh citizen.",
    request: z.object({
      name: z.string().trim().min(3).max(24),
      password: z.string().min(6).max(72),
    }),
    response: authResponse,
    privileged: [Contracts.hashPassword, Contracts.newToken],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureWorld(db);
      const name = args.name.replace(/\s+/g, " ");
      // Run 30 (report 08): UjiSeed* is reserved for sandbox vote
      // seeds — never registerable, so a seed name can never be
      // squatted or impersonated.
      if (/^ujiseed/i.test(name)) throw new Error("Nama berawalan UjiSeed dicadangkan untuk warga seed probe dan tidak bisa didaftarkan.");
      const existing = await db.select().from(schema.accounts).where(eq(schema.accounts.name, name));
      if (existing.length > 0) throw new Error("Nama itu sudah dipakai — pilih nama lain.");
      const { hash } = await ctx.executePrivileged(Contracts.hashPassword, { password: args.password });
      const [account] = await db
        .insert(schema.accounts)
        .values({ name, passHash: hash })
        .returning();
      if (!account) throw new Error("Pendaftaran gagal.");
      const spawn = REGIONS[randInt(0, REGIONS.length - 1)]!;
      const [citizen] = await db
        .insert(schema.citizens)
        .values({
          accountId: account.id,
          name,
          gold: 85,
          energy: 100,
          nerve: 25,
          happy: 100,
          life: 100,
          barsUpdatedAt: now(),
          regionId: spawn.id,
          onlineAt: now(),
        })
        .returning();
      if (!citizen) throw new Error("Pendaftaran gagal.");
      await changeInventory(db, citizen.id, "roti", 3);
      await changeInventory(db, citizen.id, "senjata", 3);
      await changeInventory(db, citizen.id, "tiket", 3);
      const { token } = await ctx.executePrivileged(Contracts.newToken, {});
      await db.insert(schema.sessions).values({ token, accountId: account.id });
      await logEvent(db, "citizen", `${name} tiba di ${spawn.name} sebagai warga baru.`, citizen.id);
      ctx.invalidateQueries();
      return { token, citizen: { id: citizen.id, name } };
    },
  }),

  login: defineAction("login", {
    description: "Logs an existing account in and returns a session token.",
    request: z.object({
      name: z.string().trim().min(3).max(24),
      password: z.string().min(1).max(72),
    }),
    response: authResponse,
    privileged: [Contracts.verifyPassword, Contracts.newToken],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureWorld(db);
      const [account] = await db.select().from(schema.accounts).where(eq(schema.accounts.name, args.name));
      // Run 30: probe seed accounts are never loginable.
      if (account && account.passHash === "probe-seed-no-login") throw new Error("Nama atau kata sandi salah.");
      const verified = account
        ? await ctx.executePrivileged(Contracts.verifyPassword, { password: args.password, stored: account.passHash })
        : { ok: false };
      if (!account || !verified.ok) {
        throw new Error("Nama atau kata sandi salah.");
      }
      const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.accountId, account.id));
      if (!citizen) throw new Error("Tidak ada warga untuk akun ini.");
      const { token } = await ctx.executePrivileged(Contracts.newToken, {});
      await db.insert(schema.sessions).values({ token, accountId: account.id });
      await settleCitizen(db, citizen);
      ctx.invalidateQueries();
      return { token, citizen: { id: citizen.id, name: citizen.name } };
    },
  }),

  logout: defineAction("logout", {
    description: "Ends the current session.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.sessions).where(eq(schema.sessions.token, args.token));
      return done("Kamu sudah keluar.");
    },
  }),

  getWorld: defineAction("getWorld", {
    description:
      "Returns the full shared world snapshot: my citizen, the 38 daerah, countries, parties, players, companies, markets, Bursa and KNC books, wars, casino tables, elections and the live event feed.",
    request: tokenReq.extend({ catalogVersion: z.string().max(64).optional(), playersHash: z.string().max(64).optional(), companiesHash: z.string().max(64).optional(), listingsHash: z.string().max(64).optional(), educationHash: z.string().max(64).optional(), regionsHash: z.string().max(64).optional(), leaderboardHash: z.string().max(64).optional(), eventsHash: z.string().max(64).optional(), achievementsHash: z.string().max(64).optional(), sectionHashes: z.record(z.string().max(32), z.string().max(64)).optional() }),
    response: z.object({
      me: z.record(z.string(), z.unknown()),
      inventory: z.record(z.string(), z.number()),
      regions: z.array(z.unknown()),
      countries: z.array(z.record(z.string(), z.unknown())),
      parties: z.array(z.record(z.string(), z.unknown())),
      players: z.array(z.unknown()),
      playersHash: z.string(),
      playersSeq: z.number(),
      playersRemoved: z.array(z.number()),
      playersFull: z.boolean(),
      playersLegend: z.array(z.string()),
      companies: z.array(z.unknown()),
      companiesHash: z.string(),
      companiesSeq: z.number(),
      companiesRemoved: z.array(z.number()),
      companiesFull: z.boolean(),
      companiesOwners: z.array(z.number()).nullable().optional(),
      myCompanies: z.array(z.number()),
      employments: z.array(z.record(z.string(), z.unknown())),
      listings: z.array(z.unknown()),
      listingsHash: z.string(),
      listingsSeq: z.number(),
      listingsRemoved: z.array(z.number()),
      listingsFull: z.boolean(),
      listingsSellers: z.array(z.number()).nullable().optional(),
      bursaOrders: z.array(z.record(z.string(), z.unknown())),
      myBursaOrders: z.array(z.record(z.string(), z.unknown())),
      bursaEvent: z.record(z.string(), z.unknown()),
      weather: z.record(z.string(), z.unknown()),
      holdings: z.array(z.record(z.string(), z.unknown())),
      kncOrders: z.array(z.record(z.string(), z.unknown())),
      myKncOrders: z.array(z.record(z.string(), z.unknown())),
      kncLastPrice: z.number().nullable(),
      kncPriceHistory: z.array(z.number()),
      bounties: z.array(z.record(z.string(), z.unknown())),
      wars: z.array(z.record(z.string(), z.unknown())),
      tables: z.array(z.record(z.string(), z.unknown())),
      casinoHand: z
        .object({
          game: z.string(),
          bet: z.number(),
          wagered: z.number(),
          expiresAt: z.number().nullable(),
          hand: z.record(z.string(), z.unknown()),
        })
        .nullable(),
      adminPosts: z.array(z.record(z.string(), z.unknown())),
      election: z.record(z.string(), z.unknown()),
      missions: z.record(z.string(), z.unknown()),
      education: z.record(z.string(), z.unknown()),
      achievements: z.record(z.string(), z.unknown()),
      leaderboard: z.record(z.string(), z.unknown()),
      regionsHash: z.string(),
      regionsSeq: z.number(),
      regionsFull: z.boolean(),
      leaderboardHash: z.string(),
      eventsHash: z.string(),
      benefitPaidThisPoll: z.record(z.string(), z.number()),
      koran: z.record(z.string(), z.unknown()),
      racing: z.record(z.string(), z.unknown()),
      property: z.record(z.string(), z.unknown()),
      trading: z.record(z.string(), z.unknown()),
      partyWars: z.record(z.string(), z.unknown()),
      seats: z.array(z.record(z.string(), z.unknown())),
      events: z.array(z.record(z.string(), z.unknown())),
      treasuryGold: z.number(),
      serverNow: z.number(),
      snapshotSeq: z.number(),
      buildId: z.string(),
      depth: z.record(z.string(), z.number()),
      payloadBytes: z.record(z.string(), z.number()),
      sectionHashes: z.record(z.string(), z.string()),
      gatedMask: z.number(),
    }),
    async handler(ctx, args) {
      const snapshotSeq = nextSnapshotSeq();
      const { db, loaded } = await authRaw(ctx, args.token);
      const benefitPayoutsThisPoll = await settleAll(db);
      // Run62 (report 01 B1): pin ONE snapshot instant for every
      // day/weather-derived field below. Fresh now() per section let
      // a poll straddling midnight UTC mix two game days in one
      // snapshot (regions old-day, companies/me new-day), so the
      // forecast could appear to flip and flip back between polls.
      const snapshotNow = now();
      let me = loaded.row;
      const sessionKey = hash64(args.token); // Run56 r2: per-session delta cooldown (see lastFullRosterAt)
      let myLevel = loaded.level;
      // Jalur Pendidikan: a due enrollment graduates here, exactly once
      // (settleEducation deletes the row before granting), before the
      // mission/achievement reads below so Belajar progress, XP and any
      // Sarjana/Wisudawan unlock are already in this snapshot.
      await settleEducation(db, me.id);
      const missionState = await ensureMissions(db, me.id);
      // Pencapaian: snapshot thresholds (gold held, mission streak, founder /
      // minister seats, completionist count) are evaluated on every world
      // load. A reward credited here changes my balances, so reload the
      // citizen before building the snapshot.
      await evaluateAchievements(db, me.id);
      const reloadedMe = await loadCitizen(db, me.id);
      if (reloadedMe) {
        me = reloadedMe.row;
        myLevel = reloadedMe.level;
      }
      const [w] = await db.select().from(schema.world);
      const regionRows = await db.select().from(schema.regions).orderBy(asc(schema.regions.id));
      const countryRows = await db.select().from(schema.countries);
      const partyRows = await db.select().from(schema.parties);
      const citizenRows = await db.select().from(schema.citizens).orderBy(asc(schema.citizens.id));
      // Perjalanan Dalam Transit: who is airborne right now (due flights
      // already landed in settleAll above).
      const journeyRows = await db.select().from(schema.travelJourneys);
      const journeyByCitizen = new Map(journeyRows.map((j) => [j.citizenId, j]));
      const myJourney = journeyByCitizen.get(me.id) ?? null;
      // Presence is counted from real session activity: every authenticated
      // call (including this 2.5 s world poll) refreshes sessions.lastSeenAt,
      // so a citizen counts as online when any of their sessions was seen in
      // the last two minutes — a window wide enough for background-tab timer
      // throttling, narrow enough that closed clients drop off promptly.
      const sessionRows = await db.select().from(schema.sessions);
      const sessionSeenAt = new Map<number, number>();
      for (const s of sessionRows) {
        const t = s.lastSeenAt.getTime();
        if (t > (sessionSeenAt.get(s.accountId) ?? 0)) sessionSeenAt.set(s.accountId, t);
      }
      const isOnline = (c: (typeof citizenRows)[number]) =>
        now() - Math.max(c.onlineAt, sessionSeenAt.get(c.accountId) ?? 0) < ONLINE_WINDOW_MS;
      const companyRows = await db.select().from(schema.companies).orderBy(asc(schema.companies.id));
      const listingRows = await db.select().from(schema.marketListings).orderBy(asc(schema.marketListings.priceGold));
      const bursaRows = await db.select().from(schema.bursaOrders).where(gt(schema.bursaOrders.remaining, 0));
      const holdingRows = await db.select().from(schema.shareHoldings);
      const kncRows = await db.select().from(schema.kncOrders).where(gt(schema.kncOrders.remainingMilli, 0)).orderBy(asc(schema.kncOrders.id));
      const bountyRows = await db.select().from(schema.bounties).where(eq(schema.bounties.active, 1)).orderBy(desc(schema.bounties.amountMilli), asc(schema.bounties.id));
      const warRows = await db.select().from(schema.wars).orderBy(desc(schema.wars.id)).limit(20);
      const warStakeRows = await db.select().from(schema.warStakes);
      const tableRows = await db.select().from(schema.casinoTables).orderBy(asc(schema.casinoTables.id));
      // Lazy turn-clock resolution: a player who lets the clock run out is
      // auto-folded (QiuQiu) or auto-moved (Gaple) on the next world poll.
      const parsedTables: { id: number; state: TableState; createdAt: number; updatedAt: number }[] = [];
      for (const t of tableRows) {
        const rawState = JSON.parse(t.stateJson) as TableState;
        const rawCode = rawState.code;
        const state = normalizeTableState(rawState);
        const codeRepaired = state.code !== rawCode;
        const endsAt = state.phase === "play" ? (state.game === "qiuqiu" ? state.qq?.turnEndsAt ?? 0 : state.turnEndsAt ?? 0) : 0;
        let timeoutChanged = false;
        if (endsAt > 0 && Date.now() > endsAt) {
          const claimedState = JSON.parse(t.stateJson) as Record<string, unknown>;
          claimedState._claim = randInt(1, 2147483647);
          const claimed = await db
            .update(schema.casinoTables)
            .set({ stateJson: JSON.stringify(claimedState), updatedAt: now() })
            .where(and(eq(schema.casinoTables.id, t.id), eq(schema.casinoTables.stateJson, t.stateJson)))
            .returning({ id: schema.casinoTables.id });
          if (claimed.length > 0) timeoutChanged = await processTableTimeouts(db, state, t.id);
        }
        const changed = codeRepaired || timeoutChanged;
        if (changed) {
          await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, t.id));
        }
        parsedTables.push({ id: t.id, state, createdAt: t.createdAt.getTime(), updatedAt: t.updatedAt });
      }
      const eventRows = await db.select().from(schema.events).orderBy(desc(schema.events.id)).limit(30);
      const employmentRows = await db.select().from(schema.employees).where(eq(schema.employees.citizenId, me.id));
      // Run 32: wage-cap remaining is visible (60/company, 180 total).
      const myWageRows = await db.select().from(schema.staffLedger)
        .where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.day, gameDay(snapshotNow))));
      const wagePaidToday = myWageRows.reduce((t, r) => t + r.wagePaid, 0);
      const allEmployees = await db.select().from(schema.employees);
      const assignmentRows = await db.select().from(schema.adminAssignments);
      const seatRows = w ? await db.select().from(schema.parliamentSeats).where(eq(schema.parliamentSeats.cycle, w.cycle)) : [];
      const myVoteRows =
        w && w.ballot !== "closed"
          ? await db
              .select()
              .from(schema.votes)
              .where(and(eq(schema.votes.cycle, w.cycle), eq(schema.votes.ballot, w.ballot), eq(schema.votes.citizenId, me.id)))
          : [];
      // Current-ballot tallies for the viewer's country (turnout + per-choice
      // votes), counted server-side from the votes table — the Politics tab
      // never estimates these.
      const ballotVoteRows =
        w && w.ballot !== "closed"
          ? await db.select().from(schema.votes).where(and(eq(schema.votes.cycle, w.cycle), eq(schema.votes.ballot, w.ballot)))
          : [];
      const myCountryCitizenIds = new Set(citizenRows.filter((c) => me.countryId !== null && c.countryId === me.countryId).map((c) => c.id));
      const electionTallies = new Map<number, number>();
      for (const v of ballotVoteRows) {
        if (myCountryCitizenIds.has(v.citizenId)) electionTallies.set(v.choiceId, (electionTallies.get(v.choiceId) ?? 0) + 1);
      }
      const nameOf = (id: number | null) => citizenRows.find((c) => c.id === id)?.name ?? null;
      const partyName = (id: number | null) => partyRows.find((p) => p.id === id)?.name ?? null;
      const lastKnc = kncRows.length > 0 ? null : null;
      void lastKnc;
      // (Harga KNC terakhir: lihat blok kncLastPrice di bawah.)
      const kncTrade = eventRows.find((e) => e.kind === "knc-trade");
      let kncLastPrice: number | null = null;
      if (kncTrade) {
        // Harga transaksi KNC terakhir dibaca dari meta TERSTRUKTUR event
        // ({price} yang ditulis placeKncOrder saat fill) — tidak pernah
        // diparsing dari teks Kronik. Baris lama tanpa meta memakai pola
        // teks lama "@ N gold" sebagai cadangan.
        try {
          const meta = JSON.parse(kncTrade.metaJson || "{}") as { price?: unknown };
          if (typeof meta.price === "number" && meta.price > 0) kncLastPrice = meta.price;
        } catch {
          kncLastPrice = null;
        }
        if (kncLastPrice === null) {
          kncLastPrice = Number(kncTrade.text.match(/@ (\d+) gold/)?.[1] ?? NaN) || null;
        }
      }

      const myInventory = await getInventory(db, me.id);
      const myAssignment = assignmentRows.find((a) => a.citizenId === me.id);
      // My in-progress Player-vs-Com hand rides along in the snapshot: a
      // reload can never orphan it — the casino panel shows it with
      // Lanjutkan/Batalkan, and the hidden-card rules of handView apply
      // exactly as they do mid-session.
      const [myHandRow] = await db.select().from(schema.casinoHands).where(eq(schema.casinoHands.citizenId, me.id));
      let casinoHand: { game: string; bet: number; wagered: number; expiresAt: number | null; hand: Record<string, unknown> } | null = null;
      if (myHandRow) {
        const stored = JSON.parse(myHandRow.stateJson) as HandState & { wagered?: number };
        casinoHand = {
          game: myHandRow.game,
          bet: myHandRow.bet,
          wagered: stored.wagered ?? myHandRow.bet,
          expiresAt: myHandRow.createdAt > 0 ? myHandRow.createdAt + DAY : null,
          hand: handView(myHandRow.game, stored) as unknown as Record<string, unknown>,
        };
      }

      // ---------- Papan Peringkat (leaderboards) ----------
      // Computed entirely server-side from the database on every snapshot.
      // Only the ranking VALUE per category is public (Torn Hall-of-Fame
      // style); full balances of other citizens are never exposed — wealth
      // publishes the net-worth total, never its gold component, except in
      // the viewer's own "Posisi kamu" breakdown.
      // Run 27: fills are filtered in SQL (meta carries a price) so a
      // flood of non-fill bursa log events cannot evict honest fills
      // from the VWAP window.
      const lbBursaEvents = await db
        .select()
        .from(schema.events)
        .where(and(eq(schema.events.kind, "bursa"), sql`${schema.events.metaJson} LIKE '%"price"%'`, gt(schema.events.createdAt, new Date(now() - 7 * DAY))))
        .orderBy(desc(schema.events.id))
        .limit(20000); // Run 29: 7-day SQL bound — old flood cannot evict this week's honest fills
      // Last traded price per company, from the STRUCTURED meta written by
      // placeBursaOrder fills ({price, companyId}) — never parsed from text.
      // Companies whose shares never traded with a recorded price contribute
      // nothing to net worth (no invented prices).
      const bursaLastPrice = new Map<number, number>();
      const bursaLastFill = new Map<number, { qty: number; at: number }>();
      for (const e of lbBursaEvents) {
        try {
          const meta = JSON.parse(e.metaJson || "{}") as { price?: unknown; companyId?: unknown; qty?: unknown };
          if (typeof meta.price === "number" && meta.price > 0 && typeof meta.companyId === "number" && !bursaLastPrice.has(meta.companyId)) {
            bursaLastPrice.set(meta.companyId, meta.price);
            bursaLastFill.set(meta.companyId, { qty: typeof meta.qty === "number" ? meta.qty : 0, at: e.createdAt.getTime() });
          }
        } catch {
          /* legacy rows without meta carry no price */
        }
      }
      // Real recorded price history per company (structured meta only,
      // oldest-to-newest, last 20 fills) for the Bursa sparkline.
      const bursaPriceHistory = new Map<number, number[]>();
      for (const e of [...lbBursaEvents].reverse()) {
        try {
          const meta = JSON.parse(e.metaJson || "{}") as { price?: unknown; companyId?: unknown };
          if (typeof meta.price === "number" && meta.price > 0 && typeof meta.companyId === "number") {
            const arr = bursaPriceHistory.get(meta.companyId) ?? [];
            arr.push(meta.price);
            bursaPriceHistory.set(meta.companyId, arr.slice(-20));
          }
        } catch { /* legacy row: no recorded price */ }
      }
      const kncTradeRows = await db.select().from(schema.events).where(and(eq(schema.events.kind, "knc-trade"), sql`${schema.events.metaJson} LIKE '%"price"%'`, gt(schema.events.createdAt, new Date(now() - 7 * DAY)))).orderBy(desc(schema.events.id)).limit(20000);
      const kncPriceHistory: number[] = [];
      const kncFills: { price: number; qty: number; at: number; pair?: string; buyer?: number; seller?: number }[] = [];
      for (const e of [...kncTradeRows].reverse()) {
        try {
          const meta = JSON.parse(e.metaJson || "{}") as { price?: unknown; qtyMilli?: unknown; qty?: unknown; buyerId?: unknown; sellerId?: unknown };
          if (typeof meta.price === "number" && meta.price > 0) {
            kncPriceHistory.push(meta.price);
            const qtyMilli = typeof meta.qtyMilli === "number" && meta.qtyMilli > 0 ? meta.qtyMilli : typeof meta.qty === "number" && meta.qty > 0 ? meta.qty * 1000 : 0;
            if (qtyMilli > 0) kncFills.push({ price: meta.price, qty: qtyMilli, at: e.createdAt.getTime(), pair: typeof meta.buyerId === "number" && typeof meta.sellerId === "number" ? [meta.buyerId, meta.sellerId].sort((a, b) => a - b).join(":") : undefined, buyer: typeof meta.buyerId === "number" ? meta.buyerId : undefined, seller: typeof meta.sellerId === "number" ? meta.sellerId : undefined });
          }
        } catch { /* legacy row: no recorded price */ }
      }
      // Run 23: KNC valuation is the wash-resistant reference VWAP
      // (>= 100 KNC traded, outlier prints trimmed), never the last
      // print — 1 KNC @1.000.000 or @1 cannot revalue every holder.
      // kncLastPrice in the snapshot is this reference price (null =
      // pasar tipis, KNC belum dinilai).
      const lbKncPrice = trimmedVwap(kncFills, 100_000);
      const achievementRows = await db.select().from(schema.achievements);
      const racingProfileRows = await db.select().from(schema.racingProfiles);
      // Properti: Σ purchase price of purchased properties owned (the
      // Gubuk is not a row and counts 0) — a net-worth component like
      // company levels, read from the properties table.
      const propertyRowsLb = await db.select().from(schema.properties);
      const propertyValueByCitizen = new Map<number, number>();
      for (const p of propertyRowsLb) {
        propertyValueByCitizen.set(p.citizenId, (propertyValueByCitizen.get(p.citizenId) ?? 0) + p.purchasePrice);
      }
      const raceProfileByCitizen = new Map(racingProfileRows.map((p) => [p.citizenId, p]));
      const achCountByCitizen = new Map<number, number>();
      for (const a of achievementRows) achCountByCitizen.set(a.citizenId, (achCountByCitizen.get(a.citizenId) ?? 0) + 1);
      const achStatRows = await db.select().from(schema.achievementStats);
      const troopsByCitizen = new Map<number, number>();
      for (const s of achStatRows) {
        try {
          const parsed = JSON.parse(s.statsJson) as { troops?: unknown };
          if (typeof parsed.troops === "number") troopsByCitizen.set(s.citizenId, parsed.troops);
        } catch {
          /* malformed stats row: no troops recorded */
        }
      }
      type LbRow = { id: number; name: string; value: number; detail: string; tiebreak: number };
      const lbRank = (rows: LbRow[], mineId: number | null) => {
        const ranked = [...rows]
          .sort((a, b) => b.value - a.value || b.tiebreak - a.tiebreak || a.id - b.id)
          .map((r, i) => ({ rank: i + 1, id: r.id, name: r.name, value: r.value, detail: r.detail }));
        const mineRow = mineId === null ? undefined : ranked.find((r) => r.id === mineId);
        return {
          top: ranked.slice(0, 10),
          mine: mineRow ? { rank: mineRow.rank, name: mineRow.name, value: mineRow.value, detail: mineRow.detail } : null,
        };
      };
      // Share valuation for net worth (Run 21 anti-wash): qty-weighted
      // VWAP of recorded fills, and only once ≥10 shares have actually
      // traded — a 1-share wash at an absurd price cannot inflate a
      // 490-share holding on the wealth board.
      const bursaValuation = new Map<number, number>();
      {
        const fillsByCompany = new Map<number, { price: number; qty: number; at: number; pair?: string; buyer?: number; seller?: number }[]>();
        for (const e of lbBursaEvents) {
          try {
            const meta = JSON.parse(e.metaJson || "{}") as { price?: unknown; companyId?: unknown; qty?: unknown; buyerId?: unknown; sellerId?: unknown };
            if (typeof meta.price === "number" && meta.price > 0 && typeof meta.companyId === "number") {
              const qty = typeof meta.qty === "number" && meta.qty > 0 ? meta.qty : 1;
              const arr = fillsByCompany.get(meta.companyId) ?? [];
              arr.push({ price: meta.price, qty, at: e.createdAt.getTime(), pair: typeof meta.buyerId === "number" && typeof meta.sellerId === "number" ? [meta.buyerId, meta.sellerId].sort((a, b) => a - b).join(":") : undefined, buyer: typeof meta.buyerId === "number" ? meta.buyerId : undefined, seller: typeof meta.sellerId === "number" ? meta.sellerId : undefined });
              fillsByCompany.set(meta.companyId, arr);
            }
          } catch { /* legacy */ }
        }
        for (const [companyId, fills] of fillsByCompany) {
          const v = trimmedVwap(fills, 100);
          if (v !== null) bursaValuation.set(companyId, v);
        }
      }
      const activeTradeRows = (await db.select().from(schema.tradeOffers)).filter((t) => t.status === "pending" || t.status === "accepted-locked");
      const activeAuctionIdsLb = new Set((await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.status, "active"))).map((a) => a.id));
      const auctionBidRowsLb = (await db.select().from(schema.propertyBids)).filter((b) => activeAuctionIdsLb.has(b.auctionId));
      const unpaidLedgerLb = (await db.select().from(schema.payoutLedger).where(and(eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 1))));
      const allInventoryRows = await db.select().from(schema.inventory);
      const wealthParts = (c: (typeof citizenRows)[number]) => {
        let shares = 0;
        let unpricedShares = false;
        for (const h of holdingRows) {
          if (h.citizenId !== c.id || h.qty <= 0) continue;
          const p = bursaValuation.get(h.companyId);
          if (p) shares += h.qty * p;
          else unpricedShares = true;
        }
        let escrow = 0;
        for (const o of bursaRows) {
          if (o.citizenId !== c.id) continue;
          escrow += o.escrowGold;
          const p = bursaValuation.get(o.companyId);
          if (p) escrow += o.escrowShares * p; else if (o.escrowShares > 0) unpricedShares = true;
        }
        for (const o of kncRows) {
          if (o.citizenId !== c.id) continue;
          escrow += o.escrowGold;
          if (o.side === "ask" && lbKncPrice) escrow += Math.floor((o.remainingMilli * lbKncPrice) / 1000);
        }
        // Run 25 escrow valuation: bounty, war-chest, trade escrow,
        // market listings, chips (after 10% cash-out tax), inventory
        // at floor price, company stock+vault.
        for (const b of bountyRows) if (b.placerId === c.id && b.active === 1 && lbKncPrice) escrow += Math.floor((b.amountMilli * lbKncPrice) / 1000);
        for (const st of warStakeRows) if (st.citizenId === c.id && lbKncPrice) escrow += Math.floor((st.amountMilli * lbKncPrice) / 1000);
        for (const t of activeTradeRows) {
          const sideJson = t.initiatorId === c.id ? t.initiatorOfferJson : t.status === "accepted-locked" && t.counterpartyId === c.id ? t.counterpartyOfferJson : null;
          if (!sideJson) continue;
          try {
            const side = JSON.parse(sideJson) as { gold?: number; kncMilli?: number; shares?: { companyId: number; qty: number }[]; items?: { item: string; qty: number }[] };
            escrow += side.gold ?? 0;
            if (lbKncPrice) escrow += Math.floor(((side.kncMilli ?? 0) * lbKncPrice) / 1000);
            for (const sh of side.shares ?? []) { const p = bursaValuation.get(sh.companyId); if (p) escrow += sh.qty * p; else unpricedShares = true; }
            for (const it of side.items ?? []) escrow += it.qty * (FLOOR_PRICES[it.item] ?? 0);
          } catch { /* malformed legacy side */ }
        }
        for (const l of listingRows) if (l.sellerId === c.id) escrow += l.qty * (FLOOR_PRICES[l.item] ?? 0);
        // Run 28 wealth completeness: leading auction bid escrow and
        // unpaid payout-ledger gold are still the citizen's money.
        {
          const topByAuction = new Map<number, (typeof auctionBidRowsLb)[number]>();
          for (const b of auctionBidRowsLb) { const cur = topByAuction.get(b.auctionId); if (!cur || b.amount > cur.amount) topByAuction.set(b.auctionId, b); }
          for (const b of topByAuction.values()) if (b.citizenId === c.id) escrow += b.amount;
          for (const u of unpaidLedgerLb) if (u.citizenId === c.id && u.currency === "gold") escrow += u.amount;
        }
        let inventoryValue = 0;
        for (const r of allInventoryRows) if (r.citizenId === c.id && r.qty > 0 && !r.item.startsWith("_") && !r.item.startsWith("course_") && r.item !== "traderpass") inventoryValue += r.qty * (FLOOR_PRICES[r.item] ?? 0);
        const chipsValue = Math.floor(c.chips * 0.9);
        const knc = lbKncPrice ? Math.floor((c.kncMilli * lbKncPrice) / 1000) : 0;
        let companyValue = 0;
        for (const co of companyRows) if (co.ownerId === c.id) companyValue += co.level * 100 + co.vaultGold + co.stock * (FLOOR_PRICES[co.product] ?? 0);
        const propertyValue = propertyValueByCitizen.get(c.id) ?? 0;
        return { gold: c.gold, shares, knc, escrow, companyValue, propertyValue, inventoryValue, chipsValue, unpricedShares, total: c.gold + shares + knc + escrow + companyValue + propertyValue + inventoryValue + chipsValue };
      };
      const wealthRows: LbRow[] = citizenRows.map((c) => {
        const parts = wealthParts(c);
        return {
          id: c.id,
          name: c.name,
          value: parts.total,
          tiebreak: c.xp,
          detail:
            c.id === me.id
              ? `gold ${parts.gold} · saham ${parts.shares} · KNC ${parts.knc} · escrow ${parts.escrow} · perusahaan ${parts.companyValue} · properti ${parts.propertyValue} · inventaris ${parts.inventoryValue} · chip (setelah pajak 10%) ${parts.chipsValue}${parts.unpricedShares ? " · ada saham tanpa harga Bursa tercatat (dihitung 0)" : ""}`
              : "kekayaan bersih",
        };
      });
      const anyUnpricedShares = citizenRows.some((c) => wealthParts(c).unpricedShares);
      const partyWarWins = await partyWarWinsByParty(db);
      const leaderboard = {
        wealth: {
          ...lbRank(wealthRows, me.id),
          kncPriced: lbKncPrice !== null,
          unpricedShares: anyUnpricedShares,
        },
        level: lbRank(
          citizenRows.map((c) => ({ id: c.id, name: c.name, value: levelOf(c.xp), detail: `${c.xp} XP`, tiebreak: c.xp })),
          me.id,
        ),
        military: lbRank(
          citizenRows.map((c) => ({
            id: c.id,
            name: c.name,
            value: c.strength + c.defense + c.speed + c.dexterity,
            detail: `${troopsByCitizen.get(c.id) ?? 0} blok serangan dikerahkan`,
            tiebreak: c.xp,
          })),
          me.id,
        ),
        casino: lbRank(
          citizenRows.map((c) => ({ id: c.id, name: c.name, value: c.casinoWon, detail: "net ronde menang", tiebreak: c.xp })),
          me.id,
        ),
        achievements: {
          ...lbRank(
            citizenRows.map((c) => ({
              id: c.id,
              name: c.name,
              value: achCountByCitizen.get(c.id) ?? 0,
              detail: `dari ${ACHIEVEMENTS.length} pencapaian`,
              tiebreak: c.xp,
            })),
            me.id,
          ),
          total: ACHIEVEMENTS.length,
        },
        racing: lbRank(
          citizenRows.map((c) => {
            const p = raceProfileByCitizen.get(c.id);
            const pts = p?.racingPoints ?? 0;
            return {
              id: c.id,
              name: c.name,
              value: pts,
              detail: p && p.license === 1 ? `Kelas ${classOf(pts).tier} · skill ${(p.skillMilli / 1000).toLocaleString("id-ID")} · ${p.racesWon} kemenangan` : "belum punya Lisensi Balap",
              tiebreak: p?.skillMilli ?? 0,
            };
          }),
          me.id,
        ),
        countries: lbRank(
          countryRows
            .map((co) => {
              const citizens = citizenRows.filter((x) => x.countryId === co.id).length;
              return {
                id: co.id,
                name: co.name,
                value: citizens,
                detail: `kas ${co.treasuryGold} gold · presiden ${nameOf(co.presidentId) ?? "—"}`,
                tiebreak: co.treasuryGold,
              };
            })
            .filter((r) => r.value > 0),
          me.countryId,
        ),
        parties: lbRank(
          partyRows.map((p) => ({
            id: p.id,
            name: `${p.name} [${p.abbr}]`,
            value: p.respect,
            detail: `${citizenRows.filter((c) => c.partyId === p.id).length} anggota · ${partyWarWins.get(p.id) ?? 0} kemenangan Perang Partai`,
            tiebreak: partyWarWins.get(p.id) ?? 0,
          })),
          me.partyId,
        ),
      };
      // ---------- Peristiwa Bursa & Blok Manfaat ----------
      // Today's event (already drawn + logged by settleAll above), the
      // Indeks Bursa — the plain average of real last-traded prices over
      // listed companies that have actually traded, null while none has
      // (never an invented price) — and the viewer's benefit clocks.
      const todayBursa = await ensureBursaEvent(db);
      const benefitReserveByCompany = new Map<number, number>();
      for (const c of companyRows) if (c.ownerId === me.id && c.ipo === 1) benefitReserveByCompany.set(c.id, await benefitReserveFor(db, c.id));
      const benefitData = await benefitViewsFor(db, me.id);
      // Run 26: my dividend-eligible shares per listed company (lots
      // aged >= 3 days + uncovered remainder), mirroring settleDividends
      // so the panel estimate can never disagree with the payout.
      const myLots = await db.select().from(schema.shareLots).where(eq(schema.shareLots.citizenId, me.id));
      const myEligibleByCompany = new Map<number, number>();
      const mySharesTotalByCompany = new Map<number, number>();
      {
        const todayDiv = gameDay(snapshotNow);
        // Run 29: mirror settleDividends exactly — lots capped at
        // holding+ask+trade escrow, trade escrow counts, escrow-only
        // positions (no holding row) still estimate.
        const tradeEscByCompany = new Map<number, number>();
        for (const t of activeTradeRows) {
          const sideJson = t.initiatorId === me.id ? t.initiatorOfferJson : t.status === "accepted-locked" && t.counterpartyId === me.id ? t.counterpartyOfferJson : null;
          if (!sideJson) continue;
          try {
            const side = JSON.parse(sideJson) as { shares?: { companyId: number; qty: number }[] };
            for (const sh of side.shares ?? []) tradeEscByCompany.set(sh.companyId, (tradeEscByCompany.get(sh.companyId) ?? 0) + sh.qty);
          } catch { /* legacy */ }
        }
        const ownedByCompany = new Map<number, number>();
        for (const h of holdingRows) if (h.citizenId === me.id) ownedByCompany.set(h.companyId, (ownedByCompany.get(h.companyId) ?? 0) + h.qty);
        for (const o of bursaRows) if (o.citizenId === me.id && o.side === "ask" && o.remaining > 0) ownedByCompany.set(o.companyId, (ownedByCompany.get(o.companyId) ?? 0) + o.escrowShares);
        for (const [cid2, q] of tradeEscByCompany) ownedByCompany.set(cid2, (ownedByCompany.get(cid2) ?? 0) + q);
        for (const [cid2, q] of ownedByCompany) mySharesTotalByCompany.set(cid2, q);
        const lotQtyByCompany = new Map<number, number>();
        const lotsByCompany = new Map<number, typeof myLots>();
        for (const lot of myLots) lotsByCompany.set(lot.companyId, [...(lotsByCompany.get(lot.companyId) ?? []), lot]);
        for (const [cid2, mine] of lotsByCompany) {
          let budget = ownedByCompany.get(cid2) ?? 0;
          for (const lot of [...mine].sort((a, b) => a.acquiredDay - b.acquiredDay || a.id - b.id)) {
            const counted = Math.min(lot.qty, Math.max(0, budget));
            budget -= counted;
            lotQtyByCompany.set(cid2, (lotQtyByCompany.get(cid2) ?? 0) + counted);
            if (lot.acquiredDay > 0 && todayDiv - lot.acquiredDay < 3) continue;
            myEligibleByCompany.set(cid2, (myEligibleByCompany.get(cid2) ?? 0) + counted);
          }
        }
        for (const [cid2, owned] of ownedByCompany) {
          const uncovered = owned - (lotQtyByCompany.get(cid2) ?? 0);
          if (uncovered <= 0) continue;
          const h = holdingRows.find((x) => x.citizenId === me.id && x.companyId === cid2);
          if (h && h.acquiredDay > 0 && todayDiv - h.acquiredDay < 3) continue;
          myEligibleByCompany.set(cid2, (myEligibleByCompany.get(cid2) ?? 0) + uncovered);
        }
      }
      const bookByCompany = new Map<number, { bestBid: number | null; bestAsk: number | null; bidDepth: number; askDepth: number }>();
      for (const o of bursaRows) {
        if (o.remaining <= 0 || o.citizenId === me.id) continue;
        const b = bookByCompany.get(o.companyId) ?? { bestBid: null, bestAsk: null, bidDepth: 0, askDepth: 0 };
        if (o.side === "bid") { b.bidDepth += o.remaining; b.bestBid = b.bestBid === null ? o.price : Math.max(b.bestBid, o.price); }
        else { b.askDepth += o.remaining; b.bestAsk = b.bestAsk === null ? o.price : Math.min(b.bestAsk, o.price); }
        bookByCompany.set(o.companyId, b);
      }
      // Indeks Bursa = wash-resistant trimmed VWAP of real fills
      // (last 500 recorded, >= 50 shares): a 1-share wash print at an
      // absurd price is trimmed out and cannot move the index.
      const indexFills: { price: number; qty: number; at: number; pair?: string; buyer?: number; seller?: number }[] = [];
      const tradedCompanyIds = new Set<number>();
      for (const e of lbBursaEvents) {
        try {
          const meta = JSON.parse(e.metaJson || "{}") as { price?: unknown; companyId?: unknown; qty?: unknown; buyerId?: unknown; sellerId?: unknown };
          if (typeof meta.price === "number" && meta.price > 0 && typeof meta.companyId === "number") {
            const qty = typeof meta.qty === "number" && meta.qty > 0 ? meta.qty : 1;
            indexFills.push({ price: meta.price, qty, at: e.createdAt.getTime(), pair: typeof meta.buyerId === "number" && typeof meta.sellerId === "number" ? [meta.buyerId, meta.sellerId].sort((a, b) => a - b).join(":") : undefined, buyer: typeof meta.buyerId === "number" ? meta.buyerId : undefined, seller: typeof meta.sellerId === "number" ? meta.sellerId : undefined });
            tradedCompanyIds.add(meta.companyId);
          }
        } catch { /* legacy */ }
      }
      const companyPrices = [...bursaValuation.values()].sort((a, b) => a - b);
      const bursaIndex = companyPrices.length === 0 ? null
        : companyPrices.length % 2 === 1 ? companyPrices[Math.floor(companyPrices.length / 2)]!
        : Math.round(((companyPrices[companyPrices.length / 2 - 1]! + companyPrices[companyPrices.length / 2]!) / 2) * 100) / 100;
      void indexFills;
      kncLastPrice = lbKncPrice;
      void tradedCompanyIds;
      // Run46 tuple v2: private owner/holder fields ride in `me`,
      // never in the public companies tuple (identical for every
      // viewer, hash-cacheable). companyPrivate[id] =
      // [stock, vaultGold, benefitReserve, poolCarry, prodCarry,
      // inputs, employeeRoster]; holderPrivate[id] =
      // [myEligibleShares, benefitTuple|null].
      const companyPrivate: Record<string, unknown[]> = {};
      const holderPrivate: Record<string, unknown[]> = {};
      for (const c of companyRows) {
        const mine = c.ownerId === me.id;
        const employed = employmentRows.some((e) => e.companyId === c.id);
        if (mine || employed) {
          let inputs: Record<string, number> = {};
          try { inputs = JSON.parse(c.inputsJson) as Record<string, number>; } catch { inputs = {}; }
          companyPrivate[String(c.id)] = [
            mine ? c.stock : null,
            mine ? c.vaultGold : null,
            mine && c.ipo === 1 ? (benefitReserveByCompany.get(c.id) ?? 0) : null,
            mine ? (c.poolCarry ?? 0) : null,
            Math.round((c.prodCarry ?? 0) * 100) / 100,
            inputs,
            mine ? allEmployees.filter((e) => e.companyId === c.id).map((e) => ({ citizenId: e.citizenId, name: nameOf(e.citizenId), wagePerBlock: e.wagePerBlock, prevWage: e.prevWage, wageChangedAt: e.wageChangedAt, pendingWage: e.pendingWage, pendingWageAt: e.pendingWageAt })) : [],
          ];
        }
        if (c.ipo === 1) {
          const b = benefitData.perCompany.get(c.id) ?? null;
          const holder = (mySharesTotalByCompany.get(c.id) ?? 0) > 0;
          if (mine || holder) holderPrivate[String(c.id)] = [
            myEligibleByCompany.get(c.id) ?? 0,
            b && (mine || holder) ? [b.ownerExcluded ? 1 : 0, b.freeShares, b.blocks, b.daysHeld, b.nextPayoutGold, b.payoutAt, b.dueGold] : null,
          ];
        }
      }
      // Run46 regions tuples computed every poll (hash binds the
      // tuple set even on a full-object first load, so the next
      // delta poll diffs against a known base, never cooldown-echo).
      const regionTuples = regionRows.map((r, idx) => {
        const fw = regionWeatherView(gameDay(snapshotNow), r.id);
        const WCODE: Record<string, number> = { cerah: 0, berawan: 1, hujan: 2, badai: 3 };
        const te = !myJourney && r.id !== me.regionId ? travelEstimate(me.regionId, r.id, fw.key) : null;
        return [idx, (r.countryId ?? 0) + 4096 * (WCODE[fw.key] ?? 1) + 32768 * (WCODE[fw.tomorrowKey] ?? 1),
          r.rebellionPoints, r.shieldUntil,
          densityBuckets(citizenRows, journeyByCitizen, regionRows.map((x) => x.id)).get(r.id) ?? 0,
          te?.distanceKm ?? 0, te?.durationMinutes ?? 0];
      });
      const snapshot = {
        me: {
          ...publicCitizen(me, myLevel),
          // Explained-state inputs for the client: the server stays the
          // authority — these only let buttons show WHY they are done today
          // instead of failing through a notice after the click.
          supplyClaimedToday: me.supplyDay === dayKey(),
          wagePaidToday,
          wageCapToday: 180,
          cityJobDoneToday: me.cityJobDay >= Math.floor(snapshotNow / DAY),
          adminShiftReadyAt: Math.max(me.adminLastShiftAt, myAssignment?.lastShiftAt ?? 0) > 0 ? Math.max(me.adminLastShiftAt, myAssignment?.lastShiftAt ?? 0) + 3600_000 : 0,
          // Next UTC-midnight reset (07:00 WIB) for every daily counter.
          nextDailyResetAt: (Math.floor(snapshotNow / DAY) + 1) * DAY,
          groundReadyAt: me.lastArrivalAt > 0 ? me.lastArrivalAt + 10 * 60_000 : 0,
          // Perjalanan Dalam Transit: my active flight, or null grounded.
          travel: myJourney ? journeyView(myJourney) : null,
          traderPassUntil: myInventory["traderpass"] ?? 0,
          taxCarryMilli: myInventory["_taxcarry"] ?? 0,
          // Run41 (report 01 B4): my share totals are PRIVATE — they
          // ride in `me`, never in the broadcast companies rows, so a
          // shared companies hash/cache can never leak another
          // viewer's position. Client merges into company rows.
          myShares: Object.fromEntries([...mySharesTotalByCompany.entries()].filter(([, q]) => q > 0)),
          companyPrivate,
          holderPrivate,
        },
        inventory: Object.fromEntries(Object.entries(myInventory).filter(([k]) => !k.startsWith("_") && k !== "traderpass" && !k.startsWith("course_"))),
        regions: regionTuples as unknown[],
        countries: countryRows.map((c) => ({
          id: c.id,
          name: c.name,
          color: c.color,
          founderId: c.founderId,
          founderName: args.catalogVersion === BUILD_ID ? null : nameOf(c.founderId),
          presidentId: c.presidentId,
          presidentName: args.catalogVersion === BUILD_ID ? null : nameOf(c.presidentId),
          capitalRegionId: c.capitalRegionId,
          treasuryGold: c.treasuryGold,
          regions: regionRows.filter((r) => r.countryId === c.id).map((r) => r.id),
          citizens: citizenRows.filter((x) => x.countryId === c.id).length,
          ministers: args.catalogVersion === BUILD_ID
            ? { economy: null, foreign: null, interior: null, defense: null }
            : {
                economy: nameOf(c.ministerEconomyId),
                foreign: nameOf(c.ministerForeignId),
                interior: nameOf(c.ministerInteriorId),
                defense: nameOf(c.ministerDefenseId),
              },
          ministerIds: {
            economy: c.ministerEconomyId,
            foreign: c.ministerForeignId,
            interior: c.ministerInteriorId,
            defense: c.ministerDefenseId,
          },
          policy: c.policyUntil > now() ? c.policy : "",
          policyUntil: c.policyUntil,
          mobilisationUntil: c.mobilisationUntil,
          holidayUntil: c.holidayUntil,
        })),
        parties: [...partyRows].sort((a, b) => Number(b.id === me.partyId) - Number(a.id === me.partyId) || citizenRows.filter((c) => c.partyId === b.id).length - citizenRows.filter((c) => c.partyId === a.id).length || a.id - b.id).slice(0, 100).map((p) => ({
          id: p.id,
          name: p.name,
          abbr: p.abbr,
          leaderId: p.leaderId,
          leaderName: args.catalogVersion === BUILD_ID ? null : nameOf(p.leaderId),
          countryId: p.countryId,
          respect: p.respect,
          members: citizenRows.filter((c) => c.partyId === p.id).length,
        })),
        // Run 26 L2: sort only by DISPLAYED region — a redacted
        // (airborne/reveal) citizen never jumps into the same-daerah
        // group, so array position cannot leak their true region.
        // Run36 payload: players leave the 2.5s poll as full objects.
        // Delta polls carry compact tuples
        // [id,name,level,regionId,countryId,partyId,online,traveling,
        // jailed,hospital,jailedUntil,hospitalUntil,totalStats]
        // (~90B vs ~284B/warga) and, when the client's playersHash
        // matches, an empty array (changed-only; client keeps its
        // roster, tombstones arrive as a changed hash). Own gold /
        // destination ride in `me`, never duplicated per-player.
        ...(() => {
          const full = [...citizenRows].sort((a, b) => {
          const visibleSame = (c: typeof a) => c.regionId === me.regionId && !((journeyByCitizen.has(c.id) && now() - journeyByCitizen.get(c.id)!.startedAt > journeyByCitizen.get(c.id)!.flagDelayMs) || c.arrivalRevealAt > now());
          // Run 28: daily-rotating tiebreak — high-id citizens are not
          // permanently evicted from the 200 slice.
          const rot = (id: number) => { let h = (id * 2654435761 + gameDay(snapshotNow) * 40503) >>> 0; h ^= h >> 13; return h >>> 0; };
          return Number(b.id === me.id) - Number(a.id === me.id) || Number(visibleSame(b)) - Number(visibleSame(a)) || rot(a.id) - rot(b.id);
        }).slice(0, 200).map((c) => ({
          id: c.id,
          name: c.name,
          level: levelOf(c.xp),
          // Saldo gold itu pribadi: hanya pemiliknya yang menerima angka
          // ini dalam snapshot; warga lain null (dan tidak dirender).
          gold: c.id === me.id ? c.gold : null,
          // Run 23 travel privacy, server-side: an airborne citizen's
          // daerah is redacted for everyone else (bucket only — the
          // payload itself carries no origin/destination to ambush
          // from; the client cannot un-hide what was never sent).
          regionId: c.id !== me.id && ((journeyByCitizen.has(c.id) && now() - journeyByCitizen.get(c.id)!.startedAt > journeyByCitizen.get(c.id)!.flagDelayMs) || c.arrivalRevealAt > now()) ? "" : c.regionId,
          // Run 32 payload: delta blanks derivable names (client
          // restores from regions/parties cache).
          regionName: args.catalogVersion === BUILD_ID ? "" : c.id !== me.id && ((journeyByCitizen.has(c.id) && now() - journeyByCitizen.get(c.id)!.startedAt > journeyByCitizen.get(c.id)!.flagDelayMs) || c.arrivalRevealAt > now()) ? "Dalam perjalanan" : regionRows.find((r) => r.id === c.regionId)?.name ?? c.regionId,
          countryId: c.countryId,
          partyId: c.partyId,
          partyName: args.catalogVersion === BUILD_ID ? null : partyName(c.partyId),
          online: isOnline(c),
          // Perjalanan Dalam Transit: destination name while airborne
          // (regionId stays at the origin until landing), else null.
          // Others see only that you are airborne — never the destination
          // (no arrival ambush). You see your own destination.
          traveling: c.id === me.id ? journeyByCitizen.has(c.id) : (journeyByCitizen.get(c.id) ? now() - journeyByCitizen.get(c.id)!.startedAt > journeyByCitizen.get(c.id)!.flagDelayMs : c.arrivalRevealAt > now()),
          travelingTo: c.id === me.id && journeyByCitizen.has(c.id) ? regionName(journeyByCitizen.get(c.id)!.toRegion) : null,
          jailed: c.jailedUntil > now(),
          hospital: c.hospitalUntil > now(),
          jailedUntil: c.jailedUntil > now() ? c.jailedUntil : 0,
          hospitalUntil: c.hospitalUntil > now() ? c.hospitalUntil : 0,
          totalStats: c.strength + c.defense + c.speed + c.dexterity,
        }));
          const tuples = full.map((pl) => [pl.id, pl.name, pl.level, pl.regionId, pl.countryId, pl.partyId, pl.online ? 1 : 0, pl.traveling ? 1 : 0, pl.jailed ? 1 : 0, pl.hospital ? 1 : 0, pl.jailedUntil, pl.hospitalUntil, pl.totalStats]);
          const playersHash = hash64(JSON.stringify(tuples));
          const delta = args.catalogVersion === BUILD_ID;
          let entry = rosterCache.get(playersHash);
          if (!entry) {
            entry = { seq: ++rosterSeq, byId: new Map(tuples.map((t) => [t[0] as number, JSON.stringify(t)])) };
            rosterCache.set(playersHash, entry);
            while (rosterCache.size > 64) { const k = rosterCache.keys().next().value as string; rosterCache.delete(k); }
          }
          const base = delta && args.playersHash ? rosterCache.get(args.playersHash) : undefined;
          if (!delta) { lastFullRosterAt.set(sessionKey, now()); return { playersHash, playersSeq: entry.seq, playersRemoved: [] as number[], playersFull: true, playersLegend: [...PLAYERS_TUPLE_LEGEND], players: tuples }; }
          // Run38: legend is a build constant — delta polls send [].
          if (args.playersHash === playersHash) return { playersHash, playersSeq: entry.seq, playersRemoved: [] as number[], playersFull: false, playersLegend: [] as string[], players: [] as unknown[] };
          if (!base) {
            const lastFull = lastFullRosterAt.get(sessionKey) ?? 0;
            if (args.playersHash && now() - lastFull < 30_000) {
              // Spoof-loop cooldown: echo the claimed hash, empty
              // delta, roster unchanged client-side until cooldown ends.
              return { playersHash: args.playersHash, playersSeq: entry.seq, playersRemoved: [] as number[], playersFull: false, playersLegend: [] as string[], players: [] as unknown[] };
            }
            lastFullRosterAt.set(sessionKey, now());
            return { playersHash, playersSeq: entry.seq, playersRemoved: [] as number[], playersFull: true, playersLegend: [...PLAYERS_TUPLE_LEGEND], players: tuples };
          }
          const changed = tuples.filter((t) => base.byId.get(t[0] as number) !== JSON.stringify(t));
          const removed = [...base.byId.keys()].filter((id) => !entry!.byId.has(id));
          return { playersHash, playersSeq: entry.seq, playersRemoved: removed, playersFull: false, playersLegend: [] as string[], players: changed };
        })(),
        ...(() => { const fullCompanies = (() => {
          const sorted = [...companyRows].sort((a, b) => Number(b.ownerId === me.id) - Number(a.ownerId === me.id) || Number(employmentRows.some((e) => e.companyId === b.id)) - Number(employmentRows.some((e) => e.companyId === a.id)) || Number(b.ipo) - Number(a.ipo) || Number(b.regionId === me.regionId) - Number(a.regionId === me.regionId) || a.id - b.id);
          const picked = new Map<number, (typeof sorted)[number]>();
          for (const c of sorted) if (c.ownerId === me.id || c.ipo === 1 || employmentRows.some((e) => e.companyId === c.id)) picked.set(c.id, c);
          for (const c of sorted) { if (picked.size >= 100) break; picked.set(c.id, c); }
          return sorted.filter((c) => picked.has(c.id)).slice(0, Math.max(100, picked.size));
        })().map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          product: c.product,
          productName: args.catalogVersion === BUILD_ID ? "" : ITEMS[c.product]?.name ?? c.product,
          regionId: c.regionId,
          regionName: args.catalogVersion === BUILD_ID ? "" : regionRows.find((r) => r.id === c.regionId)?.name ?? c.regionId,
          weather: (() => { const w = regionWeatherView(gameDay(snapshotNow), c.regionId); return args.catalogVersion === BUILD_ID ? { label: "", productionPct: w.productionPct } : { label: w.label, productionPct: w.productionPct }; })(),
          level: c.level,
          exp: c.exp,
          stock: c.ownerId === me.id ? c.stock : null,
          vaultGold: c.ownerId === me.id ? c.vaultGold : null,
          benefitReserve: c.ownerId === me.id && c.ipo === 1 ? (benefitReserveByCompany.get(c.id) ?? 0) : null,
          profitPool: c.ipo === 1 ? c.profitPool : null,
          dividendPerShare: c.ipo === 1 && c.sharesTotal > 0 ? Math.round(((c.profitPool + (c.dividendCarry ?? 0)) / c.sharesTotal) * 100) / 100 : null,
          ipo: c.ipo === 1,
          sharesTotal: c.sharesTotal,
          // Run 27: a dust print (<5 shares) is not displayed as the
          // last price; qty/age below still disclose the real fill.
          lastPrice: (() => { const lp = bursaLastPrice.get(c.id) ?? null; const v = bursaValuation.get(c.id); if (lp === null || (bursaLastFill.get(c.id)?.qty ?? 0) < 5) return null; if (v && (lp > v * 10 || lp < v / 10)) return null; return lp; })(),
          lastPriceQty: bursaLastFill.get(c.id)?.qty ?? null,
          lastPriceAt: bursaLastFill.get(c.id)?.at ?? null,
          priceHistory: args.catalogVersion === BUILD_ID ? [] : (bursaPriceHistory.get(c.id) ?? []).slice(-10),
          benefit: c.ipo === 1 ? (benefitData.perCompany.get(c.id) ?? null) : null,
          ownerId: c.ownerId,
          ownerName: args.catalogVersion === BUILD_ID ? null : nameOf(c.ownerId),
          employees: allEmployees.filter((e) => e.companyId === c.id).length,
          employeeRoster: c.ownerId === me.id
            ? allEmployees.filter((e) => e.companyId === c.id).map((e) => ({ citizenId: e.citizenId, name: nameOf(e.citizenId), wagePerBlock: e.wagePerBlock, prevWage: e.prevWage, wageChangedAt: e.wageChangedAt, pendingWage: e.pendingWage, pendingWageAt: e.pendingWageAt }))
            : [],
          dividendPoolTotal: c.ipo === 1 ? c.profitPool + (c.dividendCarry ?? 0) : null,
          inputs: c.ownerId === me.id || employmentRows.some((e) => e.companyId === c.id) ? (() => { try { return JSON.parse(c.inputsJson) as Record<string, number>; } catch { return {}; } })() : {},
          prodCarry: c.ownerId === me.id || employmentRows.some((e) => e.companyId === c.id) ? Math.round((c.prodCarry ?? 0) * 100) / 100 : null,
          myEligibleShares: c.ipo === 1 ? (myEligibleByCompany.get(c.id) ?? 0) : null,
          mySharesTotal: mySharesTotalByCompany.get(c.id) ?? 0,
          myDividendEstimate: c.ipo === 1 ? Math.floor(((c.profitPool + (c.dividendCarry ?? 0)) * (myEligibleByCompany.get(c.id) ?? 0)) / (c.sharesTotal > 0 ? c.sharesTotal : 1000)) : null,
          bestBid: bookByCompany.get(c.id)?.bestBid ?? null,
          bestAsk: bookByCompany.get(c.id)?.bestAsk ?? null,
          bidDepth: bookByCompany.get(c.id)?.bidDepth ?? 0,
          askDepth: bookByCompany.get(c.id)?.askDepth ?? 0,
          recipeInputs: args.catalogVersion === BUILD_ID ? {} : RECIPES[c.product]?.inputs ?? {},
          floorPrice: FLOOR_PRICES[c.product] ?? 1,
          poolSharePct: c.ipo === 1 ? Math.round(poolShareForEvent(todayBursa.def, c.kind) * 100) : 0,
          poolCarry: c.ownerId === me.id ? (c.poolCarry ?? 0) : null,
          unitsPerBlock: RECIPES[c.product]?.unitsPerBlock ?? 2,
          upgradeNext: {
            level: c.level + 1,
            goldCost: 15 * (c.level + 1),
            besiBurn: Math.round(18 * Math.pow(c.level, 1.5)),
            expNeeded: Math.round((c.kind === "tambang" ? 200 : 275) * Math.pow(c.level, 1.5)),
          },
        })).map((c) => c);
          // Run38 company delta slim + Run39 changed-only: canonical
          // slim row (derivable names/history/recipes blanked, null/
          // empty stripped) is what gets hashed and delta-sent;
          // client restores defaults/names from cache.
          // Run46 companies tuple v2 (positional, public-identical):
          // [id, ownerId, packed, exp, dividendPoolTotal, lastPrice,
          // lastPriceQty, bestBid, bestAsk, "name", packed2?]
          // packed = regionIdx + 64*kindIdx + 512*level
          //   + 16384*productIdx + 524288*ipo + 1048576*poolShareCode
          //   + 4194304*sharesTotal
          // packed2 = employees + 64*bidDepth + 4096*askDepth
          // (Run47: each saturates at 63, UI shows 63+; omitted when all zero = explicit
          // zero by schema, anti-ghost). Private owner/holder fields
          // ride in me.companyPrivate / me.holderPrivate. Weather
          // derives client-side from the region tuple's weather code.
          const KIND_ORDER = ["tambang", "pabrik", "ringan", "berat"];
          const PRODUCT_ORDER = Object.keys(ITEMS);
          const regionIdxOf = new Map(regionRows.map((r, i) => [r.id, i]));
          const poolCode = (pct: number) => pct === 15 ? 1 : pct === 30 ? 2 : pct === 50 ? 3 : 0;
          const slimCompanies = fullCompanies.map((v) => {
            const packed = (regionIdxOf.get(v.regionId) ?? 0)
              + 64 * Math.max(0, KIND_ORDER.indexOf(v.kind))
              + 512 * v.level
              + 16384 * Math.max(0, PRODUCT_ORDER.indexOf(v.product))
              + 524288 * (v.ipo ? 1 : 0)
              + 1048576 * poolCode(v.poolSharePct)
              // Run47 sharesCode: 0->0, 1->1000 (standard IPO),
              // else sharesTotal+1 — saves 3 digits on every IPO row.
              + 4194304 * (v.sharesTotal === 0 ? 0 : v.sharesTotal === 1000 ? 1 : v.sharesTotal + 1);
            const sat15 = (n: number) => Math.min(15, Math.max(0, n));
            const packed2 = Math.min(31, Math.max(0, v.employees)) + 32 * sat15(v.bidDepth) + 512 * sat15(v.askDepth);
            // Run47 namePoll: tuple name capped at 14 UTF-8 bytes
            // (codepoint-safe, … marker); full name rides the
            // first-load object row and client cache merge.
            const namePoll = (() => { const enc = new TextEncoder().encode(v.name); if (enc.length <= 10) return v.name; let cut = 10; while (cut > 0 && (enc[cut]! & 0xc0) === 0x80) cut--; return new TextDecoder().decode(enc.slice(0, cut)) + "…"; })();
            const row: unknown[] = [v.id, v.ownerId, packed, Math.min(99999, v.exp), v.dividendPoolTotal ?? 0,
              v.lastPrice ?? 0, v.lastPriceQty ?? 0, v.bestBid ?? 0, v.bestAsk ?? 0, namePoll];
            if (packed2 > 0) row.push(packed2);
            return row;
          });
          const cd = sectionDelta("companies", slimCompanies, fullCompanies as unknown[], args.catalogVersion === BUILD_ID, args.companiesHash, sessionKey, (r) => Array.isArray(r) ? Number(r[0]) : (r as { id: number }).id);
          const cEnc = cd.full && cd.rows.length > 0 && Array.isArray(cd.rows[0]) ? encodeSparseFull(cd.rows as unknown[][]) : null;
          return { companies: cEnc ? cEnc.rows : cd.rows, companiesOwners: cEnc ? cEnc.owners : undefined, companiesHash: cd.hash, companiesSeq: cd.seq, companiesRemoved: cd.removed, companiesFull: cd.full };
        })(),
        myCompanies: companyRows.filter((c) => c.ownerId === me.id).map((c) => c.id),
        employments: employmentRows.map((e) => ({ companyId: e.companyId, wagePerBlock: e.wagePerBlock, prevWage: e.prevWage, wageChangedAt: e.wageChangedAt, pendingWage: e.pendingWage, pendingWageAt: e.pendingWageAt, wagePaidToday: myWageRows.find((r) => r.companyId === e.companyId)?.wagePaid ?? 0, wageCapCompany: 60 })),
        // Run38 book cap: cheapest 100 first (a matchable best price is
        // never hidden behind my own rows), my listings always appended;
        // totals ride in `depth`. Names resolve via players on delta.
        ...(() => { const fullListings = (() => { const sorted = [...listingRows].sort((a, b) => a.priceGold - b.priceGold || a.id - b.id); const picked = new Map(sorted.slice(0, 100).map((l) => [l.id, l])); for (const l of sorted) if (l.sellerId === me.id) picked.set(l.id, l); return [...picked.values()]; })().map((l) => ({
          id: l.id,
          sellerId: l.sellerId,
          sellerName: args.catalogVersion === BUILD_ID ? null : nameOf(l.sellerId),
          item: l.item,
          itemName: args.catalogVersion === BUILD_ID ? "" : ITEMS[l.item]?.name ?? l.item,
          qty: l.qty,
          priceGold: l.priceGold,
          expiresAt: l.createdAt.getTime() + 7 * DAY,
          mine: l.sellerId === me.id,
        }));
          // Run47 listings tuple v1: [id, sellerId, itemCode, qty,
          // priceGold, expiresAtSec] — itemCode = ITEMS key index,
          // seller/item names derive client-side (players/catalog).
          // Tuple on first load too; delta/tombstone as companies.
          const ITEM_ORDER = Object.keys(ITEMS);
          const slimListings = fullListings.map((l) => [l.id, l.sellerId, Math.max(0, ITEM_ORDER.indexOf(l.item)), l.qty, l.priceGold, Math.floor(l.expiresAt / 1000)]);
          const ld = sectionDelta("listings", slimListings, slimListings, args.catalogVersion === BUILD_ID, args.listingsHash, sessionKey, (r) => Number(r[0]));
          const lEnc = ld.full && ld.rows.length > 0 ? encodeSparseFull(ld.rows as unknown[][]) : null;
          return { listings: lEnc ? lEnc.rows : ld.rows, listingsSellers: lEnc ? lEnc.owners : undefined, listingsHash: ld.hash, listingsSeq: ld.seq, listingsRemoved: ld.removed, listingsFull: ld.full };
        })(),
        // Run38: best-of-book first — cheapest 50 asks + highest 50
        // bids globally, my orders always included (myBursaOrders too).
        bursaOrders: (() => { const asks = bursaRows.filter((o) => o.side === "ask").sort((a, b) => a.price - b.price || a.id - b.id).slice(0, 50); const bids = bursaRows.filter((o) => o.side === "bid").sort((a, b) => b.price - a.price || a.id - b.id).slice(0, 50); const picked = new Map([...asks, ...bids].map((o) => [o.id, o])); for (const o of bursaRows) if (o.citizenId === me.id) picked.set(o.id, o); return [...picked.values()].sort((a, b) => a.companyId - b.companyId || (a.side === b.side ? (a.side === "ask" ? a.price - b.price : b.price - a.price) : a.side === "ask" ? -1 : 1) || a.id - b.id); })().map((o) => ({
          id: o.id,
          companyId: o.companyId,
          side: o.side,
          price: o.price,
          remaining: o.remaining,
          citizenId: o.citizenId,
          citizenName: args.catalogVersion === BUILD_ID ? null : nameOf(o.citizenId),
          mine: o.citizenId === me.id,
        })),
        myBursaOrders: bursaRows.filter((o) => o.citizenId === me.id).map((o) => ({ id: o.id, companyId: o.companyId, side: o.side, price: o.price, remaining: o.remaining, expiresAt: o.createdAt.getTime() + 7 * DAY })),
        weather: (() => { const wv = weatherView(me.regionId, regionRows.find((r) => r.id === me.regionId)?.name ?? me.regionId, snapshotNow); return args.catalogVersion === BUILD_ID ? { ...wv, table: [], msLeft: 0 } : wv; })(),
        bursaEvent: {
          ...bursaEventView(todayBursa),
          ...(args.catalogVersion === BUILD_ID ? { msLeft: 0 } : {}),
          index: bursaIndex,
          indexCount: companyPrices.length, // Run 27: priced companies only, not ever-traded
          listedCount: companyRows.filter((c) => c.ipo === 1).length,
          myBenefit: {
            totalBlocks: benefitData.summary.totalBlocks,
            soonestPayoutAt: benefitData.summary.soonestPayoutAt,
            soonestGold: benefitData.summary.soonestGold,
          },
        },
        holdings: holdingRows
          .filter((h) => h.qty > 0)
          .sort((a, b) => Number(b.citizenId === me.id) - Number(a.citizenId === me.id) || b.qty - a.qty)
          .slice(0, 200)
          .map((h) => ({ citizenId: h.citizenId, citizenName: args.catalogVersion === BUILD_ID ? null : nameOf(h.citizenId), companyId: h.companyId, qty: h.qty, mine: h.citizenId === me.id })),
        kncOrders: (() => { const asks = kncRows.filter((o) => o.side === "ask").sort((a, b) => a.price - b.price || a.id - b.id).slice(0, 50); const bids = kncRows.filter((o) => o.side === "bid").sort((a, b) => b.price - a.price || a.id - b.id).slice(0, 50); const picked = new Map([...asks, ...bids].map((o) => [o.id, o])); for (const o of kncRows) if (o.citizenId === me.id) picked.set(o.id, o); return [...picked.values()].sort((a, b) => (a.side === b.side ? (a.side === "ask" ? a.price - b.price : b.price - a.price) : a.side === "ask" ? -1 : 1) || a.id - b.id); })().map((o) => ({
          id: o.id,
          side: o.side,
          price: o.price,
          remainingKnc: o.remainingMilli / 1000,
          citizenId: o.citizenId,
          citizenName: args.catalogVersion === BUILD_ID ? null : nameOf(o.citizenId),
          mine: o.citizenId === me.id,
        })),
        myKncOrders: kncRows.filter((o) => o.citizenId === me.id).map((o) => ({ id: o.id, side: o.side, price: o.price, remainingKnc: o.remainingMilli / 1000, expiresAt: o.createdAt.getTime() + 7 * DAY })),
        kncLastPrice,
        kncPriceHistory: lbKncPrice === null ? [] : kncPriceHistory.filter((pr) => pr >= lbKncPrice / 4 && pr <= lbKncPrice * 4).slice(-20),
        bounties: [...bountyRows].sort((a, b) => Number(b.placerId === me.id || b.targetId === me.id) - Number(a.placerId === me.id || a.targetId === me.id) || b.amountMilli - a.amountMilli || a.id - b.id).slice(0, 100).map((b) => ({
          id: b.id,
          // Placer identity is never exposed — anonymity is server-side.
          targetId: b.targetId,
          targetName: nameOf(b.targetId),
          amountKnc: b.amountMilli / 1000,
          mine: b.placerId === me.id,
          expiresAt: b.expiresAt,
        })),
        wars: warRows.map((x) => ({
          id: x.id,
          kind: x.kind,
          regionId: x.regionId,
          regionName: regionRows.find((r) => r.id === x.regionId)?.name ?? x.regionId,
          weather: (() => { const w = regionWeatherView(gameDay(snapshotNow), x.regionId); return { label: w.label, warPct: w.warPct }; })(),
          attackerName: x.attackerName,
          defenderName: x.defenderName,
          attackerCountryId: x.attackerCountryId,
          attackerDamage: Math.round(x.attackerDamage),
          defenderDamage: Math.round(x.defenderDamage),
          endsAt: x.endsAt,
          status: x.status,
          stakeAttackerKnc: warStakeRows.filter((s) => s.warId === x.id && s.side === "attacker").reduce((t, s) => t + s.amountMilli, 0) / 1000,
          stakeDefenderKnc: warStakeRows.filter((s) => s.warId === x.id && s.side === "defender").reduce((t, s) => t + s.amountMilli, 0) / 1000,
          myStakeKnc: warStakeRows.filter((s) => s.warId === x.id && s.citizenId === me.id).reduce((t, s) => t + s.amountMilli, 0) / 1000,
        })),
        tables: [...parsedTables].sort((a, b) => Number(b.state.seats.some((x) => x.citizenId === me.id)) - Number(a.state.seats.some((x) => x.citizenId === me.id)) || Number(b.state.phase === "lobby") - Number(a.state.phase === "lobby") || b.id - a.id).slice(0, 50).map(({ id, state, createdAt, updatedAt }) => {
          const turnCitizenId =
            state.game === "qiuqiu"
              ? state.qq
                ? state.seats[state.qq.turnIdx]?.citizenId ?? null
                : null
              : state.seats[state.turn ?? 0]?.citizenId ?? null;
          const dealerCitizenId =
            state.game === "qiuqiu" && state.qq ? state.seats[state.qq.dealerIdx]?.citizenId ?? null : null;
          const myTiles = state.qq ? state.hands?.[String(me.id)] ?? [] : [];
          const myPairing = state.qq?.pairings[String(me.id)] ?? null;
          return {
            id,
            game: state.game,
            phase: state.phase,
            createdAt,
            lobbyExpiresAt: state.phase === "lobby" ? updatedAt + LOBBY_TTL_MS : 0,
            code: state.code,
            tier: state.tier,
            tierLabel: tableTierLabel(state),
            variant: state.variant,
            clockSec: state.clockSec,
            stakePerPip: state.stakePerPip ?? 0,
            ticketPrice: state.ticketPrice ?? 0,
            jackpot: state.jackpot,
            seats: state.seats.map((s) => ({
              citizenId: s.citizenId,
              name: s.name,
              chips: citizenRows.find((c) => c.id === s.citizenId)?.chips ?? 0,
              folded: state.qq?.bets[String(s.citizenId)]?.folded ?? false,
              contribution: state.qq?.bets[String(s.citizenId)]?.total ?? 0,
              tileCount:
                state.phase === "play"
                  ? state.game === "gaple"
                    ? state.hands?.[String(s.citizenId)]?.length ?? 0
                    : state.hands?.[String(s.citizenId)]?.length ?? 0
                  : 0,
              isDealer: dealerCitizenId === s.citizenId,
              isTurn: state.phase === "play" && turnCitizenId === s.citizenId,
            })),
            pot: state.pot,
            ante: state.ante,
            lastResult: state.lastResult ?? null,
            seated: state.seats.some((s) => s.citizenId === me.id),
            isHost: state.hostId === me.id,
            history: state.history.slice(args.catalogVersion === BUILD_ID ? -3 : -8),
            emotes: state.emotes.slice(args.catalogVersion === BUILD_ID ? -3 : -6),
            qq:
              state.game === "qiuqiu"
                ? {
                    stage: state.qq?.stage ?? null,
                    currentBet: state.qq?.currentBet ?? 0,
                    myTiles,
                    myBet: state.qq?.bets[String(me.id)] ?? null,
                    turnCitizenId,
                    turnEndsAt: state.qq?.turnEndsAt ?? 0,
                    dealerCitizenId,
                    myPairing,
                    myPairingOptions:
                      myTiles.length === 4
                        ? qiuPairings(myTiles).map((p, idx) => ({
                            idx,
                            pairs: p,
                            hi: Math.max(pairValue(p[0]!), pairValue(p[1]!)),
                            lo: Math.min(pairValue(p[0]!), pairValue(p[1]!)),
                          }))
                        : [],
                    myEval: myTiles.length === 4 ? qiuEvaluate(myTiles, myPairing ?? undefined).name : null,
                    hasTicket: state.tickets.includes(me.id),
                    showdown: state.lastHands
                      ? { hands: state.lastHands, evals: state.lastEvals ?? {} }
                      : null,
                  }
                : null,
            gaple: state.game === "gaple" && state.phase === "play" ? gapleView(state, me.id) : null,
            gapleMeta:
              state.game === "gaple"
                ? {
                    teamPoints: state.gaple?.teamPoints ?? [0, 0],
                    deal: state.gaple?.deal ?? 1,
                    lastDealResult: state.gaple?.lastDealResult ?? null,
                  }
                : null,
            hands: null,
          };
        }),
        casinoHand,
        adminPosts: ADMIN_POSTS.map((p) => ({
          key: p.key,
          title: args.catalogVersion === BUILD_ID ? "" : p.title,
          pay: p.pay,
          slots: p.slots,
          taken: assignmentRows.filter((a) => a.postKey === p.key).length,
          holders: assignmentRows.filter((a) => a.postKey === p.key).map((a) => nameOf(a.citizenId)),
          mine: me.adminPost === p.key,
        })),
        election: w
          ? {
              cycle: w.cycle,
              ballot: w.ballot,
              ballotEndsAt: w.ballotEndsAt,
              nextBallotAt: w.nextBallotAt,
              myChoiceId: myVoteRows[0]?.choiceId ?? null,
              tallies: [...electionTallies.entries()].map(([choiceId, votes]) => ({ choiceId, votes })),
              votesCast: [...electionTallies.values()].reduce((a, b) => a + b, 0),
              eligibleVoters: citizenRows.filter((c) => me.countryId !== null && c.countryId === me.countryId && levelOf(c.xp) >= 5).length,
            }
          : { cycle: 1, ballot: "closed", ballotEndsAt: 0, nextBallotAt: 0, myChoiceId: null, tallies: [], votesCast: 0, eligibleVoters: 0 },
        missions: (() => { const mv = missionsView(missionState); return args.catalogVersion === BUILD_ID ? { ...mv, list: mv.list.map((m) => ({ ...m, desc: "" })) } : mv; })(),
        // Run38 education delta: catalog stays client-side; per track
        // only [completed, [[stateCode, endsAt, graduatedAt], ...]] in
        // catalog order (key/name/perk/prereq restored from cache).
        education: await (async () => { const ev = await educationView(db, me.id, myInventory); const code = (s: string) => s === "lulus" ? 0 : s === "belajar" ? 1 : s === "terkunci" ? 2 : 3; const deltaView = { ...ev, graduations: [] as typeof ev.graduations, tracks: ev.tracks.map((t) => ({ key: t.key, completed: t.completed, courses: t.courses.map((c) => [code(c.state), c.endsAt, c.graduatedAt]) })) }; const hash = hash64(JSON.stringify(deltaView)); if (args.catalogVersion !== BUILD_ID) return { ...ev, hash }; if (args.educationHash === hash) return { unchanged: true }; return { ...deltaView, hash }; })(),
        achievements: await (async () => { const av = await achievementsView(db, me.id); if (args.catalogVersion !== BUILD_ID) return { ...av, hash: hash64(BUILD_ID + JSON.stringify(av.list.map((a) => [a.id, a.progress, a.earned ? 1 : 0, a.earnedAt, a.rarityPct, a.rarityTier]))), unchanged: false }; const slim = av.list.filter((a) => a.earned || a.progress > 0).map((a) => ({ id: a.id, progress: a.progress, earned: a.earned, earnedAt: a.earnedAt, rarityPct: a.rarityPct, rarityTier: a.rarityTier })); const hash = hash64(BUILD_ID + JSON.stringify(av.list.map((a) => [a.id, a.progress, a.earned ? 1 : 0, a.earnedAt, a.rarityPct, a.rarityTier]))); if (args.achievementsHash === hash) return { unchanged: true }; return { total: av.total, earnedCount: av.earnedCount, categories: [] as string[], list: slim, hash, unchanged: false }; })(),
        // Run38 leaderboard delta: full top-10 as [id, value, detail?]
        // tuples (name resolved client-side via players/countries/
        // parties; constant details omitted and rebuilt client-side).
        // The old delta silently cut top-10 to top-5 while the panel
        // promised "Sepuluh besar" — restored.
        leaderboard: args.catalogVersion === BUILD_ID ? Object.fromEntries(Object.entries(leaderboard).map(([k, v]) => {
          const board = v as { top: { id: number; name: string; value: number; detail: string }[]; mine: { rank: number; name: string; value: number; detail: string } | null };
          const constantDetail = k === "casino" ? "net ronde menang" : k === "wealth" ? "kekayaan bersih" : null;
          // Run39: derivable details travel as bare numbers or not
          // at all (client rebuilds the exact strings): achievements
          // total is on the board, racing no-license is constant,
          // military/level details are one integer + fixed suffix.
          const encodeDetail = (detail: string): string | number | undefined => {
            if (detail === constantDetail) return undefined;
            if (k === "achievements") return undefined;
            if (k === "racing" && detail === "belum punya Lisensi Balap") return undefined;
            if (k === "military") { const n = parseInt(detail, 10); return n > 0 ? n : undefined; }
            if (k === "level") return parseInt(detail, 10);
            return detail;
          };
          const tuple = (e: { id: number; value: number; detail: string }) => { const d = encodeDetail(e.detail); return d === undefined ? [e.id, e.value] : [e.id, e.value, d]; };
          return [k, { ...(v as Record<string, unknown>), top: board.top.map(tuple), mine: board.mine ? (() => { const d = encodeDetail(board.mine.detail); return d === undefined ? [board.mine.rank, board.mine.value] : [board.mine.rank, board.mine.value, d]; })() : null }];
        })) : leaderboard,
        koran: await (async () => { const kv = await koranView(db, me.id, snapshotNow); return args.catalogVersion === BUILD_ID ? { ...kv, categories: [] } : kv; })(),
        racing: await (async () => { const rv = await racingView(db, me.id, snapshotNow); return args.catalogVersion === BUILD_ID ? { ...rv, serverNow: 0, catalog: [], tracks: rv.tracks.map((t) => ({ ...t, name: "", regionName: "", weather: { key: t.weather.key, crashAddPp: t.weather.crashAddPp } })), upgradeSlots: [] } : rv; })(),
        property: await (async () => { const pv = await propertyView(db, me.id, snapshotNow); return args.catalogVersion === BUILD_ID ? { ...pv, serverNow: 0, catalog: [] } : pv; })(),
        trading: await (async () => { const tv = await tradingView(db, me.id, snapshotNow); return args.catalogVersion === BUILD_ID ? { ...tv, serverNow: 0 } : tv; })(),
        partyWars: await (async () => { const pv = await partyWarsView(db, me); return args.catalogVersion === BUILD_ID ? { ...pv, rules: null } : pv; })(),
        seats: seatRows.map((s) => ({ countryId: s.countryId, partyId: s.partyId, partyName: partyName(s.partyId), seats: s.seats })),
        events: (args.catalogVersion === BUILD_ID ? eventRows.slice(0, 10) : eventRows).map((e) => args.catalogVersion === BUILD_ID
          ? { id: e.id, kind: e.kind, text: displayEventText(e.text), at: e.createdAt.getTime(), ...(e.kind === "election" ? { meta: (() => { try { return JSON.parse(e.metaJson || "{}") as Record<string, unknown>; } catch { return {}; } })() } : {}) }
          : { id: e.id, kind: e.kind, text: displayEventText(e.text), at: e.createdAt.toISOString(), meta: e.kind === "election" ? (() => { try { return JSON.parse(e.metaJson || "{}") as Record<string, unknown>; } catch { return {}; } })() : {} }),
        // Run42 (report 05 B1): settle runs before the snapshot, so
        // without this the payment that just landed was invisible —
        // the preview showed only the remainder. Own payouts this
        // poll, per company; nextPayoutGold stays the labelled
        // remaining preview.
        benefitPaidThisPoll: Object.fromEntries(benefitPayoutsThisPoll.filter((x) => x.citizenId === me.id).map((x) => [String(x.companyId), x.gold])),
        treasuryGold: w?.treasuryGold ?? 0,
        serverNow: snapshotNow,
        snapshotSeq,
        buildId: BUILD_ID,
        // Run38 book depth totals: snapshot caps are declared, never
        // blind truncation — the panel prints shown/total.
        depth: {
          listings: listingRows.length,
          bursaAsk: bursaRows.filter((o) => o.side === "ask").length,
          bursaBid: bursaRows.filter((o) => o.side === "bid").length,
          kncAsk: kncRows.filter((o) => o.side === "ask").length,
          kncBid: kncRows.filter((o) => o.side === "bid").length,
          companies: companyRows.length,
          holdings: holdingRows.filter((h) => h.qty > 0).length,
          citizens: citizenRows.length,
        },
      };
      // Run41 (report 01 C2): regions + leaderboard changed-only.
      // Idle polls previously rebroadcast 1.527B regions + 1.118B
      // leaderboard every 2.5s; a matching hash now returns [] / {}
      // and the client merges from cache (founding flip changes the
      // hash, so gold/white still updates next poll).
      // Run42: hashes bind BUILD_ID (a stale-schema client can never
      // hash-match into an empty section) and events join the
      // changed-only gate (idle feed was ~1.474B/poll).
      // Run46 regions row-delta: same hash-cache contract as
      // companies (changed rows only + 30s resync cooldown), keyed
      // by region idx — one founding/weather flip ships 1 tuple
      // (~25B) instead of all 38 (~1.551B churn).
      const rd = sectionDelta("regions", regionTuples as unknown[], snapshot.regions as unknown[], args.catalogVersion === BUILD_ID, args.regionsHash, sessionKey, (r) => Array.isArray(r) ? Number(r[0]) : 0);
      const regionsHash = rd.hash;
      const leaderboardHash = hash64(BUILD_ID + JSON.stringify(snapshot.leaderboard));
      const eventsHash = hash64(BUILD_ID + JSON.stringify(snapshot.events));
      // Run47 idle-section hash gate: unchanged section ships as
      // [] / {} (2B) + name in gatedSections; client merges cache.
      // Hash is over the exact section content, so a gated section
      // is byte-identical to the client's copy — never stale. Any
      // now-derived field inside a section simply misses the gate.
      const GATE_SECTIONS = ["countries", "parties", "employments", "bursaOrders", "myBursaOrders", "bursaEvent", "weather", "holdings", "kncOrders", "myKncOrders", "kncPriceHistory", "bounties", "wars", "tables", "adminPosts", "election", "missions", "koran", "racing", "property", "trading", "partyWars", "seats", "depth", "inventory", "myCompanies", "me"] as const;
      const sectionHashes: Record<string, string> = {};
      let gatedMask = 0;
      const gated: Record<string, unknown> = { ...snapshot };
      if (args.catalogVersion === BUILD_ID) {
        GATE_SECTIONS.forEach((k, i) => {
          const h = hash64(BUILD_ID + k + ":" + me.id + ":" + JSON.stringify(snapshot[k]));
          if (args.sectionHashes?.[k] === h) {
            gated[k] = Array.isArray(snapshot[k]) ? [] : {};
            gatedMask |= 1 << i;
          } else sectionHashes[k] = h; // gated: client keeps its hash
        });
      } else {
        for (const k of GATE_SECTIONS) sectionHashes[k] = hash64(BUILD_ID + k + ":" + me.id + ":" + JSON.stringify(snapshot[k]));
      }
      const gatedSnapshot = {
        ...gated,
        regions: rd.rows,
        regionsSeq: rd.seq,
        regionsFull: rd.full,
        leaderboard: args.catalogVersion === BUILD_ID && args.leaderboardHash === leaderboardHash ? {} : snapshot.leaderboard,
        events: args.catalogVersion === BUILD_ID && args.eventsHash === eventsHash ? [] : snapshot.events,
        regionsHash,
        leaderboardHash,
        eventsHash,
        sectionHashes,
        gatedMask,
      } as typeof snapshot & { regionsSeq: number; regionsFull: boolean; regionsHash: string; leaderboardHash: string; eventsHash: string; sectionHashes: Record<string, string>; gatedMask: number };
      // Run38 payloadBytes calibrated: UTF-8 bytes (not UTF-16 units),
      // keys+punctuation included, and __total includes payloadBytes
      // itself (fixpoint: its own digits are counted). The Run37
      // 712B unexplained gap was keys/meta/self undercount.
      const utf8 = (s: string) => new TextEncoder().encode(s).length;
      const payloadBytes: Record<string, number> = {};
      let payloadTotal = 2; // outer braces
      for (const [k, v] of Object.entries(gatedSnapshot)) { const n = utf8(JSON.stringify(v) ?? "null"); payloadBytes[k] = n; payloadTotal += utf8(JSON.stringify(k)) + 1 + n + 1; }
      payloadBytes.__total = 0;
      for (let i = 0; i < 4; i++) {
        const selfBytes = utf8(JSON.stringify(payloadBytes));
        const total = payloadTotal + utf8(JSON.stringify("payloadBytes")) + 1 + selfBytes;
        if (payloadBytes.__total === total) break;
        payloadBytes.__total = total;
      }
      return { ...gatedSnapshot, payloadBytes: args.catalogVersion === BUILD_ID ? {} : payloadBytes };
    },
  }),

  worldStats: defineAction("worldStats", {
    description:
      "Public landing-page counts from the live server snapshot (no login): registered citizens, citizens online now, founded countries, daerah claimed, companies and open PvP tables. Counts only — no names or balances.",
    request: z.object({}),
    response: z.object({
      citizens: z.number(),
      online: z.number(),
      countries: z.number(),
      regionsFounded: z.number(),
      regionsTotal: z.number(),
      foundedRegionIds: z.array(z.string()),
      companies: z.number(),
      tablesOpen: z.number(),
      buildId: z.string(),
      asOf: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      // Run 27: anonymous counts settle at most once a minute —
      // no settle-all amplification from unauthenticated polling.
      if (now() - lastWorldStatsSettleAt > 60_000) { lastWorldStatsSettleAt = now(); await settleAll(db); }
      const citizenRows = await db.select().from(schema.citizens);
      const sessionRows = await db.select().from(schema.sessions);
      const seenAt = new Map<number, number>();
      for (const s of sessionRows) {
        const t = s.lastSeenAt.getTime();
        if (t > (seenAt.get(s.accountId) ?? 0)) seenAt.set(s.accountId, t);
      }
      const regionRows = await db.select().from(schema.regions);
      const countryRows = await db.select().from(schema.countries);
      const companyRows = await db.select().from(schema.companies);
      const tableRows = await db.select().from(schema.casinoTables);
      return {
        citizens: citizenRows.length,
        // Small-world privacy: below 5 citizens the online count is
        // individual data — suppressed to 0.
        online: citizenRows.length < 5 ? 0 : citizenRows.filter((c) => now() - Math.max(c.onlineAt, seenAt.get(c.accountId) ?? 0) < ONLINE_WINDOW_MS).length,
        countries: countryRows.length,
        regionsFounded: regionRows.filter((r) => r.countryId !== null).length,
        regionsTotal: regionRows.length,
        foundedRegionIds: regionRows.filter((r) => r.countryId !== null).map((r) => r.id),
        companies: companyRows.length,
        tablesOpen: tableRows.length,
        buildId: BUILD_ID,
        asOf: now(),
      };
    },
  }),

  // ---------------- personal ----------------
  trainGym: defineAction("trainGym", {
    description: "Trains one battle stat at the gym for 10 Energy; Happy boosts the gain.",
    request: tokenReq.extend({ stat: z.enum(["strength", "defense", "speed", "dexterity"]) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Latihan gym");
      const landedGym = await loadCitizen(db, me.id);
      if (landedGym) me = landedGym.row;
      // Kebijakan Latihan (Menteri Ekonomi): biaya Energi gym −10%.
      let gymCost = 10;
      if (me.countryId) {
        const [myCountry] = await db.select().from(schema.countries).where(eq(schema.countries.id, me.countryId));
        if (myCountry && myCountry.policy === "latihan" && myCountry.policyUntil > now()) gymCost = 9;
      }
      if (me.energy < gymCost) throw new Error(`Energi kurang — latihan butuh ${gymCost} Energi.`);
      const inv = await getInventory(db, me.id);
      const courseBonus = 1 + educationBonuses(inv).gymPct / 100; // Jalur Olahraga: +1/+1/+2%
      const current = me[args.stat];
      if (current >= STAT_CAP) throw new Error(`Stat itu sudah di batas maksimum ${STAT_CAP} — latih stat lain.`);
      // Happy matters at every stat level (flat base + %), and training
      // no longer burns Happy.
      const gain = Math.min(STAT_CAP - current, Math.max(1, Math.round((6 * (1 - current / STAT_CAP) + 2) * (0.5 + me.happy / 100) * courseBonus))); // diminishing returns (Run 24)
      const next = {
        ...me,
        energy: me.energy - gymCost,
        [args.stat]: current + gain,
      } as Citizen;
      await saveCitizen(db, next);
      const xp = await addXp(db, next, 2);
      void xp;
      await bumpMission(db, me.id, "train", 1);
      const achN = unlockNotice(await bumpAchievement(db, me.id, { gym: 1 }));
      ctx.invalidateQueries();
      return done(`Melatih ${args.stat}: +${gain} (sekarang ${current + gain}, batas ${STAT_CAP}). Happy tinggi membuat hasil latihan lebih besar.${achN}`);
    },
  }),

  commitCrime: defineAction("commitCrime", {
    description: "Commits one of the 7 nerve crimes; failure risks jail or hospital, validated server-side.",
    request: tokenReq.extend({ crime: z.string().min(1).max(20) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Kejahatan");
      const landedCrime = await loadCitizen(db, me.id);
      if (landedCrime) me = landedCrime.row;
      const crime = CRIMES.find((c) => c.key === args.crime);
      if (!crime) throw new Error("Kejahatan tidak dikenal.");
      if (me.nerve < crime.nerve) throw new Error(`Nerve tidak cukup — ${crime.name} butuh ${crime.nerve} Nerve.`);
      const inv = await getInventory(db, me.id);
      const psychBonus = educationBonuses(inv).crimePp / 100; // Jalur Psikologi: +2/+3/+10 pp, 97% cap below unchanged
      const chance = Math.min(0.97, crime.baseChance + Math.min(0.1, me.crimeXp / 2000) + psychBonus);
      const roll = randFloat();
      const spent = { ...me, nerve: me.nerve - crime.nerve };
      // Misi Harian counts the attempt, like the static build: the nerve is
      // spent whether the crime succeeds, busts, or fizzles.
      // Run 27 K1: mission/achievement count SUCCESSES only, weighted
      // by nerve tier via the success branch below — failure farming
      // and 30x search attempts no longer outrun bootleg.
      // Pencapaian counts the attempt too (Nekat / Raja Jalanan) — but the
      // bump runs inside each outcome branch, AFTER that branch's citizen
      // save, so an auto-awarded reward can never be overwritten by a stale
      // row write.
      if (roll < chance) {
        const pay = randInt(crime.payMin, crime.payMax);
        // Run 26 M1: XP/crimeXp scale with nerve — search (2 nerve)
        // no longer dominates XP-per-nerve over high-tier crimes.
        const crimeXpGain = crime.nerve;
        // Run 27 K1 XP table: no tier strictly dominates XP/nerve
        // (search 0.46, bootleg 0.36 EV; gold EV still rises by tier).
        const crimeXpTable: Record<string, number> = { search: 1, shoplift: 2, pickpocket: 3, graffiti: 1, skimming: 4, burglary: 6, bootleg: 8 }; // Run 28: EV XP/nerve ~0.42-0.50 every tier, no dominant tier
        await saveCitizen(db, spent); // Run 29: nerve spent before pay lands (crash cannot keep both)
        const gained = await addXp(db, spent, crimeXpTable[crime.key] ?? 1, { goldDelta: pay, crimeXpDelta: crimeXpGain }); // Run42: pay/crimeXp were burned by addXp fresh-row reload
        await saveCitizen(db, { ...gained.row, gold: gained.row.gold, crimeXp: gained.row.crimeXp });
        await bumpMission(db, me.id, "crime", Math.ceil(crime.nerve / 2)); // Run 28 nerve-weighted
        await logEvent(db, "crime", `${me.name} berhasil melakukan ${crime.name} dan mengantongi ${pay} gold.`, me.id);
        const achN = unlockNotice(await bumpAchievement(db, me.id, { crime: Math.ceil(crime.nerve / 2) }));
        ctx.invalidateQueries();
        return done(`${crime.name} berhasil — +${pay} gold, +${crimeXpGain} XP Kejahatan.${achN}`);
      }
      const failRoll = randFloat();
      if (failRoll < 0.6) {
        const jailMs = crime.jailMin * 60000;
        await saveCitizen(db, { ...spent, jailedUntil: now() + jailMs, jailExtUsed: 0, crimeXp: Math.max(0, spent.crimeXp - crime.nerve) });
        await logEvent(db, "crime", `${me.name} tertangkap saat melakukan ${crime.name} dan dipenjara ${crime.jailMin} menit.`, me.id);
        const achN = "";
        ctx.invalidateQueries();
        return done(`${crime.name} gagal — tertangkap. Penjara ${crime.jailMin} menit, XP Kejahatan hangus.${achN}`);
      }
      if (failRoll < 0.8) {
        const hospMs = 30 * 60000;
        await saveCitizen(db, { ...spent, hospitalUntil: now() + hospMs, life: Math.max(1, Math.floor(spent.life / 2)), crimeXp: Math.max(0, spent.crimeXp - Math.ceil(crime.nerve / 2)) });
        await logEvent(db, "crime", `${me.name} terluka saat kabur dari ${crime.name} dan dirawat 30 menit.`, me.id);
        const achN = "";
        ctx.invalidateQueries();
        return done(`${crime.name} gagal — kamu lolos, tapi terluka. Rumah sakit 30 menit.${achN}`);
      }
      await saveCitizen(db, { ...spent, crimeXp: Math.max(0, spent.crimeXp - Math.ceil(crime.nerve / 2)) });
      const achN = "";
      ctx.invalidateQueries();
      return done(`${crime.name} meleset — tidak dapat apa-apa, hanya Nerve yang terbuang.${achN}`);
    },
  }),

  attackPlayer: defineAction("attackPlayer", {
    description: "Attacks another citizen for 25 Energy; outcome (leave/mug/hospitalise) is chosen up front and resolved server-side.",
    request: tokenReq.extend({
      targetId: z.number().int().positive(),
      outcome: z.enum(["leave", "mug", "hospitalise"]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menyerang warga");
      const landedAttacker = await loadCitizen(db, me.id);
      if (landedAttacker) me = landedAttacker.row;
      if (args.targetId === me.id) throw new Error("Kamu tidak bisa menyerang dirimu sendiri.");
      if (me.energy < 25) throw new Error("Energi kurang — serangan butuh 25 Energi.");
      if (me.life < Math.ceil(lifeCap(loaded.level) * 0.2)) throw new Error("Life-mu di bawah 20% — pulihkan diri dulu sebelum menyerang warga.");
      const targetLoaded = await loadCitizen(db, args.targetId);
      if (!targetLoaded) throw new Error("Target tidak ditemukan.");
      let target = targetLoaded.row;
      await assertTargetGrounded(db, target.id, target.name);
      const landedTarget = await loadCitizen(db, target.id);
      if (landedTarget) target = landedTarget.row;
      if (target.jailedUntil > now() || target.hospitalUntil > now()) throw new Error("Warga itu sudah tidak bisa beraksi.");
      // Run 26 L4/B4: reveal window = attack immunity, and the error
      // is identical for airborne/reveal/other-daerah (no oracle).
      if (target.arrivalRevealAt > now()) throw new Error(`${target.name} tidak bisa diserang saat ini.`);
      if (target.regionId !== me.regionId) throw new Error(`${target.name} tidak bisa diserang saat ini.`);
      if (target.life < Math.ceil(lifeCap(targetLoaded.level) * 0.2)) throw new Error(`${target.name} terlalu lemah untuk diserang (Life di bawah 20%) — tidak ada respek dari memukul yang sudah tumbang.`);
      // Turn-based simulation: hit chance from Speed vs Dexterity, damage from
      // Strength vs Defense, up to 25 turns.
      let myLife = me.life;
      let theirLife = target.life;
      const hitChance = (att: Citizen, def: Citizen) =>
        Math.min(0.95, Math.max(0.1, 0.5 + (att.speed - def.dexterity) * 0.005));
      const dmg = (att: Citizen, def: Citizen) =>
        Math.max(1, Math.round(att.strength * (1 - def.defense / (def.defense + att.strength + 100)) * (0.9 + randFloat() * 0.2) * (randFloat() < 0.12 ? 1.5 : 1)));
      let turns = 0;
      while (myLife > 0 && theirLife > 0 && turns < 25) {
        turns++;
        if (randFloat() < hitChance(me, target)) theirLife -= dmg(me, target);
        if (theirLife <= 0) break;
        if (randFloat() < hitChance(target, me)) myLife -= dmg(target, me);
      }
      // Pair cooldown (Run 21): beating the same citizen again within
      // 4 hours pays no XP and mugs 0 — alt leave/mug farming stops
      // paying, the fight itself stays legal.
      const recentAttacks = await db
        .select()
        .from(schema.events)
        .where(and(eq(schema.events.kind, "attack"), eq(schema.events.citizenId, me.id), gt(schema.events.createdAt, new Date(now() - 4 * 3600_000))))
        .orderBy(desc(schema.events.id));
      const isRewardWin = (e: (typeof recentAttacks)[number], tid: number) => {
        try {
          const meta = JSON.parse(e.metaJson || "{}") as { targetId?: unknown; outcome?: unknown; cooling?: unknown };
          // Run 27 K3: wins DURING cooldown do not refresh the window.
          return meta.targetId === tid && meta.cooling !== true && (meta.outcome === "leave" || meta.outcome === "mug" || meta.outcome === "hospitalise" || meta.outcome === "draw"); // Run 28: draw also cools the pair
        } catch { return false; }
      };
      let pairCooling = recentAttacks.some((e) => isRewardWin(e, target.id));
      if (!pairCooling) {
        pairCooling = recentAttacks.some((e) => {
          try {
            const meta = JSON.parse(e.metaJson || "{}") as { targetId?: unknown; outcome?: unknown };
            return meta.targetId === target.id && meta.outcome === "loss" && e.createdAt.getTime() > now() - 3600_000;
          } catch { return false; }
        });
      }
      if (!pairCooling) {
        // Bidirectional: their win over me also cools the pair.
        const reverseAttacks = await db.select().from(schema.events)
          .where(and(eq(schema.events.kind, "attack"), eq(schema.events.citizenId, target.id), gt(schema.events.createdAt, new Date(now() - 4 * 3600_000))));
        pairCooling = reverseAttacks.some((e) => isRewardWin(e, me.id));
      }
      // Victim protection: a citizen hospitalised/mugged in the last
      // 3 hours cannot be attacked again yet (no hospital chaining).
      {
        const recentOnTarget = await db.select().from(schema.events)
          .where(and(eq(schema.events.kind, "attack"), gt(schema.events.createdAt, new Date(now() - 5 * 3600_000))));
        const protectedVictim = recentOnTarget.some((e) => {
          try {
            const meta = JSON.parse(e.metaJson || "{}") as { targetId?: unknown; outcome?: unknown; cooling?: unknown; lifeCut?: unknown };
            if (meta.targetId !== target.id) return false;
            const ageMs = now() - e.createdAt.getTime();
            // Run 31 (report 02 B2/B5/B7): hospitalise protection runs
            // past max discharge (210m) + 30m; draw/loss that cut the
            // defender's life also refresh protection, so alt rotation
            // cannot strip a victim to the 20% floor unprotected.
            if (meta.outcome === "hospitalise") return ageMs < 240 * 60000;
            if (meta.outcome === "mug" || meta.outcome === "leave") return ageMs < 3 * 3600_000;
            if (meta.outcome === "draw") return ageMs < 3 * 3600_000;
            if (meta.outcome === "loss" && meta.lifeCut === true) return ageMs < 3 * 3600_000;
            return false;
          } catch { return false; }
        });
        if (protectedVictim) throw new Error(`${target.name} masih dalam perlindungan korban (hospitalise 4 jam; mug/leave/draw 3 jam sejak serangan terakhir) — tidak bisa diserang lagi dulu.`);
      }
      // Run 28: daily attack-XP cap 40 (target rotation bounded);
      // cooling mug/hospitalise downgrade to leave — no hospital
      // lock, no protection refresh, no bounty.
      const attackDay = gameDay();
      const attackXpUsed = me.attackXpDay === attackDay ? me.attackXpToday : 0;
      let attackXpGranted = 0;
      const xpFor = (base: number) => {
        if (pairCooling) return 0;
        attackXpGranted = Math.min(base, Math.max(0, 40 - attackXpUsed));
        return attackXpGranted;
      };
      const persistAttackXp = async () => {
        if (attackXpGranted > 0) await db.update(schema.citizens).set({ attackXpDay: attackDay, attackXpToday: attackXpUsed + attackXpGranted }).where(eq(schema.citizens.id, me.id));
      };
      const effectiveOutcome = pairCooling ? "leave" : args.outcome;
      const pairNote = pairCooling ? " (Pasangan yang sama dalam 4 jam: hasil diturunkan jadi Leave — tanpa XP/rampokan/bounty/rumah sakit, farm alt tidak dibayar.)" : attackXpUsed >= 40 ? " (Batas XP serangan harian 40 tercapai — serangan ini tanpa XP.)" : "";
      const spent = { ...me, energy: me.energy - 25 };
      if (theirLife <= 0 && myLife > 0) {
        let message = "";
        let stolenForWar = 0;
        // Run 30 (report 02 N2): cooling win never pins a healthy victim
        // straight to exactly 20% — life halves with a 20% floor, and
        // protection refreshes (above), so heal-above-20% is not bait.
        let targetNext: Citizen = { ...target, life: pairCooling ? Math.max(Math.ceil(lifeCap(targetLoaded.level) * 0.2), Math.ceil(target.life / 2), 1) : 1 };
        if (effectiveOutcome === "leave") {
          message = `Kamu mengalahkan ${target.name} dalam ${turns} giliran dan membiarkannya tetap berdiri. +${xpFor(8)} XP (belas kasihan dibayar lebih dari hospitalise; korban terproteksi 3 jam).${pairNote}`;
          await logEvent(db, "attack", `${me.name} mengalahkan ${target.name} dan membiarkannya berdiri.`, me.id, { targetId: target.id, outcome: "leave", cooling: pairCooling });
          await persistAttackXp();
          await saveCitizen(db, targetNext);
          const gained = await addXp(db, spent, xpFor(8), { energyDelta: -25 }); // Run42: attack energy was refunded by fresh-row reload
          await saveCitizen(db, { ...gained.row, life: Math.max(1, myLife) });
        } else if (effectiveOutcome === "mug") {
          const levelGap = Math.max(0, levelOf(me.xp) - levelOf(target.xp));
          const mugScale = Math.max(0.2, 1 - levelGap * 0.05); // Lv39 vs Lv1 keeps 20%
          const stolen = pairCooling ? 0 : Math.min(500, Math.max(0, Math.floor(target.gold * (0.05 + randFloat() * 0.1) * mugScale)));
          stolenForWar = stolen;
          targetNext = { ...targetNext, gold: target.gold - stolen, hospitalUntil: now() + 40 * 60000 };
          message = `Kamu mengalahkan ${target.name} dan merampok ${stolen} gold. Dia di rumah sakit selama 40 menit. (Hadiah buruan KNC hanya cair lewat hasil Hospitalise, bukan rampok.)${pairNote}`;
          xpFor(8);
          await logEvent(db, "attack", `${me.name} merampok ${target.name} dan mengambil ${stolen} gold.`, me.id, { targetId: target.id, outcome: "mug", cooling: pairCooling });
          await persistAttackXp();
          await saveCitizen(db, targetNext);
          const gained = await addXp(db, spent, xpFor(8), { goldDelta: stolen, energyDelta: -25 }); // Run42: steal burned + energy refunded before
          await saveCitizen(db, { ...gained.row, life: Math.max(1, myLife) });
        } else {
          targetNext = { ...targetNext, hospitalUntil: now() + randInt(120, 210) * 60000 };
          // Target hospital state FIRST, before bounty CAS/credit/XP.
          await saveCitizen(db, targetNext);
          message = `Kamu membuat ${target.name} masuk rumah sakit. +${xpFor(5)} XP.${pairNote}`;
          await logEvent(db, "attack", `${me.name} membuat ${target.name} masuk rumah sakit.`, me.id, { targetId: target.id, outcome: "hospitalise", cooling: pairCooling });
          // Anonymous KNC bounties pay out on a hospitalise.
          // Expired bounties never collect (refund path owns them),
          // and each row is CAS-claimed active 1→0 before crediting.
          const active = (pairCooling ? [] : await db.select().from(schema.bounties).where(and(eq(schema.bounties.targetId, target.id), eq(schema.bounties.active, 1))))
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
          // Run 26 F1: snapshot the day ledger ONCE and track in-flight
          // collects in maps — re-querying per row double-counted the
          // ledger rows this same hospitalise had just inserted.
          const dayRowsSnapshot = await db.select().from(schema.bountyCollections).where(eq(schema.bountyCollections.day, gameDay()));
          const inFlightPair = new Map<number, number>();
          const inFlightPairCount = new Map<number, number>();
          let inFlightCollector = 0;
          let inFlightTarget = 0;
          let bountyTotal = 0;
          for (const b of active) {
            if (b.expiresAt > 0 && b.expiresAt <= now()) continue;
            if (b.expiresAt === 0 && b.createdAt.getTime() < now() - 7 * DAY) continue; // legacy row past its 7 days
            // Run 23: the placer can never collect their own bounty —
            // it stays active for a third party (or expiry/cancel).
            // Placer-collect made bounty an anonymous self-transfer loop.
            if (b.placerId === me.id) continue;
            // Per-placer/pair daily cap (Run 24): max 10 KNC and 1
            // collection per placer->collector per UTC day.
            // Run 25 partial collection + rotation caps: pair 10,
            // collector 20, target 20 KNC/day. A >10 KNC row pays
            // partially and the remainder stays active.
            const pairPaid = dayRowsSnapshot.filter((r) => r.placerId === b.placerId && r.collectorId === me.id).reduce((t, r) => t + r.amountMilli, 0) + (inFlightPair.get(b.placerId) ?? 0);
            // Run 33: enforce the commented 1-collection/placer->collector/day count cap.
            const pairCount = dayRowsSnapshot.filter((r) => r.placerId === b.placerId && r.collectorId === me.id).reduce((t, r) => t + r.count, 0) + (inFlightPairCount.get(b.placerId) ?? 0);
            if (pairCount >= 1) continue;
            const collectorPaid = dayRowsSnapshot.filter((r) => r.collectorId === me.id).reduce((t, r) => t + r.amountMilli, 0) + inFlightCollector;
            const targetPaid = dayRowsSnapshot.filter((r) => r.targetId === target.id).reduce((t, r) => t + r.amountMilli, 0) + inFlightTarget;
            const collect = Math.min(b.amountMilli, 10_000 - pairPaid, 20_000 - collectorPaid, 20_000 - targetPaid);
            if (collect <= 0) continue;
            const remainder = b.amountMilli - collect;
            await recordPayoutIntent(db, `bounty-collect:${b.id}:${me.id}:${gameDay()}:${pairPaid + collect}`, me.id, collect, "kncMilli");
            // Run 30 (report 06 F4): bounty CAS + cap ledger + commit
            // ONE batch — crash can no longer pay without recording
            // the daily cap (re-collect bypass).
            // Run 31: cap-ledger insert evidence-guarded on the bounty
            // still standing at full amount, decisive CAS LAST so the
            // conditional commit (changes()) keys off the CAS. A CAS
            // miss can no longer inflate the daily cap.
            const bountyBatchResults = await fundAndCommit(db, [
              db.run(sql`INSERT INTO bounty_collections (placer_id, collector_id, target_id, day, amount_milli, count)
                SELECT ${b.placerId}, ${me.id}, ${target.id}, ${gameDay()}, ${collect}, 1
                WHERE EXISTS (SELECT 1 FROM bounties WHERE id = ${b.id} AND active = 1 AND amount_milli = ${b.amountMilli})
                ON CONFLICT(placer_id, collector_id, target_id, day) DO UPDATE SET amount_milli = amount_milli + ${collect}, count = count + 1`),
              db.update(schema.bounties).set(remainder > 0 ? { amountMilli: remainder } : { active: 0 }).where(and(eq(schema.bounties.id, b.id), eq(schema.bounties.active, 1), eq(schema.bounties.amountMilli, b.amountMilli))).returning({ id: schema.bounties.id }),
            ], [`bounty-collect:${b.id}:${me.id}:${gameDay()}:${pairPaid + collect}`]);
            const claimedBountyRows = bountyBatchResults[1];
            if ((claimedBountyRows as { id: number }[]).length > 0) {
              bountyTotal += collect;
              inFlightPair.set(b.placerId, (inFlightPair.get(b.placerId) ?? 0) + collect);
              inFlightPairCount.set(b.placerId, (inFlightPairCount.get(b.placerId) ?? 0) + 1);
              inFlightCollector += collect;
              inFlightTarget += collect;
              await creditViaLedger(db, `bounty-collect:${b.id}:${me.id}:${gameDay()}:${pairPaid + collect}`, me.id, collect, "kncMilli");
            } else {
              await voidPayoutIntentForce(db, `bounty-collect:${b.id}:${me.id}:${gameDay()}:${pairPaid + collect}`);
            }
          }
          if (bountyTotal > 0) {
            message += ` Hadiah buruan anonim membayarmu ${bountyTotal / 1000} KNC.`;
            await logEvent(db, "knc", `Hadiah buruan atas ${target.name} berhasil diklaim (${bountyTotal / 1000} KNC).`);
          }
          const gainedHosp = await addXp(db, spent, xpFor(5), { energyDelta: -25 });
          await saveCitizen(db, { ...gainedHosp.row, life: Math.max(1, myLife) });
        }
        // Perang Partai scoring hook: mug/hospitalise wins against a
        // snapshot rival score (leave never does — farmable, no hospital
        // lockout). Non-party-war attacks are untouched: the hook returns
        // "" unless both citizens are snapshot members of opposing parties.
        // Run 26 M4: party-war scoring also respects the pair
        // cooldown — hospitalise farming the same target scores 0.
        if (!pairCooling) message += await scorePartyWarHit(db, me, target, effectiveOutcome, stolenForWar);
        await persistAttackXp();
        ctx.invalidateQueries();
        return done(message);
      }
      if (myLife <= 0) {
        await saveCitizen(db, { ...spent, life: 1, hospitalUntil: now() + randInt(15, 30) * 60000 });
        // Run 30 (report 02 N5): defender life floors at 20% on
        // draw/loss — rotating attackers cannot strip below the gate.
        const defenderLifeAfterLoss = Math.max(Math.ceil(lifeCap(targetLoaded.level) * 0.2), Math.min(target.life, theirLife));
        await saveCitizen(db, { ...target, life: defenderLifeAfterLoss });
        await logEvent(db, "attack", `${target.name} melawan ${me.name}, yang berakhir di rumah sakit.`, me.id, { targetId: target.id, outcome: "loss", lifeCut: defenderLifeAfterLoss < target.life });
        ctx.invalidateQueries();
        return done(`${target.name} mengalahkanmu — kamu di rumah sakit untuk sementara. Serangan itu menghabiskan 25 Energimu.`);
      }
      const defenderLifeAfterDraw = Math.max(Math.ceil(lifeCap(targetLoaded.level) * 0.2), Math.min(target.life, theirLife));
      await saveCitizen(db, { ...target, life: defenderLifeAfterDraw });
      const gainedDraw = await addXp(db, spent, xpFor(2), { energyDelta: -25 });
      await saveCitizen(db, { ...gainedDraw.row, life: Math.max(1, myLife) });
      await logEvent(db, "attack", `${me.name} dan ${target.name} jalan buntu setelah 25 giliran.`, me.id, { targetId: target.id, outcome: "draw", cooling: pairCooling });
      await persistAttackXp();
      ctx.invalidateQueries();
      return done(`Jalan buntu setelah 25 giliran melawan ${target.name} — +${xpFor(2)} XP untuk latihan tempurnya, Energi tetap terpakai.${pairNote}`);
    },
  }),

  bustOut: defineAction("bustOut", {
    description: "Busts a jailed citizen out for 5 Nerve (or yourself for half your Nerve bar); Jalur Hukum tiers raise the chance (+3/+7 pp, cap 95%) and cut the Nerve cost (−1/−1, min 1).",
    request: tokenReq.extend({ targetId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await rateGate(db, me);
      if (me.hospitalUntil > now()) throw new Error("Kamu di rumah sakit — tidak bisa membebaskan siapa pun.");
      if (me.jailedUntil > now() && args.targetId !== me.id) throw new Error("Kamu sendiri di penjara — bebaskan dirimu dulu.");
      await assertGrounded(db, me.id, "Membebaskan warga dari penjara");
      const landedBust = await loadCitizen(db, me.id);
      if (landedBust) me = landedBust.row;
      const self = args.targetId === me.id;
      const targetLoaded = self ? { row: me, level: levelOf(me.xp) } : await loadCitizen(db, args.targetId);
      if (!targetLoaded) throw new Error("Target tidak ditemukan.");
      const target = targetLoaded.row;
      if (target.jailedUntil <= now()) throw new Error("Warga itu tidak sedang di penjara.");
      if (!self && target.regionId !== me.regionId) throw new Error(`${target.name} dipenjara di daerah lain — pembebasan harus dilakukan dari daerah yang sama.`);
      // Jalur Hukum (wired here — the old Law course was inert): Pengantar
      // +3 pp chance, Menengah −1 Nerve, Sarjana +7 pp and −1 Nerve more.
      // Chance = min(0.95, base + law bonus) where base keeps its old 0.9
      // cap, so only Hukum tiers can push past 90%; cost floors at 1.
      const law = educationBonuses(await getInventory(db, me.id));
      const baseCost = self ? Math.ceil(nerveCap(me.crimeXp) / 2) : 5;
      const cost = Math.max(1, baseCost - law.bustNerveDiscount);
      if (me.nerve < cost) throw new Error(`Nerve kurang — pembebasan butuh ${cost} Nerve.`);
      const chance = Math.min(0.95, Math.min(0.9, 0.45 + me.dexterity / 500) + law.bustChancePp / 100);
      const lawNote = law.bustChancePp > 0 || law.bustNerveDiscount > 0
        ? ` Jalur Hukum: peluang +${law.bustChancePp} poin persen, biaya Nerve −${law.bustNerveDiscount} (peluang total ${Math.round(chance * 100)}%, biaya ${cost} Nerve).`
        : "";
      const spent = { ...me, nerve: me.nerve - cost };
      // Run45 (report 02 B6): deterministic bust fixture — a marker
      // only the sandbox-gated probeForceBustOutcome can create,
      // scoped to this buster+target, one-shot, 5-minute expiry.
      // On live the marker can never exist, so the roll is untouched.
      let bustRoll = randFloat();
      {
        const forceKey = `probe-bust-force:${me.id}`;
        const [forceMarker] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, forceKey));
        if (forceMarker && forceMarker.currency === `probe-bust:${args.targetId}` && now() - forceMarker.createdAt < 5 * 60000) {
          const claimedForce = await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, forceKey)).returning({ k: schema.payoutLedger.ledgerKey });
          if (claimedForce.length > 0) bustRoll = forceMarker.amount > 0 ? 0 : 0.999999;
        } else if (forceMarker) {
          await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, forceKey));
        }
      }
      if (bustRoll < chance) {
        // Run 43 (report 02 B2): CAS loser distinguishes terminal
        // (target free -> nerve refunded) from still-jailed conflict
        // (another extension moved jailedUntil -> retry the SAME
        // rolled outcome on the fresh value; refund there would be a
        // free reroll).
        let bustResults: unknown[] = [];
        let expectedJailedUntil = target.jailedUntil;
        for (let attempt = 0; attempt < 4; attempt++) {
          bustResults = await db.batch([
            ...(attempt === 0 ? [db.update(schema.citizens).set({ nerve: sql`${schema.citizens.nerve} - ${cost}` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.nerve, cost))).returning({ id: schema.citizens.id })] : []),
            db.update(schema.citizens).set({ jailedUntil: 0 }).where(and(eq(schema.citizens.id, target.id), eq(schema.citizens.jailedUntil, expectedJailedUntil), gt(schema.citizens.jailedUntil, now()), attempt === 0 ? sql`changes() > 0` : sql`1=1`)).returning({ id: schema.citizens.id }),
          ] as never) as unknown[];
          const nerveRows = attempt === 0 ? (bustResults[0] as unknown[]) : [1];
          const freeRows = bustResults[bustResults.length - 1] as unknown[];
          if (nerveRows.length === 0) throw new Error("Nerve berubah — pembebasan dibatalkan tanpa potongan.");
          if (freeRows.length > 0) break;
          const [freshTarget] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, target.id));
          if (!freshTarget || freshTarget.jailedUntil <= now()) { await db.update(schema.citizens).set({ nerve: sql`min(${nerveCap(me.crimeXp)}, ${schema.citizens.nerve} + ${cost})` }).where(eq(schema.citizens.id, me.id)); throw new Error("Warga itu sudah bebas — Nerve dikembalikan."); }
          expectedJailedUntil = freshTarget.jailedUntil;
          if (attempt === 3) { ctx.invalidateQueries(); return done(`Pembebasan bentrok berulang dengan perubahan hukuman — usaha ini hangus, ${cost} Nerve tetap terpakai (tidak dikembalikan, agar hasil tidak bisa di-roll ulang gratis).${lawNote}`); }
        }
        await logEvent(db, "crime", `${me.name} membebaskan ${self ? "dirinya sendiri" : target.name} dari penjara.`, me.id, { bustTargetId: target.id });
        let bustXp = 0;
        if (!self) {
          // Run35 B1: XP cap 12/day (3 XP/success, max 4 paid
          // successes; further successes still free the target at
          // XP0 — declared), pair 4h counts SUCCESSES only, same
          // direction, per buster-target. Cap increment is a
          // conditional SQL update (count<12) so two parallel
          // targets cannot both pass the cap edge; self-bust is
          // cap-free. CAS loser above already got nerve back with
          // no cap/pair trigger.
          const bustDay = dayKey();
          const recentBusts = await db.select().from(schema.events)
            .where(and(eq(schema.events.kind, "crime"), eq(schema.events.citizenId, me.id), gt(schema.events.createdAt, new Date(now() - 4 * 3600_000))));
          const samePair = recentBusts.filter((e) => { try { const m = JSON.parse(e.metaJson || "{}") as { bustTargetId?: unknown; bustFailed?: unknown }; return m.bustTargetId === target.id && m.bustFailed !== true; } catch { return false; } }).length > 1;
          if (!samePair) {
            // Run36: claim the 3 XP one point at a time, each a
            // conditional increment gated bustXpToday < 12 in SQL.
            // A race at used=9 lands exactly 12 total (never 15),
            // the 5th success claims 0, and no stale snapshot can
            // overstate the delta. XP0 successes still log the bust
            // event above, so the 4h pair clock runs from them too.
            for (let i = 0; i < 3; i++) {
              const capRows = await db.update(schema.citizens).set({
                bustXpDay: bustDay,
                bustXpToday: sql`CASE WHEN ${schema.citizens.bustXpDay} = ${bustDay} THEN max(0, ${schema.citizens.bustXpToday}) + 1 ELSE 1 END`, /* Run42: legacy negative counter cannot grant >12 XP/day */
              }).where(and(eq(schema.citizens.id, me.id), sql`(${schema.citizens.bustXpDay} != ${bustDay} OR ${schema.citizens.bustXpToday} < 12)`)).returning({ bustXpToday: schema.citizens.bustXpToday });
              if (capRows.length === 0) break;
              bustXp++;
            }
            if (bustXp > 0) await addXp(db, spent, bustXp);
          }
        }
        ctx.invalidateQueries();
        return done((self ? "Kamu membebaskan dirimu sendiri." : `Kamu membebaskan ${target.name} dari penjara.${bustXp > 0 ? ` +${bustXp} XP.` : " (XP bust pasangan ini/harian sudah habis.)"}`) + lawNote);
      }
      // Run 30 (report 02 N1): cumulative extension budget 30 min per
      // sentence (jailExtUsed), on top of the 60-min-from-now cap;
      // failures are logged so grief is visible.
      // Run36: the 30-minute extension budget gates jailedUntil
      // ITSELF inside the UPDATE (delta = min(5, 30 - jailExtUsed)
      // from the stored row, also capped at 60 min from now), and
      // jailExtUsed advances by exactly the applied delta in the
      // same statement — cumulative extension stops at exactly 30
      // even under parallel failures, never just in the column.
      let bustFailResults: unknown[] = [];
      let expectedFailJailedUntil = target.jailedUntil;
      for (let attempt = 0; attempt < 4; attempt++) {
      bustFailResults = await db.batch([
        ...(attempt === 0 ? [db.update(schema.citizens).set({ nerve: sql`${schema.citizens.nerve} - ${cost}` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.nerve, cost))).returning({ id: schema.citizens.id })] : []),
        db.update(schema.citizens).set({
          jailedUntil: sql`min(${schema.citizens.jailedUntil} + min(5, max(0, 30 - max(0, ${schema.citizens.jailExtUsed}))) * 60000, max(${schema.citizens.jailedUntil}, ${now() + 60 * 60000}))`,
          // Run69 (report 02): a cap-truncated extension (remaining
          // 3599999ms -> +1ms to the 60-min cap) advanced jailExtUsed
          // by a fraction (delta/60000) and displayed 0 minutes
          // ("tidak bertambah") while jailedUntil really moved.
          // Budget now consumes whole minutes (ceil), display ceils.
          jailExtUsed: sql`max(0, ${schema.citizens.jailExtUsed}) + max(0, (min(${schema.citizens.jailedUntil} + min(5, max(0, 30 - max(0, ${schema.citizens.jailExtUsed}))) * 60000, max(${schema.citizens.jailedUntil}, ${now() + 60 * 60000})) - ${schema.citizens.jailedUntil} + 59999) / 60000)`,
        }).where(and(eq(schema.citizens.id, target.id), eq(schema.citizens.jailedUntil, expectedFailJailedUntil), gt(schema.citizens.jailedUntil, now()), attempt === 0 ? sql`changes() > 0` : sql`1=1`)).returning({ id: schema.citizens.id, jailedUntil: schema.citizens.jailedUntil }),
      ] as never) as unknown[];
      const nerveFailRows = attempt === 0 ? (bustFailResults[0] as unknown[]) : [1];
      if (nerveFailRows.length === 0) throw new Error("Nerve berubah — pembebasan dibatalkan tanpa potongan.");
      const extRows = bustFailResults[bustFailResults.length - 1] as { jailedUntil: number }[];
      if (extRows.length > 0) { bustFailResults = [nerveFailRows, extRows]; break; }
      const [freshFailTarget] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, target.id));
      if (!freshFailTarget || freshFailTarget.jailedUntil <= now()) { await db.update(schema.citizens).set({ nerve: sql`min(${nerveCap(me.crimeXp)}, ${schema.citizens.nerve} + ${cost})` }).where(eq(schema.citizens.id, me.id)); throw new Error("Warga itu sudah bebas — Nerve dikembalikan."); }
      expectedFailJailedUntil = freshFailTarget.jailedUntil;
      if (attempt === 3) { ctx.invalidateQueries(); return done(`Pembebasan gagal dan bentrok berulang dengan perubahan hukuman — ${cost} Nerve tetap terpakai (tidak dikembalikan, agar hasil tidak bisa di-roll ulang gratis).${lawNote}`); }
      }
      const extended = (bustFailResults[1] as { jailedUntil: number }[])[0]?.jailedUntil ?? target.jailedUntil;
      const extApplied = Math.max(0, Math.ceil((extended - expectedFailJailedUntil) / 60000));
      await logEvent(db, "crime", `${me.name} gagal membebaskan ${self ? "dirinya sendiri" : target.name} dari penjara${extApplied > 0 ? ` — hukuman bertambah ${extApplied} menit` : ""}.`, me.id, { bustTargetId: target.id, bustFailed: true });
      ctx.invalidateQueries();
      // Run73 (report 02 C0): echo the exact applied extension and
      // remaining sentence in ms — the ceil-minute display alone hid
      // fixture drift (seed 3.540.000ms, commit remaining lower).
      const extMs = Math.max(0, extended - expectedFailJailedUntil);
      const remainMs = Math.max(0, extended - now());
      return done(`Pembebasan gagal — para penjaga sedang mengawasi. Nerve tetap terpakai${extApplied > 0 ? ` dan hukuman penjara bertambah ${extApplied} menit (+${extMs}ms persis, sisa hukuman ${remainMs}ms; maks 60 menit dari sekarang, anggaran perpanjangan total 30 menit per hukuman)` : ` dan hukuman tidak bertambah lagi (sisa hukuman ${remainMs}ms; sudah di batas perpanjangan 60 menit/anggaran 30 menit)`}.${lawNote}`);
    },
  }),

  travel: defineAction("travel", {
    description:
      "Departs on a flight to another daerah (Perjalanan Dalam Transit): pays 1 Tiket or the destination-weather gold fare (Cerah 3 / Berawan 5 / Hujan 7 / Badai 10 — a Tiket always exactly 1; payWith picks explicitly, default Tiket first), then flies for real minutes by haversine distance and locked destination weather. region_id moves only on arrival (lazy-settled); while airborne physical actions and being attacked are blocked, remote access still works.",
    request: tokenReq.extend({
      regionId: z.string().min(1).max(30),
      payWith: z.enum(["tiket", "gold"]).optional(),
      expectedFare: z.number().int().min(0).max(100).optional(),
      expectedDurationMinutes: z.number().int().min(0).max(60).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      // A due flight lands first, so departing again right after arrival
      // never trips over the stale journey row.
      await ensureWorld(db);
      await settleTravel(db, me.id);
      const reloaded = await loadCitizen(db, me.id);
      if (reloaded) me = reloaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Terbang lagi");
      if (me.lastArrivalAt > 0 && now() - me.lastArrivalAt < 10 * 60_000) {
        throw new Error(`Kamu baru saja mendarat — waktu darat minimum 10 menit sebelum terbang lagi (${Math.ceil((me.lastArrivalAt + 10 * 60_000 - now()) / 1000)} detik lagi). Ini membatasi imunitas terbang berantai.`);
      }
      const seatedTables = await db.select().from(schema.casinoTables);
      for (const t of seatedTables) {
        const st = normalizeTableState(JSON.parse(t.stateJson) as TableState);
        if (st.seats.some((x) => x.citizenId === me.id)) throw new Error("Kamu sedang duduk di meja kasino PvP — berdiri dulu sebelum terbang.");
      }
      const myRace = await myOpenEntry(db, me.id);
      if (myRace) throw new Error("Kamu sedang antre di balapan yang belum mulai — keluar dari antrean dulu sebelum terbang.");
      const [openHand] = await db.select().from(schema.casinoHands).where(eq(schema.casinoHands.citizenId, me.id));
      if (openHand) throw new Error(`Kamu masih punya tangan kasino yang belum selesai (taruhan ${openHand.bet} chip) — selesaikan atau batalkan dulu sebelum terbang; penerbangan tidak menghanguskannya diam-diam.`);
      const region = REGIONS.find((r) => r.id === args.regionId);
      if (!region) throw new Error("Daerah tidak dikenal.");
      if (me.regionId === region.id) throw new Error("Kamu sudah di sana.");
      const inv = await getInventory(db, me.id);
      // Cuaca & Musim: the gold fare is the DESTINATION daerah's weather
      // fare today, recomputed here — never trusted from the client. A
      // Tiket still costs exactly 1 whatever the weather. The same
      // locked weather scales the flight duration.
      const destWeather = weatherToday(region.id);
      const fare = destWeather.travelGold;
      const tickets = inv["tiket"] ?? 0;
      // Payment choice: an explicit payWith is validated against the
      // real inventory/balance and rejected with the reason — never
      // silently swapped. No payWith keeps the old behaviour (Tiket
      // first when held, else gold).
      let payWith: "tiket" | "gold";
      if (args.payWith === "tiket") {
        if (tickets <= 0) {
          throw new Error(
            `Kamu memilih bayar 1 Tiket, tapi kamu tidak punya Tiket. Pilih bayar ${fare} gold (cuaca ${destWeather.label} di ${region.name} hari ini) atau dapatkan Tiket dulu — pembayaran tidak diganti diam-diam.`,
          );
        }
        payWith = "tiket";
      } else if (args.payWith === "gold") {
        if (me.gold < fare) {
          throw new Error(
            `Kamu memilih bayar ${fare} gold (cuaca ${destWeather.label} di ${region.name} hari ini), tapi gold kamu hanya ${me.gold}${tickets > 0 ? " — kamu punya Tiket, pilih bayar 1 Tiket bila mau" : " dan kamu tidak punya Tiket"}. Pembayaran tidak diganti diam-diam.`,
          );
        }
        payWith = "gold";
      } else if (tickets > 0) {
        payWith = "tiket";
      } else if (me.gold >= fare) {
        payWith = "gold";
      } else {
        throw new Error(`Kamu butuh Tiket atau ${fare} gold untuk terbang ke ${region.name} — cuaca ${destWeather.label} di sana hari ini menetapkan tarif gold ${fare}.`);
      }
      if (payWith === "gold" && args.expectedFare !== undefined && args.expectedFare !== fare) {
        throw new Error(`Tarif berubah sejak konfirmasi (cuaca tujuan sekarang ${destWeather.label}, tarif ${fare} gold) — konfirmasi ulang sebelum berangkat. Tidak ada yang dipotong.`);
      }
      const estimate = travelEstimate(me.regionId, region.id, destWeather.key);
      // Run 26 B1: a Tiket costs exactly 1 whatever the weather — a
      // weather flip must not block it via the duration check either.
      if (payWith === "gold" && args.expectedDurationMinutes !== undefined && args.expectedDurationMinutes !== estimate.durationMinutes) {
        throw new Error(`Durasi berubah sejak konfirmasi (cuaca tujuan sekarang ${destWeather.label}, durasi ${estimate.durationMinutes} menit) — konfirmasi ulang sebelum berangkat. Tidak ada yang dipotong.`);
      }
      const fromName = regionName(me.regionId);
      // Run 30 (report 01 S3/S5/S6): fare debit + journey insert ONE
      // batch. travel_journeys PK is citizenId, so a double-depart
      // (two tabs / retry) conflicts and rolls the second fare back —
      // exactly one journey, exactly one fare. expectedFare above is
      // the quote guard across the UTC weather flip; origin==dest
      // and unknown regionId are rejected generically above with
      // zero debit; ground time binds the next departure.
      const startedAt = now();
      const endsAt = startedAt + estimate.durationMinutes * 60000;
      // Run 31: journey insert evidence-guarded on fare funds, fare
      // debit LAST in the same batch — a failed debit creates no
      // journey (no free flight, no compensation delete window).
      const flagDelayMs = randInt(30, 90) * 1000;
      let travelResults: unknown[];
      try {
        // Run 32 (report 01 U2): fare debit FIRST, journey insert
        // gated on that debit row — per-statement evidence, never
        // aggregate changes(). PK conflict rolls the debit back.
        travelResults = await db.batch([
          payWith === "tiket"
            ? db.update(schema.inventory).set({ qty: sql`${schema.inventory.qty} - 1` })
                .where(and(eq(schema.inventory.citizenId, me.id), eq(schema.inventory.item, "tiket"), gte(schema.inventory.qty, 1)))
                .returning({ qty: schema.inventory.qty })
            : db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${fare}` })
                .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, fare)))
                .returning({ id: schema.citizens.id }),
          payWith === "tiket"
            ? db.run(sql`INSERT INTO travel_journeys (citizen_id, from_region, to_region, started_at, ends_at, duration_minutes, distance_km, fare_type, fare_amount, weather, flag_delay_ms)
                SELECT ${me.id}, ${me.regionId}, ${region.id}, ${startedAt}, ${endsAt}, ${estimate.durationMinutes}, ${estimate.distanceKm}, 'tiket', 1, ${destWeather.key}, ${flagDelayMs}
                WHERE changes() > 0`)
            : db.run(sql`INSERT INTO travel_journeys (citizen_id, from_region, to_region, started_at, ends_at, duration_minutes, distance_km, fare_type, fare_amount, weather, flag_delay_ms)
                SELECT ${me.id}, ${me.regionId}, ${region.id}, ${startedAt}, ${endsAt}, ${estimate.durationMinutes}, ${estimate.distanceKm}, 'gold', ${fare}, ${destWeather.key}, ${flagDelayMs}
                WHERE changes() > 0`),
        ] as never) as unknown[];
      } catch {
        throw new Error("Kamu sudah dalam perjalanan — satu perjalanan aktif per warga, tarif kedua tidak dipotong.");
      }
      if ((travelResults[0] as unknown[]).length === 0) {
        throw new Error(payWith === "tiket" ? "Tiket berubah — keberangkatan dibatalkan, tidak ada yang dipotong." : "Gold berubah — keberangkatan dibatalkan, tidak ada yang dipotong.");
      }
      await recordVisit(db, me.id, me.regionId);
      await pruneSupportsOf(db, me.id);
      // Run 31 (report 01 T2): public event never names destination,
      // distance, duration, or fare — that was an arrival oracle.
      await logEvent(db, "travel", `${me.name} terbang meninggalkan ${fromName}.`, me.id);
      ctx.invalidateQueries();
      return done(`Berangkat dari ${fromName} ke ${region.name}: ${estimate.distanceKm} km, tiba dalam ${estimate.durationMinutes} menit (cuaca ${destWeather.label} di tujuan terkunci saat berangkat). Biaya ${payWith === "tiket" ? "1 Tiket" : `${fare} gold`}. Selama terbang aksi fisik dan serangan terblokir; sesudah mendarat ada waktu darat minimum 10 menit.`);
    },
  }),

  useItem: defineAction("useItem", {
    description: "Uses one consumable from your bag: Roti +10 Energi, Adrenal +50 Energi, Serotonin +25% of max Nyawa (usable in hospital), Blackout leaves jail immediately. Rejected without consuming when the effect would be wasted.",
    request: tokenReq.extend({ item: z.string().min(1).max(30) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Memakai barang");
      const item = args.item;
      const cap = lifeCap(loaded.level);
      let patch: Partial<Citizen> = {};
      let message = "";
      if (item === "roti" || item === "adrenal") {
        if (me.jailedUntil > now()) throw new Error("Kamu di penjara — barang Energi tidak bisa dipakai di dalam.");
        const gain = item === "roti" ? 10 : 50;
        const actual = Math.max(0, Math.min(energyCap(loaded.level), me.energy + gain) - me.energy);
        if (actual <= 0) throw new Error("Energimu sudah penuh — barang tidak dipakai agar tidak terbuang.");
        patch = { energy: sql`min(${energyCap(loaded.level)}, ${schema.citizens.energy} + ${gain})` as never };
        message = `${item === "roti" ? "Roti" : "Adrenal"} dipakai: +${actual} Energi${actual < gain ? ` (dari ${gain}, sisanya kena batas)` : ""}.`;
      } else if (item === "serotonin") {
        const gain = Math.ceil(cap * 0.25);
        const actual = Math.max(0, Math.min(cap, me.life + gain) - me.life);
        if (actual <= 0) throw new Error("Nyawamu sudah penuh — Serotonin tidak dipakai agar tidak terbuang.");
        patch = { life: sql`min(${cap}, ${schema.citizens.life} + ${gain})` as never };
        message = `Serotonin dipakai: +${actual} Nyawa (sekarang ${me.life + actual}/${cap}).`;
      } else if (item === "blackout") {
        if (me.jailedUntil <= now()) throw new Error("Kamu tidak sedang di penjara — Blackout tidak dipakai.");
        // Run 31 (report 02 B3): blackout clears jail only — it must
        // never delete a hospital timer. Jailed+hospital: rejected
        // without consuming, hospital discharge still governs.
        if (me.hospitalUntil > now()) throw new Error("Kamu juga di rumah sakit — Blackout tidak menghapus masa rawat; barang tidak dipakai.");
        patch = { jailedUntil: 0 }; // Run 33: blackout never resets the jail-extension budget
        message = "Blackout dipakai: kamu keluar dari penjara seketika.";
      } else {
        throw new Error("Barang ini tidak bisa dipakai langsung — jual di Pasar pemain, setor sebagai bahan perusahaan, atau pakai lewat sistemnya (Senjata di perang, Listrik di rig KNC, Tiket untuk terbang).");
      }
      // Conditional decrement + effect in one batch: no consume
      // without effect, no effect without consume.
      // Run 31 systemic: effect evidence-guarded on actually holding
      // the item, decrement LAST in the same batch. No item = no
      // effect (incl. blackout jail escape), no compensation window.
      // Run 32: decrement FIRST, effect gated on that row changing.
      // Run 43 (report 06 F4): effect is RELATIVE (min(cap, bar+gain))
      // and lands first, gated on holding the item and the bar not
      // already full in the stored row; decrement chains on it. Two
      // parallel uses of 2 items now stack to the cap instead of the
      // second overwriting the first's absolute value (waste), and a
      // use at a full bar consumes nothing.
      const useResults = await db.batch([
        db.update(schema.citizens).set(patch as never)
          .where(and(eq(schema.citizens.id, me.id),
            sql`EXISTS (SELECT 1 FROM inventory WHERE citizen_id = ${me.id} AND item = ${item} AND qty >= 1)`,
            item === "blackout" ? sql`${schema.citizens.jailedUntil} > ${now()} AND ${schema.citizens.hospitalUntil} <= ${now()}`
              : item === "serotonin" ? sql`${schema.citizens.life} < ${cap}`
              : sql`${schema.citizens.energy} < ${energyCap(loaded.level)} AND ${schema.citizens.jailedUntil} <= ${now()}`))
          .returning({ id: schema.citizens.id }),
        db.update(schema.inventory).set({ qty: sql`${schema.inventory.qty} - 1` })
          .where(and(eq(schema.inventory.citizenId, me.id), eq(schema.inventory.item, item), gte(schema.inventory.qty, 1), sql`changes() > 0`))
          .returning({ qty: schema.inventory.qty }),
      ] as never) as unknown[];
      if ((useResults[0] as unknown[]).length === 0 || (useResults[1] as unknown[]).length === 0) {
        throw new Error("Barang tidak dipakai — kamu tidak punya barang itu, atau efeknya akan terbuang (bar penuh / keadaan berubah). Tidak ada yang terpotong.");
      }
      ctx.invalidateQueries();
      return done(message);
    },
  }),

  claimSupply: defineAction("claimSupply", {
    description: "Claims the daily supply drop once per UTC day: 10 XP + 10 gold, plus Pasokan +2 gold paid FROM your country treasury when that policy is active (no mint when the kas is empty).",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Klaim pasokan harian");
      await settleElections(db);
      const landedSupply = await loadCitizen(db, me.id);
      if (landedSupply) me = landedSupply.row;
      if (me.name.startsWith("UjiSeed")) throw new Error("Warga seed probe tidak bisa klaim pasokan.");
      const supplyDayKey = dayKey();
      if (me.supplyDay === supplyDayKey) throw new Error("Pasokan harian sudah diklaim hari ini.");
      let supplyGold = 10;
      let pasokanNote = "";
      let pasokanDebit = 0;
      let pasokanCountryId: number | null = null;
      if (me.countryId) {
        const [myCountry] = await db.select().from(schema.countries).where(eq(schema.countries.id, me.countryId));
        if (myCountry && myCountry.policy === "pasokan" && myCountry.policyUntil > now() && me.citizenshipAt > 0 && now() - me.citizenshipAt >= DAY) {
          pasokanDebit = Math.min(2, Math.max(0, myCountry.treasuryGold));
          pasokanCountryId = myCountry.id;
          supplyGold += pasokanDebit;
          pasokanNote = pasokanDebit === 2
            ? " (termasuk +2 kebijakan Pasokan, dibayar dari kas negara)"
            : pasokanDebit === 1
              ? " (kebijakan Pasokan: kas negara hanya cukup +1 dari +2 — dibayar sebagian, tidak dicetak)"
              : " (kebijakan Pasokan aktif tapi kas negara kosong — bonus +2 tidak dibayar)";
        } else if (myCountry && myCountry.policy === "pasokan" && myCountry.policyUntil > now()) {
          pasokanNote = " (bonus Pasokan +2 hanya untuk warga berumur kewarganegaraan minimal 24 jam)";
        }
      }
      // Run 30: day CAS + kas debit + commit in ONE batch. Kas debit
      // is evidence-gated on the still-uncommitted intent so an
      // earlier claim can never debit twice; claim is global
      // once/day (supplyDay per citizen) and Pasokan bonus is
      // bounded by kas actually debited — no mint (report 08 D1).
      // Run 33: base + bonus are SEPARATE intents; amount never
      // edited after commit (kas race cannot mint the +2).
      await recordPayoutIntent(db, `supply:${me.id}:${supplyDayKey}`, me.id, 10, "gold");
      if (pasokanDebit > 0) await recordPayoutIntent(db, `supply-bonus:${me.id}:${supplyDayKey}`, me.id, pasokanDebit, "gold");
      await faultPoint(db, "intent.beforeCas");
      // Run 31: kas debit first (evidence-guarded on unclaimed day +
      // uncommitted intent), day CAS LAST so conditional commit keys
      // off the claim itself — a drained kas still commits the base
      // 10g, and an already-claimed day debits no kas.
      const supplyResults = await fundAndCommit(db, [
        db.update(schema.citizens).set({ supplyDay: supplyDayKey }).where(and(eq(schema.citizens.id, me.id), sql`${schema.citizens.supplyDay} != ${supplyDayKey}`)).returning({ id: schema.citizens.id }),
      ], [`supply:${me.id}:${supplyDayKey}`]);
      if ((supplyResults[0] as { id: number }[]).length === 0) {
        if (pasokanDebit > 0) await voidPayoutIntentForce(db, `supply-bonus:${me.id}:${supplyDayKey}`);
        throw new Error("Pasokan harian sudah diklaim hari ini.");
      }
      if (pasokanDebit > 0 && pasokanCountryId) {
        const bonusResults = await fundAndCommit(db, [
          db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} - ${pasokanDebit}` })
            .where(and(eq(schema.countries.id, pasokanCountryId), gte(schema.countries.treasuryGold, pasokanDebit))).returning({ id: schema.countries.id }),
        ], [`supply-bonus:${me.id}:${supplyDayKey}`]);
        if ((bonusResults[0] as { id: number }[]).length === 0) {
          supplyGold -= pasokanDebit;
          pasokanNote = " (kas negara terkuras sebelum debit — bonus Pasokan tidak dibayar, tidak dicetak)";
          await voidPayoutIntentForce(db, `supply-bonus:${me.id}:${supplyDayKey}`);
        }
      }
      await faultPoint(db, "supply.afterDebitBeforeCommit");
      await faultPoint(db, "supply.afterCasBeforeIntent");
      await faultPoint(db, "supply.afterCas");
      const gained = await addXp(db, { ...me, supplyDay: supplyDayKey }, 10);
      await saveCitizen(db, { ...gained.row, supplyDay: supplyDayKey });
      await creditViaLedger(db, `supply:${me.id}:${supplyDayKey}`, me.id, 10, "gold");
      if (supplyGold > 10) await creditViaLedger(db, `supply-bonus:${me.id}:${supplyDayKey}`, me.id, supplyGold - 10, "gold");
      ctx.invalidateQueries();
      return done(`Pasokan harian diklaim: +10 XP, +${supplyGold} gold${pasokanNote}.`);
    },
  }),

  // ---------------- Misi Harian (daily missions) ----------------
  claimMission: defineAction("claimMission", {
    description: "Claims one completed Misi Harian mission (slot 0–2): pays its gold/energy/nerve/chips reward once; claiming all 3 pays the +50 gold day bonus and feeds the streak (+150 gold + 25 chips every 7th streak day). Server-validated — incomplete or already-claimed missions are rejected.",
    request: tokenReq.extend({ slot: z.number().int().min(0).max(2) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      const today = gameDay();
      const state = await ensureMissions(db, me.id, today);
      const outcome = applyClaim(state, args.slot, today);
      const r = outcome.reward;
      const goldGain = r.gold + outcome.allBonusGold + (outcome.streakBonus?.gold ?? 0);
      const chipsGain = (r.chips ?? 0) + (outcome.streakBonus?.chips ?? 0);
      if (me.selfExclUntil > now() && chipsGain > 0) throw new Error("Kamu sedang Tutup Kasino — klaim misi berhadiah chip ditunda sampai pengecualian diri berakhir, hadiahnya tidak hangus.");
      const energyActual = Math.max(0, Math.min(energyCap(loaded.level), me.energy + (r.energy ?? 0)) - me.energy);
      const nerveActual = Math.max(0, Math.min(nerveCap(me.crimeXp), me.nerve + (r.nerve ?? 0)) - me.nerve);
      const claimKey = `mission:${me.id}:${today}:${args.slot}`;
      // Run 32 (report 10): energy/nerve rewards are ledger intents
      // committed with the claimed state — a crash after the claim
      // no longer loses them (resumePayouts pays, clamped at caps).
      if (goldGain > 0) await recordPayoutIntent(db, `${claimKey}:gold`, me.id, goldGain, "gold");
      if (chipsGain > 0) await recordPayoutIntent(db, `${claimKey}:chips`, me.id, chipsGain, "chips");
      if (energyActual > 0) await recordPayoutIntent(db, `${claimKey}:energy`, me.id, energyActual, "energy");
      if (nerveActual > 0) await recordPayoutIntent(db, `${claimKey}:nerve`, me.id, nerveActual, "nerve");
      const claimResults = await fundAndCommit(db, [missionStateCasStmt(db, me.id, JSON.stringify(state.missions), outcome.state)], [
        ...(goldGain > 0 ? [`${claimKey}:gold`] : []), ...(chipsGain > 0 ? [`${claimKey}:chips`] : []),
        ...(energyActual > 0 ? [`${claimKey}:energy`] : []), ...(nerveActual > 0 ? [`${claimKey}:nerve`] : []),
      ]);
      if ((claimResults[0] as unknown[]).length === 0) {
        for (const k of [`${claimKey}:gold`, `${claimKey}:chips`, `${claimKey}:energy`, `${claimKey}:nerve`]) await voidPayoutIntentForce(db, k);
        throw new Error("Status misi berubah — klaim dibatalkan, hadiah tidak digandakan. Muat ulang.");
      }
      await faultPoint(db, "claimMission.afterSaveBeforeCommit");
      await faultPoint(db, "claimMission.afterClaimed");
      if (energyActual > 0) await creditViaLedger(db, `${claimKey}:energy`, me.id, energyActual, "energy");
      if (nerveActual > 0) await creditViaLedger(db, `${claimKey}:nerve`, me.id, nerveActual, "nerve");
      if (goldGain > 0) await creditViaLedger(db, `${claimKey}:gold`, me.id, goldGain, "gold");
      if (chipsGain > 0) await creditViaLedger(db, `${claimKey}:chips`, me.id, chipsGain, "chips");
      // Marker-first missions bump: crash+resume counts once.
      const bumpMarked = await db.insert(schema.payoutLedger).values({
        ledgerKey: `ach-bump:${claimKey}`, citizenId: me.id, amount: 1,
        currency: "gold", paidAt: now(), committed: 1, createdAt: now(),
      }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
      const achN = bumpMarked.length > 0 ? unlockNotice(await bumpAchievement(db, me.id, { missions: 1 })) : "";
      const parts: string[] = [];
      if (r.gold) parts.push(`+${r.gold} gold`);
      if (r.energy) parts.push(`+${energyActual} energy${energyActual < r.energy ? ` (dari ${r.energy}, sisanya kena batas)` : ""}`);
      if (r.nerve) parts.push(`+${nerveActual} nerve${nerveActual < r.nerve ? ` (dari ${r.nerve}, sisanya kena batas)` : ""}`);
      if (r.chips) parts.push(`+${r.chips} chip kasino`);
      let message = `Misi "${outcome.missionName}" diklaim: ${parts.join(", ")}.`;
      if (outcome.allBonusGold > 0) {
        message += ` Ketiga misi hari ini terklaim semua: bonus +${outcome.allBonusGold} gold. Streak sekarang ${outcome.streakNow} hari.`;
        await logEvent(db, "mission", `${me.name} menyelesaikan ketiga Misi Harian (streak ${outcome.streakNow} hari).`, me.id);
      }
      if (outcome.streakBonus) {
        message += ` Bonus streak ${outcome.streakNow} hari: +${outcome.streakBonus.gold} gold + ${outcome.streakBonus.chips} chip kasino.`;
        await logEvent(db, "mission", `${me.name} mencapai streak Misi Harian ${outcome.streakNow} hari: +${outcome.streakBonus.gold} gold + ${outcome.streakBonus.chips} chip kasino.`, me.id);
      }
      ctx.invalidateQueries();
      return done(message + achN);
    },
  }),

  rerollMission: defineAction("rerollMission", {
    description: "Rerolls one Misi Harian slot (0–2): first reroll of that slot each day is free, further rerolls cost 25/50/100 gold capped (max 6 rerolls/day: 3 free). The replacement is a pool mission not among today's other two, with progress reset to 0. Claimed or completed missions cannot be rerolled.",
    request: tokenReq.extend({ slot: z.number().int().min(0).max(2) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await assertGrounded(db, me.id, "Mengacak ulang misi"); // Run51: not in airborne remote-access list
      await rateGate(db, me);
      const state = await ensureMissions(db, me.id);
      const outcome = applyReroll(state, args.slot, randInt(0, 1000000), await impossibleMissions(db, me.id));
      if (outcome.cost > 0 && me.gold < outcome.cost) {
        throw new Error(`Ganti misi lagi seharga ${outcome.cost} gold, dan gold kamu tidak cukup (${me.gold}).`);
      }
      const rerollRefundKey = `reroll-refund:${me.id}:${state.day}:${args.slot}:${state.missions.reduce((t, x) => t + x.rerollsUsed, 0)}:${outcome.cost}`;
      if (outcome.cost > 0) {
        await recordPayoutIntent(db, rerollRefundKey, me.id, outcome.cost, "gold");
        const [debitedRows] = await fundAndCommit(db, [
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${outcome.cost}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, outcome.cost))).returning({ id: schema.citizens.id }),
        ], [rerollRefundKey]);
        if ((debitedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, rerollRefundKey); throw new Error("Gold berubah — ganti misi dibatalkan, tidak ada gold terbakar."); }
      }
      // Run 33: CAS state save; on miss refund the reroll cost via ledger.
      const rerollResults = await db.batch([
        missionStateCasStmt(db, me.id, JSON.stringify(state.missions), outcome.state),
        db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, rerollRefundKey), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`)),
      ] as never) as unknown[];
      if ((rerollResults[0] as unknown[]).length === 0) {
        if (outcome.cost > 0) await creditViaLedger(db, rerollRefundKey, me.id, outcome.cost, "gold");
        throw new Error("Status misi berubah — ganti misi dibatalkan dan biaya dikembalikan. Muat ulang.");
      }
      await faultPoint(db, "reroll.afterSave");
      ctx.invalidateQueries();
      return done(
        `Misi "${outcome.oldName}" diganti menjadi "${outcome.newName}"${outcome.cost > 0 ? `, seharga ${outcome.cost} gold` : ", gratis"}. Progres mulai lagi dari 0.`,
      );
    },
  }),

  cityJobShift: defineAction("cityJobShift", {
    description: "Works one daily shift at a Torn-style city job for gold pay.",
    request: tokenReq.extend({ job: z.string().min(1).max(20) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Kerja shift kota");
      const landedCity = await loadCitizen(db, me.id);
      if (landedCity) me = landedCity.row;
      const job = CITY_JOBS.find((j) => j.key === args.job);
      if (!job) throw new Error("Pekerjaan kota tidak dikenal.");
      if (levelOf(me.xp) < job.minLevel) throw new Error(`${job.name} butuh Level ${job.minLevel} (kamu Level ${levelOf(me.xp)}). Pekerjaan lain: Army/Grocer Level 1, Dealer Level 5, Medical Level 10.`);
      const dayIndex = Math.floor(now() / DAY);
      if (me.cityJobDay >= dayIndex) throw new Error("Kamu sudah bekerja shift kota hari ini.");
      if (me.energy < job.energy) throw new Error(`Shift kota butuh ${job.energy} Energi — istirahat atau makan dulu.`);
      await recordPayoutIntent(db, `city:${me.id}:${dayIndex}`, me.id, job.pay, "gold");
      await recordPayoutIntent(db, `city-xp:${me.id}:${dayIndex}`, me.id, job.xp, "xp");
      // Run 32: energy debit inside the day CAS — crash after the
      // CAS cannot pay gold with energy unspent.
      const [claimedCityRows] = await fundAndCommit(db, [
        db.update(schema.citizens).set({ cityJobDay: dayIndex, energy: sql`${schema.citizens.energy} - ${job.energy}` })
          .where(and(eq(schema.citizens.id, me.id), lt(schema.citizens.cityJobDay, dayIndex), gte(schema.citizens.energy, job.energy)))
          .returning({ id: schema.citizens.id }),
      ], [`city:${me.id}:${dayIndex}`, `city-xp:${me.id}:${dayIndex}`]);
      if ((claimedCityRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `city-xp:${me.id}:${dayIndex}`); throw new Error("Kamu sudah bekerja shift kota hari ini."); }
      await faultPoint(db, "city.afterCasBeforeCommit");
      await faultPoint(db, "city.afterCas");
      await creditViaLedger(db, `city-xp:${me.id}:${dayIndex}`, me.id, job.xp, "xp");
      await creditViaLedger(db, `city:${me.id}:${dayIndex}`, me.id, job.pay, "gold");
      await bumpMission(db, me.id, "work", 1);
      ctx.invalidateQueries();
      return done(`${job.name}: shift selesai, +${job.pay} gold, +${job.xp} XP, −${job.energy} Energi.`);
    },
  }),

  studyCourse: defineAction("studyCourse", {
    description: "Enrolls in one Jalur Pendidikan course (Pengantar 10 min / Menengah 30 min / Sarjana 2 hours): gold + Energy are paid at enrollment, one course at a time, tiers in order; the permanent perk and XP land when the timer finishes (lazy-settled in getWorld).",
    request: tokenReq.extend({ course: z.string().min(1).max(20) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await settleEducation(db, me.id);
      const reloaded = await loadCitizen(db, me.id);
      if (reloaded) me = reloaded.row;
      assertFree(me);
      await rateGate(db, me);
      const course = courseByKey(args.course);
      if (!course) throw new Error("Kursus tidak dikenal.");
      const track = trackOfCourse(course);
      const inv = await getInventory(db, me.id);
      if ((inv[`course_${course.key}`] ?? 0) > 0) {
        throw new Error(`Kamu sudah lulus ${course.name} (Jalur ${track.name} · ${course.tierLabel}) — kualifikasi ini permanen dan tidak perlu dibeli lagi.`);
      }
      const tierRank: Record<string, number> = { intro: 0, mid: 1, finale: 2 };
      const higherHeld = track.courses.some((c) => (tierRank[c.tier] ?? 0) > (tierRank[course.tier] ?? 0) && (inv[`course_${c.key}`] ?? 0) > 0);
      if (higherHeld) throw new Error(`Kamu sudah memegang tingkat lebih tinggi di Jalur ${track.name} — tingkat bawahnya tidak perlu dibeli lagi.`);
      const prereq = prerequisiteOf(course);
      if (prereq && (inv[`course_${prereq.key}`] ?? 0) <= 0) {
        throw new Error(`Terkunci: selesaikan ${prereq.name} (${prereq.tierLabel}) dulu sebelum ${course.name}. Jalur ${track.name} ditempuh berurutan: Pengantar → Menengah → Sarjana.`);
      }
      const [active] = await db
        .select()
        .from(schema.educationEnrollments)
        .where(eq(schema.educationEnrollments.citizenId, me.id));
      if (active) {
        const activeCourse = courseByKey(active.courseKey);
        const leftMin = Math.max(1, Math.ceil((active.endsAt - now()) / 60000));
        throw new Error(`Kamu sedang belajar ${activeCourse?.name ?? active.courseKey} — selesai dalam ${leftMin} menit. Satu kursus dalam satu waktu; batalkan dulu bila ingin ganti (gold dan Energi yang sudah dibayar tidak kembali).`);
      }
      if (me.gold < course.gold) throw new Error(`Gold kurang: ${course.name} berharga ${course.gold} gold, kamu punya ${me.gold} gold (kurang ${course.gold - me.gold}).`);
      if (me.energy < course.energy) throw new Error(`Energi kurang: ${course.name} butuh ${course.energy} Energi, kamu punya ${me.energy} (kurang ${course.energy - me.energy}).`);
      // Run 30 (report 03 F4): debit + enrollment insert ONE batch;
      // debit failure removes the row in-process (no free course,
      // no fee without enrollment). Remote study is declared legal
      // (online course) — jail/hospital still block via assertFree.
      const startedAt = now();
      const endsAt = startedAt + course.durationMinutes * 60000;
      let studyResults: unknown[];
      try {
        studyResults = await db.batch([
          db.update(schema.citizens)
            .set({ gold: sql`${schema.citizens.gold} - ${course.gold}`, energy: sql`${schema.citizens.energy} - ${course.energy}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, course.gold), gte(schema.citizens.energy, course.energy)))
            .returning({ id: schema.citizens.id }),
          // Run 32: enrollment gated on the debit row (crash between
          // debit-fail and in-process delete = free course, closed).
          db.run(sql`INSERT INTO education_enrollments (citizen_id, course_key, started_at, ends_at, paid_gold, paid_energy)
            SELECT ${me.id}, ${course.key}, ${startedAt}, ${endsAt}, ${course.gold}, ${course.energy}
            WHERE changes() > 0`),
        ] as never) as unknown[];
      } catch {
        const [nowActive] = await db.select().from(schema.educationEnrollments).where(eq(schema.educationEnrollments.citizenId, me.id));
        const activeCourse = nowActive ? courseByKey(nowActive.courseKey) : null;
        throw new Error(`Kamu sedang belajar ${activeCourse?.name ?? "kursus lain"} — satu kursus dalam satu waktu. Biaya pendaftaran ini tidak jadi dipotong.`);
      }
      if ((studyResults[0] as { id: number }[]).length === 0) {
        await db.delete(schema.educationEnrollments).where(and(eq(schema.educationEnrollments.citizenId, me.id), eq(schema.educationEnrollments.startedAt, startedAt)));
        throw new Error("Gold/Energi berubah — pendaftaran dibatalkan, tidak ada yang dipotong.");
      }
      await faultPoint(db, "study.afterDebitBeforeCommit");
      ctx.invalidateQueries();
      return done(`Terdaftar di ${course.name} (Jalur ${track.name} · ${course.tierLabel}) — selesai dalam ${durationText(course.durationMinutes)}. Biaya ${course.gold} gold + ${course.energy} Energi sudah dibayar di muka; saat lulus kamu menerima +${course.xp} XP dan keuntungan permanen: ${course.perk}.`);
    },
  }),
  cancelCourse: defineAction("cancelCourse", {
    description: "Cancels your active Jalur Pendidikan enrollment and frees the study slot immediately. No refund: the gold and Energy paid at enrollment are gone.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // If the timer already finished, the course graduates instead of
      // being cancelled — there is nothing left to cancel.
      const graduated = await settleEducation(db, me.id);
      if (graduated) {
        ctx.invalidateQueries();
        return done(`Kamu sudah lulus ${graduated.course.name} (Jalur ${graduated.trackName}) — tidak ada kursus aktif untuk dibatalkan. +${graduated.xp} XP dan keuntungannya sudah milikmu.`);
      }
      const [active] = await db
        .select()
        .from(schema.educationEnrollments)
        .where(eq(schema.educationEnrollments.citizenId, me.id));
      if (!active) throw new Error("Tidak ada kursus aktif untuk dibatalkan — kamu sedang tidak belajar apa pun.");
      const course = courseByKey(active.courseKey);
      // Run35: cancel CAS only while NOT due — a due enrollment
      // graduates via settleEducation, never cancel-vs-settle free perk.
      const deletedCourse = await db
        .delete(schema.educationEnrollments)
        .where(and(eq(schema.educationEnrollments.citizenId, me.id), eq(schema.educationEnrollments.courseKey, active.courseKey), eq(schema.educationEnrollments.startedAt, active.startedAt), gt(schema.educationEnrollments.endsAt, now())))
        .returning();
      if (deletedCourse.length === 0) {
        const grad2 = await settleEducation(db, me.id);
        if (grad2) { ctx.invalidateQueries(); return done(`Kamu sudah lulus ${grad2.course.name} (Jalur ${grad2.trackName}) — tidak ada kursus aktif untuk dibatalkan. +${grad2.xp} XP dan keuntungannya sudah milikmu.`); }
        throw new Error("Pendaftaran itu baru saja berubah — muat ulang.");
      }
      ctx.invalidateQueries();
      return done(`Kamu membatalkan ${course?.name ?? active.courseKey}. Gold dan Energi yang sudah dibayar tidak kembali — slot belajarmu bebas sekarang.`);
    },
  }),

  // ---------------- ADMIN jobs ----------------
  takeAdminPost: defineAction("takeAdminPost", {
    description: "Takes one of the 4 treasury-paid ADMIN posts (Level 1–9 only; posts sunset at Level 10).",
    request: tokenReq.extend({ post: z.string().min(1).max(20) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mengambil pos ADMIN");
      await settleAll(db); // unified ADMIN sweep (shift-recency, Run 24)
      const freshAdmin = await loadCitizen(db, me.id);
      const meAdmin = freshAdmin ? freshAdmin.row : me;
      if (loaded.level >= 10) throw new Error("Pos ADMIN berhenti di Level 10 — perusahaan dan politik adalah tanggamu sekarang.");
      if (meAdmin.adminPost) throw new Error("Kamu sudah memegang pos ADMIN. Mundur dulu.");
      const orphan = await db.select().from(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
      if (orphan.length > 0) throw new Error("Catatan penugasan ADMIN lamamu masih ada — mundur dulu untuk membersihkannya, lalu ambil pos lagi.");
      const post = ADMIN_POSTS.find((p) => p.key === args.post);
      if (!post) throw new Error("Pos ADMIN tidak dikenal.");
      const holders = await db.select().from(schema.adminAssignments).where(eq(schema.adminAssignments.postKey, post.key));
      if (holders.length >= post.slots) throw new Error(`Semua ${post.slots} slot ${post.title} sudah terisi — pos ini memang dibuat langka.`);
      // Run 27: retake within 24h of resign/sweep keeps the original
      // tenure anchor (sweeps cannot be reset); after 24h away the
      // tenure starts fresh.
      const keepTenure = meAdmin.adminTenureStartAt > 0 && meAdmin.adminLastResignAt > 0 && now() - meAdmin.adminLastResignAt < DAY;
      // Run 28: never insert an already-expired assignment. If the
      // kept tenure already passed 14 days, say so explicitly with
      // the remaining lockout instead of instant silent re-sweep.
      if (keepTenure && now() - Math.max(meAdmin.adminLastShiftAt, meAdmin.adminTenureStartAt) > 48 * 3600_000) {
        const unlockAt = meAdmin.adminLastResignAt + DAY;
        throw new Error(`Pos ADMIN lamamu sudah idle lebih dari 48 jam — mengambil lagi sekarang hanya akan langsung disapu. Jeda rotasi sampai ${new Date(unlockAt).toISOString()} (24 jam setelah mundur/disapu), setelah itu masa jabatan mulai segar.`);
      }
      if (keepTenure && now() - meAdmin.adminTenureStartAt > 14 * DAY) {
        const unlockAt = meAdmin.adminLastResignAt + DAY;
        throw new Error(`Masa jabatan ADMIN lamamu sudah lewat 14 hari — jeda rotasi sampai ${new Date(unlockAt).toISOString()} (24 jam setelah mundur/disapu), setelah itu masa jabatan mulai segar.`);
      }
      const tenureStart = keepTenure ? meAdmin.adminTenureStartAt : now();
      const slotResults = await db.batch([
        db.run(sql`INSERT INTO admin_assignments (citizen_id, post_key, last_shift_at, taken_at, shifts_done)
          SELECT ${me.id}, ${post.key}, ${meAdmin.adminLastShiftAt}, ${tenureStart}, 0
          WHERE (SELECT COUNT(*) FROM admin_assignments WHERE post_key = ${post.key}) < ${post.slots}
            AND EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND xp < ${xpForLevel(10)} AND admin_post IS NULL)
          RETURNING citizen_id`),
        db.update(schema.citizens).set({ adminTenureStartAt: tenureStart, adminPost: post.key })
          .where(and(eq(schema.citizens.id, me.id), sql`changes() > 0`)),
      ] as never) as unknown[];
      if (((slotResults[0] as { rows?: unknown[] }).rows ?? slotResults[0] as unknown[]).length === 0) {
        throw new Error(`Semua ${post.slots} slot ${post.title} sudah terisi atau kamu sudah Level 10 — pos ini memang dibuat langka.`);
      }
      await logEvent(db, "admin", `${me.name} mengambil pos ADMIN ${post.title}.`, me.id);
      ctx.invalidateQueries();
      return done(`Kamu kini seorang ${post.title}. Bekerjalah satu shift tiap jam untuk gaji dari kas dunia.`);
    },
  }),

  resignAdminPost: defineAction("resignAdminPost", {
    description: "Resigns the ADMIN post you hold, freeing the slot for another citizen.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const [assignment] = await db.select().from(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
      if (!me.adminPost && !assignment) throw new Error("Kamu tidak memegang pos ADMIN.");
      if (assignment && assignment.lastShiftAt > me.adminLastShiftAt) {
        await db.update(schema.citizens).set({ adminLastShiftAt: assignment.lastShiftAt }).where(eq(schema.citizens.id, me.id));
      }
      await db.delete(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
      await db.update(schema.citizens).set({ adminPost: null, adminLastResignAt: now() }).where(eq(schema.citizens.id, me.id));
      ctx.invalidateQueries();
      return done("Kamu mundur. Slot itu terbuka untuk warga berikutnya. (Jeda shift 1 jam tetap melekat padamu — mundur tidak menghapusnya.)");
    },
  }),

  adminShift: defineAction("adminShift", {
    description: "Works an ADMIN shift (1 per hour), paid from the world treasury.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Kerja shift ADMIN");
      const landedAdmin = await loadCitizen(db, me.id);
      if (landedAdmin) me = landedAdmin.row;
      if (loaded.level >= 10) {
        // Run 33 lazy-release: free slot/stamp immediately at Lv10.
        await db.delete(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
        await db.update(schema.citizens).set({ adminPost: null, adminLastResignAt: now() }).where(eq(schema.citizens.id, me.id));
        await logEvent(db, "admin", `${me.name} mencapai Level 10 — pos ADMIN dilepas (sunset).`, me.id);
        throw new Error("Pos ADMIN-mu berhenti di Level 10 — slot sudah dilepas untuk warga berikutnya.");
      }
      const [assignment] = await db.select().from(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
      if (!assignment && !me.adminPost) throw new Error("Ambil pos ADMIN dulu.");
      if (!assignment) throw new Error("Catatan penugasan hilang — mundur dan ambil posnya lagi.");
      // Self-heal orphan/mismatch: assignment row is the truth.
      if (me.adminPost !== assignment.postKey) {
        await db.update(schema.citizens).set({ adminPost: assignment.postKey }).where(eq(schema.citizens.id, me.id));
        me = { ...me, adminPost: assignment.postKey };
      }
      const post = ADMIN_POSTS.find((p) => p.key === assignment.postKey);
      if (!post) throw new Error("Pos tidak dikenal.");
      // Run 26 B3: adminShift enforces its own sweep — idle >48h or
      // tenure >14 days releases the post here, not only on poll.
      const tenureStartAdmin = me.adminTenureStartAt > 0 ? me.adminTenureStartAt : assignment.takenAt;
      const idleAnchorAdmin = Math.max(assignment.lastShiftAt, me.adminLastShiftAt, tenureStartAdmin);
      const shiftStaleAdmin = idleAnchorAdmin > 0 && now() - idleAnchorAdmin > 48 * 3600_000;
      const tenureAdmin = tenureStartAdmin > 0 && now() - tenureStartAdmin > 14 * DAY;
      if (shiftStaleAdmin || tenureAdmin) {
        await db.delete(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
        // Run65: deadline stamp, not detection (see settle sweep).
        const resignAtAdmin = Math.min(now(), Math.min(
          ...(tenureAdmin ? [tenureStartAdmin + 14 * DAY] : [Number.POSITIVE_INFINITY]),
          ...(shiftStaleAdmin ? [idleAnchorAdmin + 48 * 3600_000] : [Number.POSITIVE_INFINITY]),
        ));
        await db.update(schema.citizens).set({ adminPost: null, adminLastResignAt: resignAtAdmin }).where(eq(schema.citizens.id, me.id));
        throw new Error(tenureAdmin ? "Masa jabatan pos ADMIN maks 14 hari — posmu berotasi ke warga lain. Ambil pos lagi bila masih ada slot." : "Pos ADMIN dilepas karena tidak ada shift dalam 48 jam — ambil pos lagi bila masih ada slot.");
      }
      const lastShift = Math.max(assignment.lastShiftAt, me.adminLastShiftAt);
      if (now() - lastShift < 3600_000) throw new Error(`Satu shift ADMIN per jam — shift berikutnya dalam ${Math.ceil((lastShift + 3600_000 - now()) / 60000)} menit. Mundur dan mengambil pos lagi tidak menghapus jeda ini.`);
      if (me.energy < 10) throw new Error("Shift ADMIN butuh 10 Energi — istirahat atau makan dulu.");
      // Run 28 P0: ledger key unique per tenure+shift instant —
      // resign/retake resetting shiftsDone can never collide with an
      // already-paid key and silently eat the wage. Intent first.
      const shiftAt = now();
      const adminKey = `admin:${me.id}:${tenureStartAdmin}:${shiftAt}`;
      await recordPayoutIntent(db, adminKey, me.id, post.pay, "gold");
      await recordPayoutIntent(db, `${adminKey}:xp`, me.id, 4, "xp");
      // Run 30: kas debit + cooldown stamps + commit one batch.
      // Run 31: cooldown stamps evidence-guarded on treasury, debit
      // LAST (conditional commit). Broke treasury burns no cooldown.
      // Run 50 r2: citizen energy debit FIRST; assignment stamp and
      // treasury debit are evidence-gated on that stamp, so a raced
      // energy drop (citizen update 0 rows) can no longer burn the
      // cooldown, debit the treasury, and commit the wage unpaid-for.
      const adminBatchResults = await fundAndCommit(db, [
        db.update(schema.citizens).set({ adminLastShiftAt: shiftAt, energy: sql`${schema.citizens.energy} - 10` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.energy, 10), lt(schema.citizens.xp, xpForLevel(10)), sql`EXISTS (SELECT 1 FROM world WHERE id = 1 AND treasury_gold >= ${post.pay})`)),
        db.update(schema.adminAssignments).set({ lastShiftAt: shiftAt, shiftsDone: assignment.shiftsDone + 1 })
          .where(and(eq(schema.adminAssignments.citizenId, me.id), sql`EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND admin_last_shift_at = ${shiftAt})`)),
        db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} - ${post.pay}` })
          .where(and(eq(schema.world.id, 1), gte(schema.world.treasuryGold, post.pay), sql`EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND admin_last_shift_at = ${shiftAt})`))
          .returning({ id: schema.world.id }),
      ], [adminKey, `${adminKey}:xp`]);
      if ((adminBatchResults[2] as { id: number }[]).length === 0) {
        await voidPayoutIntentForce(db, adminKey);
        await voidPayoutIntentForce(db, `${adminKey}:xp`);
        throw new Error("Kas dunia tidak bisa menanggung shift ini sekarang.");
      }
      await faultPoint(db, "admin.afterDebitBeforeCommit");
      await faultPoint(db, "admin.afterDebitBeforeIntent");
      await faultPoint(db, "admin.afterDebit");
      await creditViaLedger(db, `${adminKey}:xp`, me.id, 4, "xp");
      await creditViaLedger(db, adminKey, me.id, post.pay, "gold");
      await bumpMission(db, me.id, "work", 1);
      ctx.invalidateQueries();
      return done(`Shift ${post.title} selesai: +${post.pay} gold dari kas dunia, +4 XP, −10 Energi.`);
    },
  }),

  // ---------------- companies ----------------
  foundCompany: defineAction("foundCompany", {
    description: "Founds a company (Tambang 100g, Pabrik 100g, Ringan 250g, Berat 500g; gold only, no founding materials; storage uncapped) in the daerah you stand in. A Tambang always produces the daerah deposit raw material, whatever product was requested.",
    request: tokenReq.extend({
      name: z.string().trim().min(3).max(40),
      kind: z.enum(["tambang", "pabrik", "ringan", "berat"]),
      product: z.string().min(1).max(20),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mendirikan perusahaan");
      const landedCompany = await loadCitizen(db, me.id);
      if (landedCompany) me = landedCompany.row;
      const kindInfo = COMPANY_KINDS[args.kind];
      let product = args.product;
      if (args.kind === "tambang") {
        const region = REGIONS.find((r) => r.id === me.regionId);
        product = region?.deposit ?? "gandum";
        if (!(product in FLOOR_PRICES) || ITEMS[product]?.kind !== "raw") {
          // Deposit like 'elektronik' is not a raw: fall back to the region's timber.
          product = "kayu";
        }
      } else {
        if (!KIND_PRODUCTS[args.kind]?.includes(product)) throw new Error(`${kindInfo.label} tidak bisa membuat ${product}.`);
      }
      if (me.gold < kindInfo.cost) throw new Error(`Mendirikan ${kindInfo.label} berharga ${kindInfo.cost} gold.`);
      assertValidOrgName(args.name);
      await assertOrgNameFree(db, args.name);
      const owned = await db.select().from(schema.companies).where(eq(schema.companies.ownerId, me.id));
      if (owned.length >= 10) throw new Error("Batas 10 perusahaan per warga — kelola yang sudah ada dulu.");
      // Run 30: debit + insert one batch (constraint failure rolls
      // the debit back with it); debit 0-row removes the row.
      let foundResults: unknown[];
      try {
        foundResults = await db.batch([
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${kindInfo.cost}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, kindInfo.cost),
              sql`(SELECT COUNT(*) FROM companies WHERE owner_id = ${me.id}) < 10`)).returning({ id: schema.citizens.id }),
          db.run(sql`INSERT INTO companies (owner_id, name, kind, product, region_id, name_norm, created_at)
            SELECT ${me.id}, ${args.name}, ${args.kind}, ${product}, ${me.regionId}, ${normName(args.name)}, ${now()} WHERE changes() > 0`),
        ] as never) as unknown[];
      } catch {
        throw new Error("Pendirian perusahaan gagal — gold tidak dipotong.");
      }
      if ((foundResults[0] as { id: number }[]).length === 0) {
        throw new Error(`Mendirikan ${kindInfo.label} berharga ${kindInfo.cost} gold (atau batas 10 perusahaan tercapai) — tidak ada yang dipotong.`);
      }
      await logEvent(db, "company", `${me.name} mendirikan ${args.name} (${kindInfo.label}, memproduksi ${ITEMS[product]?.name ?? product}).`, me.id);
      await bumpMission(db, me.id, "company", 1);
      ctx.invalidateQueries();
      return done(`${args.name} didirikan di ${regionName(me.regionId)} dan memproduksi ${ITEMS[product]?.name ?? product}${args.kind === "tambang" ? " (hasil tambang mengikuti deposit daerah ini)" : ""}. ${args.kind === "tambang" ? "Jalankan shift untuk berproduksi — tambang tidak butuh bahan masukan." : "Setor bahan, lalu jalankan shift untuk berproduksi."}`);
    },
  }),

  depositCompanyInput: defineAction("depositCompanyInput", {
    description: "Moves goods from your inventory into a company's input store (owner only).",
    request: tokenReq.extend({
      companyId: z.number().int().positive(),
      item: z.string().min(1).max(20),
      qty: z.number().int().positive().max(100000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId !== me.id) throw new Error("Hanya pemilik yang menyetor stok perusahaan.");
      await assertGrounded(db, me.id, "Menyetor bahan perusahaan");
      const itemKey = Object.keys(ITEMS).find((k) => k.toLowerCase() === args.item.trim().toLowerCase().replace(/\s+/g, "") || ITEMS[k]!.name.toLowerCase().startsWith(args.item.trim().toLowerCase())) ?? args.item;
      const recipeInputs = RECIPES[company.product]?.inputs ?? {};
      if (!(itemKey in recipeInputs)) throw new Error(`${ITEMS[itemKey]?.name ?? args.item} bukan bahan resep ${ITEMS[company.product]?.name ?? company.product} — hanya ${Object.keys(recipeInputs).map((k) => ITEMS[k]?.name ?? k).join(", ") || "tidak ada bahan (tambang)"} yang bisa disetor, supaya tidak ada barang terjebak di gudang.`);
      const inputs = JSON.parse(company.inputsJson) as Record<string, number>;
      inputs[itemKey] = (inputs[itemKey] ?? 0) + args.qty;
      // Run 33: inventory debit + inputs CAS one batch, CAS gated
      // on the debit; debit gated on inputs still matching (either
      // both land or neither — crash cannot burn goods).
      const depResults = await db.batch([
        db.update(schema.inventory).set({ qty: sql`${schema.inventory.qty} - ${args.qty}` })
          .where(and(eq(schema.inventory.citizenId, me.id), eq(schema.inventory.item, itemKey), gte(schema.inventory.qty, args.qty),
            sql`EXISTS (SELECT 1 FROM companies WHERE id = ${company.id} AND inputs_json = ${company.inputsJson})`)).returning({ id: schema.inventory.id }),
        db.update(schema.companies).set({ inputsJson: JSON.stringify(inputs) })
          .where(and(eq(schema.companies.id, company.id), eq(schema.companies.inputsJson, company.inputsJson), sql`changes() > 0`))
          .returning({ id: schema.companies.id }),
      ] as never) as unknown[];
      if ((depResults[0] as unknown[]).length === 0) throw new Error("Kamu tidak punya sebanyak itu, atau gudang bahan berubah bersamaan — setoran dibatalkan tanpa potongan, coba lagi.");
      ctx.invalidateQueries();
      return done(`Menyetor ${args.qty} × ${ITEMS[itemKey]?.name ?? args.item} ke gudang bahan ${company.name}.`);
    },
  }),

  applyCompanyJob: defineAction("applyCompanyJob", {
    description: "Takes a job at any citizen's company; shifts pay a wage per 10-Energy block from the owner.",
    request: tokenReq.extend({ companyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Melamar kerja di perusahaan");
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId === me.id) throw new Error("Ini perusahaanmu — shift-mu dibayar dengan barang, bukan upah.");
      const existing = await db
        .select()
        .from(schema.employees)
        .where(and(eq(schema.employees.companyId, company.id), eq(schema.employees.citizenId, me.id)));
      if (existing.length > 0) throw new Error("Kamu sudah bekerja di sini.");
      const landedApply = await loadCitizen(db, me.id);
      const meApply = landedApply ? landedApply.row : me;
      if (meApply.regionId !== company.regionId) throw new Error(`Melamar harus dari daerah perusahaan (${regionName(company.regionId)}) — kamu di ${regionName(meApply.regionId)}.`);
      const myJobs = await db.select().from(schema.employees).where(eq(schema.employees.citizenId, me.id));
      if (myJobs.length >= 3) throw new Error("Batas 3 pekerjaan perusahaan per warga — keluar dari satu pekerjaan dulu.");
      // Run 26 B2: leftAt is checked across day rows — quitting at
      // 23:59 UTC no longer bypasses the 1-hour rehire cooldown.
      const ledgerRows = await db.select().from(schema.staffLedger).where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.companyId, company.id)));
      const lastLeftAt = Math.max(0, ...ledgerRows.map((r) => r.leftAt));
      if (lastLeftAt > 0 && now() - lastLeftAt < 3600_000) throw new Error("Kamu baru keluar/dipecat dari perusahaan ini — jeda melamar lagi 1 jam.");
      const staff = await db.select().from(schema.employees).where(eq(schema.employees.companyId, company.id));
      if (staff.length >= company.level) throw new Error(`Perusahaan ini penuh (level ${company.level} = ${company.level} slot pekerja).`);
      // Run 43 (report 04 B-4.4): rehire within 24h of fire/quit
      // restores the exact wage + pending decrease — fire+rehire can
      // no longer cut a 50 wage to 2 inside the 24h notice, nor raise
      // a 1 wage to 2 without the owner.
      const restoreRow = ledgerRows.filter((r) => r.leftAt > 0 && now() - r.leftAt < DAY && r.lastWage > 0).sort((a, b) => b.leftAt - a.leftAt)[0];
      // Run44 (report 03 B1): a pending decrease that fell due while
      // unemployed applies AT rehire (original effectiveAt kept,
      // never extended); only a still-future pending is restored.
      const pendingDue = restoreRow && restoreRow.pendingWage > 0 && restoreRow.pendingWageAt > 0 && restoreRow.pendingWageAt <= now();
      const startWage = restoreRow ? (pendingDue ? restoreRow.pendingWage : restoreRow.lastWage) : 2;
      const applyResults = await db.batch([
        db.run(sql`INSERT INTO employees (company_id, citizen_id, wage_per_block, hired_at, last_shift_at, pending_wage, pending_wage_at)
          SELECT ${company.id}, ${me.id}, ${startWage}, ${now()}, 0, ${pendingDue ? 0 : restoreRow?.pendingWage ?? 0}, ${pendingDue ? 0 : restoreRow?.pendingWageAt ?? 0}
          WHERE (SELECT COUNT(*) FROM employees WHERE company_id = ${company.id}) < ${company.level}
            AND (SELECT COUNT(*) FROM employees WHERE citizen_id = ${me.id}) < 3
            AND NOT EXISTS (SELECT 1 FROM employees WHERE company_id = ${company.id} AND citizen_id = ${me.id})`),
        // Run46 (report 03 B1.5): restore record consumed ONLY by a
        // successful rehire, same batch (changes()>0 = hire landed);
        // a rejected rehire leaves it intact for the next attempt.
        ...(restoreRow ? [db.update(schema.staffLedger).set({ leftAt: 0, lastWage: 0, pendingWage: 0, pendingWageAt: 0 })
          .where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.companyId, company.id), eq(schema.staffLedger.leftAt, restoreRow.leftAt), sql`changes() > 0`))] : []),
      ] as never) as unknown[];
      void applyResults;
      const [hiredRow] = await db.select().from(schema.employees).where(and(eq(schema.employees.companyId, company.id), eq(schema.employees.citizenId, me.id)));
      if (!hiredRow) throw new Error(`Perusahaan ini penuh (level ${company.level} = ${company.level} slot pekerja) atau batas 3 pekerjaan tercapai.`);
      ctx.invalidateQueries();
      return done(`Diterima di ${company.name} dengan upah ${startWage} gold per blok 10 Energi, dibayar pemilik${restoreRow ? " (upah sebelum keluar dipulihkan — jeda keluar <24 jam tidak mengubah upah/penurunan terjadwal)" : ""}.`);
    },
  }),

  workShift: defineAction("workShift", {
    description: "Works a shift at a company: spends Energy in 10-blocks, produces goods (units scaled by company level, the company daerah's weather today, and the worker's Jalur Manajemen Bisnis tiers), pays wage or goods.",
    request: tokenReq.extend({
      companyId: z.number().int().positive(),
      blocks: z.number().int().min(1).max(30),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Kerja shift perusahaan");
      const landedWork = await loadCitizen(db, me.id);
      if (landedWork) me = landedWork.row;
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      const isOwner = company.ownerId === me.id;
      const [employment] = await db
        .select()
        .from(schema.employees)
        .where(and(eq(schema.employees.companyId, company.id), eq(schema.employees.citizenId, me.id)));
      if (!isOwner && !employment) throw new Error("Kamu tidak bekerja di sini — lamar dulu.");
      if (me.regionId !== company.regionId) throw new Error(`Shift harus dikerjakan di daerah perusahaan (${regionName(company.regionId)}) — kamu sekarang di ${regionName(me.regionId)}. Terbang ke sana dulu.`);
      const recipe = RECIPES[company.product];
      const inputs = JSON.parse(company.inputsJson) as Record<string, number>;
      const maxByEnergy = Math.floor(me.energy / 10);
      if (maxByEnergy <= 0) throw new Error("Satu shift butuh minimal 10 Energi.");
      let maxBlocks = maxByEnergy;
      if (recipe) {
        for (const [item, perUnit] of Object.entries(recipe.inputs)) {
          const maxUnits = Math.floor((inputs[item] ?? 0) / perUnit);
          maxBlocks = Math.min(maxBlocks, Math.floor(maxUnits / recipe.unitsPerBlock));
        }
        if (maxBlocks <= 0) throw new Error(`${company.name} kehabisan bahan — pemilik harus menyetor ${Object.keys(recipe.inputs).join(", ")}.`);
      }
      if (args.blocks > maxBlocks) throw new Error(`Shift ${args.blocks} blok melebihi kapasitasmu saat ini: maksimum ${maxBlocks} blok (${maxByEnergy} dari Energi${recipe ? ", dibatasi bahan resep" : ""}). Turunkan bloknya — tidak ada pemotongan diam-diam.`);
      const blocks = args.blocks;
      // Cuaca & Musim: production scales by the COMPANY daerah's weather
      // today, inside the existing formula before floor (Berawan 0%
      // reproduces the old numbers exactly).
      await ensureWorld(db); // Run 26 B2: never weather with salt 0
      const companyWeather = weatherToday(company.regionId);
      // Jalur Manajemen Bisnis (wired here — the old course promised +10%
      // but nothing read it): the WORKER's tiers scale output
      // multiplicatively with the level bonus and weather; the wage is
      // unchanged and the input cap below still bounds wholeUnits.
      const businessPct = educationBonuses(await getInventory(db, me.id)).businessPct;
      const units =
        blocks *
        (recipe?.unitsPerBlock ?? 2) *
        (1 + (company.level - 1) * (company.kind === "tambang" ? 0.01 : 0.02)) *
        (1 + companyWeather.productionPct / 100) *
        (1 + businessPct / 100);
      const unitsWithCarry = units + (company.prodCarry ?? 0);
      let wholeUnits = Math.floor(unitsWithCarry);
      let prodCarry = unitsWithCarry - wholeUnits;
      if (recipe) {
        // Inputs can never go negative: cap the produced units by what
        // the stored inputs actually cover (the level/weather bonuses
        // could otherwise outrun the store).
        for (const [item, perUnit] of Object.entries(recipe.inputs)) {
          wholeUnits = Math.min(wholeUnits, Math.floor((inputs[item] ?? 0) / perUnit));
        }
        // Bonus above the input cap is preserved as carry (capped at
        // 10 units) instead of evaporating; it only materialises when
        // inputs later cover it.
        prodCarry = Math.min(10, Math.max(0, unitsWithCarry - wholeUnits));
        for (const [item, perUnit] of Object.entries(recipe.inputs)) {
          inputs[item] = (inputs[item] ?? 0) - perUnit * wholeUnits;
        }
      }
      // Run 25 priming shift: 0 whole units still consumes Energy,
      // pays wage and banks carry — preview and server agree.
      let wageNote = "";
      let wageAmount = 0;
      let wageKey = "";
      let nextMe: Citizen = { ...me, energy: me.energy - blocks * 10 };
      if (!isOwner && employment) {
        // Run 30: a pending wage decrease takes effect only after
        // its 24h notice; until then the old wage is paid.
        let effectiveWagePerBlock = employment.wagePerBlock;
        if (employment.pendingWage > 0 && employment.pendingWageAt > 0 && employment.pendingWageAt <= now()) {
          await db.update(schema.employees).set({ wagePerBlock: employment.pendingWage, pendingWage: 0, pendingWageAt: 0 }).where(eq(schema.employees.id, employment.id));
          effectiveWagePerBlock = employment.pendingWage;
        }
        const wage = blocks * effectiveWagePerBlock;
        wageAmount = wage;
        const [wageLedger] = await db.select().from(schema.staffLedger).where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.companyId, company.id), eq(schema.staffLedger.day, gameDay())));
        if ((wageLedger?.wagePaid ?? 0) + wage > 60) throw new Error(`Batas upah perusahaan 60 gold per pekerja per hari tercapai (sudah ${wageLedger?.wagePaid ?? 0} gold hari ini; upahmu ${effectiveWagePerBlock} gold/blok, jadi maks ${Math.max(0, Math.floor((60 - (wageLedger?.wagePaid ?? 0)) / Math.max(1, effectiveWagePerBlock)))} blok lagi hari ini) — shift tidak dimulai.`);
        // Run 31 (report 03 B1): global per-employee cap across ALL
        // companies at the existing intended bound (3 jobs x 60 =
        // 180/day). Quit-and-rotate no longer multiplies the cap.
        const allWageToday = (await db.select().from(schema.staffLedger).where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.day, gameDay()))))
          .reduce((t, r) => t + r.wagePaid, 0);
        if (allWageToday + wage > 180) throw new Error(`Batas upah total 180 gold per pekerja per hari (semua perusahaan) tercapai — sudah ${allWageToday} gold hari ini, shift tidak dimulai.`);
        // Run 26 B1: debit the owner FIRST — a failed shift must never
        // burn the employee's 60g/day wage cap in the ledger.
        // Run 28: wage intent before owner debit (key = cumulative
        // paid today incl. this shift, unique per shift).
        // Run 30 (report 03 F3): key unique per shift instant (the
        // cumulative key could collide after a crash and eat a wage);
        // owner debit + cap ledger + lastShift + commit ONE batch.
        wageKey = `wage:${company.id}:${me.id}:${gameDay()}:${now()}:${nonce8()}:${wage}`;
        await recordPayoutIntent(db, wageKey, me.id, wage, "gold");
        // Run 31: cap-ledger + lastShift evidence-guarded on owner
        // funds, owner debit LAST. Broke owner burns no wage cap.
        const wageBatchResults = await fundAndCommit(db, [
          // Run36: Energy debit is conditional and FIRST in the
          // batch — parallel shifts can no longer double-spend one
          // Energy bar for double production/XP (the old absolute
          // saveCitizen energy write lost the race silently).
          db.update(schema.citizens).set({ energy: sql`${schema.citizens.energy} - ${blocks * 10}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.energy, blocks * 10))).returning({ id: schema.citizens.id }),
          // Run 33: caps 60/company + 180/global inside the ledger
          // insert predicate; chain gating means a cap miss debits
          // no owner gold and commits no wage intent.
          db.run(sql`INSERT INTO staff_ledger (citizen_id, company_id, day, wage_paid, left_at)
            SELECT ${me.id}, ${company.id}, ${gameDay()}, ${wage}, 0
            WHERE changes() > 0 AND EXISTS (SELECT 1 FROM employees WHERE id = ${employment.id} AND company_id = ${company.id} AND citizen_id = ${me.id}) AND EXISTS (SELECT 1 FROM citizens WHERE id = ${company.ownerId} AND gold >= ${wage})
              AND COALESCE((SELECT wage_paid FROM staff_ledger WHERE citizen_id = ${me.id} AND company_id = ${company.id} AND day = ${gameDay()}), 0) + ${wage} <= 60
              AND COALESCE((SELECT SUM(wage_paid) FROM staff_ledger WHERE citizen_id = ${me.id} AND day = ${gameDay()}), 0) + ${wage} <= 180
            ON CONFLICT(citizen_id, company_id, day) DO UPDATE SET wage_paid = wage_paid + ${wage} WHERE wage_paid + ${wage} <= 60`),
          db.update(schema.employees).set({ lastShiftAt: now() })
            .where(and(eq(schema.employees.id, employment.id), sql`changes() > 0`)),
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${wage}` })
            .where(and(eq(schema.citizens.id, company.ownerId), gte(schema.citizens.gold, wage), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
        ], [wageKey]);
        if ((wageBatchResults[3] as { id: number }[]).length === 0) {
          // Energy landed but wage/cap did not: refund Energy exactly.
          if ((wageBatchResults[0] as { id: number }[]).length > 0) {
            await db.update(schema.citizens).set({ energy: sql`min(${energyCap(levelOf(me.xp))}, ${schema.citizens.energy} + ${blocks * 10})` }).where(eq(schema.citizens.id, me.id));
          }
          await voidPayoutIntentForce(db, wageKey);
          throw new Error("Pemilik tidak bisa menanggung upahmu, batas upah 60/180 hari ini tercapai, atau Energi berubah — shift tidak dimulai, Energi tidak terpakai, tidak ada yang dipotong.");
        }
        await faultPoint(db, "wage.afterDebitBeforeCommit");
        // Run 27: wage credited via payout ledger after the citizen
        // save (key = cumulative paid today, unique per shift).
        wageNote = ` Upah +${wage} gold dari pemilik${wholeUnits <= 0 ? " (tetap dibayar walau belum ada unit utuh; sisa produksi terbawa)" : ""}.`;
      }
      if (isOwner) {
        const energyRows = await db.update(schema.citizens).set({ energy: sql`${schema.citizens.energy} - ${blocks * 10}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.energy, blocks * 10))).returning({ id: schema.citizens.id });
        if (energyRows.length === 0) throw new Error("Energi berubah — shift tidak dimulai, tidak ada yang dipotong.");
      }
      // Run36: XP is a relative CAS update (addXp) and Energy was
      // debited conditionally above; no whole-row saveCitizen here,
      // so a parallel gold/nerve change is never overwritten stale.
      const gained = await addXp(db, nextMe, blocks * 4);
      void gained;
      // Run 28: production lands before the wage fault point, so a
      // crash cannot separate wage from produced stock.
      {
        // Run 43 (report 04 B-3): production CAS-loop with FULL
        // recompute from fresh inputs+carry. The old fallback clamped
        // input shortage with Math.max(0,...) and still produced full
        // units — two parallel shifts minted stock from one input
        // pool. Now a CAS loser recomputes wholeUnits bounded by the
        // inputs actually left (partial/0 declared in the message);
        // stock only ever rises by units the store paid for.
        let prodCompany = company;
        for (let attempt = 0; attempt < 6; attempt++) {
          const freshInputs = JSON.parse(prodCompany.inputsJson) as Record<string, number>;
          const freshUnitsWithCarry = units + (prodCompany.prodCarry ?? 0);
          let freshWhole = Math.floor(freshUnitsWithCarry);
          let freshCarry = freshUnitsWithCarry - freshWhole;
          if (recipe) {
            for (const [item, perUnit] of Object.entries(recipe.inputs)) {
              freshWhole = Math.min(freshWhole, Math.floor((freshInputs[item] ?? 0) / perUnit));
            }
            freshCarry = Math.min(10, Math.max(0, freshUnitsWithCarry - freshWhole));
            for (const [item, perUnit] of Object.entries(recipe.inputs)) {
              freshInputs[item] = (freshInputs[item] ?? 0) - perUnit * freshWhole;
            }
          }
          const prodCas = await db.update(schema.companies).set({
            stock: sql`${schema.companies.stock} + ${freshWhole}`,
            exp: sql`${schema.companies.exp} + ${freshWhole}`,
            prodCarry: freshCarry,
            inputsJson: JSON.stringify(freshInputs),
          }).where(and(eq(schema.companies.id, company.id), eq(schema.companies.inputsJson, prodCompany.inputsJson), eq(schema.companies.prodCarry, prodCompany.prodCarry ?? 0))).returning({ id: schema.companies.id });
          if (prodCas.length > 0) { wholeUnits = freshWhole; prodCarry = freshCarry; break; }
          const [freshCompany] = await db.select().from(schema.companies).where(eq(schema.companies.id, company.id));
          if (!freshCompany) { wholeUnits = 0; break; }
          prodCompany = freshCompany;
          if (attempt === 5) wholeUnits = 0;
        }
      }
      if (!isOwner && employment && wageAmount > 0) {
        await faultPoint(db, "wage.afterDebit");
        await creditViaLedger(db, wageKey, me.id, wageAmount, "gold");
      }
      // Run 23: produce counts UNITS (target 10) — splitting one shift
      // into ten 1-block calls yields the same units, no anti-split farm.
      // A company shift of >= 5 blocks also counts as one Shift Kerja,
      // so the work mission stays reachable at Lv39 (city job 1 + this 1).
      if (wholeUnits > 0) await bumpMission(db, me.id, "produce", wholeUnits);
      if (blocks >= 5) await bumpMission(db, me.id, "work", Math.floor(blocks / 5));
      // Pencapaian "Panen Cerah": first completed shift in a Cerah daerah.
      const achN = companyWeather.key === "cerah" ? unlockNotice(await bumpAchievement(db, me.id, { cerahShifts: 1 })) : "";
      const companyRegionName = REGIONS.find((r) => r.id === company.regionId)?.name ?? company.regionId;
      ctx.invalidateQueries();
      return done(`Shift selesai (${blocks} blok, ${blocks * 10} Energi): ${wholeUnits} × ${ITEMS[company.product]?.name ?? company.product} diproduksi ke stok ${company.name} (+${wholeUnits} EXP perusahaan). Cuaca ${companyWeather.label} di ${companyRegionName}: produksi ${pctText(companyWeather.productionPct)}.${businessPct > 0 ? ` Jalur Manajemen Bisnis kamu: output +${businessPct}%.` : ""}${wageNote} Sisa produksi terbawa ${prodCarry.toFixed(2)} unit.${achN}`);
    },
  }),

  sellCompanyStock: defineAction("sellCompanyStock", {
    description: "Sells company stock (goods) to the World Bank floor; a share of revenue becomes the dividend profit pool once listed — 30% normally, or today's Peristiwa Bursa share (50% Boom Dividen / 15% Lesu Dividen) for the affected sector.",
    request: tokenReq.extend({
      companyId: z.number().int().positive(),
      qty: z.number().int().positive().max(1000000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menjual stok perusahaan");
      await settleSharePipeline(db); // canonical pipeline before pool/vault mutation
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId !== me.id) throw new Error("Hanya pemilik yang menjual stok perusahaan.");
      if (company.stock < args.qty) throw new Error(`Hanya ${company.stock} unit di stok.`);
      const price = FLOOR_PRICES[company.product] ?? 1;
      const revenue = price * args.qty;
      // Peristiwa Bursa: a Boom/Lesu Dividen event targeting this
      // company's sector changes today's pool share (50% / 15% instead
      // of 30%); the rest of the revenue stays in the company vault.
      const todayEvent = await ensureBursaEvent(db);
      const poolShare = poolShareForEvent(todayEvent.def, company.kind);
      const poolExact = company.ipo === 1 ? revenue * poolShare : 0;
      // Run 27 P0: pool = floor(carry + poolExact) so the fractional
      // carry is funded FROM revenue, never minted on top of it.
      // Split sales now total exactly revenue (vault+pool), identical
      // to one bulk sale. Legacy carry >= 1 is honoured once through
      // this identity (it converts to pool, not confiscated).
      // Run 28: poolCarry is the fractional sale carry in [0,1) only
      // (dividend remainder is dividend_carry); clamp legacy values
      // and never let the pool share exceed revenue (vault >= 0).
      const saleCarry = Math.min(0.999999, Math.max(0, (company.poolCarry ?? 0) % 1));
      const pool = Math.min(revenue, Math.floor(saleCarry + poolExact));
      const soldStock = await db
        .update(schema.companies)
        .set({ stock: sql`${schema.companies.stock} - ${args.qty}`, vaultGold: sql`${schema.companies.vaultGold} + ${revenue - pool}`, profitPool: sql`${schema.companies.profitPool} + ${pool}`, poolCarry: saleCarry + poolExact - pool })
        .where(and(eq(schema.companies.id, company.id), gte(schema.companies.stock, args.qty)))
        .returning({ id: schema.companies.id });
      if (soldStock.length === 0) throw new Error("Stok berubah — muat ulang.");
      ctx.invalidateQueries();
      return done(`Menjual ${args.qty} × ${ITEMS[company.product]?.name ?? company.product} pada harga dasar seharga ${revenue} gold ke brankas perusahaan${pool ? ` (${pool} gold disisihkan sebagai kolam dividen minggu ini — ${Math.round(poolShare * 100)}% dari pendapatan${poolShare !== 0.3 ? ` karena Peristiwa Bursa "${todayEvent.def.title}"` : ""})` : ""}.`);
    },
  }),

  withdrawCompanyStock: defineAction("withdrawCompanyStock", {
    description: "Moves produced goods out of your company's stock into your own inventory, so they can be listed on the player market or used directly (Listrik for KNC rigs, Roti to eat, Senjata for war strikes, Tiket to fly). Owner only; the amount can never exceed the stock on hand.",
    request: tokenReq.extend({
      companyId: z.number().int().positive(),
      qty: z.number().int().positive().max(1000000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menarik stok perusahaan");
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId !== me.id) throw new Error("Hanya pemilik yang menarik stok perusahaan.");
      if (company.stock < args.qty) throw new Error(`Hanya ${company.stock} unit di stok ${company.name}.`);
      // Run 28: while listed, stock may only leave through the floor
      // sale that funds the dividend pool — withdrawing it to sell
      // on the player market would starve pool/benefit obligations.
      // (Whether listed owners should have any withdrawal allowance
      // at all is an Ar policy residual; this is the safe bound.)
      if (company.ipo === 1) {
        const reserve = await benefitReserveFor(db, company.id);
        if (company.profitPool > 0 || (company.dividendCarry ?? 0) > 0 || reserve > 0) {
          throw new Error(`${company.name} terdaftar di Bursa dengan kewajiban dividen/Blok Manfaat berjalan — stok tidak bisa ditarik ke inventaris; jual lewat penjualan stok perusahaan agar kolam dividen tetap terdanai.`);
        }
        throw new Error(`${company.name} terdaftar di Bursa — stok perusahaan tercatat hanya keluar lewat penjualan stok perusahaan (yang mendanai kolam dividen), bukan penarikan ke inventaris.`);
      }
      const withdrewResults = await db.batch([
        db.update(schema.companies).set({ stock: sql`${schema.companies.stock} - ${args.qty}` }).where(and(eq(schema.companies.id, company.id), gte(schema.companies.stock, args.qty))).returning({ id: schema.companies.id }),
        db.run(sql`INSERT INTO inventory (citizen_id, item, qty) SELECT ${me.id}, ${company.product}, ${args.qty} WHERE changes() > 0
          ON CONFLICT(citizen_id, item) DO UPDATE SET qty = qty + ${args.qty} WHERE changes() > 0`),
      ] as never) as unknown[];
      if ((withdrewResults[0] as unknown[]).length === 0) throw new Error("Stok berubah — muat ulang.");
      ctx.invalidateQueries();
      return done(`Menarik ${args.qty} × ${ITEMS[company.product]?.name ?? company.product} dari stok ${company.name} ke inventarismu — sekarang bisa kamu pasang di pasar, pakai, atau bakar di rig.`);
    },
  }),

  withdrawCompanyVault: defineAction("withdrawCompanyVault", {
    description: "Withdraws gold from your company's vault into your own purse.",
    request: tokenReq.extend({
      companyId: z.number().int().positive(),
      qty: z.number().int().positive().max(100000000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menarik brankas perusahaan");
      await settleSharePipeline(db);
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId !== me.id) throw new Error("Hanya pemilik yang menyentuh brankas.");
      if (company.vaultGold < args.qty) throw new Error(`Brankas berisi ${company.vaultGold} gold.`);
      const reserve = await benefitReserveFor(db, company.id);
      if (company.vaultGold - args.qty < reserve) throw new Error(`Brankas harus menyisakan ${reserve} gold untuk kewajiban Blok Manfaat terjadwal — maksimum tarik sekarang ${Math.max(0, company.vaultGold - reserve)} gold.`);
      // Run 28: intent before debit, credit via ledger — a crash
      // between debit and credit resumes instead of stranding gold.
      const vaultKey = `vault:${company.id}:${me.id}:${now()}:${args.qty}:${company.vaultGold}`;
      await recordPayoutIntent(db, vaultKey, me.id, args.qty, "gold");
      const [debitedVaultRows] = await fundAndCommit(db, [
        db.update(schema.companies).set({ vaultGold: sql`${schema.companies.vaultGold} - ${args.qty}` }).where(and(eq(schema.companies.id, company.id), gte(schema.companies.vaultGold, args.qty + reserve))).returning({ id: schema.companies.id }),
      ], [vaultKey]);
      if ((debitedVaultRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, vaultKey); throw new Error("Brankas berubah — muat ulang."); }
      await faultPoint(db, "vault.afterDebitBeforeCommit");
      await creditViaLedger(db, vaultKey, me.id, args.qty, "gold");
      ctx.invalidateQueries();
      return done(`Menarik ${args.qty} gold dari ${company.name}.`);
    },
  }),

  upgradeCompany: defineAction("upgradeCompany", {
    description: "Upgrades a company: 15×next level gold plus an iron burn, gated on company EXP.",
    request: tokenReq.extend({ companyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Meningkatkan perusahaan");
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId !== me.id) throw new Error("Hanya pemilik yang meningkatkan.");
      if (company.level >= 20) throw new Error(`${company.name} sudah level maksimum 20.`);
      const next = company.level + 1;
      const base = company.kind === "tambang" ? 200 : 275;
      const expNeeded = Math.round(base * Math.pow(next - 1, 1.5));
      if (company.exp < expNeeded) throw new Error(`Level ${next} butuh ${expNeeded} EXP perusahaan — kamu punya ${company.exp}. Produksi lebih banyak.`);
      const goldCost = 15 * next;
      const burn = Math.round(18 * Math.pow(next - 1, 1.5));
      if (me.gold < goldCost) throw new Error(`Peningkatan berharga ${goldCost} gold.`);
      const inv = await getInventory(db, me.id);
      if ((inv["besi"] ?? 0) < burn) throw new Error(`Peningkatan membakar ${burn} Besi dari inventarismu — kamu punya ${inv["besi"] ?? 0}.`);
      // Run 33: gold+besi debits + level CAS one batch, chained.
      const upResults = await db.batch([
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${goldCost}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, goldCost),
            sql`EXISTS (SELECT 1 FROM inventory WHERE citizen_id = ${me.id} AND item = 'besi' AND qty >= ${burn})`,
            sql`EXISTS (SELECT 1 FROM companies WHERE id = ${company.id} AND level = ${company.level})`))
          .returning({ id: schema.citizens.id }),
        db.run(sql`UPDATE inventory SET qty = qty - ${burn} WHERE citizen_id = ${me.id} AND item = 'besi' AND qty >= ${burn} AND changes() > 0`),
        db.update(schema.companies).set({ level: next })
          .where(and(eq(schema.companies.id, company.id), eq(schema.companies.level, company.level), sql`changes() > 0`))
          .returning({ id: schema.companies.id }),
      ] as never) as unknown[];
      if ((upResults[0] as unknown[]).length === 0 || (upResults[2] as unknown[]).length === 0) {
        throw new Error(`Peningkatan gagal — gold/Besi kurang atau level berubah. Tidak ada yang terpotong.`);
      }
      await logEvent(db, "company", `${company.name} mencapai level ${next}.`, me.id);
      await bumpMission(db, me.id, "company", 1);
      ctx.invalidateQueries();
      return done(`${company.name} kini level ${next}: hasil lebih banyak dan satu slot pekerja lagi.`);
    },
  }),

  ipoCompany: defineAction("ipoCompany", {
    description: "Lists a Level 5+ company on the Bursa Saham: 1,000 shares issued, founder keeps all of them and 510 (51%) stay locked forever.",
    request: tokenReq.extend({ companyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "IPO perusahaan");
      await settleSharePipeline(db);
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company) throw new Error("Perusahaan tidak ditemukan.");
      if (company.ownerId !== me.id) throw new Error("Hanya pemilik yang bisa mendaftarkan perusahaan ke Bursa.");
      if (company.ipo === 1) throw new Error("Sudah terdaftar di Bursa.");
      if (company.level < 5) throw new Error(`IPO butuh perusahaan Level 5 — ${company.name} sekarang level ${company.level}.`);
      // Run 28: float first, IPO flag last (CAS) — a crash can no
      // longer leave a listed company with no float and retry blocked.
      const existingFloat = await db.select().from(schema.shareHoldings).where(and(eq(schema.shareHoldings.citizenId, me.id), eq(schema.shareHoldings.companyId, company.id)));
      if (existingFloat.length === 0) {
        await db.insert(schema.shareHoldings).values({ citizenId: me.id, companyId: company.id, qty: 1000, acquiredDay: gameDay() });
        await addLot(db, me.id, company.id, 1000);
      }
      const ipoClaimed = await db.update(schema.companies).set({ ipo: 1, sharesTotal: 1000 }).where(and(eq(schema.companies.id, company.id), eq(schema.companies.ipo, 0))).returning({ id: schema.companies.id });
      if (ipoClaimed.length === 0) throw new Error("Sudah terdaftar di Bursa.");
      await logEvent(db, "bursa", `${company.name} IPO di Bursa Saham — 1.000 lembar, 51% milik pendiri terkunci.`, me.id);
      ctx.invalidateQueries();
      return done(`${company.name} terdaftar di Bursa. Kamu memegang seluruh 1.000 lembar; 510 terkunci dan tidak akan pernah bisa dijual. Pasang ask untuk melepas sisanya.`);
    },
  }),

  // ---------------- item market ----------------
  listItem: defineAction("listItem", {
    description: "Lists inventory goods on the shared player market at your price per unit.",
    request: tokenReq.extend({
      item: z.string().min(1).max(20),
      qty: z.number().int().positive().max(100000),
      priceGold: z.number().int().positive().max(1000000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Memasang barang di pasar");
      const itemKey = args.item.trim().toLowerCase().replace(/\s+/g, "");
      if (!(itemKey in ITEMS)) throw new Error("Barang tidak dikenal.");
      const myListings = await db.select().from(schema.marketListings).where(eq(schema.marketListings.sellerId, me.id));
      if (myListings.length >= 20) throw new Error("Batas 20 pasangan pasar aktif per warga — batalkan atau tunggu yang lama terjual/kedaluwarsa (7 hari).");
      const listResults = await db.batch([
        db.update(schema.inventory).set({ qty: sql`${schema.inventory.qty} - ${args.qty}` })
          .where(and(eq(schema.inventory.citizenId, me.id), eq(schema.inventory.item, itemKey), gte(schema.inventory.qty, args.qty),
            sql`(SELECT COUNT(*) FROM market_listings WHERE seller_id = ${me.id}) < 20`)).returning({ id: schema.inventory.id }),
        db.run(sql`INSERT INTO market_listings (seller_id, item, qty, price_gold, seller_country_id, created_at)
          SELECT ${me.id}, ${itemKey}, ${args.qty}, ${args.priceGold}, ${me.countryId}, ${now()} WHERE changes() > 0`),
      ] as never) as unknown[];
      if ((listResults[0] as unknown[]).length === 0) throw new Error("Kamu tidak punya sebanyak itu untuk dijual, atau batas 20 pasangan tercapai — tidak ada yang dipotong.");
      ctx.invalidateQueries();
      return done(`Memasang ${args.qty} × ${ITEMS[itemKey]!.name} seharga ${args.priceGold} gold per unit.`);
    },
  }),

  buyListing: defineAction("buyListing", {
    description: "Buys from a market listing; 5% sales tax (2,5% with Trader Pass) is cumulative per seller with fractional carry — splitting a purchase or a listing never changes the total tax — and splits half to the seller country treasury, half to the world treasury.",
    request: tokenReq.extend({
      listingId: z.number().int().positive(),
      qty: z.number().int().positive().max(100000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membeli di pasar");
      const [listing] = await db.select().from(schema.marketListings).where(eq(schema.marketListings.id, args.listingId));
      if (!listing) throw new Error("Pasangan itu sudah hilang — orang lain membelinya.");
      if (listing.sellerId === me.id) throw new Error("Itu pasanganmu sendiri — batalkan saja.");
      // The quantity is validated, never silently clamped: asking for more
      // than the listing holds, or more than your gold covers, is refused.
      if (args.qty > listing.qty) throw new Error(`Hanya ${listing.qty} tersedia di pasangan itu — kamu meminta ${args.qty}.`);
      const qty = args.qty;
      const cost = qty * listing.priceGold;
      if (me.gold < cost) throw new Error(`Itu berharga ${cost} gold — kamu punya ${me.gold}.`);
      // Run 28: claim + conditional buyer debit FIRST; tax carry is
      // only touched after both succeed (a failed claim/debit used
      // to consume the seller's fractional carry). Seller/item are
      // ledger intents so a crash after debit still delivers.
      const taxQuote = await sellerTaxQuote(db, listing.sellerId, cost, (await hasTraderPass(db, listing.sellerId)) ? 0.025 : 0.05);
      const tax = taxQuote.tax;
      const buyKey = `listing-buy:${listing.id}:${me.id}:${now()}:${nonce8()}:${qty}`;
      await recordPayoutIntent(db, `${buyKey}:seller`, listing.sellerId, cost - tax, "gold");
      await recordPayoutIntent(db, `${buyKey}:item`, me.id, qty, `item:${listing.item}`);
      if (tax > 0) await recordPayoutIntent(db, `${buyKey}:tax`, listing.sellerId, tax, `tax:${listing.sellerCountryId ?? 0}`);
      const buyFunding: unknown[] = [
        qty >= listing.qty
          ? db.delete(schema.marketListings).where(and(eq(schema.marketListings.id, listing.id), gte(schema.marketListings.qty, qty),
              sql`EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND gold >= ${cost})`)).returning({ id: schema.marketListings.id })
          : db.update(schema.marketListings).set({ qty: sql`${schema.marketListings.qty} - ${qty}` }).where(and(eq(schema.marketListings.id, listing.id), gte(schema.marketListings.qty, qty),
              sql`EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND gold >= ${cost})`)).returning({ id: schema.marketListings.id }),
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${cost}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, cost), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
        sellerTaxCarryStmt(db, listing.sellerId, taxQuote),
      ];
      const buyResults = await fundAndCommit(db, buyFunding, [`${buyKey}:seller`, `${buyKey}:item`, ...(tax > 0 ? [`${buyKey}:tax`] : [])]);
      if ((buyResults[0] as { id: number }[]).length === 0 || (buyResults[1] as { id: number }[]).length === 0) {
        await voidPayoutIntentForce(db, `${buyKey}:seller`);
        await voidPayoutIntentForce(db, `${buyKey}:item`);
        if (tax > 0) await voidPayoutIntentForce(db, `${buyKey}:tax`);
        throw new Error("Pasangan itu baru saja berubah atau goldmu tidak cukup — tidak ada yang dipotong.");
      }
      await faultPoint(db, "buylisting.afterDebit");
      await creditViaLedger(db, `${buyKey}:seller`, listing.sellerId, cost - tax, "gold");
      if (tax > 0) await creditViaLedger(db, `${buyKey}:tax`, listing.sellerId, tax, `tax:${listing.sellerCountryId ?? 0}`);
      await creditViaLedger(db, `${buyKey}:item`, me.id, qty, `item:${listing.item}`);
      ctx.invalidateQueries();
      return done(`Membeli ${qty} × ${ITEMS[listing.item]?.name ?? listing.item} seharga ${cost} gold (penjual membayar pajak ${tax} gold).`);
    },
  }),

  cancelListing: defineAction("cancelListing", {
    description: "Cancels your own market listing and returns the goods.",
    request: tokenReq.extend({ listingId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      // Run51: cancel stays open while jailed/hospitalised (exit door)
      await rateGate(db, me);
      const [listing] = await db.select().from(schema.marketListings).where(eq(schema.marketListings.id, args.listingId));
      if (!listing) throw new Error("Pasangan tidak ditemukan.");
      if (listing.sellerId !== me.id) throw new Error("Bukan pasanganmu.");
      await recordPayoutIntent(db, `cancel:listing:${listing.id}`, me.id, listing.qty, `item:${listing.item}`);
      const [claimedListingRows] = await fundAndCommit(db, [
        db.delete(schema.marketListings).where(and(eq(schema.marketListings.id, listing.id), eq(schema.marketListings.qty, listing.qty))).returning({ id: schema.marketListings.id }),
      ], [`cancel:listing:${listing.id}`]);
      if ((claimedListingRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `cancel:listing:${listing.id}`); throw new Error("Listing itu baru saja berubah — barang tidak digandakan."); }
      await faultPoint(db, "expiry.afterCas");
      await creditViaLedger(db, `cancel:listing:${listing.id}`, me.id, listing.qty, `item:${listing.item}`);
      ctx.invalidateQueries();
      return done("Listing dibatalkan — barang kembali ke inventarismu.");
    },
  }),

  // ---------------- Bursa Saham ----------------
  placeBursaOrder: defineAction("placeBursaOrder", {
    description: "Places a limit bid or ask on the Bursa Saham; matches immediately against the opposite book at the resting price. Trade tax is today's Peristiwa Bursa base rate for the company's sector (1% normally, 0% Pajak Nol, 2% Pajak Panik), halved for a Trader Pass holder.",
    request: tokenReq.extend({
      companyId: z.number().int().positive(),
      side: z.enum(["bid", "ask"]),
      price: z.number().int().positive().max(1000000),
      qty: z.number().int().positive().max(100000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await rateGate(db, me);
      assertFree(me);
      await assertGrounded(db, me.id, "Bermain di Bursa");
      await settleSharePipeline(db);
      // Run 26 P1: reload after the pipeline — benefit/dividend/expiry
      // credits it just paid must never be overwritten by a stale row.
      const reloadedOrder = await loadCitizen(db, me.id);
      if (reloadedOrder) me = reloadedOrder.row;
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company || company.ipo !== 1) throw new Error("Perusahaan itu tidak terdaftar di Bursa.");
      if (args.qty > 1000) throw new Error("Satu perusahaan hanya menerbitkan 1.000 lembar — qty order maks 1.000.");
      const myOpen = await db.select().from(schema.bursaOrders).where(and(eq(schema.bursaOrders.citizenId, me.id), gt(schema.bursaOrders.remaining, 0)));
      const myKncOpenCount = await db.select().from(schema.kncOrders).where(and(eq(schema.kncOrders.citizenId, me.id), gt(schema.kncOrders.remainingMilli, 0)));
      if (myOpen.length + myKncOpenCount.length >= 20) throw new Error("Batas 20 order terbuka per warga (Bursa + KNC digabung) — batalkan order lama dulu.");
      const inv = await getInventory(db, me.id);
      const traderPass = (inv["traderpass"] ?? 0) > now();
      // Peristiwa Bursa sets today's BASE tax rate for this company's
      // sector (0% / 2% / the normal 1%); the Trader Pass halves the
      // final rate (0% stays 0%). The rate in force at FILL time is what
      // a resting order settles at.
      const todayEvent = await ensureBursaEvent(db);
      const baseTaxRate = taxRateForEvent(todayEvent.def, company.kind);
      const taxRate = baseTaxRate; // seller's Trader Pass halves per fill below
      void traderPass;
      let myGold = me.gold;
      let remaining = args.qty;
      const filledBuyers = new Set<number>();
      const filledQty = new Map<number, number>();
      const filledValue = new Map<number, number>();
      if (args.side === "bid") {
        const escrow = args.price * args.qty;
        if (myGold < escrow) throw new Error(`Bid ${args.qty} lembar @ ${args.price} butuh ${escrow} gold sebagai escrow.`);
        // Run 30 (report 05#3): conditional escrow debit (delta, never
        // absolute), then per-fill ledger: opposite-order CAS
        // remaining>=fill + escrowShares>=fill in the SAME batch that
        // commits seller-gold and buyer-shares intents. A crash after
        // the batch resumes credits exactly once; a CAS miss voids
        // the intents and skips the fill — no ghost resurrection,
        // no double-fill of one ask, sum(shares) invariant holds.
        const placerKey = `placer-escrow:bursa-bid:${me.id}:${now()}:${nonce8()}:${escrow}`;
        await recordPayoutIntent(db, placerKey, me.id, escrow, "gold");
        const [escrowDebited] = await fundAndCommit(db, [
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${escrow}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, escrow))).returning({ id: schema.citizens.id }),
        ], [placerKey]);
        if ((escrowDebited as unknown[]).length === 0) { await voidPayoutIntentForce(db, placerKey); throw new Error(`Bid ${args.qty} lembar @ ${args.price} butuh ${escrow} gold sebagai escrow — gold berubah.`); }
        await faultPoint(db, "fill.afterEscrowDebit");
        const asks = await db
          .select()
          .from(schema.bursaOrders)
          .where(and(eq(schema.bursaOrders.companyId, company.id), eq(schema.bursaOrders.side, "ask"), gt(schema.bursaOrders.remaining, 0)))
          .orderBy(asc(schema.bursaOrders.price), asc(schema.bursaOrders.id));
        let escrowLeft = escrow;
        let refundTotal = 0;
        for (const ask of asks) {
          if (remaining <= 0 || ask.price > args.price) break;
          if (ask.citizenId === me.id) continue; // no self-match wash trading
          const fill = Math.min(remaining, ask.remaining);
          const tradeCost = fill * ask.price;
          const taxRateApplied = (await hasTraderPass(db, ask.citizenId)) ? taxRate / 2 : taxRate;
          const taxQuote = await sellerTaxQuote(db, ask.citizenId, tradeCost, taxRateApplied);
          const tax = taxQuote.tax;
          const fillKey = `book:${ask.id}:${me.id}:${now()}:${nonce8()}:${fill}`;
          await recordPayoutIntent(db, `${fillKey}:seller`, ask.citizenId, tradeCost - tax, "gold");
          await recordPayoutIntent(db, `${fillKey}:shares`, me.id, fill, `shares:${company.id}`);
          if (tax > 0) await recordPayoutIntent(db, `${fillKey}:tax`, ask.citizenId, tax, `tax:${ask.sellerCountryId ?? 0}`);
          // Run 32 P0 (reports 05 B1 / 06 F1): placer-escrow shrink is
          // the SECOND funding statement, guarded on the CAS row —
          // crash after the batch can no longer resume the full
          // escrow atop the fill (bid100@100 fill10@90 mint 9.900).
          const [casRows] = await fundAndCommit(db, [
            db.update(schema.bursaOrders)
              .set({ remaining: sql`${schema.bursaOrders.remaining} - ${fill}`, escrowShares: sql`${schema.bursaOrders.escrowShares} - ${fill}` })
              .where(and(eq(schema.bursaOrders.id, ask.id), gte(schema.bursaOrders.remaining, fill), gte(schema.bursaOrders.escrowShares, fill)))
              .returning({ id: schema.bursaOrders.id }),
            db.update(schema.payoutLedger).set({ amount: escrowLeft + refundTotal - tradeCost })
              .where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`)),
            sellerTaxCarryStmt(db, ask.citizenId, taxQuote),
          ], [`${fillKey}:seller`, `${fillKey}:shares`, ...(tax > 0 ? [`${fillKey}:tax`] : [])]);
          if ((casRows as { id: number }[]).length === 0) {
            await voidPayoutIntentForce(db, `${fillKey}:seller`);
            await voidPayoutIntentForce(db, `${fillKey}:shares`);
            if (tax > 0) await voidPayoutIntentForce(db, `${fillKey}:tax`);
            continue;
          }
          if (tax > 0) await creditViaLedger(db, `${fillKey}:tax`, ask.citizenId, tax, `tax:${ask.sellerCountryId ?? 0}`);
          escrowLeft -= fill * args.price;
          refundTotal += fill * (args.price - ask.price);
          await faultPoint(db, "fill.afterCasBeforeCredit");
          await creditViaLedger(db, `${fillKey}:seller`, ask.citizenId, tradeCost - tax, "gold");
          await db.insert(schema.shareHoldings).values({ citizenId: me.id, companyId: company.id, qty: 0, acquiredDay: gameDay() })
            .onConflictDoUpdate({ target: [schema.shareHoldings.citizenId, schema.shareHoldings.companyId], set: { acquiredDay: gameDay() } });
          await creditViaLedger(db, `${fillKey}:shares`, me.id, fill, `shares:${company.id}`);
          await moveLots(db, ask.citizenId, me.id, company.id, fill);
          remaining -= fill;
          filledBuyers.add(me.id);
          filledQty.set(me.id, (filledQty.get(me.id) ?? 0) + fill);
          filledValue.set(me.id, (filledValue.get(me.id) ?? 0) + tradeCost);
          await logEvent(db, "bursa", `${me.name} membeli ${fill} saham ${company.name} seharga ${ask.price} gold per lembar.`, me.id, { price: ask.price, companyId: company.id, qty: fill, buyerId: me.id, sellerId: ask.citizenId });
        }
        await faultPoint(db, "fill.afterFillsBeforeResting");
        if (remaining > 0) {
          await db.batch([
            db.update(schema.payoutLedger).set({ amount: refundTotal })
              .where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0))),
            db.insert(schema.bursaOrders).values({
              citizenId: me.id, companyId: company.id, side: "bid", price: args.price,
              qty: args.qty, remaining, escrowGold: escrowLeft, escrowShares: 0,
            }),
          ] as never);
        }
        if (refundTotal > 0) await creditViaLedger(db, placerKey, me.id, refundTotal, "gold");
        else await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0)));
      } else {
        const [holding] = await db
          .select()
          .from(schema.shareHoldings)
          .where(and(eq(schema.shareHoldings.citizenId, me.id), eq(schema.shareHoldings.companyId, company.id)));
        const held = holding?.qty ?? 0;
        const locked = company.ownerId === me.id ? 510 : 0;
        if (held - locked < args.qty) throw new Error(`Kamu memegang ${held} saham${locked ? `, ${locked} di antaranya terkunci milik pendiri` : ""} — tidak bisa memasang ask ${args.qty}.`);
        const placerKey = `placer-escrow:bursa-ask:${me.id}:${now()}:${nonce8()}:${args.qty}`;
        await recordPayoutIntent(db, placerKey, me.id, args.qty, `shares:${company.id}`);
        const sharesBatch = holding ? await fundAndCommit(db, [
          db.update(schema.shareHoldings).set({ qty: sql`${schema.shareHoldings.qty} - ${args.qty}` })
            .where(and(eq(schema.shareHoldings.id, holding.id), gte(schema.shareHoldings.qty, args.qty + locked))).returning({ id: schema.shareHoldings.id }),
        ], [placerKey]) : [[]];
        if ((sharesBatch[0] as unknown[]).length === 0) { await voidPayoutIntentForce(db, placerKey); throw new Error("Saham berubah — ask dibatalkan, tidak ada saham terbakar."); }
        await faultPoint(db, "fill.afterEscrowDebit");
        const bids = await db
          .select()
          .from(schema.bursaOrders)
          .where(and(eq(schema.bursaOrders.companyId, company.id), eq(schema.bursaOrders.side, "bid"), gt(schema.bursaOrders.remaining, 0)))
          .orderBy(desc(schema.bursaOrders.price), asc(schema.bursaOrders.id));
        let sharesLeft = args.qty;
        for (const bid of bids) {
          if (sharesLeft <= 0 || bid.price < args.price) break;
          if (bid.citizenId === me.id) continue; // no self-match wash trading
          const fill = Math.min(sharesLeft, bid.remaining);
          const tradeCost = fill * bid.price;
          const taxRateApplied = traderPass ? taxRate / 2 : taxRate;
          const taxQuote = await sellerTaxQuote(db, me.id, tradeCost, taxRateApplied);
          const tax = taxQuote.tax;
          const fillKey = `book:${bid.id}:${me.id}:${now()}:${nonce8()}:${fill}`;
          await recordPayoutIntent(db, `${fillKey}:seller`, me.id, tradeCost - tax, "gold");
          await recordPayoutIntent(db, `${fillKey}:shares`, bid.citizenId, fill, `shares:${company.id}`);
          if (tax > 0) await recordPayoutIntent(db, `${fillKey}:tax`, me.id, tax, `tax:${me.countryId ?? 0}`);
          const [casRows] = await fundAndCommit(db, [
            db.update(schema.bursaOrders)
              .set({ remaining: sql`${schema.bursaOrders.remaining} - ${fill}`, escrowGold: sql`${schema.bursaOrders.escrowGold} - ${fill * bid.price}` })
              .where(and(eq(schema.bursaOrders.id, bid.id), gte(schema.bursaOrders.remaining, fill), gte(schema.bursaOrders.escrowGold, fill * bid.price)))
              .returning({ id: schema.bursaOrders.id }),
            db.update(schema.payoutLedger).set({ amount: sharesLeft - fill })
              .where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`)),
            sellerTaxCarryStmt(db, me.id, taxQuote),
          ], [`${fillKey}:seller`, `${fillKey}:shares`, ...(tax > 0 ? [`${fillKey}:tax`] : [])]);
          if ((casRows as { id: number }[]).length === 0) {
            await voidPayoutIntentForce(db, `${fillKey}:seller`);
            await voidPayoutIntentForce(db, `${fillKey}:shares`);
            if (tax > 0) await voidPayoutIntentForce(db, `${fillKey}:tax`);
            continue;
          }
          if (tax > 0) await creditViaLedger(db, `${fillKey}:tax`, me.id, tax, `tax:${me.countryId ?? 0}`);
          await faultPoint(db, "fill.afterCasBeforeCredit");
          await creditViaLedger(db, `${fillKey}:seller`, me.id, tradeCost - tax, "gold");
          await db.insert(schema.shareHoldings).values({ citizenId: bid.citizenId, companyId: company.id, qty: 0, acquiredDay: gameDay() })
            .onConflictDoUpdate({ target: [schema.shareHoldings.citizenId, schema.shareHoldings.companyId], set: { acquiredDay: gameDay() } });
          await creditViaLedger(db, `${fillKey}:shares`, bid.citizenId, fill, `shares:${company.id}`);
          await moveLots(db, me.id, bid.citizenId, company.id, fill);
          sharesLeft -= fill;
          filledBuyers.add(bid.citizenId);
          filledQty.set(bid.citizenId, (filledQty.get(bid.citizenId) ?? 0) + fill);
          filledValue.set(bid.citizenId, (filledValue.get(bid.citizenId) ?? 0) + tradeCost);
          await logEvent(db, "bursa", `${me.name} menjual ${fill} saham ${company.name} seharga ${bid.price} gold per lembar.`, me.id, { price: bid.price, companyId: company.id, qty: fill, buyerId: bid.citizenId, sellerId: me.id });
        }
        await faultPoint(db, "fill.afterFillsBeforeResting");
        if (sharesLeft > 0) {
          await db.batch([
            db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0))),
            db.insert(schema.bursaOrders).values({
              citizenId: me.id, companyId: company.id, side: "ask", price: args.price,
              qty: args.qty, remaining: sharesLeft, escrowGold: 0, escrowShares: sharesLeft, sellerCountryId: me.countryId,
            }),
          ] as never);
        } else {
          await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0)));
        }
      }
      // Misi Harian "Investor Pemula": anyone whose bid actually filled —
      // the placer crossing the book, or a resting bidder filled by an ask —
      // bought shares.
      for (const buyerId of filledBuyers) if ((filledValue.get(buyerId) ?? 0) >= 25) await bumpMission(db, buyerId, "invest", 1);
      // Pencapaian Investor/Bandar Saham: the same fills, counted in shares.
      let myAchN = "";
      for (const [buyerId, qty] of filledQty) {
        const unlocked = await bumpAchievement(db, buyerId, { shares: qty });
        if (buyerId === me.id) myAchN = unlockNotice(unlocked);
      }
      // A seller's gold balance may have grown — snapshot thresholds re-check.
      if (args.side === "ask") myAchN += unlockNotice(await evaluateAchievements(db, me.id));
      ctx.invalidateQueries();
      // Run63: state the fill honestly — "terpasang" alone read as
      // resting even when the order filled in full against the book.
      // Ask side tracks sharesLeft, bid side remaining — filledQty is
      // the one counter both sides maintain (placer for bids, resting
      // buyers for asks).
      const filledShares = args.side === "bid"
        ? filledQty.get(me.id) ?? 0
        : [...filledQty.values()].reduce((t, v) => t + v, 0);
      const restingShares = args.qty - filledShares;
      const fillNote = filledShares <= 0
        ? "belum terisi, menunggu lawan di buku order"
        : restingShares <= 0
          ? `terisi penuh ${filledShares} lembar seketika`
          : `terisi ${filledShares} lembar seketika, sisa ${restingShares} lembar terpasang di buku order`;
      return done(`Order Bursa ${args.side === "bid" ? "bid (beli)" : "ask (jual)"} ${args.qty} saham ${company.name} @ ${args.price} gold: ${fillNote}.${myAchN}`);
    },
  }),

  cancelBursaOrder: defineAction("cancelBursaOrder", {
    description: "Cancels your open Bursa order and returns its escrow.",
    request: tokenReq.extend({ orderId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await rateGate(db, me);
      await settleSharePipeline(db);
      const reloadedCancel = await loadCitizen(db, me.id);
      if (reloadedCancel) me = reloadedCancel.row;
      const [order] = await db.select().from(schema.bursaOrders).where(eq(schema.bursaOrders.id, args.orderId));
      if (!order) throw new Error("Order tidak ditemukan.");
      if (order.citizenId !== me.id) throw new Error("Bukan ordermu.");
      if (order.remaining <= 0) throw new Error("Order sudah terisi penuh.");
      if (order.side === "bid" && order.escrowGold > 0) await recordPayoutIntent(db, `cancel:bursa:${order.id}`, me.id, order.escrowGold, "gold");
      if (order.side === "ask" && order.escrowShares > 0) await recordPayoutIntent(db, `cancel:bursa:${order.id}`, me.id, order.escrowShares, `shares:${order.companyId}`);
      const [claimedRows] = await fundAndCommit(db, [
        db.update(schema.bursaOrders).set({ remaining: 0, escrowGold: 0, escrowShares: 0 })
          .where(and(eq(schema.bursaOrders.id, order.id), eq(schema.bursaOrders.remaining, order.remaining), eq(schema.bursaOrders.escrowGold, order.escrowGold), eq(schema.bursaOrders.escrowShares, order.escrowShares)))
          .returning({ id: schema.bursaOrders.id }),
      ], [`cancel:bursa:${order.id}`]);
      if ((claimedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `cancel:bursa:${order.id}`); throw new Error("Order itu baru saja terisi — escrow tidak digandakan."); }
      await faultPoint(db, "expiry.afterCas");
      if (order.side === "bid" && order.escrowGold > 0) await creditViaLedger(db, `cancel:bursa:${order.id}`, me.id, order.escrowGold, "gold");
      if (order.side === "ask" && order.escrowShares > 0) await creditViaLedger(db, `cancel:bursa:${order.id}`, me.id, order.escrowShares, `shares:${order.companyId}`);
      ctx.invalidateQueries();
      return done("Order Bursa dibatalkan — escrow dikembalikan.");
    },
  }),

  // ---------------- KNC crypto ----------------
  buyRig: defineAction("buyRig", {
    description: "Buys a KNC mining rig for 50 gold.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membeli rig tambang");
      if (me.rigs >= 50) throw new Error("Batas 50 rig per warga.");
      if (me.gold < 50) throw new Error("Satu rig tambang berharga 50 gold.");
      // Run 32 (report 07): conditional debit+grant, never absolute.
      const rigRows = await db.update(schema.citizens)
        .set({ gold: sql`${schema.citizens.gold} - 50`, rigs: sql`${schema.citizens.rigs} + 1` })
        .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, 50), sql`${schema.citizens.rigs} < 50`))
        .returning({ id: schema.citizens.id });
      if (rigRows.length === 0) throw new Error("Gold/rig berubah — pembelian rig dibatalkan, tidak ada gold terbakar.");
      ctx.invalidateQueries();
      return done(`Rig #${me.rigs + 1} terpasang. Setiap putaran tambang membakar 10 Listrik per rig dan mencetak 1 KNC per rig.`);
    },
  }),

  mineKnc: defineAction("mineKnc", {
    description: "Runs your rigs: burns player-made Electricity from your inventory, mints KNC. No NPC price — KNC is worth what the order book says.",
    request: tokenReq.extend({ runs: z.number().int().positive().max(50).optional() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menambang KNC");
      if (me.rigs <= 0) throw new Error("Kamu tidak punya rig tambang.");
      const inv = await getInventory(db, me.id);
      const listrik = inv["listrik"] ?? 0;
      const maxRuns = Math.min(me.rigs, Math.floor(listrik / 10));
      if (args.runs !== undefined && args.runs > maxRuns) throw new Error(`Kamu meminta ${args.runs} putaran, maksimum sekarang ${maxRuns} (${me.rigs} rig, ${listrik} Listrik) — tidak ada pemotongan diam-diam.`);
      const runs = args.runs ?? maxRuns;
      // Run 28: 60s mining cooldown — 50 rigs no longer mint
      // 50 KNC per 400ms rate-gate tick.
      if (me.lastMineAt > 0 && now() - me.lastMineAt < 60_000) throw new Error(`Rig sedang mendingin — tambang lagi dalam ${Math.ceil((me.lastMineAt + 60_000 - now()) / 1000)} detik (jeda tambang 60 detik).`);
      if (runs <= 0) throw new Error("Menambang membakar 10 Listrik per rig, dan Listrik di inventarismu tidak cukup. Jalurnya: pemilik Pabrik Listrik menarik Listrik dari stok perusahaannya ke inventaris (tab Perusahaan → Tarik stok), lalu memasangnya di pasar — beli dari sana, atau tarik dari Pabrikmu sendiri.");
      // Run 31 (report 06): Listrik burn + cooldown stamp + KNC mint
      // in ONE batch — crash can no longer burn Listrik/cooldown
      // without the mint. Burn is evidence-guarded on the cooldown
      // CAS value; stamp+mint CAS is last.
      const mineAt = now();
      const [, mineCas] = await db.batch([
        db.run(sql`UPDATE inventory SET qty = qty - ${runs * 10}
          WHERE citizen_id = ${me.id} AND item = 'listrik' AND qty >= ${runs * 10}
            AND EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND last_mine_at = ${me.lastMineAt})`),
        // Run 32 (report 07): mint is gated on the Listrik burn
        // actually changing a row, not only on the cooldown stamp.
        db.update(schema.citizens).set({ lastMineAt: mineAt, kncMilli: sql`${schema.citizens.kncMilli} + ${runs * 1000}` })
          .where(and(eq(schema.citizens.id, me.id), eq(schema.citizens.lastMineAt, me.lastMineAt), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
      ]);
      if ((mineCas as unknown[]).length === 0) throw new Error("Rig berubah bersamaan — penambangan dibatalkan tanpa membakar Listrik, coba lagi.");
      await logEvent(db, "knc", `${me.name} menambang ${runs} KNC, membakar ${runs * 10} Listrik.`, me.id);
      if (runs >= 5) await bumpMission(db, me.id, "knc", 1);
      const achN = unlockNotice(await bumpAchievement(db, me.id, { kncMilli: runs * 1000 }));
      ctx.invalidateQueries();
      return done(`Menambang ${runs} KNC. Total pasokan hanya tumbuh dengan cara ini — rig dan listrik, tidak ada yang lain.${achN}`);
    },
  }),

  placeKncOrder: defineAction("placeKncOrder", {
    description: "Places a limit bid or ask on the pure player KNC order book, priced in gold.",
    request: tokenReq.extend({
      side: z.enum(["bid", "ask"]),
      price: z.number().int().positive().max(1000000),
      qtyKnc: z.number().int().positive().max(100000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await rateGate(db, me);
      assertFree(me);
      await assertGrounded(db, me.id, "Bermain di buku order KNC");
      await settleSharePipeline(db);
      // Run 26 P1: reload after the pipeline — benefit/dividend/expiry
      // credits it just paid must never be overwritten by a stale row.
      const reloadedOrder = await loadCitizen(db, me.id);
      if (reloadedOrder) me = reloadedOrder.row;
      const myKncOpen = await db.select().from(schema.kncOrders).where(and(eq(schema.kncOrders.citizenId, me.id), gt(schema.kncOrders.remainingMilli, 0)));
      const myBursaOpenCount = await db.select().from(schema.bursaOrders).where(and(eq(schema.bursaOrders.citizenId, me.id), gt(schema.bursaOrders.remaining, 0)));
      if (myKncOpen.length + myBursaOpenCount.length >= 20) throw new Error("Batas 20 order terbuka per warga (Bursa + KNC digabung) — batalkan order lama dulu.");
      const kncInv = await getInventory(db, me.id);
      const kncPass = (kncInv["traderpass"] ?? 0) > now();
      const kncTaxRate = 0.01; // seller's Trader Pass halves per fill below
      const qtyMilli = args.qtyKnc * 1000;
      let remaining = qtyMilli;
      const filledBuyers = new Set<number>();
      const filledKncMilli = new Map<number, number>();
      const goldGainers = new Set<number>();
      if (args.side === "bid") {
        const escrow = args.price * args.qtyKnc;
        if (me.gold < escrow) throw new Error(`Bid itu butuh ${escrow} gold sebagai escrow.`);
        // Run 30 (report 06 F1): conditional escrow debit + per-fill
        // ledger/CAS, same pattern as Bursa — no absolute gold/KNC
        // writes overwriting concurrent credits.
        const placerKey = `placer-escrow:knc-bid:${me.id}:${now()}:${nonce8()}:${escrow}`;
        await recordPayoutIntent(db, placerKey, me.id, escrow, "gold");
        const [escrowDebited] = await fundAndCommit(db, [
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${escrow}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, escrow))).returning({ id: schema.citizens.id }),
        ], [placerKey]);
        if ((escrowDebited as unknown[]).length === 0) { await voidPayoutIntentForce(db, placerKey); throw new Error(`Bid itu butuh ${escrow} gold sebagai escrow — gold berubah.`); }
        await faultPoint(db, "fill.afterEscrowDebit");
        let kncEscrowLeft = escrow;
        const asks = await db
          .select()
          .from(schema.kncOrders)
          .where(and(eq(schema.kncOrders.side, "ask"), gt(schema.kncOrders.remainingMilli, 0)))
          .orderBy(asc(schema.kncOrders.price), asc(schema.kncOrders.id));
        let refundTotal = 0;
        for (const ask of asks) {
          if (remaining <= 0 || ask.price > args.price) break;
          if (ask.citizenId === me.id) continue;
          const fill = Math.min(remaining, ask.remainingMilli);
          const fillKnc = fill / 1000;
          const cost = Math.max(1, Math.ceil((ask.price * fill) / 1000));
          const taxRateApplied = (await hasTraderPass(db, ask.citizenId)) ? kncTaxRate / 2 : kncTaxRate;
          const taxQuote = await sellerTaxQuote(db, ask.citizenId, cost, taxRateApplied);
          const tax = taxQuote.tax;
          const fillKey = `kncbook:${ask.id}:${me.id}:${now()}:${nonce8()}:${fill}`;
          await recordPayoutIntent(db, `${fillKey}:seller`, ask.citizenId, cost - tax, "gold");
          await recordPayoutIntent(db, `${fillKey}:knc`, me.id, fill, "kncMilli");
          if (tax > 0) await recordPayoutIntent(db, `${fillKey}:tax`, ask.citizenId, tax, `tax:${ask.sellerCountryId ?? 0}`);
          const [casRows] = await fundAndCommit(db, [
            db.update(schema.kncOrders).set({ remainingMilli: sql`${schema.kncOrders.remainingMilli} - ${fill}` })
              .where(and(eq(schema.kncOrders.id, ask.id), gte(schema.kncOrders.remainingMilli, fill)))
              .returning({ id: schema.kncOrders.id }),
            db.update(schema.payoutLedger).set({ amount: kncEscrowLeft + refundTotal - cost })
              .where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`)),
            sellerTaxCarryStmt(db, ask.citizenId, taxQuote),
          ], [`${fillKey}:seller`, `${fillKey}:knc`, ...(tax > 0 ? [`${fillKey}:tax`] : [])]);
          if ((casRows as { id: number }[]).length === 0) {
            await voidPayoutIntentForce(db, `${fillKey}:seller`);
            await voidPayoutIntentForce(db, `${fillKey}:knc`);
            if (tax > 0) await voidPayoutIntentForce(db, `${fillKey}:tax`);
            continue;
          }
          if (tax > 0) await creditViaLedger(db, `${fillKey}:tax`, ask.citizenId, tax, `tax:${ask.sellerCountryId ?? 0}`);
          refundTotal += Math.ceil((args.price * fill) / 1000) - cost;
          kncEscrowLeft -= Math.ceil((args.price * fill) / 1000);
          await faultPoint(db, "fill.afterCasBeforeCredit");
          await creditViaLedger(db, `${fillKey}:seller`, ask.citizenId, cost - tax, "gold");
          await creditViaLedger(db, `${fillKey}:knc`, me.id, fill, "kncMilli");
          remaining -= fill;
          filledBuyers.add(me.id);
          filledKncMilli.set(me.id, (filledKncMilli.get(me.id) ?? 0) + fill);
          goldGainers.add(ask.citizenId);
          await logEvent(db, "knc-trade", `${me.name} membeli ${fillKnc} KNC seharga ${ask.price} gold per KNC.`, me.id, { price: ask.price, qty: fillKnc, qtyMilli: fill, buyerId: me.id, sellerId: ask.citizenId });
        }
        await faultPoint(db, "fill.afterFillsBeforeResting");
        if (remaining > 0) {
          await db.batch([
            db.update(schema.payoutLedger).set({ amount: refundTotal })
              .where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0))),
            db.insert(schema.kncOrders).values({
              citizenId: me.id, side: "bid", price: args.price, qtyMilli,
              remainingMilli: remaining, escrowGold: Math.ceil((args.price * remaining) / 1000),
            }),
          ] as never);
        }
        if (refundTotal > 0) await creditViaLedger(db, placerKey, me.id, refundTotal, "gold");
        else await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0)));
      } else {
        if (me.kncMilli < qtyMilli) throw new Error(`Kamu memegang ${me.kncMilli / 1000} KNC.`);
        const placerKey = `placer-escrow:knc-ask:${me.id}:${now()}:${nonce8()}:${qtyMilli}`;
        await recordPayoutIntent(db, placerKey, me.id, qtyMilli, "kncMilli");
        const [kncDebited] = await fundAndCommit(db, [
          db.update(schema.citizens).set({ kncMilli: sql`${schema.citizens.kncMilli} - ${qtyMilli}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.kncMilli, qtyMilli))).returning({ id: schema.citizens.id }),
        ], [placerKey]);
        if ((kncDebited as unknown[]).length === 0) { await voidPayoutIntentForce(db, placerKey); throw new Error("KNC berubah — ask dibatalkan, tidak ada KNC terbakar."); }
        await faultPoint(db, "fill.afterEscrowDebit");
        const bids = await db
          .select()
          .from(schema.kncOrders)
          .where(and(eq(schema.kncOrders.side, "bid"), gt(schema.kncOrders.remainingMilli, 0)))
          .orderBy(desc(schema.kncOrders.price), asc(schema.kncOrders.id));
        for (const bid of bids) {
          if (remaining <= 0 || bid.price < args.price) break;
          if (bid.citizenId === me.id) continue;
          const fill = Math.min(remaining, bid.remainingMilli);
          const fillKnc = fill / 1000;
          const cost = Math.max(1, Math.ceil((bid.price * fill) / 1000));
          const taxRateApplied = kncPass ? kncTaxRate / 2 : kncTaxRate;
          const taxQuote = await sellerTaxQuote(db, me.id, cost, taxRateApplied);
          const tax = taxQuote.tax;
          const fillKey = `kncbook:${bid.id}:${me.id}:${now()}:${nonce8()}:${fill}`;
          await recordPayoutIntent(db, `${fillKey}:seller`, me.id, cost - tax, "gold");
          await recordPayoutIntent(db, `${fillKey}:knc`, bid.citizenId, fill, "kncMilli");
          if (tax > 0) await recordPayoutIntent(db, `${fillKey}:tax`, me.id, tax, `tax:${me.countryId ?? 0}`);
          const [casRows] = await fundAndCommit(db, [
            db.update(schema.kncOrders)
              .set({ remainingMilli: sql`${schema.kncOrders.remainingMilli} - ${fill}`, escrowGold: sql`${schema.kncOrders.escrowGold} - ${cost}` })
              .where(and(eq(schema.kncOrders.id, bid.id), gte(schema.kncOrders.remainingMilli, fill), gte(schema.kncOrders.escrowGold, cost)))
              .returning({ id: schema.kncOrders.id }),
            db.update(schema.payoutLedger).set({ amount: remaining - fill })
              .where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`)),
            sellerTaxCarryStmt(db, me.id, taxQuote),
          ], [`${fillKey}:seller`, `${fillKey}:knc`, ...(tax > 0 ? [`${fillKey}:tax`] : [])]);
          if ((casRows as { id: number }[]).length === 0) {
            await voidPayoutIntentForce(db, `${fillKey}:seller`);
            await voidPayoutIntentForce(db, `${fillKey}:knc`);
            if (tax > 0) await voidPayoutIntentForce(db, `${fillKey}:tax`);
            continue;
          }
          if (tax > 0) await creditViaLedger(db, `${fillKey}:tax`, me.id, tax, `tax:${me.countryId ?? 0}`);
          await faultPoint(db, "fill.afterCasBeforeCredit");
          await creditViaLedger(db, `${fillKey}:seller`, me.id, cost - tax, "gold");
          await creditViaLedger(db, `${fillKey}:knc`, bid.citizenId, fill, "kncMilli");
          filledBuyers.add(bid.citizenId);
          filledKncMilli.set(bid.citizenId, (filledKncMilli.get(bid.citizenId) ?? 0) + fill);
          remaining -= fill;
          await logEvent(db, "knc-trade", `${me.name} menjual ${fillKnc} KNC seharga ${bid.price} gold per KNC.`, me.id, { price: bid.price, qty: fillKnc, qtyMilli: fill, buyerId: bid.citizenId, sellerId: me.id });
        }
        await faultPoint(db, "fill.afterFillsBeforeResting");
        if (remaining > 0) {
          await db.batch([
            db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0))),
            db.insert(schema.kncOrders).values({
              citizenId: me.id, side: "ask", price: args.price, qtyMilli,
              remainingMilli: remaining, escrowGold: 0, sellerCountryId: me.countryId,
            }),
          ] as never);
        } else {
          await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, placerKey), eq(schema.payoutLedger.paidAt, 0)));
        }
      }
      // Misi Harian "Penambang KNC": buying KNC on the book counts too —
      // for the crossing placer and for resting bidders an ask filled.
      for (const buyerId of filledBuyers) if ((filledKncMilli.get(buyerId) ?? 0) >= 5000) await bumpMission(db, buyerId, "knc", 1);
      // Pencapaian: KNC fills move gold to sellers — re-check their snapshot
      // thresholds (Juragan/Konglomerat read the live gold balance).
      if (args.side === "ask") goldGainers.add(me.id);
      let myAchN = "";
      for (const gainerId of goldGainers) {
        const unlocked = await evaluateAchievements(db, gainerId);
        if (gainerId === me.id) myAchN = unlockNotice(unlocked);
      }
      ctx.invalidateQueries();
      // Run63: same honest fill note as Bursa (self-match is skipped,
      // so a crossing own order rests — the message now says so).
      const filledMilli = qtyMilli - remaining;
      const fmtKnc = (milli: number) => `${milli / 1000}`.replace(".", ",");
      const kncFillNote = filledMilli <= 0
        ? "belum terisi, menunggu lawan di buku order (ordermu sendiri tidak pernah di-match)"
        : remaining <= 0
          ? `terisi penuh ${fmtKnc(filledMilli)} KNC seketika`
          : `terisi ${fmtKnc(filledMilli)} KNC seketika, sisa ${fmtKnc(remaining)} KNC terpasang di buku order`;
      return done(`Order KNC ${args.side === "bid" ? "bid (beli)" : "ask (jual)"} ${args.qtyKnc} KNC @ ${args.price} gold: ${kncFillNote}.${myAchN}`);
    },
  }),

  cancelKncOrder: defineAction("cancelKncOrder", {
    description: "Cancels your open KNC order and returns its escrow (gold for bids, KNC for asks).",
    request: tokenReq.extend({ orderId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      await settleSharePipeline(db);
      const [order] = await db.select().from(schema.kncOrders).where(eq(schema.kncOrders.id, args.orderId));
      if (!order) throw new Error("Order tidak ditemukan.");
      if (order.citizenId !== me.id) throw new Error("Bukan ordermu.");
      if (order.remainingMilli <= 0) throw new Error("Order sudah terisi penuh.");
      if (order.side === "bid") await recordPayoutIntent(db, `cancel:knc:${order.id}`, me.id, order.escrowGold, "gold");
      else await recordPayoutIntent(db, `cancel:knc:${order.id}`, me.id, order.remainingMilli, "kncMilli");
      const [claimedKncRows] = await fundAndCommit(db, [
        db.update(schema.kncOrders).set({ remainingMilli: 0, escrowGold: 0 })
          .where(and(eq(schema.kncOrders.id, order.id), eq(schema.kncOrders.remainingMilli, order.remainingMilli), eq(schema.kncOrders.escrowGold, order.escrowGold)))
          .returning({ id: schema.kncOrders.id }),
      ], [`cancel:knc:${order.id}`]);
      if ((claimedKncRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `cancel:knc:${order.id}`); throw new Error("Order itu baru saja terisi — escrow tidak digandakan."); }
      await faultPoint(db, "expiry.afterCas");
      if (order.side === "bid") await creditViaLedger(db, `cancel:knc:${order.id}`, me.id, order.escrowGold, "gold");
      else await creditViaLedger(db, `cancel:knc:${order.id}`, me.id, order.remainingMilli, "kncMilli");
      ctx.invalidateQueries();
      return done("Order KNC dibatalkan — escrow dikembalikan.");
    },
  }),

  darkMarketBuy: defineAction("darkMarketBuy", {
    description: "Buys dark-market goods with KNC only: Adrenal Shot, Serotonin, Blackout Kit, or a 24h Trader Pass (halves your seller-side Pasar/Bursa/KNC sale tax at fill time; direct trade tax is 0% so the pass does nothing there).",
    request: tokenReq.extend({ item: z.enum(["adrenal", "serotonin", "blackout", "traderpass"]) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      if (args.item === "blackout") {
        if (me.hospitalUntil > now()) throw new Error("Kamu di rumah sakit — pasar gelap tidak menjangkau bangsal.");
      } else assertFree(me);
      await rateGate(db, me);
      if (args.item !== "blackout") await assertGrounded(db, me.id, "Pasar gelap");
      const landedDark = await loadCitizen(db, me.id);
      if (landedDark) me = landedDark.row;
      const prices: Record<string, number> = { adrenal: 3, serotonin: 2, blackout: 5, traderpass: 2 };
      const costMilli = prices[args.item]! * 1000;
      if (me.kncMilli < costMilli) throw new Error(`Pasar gelap meminta ${prices[args.item]} KNC — kamu memegang ${me.kncMilli / 1000}.`);
      if (args.item === "traderpass") {
        const inv0 = await getInventory(db, me.id);
        if ((inv0["traderpass"] ?? 0) > now() + 6 * DAY) throw new Error("Trader Pass-mu masih berlaku lebih dari 6 hari — penumpukan dibatasi maks 7 hari dari sekarang.");
      }
      // Run 30 (report 02 N3): KNC debit + grant ONE batch — crash
      // can no longer burn KNC without the goods (or grant free).
      const debitStmt = db.update(schema.citizens).set({ kncMilli: sql`${schema.citizens.kncMilli} - ${costMilli}` })
        .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.kncMilli, costMilli), sql`changes() > 0`)).returning({ id: schema.citizens.id });
      if (args.item === "traderpass") {
        // Run35 F3: expiry computed IN SQL from the stored row
        // (max(qty,now)+1d) so parallel buys stack correctly and
        // the 6-day predicate is enforced on the live expiry.
        const darkResults = await db.batch([
          db.run(sql`INSERT INTO inventory (citizen_id, item, qty)
            SELECT ${me.id}, 'traderpass', ${now() + DAY}
            WHERE EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND knc_milli >= ${costMilli})
              AND COALESCE((SELECT qty FROM inventory WHERE citizen_id = ${me.id} AND item = 'traderpass'), 0) <= ${now() + 6 * DAY}
            ON CONFLICT(citizen_id, item) DO UPDATE SET qty = max(qty, ${now()}) + ${DAY}
            RETURNING citizen_id`),
          debitStmt,
        ] as never) as unknown[];
        if ((darkResults[0] as unknown[]).length === 0 || (darkResults[1] as unknown[]).length === 0) {
          throw new Error("Trader Pass ditolak — tumpukan maks 7 hari atau KNC kurang. Tidak ada KNC terpotong.");
        }
        ctx.invalidateQueries();
        return done("Trader Pass aktif +24 jam (maks menumpuk 7 hari): pajak penjualanmu di Pasar, Bursa, dan KNC menjadi setengah. KNC-nya dibakar ke lubang diskon.");
      }
      const darkResults = await db.batch([
        db.run(sql`INSERT INTO inventory (citizen_id, item, qty)
          SELECT ${me.id}, ${args.item}, 1
          WHERE EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND knc_milli >= ${costMilli})
          ON CONFLICT(citizen_id, item) DO UPDATE SET qty = qty + 1
          RETURNING citizen_id`),
        debitStmt,
      ] as never) as unknown[];
      if ((darkResults[0] as unknown[]).length === 0 || (darkResults[1] as unknown[]).length === 0) {
        throw new Error("KNC kurang — tidak ada yang terpotong.");
      }
      await faultPoint(db, "dark.afterGrantBeforeDebit"); // Run36: grant+debit one batch, post-commit sandbox probe
      await logEvent(db, "knc", `${me.name} membeli sesuatu di pasar gelap. Tidak ada yang melihat apa.`, me.id);
      ctx.invalidateQueries();
      return done(`Membeli 1 × ${args.item} seharga ${prices[args.item]} KNC. Barang itu ada di inventarismu.`);
    },
  }),

  placeBounty: defineAction("placeBounty", {
    description: "Places an anonymous KNC bounty on a citizen (total active cap 50 KNC per target, 7-day expiry with full escrow refund); whoever hospitalises them collects it — except the placer, who can never collect their own bounty.",
    request: tokenReq.extend({
      targetId: z.number().int().positive(),
      amountKnc: z.number().int().positive().max(50),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Memasang hadiah buruan");
      if (args.targetId === me.id) throw new Error("Hadiah buruan atas dirimu sendiri hanyalah sandiwara.");
      const target = await loadCitizen(db, args.targetId);
      if (!target) throw new Error("Target tidak ditemukan.");
      // Run68 (report 06): sweep expired bounties inside this action
      // so a stale escrow refunds now (and can fund this placement),
      // not only on the next world poll.
      await expireStaleBounties(db);
      const cost = args.amountKnc * 1000;
      const [freshMe] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, me.id));
      if ((freshMe?.kncMilli ?? me.kncMilli) < cost) throw new Error("KNC kurang.");
      const activeOnTarget = await db.select().from(schema.bounties).where(and(eq(schema.bounties.targetId, args.targetId), eq(schema.bounties.active, 1)));
      const activeTotal = activeOnTarget.filter((b) => b.expiresAt > now() || (b.expiresAt === 0 && b.createdAt.getTime() >= now() - 7 * DAY)).reduce((t, b) => t + b.amountMilli, 0);
      if (activeTotal + cost > 50_000) throw new Error(`Total hadiah buruan aktif atas warga itu dibatasi 50 KNC (sekarang ${activeTotal / 1000} KNC).`);
      // Run 26 M6/F6: expired-but-unsettled rows never block the placer.
      const myActive = (await db.select().from(schema.bounties).where(and(eq(schema.bounties.placerId, me.id), eq(schema.bounties.active, 1))))
        .filter((b) => b.expiresAt > now() || (b.expiresAt === 0 && b.createdAt.getTime() >= now() - 7 * DAY));
      if (myActive.length >= 5) throw new Error("Batas 5 hadiah buruan aktif per pemasang.");
      if (myActive.reduce((t, b) => t + b.amountMilli, 0) + cost > 100_000) throw new Error("Total hadiah buruan aktifmu dibatasi 100 KNC.");
      // Run 30: debit + bounty insert ONE batch.
      const bountyExpiresAt = now() + 7 * DAY;
      // Run 31: bounty insert evidence-guarded on KNC funds, debit
      // LAST — a broke placer creates no collectable bounty.
      // Run 34 F1: insert first gated on funds+caps, debit gated on
      // the insert — cap rejection burns zero KNC.
      const bountyResults = await db.batch([
        db.run(sql`INSERT INTO bounties (placer_id, target_id, amount_milli, active, expires_at, created_at)
          SELECT ${me.id}, ${args.targetId}, ${cost}, 1, ${bountyExpiresAt}, ${now()}
          WHERE EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND knc_milli >= ${cost})
            AND COALESCE((SELECT SUM(amount_milli) FROM bounties WHERE target_id = ${args.targetId} AND active = 1 AND (expires_at > ${now()} OR (expires_at = 0 AND created_at >= ${now() - 7 * DAY}))), 0) + ${cost} <= 50000
            AND (SELECT COUNT(*) FROM bounties WHERE placer_id = ${me.id} AND active = 1 AND (expires_at > ${now()} OR (expires_at = 0 AND created_at >= ${now() - 7 * DAY}))) < 5
            AND COALESCE((SELECT SUM(amount_milli) FROM bounties WHERE placer_id = ${me.id} AND active = 1 AND (expires_at > ${now()} OR (expires_at = 0 AND created_at >= ${now() - 7 * DAY}))), 0) + ${cost} <= 100000
          RETURNING id`),
        db.update(schema.citizens).set({ kncMilli: sql`${schema.citizens.kncMilli} - ${cost}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.kncMilli, cost), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
      ] as never) as unknown[];
      if ((bountyResults[0] as unknown[]).length === 0 || (bountyResults[1] as unknown[]).length === 0) {
        throw new Error("Hadiah buruan ditolak — batas aktif atau saldo KNC berubah. Tidak ada KNC terpotong.");
      }
      await faultPoint(db, "bounty.afterInsertBeforeDebit"); // Run36: insert+debit are one batch; this fires only post-commit in sandbox
      await logEvent(db, "knc", `Hadiah buruan anonim sebesar ${args.amountKnc} KNC muncul atas ${target.row.name}.`);
      ctx.invalidateQueries();
      return done(`Hadiah buruan terpasang secara anonim selama 7 hari. Namamu tidak ada di mana pun padanya; kamu bisa membatalkannya (KNC kembali) atau membiarkannya kedaluwarsa.`);
    },
  }),

  // ---------------- parties (factions) ----------------
  foundParty: defineAction("foundParty", {
    description: "Founds a party (your faction) at Level 10 for 50 gold.",
    request: tokenReq.extend({
      name: z.string().trim().min(3).max(40),
      abbr: z.string().trim().min(2).max(5),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me);
      await assertGrounded(db, me.id, "Mendirikan partai"); // Run51: not in airborne remote-access list // Run50: jail/hospital gate — press/party entry closed like casino/racing (finishing/leave/cancel/unsubscribe stay open)
      if (loaded.level < 10) throw new Error("Mendirikan partai butuh Level 10.");
      if (me.partyId) throw new Error("Kamu sudah berada di sebuah partai — keluar dulu.");
      if (me.gold < 50) throw new Error("Mendirikan partai berharga 50 gold.");
      assertValidOrgName(args.name);
      await assertOrgNameFree(db, args.name);
      const allParties = await db.select().from(schema.parties);
      if (allParties.some((x) => normName(x.abbr) === normName(args.abbr))) throw new Error("Singkatan partai itu sudah dipakai.");
      assertValidOrgName(args.abbr);
      await assertOrgNameFree(db, args.abbr);
      const partyDebited = await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - 50` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, 50))).returning({ id: schema.citizens.id });
      if (partyDebited.length === 0) throw new Error("Mendirikan partai berharga 50 gold.");
      let party: typeof schema.parties.$inferSelect | undefined;
      try {
        [party] = await db
          .insert(schema.parties)
          .values({ name: args.name, nameNorm: normName(args.name), abbr: args.abbr.toUpperCase(), leaderId: me.id, countryId: me.countryId })
          .returning();
      } catch (err) {
        await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} + 50` }).where(eq(schema.citizens.id, me.id));
        throw err;
      }
      if (!party) { await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} + 50` }).where(eq(schema.citizens.id, me.id)); throw new Error("Pendirian partai gagal."); }
      await db.update(schema.citizens).set({ partyId: party.id }).where(eq(schema.citizens.id, me.id));
      await logEvent(db, "party", `${me.name} mendirikan partai ${args.name} [${args.abbr.toUpperCase()}].`, me.id);
      ctx.invalidateQueries();
      return done(`${args.name} didirikan. Kamu memimpinnya; anggotanya adalah faksimu.`);
    },
  }),

  joinParty: defineAction("joinParty", {
    description: "Joins an existing party/faction.",
    request: tokenReq.extend({ partyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me);
      await assertGrounded(db, me.id, "Bergabung partai"); // Run51: not in airborne remote-access list // Run50: jail/hospital gate — press/party entry closed like casino/racing (finishing/leave/cancel/unsubscribe stay open)
      if (me.partyId) throw new Error("Keluar dari partaimu saat ini dulu.");
      const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, args.partyId));
      if (!party) throw new Error("Partai tidak ditemukan.");
      // Run56: targeted update, never whole-row saveCitizen(me) — the
      // assertGrounded settle above can credit a travel fare refund
      // (poison journey) to gold after `me` was loaded, and a stale
      // whole-row write would silently burn that refund.
      await db.update(schema.citizens).set({ partyId: party.id }).where(eq(schema.citizens.id, me.id));
      await logEvent(db, "party", `${me.name} bergabung dengan ${party.name}.`, me.id);
      ctx.invalidateQueries();
      return done(`Kamu bergabung dengan ${party.name}.`);
    },
  }),

  leaveParty: defineAction("leaveParty", {
    description: "Leaves your party (leaders hand leadership to the longest-serving member).",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      if (!me.partyId) throw new Error("Kamu tidak berada di partai mana pun.");
      const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, me.partyId));
      // Perang Partai: the leader cannot leave mid-war (that would force
      // succession or delete the party under a locked roster). Ordinary
      // members may leave — they simply stop being able to score.
      if (party && party.leaderId === me.id) {
        await settlePartyWars(db);
        const activeWar = await activePartyWarOf(db, party.id);
        if (activeWar) {
          throw new Error(`${party.name} sedang dalam Perang Partai aktif — ketua tidak bisa keluar partai sampai perang selesai (tab Perang, bagian Perang Partai).`);
        }
      }
      if (party && party.leaderId === me.id) {
        const members = await db.select().from(schema.citizens).where(eq(schema.citizens.partyId, party.id));
        const successor = members.filter((m) => m.id !== me.id).sort((a, b) => a.id - b.id)[0];
        if (successor) await db.update(schema.parties).set({ leaderId: successor.id }).where(eq(schema.parties.id, party.id));
        else await db.delete(schema.parties).where(eq(schema.parties.id, party.id));
      }
      // Run56: targeted update — settlePartyWars above can credit the
      // pot split/refund to the leader after `me` was loaded; a stale
      // whole-row saveCitizen(me) would burn that credit.
      await db.update(schema.citizens).set({ partyId: null }).where(eq(schema.citizens.id, me.id));
      ctx.invalidateQueries();
      return done("Kamu keluar dari partai.");
    },
  }),

  declarePartyWar: defineAction("declarePartyWar", {
    description: "As party leader, declares a 12-hour Perang Partai (party war) on a rival party: both parties need 3+ members, neither may already be at war, the same pair has a 48-hour cooldown after a settled war, and the 50 gold fee comes from your personal gold into the pot. Rosters snapshot at declaration; mug/hospitalise wins against snapshot rivals score, a 25-point lead wins immediately; a tie refunds the full 50 gold pot to the declaring leader, a win splits it equally among the winning roster (remainder distributed +1 to the first members, nothing burned).",
    request: tokenReq.extend({ rivalPartyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      const message = await declarePartyWarImpl(db, me, args.rivalPartyId);
      ctx.invalidateQueries();
      return done(message);
    },
  }),

  // ---------------- politics ----------------
  foundCountry: defineAction("foundCountry", {
    description: "Founds a country in the independent daerah you stand in: Level 10 + 100 gold, you name it and become its first president.",
    request: tokenReq.extend({
      name: z.string().trim().min(3).max(40),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#c9a227"),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mendirikan negara");
      const landedCountry = await loadCitizen(db, me.id);
      if (landedCountry) me = landedCountry.row;
      if (loaded.level < 10) throw new Error("Mendirikan negara butuh Level 10.");
      if (me.countryId) throw new Error("Kamu sudah warga sebuah negara — pendiri negara harus tanpa kewarganegaraan. (Presiden yang menjabat tidak bisa mendirikan negara kedua.)");
      const presiding = await db.select().from(schema.countries).where(eq(schema.countries.presidentId, me.id));
      if (presiding.length > 0) throw new Error("Kamu presiden yang sedang menjabat — satu negara per pendiri.");
      if (me.gold < 100) throw new Error("Mendirikan negara berharga 100 gold.");
      const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, me.regionId));
      if (!region) throw new Error("Daerah tidak dikenal.");
      await settleWars(db);
      const [regionFresh] = await db.select().from(schema.regions).where(eq(schema.regions.id, region.id));
      if (regionFresh?.countryId) throw new Error("Daerah ini sudah milik sebuah negara.");
      if (regionFresh && regionFresh.shieldUntil > now()) throw new Error("Daerah ini berpelindung pasca-perang/pemberontakan — pendirian negara menunggu pelindung berakhir.");
      const warHere = await db.select().from(schema.wars).where(and(eq(schema.wars.regionId, region.id), eq(schema.wars.status, "active")));
      if (warHere.length > 0) throw new Error("Daerah ini sedang berperang — pendirian negara menunggu perang selesai.");
      assertValidOrgName(args.name);
      await assertOrgNameFree(db, args.name);
      // Run 28: near-white country color reads as unfounded (white)
      // on the map — reserve it; founded daerah stay gold/colored.
      {
        const hex = args.color.replace("#", "");
        const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (lum > 210) throw new Error("Warna negara terlalu dekat putih (luminansi di atas 210 dari 255, mis. #EBEBEB ditolak) — daerah belum didirikan berwarna putih di peta, pilih warna yang jelas terlihat (emas/warna lain). Warna ini permanen sesudah pendirian.");
      }
      const cleanName = args.name.replace(/[\u200B-\u200D\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();
      // Run 29 (report 09 U3): debit FIRST with a committed refund
      // intent cleared on success — a crash can no longer leave a
      // free shielded orphan country with 100g treasury.
      const foundRefundKey = `found-country:${me.id}:${now()}`;
      await recordPayoutIntent(db, foundRefundKey, me.id, 100, "gold");
      const [foundingDebitedRows] = await fundAndCommit(db, [
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - 100` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, 100))).returning({ id: schema.citizens.id }),
      ], [foundRefundKey]);
      if ((foundingDebitedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, foundRefundKey); throw new Error("Mendirikan negara berharga 100 gold — goldmu tidak cukup."); }
      const [country] = await db
        .insert(schema.countries)
        .values({
          name: cleanName,
          nameNorm: normName(cleanName),
          founderId: me.id,
          presidentId: me.id,
          capitalRegionId: region.id,
          color: args.color,
          treasuryGold: 100, // founding fee seeds the treasury (Run 21) — policy/war are reachable from day one
        })
        .returning();
      if (!country) throw new Error("Pendirian negara gagal — 100 gold kembali lewat ledger.");
      await faultPoint(db, "founding.afterInsertBeforeClaim"); // Run35 W1 sandbox fault
      // Run35 W7: claim re-gates shield + active war inside the
      // statement — a shield/war appearing in the check->claim gap
      // is no longer overwritten by the founding shield.
      const claimedRegion = await db.update(schema.regions).set({ countryId: country.id, shieldUntil: now() + 7 * DAY }).where(and(eq(schema.regions.id, region.id), sql`${schema.regions.countryId} IS NULL`, lte(schema.regions.shieldUntil, now()), sql`NOT EXISTS (SELECT 1 FROM wars WHERE region_id = ${region.id} AND status = 'active')`)).returning({ id: schema.regions.id });
      if (claimedRegion.length === 0) {
        await db.delete(schema.countries).where(eq(schema.countries.id, country.id));
        await creditViaLedger(db, foundRefundKey, me.id, 100, "gold");
        throw new Error("Daerah itu baru saja diklaim negara lain — 100 gold dikembalikan.");
      }
      await db.batch([
        db.update(schema.citizens).set({ countryId: country.id, citizenshipAt: now() }).where(eq(schema.citizens.id, me.id)),
        db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, foundRefundKey), eq(schema.payoutLedger.paidAt, 0))),
      ] as never);
      await db.update(schema.parties).set({ countryId: country.id }).where(and(eq(schema.parties.leaderId, me.id), sql`${schema.parties.countryId} IS NULL`));
      for (const sup of await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, region.id))) {
        const claimedFound = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, sup.regionId), eq(schema.rebellionSupports.citizenId, sup.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
        if (claimedFound.length > 0) await creditViaLedger(db, `support-refund:${sup.uid || `${sup.regionId}:${sup.citizenId}:${sup.createdAt}`}`, sup.citizenId, 50, "gold");
      }
      await db.update(schema.regions).set({ rebellionPoints: 0 }).where(eq(schema.regions.id, region.id));
      await pruneSupportsOf(db, me.id); // founding prunes own stale supports elsewhere
      await logEvent(db, "country", `${me.name} mendirikan ${cleanName} di ${region.name} — daerah itu berubah emas di peta.`, me.id);
      // Pencapaian "Pendiri" reads the countries table at evaluation time.
      const achN = unlockNotice(await evaluateAchievements(db, me.id));
      ctx.invalidateQueries();
      return done(`${args.name} didirikan. Kamu presidennya; ${region.name} mengibarkan warnamu dan berpelindung 7 hari. Biaya pendirian 100 gold masuk kas negara — kas terisi juga dari separuh pajak perdagangan wargamu. Satukan 5 daerah untuk memenangkan peta.${achN}`);
    },
  }),

  takeCitizenship: defineAction("takeCitizenship", {
    description: "Takes citizenship of the country that owns the daerah you stand in.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mengambil kewarganegaraan");
      if (me.countryId && me.citizenshipAt > 0 && now() - me.citizenshipAt < 7 * DAY) {
        throw new Error(`Kamu baru berganti kewarganegaraan — jeda pindah negara 7 hari (${Math.ceil((me.citizenshipAt + 7 * DAY - now()) / DAY)} hari lagi).`);
      }
      const landedCitizen = await loadCitizen(db, me.id);
      if (landedCitizen) me = landedCitizen.row;
      const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, me.regionId));
      if (!region?.countryId) throw new Error("Daerah ini independen — tidak ada negara di sini untuk dimasuki.");
      if (me.countryId === region.countryId) throw new Error("Kamu sudah menjadi warga di sini.");
      if (me.countryId) {
        const [oldCountry] = await db.select().from(schema.countries).where(eq(schema.countries.id, me.countryId));
        if (oldCountry?.presidentId === me.id) throw new Error("Kamu presiden yang sedang menjabat — presiden tidak bisa pindah kewarganegaraan.");
        if (oldCountry) {
          const clear: Record<string, null> = {};
          if (oldCountry.ministerEconomyId === me.id) clear.ministerEconomyId = null;
          if (oldCountry.ministerForeignId === me.id) clear.ministerForeignId = null;
          if (oldCountry.ministerInteriorId === me.id) clear.ministerInteriorId = null;
          if (oldCountry.ministerDefenseId === me.id) clear.ministerDefenseId = null;
          if (Object.keys(clear).length > 0) await db.update(schema.countries).set(clear).where(eq(schema.countries.id, oldCountry.id));
        }
      }
      // Joining the owner country invalidates rebellion supports
      // against its regions.
      // Run 27: joining any country prunes all stale supports (refund).
      await pruneSupportsOf(db, me.id);
      // One active ballot per citizen: hopping invalidates this cycle's votes.
      const [wNow] = await db.select().from(schema.world);
      if (wNow) await db.delete(schema.votes).where(and(eq(schema.votes.cycle, wNow.cycle), eq(schema.votes.citizenId, me.id)));
      // Run56: targeted update — pruneSupportsOf above refunds 50 gold
      // per pruned rebellion support (and assertGrounded can refund a
      // poison fare) after `me` was loaded; a stale whole-row
      // saveCitizen(me) silently burned those refunds while deleting
      // the support escrow.
      await db.update(schema.citizens).set({ countryId: region.countryId }).where(eq(schema.citizens.id, me.id));
      await db.update(schema.citizens).set({ citizenshipAt: now() }).where(eq(schema.citizens.id, me.id));
      await db.update(schema.parties).set({ countryId: region.countryId }).where(and(eq(schema.parties.leaderId, me.id), sql`${schema.parties.countryId} IS NULL`));
      const [country] = await db.select().from(schema.countries).where(eq(schema.countries.id, region.countryId));
      await logEvent(db, "country", `${me.name} menjadi warga ${country?.name ?? "sebuah negara"}.`, me.id);
      ctx.invalidateQueries();
      return done(`Kamu kini warga ${country?.name ?? "negara itu"}. Suaramu di siklus pemilu ini di negara lama dibatalkan dan jabatan menteri lama dilepas. Kamu boleh memilih dalam pemilunya mulai Level 5.`);
    },
  }),

  appointMinister: defineAction("appointMinister", {
    description: "As president, appoints one of your citizens to a minister seat (economy/foreign/interior/defense).",
    request: tokenReq.extend({
      seat: z.enum(["economy", "foreign", "interior", "defense"]),
      citizenId: z.number().int().min(0),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mengangkat/berhentikan menteri");
      await settleElections(db);
      await assertElectionSettled(db);
      const country = await countryOfPresident(db, me);
      if (args.citizenId === 0) {
        // Explicit dismissal (Run 21): a rogue minister can be removed
        // without appointing a replacement.
        const field0 = {
          economy: "ministerEconomyId",
          foreign: "ministerForeignId",
          interior: "ministerInteriorId",
          defense: "ministerDefenseId",
        }[args.seat] as "ministerEconomyId" | "ministerForeignId" | "ministerInteriorId" | "ministerDefenseId";
        const seatLabel0 = { economy: "Ekonomi", foreign: "Luar Negeri", interior: "Dalam Negeri", defense: "Pertahanan" }[args.seat];
        if (!country) throw new Error("Hanya presiden yang sedang menjabat yang mencopot menteri.");
        if (!country[field0]) throw new Error(`Kursi Menteri ${seatLabel0} sudah kosong.`);
        await db.update(schema.countries).set({ [field0]: null }).where(eq(schema.countries.id, country.id));
        await logEvent(db, "country", `Presiden mencopot Menteri ${seatLabel0} di ${country.name}.`, me.id);
        ctx.invalidateQueries();
        return done(`Menteri ${seatLabel0} ${country.name} dicopot. Kursi kosong sampai kamu mengangkat pengganti.`);
      }
      if (!country) throw new Error("Hanya presiden yang sedang menjabat (dan masih warga negaranya) yang mengangkat menteri.");
      if (args.citizenId === me.id) throw new Error("Presiden tidak mengangkat dirinya sendiri sebagai menteri.");
      const target = await loadCitizen(db, args.citizenId);
      if (!target) throw new Error("Warga tidak ditemukan.");
      if (target.row.name.startsWith("UjiSeed")) throw new Error("Warga seed probe tidak bisa diangkat menteri.");
      if (target.row.countryId !== country.id) throw new Error("Menteri harus warga negaramu.");
      // Run 28: one citizen, one minister seat WORLDWIDE — clear
      // any seat they hold in another country first.
      for (const other of await db.select().from(schema.countries)) {
        if (other.id === country.id) continue;
        const clearOther: Record<string, null> = {};
        if (other.ministerEconomyId === args.citizenId) clearOther.ministerEconomyId = null;
        if (other.ministerForeignId === args.citizenId) clearOther.ministerForeignId = null;
        if (other.ministerInteriorId === args.citizenId) clearOther.ministerInteriorId = null;
        if (other.ministerDefenseId === args.citizenId) clearOther.ministerDefenseId = null;
        if (Object.keys(clearOther).length > 0) await db.update(schema.countries).set(clearOther).where(eq(schema.countries.id, other.id));
      }
      const field = {
        economy: "ministerEconomyId",
        foreign: "ministerForeignId",
        interior: "ministerInteriorId",
        defense: "ministerDefenseId",
      }[args.seat] as "ministerEconomyId" | "ministerForeignId" | "ministerInteriorId" | "ministerDefenseId";
      // One seat per citizen: clear any other seat they hold first.
      const seatFields = ["ministerEconomyId", "ministerForeignId", "ministerInteriorId", "ministerDefenseId"] as const;
      const patch: Record<string, number | null> = { [field]: args.citizenId };
      for (const f of seatFields) if (f !== field && country[f] === args.citizenId) patch[f] = null;
      await db.update(schema.countries).set(patch).where(eq(schema.countries.id, country.id));
      const seatLabel = { economy: "Ekonomi", foreign: "Luar Negeri", interior: "Dalam Negeri", defense: "Pertahanan" }[args.seat];
      await logEvent(db, "country", `${target.row.name} kini menjadi Menteri ${seatLabel} di ${country.name}.`, me.id);
      // Pencapaian "Menteri" for the appointee (their notice is the panel +
      // Chronicle; the reward is credited by the evaluation itself).
      await evaluateAchievements(db, args.citizenId);
      ctx.invalidateQueries();
      return done(`${target.row.name} diangkat menjadi Menteri ${seatLabel} di ${country.name}.`);
    },
  }),

  vote: defineAction("vote", {
    description: "Casts (or changes) your vote in the open ballot of your country's election.",
    request: tokenReq.extend({ choiceId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run51: jailed/hospitalised cannot vote (airborne voting stays remote-allowed)
      if (me.name.startsWith("UjiSeed")) throw new Error("Warga seed probe tidak bisa memilih langsung.");
      if (loaded.level < 5) throw new Error("Memilih terbuka mulai Level 5.");
      if (!me.countryId) throw new Error("Kamu tidak punya kewarganegaraan — ambil kewarganegaraan sebelum memilih.");
      await settleElections(db);
      const [w] = await db.select().from(schema.world);
      if (!w || w.ballot === "closed" || w.ballotEndsAt <= now()) throw new Error("Tidak ada ballot yang terbuka saat ini.");
      if (me.citizenshipAt > w.ballotEndsAt - DAY) throw new Error("Kewarganegaraanmu lebih baru dari pembukaan ballot ini — kamu boleh memilih mulai siklus berikutnya (anti hop-in alt).");
      await snapshotCandidates(db, w.cycle, w.ballot);
      const snapRows = await db.select().from(schema.electionCandidates).where(and(eq(schema.electionCandidates.cycle, w.cycle), eq(schema.electionCandidates.ballot, w.ballot), eq(schema.electionCandidates.countryId, me.countryId)));
      if (snapRows.length > 0 && !snapRows.some((r) => r.choiceId === args.choiceId)) throw new Error("Pilihan itu tidak ada di ballot yang dibekukan saat ballot dibuka — ketua/partai baru di tengah ballot tidak bisa dipilih siklus ini.");
      if (w.ballot === "parliament") {
        const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, args.choiceId));
        if (!party) throw new Error("Partai itu tidak ada di ballot.");
        if (party.countryId !== me.countryId) throw new Error("Partai itu tidak berdiri di negaramu — suara hanya untuk partai negara sendiri.");
      } else {
        const candidate = await loadCitizen(db, args.choiceId);
        if (!candidate) throw new Error("Kandidat tidak ditemukan.");
        if (candidate.row.countryId !== me.countryId) throw new Error("Kandidat itu berdiri di negara lain.");
        const isLeader = await db.select().from(schema.parties).where(eq(schema.parties.leaderId, args.choiceId));
        const [myCountry] = await db.select().from(schema.countries).where(eq(schema.countries.id, me.countryId));
        if (isLeader.length === 0 && myCountry?.presidentId !== args.choiceId) {
          throw new Error("Kandidat presiden adalah ketua partai (dan presiden petahana).");
        }
      }
      const existing = await db
        .select()
        .from(schema.votes)
        .where(and(eq(schema.votes.cycle, w.cycle), eq(schema.votes.ballot, w.ballot), eq(schema.votes.citizenId, me.id)));
      void existing;
      // Run36: ballot-open re-checked inside the insert statement —
      // a vote racing settlement can never land in a closed ballot.
      const voteRows = await db.run(sql`INSERT INTO votes (cycle, ballot, citizen_id, choice_id)
        SELECT ${w.cycle}, ${w.ballot}, ${me.id}, ${args.choiceId}
        WHERE EXISTS (SELECT 1 FROM world WHERE id = 1 AND cycle = ${w.cycle} AND ballot = ${w.ballot} AND ballot_ends_at > ${now()})
        ON CONFLICT(cycle, ballot, citizen_id) DO UPDATE SET choice_id = excluded.choice_id
        RETURNING citizen_id`);
      if ((((voteRows as { rows?: unknown[] }).rows ?? voteRows) as unknown[]).length === 0) throw new Error("Ballot baru saja ditutup — suara tidak tercatat.");
      ctx.invalidateQueries();
      return done(`Suara tercatat di ballot ${w.ballot === "parliament" ? "parlemen" : "presiden"}. Kamu bisa menggantinya sampai ballot ditutup.`);
    },
  }),

  // ---------------- war ----------------
  declareWar: defineAction("declareWar", {
    description: "As president or defense minister, declares a 24-hour war on a daerah your country does not own.",
    request: tokenReq.extend({ regionId: z.string().min(1).max(30) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menyatakan perang");
      await settleElections(db);
      await assertElectionSettled(db);
      await settleWars(db);
      const country = await ministerCountry(db, me, "defense");
      if (!country) throw new Error("Hanya presiden atau menteri pertahanan yang masih warga negaranya yang menyatakan perang.");
      if (country.treasuryGold < 100) throw new Error(`Menyatakan perang berharga 100 gold dari kas negara — kas ${country.name} hanya ${country.treasuryGold} gold.`);
      if (now() - country.lastWarAt < 12 * 3600_000) throw new Error("Negaramu baru menyatakan perang dalam 12 jam terakhir — jeda antar-deklarasi 12 jam (maks 2 front aktif).");
      const myFronts = await db.select().from(schema.wars).where(and(eq(schema.wars.attackerCountryId, country.id), eq(schema.wars.status, "active")));
      const myRegions = new Set((await db.select().from(schema.regions).where(eq(schema.regions.countryId, country.id))).map((r) => r.id));
      const defensiveFronts = (await db.select().from(schema.wars).where(eq(schema.wars.status, "active"))).filter((x) => myRegions.has(x.regionId));
      if (myFronts.length >= 2) throw new Error("Negaramu sudah membuka 2 front perang aktif — selesaikan dulu.");
      if (myFronts.length + defensiveFronts.length >= 4) throw new Error("Negaramu terlibat di 4 front aktif (menyerang + bertahan/pemberontakan) — selesaikan dulu.");
      const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, args.regionId));
      if (!region) throw new Error("Daerah tidak dikenal.");
      if (!region.countryId) throw new Error("Daerah itu independen — perang hanya bisa menyasar daerah milik negara yang sudah didirikan. Daerah independen diklaim dengan mendirikan negara di sana, bukan dengan perang.");
      if (region.countryId === country.id) throw new Error("Daerah itu sudah milikmu.");
      if (region.shieldUntil > now()) throw new Error("Daerah itu berpelindung — daerah yang baru bebas dilindungi selama 7 hari.");
      // Run 26 R3: a shielded capital cannot declare outward — the
      // founding shield is protection, not a free first strike.
      const [capitalRegion] = await db.select().from(schema.regions).where(eq(schema.regions.id, country.capitalRegionId));
      if (capitalRegion && capitalRegion.shieldUntil > now()) throw new Error("Ibu kotamu masih berpelindung — negara berpelindung tidak bisa menyatakan perang keluar sampai pelindungnya berakhir.");
      const active = await db
        .select()
        .from(schema.wars)
        .where(and(eq(schema.wars.regionId, region.id), eq(schema.wars.status, "active")));
      if (active.length > 0) throw new Error("Daerah itu sudah berperang.");
      const defenderName = region.countryId
        ? (await db.select().from(schema.countries).where(eq(schema.countries.id, region.countryId)))[0]?.name ?? "pemegangnya"
        : "Kemerdekaan";
      // Run 23: conditional debit (kas can never go negative under a
      // race) and compensation if the war insert fails.
      const declareAt = now();
      const warFee = await db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} - 100`, lastWarAt: declareAt }).where(and(eq(schema.countries.id, country.id), gte(schema.countries.treasuryGold, 100), sql`${schema.countries.lastWarAt} <= ${now() - 12 * 3600_000}`)).returning({ id: schema.countries.id });
      if (warFee.length === 0) throw new Error(`Deklarasi ditolak: kas ${country.name} di bawah 100 gold atau jeda 12 jam antar-deklarasi belum lewat — tidak ada yang dipotong. Mobilisasi aktif tidak menghalangi deklarasi.`);
      try {
        await db.insert(schema.wars).values({
          kind: "war",
          regionId: region.id,
          attackerCountryId: country.id,
          attackerName: country.name,
          defenderName,
          endsAt: now() + DAY,
        });
      } catch (err) {
        // Run35 W7: refund is UNCONDITIONAL (a moved cooldown stamp
        // must not eat the 100g); stamp restore stays conditional.
        await db.update(schema.countries).set({ treasuryGold: sql`${schema.countries.treasuryGold} + 100` })
          .where(eq(schema.countries.id, country.id));
        await db.update(schema.countries).set({ lastWarAt: country.lastWarAt })
          .where(and(eq(schema.countries.id, country.id), eq(schema.countries.lastWarAt, declareAt)));
        throw err;
      }
      await logEvent(db, "war", `${country.name} menyatakan perang atas ${region.name}. Front terbuka 24 jam — total kerusakan yang menentukan.`, me.id);
      ctx.invalidateQueries();
      return done(`Perang dinyatakan atas ${region.name} (100 gold dari kas negara). Berdirilah di daerah itu dan serang dengan Energi dan Senjatamu.`);
    },
  }),

  supportRebellion: defineAction("supportRebellion", {
    description: "Holds 50 gold in escrow to add a rebellion point to a daerah; the 50 burns only when 5 supporters ignite the 24-hour rebellion war, and is refunded on 7-day expiry or if the daerah changes hands.",
    request: tokenReq.extend({ regionId: z.string().min(1).max(30) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      assertFree(loaded.row);
      await rateGate(db, loaded.row);
      await assertGrounded(db, loaded.row.id, "Mendukung pemberontakan");
      await settleWars(db);
      // Reload after assertGrounded: a just-landed flight has already
      // moved region_id in the DB; presence must be judged on the fresh
      // row, not the pre-landing origin (Run 21).
      const reloadedSupport = await loadCitizen(db, loaded.row.id);
      const me = reloadedSupport ? reloadedSupport.row : loaded.row;
      if (levelOf(me.xp) < 5) throw new Error("Mendukung pemberontakan butuh Level 5 — akun segar tidak bisa menyalakan pemberontakan.");
      if (me.gold < 50) throw new Error("Mendukung pemberontakan menahan 50 gold (kembali bila kedaluwarsa 7 hari).");
      const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, args.regionId));
      if (!region) throw new Error("Daerah tidak dikenal.");
      if (!region.countryId) throw new Error("Daerah itu sudah merdeka.");
      const [owner] = await db.select().from(schema.countries).where(eq(schema.countries.id, region.countryId));
      if (owner && owner.capitalRegionId === region.id) throw new Error("Ibu kota tidak bisa memberontak — ibu kota jatuh oleh perang, bukan pemberontakan.");
      if (region.shieldUntil > now()) throw new Error("Daerah itu sedang berpelindung sekarang.");
      const active = await db
        .select()
        .from(schema.wars)
        .where(and(eq(schema.wars.regionId, region.id), eq(schema.wars.status, "active")));
      if (active.length > 0) throw new Error("Daerah itu sudah berperang.");
      if (me.countryId === region.countryId) throw new Error("Warga negara pemilik tidak bisa mendukung pemberontakan atas negaranya sendiri.");
      const [covertRow] = await db.select().from(schema.countries).where(eq(schema.countries.ministerForeignId, me.id));
      const covert = covertRow && me.countryId === covertRow.id ? covertRow : null;
      if (me.regionId !== region.id && !(covert && covert.id !== region.countryId)) {
        throw new Error(`Kamu harus berdiri di ${region.name} untuk mendukung pemberontakannya (Menteri Luar Negeri negara lain bisa beroperasi diam-diam dari jauh).`);
      }
      for (const staleSup of await db.select().from(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, region.id), lt(schema.rebellionSupports.createdAt, now() - 7 * DAY)))) {
        const claimedStale = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, staleSup.regionId), eq(schema.rebellionSupports.citizenId, staleSup.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
        if (claimedStale.length > 0) await creditViaLedger(db, `support-refund:${staleSup.uid || `${staleSup.regionId}:${staleSup.citizenId}:${staleSup.createdAt}`}`, staleSup.citizenId, 50, "gold");
      }
      const supportAt = now();
      const supportRefundKey = `support-escrow:${region.id}:${me.id}:${supportAt}`;
      await recordPayoutIntent(db, supportRefundKey, me.id, 50, "gold");
      const [supportDebitedRows] = await fundAndCommit(db, [
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - 50` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, 50))).returning({ id: schema.citizens.id }),
      ], [supportRefundKey]);
      if ((supportDebitedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, supportRefundKey); throw new Error("Mendukung pemberontakan menahan 50 gold — goldmu tidak cukup."); }
      const supportUid = `${region.id}:${me.id}:${supportAt}:${randInt(1, 2147483647)}`;
      const supportResults = await db.batch([
        db.insert(schema.rebellionSupports).values({ regionId: region.id, citizenId: me.id, createdAt: supportAt, uid: supportUid }).onConflictDoNothing().returning(),
        db.delete(schema.payoutLedger).where(sql`${schema.payoutLedger.ledgerKey} = ${supportRefundKey} AND ${schema.payoutLedger.paidAt} = 0
          AND EXISTS (SELECT 1 FROM rebellion_supports WHERE uid = ${supportUid})`),
      ] as never) as unknown[];
      if ((supportResults[0] as unknown[]).length === 0) { await creditViaLedger(db, supportRefundKey, me.id, 50, "gold"); throw new Error("Kamu sudah mendukung pemberontakan ini — satu warga satu dukungan, 50 gold dikembalikan."); }
      const allSupporters = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, region.id));
      const supporterCitizens = await db.select().from(schema.citizens);
      const covertCountries = await db.select().from(schema.countries);
      const supporters = allSupporters.filter((x) => {
        const c = supporterCitizens.find((y) => y.id === x.citizenId);
        if (!c || c.countryId === region.countryId || levelOf(c.xp) < 5) return false;
        // Run35 W4: jailed/hospital supporters no longer count, and a
        // remote covert supporter must STILL be foreign minister +
        // citizen of that country at ignite time (resigned = stale).
        if (c.jailedUntil > now() || c.hospitalUntil > now()) return false;
        if (c.regionId !== region.id) {
          const covertC = covertCountries.find((k) => k.ministerForeignId === c.id && c.countryId === k.id && k.id !== region.countryId);
          if (!covertC) return false;
        }
        return true;
      });
      for (const stale of allSupporters.filter((x) => !supporters.includes(x))) {
        const claimedStale2 = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, region.id), eq(schema.rebellionSupports.citizenId, stale.citizenId))).returning({ regionId: schema.rebellionSupports.regionId });
        if (claimedStale2.length > 0) await creditViaLedger(db, `support-refund:${stale.uid || `${stale.regionId}:${stale.citizenId}:${stale.createdAt}`}`, stale.citizenId, 50, "gold");
      }
      const points = supporters.length;
      if (points >= 5) {
        // Run35 W4: insert war + burn supports + points=0 ONE batch,
        // insert gated in-statement on shield/capital/no-active-war.
        // Crash can no longer leave war active + supports refundable
        // (250g free rebellion).
        const igniteResults = await db.batch([
          db.run(sql`INSERT INTO wars (kind, region_id, attacker_country_id, attacker_name, defender_name, ends_at, created_at)
            SELECT 'rebellion', ${region.id}, NULL, ${`Pemberontak ${region.name}`}, ${owner?.name ?? "the state"}, ${now() + DAY}, ${now()}
            WHERE EXISTS (SELECT 1 FROM regions WHERE id = ${region.id} AND country_id IS NOT NULL AND shield_until <= ${now()})
              AND NOT EXISTS (SELECT 1 FROM countries WHERE capital_region_id = ${region.id} AND id = (SELECT country_id FROM regions WHERE id = ${region.id}))
              AND NOT EXISTS (SELECT 1 FROM wars WHERE region_id = ${region.id} AND status = 'active')
            RETURNING id`),
          db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, region.id), sql`changes() > 0`)),
          db.update(schema.regions).set({ rebellionPoints: 0 }).where(and(eq(schema.regions.id, region.id), sql`changes() > 0`)),
        ] as never) as unknown[];
        const ignited = ((igniteResults[0] as { rows?: unknown[] }).rows ?? igniteResults[0] as unknown[]).length > 0;
        if (!ignited) {
          // Gate moved (shield/capital/war): refund own 50 via ledger,
          // remove own support, recount meter — never a stale 5/5.
          const [ownSup] = await db.select().from(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, region.id), eq(schema.rebellionSupports.citizenId, me.id)));
          if (ownSup) {
            const claimedOwn = await db.delete(schema.rebellionSupports).where(and(eq(schema.rebellionSupports.regionId, region.id), eq(schema.rebellionSupports.citizenId, me.id))).returning({ regionId: schema.rebellionSupports.regionId });
            if (claimedOwn.length > 0) await creditViaLedger(db, `support-refund:${ownSup.uid || `${region.id}:${me.id}:${ownSup.createdAt}`}`, me.id, 50, "gold");
          }
          const remaining = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, region.id));
          await db.update(schema.regions).set({ rebellionPoints: remaining.length }).where(eq(schema.regions.id, region.id));
          throw new Error("Pemberontakan tidak menyala — daerah itu baru berpelindung, jadi ibu kota, atau sudah berperang. 50 gold-mu kembali lewat ledger.");
        }
        await logEvent(db, "war", `PEMBERONTAKAN di ${region.name}: 5 pendukung menyalakan perang 24 jam untuk kemerdekaan.`, me.id);
        ctx.invalidateQueries();
        return done(`50 gold-mu adalah percikan kelima — pemberontakan di ${region.name} telah menyala. Kelima dukungan 50 gold hangus menyalakan perang, menang atau kalah.`);
      }
      await db.update(schema.regions).set({ rebellionPoints: points }).where(eq(schema.regions.id, region.id));
      await logEvent(db, "war", `Meter pemberontakan ${region.name}: ${points}/5 pendukung.`, me.id);
      ctx.invalidateQueries();
      return done(`Pemberontakan di ${region.name}: ${points}/5 pendukung. 50 gold-mu ditahan — hangus hanya bila pemberontakan menyala, kembali bila dukungan kedaluwarsa atau daerah berpindah tangan.`);
    },
  }),

  strikeWar: defineAction("strikeWar", {
    description: "Strikes a war front from inside the contested daerah: spends Energy blocks and burns Senjata for damage, scaled by the contested daerah's weather war modifier today (both sides equally).",
    request: tokenReq.extend({
      warId: z.number().int().positive(),
      side: z.enum(["attacker", "defender"]),
      blocks: z.number().int().min(1).max(30),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menyerang front perang");
      const landedWar = await loadCitizen(db, me.id);
      if (landedWar) me = landedWar.row;
      await settleWars(db);
      const [war] = await db.select().from(schema.wars).where(eq(schema.wars.id, args.warId));
      if (!war || war.status !== "active") throw new Error("Perang itu sudah selesai.");
      if (war.endsAt <= now()) throw new Error("Perang itu baru saja berakhir — muat ulang untuk melihat hasilnya.");
      if (loaded.level < 5) throw new Error("Menyerang front perang butuh Level 5 — akun segar tidak bisa membakar Senjata untuk XP.");
      if (me.regionId !== war.regionId) throw new Error(`Kamu harus berdiri di daerah yang diperebutkan untuk menyerang. Terbang ke ${REGIONS.find((r) => r.id === war.regionId)?.name ?? war.regionId} dulu.`);
      const [warRegion] = await db.select().from(schema.regions).where(eq(schema.regions.id, war.regionId));
      const defenderCountryId = warRegion?.countryId ?? null;
      if (args.side === "attacker") {
        const okAttacker = war.kind === "rebellion" ? me.countryId !== defenderCountryId : me.countryId === war.attackerCountryId;
        if (!okAttacker) throw new Error("Hanya warga negara penyerang (atau, dalam pemberontakan, bukan warga negara pemilik) yang bisa menyerang untuk pihak penyerang.");
      } else if (me.countryId !== defenderCountryId) {
        throw new Error("Hanya warga negara pemilik daerah yang bisa menyerang untuk pihak bertahan.");
      }
      const [sideLock] = await db.select().from(schema.warSideLocks).where(and(eq(schema.warSideLocks.warId, war.id), eq(schema.warSideLocks.citizenId, me.id)));
      if (sideLock && sideLock.side !== args.side) throw new Error("Kamu sudah terkunci di pihak lawan dalam perang ini — tidak bisa berganti pihak.");
      // Side-lock is written only after energy/weapon validation below,
      // so a rejected strike never locks a citizen to a side.
      const maxByEnergy = Math.floor(me.energy / 10);
      if (maxByEnergy <= 0) throw new Error("Satu serangan butuh minimal 10 Energi.");
      const inv = await getInventory(db, me.id);
      const burnPerBlock = 1 + Math.floor(15 * Math.pow(loaded.level / 120, 0.9));
      // Drone/Kapal are real munitions: each counts as 5 Senjata units
      // (floor-price ratio 60/12), burned after Senjata.
      const munitionUnits = (inv["senjata"] ?? 0) + 5 * ((inv["drone"] ?? 0) + (inv["kapal"] ?? 0));
      const maxBlocks = Math.min(maxByEnergy, Math.floor(munitionUnits / burnPerBlock));
      if (maxBlocks <= 0) throw new Error(`Setiap blok 10 Energi membakar ${burnPerBlock} unit munisi pada levelmu — kamu punya ${munitionUnits} unit (Senjata + 5×(Drone+Kapal)). Beli dari pemilik Pabrik/Industri Berat.`);
      if (args.blocks > maxBlocks) throw new Error(`Serangan ${args.blocks} blok melebihi kapasitasmu: maksimum ${maxBlocks} blok (${maxByEnergy} dari Energi, ${Math.floor(munitionUnits / burnPerBlock)} dari munisi). Turunkan bloknya — tidak ada pemotongan diam-diam.`);
      const blocks = args.blocks;
      const weapons = blocks * burnPerBlock;
      if (!sideLock) {
        const lockInserted = await db.insert(schema.warSideLocks).values({ warId: war.id, citizenId: me.id, side: args.side }).onConflictDoNothing().returning();
        if (lockInserted.length === 0) {
          const [racedLock] = await db.select().from(schema.warSideLocks).where(and(eq(schema.warSideLocks.warId, war.id), eq(schema.warSideLocks.citizenId, me.id)));
          if (racedLock && racedLock.side !== args.side) throw new Error("Kamu sudah terkunci di pihak lawan dalam perang ini — serangan pihak lawan ditolak tanpa potongan.");
        }
      }
      // Run 27: Energy is spent BEFORE damage lands — a crash after
      // the damage update can no longer leave Energy unspent.
      // Run 28: conditional energy debit (never negative) and
      // conditional munition burns (no phantom ammo) — damage is
      // computed from units actually burned.
      const energyDebited = await db.update(schema.citizens).set({ energy: sql`${schema.citizens.energy} - ${blocks * 10}` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.energy, blocks * 10))).returning({ id: schema.citizens.id });
      if (energyDebited.length === 0) {
        // Run52 W2: a fresh side-lock must not outlive a failed debit.
        if (!sideLock) await db.delete(schema.warSideLocks).where(and(eq(schema.warSideLocks.warId, war.id), eq(schema.warSideLocks.citizenId, me.id)));
        throw new Error("Energi berubah — serangan dibatalkan, tidak ada Energi terbakar dan kunci pihak dilepas.");
      }
      let burnLeft = weapons;
      let burnedUnits = 0;
      const burnedByItem: Record<string, number> = {};
      const burnSenjata = Math.min(inv["senjata"] ?? 0, burnLeft);
      if (burnSenjata > 0 && await debitInventory(db, me.id, "senjata", burnSenjata)) { burnLeft -= burnSenjata; burnedUnits += burnSenjata; burnedByItem["senjata"] = burnSenjata; }
      for (const item of ["drone", "kapal"] as const) {
        if (burnLeft <= 0) break;
        const burnItems = Math.min(inv[item] ?? 0, Math.ceil(burnLeft / 5));
        if (burnItems > 0 && await debitInventory(db, me.id, item, burnItems)) { burnLeft -= burnItems * 5; burnedUnits += burnItems * 5; burnedByItem[item] = burnItems; }
      }
      if (burnedUnits <= 0) {
        await db.update(schema.citizens).set({ energy: sql`min(${energyCap(loaded.level)}, ${schema.citizens.energy} + ${blocks * 10})` }).where(eq(schema.citizens.id, me.id));
        if (!sideLock) await db.delete(schema.warSideLocks).where(and(eq(schema.warSideLocks.warId, war.id), eq(schema.warSideLocks.citizenId, me.id)));
        throw new Error("Munisi berubah — serangan dibatalkan, Energi dikembalikan dan kunci pihak dilepas.");
      }
      // Run 33 proportional partial-burn: energy/XP only for blocks
      // actually supplied with munition.
      const effectiveBlocks = Math.min(blocks, Math.floor(burnedUnits / burnPerBlock)); // Run34 Z3: floor — partial block earns no full XP/Energy block
      if (effectiveBlocks <= 0) {
        // Run52 W2: partial burn below one full block deals 0 damage —
        // refund every burned item + all Energy, release a fresh lock.
        await db.update(schema.citizens).set({ energy: sql`min(${energyCap(loaded.level)}, ${schema.citizens.energy} + ${blocks * 10})` }).where(eq(schema.citizens.id, me.id));
        for (const [item, qty] of Object.entries(burnedByItem)) await changeInventory(db, me.id, item, qty);
        if (!sideLock) await db.delete(schema.warSideLocks).where(and(eq(schema.warSideLocks.warId, war.id), eq(schema.warSideLocks.citizenId, me.id)));
        throw new Error("Munisi yang terbakar tidak cukup untuk satu blok penuh — serangan dibatalkan, Energi dan semua munisi dikembalikan, kunci pihak dilepas.");
      }
      if (effectiveBlocks < blocks) {
        await db.update(schema.citizens).set({ energy: sql`min(${energyCap(loaded.level)}, ${schema.citizens.energy} + ${(blocks - effectiveBlocks) * 10})` }).where(eq(schema.citizens.id, me.id));
      }
      const perWeapon = 5 + 300 * Math.pow(me.strength / 300, 0.9);
      // Run35 W5: partial Senjata block is not free damage — damage
      // units cap at effectiveBlocks*burnPerBlock, plus only the
      // declared whole-Drone/Kapal overburn above the requested burn.
      const damageUnits = Math.min(burnedUnits, effectiveBlocks * burnPerBlock + Math.max(0, burnedUnits - weapons));
      let damage = damageUnits * perWeapon;
      const strategyPct = educationBonuses(inv).warPct; // Jalur Strategi Militer: +1/+2/+5%, striker only
      damage *= 1 + strategyPct / 100;
      // Cuaca & Musim: the contested daerah's weather scales BOTH sides'
      // damage equally — fairness is untouched, only the pace moves.
      await ensureWorld(db); // Run 26 B2
      const warWeather = weatherToday(war.regionId);
      damage *= 1 + warWeather.warPct / 100;
      // Kebijakan Dana Perang + Mobilisasi negara pihakmu: masing-masing +10%.
      // Run35 W5: rebellion attacker strikes use the STRIKER's own
      // country mobilisation/Dana (was null = never x1.1, asymmetric).
      const sideCountryId = args.side === "attacker" ? (war.kind === "rebellion" ? me.countryId : war.attackerCountryId) : defenderCountryId;
      let policyNote = "";
      if (sideCountryId) {
        const [sideCountry] = await db.select().from(schema.countries).where(eq(schema.countries.id, sideCountryId));
        if (sideCountry && sideCountry.policy === "dana-perang" && sideCountry.policyUntil > now()) { damage *= 1.1; policyNote += " Dana Perang +10%."; }
        if (sideCountry && sideCountry.mobilisationUntil > now()) { damage *= 1.1; policyNote += " Mobilisasi +10%."; }
        if (policyNote.includes("Dana Perang") && policyNote.includes("Mobilisasi")) policyNote += " (Keduanya menumpuk: ×1,21 total.)";
      }
      damage *= 0.9 + randFloat() * 0.2;
      if (randFloat() < 0.05) damage *= 1.5; // 5% critical
      damage = Math.round(damage * 10) / 10;
      // Deadline-crossing guard: damage only lands on a still-active
      // war (relative increment, never a stale absolute overwrite).
      const damageLanded = args.side === "attacker"
        ? await db.update(schema.wars).set({ attackerDamage: sql`${schema.wars.attackerDamage} + ${damage}` }).where(and(eq(schema.wars.id, war.id), eq(schema.wars.status, "active"), gt(schema.wars.endsAt, now()))).returning({ id: schema.wars.id })
        : await db.update(schema.wars).set({ defenderDamage: sql`${schema.wars.defenderDamage} + ${damage}` }).where(and(eq(schema.wars.id, war.id), eq(schema.wars.status, "active"), gt(schema.wars.endsAt, now()))).returning({ id: schema.wars.id });
      if (damageLanded.length === 0) {
        // Run 29 (report 09 U8): deadline-crossing strike refunds
        // Energy + every burned munition and releases a fresh lock.
        await db.update(schema.citizens).set({ energy: sql`min(${energyCap(loaded.level)}, ${schema.citizens.energy} + ${effectiveBlocks * 10})` }).where(eq(schema.citizens.id, me.id)); // Run34 Z3 net refund, clamped
        for (const [item, qty] of Object.entries(burnedByItem)) await changeInventory(db, me.id, item, qty);
        if (!sideLock) await db.delete(schema.warSideLocks).where(and(eq(schema.warSideLocks.warId, war.id), eq(schema.warSideLocks.citizenId, me.id)));
        throw new Error("Perang itu baru saja berakhir — serangan tidak mendarat, Energi dan munisi dikembalikan penuh.");
      }
      await addXp(db, { ...me, energy: me.energy - effectiveBlocks * 10 }, effectiveBlocks * 5); // Run35: XP relative in addXp; energy already debited/refunded relatively, no absolute save
      await logEvent(db, "war", `${me.name} menyerang front ${REGIONS.find((r) => r.id === war.regionId)?.name ?? war.regionId} untuk ${args.side === "attacker" ? war.attackerName : war.defenderName}: ${Math.round(damage)} kerusakan.`, me.id);
      await bumpMission(db, me.id, "recruit", effectiveBlocks);
      const achN = unlockNotice(await bumpAchievement(db, me.id, { warStrikes: 1, troops: effectiveBlocks }));
      ctx.invalidateQueries();
      const warRegionName = REGIONS.find((r) => r.id === war.regionId)?.name ?? war.regionId;
      return done(`Serangan mendarat: ${Math.round(damage)} kerusakan untuk pihak ${args.side === "attacker" ? "penyerang" : "bertahan"} (${effectiveBlocks} blok efektif dari ${blocks} diminta, ${burnedUnits} unit munisi dibakar, +${effectiveBlocks * 5} XP${effectiveBlocks < blocks ? `, ${(blocks - effectiveBlocks) * 10} Energi dikembalikan` : ""}). Cuaca ${warWeather.label} di ${warRegionName}: damage perang ${pctText(warWeather.warPct)} untuk kedua pihak.${strategyPct > 0 ? ` Jalur Strategi Militer kamu: damage +${strategyPct}%.` : ""}${policyNote}${achN}`);
    },
  }),

  stakeWarChest: defineAction("stakeWarChest", {
    description: "Stakes your party's KNC war-chest on a war's outcome (cap 100 KNC per citizen AND per party per war, one side per party and per citizen, staking closes 1 hour before the war ends); winners split the losing pool pro-rata, respect pool max +10 total per war split pro-rata, only when losing pool >= 10 KNC; ghost-attacker wars refund all stakes.",
    request: tokenReq.extend({
      warId: z.number().int().positive(),
      side: z.enum(["attacker", "defender"]),
      amountKnc: z.number().int().positive().max(10000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Memasang peti perang");
      if (!me.partyId) throw new Error("Memasang peti perang adalah aksi partai — gabung atau dirikan partai dulu.");
      const [myParty] = await db.select().from(schema.parties).where(eq(schema.parties.id, me.partyId));
      if (!myParty || myParty.leaderId !== me.id) throw new Error("Hanya ketua partai yang memasang peti perang (KNC pribadi ketua, atas nama partai).");
      await settleWars(db);
      const [war] = await db.select().from(schema.wars).where(eq(schema.wars.id, args.warId));
      if (!war || war.status !== "active") throw new Error("Perang itu tidak aktif.");
      if (now() >= war.endsAt - 3600_000) throw new Error("Pemasangan peti perang ditutup 1 jam sebelum perang berakhir — tidak ada taruhan menit terakhir atas hasil yang sudah terlihat.");
      // One side per PARTY per war (Run 21): changing leader cannot
      // hedge the opposite side — the party's existing stakes bind it.
      const partyStakes = await db.select().from(schema.warStakes).where(and(eq(schema.warStakes.warId, war.id), eq(schema.warStakes.partyId, me.partyId)));
      if (partyStakes.some((x) => x.side !== args.side)) throw new Error("Partaimu sudah memasang untuk pihak lawan dalam perang ini — satu partai satu pihak, pergantian ketua tidak membuka lindung nilai dua pihak.");
      const myStakes = await db.select().from(schema.warStakes).where(and(eq(schema.warStakes.warId, war.id), eq(schema.warStakes.citizenId, me.id)));
      if (myStakes.some((x) => x.side !== args.side)) throw new Error("Kamu pribadi sudah memasang untuk pihak lawan — satu warga satu pihak, pindah partai tidak membuka lindung nilai.");
      if (myStakes.reduce((t, x) => t + x.amountMilli, 0) + args.amountKnc * 1000 > 100_000) throw new Error("Batas peti perang 100 KNC per warga per perang.");
      // Run 23: aggregate cap per PARTY per war (same 100 KNC) — rotating
      // the party leader no longer multiplies the party's stake.
      if (partyStakes.reduce((t, x) => t + x.amountMilli, 0) + args.amountKnc * 1000 > 100_000) throw new Error("Batas peti perang 100 KNC per partai per perang — pergantian ketua tidak menaikkannya.");
      // Run 28: caps count ACTIVE wars only (orphan rows swept in settleAll).
      const activeWarIdSet = new Set((await db.select().from(schema.wars).where(eq(schema.wars.status, "active"))).map((x) => x.id));
      const allMyStakes = (await db.select().from(schema.warStakes).where(eq(schema.warStakes.citizenId, me.id))).filter((x) => activeWarIdSet.has(x.warId));
      if (allMyStakes.reduce((t, x) => t + x.amountMilli, 0) + args.amountKnc * 1000 > 100_000) throw new Error("Batas peti perang 100 KNC per warga di semua perang aktif.");
      const allPartyStakes = (await db.select().from(schema.warStakes).where(eq(schema.warStakes.partyId, me.partyId))).filter((x) => activeWarIdSet.has(x.warId));
      if (allPartyStakes.reduce((t, x) => t + x.amountMilli, 0) + args.amountKnc * 1000 > 100_000) throw new Error("Batas peti perang 100 KNC per partai di semua perang aktif — mendirikan ulang partai tidak menaikkannya untuk ketua yang sama.");
      const cost = args.amountKnc * 1000;
      if (me.kncMilli < cost) throw new Error("KNC kurang.");
      // Run 31 (report 06): stake insert evidence-guarded on KNC
      // funds, debit last, same batch — crash between debit and
      // insert can no longer burn up to 100 KNC.
      // Run 34 Z1: insert FIRST gated on funds + every cap/side/close
      // guard, debit gated on the insert row — a failed guard can no
      // longer burn KNC with a false success (parallel 60+60).
      const stakeResults = await db.batch([
        db.run(sql`INSERT INTO war_stakes (war_id, party_id, citizen_id, side, amount_milli)
          SELECT ${war.id}, ${me.partyId}, ${me.id}, ${args.side}, ${cost}
          WHERE EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND knc_milli >= ${cost})
            AND EXISTS (SELECT 1 FROM wars WHERE id = ${war.id} AND status = 'active' AND ends_at > ${now() + 3600_000})
            AND NOT EXISTS (SELECT 1 FROM war_stakes WHERE war_id = ${war.id} AND party_id = ${me.partyId} AND side != ${args.side})
            AND NOT EXISTS (SELECT 1 FROM war_stakes WHERE war_id = ${war.id} AND citizen_id = ${me.id} AND side != ${args.side})
            AND COALESCE((SELECT SUM(amount_milli) FROM war_stakes WHERE war_id = ${war.id} AND citizen_id = ${me.id}), 0) + ${cost} <= 100000
            AND COALESCE((SELECT SUM(amount_milli) FROM war_stakes WHERE war_id = ${war.id} AND party_id = ${me.partyId}), 0) + ${cost} <= 100000
            AND COALESCE((SELECT SUM(ws.amount_milli) FROM war_stakes ws JOIN wars w ON w.id = ws.war_id AND w.status = 'active' WHERE ws.citizen_id = ${me.id}), 0) + ${cost} <= 100000
            AND COALESCE((SELECT SUM(ws.amount_milli) FROM war_stakes ws JOIN wars w ON w.id = ws.war_id AND w.status = 'active' WHERE ws.party_id = ${me.partyId}), 0) + ${cost} <= 100000
          RETURNING id`),
        db.update(schema.citizens).set({ kncMilli: sql`${schema.citizens.kncMilli} - ${cost}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.kncMilli, cost), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
      ] as never) as unknown[];
      if ((stakeResults[0] as unknown[]).length === 0 || (stakeResults[1] as unknown[]).length === 0) throw new Error("Pemasangan peti perang ditolak — batas 100 KNC, pihak, penutupan 1 jam, atau saldo KNC berubah. Tidak ada KNC terpotong.");
      await faultPoint(db, "stake.afterInsertBeforeDebit"); // Run38: insert+debit one batch; fires post-commit in sandbox
      await logEvent(db, "knc", `${me.name} memasang ${args.amountKnc} KNC dari peti perang partainya untuk pihak ${args.side === "attacker" ? "penyerang" : "bertahan"} di ${REGIONS.find((r) => r.id === war.regionId)?.name ?? war.regionId}.`, me.id);
      ctx.invalidateQueries();
      return done(`Memasang ${args.amountKnc} KNC untuk pihak ${args.side === "attacker" ? "penyerang" : "bertahan"}. Pemenang membagi kolam yang kalah; partaimu mendapat respek bila menang.`);
    },
  }),

  // ---------------- casino wallet ----------------
  buyChips: defineAction("buyChips", {
    description: "Buys casino chips with gold at 1:1.",
    request: tokenReq.extend({ gold: z.number().int().min(10).max(100000) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membeli chip kasino");
      assertNotSelfExcluded(me);
      if (me.gold < args.gold) throw new Error("Gold kurang.");
      const bought = await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${args.gold}`, chips: sql`${schema.citizens.chips} + ${args.gold}` })
        .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, args.gold))).returning({ id: schema.citizens.id });
      if (bought.length === 0) throw new Error("Gold kurang — pembelian chip dibatalkan.");
      ctx.invalidateQueries();
      return done(`Membeli ${args.gold} chip (1:1 dengan gold).`);
    },
  }),

  cashOutChips: defineAction("cashOutChips", {
    description: "Cashes chips back to gold; the house takes a 10% cash-out tax.",
    request: tokenReq.extend({ chips: z.number().int().positive().max(1000000) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      if (me.chips < args.chips) throw new Error("Chipmu tidak sebanyak itu.");
      // Run 30: minimum 10 chip — below that the 10% tax (ceil)
      // would burn the whole amount to 0 gold.
      if (args.chips < 10) throw new Error("Penarikan minimum 10 chip — di bawah itu pajak 10% (dibulatkan ke atas) menghabiskan semuanya jadi 0 gold. Kumpulkan dulu sampai 10 chip.");
      // Run 30 (report 10 F2): no cash-out while seated — emptying
      // the wallet mid-hand capped Gaple Rakyat downside at the
      // ante while upside stayed full.
      const seatedTables = await db.select().from(schema.casinoTables);
      for (const t of seatedTables) {
        const st = normalizeTableState(JSON.parse(t.stateJson) as TableState);
        if (st.seats.some((x) => x.citizenId === me.id)) throw new Error("Kamu sedang duduk di meja kasino PvP — berdiri dulu sebelum menarik chip, supaya kewajiban top-up ronde ini tidak bisa dihindari.");
      }
      const back = args.chips - taxCeil(args.chips, 0.1);
      const cashed = await db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${args.chips}`, gold: sql`${schema.citizens.gold} + ${back}` })
        .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, args.chips))).returning({ id: schema.citizens.id });
      if (cashed.length === 0) throw new Error("Chip berubah — penarikan dibatalkan.");
      ctx.invalidateQueries();
      return done(`Menarik ${args.chips} chip → ${back} gold (pajak penarikan 10% dipotong rumah).`);
    },
  }),

  selfExclude: defineAction("selfExclude", {
    description: "Tutup Kasino: self-excludes you from the casino for 24 hours.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const alreadyUntil = me.selfExclUntil > now() ? me.selfExclUntil : 0;
      const until = Math.max(alreadyUntil, now() + DAY);
      await db.update(schema.citizens).set({ selfExclUntil: sql`max(${schema.citizens.selfExclUntil}, ${until})` }).where(eq(schema.citizens.id, me.id));
      ctx.invalidateQueries();
      return done(alreadyUntil > 0
        ? `Tutup Kasino diperpanjang: tetap terkunci sampai ${new Date(until).toISOString()} (24 jam dari sekarang bila itu lebih lama). Chipmu tetap di dompetmu.`
        : "Tutup Kasino aktif: tidak ada permainan kasino selama 24 jam. Chipmu tetap di dompetmu.");
    },
  }),

  // ---------------- casino: Player vs Com ----------------
  casinoPlay: defineAction("casinoPlay", {
    description: "Plays a one-shot Player-vs-Com casino game (koprok, baccarat, slots, craps, keno) resolved entirely on the server. Roulette is only via casinoRouletteSpin.",
    request: tokenReq.extend({
      game: z.enum(["koprok", "baccarat", "slots", "craps", "keno"]),
      bet: z.number().int().positive().max(100000),
      choice: z.string().min(1).max(20).default("small"),
      picks: z.array(z.number().int().min(1).max(80)).max(10).default([]),
    }),
    response: z.object({
      ok: z.literal(true),
      message: z.string(),
      payout: z.number(),
      net: z.number(),
      data: z.record(z.string(), z.unknown()),
    }),
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      const spec = PVC_GAMES[args.game]!;
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Bermain kasino");
      await assertNoPendingCasinoHand(db, me.id);
      await assertNotSeatedAtPvp(db, me.id);
      if (me.ticketsLeft <= 0) throw new Error("Tiket Kasino habis — 75 per hari, terisi lagi saat pergantian hari UTC.");
      assertLossExposure(me, args.bet);
      if (args.bet < spec.minBet || args.bet > spec.maxBet) throw new Error(`Taruhan di meja ini ${spec.minBet}–${spec.maxBet} chip.`);
      const validChoices: Record<string, string[]> = {
        koprok: ["small", "big", "triple"],
        baccarat: ["banker", "player", "tie"],
        slots: ["spin"],
        craps: ["pass", "dontpass", "come", "dontcome", "field", "odds"],
        keno: ["draw"],
      };
      // Run 31: the schema default choice "small" is only a koprok
      // choice — other games fall back to their own default instead
      // of rejecting a default-arguments play.
      const defaultChoice: Record<string, string> = { koprok: "small", baccarat: "player", slots: "spin", craps: "pass", keno: "draw" };
      const choice = validChoices[args.game]?.includes(args.choice) ? args.choice
        : args.choice === "small" ? (defaultChoice[args.game] ?? args.choice) : args.choice;
      if (!validChoices[args.game]?.includes(choice)) throw new Error(`Pilihan taruhan tidak dikenal di meja ini: ${args.choice}.`);
      if (args.game === "keno" && new Set(args.picks).size < 1) throw new Error("Keno butuh minimal 1 angka pilihan — pilih dulu di papan sebelum menarik.");
      if (me.chips < args.bet) throw new Error("Chip tidak cukup — beli chip dengan gold dulu (1:1).");
      const result = resolveOneShot(args.game, args.bet, choice, args.picks);
      const net = result.payout - args.bet;
      if (!await pvcSettleBatch(db, me.id, { debitNow: args.bet, payout: result.payout, wageredTotal: args.bet, ticketCut: true }))
        throw new Error("Chip/tiket/batas rugi berubah — permainan dibatalkan, tidak ada yang dipotong.");
      await bumpMission(db, me.id, "casino", 1);
      const achN = unlockNotice(await bumpAchievement(db, me.id, { casino: 1, bestPayout: Math.max(0, net) }));
      ctx.invalidateQueries();
      return {
        ok: true as const,
        message: `${spec.name}: ${result.detail} ${net > 0 ? `+${net} chip.` : net < 0 ? `${net} chip.` : "Taruhan kembali."}${achN}`,
        payout: result.payout,
        net,
        data: result.data,
      };
    },
  }),

  // Multi-spot roulette: chips placed on several spots (prototype table
  // layout) settle in ONE spin against the one server-drawn number. Same
  // gates as casinoPlay: self-exclusion, pending-hand, 1 ticket, daily
  // loss cap; table limits apply to the TOTAL placed (5–2.000 chip).
  casinoRouletteSpin: defineAction("casinoRouletteSpin", {
    description: "Spins European roulette with chips placed on one or more spots (numbers, dozens, columns, even-money, racetrack sectors), settled on the server against one drawn number.",
    request: tokenReq.extend({
      bets: z.array(z.object({
        choice: z.string().min(1).max(20),
        amount: z.number().int().positive().max(2000),
      })).min(1).max(53),
    }),
    response: z.object({
      ok: z.literal(true),
      message: z.string(),
      payout: z.number(),
      net: z.number(),
      totalBet: z.number(),
      data: z.record(z.string(), z.unknown()),
    }),
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      const spec = PVC_GAMES.roulette!;
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Bermain roulette");
      await assertNoPendingCasinoHand(db, me.id);
      await assertNotSeatedAtPvp(db, me.id);
      if (me.ticketsLeft <= 0) throw new Error("Tiket Kasino habis — 75 per hari, terisi lagi saat pergantian hari UTC.");
      // Merge duplicate spots and reject anything the table does not offer.
      const merged = new Map<string, number>();
      for (const b of args.bets) {
        if (!isValidRouletteChoice(b.choice)) throw new Error(`Spot taruhan tidak dikenal: ${b.choice}.`);
        merged.set(b.choice, (merged.get(b.choice) ?? 0) + b.amount);
      }
      const bets = [...merged.entries()].map(([choice, amount]) => ({ choice, amount }));
      const totalBet = bets.reduce((t, b) => t + b.amount, 0);
      if (totalBet < spec.minBet || totalBet > spec.maxBet) throw new Error(`Total taruhan di meja ini ${spec.minBet}–${spec.maxBet} chip — total chip terpasangmu ${totalBet}.`);
      assertLossExposure(me, totalBet);
      if (me.chips < totalBet) throw new Error("Chip tidak cukup — beli chip dengan gold dulu (1:1).");
      // Run41 sandbox fixture: a probe-seeded forced number (marker
      // row only ever written by probeSeedCasino, sandbox-gated) is
      // consumed exactly once; live worlds never carry the marker.
      const [forcedRow] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `probe:roulette-force:${me.id}`));
      let forcedNumber: number | undefined;
      if (forcedRow) {
        const claimed = await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, forcedRow.ledgerKey)).returning({ k: schema.payoutLedger.ledgerKey });
        if (claimed.length > 0 && forcedRow.amount >= 0 && forcedRow.amount <= 36) forcedNumber = forcedRow.amount;
      }
      const result = resolveRouletteBets(bets, forcedNumber);
      const net = result.payout - totalBet;
      if (!await pvcSettleBatch(db, me.id, { debitNow: totalBet, payout: result.payout, wageredTotal: totalBet, ticketCut: true }))
        throw new Error("Chip/tiket/batas rugi berubah — spin dibatalkan, tidak ada yang dipotong.");
      // Run 28: fully-hedged even-money pairs (red+black etc.)
      // settle normally but do not farm casino mission/achievement
      // counters — there is no net exposure to count.
      // Run 29 (report 10 E5): hedge = net exposure, not presence.
      // Max net win over all 37 numbers under 10% of total bet means
      // no real risk (red+black, 3 dozens, 3 columns, full cover);
      // red 1995 + black 5 keeps 99% exposure and counts normally.
      let maxNetWin = -Infinity;
      for (let n = 0; n <= 36; n++) {
        let payout = 0;
        for (const b of bets) payout += b.choice.startsWith("sector:") ? rouletteBetPayout(b.choice, b.amount, n).payout : rouletteBetPayout(b.choice, b.amount, n).payout;
        maxNetWin = Math.max(maxNetWin, payout - totalBet);
      }
      const hedged = maxNetWin < totalBet * 0.1;
      if (!hedged) await bumpMission(db, me.id, "casino", 1);
      const achN = unlockNotice(await bumpAchievement(db, me.id, { casino: hedged ? 0 : 1, bestPayout: Math.max(0, net) }));
      ctx.invalidateQueries();
      return {
        ok: true as const,
        message: `${spec.name}: ${result.detail} ${net > 0 ? `+${net} chip.` : net < 0 ? `${net} chip.` : "Taruhan kembali."}${hedged ? " (Taruhan lindung nilai dua sisi tidak menghitung progres misi/pencapaian kasino.)" : ""}${achN}`,
        payout: result.payout,
        net,
        totalBet,
        data: result.data,
      };
    },
  }),

  casinoStartHand: defineAction("casinoStartHand", {
    description: "Starts a stateful Player-vs-Com hand (blackjack, video poker, three card poker, caribbean stud, pai gow).",
    request: tokenReq.extend({
      game: z.enum(["blackjack", "videopoker", "threecard", "caribbean", "paigow"]),
      bet: z.number().int().positive().max(100000),
    }),
    response: z.object({
      ok: z.literal(true),
      message: z.string(),
      done: z.boolean(),
      payout: z.number(),
      net: z.number(),
      hand: z.record(z.string(), z.unknown()).nullable(),
    }),
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      const spec = PVC_GAMES[args.game]!;
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Bermain kasino");
      if (me.ticketsLeft <= 0) throw new Error("Tiket Kasino hari ini habis.");
      assertLossExposure(me, args.bet);
      if (args.bet < spec.minBet || args.bet > spec.maxBet) throw new Error(`Taruhan di meja ini ${spec.minBet}–${spec.maxBet} chip.`);
      if (me.chips < args.bet) throw new Error("Chip tidak cukup.");
      await assertNoPendingCasinoHand(db, me.id);
      await assertNotSeatedAtPvp(db, me.id);
      const step = startHand(args.game, args.bet);
      if (step.done) {
        const net = step.payout - args.bet;
        if (!await pvcSettleBatch(db, me.id, { debitNow: args.bet, payout: step.payout, wageredTotal: args.bet, ticketCut: true }))
          throw new Error("Chip/tiket/batas rugi berubah — tangan dibatalkan, tidak ada yang dipotong.");
        await bumpMission(db, me.id, "casino", 1);
        const achN = unlockNotice(await bumpAchievement(db, me.id, { casino: 1, bestPayout: Math.max(0, net) }));
        ctx.invalidateQueries();
        return { ok: true as const, message: step.detail + achN, done: true, payout: step.payout, net, hand: step.state ? finalHandView(args.game, step.state) : null };
      }
      const handCreatedAt = now();
      const startResults = await db.batch([
        db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${args.bet}`, ticketsLeft: sql`${schema.citizens.ticketsLeft} - 1` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, args.bet), gte(schema.citizens.ticketsLeft, 1),
            sql`${schema.citizens.lossToday} + ${args.bet} <= ${DAILY_LOSS_CAP}`)).returning({ id: schema.citizens.id }),
        db.run(sql`INSERT INTO casino_hands (citizen_id, game, bet, state_json, created_at)
          SELECT ${me.id}, ${args.game}, ${args.bet}, ${JSON.stringify({ ...step.state, wagered: args.bet })}, ${handCreatedAt} WHERE changes() > 0`),
      ] as never) as unknown[];
      if ((startResults[0] as unknown[]).length === 0) throw new Error("Chip/tiket/batas rugi berubah — tangan dibatalkan, tidak ada yang dipotong.");
      await faultPoint(db, "pvc.afterSettleBatch");
      ctx.invalidateQueries();
      return { ok: true as const, message: step.detail, done: false, payout: 0, net: 0, hand: handView(args.game, step.state!) };
    },
  }),

  casinoActHand: defineAction("casinoActHand", {
    description: "Acts on your in-progress casino hand (hit/stand/double, draw with holds, play/fold, raise/fold, settle).",
    request: tokenReq.extend({
      action: z.string().min(1).max(10),
      holds: z.array(z.number().int().min(0).max(4)).max(5).default([]),
    }),
    response: z.object({
      ok: z.literal(true),
      message: z.string(),
      done: z.boolean(),
      payout: z.number(),
      net: z.number(),
      hand: z.record(z.string(), z.unknown()).nullable(),
    }),
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // No self-exclusion gate here: finishing (or forfeiting) a hand that
      // was already dealt stays possible; exclusion blocks new entries.
      await assertGrounded(db, me.id, "Melanjutkan tangan kasino");
      const [hand] = await db.select().from(schema.casinoHands).where(eq(schema.casinoHands.citizenId, me.id));
      if (!hand) throw new Error("Tidak ada tangan yang berjalan.");
      const stored = JSON.parse(hand.stateJson) as HandState & { wagered: number };
      const step = actHand(hand.game, stored, args.action, args.holds, hand.bet);
      const wagered = stored.wagered + step.extraCost;
      if (step.done) {
        if (step.extraCost > 0) {
          assertLossExposure(me, wagered);
          if (me.chips < step.extraCost) throw new Error(`Langkah itu butuh ${step.extraCost} chip lagi — kamu punya ${me.chips}.`);
        }
        const net = step.payout - wagered;
        // Run 33: extra debit + payout + accounting + hand delete
        // ONE batch — credit can no longer be lost after delete.
        if (!await pvcSettleBatch(db, me.id, { debitNow: step.extraCost, payout: step.payout, wageredTotal: wagered, ticketCut: false, deleteHand: true }))
          throw new Error("Chip/batas rugi berubah — langkah dibatalkan, tangan tidak berubah.");
        await bumpMission(db, me.id, "casino", 1);
        const achN = unlockNotice(await bumpAchievement(db, me.id, { casino: 1, bestPayout: Math.max(0, net) }));
        ctx.invalidateQueries();
        return { ok: true as const, message: step.detail + achN, done: true, payout: step.payout, net, hand: step.state ? finalHandView(hand.game, step.state) : null };
      }
      if (step.extraCost > 0) {
        assertLossExposure(me, wagered);
        const extraKey = `pvc-hand:${me.id}:${hand.createdAt}:extra:${wagered}`;
        const [existingExtra] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, extraKey));
        if (!existingExtra) {
          if (me.chips < step.extraCost) throw new Error(`Langkah itu butuh ${step.extraCost} chip lagi — kamu punya ${me.chips}.`);
          const extraResults = await db.batch([
            db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${step.extraCost}` })
              .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, step.extraCost))).returning({ id: schema.citizens.id }),
            db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
              SELECT ${extraKey}, ${me.id}, ${step.extraCost}, 'chips', ${now()}, 1, ${now()} WHERE changes() > 0 ON CONFLICT DO NOTHING`),
          ] as never) as unknown[];
          if ((extraResults[0] as unknown[]).length === 0) throw new Error(`Langkah itu butuh ${step.extraCost} chip lagi.`);
        }
      }
      await db
        .update(schema.casinoHands)
        .set({ stateJson: JSON.stringify({ ...step.state, wagered }) })
        .where(eq(schema.casinoHands.citizenId, me.id));
      ctx.invalidateQueries();
      return { ok: true as const, message: step.detail, done: false, payout: 0, net: 0, hand: handView(hand.game, step.state!) };
    },
  }),

  casinoCancelHand: defineAction("casinoCancelHand", {
    description: "Forfeits your in-progress Player-vs-Com hand: cards have been seen, so every chip wagered on it is lost (counted toward the daily loss cap). Resume the hand instead if you want to play it out.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const [hand] = await db.select().from(schema.casinoHands).where(eq(schema.casinoHands.citizenId, me.id));
      if (!hand) throw new Error("Tidak ada tangan yang berjalan untuk dibatalkan.");
      const stored = JSON.parse(hand.stateJson) as HandState & { wagered?: number };
      const wagered = stored.wagered ?? hand.bet;
      const cancelResults = await db.batch([
        db.delete(schema.casinoHands).where(eq(schema.casinoHands.citizenId, me.id)).returning({ citizenId: schema.casinoHands.citizenId }),
        db.update(schema.citizens).set({ lossToday: sql`${schema.citizens.lossToday} + ${wagered}` })
          .where(and(eq(schema.citizens.id, me.id), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
      ] as never) as unknown[];
      if ((cancelResults[0] as unknown[]).length === 0) throw new Error("Tangan itu baru saja selesai.");
      ctx.invalidateQueries();
      return done(`Tangan ${PVC_GAMES[hand.game]?.name ?? hand.game} dilepas (forfeit) — kartu sudah terlihat, jadi ${wagered} chip yang dipertaruhkan hangus dan dihitung ke batas rugi harian. Lanjutkan tangan bila ingin memainkannya sampai selesai.`);
    },
  }),

  // ---------------- casino: real PvP tables ----------------
  createTable: defineAction("createTable", {
    description: "Opens a PvP casino table (Domino QiuQiu or Gaple) at a stake tier and takes the host's seat; the ante is escrowed into the pot. QiuQiu tiers: pemula/standar/ekspres. Gaple tiers: rendah/menengah/tinggi, variant rakyat (folk) or turnamen (PORDI).",
    request: tokenReq.extend({
      game: z.enum(["qiuqiu", "gaple"]),
      tier: z.enum(["pemula", "standar", "ekspres", "rendah", "menengah", "tinggi"]).default("pemula"),
      variant: z.enum(["rakyat", "turnamen"]).default("rakyat"),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      await assertNoPendingCasinoHand(db, me.id);
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Meja kasino PvP");
      await assertNotSeatedElsewhere(db, me.id);
      let ante = 10;
      let clockSec = 30;
      let stakePerPip = 0;
      let ticketPrice = 0;
      let variant: TableState["variant"] = "standar";
      if (args.game === "qiuqiu") {
        const tier = QQ_TIERS[args.tier as keyof typeof QQ_TIERS];
        if (!tier) throw new Error("Tier itu untuk meja Gaple — QiuQiu memakai Pemula, Standar, atau Ekspres.");
        ante = tier.ante;
        clockSec = tier.clock;
        ticketPrice = tier.ticket;
      } else {
        const tier = GAPLE_TIERS[args.tier as keyof typeof GAPLE_TIERS];
        if (!tier) throw new Error("Tier itu untuk meja QiuQiu — Gaple memakai Rendah, Menengah, atau Tinggi.");
        ante = tier.ante;
        stakePerPip = tier.stake;
        variant = args.variant;
        clockSec = variant === "turnamen" ? 15 : 30;
      }
      if (me.ticketsLeft <= 0) throw new Error("Tiket Kasino hari ini habis — meja PvP juga memakai 1 tiket per ronde.");
      assertLossExposure(me, ante);
      if (me.chips < ante) throw new Error(`Ante meja ini ${ante} chip — chip kamu kurang.`);
      const all = await db.select().from(schema.casinoTables);
      const codes = new Set(all.map((t) => (JSON.parse(t.stateJson) as TableState).code));
      let code = newRoomCode();
      while (codes.has(code)) code = newRoomCode();
      const state: TableState = {
        game: args.game,
        variant,
        tier: args.tier,
        hostId: me.id,
        ante,
        clockSec,
        stakePerPip,
        ticketPrice,
        code,
        phase: "lobby",
        seats: [{ citizenId: me.id, name: me.name }],
        pot: ante,
        jackpot: 0,
        tickets: [],
        history: [`${me.name} membuka meja (kode ${code}).`],
        emotes: [],
      };
      // Run 33: ante debit + table insert ONE batch — crash cannot
      // burn the ante without a table (or mint a free table).
      const createResults = await db.batch([
        db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${ante}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, ante))).returning({ id: schema.citizens.id }),
        db.run(sql`INSERT INTO casino_tables (game, state_json, updated_at, created_at)
          SELECT ${args.game}, ${JSON.stringify(state)}, ${now()}, ${now()} WHERE changes() > 0`),
      ] as never) as unknown[];
      if ((createResults[0] as unknown[]).length === 0) throw new Error(`Ante meja ini ${ante} chip — chip kamu kurang.`);
      // Run74: echo the table id — the host needs it for
      // startTableRound/leaveTable and previously had to read it
      // back out of the snapshot (probe had to brute-force ids).
      const [createdTable] = await db.select().from(schema.casinoTables).where(sql`json_extract(${schema.casinoTables.stateJson}, '$.code') = ${code}`);
      await faultPoint(db, "casino.afterEscrowBatch");
      await logEvent(db, "casino", `${me.name} membuka meja ${args.game === "qiuqiu" ? "Domino QiuQiu" : `Gaple ${variant === "turnamen" ? "Turnamen" : "Rakyat"}`} (PvP, ante ${ante}, kode ${code}).`, me.id);
      ctx.invalidateQueries();
      return done(`Meja #${createdTable?.id ?? "?"} terbuka dengan kode ${code}. Kamu duduk; ante ${ante} chip masuk pot. Satu akun hanya boleh duduk di satu meja.`);
    },
  }),

  joinTable: defineAction("joinTable", {
    description: "Sits at an open PvP table, escrowing the table ante. One seat per account across all tables.",
    request: tokenReq.extend({ tableId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      await assertNoPendingCasinoHand(db, me.id);
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Meja kasino PvP");
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.phase !== "lobby") throw new Error("Meja itu sedang di tengah ronde.");
      if (state.seats.some((s) => s.citizenId === me.id)) throw new Error("Kamu sudah duduk.");
      await assertNotSeatedElsewhere(db, me.id, table.id);
      const maxSeats = state.game === "qiuqiu" ? 6 : 4;
      if (state.seats.length >= maxSeats) throw new Error("Meja penuh.");
      if (me.ticketsLeft <= 0) throw new Error("Tiket Kasino hari ini habis — meja PvP juga memakai 1 tiket per ronde.");
      assertLossExposure(me, state.ante);
      if (me.chips < state.ante) throw new Error(`Ante meja ini ${state.ante} chip.`);
      state.seats.push({ citizenId: me.id, name: me.name });
      state.pot += state.ante;
      pushHistory(state, `${me.name} duduk di meja.`);
      const joinResults = await db.batch([
        db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${state.ante}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, state.ante))).returning({ id: schema.citizens.id }),
        db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() })
          .where(and(eq(schema.casinoTables.id, table.id), sql`changes() > 0`)).returning({ id: schema.casinoTables.id }),
      ] as never) as unknown[];
      if ((joinResults[0] as unknown[]).length === 0) throw new Error(`Ante meja ini ${state.ante} chip.`);
      await faultPoint(db, "casino.afterEscrowBatch");
      await logEvent(db, "casino", `${me.name} duduk di meja ${state.game === "qiuqiu" ? "Domino QiuQiu" : "Gaple"} ${state.code}.`, me.id);
      ctx.invalidateQueries();
      return done("Kamu duduk. Perhatikan meja — tuan rumah yang memulai ronde.");
    },
  }),

  joinTableByCode: defineAction("joinTableByCode", {
    description: "Sits at a PvP table found by its room code (private/faction tables).",
    request: tokenReq.extend({ code: z.string().trim().min(4).max(8) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      await assertNoPendingCasinoHand(db, me.id);
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Meja kasino PvP");
      const all = await db.select().from(schema.casinoTables);
      const code = args.code.toUpperCase();
      // Match against the normalised code (the same repair getWorld applies
      // and persists), so a legacy row whose stored code was placeholder
      // dashes stays joinable by the real code players see.
      const found = all.find((t) => normalizeTableState(JSON.parse(t.stateJson) as TableState).code === code);
      if (!found) throw new Error(`Tidak ada meja dengan kode ${code}.`);
      const state = normalizeTableState(JSON.parse(found.stateJson) as TableState);
      await claimTable(db, found);
      if (state.phase !== "lobby") throw new Error("Meja itu sedang di tengah ronde.");
      if (state.seats.some((s) => s.citizenId === me.id)) throw new Error("Kamu sudah duduk.");
      await assertNotSeatedElsewhere(db, me.id, found.id);
      const maxSeats = state.game === "qiuqiu" ? 6 : 4;
      if (state.seats.length >= maxSeats) throw new Error("Meja penuh.");
      if (me.ticketsLeft <= 0) throw new Error("Tiket Kasino hari ini habis — meja PvP juga memakai 1 tiket per ronde.");
      assertLossExposure(me, state.ante);
      if (me.chips < state.ante) throw new Error(`Ante meja ini ${state.ante} chip.`);
      state.seats.push({ citizenId: me.id, name: me.name });
      state.pot += state.ante;
      pushHistory(state, `${me.name} masuk lewat kode ruang.`);
      const joinCodeResults = await db.batch([
        db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${state.ante}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, state.ante))).returning({ id: schema.citizens.id }),
        db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() })
          .where(and(eq(schema.casinoTables.id, found.id), sql`changes() > 0`)).returning({ id: schema.casinoTables.id }),
      ] as never) as unknown[];
      if ((joinCodeResults[0] as unknown[]).length === 0) throw new Error(`Ante meja ini ${state.ante} chip.`);
      await faultPoint(db, "casino.afterEscrowBatch");
      ctx.invalidateQueries();
      return done(`Duduk di meja ${code}.`);
    },
  }),

  leaveTable: defineAction("leaveTable", {
    description: "Leaves a PvP table in the lobby and refunds the ante (mid-round leaves are refused).",
    request: tokenReq.extend({ tableId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      const idx = state.seats.findIndex((s) => s.citizenId === me.id);
      if (idx < 0) throw new Error("Kamu tidak duduk di sana.");
      if (state.phase === "play") throw new Error("Sedang di tengah ronde — selesaikan tangannya atau tunggu sampai selesai.");
      state.seats.splice(idx, 1);
      state.pot -= state.ante;
      const hadTicket = state.tickets.includes(me.id);
      state.tickets = state.tickets.filter((id) => id !== me.id);
      let refund = state.ante + (hadTicket ? state.ticketPrice : 0);
      if (hadTicket) {
        state.jackpot = Math.max(0, state.jackpot - state.ticketPrice);
        if (state.jackpotBuyers) state.jackpotBuyers[String(me.id)] = Math.max(0, (state.jackpotBuyers[String(me.id)] ?? 0) - state.ticketPrice);
      }
      if (state.seats.length === 0 && state.jackpot > 0) {
        // Run 26 B4: carry-over returns to ticket buyers, not the
        // last leaver.
        await refundJackpotToBuyers(db, state, table.id);
      }
      if (state.seats.length > 0) pushHistory(state, `${me.name} berdiri dari meja.`);
      // Run 33: table persist + refund ONE batch (refund gated on
      // the seat actually leaving) — replay finds no seat.
      const leaveResults = await db.batch([
        state.seats.length === 0
          ? db.delete(schema.casinoTables).where(eq(schema.casinoTables.id, table.id)).returning({ id: schema.casinoTables.id })
          : db.update(schema.casinoTables).set({ stateJson: JSON.stringify((state.hostId === me.id ? { ...state, hostId: state.seats[0]!.citizenId } : state)), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id)).returning({ id: schema.casinoTables.id }),
        db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} + ${refund}` }).where(and(eq(schema.citizens.id, me.id), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
        // Run34 F5: daily ticket cut for a not-yet-started round
        // (pendingNonce marker) returns on leave, marker deleted so
        // a rejoin+start cuts exactly once again.
        ...(state.pendingNonce ? [
          db.update(schema.citizens).set({ ticketsLeft: sql`min(75, ${schema.citizens.ticketsLeft} + 1)` })
            .where(and(eq(schema.citizens.id, me.id), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${`table:${table.id}:${state.pendingNonce}:ticket:${me.id}`})`)),
          db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `table:${table.id}:${state.pendingNonce}:ticket:${me.id}`)),
        ] : []),
      ] as never) as unknown[];
      if ((leaveResults[0] as unknown[]).length === 0) throw new Error("Meja berubah — berdiri dibatalkan, tidak ada refund ganda.");
      ctx.invalidateQueries();
      return done("Berdiri dari meja; ante (dan tiket jackpot bila ada) dikembalikan.");
    },
  }),

  startTableRound: defineAction("startTableRound", {
    description: "Host starts a PvP round. QiuQiu: ante is in, 3 tiles each, betting round 1 opens (4th tile and round 2 follow). Gaple: deals 7 each under the table's system (Rakyat folk or Turnamen PORDI).",
    request: tokenReq.extend({ tableId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Meja kasino PvP");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.hostId !== me.id) throw new Error("Hanya tuan rumah yang memulai ronde.");
      if (state.phase !== "lobby") throw new Error("Satu ronde sudah berjalan.");
      // Seat-count gate BEFORE any ticket is deducted: a failed start
      // (Gaple short of 4, QiuQiu short of 2) must never consume the
      // seated players' daily casino tickets.
      if (state.game === "gaple" && state.seats.length !== 4) throw new Error("Gaple butuh tepat 4 pemain yang duduk (2v2).");
      if (state.game === "qiuqiu" && state.seats.length < 2) throw new Error("QiuQiu butuh minimal 2 pemain yang duduk.");
      // Run75 forced-hand fixture consumption (sandbox-seeded marker
      // only; live tables never carry one because seeding is gated).
      // Validated BEFORE any ticket is cut; expired/mismatched markers
      // are deleted and the round deals normally — never silently
      // attached to a later round or a different seat set.
      let forcedHands: Record<string, Tile[]> | null = null;
      if (state.game === "qiuqiu") {
        const markerKey = `probe:forced-hands:${table.id}`;
        const [marker] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, markerKey));
        if (marker) {
          let parsed: { hands?: Record<string, Tile[]>; expiresAt?: number } = {};
          try { parsed = JSON.parse(marker.currency) as typeof parsed; } catch { parsed = {}; }
          const seatKey = state.seats.map((seat) => String(seat.citizenId)).sort().join(",");
          const handKey = Object.keys(parsed.hands ?? {}).sort().join(",");
          if ((parsed.expiresAt ?? 0) > now() && seatKey === handKey && parsed.hands) forcedHands = parsed.hands;
          await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, markerKey));
        }
      }
      // Every seated player pays 1 casino ticket for this round/match and
      // must still fit the ante inside today's loss cap — checked for all
      // seats before anything is dealt, then deducted atomically per seat.
      let folkCap = Number.POSITIVE_INFINITY;
      for (const seat of state.seats) {
        const settledSeat = await loadCitizen(db, seat.citizenId);
        const c = settledSeat?.row;
        if (!c || c.ticketsLeft <= 0) throw new Error(`${seat.name} kehabisan Tiket Kasino hari ini — ronde tidak bisa dimulai sampai ia berdiri.`);
        if (c.selfExclUntil > now()) throw new Error(`${seat.name} sedang dalam pengecualian diri — ronde tidak bisa dimulai sampai ia berdiri.`);
        if (c.jailedUntil > now() || c.hospitalUntil > now()) throw new Error(`${seat.name} sedang di penjara/rumah sakit — ronde tidak bisa dimulai sampai ia bebas atau berdiri.`); // Run49
        if (c.lossToday + state.ante > DAILY_LOSS_CAP) throw new Error(`${seat.name} sudah mencapai batas rugi harian — ronde tidak bisa dimulai sampai ia berdiri.`);
        // Run 31 (report 10 F2): folk exposure is symmetric — amount
        // per player capped by the thinnest wallet/loss allowance at
        // the table, so downside cannot be capped while upside runs.
        folkCap = Math.min(folkCap, state.ante + Math.min(c.chips, Math.max(0, DAILY_LOSS_CAP - c.lossToday - state.ante)));
      }
      if (state.game === "gaple" && state.variant === "rakyat") state.folkAmountCap = folkCap;
      // Run 33: pendingNonce persisted BEFORE ticket cuts; retry
      // reuses it and per-seat markers make each cut exactly-once.
      state.roundNonce = state.pendingNonce ?? `${now()}-${randInt(0, 999999999)}`;
      state.pendingNonce = state.roundNonce;
      await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id));
      for (const seat of state.seats) {
        const ticketKey = `table:${table.id}:${state.roundNonce}:ticket:${seat.citizenId}`;
        const [existingTicket] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, ticketKey));
        if (existingTicket) continue;
        const ticketBatch = await db.batch([
          db.update(schema.citizens).set({ ticketsLeft: sql`${schema.citizens.ticketsLeft} - 1` })
            .where(and(eq(schema.citizens.id, seat.citizenId), gte(schema.citizens.ticketsLeft, 1),
              sql`NOT EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${ticketKey})`)).returning({ id: schema.citizens.id }),
          db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
            SELECT ${ticketKey}, ${seat.citizenId}, 1, 'chips', ${now()}, 1, ${now()} WHERE changes() > 0 ON CONFLICT DO NOTHING`),
        ] as never) as unknown[];
        if ((ticketBatch[0] as unknown[]).length === 0) throw new Error(`${seat.name} kehabisan Tiket Kasino hari ini — ronde tidak dimulai (tiket kursi lain yang sudah terpotong tidak dipotong lagi saat coba ulang).`);
      }
      state.pendingNonce = undefined;
      if (state.game === "qiuqiu") {
        let deck = shuffle(dominoSet());
        const hands: Record<string, Tile[]> = {};
        const bets: Record<string, QqBet> = {};
        if (forcedHands) {
          // Deal the first 3 forced tiles; the 4th tiles sit on top of
          // the remaining deck in seat order (qqAfterAction pops one
          // per active seat). A bet1 fold shifts later 4th tiles —
          // declared fixture semantics, showdown cells keep all in.
          const used = new Set(Object.values(forcedHands).flat().map((t) => `${t[0]}-${t[1]}`));
          deck = deck.filter((t) => !used.has(`${t[0]}-${t[1]}`));
          for (let i = state.seats.length - 1; i >= 0; i--) deck.push(forcedHands[String(state.seats[i]!.citizenId)]![3]!);
        }
        for (const seat of state.seats) {
          hands[String(seat.citizenId)] = forcedHands
            ? forcedHands[String(seat.citizenId)]!.slice(0, 3)
            : [deck.pop()!, deck.pop()!, deck.pop()!];
          bets[String(seat.citizenId)] = { total: state.ante, round: 0, folded: false, acted: false, allin: false };
        }
        const dealerIdx = state.lastDealerId
          ? (state.seats.findIndex((s) => s.citizenId === state.lastDealerId) + 1) % state.seats.length
          : 0;
        state.lastDealerId = state.seats[dealerIdx]!.citizenId;
        state.hands = hands;
        state.lastHands = undefined;
        state.lastEvals = undefined;
        state.qq = {
          stage: "bet1",
          dealerIdx,
          turnIdx: (dealerIdx + 1) % state.seats.length,
          turnEndsAt: now() + state.clockSec * 1000,
          currentBet: 0,
          bets,
          pairings: {},
          deck,
        };
        state.phase = "play";
        pushHistory(state, `Ronde dimulai — 3 kartu dibagikan, putaran taruhan 1. Bandar: ${state.seats[dealerIdx]!.name}.`);
        await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id));
        for (const seat of state.seats) {
          const mKey = `table:${table.id}:${state.roundNonce}:mission:${seat.citizenId}`;
          const mMarker = await db.insert(schema.payoutLedger).values({ ledgerKey: mKey, citizenId: seat.citizenId, amount: 0, currency: "chips", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
          if (mMarker.length > 0) { await bumpMission(db, seat.citizenId, "casino", 1); await bumpAchievement(db, seat.citizenId, { casino: 1 }); }
        }
        await logEvent(db, "casino", `Satu tangan QiuQiu dimulai di meja ${state.code} bersama ${state.seats.map((s) => s.name).join(", ")}.`);
        ctx.invalidateQueries();
        return done("QiuQiu dimulai: 3 kartu per pemain. Putaran taruhan 1 — pemain di kiri bandar bertindak pertama.");
      }
      // Gaple (seat count already gated above, before ticket deduction)
      const prevWinnerId = state.gaple?.lastWinnerId ?? null;
      state.gaple = { teamPoints: [0, 0], deal: 1, dead: {}, lastDealResult: state.gaple?.lastDealResult ?? null, lastWinnerId: prevWinnerId, lastPlayerId: null, leadTile: null, leadDouble: false, leadNote: null };
      dealGapleHand(state, null);
      state.phase = "play";
      pushHistory(state, `Babak 1 dimulai (${state.variant === "turnamen" ? "Turnamen" : "Rakyat"}). ${state.gaple.leadNote ?? ""}`);
      await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id));
      for (const seat of state.seats) {
        const mKey = `table:${table.id}:${state.roundNonce}:mission:${seat.citizenId}`;
        const mMarker = await db.insert(schema.payoutLedger).values({ ledgerKey: mKey, citizenId: seat.citizenId, amount: 0, currency: "chips", paidAt: now(), committed: 1, createdAt: now() }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
        if (mMarker.length > 0) { await bumpMission(db, seat.citizenId, "casino", 1); await bumpAchievement(db, seat.citizenId, { casino: 1 }); }
      }
      await logEvent(db, "casino", `Satu ronde Gaple ${state.variant} dimulai di meja ${state.code} bersama ${state.seats.map((s) => s.name).join(", ")}.`);
      ctx.invalidateQueries();
      return done(`Gaple ${state.variant === "turnamen" ? "Turnamen" : "Rakyat"} dimulai: 7 kartu per pemain. ${state.gaple.leadNote ?? ""}`);
    },
  }),

  qiuAct: defineAction("qiuAct", {
    description: "QiuQiu betting action on your turn: cek (check), ikut (call), lipat (fold), naik (fixed-limit raise of one ante), allin. If the clock runs out the server auto-checks when nothing is owed, otherwise auto-folds (never auto-calls); late manual moves count as timeouts and repeated timeouts sit you out.",
    request: tokenReq.extend({
      tableId: z.number().int().positive(),
      move: z.enum(["cek", "ikut", "lipat", "naik", "allin"]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // Finishing a live round stays allowed under self-exclusion.
      await assertGrounded(db, me.id, "Meja QiuQiu");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.game !== "qiuqiu" || state.phase !== "play" || !state.qq || !state.hands) throw new Error("Tidak ada tangan QiuQiu yang berjalan.");
      const qq = state.qq;
      const seatIdx = state.seats.findIndex((s) => s.citizenId === me.id);
      if (seatIdx < 0) throw new Error("Kamu tidak duduk di sana.");
      const bet = qq.bets[String(me.id)];
      if (!bet) throw new Error("Kamu tidak ikut tangan ini.");
      if (bet.folded) throw new Error("Kamu sudah melipat tangan ini.");
      if (qq.turnIdx !== seatIdx) throw new Error("Bukan giliranmu.");
      if (now() <= qq.turnEndsAt) state.seats[seatIdx]!.timeouts = 0;
      if (now() > qq.turnEndsAt) {
        state.seats[seatIdx]!.timeouts = (state.seats[seatIdx]!.timeouts ?? 0) + 1;
        if (bet.round >= qq.currentBet || bet.allin) {
          bet.acted = true;
          pushHistory(state, `${me.name} kehabisan waktu — cek otomatis (${bet.allin ? "sudah all-in, tangan tetap hidup" : "tidak ada taruhan untuk diikuti"}).`);
        } else {
          bet.folded = true;
          bet.acted = true;
          pushHistory(state, `${me.name} kehabisan waktu — lipat otomatis.`);
        }
        const msg = await qqAfterAction(db, state, table.id);
        await persistTable(db, state, table.id);
        ctx.invalidateQueries();
        return done(msg || "Waktu habis — cek/lipat otomatis (tidak pernah auto-ikut).");
      }
      let chips = me.chips;
      const pay = async (amount: number) => {
        if (amount <= 0) return;
        if (chips < amount) throw new Error("Chip tidak cukup untuk gerakan itu.");
        assertLossExposure(me, bet.total + amount + (state.tickets.includes(me.id) ? state.ticketPrice : 0));
        chips -= amount;
        bet.round += amount;
        bet.total += amount;
        state.pot += amount;
        if (chips === 0) bet.allin = true;
      };
      if (args.move === "lipat") {
        // Run 23: an all-in player has nothing left to protect — fold
        // after all-in is rejected (hand stays live to showdown).
        if (bet.allin) throw new Error("Kamu sudah all-in — tanganmu tetap hidup sampai showdown, tidak bisa lipat.");
        bet.folded = true;
        bet.acted = true;
        pushHistory(state, `${me.name} lipat.`);
      } else if (args.move === "cek") {
        if (bet.round < qq.currentBet) throw new Error(`Ada taruhan ${qq.currentBet} chip — kamu harus ikut, naik, all-in, atau lipat.`);
        bet.acted = true;
      } else if (args.move === "ikut") {
        const need = qq.currentBet - bet.round;
        if (need <= 0) throw new Error("Tidak ada taruhan untuk diikuti — cek saja.");
        await pay(Math.min(need, chips));
        bet.acted = true;
        pushHistory(state, `${me.name} ikut ${Math.min(need, me.chips)} chip.`);
      } else if (args.move === "naik") {
        const target = qq.currentBet + state.ante; // fixed-limit: one ante per raise
        const need = target - bet.round;
        if (need <= 0) throw new Error("Taruhanmu sudah di atas batas naik.");
        if (chips === 0) throw new Error("Chip habis — all-in atau lipat.");
        await pay(Math.min(need, chips));
        if (bet.round > qq.currentBet) {
          qq.currentBet = bet.round;
          for (const s of state.seats) {
            const b = qq.bets[String(s.citizenId)];
            if (b && !b.folded && !b.allin && s.citizenId !== me.id) b.acted = false;
          }
        }
        bet.acted = true;
        pushHistory(state, `${me.name} naik ke ${bet.round} chip (batas tetap: +${state.ante}).`);
      } else {
        // allin — capped by the remaining daily loss allowance
        if (chips <= 0) throw new Error("Tidak ada chip tersisa untuk all-in.");
        const allowance = Math.max(0, DAILY_LOSS_CAP - me.lossToday - bet.total - (state.tickets.includes(me.id) ? state.ticketPrice : 0));
        if (allowance <= 0) throw new Error("Sisa batas rugi harianmu habis — lipat saja.");
        await pay(Math.min(chips, allowance));
        bet.allin = true;
        bet.acted = true;
        if (bet.round > qq.currentBet) {
          qq.currentBet = bet.round;
          for (const s of state.seats) {
            const b = qq.bets[String(s.citizenId)];
            if (b && !b.folded && !b.allin && s.citizenId !== me.id) b.acted = false;
          }
        }
        pushHistory(state, `${me.name} ALL-IN — total ${bet.total} chip di pot.`);
      }
      if (chips !== me.chips) {
        // Run 33: pay debit + marker (bet.total strictly increases
        // per pay) one batch — replay after crash-before-persist
        // sees the marker and does not debit twice.
        const payAmount = me.chips - chips;
        const payKey = `table:${table.id}:${state.roundNonce ?? "legacy"}:qqpay:${me.id}:${bet.total}`;
        const [existingPay] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, payKey));
        if (!existingPay) {
          const payBatch = await db.batch([
            db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${payAmount}` })
              .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, payAmount),
                sql`NOT EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${payKey})`)).returning({ id: schema.citizens.id }),
            db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
              SELECT ${payKey}, ${me.id}, ${payAmount}, 'chips', ${now()}, 1, ${now()} WHERE changes() > 0 ON CONFLICT DO NOTHING`),
            // Run34 F2: persist updated bet/pot in the SAME batch —
            // crash after debit can no longer orphan chips on a
            // different next move.
            db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() })
              .where(and(eq(schema.casinoTables.id, table.id), sql`changes() > 0`)),
          ] as never) as unknown[];
          if ((payBatch[0] as unknown[]).length === 0) throw new Error("Chip tidak cukup untuk gerakan itu.");
        }
      }
      const msg = await qqAfterAction(db, state, table.id);
      await persistTable(db, state, table.id);
      ctx.invalidateQueries();
      return done(msg || `${args.move === "cek" ? "Cek" : args.move === "ikut" ? "Ikut" : args.move === "naik" ? "Naik" : args.move === "allin" ? "All-in" : "Lipat"} tercatat. Pot sekarang ${state.pot} chip.`);
    },
  }),

  qiuSetPairing: defineAction("qiuSetPairing", {
    description: "Chooses which of the three pairings of your 4 QiuQiu tiles counts at showdown (the game's core skill). Without a choice the server uses your best pairing.",
    request: tokenReq.extend({
      tableId: z.number().int().positive(),
      pairing: z.number().int().min(0).max(2),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // Finishing a live round stays allowed under self-exclusion.
      await assertGrounded(db, me.id, "Meja kasino PvP");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.game !== "qiuqiu" || state.phase !== "play" || !state.qq || !state.hands) throw new Error("Tidak ada tangan QiuQiu yang berjalan.");
      const hand = state.hands[String(me.id)];
      if (!hand) throw new Error("Kamu tidak ikut tangan ini.");
      if (hand.length !== 4) throw new Error("Pasangan dipilih setelah kartu ke-4 dibagikan.");
      state.qq.pairings[String(me.id)] = args.pairing;
      await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id));
      ctx.invalidateQueries();
      const ev = qiuEvaluate(hand, args.pairing);
      return done(`Pasangan dipilih: ${ev.name} (pasangan atas ${ev.hi}, bawah ${ev.lo}).`);
    },
  }),

  buyJackpotTicket: defineAction("buyJackpotTicket", {
    description: "Buys a QiuQiu jackpot ticket for the current/next hand at this table. The pool is funded only by tickets; a ticket holder who wins the showdown with a special hand (Murni Besar/Kecil or Enam Dewa) takes the pool. Folded hands never qualify.",
    request: tokenReq.extend({ tableId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      assertNotSelfExcluded(me);
      await assertGrounded(db, me.id, "Meja QiuQiu");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.game !== "qiuqiu") throw new Error("Tiket jackpot adalah fitur QiuQiu.");
      if (!state.seats.some((s) => s.citizenId === me.id)) throw new Error("Duduk di meja dulu.");
      if (state.tickets.includes(me.id)) throw new Error("Kamu sudah memegang tiket untuk tangan ini.");
      if (state.phase === "play") {
        throw new Error("Tiket jackpot hanya bisa dibeli di lobi, sebelum kartu dibagikan — tidak setelah melihat kartumu.");
      }
      assertLossExposure(me, state.ante + state.ticketPrice);
      if (me.chips < state.ticketPrice) throw new Error(`Tiket jackpot berharga ${state.ticketPrice} chip di sini.`);
      state.tickets.push(me.id);
      state.jackpot += state.ticketPrice;
      state.jackpotEpoch = (state.jackpotEpoch ?? 0) + 1;
      state.jackpotBuyers = state.jackpotBuyers ?? {};
      state.jackpotBuyers[String(me.id)] = (state.jackpotBuyers[String(me.id)] ?? 0) + state.ticketPrice;
      pushHistory(state, `${me.name} membeli tiket jackpot (${state.ticketPrice} chip). Pool: ${state.jackpot}.`);
      const jackpotResults = await db.batch([
        db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${state.ticketPrice}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.chips, state.ticketPrice))).returning({ id: schema.citizens.id }),
        db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() })
          .where(and(eq(schema.casinoTables.id, table.id), sql`changes() > 0`)).returning({ id: schema.casinoTables.id }),
      ] as never) as unknown[];
      if ((jackpotResults[0] as unknown[]).length === 0) throw new Error(`Tiket jackpot berharga ${state.ticketPrice} chip di sini.`);
      await faultPoint(db, "casino.afterEscrowBatch");
      ctx.invalidateQueries();
      return done(`Tiket jackpot dibeli. Pool sekarang ${state.jackpot} chip — tangan spesial yang menang showdown membawanya pulang.`);
    },
  }),

  tableEmote: defineAction("tableEmote", {
    description: "Sends a quick reaction at a PvP table you are seated at (light social layer, no open chat).",
    request: tokenReq.extend({
      tableId: z.number().int().positive(),
      emote: z.enum(["Mantap!", "Gas!", "Ayo!", "Hmm…", "Tunggu…", "Kartu bagus.", "Ampun, bandar.", "Lanjut!"]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      if (!state.seats.some((s) => s.citizenId === me.id)) throw new Error("Hanya pemain yang duduk yang bisa bereaksi di meja.");
      const lastEmote = [...state.emotes].reverse().find((e) => e.citizenId === me.id);
      if (lastEmote && now() - lastEmote.at < 3000) throw new Error("Reaksi terlalu cepat — jeda 3 detik antar-reaksi.");
      await claimTable(db, table);
      state.emotes.push({ citizenId: me.id, name: me.name, emote: args.emote, at: now() });
      state.emotes = state.emotes.slice(-10);
      // Emote does not extend lobby TTL.
      await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: table.updatedAt }).where(eq(schema.casinoTables.id, table.id));
      ctx.invalidateQueries();
      return done(`${me.name}: “${args.emote}”`);
    },
  }),

  gaplePlay: defineAction("gaplePlay", {
    description: "Plays one of your dominoes onto the Gaple board (left or right end) on your turn, under the table's system (Rakyat folk or Turnamen PORDI).",
    request: tokenReq.extend({
      tableId: z.number().int().positive(),
      tileIndex: z.number().int().min(0).max(6),
      side: z.enum(["left", "right"]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // Finishing a live round stays allowed under self-exclusion.
      await assertGrounded(db, me.id, "Meja kasino PvP");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.game !== "gaple" || state.phase !== "play" || !state.hands || !state.board || !state.gaple) throw new Error("Tidak ada ronde Gaple yang berjalan.");
      const turnSeat = state.seats[state.turn ?? 0];
      if (!turnSeat || turnSeat.citizenId !== me.id) throw new Error("Bukan giliranmu.");
      if (state.turnEndsAt && now() > state.turnEndsAt) {
        // Run 23: resolve the timeout NOW (one AFK count, auto-move)
        // instead of counting here and again on the next poll.
        await processTableTimeouts(db, state, table.id);
        await persistTable(db, state, table.id);
        throw new Error("Waktu giliranmu sudah habis — gerakan manual terlambat ditolak; giliranmu dimainkan otomatis (satu timeout AFK).");
      }
      turnSeat.timeouts = 0;
      const hand = state.hands[String(me.id)]!;
      const tile = hand[args.tileIndex];
      if (!tile) throw new Error("Tidak ada kartu seperti itu di tanganmu.");
      const board = state.board;
      const g = state.gaple;
      // Turnamen domi classification needs the ends as they were BEFORE
      // this tile lands (ceki = the tile could fit both open ends).
      const fitsBoth =
        board.played.length > 0 &&
        (tile[0] === board.left || tile[1] === board.left) &&
        (tile[0] === board.right || tile[1] === board.right);
      let oriented: Tile = tile;
      if (board.played.length === 0) {
        if (g.leadTile && !(tile[0] === g.leadTile[0] && tile[1] === g.leadTile[1])) {
          throw new Error(`Babak ini dibuka dengan [${g.leadTile[0]}|${g.leadTile[1]}] — pemegangnya wajib memainkannya.`);
        }
        if (g.leadDouble && tile[0] !== tile[1]) throw new Error("Pemenang babak lalu wajib membuka dengan balak (kartu ganda).");
        board.left = tile[0];
        board.right = tile[1];
      } else if (args.side === "left") {
        if (tile[0] !== board.left && tile[1] !== board.left) throw new Error(`Kartu itu tidak cocok dengan ujung kiri (${board.left}).`);
        oriented = tile[1] === board.left ? tile : [tile[1], tile[0]];
        board.left = oriented[0];
      } else {
        if (tile[0] !== board.right && tile[1] !== board.right) throw new Error(`Kartu itu tidak cocok dengan ujung kanan (${board.right}).`);
        oriented = tile[0] === board.right ? tile : [tile[1], tile[0]];
        board.right = oriented[1];
      }
      board.played.push({ citizenId: me.id, tile: oriented, side: args.side });
      g.lastPlayerId = me.id;
      hand.splice(args.tileIndex, 1);
      state.passes = 0;
      let message = `Memasang [${tile[0]}|${tile[1]}].`;
      if (hand.length === 0) {
        if (state.variant === "turnamen") {
          const domi = classifyDomi(state, tile, fitsBoth, me.id);
          message = await settleTurnamenDeal(db, state, table.id, { kind: "domi", citizenId: me.id, points: domi.points, label: domi.label });
        } else {
          message = await settleFolkHand(db, state, table.id, me.id);
        }
      } else {
        state.turn = ((state.turn ?? 0) + 1) % state.seats.length;
        state.turnEndsAt = now() + state.clockSec * 1000;
      }
      await persistTable(db, state, table.id);
      ctx.invalidateQueries();
      return done(message);
    },
  }),

  gapleDiscard: defineAction("gapleDiscard", {
    description: "Gaple Rakyat (folk) only: when stuck you must discard one tile face-down as a dead tile — its pips count against you at scoring. Passing does not exist at Rakyat tables.",
    request: tokenReq.extend({
      tableId: z.number().int().positive(),
      tileIndex: z.number().int().min(0).max(6),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // Finishing a live round stays allowed under self-exclusion.
      await assertGrounded(db, me.id, "Meja kasino PvP");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.game !== "gaple" || state.phase !== "play" || !state.hands || !state.board || !state.gaple) throw new Error("Tidak ada ronde Gaple yang berjalan.");
      if (state.variant !== "rakyat") throw new Error("Meja Turnamen memakai sistem lewati (pass) — kartu mati hanya ada di meja Rakyat.");
      const turnSeat = state.seats[state.turn ?? 0];
      if (!turnSeat || turnSeat.citizenId !== me.id) throw new Error("Bukan giliranmu.");
      if (state.turnEndsAt && now() > state.turnEndsAt) {
        // Run 23: resolve the timeout NOW (one AFK count, auto-move)
        // instead of counting here and again on the next poll.
        await processTableTimeouts(db, state, table.id);
        await persistTable(db, state, table.id);
        throw new Error("Waktu giliranmu sudah habis — gerakan manual terlambat ditolak; giliranmu dimainkan otomatis (satu timeout AFK).");
      }
      turnSeat.timeouts = 0;
      const hand = state.hands[String(me.id)]!;
      const tile = hand[args.tileIndex];
      if (!tile) throw new Error("Tidak ada kartu seperti itu di tanganmu.");
      if (!gapleIsStuck(state, hand)) throw new Error("Kamu masih punya kartu yang cocok — kartu mati hanya dibuang saat benar-benar buntu.");
      hand.splice(args.tileIndex, 1);
      const dead = (state.gaple.dead[String(me.id)] ??= []);
      dead.push(tile);
      state.passes = (state.passes ?? 0) + 1;
      pushHistory(state, `${me.name} buntu — membuang satu kartu mati.`);
      let message = `Kartu mati dibuang. Pip-nya tetap dihitung melawanmu saat penilaian.`;
      if (hand.length === 0) {
        message = await settleFolkHand(db, state, table.id, null);
      } else if ((state.passes ?? 0) >= state.seats.length) {
        message = await settleFolkHand(db, state, table.id, null);
      } else {
        state.turn = ((state.turn ?? 0) + 1) % state.seats.length;
        state.turnEndsAt = now() + state.clockSec * 1000;
      }
      await persistTable(db, state, table.id);
      ctx.invalidateQueries();
      return done(message);
    },
  }),

  gaplePass: defineAction("gaplePass", {
    description: "Gaple Turnamen (PORDI) only: passes your turn — only legal when none of your tiles matches either board end. Rakyat tables use the dead-tile discard instead.",
    request: tokenReq.extend({ tableId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      // Finishing a live round stays allowed under self-exclusion.
      await assertGrounded(db, me.id, "Meja kasino PvP");
      await assertNoPendingCasinoHand(db, me.id);
      const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
      if (!table) throw new Error("Meja tidak ditemukan.");
      const state = normalizeTableState(JSON.parse(table.stateJson) as TableState);
      await claimTable(db, table);
      if (state.game !== "gaple" || state.phase !== "play" || !state.hands || !state.board || !state.gaple) throw new Error("Tidak ada ronde Gaple yang berjalan.");
      if (state.variant !== "turnamen") throw new Error("Meja Rakyat tidak mengenal pass — buang satu kartu mati saat buntu.");
      const turnSeat = state.seats[state.turn ?? 0];
      if (!turnSeat || turnSeat.citizenId !== me.id) throw new Error("Bukan giliranmu.");
      if (state.turnEndsAt && now() > state.turnEndsAt) {
        // Run 23: resolve the timeout NOW (one AFK count, auto-move)
        // instead of counting here and again on the next poll.
        await processTableTimeouts(db, state, table.id);
        await persistTable(db, state, table.id);
        throw new Error("Waktu giliranmu sudah habis — gerakan manual terlambat ditolak; giliranmu dimainkan otomatis (satu timeout AFK).");
      }
      turnSeat.timeouts = 0;
      const hand = state.hands[String(me.id)]!;
      if (!gapleIsStuck(state, hand)) throw new Error("Kamu memegang kartu yang bisa dimainkan — melewatkan giliran tidak boleh.");
      state.passes = (state.passes ?? 0) + 1;
      let message = `${me.name} melewatkan giliran.`;
      if ((state.passes ?? 0) >= state.seats.length) {
        message = await settleTurnamenDeal(db, state, table.id, { kind: "kandang" });
      } else {
        state.turn = ((state.turn ?? 0) + 1) % state.seats.length;
        state.turnEndsAt = now() + state.clockSec * 1000;
      }
      await persistTable(db, state, table.id);
      ctx.invalidateQueries();
      return done(message);
    },
  }),

  // ---------------- sandbox probe seed (verification only) ----------------
  // Run 23 gate (was: Uji name + static code only, which anyone could
  // register on live): probe actions now require a REAL environment
  // signal in code, checked server-side on every call —
  //   (a) the privileged probeEnvironment verdict: env flag
  //       PARLEMENTER_PROBE_SANDBOX=1 or a sandbox DB path, OR
  //   (b) the runtime invocation channel: viewer == null AND an
  //       "artifact-action-tool-" invocation id. That channel is the
  //       builder's sandbox action tool, which runs against a throwaway
  //       copy of the database; live players arrive with a verified
  //       viewer (local/cloudflare/peer) and schedule runs carry a
  //       delegate viewer, so both are rejected here. (Measured Run 23:
  //       ctx.spaceDir is identical live/sandbox and the privileged
  //       process env carries no DB path, so (b) is the distinguishing
  //       signal the runtime actually provides; if it ever stops
  //       distinguishing, (a) alone keeps live disabled.)
  // On top of that: Uji-prefix name, the server-only probe code,
  // rateGate, scoped ownership (a probe can only shift its OWN
  // orders/auctions/holds/companies/party wars; support shifts only
  // the caller's daerah, never global), one-way shifts, and a
  // Chronicle log for every successful call.
  probeGrant: defineAction("probeGrant", {
    description: "Sandbox-probe-only seed: grants XP/gold/Senjata/company level to a probe citizen. Requires the sandbox environment gate (env flag or builder sandbox channel) plus Uji-prefix name and probe code; rejected on the live world.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      xp: z.number().int().min(0).max(100000).optional(),
      gold: z.number().int().min(0).max(1000000).optional(),
      senjata: z.number().int().min(0).max(10000).optional(),
      companyLevel: z.number().int().min(1).max(20).optional(),
      knc: z.number().int().min(0).max(10000).optional(),
      refill: z.boolean().optional(),
      item: z.string().min(1).max(30).optional(),
      itemQty: z.number().int().min(0).max(10000).optional(),
      stat: z.number().int().min(0).max(1000).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      let row = me;
      if (args.xp) {
        // args.xp is an absolute XP floor (xpForLevel(10) ≈ 1.995), so a
        // probe passes 2500 to stand at Level 10.
        row = { ...row, xp: Math.max(row.xp, args.xp) };
      }
      if (args.gold) row = { ...row, gold: row.gold + args.gold };
      if (args.senjata) await changeInventory(db, me.id, "senjata", args.senjata);
      // knc applied via SQL after save (saveCitizen preserves kncMilli)
      if (args.refill) row = { ...row, energy: energyCap(levelOf(row.xp)), nerve: nerveCap(row.crimeXp), life: lifeCap(levelOf(row.xp)), happy: 100, jailedUntil: 0, hospitalUntil: 0, barsUpdatedAt: now() };
      if (args.item && args.itemQty) await changeInventory(db, me.id, args.item, args.itemQty);
      if (args.stat !== undefined) row = { ...row, strength: args.stat, defense: args.stat, speed: args.stat, dexterity: args.stat };
      if (args.companyLevel) {
        const mine = await db.select().from(schema.companies).where(eq(schema.companies.ownerId, me.id));
        for (const c of mine) {
          await db.update(schema.companies).set({ level: Math.max(c.level, args.companyLevel), exp: Math.max(c.exp, 100000) }).where(eq(schema.companies.id, c.id));
        }
      }
      await saveCitizen(db, row);
      if (args.knc) await db.update(schema.citizens).set({ kncMilli: sql`${schema.citizens.kncMilli} + ${args.knc * 1000}` }).where(eq(schema.citizens.id, me.id));
      await logEvent(db, "probe", `Seed probe diterapkan ke ${me.name} (XP +${args.xp ?? 0}, gold +${args.gold ?? 0}, Senjata +${args.senjata ?? 0}, level perusahaan ${args.companyLevel ?? "-"}).`, me.id);
      ctx.invalidateQueries();
      return done(`Seed probe diterapkan: kamu sekarang Level ${levelOf(row.xp)} dengan ${row.gold} gold.`);
    },
  }),

  // Run40 (reports 04/05): sandbox fixture seeders — benefit due/vault/
  // paid-rows and dividend pool, so the 30+50 ageing + 489+1 fixtures
  // are buildable in one run. Sandbox gate + Uji name + code; company
  // owner must also be a Uji probe citizen; caller seeds only own rows.
  probeSeedBenefit: defineAction("probeSeedBenefit", {
    description: "Sandbox-probe-only: seeds the caller's own benefit due on a Uji-owned listed company, optionally sets that company's vault, and inserts own benefit_paid rows at exact ages. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      companyId: z.number().int().positive(),
      dueGold: z.number().int().min(0).max(100000),
      vaultGold: z.number().int().min(0).max(1000000).optional(),
      // Run45: negative ageHours = future paid_at fixture (clamp probe), sandbox-gated
      paidRows: z.array(z.object({ amount: z.number().int().min(1).max(80), ageHours: z.number().min(-10000).max(10000) })).max(20).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const [c] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!c || c.ipo !== 1) throw new Error("Tidak ada perusahaan IPO dengan id itu.");
      const [owner] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, c.ownerId));
      if (!owner?.name.startsWith("Uji")) throw new Error("Perusahaan fixture harus milik warga Uji probe.");
      if (c.ownerId === me.id) throw new Error("Benefit fixture: pemegang tidak boleh pemilik perusahaan.");
      // Run41 scope lock (report 04 B-2): due is bounded by the
      // caller's real holding (<= 4 cycles of blocks x 20 gold) and
      // paid rows by the 80-gold cap — the seeder cannot fabricate
      // obligations beyond what the holding could ever accrue.
      const [myHolding] = await db.select().from(schema.shareHoldings).where(and(eq(schema.shareHoldings.citizenId, me.id), eq(schema.shareHoldings.companyId, c.id)));
      const maxDue = Math.floor(Math.max(0, myHolding?.qty ?? 0) / 100) * 80;
      if (args.dueGold > maxDue) throw new Error(`Benefit fixture: due ${args.dueGold} melebihi batas holdingmu (${myHolding?.qty ?? 0} lembar -> maks due ${maxDue}).`);
      const today = gameDay();
      const [existing] = await db.select().from(schema.benefitHolds)
        .where(and(eq(schema.benefitHolds.citizenId, me.id), eq(schema.benefitHolds.companyId, c.id)));
      if (existing) {
        await db.update(schema.benefitHolds).set({ dueGold: args.dueGold, dueBlocks: Math.ceil(args.dueGold / 20), sinceDay: today, blocksAtStart: 0 })
          .where(eq(schema.benefitHolds.id, existing.id));
      } else {
        await db.insert(schema.benefitHolds).values({ citizenId: me.id, companyId: c.id, sinceDay: today, lastPayoutDay: -1, cycles: 0, blocksAtStart: 0, dueGold: args.dueGold, dueBlocks: Math.ceil(args.dueGold / 20) });
      }
      if (args.vaultGold !== undefined) await db.update(schema.companies).set({ vaultGold: args.vaultGold }).where(eq(schema.companies.id, c.id));
      for (const r of args.paidRows ?? []) {
        await db.insert(schema.benefitPaid).values({ citizenId: me.id, day: today, blocks: r.amount, paidAt: now() - Math.round(r.ageHours * 3600_000) });
      }
      await logEvent(db, "probe", `Seed benefit fixture oleh ${me.name}: perusahaan #${c.id} due ${args.dueGold}, vault ${args.vaultGold ?? "-"}, ${(args.paidRows ?? []).length} baris paid.`, me.id);
      ctx.invalidateQueries();
      return done(`Benefit fixture: due ${args.dueGold} di ${c.name}, vault ${args.vaultGold ?? "tetap"}, ${(args.paidRows ?? []).length} baris benefit_paid ditanam.`);
    },
  }),

  probeSeedDividend: defineAction("probeSeedDividend", {
    description: "Sandbox-probe-only: sets the profit pool (and clears carry/week) of a Uji-owned listed company so dividend split/carry can be verified exactly. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      companyId: z.number().int().positive(),
      pool: z.number().int().min(0).max(10000000),
      carry: z.number().int().min(0).max(10000000).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const [c] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!c || c.ipo !== 1) throw new Error("Tidak ada perusahaan IPO dengan id itu.");
      const [owner] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, c.ownerId));
      if (!owner?.name.startsWith("Uji")) throw new Error("Perusahaan fixture harus milik warga Uji probe.");
      await db.update(schema.companies).set({ profitPool: args.pool, dividendCarry: args.carry ?? 0, dividendWeek: "probe-past" }).where(eq(schema.companies.id, c.id));
      await logEvent(db, "probe", `Seed dividen fixture oleh ${me.name}: perusahaan #${c.id} pool ${args.pool}.`, me.id);
      ctx.invalidateQueries();
      return done(`Dividen fixture: pool ${args.pool} di ${c.name}, carry ${args.carry ?? 0}, minggu lampau — settlement pada poll berikutnya.`);
    },
  }),

  // Run41 sandbox fixture seeders (reports 02/03/08/10): election
  // wedge, casino carryover/orphan/stale-day/forced roulette, jail/
  // bust-cap edges, ADMIN tenure/day anchors, party roster fill.
  // Same gate as every probe: sandbox env + Uji name + probe code;
  // caller-scoped (own rows / own country / own party / Uji buyers).
  probeSeedElection: defineAction("probeSeedElection", {
    description: "Sandbox-probe-only: sets the world ballot + endsAt offset (wedge fixtures, e.g. endsAt 30 days past) for the caller's country. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      ballot: z.enum(["parliament", "president", "closed"]),
      endsAtOffsetMs: z.number().int().min(-90 * 86400000).max(90 * 86400000),
      nextBallotOffsetMs: z.number().int().min(-90 * 86400000).max(90 * 86400000).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      if (!me.countryId) throw new Error("Probe pemilu butuh warga negara probe.");
      const [w] = await db.select().from(schema.world);
      if (!w) throw new Error("Dunia belum ada.");
      const endsAt = args.ballot === "closed" ? 0 : now() + args.endsAtOffsetMs;
      await db.update(schema.world).set({
        ballot: args.ballot, ballotEndsAt: endsAt,
        nextBallotAt: args.nextBallotOffsetMs !== undefined ? now() + args.nextBallotOffsetMs : w.nextBallotAt,
      }).where(eq(schema.world.id, 1));
      if (args.ballot !== "closed") await snapshotCandidates(db, w.cycle, args.ballot);
      await logEvent(db, "probe", `Seed pemilu fixture oleh ${me.name}: ballot ${args.ballot} endsAt offset ${args.endsAtOffsetMs}ms siklus ${w.cycle}.`, me.id);
      ctx.invalidateQueries();
      return done(`Pemilu fixture: ballot ${args.ballot}, endsAt ${endsAt ? new Date(endsAt).toISOString() : "-"}, siklus ${w.cycle}.`);
    },
  }),

  probeSeedCasino: defineAction("probeSeedCasino", {
    description: "Sandbox-probe-only: seeds casino fixtures — forced roulette number (consumed once), orphan PvC hand at exact age, stale casino day, QiuQiu jackpot carryover pool+buyers, stale PvP lobby (orphan expiry), expired PvP turn clock (disconnect timeout), or forced QiuQiu hands (exact 4 tiles per seated Uji citizen, single-use, 5-minute expiry, second seed rejected) on a table the caller sits at. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      kind: z.enum(["rouletteForce", "orphanHand", "staleDay", "qiuqiuJackpot", "staleLobby", "turnClockPast", "tickets", "forcedHands"]),
      number: z.number().int().min(0).max(36).optional(),
      bet: z.number().int().min(1).max(100000).optional(),
      ageHours: z.number().min(0).max(10000).optional(),
      tableId: z.number().int().positive().optional(),
      pool: z.number().int().min(0).max(1000000).optional(),
      buyers: z.array(z.object({ citizenId: z.number().int().positive(), amount: z.number().int().min(1).max(1000000) })).max(12).optional(),
      ticketsLeft: z.number().int().min(0).max(75).optional(),
      clockAgeMs: z.number().int().min(0).max(3600000).optional(), // Run70: turnClockPast age for cascade cells
      lossToday: z.number().int().min(0).max(100000).optional(),
      chips: z.number().int().min(0).max(1000000).optional(),
      // Run75 forced-hand fixture: exact 4 tiles per seated Uji citizen.
      hands: z.array(z.object({ citizenId: z.number().int().positive(), tiles: z.array(z.array(z.number().int().min(0).max(6)).length(2)).length(4) })).max(8).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      let what = "";
      if (args.kind === "rouletteForce") {
        if (args.number === undefined) throw new Error("rouletteForce wajib membawa number 0-36.");
        await db.insert(schema.payoutLedger).values({ ledgerKey: `probe:roulette-force:${me.id}`, citizenId: me.id, amount: args.number, currency: "probe", paidAt: now(), committed: 1, createdAt: now() })
          .onConflictDoUpdate({ target: schema.payoutLedger.ledgerKey, set: { amount: args.number } });
        what = `angka roulette paksa ${args.number} (sekali pakai)`;
      } else if (args.kind === "orphanHand") {
        const bet = args.bet ?? 100;
        await db.insert(schema.casinoHands).values({ citizenId: me.id, game: "blackjack", bet, stateJson: JSON.stringify({ wagered: bet, probeSeeded: true }), createdAt: now() - Math.round((args.ageHours ?? 0) * 3600_000) })
          .onConflictDoUpdate({ target: schema.casinoHands.citizenId, set: { bet, stateJson: JSON.stringify({ wagered: bet, probeSeeded: true }), createdAt: now() - Math.round((args.ageHours ?? 0) * 3600_000) } });
        what = `tangan yatim bet ${bet} umur ${args.ageHours ?? 0} jam`;
      } else if (args.kind === "tickets") {
        // Run64 sandbox fixture: exact casino-day counter for 75/76 cells.
        const today = new Date(now()).toISOString().slice(0, 10);
        await db.update(schema.citizens).set({ casinoDay: today, ticketsLeft: args.ticketsLeft ?? 0, lossToday: args.lossToday ?? 0, ...(args.chips !== undefined ? { chips: args.chips } : {}) }).where(eq(schema.citizens.id, me.id));
        what = `hari kasino ${today} tiketSisa ${args.ticketsLeft ?? 0} rugi ${args.lossToday ?? 0} chip ${args.chips ?? "-"}`;
      } else if (args.kind === "staleDay") {
        const yesterday = new Date(now() - DAY).toISOString().slice(0, 10);
        await db.update(schema.citizens).set({ casinoDay: yesterday, ticketsLeft: 0, lossToday: 2000 }).where(eq(schema.citizens.id, me.id));
        what = `hari kasino basi ${yesterday} tiket0 rugi2000`;
      } else if (args.kind === "staleLobby" || args.kind === "turnClockPast") {
        // Run60 r2: PvP orphan/disconnect cells. Caller must sit at
        // the table; staleLobby backdates updated_at past the 10-min
        // lobby TTL (next poll refunds every ante), turnClockPast
        // expires the current turn clock (next poll auto-checks/
        // auto-folds the disconnected seat). Sandbox-gated above.
        const allTables = await db.select().from(schema.casinoTables);
        const table = args.tableId
          ? allTables.find((t) => t.id === args.tableId)
          : allTables.find((t) => (JSON.parse(t.stateJson) as TableState).seats.some((seat) => seat.citizenId === me.id));
        if (!table) throw new Error("Tidak ada meja dengan id itu.");
        const state = JSON.parse(table.stateJson) as TableState;
        if (!state.seats.some((seat) => seat.citizenId === me.id)) throw new Error("Kamu harus duduk di meja itu untuk seed fixture PvP.");
        if (args.kind === "staleLobby") {
          if (state.phase !== "lobby") throw new Error("staleLobby hanya untuk meja fase lobi.");
          await db.update(schema.casinoTables).set({ updatedAt: now() - LOBBY_TTL_MS - 60_000 }).where(eq(schema.casinoTables.id, table.id));
          what = `lobi yatim meja #${table.id} updated_at -11 menit (TTL 10 menit)`;
        } else {
          if (state.phase !== "play") throw new Error("turnClockPast hanya untuk meja fase play.");
          if (state.qq) state.qq.turnEndsAt = now() - (args.clockAgeMs ?? 1000);
          else state.turnEndsAt = now() - (args.clockAgeMs ?? 1000);
          await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id));
          what = `jam giliran meja #${table.id} kedaluwarsa (disconnect timeout)`;
        }
      } else if (args.kind === "forcedHands") {
        // Run75 (report 10 B1): gated forced-hand fixture. Sandbox
        // gate above (env/channel + Uji name + code); caller seated,
        // lobby phase, hands cover exactly the seats, every seat a
        // Uji probe citizen, tiles valid dominoes unique across all
        // hands. Stored OUTSIDE table state (ledger marker) so no
        // client payload can leak them; single-use at startTableRound,
        // 5-minute expiry, second live seed rejected (no stacking).
        if (!args.tableId || !args.hands) throw new Error("forcedHands wajib membawa tableId + hands.");
        const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
        if (!table || table.game !== "qiuqiu") throw new Error("Tidak ada meja QiuQiu dengan id itu.");
        const state = JSON.parse(table.stateJson) as TableState;
        if (state.phase !== "lobby") throw new Error("forcedHands hanya bisa di-seed di fase lobi.");
        if (!state.seats.some((seat) => seat.citizenId === me.id)) throw new Error("Kamu harus duduk di meja itu untuk seed forcedHands.");
        const seatIds = state.seats.map((seat) => seat.citizenId).sort((a, b) => a - b);
        const handIds = args.hands.map((h) => h.citizenId).sort((a, b) => a - b);
        if (JSON.stringify(seatIds) !== JSON.stringify(handIds)) throw new Error("forcedHands harus mencakup tepat semua kursi yang duduk (tanpa duplikat/kurang/lebih).");
        const seenTiles = new Set<string>();
        for (const h of args.hands) {
          const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, h.citizenId));
          if (!citizen?.name.startsWith("Uji")) throw new Error("forcedHands hanya untuk warga Uji probe.");
          for (const t of h.tiles) {
            const a = t[0]!, b = t[1]!;
            if (a > b) throw new Error(`Tile [${a}|${b}] tidak valid — bentuk kanonik a<=b.`);
            const key = `${a}-${b}`;
            if (seenTiles.has(key)) throw new Error(`Tile [${a}|${b}] duplikat antar tangan.`);
            seenTiles.add(key);
          }
        }
        const markerKey = `probe:forced-hands:${table.id}`;
        const [existing] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, markerKey));
        if (existing) {
          let exp = 0;
          try { exp = (JSON.parse(existing.currency) as { expiresAt?: number }).expiresAt ?? 0; } catch { exp = 0; }
          if (exp > now()) throw new Error("forcedHands sudah terpasang untuk meja ini — seed kedua ditolak (tidak menumpuk).");
          await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, markerKey));
        }
        const expiresAt = now() + 5 * 60000;
        await db.insert(schema.payoutLedger).values({
          ledgerKey: markerKey, citizenId: me.id, amount: 0,
          currency: JSON.stringify({ hands: Object.fromEntries(args.hands.map((h) => [String(h.citizenId), h.tiles])), expiresAt, seededBy: me.id }),
          paidAt: now(), committed: 1, createdAt: now(),
        });
        what = `forcedHands meja #${table.id} ${args.hands.length} tangan (sekali pakai, kedaluwarsa ${new Date(expiresAt).toISOString()})`;
      } else {
        if (!args.tableId || args.pool === undefined) throw new Error("qiuqiuJackpot wajib membawa tableId + pool.");
        const [table] = await db.select().from(schema.casinoTables).where(eq(schema.casinoTables.id, args.tableId));
        if (!table || table.game !== "qiuqiu") throw new Error("Tidak ada meja QiuQiu dengan id itu.");
        const state = JSON.parse(table.stateJson) as TableState;
        if (!state.seats.some((s) => s.citizenId === me.id)) throw new Error("Kamu harus duduk di meja itu untuk seed carryover.");
        const buyers: Record<string, number> = {};
        for (const b of args.buyers ?? []) {
          const [buyer] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, b.citizenId));
          if (!buyer?.name.startsWith("Uji")) throw new Error("Buyer carryover harus warga Uji probe.");
          buyers[String(b.citizenId)] = (buyers[String(b.citizenId)] ?? 0) + b.amount;
        }
        state.jackpot = args.pool;
        state.jackpotBuyers = buyers;
        state.jackpotEpoch = (state.jackpotEpoch ?? 0) + 1;
        await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, table.id));
        what = `carryover QiuQiu meja #${table.id} pool ${args.pool} buyer ${Object.keys(buyers).length} epoch ${state.jackpotEpoch}`;
      }
      await logEvent(db, "probe", `Seed kasino fixture oleh ${me.name}: ${what}.`, me.id);
      ctx.invalidateQueries();
      return done(`Kasino fixture: ${what}.`);
    },
  }),

  probeSeedJail: defineAction("probeSeedJail", {
    description: "Sandbox-probe-only: sets the caller's own jail sentence remaining, jailExtUsed (incl. legacy >30 / negative), and bust-XP cap counter for cap-edge probes. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      jailedMinutes: z.number().min(0).max(100000).optional(),
      hospitalMinutes: z.number().min(0).max(100000).optional(),
      // Run72 (report 02 C0): exact-ms remaining for jail-threshold
      // cells (3540000 vs 3539999); takes precedence over minutes.
      jailedInMs: z.number().int().min(0).max(86400000).optional(),
      hospitalInMs: z.number().int().min(0).max(86400000).optional(),
      jailExtUsed: z.number().int().min(-1000).max(1000).optional(),
      bustXpToday: z.number().int().min(0).max(100).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const seedNow = now();
      const jailedUntil = args.jailedInMs !== undefined ? (args.jailedInMs > 0 ? seedNow + args.jailedInMs : 0)
        : args.jailedMinutes !== undefined ? (args.jailedMinutes > 0 ? seedNow + Math.round(args.jailedMinutes * 60000) : 0) : undefined;
      const hospitalUntil = args.hospitalInMs !== undefined ? (args.hospitalInMs > 0 ? seedNow + args.hospitalInMs : 0)
        : args.hospitalMinutes !== undefined ? (args.hospitalMinutes > 0 ? seedNow + Math.round(args.hospitalMinutes * 60000) : 0) : undefined;
      await db.update(schema.citizens).set({
        ...(jailedUntil !== undefined ? { jailedUntil } : {}),
        ...(hospitalUntil !== undefined ? { hospitalUntil } : {}),
        ...(args.jailExtUsed !== undefined ? { jailExtUsed: args.jailExtUsed } : {}),
        ...(args.bustXpToday !== undefined ? { bustXpToday: args.bustXpToday, bustXpDay: dayKey() } : {}),
      }).where(eq(schema.citizens.id, me.id));
      await logEvent(db, "probe", `Seed penjara fixture oleh ${me.name}: sisa ${args.jailedMinutes ?? "-"}mnt extUsed ${args.jailExtUsed ?? "-"} bustXp ${args.bustXpToday ?? "-"}.`, me.id);
      ctx.invalidateQueries();
      return done(`Penjara fixture: serverNow ${seedNow}, jailedUntil ${jailedUntil ?? "tetap"}, hospitalUntil ${hospitalUntil ?? "tetap"}, jailExtUsed ${args.jailExtUsed ?? "tetap"}, bustXpToday ${args.bustXpToday ?? "tetap"}.`);
    },
  }),

  probeForceBustOutcome: defineAction("probeForceBustOutcome", {
    description: "Sandbox-probe-only: forces the caller's next bustOut roll against one target to succeed or fail, one-shot with a 5-minute expiry, so jail-extension budget/cap edges are deterministically reachable. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      targetId: z.number().int().positive(),
      succeed: z.boolean(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const key = `probe-bust-force:${me.id}`;
      await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
      await db.insert(schema.payoutLedger).values({
        ledgerKey: key, citizenId: me.id, amount: args.succeed ? 1 : 0,
        currency: `probe-bust:${args.targetId}`, paidAt: now(), committed: 1, createdAt: now(),
      });
      await logEvent(db, "probe", `Fixture bust oleh ${me.name}: roll berikutnya ke warga #${args.targetId} dipaksa ${args.succeed ? "berhasil" : "gagal"} (satu kali, kedaluwarsa 5 menit).`, me.id);
      ctx.invalidateQueries();
      return done(`Fixture bust terpasang: bustOut berikutnya ke warga #${args.targetId} akan ${args.succeed ? "berhasil" : "gagal"} (satu kali, kedaluwarsa 5 menit).`);
    },
  }),

  probeSeedProtection: defineAction("probeSeedProtection", {
    description: "Sandbox-probe-only: backdates an attack event against a Uji target (hospitalise/mug/leave/draw/loss) by an exact age so victim-protection durations (hospitalise 240 min, others 180 min) and ms edges are deterministically reachable. Echoes protectionUntil. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      targetId: z.number().int().positive(),
      outcome: z.enum(["hospitalise", "mug", "leave", "draw", "loss"]),
      ageMs: z.number().int().min(0).max(7 * 86400000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const [target] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, args.targetId));
      if (!target?.name.startsWith("Uji")) throw new Error("Target fixture proteksi harus warga Uji probe.");
      if (target.id === me.id) throw new Error("Fixture proteksi: penyerang dan target harus berbeda.");
      const createdAt = now() - args.ageMs;
      const durationMs = args.outcome === "hospitalise" ? 240 * 60000 : 3 * 3600_000;
      await db.insert(schema.events).values({
        kind: "attack",
        text: `[probe] Serangan fixture ${args.outcome} ${me.name} -> ${target.name} (umur ${args.ageMs}ms).`,
        metaJson: JSON.stringify({ targetId: target.id, outcome: args.outcome, probe: true, ...(args.outcome === "loss" ? { lifeCut: true } : {}) }),
        citizenId: me.id,
        createdAt: new Date(createdAt),
      });
      await logEvent(db, "probe", `Seed proteksi korban oleh ${me.name}: ${args.outcome} ke ${target.name} umur ${args.ageMs}ms, protectionUntil ${createdAt + durationMs}.`, me.id);
      ctx.invalidateQueries();
      return done(`Fixture proteksi: serverNow ${now()}, eventAt ${createdAt}, protectionUntil ${createdAt + durationMs} (${args.outcome}, durasi ${durationMs}ms).`);
    },
  }),

  probeSeedAdmin: defineAction("probeSeedAdmin", {
    description: "Sandbox-probe-only: backdates the caller's own ADMIN tenure/last-shift anchors and/or city-job day for tenure/idle/day-boundary probes. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      tenureAgeDays: z.number().min(0).max(3650).optional(),
      lastShiftAgeHours: z.number().min(0).max(100000).optional(),
      cityJobDayOffset: z.number().int().min(-365).max(365).optional(),
      // Run52 r2 fixture: exact-ms anchors + world treasury so the
      // kas17/kas18 and tenure/cooldown ±1ms cells are runtime-provable.
      tenureAgeMs: z.number().int().min(0).max(315360000000).optional(),
      lastShiftAgeMs: z.number().int().min(0).max(315360000000).optional(),
      treasuryGold: z.number().int().min(0).max(10000000).optional(),
      // Run63 (report 03 B1): supply Pasokan kas-thin cells were
      // unstageable — no way to age citizenship past 24h or set the
      // caller's own country kas. Sandbox-only, own rows only.
      citizenshipAgeMs: z.number().int().min(0).max(315360000000).optional(),
      countryTreasuryGold: z.number().int().min(0).max(10000000).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const tenureStart = args.tenureAgeMs !== undefined ? now() - args.tenureAgeMs : args.tenureAgeDays !== undefined ? now() - Math.round(args.tenureAgeDays * DAY) : undefined;
      const lastShift = args.lastShiftAgeMs !== undefined ? now() - args.lastShiftAgeMs : args.lastShiftAgeHours !== undefined ? now() - Math.round(args.lastShiftAgeHours * 3600_000) : undefined;
      if (args.treasuryGold !== undefined) await db.update(schema.world).set({ treasuryGold: args.treasuryGold }).where(eq(schema.world.id, 1));
      if (args.citizenshipAgeMs !== undefined) {
        if (!me.countryId) throw new Error("Fixture kewarganegaraan butuh warga negara probe.");
        await db.update(schema.citizens).set({ citizenshipAt: now() - args.citizenshipAgeMs }).where(eq(schema.citizens.id, me.id));
      }
      if (args.countryTreasuryGold !== undefined) {
        if (!me.countryId) throw new Error("Fixture kas negara butuh warga negara probe.");
        await db.update(schema.countries).set({ treasuryGold: args.countryTreasuryGold }).where(eq(schema.countries.id, me.countryId));
      }
      if (tenureStart !== undefined || lastShift !== undefined || args.cityJobDayOffset !== undefined) await db.update(schema.citizens).set({
        ...(tenureStart !== undefined ? { adminTenureStartAt: tenureStart } : {}),
        ...(lastShift !== undefined ? { adminLastShiftAt: lastShift } : {}),
        ...(args.cityJobDayOffset !== undefined ? { cityJobDay: Math.floor(now() / DAY) + args.cityJobDayOffset } : {}),
      }).where(eq(schema.citizens.id, me.id));
      if (tenureStart !== undefined || lastShift !== undefined) {
        await db.update(schema.adminAssignments).set({
          ...(tenureStart !== undefined ? { takenAt: tenureStart } : {}),
          ...(lastShift !== undefined ? { lastShiftAt: lastShift } : {}),
        }).where(eq(schema.adminAssignments.citizenId, me.id));
      }
      await logEvent(db, "probe", `Seed ADMIN fixture oleh ${me.name}: tenure ${args.tenureAgeDays ?? "-"}hari shift ${args.lastShiftAgeHours ?? "-"}jam cityDayOffset ${args.cityJobDayOffset ?? "-"}.`, me.id);
      ctx.invalidateQueries();
      return done(`ADMIN fixture: tenure ${args.tenureAgeDays ?? "-"} hari, shift terakhir ${args.lastShiftAgeHours ?? "-"} jam lalu, cityJobDay offset ${args.cityJobDayOffset ?? "-"}.`);
    },
  }),

  probeSeedPartyMembers: defineAction("probeSeedPartyMembers", {
    description: "Sandbox-probe-only: creates up to 110 no-login UjiSeed citizens in the caller's party (party-war roster n=100 fixture). Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      count: z.number().int().min(1).max(110),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      if (!me.partyId) throw new Error("Probe roster butuh partai probe.");
      const existing = (await db.select().from(schema.citizens).where(eq(schema.citizens.partyId, me.partyId))).length;
      if (existing + args.count > 120) throw new Error(`Roster fixture maks 120 anggota (sekarang ${existing}).`);
      let made = 0;
      for (let i = 0; i < args.count; i++) {
        const stamp = `${Date.now().toString(36)}${i}${nonce8()}`;
        const [acct] = await db.insert(schema.accounts).values({ name: `UjiSeedParty${stamp}`, passHash: "probe-seed-no-login" }).returning();
        if (!acct) continue;
        // Run 60: seed at full Life/Energy caps for Lv10 — default 100 is
        // below the 20%-of-cap attack floor, which made seeded roster
        // citizens unattackable and party-war scoring unstageable.
        await db.insert(schema.citizens).values({ accountId: acct.id, name: `UjiSeedParty${stamp}`, regionId: me.regionId, countryId: me.countryId, partyId: me.partyId, xp: xpForLevel(10), life: lifeCap(10), energy: energyCap(10), citizenshipAt: now() - 2 * DAY });
        made++;
      }
      await logEvent(db, "probe", `Seed roster partai oleh ${me.name}: +${made} anggota UjiSeed (total ${existing + made}).`, me.id);
      ctx.invalidateQueries();
      return done(`Roster fixture: +${made} anggota, total partai ${existing + made}.`);
    },
  }),

  // Run60 r2: sandbox day-offset weather fixture. The forecast is
  // weatherFor(day+1) by construction; this read-only probe proves
  // it at runtime with the server salt applied (the client cannot
  // recompute it): forecast(yesterday) vs weather(today) and
  // forecast(today) vs weather(tomorrow) across all 38 daerah.
  // Run60 r2: read-only sandbox ledger read for party-war winner
  // splits — seeded roster citizens have no login and their gold is
  // private in the snapshot, so exact per-member credits are only
  // observable through the payout ledger. Caller must be a roster
  // member of the war. Rejected on live like every probe.
  probePartyWarPayouts: defineAction("probePartyWarPayouts", {
    description: "Sandbox-probe-only: lists exact per-member pot credits (payout ledger) and zero-credit roster members for a settled party war the caller fought in. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      warId: z.number().int().positive(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const [war] = await db.select().from(schema.partyWars).where(eq(schema.partyWars.id, args.warId));
      if (!war) throw new Error("Tidak ada Perang Partai dengan id itu.");
      const roster = await db.select().from(schema.partyWarMembers).where(eq(schema.partyWarMembers.warId, war.id));
      if (!roster.some((r) => r.citizenId === me.id)) throw new Error("Perang Partai itu bukan perangmu — probe hanya membaca ledger perang pemanggil.");
      const winnerPartyId = war.status === "attacker" ? war.attackerPartyId : war.status === "defender" ? war.defenderPartyId : null;
      const winnerRoster = winnerPartyId === null ? [] : roster.filter((r) => r.partyId === winnerPartyId).sort((a, b) => a.citizenId - b.citizenId);
      const ledger = (await db.select().from(schema.payoutLedger))
        .filter((r) => r.ledgerKey.startsWith(`partywar:${war.id}:pot:`) || r.ledgerKey === `partywar:${war.id}:refund`)
        .sort((a, b) => a.citizenId - b.citizenId);
      const credits = ledger.map((r) => `${r.citizenId}:${r.amount}${r.paidAt > 0 ? "" : "(unpaid)"}`);
      const creditedIds = new Set(ledger.map((r) => r.citizenId));
      const zeros = winnerRoster.filter((r) => !creditedIds.has(r.citizenId)).map((r) => r.citizenId);
      const sum = ledger.reduce((t, r) => t + r.amount, 0);
      ctx.invalidateQueries();
      return done(`PartyWar #${war.id} status=${war.status} skor=${war.attackerScore}-${war.defenderScore} pot=${war.feePot} rosterPemenang=${winnerRoster.length} potPerMember=${war.potPerMember} potRemainder=${war.potRemainder} kredit[${credits.join(",")}] nol[${zeros.join(",")}] sumKredit=${sum}.`);
    },
  }),

  probeWeatherFlip: defineAction("probeWeatherFlip", {
    description: "Sandbox-probe-only: compares yesterday's forecast to today's weather and today's forecast to tomorrow's weather across all 38 daerah (day-offset fixture for the midnight UTC flip). Rejected on live.",
    request: tokenReq.extend({ code: z.string().min(1).max(64) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      // Run73: weather salt is process-cached by ensureWorld; without
      // this a fresh worker read salt=0 and reported a different
      // forecast chain than the live snapshot (counts shifted).
      await ensureWorld(db);
      const day = gameDay(now());
      let matchYesterday = 0;
      let matchToday = 0;
      const mismatches: string[] = [];
      const counts = (d: number) => {
        const c: Record<string, number> = {};
        for (const r of REGIONS) { const k = regionWeatherView(d, r.id).key; c[k] = (c[k] ?? 0) + 1; }
        return Object.entries(c).sort().map(([k, v]) => `${k}=${v}`).join(",");
      };
      for (const r of REGIONS) {
        if (regionWeatherView(day - 1, r.id).tomorrowKey === regionWeatherView(day, r.id).key) matchYesterday++;
        else mismatches.push(`${r.id}:forecast-kemarin!=hari-ini`);
        if (regionWeatherView(day, r.id).tomorrowKey === regionWeatherView(day + 1, r.id).key) matchToday++;
        else mismatches.push(`${r.id}:forecast-hari-ini!=besok`);
      }
      // Run73 (report 01 P4): forecast chain D+2..D+7 — each day's
      // forecast must equal the next day's weather, 6 x 38 = 228 cells.
      let chainMatch = 0;
      const chainCounts: string[] = [];
      for (let d = day + 1; d <= day + 6; d++) {
        for (const r of REGIONS) {
          if (regionWeatherView(d, r.id).tomorrowKey === regionWeatherView(d + 1, r.id).key) chainMatch++;
          else mismatches.push(`${r.id}:forecast-D+${d - day}!=D+${d - day + 1}`);
        }
        chainCounts.push(`D+${d - day + 1}[${counts(d + 1)}]`);
      }
      const expiresAt = (day + 1) * DAY;
      await logEvent(db, "probe", `Probe flip cuaca oleh ${me.name}: hari ${day}, forecast kemarin==hari ini ${matchYesterday}/${REGIONS.length}, forecast hari ini==besok ${matchToday}/${REGIONS.length}.`, me.id);
      ctx.invalidateQueries();
      return done(`Flip cuaca: gameDay=${day} expiresAt=${expiresAt} (${new Date(expiresAt).toISOString()}) msLeft=${expiresAt - now()} forecastKemarin==hariIni ${matchYesterday}/${REGIONS.length} forecastHariIni==besok ${matchToday}/${REGIONS.length} cuacaHariIni[${counts(day)}] cuacaBesok[${counts(day + 1)}] rantaiForecastD+2..D+7 ${chainMatch}/${REGIONS.length * 6} ${chainCounts.join(" ")} mismatch[${mismatches.join(";") || "tidak ada"}].`);
    },
  }),

  probeShiftDeadline: defineAction("probeShiftDeadline", {
    description: "Sandbox-probe-only: shifts one of the caller's own deadlines (war/election/auction/order/support/dividend/benefit/partyWar) into the past so lazy settlement can be verified end-to-end. Requires the sandbox environment gate plus Uji-prefix name and probe code; id is required for row kinds and the row must belong to the caller; support shifts only the caller's daerah. Rejected on the live world.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      kind: z.enum(["war", "election", "auction", "bursaOrder", "kncOrder", "support", "dividend", "benefit", "partyWar", "bounty", "policy", "mobilise", "holiday", "listing", "tradeOffer", "race", "journey", "ground", "education", "lotAge", "shield", "adminTenure", "benefitPaid", "wageLeft", "wagePending"]),
      id: z.number().int().min(0).optional(),
      // Run47: exact deadline placement (now+offsetMs) for
      // war/auction/partyWar/bounty boundary cells; origOffsetMs
      // for the auction anti-snipe cap cell. Sandbox-gated.
      offsetMs: z.number().int().min(-86400000).max(86400000).optional(),
      origOffsetMs: z.number().int().min(-86400000).max(86400000).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const past = now() - 1000;
      let what = "";
      const needId = () => {
        if (!args.id) throw new Error(`probeShiftDeadline kind=${args.kind} wajib membawa id baris milikmu sendiri.`);
        return args.id;
      };
      if (args.kind === "war") {
        const id = needId();
        const [war] = await db.select().from(schema.wars).where(and(eq(schema.wars.id, id), eq(schema.wars.status, "active")));
        if (!war) throw new Error("Tidak ada perang aktif dengan id itu.");
        const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, war.regionId));
        const mine = me.regionId === war.regionId || (me.countryId !== null && (me.countryId === war.attackerCountryId || me.countryId === region?.countryId));
        if (!mine) throw new Error("Perang itu bukan perangmu — probe hanya menggeser deadline milik pemanggil.");
        await db.update(schema.wars).set({ endsAt: args.offsetMs !== undefined ? now() + args.offsetMs : Math.min(war.endsAt, past) }).where(and(eq(schema.wars.id, war.id), eq(schema.wars.status, "active")));
        what = `perang #${war.id} endsAt -> lampau`;
      } else if (args.kind === "election") {
        if (!me.countryId) throw new Error("Probe pemilu butuh warga negara probe — gabung/dirikan negara dulu.");
        const [w] = await db.select().from(schema.world);
        if (!w) throw new Error("Dunia belum ada.");
        if (w.ballot !== "closed") await db.update(schema.world).set({ ballotEndsAt: Math.min(w.ballotEndsAt || past, past) }).where(eq(schema.world.id, 1));
        else await db.update(schema.world).set({ nextBallotAt: past }).where(eq(schema.world.id, 1));
        what = `ballot ${w.ballot} -> lampau`;
      } else if (args.kind === "auction") {
        const id = needId();
        const [a] = await db.select().from(schema.propertyAuctions).where(and(eq(schema.propertyAuctions.id, id), eq(schema.propertyAuctions.status, "active")));
        if (!a) throw new Error("Tidak ada lelang aktif dengan id itu.");
        const bids = await bidsOf(db, a.id);
        if (a.sellerId !== me.id && bids[0]?.citizenId !== me.id) throw new Error("Lelang itu bukan milikmu — probe hanya menggeser deadline milik pemanggil.");
        const auctionTarget = args.offsetMs !== undefined ? now() + args.offsetMs : Math.min(a.endsAt, past);
        await db.update(schema.propertyAuctions).set({ endsAt: auctionTarget, ...(args.origOffsetMs !== undefined ? { originalEndsAt: now() + args.origOffsetMs } : {}) }).where(and(eq(schema.propertyAuctions.id, a.id), eq(schema.propertyAuctions.status, "active")));
        // Run72: echo exact endsAt/now — "-> lampau" was wrong for
        // future offsets (anti-snipe threshold cells).
        what = `lelang #${a.id} endsAt -> ${auctionTarget} (now ${now()}, delta ${auctionTarget - now()}ms)`;
      } else if (args.kind === "bursaOrder" || args.kind === "kncOrder") {
        const id = needId();
        // Run68: offsetMs places createdAt at now-7d+offsetMs so the
        // strict expiry boundary (createdAt < now-7d) is stageable.
        const old = new Date(args.offsetMs !== undefined ? now() - 7 * DAY + args.offsetMs : now() - 8 * DAY);
        if (args.kind === "bursaOrder") {
          const [o] = await db.select().from(schema.bursaOrders).where(eq(schema.bursaOrders.id, id));
          if (!o || o.remaining <= 0) throw new Error("Tidak ada order Bursa terbuka dengan id itu.");
          if (o.citizenId !== me.id) throw new Error("Order Bursa itu bukan milikmu — probe hanya menggeser deadline milik pemanggil.");
          await db.update(schema.bursaOrders).set({ createdAt: old }).where(eq(schema.bursaOrders.id, o.id));
          what = `order Bursa #${o.id} createdAt -> ${old.getTime()} (now=${now()} expiryDeltaMs=${old.getTime() + 7 * DAY - now()})`;
        } else {
          const [o] = await db.select().from(schema.kncOrders).where(eq(schema.kncOrders.id, id));
          if (!o || o.remainingMilli <= 0) throw new Error("Tidak ada order KNC terbuka dengan id itu.");
          if (o.citizenId !== me.id) throw new Error("Order KNC itu bukan milikmu — probe hanya menggeser deadline milik pemanggil.");
          await db.update(schema.kncOrders).set({ createdAt: old }).where(eq(schema.kncOrders.id, o.id));
          what = `order KNC #${o.id} createdAt -> ${old.getTime()} (now=${now()} expiryDeltaMs=${old.getTime() + 7 * DAY - now()})`;
        }
      } else if (args.kind === "support") {
        // Scoped to the daerah the caller stands in — never global.
        const rows = await db.select().from(schema.rebellionSupports).where(eq(schema.rebellionSupports.regionId, me.regionId));
        if (rows.length === 0) throw new Error(`Tidak ada dukungan pemberontakan di daerahmu (${me.regionId}).`);
        const own = rows.filter((r) => r.citizenId === me.id);
        if (own.length === 0) throw new Error("Dukungan di daerahmu bukan milikmu — probe hanya menggeser barismu sendiri.");
        await db.update(schema.rebellionSupports).set({ createdAt: now() - 8 * DAY }).where(and(eq(schema.rebellionSupports.regionId, me.regionId), eq(schema.rebellionSupports.citizenId, me.id)));
        what = `dukunganmu di ${me.regionId} -> 8 hari lalu`;
      } else if (args.kind === "dividend") {
        const id = needId();
        const [c] = await db.select().from(schema.companies).where(eq(schema.companies.id, id));
        if (!c || c.ipo !== 1) throw new Error("Tidak ada perusahaan IPO dengan id itu.");
        if (c.ownerId !== me.id) throw new Error("Perusahaan itu bukan milikmu — probe hanya menggeser deadline milik pemanggil.");
        await db.update(schema.companies).set({ dividendWeek: "probe-past" }).where(eq(schema.companies.id, c.id));
        what = `dividen ${c.name} minggu -> lampau`;
      } else if (args.kind === "partyWar") {
        const id = needId();
        const [war] = await db.select().from(schema.partyWars).where(and(eq(schema.partyWars.id, id), eq(schema.partyWars.status, "active")));
        if (!war) throw new Error("Tidak ada Perang Partai aktif dengan id itu.");
        const roster = await db.select().from(schema.partyWarMembers).where(eq(schema.partyWarMembers.warId, war.id));
        if (war.declaringLeaderId !== me.id && !roster.some((r) => r.citizenId === me.id)) {
          throw new Error("Perang Partai itu bukan perangmu — probe hanya menggeser deadline milik pemanggil.");
        }
        await db.update(schema.partyWars).set({ endsAt: args.offsetMs !== undefined ? now() + args.offsetMs : Math.min(war.endsAt, past) }).where(and(eq(schema.partyWars.id, war.id), eq(schema.partyWars.status, "active")));
        what = `perang partai #${war.id} endsAt -> lampau`;
      } else if (args.kind === "bounty") {
        const id = needId();
        const [b] = await db.select().from(schema.bounties).where(eq(schema.bounties.id, id));
        if (!b || (b.placerId !== me.id && b.targetId !== me.id)) throw new Error("Bounty itu bukan milikmu.");
        await db.update(schema.bounties).set({ expiresAt: args.offsetMs !== undefined ? now() + args.offsetMs : past }).where(eq(schema.bounties.id, b.id));
        what = `bounty #${b.id} expiresAt -> lampau`;
      } else if (args.kind === "policy" || args.kind === "mobilise" || args.kind === "holiday") {
        if (!me.countryId) throw new Error("Probe menteri butuh warga negara.");
        const field = args.kind === "policy" ? "policyUntil" : args.kind === "mobilise" ? "mobilisationUntil" : "holidayUntil";
        await db.update(schema.countries).set({ [field]: past }).where(eq(schema.countries.id, me.countryId));
        what = `${args.kind} negaramu -> lampau`;
      } else if (args.kind === "listing") {
        const id = needId();
        const [l] = await db.select().from(schema.marketListings).where(eq(schema.marketListings.id, id));
        if (!l || l.sellerId !== me.id) throw new Error("Listing itu bukan milikmu.");
        await db.update(schema.marketListings).set({ createdAt: new Date(now() - 8 * DAY) }).where(eq(schema.marketListings.id, l.id));
        what = `listing #${l.id} createdAt -> 8 hari lalu`;
      } else if (args.kind === "tradeOffer") {
        const id = needId();
        const [t] = await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.id, id));
        if (!t || (t.initiatorId !== me.id && t.counterpartyId !== me.id)) throw new Error("Tawaran itu bukan milikmu.");
        // Run68 (report 07 hostage fixture): offsetMs places expiresAt
        // at now+offsetMs (own offer only) and echoes the escape
        // deadline so accept-near-expiry can be measured exactly.
        const newExpiresAt = args.offsetMs !== undefined ? now() + args.offsetMs : past;
        await db.update(schema.tradeOffers).set({ expiresAt: newExpiresAt }).where(eq(schema.tradeOffers.id, t.id));
        what = `tradeOffer #${t.id} expiresAt -> ${newExpiresAt} (now=${now()} deltaMs=${newExpiresAt - now()} acceptedAt=${t.acceptedAt} escapeAt=${t.acceptedAt > 0 ? t.acceptedAt + 3600000 : 0})`;
      } else if (args.kind === "race") {
        const id = needId();
        const entries = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.raceId, id));
        if (!entries.some((e) => e.citizenId === me.id)) throw new Error("Balapan itu bukan balapanmu.");
        await db.update(schema.races).set({ startsAt: past }).where(eq(schema.races.id, id));
        what = `race #${id} startsAt -> lampau`;
      } else if (args.kind === "journey") {
        const [j] = await db.select().from(schema.travelJourneys).where(eq(schema.travelJourneys.citizenId, me.id));
        if (!j) throw new Error("Kamu tidak sedang terbang.");
        // Run69 (report 01): offsetMs places endsAt at now+offsetMs
        // for arrival T-1/T/T+1 cells; no offset keeps past.
        const target = args.offsetMs !== undefined ? now() + args.offsetMs : past;
        await db.update(schema.travelJourneys).set({ endsAt: target }).where(eq(schema.travelJourneys.citizenId, me.id));
        what = `journey endsAt -> ${target} (now ${now()}, delta ${target - now()}ms)`;
      } else if (args.kind === "ground") {
        // Run69: place groundReadyAt (= lastArrivalAt + 600000) at
        // now+offsetMs for ground T-1/T/T+1 cells, own row only.
        const target = now() + (args.offsetMs ?? 0);
        await db.update(schema.citizens).set({ lastArrivalAt: target - 600_000 }).where(eq(schema.citizens.id, me.id));
        what = `groundReadyAt -> ${target} (now ${now()}, delta ${target - now()}ms, ground 600000ms)`;
      } else if (args.kind === "education") {
        const [e] = await db.select().from(schema.educationEnrollments).where(eq(schema.educationEnrollments.citizenId, me.id));
        if (!e) throw new Error("Kamu tidak sedang belajar.");
        await db.update(schema.educationEnrollments).set({ endsAt: past }).where(eq(schema.educationEnrollments.citizenId, me.id));
        what = "education endsAt -> lampau";
      } else if (args.kind === "lotAge") {
        // Run 26: age the caller's own share lots/holdings past the
        // 3-day dividend eligibility gate (sandbox nominal probe).
        const lots = await db.select().from(schema.shareLots).where(eq(schema.shareLots.citizenId, me.id));
        for (const l of lots) await db.update(schema.shareLots).set({ acquiredDay: Math.max(1, l.acquiredDay - 4) }).where(eq(schema.shareLots.id, l.id));
        const holds = await db.select().from(schema.shareHoldings).where(eq(schema.shareHoldings.citizenId, me.id));
        for (const h of holds) await db.update(schema.shareHoldings).set({ acquiredDay: Math.max(1, h.acquiredDay - 4) }).where(eq(schema.shareHoldings.id, h.id));
        what = `lotAge: ${lots.length} lot + ${holds.length} holding -4 hari`;
      } else if (args.kind === "shield") {
        // Run 26: expire the caller's own capital shield so war
        // settlement branches can be probed in a fresh sandbox world
        // (founding shield now blocks declaring outward).
        if (!me.countryId) throw new Error("Probe shield butuh negara probe.");
        const [country] = await db.select().from(schema.countries).where(eq(schema.countries.id, me.countryId));
        if (!country) throw new Error("Negara probe tidak ditemukan.");
        // Run51 r2: expire shields on ALL own-country daerah (capital
        // + conquered), else rebellion on a conquered daerah is
        // fixture-unreachable for 7 days. Own country only.
        const own = await db.select().from(schema.regions).where(eq(schema.regions.countryId, country.id));
        await db.update(schema.regions).set({ shieldUntil: past }).where(eq(schema.regions.countryId, country.id));
        what = `shield ${own.map((r) => r.id).join(",")} -> lampau`;
      } else if (args.kind === "adminTenure") {
        // Run 27: age the caller's ADMIN tenure anchor past 14 days
        // so the tenure sweep can be probed after resign+retake.
        await db.update(schema.citizens).set({ adminTenureStartAt: now() - 15 * DAY }).where(eq(schema.citizens.id, me.id));
        const [asg] = await db.select().from(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, me.id));
        if (asg) await db.update(schema.adminAssignments).set({ takenAt: now() - 15 * DAY, lastShiftAt: now() }).where(eq(schema.adminAssignments.citizenId, me.id));
        what = "adminTenure anchor -> 15 hari lalu";
      } else if (args.kind === "benefitPaid") {
        // Run38 ageing probe: shift the caller's own benefit_paid
        // paid_at back 73h per call (T+72/T+96 cap-ageing proof).
        const allRows = await db.select().from(schema.benefitPaid).where(eq(schema.benefitPaid.citizenId, me.id));
        // Run39: id-scoped shift (one own row) so staged ageing
        // T+71:59/72:00/96:00 can be probed per payment; no id keeps
        // the old all-own-rows behaviour. Other citizens' rows are
        // never touched (citizenId filter above).
        const rows = args.id ? allRows.filter((r) => r.id === args.id) : allRows;
        if (args.id && rows.length === 0) throw new Error("Baris benefit_paid itu bukan milikmu — probe hanya menggeser baris pemanggil.");
        let shifted = 0;
        for (const r of rows) if (r.paidAt > 0) { await db.update(schema.benefitPaid).set({ paidAt: args.offsetMs !== undefined ? now() + args.offsetMs : r.paidAt - 73 * 3600_000 }).where(eq(schema.benefitPaid.id, r.id)); shifted++; }
        what = `benefitPaid ${shifted} baris paid_at -73 jam (total ${rows.length} baris, Σ${rows.reduce((s2, r) => s2 + r.blocks, 0)} gold)`;
      } else if (args.kind === "wageLeft") {
        // Run48: place the caller's own staff_ledger left_at at
        // now+offsetMs (id=companyId) so the 1h rehire cooldown and
        // 24h wage-restore window boundaries are runtime-provable.
        const companyId = needId();
        const target = now() + (args.offsetMs ?? -61 * 60_000);
        const rows = await db.update(schema.staffLedger).set({ leftAt: target })
          .where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.companyId, companyId), gt(schema.staffLedger.leftAt, 0)))
          .returning({ day: schema.staffLedger.day });
        if (rows.length === 0) throw new Error("Tidak ada baris staff_ledger keluar milikmu di perusahaan itu.");
        what = `wageLeft perusahaan #${companyId} left_at -> ${target} (${rows.length} baris)`;
      } else if (args.kind === "wagePending") {
        // Run67: place the caller's own pending-wage effectiveAt
        // (employees row, or staff_ledger after quit) at now+offsetMs
        // (id=companyId) so the restore x pending collision cell
        // (pending due exactly at rehire) is runtime-provable.
        const companyId = needId();
        const target = now() + (args.offsetMs ?? 0);
        const empRows = await db.update(schema.employees).set({ pendingWageAt: target })
          .where(and(eq(schema.employees.citizenId, me.id), eq(schema.employees.companyId, companyId), gt(schema.employees.pendingWage, 0)))
          .returning({ id: schema.employees.id });
        const ledRows = empRows.length > 0 ? [] : await db.update(schema.staffLedger).set({ pendingWageAt: target })
          .where(and(eq(schema.staffLedger.citizenId, me.id), eq(schema.staffLedger.companyId, companyId), gt(schema.staffLedger.pendingWage, 0)))
          .returning({ day: schema.staffLedger.day });
        if (empRows.length === 0 && ledRows.length === 0) throw new Error("Tidak ada pending wage milikmu di perusahaan itu.");
        what = `wagePending perusahaan #${companyId} pendingWageAt -> ${target}`;
      } else {
        const id = needId();
        const [h] = await db.select().from(schema.benefitHolds).where(eq(schema.benefitHolds.id, id));
        if (!h) throw new Error("Tidak ada blok manfaat dengan id itu.");
        if (h.citizenId !== me.id) throw new Error("Blok manfaat itu bukan milikmu — probe hanya menggeser deadline milik pemanggil.");
        await db.update(schema.benefitHolds).set({ sinceDay: h.sinceDay - 4 }).where(eq(schema.benefitHolds.id, h.id));
        what = `blok manfaat #${h.id} sinceDay -4`;
      }
      await logEvent(db, "probe", `Seed probe deadline oleh ${me.name}: ${what}.`, me.id);
      ctx.invalidateQueries();
      return done(`Deadline probe digeser: ${what}. Settlement berjalan pada aksi/poll berikutnya.`);
    },
  }),

  // Run52 W1: sandbox fixture to seed exact war damage (tie /
  // rebel-win / token cells) — tooling only, never player-facing.
  probeSeedWarDamage: defineAction("probeSeedWarDamage", {
    description: "Sandbox-probe-only: sets attacker/defender damage (0-1000000, 1 decimal) on an active war in the caller's daerah or involving the caller's country, so rebellion tie/winner=null settlement can be verified exactly. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      warId: z.number().int().positive(),
      attackerDamage: z.number().min(0).max(1000000),
      defenderDamage: z.number().min(0).max(1000000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      const [war] = await db.select().from(schema.wars).where(and(eq(schema.wars.id, args.warId), eq(schema.wars.status, "active")));
      if (!war) throw new Error("Tidak ada perang aktif dengan id itu.");
      const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, war.regionId));
      const mine = me.regionId === war.regionId || (me.countryId !== null && (me.countryId === war.attackerCountryId || me.countryId === region?.countryId));
      if (!mine) throw new Error("Perang itu bukan perangmu — probe hanya menanam damage perang pemanggil.");
      const atk = Math.round(args.attackerDamage * 10) / 10;
      const def = Math.round(args.defenderDamage * 10) / 10;
      await db.update(schema.wars).set({ attackerDamage: atk, defenderDamage: def }).where(and(eq(schema.wars.id, war.id), eq(schema.wars.status, "active")));
      await logEvent(db, "probe", `Seed damage perang #${war.id} oleh ${me.name}: penyerang ${atk} vs bertahan ${def} (sandbox saja).`, me.id);
      ctx.invalidateQueries();
      return done(`Damage perang #${war.id} ditanam: penyerang ${atk} vs bertahan ${def}.`);
    },
  }),

  probeSeedVotes: defineAction("probeSeedVotes", {
    description: "Sandbox-probe-only: seeds up to 64 UjiSeed (cumulative per ballot) citizens in the caller's country casting votes for named parties/candidates, to train election seat allocation. Sandbox gate + Uji name + probe code required; rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      votes: z.array(z.object({ choiceId: z.number().int().positive(), count: z.number().int().min(1).max(64) })).min(1).max(64), // Run 34: cumulative cap 64 per ballot enforced server-side
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      if (!me.countryId) throw new Error("Probe pemilu butuh warga negara probe.");
      const total = args.votes.reduce((t, v) => t + v.count, 0);
      if (total > 64) throw new Error("Seed suara maks 64 kumulatif per ballot.");
      const [w] = await db.select().from(schema.world);
      if (!w || w.ballot === "closed") throw new Error("Tidak ada ballot terbuka untuk seed suara.");
      if (w.ballotEndsAt > 0 && now() >= w.ballotEndsAt) throw new Error("Ballot sudah berakhir — seed sesudah endsAt ditolak agar tidak bocor ke ballot berikutnya.");
      // Run 26 A1: aggregate duplicates and validate every choiceId
      // against the candidate snapshot BEFORE seeding anyone — one
      // bad entry seeds nobody (no partial/namespace confusion).
      const aggregated = new Map<number, number>();
      for (const v of args.votes) aggregated.set(v.choiceId, (aggregated.get(v.choiceId) ?? 0) + v.count);
      const snapshot = await db.select().from(schema.electionCandidates)
        .where(and(eq(schema.electionCandidates.cycle, w.cycle), eq(schema.electionCandidates.ballot, w.ballot), eq(schema.electionCandidates.countryId, me.countryId)));
      if (snapshot.length === 0) throw new Error("Snapshot kandidat ballot ini kosong — tidak ada warga yang di-seed.");
      {
        const valid = new Set(snapshot.map((r) => r.choiceId));
        for (const choiceId of aggregated.keys()) {
          if (!valid.has(choiceId)) throw new Error(`choiceId ${choiceId} bukan kandidat snapshot ballot ini — tidak ada warga yang di-seed.`);
        }
      }
      // Run 34 cumulative cap: 64 UjiSeed votes per ballot/country
      // across ALL calls, not per call.
      {
        const seedCitizens = (await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, me.countryId))).filter((c) => c.name.startsWith("UjiSeed"));
        const seedIds = new Set(seedCitizens.map((c) => c.id));
        const existing = (await db.select().from(schema.votes).where(and(eq(schema.votes.cycle, w.cycle), eq(schema.votes.ballot, w.ballot)))).filter((v) => seedIds.has(v.citizenId)).length;
        if (existing + total > 64) throw new Error(`Seed suara kumulatif maks 64 per ballot (sudah ${existing}, ditolak utuh tanpa tally parsial).`);
      }
      let made = 0;
      for (const v of [...aggregated.entries()].map(([choiceId, count]) => ({ choiceId, count }))) {
        for (let i = 0; i < v.count; i++) {
          const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}${made}`;
          const [acct] = await db.insert(schema.accounts).values({ name: `UjiSeed${stamp}`, passHash: "probe-seed-no-login" }).returning();
          if (!acct) continue;
          const [cit] = await db.insert(schema.citizens).values({
            accountId: acct.id, name: `UjiSeed${stamp}`, xp: 100000, gold: 0, life: lifeCap(39), energy: energyCap(39),
            regionId: me.regionId, countryId: me.countryId, citizenshipAt: now() - 30 * DAY,
          }).returning();
          if (!cit) continue;
          await db.insert(schema.votes).values({ cycle: w.cycle, ballot: w.ballot, citizenId: cit.id, choiceId: v.choiceId });
          made++;
        }
      }
      await logEvent(db, "probe", `Seed suara probe oleh ${me.name}: ${made} warga UjiSeed memilih di ballot ${w.ballot} siklus ${w.cycle}.`, me.id);
      ctx.invalidateQueries();
      return done(`Seed suara: ${made} warga UjiSeed memilih di ballot ${w.ballot}.`);
    },
  }),

  probeFaultAt: defineAction("probeFaultAt", {
    description: "Sandbox-probe-only: arms a named fault-injection point so the next settlement/action throws at that exact spot, proving crash-idempotency ledgers resume without double-pay. Sandbox gate + Uji name + probe code required; rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      point: z.enum(["dividend.afterCredit", "benefit.afterVaultDebit", "expiry.afterCas", "war.afterCredit", "partywar.afterCas", "claimMission.afterClaimed", "reroll.afterSave", "city.afterCas", "city.afterCasBeforeIntent", "supply.afterCas", "supply.afterCasBeforeIntent", "admin.afterDebit", "admin.afterDebitBeforeIntent", "wage.afterDebit", "auction.afterCas", "rent.afterClaim", "trade.afterCas", "trade.afterAccept", "trade.afterConfirmCas", "intent.beforeCas", "dividend.afterIntentsBeforePoolZero", "auction.afterSoldCasBeforeTransfer", "ledger.sharesAfterMutate", "partywar.afterCredit", "partywar.afterRespect", "trade.afterCreateEscrow", "trade.afterCancelCas", "listing.afterDebit", "buylisting.afterDebit", "dividend.afterPoolZeroBeforeCommit", "expiry.afterCasBeforeCommit", "supply.afterDebitBeforeCommit", "claimMission.afterSaveBeforeCommit", "city.afterCasBeforeCommit", "admin.afterDebitBeforeCommit", "study.afterDebitBeforeCommit", "wage.afterDebitBeforeCommit", "vault.afterDebitBeforeCommit", "placeBid.afterDebitBeforeCommit", "rent.afterCasBeforeCommit", "trade.afterAcceptCasBeforeCommit", "partywar.afterCasBeforeCommit", "fill.afterCasBeforeCredit", "pvp.afterSettleBeforePersist", "war.afterIntentsBeforeCas", "pvc.afterSettleBatch", "travel.afterBatch", "fill.afterEscrowDebit", "fill.afterFillsBeforeResting", "trade.afterEscrowLegs", "casino.afterEscrowBatch", "war.afterCasBeforeRegion", "founding.afterInsertBeforeClaim", "war.afterRegionBeforeLoot", "war.afterLootBeforePendingClear", "bounty.afterInsertBeforeDebit", "dark.afterGrantBeforeDebit", "stake.afterInsertBeforeDebit", "pvp.forceOutcomeMismatch", "election.afterTallyBeforeCas", "election.afterApplyBeforeCas"]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      await db.insert(schema.faultPoints).values({ point: args.point, armed: 1 })
        .onConflictDoUpdate({ target: schema.faultPoints.point, set: { armed: 1 } });
      await logEvent(db, "probe", `Fault-injection diaktifkan oleh ${me.name} di titik ${args.point} (sandbox saja).`, me.id);
      ctx.invalidateQueries();
      return done(`Fault point ${args.point} aktif — aksi/settlement berikutnya akan gagal di titik itu sekali.`);
    },
  }),

  // Run37 sandbox-only poison-journey seed: caller-only (never
  // tetew/UjiSepuluh — assertProbeSandbox + Uji name + self target),
  // fare debited for real first so a quarantine refund is never mint.
  probeSeedJourney: defineAction("probeSeedJourney", {
    description: "Sandbox-probe-only: seeds a (possibly corrupt) travel journey for the caller with a real fare debit, to prove quarantine release+refund exactly-once. Rejected on live.",
    request: tokenReq.extend({
      code: z.string().min(1).max(64),
      corrupt: z.enum(["none", "dest-unknown", "dest-eq-origin", "endsAt-le-startedAt", "fare-negative", "origin-unknown", "fareType-foreign", "startedAt-zero"]),
      fare: z.number().int().min(0).max(100).optional(), // Run38: >10 proves refund cap (real debit first)
      payWith: z.enum(["gold", "tiket"]).optional(),
      queue: z.number().int().min(0).max(150).optional(),
      queuePoison: z.number().int().min(0).max(60).optional(),
      teardown: z.boolean().optional(),
      // Run60 r2: place endsAt in the future (e.g. past the next UTC
      // midnight weather flip) with the fare already debited, so the
      // fare/endsAt lock across the flip is runtime-provable.
      endsAtOffsetMs: z.number().int().min(-86400000).max(172800000).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      await rateGate(db, me);
      if (args.teardown) {
        const seeds = (await db.select().from(schema.citizens)).filter((c) => c.name.startsWith("UjiSeedTravel"));
        const seedJourneys = (await db.select().from(schema.travelJourneys)).filter((j) => seeds.some((c) => c.id === j.citizenId)).length;
        for (const c of seeds) {
          await db.delete(schema.travelJourneys).where(eq(schema.travelJourneys.citizenId, c.id));
          await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.citizenId, c.id));
          await db.delete(schema.citizens).where(eq(schema.citizens.id, c.id));
          await db.delete(schema.accounts).where(eq(schema.accounts.id, c.accountId));
        }
        await logEvent(db, "probe", `Teardown seed travel oleh ${me.name}: ${seeds.length} warga UjiSeedTravel dihapus.`, me.id);
        ctx.invalidateQueries();
        return done(`Teardown: ${seeds.length} warga seed travel dihapus (journey tersisa sebelum teardown: ${seedJourneys}).`);
      }
      if ((args.queue ?? 0) > 0) {
        const total = args.queue ?? 0;
        const poison = Math.min(args.queuePoison ?? 0, total);
        let made = 0;
        for (let i = 0; i < total; i++) {
          const stamp = `${Date.now().toString(36)}${i}${Math.floor(Math.random() * 1e6).toString(36)}`;
          const [acct] = await db.insert(schema.accounts).values({ name: `UjiSeedTravel${stamp}`, passHash: "probe-seed-no-login" }).returning();
          if (!acct) continue;
          const [cit] = await db.insert(schema.citizens).values({ accountId: acct.id, name: `UjiSeedTravel${stamp}`, xp: 0, gold: 0, regionId: me.regionId }).returning();
          if (!cit) continue;
          const dest = REGIONS.find((r) => r.id !== me.regionId)?.id ?? "jakarta";
          await db.insert(schema.travelJourneys).values({
            citizenId: cit.id, fromRegion: me.regionId,
            toRegion: i < poison ? "daerah-tidak-ada" : dest,
            startedAt: now() - 3600_000 - i * 1000, endsAt: now() - 60_000 + i * 100,
            durationMinutes: 3, distanceKm: 100, fareType: "gold", fareAmount: 0, weather: "cerah",
          });
          made++;
        }
        await logEvent(db, "probe", `Seed antrian travel oleh ${me.name}: ${made} journey jatuh tempo (${poison} poison permanen, fare 0).`, me.id);
        ctx.invalidateQueries();
        return done(`Seed antrian: ${made} journey (${poison} poison) jatuh tempo dari ${me.regionId}.`);
      }
      const fare = args.fare ?? 7;
      const payWith = args.payWith ?? "gold";
      const [existing] = await db.select().from(schema.travelJourneys).where(eq(schema.travelJourneys.citizenId, me.id));
      if (existing) throw new Error("Kamu sudah punya journey aktif — selesaikan dulu sebelum seed.");
      // Real debit first (escrow truth): refund later is never mint.
      if (payWith === "tiket") {
        const okDebit = await debitInventory(db, me.id, "tiket", 1);
        if (!okDebit) throw new Error("Tiket kurang untuk seed journey.");
      } else if (fare > 0) {
        const debited = await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${fare}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, fare))).returning({ id: schema.citizens.id });
        if (debited.length === 0) throw new Error("Gold kurang untuk seed journey.");
      }
      const dest = REGIONS.find((r) => r.id !== me.regionId)?.id ?? "jakarta";
      const startedAt = now() - 3600_000;
      const row = {
        citizenId: me.id,
        fromRegion: args.corrupt === "origin-unknown" ? "asal-tidak-ada" : me.regionId,
        toRegion: args.corrupt === "dest-unknown" ? "daerah-tidak-ada" : args.corrupt === "dest-eq-origin" ? me.regionId : dest,
        startedAt: args.corrupt === "startedAt-zero" ? 0 : startedAt,
        endsAt: args.corrupt === "endsAt-le-startedAt" ? startedAt - 1000 : args.endsAtOffsetMs !== undefined ? now() + args.endsAtOffsetMs : now() - 60_000,
        durationMinutes: 3, distanceKm: 199,
        fareType: (args.corrupt === "fareType-foreign" ? "kartu-kredit" : payWith) as "gold" | "tiket",
        fareAmount: args.corrupt === "fare-negative" ? -fare : payWith === "tiket" ? 1 : fare,
        weather: "hujan",
      };
      await db.insert(schema.travelJourneys).values(row);
      await logEvent(db, "probe", `Seed journey ${args.corrupt} oleh ${me.name}: ${row.fromRegion} -> ${row.toRegion}, fare ${payWith} ${row.fareAmount} (terdebit nyata).`, me.id);
      ctx.invalidateQueries();
      return done(`Seed journey ${args.corrupt}: ${row.fromRegion} -> ${row.toRegion}, startedAt ${startedAt}, endsAt ${row.endsAt}, fare ${payWith} ${row.fareAmount} terdebit. Poll berikutnya menyelesaikan/quarantine.`);
    },
  }),

  // Run38 sandbox payload-slope fixture: seed UjiSeedStress citizens
  // with companies/orders/listings to measure snapshot slope; teardown
  // deletes every seed row (counted). Sandbox-gated like all probes.
  probeSeedStress: defineAction("probeSeedStress", {
    description: "Sandbox-only: seed/teardown stress citizens, companies, orders, listings for payload slope measurement.",
    request: tokenReq.extend({
      code: z.string(),
      count: z.number().int().min(0).max(120),
      companiesPer: z.number().int().min(0).max(5),
      ordersPer: z.number().int().min(0).max(10),
      listingsPer: z.number().int().min(0).max(10),
      teardown: z.boolean(),
      allMax: z.boolean().optional(),
      // Run60 r2: first seeded company gets a 6-digit id and a
      // max-length unicode name (payload tuple worst-case variant).
      unicode6digit: z.boolean().optional(),
    }),
    response: ok,
    handler: async (ctx, args) => {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await assertProbeSandbox(ctx, me, args.code);
      const seeds = await db.select().from(schema.citizens).where(sql`${schema.citizens.name} LIKE ${"UjiSeedStress%"}`);
      if (args.teardown) {
        let companies = 0, orders = 0, listings = 0;
        for (const s of seeds) {
          listings += (await db.delete(schema.marketListings).where(eq(schema.marketListings.sellerId, s.id)).returning({ id: schema.marketListings.id })).length;
          orders += (await db.delete(schema.bursaOrders).where(eq(schema.bursaOrders.citizenId, s.id)).returning({ id: schema.bursaOrders.id })).length;
          orders += (await db.delete(schema.kncOrders).where(eq(schema.kncOrders.citizenId, s.id)).returning({ id: schema.kncOrders.id })).length;
          companies += (await db.delete(schema.companies).where(eq(schema.companies.ownerId, s.id)).returning({ id: schema.companies.id })).length;
          await db.delete(schema.citizens).where(eq(schema.citizens.id, s.id));
          await db.delete(schema.accounts).where(eq(schema.accounts.id, s.accountId));
        }
        ctx.invalidateQueries();
        return done(`Stress teardown: ${seeds.length} warga, ${companies} perusahaan, ${orders} order, ${listings} listing dihapus.`);
      }
      let madeCitizens = 0, madeCompanies = 0, madeOrders = 0, madeListings = 0;
      for (let i = 0; i < args.count; i++) {
        const name = `UjiSeedStress${seeds.length + i}`;
        const [acc] = await db.insert(schema.accounts).values({ name, passHash: "probe-seed-no-login" }).returning();
        if (!acc) continue;
        const [cit] = await db.insert(schema.citizens).values({ accountId: acc.id, name, regionId: "jakarta" }).returning();
        if (!cit) continue;
        madeCitizens++;
        const companyIds: number[] = [];
        for (let c = 0; c < args.companiesPer; c++) {
          const unicodeVariant = args.unicode6digit === true && i === 0 && c === 0;
          const variantId = unicodeVariant ? Math.max(100000, ...((await db.select().from(schema.companies)).map((x) => x.id + 1))) : undefined;
          const [comp] = await db.insert(schema.companies).values(unicodeVariant ? {
            id: variantId,
            ownerId: cit.id, name: "Ékonomi Ünïcödé Nusantara Jaya Sejahtera", nameNorm: "ekonomi unicode nusantara jaya sejahtera",
            kind: "pabrik", product: "elektronik", regionId: "jakarta", ipo: 1, sharesTotal: 1000,
            level: 20, exp: 999999, profitPool: 999999, dividendCarry: 999, stock: 99999, vaultGold: 999999,
          } : args.allMax ? {
            ownerId: cit.id, name: `StressCo Maksimum ${cit.id}-${c} Jaya`, nameNorm: `stressco maksimum ${cit.id}-${c} jaya`,
            kind: "pabrik", product: "elektronik", regionId: "jakarta", ipo: 1, sharesTotal: 1000,
            level: 20, exp: 999999, profitPool: 999999, dividendCarry: 999, stock: 99999, vaultGold: 999999,
          } : {
            ownerId: cit.id, name: `StressCo ${cit.id}-${c}`, nameNorm: `stressco ${cit.id}-${c}`,
            kind: "tambang", product: "besi", regionId: "jakarta", ipo: 1, sharesTotal: 1000,
          }).returning();
          if (comp) { companyIds.push(comp.id); madeCompanies++; }
        }
        for (let o = 0; o < args.ordersPer; o++) {
          const companyId = companyIds[o % Math.max(1, companyIds.length)];
          if (companyId) {
            await db.insert(schema.bursaOrders).values({ citizenId: cit.id, companyId, side: o % 2 ? "ask" : "bid", price: 10 + o, qty: 5, remaining: 5 });
            madeOrders++;
          }
          await db.insert(schema.kncOrders).values({ citizenId: cit.id, side: o % 2 ? "ask" : "bid", price: 100 + o, qtyMilli: 1000, remainingMilli: 1000 });
          madeOrders++;
        }
        for (let l = 0; l < args.listingsPer; l++) {
          await db.insert(schema.marketListings).values(args.allMax
            ? { sellerId: cit.id, item: "bahanbangunan", qty: 99999, priceGold: 99999 }
            : { sellerId: cit.id, item: "besi", qty: 3, priceGold: 7 + l });
          madeListings++;
        }
      }
      ctx.invalidateQueries();
      return done(`Stress seed: +${madeCitizens} warga, +${madeCompanies} perusahaan, +${madeOrders} order, +${madeListings} listing (total seed ${seeds.length + madeCitizens}).`);
    },
  }),

  // ---------------- one-time test-level grant (UjiSepuluh only) ----------------
  // TEST-ACCOUNT-ONLY level grant for the single named test citizen
  // "UjiSepuluh" (registered live by the owner to check the level-gated
  // features: country founding Lv10, party founding Lv10, voting Lv5,
  // Bursa IPO at company Lv5, war declare/strike). Unlike probeGrant —
  // which stays sandbox-only and is never invoked on live data — this
  // action is shipped so it can be invoked ONCE on the live world for
  // that one account. It is hard-gated three ways, all server-side:
  //   (a) the caller's citizen name must be exactly "UjiSepuluh" — every
  //       other citizen is rejected, and the action takes no parameter
  //       that could name another citizen;
  //   (b) it can succeed only once per citizen: the durable
  //       citizens.test_grant_used flag is set on success and a second
  //       call is rejected (a Chronicle "test-grant" event for the
  //       citizen is checked as a second layer);
  //   (c) the amounts are fixed constants in this source — XP is raised
  //       to exactly the Level-10 floor (xpForLevel(10) = 2.000 XP
  //       cumulative, never lowered) and exactly 500 gold is added once
  //       (founding 100 + party 50 + a company 100 + upgrade/Bursa
  //       headroom; a fresh citizen goes 85 → 585 gold). No request
  //       parameter can change them.
  // The grant is written to the Chronicle, so it is public, never silent.
  // No game rule, cost, XP curve, gate or economy number for any normal
  // player changes: every gated action afterwards still validates its
  // own level/cost/ownership rules exactly as before.
  grantTestLevel: defineAction("grantTestLevel", {
    description: "One-time test grant for the single named test citizen UjiSepuluh only: raises XP to the Level-10 floor (2,000 XP) and adds a fixed 500 gold, once ever, logged to the Chronicle. Rejects every other citizen name and any second use.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      if (me.name !== "UjiSepuluh") {
        throw new Error("Jalur grant uji hanya untuk akun uji UjiSepuluh.");
      }
      if (me.testGrantUsed !== 0) {
        throw new Error("Grant uji sudah pernah dipakai untuk UjiSepuluh — hanya boleh sekali.");
      }
      const priorGrants = await db
        .select()
        .from(schema.events)
        .where(and(eq(schema.events.kind, "test-grant"), eq(schema.events.citizenId, me.id)));
      if (priorGrants.length > 0) {
        throw new Error("Grant uji sudah pernah dipakai untuk UjiSepuluh — hanya boleh sekali.");
      }
      const targetXp = xpForLevel(10); // exactly 2.000 XP — the Level-10 floor
      const goldGrant = 500;
      const row: Citizen = {
        ...me,
        xp: Math.max(me.xp, targetXp),
        gold: me.gold + goldGrant,
        testGrantUsed: 1,
        // Levelling to 10 raises the bar caps; the test citizen starts
        // the gated-feature checks with full bars at the new caps.
        energy: energyCap(10),
        life: lifeCap(10),
      };
      await saveCitizen(db, row);
      await logEvent(
        db,
        "test-grant",
        `Grant uji satu kali diterapkan ke UjiSepuluh: XP menjadi ${row.xp} (Level ${levelOf(row.xp)}) dan +${goldGrant} gold untuk memeriksa fitur bertingkat level.`,
        me.id,
        { xp: row.xp, goldGrant },
      );
      ctx.invalidateQueries();
      return done(`Grant uji diterapkan: UjiSepuluh sekarang Level ${levelOf(row.xp)} (${row.xp} XP) dengan ${row.gold} gold. Grant ini tidak bisa dipakai lagi.`);
    },
  }),

  // ---------------- Koran (in-game press) ----------------
  // Modelled on Torn's Torn City Times + eRepublik's Media Module, adapted
  // to this economy (see server/src/koran.ts). Every rule is re-validated
  // here: level + gold for founding, ownership + the 1-per-day limit for
  // publishing, one vote per citizen (article_votes PK), no subscribing to
  // your own paper. Rewards (Jurnalis +25 gold on the first article, Media
  // Mogul +50 gold at 10 subscribers) ride the Pencapaian system, whose
  // primary key credits each exactly once.
  createNewspaper: defineAction("createNewspaper", {
    description: "Founds the caller's one newspaper: requires Level 5 and 25 gold; the name (6–25 chars) must be unique across the world.",
    request: tokenReq.extend({ name: z.string().trim().min(6).max(25) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run50: jail/hospital gate — press/party entry closed like casino/racing (finishing/leave/cancel/unsubscribe stay open)
      if (loaded.level < NEWSPAPER_MIN_LEVEL) {
        throw new Error(`Mendirikan koran butuh Level ${NEWSPAPER_MIN_LEVEL} — kamu Level ${loaded.level}.`);
      }
      if (me.gold < NEWSPAPER_COST_GOLD) {
        throw new Error(`Mendirikan koran berharga ${NEWSPAPER_COST_GOLD} gold — gold kamu kurang ${NEWSPAPER_COST_GOLD - me.gold}.`);
      }
      const [mine] = await db.select().from(schema.newspapers).where(eq(schema.newspapers.ownerCitizenId, me.id));
      if (mine) throw new Error(`Kamu sudah memiliki koran "${mine.name}" — satu warga hanya boleh punya satu koran.`);
      assertValidOrgName(args.name);
      await assertOrgNameFree(db, args.name);
      const paperResults = await db.batch([
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${NEWSPAPER_COST_GOLD}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, NEWSPAPER_COST_GOLD),
            sql`NOT EXISTS (SELECT 1 FROM newspapers WHERE owner_citizen_id = ${me.id} OR lower(trim(name)) = lower(trim(${args.name})))`))
          .returning({ id: schema.citizens.id }),
        db.run(sql`INSERT INTO newspapers (owner_citizen_id, name, created_at)
          SELECT ${me.id}, ${args.name}, ${now()} WHERE changes() > 0 RETURNING id`),
      ] as never) as unknown[];
      if ((paperResults[0] as unknown[]).length === 0) throw new Error("Mendirikan koran gagal — gold kurang, kamu sudah punya koran, atau nama sudah dipakai. Tidak ada gold terpotong.");
      const [paper] = await db.select().from(schema.newspapers).where(eq(schema.newspapers.ownerCitizenId, me.id));
      if (!paper) throw new Error("Pendirian koran gagal — muat ulang.");
      await logEvent(db, "newspaper", `${me.name} mendirikan koran "${args.name}".`, me.id, { newspaperId: paper.id });
      ctx.invalidateQueries();
      return done(`Koran "${args.name}" didirikan seharga ${NEWSPAPER_COST_GOLD} gold. Terbitkan artikel pertamamu dari tab Dunia.`);
    },
  }),

  publishArticle: defineAction("publishArticle", {
    description: "Publishes an article in the caller's own newspaper (title ≤ 80 chars, body ≤ 2000 chars, one of 6 categories); at most 1 article per citizen per UTC day. The first article ever grants the Jurnalis achievement (+25 gold).",
    request: tokenReq.extend({
      title: z.string().trim().min(1).max(ARTICLE_TITLE_MAX),
      body: z.string().trim().min(1).max(ARTICLE_BODY_MAX),
      category: z.enum(KORAN_CATEGORIES),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run50: jail/hospital gate — press/party entry closed like casino/racing (finishing/leave/cancel/unsubscribe stay open)
      const [paper] = await db.select().from(schema.newspapers).where(eq(schema.newspapers.ownerCitizenId, me.id));
      if (!paper) throw new Error("Kamu belum punya koran — dirikan dulu dari tab Dunia sebelum menerbitkan artikel.");
      const todayStart = Math.floor(now() / DAY) * DAY;
      const mineToday = await db.select().from(schema.articles).where(eq(schema.articles.authorCitizenId, me.id));
      if (mineToday.some((a) => a.createdAt >= todayStart)) {
        throw new Error("Kamu sudah menerbitkan artikel hari ini — batasnya 1 artikel per hari. Artikel berikutnya bisa terbit besok.");
      }
      const articleResults = await db.batch([
        db.run(sql`INSERT INTO articles (newspaper_id, author_citizen_id, title, body, category, votes, created_at)
          SELECT ${paper.id}, ${me.id}, ${args.title}, ${args.body}, ${args.category}, 0, ${now()}
          WHERE NOT EXISTS (SELECT 1 FROM articles WHERE author_citizen_id = ${me.id} AND created_at >= ${todayStart})
          RETURNING id`),
      ] as never) as unknown[];
      const articleRows = ((articleResults[0] as { rows?: unknown[] }).rows ?? articleResults[0]) as unknown[];
      if (articleRows.length === 0) throw new Error("Kamu sudah menerbitkan artikel hari ini — batasnya 1 artikel per hari.");
      const [article] = await db.select().from(schema.articles).where(eq(schema.articles.authorCitizenId, me.id)).orderBy(desc(schema.articles.id)).limit(1);
      if (!article) throw new Error("Penerbitan artikel gagal.");
      await logEvent(db, "article", `${me.name} menerbitkan artikel '${args.title}' di ${paper.name}.`, me.id, { articleId: article.id, newspaperId: paper.id });
      const unlocked = await bumpAchievement(db, me.id, { articles: 1 });
      ctx.invalidateQueries();
      return done(`Artikel "${args.title}" terbit di ${paper.name}.${unlockNotice(unlocked)}`);
    },
  }),

  voteArticle: defineAction("voteArticle", {
    description: "Casts the caller's single upvote on an article; a second vote on the same article is rejected (article_votes primary key).",
    request: tokenReq.extend({ articleId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run50: jail/hospital gate — press/party entry closed like casino/racing (finishing/leave/cancel/unsubscribe stay open)
      if (loaded.level < 5) throw new Error("Memberi vote artikel butuh Level 5 — akun segar tidak bisa menggelembungkan vote.");
      const [article] = await db.select().from(schema.articles).where(eq(schema.articles.id, args.articleId));
      if (!article) throw new Error("Artikel tidak ditemukan.");
      if (article.authorCitizenId === me.id) throw new Error("Kamu tidak bisa memberi vote pada artikelmu sendiri.");
      // Run 32: vote row + counter increment one batch (delta).
      const [inserted] = await db.batch([
        db.insert(schema.articleVotes)
          .values({ articleId: article.id, citizenId: me.id })
          .onConflictDoNothing()
          .returning(),
        db.update(schema.articles).set({ votes: sql`${schema.articles.votes} + 1` })
          .where(and(eq(schema.articles.id, article.id), sql`changes() > 0`)),
      ] as never) as unknown[];
      if ((inserted as unknown[]).length === 0) throw new Error("Kamu sudah memberi vote pada artikel ini — satu warga satu vote per artikel.");
      ctx.invalidateQueries();
      return done(`Vote tercatat untuk "${article.title}" — sekarang ${article.votes + 1} vote.`);
    },
  }),

  subscribeNewspaper: defineAction("subscribeNewspaper", {
    description: "Subscribes the caller to another citizen's newspaper (never their own) for 5 gold paid to the paper's owner. Reaching 10 subscribers grants the owner the Media Mogul achievement (+50 gold), evaluated here.",
    request: tokenReq.extend({ newspaperId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run50: jail/hospital gate — press/party entry closed like casino/racing (finishing/leave/cancel/unsubscribe stay open)
      const [paper] = await db.select().from(schema.newspapers).where(eq(schema.newspapers.id, args.newspaperId));
      if (!paper) throw new Error("Koran tidak ditemukan.");
      if (paper.ownerCitizenId === me.id) throw new Error("Kamu tidak bisa berlangganan koranmu sendiri.");
      // Press economy (Run 21): subscribing costs 5 gold, paid to the
      // paper's owner — a transfer, never a mint. Charged only on a
      // successful first insert below via conditional debit; refunded
      // if already subscribed.
      if (loaded.level < 5) throw new Error("Berlangganan koran butuh Level 5 — pelanggan yang dihitung untuk Media Mogul adalah Lv5+.");
      const [priorPay] = await db.select().from(schema.subscriptionPayments).where(and(eq(schema.subscriptionPayments.newspaperId, paper.id), eq(schema.subscriptionPayments.citizenId, me.id)));
      const subCost = priorPay ? 0 : 5;
      if (me.gold < subCost) throw new Error("Berlangganan koran pertama berharga 5 gold (dibayar ke pemilik koran) — gold kamu kurang. Berlangganan ulang setelah berhenti gratis.");
      const [existingSub] = await db.select().from(schema.subscriptions)
        .where(and(eq(schema.subscriptions.newspaperId, paper.id), eq(schema.subscriptions.citizenId, me.id)));
      if (existingSub) throw new Error(`Kamu sudah berlangganan "${paper.name}".`);
      if (subCost > 0) {
        await recordPayoutIntent(db, `subscribe:${paper.id}:${me.id}`, paper.ownerCitizenId, 5, "gold");
        // Run 32: subscription insert inside the payment batch,
        // gated on gold — crash can no longer leave a free sub.
        const subBatchResults = await fundAndCommit(db, [
          db.run(sql`INSERT INTO subscriptions (newspaper_id, citizen_id)
            SELECT ${paper.id}, ${me.id}
            WHERE EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND gold >= 5)
            ON CONFLICT DO NOTHING`),
          db.run(sql`INSERT INTO subscription_payments (newspaper_id, citizen_id, paid_at)
            SELECT ${paper.id}, ${me.id}, ${now()}
            WHERE changes() > 0
            ON CONFLICT DO NOTHING`),
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - 5` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, 5), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
        ], [`subscribe:${paper.id}:${me.id}`]);
        if ((subBatchResults[2] as { id: number }[]).length === 0) {
          await voidPayoutIntentForce(db, `subscribe:${paper.id}:${me.id}`);
          // Run 33: never delete a pre-existing legit subscription.
          throw new Error("Berlangganan gagal — gold kurang atau kamu sudah berlangganan. Tidak ada gold terpotong.");
        }
        await creditViaLedger(db, `subscribe:${paper.id}:${me.id}`, paper.ownerCitizenId, 5, "gold");
      } else {
        const insertedFree = await db.insert(schema.subscriptions)
          .values({ newspaperId: paper.id, citizenId: me.id })
          .onConflictDoNothing().returning();
        if (insertedFree.length === 0) throw new Error(`Kamu sudah berlangganan "${paper.name}".`);
      }
      // The owner's Media Mogul threshold reads the live subscriber count;
      // evaluating now credits it on the exact subscription that crosses 10.
      await evaluateAchievements(db, paper.ownerCitizenId);
      const subs = await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.newspaperId, paper.id));
      ctx.invalidateQueries();
      return done(`Kamu berlangganan "${paper.name}" ${subCost > 0 ? "seharga 5 gold (dibayar ke pemilik koran; berlangganan ulang nanti gratis)" : "lagi secara gratis (sudah pernah membayar)"} — koran itu sekarang punya ${subs.length} pelanggan.`);
    },
  }),

  unsubscribeNewspaper: defineAction("unsubscribeNewspaper", {
    description: "Removes the caller's subscription to a newspaper.",
    request: tokenReq.extend({ newspaperId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const [paper] = await db.select().from(schema.newspapers).where(eq(schema.newspapers.id, args.newspaperId));
      if (!paper) throw new Error("Koran tidak ditemukan.");
      const [existing] = await db
        .select()
        .from(schema.subscriptions)
        .where(and(eq(schema.subscriptions.newspaperId, paper.id), eq(schema.subscriptions.citizenId, me.id)));
      if (!existing) throw new Error(`Kamu belum berlangganan "${paper.name}".`);
      await db
        .delete(schema.subscriptions)
        .where(and(eq(schema.subscriptions.newspaperId, paper.id), eq(schema.subscriptions.citizenId, me.id)));
      const subs = await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.newspaperId, paper.id));
      ctx.invalidateQueries();
      return done(`Kamu berhenti berlangganan "${paper.name}" — koran itu sekarang punya ${subs.length} pelanggan.`);
    },
  }),

  // ---------------- Balapan (Torn Raceway model) ----------------
  // Fully server-side (see server/src/racing.ts): a lifetime license
  // gates the garage and every grid; races resolve lazily in settleAll
  // with a deterministic per-race seed. No client state is trusted —
  // license, active car, cooldown, duplicate entries and entry fees are
  // all re-validated here on every call.

  buyRacingLicense: defineAction("buyRacingLicense", {
    description: "Buys the caller's lifetime Racing License: requires Level 3 and 50 gold, once per citizen. Without it no car can be bought and no race joined.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me); // Run49: no casino/racing entry while jailed/hospitalised
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membeli Lisensi Balap");
      if (loaded.level < LICENSE_MIN_LEVEL) {
        throw new Error(`Lisensi Balap butuh Level ${LICENSE_MIN_LEVEL} — kamu Level ${loaded.level}.`);
      }
      const existing = await getProfile(db, me.id);
      if (existing && existing.license === 1) {
        throw new Error("Kamu sudah punya Lisensi Balap — lisensi berlaku seumur hidup dan hanya dibeli sekali.");
      }
      if (me.gold < LICENSE_COST_GOLD) {
        throw new Error(`Lisensi Balap berharga ${LICENSE_COST_GOLD} gold — gold kamu kurang ${LICENSE_COST_GOLD - me.gold}.`);
      }
      await ensureProfile(db, me.id);
      // Run 32 (report 10): debit first, grant gated on debit row.
      const licResults = await db.batch([
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${LICENSE_COST_GOLD}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, LICENSE_COST_GOLD),
            sql`EXISTS (SELECT 1 FROM racing_profiles WHERE citizen_id = ${me.id} AND license = 0)`)).returning({ id: schema.citizens.id }),
        db.update(schema.racingProfiles).set({ license: 1 })
          .where(and(eq(schema.racingProfiles.citizenId, me.id), eq(schema.racingProfiles.license, 0), sql`changes() > 0`))
          .returning({ citizenId: schema.racingProfiles.citizenId }),
      ] as never) as unknown[];
      if ((licResults[0] as unknown[]).length === 0) throw new Error(`Lisensi Balap berharga ${LICENSE_COST_GOLD} gold — gold kamu kurang atau lisensi sudah dimiliki. Tidak ada gold terpotong.`);
      if ((licResults[1] as unknown[]).length === 0) {
        await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} + ${LICENSE_COST_GOLD}` }).where(eq(schema.citizens.id, me.id));
        throw new Error("Lisensi sudah dimiliki — gold dikembalikan.");
      }
      await logEvent(db, "race", `${me.name} membeli Lisensi Balap dan masuk Kelas E.`, me.id);
      ctx.invalidateQueries();
      return done(`Lisensi Balap terbeli seharga ${LICENSE_COST_GOLD} gold — berlaku seumur hidup. Kamu masuk Kelas E; beli mobil di Garasi untuk mulai balapan.`);
    },
  }),

  buyCar: defineAction("buyCar", {
    description: "Buys one of the 4 garage cars for gold (license required). The first car bought is enlisted automatically; later cars wait in the garage until enlisted.",
    request: tokenReq.extend({ modelKey: z.enum(["kijang", "sedan", "sportgt", "garuda"]) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membeli mobil balap");
      const profile = await getProfile(db, me.id);
      if (!profile || profile.license !== 1) throw new Error("Beli Lisensi Balap dulu — tanpa lisensi, garasi tidak menjual mobil ke siapa pun.");
      const model = carModel(args.modelKey);
      const myCars = await db.select().from(schema.racingCars).where(eq(schema.racingCars.citizenId, me.id));
      if (model && myCars.some((c) => c.modelKey === model.key)) {
        throw new Error(`Kamu sudah punya ${model.name} di garasi — model yang sama tidak bisa dibeli dua kali (upgrade mobil yang ada saja).`);
      }
      if (!model) throw new Error("Model mobil tidak dikenal.");
      if (me.gold < model.price) {
        throw new Error(`${model.name} berharga ${model.price} gold — gold kamu kurang ${model.price - me.gold}.`);
      }
      // Run 32: conditional debit BEFORE the car exists; refund if
      // the insert fails (burn direction only, never a free car).
      const carResults = await db.batch([
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${model.price}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, model.price),
            sql`NOT EXISTS (SELECT 1 FROM racing_cars WHERE citizen_id = ${me.id} AND model_key = ${model.key})`))
          .returning({ id: schema.citizens.id }),
        db.run(sql`INSERT INTO racing_cars (citizen_id, model_key, engine_lv, turbo_lv, ban_lv, created_at)
          SELECT ${me.id}, ${model.key}, 0, 0, 0, ${now()} WHERE changes() > 0 RETURNING id`),
      ] as never) as unknown[];
      if ((carResults[0] as unknown[]).length === 0) throw new Error(`${model.name} berharga ${model.price} gold — gold kurang atau model sudah dimiliki. Tidak ada gold terpotong.`);
      const [car] = await db.select().from(schema.racingCars).where(and(eq(schema.racingCars.citizenId, me.id), eq(schema.racingCars.modelKey, model.key)));
      if (!car) throw new Error("Pembelian mobil gagal — muat ulang.");
      const enlisted = profile.activeCarId === null;
      if (enlisted) {
        await db.update(schema.racingProfiles).set({ activeCarId: car.id }).where(eq(schema.racingProfiles.citizenId, me.id));
      }
      ctx.invalidateQueries();
      return done(
        enlisted
          ? `${model.name} terbeli seharga ${model.price} gold dan langsung diturunkan (enlist) sebagai mobil aktifmu.`
          : `${model.name} terbeli seharga ${model.price} gold dan masuk garasi — turunkan (enlist) dari panel Garasi bila ingin memakainya.`,
      );
    },
  }),

  enlistCar: defineAction("enlistCar", {
    description: "Enlists one of the caller's owned cars as the single active car used for races and upgrades.",
    request: tokenReq.extend({ carId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menurunkan mobil balap");
      await settleRaces(db);
      if (await myOpenEntry(db, me.id)) throw new Error("Kamu sedang mengantre balapan — mobil aktif terkunci sampai balapan selesai atau kamu keluar antrean.");
      const profile = await getProfile(db, me.id);
      if (!profile || profile.license !== 1) throw new Error("Beli Lisensi Balap dulu.");
      const [car] = await db.select().from(schema.racingCars).where(eq(schema.racingCars.id, args.carId));
      if (!car || car.citizenId !== me.id) throw new Error("Mobil itu tidak ada di garasimu.");
      if (profile.activeCarId === car.id) throw new Error(`${carModel(car.modelKey)?.name ?? "Mobil itu"} sudah menjadi mobil aktifmu.`);
      await db.update(schema.racingProfiles).set({ activeCarId: car.id }).where(eq(schema.racingProfiles.citizenId, me.id));
      ctx.invalidateQueries();
      return done(`${carModel(car.modelKey)?.name ?? "Mobil"} sekarang mobil aktifmu — balapan dan upgrade memakai mobil ini.`);
    },
  }),

  upgradeCar: defineAction("upgradeCar", {
    description: "Buys the next level of one upgrade slot (Mesin/Turbo/Ban) on the caller's ACTIVE car: levels cost per the slot table, each adds +4 to its stat, and upgrades are permanent (Torn rule).",
    request: tokenReq.extend({ slot: z.enum(["engine", "turbo", "ban"]) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Meng-upgrade mobil balap");
      await settleRaces(db);
      if (await myOpenEntry(db, me.id)) throw new Error("Kamu sedang mengantre balapan — upgrade terkunci sampai balapan selesai atau kamu keluar antrean (stat antrean tidak berubah di tengah jalan).");
      const profile = await getProfile(db, me.id);
      if (!profile || profile.license !== 1) throw new Error("Beli Lisensi Balap dulu.");
      if (profile.activeCarId === null) throw new Error("Belum ada mobil aktif — beli mobil di Garasi dan turunkan (enlist) dulu.");
      const [car] = await db.select().from(schema.racingCars).where(eq(schema.racingCars.id, profile.activeCarId));
      if (!car || car.citizenId !== me.id) throw new Error("Mobil aktifmu tidak ditemukan di garasi.");
      const slotDef = UPGRADE_SLOTS.find((s) => s.key === args.slot)!;
      const level = upgradeLevel(car, args.slot as UpgradeSlotKey);
      if (level >= 3) throw new Error(`${slotDef.name} mobil aktifmu sudah Level 3 — level maksimum.`);
      const cost = slotDef.costs[level]!;
      if (me.gold < cost) {
        throw new Error(`Upgrade ${slotDef.name} ke Level ${level + 1} berharga ${cost} gold — gold kamu kurang ${cost - me.gold}.`);
      }
      const patch =
        args.slot === "engine" ? { engineLv: level + 1 } : args.slot === "turbo" ? { turboLv: level + 1 } : { banLv: level + 1 };
      const slotCol = args.slot === "engine" ? schema.racingCars.engineLv : args.slot === "turbo" ? schema.racingCars.turboLv : schema.racingCars.banLv;
      const upResults = await db.batch([
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${cost}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, cost))).returning({ id: schema.citizens.id }),
        db.update(schema.racingCars).set(patch)
          .where(and(eq(schema.racingCars.id, car.id), eq(slotCol, level), sql`changes() > 0`))
          .returning({ id: schema.racingCars.id }),
      ] as never) as unknown[];
      if ((upResults[0] as unknown[]).length === 0) throw new Error(`Upgrade ${slotDef.name} berharga ${cost} gold — gold kamu kurang.`);
      if ((upResults[1] as unknown[]).length === 0) {
        await db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} + ${cost}` }).where(eq(schema.citizens.id, me.id));
        throw new Error("Level upgrade berubah — gold dikembalikan, muat ulang.");
      }
      const updated = { ...car, ...patch };
      const stats = carStats(updated);
      ctx.invalidateQueries();
      return done(
        `${slotDef.name} ${carModel(car.modelKey)?.name ?? ""} naik ke Level ${level + 1} seharga ${cost} gold — ${slotDef.stat} +4 (sekarang Kecepatan ${stats.speed} · Akselerasi ${stats.accel} · Handling ${stats.handling}). Upgrade menempel permanen di mobil ini.`,
      );
    },
  }),

  joinOfficialRace: defineAction("joinOfficialRace", {
    description: "Joins the official race queue for the caller's class (free). The race starts when 6 same-class racers are in, or 10 minutes after the first entrant with at least 2 racers; results resolve lazily on the server. Blocked while in another race or on the 15-minute official cooldown.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Ikut Balapan Resmi");
      await settleRaces(db);
      const profile = await getProfile(db, me.id);
      if (!profile || profile.license !== 1) throw new Error("Beli Lisensi Balap dulu — tanpa lisensi tidak bisa ikut balapan.");
      if (profile.cooldownUntil > now()) throw new Error(`Cooldown balapan 15 menit masih berjalan — bisa balapan lagi dalam ${Math.ceil((profile.cooldownUntil - now()) / 60000)} menit (berlaku juga untuk balapan kustom).`);
      if (profile.activeCarId === null) throw new Error("Belum ada mobil aktif — beli mobil di Garasi dan turunkan (enlist) dulu.");
      const active = await myOpenEntry(db, me.id);
      if (active) throw new Error("Kamu sudah terdaftar di balapan yang belum mulai — satu balapan aktif per warga. Keluar dulu dari balapan itu.");
      const tier = classOf(profile.racingPoints).tier;
      const openOfficials = await db
        .select()
        .from(schema.races)
        .where(and(eq(schema.races.status, "open"), eq(schema.races.kind, "official"), eq(schema.races.classTier, tier)));
      let race: (typeof openOfficials)[number] | undefined;
      let entrantCount = 0;
      for (const r of openOfficials) {
        if (r.startsAt <= now()) continue; // due grid: settleRaces owns it
        const es = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.raceId, r.id));
        if (es.length < OFFICIAL_MAX_RACERS) {
          race = r;
          entrantCount = es.length;
          break;
        }
      }
      if (!race) {
        const track = TRACKS[randInt(0, TRACKS.length - 1)]!;
        // Cuaca & Musim: lock the track daerah's weather at creation.
        await ensureWorld(db); // Run 26 B2
        await ensureWorld(db); // Run 26 B2
      const locked = weatherToday(track.regionId);
        const [created] = await db
          .insert(schema.races)
          .values({
            kind: "official",
            name: `Balapan Resmi Kelas ${tier}`,
            trackId: track.id,
            weatherKey: locked.key,
            weatherDay: gameDay(),
            laps: OFFICIAL_LAPS,
            entryFee: 0,
            maxRacers: OFFICIAL_MAX_RACERS,
            classTier: tier,
            status: "open",
            creatorId: null,
            startsAt: now() + OFFICIAL_WAIT_MS,
            createdAt: now(),
          })
          .returning();
        race = created!;
        entrantCount = 0;
      }
      const officialJoin = await db.batch([
        db.run(sql`INSERT INTO race_entries (race_id, citizen_id, car_id, created_at)
          SELECT ${race.id}, ${me.id}, ${profile.activeCarId}, ${now()}
          WHERE (SELECT COUNT(*) FROM race_entries WHERE race_id = ${race.id}) < ${OFFICIAL_MAX_RACERS}
            AND NOT EXISTS (SELECT 1 FROM race_entries WHERE race_id = ${race.id} AND citizen_id = ${me.id})
            AND EXISTS (SELECT 1 FROM races WHERE id = ${race.id} AND status = 'open' AND starts_at > ${now()})
          RETURNING id`),
      ] as never) as unknown[];
      if ((((officialJoin[0] as { rows?: unknown[] }).rows ?? officialJoin[0]) as unknown[]).length === 0) {
        throw new Error("Grid balapan resmi itu baru saja penuh/berubah — coba lagi.");
      }
      entrantCount += 1;
      const track = trackOf(race.trackId);
      if (entrantCount >= OFFICIAL_MAX_RACERS) {
        // A full grid starts immediately; settleRaces resolves it on the
        // next snapshot — the panel labels this honestly.
        await db.update(schema.races).set({ startsAt: now() }).where(eq(schema.races.id, race.id));
        ctx.invalidateQueries();
        const lw = lockedRaceWeather(race);
        return done(`Grid Kelas ${tier} penuh (6/6) — balapan di ${track?.name ?? race.trackId} dimulai sekarang dan hasilnya dihitung server pada snapshot berikutnya. Cuaca terkunci: ${lw.label} di ${lw.regionName} (crash +${lw.crashAddPp} poin persen).`);
      }
      ctx.invalidateQueries();
      const lw = lockedRaceWeather(race);
      return done(`Kamu masuk antrean Balapan Resmi Kelas ${tier} di ${track?.name ?? race.trackId} (${entrantCount}/${OFFICIAL_MAX_RACERS} pembalap). Balapan mulai saat 6 pembalap sekelas terkumpul, atau 10 menit setelah pendaftar pertama bila sudah ada minimal 2 pembalap. Cuaca terkunci: ${lw.label} di ${lw.regionName} (crash +${lw.crashAddPp} poin persen).`);
    },
  }),

  leaveOfficialRace: defineAction("leaveOfficialRace", {
    description: "Leaves the caller's queued official race before it starts. Leaving an official race starts the 15-minute cooldown (Torn rule).",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      await settleRaces(db);
      const active = await myOpenEntry(db, me.id);
      if (!active || active.race.kind !== "official") throw new Error("Kamu tidak sedang mengantre di balapan resmi mana pun.");
      if (active.race.startsAt <= now()) throw new Error("Balapan itu sudah dimulai — antrean tidak bisa ditinggalkan lagi.");
      await db.delete(schema.raceEntries).where(eq(schema.raceEntries.id, active.entry.id));
      const remaining = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.raceId, active.race.id));
      if (remaining.length === 0) {
        await db.delete(schema.races).where(eq(schema.races.id, active.race.id));
      }
      const profile = await ensureProfile(db, me.id);
      await db
        .update(schema.racingProfiles)
        .set({ cooldownUntil: now() + RACE_COOLDOWN_MS })
        .where(eq(schema.racingProfiles.citizenId, profile.citizenId));
      ctx.invalidateQueries();
      return done("Kamu keluar dari antrean balapan resmi. Cooldown 15 menit berlaku sejak keluar (aturan Torn) sebelum bisa ikut balapan resmi lagi.");
    },
  }),

  createCustomRace: defineAction("createCustomRace", {
    description: "Creates a custom race (name, track, 1–5 laps, entry fee 10/25/50/100 gold, 2–6 racers, 5/10/15-minute wait) and enters the creator, deducting the fee. The pot pays 50/30/20 to the podium; no racing points, skill only. A lone racer at the deadline cancels with a full refund.",
    request: tokenReq.extend({
      name: z.string().trim().min(3).max(40),
      trackId: z.enum(["sentul", "mandalika", "bsd", "ancol", "surabaya", "toba"]),
      laps: z.number().int().min(1).max(5),
      entryFee: z.number().int().min(10).max(100),
      maxRacers: z.number().int().min(2).max(6),
      waitMinutes: z.number().int().min(5).max(15),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membuka balapan kustom");
      await settleRaces(db);
      const profile = await getProfile(db, me.id);
      if (!profile || profile.license !== 1) throw new Error("Beli Lisensi Balap dulu — tanpa lisensi tidak bisa membuat balapan.");
      if (profile.cooldownUntil > now()) throw new Error(`Cooldown balapan 15 menit masih berjalan — bisa balapan lagi dalam ${Math.ceil((profile.cooldownUntil - now()) / 60000)} menit (berlaku juga untuk balapan kustom).`);
      if (profile.activeCarId === null) throw new Error("Belum ada mobil aktif — beli mobil di Garasi dan turunkan (enlist) dulu.");
      if (!(CUSTOM_ENTRY_FEES as readonly number[]).includes(args.entryFee)) {
        throw new Error(`Biaya masuk balapan kustom harus salah satu dari ${CUSTOM_ENTRY_FEES.join("/") } gold.`);
      }
      if (!(CUSTOM_WAIT_MINUTES as readonly number[]).includes(args.waitMinutes)) {
        throw new Error(`Waktu tunggu balapan kustom harus 5, 10, atau 15 menit.`);
      }
      const active = await myOpenEntry(db, me.id);
      if (active) throw new Error("Kamu sudah terdaftar di balapan yang belum mulai — satu balapan aktif per warga. Keluar dulu dari balapan itu.");
      if (me.gold < args.entryFee) {
        throw new Error(`Biaya masuk ${args.entryFee} gold — gold kamu kurang ${args.entryFee - me.gold}.`);
      }
      const track = trackOf(args.trackId)!;
      // Cuaca & Musim: lock the track daerah's weather at creation.
      await ensureWorld(db); // Run 26 B2
      const locked = weatherToday(track.regionId);
      const raceCreatedAt = now();
      const raceResults = await db.batch([
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${args.entryFee}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, args.entryFee))).returning({ id: schema.citizens.id }),
        db.run(sql`INSERT INTO races (kind, name, track_id, weather_key, weather_day, laps, entry_fee, max_racers, class_tier, status, creator_id, starts_at, resolved_at, created_at)
          SELECT 'custom', ${args.name}, ${args.trackId}, ${locked.key}, ${gameDay()}, ${args.laps}, ${args.entryFee}, ${args.maxRacers}, '', 'open', ${me.id}, ${raceCreatedAt + args.waitMinutes * 60_000}, 0, ${raceCreatedAt}
          WHERE changes() > 0 RETURNING id`),
        db.run(sql`INSERT INTO race_entries (race_id, citizen_id, car_id, created_at)
          SELECT last_insert_rowid(), ${me.id}, ${profile.activeCarId}, ${raceCreatedAt} WHERE changes() > 0`),
      ] as never) as unknown[];
      if ((raceResults[0] as unknown[]).length === 0) throw new Error(`Biaya masuk ${args.entryFee} gold — gold kamu kurang. Tidak ada gold terpotong.`);
      const [race] = await db.select().from(schema.races)
        .where(and(eq(schema.races.creatorId, me.id), eq(schema.races.createdAt, raceCreatedAt))).orderBy(desc(schema.races.id)).limit(1);
      if (!race) throw new Error("Pembuatan balapan gagal — muat ulang.");
      await logEvent(db, "race", `${me.name} membuka balapan kustom "${args.name}" di ${track.name} — biaya masuk ${args.entryFee} gold, maks ${args.maxRacers} pembalap.`, me.id, { raceId: race.id });
      ctx.invalidateQueries();
      return done(`Balapan kustom "${args.name}" dibuka di ${track.name} (${args.laps} putaran) dan kamu terdaftar sebagai pembalap pertama — biaya masuk ${args.entryFee} gold dipotong. Balapan mulai dalam ${args.waitMinutes} menit; pot dibagi 50/30/20 untuk 3 besar. Cuaca terkunci saat balapan dibuat: ${locked.label} di ${REGIONS.find((r) => r.id === track.regionId)?.name ?? track.regionId} (crash +${locked.crashAddPp} poin persen).`);
    },
  }),

  joinCustomRace: defineAction("joinCustomRace", {
    description: "Joins an open custom race, deducting its entry fee from the caller's gold. Rejected when the race is full/started, the caller is already in a race, or gold is short.",
    request: tokenReq.extend({ raceId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Ikut balapan kustom");
      await settleRaces(db);
      const profile = await getProfile(db, me.id);
      if (!profile || profile.license !== 1) throw new Error("Beli Lisensi Balap dulu — tanpa lisensi tidak bisa ikut balapan.");
      // Run 26 B1: the 15-minute cooldown applies to joining custom
      // races too — it was the farm bypass around create/official.
      if (profile.cooldownUntil > now()) throw new Error(`Cooldown balapan 15 menit masih berjalan — bisa balapan lagi dalam ${Math.ceil((profile.cooldownUntil - now()) / 60000)} menit (berlaku juga untuk balapan kustom).`);
      if (profile.activeCarId === null) throw new Error("Belum ada mobil aktif — beli mobil di Garasi dan turunkan (enlist) dulu.");
      const [race] = await db.select().from(schema.races).where(eq(schema.races.id, args.raceId));
      if (!race || race.kind !== "custom" || race.status !== "open" || race.startsAt <= now()) throw new Error("Balapan kustom itu tidak ditemukan atau sudah tidak menerima pembalap.");
      const entries = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.raceId, race.id));
      if (entries.some((e) => e.citizenId === me.id)) throw new Error(`Kamu sudah terdaftar di balapan "${race.name}" — pendaftaran ganda ditolak server.`);
      if (entries.length >= race.maxRacers) throw new Error(`Balapan "${race.name}" sudah penuh (${race.maxRacers}/${race.maxRacers} pembalap).`);
      const active = await myOpenEntry(db, me.id);
      if (active) throw new Error("Kamu sudah terdaftar di balapan lain yang belum mulai — satu balapan aktif per warga. Keluar dulu dari balapan itu.");
      if (me.gold < race.entryFee) {
        throw new Error(`Biaya masuk balapan "${race.name}" adalah ${race.entryFee} gold — gold kamu kurang ${race.entryFee - me.gold}.`);
      }
      const joinResults = await db.batch([
        db.run(sql`INSERT INTO race_entries (race_id, citizen_id, car_id, created_at)
          SELECT ${race.id}, ${me.id}, ${profile.activeCarId}, ${now()}
          WHERE (SELECT COUNT(*) FROM race_entries WHERE race_id = ${race.id}) < ${race.maxRacers}
            AND NOT EXISTS (SELECT 1 FROM race_entries WHERE race_id = ${race.id} AND citizen_id = ${me.id})
            AND EXISTS (SELECT 1 FROM races WHERE id = ${race.id} AND status = 'open' AND starts_at > ${now()})
            AND EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND gold >= ${race.entryFee})
          RETURNING id`),
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${race.entryFee}` })
          .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, race.entryFee), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
      ] as never) as unknown[];
      if ((joinResults[1] as unknown[]).length === 0) throw new Error(`Pendaftaran balapan "${race.name}" gagal — penuh, sudah terdaftar, atau gold kurang. Tidak ada gold terpotong.`);
      ctx.invalidateQueries();
      return done(`Kamu terdaftar di balapan kustom "${race.name}" — biaya masuk ${race.entryFee} gold dipotong (${entries.length + 1}/${race.maxRacers} pembalap). Pot saat ini ${race.entryFee * (entries.length + 1)} gold, dibagi 50/30/20 untuk 3 besar.`);
    },
  }),

  leaveCustomRace: defineAction("leaveCustomRace", {
    description: "Leaves the caller's open custom race before it starts and refunds the entry fee in full.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      await settleRaces(db);
      const active = await myOpenEntry(db, me.id);
      if (!active || active.race.kind !== "custom") throw new Error("Kamu tidak sedang terdaftar di balapan kustom mana pun.");
      if (active.race.startsAt <= now()) throw new Error("Balapan itu sudah dimulai — biaya masuk tidak bisa ditarik lagi.");
      // Run 32: refund intent committed with the entry delete.
      const leaveKey = `race-leave:${active.race.id}:${me.id}:${active.entry.id}`;
      await recordPayoutIntent(db, leaveKey, me.id, active.race.entryFee, "gold");
      const [leftRows] = await fundAndCommit(db, [
        db.delete(schema.raceEntries).where(eq(schema.raceEntries.id, active.entry.id)).returning({ id: schema.raceEntries.id }),
      ], [leaveKey]);
      if ((leftRows as unknown[]).length === 0) throw new Error("Pendaftaran balapan itu baru saja berubah — muat ulang.");
      const remaining = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.raceId, active.race.id));
      if (remaining.length === 0) {
        await db.delete(schema.races).where(eq(schema.races.id, active.race.id));
      }
      await creditViaLedger(db, leaveKey, me.id, active.race.entryFee, "gold");
      // Run 26 B1: leaving a custom race starts the same 15-minute
      // cooldown as leaving an official queue (no join/leave churn).
      const profile = await ensureProfile(db, me.id);
      await db.update(schema.racingProfiles).set({ cooldownUntil: now() + RACE_COOLDOWN_MS }).where(eq(schema.racingProfiles.citizenId, profile.citizenId));
      ctx.invalidateQueries();
      return done(`Kamu keluar dari balapan kustom "${active.race.name}" — biaya masuk ${active.race.entryFee} gold dikembalikan penuh. Cooldown balapan 15 menit berlaku sejak keluar.`);
    },
  }),

  // ---------------- Properti & Lelang Properti ----------------
  buyProperty: defineAction("buyProperty", {
    description: "Buys one property tier from the Agen Properti for gold: each tier at most once per citizen, at most 3 purchased properties per citizen (the starting Gubuk does not count). Pays daily net rent (rent − upkeep) via collectRent.",
    request: tokenReq.extend({
      tierKey: z.enum(["kontrakan", "apartemen", "rumah-cluster", "rumah-pantai", "villa", "penthouse", "mansion", "pulau-pribadi"]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membeli properti");
      const tier = tierOf(args.tierKey);
      if (!tier) throw new Error("Tier properti tidak dikenal.");
      await settlePropertyAuctions(db);
      // Run 27 C-2: buying from the agent while leading an auction of
      // the same tier (or with owned+leading >= cap) hostaged the
      // seller's auction until settlement refunded the bid. Block it.
      {
        const myBids = await db.select().from(schema.propertyBids).where(eq(schema.propertyBids.citizenId, me.id));
        const activeAuctions = await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.status, "active"));
        const leading = activeAuctions.filter((a) => {
          const bids = myBids.filter((b) => b.auctionId === a.id);
          return bids.length > 0;
        });
        // Leading = my bid is the current top of that auction.
        const leadingTierKeys: string[] = [];
        for (const a of leading) {
          const allBids = (await db.select().from(schema.propertyBids).where(eq(schema.propertyBids.auctionId, a.id))).sort((x, y) => y.amount - x.amount || x.id - y.id);
          if (allBids[0]?.citizenId !== me.id) continue;
          const [p] = await db.select().from(schema.properties).where(eq(schema.properties.id, a.propertyId));
          if (p) leadingTierKeys.push(p.tierKey);
        }
        const ownedNow = await ownedProperties(db, me.id);
        if (leadingTierKeys.includes(tier.key)) throw new Error(`Kamu sedang memimpin lelang ${tier.name} — beli dari Agen ditolak sampai lelang itu selesai, agar penjualan penjual tidak tersandera.`);
        if (ownedNow.length + leadingTierKeys.length >= MAX_PURCHASED_PROPERTIES) throw new Error(`Slot properti + lelang yang kamu pimpin sudah ${MAX_PURCHASED_PROPERTIES} — beli dari Agen ditolak sampai lelang selesai.`);
      }
      const mine = await ownedProperties(db, me.id);
      if (mine.some((p) => p.tierKey === tier.key)) {
        throw new Error(`Kamu sudah memiliki ${tier.name} — tiap tier hanya bisa dimiliki satu per warga.`);
      }
      if (mine.length >= MAX_PURCHASED_PROPERTIES) {
        throw new Error(`Slot properti penuh — maksimal ${MAX_PURCHASED_PROPERTIES} properti yang dibeli per warga (Gubuk tidak dihitung). Jual satu ke Agen atau lewat lelang dulu.`);
      }
      if (me.gold < tier.price) {
        throw new Error(`${tier.name} berharga ${tier.price} gold — gold kamu kurang ${tier.price - me.gold}.`);
      }
      let buyResults: unknown[];
      try {
        buyResults = await db.batch([
          db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${tier.price}` })
            .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, tier.price),
              sql`(SELECT COUNT(*) FROM properties WHERE citizen_id = ${me.id}) < ${MAX_PURCHASED_PROPERTIES}`,
              sql`NOT EXISTS (SELECT 1 FROM properties WHERE citizen_id = ${me.id} AND tier_key = ${tier.key})`)).returning({ id: schema.citizens.id }),
          db.run(sql`INSERT INTO properties (citizen_id, tier_key, purchase_price, last_rent_day, created_at)
            SELECT ${me.id}, ${tier.key}, ${tier.price}, -1, ${now()} WHERE changes() > 0`),
        ] as never) as unknown[];
      } catch {
        throw new Error(`${tier.name} tidak bisa dibeli sekarang — gold tidak dipotong.`);
      }
      if ((buyResults[0] as unknown[]).length === 0) throw new Error(`${tier.name} berharga ${tier.price} gold — gold kurang, tier sudah dimiliki, atau slot penuh. Tidak ada yang dipotong.`);
      await logEvent(db, "property", `${me.name} membeli ${tier.name} dari Agen Properti seharga ${tier.price} gold.`, me.id, { tierKey: tier.key, price: tier.price });
      const unlocked = await bumpAchievement(db, me.id, { propsBought: 1 });
      ctx.invalidateQueries();
      return done(
        `${tier.name} terbeli seharga ${tier.price} gold. Sewa ${tier.rent} gold/hari − upkeep ${tier.upkeep} gold/hari = net ${tier.rent - tier.upkeep} gold/hari, bisa dikumpulkan sekali sehari dari panel Properti Saya.${unlockNotice(unlocked)}`,
      );
    },
  }),

  collectRent: defineAction("collectRent", {
    description: "Collects one day of net rent (rent − upkeep) for one of the caller's properties. Once per property per UTC game day; a second claim the same day is rejected by the server.",
    request: tokenReq.extend({ propertyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      // Run51: rent collect stays open while jailed/hospitalised (collect door; airborne still grounded below)
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mengumpulkan sewa properti");
      await settlePropertyAuctions(db);
      const [prop] = await db.select().from(schema.properties).where(eq(schema.properties.id, args.propertyId));
      if (!prop || prop.citizenId !== me.id) throw new Error("Properti itu tidak ada di daftar milikmu.");
      const tier = tierOf(prop.tierKey);
      if (!tier) throw new Error("Tier properti tidak dikenal.");
      // Run 33: auction-listed asset is locked — no rent+sale triple-dip.
      if (await activeAuctionOf(db, prop.id)) throw new Error(`${tier.name} sedang dalam lelang aktif — sewa tidak bisa dikumpulkan selama terdaftar; aset terkunci sampai lelang selesai/dibatalkan.`);
      const today = gameDay(now());
      if (prop.lastRentDay > today) {
        throw new Error(`Sewa ${tier.name} tercatat untuk hari mendatang — klaim ditolak bersih tanpa membakar klaim hari ini.`);
      }
      if (prop.lastRentDay === today) {
        throw new Error(`Sewa ${tier.name} hari ini sudah dikumpulkan — sewa berikutnya bisa diklaim besok, setelah reset hari UTC.`);
      }
      const rentScale = tier.price > 0 ? Math.min(1, prop.purchasePrice / tier.price) : 1;
      const net = Math.floor((tier.rent - tier.upkeep) * rentScale);
      // Run 28: net 0 never burns the claim; one rent/day/PROPERTY
      // (seller + auction winner cannot both collect); intent first.
      if (net <= 0) throw new Error(`Sewa net ${tier.name} hari ini 0 gold (harga beli terlalu rendah vs katalog) — klaim tidak dibakar, coba lagi besok.`);
      const priorClaim = await db.select().from(schema.rentClaims).where(and(eq(schema.rentClaims.propertyId, prop.id), eq(schema.rentClaims.day, today)));
      if (priorClaim.length > 0) throw new Error(`Sewa ${tier.name} hari ini sudah dikumpulkan untuk properti ini — satu sewa per properti per hari, termasuk setelah lelang.`);
      const priorTierClaim = await db.select().from(schema.rentClaims).where(and(eq(schema.rentClaims.citizenId, me.id), eq(schema.rentClaims.tierKey, prop.tierKey), eq(schema.rentClaims.day, today)));
      if (priorTierClaim.length > 0) throw new Error(`Sewa tier ${tier.name} hari ini sudah kamu kumpulkan — menjual lalu membeli lagi tier yang sama tidak membuka klaim kedua.`);
      await recordPayoutIntent(db, `rent:${prop.id}:${today}`, me.id, net, "gold");
      await faultPoint(db, "intent.beforeCas");
      // Run 30 (report 04 F-2): lastRentDay CAS + rentClaims insert +
      // commit ONE batch; the claim row can no longer burn alone
      // when the CAS fails (claim insert is evidence-gated on the
      // still-uncommitted intent + today's lastRentDay).
      // Run 31: claim insert evidence-guarded on lastRentDay still
      // claimable, CAS LAST (conditional commit). CAS miss burns
      // neither claim row nor intent.
      const rentResults = await fundAndCommit(db, [
        db.run(sql`INSERT INTO rent_claims (citizen_id, tier_key, day, property_id)
          SELECT ${me.id}, ${prop.tierKey}, ${today}, ${prop.id}
          WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${`rent:${prop.id}:${today}`} AND committed = 0)
            AND EXISTS (SELECT 1 FROM properties WHERE id = ${prop.id} AND citizen_id = ${me.id} AND last_rent_day < ${today})
          ON CONFLICT DO NOTHING`),
        db.update(schema.properties).set({ lastRentDay: today }).where(and(eq(schema.properties.id, prop.id), eq(schema.properties.citizenId, me.id), lt(schema.properties.lastRentDay, today), sql`NOT EXISTS (SELECT 1 FROM property_auctions WHERE property_id = ${prop.id} AND status = 'active')`)).returning({ id: schema.properties.id }),
      ], [`rent:${prop.id}:${today}`]);
      if ((rentResults[1] as { id: number }[]).length === 0) {
        await voidPayoutIntentForce(db, `rent:${prop.id}:${today}`);
        throw new Error(`Sewa ${tier.name} hari ini sudah dikumpulkan.`);
      }
      await faultPoint(db, "rent.afterCasBeforeCommit");
      await faultPoint(db, "rent.afterClaim");
      await creditViaLedger(db, `rent:${prop.id}:${today}`, me.id, net, "gold");
      ctx.invalidateQueries();
      return done(`Sewa ${tier.name} terkumpul: +${net} gold (net katalog ${tier.rent - tier.upkeep}/hari diskala harga beli ${prop.purchasePrice} vs katalog ${tier.price}, maks 100% — beli lelang murah tidak jadi keran sewa katalog). Klaim berikutnya besok setelah reset hari UTC (07:00 WIB).`);
    },
  }),

  sellToAgent: defineAction("sellToAgent", {
    description: "Sells one of the caller's properties back to the Agen Properti instantly for 75% of min(purchase price, catalog price). Blocked while the property is in an active auction; the Gubuk can never be sold.",
    request: tokenReq.extend({ propertyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menjual properti ke Agen");
      await settlePropertyAuctions(db);
      const [prop] = await db.select().from(schema.properties).where(eq(schema.properties.id, args.propertyId));
      if (!prop || prop.citizenId !== me.id) throw new Error("Properti itu tidak ada di daftar milikmu.");
      const tier = tierOf(prop.tierKey);
      if (!tier) throw new Error("Tier properti tidak dikenal.");
      const auction = await activeAuctionOf(db, prop.id);
      if (auction) {
        throw new Error(`${tier.name} sedang dalam lelang aktif — jual ke Agen tidak bisa selama lelang berjalan. Tunggu sampai lelang selesai.`);
      }
      const value = agentValue(prop.purchasePrice, tier.price);
      await recordPayoutIntent(db, `agent-sale:${prop.id}:${me.id}`, me.id, value, "gold");
      const [deletedPropRows] = await fundAndCommit(db, [
        db.delete(schema.properties).where(and(eq(schema.properties.id, prop.id), eq(schema.properties.citizenId, me.id), sql`NOT EXISTS (SELECT 1 FROM property_auctions WHERE property_id = ${prop.id} AND status = 'active')`)).returning({ id: schema.properties.id }),
      ], [`agent-sale:${prop.id}:${me.id}`]);
      if ((deletedPropRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `agent-sale:${prop.id}:${me.id}`); throw new Error("Properti itu baru saja berubah — muat ulang."); }
      await creditViaLedger(db, `agent-sale:${prop.id}:${me.id}`, me.id, value, "gold");
      await logEvent(db, "property-sale", `${me.name} menjual ${tier.name} kembali ke Agen Properti seharga ${value} gold (75% dari nilai terendah antara harga beli ${prop.purchasePrice} dan katalog ${tier.price} gold).`, me.id, { tierKey: prop.tierKey, price: value });
      ctx.invalidateQueries();
      return done(`${tier.name} terjual ke Agen Properti seharga ${value} gold (75% × min(harga beli ${prop.purchasePrice}, katalog ${tier.price})). Slot properti kosong lagi.`);
    },
  }),

  listAuction: defineAction("listAuction", {
    description: "Lists one of the caller's properties for auction: start price at least max(10, 25% catalog) and at most max(2x purchase price, that minimum), duration 30 minutes / 2 hours / 12 hours. The property stays the seller's until the auction resolves lazily after its deadline.",
    request: tokenReq.extend({
      propertyId: z.number().int().positive(),
      startPrice: z.number().int().min(1).max(100000),
      durationMinutes: z.union([z.literal(30), z.literal(120), z.literal(720)]),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Melelang properti");
      await settlePropertyAuctions(db);
      const [prop] = await db.select().from(schema.properties).where(eq(schema.properties.id, args.propertyId));
      if (!prop || prop.citizenId !== me.id) throw new Error("Properti itu tidak ada di daftar milikmu.");
      const tier = tierOf(prop.tierKey);
      if (!tier) throw new Error("Tier properti tidak dikenal.");
      const existing = await activeAuctionOf(db, prop.id);
      if (existing) throw new Error(`${tier.name} sudah sedang dilelang — satu lelang aktif per properti.`);
      const minStart = Math.max(AUCTION_MIN_START, Math.ceil(tier.price * 0.25));
      // Run 23 legacy relist: a property won cheap before the 25% floor
      // (purchase < 12,5% of catalog) could never list again because
      // minStart > 2x purchase. The cap never sits below the floor.
      const maxStart = Math.max(prop.purchasePrice * AUCTION_MAX_START_MULT, minStart);
      if (args.startPrice < minStart) {
        throw new Error(`Harga awal lelang minimal ${minStart} gold (25% harga katalog ${tier.name} ${tier.price} gold).`);
      }
      if (args.startPrice > maxStart) {
        throw new Error(`Harga awal lelang maksimal 2× harga beli ${tier.name} (${prop.purchasePrice} gold) = ${maxStart} gold.`);
      }
      const endsAt = now() + args.durationMinutes * 60_000;
      const auctionResults = await db.batch([
        db.run(sql`INSERT INTO property_auctions (property_id, seller_id, start_price, ends_at, original_ends_at, status, created_at)
          SELECT ${prop.id}, ${me.id}, ${args.startPrice}, ${endsAt}, ${endsAt}, 'active', ${now()}
          WHERE EXISTS (SELECT 1 FROM properties WHERE id = ${prop.id} AND citizen_id = ${me.id})
            AND NOT EXISTS (SELECT 1 FROM property_auctions WHERE property_id = ${prop.id} AND status = 'active')
          RETURNING id`),
      ] as never) as unknown[];
      if ((((auctionResults[0] as { rows?: unknown[] }).rows ?? auctionResults[0]) as unknown[]).length === 0) {
        throw new Error(`${tier.name} sudah sedang dilelang atau bukan milikmu — satu lelang aktif per properti.`);
      }
      const [auction] = await db.select().from(schema.propertyAuctions)
        .where(and(eq(schema.propertyAuctions.propertyId, prop.id), eq(schema.propertyAuctions.status, "active")));
      if (!auction) throw new Error("Pembuatan lelang gagal.");
      await logEvent(db, "property-auction", `${me.name} melelang ${tier.name} dengan harga awal ${args.startPrice} gold.`, me.id, { auctionId: auction.id });
      ctx.invalidateQueries();
      const durLabel = args.durationMinutes === 30 ? "30 menit" : args.durationMinutes === 120 ? "2 jam" : "12 jam";
      return done(`${tier.name} masuk lelang dengan harga awal ${args.startPrice} gold selama ${durLabel}. Lelang bisa dibatalkan selama belum ada tawaran pertama; fee lelang 5% dipotong dari harga akhir bila terjual.`);
    },
  }),

  placeBid: defineAction("placeBid", {
    description: "Places an escrowed bid on an active property auction. Minimum bid = highest bid + max(10 gold, 5% of the highest), or the start price when there are no bids. The outbid bidder is refunded in full immediately; the seller cannot bid on their own auction.",
    request: tokenReq.extend({
      auctionId: z.number().int().positive(),
      amount: z.number().int().min(1).max(1000000),
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      // Resolve any auction whose deadline has passed before judging this
      // one, so a bid on a just-ended auction is refused honestly.
      await settlePropertyAuctions(db);
      const reloadedBid = await loadCitizen(db, me.id);
      if (reloadedBid) me = reloadedBid.row;
      const [auction] = await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.id, args.auctionId));
      if (!auction || auction.status !== "active") throw new Error("Lelang itu sudah berakhir — tawaran tidak bisa lagi dipasang.");
      if (auction.endsAt <= now()) throw new Error("Lelang itu sudah berakhir — tawaran tidak bisa lagi dipasang.");
      if (auction.sellerId === me.id) throw new Error("Kamu tidak bisa menawar lelang milikmu sendiri.");
      const [prop] = await db.select().from(schema.properties).where(eq(schema.properties.id, auction.propertyId));
      const tier = prop ? tierOf(prop.tierKey) : null;
      const tierName = tier?.name ?? "properti itu";
      await assertGrounded(db, me.id, "Menawar lelang properti");
      if (prop) {
        const mineProps = await ownedProperties(db, me.id);
        if (mineProps.some((x) => x.tierKey === prop.tierKey)) throw new Error(`Kamu sudah memiliki ${tierName} — tiap tier hanya satu per warga, termasuk lewat lelang.`);
        // Count properties + auctions where I already lead.
        const allAuctions = await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.status, "active"));
        let leading = 0;
        for (const a of allAuctions) {
          if (a.id === auction.id) continue;
          const ab = await bidsOf(db, a.id);
          if (ab[0]?.citizenId === me.id) {
            leading++;
            // Run 23: leading another auction of the SAME tier blocks
            // this bid — one-per-tier was only checked at settlement,
            // locking escrow + the second seller until its deadline.
            const [otherProp] = await db.select().from(schema.properties).where(eq(schema.properties.id, a.propertyId));
            if (otherProp && otherProp.tierKey === prop.tierKey) {
              throw new Error(`Kamu sedang memimpin lelang ${tierName} lain — tiap tier hanya satu per warga, selesaikan lelang itu dulu.`);
            }
          }
        }
        if (mineProps.length + leading >= MAX_PURCHASED_PROPERTIES) throw new Error(`Slot properti penuh (${MAX_PURCHASED_PROPERTIES} termasuk lelang yang kamu pimpin) — menawar lagi akan melanggar batas.`);
      }
      const bids = await bidsOf(db, auction.id);
      const top = bids[0];
      if (top && top.citizenId === me.id) {
        throw new Error(`Kamu sudah menjadi penawar tertinggi lelang ${tierName} (${top.amount} gold) — tidak perlu menawar lagi.`);
      }
      const minBid = minNextBid(auction.startPrice, top?.amount ?? null);
      if (args.amount < minBid) {
        throw new Error(`Tawaran terlalu rendah — minimum untuk lelang ${tierName} adalah ${minBid} gold${top ? ` (tawaran tertinggi ${top.amount} gold + kenaikan minimum)` : " (harga awal)"}.`);
      }
      if (me.gold < args.amount) {
        throw new Error(`Gold kamu kurang ${args.amount - me.gold} untuk tawaran ${args.amount} gold — tawaran di-escrow penuh saat dipasang.`);
      }
      // Escrow the new bid FIRST (conditional debit), then refund the
      // outbid leader — escrow can never be created from nothing.
      // Run 28: outbid refund intent before the new escrow debit.
      if (top) await recordPayoutIntent(db, `auction:${auction.id}:outbid:${top.id}`, top.citizenId, top.amount, "gold");
      // Run 30: escrow debit + bid insert + outbid commit ONE batch.
      // Run 31: bid insert evidence-guarded on escrow funds, debit
      // LAST (conditional commit for the outbid refund). A failed
      // debit leaves no bid row and no committed refund.
      // Run 43 (report 04 B-2): anti-snipe extension lands in the SAME
      // batch as bid+escrow — a last-second bid can no longer strand
      // escrow behind a settle that read the old top/deadline.
      const originalEndBid = auction.originalEndsAt > 0 ? auction.originalEndsAt : auction.endsAt;
      const cappedEndBid = auction.endsAt - now() < 5 * 60000 ? Math.min(now() + 5 * 60000, originalEndBid + 60 * 60000) : auction.endsAt;
      const bidResults = await fundAndCommit(db, [
        db.run(sql`INSERT INTO property_bids (auction_id, citizen_id, amount, created_at)
          SELECT ${auction.id}, ${me.id}, ${args.amount}, ${now()}
          WHERE EXISTS (SELECT 1 FROM citizens WHERE id = ${me.id} AND gold >= ${args.amount})
            AND EXISTS (SELECT 1 FROM property_auctions WHERE id = ${auction.id} AND status = 'active' AND ends_at > ${now()} AND seller_id != ${me.id})
            AND ${args.amount} >= COALESCE((SELECT MAX(amount) + max(10, CAST(MAX(amount) * 0.05 + 0.999999 AS INTEGER)) FROM property_bids WHERE auction_id = ${auction.id}), ${auction.startPrice})
            AND NOT EXISTS (SELECT 1 FROM property_bids WHERE auction_id = ${auction.id} AND citizen_id = ${me.id} AND amount = (SELECT MAX(amount) FROM property_bids WHERE auction_id = ${auction.id}))
            AND NOT EXISTS (SELECT 1 FROM properties WHERE citizen_id = ${me.id} AND tier_key = (SELECT tier_key FROM properties WHERE id = ${auction.propertyId}))
            AND NOT EXISTS (SELECT 1 FROM property_auctions pa JOIN properties pp ON pp.id = pa.property_id JOIN property_bids pb ON pb.auction_id = pa.id WHERE pa.status = 'active' AND pa.id != ${auction.id} AND pb.citizen_id = ${me.id} AND pb.amount = (SELECT MAX(amount) FROM property_bids WHERE auction_id = pa.id) AND pp.tier_key = (SELECT tier_key FROM properties WHERE id = ${auction.propertyId}))
            AND (SELECT COUNT(*) FROM properties WHERE citizen_id = ${me.id}) + (SELECT COUNT(*) FROM property_auctions pa JOIN property_bids pb ON pb.auction_id = pa.id WHERE pa.status = 'active' AND pa.id != ${auction.id} AND pb.citizen_id = ${me.id} AND pb.amount = (SELECT MAX(amount) FROM property_bids WHERE auction_id = pa.id)) < 3`),
        // Run36: escrow debit gated on the bid insert itself — a
        // min-next race loser (two bids of 110) inserts 0 rows and
        // must burn 0 gold, not pay escrow for a bid that never landed.
        db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${args.amount}` }).where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, args.amount), sql`changes() > 0`)).returning({ id: schema.citizens.id }),
        ...(cappedEndBid > auction.endsAt ? [db.update(schema.propertyAuctions).set({ endsAt: sql`max(${schema.propertyAuctions.endsAt}, ${cappedEndBid})`, originalEndsAt: originalEndBid })
          .where(and(eq(schema.propertyAuctions.id, auction.id), eq(schema.propertyAuctions.status, "active"),
            sql`EXISTS (SELECT 1 FROM property_bids WHERE auction_id = ${auction.id} AND citizen_id = ${me.id} AND amount = ${args.amount})`))] : []),
      ], top ? [`auction:${auction.id}:outbid:${top.id}`] : []);
      if ((bidResults[1] as { id: number }[]).length === 0) {
        if (top) await voidPayoutIntentForce(db, `auction:${auction.id}:outbid:${top.id}`);
        throw new Error(`Tawaran ${args.amount} gold ditolak — tawaran minimum berubah atau gold kurang. Tidak ada gold terpotong.`);
      }
      await faultPoint(db, "placeBid.afterDebit");
      await faultPoint(db, "placeBid.afterDebitBeforeCommit");
      if (top) { await creditViaLedger(db, `auction:${auction.id}:outbid:${top.id}`, top.citizenId, top.amount, "gold"); }
      // Anti-snipe: a bid in the last 5 minutes extends the deadline
      // to 5 minutes from now, so last-second sniping cannot steal it.
      const antiSnipeNote = cappedEndBid > auction.endsAt ? " Anti-snipe: batas lelang diperpanjang maks 5 menit, total perpanjangan maks 60 menit dari batas awal." : "";
      ctx.invalidateQueries();
      return done(
        top
          ? `Tawaran ${args.amount} gold tercatat — kamu penawar tertinggi lelang ${tierName}. Penawar sebelumnya (${top.amount} gold) sudah dikembalikan penuh; gold tawaranmu di-escrow sampai lelang berakhir.${antiSnipeNote}`
          : `Tawaran ${args.amount} gold tercatat — kamu penawar pertama lelang ${tierName}. Gold di-escrow sampai lelang berakhir; bila ada tawaran lebih tinggi, goldmu kembali penuh otomatis.${antiSnipeNote}`,
      );
    },
  }),

  cancelAuction: defineAction("cancelAuction", {
    description: "Cancels the caller's own property auction. Only possible while the auction is active and has no bids yet; once the first bid lands the auction must run to its deadline.",
    request: tokenReq.extend({ auctionId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      await settlePropertyAuctions(db);
      const [auction] = await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.id, args.auctionId));
      if (!auction) throw new Error("Lelang itu tidak ditemukan.");
      if (auction.sellerId !== me.id) throw new Error("Hanya penjual yang bisa membatalkan lelang ini.");
      if (auction.status !== "active") throw new Error("Lelang itu sudah berakhir — tidak ada yang bisa dibatalkan.");
      const bids = await bidsOf(db, auction.id);
      if (bids.length > 0) {
        throw new Error(`Lelang tidak bisa dibatalkan — sudah ada ${bids.length} tawaran masuk. Lelang berjalan sampai batas waktunya.`);
      }
      const [prop] = await db.select().from(schema.properties).where(eq(schema.properties.id, auction.propertyId));
      const tier = prop ? tierOf(prop.tierKey) : null;
      const claimedCancelAuction = await db
        .update(schema.propertyAuctions)
        .set({ status: "cancelled", resolvedAt: now() })
        .where(and(eq(schema.propertyAuctions.id, auction.id), eq(schema.propertyAuctions.status, "active"),
          sql`NOT EXISTS (SELECT 1 FROM property_bids WHERE auction_id = ${auction.id})`))
        .returning({ id: schema.propertyAuctions.id });
      if (claimedCancelAuction.length === 0) throw new Error("Lelang itu baru saja berakhir atau tawaran pertama baru masuk — tidak bisa dibatalkan, escrow penawar tidak hangus.");
      await logEvent(db, "property-auction", `${me.name} membatalkan lelang ${tier?.name ?? "properti"} sebelum ada tawaran masuk.`, me.id, { auctionId: auction.id });
      ctx.invalidateQueries();
      return done(`Lelang ${tier?.name ?? "properti"} dibatalkan — belum ada tawaran, jadi tidak ada gold yang berpindah. Properti tetap milikmu.`);
    },
  }),

  // ---------------- Perdagangan (direct citizen-to-citizen trading) ----------------
  // Modelled on Torn's Trade system — see server/src/trading.ts for the
  // full rules. Every rule is re-validated here: no self-trades, both
  // sides validated against real holdings at creation, the counterparty's
  // side re-validated when they accept (escrow), and the swap at final
  // confirmation delivers exactly the escrowed contents, so it can never
  // partially fail. Direct trades carry NO tax; Trader Pass does not
  // apply (it halves market/order-book tax — at 0% there is nothing to
  // halve). Chronicle kind "trade" records created / accepted (locked) /
  // completed / cancelled / rejected / expired.

  createTradeOffer: defineAction("createTradeOffer", {
    description: "Creates a direct trade offer to a named citizen: both sides' contents (gold, KNC, IPO-company shares, items) are named up front, your side is escrowed immediately, and the offer expires after 6 hours. No tax on direct trades.",
    request: tokenReq.extend({
      counterpartyId: z.number().int().positive(),
      initiatorOffer: tradeSideReq,
      counterpartyOffer: tradeSideReq,
    }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      // Resolve any offer whose 6-hour deadline has passed before judging
      // limits and balances (same pattern as placeBid settling auctions).
      await settleExpiredTrades(db);
      await settleSharePipeline(db);
      const reloadedTrade = await loadCitizen(db, me.id);
      if (reloadedTrade) me = reloadedTrade.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Membuat tawaran dagang");
      for (const side of [args.initiatorOffer, args.counterpartyOffer]) {
        if (Math.abs(side.knc * 1000 - Math.round(side.knc * 1000)) > 1e-9) {
          throw new Error("KNC dalam tawaran dagang maks 3 desimal (satuan terkecil 0,001 KNC) — debu di bawah itu ditolak, bukan dibulatkan diam-diam.");
        }
      }
      if (args.counterpartyId === me.id) {
        throw new Error("Kamu tidak bisa berdagang dengan dirimu sendiri — pilih warga lain sebagai lawan dagang.");
      }
      const [cp] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, args.counterpartyId));
      if (!cp) throw new Error("Warga tujuan tidak ditemukan — tawaran tidak bisa dibuat.");
      const mySide = normalizeSide({
        gold: args.initiatorOffer.gold,
        kncMilli: Math.round(args.initiatorOffer.knc * 1000),
        shares: args.initiatorOffer.shares,
        items: args.initiatorOffer.items,
      });
      const theirSide = normalizeSide({
        gold: args.counterpartyOffer.gold,
        kncMilli: Math.round(args.counterpartyOffer.knc * 1000),
        shares: args.counterpartyOffer.shares,
        items: args.counterpartyOffer.items,
      });
      if (sideIsEmpty(mySide) && sideIsEmpty(theirSide)) {
        throw new Error("Tawaran kosong — setidaknya satu sisi harus berisi gold, KNC, saham, atau barang.");
      }
      const myOutgoing = await activeOffersOf(db, me.id, "outgoing");
      if (myOutgoing.length >= MAX_ACTIVE_OFFERS) {
        throw new Error(`Tawaran keluar aktifmu sudah ${MAX_ACTIVE_OFFERS} — selesaikan atau batalkan satu dulu sebelum membuat tawaran baru.`);
      }
      const theirIncoming = await activeOffersOf(db, cp.id, "incoming");
      if (theirIncoming.length >= MAX_ACTIVE_OFFERS) {
        throw new Error(`${cp.name} sudah punya ${MAX_ACTIVE_OFFERS} tawaran masuk aktif — tawaran baru ditolak sampai salah satunya selesai.`);
      }
      const myErr = await validateSide(db, me, mySide, "Kamu");
      if (myErr) throw new Error(myErr);
      const theirErr = await validateSide(db, cp, theirSide, cp.name);
      if (theirErr) throw new Error(theirErr);
      const createdAt = now();
      // Run34: nonce in escrow key — identical offers in the same ms
      // no longer collide on one deterministic key.
      const createKey = `trade-create:${me.id}:${createdAt}:${nonce8()}`;
      await debitSideWithLegCommits(db, createKey, me.id, mySide); // Run35 per-leg commit
      await faultPoint(db, "trade.afterEscrowLegs");
      // Run 30: offer insert + refund-intent delete ONE batch —
      // crash leaves either (offer stands, no refund) or (neither,
      // refund resumes), never both (report 06 F3).
      const createResults = await db.batch([
        db.insert(schema.tradeOffers).values({
          initiatorId: me.id,
          counterpartyId: cp.id,
          initiatorOfferJson: JSON.stringify(mySide),
          counterpartyOfferJson: JSON.stringify(theirSide),
          status: "pending",
          createdAt,
          expiresAt: createdAt + TRADE_TTL_MS,
        }).returning(),
        db.delete(schema.payoutLedger).where(sql`${schema.payoutLedger.ledgerKey} LIKE ${`${createKey}:%`} AND ${schema.payoutLedger.paidAt} = 0`),
      ] as never) as unknown[];
      const [offer] = createResults[0] as (typeof schema.tradeOffers.$inferSelect)[];
      if (!offer) throw new Error("Pembuatan tawaran gagal.");
      await faultPoint(db, "trade.afterCreateEscrow");
      const companyRows = await db.select().from(schema.companies);
      const companyName = (id: number) => companyRows.find((c) => c.id === id)?.name ?? `Perusahaan #${id}`;
      const itemName = (key: string) => ITEMS[key]?.name ?? key;
      await logEvent(
        db,
        "trade",
        `${me.name} menawarkan dagang ke ${cp.name}: ${me.name} memberi ${describeSide(mySide, companyName, itemName)}; ${cp.name} memberi ${describeSide(theirSide, companyName, itemName)}. Tanpa pajak — dagang langsung antar warga.`,
        me.id,
        { tradeId: offer.id },
      );
      ctx.invalidateQueries();
      return done(
        `Tawaran dagang #${offer.id} terkirim ke ${cp.name}. Sisimu (${describeSide(mySide, companyName, itemName)}) sekarang di-escrow dan tidak bisa dipakai untuk hal lain; kembali penuh bila tawaran dibatalkan, ditolak, atau kedaluwarsa dalam 6 jam. ${cp.name} harus menekan Terima, lalu kamu Konfirmasi akhir untuk menukar kedua sisi. Tanpa pajak.`,
      );
    },
  }),

  acceptTradeOffer: defineAction("acceptTradeOffer", {
    description: "Accepts (Terima) a pending trade offer addressed to you: your side is validated against your real holdings and escrowed, and the offer locks — neither side can change contents afterwards. The initiator must still give the final confirmation.",
    request: tokenReq.extend({ offerId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await settleExpiredTrades(db);
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menerima tawaran dagang");
      await settleSharePipeline(db);
      const reloadedAccept = await loadCitizen(db, me.id);
      if (reloadedAccept) me = reloadedAccept.row;
      const offer = await loadOffer(db, args.offerId);
      if (!offer) throw new Error("Tawaran dagang itu tidak ditemukan.");
      if (offer.counterpartyId !== me.id) {
        throw new Error("Hanya warga yang dituju tawaran ini yang bisa menerimanya.");
      }
      if (offer.status === "accepted-locked") {
        throw new Error("Tawaran ini sudah kamu terima dan terkunci — isi tidak bisa diubah lagi; menunggu Konfirmasi akhir dari pembuat tawaran.");
      }
      if (offer.status === "expired") {
        throw new Error("Tawaran ini sudah kedaluwarsa — escrow pembuatnya sudah dikembalikan penuh.");
      }
      if (offer.status !== "pending") {
        throw new Error(`Tawaran ini sudah ${tradeStatusLabel(offer.status)} — tidak ada aksi yang bisa dilakukan lagi.`);
      }
      const mySide = parseSide(offer.counterpartyOfferJson);
      const [freshMe] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, me.id));
      const err = await validateSide(db, freshMe ?? me, mySide, "Kamu");
      if (err) throw new Error(`Tidak bisa menerima tawaran ini — ${err}`);
      // Run 28: escrow BEFORE the CAS (a locked-but-unescrowed
      // offer let confirm mint the counterparty side). Refund
      // intent covers the debit→CAS crash window, cleared after.
      // Run 33 accept claim: only the claim winner escrows; a stale
      // claim (>10 min, crash before escrow) may be taken over.
      const claimKey = `trade:${offer.id}:accept-claim:${me.id}`;
      const claimInserted = await db.insert(schema.payoutLedger).values({
        ledgerKey: claimKey, citizenId: me.id, amount: 0, currency: "gold", paidAt: now(), committed: 1, createdAt: now(),
      }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
      if (claimInserted.length === 0) {
        const [existingClaim] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, claimKey));
        if (existingClaim && now() - existingClaim.createdAt < 10 * 60_000) {
          throw new Error("Tawaran ini sedang diterima — escrow tidak digandakan; coba lagi sesaat.");
        }
        // Run38 takeover CAS: only the caller who flips the stale
        // claim timestamp+generation proceeds; a parallel takeover
        // loser is rejected instead of escrowing a second generation.
        // Generation is a counter (amount field), never a millisecond
        // timestamp two generations could share.
        const taken = existingClaim ? await db.update(schema.payoutLedger)
          .set({ createdAt: now(), amount: existingClaim.amount + 1 })
          .where(and(eq(schema.payoutLedger.ledgerKey, claimKey), eq(schema.payoutLedger.createdAt, existingClaim.createdAt), eq(schema.payoutLedger.amount, existingClaim.amount)))
          .returning({ k: schema.payoutLedger.ledgerKey }) : [];
        if (taken.length === 0) throw new Error("Tawaran ini sedang diterima — escrow tidak digandakan; coba lagi sesaat.");
      }
      // Run34: escrow key carries claim generation; a stale-claim
      // takeover first refunds the previous generation's intents
      // (crash after escrow) instead of escrowing twice.
      const [claimRow] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, claimKey));
      const generation = claimRow?.amount ?? 0;
      const acceptEscrowKey = `trade:${offer.id}:accept-escrow:${me.id}:${generation}`;
      const staleIntents = await db.select().from(schema.payoutLedger)
        .where(and(sql`${schema.payoutLedger.ledgerKey} LIKE ${`trade:${offer.id}:accept-escrow:${me.id}:%`}`, eq(schema.payoutLedger.paidAt, 0)));
      for (const stale of staleIntents) {
        if (stale.ledgerKey.startsWith(`${acceptEscrowKey}:`)) continue;
        // Run35 B1 three-state takeover: committed = leg debited ->
        // refund that leg exactly once. Uncommitted = claim without
        // debit -> void WITHOUT refund (refunding it minted).
        if (stale.committed === 1) {
          await creditViaLedger(db, stale.ledgerKey, stale.citizenId, stale.amount, stale.currency as never);
        } else {
          await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, stale.ledgerKey), eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0)));
        }
      }
      try {
        await debitSideWithLegCommits(db, acceptEscrowKey, me.id, mySide);
      } catch (err) {
        // Run38 partial-leg failure: committed legs were really
        // debited — refund exactly those legs now (ledger keys are
        // the leg intents), void uncommitted, release the claim so
        // the offer is accept-able again instead of stranded 10 min.
        const legIntents = await db.select().from(schema.payoutLedger)
          .where(sql`${schema.payoutLedger.ledgerKey} LIKE ${`${acceptEscrowKey}:%`}`);
        for (const leg of legIntents) {
          if (leg.committed === 1 && leg.paidAt === 0) await creditViaLedger(db, leg.ledgerKey, leg.citizenId, leg.amount, leg.currency as never);
          else if (leg.paidAt === 0) await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, leg.ledgerKey), eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0)));
        }
        // Run 50 r2: never delete the claim — paid leg keys of this
        // generation must never be reused by a re-accept (a fresh
        // debit under an already-paid key would be unrefundable).
        // Bump the generation and mark the claim stale instead.
        await db.update(schema.payoutLedger)
          .set({ amount: generation + 1, createdAt: 0 })
          .where(eq(schema.payoutLedger.ledgerKey, claimKey));
        throw err;
      }
      await faultPoint(db, "trade.afterEscrowLegs");
      const acceptResults = await db.batch([
        db.update(schema.tradeOffers)
          .set({ status: "accepted-locked", acceptedAt: now(), expiresAt: Math.max(offer.expiresAt, now() + 3600_000) })
          .where(and(eq(schema.tradeOffers.id, offer.id), eq(schema.tradeOffers.status, "pending")))
          .returning({ id: schema.tradeOffers.id }),
        db.delete(schema.payoutLedger).where(sql`${schema.payoutLedger.ledgerKey} LIKE ${`${acceptEscrowKey}:%`} AND ${schema.payoutLedger.paidAt} = 0
          AND EXISTS (SELECT 1 FROM trade_offers WHERE id = ${offer.id} AND status = 'accepted-locked')`),
      ] as never) as unknown[];
      if ((acceptResults[0] as { id: number }[]).length === 0) {
        // Run 50 r2: accept lost the CAS (parallel cancel/expiry).
        // Refund the committed escrow legs NOW instead of relying on
        // resumePayouts, and retire this claim generation so its
        // paid leg keys are never reused.
        const legIntents = await db.select().from(schema.payoutLedger)
          .where(sql`${schema.payoutLedger.ledgerKey} LIKE ${`${acceptEscrowKey}:%`}`);
        for (const leg of legIntents) {
          if (leg.committed === 1 && leg.paidAt === 0) await creditViaLedger(db, leg.ledgerKey, leg.citizenId, leg.amount, leg.currency as never);
          else if (leg.paidAt === 0) await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, leg.ledgerKey), eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0)));
        }
        await db.update(schema.payoutLedger)
          .set({ amount: generation + 1, createdAt: 0 })
          .where(eq(schema.payoutLedger.ledgerKey, claimKey));
        throw new Error("Tawaran itu baru saja berubah status — escrowmu sudah dikembalikan penuh.");
      }
      await faultPoint(db, "trade.afterAcceptCasBeforeCommit");
      await faultPoint(db, "trade.afterAccept");
      const [initiator] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, offer.initiatorId));
      await logEvent(
        db,
        "trade",
        `${me.name} menerima tawaran dagang #${offer.id} dari ${initiator?.name ?? "Seorang warga"} — kedua sisi terkunci di escrow, menunggu konfirmasi akhir.`,
        me.id,
        { tradeId: offer.id },
      );
      ctx.invalidateQueries();
      return done(
        `Tawaran #${offer.id} diterima dan terkunci. Sisimu sudah di-escrow; tidak ada isi yang bisa diubah lagi oleh siapa pun. ${initiator?.name ?? "Pembuat tawaran"} tinggal menekan Konfirmasi akhir untuk menukar kedua sisi sekaligus — kamu sebagai penerima tetap bisa membatalkan untuk mengembalikan semua escrow; pengaju hanya bisa membatalkan sepihak setelah 1 jam terkunci (jalan keluar anti-sandera), atau Konfirmasi akhir sekarang.`,
      );
    },
  }),

  rejectTradeOffer: defineAction("rejectTradeOffer", {
    description: "Rejects (Tolak) a pending trade offer addressed to you. The initiator's escrowed side is refunded in full. A locked offer can no longer be rejected — cancel it instead.",
    request: tokenReq.extend({ offerId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await settleExpiredTrades(db);
      // Run51: reject stays open while confined (exit door, refunds initiator)
      await rateGate(db, me);
      const offer = await loadOffer(db, args.offerId);
      if (!offer) throw new Error("Tawaran dagang itu tidak ditemukan.");
      if (offer.counterpartyId !== me.id) {
        throw new Error("Hanya warga yang dituju tawaran ini yang bisa menolaknya.");
      }
      if (offer.status === "accepted-locked") {
        throw new Error("Tawaran ini sudah terkunci — penolakan tidak berlaku lagi. Gunakan Batalkan untuk mengembalikan escrow kedua pihak.");
      }
      if (offer.status !== "pending") {
        throw new Error(`Tawaran ini sudah ${tradeStatusLabel(offer.status)} — tidak ada aksi yang bisa dilakukan lagi.`);
      }
      await recordRefundIntents(db, offer);
      const [claimedRejectRows] = await fundAndCommit(db, [
        db.update(schema.tradeOffers).set({ status: "rejected" }).where(and(eq(schema.tradeOffers.id, offer.id), eq(schema.tradeOffers.status, "pending"))).returning({ id: schema.tradeOffers.id }),
      ], refundIntentKeys(offer));
      if ((claimedRejectRows as { id: number }[]).length === 0) throw new Error("Tawaran itu baru saja berubah status — muat ulang.");
      await faultPoint(db, "trade.afterCas");
      await refundEscrow(db, offer);
      const [initiator] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, offer.initiatorId));
      await logEvent(
        db,
        "trade",
        `${me.name} menolak tawaran dagang #${offer.id} dari ${initiator?.name ?? "Seorang warga"} — escrow pembuat tawaran dikembalikan penuh.`,
        me.id,
        { tradeId: offer.id },
      );
      ctx.invalidateQueries();
      return done(`Tawaran #${offer.id} ditolak. Escrow ${initiator?.name ?? "pembuat tawaran"} sudah dikembalikan penuh — tidak ada yang berpindah.`);
    },
  }),

  cancelTradeOffer: defineAction("cancelTradeOffer", {
    description: "Cancels a trade offer you are a party to. Pending: either party. Locked (accepted): counterparty anytime, initiator after 1 hour locked (anti-hostage escape). Every escrowed side is refunded in full.",
    request: tokenReq.extend({ offerId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await settleExpiredTrades(db);
      // Run 30 (report 07 B2): cancelling your own escrow is allowed
      // jailed/hospital/airborne — a jailed initiator can no longer
      // hostage the counterparty past the escape window.
      await rateGate(db, me);
      const offer = await loadOffer(db, args.offerId);
      if (!offer) throw new Error("Tawaran dagang itu tidak ditemukan.");
      if (offer.initiatorId !== me.id && offer.counterpartyId !== me.id) {
        throw new Error("Hanya kedua pihak tawaran ini yang bisa membatalkannya.");
      }
      if (!isActiveStatus(offer.status)) {
        throw new Error(`Tawaran ini sudah ${tradeStatusLabel(offer.status)} — tidak ada yang bisa dibatalkan.`);
      }
      if (offer.status === "accepted-locked" && offer.initiatorId === me.id && now() - offer.acceptedAt < 3600_000) {
        throw new Error("Tawaran sudah terkunci oleh penerima — sebagai pengaju kamu bisa membatalkan sepihak setelah 1 jam terkunci, atau Konfirmasi akhir sekarang; penerima tetap bisa membatalkan kapan pun.");
      }
      await recordRefundIntents(db, offer);
      const [claimedCancelRows] = await fundAndCommit(db, [
        db.update(schema.tradeOffers).set({ status: "cancelled" }).where(and(eq(schema.tradeOffers.id, offer.id), eq(schema.tradeOffers.status, offer.status))).returning({ id: schema.tradeOffers.id }),
      ], refundIntentKeys(offer));
      if ((claimedCancelRows as { id: number }[]).length === 0) throw new Error("Tawaran itu baru saja berubah status — muat ulang.");
      await faultPoint(db, "trade.afterCas");
      await refundEscrow(db, offer);
      const citizenRows = await db.select().from(schema.citizens);
      const nameOf = (id: number) => citizenRows.find((c) => c.id === id)?.name ?? "Seorang warga";
      await logEvent(
        db,
        "trade",
        `${me.name} membatalkan tawaran dagang #${offer.id} antara ${nameOf(offer.initiatorId)} dan ${nameOf(offer.counterpartyId)} — semua escrow dikembalikan penuh ke pemiliknya.`,
        me.id,
        { tradeId: offer.id },
      );
      ctx.invalidateQueries();
      return done(`Tawaran #${offer.id} dibatalkan. Semua isi escrow sudah kembali penuh ke pemilik masing-masing — tidak ada yang berpindah.`);
    },
  }),

  confirmTradeOffer: defineAction("confirmTradeOffer", {
    description: "Final confirmation (Konfirmasi akhir) by the initiator of a locked trade offer: both escrowed sides are delivered to the other party in one step, with no tax. Both parties' completed-trade counters (Pedagang / Negosiator achievements) advance.",
    request: tokenReq.extend({ offerId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      let me = loaded.row;
      await settleExpiredTrades(db);
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Konfirmasi akhir dagang");
      await settleSharePipeline(db);
      const offer = await loadOffer(db, args.offerId);
      if (!offer) throw new Error("Tawaran dagang itu tidak ditemukan.");
      if (offer.initiatorId !== me.id) {
        throw new Error("Hanya pembuat tawaran yang bisa memberi Konfirmasi akhir — lawan dagang sudah mengunci sisinya dengan Terima.");
      }
      if (offer.status === "pending") {
        throw new Error("Tawaran ini belum diterima lawan dagangmu — Konfirmasi akhir baru bisa setelah statusnya terkunci (Terima).");
      }
      if (offer.status !== "accepted-locked") {
        throw new Error(`Tawaran ini sudah ${tradeStatusLabel(offer.status)} — tidak ada aksi yang bisa dilakukan lagi.`);
      }
      const [cp] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, offer.counterpartyId));
      if (!cp) throw new Error("Lawan dagang tidak ditemukan lagi — tawaran tidak bisa diselesaikan.");
      const mySide = parseSide(offer.initiatorOfferJson);
      const theirSide = parseSide(offer.counterpartyOfferJson);
      // The atomic swap: both sides already sit in escrow (deducted at
      // creation and at accept, and unspendable anywhere else), so
      // delivering them to the other party cannot fail on balances —
      // the contents were validated at creation, re-validated at
      // accept, and are exactly what was locked.
      await recordSideIntents(db, `trade:${offer.id}:deliver:${offer.counterpartyId}`, offer.counterpartyId, mySide);
      await recordSideIntents(db, `trade:${offer.id}:deliver:${offer.initiatorId}`, offer.initiatorId, theirSide);
      const [claimedConfirmRows] = await fundAndCommit(db, [
        db.update(schema.tradeOffers)
          .set({ status: "completed", completedAt: now() })
          .where(and(eq(schema.tradeOffers.id, offer.id), eq(schema.tradeOffers.status, "accepted-locked")))
          .returning({ id: schema.tradeOffers.id }),
      ], [
        ...sideIntentKeys(`trade:${offer.id}:deliver:${offer.counterpartyId}`, mySide),
        ...sideIntentKeys(`trade:${offer.id}:deliver:${offer.initiatorId}`, theirSide),
      ]);
      if ((claimedConfirmRows as { id: number }[]).length === 0) throw new Error("Tawaran itu baru saja berubah status — muat ulang.");
      await faultPoint(db, "trade.afterConfirmCas");
      await creditSideIntents(db, `trade:${offer.id}:deliver:${offer.counterpartyId}`, offer.counterpartyId, mySide);
      await creditSideIntents(db, `trade:${offer.id}:deliver:${offer.initiatorId}`, offer.initiatorId, theirSide);
      for (const sh of mySide.shares) await moveLots(db, offer.initiatorId, offer.counterpartyId, sh.companyId, sh.qty);
      for (const sh of theirSide.shares) await moveLots(db, offer.counterpartyId, offer.initiatorId, sh.companyId, sh.qty);
      const companyRows = await db.select().from(schema.companies);
      const companyName = (id: number) => companyRows.find((c) => c.id === id)?.name ?? `Perusahaan #${id}`;
      const itemName = (key: string) => ITEMS[key]?.name ?? key;
      await logEvent(
        db,
        "trade",
        `Perdagangan #${offer.id} selesai: ${me.name} menyerahkan ${describeSide(mySide, companyName, itemName)} dan menerima ${describeSide(theirSide, companyName, itemName)} dari ${cp.name}. Tanpa pajak.`,
        me.id,
        { tradeId: offer.id },
      );
      // Pencapaian Pedagang / Negosiator: only trades with real value on
      // BOTH sides count (>= 10 gold-equivalent each, items at floor
      // price), and only the first completed trade between the same pair
      // each UTC day — 1-gold ping-pong farms nothing.
      const sideValue = (side: typeof mySide) =>
        side.gold + Math.floor(side.kncMilli / 1000) +
        side.items.reduce((t, i) => t + i.qty * (FLOOR_PRICES[i.item] ?? 1), 0) +
        side.shares.reduce((t, x) => t + x.qty, 0);
      const pairToday = (await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.status, "completed")))
        .filter((o) => o.id !== offer.id && o.completedAt >= Math.floor(now() / DAY) * DAY &&
          ((o.initiatorId === offer.initiatorId && o.counterpartyId === offer.counterpartyId) ||
           (o.initiatorId === offer.counterpartyId && o.counterpartyId === offer.initiatorId)));
      let myUnlocked: Awaited<ReturnType<typeof bumpAchievement>> = [];
      // Ring-farm cap: max 3 counted trades per citizen per UTC day,
      // however many distinct alt partners rotate through.
      const countedToday = async (cid: number) =>
        (await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.status, "completed")))
          .filter((o) => o.id !== offer.id && o.completedAt >= Math.floor(now() / DAY) * DAY && (o.initiatorId === cid || o.counterpartyId === cid)).length;
      if (sideValue(mySide) >= 10 && sideValue(theirSide) >= 10 && pairToday.length === 0 && (await countedToday(me.id)) < 3 && (await countedToday(cp.id)) < 3) {
        await bumpAchievement(db, offer.counterpartyId, { trades: 1 });
        myUnlocked = await bumpAchievement(db, me.id, { trades: 1 });
      }
      ctx.invalidateQueries();
      return done(
        `Perdagangan #${offer.id} selesai — kedua sisi bertukar sekaligus. Kamu menyerahkan ${describeSide(mySide, companyName, itemName)} dan menerima ${describeSide(theirSide, companyName, itemName)} dari ${cp.name}. Tanpa pajak — dagang langsung antar warga.${unlockNotice(myUnlocked)}`,
      );
    },
  }),


  // ---------------- Run 20: wiring dead controls ----------------
  fireEmployee: defineAction("fireEmployee", {
    description: "As company owner, fires an employee (removes their employment row).",
    request: tokenReq.extend({ companyId: z.number().int().positive(), citizenId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Memecat pekerja");
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company || company.ownerId !== me.id) throw new Error("Hanya pemilik perusahaan yang bisa memecat pekerja.");
      const [empBeforeFire] = await db.select().from(schema.employees).where(and(eq(schema.employees.companyId, company.id), eq(schema.employees.citizenId, args.citizenId)));
      const removed = await db.delete(schema.employees).where(and(eq(schema.employees.companyId, company.id), eq(schema.employees.citizenId, args.citizenId))).returning({ id: schema.employees.id });
      if (removed.length === 0) throw new Error("Warga itu tidak bekerja di perusahaan ini.");
      await db.insert(schema.staffLedger).values({ citizenId: args.citizenId, companyId: company.id, day: gameDay(), wagePaid: 0, leftAt: now(), lastWage: empBeforeFire?.wagePerBlock ?? 0, pendingWage: empBeforeFire?.pendingWage ?? 0, pendingWageAt: empBeforeFire?.pendingWageAt ?? 0 })
        .onConflictDoUpdate({ target: [schema.staffLedger.citizenId, schema.staffLedger.companyId, schema.staffLedger.day], set: { leftAt: now(), lastWage: empBeforeFire?.wagePerBlock ?? 0, pendingWage: empBeforeFire?.pendingWage ?? 0, pendingWageAt: empBeforeFire?.pendingWageAt ?? 0 } });
      ctx.invalidateQueries();
      return done(`Pekerja dipecat dari ${company.name} — slot pekerja kosong lagi.`);
    },
  }),

  setWagePerBlock: defineAction("setWagePerBlock", {
    description: "As company owner, sets an employee's wage per energy block (1-50 gold).",
    request: tokenReq.extend({ companyId: z.number().int().positive(), citizenId: z.number().int().positive(), wagePerBlock: z.number().int().min(1).max(50) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mengatur upah pekerja");
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company || company.ownerId !== me.id) throw new Error("Hanya pemilik perusahaan yang bisa mengatur upah.");
      const [empRow] = await db.select().from(schema.employees).where(and(eq(schema.employees.companyId, company.id), eq(schema.employees.citizenId, args.citizenId)));
      if (!empRow) throw new Error("Warga itu tidak bekerja di perusahaan ini.");
      // Run 30 (report 03 F2): a wage DECREASE is pending for 24h
      // notice — the old wage keeps paying until pendingWageAt.
      // Increases/same apply now and do NOT stamp the decrease
      // cooldown. Fire+rehire inherits via staffLedger-side check
      // in applyCompanyJob (wage fields restored same-day).
      if (args.wagePerBlock < empRow.wagePerBlock) {
        // Run44 (report 04 B-5): repeated decreases must not push
        // the notice out — the FIRST pending effectiveAt stands.
        const effectiveAt = empRow.pendingWage > 0 && empRow.pendingWageAt > now() ? empRow.pendingWageAt : now() + DAY;
        await db.update(schema.employees).set({ pendingWage: args.wagePerBlock, pendingWageAt: effectiveAt, prevWage: empRow.wagePerBlock, wageChangedAt: now() })
          .where(eq(schema.employees.id, empRow.id));
        const [empCitizen0] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, args.citizenId));
        // Run67: repeated decreases keep the FIRST effectiveAt, so the
        // copy must state the real remaining notice, not a fresh 24h.
        const noticeLeftMs = Math.max(0, effectiveAt - now());
        const noticeLabel = noticeLeftMs >= 3600_000 ? `${Math.ceil(noticeLeftMs / 3600_000)} jam lagi` : `${Math.max(1, Math.ceil(noticeLeftMs / 60000))} menit lagi`;
        await logEvent(db, "company", `Upah ${empCitizen0?.name ?? "pekerja"} di ${company.name} akan turun ${empRow.wagePerBlock} → ${args.wagePerBlock} gold per blok energi, berlaku ${noticeLabel} — sampai saat itu upah lama tetap dibayar.`, args.citizenId);
        ctx.invalidateQueries();
        return done(`Penurunan upah ${empCitizen0?.name ?? "pekerja"} di ${company.name} terjadwal: ${empRow.wagePerBlock} → ${args.wagePerBlock} gold/blok berlaku ${noticeLabel}. Shift sebelum itu tetap dibayar ${empRow.wagePerBlock} gold/blok.`);
      }
      await db.update(schema.employees).set({ wagePerBlock: args.wagePerBlock, pendingWage: 0, pendingWageAt: 0, prevWage: empRow.wagePerBlock })
        .where(eq(schema.employees.id, empRow.id));
      const [empCitizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, args.citizenId));
      await logEvent(db, "company", `Upah ${empCitizen?.name ?? "pekerja"} di ${company.name} diubah pemilik: ${empRow.wagePerBlock} → ${args.wagePerBlock} gold per blok energi.`, args.citizenId);
      ctx.invalidateQueries();
      return done(`Upah ${empCitizen?.name ?? "pekerja"} di ${company.name} diatur ${args.wagePerBlock} gold per blok energi (sebelumnya ${empRow.wagePerBlock}; tercatat di Kronik pekerja).`);
    },
  }),

  quitCompanyJob: defineAction("quitCompanyJob", {
    description: "Quits your job at a company.",
    request: tokenReq.extend({ companyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      const [empBeforeQuit] = await db.select().from(schema.employees).where(and(eq(schema.employees.companyId, args.companyId), eq(schema.employees.citizenId, me.id)));
      const removed = await db.delete(schema.employees).where(and(eq(schema.employees.companyId, args.companyId), eq(schema.employees.citizenId, me.id))).returning({ id: schema.employees.id });
      if (removed.length === 0) throw new Error("Kamu tidak bekerja di perusahaan itu.");
      await db.insert(schema.staffLedger).values({ citizenId: me.id, companyId: args.companyId, day: gameDay(), wagePaid: 0, leftAt: now(), lastWage: empBeforeQuit?.wagePerBlock ?? 0, pendingWage: empBeforeQuit?.pendingWage ?? 0, pendingWageAt: empBeforeQuit?.pendingWageAt ?? 0 })
        .onConflictDoUpdate({ target: [schema.staffLedger.citizenId, schema.staffLedger.companyId, schema.staffLedger.day], set: { leftAt: now(), lastWage: empBeforeQuit?.wagePerBlock ?? 0, pendingWage: empBeforeQuit?.pendingWage ?? 0, pendingWageAt: empBeforeQuit?.pendingWageAt ?? 0 } });
      ctx.invalidateQueries();
      return done("Kamu keluar dari pekerjaan itu.");
    },
  }),

  withdrawCompanyInput: defineAction("withdrawCompanyInput", {
    description: "Withdraws stored input goods from your company's store back to your inventory (owner only).",
    request: tokenReq.extend({ companyId: z.number().int().positive(), item: z.string().min(1).max(20), qty: z.number().int().positive().max(100000) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menarik bahan perusahaan");
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, args.companyId));
      if (!company || company.ownerId !== me.id) throw new Error("Hanya pemilik yang menarik bahan perusahaan.");
      const inputs = JSON.parse(company.inputsJson) as Record<string, number>;
      if ((inputs[args.item] ?? 0) < args.qty) throw new Error(`Gudang bahan hanya berisi ${inputs[args.item] ?? 0} × ${ITEMS[args.item]?.name ?? args.item}.`);
      // Run 29 (report 04 F5): a listed company's input store keeps a
      // one-day production reserve — the owner cannot drain the
      // factory public shareholders funded.
      if (company.ipo) {
        // Run 30 (report 04 F-4): reserve = 10 blocks of production,
        // aware of unitsPerBlock (listrik 2x4x10=80 batubara, not 20).
        const recipe0 = RECIPES[company.product];
        const reserve = (recipe0?.inputs[args.item] ?? 0) * (recipe0?.unitsPerBlock ?? 1) * 10;
        if ((inputs[args.item] ?? 0) - args.qty < reserve) {
          throw new Error(`Perusahaan terbuka: gudang bahan harus menyisakan cadangan produksi 1 hari (${reserve} × ${ITEMS[args.item]?.name ?? args.item}). Maksimal bisa ditarik sekarang ${Math.max(0, (inputs[args.item] ?? 0) - reserve)}.`);
        }
      }
      inputs[args.item] = (inputs[args.item] ?? 0) - args.qty;
      if (inputs[args.item] === 0) delete inputs[args.item]; // Run 31: normalize zero keys like deposit
      const wdResults = await db.batch([
        db.update(schema.companies).set({ inputsJson: JSON.stringify(inputs) })
          .where(and(eq(schema.companies.id, company.id), eq(schema.companies.inputsJson, company.inputsJson)))
          .returning({ id: schema.companies.id }),
        db.run(sql`INSERT INTO inventory (citizen_id, item, qty) SELECT ${me.id}, ${args.item}, ${args.qty} WHERE changes() > 0
          ON CONFLICT(citizen_id, item) DO UPDATE SET qty = qty + ${args.qty} WHERE changes() > 0`),
      ] as never) as unknown[];
      if ((wdResults[0] as unknown[]).length === 0) throw new Error("Gudang bahan berubah bersamaan — penarikan dibatalkan, coba lagi.");
      ctx.invalidateQueries();
      return done(`Menarik ${args.qty} × ${ITEMS[args.item]?.name ?? args.item} dari gudang bahan ${company.name}.`);
    },
  }),

  cancelBounty: defineAction("cancelBounty", {
    description: "Cancels your own active KNC bounty and refunds the escrow in full.",
    request: tokenReq.extend({ bountyId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      // Run 30 (report 02 N6): cancelling your OWN escrow is allowed
      // jailed/hospital/airborne — retrieval, not an action.
      await rateGate(db, me);
      const [bounty] = await db.select().from(schema.bounties).where(eq(schema.bounties.id, args.bountyId));
      if (!bounty || bounty.placerId !== me.id) throw new Error("Hadiah buruan itu bukan milikmu.");
      await recordPayoutIntent(db, `cancel:bounty:${bounty.id}:${bounty.amountMilli}`, me.id, bounty.amountMilli, "kncMilli");
      const [claimedRows] = await fundAndCommit(db, [
        db.update(schema.bounties).set({ active: 0 }).where(and(eq(schema.bounties.id, bounty.id), eq(schema.bounties.active, 1), eq(schema.bounties.amountMilli, bounty.amountMilli))).returning({ id: schema.bounties.id }),
      ], [`cancel:bounty:${bounty.id}:${bounty.amountMilli}`]);
      if ((claimedRows as { id: number }[]).length === 0) { await voidPayoutIntentForce(db, `cancel:bounty:${bounty.id}:${bounty.amountMilli}`); throw new Error("Hadiah buruan itu sudah tidak aktif."); }
      await faultPoint(db, "expiry.afterCas");
      await creditViaLedger(db, `cancel:bounty:${bounty.id}:${bounty.amountMilli}`, me.id, bounty.amountMilli, "kncMilli");
      ctx.invalidateQueries();
      return done(`Hadiah buruan dibatalkan — ${bounty.amountMilli / 1000} KNC kembali ke dompetmu.`);
    },
  }),

  kickPartyMember: defineAction("kickPartyMember", {
    description: "As party leader, removes a member from your party (not during an active party war).",
    request: tokenReq.extend({ citizenId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run51: confined gate
      await assertGrounded(db, me.id, "Mengelola partai");
      if (!me.partyId) throw new Error("Kamu tidak berada di partai mana pun.");
      const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, me.partyId));
      if (!party || party.leaderId !== me.id) throw new Error("Hanya ketua partai yang bisa mengeluarkan anggota.");
      if (args.citizenId === me.id) throw new Error("Ketua tidak mengeluarkan dirinya sendiri — transfer kepemimpinan atau keluar partai.");
      await settlePartyWars(db);
      if (await activePartyWarOf(db, party.id)) throw new Error("Tidak bisa mengeluarkan anggota selama Perang Partai aktif (roster terkunci).");
      const target = await loadCitizen(db, args.citizenId);
      if (!target || target.row.partyId !== party.id) throw new Error("Warga itu bukan anggota partaimu.");
      await db.update(schema.citizens).set({ partyId: null }).where(eq(schema.citizens.id, args.citizenId));
      await logEvent(db, "party", `${target.row.name} dikeluarkan dari ${party.name} oleh ketuanya.`, me.id);
      ctx.invalidateQueries();
      return done(`${target.row.name} dikeluarkan dari ${party.name}.`);
    },
  }),

  transferPartyLeadership: defineAction("transferPartyLeadership", {
    description: "As party leader, hands leadership to another member of your party.",
    request: tokenReq.extend({ citizenId: z.number().int().positive() }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      await rateGate(db, me);
      assertFree(me); // Run51: confined gate
      await assertGrounded(db, me.id, "Mengelola partai");
      if (!me.partyId) throw new Error("Kamu tidak berada di partai mana pun.");
      const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, me.partyId));
      if (!party || party.leaderId !== me.id) throw new Error("Hanya ketua partai yang bisa mentransfer kepemimpinan.");
      const target = await loadCitizen(db, args.citizenId);
      if (!target || target.row.partyId !== party.id || args.citizenId === me.id) throw new Error("Penerima harus anggota lain partaimu.");
      await db.update(schema.parties).set({ leaderId: args.citizenId }).where(eq(schema.parties.id, party.id));
      await logEvent(db, "party", `${target.row.name} kini memimpin ${party.name}.`, me.id);
      ctx.invalidateQueries();
      return done(`Kepemimpinan ${party.name} diserahkan ke ${target.row.name}.`);
    },
  }),

  setCountryPolicy: defineAction("setCountryPolicy", {
    description: "As president or economy minister, sets the country budget policy for 7 days (Pasokan +2 gold daily supply, Latihan gym Energy -10%, Dana Perang +10% war damage) for 50 gold from the country treasury.",
    request: tokenReq.extend({ policy: z.enum(["pasokan", "latihan", "dana-perang"]) }),
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menetapkan kebijakan");
      await settleElections(db);
      await assertElectionSettled(db);
      await settleWars(db); // Run38: loot frozen — settle due wars before kas can drain
      const country = await ministerCountry(db, me, "economy");
      if (!country) throw new Error("Hanya presiden atau Menteri Ekonomi yang masih warga negaranya yang menetapkan kebijakan anggaran.");
      if (country.policy === args.policy && country.policyUntil > now()) throw new Error("Kebijakan itu sudah aktif — tidak ada biaya ganda untuk efek yang sama.");
      if (country.policy && country.policyUntil > now()) throw new Error("Kebijakan lain sedang aktif — kebijakan tidak bisa ditumpuk/diganti sampai masa 7 harinya berakhir, agar kas tidak terkuras menteri nakal.");
      if (country.treasuryGold < 50) throw new Error(`Kebijakan berharga 50 gold dari kas negara — kas hanya ${country.treasuryGold} gold.`);
      const policyDebited = await db.update(schema.countries).set({ policy: args.policy, policyUntil: now() + 7 * DAY, treasuryGold: sql`${schema.countries.treasuryGold} - 50` }).where(and(eq(schema.countries.id, country.id), gte(schema.countries.treasuryGold, 50), lte(schema.countries.policyUntil, now()))).returning({ id: schema.countries.id });
      if (policyDebited.length === 0) throw new Error("Kas negara tidak cukup.");
      const label = { pasokan: "Pasokan (+2 gold pasokan harian warga)", latihan: "Latihan (Energi gym −10%)", "dana-perang": "Dana Perang (damage perang +10%)" }[args.policy];
      await logEvent(db, "country", `${country.name} menetapkan kebijakan ${label} selama 7 hari.`, me.id);
      ctx.invalidateQueries();
      return done(`Kebijakan ${label} aktif di ${country.name} selama 7 hari (50 gold dari kas negara).`);
    },
  }),

  mobiliseCountry: defineAction("mobiliseCountry", {
    description: "As president or defense minister, mobilises for 24 hours (+10% war damage) for 100 gold from the country treasury.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Mobilisasi");
      await settleElections(db);
      await assertElectionSettled(db);
      await settleWars(db); // Run38 loot freeze before kas drain
      const country = await ministerCountry(db, me, "defense");
      if (!country) throw new Error("Hanya presiden atau Menteri Pertahanan yang masih warga negaranya yang bisa mobilisasi.");
      if (country.mobilisationUntil > now()) throw new Error("Mobilisasi sudah aktif.");
      if (country.treasuryGold < 100) throw new Error(`Mobilisasi berharga 100 gold dari kas negara — kas hanya ${country.treasuryGold} gold.`);
      const mobDebited = await db.update(schema.countries).set({ mobilisationUntil: now() + DAY, treasuryGold: sql`${schema.countries.treasuryGold} - 100` }).where(and(eq(schema.countries.id, country.id), gte(schema.countries.treasuryGold, 100), lte(schema.countries.mobilisationUntil, now()))).returning({ id: schema.countries.id });
      if (mobDebited.length === 0) throw new Error("Mobilisasi ditolak: sudah aktif atau kas di bawah 100 gold — tidak ada debit ganda.");
      await logEvent(db, "country", `${country.name} mobilisasi 24 jam: damage perang +10%.`, me.id);
      ctx.invalidateQueries();
      return done(`Mobilisasi ${country.name} aktif 24 jam: damage perang +10% (100 gold dari kas negara).`);
    },
  }),

  declareHoliday: defineAction("declareHoliday", {
    description: "As president or interior minister, declares a 24-hour national holiday: every citizen gains +20 Happy, for 50 gold from the country treasury. Calling again while active resumes any ungranted snapshot citizens without a second debit.",
    request: tokenReq,
    response: ok,
    async handler(ctx, args) {
      const { db, loaded } = await authRaw(ctx, args.token);
      const me = loaded.row;
      assertFree(me);
      await rateGate(db, me);
      await assertGrounded(db, me.id, "Menetapkan hari libur");
      await settleElections(db);
      await assertElectionSettled(db);
      await settleWars(db); // Run38 loot freeze before kas drain
      const country = await ministerCountry(db, me, "interior");
      if (!country) throw new Error("Hanya presiden atau Menteri Dalam Negeri yang masih warga negaranya yang menetapkan hari libur.");
      const today = gameDay();
      if (country.holidayUntil > now()) {
        const resumed = await resumeHolidayGrants(db);
        if (resumed > 0) { ctx.invalidateQueries(); return done(`Hari libur ${country.name} dilanjutkan: ${resumed} warga snapshot menerima +20 Happy yang tertunda (tanpa debit kedua).`); }
        throw new Error("Hari libur nasional sedang berlangsung — semua warga snapshot sudah menerima +20 Happy.");
      }
      if (country.treasuryGold < 50) throw new Error(`Hari libur berharga 50 gold dari kas negara — kas hanya ${country.treasuryGold} gold.`);
      const citizens = await db.select().from(schema.citizens).where(eq(schema.citizens.countryId, country.id));
      const holidayUntil = now() + DAY;
      const keys: string[] = [];
      for (const c of citizens) {
        if (c.holidayDay === today) continue;
        const key = `holiday-grant:${country.id}:${holidayUntil}:${today}:${c.id}`;
        keys.push(key);
        await db.insert(schema.payoutLedger).values({
          ledgerKey: key, citizenId: c.id, amount: 20,
          currency: "happy", paidAt: 0, committed: 0, createdAt: now(),
        }).onConflictDoNothing();
      }
      if (keys.length === 0) throw new Error("Semua warga sudah menerima +20 Happy hari ini — deklarasi ulang tidak didebit dan tidak menggandakan grant.");
      const [holRows] = await fundAndCommit(db, [
        db.update(schema.countries).set({ holidayUntil, treasuryGold: sql`${schema.countries.treasuryGold} - 50` })
          .where(and(eq(schema.countries.id, country.id), gte(schema.countries.treasuryGold, 50), lte(schema.countries.holidayUntil, now()))).returning({ id: schema.countries.id }),
      ], keys);
      if ((holRows as { id: number }[]).length === 0) {
        for (const key of keys) await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.committed, 0)));
        throw new Error("Kas negara tidak cukup — tidak ada debit, tidak ada grant.");
      }
      const granted = await resumeHolidayGrants(db);
      await logEvent(db, "country", `${country.name} menetapkan hari libur nasional: warga snapshot +20 Happy (${granted} tergrant).`);
      ctx.invalidateQueries();
      return done(`Hari libur nasional ${country.name}: ${granted} warga +20 Happy (50 gold dari kas negara; sekali per warga per hari, warga yang bergabung sesudah deklarasi tidak ikut).`);
    },
  }),

} satisfies ActionsModule;

// ---------------- PvP table state + engines ----------------
// QiuQiu house rules (Kasino Nusantara): ante → 3 tiles → betting round 1 →
// 4th tile → betting round 2 → showdown, best two pairs mod-10, fixed-limit
// raises (+1 ante), side pots, rake 3% capped at 1× ante (micro pots under
// 5× ante are rake-free), jackpot funded only by opt-in tickets.
// Special hands use the OPERATOR definition (Enam Dewa = four doubles),
// kept deliberately pending the owner's decision; the Pagat folk definition
// (four tiles containing a 6) is never mixed in at the same table.
// Gaple runs two named systems that are never mixed: Rakyat = folk/Pagat
// (dead-tile discard, [0-0] opens, lowest pips wins, pairwise pip-difference
// settlement, [0-0]=25, 5+ doubles re-deal); Turnamen = PORDI 2025 app
// rules (pass when stuck, [6-6] opens, domi points, first team to 7, 15s
// turns). No published Gaple rake exists — the 3% taken here is a design
// choice and is labelled as such in the rules panel.
interface TableSeat {
  citizenId: number;
  name: string;
  // Consecutive turn-clock timeouts (Run 21 AFK sit-out): reset by any
  // manual move; at the threshold reanteTable stands the seat up
  // instead of auto-re-anteing an absent player forever.
  timeouts?: number;
}
interface QqBet {
  total: number; // total contributed this hand, ante included (side pots)
  round: number; // contributed in the current betting round
  folded: boolean;
  acted: boolean;
  allin: boolean;
}
interface QqState {
  stage: "bet1" | "bet2";
  dealerIdx: number;
  turnIdx: number;
  turnEndsAt: number;
  currentBet: number;
  bets: Record<string, QqBet>;
  pairings: Record<string, number>;
  deck: Tile[];
}
interface GapleState {
  teamPoints: [number, number];
  deal: number;
  dead: Record<string, Tile[]>;
  lastDealResult: string | null;
  lastWinnerId: number | null;
  lastPlayerId: number | null;
  leadTile: Tile | null;
  leadDouble: boolean;
  leadNote: string | null;
}
interface TableState {
  game: "qiuqiu" | "gaple";
  variant: "standar" | "rakyat" | "turnamen";
  tier: string;
  hostId: number;
  ante: number;
  clockSec: number;
  stakePerPip: number;
  ticketPrice: number;
  code: string;
  phase: "lobby" | "play";
  seats: TableSeat[];
  pot: number;
  jackpot: number;
  tickets: number[];
  jackpotBuyers?: Record<string, number>; // citizenId -> chips contributed (Run 26)
  history: string[];
  emotes: { citizenId: number; name: string; emote: string; at: number }[];
  lastResult?: string;
  roundNonce?: string; // Run 30 settlement claim identity per round
  pendingNonce?: string; // Run 33 start-round ticket-cut identity (persisted before debit)
  jackpotEpoch?: number; // Run 33 jackpot refund ledger identity
  folkAmountCap?: number; // Run 31 symmetric folk exposure cap per player
  lastDealerId?: number;
  lastHands?: Record<string, Tile[]>;
  lastEvals?: Record<string, string>;
  hands?: Record<string, Tile[]>;
  qq?: QqState;
  gaple?: GapleState;
  board?: { left: number; right: number; played: { citizenId: number; tile: Tile; side: string }[] };
  turn?: number;
  turnEndsAt?: number;
  passes?: number;
}

const QQ_TIERS = {
  pemula: { ante: 10, clock: 30, ticket: 10, label: "Pemula" },
  standar: { ante: 25, clock: 30, ticket: 50, label: "Standar" },
  ekspres: { ante: 10, clock: 15, ticket: 25, label: "Ekspres" },
} as const;
const GAPLE_TIERS = {
  rendah: { stake: 1, ante: 10, label: "Rendah" },
  menengah: { stake: 5, ante: 50, label: "Menengah" },
  tinggi: { stake: 25, ante: 250, label: "Tinggi" },
} as const;

function tableTierLabel(state: TableState): string {
  if (state.game === "qiuqiu") return QQ_TIERS[state.tier as keyof typeof QQ_TIERS]?.label ?? state.tier;
  return GAPLE_TIERS[state.tier as keyof typeof GAPLE_TIERS]?.label ?? state.tier;
}

function newRoomCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += alphabet[randInt(0, alphabet.length - 1)];
  return code;
}

function normalizeTableState(state: TableState): TableState {
  state.variant = state.variant ?? (state.game === "gaple" ? "rakyat" : "standar");
  state.tier = state.tier ?? (state.game === "qiuqiu" ? "pemula" : "rendah");
  state.clockSec = state.clockSec ?? 30;
  state.stakePerPip = state.stakePerPip ?? 0;
  state.ticketPrice = state.ticketPrice ?? 0;
  // A table must always carry a real, joinable room code — never blank and
  // never the placeholder dashes older rows were normalised to. A repaired
  // code is persisted by the caller (getWorld writes it back on sight).
  if (!state.code || !/^[A-Z2-9]{4,8}$/.test(state.code)) state.code = newRoomCode();
  state.jackpot = state.jackpot ?? 0;
  state.tickets = state.tickets ?? [];
  state.jackpotBuyers = state.jackpotBuyers ?? {};
  state.history = state.history ?? [];
  state.emotes = state.emotes ?? [];
  return state;
}

function pushHistory(state: TableState, text: string): void {
  state.history.push(text);
  if (state.history.length > 30) state.history = state.history.slice(-30);
}

async function assertNotSeatedElsewhere(db: Db, citizenId: number, exceptTableId?: number): Promise<void> {
  const all = await db.select().from(schema.casinoTables);
  for (const t of all) {
    if (exceptTableId !== undefined && t.id === exceptTableId) continue;
    const s = JSON.parse(t.stateJson) as TableState;
    if (s.seats.some((seat) => seat.citizenId === citizenId)) {
      throw new Error("Kamu sudah duduk di meja lain — satu akun, satu meja. Berdiri dulu dari meja itu.");
    }
  }
}

// Run 26 B4: an un-won jackpot pool returns to its ticket BUYERS
// proportionally when the table closes/expires — the last leaver no
// longer takes the whole carry-over, and seated non-buyers get none.
async function refundJackpotToBuyers(db: Db, state: TableState, tableId = 0): Promise<void> {
  const pool = state.jackpot;
  if (pool <= 0) return;
  const buyers = Object.entries(state.jackpotBuyers ?? {}).filter(([, amt]) => amt > 0);
  const epoch = state.jackpotEpoch ?? 0;
  state.jackpot = 0;
  state.jackpotBuyers = {};
  if (buyers.length === 0) return;
  const total = buyers.reduce((t, [, amt]) => t + amt, 0);
  const shares = new Map<number, number>();
  let paid = 0;
  for (const [cid, amt] of buyers) { const share = Math.floor((pool * amt) / total); shares.set(Number(cid), share); paid += share; }
  // Run65: remainder by largest fractional part, +1 each,
  // citizenId tie-break — equal buyers pool101 split 34/34/33,
  // never 35/33/33 stacked on the first/top buyer. Σ = pool.
  let rem = pool - paid;
  for (const [cid] of [...buyers].sort((a, b) => ((pool * b[1]) / total % 1) - ((pool * a[1]) / total % 1) || b[1] - a[1] || Number(a[0]) - Number(b[0]))) {
    if (rem <= 0) break;
    shares.set(Number(cid), (shares.get(Number(cid)) ?? 0) + 1);
    rem--;
  }
  // Run 33: per-buyer ledger keys — crash/replay cannot double-pay.
  for (const [cid, share] of shares) if (share > 0) await creditViaLedger(db, `jackpot-refund:${tableId}:${epoch}:${cid}`, cid, share, "chips");
}

// Optimistic claim on a table row: the first writer to match the exact
// stored stateJson wins; a parallel action/poll that read the same state
// is rejected instead of overwriting settlement (double-join, double
// timeout-move, join-vs-start races).
async function claimTable(db: Db, table: { id: number; stateJson: string }): Promise<void> {
  const parsed = JSON.parse(table.stateJson) as Record<string, unknown>;
  parsed._claim = randInt(1, 2147483647);
  const claimed = await db
    .update(schema.casinoTables)
    // Run 26 B2: claiming does NOT stamp updatedAt — a failed lobby
    // action must not extend the 10-minute lobby TTL. Only a
    // successful persist (persistTable / handler write) refreshes it.
    .set({ stateJson: JSON.stringify(parsed) })
    .where(and(eq(schema.casinoTables.id, table.id), eq(schema.casinoTables.stateJson, table.stateJson)))
    .returning({ id: schema.casinoTables.id });
  if (claimed.length === 0) throw new Error("Meja baru saja berubah oleh aksi lain — coba lagi sesaat.");
}

async function persistTable(db: Db, state: TableState, tableId: number): Promise<void> {
  if (state.seats.length === 0) {
    await db.delete(schema.casinoTables).where(eq(schema.casinoTables.id, tableId));
  } else {
    await db.update(schema.casinoTables).set({ stateJson: JSON.stringify(state), updatedAt: now() }).where(eq(schema.casinoTables.id, tableId));
  }
}

// Re-ante everyone who stays seated; players who cannot afford the ante
// stand up. Returns false when the table emptied out (row gets deleted by
// persistTable via seats.length === 0).
async function reanteTable(db: Db, state: TableState, tableId = 0): Promise<void> {
  state.pot = 0;
  const kept: TableSeat[] = [];
  for (const seat of state.seats) {
    // Run 32 (report 10): an existing reante marker means the ante
    // was already debited — keep the seat + pot share BEFORE any
    // eligibility check, or a now-ineligible seat loses its ante.
    const existingReante0 = await db.select().from(schema.payoutLedger)
      .where(eq(schema.payoutLedger.ledgerKey, settleKey(state, tableId, "reante", seat.citizenId)));
    if (existingReante0.length > 0) {
      // Run 33: marker exists but eligibility is RE-CHECKED — AFK /
      // self-excluded / loss-capped seats get the ante refunded via
      // ledger and stand up instead of being kept seated.
      const settled0 = await loadCitizen(db, seat.citizenId);
      const c0 = settled0?.row;
      const afkLimit0 = state.game === "qiuqiu" ? 4 : 3;
      const ineligible = !c0 || (seat.timeouts ?? 0) >= afkLimit0 || c0.selfExclUntil > now() || c0.lossToday + state.ante > DAILY_LOSS_CAP;
      if (ineligible) {
        await creditViaLedger(db, settleKey(state, tableId, "reante-refund", seat.citizenId), seat.citizenId, state.ante, "chips");
        pushHistory(state, `${seat.name} tidak lagi memenuhi syarat — ante ulang ${state.ante} dikembalikan dan ia berdiri.`);
        continue;
      }
      state.pot += state.ante; kept.push(seat); continue;
    }
    const settledSeat = await loadCitizen(db, seat.citizenId);
    const c = settledSeat?.row;
    const afkLimit = state.game === "qiuqiu" ? 4 : 3;
    const reason = !c
      ? "tidak ditemukan"
      : (seat.timeouts ?? 0) >= afkLimit
        ? `tidak aktif (${seat.timeouts}× kehabisan waktu berturut-turut) — didudukkan keluar, tidak di-ante ulang`
      : c.chips < state.ante
        ? `tidak mampu ante ${state.ante}`
        : c.ticketsLeft <= 0
          ? "kehabisan Tiket Kasino hari ini"
          : c.selfExclUntil > now()
            ? "dalam pengecualian diri"
            : c.lossToday + state.ante > DAILY_LOSS_CAP
              ? "mencapai batas rugi harian"
              : null;
    if (c && reason === null) {
      // Run 31 (report 10 F1): re-ante claim-marked per roundNonce —
      // crash after debit before table persist re-settles without
      // debiting the ante a second time.
      const reanteKey = settleKey(state, tableId, "reante", seat.citizenId);
      const [existingReante] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, reanteKey));
      if (existingReante) { state.pot += state.ante; kept.push(seat); continue; }
      const reanteBatch = await db.batch([
        db.update(schema.citizens)
          .set({ chips: sql`${schema.citizens.chips} - ${state.ante}` })
          .where(and(eq(schema.citizens.id, c.id), gte(schema.citizens.chips, state.ante)))
          .returning({ id: schema.citizens.id }),
        db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
          SELECT ${reanteKey}, ${seat.citizenId}, ${state.ante}, 'chips', ${now()}, 1, ${now()} WHERE changes() > 0
          ON CONFLICT DO NOTHING`),
      ] as never) as unknown[];
      if ((reanteBatch[0] as unknown[]).length > 0) {
        state.pot += state.ante;
        kept.push(seat);
        continue;
      }
      pushHistory(state, `${seat.name} tidak mampu ante ${state.ante} — berdiri dari meja.`);
    } else if (c) {
      pushHistory(state, `${seat.name} ${reason} — berdiri dari meja.`);
    }
  }
  state.seats = kept;
  if (kept.length > 0 && !kept.some((s) => s.citizenId === state.hostId)) state.hostId = kept[0]!.citizenId;
}

// PvP settlement credit. `wagered` is what the citizen put at risk for
// this payout (contribution + jackpot ticket, ante + folk top-up): the
// Kasino leaderboard counts NET profit only (gross-pot crediting let two
// colluding accounts farm it rake-free), and a net loss counts toward the
// 2.000-chip daily loss cap exactly like PvC losses. Atomic increments —
// a concurrent wallet action can never be overwritten by settlement.
// Run 24 GLOBAL casinoWon cap: at most 300 net chip/day credited across
// ALL opponents + jackpot + PvC (ledger row opponent_id=0). Rotation
// across N alts and jackpot closure cannot exceed it. Chips settle
// regardless; only ranking credit stops.
// Run 33 PvC atomic settle: result computed BEFORE any debit; one
// batch [conditional citizen settle, optional hand delete gated,
// global-cap ledger gated]. Crash/replay can neither burn chips/
// tickets nor double-debit — the batch either landed or it did not.
async function pvcSettleBatch(db: Db, citizenId: number, opts: { debitNow: number; payout: number; wageredTotal: number; ticketCut: boolean; deleteHand?: boolean }): Promise<boolean> {
  const net = opts.payout - opts.wageredTotal;
  const day = Math.floor(now() / DAY);
  const [capRow] = await db.select().from(schema.casinoPairDaily).where(and(eq(schema.casinoPairDaily.citizenId, citizenId), eq(schema.casinoPairDaily.opponentId, 0), eq(schema.casinoPairDaily.day, day)));
  const allowed = Math.max(0, Math.min(Math.max(0, net), 300 - (capRow?.netCredited ?? 0)));
  const stmts: unknown[] = [
    db.update(schema.citizens).set({
      chips: sql`${schema.citizens.chips} - ${opts.debitNow} + ${opts.payout}`,
      ticketsLeft: opts.ticketCut ? sql`${schema.citizens.ticketsLeft} - 1` : sql`${schema.citizens.ticketsLeft}`,
      casinoWon: sql`${schema.citizens.casinoWon} + ${allowed}`,
      lossToday: sql`${schema.citizens.lossToday} + ${Math.max(0, -net)}`,
    }).where(and(eq(schema.citizens.id, citizenId), gte(schema.citizens.chips, opts.debitNow),
      opts.ticketCut ? gte(schema.citizens.ticketsLeft, 1) : sql`1=1`,
      sql`${schema.citizens.lossToday} + ${opts.wageredTotal} <= ${DAILY_LOSS_CAP}`)).returning({ id: schema.citizens.id }),
  ];
  if (opts.deleteHand) stmts.push(db.delete(schema.casinoHands).where(and(eq(schema.casinoHands.citizenId, citizenId), sql`changes() > 0`)).returning({ citizenId: schema.casinoHands.citizenId }));
  if (allowed > 0) stmts.push(db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins)
    SELECT ${citizenId}, 0, ${day}, ${allowed}, 0 WHERE changes() > 0
    ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET net_credited = min(300, net_credited + ${allowed})
    WHERE changes() > 0`));
  const results = await db.batch(stmts as never) as unknown[];
  const landed = (results[0] as unknown[]).length > 0;
  if (landed) await faultPoint(db, "pvc.afterSettleBatch");
  return landed;
}
function settleKey(state: TableState, tableId: number, kind: string, citizenId: number): string {
  return `table:${tableId}:${state.roundNonce ?? "legacy"}:${kind}:${citizenId}`;
}
// Run 32 P0 (report 10 F1): outcome fingerprint claimed BEFORE the
// first credit. Crash after credit + a legal replay that reaches a
// DIFFERENT outcome (other winner) used to pay both winners from one
// pot. Same fingerprint = idempotent re-settle; different = skip all
// credits and finish the hand.
async function claimOutcome(db: Db, key: string, credits: [number, number][]): Promise<boolean> {
  // Run 33: store the FULL aggregated outcome list as per-credit
  // ledger rows, not only an FNV hash.
  const aggregated = new Map<number, number>();
  for (const [cid, amt] of credits) if (amt > 0) aggregated.set(cid, (aggregated.get(cid) ?? 0) + amt);
  const fpText = [...aggregated.entries()].sort((a, b) => a[0] - b[0]).map(([cid, amt]) => `${cid}:${amt}`).join(",");
  let hash = 2166136261;
  for (let i = 0; i < fpText.length; i++) { hash ^= fpText.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  const fingerprint = hash >>> 0;
  // Run38 sandbox mismatch forcer (probeFaultAt pvp.forceOutcomeMismatch,
  // sandbox-gated at arm time): pre-record a bogus fingerprint for this
  // outcome key so the mismatch refund path executes for real.
  {
    const [forcer] = await db.select().from(schema.faultPoints).where(eq(schema.faultPoints.point, "pvp.forceOutcomeMismatch"));
    if (forcer && forcer.armed === 1) {
      await db.update(schema.faultPoints).set({ armed: 0 }).where(eq(schema.faultPoints.point, "pvp.forceOutcomeMismatch"));
      await db.insert(schema.payoutLedger).values({
        ledgerKey: key, citizenId: credits[0]?.[0] ?? 0, amount: (fingerprint + 1) >>> 0,
        currency: "chips", paidAt: now(), committed: 1, createdAt: now(),
      }).onConflictDoNothing();
    }
  }
  // Run 34 F6: verify an existing claim BEFORE inserting credit rows
  // (a differing replay must not pollute the ledger), and query by
  // key prefix instead of scanning the whole payout ledger.
  const [existing] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
  if (!existing) {
    const stmts: unknown[] = [db.insert(schema.payoutLedger).values({
      ledgerKey: key, citizenId: credits[0]?.[0] ?? 0, amount: fingerprint,
      currency: "chips", paidAt: now(), committed: 1, createdAt: now(),
    }).onConflictDoNothing()];
    for (const [cid, amt] of aggregated) {
      stmts.push(db.insert(schema.payoutLedger).values({
        ledgerKey: `${key}:credit:${cid}`, citizenId: cid, amount: amt,
        currency: "chips", paidAt: now(), committed: 1, createdAt: now(),
      }).onConflictDoNothing());
    }
    await db.batch(stmts as never);
  }
  const [row] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
  if (row?.amount !== fingerprint) return false;
  // Run35 B4: substr equality, not LIKE — _/% in a key can never
  // wildcard-match another outcome's credit rows.
  const storedCredits = await db.select().from(schema.payoutLedger)
    .where(sql`substr(${schema.payoutLedger.ledgerKey}, 1, ${key.length + 8}) = ${`${key}:credit:`}`);
  if (storedCredits.length !== aggregated.size) return false;
  for (const [cid, amt] of aggregated) {
    const creditRow = storedCredits.find((r) => r.ledgerKey === `${key}:credit:${cid}`);
    if (!creditRow || creditRow.amount !== amt || creditRow.citizenId !== cid) return false;
  }
  return true;
}
// Run 33 mismatch: never finish/reante as if paid. Refund every
// contribution (incl. folk top-up via wagered) + jackpot buyers via
// ledger, clear the table, audit-log. No silent burn, no reante.
async function finishOutcomeMismatch(db: Db, state: TableState, tableId: number, refunds: [number, number][]): Promise<string> {
  for (const [cid, amt] of refunds) if (amt > 0) await creditViaLedger(db, `table:${tableId}:${state.roundNonce ?? "legacy"}:mismatch-refund:${cid}`, cid, amt, "chips");
  if (state.jackpot > 0) await refundJackpotToBuyers(db, state, tableId);
  const text = `Penyelesaian meja ${state.code} tidak cocok dengan catatan hasil ronde ini — tidak ada pemenang dibayar dari pot yang sama dua kali; semua kontribusi dikembalikan lewat ledger dan meja dibersihkan tanpa ante ulang.`;
  state.lastResult = text;
  pushHistory(state, text);
  await logEvent(db, "casino", text);
  state.seats = []; state.pot = 0; state.tickets = []; state.phase = "lobby";
  state.qq = undefined; state.hands = undefined; state.board = undefined; state.gaple = undefined;
  return text;
}
async function creditChips(db: Db, citizenId: number, amount: number, wagered = 0, opponents: number[] = [], claimKey?: string): Promise<void> {
  // Run 30 (report 10 F1): settlement claim per roundNonce — chips
  // credit through the payout ledger under a unique key, so a crash
  // after credit but before table persist re-settles as a no-op
  // instead of double-paying. Accounting below runs only on the
  // first (actually-paid) credit.
  if (claimKey) {
    const paidNow = await creditViaLedger(db, claimKey, citizenId, amount, "chips");
    await faultPoint(db, "pvp.afterSettleBeforePersist");
    // Run 31: accounting has its own claim — crash after credit but
    // before accounting re-settles into accounting exactly once
    // instead of early-returning and losing casinoWon/lossToday.
    // Run 33: marker born UNPAID; stamped in the accounting batch.
    await db.insert(schema.payoutLedger)
      .values({ ledgerKey: `${claimKey}:acct`, citizenId, amount: 0, currency: "chips", paidAt: 0, committed: 1, createdAt: now() })
      .onConflictDoNothing();
    const [acctRow] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `${claimKey}:acct`));
    if (!acctRow || acctRow.paidAt > 0) return;
    void paidNow;
  }
  await loadCitizen(db, citizenId); // settle casino day first (stale-day loss/ticket guard)
  const net = amount - wagered;
  // Run 23 per-pair daily cap: net casinoWon credited from the same
  // opponent(s) counts at most 100 chip/day/pair toward the Kasino
  // leaderboard (casino_pair_daily ledger). The chips themselves and
  // the loss cap settle exactly as before — only the ranking credit
  // stops, so fold-dumping between two accounts cannot farm it.
  // No opponents = house-pool money (jackpot): uncapped, as before.
  // Run34 F4: compute allowed amounts from snapshot, but apply pair/
  // global increments INSIDE the acct-stamp batch gated on the
  // unpaid marker — crash/replay cannot double-consume caps.
  let wonCredit = Math.max(0, net);
  const pairIncrements: [number, number][] = [];
  const day = Math.floor(now() / DAY);
  if (net > 0 && opponents.length > 0) {
    const share = Math.floor(net / opponents.length);
    let remainder = net - share * opponents.length;
    wonCredit = 0;
    for (const opp of opponents) {
      const part = share + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder--;
      if (part <= 0) continue;
      const [row] = await db.select().from(schema.casinoPairDaily).where(and(eq(schema.casinoPairDaily.citizenId, citizenId), eq(schema.casinoPairDaily.opponentId, opp), eq(schema.casinoPairDaily.day, day)));
      const allowed = Math.max(0, Math.min(part, 100 - (row?.netCredited ?? 0)));
      if (allowed > 0) pairIncrements.push([opp, allowed]);
      wonCredit += allowed;
    }
  }
  const [globalRow] = await db.select().from(schema.casinoPairDaily).where(and(eq(schema.casinoPairDaily.citizenId, citizenId), eq(schema.casinoPairDaily.opponentId, 0), eq(schema.casinoPairDaily.day, day)));
  wonCredit = Math.max(0, Math.min(wonCredit, 300 - (globalRow?.netCredited ?? 0)));
  if (claimKey) {
    const acctKey = `${claimKey}:acct`;
    const stmts: unknown[] = [
      db.update(schema.citizens).set({
        casinoWon: sql`${schema.citizens.casinoWon} + ${wonCredit}`,
        lossToday: sql`${schema.citizens.lossToday} + ${Math.max(0, -net)}`,
      }).where(and(eq(schema.citizens.id, citizenId),
        sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${acctKey} AND paid_at = 0)`)),
    ];
    for (const [opp, allowed] of pairIncrements) {
      stmts.push(db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins)
        SELECT ${citizenId}, ${opp}, ${day}, ${allowed}, 0 WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${acctKey} AND paid_at = 0)
        ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET net_credited = min(100, net_credited + ${allowed})
        WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${acctKey} AND paid_at = 0)`));
    }
    if (wonCredit > 0) stmts.push(db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins)
      SELECT ${citizenId}, 0, ${day}, ${wonCredit}, 0 WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${acctKey} AND paid_at = 0)
      ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET net_credited = min(300, net_credited + ${wonCredit})
      WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${acctKey} AND paid_at = 0)`));
    stmts.push(db.update(schema.payoutLedger).set({ paidAt: now() })
      .where(and(eq(schema.payoutLedger.ledgerKey, acctKey), eq(schema.payoutLedger.paidAt, 0))));
    await db.batch(stmts as never);
  } else {
    for (const [opp, allowed] of pairIncrements) {
      await db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins) VALUES (${citizenId}, ${opp}, ${day}, ${allowed}, 0)
        ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET net_credited = min(100, net_credited + ${allowed})`);
    }
    if (wonCredit > 0) await db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins) VALUES (${citizenId}, 0, ${day}, ${wonCredit}, 0)
      ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET net_credited = min(300, net_credited + ${wonCredit})`);
    await db.update(schema.citizens).set({
      chips: sql`${schema.citizens.chips} + ${amount}`,
      casinoWon: sql`${schema.citizens.casinoWon} + ${wonCredit}`,
      lossToday: sql`${schema.citizens.lossToday} + ${Math.max(0, -net)}`,
    }).where(eq(schema.citizens.id, citizenId));
  }
}
// Run 23: PvP achievement credit per pair — at most 3 counted wins/day
// against the same opponent(s); bestPayout only counts while a pair cap
// is still open. Chips/pot settlement is untouched.
async function openOpponents(db: Db, citizenId: number, opponents: number[]): Promise<number[]> {
  const day = Math.floor(now() / DAY);
  const open: number[] = [];
  for (const opp of opponents) {
    const [row] = await db.select().from(schema.casinoPairDaily).where(and(eq(schema.casinoPairDaily.citizenId, citizenId), eq(schema.casinoPairDaily.opponentId, opp), eq(schema.casinoPairDaily.day, day)));
    if (!row || (row.wins < 3 && row.netCredited < 100)) open.push(opp);
  }
  return open;
}
async function creditPvpWin(db: Db, citizenId: number, opponents: number[], payout: number, claimKey?: string): Promise<void> {
  // Run 26 N4 dilution: one fresh alt in a capped pot no longer opens
  // full credit — only uncapped opponents count, and bestPayout is
  // scaled by the uncapped share of the pot's opponents.
  // Run34 F4: marker first — an unpaid marker from a crashed settle
  // still completes even if caps have since closed; increments and
  // stamp land in one batch gated on the unpaid marker.
  let markerExisted = false;
  if (claimKey) {
    const [pre] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `${claimKey}:win`));
    markerExisted = !!pre;
    await db.insert(schema.payoutLedger)
      .values({ ledgerKey: `${claimKey}:win`, citizenId, amount: 0, currency: "chips", paidAt: 0, committed: 1, createdAt: now() })
      .onConflictDoNothing();
    const [winRow] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, `${claimKey}:win`));
    if (!winRow || winRow.paidAt > 0) return;
  }
  const open = opponents.length === 0 ? [] : markerExisted ? opponents : await openOpponents(db, citizenId, opponents);
  if (opponents.length > 0 && open.length === 0) {
    if (claimKey) await db.update(schema.payoutLedger).set({ paidAt: now() }).where(and(eq(schema.payoutLedger.ledgerKey, `${claimKey}:win`), eq(schema.payoutLedger.paidAt, 0)));
    return;
  }
  const day = Math.floor(now() / DAY);
  const scaled = opponents.length === 0 ? payout : Math.floor((payout * open.length) / opponents.length);
  if (claimKey) {
    const winKey = `${claimKey}:win`;
    const stmts: unknown[] = open.map((opp) => db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins)
      SELECT ${citizenId}, ${opp}, ${day}, 0, 1 WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${winKey} AND paid_at = 0)
      ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET wins = wins + 1
      WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${winKey} AND paid_at = 0)`));
    stmts.push(db.update(schema.payoutLedger).set({ paidAt: now() })
      .where(and(eq(schema.payoutLedger.ledgerKey, winKey), eq(schema.payoutLedger.paidAt, 0))));
    await db.batch(stmts as never);
  } else {
    for (const opp of open) {
      await db.run(sql`INSERT INTO casino_pair_daily (citizen_id, opponent_id, day, net_credited, wins) VALUES (${citizenId}, ${opp}, ${day}, 0, 1)
        ON CONFLICT(citizen_id, opponent_id, day) DO UPDATE SET wins = wins + 1`);
    }
  }
  await bumpAchievement(db, citizenId, { pvpWins: 1, bestPayout: scaled });
}
async function creditBestPayout(db: Db, citizenId: number, opponents: number[], payout: number): Promise<void> {
  if (payout <= 0) return;
  const open = opponents.length === 0 ? [] : await openOpponents(db, citizenId, opponents);
  if (opponents.length > 0 && open.length === 0) return;
  const scaled = opponents.length === 0 ? payout : Math.floor((payout * open.length) / opponents.length);
  if (scaled > 0) await bumpAchievement(db, citizenId, { bestPayout: scaled });
}
// A PvP loser who receives nothing still records the loss toward the cap.
async function recordPvpLoss(db: Db, citizenId: number, amount: number, claimKey?: string): Promise<void> {
  if (amount <= 0) return;
  await loadCitizen(db, citizenId);
  if (claimKey) {
    // Run 31: loss increment + marker one batch (marker only when
    // the increment landed; re-settle sees marker and skips).
    const [existingLoss] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, claimKey));
    if (existingLoss) return;
    await db.batch([
      db.update(schema.citizens)
        .set({ lossToday: sql`${schema.citizens.lossToday} + ${amount}` })
        .where(and(eq(schema.citizens.id, citizenId),
          sql`NOT EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${claimKey})`)),
      db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
        SELECT ${claimKey}, ${citizenId}, 0, 'chips', ${now()}, 1, ${now()} WHERE changes() > 0
        ON CONFLICT DO NOTHING`),
    ] as never);
    return;
  }
  await db
    .update(schema.citizens)
    .set({ lossToday: sql`${schema.citizens.lossToday} + ${amount}` })
    .where(eq(schema.citizens.id, citizenId));
}

// ---------------- QiuQiu engine ----------------
function qqRake(state: TableState, pot: number): number {
  if (pot < 5 * state.ante) return 0; // micro pots rake-free
  return Math.min(Math.floor(pot * 0.03), state.ante); // 3%, capped at 1× ante
}

async function qqFinishHand(db: Db, state: TableState, tableId: number): Promise<void> {
  state.qq = undefined;
  state.hands = undefined;
  state.tickets = [];
  state.phase = "lobby";
  await reanteTable(db, state, tableId);
  void tableId;
}

async function qqSettleFoldWin(db: Db, state: TableState, tableId: number): Promise<string> {
  const qq = state.qq!;
  const winner = state.seats.find((s) => !qq.bets[String(s.citizenId)]?.folded);
  if (!winner) return "Ronde bubar.";
  const rake = qqRake(state, state.pot);
  const outcomeOk = await claimOutcome(db, `table:${tableId}:${state.roundNonce ?? "legacy"}:outcome`, [[winner.citizenId, state.pot - rake]]);
  if (outcomeOk) {
    for (const seat of state.seats) {
      const wagered = (qq.bets[String(seat.citizenId)]?.total ?? 0) + (state.tickets.includes(seat.citizenId) ? state.ticketPrice : 0);
      if (seat.citizenId === winner.citizenId) await creditChips(db, seat.citizenId, state.pot - rake, wagered, state.seats.filter((x) => x.citizenId !== winner.citizenId).map((x) => x.citizenId), settleKey(state, tableId, "fold", seat.citizenId));
      else await recordPvpLoss(db, seat.citizenId, wagered, settleKey(state, tableId, "fold-loss", seat.citizenId));
    }
    await creditPvpWin(db, winner.citizenId, state.seats.filter((x) => x.citizenId !== winner.citizenId).map((x) => x.citizenId), Math.max(0, state.pot - rake - ((qq.bets[String(winner.citizenId)]?.total ?? 0) + (state.tickets.includes(winner.citizenId) ? state.ticketPrice : 0))), settleKey(state, tableId, "fold", winner.citizenId));
  }
  if (!outcomeOk) return finishOutcomeMismatch(db, state, tableId, state.seats.map((seat) => [seat.citizenId, qq.bets[String(seat.citizenId)]?.total ?? 0] as [number, number]) /* Run34 F1: ticket refunded once via jackpot pool, not here */);
  state.lastResult = `${winner.name} memenangkan pot ${state.pot} chip tanpa showdown — semua lawan lipat. Rake 3% (${rake}${state.pot < 5 * state.ante ? ", pot mikro bebas rake" : ", cap 1× ante"}). Kartu pemenang tidak dibuka.`;
  state.lastHands = undefined;
  state.lastEvals = undefined;
  pushHistory(state, state.lastResult);
  await logEvent(db, "casino", `Meja QiuQiu ${state.code}: ${state.lastResult ?? "ronde selesai"}`);
  await qqFinishHand(db, state, tableId);
  return state.lastResult;
}

async function qqShowdown(db: Db, state: TableState, tableId: number): Promise<string> {
  const qq = state.qq!;
  const hands = state.hands!;
  const evals = new Map<number, ReturnType<typeof qiuEvaluate>>();
  for (const seat of state.seats) {
    const bet = qq.bets[String(seat.citizenId)];
    if (bet && !bet.folded) evals.set(seat.citizenId, qiuEvaluate(hands[String(seat.citizenId)]!, qq.pairings[String(seat.citizenId)]));
  }
  // Side pots: slice the pot by contribution levels; each slice goes to the
  // best hand among players who covered that level and did not fold.
  const totals = state.seats.map((s) => qq.bets[String(s.citizenId)]?.total ?? 0);
  const levels = [...new Set(totals.filter((t) => t > 0))].sort((a, b) => a - b);
  const payouts = new Map<number, number>();
  let prev = 0;
  for (const level of levels) {
    const contributors = totals.filter((t) => t >= level).length;
    const slice = (level - prev) * contributors;
    prev = level;
    if (slice <= 0) continue;
    const eligible = state.seats.filter((s) => {
      const b = qq.bets[String(s.citizenId)];
      return b && !b.folded && b.total >= level;
    });
    if (eligible.length === 0) {
      // Uncalled slice (highest contributor folded): refund it to the
      // contributors at this level instead of burning the chips.
      const refundTo = state.seats.filter((s2) => (qq.bets[String(s2.citizenId)]?.total ?? 0) >= level);
      const share = Math.floor(slice / refundTo.length);
      let rem = slice - share * refundTo.length;
      for (const r of refundTo) {
        payouts.set(r.citizenId, (payouts.get(r.citizenId) ?? 0) + share + (rem > 0 ? 1 : 0));
        if (rem > 0) rem--;
      }
      continue;
    }
    let best = evals.get(eligible[0]!.citizenId)!;
    for (const s of eligible) {
      const e = evals.get(s.citizenId)!;
      if (qiuCompare(e, best) > 0) best = e;
    }
    const winners = eligible.filter((s) => qiuCompare(evals.get(s.citizenId)!, best) === 0);
    const share = Math.floor(slice / winners.length);
    let remainder = slice - share * winners.length;
    for (const w of winners) {
      payouts.set(w.citizenId, (payouts.get(w.citizenId) ?? 0) + share + (remainder > 0 ? 1 : 0));
      if (remainder > 0) remainder--;
    }
  }
  const rake = qqRake(state, state.pot);
  const grossTotal = [...payouts.values()].reduce((a, b) => a + b, 0);
  if (rake > 0 && grossTotal > 0) {
    let deducted = 0;
    const entries = [...payouts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [cid, gross] of entries) {
      const d = Math.min(gross, Math.floor((rake * gross) / grossTotal));
      payouts.set(cid, gross - d);
      deducted += d;
    }
    if (deducted < rake && entries.length > 0) {
      const cid = entries[0]![0];
      payouts.set(cid, Math.max(0, (payouts.get(cid) ?? 0) - (rake - deducted)));
    }
  }
  // Jackpot winners computed before credits so the outcome
  // fingerprint covers jackpot shares too.
  let jackpotNote = "";
  const jackpotWinners = state.seats.filter((s) => {
    const e = evals.get(s.citizenId);
    return e && e.tier >= 30 && state.tickets.includes(s.citizenId) && (payouts.get(s.citizenId) ?? 0) > 0;
  });
  const jackpotShare = jackpotWinners.length > 0 && state.jackpot > 0 ? Math.floor(state.jackpot / jackpotWinners.length) : 0;
  const outcomeOk = await claimOutcome(db, `table:${tableId}:${state.roundNonce ?? "legacy"}:outcome`, [
    ...[...payouts.entries()].filter(([, amt]) => amt > 0),
    ...jackpotWinners.map((w) => [w.citizenId, jackpotShare] as [number, number]),
  ]);
  if (outcomeOk) {
  for (const seat of state.seats) {
    const wagered = (qq.bets[String(seat.citizenId)]?.total ?? 0) + (state.tickets.includes(seat.citizenId) ? state.ticketPrice : 0);
    const amount = payouts.get(seat.citizenId) ?? 0;
    if (amount > 0) await creditChips(db, seat.citizenId, amount, wagered, state.seats.filter((x) => x.citizenId !== seat.citizenId && (qq.bets[String(x.citizenId)]?.total ?? 0) > 0).map((x) => x.citizenId), settleKey(state, tableId, "show", seat.citizenId));
    else await recordPvpLoss(db, seat.citizenId, wagered, settleKey(state, tableId, "show-loss", seat.citizenId));
  }
  for (const [cid, amount] of payouts) {
    const contributed = qq.bets[String(cid)]?.total ?? 0;
    const opps = state.seats.filter((x) => x.citizenId !== cid && (qq.bets[String(x.citizenId)]?.total ?? 0) > 0).map((x) => x.citizenId);
    if (amount > contributed) await creditPvpWin(db, cid, opps, amount - contributed, settleKey(state, tableId, "show", cid));
    else await creditBestPayout(db, cid, opps, Math.max(0, amount - contributed));
  }
  }
  if (!outcomeOk) return finishOutcomeMismatch(db, state, tableId, state.seats.map((seat) => [seat.citizenId, qq.bets[String(seat.citizenId)]?.total ?? 0] as [number, number]) /* Run34 F1: ticket refunded once via jackpot pool, not here */);
  if (outcomeOk && jackpotWinners.length > 0 && state.jackpot > 0) {
    const share = Math.floor(state.jackpot / jackpotWinners.length);
    for (const w of jackpotWinners) {
      await creditChips(db, w.citizenId, share, 0, [], settleKey(state, tableId, "jackpot", w.citizenId));
      await bumpAchievement(db, w.citizenId, { bestPayout: Math.min(300, Math.max(0, share - state.ticketPrice)) });
    }
    state.jackpot -= share * jackpotWinners.length;
    if (state.jackpot <= 0) state.jackpotBuyers = {};
    jackpotNote = ` Jackpot ${share * jackpotWinners.length} chip jatuh ke ${jackpotWinners.map((w) => w.name).join(" & ")} (tangan spesial + tiket).`;
  }
  const winnerEntries = [...payouts.entries()].sort((a, b) => b[1] - a[1]);
  const topNames = winnerEntries.map(([cid]) => state.seats.find((s) => s.citizenId === cid)?.name ?? "?");
  const topEval = winnerEntries.length > 0 ? evals.get(winnerEntries[0]![0]) : null;
  state.lastResult = `${topNames.join(" & ")} memenangkan showdown${topEval ? ` dengan ${topEval.name}` : ""} — pot ${state.pot} chip, rake 3% (${rake}).${jackpotNote}`;
  state.lastHands = hands;
  state.lastEvals = Object.fromEntries(
    state.seats.map((s) => {
      const bet = qq.bets[String(s.citizenId)];
      const e = evals.get(s.citizenId);
      return [String(s.citizenId), bet?.folded ? "Lipat" : e ? e.name : "—"];
    }),
  );
  pushHistory(state, state.lastResult);
  await logEvent(db, "casino", `Meja QiuQiu ${state.code}: ${state.lastResult ?? "ronde selesai"}`);
  await qqFinishHand(db, state, tableId);
  return state.lastResult;
}

// After any betting action: fold-win check, stage advance, or next turn.
// Returns a message when the hand/stage ended, "" when play continues.
async function qqAfterAction(db: Db, state: TableState, tableId: number, anchorEndsAt?: number): Promise<string> {
  // Run70: timeout cascade — the next turn clock anchors to the
  // EXPIRED deadline + one clock, not to detection time, so a table
  // where everyone is AFK settles in one poll instead of needing
  // one poll per turn (measured: 1 auto-move/poll, fresh 30s each).
  const nextEndsAt = anchorEndsAt !== undefined ? anchorEndsAt + state.clockSec * 1000 : now() + state.clockSec * 1000;
  const qq = state.qq!;
  const active = state.seats.filter((s) => !qq.bets[String(s.citizenId)]?.folded);
  if (active.length === 1) return qqSettleFoldWin(db, state, tableId);
  const pending = active.filter((s) => {
    const b = qq.bets[String(s.citizenId)]!;
    return !b.acted;
  });
  if (pending.length === 0) {
    if (qq.stage === "bet1") {
      for (const s of active) state.hands![String(s.citizenId)]!.push(qq.deck.pop()!);
      qq.stage = "bet2";
      qq.currentBet = 0;
      for (const s of active) {
        const b = qq.bets[String(s.citizenId)]!;
        b.round = 0;
        b.acted = b.allin;
      }
      // First to act in round 2: first active non-all-in player left
      // of the dealer (Run75: an all-in seat left of the dealer held
      // the turn until its clock expired — it has no move to make).
      // If everyone left is all-in, go straight to showdown.
      let bet2Turn = -1;
      for (let i = 1; i <= state.seats.length; i++) {
        const idx = (qq.dealerIdx + i) % state.seats.length;
        const b = qq.bets[String(state.seats[idx]!.citizenId)];
        if (b && !b.folded && !b.allin) { bet2Turn = idx; break; }
      }
      if (bet2Turn < 0) return qqShowdown(db, state, tableId);
      qq.turnIdx = bet2Turn;
      qq.turnEndsAt = nextEndsAt;
      pushHistory(state, "Kartu ke-4 dibagikan — putaran taruhan 2. Pilih pasanganmu sebelum showdown.");
      return "Putaran 1 selesai — kartu ke-4 dibagikan. Putaran taruhan 2 dimulai; setelah ini showdown.";
    }
    return qqShowdown(db, state, tableId);
  }
  for (let i = 1; i <= state.seats.length; i++) {
    const idx = (qq.turnIdx + i) % state.seats.length;
    const b = qq.bets[String(state.seats[idx]!.citizenId)];
    if (b && !b.folded && !b.acted) {
      qq.turnIdx = idx;
      break;
    }
  }
  qq.turnEndsAt = nextEndsAt;
  return "";
}

// ---------------- Gaple engine ----------------
function gapleIsStuck(state: TableState, hand: Tile[]): boolean {
  const board = state.board;
  if (!board || board.played.length === 0) return false;
  return !hand.some((t) => t[0] === board.left || t[1] === board.left || t[0] === board.right || t[1] === board.right);
}

// Deals a fresh Gaple hand (either system). openerId null → the system's
// opening rule decides (Rakyat: [0-0] holder; Turnamen deal 1: [6-6]
// holder). Re-deals when anyone holds 5+ doubles (both systems).
function dealGapleHand(state: TableState, openerId: number | null): void {
  const g = state.gaple!;
  let hands: Record<string, Tile[]> = {};
  for (let attempt = 0; attempt < 12; attempt++) {
    const deck = shuffle(dominoSet());
    hands = {};
    for (const seat of state.seats) hands[String(seat.citizenId)] = Array.from({ length: 7 }, () => deck.pop()!);
    if (!state.seats.some((s) => countDoubles(hands[String(s.citizenId)]!) >= 5)) break;
    if (attempt === 11) break;
    pushHistory(state, "Bagi ulang: ada pemain memegang 5+ balak.");
  }
  state.hands = hands;
  state.board = { left: -1, right: -1, played: [] };
  state.passes = 0;
  g.dead = {};
  g.lastPlayerId = null;
  g.leadTile = null;
  g.leadDouble = false;
  let openerIdx = 0;
  if (openerId !== null) {
    openerIdx = Math.max(0, state.seats.findIndex((s) => s.citizenId === openerId));
    g.leadNote = `${state.seats[openerIdx]!.name} membuka babak ini.`;
  } else if (state.variant === "turnamen" && g.deal === 1) {
    openerIdx = Math.max(0, state.seats.findIndex((s) => hands[String(s.citizenId)]!.some((t) => t[0] === 6 && t[1] === 6)));
    g.leadTile = [6, 6];
    g.leadNote = `Pemegang [6|6] membuka babak pertama dengan balak 6.`;
  } else if (state.variant === "rakyat") {
    if (g.lastWinnerId) {
      const wIdx = state.seats.findIndex((s) => s.citizenId === g.lastWinnerId);
      if (wIdx >= 0 && hands[String(g.lastWinnerId)]!.some((t) => t[0] === t[1])) {
        openerIdx = wIdx;
        g.leadDouble = true;
        g.leadNote = `${state.seats[wIdx]!.name} (pemenang lalu) membuka dengan balak.`;
      } else {
        // Winner has no double (or left): the right passes to the next
        // player in turn who holds one.
        let found = -1;
        for (let i = 0; i < state.seats.length; i++) {
          const idx = ((wIdx >= 0 ? wIdx : 0) + i) % state.seats.length;
          if (hands[String(state.seats[idx]!.citizenId)]!.some((t) => t[0] === t[1])) {
            found = idx;
            break;
          }
        }
        openerIdx = found >= 0 ? found : 0;
        g.leadDouble = found >= 0;
        g.leadNote = found >= 0 ? `${state.seats[openerIdx]!.name} membuka dengan balak (hak buka berpindah — pemenang lalu tak punya balak).` : "Tidak ada balak di meja — pembuka bebas.";
      }
    } else {
      openerIdx = Math.max(0, state.seats.findIndex((s) => hands[String(s.citizenId)]!.some((t) => t[0] === 0 && t[1] === 0)));
      g.leadTile = [0, 0];
      g.leadNote = "Pemegang [0|0] membuka babak pertama.";
    }
  } else {
    openerIdx = 0;
    g.leadNote = `${state.seats[0]!.name} membuka babak.`;
  }
  state.turn = openerIdx;
  state.turnEndsAt = now() + state.clockSec * 1000;
}

// Turnamen domi classification (PORDI points): biasa +1, balak +2,
// ceki +2, ceki habis +3, ceki balak +3, ceki palang (Apollo) +4.
function classifyDomi(state: TableState, tile: Tile, fitsBoth: boolean, playerId: number): { points: number; label: string } {
  const board = state.board!;
  const balak = tile[0] === tile[1];
  const ceki = fitsBoth;
  const others = state.seats.filter((s) => s.citizenId !== playerId);
  const habis = others.every((s) => !(state.hands?.[String(s.citizenId)] ?? []).some((t) => t[0] === board.left || t[1] === board.left || t[0] === board.right || t[1] === board.right));
  const countOnBoard = (n: number) => board.played.filter((p) => p.tile[0] === n || p.tile[1] === n).length;
  const palang = ceki && balak && countOnBoard(board.left) >= 7 && countOnBoard(board.right) >= 7;
  if (palang) return { points: 4, label: "Domi Ceki Palang (Apollo)" };
  if (ceki && balak) return { points: 3, label: "Domi Ceki Balak" };
  if (ceki && habis) return { points: 3, label: "Domi Ceki Habis" };
  if (balak) return { points: 2, label: "Domi Balak" };
  if (ceki) return { points: 2, label: "Domi Ceki" };
  return { points: 1, label: "Domi biasa" };
}

async function settleTurnamenDeal(
  db: Db,
  state: TableState,
  tableId: number,
  outcome: { kind: "domi"; citizenId: number; points: number; label: string } | { kind: "kandang" },
): Promise<string> {
  void tableId;
  const g = state.gaple!;
  let dealWinnerId: number;
  let text: string;
  if (outcome.kind === "domi") {
    const idx = state.seats.findIndex((s) => s.citizenId === outcome.citizenId);
    const team = idx % 2;
    g.teamPoints[team] = (g.teamPoints[team] ?? 0) + outcome.points;
    dealWinnerId = outcome.citizenId;
    text = `${state.seats[idx]!.name} domi — ${outcome.label} (+${outcome.points} poin Tim ${team === 0 ? "A" : "B"}). Skor: A ${g.teamPoints[0]} — B ${g.teamPoints[1]}.`;
  } else {
    // Domi Kandang: the board locked. Locker = last player to place a tile.
    const lockerId = g.lastPlayerId ?? state.seats[0]!.citizenId;
    const lockerIdx = Math.max(0, state.seats.findIndex((s) => s.citizenId === lockerId));
    const lockerTeam = lockerIdx % 2;
    const teamPips: [number, number] = [0, 0];
    for (let i = 0; i < state.seats.length; i++) {
      teamPips[i % 2] = (teamPips[i % 2] ?? 0) + (state.hands![String(state.seats[i]!.citizenId)] ?? []).reduce((t, x) => t + tilePips(x), 0);
    }
    const other = (lockerTeam + 1) % 2;
    let scorerTeam: number;
    let pts: number;
    if (teamPips[lockerTeam]! < teamPips[other]!) {
      scorerTeam = lockerTeam;
      pts = 2;
    } else if (teamPips[lockerTeam]! === teamPips[other]!) {
      scorerTeam = other;
      pts = 1;
    } else {
      scorerTeam = other;
      pts = 3;
    }
    g.teamPoints[scorerTeam] = (g.teamPoints[scorerTeam] ?? 0) + pts;
    // Next opener: the locker if their team scored, else the opposing
    // player holding the fewest pips.
    if (scorerTeam === lockerTeam) {
      dealWinnerId = lockerId;
    } else {
      let bestPips = Infinity;
      dealWinnerId = state.seats[other]!.citizenId;
      for (let i = 0; i < state.seats.length; i++) {
        if (i % 2 !== other) continue;
        const p = (state.hands![String(state.seats[i]!.citizenId)] ?? []).reduce((t, x) => t + tilePips(x), 0);
        if (p < bestPips) {
          bestPips = p;
          dealWinnerId = state.seats[i]!.citizenId;
        }
      }
    }
    text = `Domi Kandang — papan terkunci oleh ${state.seats[lockerIdx]!.name}. Pip tim: A ${teamPips[0]} — B ${teamPips[1]}. Tim ${scorerTeam === 0 ? "A" : "B"} +${pts} poin. Skor: A ${g.teamPoints[0]} — B ${g.teamPoints[1]}.`;
  }
  g.lastDealResult = text;
  pushHistory(state, text);
  const winTeam = g.teamPoints[0]! >= 7 ? 0 : g.teamPoints[1]! >= 7 ? 1 : -1;
  if (winTeam >= 0) {
    const rake = Math.min(Math.floor(state.pot * 0.03), 10);
    const share = Math.floor((state.pot - rake) / 2);
    const remainder = state.pot - rake - share * 2;
    let remainderPaid = false;
    const turnCredits: [number, number][] = [];
    { let rp = false; for (let i = 0; i < state.seats.length; i++) if (i % 2 === winTeam) { turnCredits.push([state.seats[i]!.citizenId, share + (rp ? 0 : remainder)]); rp = true; } }
    const outcomeOk = await claimOutcome(db, `table:${tableId}:${state.roundNonce ?? "legacy"}:outcome-${g.deal}`, turnCredits);
    for (let i = 0; outcomeOk && i < state.seats.length; i++) {
      if (i % 2 === winTeam) {
        const oppTeam = state.seats.filter((_, j) => j % 2 !== winTeam).map((x) => x.citizenId);
        await creditChips(db, state.seats[i]!.citizenId, share + (remainderPaid ? 0 : remainder), state.ante, oppTeam, settleKey(state, tableId, `turn-${g.deal}`, state.seats[i]!.citizenId));
        remainderPaid = true;
        // Pencapaian: winning the Turnamen match (first team to 7).
        await creditPvpWin(db, state.seats[i]!.citizenId, oppTeam, Math.max(0, share - state.ante), settleKey(state, tableId, `turn-${g.deal}`, state.seats[i]!.citizenId));
      } else {
        await recordPvpLoss(db, state.seats[i]!.citizenId, state.ante, settleKey(state, tableId, `turn-loss-${g.deal}`, state.seats[i]!.citizenId));
      }
    }
    if (!outcomeOk) return finishOutcomeMismatch(db, state, tableId, state.seats.map((seat) => [seat.citizenId, state.ante] as [number, number]));
    state.lastResult = `${text} Pertandingan selesai — Tim ${winTeam === 0 ? "A" : "B"} mencapai ${winTeam === 0 ? g.teamPoints[0]! : g.teamPoints[1]!} poin dan membagi pot ${state.pot} chip (rake 3% cap 10 = ${rake}, pilihan desain — tidak ada angka rake Gaple yang diterbitkan).`;
    pushHistory(state, state.lastResult);
    await logEvent(db, "casino", `Meja Gaple Turnamen ${state.code}: ${state.lastResult ?? "ronde selesai"}`);
    state.phase = "lobby";
    state.hands = undefined;
    state.board = undefined;
    state.gaple = { teamPoints: [0, 0], deal: 1, dead: {}, lastDealResult: text, lastWinnerId: dealWinnerId, lastPlayerId: null, leadTile: null, leadDouble: false, leadNote: null };
    await reanteTable(db, state, tableId);
    return state.lastResult;
  }
  // Run 23 AFK per-point: a seat at 3+ consecutive timeouts ends the
  // match at this deal boundary (antes refunded, AFK seat stood up by
  // reante) instead of trapping three active players until 7 points.
  if (state.seats.some((x) => (x.timeouts ?? 0) >= 3)) {
    // Run 29 (report 10 E4): AFK abort forfeits the AFK seat's ante
    // to the opposing team — going AFK while losing no longer voids
    // the match with a full refund.
    const afkIdx = state.seats.findIndex((x) => (x.timeouts ?? 0) >= 3);
    const oppIdx = state.seats.map((_, i) => i).filter((i) => i % 2 !== afkIdx % 2);
    let forfeitLeft = state.ante;
    const afkCredits: [number, number][] = [];
    { let fl = state.ante; for (let k = 0; k < state.seats.length; k++) { if (k === afkIdx) continue; let cr = state.ante; if (oppIdx.includes(k) && fl > 0) { const sh = Math.ceil(fl / (oppIdx.length - oppIdx.indexOf(k))); cr += sh; fl -= sh; } afkCredits.push([state.seats[k]!.citizenId, cr]); } }
    const outcomeOk = await claimOutcome(db, `table:${tableId}:${state.roundNonce ?? "legacy"}:outcome-${g.deal}`, afkCredits);
    for (let k = 0; outcomeOk && k < state.seats.length; k++) {
      const seat = state.seats[k]!;
      if (k === afkIdx) { await recordPvpLoss(db, seat.citizenId, state.ante, settleKey(state, tableId, `afk-loss-${g.deal}`, seat.citizenId)); continue; }
      let credit = state.ante;
      if (oppIdx.includes(k) && forfeitLeft > 0) {
        const share = Math.ceil(forfeitLeft / (oppIdx.length - oppIdx.indexOf(k)));
        credit += share; forfeitLeft -= share;
      }
      await creditChips(db, seat.citizenId, credit, state.ante, [], settleKey(state, tableId, `afk-${g.deal}`, seat.citizenId));
    }
    if (!outcomeOk) return finishOutcomeMismatch(db, state, tableId, state.seats.map((seat) => [seat.citizenId, state.ante] as [number, number]));
    state.lastResult = `${text} Pertandingan dihentikan: ${state.seats[afkIdx]?.name ?? "pemain"} tidak aktif (3× kehabisan waktu berturut-turut) — antenya hangus ke tim lawan, ante pemain lain dikembalikan.`;
    pushHistory(state, state.lastResult);
    state.phase = "lobby";
    state.hands = undefined;
    state.board = undefined;
    state.gaple = { teamPoints: [0, 0], deal: 1, dead: {}, lastDealResult: text, lastWinnerId: dealWinnerId, lastPlayerId: null, leadTile: null, leadDouble: false, leadNote: null };
    await reanteTable(db, state, tableId);
    return state.lastResult;
  }
  g.deal += 1;
  dealGapleHand(state, dealWinnerId);
  return `${text} Babak ${g.deal} dibagikan — ${state.seats.find((s) => s.citizenId === dealWinnerId)?.name ?? ""} membuka.`;
}

// Folk (Rakyat) settlement: lowest team pips wins; partners' pips are
// summed and winnings split (Dec-10 draft rule). Pairwise pip difference ×
// stake-per-pip, settled through the antes in the pot plus wallet top-ups.
// Rake 3% on net winnings, capped at 10 chips — a design choice (no
// published Gaple rake exists).
async function settleFolkHand(db: Db, state: TableState, tableId: number, domiId: number | null): Promise<string> {
  const g = state.gaple!;
  const stake = state.stakePerPip || 1;
  const pips = new Map<number, number>();
  for (const seat of state.seats) {
    pips.set(seat.citizenId, gaplePips(state.hands![String(seat.citizenId)] ?? [], g.dead[String(seat.citizenId)] ?? [], true));
  }
  const teamPips: [number, number] = [0, 0];
  state.seats.forEach((s, i) => {
    teamPips[i % 2] = (teamPips[i % 2] ?? 0) + (pips.get(s.citizenId) ?? 0);
  });
  let winnerTeam = -1;
  if (domiId !== null) {
    winnerTeam = state.seats.findIndex((s) => s.citizenId === domiId) % 2;
  } else if (teamPips[0] !== teamPips[1]) {
    winnerTeam = teamPips[0]! < teamPips[1]! ? 0 : 1;
  }
  const diff = Math.abs(teamPips[0]! - teamPips[1]!);
  const amount = winnerTeam < 0 ? 0 : Math.min(Math.floor((diff * stake) / 2), state.folkAmountCap ?? Number.POSITIVE_INFINITY);
  const deltas = new Map<number, number>();
  state.seats.forEach((s, i) => {
    deltas.set(s.citizenId, winnerTeam < 0 ? 0 : i % 2 === winnerTeam ? amount : -amount);
  });
  const rakeTotal = amount > 0 ? Math.min(Math.floor(2 * amount * 0.03), 10) : 0;
  // Pool settlement: antes are in the pot; shortfalls come from wallets,
  // clamped at the wallet — winners absorb any shortfall pro-rata.
  let pool = state.pot;
  const credits = new Map<number, number>();
  const wageredBy = new Map<number, number>();
  for (const seat of state.seats) {
    let credit = state.ante + (deltas.get(seat.citizenId) ?? 0);
    let wagered = state.ante;
    if (credit < 0) {
      // Run 26 B3: settle the seat's casino day first — yesterday's
      // lossToday must not shrink today's top-up allowance.
      const settledSeat = await loadCitizen(db, seat.citizenId);
      const c = settledSeat?.row;
      // Wallet top-up beyond the ante is clamped by the wallet AND by
      // the remaining daily loss allowance — a folk hand can never take
      // more than the 2.000-chip daily cap allows.
      const allowance = Math.max(0, DAILY_LOSS_CAP - (c?.lossToday ?? 0) - state.ante);
      const extra = Math.min(-credit, c?.chips ?? 0, allowance);
      if (extra > 0 && c) {
        // Run 30 (report 10 F2): top-up debit is conditional and
        // claim-marked per round — re-settle cannot debit twice,
        // and cash-out while seated is blocked (below) so the
        // wallet cannot be emptied to cap downside at the ante.
        // Run 31 (report 10 F2): debit + marker one batch, marker
        // only when debit landed (changes()). Frozen extra is read
        // back from the marker on re-settle, never recomputed from
        // a changed wallet (no mint, no amount-mismatch wedge).
        const topKey = settleKey(state, tableId, `folk-topup-${g.deal}`, seat.citizenId);
        const [existingTop] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, topKey));
        if (existingTop) {
          pool += existingTop.amount; credit += existingTop.amount; wagered += existingTop.amount;
        } else {
          const topBatch = await db.batch([
            db.update(schema.citizens).set({ chips: sql`${schema.citizens.chips} - ${extra}` })
              .where(and(eq(schema.citizens.id, c.id), gte(schema.citizens.chips, extra))).returning({ id: schema.citizens.id }),
            db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
              SELECT ${topKey}, ${seat.citizenId}, ${extra}, 'chips', ${now()}, 1, ${now()} WHERE changes() > 0
              ON CONFLICT DO NOTHING`),
          ] as never) as unknown[];
          if ((topBatch[0] as unknown[]).length > 0) { pool += extra; credit += extra; wagered += extra; }
        }
      }
      if (credit < 0) credit = 0;
    }
    credits.set(seat.citizenId, credit);
    wageredBy.set(seat.citizenId, wagered);
  }
  let totalCredits = [...credits.values()].reduce((a, b) => a + b, 0);
  if (totalCredits > pool) {
    const shortfall = totalCredits - pool;
    const totalDelta = [...deltas.values()].filter((d) => d > 0).reduce((a, b) => a + b, 0);
    if (totalDelta > 0) {
      let cut = 0;
      for (const seat of state.seats) {
        const d = deltas.get(seat.citizenId) ?? 0;
        if (d > 0) {
          const c = Math.min(d, Math.floor((shortfall * d) / totalDelta));
          credits.set(seat.citizenId, (credits.get(seat.citizenId) ?? 0) - c);
          cut += c;
        }
      }
      if (cut < shortfall) {
        const richest = state.seats.filter((s) => (deltas.get(s.citizenId) ?? 0) > 0).sort((a, b) => (credits.get(b.citizenId) ?? 0) - (credits.get(a.citizenId) ?? 0))[0];
        if (richest) credits.set(richest.citizenId, Math.max(0, (credits.get(richest.citizenId) ?? 0) - (shortfall - cut)));
      }
    }
    totalCredits = [...credits.values()].reduce((a, b) => a + b, 0);
  }
  if (rakeTotal > 0) {
    const winners = state.seats.filter((s) => (deltas.get(s.citizenId) ?? 0) > 0);
    if (winners.length > 0) {
      const base = Math.floor(rakeTotal / winners.length);
      let extra = rakeTotal - base * winners.length;
      for (const w of winners) {
        const d = Math.min(base + (extra > 0 ? 1 : 0), credits.get(w.citizenId) ?? 0);
        if (extra > 0) extra--;
        credits.set(w.citizenId, (credits.get(w.citizenId) ?? 0) - d);
      }
    }
    totalCredits = [...credits.values()].reduce((a, b) => a + b, 0);
  }
  // Any pool left over after credits is exactly the rake — the house
  // keeps it. (Previously it was handed to the first winner, which made
  // the displayed 3% folk rake effectively 0% and asymmetric.)
  void totalCredits;
  const outcomeOk = await claimOutcome(db, `table:${tableId}:${state.roundNonce ?? "legacy"}:outcome-${g.deal}`,
    [...credits.entries()].filter(([, amt]) => amt > 0));
  for (const seat of outcomeOk ? state.seats : []) {
    const credit = credits.get(seat.citizenId) ?? 0;
    const wagered = wageredBy.get(seat.citizenId) ?? state.ante;
    if (credit > 0) await creditChips(db, seat.citizenId, credit, wagered, state.seats.filter((_, j) => j % 2 !== state.seats.findIndex((y) => y.citizenId === seat.citizenId) % 2).map((x) => x.citizenId), settleKey(state, tableId, `folk-${g.deal}`, seat.citizenId));
    else await recordPvpLoss(db, seat.citizenId, wagered, settleKey(state, tableId, `folk-loss-${g.deal}`, seat.citizenId));
  }
  // Pencapaian: Folk hand winners (positive pip delta) score a PvP win;
  // every seat's gross credit feeds its best-payout tracker.
  for (let i = 0; outcomeOk && i < state.seats.length; i++) {
    const seat = state.seats[i]!;
    const credit = credits.get(seat.citizenId) ?? 0;
    const won = winnerTeam >= 0 && (deltas.get(seat.citizenId) ?? 0) > 0;
    const opps = state.seats.filter((_, j) => j % 2 !== i % 2).map((x) => x.citizenId);
    const folkWagered = wageredBy.get(seat.citizenId) ?? state.ante;
    if (won) await creditPvpWin(db, seat.citizenId, opps, Math.max(0, credit - folkWagered), settleKey(state, tableId, `folk-${g.deal}`, seat.citizenId));
    else await creditBestPayout(db, seat.citizenId, opps, Math.max(0, credit - folkWagered));
  }
  if (!outcomeOk) return finishOutcomeMismatch(db, state, tableId, state.seats.map((seat) => [seat.citizenId, wageredBy.get(seat.citizenId) ?? state.ante] as [number, number]));
  const pipText = state.seats.map((s) => `${s.name} ${pips.get(s.citizenId)} pip`).join(" · ");
  // A folk hand can also end when a stuck player's dead-tile discard
  // empties their hand while others still hold tiles — that is not a
  // locked board, and the result text must not claim everyone was stuck.
  const emptiedSeat =
    domiId === null && (state.passes ?? 0) < state.seats.length
      ? state.seats.find((s) => (state.hands![String(s.citizenId)] ?? []).length === 0)
      : undefined;
  const domiNote =
    domiId !== null
      ? `${state.seats.find((s) => s.citizenId === domiId)?.name} domi (kartu habis). `
      : emptiedSeat
        ? `${emptiedSeat.name} kehabisan kartu lewat kartu mati — tangan dinilai dari pip tersisa. `
        : "Papan terkunci (semua buntu). ";
  state.lastResult =
    winnerTeam < 0
      ? `${domiNote}Seri — pip tim sama (${teamPips[0]}). Ante dikembalikan. ${pipText}.`
      : `${domiNote}Tim ${winnerTeam === 0 ? "A" : "B"} menang: pip tim ${teamPips[winnerTeam]} vs ${teamPips[(winnerTeam + 1) % 2]} (selisih ${diff} × ${stake} chip/pip = ${amount} per pemain). Rake 3% dari kemenangan bersih (${rakeTotal}, cap 10 — pilihan desain, bukan dari pot). ${pipText}.`;
  g.lastDealResult = state.lastResult;
  const lowest = [...pips.entries()].sort((a, b) => a[1] - b[1])[0];
  g.lastWinnerId = domiId ?? lowest?.[0] ?? null;
  pushHistory(state, state.lastResult);
  await logEvent(db, "casino", `Meja Gaple Rakyat ${state.code}: ${state.lastResult ?? "ronde selesai"}`);
  state.phase = "lobby";
  state.hands = undefined;
  state.board = undefined;
  state.passes = 0;
  await reanteTable(db, state, tableId);
  void tableId;
  return state.lastResult;
}

function gapleView(state: TableState, viewerId: number) {
  const myHand = state.hands?.[String(viewerId)] ?? [];
  const g = state.gaple;
  return {
    myHand,
    boardLeft: state.board?.left ?? -1,
    boardRight: state.board?.right ?? -1,
    playedCount: state.board?.played.length ?? 0,
    played: (state.board?.played ?? []).map((p) => ({ citizenId: p.citizenId, tile: p.tile })),
    turnCitizenId: state.seats[state.turn ?? 0]?.citizenId ?? null,
    turnEndsAt: state.turnEndsAt ?? 0,
    handCounts: Object.fromEntries(state.seats.map((s) => [s.citizenId, (state.hands?.[String(s.citizenId)] ?? []).length])),
    deadCounts: Object.fromEntries(state.seats.map((s) => [s.citizenId, (g?.dead[String(s.citizenId)] ?? []).length])),
    myDead: g?.dead[String(viewerId)] ?? [],
    teamPoints: g?.teamPoints ?? [0, 0],
    deal: g?.deal ?? 1,
    lastDealResult: g?.lastDealResult ?? null,
    leadNote: g?.leadNote ?? null,
    leadTile: g?.leadTile ?? null,
    leadDouble: g?.leadDouble ?? false,
    stuck: gapleIsStuck(state, myHand),
    lastPlayerId: g?.lastPlayerId ?? null,
  };
}

// Lazy turn-clock resolution, driven by the world poll: QiuQiu timeout =
// auto-fold (never auto-call); Gaple timeout = a random legal tile, or the
// system's stuck move (Rakyat: discard a random tile — never the heaviest;
// Turnamen: pass).
async function processTableTimeouts(db: Db, state: TableState, tableId: number): Promise<boolean> {
  let changed = false;
  let guard = 0;
  while (state.phase === "play" && guard++ < 64) {
    const endsAt = state.game === "qiuqiu" ? state.qq?.turnEndsAt ?? 0 : state.turnEndsAt ?? 0;
    if (!endsAt || Date.now() <= endsAt) break;
    changed = true;
    if (state.game === "qiuqiu" && state.qq) {
      const seat = state.seats[state.qq.turnIdx];
      const bet = seat ? state.qq.bets[String(seat.citizenId)] : undefined;
      if (!seat || !bet || bet.folded) break;
      seat.timeouts = (seat.timeouts ?? 0) + 1;
      if (bet.round >= state.qq.currentBet || bet.allin) {
        bet.acted = true;
        pushHistory(state, `${seat.name} kehabisan waktu — cek otomatis (${bet.allin ? "sudah all-in, tangan tetap hidup" : "tidak ada taruhan untuk diikuti"}).`);
      } else {
        bet.folded = true;
        bet.acted = true;
        pushHistory(state, `${seat.name} kehabisan waktu — lipat otomatis.`);
      }
      await qqAfterAction(db, state, tableId, endsAt);
    } else if (state.game === "gaple" && state.hands && state.board && state.gaple) {
      const seat = state.seats[state.turn ?? 0];
      if (!seat) break;
      seat.timeouts = (seat.timeouts ?? 0) + 1;
      const hand = state.hands[String(seat.citizenId)]!;
      const board = state.board;
      const legal = hand
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => board.played.length === 0 || t[0] === board.left || t[1] === board.left || t[0] === board.right || t[1] === board.right);
      if (board.played.length === 0) {
        // Opener stalled: play the required lead tile (or any double / any tile).
        let pick = hand.findIndex((t) => state.gaple!.leadTile && t[0] === state.gaple!.leadTile[0] && t[1] === state.gaple!.leadTile[1]);
        if (pick < 0 && state.gaple.leadDouble) pick = hand.findIndex((t) => t[0] === t[1]);
        if (pick < 0) pick = 0;
        const tile = hand[pick]!;
        board.left = tile[0];
        board.right = tile[1];
        board.played.push({ citizenId: seat.citizenId, tile, side: "right" });
        state.gaple.lastPlayerId = seat.citizenId;
        hand.splice(pick, 1);
        state.passes = 0;
        pushHistory(state, `${seat.name} kehabisan waktu — kartu pembuka dimainkan otomatis.`);
        if (hand.length === 0) {
          if (state.variant === "turnamen") await settleTurnamenDeal(db, state, tableId, { kind: "domi", citizenId: seat.citizenId, points: 1, label: "Domi biasa" });
          else await settleFolkHand(db, state, tableId, seat.citizenId);
          continue;
        }
      } else if (legal.length > 0) {
        const pick = legal[randInt(0, legal.length - 1)]!;
        const tile = pick.t;
        // Ceki is judged on the ends BEFORE the tile lands — same as a
        // manual gaplePlay — so a timeout domi scores like a played one.
        const fitsBoth =
          (tile[0] === board.left || tile[1] === board.left) && (tile[0] === board.right || tile[1] === board.right);
        const side: "left" | "right" =
          tile[0] === board.right || tile[1] === board.right ? (tile[0] === board.left || tile[1] === board.left ? (randInt(0, 1) === 0 ? "left" : "right") : "right") : "left";
        let oriented: Tile = tile;
        if (side === "left") {
          oriented = tile[1] === board.left ? tile : [tile[1], tile[0]];
          board.left = oriented[0];
        } else {
          oriented = tile[0] === board.right ? tile : [tile[1], tile[0]];
          board.right = oriented[1];
        }
        board.played.push({ citizenId: seat.citizenId, tile: oriented, side });
        state.gaple.lastPlayerId = seat.citizenId;
        hand.splice(pick.i, 1);
        state.passes = 0;
        pushHistory(state, `${seat.name} kehabisan waktu — kartu legal acak dimainkan.`);
        if (hand.length === 0) {
          if (state.variant === "turnamen") {
            const domi = classifyDomi(state, tile, fitsBoth, seat.citizenId);
            await settleTurnamenDeal(db, state, tableId, { kind: "domi", citizenId: seat.citizenId, points: domi.points, label: domi.label });
          } else {
            await settleFolkHand(db, state, tableId, seat.citizenId);
          }
          continue;
        }
      } else if (state.variant === "rakyat") {
        // Dead-tile pips count against the discarder, so the timeout
        // discard is random among the tiles that are NOT the heaviest
        // (all-equal hands discard any) — never the worst tile by force.
        const maxPips = Math.max(...hand.map((t) => tilePips(t)));
        const candidates = hand.map((t, i) => ({ t, i })).filter(({ t }) => tilePips(t) < maxPips);
        const pick = candidates.length > 0 ? candidates[randInt(0, candidates.length - 1)]!.i : randInt(0, hand.length - 1);
        const tile = hand[pick]!;
        hand.splice(pick, 1);
        (state.gaple.dead[String(seat.citizenId)] ??= []).push(tile);
        state.passes = (state.passes ?? 0) + 1;
        pushHistory(state, `${seat.name} kehabisan waktu saat buntu — satu kartu mati dibuang acak.`);
        if (hand.length === 0 || (state.passes ?? 0) >= state.seats.length) {
          await settleFolkHand(db, state, tableId, null);
          continue;
        }
      } else {
        state.passes = (state.passes ?? 0) + 1;
        pushHistory(state, `${seat.name} kehabisan waktu — lewati.`);
        if ((state.passes ?? 0) >= state.seats.length) {
          await settleTurnamenDeal(db, state, tableId, { kind: "kandang" });
          continue;
        }
      }
      if (state.phase === "play") {
        state.turn = ((state.turn ?? 0) + 1) % state.seats.length;
        // Run70 cascade anchor (see qqAfterAction): sequential
        // deadlines, so an all-AFK Gaple table settles in one poll.
        state.turnEndsAt = endsAt + state.clockSec * 1000;
      }
    } else {
      break;
    }
  }
  return changed;
}

function handView(game: string, state: HandState) {
  // Hidden information stays hidden until the hand is settled (the finished
  // view below reveals everything): blackjack shows the up-card only,
  // Caribbean Stud shows exactly one dealer card face-up until Raise/Fold,
  // and Three Card Poker / Pai Gow keep the whole dealer hand face-down
  // until the player has committed (Play/Fold, Settle).
  const backs = (n: number) => Array.from({ length: n }, () => "🂠");
  return {
    game,
    phase: state.phase,
    playerCards: state.player.map(cardLabel),
    dealerCards:
      game === "blackjack"
        ? [cardLabel(state.dealer[0]!), "🂠"]
        : game === "caribbean"
          ? [cardLabel(state.dealer[0]!), ...backs(Math.max(0, state.dealer.length - 1))]
          : game === "paigow" || game === "threecard"
            ? backs(state.dealer.length)
            : state.dealer.map(cardLabel),
  };
}

// A finished hand: every card face-up (the blackjack hole card included), so
// the client can animate the reveal of the already-settled result.
function finalHandView(game: string, state: HandState) {
  return {
    game,
    phase: state.phase,
    playerCards: state.player.map(cardLabel),
    dealerCards: state.dealer.map(cardLabel),
  };
}
