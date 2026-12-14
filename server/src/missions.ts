// Misi Harian (daily missions) — fully server-side.
// Ported from the static build's proven design (same pool, targets, rewards,
// streak and reroll rules), rebuilt on the server database: the client only
// renders what getWorld returns and can never report progress itself.
//
// Rules (identical to the static build):
// - 3 missions per citizen per game day, drawn deterministically from a pool
//   of 11 (Terbang Sekali joined with Perjalanan Dalam Transit). The game day is the UTC day number, the same boundary the casino
//   tickets and the supply drop already use.
// - Progress is credited only by real server actions calling bumpMission().
// - Claim pays the mission reward once; claiming all 3 pays a +50 gold bonus
//   once that day and feeds the streak: the streak increments when all 3 are
//   claimed on consecutive days, and every 7th streak day pays +150 gold and
//   +25 chips once. A day that ends without all 3 claimed breaks the streak
//   (applied lazily at the next rollover, exactly like the static build).
// - Each slot rerolls free once per day; further rerolls cost 25/50/100 gold (capped). A
//   (3 free, then 25/50/100 capped, max 6/day) rerolled mission is replaced by a pool mission not among the current 3,
//   with progress reset to 0. Complete or claimed missions cannot reroll.
//
// Two mappings adapt the static pool to actions that exist in THIS build
// (documented in DATA-PLAN.md): Rekrutmen counts war-strike blocks (this
// build fields forces as Senjata-burning strikes, it has no troop roster),
// and Produksi counts company work shifts (production is collected shift by
// shift here; there is no Next Day press).

import { and, eq } from "drizzle-orm";
import * as schema from "./schema";
import { COURSES, courseHeldOrHigher, prerequisiteOf, worldSalt, type Db } from "./game";

export const DAY_MS = 24 * 3600_000;

/** The game day number: UTC days since the epoch. */
export function gameDay(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / DAY_MS);
}

export interface MissionReward {
  gold: number;
  energy?: number;
  nerve?: number;
  chips?: number;
}

export interface MissionDef {
  key: string;
  name: string;
  desc: string;
  target: number;
  reward: MissionReward;
}

export const MISSION_POOL: MissionDef[] = [
  { key: "train", name: "Latihan Keras", desc: "Latih stat 3 kali di Gym (tab Warga).", target: 3, reward: { gold: 30, energy: 10 } },
  { key: "work", name: "Shift Kerja", desc: "Selesaikan 2 kredit shift kerja: shift ADMIN/pekerjaan kota = 1; shift perusahaan = 1 kredit per 5 blok penuh (5+5 blok sama dengan 10 blok = 2 kredit).", target: 2, reward: { gold: 40, energy: 10 } },
  { key: "invest", name: "Investor Pemula", desc: "Beli saham di Bursa Saham sampai terisi minimal 25 gold nilai transaksi — bid yang cocok dengan ask, atau ask yang mengisi bid-mu.", target: 1, reward: { gold: 50 } },
  { key: "casino", name: "Penjudi Harian", desc: "Mainkan 3 putaran di Kasino Nusantara — game Player vs Com atau ronde meja PvP.", target: 3, reward: { gold: 30, chips: 10 } },
  { key: "crime", name: "Aksi Nekat", desc: "Kumpulkan 5 poin kejahatan di Crimes (tab Warga) — keberhasilan tertimbang Nerve (bootleg selesai sekali, search perlu lima kali).", target: 5, reward: { gold: 40, nerve: 10 } },
  { key: "company", name: "Pengusaha", desc: "Dirikan 1 perusahaan baru, atau upgrade 1 perusahaan milikmu.", target: 1, reward: { gold: 60 } },
  { key: "knc", name: "Penambang KNC", desc: "Mining KNC minimal 5 run sekali jalan, atau beli KNC di order book sampai terisi minimal 5 KNC.", target: 1, reward: { gold: 50 } },
  { key: "recruit", name: "Rekrutmen", desc: "Kerahkan pasukan di front Perang: lakukan 5 blok strike (tab Perang, harus berdiri di daerah front).", target: 5, reward: { gold: 40 } },
  { key: "edu", name: "Belajar", desc: "Selesaikan 1 kursus Jalur Pendidikan di tab Warga (bagian Pendidikan) — dihitung saat lulus, bukan saat mendaftar.", target: 1, reward: { gold: 30, energy: 10 } },
  { key: "produce", name: "Produksi", desc: "Produksi 10 unit barang lewat shift perusahaan mana pun (tab Perusahaan) — dihitung per unit, memecah shift tidak menambah.", target: 10, reward: { gold: 30 } },
  { key: "travel", name: "Terbang Sekali", desc: "Terbang ke daerah lain dan tiba di sana (tab Peta) — dihitung saat mendarat, bukan saat berangkat.", target: 1, reward: { gold: 30 } },
];

export function missionDef(key: string): MissionDef | null {
  return MISSION_POOL.find((m) => m.key === key) ?? null;
}

export interface MissionSlot {
  key: string;
  progress: number;
  claimed: boolean;
  rerollsUsed: number;
}

export interface MissionState {
  day: number;
  missions: MissionSlot[];
  streak: number;
  lastClaimDay: number;
  allBonusDay: number;
  streakBonusDay: number;
}

// The static build's PRNG (mulberry-style), kept so draws behave the same.
function dmRand(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic draw: same citizen + same day = same 3 missions. */
export function drawMissions(day: number, citizenId: number, exclude: ReadonlySet<string> = new Set()): MissionSlot[] {
  const rnd = dmRand(day * 1013 + 77 + citizenId * 7919 + worldSalt());
  const pool = MISSION_POOL.filter((m) => !exclude.has(m.key));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = t;
  }
  return pool.slice(0, 3).map((m) => ({ key: m.key, progress: 0, claimed: false, rerollsUsed: 0 }));
}

function validSlots(missions: MissionSlot[]): boolean {
  if (!Array.isArray(missions) || missions.length !== 3) return false;
  if (missions.reduce((t, m) => t + (m?.rerollsUsed ?? 0), 0) > 6) return false;
  const keys = new Set<string>();
  return missions.every((m) => {
    const def = m && typeof m.key === "string" ? missionDef(m.key) : null;
    if (!def || keys.has(m.key)) return false;
    keys.add(m.key);
    return (
      Number.isInteger(m.progress) && m.progress >= 0 && m.progress <= def.target &&
      typeof m.claimed === "boolean" && (!m.claimed || m.progress >= def.target) &&
      Number.isInteger(m.rerollsUsed) && m.rerollsUsed >= 0 && m.rerollsUsed <= 6
    );
  });
}

/** Run 24: missions that are impossible for this citizen right now. */
export async function impossibleMissions(db: Db, citizenId: number): Promise<Set<string>> {
  const out = new Set<string>();
  const [citizen] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, citizenId));
  if (!citizen) return out;
  const inv = await db.select().from(schema.inventory).where(eq(schema.inventory.citizenId, citizenId));
  // Run 27: edu is impossible when NO course is studyable (all held
  // or held-or-higher via grandfathered finales), not only at 15 rows.
  const invMap = Object.fromEntries(inv.map((r) => [r.item, r.qty]));
  const studyable = COURSES.some((c) => {
    if (courseHeldOrHigher(invMap, c.key)) return false;
    const pre = prerequisiteOf(c);
    return !pre || courseHeldOrHigher(invMap, pre.key);
  });
  if (!studyable) out.add("edu");
  if (citizen.strength >= 1000 && citizen.defense >= 1000 && citizen.speed >= 1000 && citizen.dexterity >= 1000) out.add("train");
  const companies = await db.select().from(schema.companies).where(eq(schema.companies.ownerId, citizenId));
  if (companies.length >= 10 && companies.every((c) => c.level >= 20)) out.add("company");
  const wars = await db.select().from(schema.wars).where(eq(schema.wars.status, "active"));
  if (!wars.some((w) => w.endsAt > Date.now())) out.add("recruit");
  const asks = await db.select().from(schema.bursaOrders).where(eq(schema.bursaOrders.side, "ask"));
  if (!asks.some((o) => o.remaining > 0 && o.citizenId !== citizenId)) out.add("invest");
  // Run75 (report 03 B2): supply that is impossible right now must not
  // strand a slot — produce needs a job/own company/open vacancy in
  // reach, knc needs a mineable rig setup or a KNC ask to buy from,
  // casino needs a ticket and loss-cap headroom today.
  const jobs = await db.select().from(schema.employees).where(eq(schema.employees.citizenId, citizenId));
  if (jobs.length === 0 && companies.length === 0) {
    const allCompanies = await db.select().from(schema.companies);
    const staff = await db.select().from(schema.employees);
    const staffCount = new Map<number, number>();
    for (const e of staff) staffCount.set(e.companyId, (staffCount.get(e.companyId) ?? 0) + 1);
    const vacancy = allCompanies.some((c) => c.ownerId !== citizenId && (staffCount.get(c.id) ?? 0) < c.level);
    if (!vacancy) out.add("produce");
  }
  const listrik = invMap["listrik"] ?? 0;
  const mineable = citizen.rigs >= 5 && listrik >= 50;
  if (!mineable) {
    const kncAsks = await db.select().from(schema.kncOrders).where(eq(schema.kncOrders.side, "ask"));
    if (!kncAsks.some((o) => o.remainingMilli > 0 && o.citizenId !== citizenId)) out.add("knc");
  }
  if (citizen.ticketsLeft <= 0 || citizen.lossToday >= 2000) out.add("casino");
  return out;
}

/**
 * Pure day-rollover transition (the static build's ensureMissions rules):
 * a stored state from an earlier day expires — if the last all-3 claim day
 * is older than yesterday, the streak resets to 0 — and a fresh deterministic
 * draw for `today` replaces the missions. Same-day states pass through
 * unchanged (after a validity check).
 */
export function rolloverState(prev: MissionState | null, today: number, citizenId: number, exclude: ReadonlySet<string> = new Set()): MissionState {
  const base: MissionState = prev ?? {
    day: 0,
    missions: [],
    streak: 0,
    lastClaimDay: 0,
    allBonusDay: 0,
    streakBonusDay: 0,
  };
  if (base.day === today && validSlots(base.missions)) return base;
  let streak = base.streak;
  if (base.day !== today && base.lastClaimDay !== 0 && base.lastClaimDay < today - 1) {
    streak = 0;
  }
  return {
    day: today,
    missions: drawMissions(today, citizenId, exclude),
    streak,
    lastClaimDay: base.lastClaimDay,
    allBonusDay: base.allBonusDay,
    streakBonusDay: base.streakBonusDay,
  };
}

/** Pure progress credit: unclaimed missions only, capped at target. */
export function applyProgress(state: MissionState, key: string, n: number = 1): boolean {
  let changed = false;
  for (const m of state.missions) {
    if (m.key === key && !m.claimed && m.progress < (missionDef(key)?.target ?? 0)) {
      m.progress = Math.min(missionDef(key)!.target, m.progress + n);
      changed = true;
    }
  }
  return changed;
}

export interface ClaimOutcome {
  state: MissionState;
  reward: MissionReward;
  missionName: string;
  allBonusGold: number; // 50 when this claim completed the day's set, else 0
  streakNow: number;
  streakBonus: { gold: number; chips: number } | null; // +150/+25 on every 7th streak day
}

/**
 * Pure claim transition. Throws Error with a player-readable message when the
 * claim is not legal (bad slot, already claimed, incomplete) — the action
 * layer turns that into a rejected request, so double claims and incomplete
 * claims can never pay out.
 */
export function applyClaim(state: MissionState, slot: number, today: number): ClaimOutcome {
  const m = state.missions[slot];
  if (!m) throw new Error("Misi tidak ditemukan.");
  const def = missionDef(m.key);
  if (!def) throw new Error("Misi tidak dikenal.");
  if (m.claimed) throw new Error(`Misi "${def.name}" sudah diklaim hari ini.`);
  if (m.progress < def.target) throw new Error(`Misi "${def.name}" belum selesai: progres ${m.progress}/${def.target}.`);
  const next: MissionState = { ...state, missions: state.missions.map((x) => ({ ...x })) };
  next.missions[slot]!.claimed = true;
  let allBonusGold = 0;
  let streakBonus: { gold: number; chips: number } | null = null;
  if (next.missions.every((x) => x.claimed)) {
    if (next.allBonusDay !== today) {
      next.allBonusDay = today;
      allBonusGold = 50;
    }
    if (next.lastClaimDay !== today) {
      next.streak = next.lastClaimDay === today - 1 ? next.streak + 1 : 1;
      next.lastClaimDay = today;
      if (next.streak % 7 === 0 && next.streakBonusDay !== today) {
        next.streakBonusDay = today;
        streakBonus = { gold: 150, chips: 25 };
      }
    }
  }
  return { state: next, reward: def.reward, missionName: def.name, allBonusGold, streakNow: next.streak, streakBonus };
}

export interface RerollOutcome {
  state: MissionState;
  cost: number; // 0 for the slot's first reroll of the day, else 25
  oldName: string;
  newName: string;
}

/**
 * Pure reroll transition. Rejects claimed or already-complete missions (the
 * static build's rule). `pickIndex` chooses among the candidate pool missions
 * not among the current 3 — the action layer passes a server-side random
 * index; tests pass a fixed one.
 */
export function applyReroll(state: MissionState, slot: number, pickIndex: number, exclude: ReadonlySet<string> = new Set()): RerollOutcome {
  const m = state.missions[slot];
  if (!m) throw new Error("Misi tidak ditemukan.");
  const def = missionDef(m.key);
  if (!def) throw new Error("Misi tidak dikenal.");
  if (m.claimed) throw new Error(`Misi "${def.name}" sudah diklaim — tidak bisa diganti.`);
  if (m.progress >= def.target) throw new Error(`Misi "${def.name}" sudah selesai — klaim saja hadiahnya.`);
  const used = state.missions.map((x) => x.key);
  const cands = MISSION_POOL.filter((d) => !used.includes(d.key) && !exclude.has(d.key));
  if (cands.length === 0) throw new Error("Tidak ada misi pengganti.");
  const pick = cands[Math.abs(pickIndex) % cands.length]!;
  const totalRerolls = state.missions.reduce((t, x) => t + x.rerollsUsed, 0);
  if (totalRerolls >= 6) throw new Error("Batas ganti misi hari ini tercapai (maks 6 ganti per hari: 3 gratis, lalu 25/50/100 gold) — selesaikan misi yang ada.");
  const paidRerolls = state.missions.reduce((t, x) => t + Math.max(0, x.rerollsUsed - 1), 0);
  const cost = m.rerollsUsed > 0 ? Math.min(100, 25 * Math.pow(2, paidRerolls)) : 0; // 25, 50, 100 capped
  const next: MissionState = { ...state, missions: state.missions.map((x) => ({ ...x })) };
  next.missions[slot] = { key: pick.key, progress: 0, claimed: false, rerollsUsed: m.rerollsUsed + 1 };
  return { state: next, cost, oldName: def.name, newName: pick.name };
}

// ---------------- DB wrappers ----------------

export function missionStateStmt(db: Db, citizenId: number, state: MissionState) {
  const values = {
    day: state.day,
    missionsJson: JSON.stringify(state.missions),
    streak: state.streak,
    lastClaimDay: state.lastClaimDay,
    allBonusDay: state.allBonusDay,
    streakBonusDay: state.streakBonusDay,
  };
  return db.insert(schema.dailyMissions).values({ citizenId, ...values })
    .onConflictDoUpdate({ target: schema.dailyMissions.citizenId, set: values });
}
export async function saveMissionState(db: Db, citizenId: number, state: MissionState): Promise<void> {
  await missionStateStmt(db, citizenId, state);
}

/** Run 33: CAS save — update only if stored missionsJson still equals
 * prevJson, so claim/reroll/bump cannot clobber a concurrent claimed
 * flag or reroll count. Returns rows changed. */
export function missionStateCasStmt(db: Db, citizenId: number, prevJson: string, state: MissionState) {
  return db.update(schema.dailyMissions).set({
    day: state.day, missionsJson: JSON.stringify(state.missions), streak: state.streak,
    lastClaimDay: state.lastClaimDay, allBonusDay: state.allBonusDay, streakBonusDay: state.streakBonusDay,
  }).where(and(eq(schema.dailyMissions.citizenId, citizenId), eq(schema.dailyMissions.missionsJson, prevJson)))
    .returning({ citizenId: schema.dailyMissions.citizenId });
}

/** Loads the citizen's mission state, applying (and persisting) day rollover. */
export async function ensureMissions(db: Db, citizenId: number, today: number = gameDay()): Promise<MissionState> {
  const [row] = await db.select().from(schema.dailyMissions).where(eq(schema.dailyMissions.citizenId, citizenId));
  // Run 28 P0: never roll BACK. A credit attributed to yesterday
  // (education/travel endsAt) must not overwrite today's state and
  // make today's claimed rewards claimable again. Return the stored
  // (later-day) state untouched; bumpMission then credits nothing
  // because state.day !== the event day.
  if (row && row.day > today) {
    let missions: MissionSlot[] = [];
    try { missions = JSON.parse(row.missionsJson) as MissionSlot[]; } catch { missions = []; }
    return { day: row.day, missions, streak: row.streak, lastClaimDay: row.lastClaimDay, allBonusDay: row.allBonusDay, streakBonusDay: row.streakBonusDay };
  }
  let prev: MissionState | null = null;
  if (row) {
    let missions: MissionSlot[] = [];
    try {
      missions = JSON.parse(row.missionsJson) as MissionSlot[];
    } catch {
      missions = [];
    }
    prev = {
      day: row.day,
      missions,
      streak: row.streak,
      lastClaimDay: row.lastClaimDay,
      allBonusDay: row.allBonusDay,
      streakBonusDay: row.streakBonusDay,
    };
  }
  const needsDraw = !prev || prev.day !== today || !validSlots(prev.missions);
  let state = rolloverState(prev, today, citizenId, needsDraw ? await impossibleMissions(db, citizenId) : new Set());
  if (!needsDraw) {
    // Run 25: a mission that became impossible mid-day auto-rerolls
    // free (rerollsUsed preserved), never stranding the slot.
    const impossible = await impossibleMissions(db, citizenId);
    let changed = false;
    const missions = state.missions.map((m) => ({ ...m }));
    for (let i = 0; i < missions.length; i++) {
      const m = missions[i]!;
      const def = missionDef(m.key);
      if (!def || m.claimed || m.progress >= def.target || !impossible.has(m.key)) continue;
      const used = missions.map((x) => x.key);
      const cand = MISSION_POOL.find((d) => !used.includes(d.key) && !impossible.has(d.key));
      if (cand) { missions[i] = { key: cand.key, progress: 0, claimed: false, rerollsUsed: m.rerollsUsed }; changed = true; }
    }
    if (changed) { state = { ...state, missions }; await saveMissionState(db, citizenId, state); }
  }
  if (!row || state.day !== prev!.day || state.missions !== prev!.missions || state.streak !== prev!.streak) {
    await saveMissionState(db, citizenId, state);
  }
  return state;
}

/**
 * Credits progress from a real server action. Best-effort by design: mission
 * bookkeeping must never break the action that earned it, so failures are
 * swallowed here (the action's own writes already succeeded or will throw
 * on their own).
 */
export async function bumpMission(db: Db, citizenId: number, key: string, n: number = 1, atMs?: number): Promise<void> {
  try {
    // Run 26: credit can be attributed to the day the event ENDED
    // (travel landing), not the lazy settle day — no banking into
    // tomorrow's mission by not polling. A past-day state that has
    // already rolled over simply does not match and credits nothing
    // to today.
    if (atMs !== undefined) {
      const eventDay = gameDay(atMs);
      if (eventDay > gameDay()) return; // future attribution never rolls state forward
      if (eventDay < gameDay()) {
        // Run 29 (report 03 E6): credit a past day only if the stored
        // state IS that day; never draw yesterday's missions just to
        // discard them at today's rollover.
        const [row] = await db.select().from(schema.dailyMissions).where(eq(schema.dailyMissions.citizenId, citizenId));
        if (!row || row.day !== eventDay) return;
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = await ensureMissions(db, citizenId, atMs !== undefined ? gameDay(atMs) : gameDay());
      if (atMs !== undefined && state.day !== gameDay(atMs)) return;
      const prevJson = JSON.stringify(state.missions);
      if (!applyProgress(state, key, n)) return;
      const rows = await missionStateCasStmt(db, citizenId, prevJson, state);
      if (rows.length > 0) return;
    }
  } catch {
    // Mission progress is a bonus layer over the real action; never fail it.
  }
}

export function rewardText(r: MissionReward): string {
  const parts: string[] = [];
  if (r.gold) parts.push(`${r.gold} gold`);
  if (r.energy) parts.push(`${r.energy} energy`);
  if (r.nerve) parts.push(`${r.nerve} nerve`);
  if (r.chips) parts.push(`${r.chips} chip kasino`);
  return parts.join(" + ");
}

/** The getWorld payload for the Misi Harian panel. */
export function missionsView(state: MissionState) {
  const list = state.missions.map((m, slot) => {
    const def = missionDef(m.key);
    return {
      slot,
      key: m.key,
      name: def?.name ?? m.key,
      desc: def?.desc ?? "",
      target: def?.target ?? 0,
      progress: m.progress,
      claimed: m.claimed,
      rerollsUsed: m.rerollsUsed,
      rerollCost: m.claimed || m.progress >= (def?.target ?? 0) || state.missions.reduce((t, x) => t + x.rerollsUsed, 0) >= 6 ? null : m.rerollsUsed > 0 ? Math.min(100, 25 * Math.pow(2, state.missions.reduce((t, x) => t + Math.max(0, x.rerollsUsed - 1), 0))) : 0,
      rewardText: def ? rewardText(def.reward) : "",
    };
  });
  return {
    day: state.day,
    streak: state.streak,
    completed: list.filter((m) => m.progress >= m.target).length,
    claimed: list.filter((m) => m.claimed).length,
    nextStreakBonusAt: (Math.floor(state.streak / 7) + 1) * 7,
    list,
  };
}
