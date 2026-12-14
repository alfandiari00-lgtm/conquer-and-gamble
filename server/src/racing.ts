// Balapan (racing) — fully server-side, modelled on Torn's Raceway
// (wiki.torn.com/wiki/Raceway): a lifetime Racing License, a garage of
// owned cars with one enlisted (active) car, permanent per-car upgrades,
// class-based official races (E → A by racing points), and player-made
// custom races for a gold pot. The client only renders what getWorld
// returns; every cost, gate, cooldown and result is decided here.
//
// There is no live timer process: races resolve LAZILY. settleRaces()
// runs inside settleAll (every action / world snapshot), and any race
// whose start time has passed is resolved at that moment with a
// deterministic RNG seeded from the race id — the same inputs always
// produce the same finishing order.

import { and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "./schema";
import { REGIONS, creditViaLedger, logEvent, worldSalt, type Db } from "./game";
import { gameDay } from "./missions";
import { weatherDef, weatherFor, type WeatherDef } from "./weather";

// ---------------- Constants (Torn Raceway numbers where the brief fixes them) ----------------

export const LICENSE_COST_GOLD = 50;
export const LICENSE_MIN_LEVEL = 3;

export interface CarModel {
  key: string;
  name: string;
  price: number;
  speed: number;
  accel: number;
  handling: number;
}

export const CAR_CATALOG: CarModel[] = [
  { key: "kijang", name: "Kijang Lawas", price: 150, speed: 55, accel: 60, handling: 60 },
  { key: "sedan", name: "Sedan Kota", price: 400, speed: 65, accel: 65, handling: 65 },
  { key: "sportgt", name: "Sport GT Nusantara", price: 1200, speed: 78, accel: 75, handling: 72 },
  { key: "garuda", name: "Supercar Garuda", price: 3000, speed: 90, accel: 85, handling: 80 },
];

export function carModel(key: string): CarModel | null {
  return CAR_CATALOG.find((c) => c.key === key) ?? null;
}

export interface Track {
  id: string;
  name: string;
  km: number;
  /** Cuaca & Musim design mapping: the daerah whose daily weather governs
   * this track's crash addend (Sentul in Jawa Barat, Mandalika in NTB,
   * BSD City in Banten, Ancol in DKI Jakarta, Surabaya in Jawa Timur,
   * Danau Toba in Sumatera Utara). Stated in the panel, never hidden. */
  regionId: string;
}

export const TRACKS: Track[] = [
  { id: "sentul", name: "Sirkuit Sentul", km: 3.9, regionId: "jabar" },
  { id: "mandalika", name: "Sirkuit Mandalika", km: 4.3, regionId: "ntb" },
  { id: "bsd", name: "BSD City", km: 3.0, regionId: "banten" },
  { id: "ancol", name: "Ancol", km: 2.2, regionId: "jakarta" },
  { id: "surabaya", name: "Surabaya", km: 2.8, regionId: "jatim" },
  { id: "toba", name: "Danau Toba", km: 5.1, regionId: "sumut" },
];

export function trackRegionName(track: Track): string {
  return REGIONS.find((r) => r.id === track.regionId)?.name ?? track.regionId;
}

export interface LockedRaceWeather {
  key: string;
  label: string;
  crashAddPp: number;
  regionId: string;
  regionName: string;
  /** UTC game day the weather was locked (the race's creation day). */
  day: number;
}

/**
 * A race's weather is LOCKED at creation: the stored weather_key/day win;
 * a race created before those columns existed derives the same lock from
 * its stored creation timestamp. Settlement never re-draws today's
 * weather, so a race opened under Badai keeps the +4pp addend even if it
 * resolves after midnight.
 */
export function lockedRaceWeather(race: { trackId: string; weatherKey: string; weatherDay: number; createdAt: number }): LockedRaceWeather {
  const track = trackOf(race.trackId) ?? TRACKS[0]!;
  const stored = weatherDef(race.weatherKey);
  const day = race.weatherDay >= 0 ? race.weatherDay : gameDay(race.createdAt > 0 ? race.createdAt : Date.now());
  const def: WeatherDef = stored ?? weatherFor(day, track.regionId);
  return { key: def.key, label: def.label, crashAddPp: def.crashAddPp, regionId: track.regionId, regionName: trackRegionName(track), day };
}

/** The weather a race created right now on this track would lock. */
export function trackWeatherToday(track: Track, nowMs: number = Date.now()): LockedRaceWeather {
  const day = gameDay(nowMs);
  const def = weatherFor(day, track.regionId);
  return { key: def.key, label: def.label, crashAddPp: def.crashAddPp, regionId: track.regionId, regionName: trackRegionName(track), day };
}

export function trackOf(id: string): Track | null {
  return TRACKS.find((t) => t.id === id) ?? null;
}

// Upgrade slots: Mesin → Kecepatan, Turbo → Akselerasi, Ban → Handling.
// Each level adds +4 to its stat; levels are bought in order and are
// permanently attached to the car (Torn rule — never removable).
export const UPGRADE_SLOTS = [
  { key: "engine", name: "Mesin", stat: "Kecepatan", costs: [100, 250, 600] },
  { key: "turbo", name: "Turbo", stat: "Akselerasi", costs: [120, 300, 700] },
  { key: "ban", name: "Ban", stat: "Handling", costs: [80, 200, 500] },
] as const;
export type UpgradeSlotKey = (typeof UPGRADE_SLOTS)[number]["key"];
export const UPGRADE_STAT_BONUS = 4;

// Racing classes by lifetime racing points (Torn thresholds).
export const CLASS_TIERS = [
  { tier: "E", minPoints: 0 },
  { tier: "D", minPoints: 25 },
  { tier: "C", minPoints: 100 },
  { tier: "B", minPoints: 250 },
  { tier: "A", minPoints: 475 },
] as const;

export function classOf(points: number): { tier: string; index: number; nextAt: number | null } {
  let idx = 0;
  for (let i = 0; i < CLASS_TIERS.length; i++) {
    if (points >= CLASS_TIERS[i]!.minPoints) idx = i;
  }
  const next = CLASS_TIERS[idx + 1];
  return { tier: CLASS_TIERS[idx]!.tier, index: idx, nextAt: next ? next.minPoints : null };
}

export const OFFICIAL_MAX_RACERS = 6;
export const OFFICIAL_MIN_RACERS = 2;
export const OFFICIAL_WAIT_MS = 10 * 60_000; // starts 10 min after the first entrant if not full
export const OFFICIAL_LAPS = 3;
export const OFFICIAL_POINTS = [3, 2, 1]; // 1st / 2nd / 3rd (Torn)
export const OFFICIAL_PRIZES = [100, 50, 25]; // gold, 1st / 2nd / 3rd
export const RACE_COOLDOWN_MS = 15 * 60_000; // after an official race finishes / is left (Torn)

export const CUSTOM_ENTRY_FEES = [10, 25, 50, 100] as const;
export const CUSTOM_WAIT_MINUTES = [5, 10, 15] as const;
export const CUSTOM_POT_SHARES = [50, 30, 20]; // % of the pot for 1st / 2nd / 3rd

export const SKILL_CAP_MILLI = 100_000; // driver skill caps at 100 (Torn)

// ---------------- Deterministic RNG (seeded from the race id) ----------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------- Profiles & cars ----------------

export type RacingProfile = typeof schema.racingProfiles.$inferSelect;
export type RacingCar = typeof schema.racingCars.$inferSelect;

export async function getProfile(db: Db, citizenId: number): Promise<RacingProfile | null> {
  const [row] = await db.select().from(schema.racingProfiles).where(eq(schema.racingProfiles.citizenId, citizenId));
  return row ?? null;
}

export async function ensureProfile(db: Db, citizenId: number): Promise<RacingProfile> {
  const existing = await getProfile(db, citizenId);
  if (existing) return existing;
  const [row] = await db.insert(schema.racingProfiles).values({ citizenId }).returning();
  return row!;
}

/** Effective stats of an owned car: catalog base + 4 per upgrade level. */
export function carStats(car: RacingCar): { speed: number; accel: number; handling: number } {
  const model = carModel(car.modelKey);
  const base = model ?? { speed: 0, accel: 0, handling: 0 };
  return {
    speed: base.speed + car.engineLv * UPGRADE_STAT_BONUS,
    accel: base.accel + car.turboLv * UPGRADE_STAT_BONUS,
    handling: base.handling + car.banLv * UPGRADE_STAT_BONUS,
  };
}

export function upgradeLevel(car: RacingCar, slot: UpgradeSlotKey): number {
  return slot === "engine" ? car.engineLv : slot === "turbo" ? car.turboLv : car.banLv;
}

/** The citizen's entry in a still-open race, if any (one active race per citizen). */
export async function myOpenEntry(db: Db, citizenId: number) {
  const entries = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.citizenId, citizenId));
  if (entries.length === 0) return null;
  const openRaces = await db.select().from(schema.races).where(eq(schema.races.status, "open"));
  const openIds = new Set(openRaces.map((r) => r.id));
  const entry = entries.find((e) => openIds.has(e.raceId));
  if (!entry) return null;
  const race = openRaces.find((r) => r.id === entry.raceId)!;
  return { entry, race };
}

// ---------------- Skill gain ----------------
// Bigger for longer tracks (km × laps), more entrants and better
// finishes; official races pay double (Torn). Returned in milli-points.
export function skillGainMilli(track: Track, laps: number, entrants: number, position: number, official: boolean): number {
  const base = track.km * laps * 0.15 + entrants * 0.3 + (entrants - position) * 0.25;
  return Math.round(base * (official ? 2 : 1) * 1000);
}

// Crash chance: 4% base, reduced by handling above the 60 baseline
// (0,1 percentage point per handling point), floored at 1% — then the
// locked weather addend (Hujan +2pp, Badai +4pp) is added and the total
// is capped at 8%: clamp(base + addend, 1%, 8%).
export function crashChance(handling: number, crashAddPp: number = 0): number {
  const base = Math.min(0.04, Math.max(0.01, 0.04 - (handling - 60) * 0.001));
  return Math.min(0.08, Math.max(0.01, base + crashAddPp / 100));
}

// ---------------- Lazy settlement ----------------


/**
 * Resolves every open race whose start time has passed. Called from
 * settleAll on every action/snapshot — this is the ONLY place races
 * finish, and the panel says so ("hasil dihitung server saat waktu
 * mulai lewat").
 */
export async function settleRaces(db: Db): Promise<void> {
  const nowMs = Date.now();
  const due = await db
    .select()
    .from(schema.races)
    .where(eq(schema.races.status, "open"));
  for (const race of due) {
    if (race.startsAt > nowMs) continue;
    const entries = await db.select().from(schema.raceEntries).where(eq(schema.raceEntries.raceId, race.id));
    const track = trackOf(race.trackId) ?? TRACKS[0]!;

    if (entries.length < OFFICIAL_MIN_RACERS) {
      // Not enough racers when the wait ran out: the race is cancelled.
      // Custom entry fees are refunded in full; official races are free.
      // Run 27 C2: lone-cancel sets the same 15-min cooldown as
      // leaving/finishing — no create-cancel churn.
      for (const e of entries) {
        await ensureProfile(db, e.citizenId);
        await db.update(schema.racingProfiles).set({ cooldownUntil: nowMs + RACE_COOLDOWN_MS }).where(eq(schema.racingProfiles.citizenId, e.citizenId));
      }
      if (race.kind === "custom") {
        for (const e of entries) await creditViaLedger(db, `race:${race.id}:refund:${e.citizenId}`, e.citizenId, race.entryFee, "gold");
        if (entries.length > 0) {
          const cancelLogged = await db.insert(schema.payoutLedger).values({ ledgerKey: `race:${race.id}:cancel-logged`, citizenId: entries[0]!.citizenId, amount: 0, currency: "gold", paidAt: nowMs, committed: 1, createdAt: nowMs }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
          if (cancelLogged.length > 0) await logEvent(
            db,
            "race",
            `Balapan kustom "${race.name}" di ${track.name} batal — hanya ${entries.length} pembalap saat waktu tunggu habis; biaya masuk ${race.entryFee} gold dikembalikan penuh.`,
            entries[0]!.citizenId,
          );
        }
      }
      // Run42: CAS the cancel — parallel settles refund via ledger
      // (idempotent) but only the CAS winner logs/cooldowns once.
      const cancelled = await db
        .update(schema.races)
        .set({ status: "cancelled", resolvedAt: nowMs })
        .where(and(eq(schema.races.id, race.id), eq(schema.races.status, "open")))
        .returning({ id: schema.races.id });
      if (cancelled.length === 0) continue;
      continue;
    }

    const lockedWeather = lockedRaceWeather(race);
    const rng = mulberry32(((race.id * 2654435761) ^ (worldSalt() * 2246822519)) >>> 0); // Run 29: server-secret salt — outcome not computable from race.id
    interface Scored {
      entry: (typeof entries)[number];
      perf: number;
      crashed: boolean;
    }
    const scored: Scored[] = [];
    for (const entry of entries) {
      const [car] = await db.select().from(schema.racingCars).where(eq(schema.racingCars.id, entry.carId));
      const stats = car ? carStats(car) : { speed: 0, accel: 0, handling: 0 };
      const profile = await getProfile(db, entry.citizenId);
      const skill = (profile?.skillMilli ?? 0) / 1000;
      const perf = stats.speed + stats.accel + stats.handling + skill + rng() * 30;
      const crashed = rng() < crashChance(stats.handling, lockedWeather.crashAddPp);
      scored.push({ entry, perf, crashed });
    }
    // Crashed racers finish last; within each group, higher performance wins.
    scored.sort((a, b) => Number(a.crashed) - Number(b.crashed) || b.perf - a.perf);

    const official = race.kind === "official";
    const pot = official ? 0 : race.entryFee * entries.length;
    // Custom pot: 50/30/20 across the podium, renormalised over however
    // many podium places exist (a 2-finisher race splits 62,5/37,5).
    // Places 2–3 are floored; the winner takes the remainder, so the
    // pot always pays out in full to the gold.
    const shares = CUSTOM_POT_SHARES.slice(0, Math.min(3, scored.length));
    const shareTotal = shares.reduce((s, v) => s + v, 0);
    const customGolds = shares.map((s, i) => (i === 0 ? 0 : Math.floor((pot * s) / shareTotal)));
    if (customGolds.length > 0) {
      customGolds[0] = pot - customGolds.reduce((a, b) => a + b, 0);
    }

    // Run34 F3: claim ALL entries in one batch before any prize or
    // profile increment — replay reads stored finish/gold/points/
    // gain and can never recompute a flipped order (33<->16 wedge),
    // and profile grants are marker-gated exactly once.
    const fieldScale = Math.min(6, entries.length) / 6;
    const plan = scored.map((s, i) => {
      const stored = s.entry.finishPos !== null;
      return {
        s,
        position: stored ? s.entry.finishPos! : i + 1,
        points: stored ? s.entry.pointsEarned : official ? Math.floor((OFFICIAL_POINTS[i] ?? 0) * fieldScale) : 0,
        gold: stored ? s.entry.goldEarned : official ? Math.floor((OFFICIAL_PRIZES[i] ?? 0) * fieldScale) : (customGolds[i] ?? 0),
        gain: stored ? s.entry.skillGainMilli : skillGainMilli(track, race.laps, scored.length, i + 1, official),
      };
    });
    const claimStmts = plan.filter((x) => x.s.entry.finishPos === null).map((x) => db
      .update(schema.raceEntries)
      .set({ finishPos: x.position, pointsEarned: x.points, goldEarned: x.gold, crashed: x.s.crashed ? 1 : 0, skillGainMilli: x.gain })
      .where(and(eq(schema.raceEntries.id, x.s.entry.id), isNull(schema.raceEntries.finishPos))));
    if (claimStmts.length > 0) await db.batch(claimStmts as never);
    const podiumNames: string[] = [];
    for (const x of plan) {
      const { s, position, points, gold, gain } = x;
      if (gold > 0) await creditViaLedger(db, `race:${race.id}:prize:${s.entry.citizenId}`, s.entry.citizenId, gold, "gold");
      await ensureProfile(db, s.entry.citizenId);
      const profileKey = `race:${race.id}:profile:${s.entry.citizenId}`;
      await db.batch([
        db.insert(schema.payoutLedger).values({ ledgerKey: profileKey, citizenId: s.entry.citizenId, amount: 0, currency: "gold", paidAt: Date.now(), committed: 1, createdAt: Date.now() }).onConflictDoNothing(),
        db.update(schema.racingProfiles)
          .set({
            skillMilli: sql`min(${SKILL_CAP_MILLI}, ${schema.racingProfiles.skillMilli} + ${gain})`,
            racingPoints: sql`${schema.racingProfiles.racingPoints} + ${points}`,
            racesFinished: sql`${schema.racingProfiles.racesFinished} + 1`,
            racesWon: sql`${schema.racingProfiles.racesWon} + ${position === 1 ? 1 : 0}`,
            cooldownUntil: nowMs + RACE_COOLDOWN_MS,
          })
          .where(and(eq(schema.racingProfiles.citizenId, s.entry.citizenId), sql`changes() > 0`)),
      ] as never);
      const [c] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, s.entry.citizenId));
      if (position <= 3) podiumNames.push(`${position}. ${c?.name ?? "?"}`);
    }

    await db
      .update(schema.races)
      .set({ status: "finished", resolvedAt: nowMs })
      .where(and(eq(schema.races.id, race.id), eq(schema.races.status, "open")));

    const winner = plan.find((x) => x.position === 1)?.s ?? scored[0]!;
    const [winnerCitizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, winner.entry.citizenId));
    const winnerName = winnerCitizen?.name ?? "Seorang pembalap";
    const text = official
      ? `${winnerName} menjuarai balapan di ${track.name} (Balapan Resmi Kelas ${race.classTier}). Podium: ${podiumNames.join(" · ")}.`
      : `${winnerName} menjuarai balapan di ${track.name} (balapan kustom "${race.name}"). Podium: ${podiumNames.join(" · ")}.`;
    // Run42: marker-gated log — parallel settles / crash-retry log
    // the finish exactly once (prizes/profile already ledger-gated).
    const finishLogged = await db.insert(schema.payoutLedger).values({ ledgerKey: `race:${race.id}:finish-logged`, citizenId: winner.entry.citizenId, amount: 0, currency: "gold", paidAt: nowMs, committed: 1, createdAt: nowMs }).onConflictDoNothing().returning({ k: schema.payoutLedger.ledgerKey });
    if (finishLogged.length > 0) await logEvent(db, "race", text, winner.entry.citizenId, { raceId: race.id, kind: race.kind });
  }
}

// ---------------- getWorld view ----------------

export async function racingView(db: Db, citizenId: number, nowMs: number) {
  const profile = await getProfile(db, citizenId);
  const points = profile?.racingPoints ?? 0;
  const cls = classOf(points);
  const carRows = await db.select().from(schema.racingCars).where(eq(schema.racingCars.citizenId, citizenId));
  const citizenRows = await db.select().from(schema.citizens);
  const nameOf = (id: number | null) => citizenRows.find((c) => c.id === id)?.name ?? null;

  const openRaceRows = await db.select().from(schema.races).where(eq(schema.races.status, "open"));
  const allEntries = await db.select().from(schema.raceEntries);
  const entriesOf = (raceId: number) => allEntries.filter((e) => e.raceId === raceId);
  const openRaces = openRaceRows
    .sort((a, b) => a.id - b.id)
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      trackId: r.trackId,
      trackName: trackOf(r.trackId)?.name ?? r.trackId,
      laps: r.laps,
      entryFee: r.entryFee,
      maxRacers: r.maxRacers,
      classTier: r.classTier,
      startsAt: r.startsAt,
      creatorName: nameOf(r.creatorId),
      weather: lockedRaceWeather(r),
      entrants: entriesOf(r.id).map((e) => ({ citizenId: e.citizenId, name: nameOf(e.citizenId), mine: e.citizenId === citizenId })),
      joined: entriesOf(r.id).some((e) => e.citizenId === citizenId),
    }));
  const myActive = openRaces.find((r) => r.joined) ?? null;
  const officialQueue = openRaces.find((r) => r.kind === "official" && r.classTier === cls.tier) ?? null;

  // My last 10 finished races, newest first.
  const myEntries = allEntries
    .filter((e) => e.citizenId === citizenId && e.finishPos !== null)
    .sort((a, b) => b.id - a.id)
    .slice(0, 10);
  const finishedRaceRows = await db.select().from(schema.races).where(eq(schema.races.status, "finished"));
  const raceById = new Map(finishedRaceRows.map((r) => [r.id, r]));
  const results = myEntries
    .map((e) => {
      const race = raceById.get(e.raceId);
      if (!race) return null;
      return {
        raceId: race.id,
        kind: race.kind,
        raceName: race.name,
        trackName: trackOf(race.trackId)?.name ?? race.trackId,
        position: e.finishPos ?? 0,
        entrants: allEntries.filter((x) => x.raceId === race.id).length,
        points: e.pointsEarned,
        gold: e.goldEarned,
        crashed: e.crashed === 1,
        skillGain: e.skillGainMilli / 1000,
        resolvedAt: race.resolvedAt,
        weather: lockedRaceWeather(race),
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  return {
    hasLicense: (profile?.license ?? 0) === 1,
    licenseCost: LICENSE_COST_GOLD,
    licenseMinLevel: LICENSE_MIN_LEVEL,
    skill: (profile?.skillMilli ?? 0) / 1000,
    skillCap: 100,
    racingPoints: points,
    raceClass: cls.tier,
    nextClassAt: cls.nextAt,
    cooldownUntil: profile?.cooldownUntil ?? 0,
    racesFinished: profile?.racesFinished ?? 0,
    racesWon: profile?.racesWon ?? 0,
    activeCarId: profile?.activeCarId ?? null,
    catalog: CAR_CATALOG,
    tracks: TRACKS.map((t) => ({ ...t, regionName: trackRegionName(t), weather: trackWeatherToday(t, nowMs) })),
    upgradeSlots: UPGRADE_SLOTS.map((s) => ({ key: s.key, name: s.name, stat: s.stat, costs: [...s.costs] })),
    customFees: [...CUSTOM_ENTRY_FEES],
    customWaits: [...CUSTOM_WAIT_MINUTES],
    officialMaxRacers: OFFICIAL_MAX_RACERS,
    officialMinRacers: OFFICIAL_MIN_RACERS,
    cars: carRows.map((car) => ({
      id: car.id,
      modelKey: car.modelKey,
      name: carModel(car.modelKey)?.name ?? car.modelKey,
      price: carModel(car.modelKey)?.price ?? 0,
      stats: carStats(car),
      engineLv: car.engineLv,
      turboLv: car.turboLv,
      banLv: car.banLv,
      active: profile?.activeCarId === car.id,
    })),
    openRaces,
    officialQueue,
    myActiveRaceId: myActive?.id ?? null,
    results,
    serverNow: nowMs,
  };
}
