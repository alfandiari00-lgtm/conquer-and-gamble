// Perjalanan Dalam Transit (in-transit travel) — fully server-side.
//
// Model (researched, see DATA-PLAN.md): Torn's Travel system scaled to
// this game — a flight takes real minutes by distance, a travelling
// citizen cannot attack or be attacked, and only remote access (market,
// Bursa, KNC, trading, Koran, casino, mission claims, education) works
// from the plane. Torn's hours become minutes here, and the destination
// daerah's weather (Cuaca & Musim) moves BOTH the gold fare (unchanged:
// Cerah 3 / Berawan 5 / Hujan 7 / Badai 10, a Tiket always exactly 1)
// and the duration. There is deliberately NO post-arrival grace period
// (Torn's 15 s) — immunity ends the moment the flight lands, and the
// panel prints that.
//
// State: one travel_journeys row per citizen (citizen_id PK).
// citizens.region_id stays at the ORIGIN until arrival; the fare is paid
// at departure and the destination weather is locked at departure.
// Arrival is lazy-settled here (the education_enrollments pattern) on
// the first getWorld / settleAll / location-dependent action after
// ends_at passes. Deleting the journey row is the exactly-once guard:
// only the caller whose delete removes the row moves region_id, records
// the visit, credits the Terbang Sekali mission and bumps the travel
// achievement counters — repeated 2.5 s polls can never double-pay.
// No Kronik event is written for a flight (the old behaviour: travel
// was silent in the public feed, and it stays that way).

import { and, eq, like, lte, sql } from "drizzle-orm";
import * as schema from "./schema";
import { REGIONS, faultPoint, creditViaLedger, logEvent, type Db } from "./game";
import { bumpMission } from "./missions";
import { bumpAchievement, type AchDef } from "./achievements";
import { weatherDef, type WeatherKey } from "./weather";

// Approximate capital coordinates (lat, lon) of the 38 daerah — real
// geography, rounded to ~0.01° (a few km), only ever used for the
// haversine flight distance below. Printed distances are "~Y km"
// estimates from these points, never surveyed routes.
export const REGION_COORDS: Record<string, { lat: number; lon: number }> = {
  aceh: { lat: 5.55, lon: 95.32 }, // Banda Aceh
  sumut: { lat: 3.59, lon: 98.67 }, // Medan
  sumbar: { lat: -0.95, lon: 100.35 }, // Padang
  riau: { lat: 0.51, lon: 101.45 }, // Pekanbaru
  kepri: { lat: 0.92, lon: 104.45 }, // Tanjung Pinang
  jambi: { lat: -1.61, lon: 103.61 }, // Jambi
  sumsel: { lat: -2.98, lon: 104.76 }, // Palembang
  babel: { lat: -2.13, lon: 106.11 }, // Pangkal Pinang
  bengkulu: { lat: -3.8, lon: 102.26 }, // Bengkulu
  lampung: { lat: -5.43, lon: 105.27 }, // Bandar Lampung
  banten: { lat: -6.12, lon: 106.15 }, // Serang
  jakarta: { lat: -6.21, lon: 106.85 }, // Jakarta
  jabar: { lat: -6.91, lon: 107.61 }, // Bandung
  jateng: { lat: -6.97, lon: 110.42 }, // Semarang
  yogyakarta: { lat: -7.8, lon: 110.36 }, // Yogyakarta
  jatim: { lat: -7.25, lon: 112.75 }, // Surabaya
  kalbar: { lat: -0.02, lon: 109.34 }, // Pontianak
  kalteng: { lat: -2.21, lon: 113.92 }, // Palangka Raya
  kalsel: { lat: -3.44, lon: 114.83 }, // Banjarbaru
  kaltim: { lat: -0.5, lon: 117.15 }, // Samarinda
  kaltara: { lat: 2.84, lon: 117.36 }, // Tanjung Selor
  sulut: { lat: 1.47, lon: 124.84 }, // Manado
  gorontalo: { lat: 0.54, lon: 123.06 }, // Gorontalo
  sulteng: { lat: -0.9, lon: 119.87 }, // Palu
  sulbar: { lat: -2.68, lon: 118.89 }, // Mamuju
  sulsel: { lat: -5.15, lon: 119.43 }, // Makassar
  sultra: { lat: -3.97, lon: 122.51 }, // Kendari
  bali: { lat: -8.65, lon: 115.22 }, // Denpasar
  ntb: { lat: -8.58, lon: 116.12 }, // Mataram
  ntt: { lat: -10.18, lon: 123.61 }, // Kupang
  maluku: { lat: -3.7, lon: 128.18 }, // Ambon
  malut: { lat: 0.79, lon: 127.38 }, // Ternate
  papuabaratdaya: { lat: -0.88, lon: 131.25 }, // Sorong
  papuabarat: { lat: -0.86, lon: 134.06 }, // Manokwari
  papuatengah: { lat: -3.37, lon: 135.5 }, // Nabire
  papua: { lat: -2.55, lon: 140.7 }, // Jayapura
  papuapegunungan: { lat: -4.1, lon: 138.95 }, // Wamena
  papuaselatan: { lat: -8.49, lon: 140.4 }, // Merauke
};

export function regionName(regionId: string): string {
  return REGIONS.find((r) => r.id === regionId)?.name ?? regionId;
}

/** Great-circle distance in km between two daerah capitals. */
export function haversineKm(fromId: string, toId: string): number {
  const a = REGION_COORDS[fromId];
  const b = REGION_COORDS[toId];
  if (!a || !b) return 0;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Destination-weather duration modifier, locked at departure. Printed in
 * the UI before the click; the gold fare table (weather.ts) is untouched.
 */
export const WEATHER_DURATION_PCT: Record<WeatherKey, number> = {
  cerah: -20,
  berawan: 0,
  hujan: 25,
  badai: 50,
};

export interface TravelEstimate {
  distanceKm: number; // rounded haversine km
  baseMinutes: number; // clamp(2..12, round(2 + km/400))
  durationMinutes: number; // max(2, round(base × weather multiplier))
  weatherKey: WeatherKey;
  weatherPct: number; // -20 / 0 / +25 / +50
}

/**
 * The one duration formula — the snapshot estimate, the departure and
 * the printed UI numbers all come from here, so they can never disagree.
 * Base = clamp(2..12 menit, 2 + jarak_km/400 dibulatkan); the locked
 * destination weather then scales it (Cerah −20%, Berawan 0%, Hujan
 * +25%, Badai +50%), minimum tetap 2 menit.
 */
export function travelEstimate(fromId: string, toId: string, weatherKey: WeatherKey): TravelEstimate {
  const km = haversineKm(fromId, toId);
  const baseMinutes = Math.max(2, Math.min(12, Math.round(2 + km / 400)));
  const weatherPct = WEATHER_DURATION_PCT[weatherKey];
  const durationMinutes = Math.max(2, Math.round(baseMinutes * (1 + weatherPct / 100)));
  return { distanceKm: Math.round(km), baseMinutes, durationMinutes, weatherKey, weatherPct };
}

export type Journey = typeof schema.travelJourneys.$inferSelect;

export async function getJourney(db: Db, citizenId: number): Promise<Journey | null> {
  const [row] = await db.select().from(schema.travelJourneys).where(eq(schema.travelJourneys.citizenId, citizenId));
  return row ?? null;
}

/** mm:ss for a remaining-ms span (ceil, so 0:01 shows until landing). */
export function remainingText(msLeft: number): string {
  const secs = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

/** The getWorld me.travel payload (null while grounded). */
export function journeyView(row: Journey) {
  const def = weatherDef(row.weather);
  return {
    fromRegionId: row.fromRegion,
    fromName: regionName(row.fromRegion),
    toRegionId: row.toRegion,
    toName: regionName(row.toRegion),
    startedAt: row.startedAt,
    endsAt: row.endsAt,
    durationMinutes: row.durationMinutes,
    distanceKm: row.distanceKm,
    fareType: row.fareType,
    fareAmount: row.fareAmount,
    weather: { key: row.weather, label: def?.label ?? row.weather },
  };
}

/** Records a stood-in daerah (Lintas Nusantara); idempotent by PK. */
export async function recordVisit(db: Db, citizenId: number, regionId: string): Promise<void> {
  await db
    .insert(schema.regionVisits)
    .values({ citizenId, regionId, firstAt: Date.now() })
    .onConflictDoNothing();
}

export interface Arrival {
  fromRegion: string;
  toRegion: string;
  toName: string;
  weather: string;
  unlocked: AchDef[];
}

/**
 * Settles a due flight for one citizen, exactly once. Returns the
 * arrival when this call landed the plane, null when there is nothing
 * due. Safe on every poll and at the head of every location-dependent
 * action: a not-yet-due or absent journey is a no-op, and a due one is
 * consumed by the delete before anything is granted.
 */
async function creditArrivalOnce(db: Db, citizenId: number, endsAt: number, weather: string, startedAt = 0): Promise<AchDef[]> {
  const bumped = await db.insert(schema.payoutLedger).values({
    ledgerKey: `travel-arrival-bumped:${citizenId}:${endsAt}:${startedAt}`, citizenId, amount: 0,
    currency: "gold", paidAt: Date.now(), committed: 1, createdAt: Date.now(),
  }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
  if (bumped.length === 0) return [];
  await bumpMission(db, citizenId, "travel", 1, endsAt);
  return bumpAchievement(db, citizenId, { travelArrivals: 1, badaiTravels: weather === "badai" ? 1 : 0 });
}

export async function settleTravel(db: Db, citizenId: number, nowMs: number = Date.now()): Promise<Arrival | null> {
  const row = await getJourney(db, citizenId);
  if (!row || row.endsAt > nowMs) return null;
  // Run37: permanent-class poison must release+refund here too — the
  // single-citizen path (assertGrounded etc.) previously landed the
  // citizen at an unknown/equal daerah before settleAllTravel ran.
  if (!REGIONS.some((x) => x.id === row.toRegion) || !REGIONS.some((x) => x.id === row.fromRegion)
    || row.toRegion === row.fromRegion || row.endsAt <= row.startedAt || row.startedAt <= 0
    || row.fareAmount < 0 || (row.fareType !== "tiket" && row.fareType !== "gold")) {
    await releaseJourney(db, row, "data perjalanan tidak valid");
    return null;
  }
  // The delete is the idempotency guard: only the caller whose delete
  // removes the row may move the citizen or credit anything.
  const arrivalDelayMs0 = 30_000 + Math.floor(Math.random() * 270_000);
  const settleResults = await db.batch([
    db.delete(schema.travelJourneys).where(and(eq(schema.travelJourneys.citizenId, citizenId), lte(schema.travelJourneys.endsAt, nowMs))).returning(),
    db.update(schema.citizens).set({ regionId: row.toRegion, lastArrivalAt: row.endsAt, arrivalRevealAt: row.endsAt + arrivalDelayMs0 })
      .where(and(eq(schema.citizens.id, citizenId), sql`changes() > 0`)),
    db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
      SELECT ${`travel-arrival:${citizenId}:${row.endsAt}:${row.startedAt}`}, ${citizenId}, 0, ${`travel:${row.weather}:${row.fromRegion}`}, ${Date.now()}, 1, ${Date.now()}
      WHERE changes() > 0 ON CONFLICT(ledger_key) DO NOTHING`),
  ] as never) as unknown[];
  const deleted = settleResults[0] as unknown[];
  if (deleted.length === 0) return null;
  await faultPoint(db, "travel.afterBatch");
  // Run 26 L1: arrival reveal delay is drawn INDEPENDENTLY (30-90s)
  // at landing — reusing the departure flagDelayMs let observers
  // subtract the two flips and read the exact flight duration.
  // Run 27: widened jitter 30-300s — observed duration uncertainty
  // grows from +-60s to +-270s, destination candidates widen.
  // citizen move landed in the settle batch above (Run 33).
  // Lintas Nusantara: origin (already recorded at departure — this is
  // the idempotent backstop) + destination, before evaluation reads the
  // visit count.
  await recordVisit(db, citizenId, row.fromRegion);
  await recordVisit(db, citizenId, row.toRegion);
  // Misi Harian "Terbang Sekali" and the travel counters credit on
  // ARRIVAL, never on departure. Penerbang Badai reads the weather
  // locked at departure (the weather flown into).
  // Mission credit belongs to the UTC day the flight ENDED: landing
  // before midnight but polling after it does not fill tomorrow's
  // mission (achievement counters are not daily and always count).
  // Run 25: credit exactly once at settlement even when lazy polling
  // crosses UTC midnight — the journey delete is the once-only guard,
  // so a late poll no longer silently eats the mission credit.
  const unlocked = await creditArrivalOnce(db, citizenId, row.endsAt, row.weather, row.startedAt);
  return { fromRegion: row.fromRegion, toRegion: row.toRegion, toName: regionName(row.toRegion), weather: row.weather, unlocked };
}

/** Lands every due flight in the world (settleAll) — offline citizens too. */
// Run36 B1/B2: quarantine is a backoff, never a soft-lock. Failure
// classes: PERMANENT (unknown destination, destination == origin,
// endsAt <= startedAt, citizen row gone) releases the citizen at the
// origin and refunds the fare in its ORIGINAL method exactly once.
// TRANSIENT throws retry with backoff 1m/5m/15m (counter is an atomic
// SQL increment, key carries citizen+startedAt+destination so a later
// journey never inherits it); after 6 transient failures or 2h past
// endsAt the journey is likewise released + refunded. Queue order is
// endsAt (arrival fairness — a once-failed journey keeps its place),
// with up to 10 of the 50 slots reserved for backoff-due retries so
// poison rows are always eventually tried and healthy rows converge.
const quarantineKey = (r: Journey) => `travel-quarantine:${r.citizenId}:${r.startedAt}:${r.toRegion}`;
async function releaseJourney(db: Db, row: Journey, reason: string): Promise<void> {
  const deleted = await db.delete(schema.travelJourneys)
    .where(and(eq(schema.travelJourneys.citizenId, row.citizenId), eq(schema.travelJourneys.startedAt, row.startedAt), eq(schema.travelJourneys.toRegion, row.toRegion)))
    .returning({ citizenId: schema.travelJourneys.citizenId });
  if (deleted.length === 0) return;
  const refundKey = `travel-refund:${row.citizenId}:${row.startedAt}:${row.toRegion}`;
  // Run37: refund is bounded by the real fare table (gold 3/5/7/10,
  // tiket exactly 1) — a corrupt fareAmount can never mint.
  // Run38: the log states the ACTUAL refund (capped gold, exactly 1
  // tiket, 0 for negative/foreign fare) — never "dikembalikan penuh"
  // for a capped or zero refund.
  let refundText = "tidak ada ongkos yang dikembalikan";
  if (row.fareType === "tiket") { await creditViaLedger(db, refundKey, row.citizenId, 1, "item:tiket"); refundText = "ongkos 1 Tiket dikembalikan"; }
  else if (row.fareType === "gold" && row.fareAmount > 0) { const refund = Math.min(10, row.fareAmount); await creditViaLedger(db, refundKey, row.citizenId, refund, "gold"); refundText = `ongkos ${refund} gold dikembalikan${refund < row.fareAmount ? ` (dibatasi tarif maksimum 10 gold dari tercatat ${row.fareAmount})` : ""}`; }
  await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, quarantineKey(row)));
  await logEvent(db, "travel", `Perjalanan ke ${regionName(row.toRegion)} dibatalkan server (${reason}) — kamu tetap di ${regionName(row.fromRegion)} dan ${refundText}.`, row.citizenId, { travelReleased: true, toRegion: row.toRegion });
}
export async function settleAllTravel(db: Db, nowMs: number = Date.now()): Promise<void> {
  const dueAll = (await db.select().from(schema.travelJourneys).where(lte(schema.travelJourneys.endsAt, nowMs)))
    .sort((a, b) => a.endsAt - b.endsAt || a.startedAt - b.startedAt || a.citizenId - b.citizenId);
  if (dueAll.length > 0) {
    const failMarkers = await db.select().from(schema.payoutLedger).where(like(schema.payoutLedger.ledgerKey, "travel-quarantine:%"));
    const markerOf = (r: Journey) => failMarkers.find((m) => m.ledgerKey === quarantineKey(r));
    const backoffMs = (fails: number) => (fails <= 1 ? 60_000 : fails === 2 ? 5 * 60_000 : 15 * 60_000);
    const ready: Journey[] = [];
    const retrying: Journey[] = [];
    for (const row of dueAll) {
      const permanent = !REGIONS.some((x) => x.id === row.toRegion) || !REGIONS.some((x) => x.id === row.fromRegion)
        || row.toRegion === row.fromRegion || row.endsAt <= row.startedAt || row.startedAt <= 0
        || row.fareAmount < 0 || (row.fareType !== "tiket" && row.fareType !== "gold");
      if (permanent) { await releaseJourney(db, row, "data perjalanan tidak valid"); continue; }
      const m = markerOf(row);
      const fails = m?.amount ?? 0;
      if (fails >= 6 || (fails >= 3 && nowMs - row.endsAt > 2 * 3600_000)) { await releaseJourney(db, row, "penyelesaian kedatangan gagal berulang"); continue; }
      if (m && nowMs - m.paidAt < backoffMs(fails)) continue; // backoff not yet due
      (fails > 0 ? retrying : ready).push(row);
    }
    // Fair endsAt order across both classes, but reserve slots so a
    // wall of healthy rows cannot starve retries (and vice versa).
    const merged = [...ready, ...retrying].sort((a, b) => a.endsAt - b.endsAt || a.startedAt - b.startedAt || a.citizenId - b.citizenId);
    const picked = new Map<number, Journey>();
    for (const r of retrying.slice(0, 10)) picked.set(r.citizenId, r);
    for (const r of merged) { if (picked.size >= 50) break; picked.set(r.citizenId, r); }
    const due = [...picked.values()].sort((a, b) => a.endsAt - b.endsAt || a.startedAt - b.startedAt || a.citizenId - b.citizenId);
    for (const row of due) {
      // Run37 claim/lease CAS: a retrying (backoff) journey is claimed
      // by exactly one poll — parallel polls cannot both attempt and
      // inflate the failure counter inside one backoff window.
      const m0 = markerOf(row);
      if (m0 && (m0.amount ?? 0) > 0) {
        const claimed = await db.update(schema.payoutLedger).set({ paidAt: nowMs })
          .where(and(eq(schema.payoutLedger.ledgerKey, quarantineKey(row)), eq(schema.payoutLedger.paidAt, m0.paidAt)))
          .returning({ k: schema.payoutLedger.ledgerKey });
        if (claimed.length === 0) continue;
      }
      try {
        const landed = await settleTravel(db, row.citizenId, nowMs);
        if (landed) await db.delete(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, quarantineKey(row)));
      } catch {
        const key = quarantineKey(row);
        await db.run(sql`INSERT INTO payout_ledger (ledger_key, citizen_id, amount, currency, paid_at, committed, created_at)
          VALUES (${key}, ${row.citizenId}, 1, 'gold', ${nowMs}, 1, ${nowMs})
          ON CONFLICT(ledger_key) DO UPDATE SET amount = amount + 1, paid_at = ${nowMs}`);
      }
    }
  }
  // Run 33 arrival-credit sweep: marker landed but bump crashed.
  const markers = await db.select().from(schema.payoutLedger).where(like(schema.payoutLedger.ledgerKey, "travel-arrival:%"));
  for (const m of markers) {
    if (m.ledgerKey.startsWith("travel-arrival-bumped:")) continue;
    const endsAt = Number(m.ledgerKey.split(":")[2] ?? 0);
    const startedAt = Number(m.ledgerKey.split(":")[3] ?? 0);
    if (!endsAt) continue;
    const weather = m.currency.startsWith("travel:") ? (m.currency.split(":")[1] ?? "") : "";
    try { await creditArrivalOnce(db, m.citizenId, endsAt, weather, startedAt); } catch { /* poison marker quarantined */ }
  }
}

const REMOTE_ACCESS =
  "Akses jarak jauh yang tetap bisa dari pesawat hanya: Koran, memilih dalam pemilu, deklarasi Perang Partai, klaim misi, dan pendidikan. Kasino dan ekonomi (Pasar, Bursa, KNC, Perdagangan, Properti) tertutup selama terbang.";

/**
 * Physical-action gate: settles a due flight first (a citizen whose
 * plane just landed is grounded and passes), then rejects while still
 * airborne with the destination and the remaining time named.
 */
export async function assertGrounded(db: Db, citizenId: number, actionLabel: string): Promise<void> {
  await settleTravel(db, citizenId);
  const row = await getJourney(db, citizenId);
  if (!row) return;
  throw new Error(
    `Kamu sedang terbang menuju ${regionName(row.toRegion)} — tiba dalam ${remainingText(row.endsAt - Date.now())}. ${actionLabel} tidak bisa dilakukan dari pesawat. ${REMOTE_ACCESS}`,
  );
}

/**
 * Attack immunity (Torn pattern): settles the target's due flight
 * first, then rejects while the target is still airborne.
 */
export async function assertTargetGrounded(db: Db, targetId: number, targetName: string): Promise<void> {
  await settleTravel(db, targetId);
  const row = await getJourney(db, targetId);
  if (!row) return;
  // Never name the destination or ETA to another citizen (Run 21):
  // that is an arrival-ambush schedule.
  // Run 26 L4: one generic message for airborne / reveal / other
  // daerah — distinct errors were a free location oracle.
  throw new Error(`${targetName} tidak bisa diserang saat ini.`);
}
