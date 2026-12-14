// Perdagangan — direct citizen-to-citizen trading, fully server-side,
// modelled on Torn's Trade system (wiki.torn.com, "Trade"): two NAMED
// citizens exchange gold, KNC, company shares and items directly, as the
// named-counterparty counterpart to the anonymous Pasar pemain listings
// and the Bursa/KNC order books.
//
// Flow (Torn): (1) the initiator creates an offer naming BOTH sides'
// contents; (2) the counterparty accepts (Terima) → the offer locks and
// neither side can change contents; (3) the initiator gives the final
// confirmation (Konfirmasi akhir) → both sides swap atomically; (4) either
// side can cancel (Batalkan) any time before the final confirmation, and
// the counterparty can reject (Tolak) instead of accepting.
//
// Escrow: the initiator's side is held in escrow at creation (deducted
// from their balances/holdings/inventory, exactly like the Bursa/KNC
// books hold theirs); the counterparty's side is escrowed when they
// accept. Cancel / reject / expiry refunds every escrowed side in full.
// Expiry is 6 hours after creation (Torn's limit), resolved lazily by
// settleExpiredTrades() inside settleAll on the first action/snapshot
// after the deadline — with a Chronicle event, never silently.
//
// TAX DECISION (explicit): direct trades carry NO tax. This is barter
// between two named citizens, unlike the anonymous 5% Pasar sales tax and
// the 1% Bursa tax. Trader Pass does NOT apply here: it halves market /
// order-book tax, and with a 0% rate there is nothing to halve.

import { and, eq, gte, sql } from "drizzle-orm";
import * as schema from "./schema";
import { ITEMS, changeInventory, creditViaLedger, debitInventory, faultPoint, getInventory, logEvent, commitPayoutIntent, commitStmt, recordPayoutIntent, fundAndCommit, type Citizen, type Db } from "./game";
import { gameDay } from "./missions";

// ---------------- Constants ----------------

export const TRADE_TTL_MS = 6 * 3600_000; // tawaran hidup 6 jam (batas Torn)
export const MAX_ACTIVE_OFFERS = 3; // tawaran aktif (menunggu/terkunci) per arah per warga
export const FOUNDER_LOCKED_SHARES = 510; // saham pendiri terkunci — sama seperti di Bursa

export type TradeStatus = "pending" | "accepted-locked" | "completed" | "cancelled" | "rejected" | "expired";
export type TradeOfferRow = typeof schema.tradeOffers.$inferSelect;

export function isActiveStatus(status: string): boolean {
  return status === "pending" || status === "accepted-locked";
}

// ---------------- Offer contents ----------------

export interface TradeSide {
  gold: number;
  kncMilli: number;
  shares: { companyId: number; qty: number }[];
  items: { item: string; qty: number }[];
}

export const emptySide = (): TradeSide => ({ gold: 0, kncMilli: 0, shares: [], items: [] });

export function sideIsEmpty(side: TradeSide): boolean {
  return side.gold <= 0 && side.kncMilli <= 0 && side.shares.length === 0 && side.items.length === 0;
}

/**
 * Normalises a client-supplied side: merges duplicate share/item lines,
 * drops non-positive quantities, and floors everything to integers. The
 * result is what gets stored, escrowed and displayed — validation against
 * real holdings happens separately in validateSide().
 */
export function normalizeSide(raw: {
  gold: number;
  kncMilli: number;
  shares: { companyId: number; qty: number }[];
  items: { item: string; qty: number }[];
}): TradeSide {
  const shares = new Map<number, number>();
  for (const s of raw.shares) {
    const qty = Math.floor(s.qty);
    if (s.companyId > 0 && qty > 0) shares.set(s.companyId, (shares.get(s.companyId) ?? 0) + qty);
  }
  const items = new Map<string, number>();
  for (const it of raw.items) {
    const qty = Math.floor(it.qty);
    // Run 27: canonicalise case/space BEFORE merging so
    // [{Senjata,10},{"senjata ",10}] aggregates to 20 and is
    // validated against real stock as one line (no duplicate mint).
    const key = typeof it.item === "string" ? it.item.trim().toLowerCase().replace(/\s+/g, "") : "";
    if (key && qty > 0) items.set(key, (items.get(key) ?? 0) + qty);
  }
  return {
    gold: Math.max(0, Math.floor(raw.gold)),
    kncMilli: Math.max(0, Math.floor(raw.kncMilli)),
    shares: [...shares.entries()].map(([companyId, qty]) => ({ companyId, qty })).sort((a, b) => a.companyId - b.companyId),
    items: [...items.entries()].map(([item, qty]) => ({ item, qty })).sort((a, b) => a.item.localeCompare(b.item)),
  };
}

export function parseSide(json: string): TradeSide {
  try {
    const raw = JSON.parse(json) as Partial<TradeSide>;
    return normalizeSide({
      gold: typeof raw.gold === "number" ? raw.gold : 0,
      kncMilli: typeof raw.kncMilli === "number" ? raw.kncMilli : 0,
      shares: Array.isArray(raw.shares) ? raw.shares : [],
      items: Array.isArray(raw.items) ? raw.items : [],
    });
  } catch {
    return emptySide();
  }
}

/** "50 gold + 2,5 KNC + 10 saham PT Sinar + 3 × Senjata" — or the gift wording. */
export function describeSide(
  side: TradeSide,
  companyName: (id: number) => string,
  itemName: (key: string) => string,
): string {
  const parts: string[] = [];
  if (side.gold > 0) parts.push(`${side.gold} gold`);
  if (side.kncMilli > 0) parts.push(`${(side.kncMilli / 1000).toLocaleString("id-ID")} KNC`);
  for (const s of side.shares) parts.push(`${s.qty} saham ${companyName(s.companyId)}`);
  for (const it of side.items) parts.push(`${it.qty} × ${itemName(it.item)}`);
  return parts.length > 0 ? parts.join(" + ") : "tidak ada apa-apa (sisi hadiah)";
}

// ---------------- Holdings helpers ----------------

export async function sharesOf(db: Db, citizenId: number, companyId: number): Promise<number> {
  const [h] = await db
    .select()
    .from(schema.shareHoldings)
    .where(and(eq(schema.shareHoldings.citizenId, citizenId), eq(schema.shareHoldings.companyId, companyId)));
  return h?.qty ?? 0;
}

async function adjustShares(db: Db, citizenId: number, companyId: number, delta: number, stampAcquisition = false): Promise<void> {
  // Run 32 (reports 05 B2 / 07 B2): delta updates only — the old
  // absolute read-modify-write let two escrows overcommit one holding.
  if (delta > 0) {
    await db.insert(schema.shareHoldings)
      .values({ citizenId, companyId, qty: delta, acquiredDay: stampAcquisition ? gameDay() : 0 })
      .onConflictDoUpdate({
        target: [schema.shareHoldings.citizenId, schema.shareHoldings.companyId],
        set: stampAcquisition
          ? { qty: sql`${schema.shareHoldings.qty} + ${delta}`, acquiredDay: gameDay() }
          : { qty: sql`${schema.shareHoldings.qty} + ${delta}` },
      });
  } else if (delta < 0) {
    await db.update(schema.shareHoldings)
      .set({ qty: sql`${schema.shareHoldings.qty} + ${delta}` })
      .where(and(eq(schema.shareHoldings.citizenId, citizenId), eq(schema.shareHoldings.companyId, companyId)));
  }
}

/**
 * Validates one side against the citizen's REAL holdings right now.
 * `who` is the Indonesian label used in the honest rejection ("Kamu" /
 * the counterparty's name). Returns an error string, or null when the
 * side is fully coverable. Shares must belong to IPO'd companies, and a
 * founder's 510 locked shares never count as available — the same lock
 * the Bursa enforces.
 */
export async function validateSide(db: Db, citizen: Citizen, side: TradeSide, who: string): Promise<string | null> {
  // Run 28 post-merge caps: 8x1000 duplicate share lines aggregate
  // to 8000 and must be rejected, not validated line-by-line.
  for (const s of side.shares) if (s.qty > 1000) return `Saham satu perusahaan maks 1.000 lembar per tawaran (tergabung ${s.qty}).`;
  for (const it of side.items) if (it.qty > 100000) return `Barang satu jenis maks 100.000 per tawaran (tergabung ${it.qty}).`;
  if (side.gold > 1000000 || side.kncMilli > 100000000) return "Sisi tawaran melebihi batas gold/KNC per tawaran.";
  if (side.gold > citizen.gold) {
    return `${who} tidak punya cukup gold: tawaran meminta ${side.gold} gold, yang tersedia ${citizen.gold} gold.`;
  }
  if (side.kncMilli > citizen.kncMilli) {
    return `${who} tidak punya cukup KNC: tawaran meminta ${(side.kncMilli / 1000).toLocaleString("id-ID")} KNC, yang tersedia ${(citizen.kncMilli / 1000).toLocaleString("id-ID")} KNC.`;
  }
  for (const s of side.shares) {
    const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, s.companyId));
    if (!company) return `Perusahaan #${s.companyId} tidak ditemukan.`;
    if (company.ipo !== 1) return `${company.name} bukan perusahaan IPO — hanya saham perusahaan yang sudah IPO yang bisa diperdagangkan langsung.`;
    const held = await sharesOf(db, citizen.id, s.companyId);
    const locked = company.ownerId === citizen.id ? FOUNDER_LOCKED_SHARES : 0;
    if (held - locked < s.qty) {
      return `${who} tidak punya cukup saham ${company.name}: tawaran meminta ${s.qty} lembar, yang bisa dilepas ${Math.max(0, held - locked)} lembar${locked ? ` (${held} dipegang, ${locked} terkunci milik pendiri)` : ""}.`;
    }
  }
  if (side.items.length > 0) {
    const inv = await getInventory(db, citizen.id);
    for (const it of side.items) {
      if (!(it.item in ITEMS)) return `Barang "${it.item}" tidak dikenal.`;
      const held = inv[it.item] ?? 0;
      if (held < it.qty) {
        return `${who} tidak punya cukup ${ITEMS[it.item]!.name}: tawaran meminta ${it.qty}, yang tersedia ${held}.`;
      }
    }
  }
  return null;
}

/**
 * Moves one side's contents out of (sign −1, into escrow) or into
 * (sign +1, refund/delivery) a citizen's balances. Callers MUST have
 * validated first — deductions here are exact, never clamped.
 */
export async function applySide(db: Db, citizenId: number, side: TradeSide, sign: 1 | -1, stampAcquisition = false): Promise<void> {
  if (sign === 1) {
    if (side.gold !== 0 || side.kncMilli !== 0) {
      await db.update(schema.citizens)
        .set({ gold: sql`${schema.citizens.gold} + ${side.gold}`, kncMilli: sql`${schema.citizens.kncMilli} + ${side.kncMilli}` })
        .where(eq(schema.citizens.id, citizenId));
    }
    for (const s of side.shares) await adjustShares(db, citizenId, s.companyId, s.qty, stampAcquisition);
    for (const it of side.items) await changeInventory(db, citizenId, it.item, it.qty);
    return;
  }
  // Run 32 (reports 05 B2 / 07 B2-B3): escrow debit is CONDITIONAL per
  // leg (gold+KNC one statement, shares incl. founder lock, items via
  // debitInventory). Any leg matching 0 rows compensates the legs
  // already taken and throws — two accepts can never escrow 1.200
  // against 1.000, and the 510 founder lock holds inside the debit.
  const done: (() => Promise<void>)[] = [];
  try {
    if (side.gold !== 0 || side.kncMilli !== 0) {
      const rows = await db.update(schema.citizens)
        .set({ gold: sql`${schema.citizens.gold} - ${side.gold}`, kncMilli: sql`${schema.citizens.kncMilli} - ${side.kncMilli}` })
        .where(and(eq(schema.citizens.id, citizenId), gte(schema.citizens.gold, side.gold), gte(schema.citizens.kncMilli, side.kncMilli)))
        .returning({ id: schema.citizens.id });
      if (rows.length === 0) throw new Error("Saldo gold/KNC tidak lagi mencukupi untuk escrow perdagangan ini.");
      done.push(async () => {
        await db.update(schema.citizens)
          .set({ gold: sql`${schema.citizens.gold} + ${side.gold}`, kncMilli: sql`${schema.citizens.kncMilli} + ${side.kncMilli}` })
          .where(eq(schema.citizens.id, citizenId));
      });
    }
    for (const s of side.shares) {
      const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, s.companyId));
      const locked = company && company.ownerId === citizenId ? FOUNDER_LOCKED_SHARES : 0;
      const rows = await db.update(schema.shareHoldings)
        .set({ qty: sql`${schema.shareHoldings.qty} - ${s.qty}` })
        .where(and(eq(schema.shareHoldings.citizenId, citizenId), eq(schema.shareHoldings.companyId, s.companyId),
          gte(schema.shareHoldings.qty, s.qty + locked)))
        .returning({ id: schema.shareHoldings.id });
      if (rows.length === 0) throw new Error(`Saham perusahaan #${s.companyId} tidak lagi mencukupi untuk escrow perdagangan ini.`);
      const qty = s.qty; const companyId = s.companyId;
      done.push(async () => { await adjustShares(db, citizenId, companyId, qty); });
    }
    for (const it of side.items) {
      const ok = await debitInventory(db, citizenId, it.item, it.qty);
      if (!ok) throw new Error(`${ITEMS[it.item]?.name ?? it.item} tidak lagi mencukupi untuk escrow perdagangan ini.`);
      const qty = it.qty; const item = it.item;
      done.push(async () => { await changeInventory(db, citizenId, item, qty); });
    }
  } catch (err) {
    for (const undo of done.reverse()) await undo();
    throw err;
  }
}

/**
 * Refunds every escrowed side of an offer that ends without completing:
 * the initiator's side always (escrowed at creation), the counterparty's
 * side only when the offer had locked (escrowed at accept).
 */
// Run 28 escrow ledger: every refund/delivery side is recorded as
// payout intents (gold/KNC/shares/items) BEFORE the status CAS and
// credited via the ledger after it — crash/fault resumes exactly
// once instead of stranding or minting a side.
export async function recordSideIntents(db: Db, keyPrefix: string, citizenId: number, side: TradeSide): Promise<void> {
  if (side.gold > 0) await recordPayoutIntent(db, `${keyPrefix}:gold`, citizenId, side.gold, "gold");
  if (side.kncMilli > 0) await recordPayoutIntent(db, `${keyPrefix}:knc`, citizenId, side.kncMilli, "kncMilli");
  for (const s of side.shares) await recordPayoutIntent(db, `${keyPrefix}:shares:${s.companyId}`, citizenId, s.qty, `shares:${s.companyId}`);
  for (const it of side.items) await recordPayoutIntent(db, `${keyPrefix}:item:${it.item}`, citizenId, it.qty, `item:${it.item}`);
}

/**
 * Run35 B1: escrow debit leg-by-leg, committing each leg's intent
 * immediately after that leg debits. Committed intent therefore
 * means "this leg was actually debited" — a stale-claim takeover
 * refunds committed legs only and voids uncommitted (claim-without-
 * debit) legs, so takeover can never mint. Partial debit refunds
 * exactly the debited legs.
 */
export async function debitSideWithLegCommits(db: Db, keyPrefix: string, citizenId: number, side: TradeSide): Promise<void> {
  await recordSideIntents(db, keyPrefix, citizenId, side);
  // Run36: debit + leg-intent commit in ONE batch per leg. The old
  // applySide-then-commit pair left a crash window where a leg was
  // debited but uncommitted, so a stale-claim takeover voided it and
  // burned the escrow. Now committed <=> debited, atomically; a
  // partial side refunds exactly its committed legs, never mints.
  const legs: { stmt: unknown; keys: string[]; label: string }[] = [];
  if (side.gold > 0 || side.kncMilli > 0) {
    legs.push({
      stmt: db.update(schema.citizens)
        .set({ gold: sql`${schema.citizens.gold} - ${side.gold}`, kncMilli: sql`${schema.citizens.kncMilli} - ${side.kncMilli}` })
        .where(and(eq(schema.citizens.id, citizenId), gte(schema.citizens.gold, side.gold), gte(schema.citizens.kncMilli, side.kncMilli)))
        .returning({ id: schema.citizens.id }),
      keys: [...(side.gold > 0 ? [`${keyPrefix}:gold`] : []), ...(side.kncMilli > 0 ? [`${keyPrefix}:knc`] : [])],
      label: "Saldo gold/KNC tidak lagi mencukupi untuk escrow perdagangan ini.",
    });
  }
  for (const sh of side.shares) {
    const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, sh.companyId));
    const locked = company && company.ownerId === citizenId ? FOUNDER_LOCKED_SHARES : 0;
    legs.push({
      stmt: db.update(schema.shareHoldings)
        .set({ qty: sql`${schema.shareHoldings.qty} - ${sh.qty}` })
        .where(and(eq(schema.shareHoldings.citizenId, citizenId), eq(schema.shareHoldings.companyId, sh.companyId), gte(schema.shareHoldings.qty, sh.qty + locked)))
        .returning({ id: schema.shareHoldings.id }),
      keys: [`${keyPrefix}:shares:${sh.companyId}`],
      label: `Saham perusahaan #${sh.companyId} tidak lagi mencukupi untuk escrow perdagangan ini.`,
    });
  }
  for (const it of side.items) {
    legs.push({
      stmt: db.update(schema.inventory)
        .set({ qty: sql`${schema.inventory.qty} - ${it.qty}` })
        .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, it.item), gte(schema.inventory.qty, it.qty)))
        .returning({ citizenId: schema.inventory.citizenId }),
      keys: [`${keyPrefix}:item:${it.item}`],
      label: `${ITEMS[it.item]?.name ?? it.item} tidak lagi mencukupi untuk escrow perdagangan ini.`,
    });
  }
  for (const leg of legs) {
    const results = await db.batch([leg.stmt, ...leg.keys.map((k) => commitStmt(db, k))] as never) as unknown[];
    if ((results[0] as unknown[]).length === 0) throw new Error(leg.label);
  }
}

export async function creditSideIntents(db: Db, keyPrefix: string, citizenId: number, side: TradeSide): Promise<void> {
  if (side.gold > 0) await creditViaLedger(db, `${keyPrefix}:gold`, citizenId, side.gold, "gold");
  if (side.kncMilli > 0) await creditViaLedger(db, `${keyPrefix}:knc`, citizenId, side.kncMilli, "kncMilli");
  for (const s of side.shares) await creditViaLedger(db, `${keyPrefix}:shares:${s.companyId}`, citizenId, s.qty, `shares:${s.companyId}`);
  for (const it of side.items) await creditViaLedger(db, `${keyPrefix}:item:${it.item}`, citizenId, it.qty, `item:${it.item}`);
}
export async function commitSideIntents(db: Db, keyPrefix: string, side: TradeSide): Promise<void> {
  if (side.gold > 0) await commitPayoutIntent(db, `${keyPrefix}:gold`);
  if (side.kncMilli > 0) await commitPayoutIntent(db, `${keyPrefix}:knc`);
  for (const s of side.shares) await commitPayoutIntent(db, `${keyPrefix}:shares:${s.companyId}`);
  for (const it of side.items) await commitPayoutIntent(db, `${keyPrefix}:item:${it.item}`);
}
export function sideIntentKeys(keyPrefix: string, side: TradeSide): string[] {
  const keys: string[] = [];
  if (side.gold > 0) keys.push(`${keyPrefix}:gold`);
  if (side.kncMilli > 0) keys.push(`${keyPrefix}:knc`);
  for (const sh of side.shares) keys.push(`${keyPrefix}:shares:${sh.companyId}`);
  for (const it of side.items) keys.push(`${keyPrefix}:item:${it.item}`);
  return keys;
}
export function refundIntentKeys(offer: TradeOfferRow): string[] {
  const keys = sideIntentKeys(`trade:${offer.id}:refund:${offer.initiatorId}`, parseSide(offer.initiatorOfferJson));
  if (offer.status === "accepted-locked") keys.push(...sideIntentKeys(`trade:${offer.id}:refund:${offer.counterpartyId}`, parseSide(offer.counterpartyOfferJson)));
  return keys;
}
export async function commitRefundIntents(db: Db, offer: TradeOfferRow): Promise<void> {
  await commitSideIntents(db, `trade:${offer.id}:refund:${offer.initiatorId}`, parseSide(offer.initiatorOfferJson));
  if (offer.status === "accepted-locked") {
    await commitSideIntents(db, `trade:${offer.id}:refund:${offer.counterpartyId}`, parseSide(offer.counterpartyOfferJson));
  }
}
export async function recordRefundIntents(db: Db, offer: TradeOfferRow): Promise<void> {
  await recordSideIntents(db, `trade:${offer.id}:refund:${offer.initiatorId}`, offer.initiatorId, parseSide(offer.initiatorOfferJson));
  if (offer.status === "accepted-locked") {
    await recordSideIntents(db, `trade:${offer.id}:refund:${offer.counterpartyId}`, offer.counterpartyId, parseSide(offer.counterpartyOfferJson));
  }
}
export async function refundEscrow(db: Db, offer: TradeOfferRow): Promise<void> {
  await recordRefundIntents(db, offer);
  await creditSideIntents(db, `trade:${offer.id}:refund:${offer.initiatorId}`, offer.initiatorId, parseSide(offer.initiatorOfferJson));
  if (offer.status === "accepted-locked") {
    await creditSideIntents(db, `trade:${offer.id}:refund:${offer.counterpartyId}`, offer.counterpartyId, parseSide(offer.counterpartyOfferJson));
  }
}

export async function loadOffer(db: Db, offerId: number): Promise<TradeOfferRow | null> {
  const [offer] = await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.id, offerId));
  return offer ?? null;
}

/** Active (pending + locked) offers in one direction for one citizen. */
export async function activeOffersOf(db: Db, citizenId: number, direction: "outgoing" | "incoming"): Promise<TradeOfferRow[]> {
  const rows = await db
    .select()
    .from(schema.tradeOffers)
    .where(eq(direction === "outgoing" ? schema.tradeOffers.initiatorId : schema.tradeOffers.counterpartyId, citizenId));
  return rows.filter((r) => isActiveStatus(r.status));
}

// ---------------- Lazy expiry ----------------

/**
 * Expires every active offer whose 6-hour deadline has passed: escrow is
 * refunded in full to both owners and a Chronicle event records it. Runs
 * inside settleAll, so the first action/snapshot after the deadline
 * resolves it — the panel copy says exactly this.
 */
export async function settleExpiredTrades(db: Db): Promise<void> {
  const nowMs = Date.now();
  const rows = await db.select().from(schema.tradeOffers);
  for (const offer of rows) {
    if (!isActiveStatus(offer.status) || offer.expiresAt > nowMs) continue;
    await recordRefundIntents(db, offer);
    const [claimedRows] = await fundAndCommit(db, [
      db.update(schema.tradeOffers)
        .set({ status: "expired" })
        .where(and(eq(schema.tradeOffers.id, offer.id), eq(schema.tradeOffers.status, offer.status)))
        .returning({ id: schema.tradeOffers.id }),
    ], refundIntentKeys(offer));
    if ((claimedRows as { id: number }[]).length === 0) continue;
    await faultPoint(db, "trade.afterCas");
    await refundEscrow(db, offer);
    const citizenRows = await db.select().from(schema.citizens);
    const nameOf = (id: number) => citizenRows.find((c) => c.id === id)?.name ?? "Seorang warga";
    await logEvent(
      db,
      "trade",
      `Tawaran dagang #${offer.id} dari ${nameOf(offer.initiatorId)} ke ${nameOf(offer.counterpartyId)} kedaluwarsa setelah 6 jam — semua isi escrow dikembalikan penuh ke pemiliknya.`,
      offer.initiatorId,
      { tradeId: offer.id },
    );
  }
}

// ---------------- getWorld view ----------------

/** Indonesian countdown text, mirroring the client's timeLeft format. */
export function expiresText(expiresAt: number, nowMs: number): string {
  const diff = expiresAt - nowMs;
  if (diff <= 0) return "berakhir";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins} mnt`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} jam ${mins % 60} mnt`;
  return `${Math.floor(hrs / 24)} hari ${hrs % 24} jam`;
}

export async function tradingView(db: Db, citizenId: number, nowMs: number) {
  const citizenRows = await db.select().from(schema.citizens);
  const companyRows = await db.select().from(schema.companies);
  const nameOf = (id: number | null) => citizenRows.find((c) => c.id === id)?.name ?? null;
  const companyName = (id: number) => companyRows.find((c) => c.id === id)?.name ?? `Perusahaan #${id}`;
  const itemName = (key: string) => ITEMS[key]?.name ?? key;

  const sideView = (side: TradeSide) => ({
    gold: side.gold,
    knc: side.kncMilli / 1000,
    shares: side.shares.map((s) => ({ companyId: s.companyId, companyName: companyName(s.companyId), qty: s.qty })),
    items: side.items.map((it) => ({ item: it.item, itemName: itemName(it.item), qty: it.qty })),
    empty: sideIsEmpty(side),
  });

  const rows = await db.select().from(schema.tradeOffers);
  const mine = rows.filter((r) => r.initiatorId === citizenId || r.counterpartyId === citizenId);
  const offerView = (o: TradeOfferRow) => ({
    id: o.id,
    initiatorId: o.initiatorId,
    initiatorName: nameOf(o.initiatorId),
    counterpartyId: o.counterpartyId,
    counterpartyName: nameOf(o.counterpartyId),
    role: o.initiatorId === citizenId ? ("initiator" as const) : ("counterparty" as const),
    initiatorOffer: sideView(parseSide(o.initiatorOfferJson)),
    counterpartyOffer: sideView(parseSide(o.counterpartyOfferJson)),
    status: o.status,
    locked: o.status === "accepted-locked",
    createdAt: o.createdAt,
    expiresAt: o.expiresAt,
    expiresText: isActiveStatus(o.status) ? expiresText(o.expiresAt, nowMs) : "",
    acceptedAt: o.acceptedAt,
    completedAt: o.completedAt,
    // Who must act next: pending waits on the counterparty (Terima/Tolak),
    // locked waits on the initiator (Konfirmasi akhir).
    nextActor: o.status === "pending" ? ("counterparty" as const) : o.status === "accepted-locked" ? ("initiator" as const) : null,
  });

  const byDirection = (list: TradeOfferRow[]) => {
    const active = list.filter((r) => isActiveStatus(r.status)).sort((a, b) => b.id - a.id);
    const done = list.filter((r) => !isActiveStatus(r.status)).sort((a, b) => b.id - a.id).slice(0, 6);
    return [...active, ...done].map(offerView);
  };

  const outgoing = mine.filter((r) => r.initiatorId === citizenId);
  const incoming = mine.filter((r) => r.counterpartyId === citizenId);
  return {
    maxActive: MAX_ACTIVE_OFFERS,
    ttlHours: TRADE_TTL_MS / 3600_000,
    pendingOutgoing: outgoing.filter((r) => isActiveStatus(r.status)).length,
    pendingIncoming: incoming.filter((r) => isActiveStatus(r.status)).length,
    tradesCompleted: mine.filter((r) => r.status === "completed").length,
    incoming: byDirection(incoming),
    outgoing: byDirection(outgoing),
    serverNow: nowMs,
  };
}
