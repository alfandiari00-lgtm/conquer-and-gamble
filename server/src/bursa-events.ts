// Peristiwa Bursa & Blok Manfaat — fully server-side.
//
// FEATURE 1 — PERISTIWA BURSA (daily market event). One event per UTC
// game day, drawn deterministically from a pool of 12 (seeded by the day
// number — the same mulberry pattern Misi Harian uses) and recorded in
// the bursa_events table on first sight, so the 2.5 s world poll can
// never re-draw it or log it to the Kronik twice. An event changes
// exactly ONE real server number for the companies it targets (a company
// kind — tambang/pabrik/ringan/berat — or semua/listed companies):
//   - "tax-zero"  : Bursa trade tax 0% today instead of 1%
//   - "tax-panic" : Bursa trade tax 2% today instead of 1%
//   - "div-boom"  : dividend pool share 50% of World-Bank stock-sale
//                   revenue today instead of 30% (remainder to the vault)
//   - "div-slump" : dividend pool share 15% today instead of 30%
// Trader Pass still halves the FINAL tax rate (0% stays 0%, 2% becomes
// 1%, 1% becomes 0.5%) — that halving lives in placeBursaOrder; this
// module only supplies the day's base rate. The event applies to trades
// and stock sales EXECUTED while it is active: a resting order filled
// today settles at today's rate, whatever the rate was when it was
// placed. No price is ever invented here — the Indeks Bursa is the upper
// median of per-company trimmed VWAPs read from fill events (Run 26).
//
// FEATURE 2 — BLOK MANFAAT (benefit blocks, Torn Stock Market model
// adapted to a real player order book). A non-owner citizen holding
// >= 100 FREE shares of a listed company starts a hold clock. "Free"
// needs no subtraction here: the Bursa escrows ask shares OUT of
// share_holdings at placement (and returns them on cancel), so a
// holdings row is exactly the shares in hand — ask-escrowed shares
// never appear in it and earn no benefit while escrowed. Dividends
// differ (Run68-verified): settleDividends pays on effective shares
// = free holding + ask escrow + direct-trade escrow, lot-trimmed to
// owned, so escrowed shares count exactly once there. After 3 full UTC
// days of continuous holding, every full block of 100 shares pays +20
// gold from the company vault (funded by stock-sale revenue; unpaid due waits for the vault), the clock
// restarts, and the payout is logged to the Kronik. Dropping below 100
// free shares at any evaluation deletes the clock. The company owner is
// excluded entirely, so the founder's locked 510 can never farm it.
// Idempotency: the payout writes last_payout_day + resets since_day in
// the same settlement pass, so the 2.5 s poll can never pay a cycle
// twice. Max blocks per company is 4 (490 free float / 100).

import { and, eq, gte, sql, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { commitStmt, creditViaLedger, faultPoint, logEvent, type Db, worldSalt } from "./game";
import { DAY_MS, gameDay } from "./missions";

export const BLOCK_SHARES = 100;
export const HOLD_DAYS = 3;
export const GOLD_PER_BLOCK = 20;
export const BENEFIT_CAP_GOLD = 80;
export const BENEFIT_WINDOW_MS = 72 * 3600_000;

/**
 * Run45 (reports 04/05): ONE ageing predicate for pay + preview +
 * reserve. Window is (now-72h, now] — a row exactly 72:00:00 old has
 * aged out. A future paid_at (clock skew / legacy) is CLAMPED to
 * now, never ignored: ignoring it freed the cap today and let the
 * row enter the window later, so Σ160 could land inside one 72h
 * span. Legacy paid_at=0 rows keep the conservative day bucket.
 */
export function benefitPaidInWindow(
  row: { paidAt: number; day: number },
  nowMs: number,
  today: number,
): boolean {
  if (row.paidAt > 0) return Math.min(row.paidAt, nowMs) > nowMs - BENEFIT_WINDOW_MS;
  return row.day >= today - (HOLD_DAYS - 1);
}
/** Run46 (report 05 B1.2): persistently clamp future paid_at to now
 * on first observation — predicate-only clamping locked the cap for
 * 72h + the future offset (e.g. +48h row froze 120h). */
export async function clampFutureBenefitPaid(db: Db, nowMs: number): Promise<void> {
  await db.update(schema.benefitPaid).set({ paidAt: nowMs })
    .where(sql`${schema.benefitPaid.paidAt} > ${nowMs}`);
}
export const BASE_TAX_RATE = 0.01;
export const BASE_POOL_SHARE = 0.3;

export type CompanyKind = "tambang" | "pabrik" | "ringan" | "berat";
export type EventTarget = CompanyKind | "semua";
export type EventEffect = "tax-zero" | "tax-panic" | "div-boom" | "div-slump";

export interface BursaEventDef {
  key: string;
  title: string;
  flavour: string;
  target: EventTarget;
  effect: EventEffect;
}

export const KIND_LABELS: Record<CompanyKind, string> = {
  tambang: "Tambang",
  pabrik: "Pabrik",
  ringan: "Industri Ringan",
  berat: "Industri Berat",
};

export function targetLabel(target: EventTarget): string {
  return target === "semua" ? "Semua perusahaan tercatat" : `Perusahaan ${KIND_LABELS[target]}`;
}

export const BURSA_EVENT_POOL: BursaEventDef[] = [
  { key: "rally-tambang", title: "Rally Tambang", flavour: "Harga komoditas tambang melesat di pasar dunia — lantai Bursa merayakannya dengan membebaskan pajak sektor tambang hari ini.", target: "tambang", effect: "tax-zero" },
  { key: "boom-pabrik", title: "Boom Pabrik", flavour: "Pesanan pabrik membludak dari seluruh nusantara — transaksi saham pabrik bebas pajak hari ini.", target: "pabrik", effect: "tax-zero" },
  { key: "panen-raya", title: "Panen Raya", flavour: "Panen raya di seluruh negeri mengangkat semua sektor — seluruh transaksi Bursa bebas pajak hari ini.", target: "semua", effect: "tax-zero" },
  { key: "krisis-berat", title: "Krisis Industri Berat", flavour: "Rantai pasok industri berat tersendat dan premi risiko melonjak — pajak transaksi sektor berat naik hari ini.", target: "berat", effect: "tax-panic" },
  { key: "panik-ringan", title: "Kepanikan Ringan", flavour: "Rumor gagal panen mengguncang industri ringan — pajak transaksinya naik hari ini.", target: "ringan", effect: "tax-panic" },
  { key: "guncangan-tambang", title: "Guncangan Tambang", flavour: "Satu tambang besar berhenti beroperasi semalam — pasar tambang bergejolak dan pajak transaksinya naik hari ini.", target: "tambang", effect: "tax-panic" },
  { key: "hari-dividen-nasional", title: "Hari Dividen Nasional", flavour: "Hari Dividen Nasional: pemerintah mendorong perusahaan membagikan laba — bagian kolam dividen naik untuk semua perusahaan tercatat hari ini.", target: "semua", effect: "div-boom" },
  { key: "musim-dividen-tambang", title: "Musim Dividen Tambang", flavour: "Kontrak ekspor tambang cair serentak — bagian kolam dividen perusahaan tambang naik hari ini.", target: "tambang", effect: "div-boom" },
  { key: "bonus-dividen-ringan", title: "Bonus Dividen Ringan", flavour: "Ekspor barang ringan tembus rekor — bagian kolam dividen industri ringan naik hari ini.", target: "ringan", effect: "div-boom" },
  { key: "lesu-dividen-pabrik", title: "Lesu Dividen Pabrik", flavour: "Permintaan pabrik melambat — bagian kolam dividen perusahaan pabrik menyusut hari ini, sisanya masuk brankas perusahaan.", target: "pabrik", effect: "div-slump" },
  { key: "lesu-dividen-berat", title: "Lesu Dividen Berat", flavour: "Proyek-proyek besar ditunda — bagian kolam dividen industri berat menyusut hari ini, sisanya masuk brankas perusahaan.", target: "berat", effect: "div-slump" },
  { key: "lesu-dividen-nasional", title: "Lesu Dividen Nasional", flavour: "Pasar lesu di semua sektor — bagian kolam dividen semua perusahaan tercatat menyusut hari ini, sisanya masuk brankas perusahaan.", target: "semua", effect: "div-slump" },
];

export function eventDef(key: string): BursaEventDef | null {
  return BURSA_EVENT_POOL.find((e) => e.key === key) ?? null;
}

// The Misi Harian mulberry PRNG (same algorithm as missions.ts dmRand),
// so the daily draw behaves identically in spirit: same day, same event,
// for every citizen and every poll.
function beRand(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic draw: the same UTC day always yields the same event. */
export function drawEventForDay(day: number): BursaEventDef {
  const rnd = beRand(day * 104729 + 6151 + worldSalt());
  const idx = Math.min(BURSA_EVENT_POOL.length - 1, Math.floor(rnd() * BURSA_EVENT_POOL.length));
  return BURSA_EVENT_POOL[idx]!;
}

export function eventAffects(def: BursaEventDef, kind: string): boolean {
  return def.target === "semua" || def.target === kind;
}

/** The day's base Bursa tax rate for a company kind (before Trader Pass halving). */
export function taxRateForEvent(def: BursaEventDef, kind: string): number {
  if (!eventAffects(def, kind)) return BASE_TAX_RATE;
  if (def.effect === "tax-zero") return 0;
  if (def.effect === "tax-panic") return 0.02;
  return BASE_TAX_RATE;
}

/** The day's dividend pool share for a company kind (World-Bank stock sales). */
export function poolShareForEvent(def: BursaEventDef, kind: string): number {
  if (!eventAffects(def, kind)) return BASE_POOL_SHARE;
  if (def.effect === "div-boom") return 0.5;
  if (def.effect === "div-slump") return 0.15;
  return BASE_POOL_SHARE;
}

/** The exact effect, in plain numbers, for the UI and the Kronik. */
export function effectText(def: BursaEventDef): string {
  const t = targetLabel(def.target);
  switch (def.effect) {
    case "tax-zero":
      return `Pajak transaksi Bursa untuk ${t} adalah 0% hari ini (biasanya 1%).`;
    case "tax-panic":
      return `Pajak transaksi Bursa untuk ${t} adalah 2% hari ini (biasanya 1%).`;
    case "div-boom":
      return `Kolam dividen ${t} menerima 50% dari pendapatan penjualan stok ke Bank Dunia hari ini (biasanya 30%) — sisanya masuk brankas perusahaan.`;
    case "div-slump":
      return `Kolam dividen ${t} menerima 15% dari pendapatan penjualan stok ke Bank Dunia hari ini (biasanya 30%) — sisanya masuk brankas perusahaan.`;
  }
}

export interface TodayEvent {
  day: number;
  def: BursaEventDef;
}

/**
 * Loads today's event, creating + Kronik-logging it exactly once when the
 * day's row does not exist yet. The bursa_events primary key on `day`
 * plus onConflictDoNothing makes concurrent polls safe: only the insert
 * that lands writes the Chronicle line.
 */
export async function ensureBursaEvent(db: Db, nowMs: number = Date.now()): Promise<TodayEvent> {
  const day = gameDay(nowMs);
  const [existing] = await db.select().from(schema.bursaEvents).where(eq(schema.bursaEvents.day, day));
  if (existing) {
    const def = eventDef(existing.eventKey) ?? drawEventForDay(day);
    return { day, def };
  }
  const def = drawEventForDay(day);
  const inserted = await db
    .insert(schema.bursaEvents)
    .values({ day, eventKey: def.key, createdAt: nowMs })
    .onConflictDoNothing()
    .returning();
  if (inserted.length > 0) {
    await logEvent(db, "bursa", `Peristiwa Bursa hari ini: "${def.title}" — ${effectText(def)}`, undefined, {
      bursaEvent: def.key,
      day,
      target: def.target,
      effect: def.effect,
    });
  }
  return { day, def };
}

/** The getWorld payload for the Peristiwa Bursa block (index + viewer benefit summary are added by the caller). */
export function bursaEventView(today: TodayEvent, nowMs: number = Date.now()) {
  const { day, def } = today;
  const expiresAt = (day + 1) * DAY_MS;
  return {
    day,
    key: def.key,
    title: def.title,
    flavour: def.flavour,
    target: def.target,
    targetLabel: targetLabel(def.target),
    effect: def.effect,
    effectText: effectText(def),
    taxPct: def.effect === "tax-zero" ? 0 : def.effect === "tax-panic" ? 2 : null,
    poolPct: def.effect === "div-boom" ? 50 : def.effect === "div-slump" ? 15 : null,
    expiresAt,
    msLeft: Math.max(0, expiresAt - nowMs),
  };
}

// ---------------- Blok Manfaat ----------------

/**
 * Free shares = the holdings row itself. Ask-escrowed shares are moved
 * out of share_holdings when the ask is placed (and back on cancel), so
 * they never count here — see the module header.
 */
export async function freeSharesOf(db: Db, citizenId: number, companyId: number): Promise<number> {
  const [holding] = await db
    .select()
    .from(schema.shareHoldings)
    .where(and(eq(schema.shareHoldings.citizenId, citizenId), eq(schema.shareHoldings.companyId, companyId)));
  return Math.max(0, holding?.qty ?? 0);
}

export interface BenefitPayout {
  citizenId: number;
  companyId: number;
  companyName: string;
  blocks: number;
  gold: number;
  key: string;
}

/**
 * Evaluates every non-owner holding of every listed company against the
 * hold-clock rules and applies the transitions. Runs inside settleAll
 * (every getWorld / worldStats), so clocks start, reset and pay out
 * lazily with the poll — exactly like dividends. Returns the payouts it
 * credited so the caller can feed the Pencapaian hooks.
 */
/** Gold the owner may not withdraw: matured due obligations + the
 * current cycle's scheduled payable blocks for non-owner holders.
 * Run45 (reports 04 B-3/05 B2): the DUE part is vault-aware — it
 * is the shared allocator's output across ALL listed companies in
 * pay order (company id), so five companies due 20 each with
 * vaults 5/20/20/20/20 reserve Σ80 (one cap window), never Σ100
 * of raw due and never more than a vault can pay; two holders due
 * 80 on one vault of 80 reserve 40+40=80, not 160.
 * Run54 r2 (report 05 B1): each holder's reserve is capped at one
 * full cap window (80), NOT at their remaining cap allowance —
 * capping by capLeft let a founder drain the whole vault while a
 * due sat cap-blocked, starving it when the window cleared. */
export async function benefitReserveFor(db: Db, companyId: number): Promise<number> {
  await clampFutureBenefitPaid(db, Date.now());
  const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, companyId));
  if (!company || company.ipo !== 1) return 0;
  const today = gameDay(Date.now());
  // Due allocation across every listed company in pay order.
  const listed = (await db.select().from(schema.companies).where(eq(schema.companies.ipo, 1))).sort((a, b) => a.id - b.id);
  const allClocks = await db.select().from(schema.benefitHolds);
  const dueAllocHere = new Map<number, number>();
  {
    // Run54 r2 (report 05 B1, proven numeric): reserve covers one
    // full cap window of due LIABILITY per holder, not only the
    // part payable inside their current 72h window. Capping by
    // capLeft let a founder drain the whole vault (1.000 gold)
    // while an 80-gold due sat cap-blocked, starving it when the
    // window cleared. Run67: allocation is the global water-fill,
    // identical to pay/preview.
    const ownerByCompany = new Map(listed.map((c) => [c.id, c.ownerId]));
    const dueRows = allClocks.filter((r) => r.dueGold > 0 && ownerByCompany.has(r.companyId) && r.citizenId !== ownerByCompany.get(r.companyId));
    const allowance = new Map<number, number>();
    for (const r of dueRows) if (!allowance.has(r.citizenId)) allowance.set(r.citizenId, BENEFIT_CAP_GOLD);
    const vaultByCompany = new Map(listed.map((c) => [c.id, Math.max(0, c.vaultGold)]));
    const alloc = allocateBenefitGlobal(dueRows, allowance, vaultByCompany);
    for (const r of dueRows) if (r.companyId === companyId) dueAllocHere.set(r.citizenId, (dueAllocHere.get(r.citizenId) ?? 0) + (alloc.get(r.id) ?? 0));
  }
  // Future-cycle obligation per holder of THIS company (not yet due).
  const futureByCitizen = new Map<number, number>();
  const addFuture = (cid: number, amt: number) => { if (amt > 0) futureByCitizen.set(cid, (futureByCitizen.get(cid) ?? 0) + amt); };
  const clocks = allClocks.filter((c) => c.companyId === companyId);
  const clocked = new Set<number>();
  for (const c of clocks) {
    if (c.citizenId === company.ownerId) continue;
    clocked.add(c.citizenId);
    const free = await freeSharesOf(db, c.citizenId, companyId);
    const blocks = Math.floor(free / BLOCK_SHARES);
    if (blocks >= 1 && c.blocksAtStart > 0) {
      const payable = Math.min(c.blocksAtStart, blocks);
      const elapsed = Math.max(1, Math.floor(Math.max(0, today - c.sinceDay) / HOLD_DAYS) + (today - c.sinceDay >= HOLD_DAYS ? 0 : 1));
      addFuture(c.citizenId, payable * GOLD_PER_BLOCK * elapsed);
    }
  }
  // Holders without a clock yet still reserve one cycle.
  const holdings = await db.select().from(schema.shareHoldings).where(eq(schema.shareHoldings.companyId, companyId));
  for (const h of holdings) {
    if (h.citizenId === company.ownerId || clocked.has(h.citizenId)) continue;
    const blocks = Math.floor(Math.max(0, h.qty) / BLOCK_SHARES);
    if (blocks >= 1) addFuture(h.citizenId, blocks * GOLD_PER_BLOCK);
  }
  // Run 26 B-3: shares parked in ask/trade escrow still belong to
  // their holder — cancelling the escrow restarts their benefit
  // clock, so escrowed blocks reserve one cycle too. The owner
  // cannot drain the vault through the escrow window.
  const escrowByCitizen = new Map<number, number>();
  const asks = await db.select().from(schema.bursaOrders)
    .where(and(eq(schema.bursaOrders.companyId, companyId), eq(schema.bursaOrders.side, "ask")));
  for (const o of asks) if (o.remaining > 0) escrowByCitizen.set(o.citizenId, (escrowByCitizen.get(o.citizenId) ?? 0) + o.escrowShares);
  const offers = await db.select().from(schema.tradeOffers);
  for (const o of offers) {
    if (o.status !== "pending" && o.status !== "accepted-locked") continue;
    for (const [cid, sideJson] of [[o.initiatorId, o.initiatorOfferJson], [o.counterpartyId, o.counterpartyOfferJson]] as [number, string][]) {
      if (o.status === "pending" && cid === o.counterpartyId) continue; // counterparty not escrowed yet
      try {
        const side = JSON.parse(sideJson) as { shares?: { companyId: number; qty: number }[] };
        for (const sh of side.shares ?? []) if (sh.companyId === companyId) escrowByCitizen.set(cid, (escrowByCitizen.get(cid) ?? 0) + sh.qty);
      } catch { /* malformed legacy side: no reserve credit */ }
    }
  }
  for (const [cid, qty] of escrowByCitizen) {
    if (cid === company.ownerId) continue;
    // Run 27: clocked holders too — escrowed blocks above the free
    // position reserve one cycle, so the owner cannot drain the
    // vault while a clocked holder's shares sit in escrow and then
    // face a doubled due when the escrow is cancelled.
    const free = holdings.find((h) => h.citizenId === cid)?.qty ?? 0;
    const escrowBlocks = Math.floor((free + qty) / BLOCK_SHARES) - Math.floor(free / BLOCK_SHARES);
    if (escrowBlocks >= 1) addFuture(cid, escrowBlocks * GOLD_PER_BLOCK);
  }
  let reserve = 0;
  for (const cid of new Set([...dueAllocHere.keys(), ...futureByCitizen.keys()])) {
    // Run54 r2: ceiling is one full cap window per holder, not
    // their remaining allowance — a cap-blocked due is still owed
    // when the 72h window clears.
    reserve += Math.min(BENEFIT_CAP_GOLD, (dueAllocHere.get(cid) ?? 0) + (futureByCitizen.get(cid) ?? 0));
  }
  return Math.min(reserve, Math.max(0, company.vaultGold));
}


// Run41 (reports 04/05): ONE allocator for benefit due — pay path and
// preview call this exact function, so preview==pay by construction
// (multi-vault, vault-short pro-rata water-filling, cap allowance).
// Rows are one company's due holders; budget = min(vault, totalDue).
export function allocateBenefitDue(
  rows: { id: number; citizenId: number; dueGold: number }[],
  allowance: Map<number, number>,
  vault: number,
): Map<number, number> {
  const alloc = new Map<number, number>(rows.map((r) => [r.id, 0]));
  const totalDue = rows.reduce((t, r) => t + r.dueGold, 0);
  let budget = Math.min(Math.max(0, vault), totalDue);
  for (let iter = 0; iter < rows.length + 2 && budget > 0; iter++) {
    const open = rows.filter((r) => (alloc.get(r.id) ?? 0) < Math.min(r.dueGold, allowance.get(r.citizenId) ?? 0));
    if (open.length === 0) break;
    const openDue = open.reduce((t, r) => t + (r.dueGold - (alloc.get(r.id) ?? 0)), 0);
    let progressed = 0;
    for (const r of open) {
      const room = Math.min(r.dueGold, allowance.get(r.citizenId) ?? 0) - (alloc.get(r.id) ?? 0);
      const share = openDue <= budget ? room : Math.floor((budget * (r.dueGold - (alloc.get(r.id) ?? 0))) / openDue);
      const add = Math.min(room, share);
      if (add > 0) { alloc.set(r.id, (alloc.get(r.id) ?? 0) + add); progressed += add; }
    }
    budget -= progressed;
    if (progressed === 0) {
      const sorted = [...open].sort((a, b) => (b.dueGold - (alloc.get(b.id) ?? 0)) - (a.dueGold - (alloc.get(a.id) ?? 0)) || a.citizenId - b.citizenId);
      for (const r of sorted) {
        if (budget <= 0) break;
        alloc.set(r.id, (alloc.get(r.id) ?? 0) + 1); budget--;
      }
      break;
    }
  }
  return alloc;
}

// Run67 (report 05): GLOBAL water-fill across companies. The old
// per-company sequential pass paid 40/40/0/0/0/0 when one citizen was
// due 40 at six companies under the 80 cap — later companies starved
// purely by id order. Allocation is now pro-rata by remaining due
// across ALL of a citizen's due rows (three payable 40s under cap 80
// pay 27/27/26; six pay 14/14/13/13/13/13), bounded per row by due,
// per citizen by cap allowance, per company by vault. Pay, preview
// and reserve all call this one function, so preview==pay==reserve.
export function allocateBenefitGlobal(
  rows: { id: number; citizenId: number; companyId: number; dueGold: number }[],
  allowance: Map<number, number>,
  vaultByCompany: Map<number, number>,
): Map<number, number> {
  const alloc = new Map<number, number>(rows.map((r) => [r.id, 0]));
  const citizenLeft = new Map<number, number>();
  for (const r of rows) if (!citizenLeft.has(r.citizenId)) citizenLeft.set(r.citizenId, Math.max(0, allowance.get(r.citizenId) ?? 0));
  const companyLeft = new Map<number, number>();
  for (const r of rows) if (!companyLeft.has(r.companyId)) companyLeft.set(r.companyId, Math.max(0, vaultByCompany.get(r.companyId) ?? 0));
  const roomOf = (r: (typeof rows)[number]) => Math.min(
    r.dueGold - (alloc.get(r.id) ?? 0),
    citizenLeft.get(r.citizenId) ?? 0,
    companyLeft.get(r.companyId) ?? 0,
  );
  for (let iter = 0; iter < rows.length + 4; iter++) {
    const open = rows.filter((r) => roomOf(r) > 0);
    if (open.length === 0) break;
    let progressed = 0;
    // Pro-rata share of each citizen's remaining allowance by
    // remaining due, capped by row/company room; company vault is
    // decremented as shares land so one vault is never over-promised.
    const byCitizen = new Map<number, typeof open>();
    for (const r of open) byCitizen.set(r.citizenId, [...(byCitizen.get(r.citizenId) ?? []), r]);
    for (const [cid, mine] of byCitizen) {
      const budget = citizenLeft.get(cid) ?? 0;
      const openDue = mine.reduce((t, r) => t + (r.dueGold - (alloc.get(r.id) ?? 0)), 0);
      for (const r of mine) {
        const room = roomOf(r);
        if (room <= 0) continue;
        const share = openDue <= budget ? room : Math.floor((budget * (r.dueGold - (alloc.get(r.id) ?? 0))) / openDue);
        const add = Math.min(room, share);
        if (add > 0) {
          alloc.set(r.id, (alloc.get(r.id) ?? 0) + add);
          citizenLeft.set(cid, (citizenLeft.get(cid) ?? 0) - add);
          companyLeft.set(r.companyId, (companyLeft.get(r.companyId) ?? 0) - add);
          progressed += add;
        }
      }
    }
    if (progressed === 0) {
      // Dust: +1 round-robin by largest remaining due, then citizen
      // id, then company id — deterministic, sum-exact.
      const sorted = [...open].sort((a, b) =>
        (b.dueGold - (alloc.get(b.id) ?? 0)) - (a.dueGold - (alloc.get(a.id) ?? 0))
        || a.citizenId - b.citizenId || a.companyId - b.companyId);
      let dusted = 0;
      for (const r of sorted) {
        if (roomOf(r) <= 0) continue;
        alloc.set(r.id, (alloc.get(r.id) ?? 0) + 1);
        citizenLeft.set(r.citizenId, (citizenLeft.get(r.citizenId) ?? 0) - 1);
        companyLeft.set(r.companyId, (companyLeft.get(r.companyId) ?? 0) - 1);
        dusted++;
      }
      if (dusted === 0) break;
    }
  }
  return alloc;
}

export async function settleBenefitHolds(db: Db, nowMs: number = Date.now()): Promise<BenefitPayout[]> {
  await clampFutureBenefitPaid(db, nowMs);
  const today = gameDay(nowMs);
  const payouts: BenefitPayout[] = [];
  const listed = (await db.select().from(schema.companies).where(eq(schema.companies.ipo, 1))).sort((a, b) => a.id - b.id); // Run37 preview allocates cap in pay order (company id)
  if (listed.length === 0) return payouts;
  const listedIds = new Set(listed.map((c) => c.id));
  const ownerOf = new Map(listed.map((c) => [c.id, c.ownerId]));
  const nameOf = new Map(listed.map((c) => [c.id, c.name]));
  const holdings = await db.select().from(schema.shareHoldings);
  let clocks = await db.select().from(schema.benefitHolds);
  const freeByKey = new Map<string, number>();
  const pairs = new Set<string>();
  for (const h of holdings) {
    if (!listedIds.has(h.companyId)) continue;
    const k = `${h.citizenId}:${h.companyId}`;
    pairs.add(k); freeByKey.set(k, Math.max(0, h.qty));
  }
  for (const c of clocks) {
    if (!listedIds.has(c.companyId)) continue;
    pairs.add(`${c.citizenId}:${c.companyId}`);
  }
  // Phase 1: clocks -> due obligations (survive share sale).
  for (const k of [...pairs].sort()) {
    const [citizenId, companyId] = k.split(":").map(Number) as [number, number];
    let clock = clocks.find((c) => c.citizenId === citizenId && c.companyId === companyId);
    if (ownerOf.get(companyId) === citizenId) {
      if (clock && clock.dueGold <= 0) await db.delete(schema.benefitHolds).where(eq(schema.benefitHolds.id, clock.id));
      continue;
    }
    const free = freeByKey.get(k) ?? 0;
    const blocks = Math.floor(free / BLOCK_SHARES);
    if (!clock) {
      if (blocks >= 1) {
        const [ins] = await db.insert(schema.benefitHolds)
          .values({ citizenId, companyId, sinceDay: today, lastPayoutDay: -1, cycles: 0, blocksAtStart: blocks })
          .onConflictDoNothing().returning();
        if (ins) clocks.push(ins);
      }
      continue;
    }
    if (blocks < 1) {
      // Obligation survives; clock cycle resets only when no due remains.
      if (clock.dueGold <= 0) await db.delete(schema.benefitHolds).where(eq(schema.benefitHolds.id, clock.id));
      else if (clock.sinceDay < today) {
        // Run 26 P1: freeze accrual while below 1 block — the due
        // obligation stays payable, but days NOT holding never mature
        // into new due when the holder buys back in later.
        await db.update(schema.benefitHolds).set({ sinceDay: today, blocksAtStart: 0 }).where(eq(schema.benefitHolds.id, clock.id));
      }
      continue;
    }
    if (clock.blocksAtStart === 0) {
      // Run 26 P1b: frozen clock (holder dropped below 1 block) or a
      // legacy row with no proven continuity — buying back in starts
      // a fresh cycle today. Without this, sell-all + no polls for
      // weeks + rebuy would catch-up mature the unheld period.
      await db.update(schema.benefitHolds).set({ sinceDay: today, blocksAtStart: blocks }).where(eq(schema.benefitHolds.id, clock.id));
      continue;
    }
    // Run 27 continuity ratchet: if the holder dropped blocks
    // mid-cycle, blocksAtStart ratchets DOWN to the current blocks —
    // sell 300 of 400 and buy back before maturity no longer pays
    // for 4 continuous blocks (exact continuity pays 1).
    if (blocks < clock.blocksAtStart) {
      await db.update(schema.benefitHolds).set({ blocksAtStart: blocks }).where(eq(schema.benefitHolds.id, clock.id));
      clock = { ...clock, blocksAtStart: blocks };
    }
    if (today - clock.sinceDay >= HOLD_DAYS && clock.lastPayoutDay !== today) {
      const heldBlocks = Math.min(clock.blocksAtStart, blocks);
      // Catch-up: whole elapsed cycles mature at once, capped by the
      // global payment cap in phase 2 (due itself is the obligation).
      const elapsedCycles = Math.max(1, Math.floor((today - clock.sinceDay) / HOLD_DAYS));
      const dueBlocks = heldBlocks * elapsedCycles;
      await db.update(schema.benefitHolds).set({
        sinceDay: clock.sinceDay + elapsedCycles * HOLD_DAYS,
        lastPayoutDay: today,
        cycles: clock.cycles + elapsedCycles,
        blocksAtStart: blocks,
        dueGold: clock.dueGold + dueBlocks * GOLD_PER_BLOCK,
        dueBlocks: clock.dueBlocks + dueBlocks,
      }).where(eq(schema.benefitHolds.id, clock.id));
    }
  }
  // Phase 2: pay due obligations per company, deterministic pro-rata
  // when the vault is short; global cap 4 blocks / rolling 3 days by
  // actual payout day. Partial payments reduce due; top-ups settle rest.
  clocks = await db.select().from(schema.benefitHolds);
  const dueByCompany = new Map<number, typeof clocks>();
  for (const c of clocks) {
    if (c.dueGold > 0 && listedIds.has(c.companyId) && ownerOf.get(c.companyId) !== c.citizenId) {
      const arr = dueByCompany.get(c.companyId) ?? []; arr.push(c); dueByCompany.set(c.companyId, arr);
    }
  }
  // Run67: ONE global water-fill allocation across every due row
  // before any company pays — cap allowance and vaults are shared
  // constraints, never first-company-takes-all.
  const globalAlloc = await (async () => {
    const allRows = [...dueByCompany.values()].flat();
    const allowance = new Map<number, number>();
    for (const r of allRows) {
      if (allowance.has(r.citizenId)) continue;
      const paidRows = await db.select().from(schema.benefitPaid)
        .where(eq(schema.benefitPaid.citizenId, r.citizenId));
      // Run35: cap is rolling 72h by paid_at (legacy paid_at=0 rows
      // fall back to the old 3-calendar-day bucket, conservatively).
      const already = paidRows.filter((x) => benefitPaidInWindow(x, Date.now(), today)).reduce((t, x) => t + x.blocks, 0); // Run45: future paid_at clamped, not ignored
      allowance.set(r.citizenId, Math.max(0, 80 - already)); // ledger stores paid GOLD (Run 25)
    }
    const vaultByCompany = new Map<number, number>(listed.map((c) => [c.id, Math.max(0, c.vaultGold)]));
    return allocateBenefitGlobal(allRows, allowance, vaultByCompany);
  })();
  for (const companyId of [...dueByCompany.keys()].sort((a, b) => a - b)) {
    const rows = dueByCompany.get(companyId)!.sort((a, b) => a.citizenId - b.citizenId);
    const [companyRow] = await db.select().from(schema.companies).where(eq(schema.companies.id, companyId));
    let vault = Math.max(0, companyRow?.vaultGold ?? 0);
    if (vault <= 0) continue;
    const alloc = new Map(rows.map((r) => [r.id, globalAlloc.get(r.id) ?? 0]));
    const allocated = [...alloc.values()].reduce((t, v) => t + v, 0);
    if (allocated <= 0) continue;
    // Run 28 P0: record ALL payout intents and reduce every due/cap
    // row BEFORE debiting the vault or crediting anyone. A crash at
    // benefit.afterVaultDebit can no longer leave later rows due
    // with no intent while the vault was already debited for them
    // (the double-debit). Key carries the cycle epoch + dueBlocks
    // so a same-day re-formed due of the same size cannot collide.
    const benefitKey = (r: (typeof rows)[number]) => `benefit:${r.id}:${today}:${r.cycles}:${r.dueBlocks}:${r.dueGold}`;
    // Run 29 (reports 05#2/06 F6): vault debit + due reduction + cap
    // ledger + COMMITTED intents land in ONE batch. The old order
    // (intent+due first, debit after, `continue` on debit failure)
    // left payable intents with no vault debit = mint. Allocated is
    // capped by the vault read in this same serial flow, so the
    // conditional debit inside the batch is the funding proof.
    // Run 30 (report 05#2): the vault debit is CHECKED. Debit is
    // conditional on none of this batch's intent keys existing yet
    // (concurrent poll that already paid cannot debit again), due
    // reduction is amount-equality CAS, cap ledger only counts when
    // this batch's intent was actually created (createdAt stamp),
    // and a 0-row debit compensates intent/due/cap back in-process.
    // Run 31 (report 05#3): intents born UNCOMMITTED, due/cap
    // evidence-guarded on vault funds, vault debit next, commits
    // LAST conditional on changes(). A 0-row debit leaves only
    // unpayable intents — no compensation delete, no batchTs
    // collision, no mint window for resumePayouts.
    const payRows = rows.filter((r) => (alloc.get(r.id) ?? 0) > 0);
    // Run 32 (report 05): re-read dues immediately before the batch —
    // if any due moved since allocation, skip this company this
    // settle (next poll recomputes) instead of debiting the vault
    // for a due-CAS that will match 0 rows (240 vs 160 overpay).
    const freshDues = await db.select().from(schema.benefitHolds)
      .where(inArray(schema.benefitHolds.id, payRows.map((r) => r.id)));
    if (payRows.some((r) => freshDues.find((f) => f.id === r.id)?.dueGold !== r.dueGold)) continue;
    const batch: unknown[] = [];
    for (const r of payRows) {
      const pay = alloc.get(r.id) ?? 0;
      const remainingDue0 = r.dueGold - pay;
      batch.push(db.insert(schema.payoutLedger).values({
        ledgerKey: benefitKey(r), citizenId: r.citizenId, amount: pay, currency: "gold",
        paidAt: 0, committed: 0, createdAt: Date.now(),
      }).onConflictDoNothing());
      batch.push(db.update(schema.benefitHolds).set({
        dueGold: remainingDue0,
        dueBlocks: Math.max(0, Math.ceil(remainingDue0 / GOLD_PER_BLOCK)),
      }).where(and(eq(schema.benefitHolds.id, r.id), eq(schema.benefitHolds.dueGold, r.dueGold),
        sql`EXISTS (SELECT 1 FROM companies WHERE id = ${companyId} AND vault_gold >= ${allocated})`,
        sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${benefitKey(r)} AND committed = 0 AND paid_at = 0)`)));
      // Run 32: cap ledger only when THIS row's due actually reduced
      // to remainingDue0, and never past the rolling 80-gold cap.
      batch.push(db.run(sql`INSERT INTO benefit_paid (citizen_id, day, blocks, paid_at)
        SELECT ${r.citizenId}, ${today}, ${pay}, ${Date.now()}
        WHERE EXISTS (SELECT 1 FROM companies WHERE id = ${companyId} AND vault_gold >= ${allocated})
          AND EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${benefitKey(r)} AND committed = 0 AND paid_at = 0)
          AND EXISTS (SELECT 1 FROM benefit_holds WHERE id = ${r.id} AND due_gold = ${remainingDue0})
          AND (SELECT COALESCE(SUM(blocks), 0) FROM benefit_paid WHERE citizen_id = ${r.citizenId} AND ((paid_at > 0 AND paid_at > ${Date.now() - BENEFIT_WINDOW_MS}) OR (paid_at = 0 AND day >= ${today - (HOLD_DAYS - 1)}))) + ${pay} <= 80
        `)); // Run36: per-payment row, no day-merge paid_at refresh
      // Run 33 cap-ok marker gated on the cap insert actually
      // landing — vault debit below requires EVERY marker + due.
      batch.push(db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
        SELECT ${`benefit-capok:${benefitKey(r)}`}, ${r.citizenId}, ${pay}, 'gold', ${Date.now()}, 1, ${Date.now()} WHERE changes() > 0
        ON CONFLICT DO NOTHING`));
    }
    const benefitKeys = payRows.map((r) => benefitKey(r));
    const capOkKeys = payRows.map((r) => `benefit-capok:${benefitKey(r)}`);
    batch.push(db.update(schema.companies)
      .set({ vaultGold: sql`${schema.companies.vaultGold} - ${allocated}` })
      .where(and(eq(schema.companies.id, companyId), gte(schema.companies.vaultGold, allocated),
        sql`NOT EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key IN (${sql.join(benefitKeys.map((k) => sql`${k}`), sql`, `)}) AND (paid_at > 0 OR committed = 1))`,
        sql`(SELECT COUNT(*) FROM payout_ledger WHERE ledger_key IN (${sql.join(capOkKeys.map((k) => sql`${k}`), sql`, `)})) = ${payRows.length}`,
        sql`${sql.join(payRows.map((r) => sql`EXISTS (SELECT 1 FROM benefit_holds WHERE id = ${r.id} AND due_gold = ${r.dueGold - (alloc.get(r.id) ?? 0)})`), sql` AND `)}`))
      .returning({ id: schema.companies.id }));
    for (const r of payRows) batch.push(commitStmt(db, benefitKey(r)));
    const batchResults = await db.batch(batch as never) as unknown[];
    const debitRows = batchResults[payRows.length * 4] as { id: number }[];
    if (!debitRows || debitRows.length === 0) continue;
    vault -= allocated;
    for (const r of rows) {
      const pay = alloc.get(r.id) ?? 0;
      if (pay <= 0) continue;
      const payBlocks = pay; // gold-denominated cap ledger
      const remainingDue = r.dueGold - pay;
      await faultPoint(db, "benefit.afterVaultDebit");
      await creditViaLedger(db, benefitKey(r), r.citizenId, pay, "gold");
      const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, r.citizenId));
      const companyName = nameOf.get(companyId) ?? "perusahaan tercatat";
      await logEvent(db, "bursa",
        // Run72 (report 05 B1, proven 98/1/1 -> 80/0/0 with vault
        // 1000): remaining due usually waits on the 80-gold/72h cap
        // window, not an empty vault — say both, never vault-only.
        `${citizen?.name ?? "Seorang warga"} menerima payout Blok Manfaat ${companyName}: +${pay} gold dari kas perusahaan${remainingDue > 0 ? ` (sisa kewajiban ${remainingDue} gold menunggu jendela batas 80 gold/72 jam dan kas perusahaan)` : ""}.`,
        r.citizenId, { benefitPayout: pay, blocks: payBlocks, companyId, remainingDue });
      payouts.push({ citizenId: r.citizenId, companyId, companyName, blocks: payBlocks, gold: pay, key: benefitKey(r) });
      // Row with no due and no qualifying holding is cleaned next settle.
      if (remainingDue <= 0) {
        const free = freeByKey.get(`${r.citizenId}:${companyId}`) ?? 0;
        if (Math.floor(free / BLOCK_SHARES) < 1) await db.delete(schema.benefitHolds).where(eq(schema.benefitHolds.id, r.id));
      }
    }
  }
  return payouts;
}

export interface CompanyBenefitView {
  ownerExcluded: boolean;
  freeShares: number;
  blocks: number;
  daysHeld: number;
  daysTotal: number;
  nextPayoutGold: number;
  payoutAt: number | null;
  dueGold: number;
}

export interface BenefitSummary {
  totalBlocks: number;
  soonestPayoutAt: number | null;
  soonestGold: number;
}

/**
 * The viewer's Blok Manfaat state per listed company + the one-line
 * summary for the event block. Reads the same rows settleBenefitHolds
 * maintains; daysHeld counts full UTC days since the cycle start.
 */
export async function benefitViewsFor(
  db: Db,
  citizenId: number,
  nowMs: number = Date.now(),
): Promise<{ perCompany: Map<number, CompanyBenefitView>; summary: BenefitSummary }> {
  const today = gameDay(nowMs);
  const listed = await db.select().from(schema.companies).where(eq(schema.companies.ipo, 1));
  const myHoldings = await db.select().from(schema.shareHoldings).where(eq(schema.shareHoldings.citizenId, citizenId));
  const heldByCompany = new Map(myHoldings.map((h) => [h.companyId, h.qty]));
  const myClocks = await db.select().from(schema.benefitHolds).where(eq(schema.benefitHolds.citizenId, citizenId));
  const clockByCompany = new Map(myClocks.map((c) => [c.companyId, c]));
  // Run 32: preview respects the rolling 80-gold cap and the vault.
  const myPaidRows = await db.select().from(schema.benefitPaid)
    .where(eq(schema.benefitPaid.citizenId, citizenId)) // Run36 preview = pay path, same rows/boundary;
  let capLeft = Math.max(0, BENEFIT_CAP_GOLD - myPaidRows.filter((x) => benefitPaidInWindow(x, nowMs, today)).reduce((t, x) => t + x.blocks, 0)); // Run45: same clamped window as pay
  // Run41 preview==pay: due preview runs the SAME allocator as the
  // pay path over every due holder of each company (vault-short
  // pro-rata included), in company-id order, with the rolling cap
  // decremented across companies exactly as settlement does.
  const allClocks = await db.select().from(schema.benefitHolds);
  const allPaid = await db.select().from(schema.benefitPaid);
  const paidByCitizen = new Map<number, number>();
  for (const x of allPaid) {
    const inWindow = benefitPaidInWindow(x, nowMs, today);
    if (inWindow) paidByCitizen.set(x.citizenId, (paidByCitizen.get(x.citizenId) ?? 0) + x.blocks);
  }
  // Run67: preview runs the same GLOBAL water-fill as settlement.
  const dueAllocByCompany = new Map<number, number>();
  {
    const ownerByCompany = new Map(listed.map((c) => [c.id, c.ownerId]));
    const dueRows = allClocks.filter((r) => r.dueGold > 0 && ownerByCompany.has(r.companyId) && r.citizenId !== ownerByCompany.get(r.companyId));
    const allowance = new Map<number, number>();
    for (const r of dueRows) if (!allowance.has(r.citizenId)) allowance.set(r.citizenId, Math.max(0, 80 - (paidByCitizen.get(r.citizenId) ?? 0)));
    const vaultByCompany = new Map(listed.map((c) => [c.id, Math.max(0, c.vaultGold)]));
    const alloc = allocateBenefitGlobal(dueRows, allowance, vaultByCompany);
    for (const r of dueRows) if (r.citizenId === citizenId) dueAllocByCompany.set(r.companyId, alloc.get(r.id) ?? 0);
  }
  const perCompany = new Map<number, CompanyBenefitView>();
  let totalBlocks = 0;
  let soonestPayoutAt: number | null = null;
  let soonestGold = 0;
  // Run38: preview allocation order == pay order (numeric company id,
  // never lexicographic C10<C2, never unspecified DB order).
  for (const c of [...listed].sort((a, b) => a.id - b.id)) {
    const ownerExcluded = c.ownerId === citizenId;
    const free = Math.max(0, heldByCompany.get(c.id) ?? 0);
    const blocks = ownerExcluded ? 0 : Math.floor(free / BLOCK_SHARES);
    const clock = ownerExcluded ? undefined : clockByCompany.get(c.id);
    const daysHeld = clock && blocks >= 1 ? Math.min(HOLD_DAYS, today - clock.sinceDay) : 0;
    // Honest preview: only blocks held since the cycle started pay.
    const payableBlocks = clock && clock.blocksAtStart > 0 ? Math.min(clock.blocksAtStart, blocks) : blocks;
    const payoutAt = clock && blocks >= 1 ? (clock.sinceDay + HOLD_DAYS) * DAY_MS : null;
    // Due already matured previews as the exact allocator output;
    // otherwise the next cycle's blocks (cap + vault bounded).
    const nextGold = (clock?.dueGold ?? 0) > 0
      ? Math.min(dueAllocByCompany.get(c.id) ?? 0, capLeft)
      : Math.min(payableBlocks * GOLD_PER_BLOCK, capLeft, Math.max(0, c.vaultGold));
    capLeft -= nextGold;
    perCompany.set(c.id, {
      ownerExcluded,
      freeShares: free,
      blocks,
      daysHeld,
      daysTotal: HOLD_DAYS,
      nextPayoutGold: nextGold,
      payoutAt,
      dueGold: clock?.dueGold ?? 0,
    });
    if (!ownerExcluded && blocks >= 1) {
      totalBlocks += blocks;
      if (payoutAt !== null && (soonestPayoutAt === null || payoutAt < soonestPayoutAt)) {
        soonestPayoutAt = payoutAt;
        soonestGold = nextGold;
      } else if (payoutAt !== null && payoutAt === soonestPayoutAt) {
        soonestGold += nextGold;
      }
    }
  }
  return { perCompany, summary: { totalBlocks, soonestPayoutAt, soonestGold } };
}
