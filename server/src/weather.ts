// Cuaca & Musim (weather & seasons) — fully server-side.
//
// Model (researched, see DATA-PLAN.md): a season is the same for every
// player and its bonus/penalty table is printed in full (Dynastoria
// seasons guide); weather is rolled from a world seed so it is identical
// for every citizen and the next window's forecast is honest (Brinehaven
// devlog). Indonesia is tropical, so there are no four temperate seasons:
// a 28-UTC-day game cycle of Kemarau / Pancaroba / Hujan / Pancaroba,
// 7 days each. This is a game cycle, NOT real BMKG forecast data — the
// panel says so.
//
// weatherFor(gameDay, regionId) is a pure deterministic function (mulberry
// PRNG seeded by the UTC game day + a region-id hash, the Misi Harian /
// Peristiwa Bursa pattern): same day + same daerah => same weather for
// every citizen and every 2.5 s poll, and tomorrow's forecast is simply
// weatherFor(day + 1, regionId). The client only displays the snapshot;
// every modifier is recomputed here inside the action that applies it.
//
// Exactly four hooks read this module:
//   - workShift  : production units x (1 + productionPct) of the COMPANY's
//                  daerah, inside the existing formula before floor.
//   - strikeWar  : damage x (1 + warPct) of the contested daerah, both
//                  sides equally.
//   - travel     : gold fare = destination daerah's travelGold (a Tiket
//                  still costs exactly 1 — weather only moves the fare).
//   - Balapan    : crash chance += crashAddPp of the track's daerah,
//                  locked at race creation (see racing.ts).
// ADMIN shifts / city jobs and property rent have no daerah binding, so
// weather deliberately does NOT touch them (applying it would be
// fabricated geography and a travel-arbitrage faucet).

import { eq } from "drizzle-orm";
import * as schema from "./schema";
import { REGIONS, logEvent, worldSalt, type Db } from "./game";
import { DAY_MS, gameDay } from "./missions";

export type WeatherKey = "cerah" | "berawan" | "hujan" | "badai";
export type SeasonKey = "kemarau" | "pancaroba-kh" | "hujan" | "pancaroba-hk";

export interface WeatherDef {
  key: WeatherKey;
  label: string;
  /** Company production modifier, percent (e.g. +10 / 0 / -10 / -20). */
  productionPct: number;
  /** War strike damage modifier, percent, both sides equally. */
  warPct: number;
  /** Gold fare to fly INTO a daerah with this weather. Tiket stays 1. */
  travelGold: number;
  /** Racing crash-chance addend, percentage points (total capped at 8%). */
  crashAddPp: number;
}

export const WEATHER_DEFS: WeatherDef[] = [
  { key: "cerah", label: "Cerah", productionPct: 10, warPct: 5, travelGold: 3, crashAddPp: 0 },
  { key: "berawan", label: "Berawan", productionPct: 0, warPct: 0, travelGold: 5, crashAddPp: 0 },
  { key: "hujan", label: "Hujan", productionPct: -10, warPct: -5, travelGold: 7, crashAddPp: 2 },
  { key: "badai", label: "Badai", productionPct: -20, warPct: -10, travelGold: 10, crashAddPp: 4 },
];

export function weatherDef(key: string): WeatherDef | null {
  return WEATHER_DEFS.find((w) => w.key === key) ?? null;
}

export interface SeasonDef {
  key: SeasonKey;
  label: string;
  /** Percent chance per weather state; sums to 100. Printed in the panel. */
  probabilities: Record<WeatherKey, number>;
}

// 28-day cycle, 4 phases x 7 days by gameDay mod 28:
// Kemarau (0-6), Pancaroba Kemarau->Hujan (7-13), Hujan (14-20),
// Pancaroba Hujan->Kemarau (21-27).
export const SEASONS: SeasonDef[] = [
  { key: "kemarau", label: "Kemarau", probabilities: { cerah: 55, berawan: 30, hujan: 13, badai: 2 } },
  { key: "pancaroba-kh", label: "Pancaroba Kemarau ke Hujan", probabilities: { cerah: 30, berawan: 35, hujan: 28, badai: 7 } },
  { key: "hujan", label: "Hujan", probabilities: { cerah: 12, berawan: 28, hujan: 45, badai: 15 } },
  { key: "pancaroba-hk", label: "Pancaroba Hujan ke Kemarau", probabilities: { cerah: 30, berawan: 35, hujan: 28, badai: 7 } },
];

export interface SeasonState {
  def: SeasonDef;
  /** 0-27 within the 28-day cycle. */
  cycleDay: number;
  /** 1-7 within the current phase. */
  phaseDay: number;
  /** Days from the start of today until the next phase begins (1 = tomorrow). */
  daysToNextSeason: number;
  nextDef: SeasonDef;
}

export function seasonForDay(day: number): SeasonState {
  const cycleDay = ((day % 28) + 28) % 28;
  const phase = Math.floor(cycleDay / 7);
  return {
    def: SEASONS[phase]!,
    cycleDay,
    phaseDay: (cycleDay % 7) + 1,
    daysToNextSeason: (phase + 1) * 7 - cycleDay,
    nextDef: SEASONS[(phase + 1) % SEASONS.length]!,
  };
}

// The Misi Harian mulberry PRNG (same algorithm as missions.ts dmRand /
// bursa-events.ts beRand), seeded by day + region hash.
function wRand(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable 32-bit hash of a daerah id (FNV-1a), so each daerah draws independently. */
export function regionHash(regionId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < regionId.length; i++) {
    h ^= regionId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

/**
 * The one weather draw: pure and deterministic. Same (day, daerah) always
 * yields the same state — for every citizen, every poll, and tomorrow's
 * forecast (day + 1) is exactly what tomorrow will be.
 */
export function weatherFor(day: number, regionId: string): WeatherDef {
  const season = seasonForDay(day).def;
  const seed = (Math.imul(day, 2654435761) ^ regionHash(regionId) ^ worldSalt() ^ 0x63_75_61_63) | 0; // salted server-side (Run 24)
  const roll = wRand(seed)() * 100;
  let acc = 0;
  for (const def of WEATHER_DEFS) {
    acc += season.probabilities[def.key];
    if (roll < acc) return def;
  }
  return WEATHER_DEFS[WEATHER_DEFS.length - 1]!;
}

/** Today's weather for a daerah, recomputed server-side inside an action. */
export function weatherToday(regionId: string, nowMs: number = Date.now()): WeatherDef {
  return weatherFor(gameDay(nowMs), regionId);
}

/** Signed percent for messages/UI: +10% / 0% / -10%. */
export function pctText(pct: number): string {
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

export interface RegionWeatherView extends WeatherDef {
  tomorrowKey: WeatherKey;
  tomorrowLabel: string;
}

/** Per-daerah snapshot fields: today's state + effects + tomorrow's label. */
export function regionWeatherView(day: number, regionId: string): RegionWeatherView {
  const today = weatherFor(day, regionId);
  const tomorrow = weatherFor(day + 1, regionId);
  return { ...today, tomorrowKey: tomorrow.key, tomorrowLabel: tomorrow.label };
}

/**
 * The getWorld `weather` block: season state, the viewer's daerah today +
 * tomorrow forecast, and the full printed effect/probability table for the
 * current season.
 */
export function weatherView(myRegionId: string, myRegionName: string, nowMs: number = Date.now()) {
  const day = gameDay(nowMs);
  const season = seasonForDay(day);
  const expiresAt = (day + 1) * DAY_MS;
  return {
    day,
    seasonKey: season.def.key,
    seasonLabel: season.def.label,
    cycleDay: season.cycleDay,
    phaseDay: season.phaseDay,
    phaseDays: 7,
    cycleDays: 28,
    daysToNextSeason: season.daysToNextSeason,
    nextSeasonLabel: season.nextDef.label,
    expiresAt,
    msLeft: Math.max(0, expiresAt - nowMs),
    myRegionId,
    myRegionName,
    today: weatherFor(day, myRegionId),
    tomorrow: weatherFor(day + 1, myRegionId),
    table: WEATHER_DEFS.map((def) => ({ ...def, probabilityPct: season.def.probabilities[def.key] })),
  };
}

/**
 * Kronik line, exactly once per UTC day: the weather_days primary key on
 * `day` plus onConflictDoNothing makes concurrent 2.5 s polls safe — only
 * the insert that lands writes the Chronicle line (the bursa_events
 * pattern). Counts are computed from the same pure function every
 * citizen's snapshot uses.
 */
export async function ensureWeatherDay(db: Db, nowMs: number = Date.now()): Promise<void> {
  const day = gameDay(nowMs);
  const [existing] = await db.select().from(schema.weatherDays).where(eq(schema.weatherDays.day, day));
  if (existing) return;
  const season = seasonForDay(day).def;
  let badai = 0;
  let hujan = 0;
  for (const r of REGIONS) {
    const w = weatherFor(day, r.id);
    if (w.key === "badai") badai++;
    else if (w.key === "hujan") hujan++;
  }
  const inserted = await db
    .insert(schema.weatherDays)
    .values({ day, seasonKey: season.key, badaiCount: badai, hujanCount: hujan, createdAt: nowMs })
    .onConflictDoNothing()
    .returning();
  if (inserted.length > 0) {
    await logEvent(
      db,
      "weather",
      `Cuaca & Musim: musim ${season.label} hari ini — ${badai} daerah Badai dan ${hujan} daerah Hujan dari ${REGIONS.length} daerah.`,
      undefined,
      { day, season: season.key, badai, hujan },
    );
  }
}
