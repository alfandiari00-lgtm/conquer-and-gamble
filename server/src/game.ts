// Shared game constants and server-side helpers.
// Every number here is enforced by the server; the client only displays them.

import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { Ctx } from "@hatch/space-sdk";
import * as schema from "./schema";

export type Db = ReturnType<Ctx["db"]>;
export type Citizen = typeof schema.citizens.$inferSelect;

// ---------- Regions: all 38 Indonesian daerah, standalone ----------
export const REGIONS: { id: string; name: string; deposit: string }[] = [
  { id: "aceh", name: "Aceh", deposit: "minyak" },
  { id: "sumut", name: "Sumatera Utara", deposit: "minyak" },
  { id: "sumbar", name: "Sumatera Barat", deposit: "batubara" },
  { id: "riau", name: "Riau", deposit: "minyak" },
  { id: "kepri", name: "Kepulauan Riau", deposit: "tembaga" },
  { id: "jambi", name: "Jambi", deposit: "batubara" },
  { id: "sumsel", name: "Sumatera Selatan", deposit: "batubara" },
  { id: "babel", name: "Kepulauan Bangka Belitung", deposit: "tembaga" },
  { id: "bengkulu", name: "Bengkulu", deposit: "gandum" },
  { id: "lampung", name: "Lampung", deposit: "gandum" },
  { id: "banten", name: "Banten", deposit: "kapas" },
  { id: "jakarta", name: "Jakarta Raya", deposit: "elektronik" },
  { id: "jabar", name: "Jawa Barat", deposit: "kapas" },
  { id: "jateng", name: "Jawa Tengah", deposit: "gandum" },
  { id: "yogyakarta", name: "Yogyakarta", deposit: "kapas" },
  { id: "jatim", name: "Jawa Timur", deposit: "gandum" },
  { id: "kalbar", name: "Kalimantan Barat", deposit: "kayu" },
  { id: "kalteng", name: "Kalimantan Tengah", deposit: "kayu" },
  { id: "kalsel", name: "Kalimantan Selatan", deposit: "batubara" },
  { id: "kaltim", name: "Kalimantan Timur", deposit: "minyak" },
  { id: "kaltara", name: "Kalimantan Utara", deposit: "minyak" },
  { id: "sulut", name: "Sulawesi Utara", deposit: "tembaga" },
  { id: "gorontalo", name: "Gorontalo", deposit: "gandum" },
  { id: "sulteng", name: "Sulawesi Tengah", deposit: "besi" },
  { id: "sulbar", name: "Sulawesi Barat", deposit: "gandum" },
  { id: "sulsel", name: "Sulawesi Selatan", deposit: "besi" },
  { id: "sultra", name: "Sulawesi Tenggara", deposit: "besi" },
  { id: "bali", name: "Bali", deposit: "kapas" },
  { id: "ntb", name: "Nusa Tenggara Barat", deposit: "tembaga" },
  { id: "ntt", name: "Nusa Tenggara Timur", deposit: "kayu" },
  { id: "maluku", name: "Maluku", deposit: "kayu" },
  { id: "malut", name: "Maluku Utara", deposit: "besi" },
  { id: "papuabaratdaya", name: "Papua Barat Daya", deposit: "tembaga" },
  { id: "papuabarat", name: "Papua Barat", deposit: "minyak" },
  { id: "papuatengah", name: "Papua Tengah", deposit: "tembaga" },
  { id: "papua", name: "Papua", deposit: "kayu" },
  { id: "papuapegunungan", name: "Papua Pegunungan", deposit: "gandum" },
  { id: "papuaselatan", name: "Papua Selatan", deposit: "gandum" },
];

export const ITEMS: Record<string, { name: string; kind: "raw" | "good" | "component" | "munition" }> = {
  gandum: { name: "Gandum (Grain)", kind: "raw" },
  kapas: { name: "Kapas (Cotton)", kind: "raw" },
  kayu: { name: "Kayu (Timber)", kind: "raw" },
  besi: { name: "Besi (Iron)", kind: "raw" },
  batubara: { name: "Batu Bara (Coal)", kind: "raw" },
  tembaga: { name: "Tembaga (Copper)", kind: "raw" },
  minyak: { name: "Minyak (Oil)", kind: "raw" },
  roti: { name: "Roti (Bread)", kind: "good" },
  tiket: { name: "Tiket (Ticket)", kind: "good" },
  listrik: { name: "Listrik (Electricity)", kind: "good" },
  bahanbangunan: { name: "Bahan Bangunan", kind: "component" },
  bahanbakar: { name: "Bahan Bakar (Fuel)", kind: "component" },
  elektronik: { name: "Elektronik", kind: "component" },
  senjata: { name: "Senjata (Weapons)", kind: "munition" },
  drone: { name: "Drone", kind: "munition" },
  kapal: { name: "Kapal (Ship)", kind: "munition" },
};

// Company recipes: inputs consumed per unit of product produced.
export const COMPANY_KINDS = {
  tambang: { label: "Tambang (Resource Plant)", cost: 100 },
  pabrik: { label: "Pabrik (Factory)", cost: 100 },
  ringan: { label: "Industri Ringan (Light Industry)", cost: 250 },
  berat: { label: "Industri Berat (Heavy Industry)", cost: 500 },
} as const;

export const RECIPES: Record<string, { inputs: Record<string, number>; unitsPerBlock: number }> = {
  // tambang products are the region deposit raw itself (no inputs)
  roti: { inputs: { gandum: 8 }, unitsPerBlock: 1 }, // Run22 margin: floor 12 - input 8 - wage 2 = +2
  senjata: { inputs: { besi: 8 }, unitsPerBlock: 1 }, // floor 12 - 8 - 2 = +2
  tiket: { inputs: { minyak: 20 }, unitsPerBlock: 1 }, // floor 25 - 20 - 2 = +3 (was -2)
  listrik: { inputs: { batubara: 2 }, unitsPerBlock: 4 }, // 4x floor 3 - 4x2 input - 2 wage = +2/block (was -10)
  bahanbangunan: { inputs: { besi: 4, kayu: 4 }, unitsPerBlock: 1 },
  bahanbakar: { inputs: { batubara: 4, minyak: 4 }, unitsPerBlock: 1 },
  elektronik: { inputs: { tembaga: 4, kapas: 4 }, unitsPerBlock: 1 },
  drone: { inputs: { elektronik: 2, bahanbangunan: 1, bahanbakar: 1 }, unitsPerBlock: 1 },
  kapal: { inputs: { bahanbangunan: 2, bahanbakar: 1, elektronik: 1 }, unitsPerBlock: 1 },
};

export const KIND_PRODUCTS: Record<string, string[]> = {
  tambang: [], // deposit raw of the region
  pabrik: ["roti", "senjata", "tiket", "listrik"],
  ringan: ["bahanbangunan", "bahanbakar", "elektronik"],
  berat: ["drone", "kapal"],
};

export const CRIMES = [
  { key: "search", name: "Cari Uang Receh", nerve: 2, baseChance: 0.92, payMin: 3, payMax: 7, jailMin: 5 },
  { key: "shoplift", name: "Mengutil di Toko", nerve: 4, baseChance: 0.85, payMin: 8, payMax: 18, jailMin: 10 },
  { key: "pickpocket", name: "Copet Dompet", nerve: 5, baseChance: 0.8, payMin: 10, payMax: 24, jailMin: 15 },
  { key: "graffiti", name: "Corat-coret Grafiti", nerve: 2, baseChance: 0.88, payMin: 5, payMax: 12, jailMin: 8 },
  { key: "skimming", name: "Skimming Kartu ATM", nerve: 6, baseChance: 0.72, payMin: 15, payMax: 32, jailMin: 25 },
  { key: "burglary", name: "Bobol Rumah", nerve: 8, baseChance: 0.66, payMin: 22, payMax: 48, jailMin: 40 },
  { key: "bootleg", name: "Jual Miras Ilegal", nerve: 10, baseChance: 0.6, payMin: 32, payMax: 66, jailMin: 60 },
] as const;

export const ADMIN_POSTS = [
  { key: "clerk", title: "Petugas Registrasi", pay: 12, slots: 3 },
  { key: "courier", title: "Kurir Negara", pay: 14, slots: 3 },
  { key: "census", title: "Petugas Sensus", pay: 16, slots: 2 },
  { key: "works", title: "Teknisi Pekerjaan Umum", pay: 18, slots: 2 },
] as const;

// Run 22: city jobs differentiated (pay/XP/requirement) so medic no
// longer strictly dominates identical-requirement jobs.
export const CITY_JOBS = [
  { key: "army", name: "Army — Private", pay: 13, xp: 9, minLevel: 1, energy: 10 },
  { key: "grocer", name: "Grocer — Bag Boy", pay: 15, xp: 5, minLevel: 1, energy: 10 },
  { key: "dealer", name: "Casino — Dealer", pay: 18, xp: 6, minLevel: 5, energy: 10 },
  { key: "medic", name: "Medical — Student", pay: 24, xp: 8, minLevel: 10, energy: 15 },
] as const;

// ---------- Jalur Pendidikan (education tracks) ----------
// 5 tracks × 3 tiers (Pengantar → Menengah → Sarjana), Torn-education
// shaped but at this game's pace: intro 10 minutes, middle 30 minutes,
// finale 2 hours, one course at a time (education_enrollments, citizen PK).
// The five pre-existing instant courses ARE the finales — same keys
// (sports/psych/law/business/strategy), same gold/Energy costs, same
// finale perks — so existing `course_<key>` inventory rows keep working
// untouched (grandfathered: never re-bought, perk never reduced, and the
// holder may still study that track's Pengantar then Menengah).
// Completion is the inventory sentinel `course_<key>` qty 1, exactly as
// before; every perk check below reads those keys (single source of
// truth). Perks stack additively within a track.
export type CourseTier = "intro" | "mid" | "finale";

export interface CourseDef {
  key: string;
  track: string;
  tier: CourseTier;
  tierLabel: string; // Pengantar | Menengah | Sarjana
  name: string;
  gold: number;
  energy: number;
  durationMinutes: number;
  xp: number; // granted on completion, through addXp
  perk: string; // printed verbatim in the Pendidikan panel
}

export interface EducationTrack {
  key: string;
  name: string;
  totalPerk: string; // the three tiers summed, printed on the track card
  courses: CourseDef[]; // intro, mid, finale — in study order
}

const intro = (track: string, base: string, perk: string): CourseDef => ({
  key: `${track}_intro`, track, tier: "intro", tierLabel: "Pengantar",
  name: `Pengantar ${base}`, gold: 20, energy: 10, durationMinutes: 10, xp: 20, perk,
});
const mid = (track: string, base: string, perk: string): CourseDef => ({
  key: `${track}_mid`, track, tier: "mid", tierLabel: "Menengah",
  name: `${base} Menengah`, gold: 40, energy: 20, durationMinutes: 30, xp: 50, perk,
});
const finale = (track: string, base: string, gold: number, energy: number, perk: string): CourseDef => ({
  key: track, track, tier: "finale", tierLabel: "Sarjana",
  name: base, gold, energy, durationMinutes: 120, xp: 100, perk,
});

export const EDUCATION_TRACKS: EducationTrack[] = [
  {
    key: "sports", name: "Ilmu Olahraga",
    totalPerk: "Hasil gym +4% bila ketiga tingkat lulus (+1% +1% +2%).",
    courses: [
      intro("sports", "Ilmu Olahraga", "Hasil gym +1%"),
      mid("sports", "Ilmu Olahraga", "Hasil gym +1%"),
      finale("sports", "Ilmu Olahraga", 40, 30, "Hasil gym +2%"),
    ],
  },
  {
    key: "psych", name: "Psikologi",
    totalPerk: "Peluang kejahatan +15 poin persen bila ketiga tingkat lulus (+2 +3 +10; peluang total maks 97%).",
    courses: [
      intro("psych", "Psikologi", "Peluang kejahatan +2 poin persen"),
      mid("psych", "Psikologi", "Peluang kejahatan +3 poin persen"),
      finale("psych", "Psikologi", 60, 40, "Peluang kejahatan +10 poin persen"),
    ],
  },
  {
    key: "law", name: "Hukum",
    totalPerk: "Bust-out +10 poin persen peluang dan biaya Nerve −2 (min 1) bila ketiga tingkat lulus.",
    courses: [
      intro("law", "Hukum", "Peluang bust-out +3 poin persen"),
      mid("law", "Hukum", "Biaya Nerve bust-out −1 (min 1)"),
      finale("law", "Hukum", 60, 40, "Peluang bust-out +7 poin persen dan biaya Nerve −1 lagi (min 1)"),
    ],
  },
  {
    key: "business", name: "Manajemen Bisnis",
    totalPerk: "Output shift perusahaan +16% bila ketiga tingkat lulus (+3% +3% +10%).",
    courses: [
      intro("business", "Manajemen Bisnis", "Output shift perusahaan +3%"),
      mid("business", "Manajemen Bisnis", "Output shift perusahaan +3%"),
      finale("business", "Manajemen Bisnis", 80, 50, "Output shift perusahaan +10%"),
    ],
  },
  {
    key: "strategy", name: "Strategi Militer",
    totalPerk: "Damage serangan perang +8% bila ketiga tingkat lulus (+1% +2% +5%).",
    courses: [
      intro("strategy", "Strategi Militer", "Damage serangan perang +1%"),
      mid("strategy", "Strategi Militer", "Damage serangan perang +2%"),
      finale("strategy", "Strategi Militer", 100, 50, "Damage serangan perang +5%"),
    ],
  },
];

export const COURSES: CourseDef[] = EDUCATION_TRACKS.flatMap((t) => t.courses);
export const TOTAL_COURSES = COURSES.length; // 15

export function courseByKey(key: string): CourseDef | null {
  return COURSES.find((c) => c.key === key) ?? null;
}
export function trackOfCourse(course: CourseDef): EducationTrack {
  return EDUCATION_TRACKS.find((t) => t.key === course.track) ?? EDUCATION_TRACKS[0]!;
}
/** The course that must be completed before this one (null for Pengantar). */
export function prerequisiteOf(course: CourseDef): CourseDef | null {
  const track = trackOfCourse(course);
  const idx = track.courses.findIndex((c) => c.key === course.key);
  return idx > 0 ? track.courses[idx - 1]! : null;
}
export function durationText(durationMinutes: number): string {
  return durationMinutes < 60 ? `${durationMinutes} menit` : `${durationMinutes / 60} jam`;
}

// Perk totals from the course_* inventory keys — the ONLY place perk
// numbers are summed, so actions and the snapshot can never disagree.
export interface EducationBonuses {
  gymPct: number; // sports: 1 + 1 + 2
  crimePp: number; // psych: 2 + 3 + 10 (percentage points, cap applied by caller)
  bustChancePp: number; // law: 3 (intro) + 7 (finale)
  bustNerveDiscount: number; // law: 1 (mid) + 1 (finale), cost floor 1 at call site
  businessPct: number; // business: 3 + 3 + 10
  warPct: number; // strategy: 1 + 2 + 5
}
// Run 27: a grandfathered finale holder counts as holding the lower
// tiers too (held-or-higher) — otherwise their perk total caps at the
// finale alone and the Belajar mission can become impossible.
export function courseHeldOrHigher(inv: Record<string, number>, courseKey: string): boolean {
  const course = courseByKey(courseKey);
  if (!course) return (inv[`course_${courseKey}`] ?? 0) > 0;
  const track = trackOfCourse(course);
  const idx = track.courses.findIndex((c) => c.key === courseKey);
  return track.courses.slice(Math.max(0, idx)).some((c) => (inv[`course_${c.key}`] ?? 0) > 0);
}
export function educationBonuses(inv: Record<string, number>): EducationBonuses {
  const has = (key: string) => (courseHeldOrHigher(inv, key) ? 1 : 0);
  return {
    gymPct: has("sports_intro") + has("sports_mid") + 2 * has("sports"),
    crimePp: 2 * has("psych_intro") + 3 * has("psych_mid") + 10 * has("psych"),
    bustChancePp: 3 * has("law_intro") + 7 * has("law"),
    bustNerveDiscount: has("law_mid") + has("law"),
    businessPct: 3 * has("business_intro") + 3 * has("business_mid") + 10 * has("business"),
    warPct: has("strategy_intro") + 2 * has("strategy_mid") + 5 * has("strategy"),
  };
}
export function completedCourseCount(inv: Record<string, number>): number {
  return COURSES.filter((c) => courseHeldOrHigher(inv, c.key)).length;
}
/** Tracks whose all three tiers are complete (Wisudawan metric). */
export function completedTrackCount(inv: Record<string, number>): number {
  return EDUCATION_TRACKS.filter((t) => t.courses.every((c) => courseHeldOrHigher(inv, c.key))).length;
}

// ---------- XP / levels (Parlementum curve) ----------
export function xpForLevel(n: number): number {
  if (n <= 1) return 0;
  return Math.floor(5.32 * Math.pow(n - 1, 2.6986));
}
export function levelOf(xp: number): number {
  let lvl = 1;
  while (xpForLevel(lvl + 1) <= xp && lvl < 300) lvl++;
  return lvl;
}
export function energyCap(level: number): number {
  return Math.min(300, 100 + 5 * (level - 1));
}
export function lifeCap(level: number): number {
  return Math.round(100 + (4900 / 99) * (level - 1));
}
export function nerveCap(crimeXp: number): number {
  return Math.min(60, 25 + Math.floor(crimeXp / 50) * 5);
}

// Clamp every bar to its level cap (and to >= 0). This is the single choke
// point for bar writes: settleCitizen and saveCitizen both pass through it,
// so no action path — gym, crimes, attacks, items, war strikes — can ever
// store an over-cap Energy/Nerve/Happy/Life value again.
export function clampBars(row: Citizen): Citizen {
  const level = levelOf(row.xp);
  return {
    ...row,
    // Run 27: crimeXp caps at 400 (350 = max nerveCap, +50 bounded
    // buffer) so failure penalties can never be out-farmed forever.
    crimeXp: Math.max(0, Math.min(400, row.crimeXp)),
    energy: Math.max(0, Math.min(energyCap(level), row.energy)),
    nerve: Math.max(0, Math.min(nerveCap(row.crimeXp), row.nerve)),
    happy: Math.max(0, Math.min(100, row.happy)),
    life: Math.max(0, Math.min(lifeCap(level), row.life)),
  };
}

// ---------- World bootstrap ----------
let cachedSalt: number | null = null;
export function worldSalt(): number { return cachedSalt ?? 0; }
export async function ensureWorld(db: Db): Promise<void> {
  const existing = await db.select().from(schema.world);
  if (existing.length === 0) {
    const now = Date.now();
    await db.insert(schema.world).values({
      id: 1,
      treasuryGold: 100000,
      cycle: 1,
      ballot: "parliament",
      ballotEndsAt: now + 24 * 3600_000,
      nextBallotAt: now + 14 * 24 * 3600_000,
      weatherSalt: randInt(1, 2147483646),
    });
  } else {
    // Repair a legacy world row whose next ballot was never scheduled: the
    // Politics tab must always be able to show a real countdown.
    const w = existing[0]!;
    if (!w.weatherSalt) {
      const salt = randInt(1, 2147483646);
      await db.update(schema.world).set({ weatherSalt: salt }).where(eq(schema.world.id, w.id));
      cachedSalt = salt;
    } else cachedSalt = w.weatherSalt;
    if (w.ballot === "closed" && (!w.nextBallotAt || w.nextBallotAt <= 0)) {
      await db
        .update(schema.world)
        .set({ nextBallotAt: Date.now() + 14 * 24 * 3600_000 })
        .where(eq(schema.world.id, w.id));
    }
  }
  if (cachedSalt === null) {
    const [w2] = await db.select().from(schema.world);
    cachedSalt = w2?.weatherSalt ?? 0;
  }
  const regs = await db.select().from(schema.regions);
  if (regs.length === 0) {
    await db.insert(schema.regions).values(
      REGIONS.map((r) => ({ id: r.id, name: r.name, deposit: r.deposit })),
    );
  }
}

// ---------- Citizen loading with lazy regen + daily resets ----------
export interface LoadedCitizen {
  row: Citizen;
  level: number;
}

export async function loadCitizen(db: Db, citizenId: number): Promise<LoadedCitizen | null> {
  const [row] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, citizenId));
  if (!row) return null;
  return settleCitizen(db, row);
}

export async function settleCitizen(db: Db, row: Citizen): Promise<LoadedCitizen> {
  const now = Date.now();
  const level = levelOf(row.xp);
  // Per-bar regen clocks (Run 20): each bar keeps its own timestamp in
  // regen_json and advances ONLY by the time converted into whole points,
  // so the 2.5 s getWorld poll can no longer floor away fractional regen
  // (previously barsUpdatedAt=now on every settle killed online regen).
  let clocks: Record<string, number> = {};
  try { clocks = JSON.parse(row.regenJson || "{}") as Record<string, number>; } catch { clocks = {}; }
  const base = row.barsUpdatedAt > 0 ? row.barsUpdatedAt : now;
  const regen = (value: number, cap: number, periodMs: number, key: string): number => {
    let ts = typeof clocks[key] === "number" && clocks[key]! > 0 ? clocks[key]! : base;
    if (value >= cap) { clocks[key] = now; return Math.min(cap, value); }
    const gain = Math.floor(Math.max(0, now - ts) / periodMs);
    if (gain > 0) {
      value = Math.min(cap, value + gain);
      ts = value >= cap ? now : ts + gain * periodMs;
    }
    clocks[key] = ts;
    return value;
  };
  const energy = regen(row.energy, energyCap(level), 60_000, "energy"); // +1/min
  const nerve = regen(row.nerve, nerveCap(row.crimeXp), 300_000, "nerve"); // +1/5min
  // Happy (Run 21): no longer a one-way ratchet to 100. Above 50 it
  // decays 1 per 30 min toward 50; below 50 it recovers 1 per 3 min
  // toward 50. Libur Negara (+20) and items are how it goes high, and
  // the gym multiplier (0.5 + happy/100) now actually varies.
  let happy = row.happy;
  {
    let ts = typeof clocks["happy"] === "number" && clocks["happy"]! > 0 ? clocks["happy"]! : base;
    if (happy > 50) {
      const loss = Math.floor(Math.max(0, now - ts) / 1_800_000);
      if (loss > 0) { happy = Math.max(50, happy - loss); ts = happy <= 50 ? now : ts + loss * 1_800_000; }
    } else if (happy < 50) {
      const gain = Math.floor(Math.max(0, now - ts) / 180_000);
      if (gain > 0) { happy = Math.min(50, happy + gain); ts = happy >= 50 ? now : ts + gain * 180_000; }
    } else {
      ts = now;
    }
    clocks["happy"] = ts;
  }
  // Life: 1% of cap per minute -> one point every 6,000,000/cap ms.
  const life = regen(row.life, lifeCap(level), Math.max(1000, Math.floor(6_000_000 / lifeCap(level))), "life");
  if (row.jailedUntil > 0 && row.jailedUntil <= now) row = { ...row, jailedUntil: 0 };
  if (row.hospitalUntil > 0 && row.hospitalUntil <= now) row = { ...row, hospitalUntil: 0 };
  // ADMIN sunset: reaching Level 10 auto-releases the post and its slot.
  let adminPost = row.adminPost;
  if (level >= 10 && adminPost) {
    await db.delete(schema.adminAssignments).where(eq(schema.adminAssignments.citizenId, row.id));
    adminPost = null;
  }
  const today = new Date().toISOString().slice(0, 10);
  let { ticketsLeft, lossToday, casinoDay } = row;
  if (casinoDay !== today) {
    ticketsLeft = 75;
    lossToday = 0;
    casinoDay = today;
  }
  const settled: Citizen = clampBars({
    ...row, energy, nerve, happy, life, ticketsLeft, lossToday, casinoDay,
    barsUpdatedAt: now, regenJson: JSON.stringify(clocks), adminPost,
  });
  await db
    .update(schema.citizens)
    .set({
      energy: settled.energy, nerve: settled.nerve, happy: settled.happy, life: settled.life,
      ticketsLeft: settled.ticketsLeft, lossToday: settled.lossToday, casinoDay: settled.casinoDay,
      barsUpdatedAt: now, regenJson: settled.regenJson, adminPost,
      jailedUntil: settled.jailedUntil, hospitalUntil: settled.hospitalUntil,
      // onlineAt is NOT written here: settling a target (attack/bust) must
      // not make them look online. auth() stamps it for the caller only.
    })
    .where(eq(schema.citizens.id, row.id));
  return { row: settled, level };
}

export async function saveCitizen(db: Db, row: Citizen): Promise<void> {
  // region_id is owned by Perjalanan Dalam Transit settlement
  // (settleTravel moves it on arrival; no action changes it through a
  // whole-row save anymore). Preserve the stored value so a stale row
  // loaded before a lazy arrival settle can never drag a landed
  // citizen back to their origin daerah.
  const [current] = await db
    .select({
      regionId: schema.citizens.regionId,
      lastActionAt: schema.citizens.lastActionAt,
      onlineAt: schema.citizens.onlineAt,
      regenJson: schema.citizens.regenJson,
      barsUpdatedAt: schema.citizens.barsUpdatedAt,
      adminLastShiftAt: schema.citizens.adminLastShiftAt,
      adminTenureStartAt: schema.citizens.adminTenureStartAt,
      adminLastResignAt: schema.citizens.adminLastResignAt,
      cityJobDay: schema.citizens.cityJobDay,
      lastArrivalAt: schema.citizens.lastArrivalAt,
      holidayDay: schema.citizens.holidayDay,
      citizenshipAt: schema.citizens.citizenshipAt,
      kncMilli: schema.citizens.kncMilli,
      supplyDay: schema.citizens.supplyDay,
      arrivalRevealAt: schema.citizens.arrivalRevealAt,
    })
    .from(schema.citizens)
    .where(eq(schema.citizens.id, row.id));
  // lastActionAt is owned by the atomic rateGate; a whole-row save must
  // never resurrect the stale value loaded before the gate ran.
  const next = current ? { ...row, ...current } : row;
  await db.update(schema.citizens).set(clampBars(next)).where(eq(schema.citizens.id, row.id));
}

// Rate limit: one state-changing action per 400 ms per citizen. Atomic
// conditional UPDATE — parallel calls cannot both pass (Run 20).
export async function rateGate(db: Db, row: Citizen): Promise<void> {
  const now = Date.now();
  const updated = await db
    .update(schema.citizens)
    .set({ lastActionAt: now })
    .where(and(eq(schema.citizens.id, row.id), lte(schema.citizens.lastActionAt, now - 400)))
    .returning({ id: schema.citizens.id });
  if (updated.length === 0) throw new Error("Terlalu cepat — beri server jeda sejenak, lalu coba lagi.");
}

// Tax that can never be split to zero: ceil, minimum 1 on any positive
// taxable amount, stated rate unchanged (Run 20).
export function taxCeil(amount: number, rate: number): number {
  if (amount <= 0 || rate <= 0) return 0;
  return Math.max(1, Math.ceil(amount * rate));
}

/**
 * Run 23 treasury half-tax with fractional carry. Half of `tax` belongs
 * to the seller's country treasury and half to the world treasury, but
 * gold is integer: instead of rounding per transaction (ceil let 50
 * split sales at tax 1 route 50 gold to the country instead of 25;
 * floor routed 0), the odd half is carried on the country row
 * (tax_carry_half, 0/1 half-gold units). Two tax-1 sales credit the
 * country exactly 1 in total; 50x tax-1 = 25, identical to one tax-50
 * sale. Returns the country share credited by this call; the caller
 * credits tax - share to the world treasury. No country -> share 0.
 */
export async function creditHalfTax(db: Db, countryId: number | null, tax: number): Promise<number> {
  if (tax <= 0 || !countryId) return 0;
  // Run 30 (report 06 F4): ONE atomic statement computes the share
  // from the carry bit in SQL — the old CAS loop returned
  // floor(tax/2) uncredited after 8 failures (silent burn).
  const [country] = await db.select().from(schema.countries).where(eq(schema.countries.id, countryId));
  if (!country) return 0;
  const share = Math.floor((tax + (country.taxCarryHalf ? 1 : 0)) / 2);
  const updated = await db
    .update(schema.countries)
    .set({
      treasuryGold: sql`${schema.countries.treasuryGold} + (${tax} + ${schema.countries.taxCarryHalf}) / 2`,
      taxCarryHalf: sql`(${tax} + ${schema.countries.taxCarryHalf}) % 2`,
    })
    .where(eq(schema.countries.id, countryId))
    .returning({ id: schema.countries.id });
  if (updated.length === 0) throw new Error("Kas negara tujuan pajak tidak ditemukan — transaksi dibatalkan agar pajak tidak hangus.");
  return share;
}

/**
 * Run 24 split-consistent seller tax: exact tax accumulates in
 * milli-gold on a hidden inventory sentinel; integer tax charged is
 * floor(carry + exact). 50+50 at 1% charges 0 then 1 = 1, exactly like
 * one 100 sale; no per-fill minimum-1 inflation. The sub-gold remainder
 * is never lost, it carries to the seller's next taxable sale.
 */
/** Run 31 (report 05#6): tax amount WITHOUT consuming carry. Fill
 * flows peek before the CAS and consume via sellerTax only after
 * the CAS lands — a CAS miss no longer eats the seller's carry. */
export async function sellerTaxPeek(db: Db, citizenId: number, amount: number, rate: number): Promise<number> {
  if (amount <= 0 || rate <= 0) return 0;
  const [row] = await db.select().from(schema.inventory)
    .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, "_taxcarry")));
  return Math.floor(((row?.qty ?? 0) + Math.round(amount * rate * 1000)) / 1000);
}
export interface SellerTaxQuote { tax: number; oldCarry: number; newCarry: number; hasRow: boolean }
/** Run 33: quote without consuming; carryStmt consumes exactly
 * once inside the fill batch (gated on the CAS via changes()). */
export async function sellerTaxQuote(db: Db, citizenId: number, amount: number, rate: number): Promise<SellerTaxQuote> {
  const [row] = await db.select().from(schema.inventory)
    .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, "_taxcarry")));
  const oldCarry = row?.qty ?? 0;
  if (amount <= 0 || rate <= 0) return { tax: 0, oldCarry, newCarry: oldCarry, hasRow: !!row };
  const totalMilli = oldCarry + Math.round(amount * rate * 1000);
  return { tax: Math.floor(totalMilli / 1000), oldCarry, newCarry: totalMilli % 1000, hasRow: !!row };
}
export function sellerTaxCarryStmt(db: Db, citizenId: number, quote: SellerTaxQuote) {
  if (quote.hasRow) {
    return db.update(schema.inventory).set({ qty: quote.newCarry })
      .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, "_taxcarry"),
        eq(schema.inventory.qty, quote.oldCarry), sql`changes() > 0`));
  }
  return db.run(sql`INSERT INTO inventory (citizen_id, item, qty)
    SELECT ${citizenId}, '_taxcarry', ${quote.newCarry} WHERE changes() > 0
    ON CONFLICT(citizen_id, item) DO UPDATE SET qty = ${quote.newCarry} WHERE qty = ${quote.oldCarry} AND changes() > 0`);
}
export async function sellerTax(db: Db, citizenId: number, amount: number, rate: number): Promise<number> {
  if (amount <= 0 || rate <= 0) return 0;
  // Run 29 (report 07 A1): CAS the milli-carry per seller so parallel
  // fills serialize on the carry value — 5x19g parallel charges the
  // same total tax as sequential, never 0. Carry is absolute milli,
  // persists across days/countries/pass toggles; rate-0 fills return
  // above without touching it.
  for (let attempt = 0; attempt < 16; attempt++) {
    const [row] = await db.select().from(schema.inventory)
      .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, "_taxcarry")));
    const carry = row?.qty ?? 0;
    const totalMilli = carry + Math.round(amount * rate * 1000);
    const tax = Math.floor(totalMilli / 1000);
    const nextCarry = totalMilli % 1000;
    if (!row) {
      if (nextCarry === 0) return tax;
      const inserted = await db.insert(schema.inventory)
        .values({ citizenId, item: "_taxcarry", qty: nextCarry })
        .onConflictDoNothing().returning({ id: schema.inventory.id });
      if (inserted.length > 0) return tax;
      continue;
    }
    if (nextCarry === carry) return tax;
    const updated = await db.update(schema.inventory).set({ qty: nextCarry })
      .where(and(eq(schema.inventory.id, row.id), eq(schema.inventory.qty, carry)))
      .returning({ id: schema.inventory.id });
    if (updated.length > 0) return tax;
  }
  throw new Error("Pajak penjual sedang diproses bersamaan — coba lagi.");
}

export const STAT_CAP = 1000;

export async function addXp(db: Db, row: Citizen, amount: number, extra?: { goldDelta?: number; crimeXpDelta?: number; energyDelta?: number }): Promise<{ row: Citizen; level: number; leveledUp: boolean }> {
  // Run35: relative XP/gold update with CAS retry — a stale snapshot
  // can no longer overwrite parallel XP/gold changes absolutely.
  // Run42: callers that used to smuggle gold/crimeXp/energy changes in
  // via the passed row (crime pay, mug steal, attack energy cost) lost
  // them silently — addXp reloads the fresh DB row and the following
  // saveCitizen(gained.row) wrote the unmodified values back (mug steal
  // burned, crime pay burned, attack energy refunded; proven sandbox
  // exact-diff 500 gold). Deltas now travel explicitly and apply
  // relatively inside the same CAS update.
  const goldDelta = extra?.goldDelta ?? 0;
  const crimeXpDelta = extra?.crimeXpDelta ?? 0;
  const energyDelta = extra?.energyDelta ?? 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const [fresh] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, row.id));
    const base = fresh ?? row;
    const before = levelOf(base.xp);
    const xp = base.xp + amount;
    const after = levelOf(xp);
    let levelGold = 0;
    if (after > before) for (let l = before + 1; l <= after; l++) levelGold += 3 * l;
    const updated = await db.update(schema.citizens)
      .set({
        xp: sql`${schema.citizens.xp} + ${amount}`,
        gold: sql`${schema.citizens.gold} + ${levelGold + goldDelta}`,
        crimeXp: sql`min(400, max(0, ${schema.citizens.crimeXp} + ${crimeXpDelta}))`,
        energy: sql`max(0, ${schema.citizens.energy} + ${energyDelta})`,
      })
      .where(and(eq(schema.citizens.id, row.id), eq(schema.citizens.xp, base.xp)))
      .returning({ id: schema.citizens.id });
    if (updated.length > 0 || !fresh) {
      return { row: { ...base, xp, gold: base.gold + levelGold + goldDelta, crimeXp: Math.min(400, Math.max(0, base.crimeXp + crimeXpDelta)), energy: Math.max(0, base.energy + energyDelta) }, level: after, leveledUp: after > before };
    }
  }
  const [fresh] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, row.id));
  const base = fresh ?? row;
  return { row: base, level: levelOf(base.xp), leveledUp: false };
}

export async function logEvent(
  db: Db,
  kind: string,
  text: string,
  citizenId?: number,
  meta?: Record<string, unknown>,
): Promise<void> {
  await db.insert(schema.events).values({ kind, text, citizenId: citizenId ?? null, metaJson: meta ? JSON.stringify(meta) : "" });
}

export async function getInventory(db: Db, citizenId: number): Promise<Record<string, number>> {
  const rows = await db.select().from(schema.inventory).where(eq(schema.inventory.citizenId, citizenId));
  const out: Record<string, number> = {};
  for (const r of rows) if (r.qty > 0) out[r.item] = (out[r.item] ?? 0) + r.qty;
  return out;
}

export async function changeInventory(
  db: Db,
  citizenId: number,
  item: string,
  delta: number,
): Promise<number> {
  if (delta === 0) {
    const inv = await getInventory(db, citizenId);
    return inv[item] ?? 0;
  }
  if (delta < 0) {
    const [existing] = await db
      .select()
      .from(schema.inventory)
      .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, item)));
    if (!existing) return 0;
  }
  const [row] = await db
    .insert(schema.inventory)
    .values({ citizenId, item, qty: Math.max(0, delta) })
    .onConflictDoUpdate({
      target: [schema.inventory.citizenId, schema.inventory.item],
      set: { qty: sql`max(0, ${schema.inventory.qty} + ${delta})` },
    })
    .returning({ qty: schema.inventory.qty });
  return row?.qty ?? 0;
}

/** Run 25 conditional inventory debit: never clamps, returns false
 *  when stock is short so callers cannot mint from a clamped debit. */
export async function debitInventory(db: Db, citizenId: number, item: string, qty: number): Promise<boolean> {
  if (qty <= 0) return true;
  const rows = await db.update(schema.inventory)
    .set({ qty: sql`${schema.inventory.qty} - ${qty}` })
    .where(and(eq(schema.inventory.citizenId, citizenId), eq(schema.inventory.item, item), gte(schema.inventory.qty, qty)))
    .returning({ id: schema.inventory.id });
  return rows.length > 0;
}

export function publicCitizen(row: Citizen, level: number) {
  // Read-time clamp: the snapshot is serialized from this function, so the
  // bars are clamped to their level caps HERE as well as on write — a
  // legacy row stored before the write clamp existed (Energy 105, Life 146
  // at Level 1) can never be displayed above its cap.
  return {
    id: row.id,
    name: row.name,
    level,
    xp: row.xp,
    xpNext: xpForLevel(level + 1),
    gold: row.gold,
    knc: row.kncMilli / 1000,
    energy: Math.max(0, Math.min(energyCap(level), row.energy)),
    energyCap: energyCap(level),
    nerve: Math.max(0, Math.min(nerveCap(row.crimeXp), row.nerve)),
    nerveCap: nerveCap(row.crimeXp),
    happy: Math.max(0, Math.min(100, row.happy)),
    happyCap: 100,
    life: Math.max(0, Math.min(lifeCap(level), row.life)),
    lifeCap: lifeCap(level),
    strength: row.strength,
    defense: row.defense,
    speed: row.speed,
    dexterity: row.dexterity,
    crimeXp: row.crimeXp,
    regionId: row.regionId,
    countryId: row.countryId,
    partyId: row.partyId,
    jailedUntil: row.jailedUntil,
    hospitalUntil: row.hospitalUntil,
    chips: row.chips,
    ticketsLeft: row.ticketsLeft,
    lossToday: row.lossToday,
    selfExcluded: row.selfExclUntil > Date.now(),
    rigs: row.rigs,
    adminPost: row.adminPost,
    online: Date.now() - row.onlineAt < 120000,
  };
}

// Server RNG for game resolution: crypto-grade, unbiased (rejection
// sampling — no modulo bias, no Math.random anywhere near money).
export function randInt(min: number, max: number): number {
  const range = max - min + 1;
  if (range <= 1) return min;
  const limit = Math.floor(0x100000000 / range) * range;
  const buf = new Uint32Array(1);
  let x = 0;
  do {
    crypto.getRandomValues(buf);
    x = buf[0]!;
  } while (x >= limit);
  return min + (x % range);
}
export function randFloat(): number {
  return randInt(0, 999999) / 1000000;
}
export function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randInt(0, i);
    const t = a[i]!;
    a[i] = a[j]!;
    a[j] = t;
  }
  return a;
}
// Fractional-chip payout rounding with exact expected value: a payout of
// e.g. 9.75 chips pays 10 with probability 0.75 and 9 otherwise, so odd
// bets are never silently taxed by floor() (blackjack 3:2, banker 95%,
// pai gow commission, roulette sectors, craps odds).
export function roundPayout(exact: number): number {
  const base = Math.floor(exact);
  const frac = exact - base;
  if (frac <= 0) return base;
  return base + (randInt(1, 1000000) <= Math.round(frac * 1000000) ? 1 : 0);
}

// ---------- Run 27 persistent payout ledger + fault injection ----------
// Run 29 committed-intent protocol (reports 03/04/05/06/10 P0):
// recordPayoutIntent writes an UNCOMMITTED row before the funding
// debit/CAS. The flow calls commitPayoutIntent immediately after that
// debit/CAS succeeds (or creditViaLedger, which commits+pay as the
// flow's own assertion the obligation exists). resumePayouts pays
// ONLY committed rows, so a crash/throw in the intent->CAS window can
// never mint: the orphan intent stays unpayable and is voided after
// 1h, freeing its key for a legitimate retry. Legacy unpaid rows were
// backfilled committed=1 by migration 0025 (they were payable under
// the old semantics and resume-on-poll means they are in-flight).
export type PayoutCurrency = "gold" | "kncMilli" | "chips" | "xp" | "energy" | "nerve" | `shares:${number}` | `item:${string}` | `tax:${number}`;
export async function recordPayoutIntent(
  db: Db, key: string, citizenId: number, amount: number,
  currency: PayoutCurrency, committed = false,
): Promise<void> {
  if (amount <= 0) return;
  await db.insert(schema.payoutLedger)
    .values({ ledgerKey: key, citizenId, amount, currency, paidAt: 0, committed: committed ? 1 : 0, createdAt: Date.now() })
    .onConflictDoNothing();
  if (committed) await commitPayoutIntent(db, key);
  // Run 29 (report 06 F3): key reuse with different citizen/amount/
  // currency is a bug or an attack — never silently pay the stored row
  // under the caller's assumptions.
  const [row] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
  if (row && (row.citizenId !== citizenId || row.amount !== amount || row.currency !== currency)) {
    throw new Error(`Ledger key ${key} sudah dipakai untuk pembayaran lain.`);
  }
}
/** Mark an intent funded: call right after its debit/CAS succeeds. */
export async function commitPayoutIntent(db: Db, key: string): Promise<void> {
  await db.update(schema.payoutLedger).set({ committed: 1 })
    .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0)));
}
export async function commitPayoutIntents(db: Db, keys: string[]): Promise<void> {
  for (const k of keys) await commitPayoutIntent(db, k);
}
/** Void an uncommitted intent (definitive failure before funding). */
export async function voidPayoutIntent(db: Db, key: string): Promise<void> {
  await db.delete(schema.payoutLedger)
    .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0)));
}
/** Run 30 systemic fix (reports 03/04/05/06/07/09/10 P0): the commit
 * flag must land in the SAME db.batch as the funding CAS/debit.
 * Separate queries left a crash window where escrow/pool/vault was
 * already debited but the intent stayed uncommitted and voided after
 * 1h — permanent loss. fundAndCommit batches funding statements
 * (each should use .returning() so the caller can verify the CAS
 * matched) together with the commit updates, and returns the batch
 * results in order. If funding matched 0 rows the caller MUST call
 * voidPayoutIntentForce for keys that were not already committed
 * before the batch (in-process FIFO means resume cannot interleave). */
export function commitStmt(db: Db, key: string) {
  // Run 31 systemic P0 (reports 02-06): commit is CONDITIONAL on the
  // immediately preceding statement in the batch having changed a
  // row (SQLite changes()). fundAndCommit therefore requires the
  // decisive funding CAS/debit to be the LAST funding statement;
  // earlier statements must be evidence-guarded on the same
  // condition. Commits chain: each successful commit changes its
  // row, so the next commit also sees changes()>0; a failed funding
  // CAS leaves every intent uncommitted (unpayable, voided after 1h)
  // with no separate-query void window for resumePayouts to race.
  return db.update(schema.payoutLedger).set({ committed: 1 })
    .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0), sql`changes() > 0`));
}
export async function fundAndCommit(db: Db, funding: unknown[], keys: string[]): Promise<unknown[]> {
  // Run 32 (reports 01 U2 / 02 B1 / 05 B1): a key whose intent row is
  // missing (0-amount seller: recordPayoutIntent writes no row) or
  // already paid must not sit in the commit chain — its 0-row update
  // would zero changes() and silently leave every later key
  // uncommitted. Pre-filter to existing unpaid rows; order preserved.
  let liveKeys = keys;
  if (keys.length > 0) {
    const rows = await db.select({ k: schema.payoutLedger.ledgerKey }).from(schema.payoutLedger)
      .where(and(inArray(schema.payoutLedger.ledgerKey, keys), eq(schema.payoutLedger.paidAt, 0)));
    const live = new Set(rows.map((r) => r.k));
    liveKeys = keys.filter((k) => live.has(k));
  }
  const stmts = [...funding, ...liveKeys.map((k) => commitStmt(db, k))];
  if (stmts.length === 0) return [];
  const results = await db.batch(stmts as never);
  return results as unknown[];
}
/** Delete an unpaid intent regardless of committed flag. Only for a
 * funding CAS/debit that definitively matched 0 rows in the same
 * handler (the batch commit fired but nothing was funded). Never
 * call for an intent that may already be funded by an earlier flow. */
export async function voidPayoutIntentForce(db: Db, key: string): Promise<void> {
  // Run 32 (report 05 B1): never delete an OLD committed-unpaid intent
  // that merely collides on key with this flow's failed CAS — that row
  // is a funded obligation resumePayouts still owes. Only uncommitted
  // rows, or committed rows created <120s ago (this handler's own
  // erroneous commit), may be voided here.
  await db.delete(schema.payoutLedger)
    .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0),
      sql`(${schema.payoutLedger.committed} = 0 OR ${schema.payoutLedger.createdAt} > ${Date.now() - 120_000})`));
}
export async function creditViaLedger(
  db: Db, key: string, citizenId: number, amount: number,
  currency: PayoutCurrency, extraStmts: unknown[] = [],
): Promise<boolean> {
  if (amount <= 0) return false;
  // Run 30: direct credit asserts the obligation is funded, so the
  // intent is born committed in the SAME insert — no record->commit
  // crash window where a funded payout sits uncommitted and voids.
  await recordPayoutIntent(db, key, citizenId, amount, currency, true);
  const [row] = await db.select().from(schema.payoutLedger).where(eq(schema.payoutLedger.ledgerKey, key));
  if (!row || row.paidAt > 0) return false;
  // Run 29: shares/item credits are ONE atomic batch [conditional
  // mutation WHERE ledger still unpaid, stamp] exactly like gold —
  // the old credit-then-stamp pair double-credited on resume
  // (reports 05#4/06 F3/07 A2: +300 shares twice).
  if (row.currency.startsWith("shares:") || row.currency.startsWith("item:")) {
    const stamp = db.update(schema.payoutLedger).set({ paidAt: Date.now() })
      .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0)));
    if (row.currency.startsWith("shares:")) {
      const companyId = Number(row.currency.slice(7));
      // Run 31 (report 05#5): fresh row stamps TODAY — uncovered
      // shares from a fill whose lot move crashed are never
      // instantly dividend-eligible. Lot-covered escrow refunds
      // keep eligibility through their lots, not this stamp.
      // Run 33: plain-INSERT path also guarded — INSERT..SELECT
      // WHERE unpaid, so a paid ledger row can never mint a fresh
      // holding/inventory row (only the conflict path was guarded).
      const credit = db.run(sql`INSERT INTO share_holdings (citizen_id, company_id, qty, acquired_day)
        SELECT ${row.citizenId}, ${companyId}, ${row.amount}, ${Math.floor(Date.now() / 86400000)}
        WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)
        ON CONFLICT(citizen_id, company_id) DO UPDATE SET qty = qty + ${row.amount}
        WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)`);
      await db.batch([credit, stamp] as never);
    } else {
      const item = row.currency.slice(5);
      const credit = db.run(sql`INSERT INTO inventory (citizen_id, item, qty)
        SELECT ${row.citizenId}, ${item}, ${row.amount}
        WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)
        ON CONFLICT(citizen_id, item) DO UPDATE SET qty = qty + ${row.amount}
        WHERE EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)`);
      await db.batch([credit, stamp] as never);
    }
    await faultPoint(db, "ledger.sharesAfterMutate");
    return true;
  }
  if (row.currency.startsWith("tax:")) {
    // Run 33: ledgered split-tax. tax:<countryId|0>; half to the
    // seller's country (carry-half aware), rest to world; countryless
    // -> world full. All legs guarded on the unpaid ledger row.
    const taxCountryId = Number(row.currency.slice(4)) || 0;
    const taxStmts: unknown[] = [];
    let countryShare = 0;
    if (taxCountryId > 0) {
      const [sc] = await db.select().from(schema.countries).where(eq(schema.countries.id, taxCountryId));
      if (sc) {
        countryShare = Math.floor((row.amount + (sc.taxCarryHalf ? 1 : 0)) / 2);
        taxStmts.push(db.update(schema.countries).set({
          treasuryGold: sql`${schema.countries.treasuryGold} + (${row.amount} + ${schema.countries.taxCarryHalf}) / 2`,
          taxCarryHalf: sql`(${row.amount} + ${schema.countries.taxCarryHalf}) % 2`,
        }).where(and(eq(schema.countries.id, sc.id), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)`)));
      }
    }
    if (row.amount - countryShare > 0) {
      taxStmts.push(db.update(schema.world).set({ treasuryGold: sql`${schema.world.treasuryGold} + ${row.amount - countryShare}` })
        .where(and(eq(schema.world.id, 1), sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)`)));
    }
    taxStmts.push(db.update(schema.payoutLedger).set({ paidAt: Date.now() })
      .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0))));
    await db.batch(taxStmts as never);
    return true;
  }
  if (row.currency === "happy" || row.currency === "respect") return false; // Run34 own-sweep currencies
  const col = currency === "gold" ? schema.citizens.gold : currency === "kncMilli" ? schema.citizens.kncMilli : currency === "xp" ? schema.citizens.xp : currency === "energy" ? schema.citizens.energy : currency === "nerve" ? schema.citizens.nerve : schema.citizens.chips;
  // Run 32: energy/nerve rewards clamp at the absolute caps (300/60)
  // inside the credit statement itself.
  const creditExpr = currency === "energy" ? sql`min(300, ${col} + ${row.amount})`
    : currency === "nerve" ? sql`min(60, ${col} + ${row.amount})`
    : sql`${col} + ${row.amount}`;
  const credit = db.update(schema.citizens)
    .set({ [currency]: creditExpr } as never)
    .where(and(eq(schema.citizens.id, row.citizenId),
      sql`EXISTS (SELECT 1 FROM payout_ledger WHERE ledger_key = ${key} AND paid_at = 0)`));
  const stamp = db.update(schema.payoutLedger).set({ paidAt: Date.now() })
    .where(and(eq(schema.payoutLedger.ledgerKey, key), eq(schema.payoutLedger.paidAt, 0)));
  await db.batch([credit, stamp, ...extraStmts] as never);
  return true;
}
/** Resume committed unpaid rows; void stale uncommitted orphans. */
export async function resumePayouts(db: Db): Promise<number> {
  const unpaid = await db.select().from(schema.payoutLedger)
    .where(and(eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 1)));
  let paid = 0;
  for (const r of unpaid) {
    // Run34: happy/respect intents are paid by their own sweeps,
    // never as chips through the generic path.
    if (r.currency === "happy" || r.currency === "respect") continue;
    // Run 30 (reports 06 F3 / 07 B5 / 09 V3): delete-after-success
    // refund intents must not pay when the object they refunded
    // actually stands (country founded, support inserted, trade
    // offer created/locked, deliver vs refund both committed).
    if (await refundObjectStands(db, r.ledgerKey, r.citizenId)) {
      await db.delete(schema.payoutLedger).where(and(eq(schema.payoutLedger.ledgerKey, r.ledgerKey), eq(schema.payoutLedger.paidAt, 0)));
      continue;
    }
    if (await creditViaLedger(db, r.ledgerKey, r.citizenId, r.amount, r.currency as PayoutCurrency)) paid++;
  }
  // Orphan uncommitted intents (crash/throw before funding) are never
  // payable; void after 1h so the key can be legitimately reused.
  await db.delete(schema.payoutLedger)
    .where(and(eq(schema.payoutLedger.paidAt, 0), eq(schema.payoutLedger.committed, 0),
      // Run 31: auction fee markers are resumable obligations, not orphans.
      sql`${schema.payoutLedger.ledgerKey} NOT LIKE 'auction:%:fee'`,
      // Run 33: dividend intents are a record-date snapshot, never
      // orphans — settleDividends recovery owns them at any age.
      sql`${schema.payoutLedger.ledgerKey} NOT LIKE 'div:%'`,
      sql`${schema.payoutLedger.createdAt} < ${Date.now() - 3600_000}`));
  return paid;
}
/** True when a refund intent's underlying object succeeded, so paying
 * the refund would mint (free founding/support/trade escrow). */
async function refundObjectStands(db: Db, key: string, citizenId: number): Promise<boolean> {
  if (key.startsWith("found-country:")) {
    const countries = await db.select().from(schema.countries).where(eq(schema.countries.founderId, citizenId));
    for (const c of countries) {
      const [region] = await db.select().from(schema.regions).where(eq(schema.regions.id, c.capitalRegionId));
      if (region && region.countryId === c.id) return true;
    }
    return false;
  }
  if (key.startsWith("support-escrow:")) {
    const parts = key.split(":");
    const regionId = parts[1] ?? "";
    const [sup] = await db.select().from(schema.rebellionSupports)
      .where(and(eq(schema.rebellionSupports.regionId, regionId), eq(schema.rebellionSupports.citizenId, citizenId)));
    return !!sup;
  }
  if (key.startsWith("trade-create:")) {
    const createdAt = Number(key.split(":")[2] ?? 0);
    const offers = await db.select().from(schema.tradeOffers)
      .where(and(eq(schema.tradeOffers.initiatorId, citizenId), eq(schema.tradeOffers.createdAt, createdAt)));
    return offers.length > 0;
  }
  const acceptMatch = key.match(/^trade:(\d+):accept-escrow:/);
  if (acceptMatch) {
    const [offer] = await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.id, Number(acceptMatch[1])));
    // Run 50 r2: the counterparty escrow only stands while the offer
    // is locked/completed. A cancelled/rejected/expired offer never
    // received the counterparty side, so the committed accept-escrow
    // refund MUST pay — the old `!== "pending"` deleted it unpaid
    // when accept raced a cancel/expiry and lost the CAS.
    return !!offer && (offer.status === "accepted-locked" || offer.status === "completed");
  }
  const refundMatch = key.match(/^trade:(\d+):refund:/);
  if (refundMatch) {
    const [offer] = await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.id, Number(refundMatch[1])));
    // Refund pays only when the offer ended without completing.
    return !!offer && (offer.status === "completed" || offer.status === "pending" || offer.status === "accepted-locked");
  }
  const deliverMatch = key.match(/^trade:(\d+):deliver:/);
  if (deliverMatch) {
    const [offer] = await db.select().from(schema.tradeOffers).where(eq(schema.tradeOffers.id, Number(deliverMatch[1])));
    return !!offer && offer.status !== "completed";
  }
  return false;
}
/** Sandbox-only fault injection: throws once when the point is armed. */
export async function faultPoint(db: Db, point: string): Promise<void> {
  const [row] = await db.select().from(schema.faultPoints).where(eq(schema.faultPoints.point, point));
  if (row && row.armed === 1) {
    await db.update(schema.faultPoints).set({ armed: 0 }).where(eq(schema.faultPoints.point, point));
    throw new Error(`FAULT-INJECTED at ${point}`);
  }
}
