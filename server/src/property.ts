// Properti (property) — fully server-side, adapted from Torn's Property /
// Estate Agency model (https://wiki.torn.com/w/index.php?title=Property&oldid=11539):
// tiered houses bought from the Estate Agency ("Agen Properti"), a daily
// upkeep charged against the daily rent, resale to the agent at 75% of the
// purchase price, and a player-to-player market — here an auction house
// with escrowed bids instead of Torn's direct listings. All gold is
// fictional game currency; there is no real money anywhere.
//
// Deliberate non-adaptation: Torn properties raise the Happy cap. Here
// they do NOT — the Happy cap stays 100 for everyone (the header bar and
// the Warga tab explainer say so, and nothing in this module touches
// happy). Property value here is purely economic: daily net rent, net
// worth on the Papan Peringkat, and achievements.
//
// Rent is claimed once per property per UTC game day (the same day number
// Misi Harian uses: floor(now / 86400000)); the claim pays rent − upkeep.
// Auctions resolve LAZILY: settlePropertyAuctions() runs inside settleAll
// on the first action/snapshot after an auction's ends_at passes.

import { and, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { gameDay } from "./missions";
import { creditViaLedger, recordPayoutIntent, faultPoint, logEvent, fundAndCommit, voidPayoutIntentForce, type Db } from "./game";
import { bumpAchievement } from "./achievements";

// ---------------- Catalog (Agen Properti) ----------------

export interface PropertyTier {
  key: string;
  name: string;
  price: number; // gold to buy from the Agen
  rent: number; // gross gold per day
  upkeep: number; // gold per day, charged against the rent claim
}

// The starting home: value 0, no rent, never sellable, never auctionable.
// It is not a properties row — propertyView synthesises it.
export const GUBUK: PropertyTier = { key: "gubuk", name: "Gubuk", price: 0, rent: 0, upkeep: 0 };

export const PROPERTY_CATALOG: PropertyTier[] = [
  { key: "kontrakan", name: "Kontrakan", price: 200, rent: 8, upkeep: 2 },
  { key: "apartemen", name: "Apartemen", price: 500, rent: 18, upkeep: 5 },
  { key: "rumah-cluster", name: "Rumah Cluster", price: 1200, rent: 40, upkeep: 10 },
  { key: "rumah-pantai", name: "Rumah Pantai", price: 2500, rent: 80, upkeep: 20 },
  { key: "villa", name: "Villa", price: 5000, rent: 150, upkeep: 35 },
  { key: "penthouse", name: "Penthouse", price: 9000, rent: 260, upkeep: 60 },
  { key: "mansion", name: "Mansion", price: 15000, rent: 420, upkeep: 100 },
  { key: "pulau-pribadi", name: "Pulau Pribadi", price: 30000, rent: 800, upkeep: 200 },
];

export function tierOf(key: string): PropertyTier | null {
  if (key === GUBUK.key) return GUBUK;
  return PROPERTY_CATALOG.find((t) => t.key === key) ?? null;
}

export const MAX_PURCHASED_PROPERTIES = 3; // per citizen, on top of the Gubuk
export const AGENT_SELL_RATE = 0.75; // sell back to the Agen: 75% of purchase price (Torn)
export const AUCTION_FEE_RATE = 0.05; // 5% of the final price, kept by the auction house
export const AUCTION_MIN_START = 10; // gold
export const AUCTION_MAX_START_MULT = 2; // start price ≤ 2× purchase price
export const AUCTION_DURATIONS_MIN = [30, 120, 720] as const; // 30 mnt / 2 jam / 12 jam

/** What the Agen pays for a property sold back instantly. */
export function agentValue(purchasePrice: number, catalogPrice?: number): number {
  // Basis is capped at the catalog price: an inflated collusive auction
  // price can never make the Agen pay out more than 75% of catalog.
  const basis = catalogPrice !== undefined ? Math.min(purchasePrice, catalogPrice) : purchasePrice;
  return Math.floor(basis * AGENT_SELL_RATE);
}

/** What the seller receives when an auction closes at `finalPrice`. */
export function auctionSellerGets(finalPrice: number): number {
  return finalPrice - Math.max(1, Math.ceil(finalPrice * AUCTION_FEE_RATE));
}

/**
 * The minimum acceptable next bid: the start price while there are no
 * bids, otherwise the highest bid + max(10 gold, 5% of the highest bid).
 */
export function minNextBid(startPrice: number, highestBid: number | null): number {
  if (highestBid === null) return startPrice;
  return highestBid + Math.max(10, Math.ceil(highestBid * 0.05));
}

// ---------------- Row helpers ----------------

export type PropertyRow = typeof schema.properties.$inferSelect;
export type PropertyAuctionRow = typeof schema.propertyAuctions.$inferSelect;

export async function ownedProperties(db: Db, citizenId: number): Promise<PropertyRow[]> {
  return db.select().from(schema.properties).where(eq(schema.properties.citizenId, citizenId));
}

/** Σ purchase price of the citizen's purchased properties (Gubuk = 0). */
export async function propertyWealth(db: Db, citizenId: number): Promise<number> {
  const rows = await ownedProperties(db, citizenId);
  return rows.reduce((sum, p) => sum + p.purchasePrice, 0);
}

/** The active auction for a property, if any (a property is in at most one). */
export async function activeAuctionOf(db: Db, propertyId: number): Promise<PropertyAuctionRow | null> {
  const rows = await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.propertyId, propertyId));
  return rows.find((a) => a.status === "active") ?? null;
}

export async function bidsOf(db: Db, auctionId: number) {
  const rows = await db.select().from(schema.propertyBids).where(eq(schema.propertyBids.auctionId, auctionId));
  return rows.sort((a, b) => b.amount - a.amount || a.id - b.id);
}


// ---------------- Lazy auction settlement ----------------

/**
 * Resolves every active auction whose ends_at has passed. Called from
 * settleAll on every action/snapshot — this is the ONLY place auctions
 * finish, and the panel says so. With bids: the highest bidder wins, the
 * property changes owner at the final price (which becomes the winner's
 * purchase price, so a later Agen sale prices off what they actually
 * paid), and the seller receives the final price minus the 5% fee. The
 * winner's gold was already escrowed at bid time, so nothing more is
 * charged. Without bids: the auction expires and the property simply
 * stays with its owner.
 */
export async function settlePropertyAuctions(db: Db): Promise<void> {
  const nowMs = Date.now();
  // Run 31 (report 04 B-2): stranded sold auctions (crash after the
  // sold CAS, before transfer/fee) are completed here exactly once:
  // asset leg transfers if the seller still holds it, fee split
  // lands if its marker is still unpaid. Seller gold itself is
  // owned by the payout ledger / resumePayouts.
  for (const sold of await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.status, "sold"))) {
    const soldPrice = sold.finalPrice ?? 0;
    if (!sold.winnerId || soldPrice <= 0) continue;
    const [sProp] = await db.select().from(schema.properties).where(eq(schema.properties.id, sold.propertyId));
    if (sProp && sProp.citizenId === sold.sellerId) {
      const sTier = tierOf(sProp.tierKey);
      const sFee = soldPrice - auctionSellerGets(soldPrice);
      const sBasis = Math.min(soldPrice, sProp.purchasePrice + sFee, sTier?.price ?? soldPrice);
      await db.update(schema.properties).set({ citizenId: sold.winnerId, purchasePrice: sBasis })
        .where(and(eq(schema.properties.id, sProp.id), eq(schema.properties.citizenId, sold.sellerId)));
    }
    const feeKey = `auction:${sold.id}:fee`;
    const [feeMarker] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, feeKey));
    if (feeMarker && feeMarker.paidAt === 0) {
      const fee = feeMarker.amount;
      const [feeSeller] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, sold.sellerId));
      const stmts: unknown[] = [];
      let countryShare = 0;
      if (feeSeller?.countryId) {
        const [sc] = await db.select().from(schema.countries).where(eq(schema.countries.id, feeSeller.countryId));
        if (sc) {
          countryShare = Math.floor((fee + (sc.taxCarryHalf ? 1 : 0)) / 2);
          stmts.push(db.update(schema.countries).set({
            treasuryGold: sql`${schema.countries.treasuryGold} + (${fee} + ${schema.countries.taxCarryHalf}) / 2`,
            taxCarryHalf: sql`(${fee} + ${schema.countries.taxCarryHalf}) % 2`,
          }).where(and(eq(schema.countries.id, sc.id), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${feeKey} AND paid_at = 0)`)));
        }
      }
      if (fee - countryShare > 0) {
        stmts.push(db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${fee - countryShare}` })
          .where(and(eq(schema.world.id, 1), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${feeKey} AND paid_at = 0)`)));
      }
      stmts.push(db.update(schema.payoutLedger).set({ paidAt: nowMs })
        .where(and(eq(schema.payoutLedger.ledgerKey, feeKey), eq(schema.payoutLedger.paidAt, 0))));
      await db.batch(stmts as never);
    }
  }
  // Run 43 (report 04 B-1/B-2): terminal auction => escrow 0. A
  // cancelled/expired auction still holding a top bid with no refund
  // intent (cancel∥bid race legacy rows) refunds the top bidder
  // exactly once via the idempotent refund ledger key.
  for (const term of await db.select().from(schema.propertyAuctions)) {
    if (term.status !== "cancelled" && term.status !== "expired") continue;
    const termBids = await bidsOf(db, term.id);
    const termTop = termBids[0];
    if (!termTop) continue;
    const refundKey = `auction:${term.id}:refund`;
    const [existing] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, refundKey));
    if (existing && existing.paidAt > 0) continue;
    if (!existing) {
      await recordPayoutIntent(db, refundKey, termTop.citizenId, termTop.amount, "gold");
      const [claimed] = await fundAndCommit(db, [
        db.update(schema.propertyAuctions).set({ resolvedAt: sql`${schema.propertyAuctions.resolvedAt}` })
          .where(and(eq(schema.propertyAuctions.id, term.id), eq(schema.propertyAuctions.status, term.status),
            sql`EXISTS (SELECT 1 FROM property_bids WHERE id = ${termTop.id} AND amount = ${termTop.amount})`))
          .returning({ id: schema.propertyAuctions.id }),
      ], [refundKey]);
      if ((claimed as { id: number }[]).length === 0) continue;
    }
    await creditViaLedger(db, refundKey, termTop.citizenId, termTop.amount, "gold");
  }
  const active = await db.select().from(schema.propertyAuctions).where(eq(schema.propertyAuctions.status, "active"));
  for (const auction of active) {
    if (auction.endsAt > nowMs) continue;
    const [prop] = await db.select().from(schema.properties).where(eq(schema.properties.id, auction.propertyId));
    const tier = prop ? tierOf(prop.tierKey) : null;
    const tierName = tier?.name ?? "properti";
    const [seller] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, auction.sellerId));
    const sellerName = seller?.name ?? "Seorang warga";
    const bids = await bidsOf(db, auction.id);
    const top = bids[0];

    if (!prop || !top) {
      if (!prop && top) await recordPayoutIntent(db, `auction:${auction.id}:refund`, top.citizenId, top.amount, "gold");
      const [claimedRows] = await fundAndCommit(db, [
        db.update(schema.propertyAuctions)
          .set({ status: "expired", resolvedAt: nowMs })
          .where(and(eq(schema.propertyAuctions.id, auction.id), eq(schema.propertyAuctions.status, "active"), sql`${schema.propertyAuctions.endsAt} <= ${nowMs}`))
          .returning({ id: schema.propertyAuctions.id }),
      ], !prop && top ? [`auction:${auction.id}:refund`] : []);
      if ((claimedRows as { id: number }[]).length === 0) continue;
      if (!prop && top) { await faultPoint(db, "auction.afterCas"); await creditViaLedger(db, `auction:${auction.id}:refund`, top.citizenId, top.amount, "gold"); }
      if (prop) {
        await logEvent(
          db,
          "property-auction",
          `Lelang ${tierName} milik ${sellerName} berakhir tanpa satu pun tawaran — properti kembali ke pemiliknya.`,
          auction.sellerId,
          { auctionId: auction.id },
        );
      }
      continue;
    }

    const finalPrice = top.amount;
    // Cap + one-per-tier enforced at settlement too: a winner who filled
    // their slots meanwhile gets the escrow back, property stays.
    const winnerProps = await ownedProperties(db, top.citizenId);
    if (winnerProps.length >= MAX_PURCHASED_PROPERTIES || winnerProps.some((x) => x.tierKey === prop.tierKey)) {
      await recordPayoutIntent(db, `auction:${auction.id}:refund`, top.citizenId, top.amount, "gold");
      const [claimedRows] = await fundAndCommit(db, [
        db.update(schema.propertyAuctions).set({ status: "expired", resolvedAt: nowMs }).where(and(eq(schema.propertyAuctions.id, auction.id), eq(schema.propertyAuctions.status, "active"), sql`${schema.propertyAuctions.endsAt} <= ${nowMs}`)).returning({ id: schema.propertyAuctions.id }),
      ], [`auction:${auction.id}:refund`]);
      if ((claimedRows as { id: number }[]).length > 0) {
        await faultPoint(db, "auction.afterCas");
        await creditViaLedger(db, `auction:${auction.id}:refund`, top.citizenId, top.amount, "gold");
        await logEvent(db, "property-auction", `Lelang ${tierName} batal di penyelesaian: pemenang sudah penuh slotnya — escrow ${top.amount} gold dikembalikan penuh.`, top.citizenId, { auctionId: auction.id });
      }
      continue;
    }
    // Seller must still own the property at settlement (Run 21).
    if (prop.citizenId !== auction.sellerId) {
      await recordPayoutIntent(db, `auction:${auction.id}:refund`, top.citizenId, top.amount, "gold");
      const [claimedRows] = await fundAndCommit(db, [
        db.update(schema.propertyAuctions).set({ status: "expired", resolvedAt: nowMs }).where(and(eq(schema.propertyAuctions.id, auction.id), eq(schema.propertyAuctions.status, "active"), sql`${schema.propertyAuctions.endsAt} <= ${nowMs}`)).returning({ id: schema.propertyAuctions.id }),
      ], [`auction:${auction.id}:refund`]);
      if ((claimedRows as { id: number }[]).length > 0) {
        await faultPoint(db, "auction.afterCas");
        await creditViaLedger(db, `auction:${auction.id}:refund`, top.citizenId, top.amount, "gold");
        await logEvent(db, "property-auction", `Lelang ${tierName} batal di penyelesaian: properti bukan milik penjual lagi — escrow ${top.amount} gold dikembalikan penuh.`, top.citizenId, { auctionId: auction.id });
      }
      continue;
    }
    const sellerGets = auctionSellerGets(finalPrice);
    // Run 28: seller intent BEFORE the CAS claim. Run 31: fee marker
    // (committed=0, resume never pays it) so the fee split is
    // resumable by the stranded-sold sweep above.
    await recordPayoutIntent(db, `auction:${auction.id}:seller`, auction.sellerId, sellerGets, "gold");
    const feeTotal = finalPrice - sellerGets;
    if (feeTotal > 0) {
      await db.insert(schema.payoutLedger).values({
        ledgerKey: `auction:${auction.id}:fee`, citizenId: auction.sellerId, amount: feeTotal,
        currency: "gold", paidAt: 0, committed: 0, createdAt: nowMs,
      }).onConflictDoNothing();
    }
    // Run 24 wash-basis close: winner basis can never exceed what the
    // seller's basis plus the auction fee justifies (nor catalog).
    const newBasis = Math.min(finalPrice, prop.purchasePrice + feeTotal, tier?.price ?? finalPrice);
    // Run 31 (report 04 B-2): asset transfer evidence-guarded on the
    // auction still active + seller still owning, CAS LAST in the
    // same batch as the seller commit. Crash can no longer strand
    // gold-without-property or property-without-gold.
    const soldBatchResults = await fundAndCommit(db, [
      db.update(schema.properties)
        .set({ citizenId: top.citizenId, purchasePrice: newBasis, lastRentDay: prop.lastRentDay })
        .where(and(eq(schema.properties.id, prop.id), eq(schema.properties.citizenId, auction.sellerId),
          sql`EXISTS (SELECT 1 FROM property_auctions WHERE id = ${auction.id} AND status = 'active' AND ends_at <= ${nowMs})`,
          sql`EXISTS (SELECT 1 FROM property_bids WHERE id = ${top.id} AND amount = ${top.amount}) AND NOT EXISTS (SELECT 1 FROM property_bids WHERE auction_id = ${auction.id} AND amount > ${top.amount})`)),
      db.update(schema.propertyAuctions)
        .set({ status: "sold", winnerId: top.citizenId, finalPrice, resolvedAt: nowMs })
        .where(and(eq(schema.propertyAuctions.id, auction.id), eq(schema.propertyAuctions.status, "active"), sql`${schema.propertyAuctions.endsAt} <= ${nowMs}`,
          sql`EXISTS (SELECT 1 FROM property_bids WHERE id = ${top.id} AND amount = ${top.amount}) AND NOT EXISTS (SELECT 1 FROM property_bids WHERE auction_id = ${auction.id} AND amount > ${top.amount})`))
        .returning({ id: schema.propertyAuctions.id }),
    ], [`auction:${auction.id}:seller`]);
    if ((soldBatchResults[1] as { id: number }[]).length === 0) {
      // Run 43: CAS lost to a newer bid / anti-snipe extension — the
      // uncommitted seller+fee intents priced off the old top must not
      // wedge the next settle (key reuse with a different amount).
      await voidPayoutIntentForce(db, `auction:${auction.id}:seller`);
      await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, `auction:${auction.id}:fee`), eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0)));
      continue;
    }
    await faultPoint(db, "auction.afterSoldCasBeforeTransfer");
    await faultPoint(db, "auction.afterCas");
    // Run 30 (report 04 F-1): auction fee split lands in the SAME
    // batch as the seller credit+stamp — crash can no longer burn
    // the fee after the seller is paid (status already sold).
    const fee = finalPrice - sellerGets;
    const feeStmts: unknown[] = [];
    const feeKey = `auction:${auction.id}:fee`;
    if (fee > 0) {
      let countryShare = 0;
      if (seller?.countryId) {
        const [sc] = await db.select().from(schema.countries).where(eq(schema.countries.id, seller.countryId));
        if (sc) {
          countryShare = Math.floor((fee + (sc.taxCarryHalf ? 1 : 0)) / 2);
          feeStmts.push(db.update(schema.countries).set({
            treasuryGold: sql`${schema.countries.treasuryGold} + (${fee} + ${schema.countries.taxCarryHalf}) / 2`,
            taxCarryHalf: sql`(${fee} + ${schema.countries.taxCarryHalf}) % 2`,
          }).where(and(eq(schema.countries.id, sc.id), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${feeKey} AND paid_at = 0)`)));
        }
      }
      if (fee - countryShare > 0) {
        feeStmts.push(db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${fee - countryShare}` })
          .where(and(eq(schema.world.id, 1), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${feeKey} AND paid_at = 0)`)));
      }
    }
    if (fee > 0) feeStmts.push(db.update(schema.payoutLedger).set({ paidAt: nowMs })
      .where(and(eq(schema.payoutLedger.ledgerKey, feeKey), eq(schema.payoutLedger.paidAt, 0))));
    await creditViaLedger(db, `auction:${auction.id}:seller`, auction.sellerId, sellerGets, "gold", feeStmts);
    const [winner] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, top.citizenId));
    await logEvent(
      db,
      "property-auction",
      `${winner?.name ?? "Seorang warga"} memenangkan lelang ${tierName} milik ${sellerName} seharga ${finalPrice} gold (penjual menerima ${sellerGets} gold setelah fee lelang 5%).`,
      top.citizenId,
      { auctionId: auction.id, price: finalPrice },
    );
    // Makelar Ulung rides this counter; the achievements PK guards the
    // reward so it can only ever be credited once.
    await bumpAchievement(db, top.citizenId, { auctionWins: 1 });
  }
}

// ---------------- getWorld view ----------------

export async function propertyView(db: Db, citizenId: number, nowMs: number) {
  const today = gameDay(nowMs);
  const citizenRows = await db.select().from(schema.citizens);
  const nameOf = (id: number | null) => citizenRows.find((c) => c.id === id)?.name ?? null;
  const myRows = await ownedProperties(db, citizenId);
  const auctionRows = await db.select().from(schema.propertyAuctions);
  const bidRows = await db.select().from(schema.propertyBids);
  const propRows = await db.select().from(schema.properties);
  const rentClaimRows = await db.select().from(schema.rentClaims).where(eq(schema.rentClaims.day, today));
  const rentClaimedProps = new Set(rentClaimRows.map((r) => r.propertyId));
  const propById = new Map(propRows.map((p) => [p.id, p]));
  const activeByProperty = new Map<number, PropertyAuctionRow>();
  for (const a of auctionRows) if (a.status === "active") activeByProperty.set(a.propertyId, a);

  const mineEntry = (p: PropertyRow) => {
    const tier = tierOf(p.tierKey) ?? GUBUK;
    const auction = activeByProperty.get(p.id) ?? null;
    return {
      id: p.id,
      tierKey: p.tierKey,
      name: tier.name,
      purchasePrice: p.purchasePrice,
      rent: tier.rent,
      upkeep: tier.upkeep,
      net: Math.floor((tier.rent - tier.upkeep) * (tier.price > 0 ? Math.min(1, p.purchasePrice / tier.price) : 1)),
      agentValue: agentValue(p.purchasePrice, tier.price),
      rentClaimedToday: p.lastRentDay === today || rentClaimedProps.has(p.id),
      minStart: Math.max(AUCTION_MIN_START, Math.ceil(tier.price * 0.25)),
      maxStart: Math.max(p.purchasePrice * AUCTION_MAX_START_MULT, Math.max(AUCTION_MIN_START, Math.ceil(tier.price * 0.25))),
      inAuction: auction !== null,
      auctionId: auction?.id ?? null,
      isGubuk: false,
    };
  };

  const auctions = auctionRows
    .filter((a) => a.status === "active")
    .sort((a, b) => a.endsAt - b.endsAt)
    .map((a) => {
      const prop = propById.get(a.propertyId);
      const tier = prop ? tierOf(prop.tierKey) : null;
      const bids = bidRows.filter((b) => b.auctionId === a.id).sort((x, y) => y.amount - x.amount || x.id - y.id);
      const top = bids[0] ?? null;
      const myTop = top !== null && top.citizenId === citizenId;
      return {
        id: a.id,
        propertyId: a.propertyId,
        tierKey: prop?.tierKey ?? "",
        propertyName: tier?.name ?? "Properti",
        purchasePrice: prop?.purchasePrice ?? 0,
        sellerId: a.sellerId,
        sellerName: nameOf(a.sellerId),
        mine: a.sellerId === citizenId,
        startPrice: a.startPrice,
        highestBid: top?.amount ?? null,
        highestBidderName: top ? nameOf(top.citizenId) : null,
        bidCount: bids.length,
        minBid: minNextBid(a.startPrice, top?.amount ?? null),
        myTopBid: myTop,
        endsAt: a.endsAt,
        createdAt: a.createdAt,
        rentClaimedToday: prop ? prop.lastRentDay === today || rentClaimedProps.has(prop.id) : false,
        // Run 27: winner basis/rent/agent preview on the auction card.
        winnerBasis: prop && top ? Math.min(top.amount, prop.purchasePrice + (top.amount - auctionSellerGets(top.amount)), tier?.price ?? top.amount) : null,
        netRent: tier && prop ? Math.floor((tier.rent - tier.upkeep) * Math.min(1, prop.purchasePrice / tier.price)) : null,
        agentValue: prop && tier ? agentValue(prop.purchasePrice, tier.price) : null,
      };
    });

  // The most recent resolved auctions (sold / expired / cancelled),
  // newest resolution first — the panel shows winners + final prices.
  const results = auctionRows
    .filter((a) => a.status !== "active")
    .sort((a, b) => b.resolvedAt - a.resolvedAt || b.id - a.id)
    .slice(0, 6)
    .map((a) => {
      const prop = propById.get(a.propertyId);
      const tier = prop ? tierOf(prop.tierKey) : null;
      return {
        id: a.id,
        propertyName: tier?.name ?? "Properti",
        sellerName: nameOf(a.sellerId),
        status: a.status, // sold | expired | cancelled
        winnerName: a.winnerId !== null ? nameOf(a.winnerId) : null,
        finalPrice: a.finalPrice,
        resolvedAt: a.resolvedAt,
        mine: a.sellerId === citizenId || a.winnerId === citizenId,
      };
    });

  return {
    catalog: PROPERTY_CATALOG.map((t) => ({
      key: t.key,
      name: t.name,
      price: t.price,
      rent: t.rent,
      upkeep: t.upkeep,
      net: t.rent - t.upkeep,
      agentValue: agentValue(t.price),
      owned: myRows.some((p) => p.tierKey === t.key),
    })),
    maxPurchased: MAX_PURCHASED_PROPERTIES,
    purchasedCount: myRows.length,
    agentSellRatePct: Math.round(AGENT_SELL_RATE * 100),
    auctionFeePct: Math.round(AUCTION_FEE_RATE * 100),
    auctionDurationsMin: [...AUCTION_DURATIONS_MIN],
    auctionMinStart: AUCTION_MIN_START,
    auctionMaxStartMult: AUCTION_MAX_START_MULT,
    mine: [
      {
        id: 0,
        tierKey: GUBUK.key,
        name: GUBUK.name,
        purchasePrice: 0,
        rent: 0,
        upkeep: 0,
        net: 0,
        agentValue: 0,
        minStart: 0,
        maxStart: 0,
        rentClaimedToday: true,
        inAuction: false,
        auctionId: null as number | null,
        isGubuk: true,
      },
      ...myRows.sort((a, b) => a.id - b.id).map(mineEntry),
    ],
    auctions,
    results,
    serverNow: nowMs,
  };
}
