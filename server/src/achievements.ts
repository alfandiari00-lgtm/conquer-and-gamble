// Pencapaian (achievements) — fully server-side, following the Misi Harian
// pattern (server/src/missions.ts): the client only renders what getWorld
// returns and can never report progress or claim a reward itself.
//
// Model (Torn Honors/Medals tiered thresholds + A House Divided auto-award):
// - 45 achievements in 11 groups (10 visible categories + Tersembunyi).
// - Progress comes from two sources only:
//   1. Lifetime counters in achievement_stats, bumped by real server actions
//      via bumpAchievement() at the same hook points that feed Misi Harian.
//   2. Snapshot metrics recomputed at evaluation time from live rows: gold
//      held, courses held, countries founded / minister seats, mission
//      streak and total claims, and the count of other achievements earned.
// - Evaluation runs after every bump and on every getWorld, so snapshot
//   thresholds (e.g. holding 1.000 gold) unlock without any action hook.
// - Unlocking is idempotent: the achievements table's (citizen_id,
//   achievement_id) primary key means the reward insert can only succeed
//   once per citizen; the reward is credited exactly on that insert.
// - Rewards are auto-awarded (no claim button) and logged to the Chronicle.

import { and, eq } from "drizzle-orm";
import * as schema from "./schema";
import { completedCourseCount, completedTrackCount, getInventory, levelOf, loadCitizen, logEvent, type Db, recordPayoutIntent, fundAndCommit, creditViaLedger } from "./game";
import { ensureMissions } from "./missions";

export interface AchReward {
  gold: number;
  energy: number;
  nerve: number;
  chips: number;
}

const R = (gold = 0, energy = 0, nerve = 0, chips = 0): AchReward => ({ gold, energy, nerve, chips });

export interface AchDef {
  id: string;
  name: string;
  desc: string;
  category: string;
  /** Key into the metrics record computed by computeMetrics(). */
  metric: string;
  target: number;
  reward: AchReward;
  hidden?: boolean;
}

export const ACH_CATEGORIES = ["Personal", "Ekonomi", "Politik", "Militer", "Kasino", "Balapan", "Komitmen", "Media", "Cuaca", "Perjalanan", "Tersembunyi"] as const;

export const ACHIEVEMENTS: AchDef[] = [
  // Personal
  { id: "gym-10", name: "Pemula Gym", desc: "Selesaikan 10 sesi latihan di Gym.", category: "Personal", metric: "gym", target: 10, reward: R(25) },
  { id: "gym-50", name: "Atlet", desc: "Selesaikan 50 sesi latihan di Gym.", category: "Personal", metric: "gym", target: 50, reward: R(75) },
  { id: "gym-100", name: "Legenda Gym", desc: "Selesaikan 100 sesi latihan di Gym.", category: "Personal", metric: "gym", target: 100, reward: R(150) },
  { id: "crime-10", name: "Nekat", desc: "Kumpulkan 10 poin kejahatan — keberhasilan tertimbang Nerve.", category: "Personal", metric: "crime", target: 10, reward: R(25) },
  { id: "crime-50", name: "Raja Jalanan", desc: "Kumpulkan 50 poin kejahatan tertimbang Nerve.", category: "Personal", metric: "crime", target: 50, reward: R(75) },
  { id: "course-1", name: "Sarjana", desc: "Selesaikan 1 kursus Jalur Pendidikan di tab Warga (bagian Pendidikan).", category: "Personal", metric: "courses", target: 1, reward: R(50, 10) },
  // Profesor keeps its original id (course-5) so citizens who earned it
  // under the old 5-course target keep it — earned rows are never revoked;
  // the target is now 10 of the 15 Jalur Pendidikan courses.
  { id: "course-5", name: "Profesor", desc: "Selesaikan 10 kursus Jalur Pendidikan di tab Warga (bagian Pendidikan).", category: "Personal", metric: "courses", target: 10, reward: R(150) },
  { id: "course-track", name: "Wisudawan", desc: "Selesaikan ketiga tingkat (Pengantar, Menengah, Sarjana) dari satu Jalur Pendidikan di tab Warga (bagian Pendidikan).", category: "Personal", metric: "courseTracks", target: 1, reward: R(75) },
  { id: "course-15", name: "Akademisi", desc: "Selesaikan semua 15 kursus Jalur Pendidikan di tab Warga (bagian Pendidikan).", category: "Personal", metric: "courses", target: 15, reward: R(300) },
  // Ekonomi
  { id: "gold-1000", name: "Juragan", desc: "Pegang 1.000 gold sekaligus.", category: "Ekonomi", metric: "gold", target: 1000, reward: R(50) },
  { id: "gold-10000", name: "Konglomerat", desc: "Pegang 10.000 gold sekaligus.", category: "Ekonomi", metric: "gold", target: 10000, reward: R(200) },
  { id: "shares-1", name: "Investor", desc: "Beli 1 saham di Bursa Saham sampai terisi.", category: "Ekonomi", metric: "shares", target: 1, reward: R(30) },
  { id: "shares-50", name: "Bandar Saham", desc: "Beli total 50 saham di Bursa Saham.", category: "Ekonomi", metric: "shares", target: 50, reward: R(100) },
  // Blok Manfaat — benefitPayouts is a lifetime counter bumped by
  // settleBenefitHolds on each real payout; benefitBlocks is a snapshot
  // metric (full 100-share free blocks held right now, owner excluded).
  { id: "benefit-1", name: "Pemegang Setia", desc: "Terima payout Blok Manfaat pertamamu — pegang 100+ lembar saham perusahaan tercatat selama 3 hari penuh.", category: "Ekonomi", metric: "benefitPayouts", target: 1, reward: R(50) },
  { id: "benefit-blocks-3", name: "Investor Blok", desc: "Pegang 3+ blok Blok Manfaat sekaligus di semua perusahaan tercatat (1 blok = 100 lembar bebas, bukan milik perusahaanmu sendiri).", category: "Ekonomi", metric: "benefitBlocks", target: 3, reward: R(50) },
  { id: "knc-10", name: "Penambang", desc: "Tambang total 10 KNC dengan rig milikmu.", category: "Ekonomi", metric: "knc", target: 10, reward: R(50) },
  // Properti — propsBought/auctionWins are lifetime counters; propsOwned is
  // a snapshot metric (purchased properties held right now).
  { id: "prop-first", name: "Pemilik Properti", desc: "Beli properti pertamamu dari Agen Properti.", category: "Ekonomi", metric: "propsBought", target: 1, reward: R(25) },
  { id: "prop-3", name: "Juragan Kos", desc: "Miliki 3 properti yang dibeli sekaligus — slot properti penuh.", category: "Ekonomi", metric: "propsOwned", target: 3, reward: R(50) },
  { id: "prop-auction-win", name: "Makelar Ulung", desc: "Menangkan satu lelang properti sebagai pembeli.", category: "Ekonomi", metric: "auctionWins", target: 1, reward: R(50) },
  // Perdagangan — trades counts completed direct trades (either role),
  // bumped once per party inside confirmTradeOffer at the atomic swap.
  { id: "trade-first", name: "Pedagang", desc: "Selesaikan perdagangan langsung pertamamu dengan warga lain (Perdagangan di tab Pasar & Bursa).", category: "Ekonomi", metric: "trades", target: 1, reward: R(25) },
  { id: "trade-10", name: "Negosiator", desc: "Selesaikan 10 perdagangan langsung dengan warga lain.", category: "Ekonomi", metric: "trades", target: 10, reward: R(50) },
  // Politik
  { id: "founder", name: "Pendiri", desc: "Dirikan negaramu sendiri di sebuah daerah independen.", category: "Politik", metric: "founded", target: 1, reward: R(100) },
  { id: "president", name: "Presiden", desc: "Menangkan pemilu presiden di negaramu.", category: "Politik", metric: "president", target: 1, reward: R(150) },
  { id: "minister", name: "Menteri", desc: "Diangkat menjadi menteri oleh presiden negaramu.", category: "Politik", metric: "minister", target: 1, reward: R(100) },
  // Militer — this build fields forces as Senjata-burning strike blocks
  // (no troop roster; same adaptation the Rekrutmen mission documents):
  // "serangan" counts strikeWar calls, "pasukan" counts strike blocks.
  { id: "war-10", name: "Prajurit", desc: "Lakukan 10 serangan di front perang.", category: "Militer", metric: "warStrikes", target: 10, reward: R(50) },
  { id: "war-50", name: "Jenderal Perang", desc: "Lakukan 50 serangan di front perang.", category: "Militer", metric: "warStrikes", target: 50, reward: R(150) },
  { id: "troops-25", name: "Rekrutan", desc: "Kerjakan 25 blok serangan perang — setiap blok mengerahkan pasukanmu ke front.", category: "Militer", metric: "troops", target: 25, reward: R(50) },
  // Perang Partai — lifetime counters bumped by server/src/party-war.ts:
  // a scoring hit (mug/hospitalise on a snapshot rival) and being a
  // snapshot member of the winning party at settlement.
  { id: "party-war-hit", name: "Prajurit Partai", desc: "Cetak poin pertamamu di Perang Partai — rampok atau masukkan rumah sakit anggota roster lawan (tab Perang, bagian Perang Partai).", category: "Militer", metric: "partyWarHits", target: 1, reward: R(25) },
  { id: "party-war-win", name: "Juara Partai", desc: "Menangkan Perang Partai sebagai anggota roster snapshot partai pemenang.", category: "Militer", metric: "partyWarWins", target: 1, reward: R(50) },
  // Kasino
  { id: "casino-10", name: "Penjudi", desc: "Mainkan 10 ronde kasino — Player vs Com atau meja PvP.", category: "Kasino", metric: "casino", target: 10, reward: R(0, 0, 0, 25) },
  { id: "casino-100", name: "High Roller", desc: "Mainkan 100 ronde kasino.", category: "Kasino", metric: "casino", target: 100, reward: R(100, 0, 0, 25) },
  { id: "pvp-win-1", name: "Duelis", desc: "Menangkan 1 pertandingan PvP QiuQiu/Gaple melawan warga asli.", category: "Kasino", metric: "pvpWins", target: 1, reward: R(50) },
  // Balapan — progress reads the racing profile's own counters (finishes
  // and wins are bumped by settleRaces; Kelas A reads lifetime racing
  // points against the Torn class-A threshold of 475).
  { id: "race-1", name: "Pembalap Pemula", desc: "Selesaikan 1 balapan — resmi atau kustom.", category: "Balapan", metric: "races", target: 1, reward: R(25) },
  { id: "race-wins-10", name: "Juara Sirkuit", desc: "Menangkan 10 balapan.", category: "Balapan", metric: "raceWins", target: 10, reward: R(50) },
  { id: "race-class-a", name: "Kelas A", desc: "Capai Kelas A balap (475 poin balap).", category: "Balapan", metric: "raceClassA", target: 1, reward: R(100) },
  // Komitmen
  { id: "missions-10", name: "Rajin", desc: "Klaim total 10 Misi Harian.", category: "Komitmen", metric: "missions", target: 10, reward: R(50) },
  { id: "streak-7", name: "Setia", desc: "Capai streak Misi Harian 7 hari.", category: "Komitmen", metric: "streak", target: 7, reward: R(150, 0, 0, 25) },
  // Media — Koran (Torn's Journalist honor + eRepublik's Media Mogul,
  // scaled to this world's small population: 10 subscribers, not 1.000).
  { id: "journalist", name: "Jurnalis", desc: "Terbitkan artikel pertamamu di koran milikmu sendiri.", category: "Media", metric: "articles", target: 1, reward: R(25) },
  { id: "media-mogul", name: "Media Mogul", desc: "Kumpulkan 10 pelanggan di koran milikmu.", category: "Media", metric: "subscribers", target: 10, reward: R(50) },
  // Cuaca — lifetime counters bumped by workShift (company daerah Cerah)
  // and by ARRIVAL in a Badai daerah (weather locked at departure);
  // see server/src/weather.ts and server/src/travel.ts.
  { id: "panen-cerah", name: "Panen Cerah", desc: "Selesaikan shift kerja pertamamu di perusahaan yang daerahnya sedang Cerah (produksi +10%).", category: "Cuaca", metric: "cerahShifts", target: 1, reward: R(25) },
  { id: "penerbang-badai", name: "Penerbang Badai", desc: "Tiba pertama kalinya di daerah yang sedang Badai (tarif gold 10 — Tiket tetap 1; dihitung saat mendarat, bukan saat berangkat).", category: "Cuaca", metric: "badaiTravels", target: 1, reward: R(50) },
  // Perjalanan — travelArrivals is a lifetime counter bumped by
  // settleTravel on each landing; regionsVisited is a snapshot metric
  // (region_visits rows: the first journey's origin + every destination
  // landed in). See server/src/travel.ts.
  { id: "penjelajah", name: "Penjelajah", desc: "Mendarat 10 kali seumur hidup — setiap kedatangan penerbangan dihitung saat tiba.", category: "Perjalanan", metric: "travelArrivals", target: 10, reward: R(50) },
  { id: "lintas-nusantara", name: "Lintas Nusantara", desc: "Pernah berdiri di 10 daerah berbeda — daerah asal penerbangan pertamamu ikut tercatat, lalu setiap daerah tujuan yang kamu datangi.", category: "Perjalanan", metric: "regionsVisited", target: 10, reward: R(100) },
  // Tersembunyi — name and condition stay masked in the snapshot until earned.
  { id: "big-win", name: "Hoki Besar", desc: "Menangkan satu ronde kasino dengan keuntungan bersih 500 chip atau lebih.", category: "Tersembunyi", metric: "bestPayout", target: 500, reward: R(100, 0, 0, 50), hidden: true },
  { id: "legend", name: "Legenda Hidup", desc: "Raih semua 44 pencapaian lainnya.", category: "Tersembunyi", metric: "allOthers", target: 44, reward: R(500), hidden: true },
];

export function achievementDef(id: string): AchDef | null {
  return ACHIEVEMENTS.find((a) => a.id === id) ?? null;
}

// ---------------- Lifetime counters ----------------

export interface AchStats {
  gym: number;
  crime: number;
  shares: number;
  kncMilli: number;
  casino: number;
  pvpWins: number;
  warStrikes: number;
  troops: number;
  missions: number;
  bestPayout: number;
  president: number; // 1 once the citizen has won a presidential ballot
  articles: number; // lifetime articles published in the citizen's own Koran
  propsBought: number; // lifetime properties bought from the Agen Properti
  auctionWins: number; // lifetime property auctions won as the buyer
  trades: number; // lifetime completed direct trades (Perdagangan, either role)
  benefitPayouts: number; // lifetime Blok Manfaat payouts received (Bursa)
  cerahShifts: number; // lifetime workShifts completed in a Cerah daerah (Cuaca)
  badaiTravels: number; // lifetime arrivals in a Badai daerah (Cuaca)
  travelArrivals: number; // lifetime flight arrivals (Perjalanan)
  partyWarHits: number; // lifetime scoring hits in Perang Partai
  partyWarWins: number; // lifetime Perang Partai wins as snapshot member
}

export const EMPTY_STATS: AchStats = {
  gym: 0, crime: 0, shares: 0, kncMilli: 0, casino: 0, pvpWins: 0,
  warStrikes: 0, troops: 0, missions: 0, bestPayout: 0, president: 0,
  articles: 0, propsBought: 0, auctionWins: 0, trades: 0, benefitPayouts: 0,
  cerahShifts: 0, badaiTravels: 0, travelArrivals: 0, partyWarHits: 0, partyWarWins: 0,
};

function parseStats(json: string): AchStats {
  try {
    const raw = JSON.parse(json) as Partial<AchStats>;
    const out = { ...EMPTY_STATS };
    for (const k of Object.keys(EMPTY_STATS) as (keyof AchStats)[]) {
      const v = raw[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = Math.floor(v);
    }
    return out;
  } catch {
    return { ...EMPTY_STATS };
  }
}

export async function loadStats(db: Db, citizenId: number): Promise<AchStats> {
  const [row] = await db.select().from(schema.achievementStats).where(eq(schema.achievementStats.citizenId, citizenId));
  return row ? parseStats(row.statsJson) : { ...EMPTY_STATS };
}

export async function saveStats(db: Db, citizenId: number, stats: AchStats): Promise<void> {
  const statsJson = JSON.stringify(stats);
  const [existing] = await db.select().from(schema.achievementStats).where(eq(schema.achievementStats.citizenId, citizenId));
  if (existing) {
    await db.update(schema.achievementStats).set({ statsJson }).where(eq(schema.achievementStats.citizenId, citizenId));
  } else {
    await db.insert(schema.achievementStats).values({ citizenId, statsJson });
  }
}

// ---------------- Metrics + evaluation ----------------

/**
 * Every number an achievement threshold reads, computed from live rows plus
 * the lifetime counters. `earnedCount` counts this citizen's unlocked rows
 * (Legenda Hidup reads it as "all others" once it is itself excluded).
 */
export async function computeMetrics(db: Db, citizenId: number): Promise<Record<string, number>> {
  const loaded = await loadCitizen(db, citizenId);
  const stats = await loadStats(db, citizenId);
  const inv = await getInventory(db, citizenId);
  // Jalur Pendidikan: course count + fully-completed tracks, read from
  // the course_* inventory sentinels against the server catalog.
  const courses = completedCourseCount(inv);
  const courseTracks = completedTrackCount(inv);
  const countryRows = await db.select().from(schema.countries);
  const founded = countryRows.some((c) => c.founderId === citizenId) ? 1 : 0;
  const minister = countryRows.some(
    (c) =>
      c.ministerEconomyId === citizenId ||
      c.ministerForeignId === citizenId ||
      c.ministerInteriorId === citizenId ||
      c.ministerDefenseId === citizenId,
  )
    ? 1
    : 0;
  const missionState = await ensureMissions(db, citizenId);
  // Koran: subscribers = live count of subscription rows pointing at the
  // newspaper this citizen owns (0 when they own none) — a snapshot metric,
  // so Media Mogul unlocks on the first evaluation after the 10th reader
  // subscribes, with no extra hook in the subscribe action.
  const [myPaper] = await db.select().from(schema.newspapers).where(eq(schema.newspapers.ownerCitizenId, citizenId));
  let subscribers = 0;
  if (myPaper) {
    const subRows = await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.newspaperId, myPaper.id));
    // Run 27 C3: count Lv5+ subscribers only, matching koranView —
    // legacy <Lv5 rows cannot mint Media Mogul.
    const subCitizens = await db.select().from(schema.citizens);
    const levelById = new Map(subCitizens.map((c) => [c.id, levelOf(c.xp)]));
    subscribers = subRows.filter((r) => (levelById.get(r.citizenId) ?? 0) >= 5).length;
  }
  const earnedRows = await db.select().from(schema.achievements).where(eq(schema.achievements.citizenId, citizenId));
  const earnedOthers = earnedRows.filter((r) => r.achievementId !== "legend").length;
  // Balapan metrics read the racing profile directly (its counters are
  // written by settleRaces at resolution time — no separate stats bump).
  const [raceProfile] = await db.select().from(schema.racingProfiles).where(eq(schema.racingProfiles.citizenId, citizenId));
  // Properti: propsOwned counts the purchased properties held right now
  // (the Gubuk is not a row, so it never counts).
  const myProperties = await db.select().from(schema.properties).where(eq(schema.properties.citizenId, citizenId));
  // Blok Manfaat: benefitBlocks counts full 100-share blocks of FREE
  // shares across listed companies the citizen does NOT own — the same
  // rule settleBenefitHolds applies (BLOCK_SHARES = 100 in
  // server/src/bursa-events.ts; duplicated here as a literal to keep
  // this module free of an import cycle). Free = the holdings row
  // itself: ask-escrowed shares are moved out of share_holdings at ask
  // placement, so they never appear in a holdings row.
  const listedCompanies = await db.select().from(schema.companies).where(eq(schema.companies.ipo, 1));
  const ownedIds = new Set(listedCompanies.filter((c) => c.ownerId === citizenId).map((c) => c.id));
  const listedIds = new Set(listedCompanies.map((c) => c.id));
  const myHoldings = await db.select().from(schema.shareHoldings).where(eq(schema.shareHoldings.citizenId, citizenId));
  let benefitBlocks = 0;
  for (const h of myHoldings) {
    if (!listedIds.has(h.companyId) || ownedIds.has(h.companyId)) continue;
    benefitBlocks += Math.floor(Math.max(0, h.qty) / 100);
  }
  // Perjalanan: distinct daerah stood in, from the region_visits table
  // (origin of the first journey + every landed destination).
  const visitRows = await db.select().from(schema.regionVisits).where(eq(schema.regionVisits.citizenId, citizenId));
  const regionsVisited = visitRows.length;
  return {
    gym: stats.gym,
    crime: stats.crime,
    courses,
    courseTracks,
    gold: loaded?.row.gold ?? 0,
    shares: stats.shares,
    knc: Math.floor(stats.kncMilli / 1000),
    propsBought: stats.propsBought,
    propsOwned: myProperties.length,
    auctionWins: stats.auctionWins,
    trades: stats.trades,
    benefitPayouts: stats.benefitPayouts,
    cerahShifts: stats.cerahShifts,
    badaiTravels: stats.badaiTravels,
    travelArrivals: stats.travelArrivals,
    regionsVisited,
    benefitBlocks,
    founded,
    president: stats.president,
    minister,
    warStrikes: stats.warStrikes,
    troops: stats.troops,
    partyWarHits: stats.partyWarHits,
    partyWarWins: stats.partyWarWins,
    casino: stats.casino,
    pvpWins: stats.pvpWins,
    missions: stats.missions,
    streak: missionState.streak,
    bestPayout: stats.bestPayout,
    articles: stats.articles,
    subscribers,
    races: raceProfile?.racesFinished ?? 0,
    raceWins: raceProfile?.racesWon ?? 0,
    raceClassA: (raceProfile?.racingPoints ?? 0) >= 475 ? 1 : 0,
    allOthers: earnedOthers,
  };
}

export function rewardText(r: AchReward): string {
  const parts: string[] = [];
  if (r.gold) parts.push(`${r.gold} gold`);
  if (r.energy) parts.push(`${r.energy} energy`);
  if (r.nerve) parts.push(`${r.nerve} nerve`);
  if (r.chips) parts.push(`${r.chips} chip kasino`);
  return parts.join(" + ");
}

export interface Unlock {
  def: AchDef;
}

/**
 * Grants every achievement whose threshold the citizen now meets and has
 * not yet earned. The insert into the achievements table is the claim: if
 * the (citizen, achievement) row already exists the reward is never paid
 * twice, no matter how often evaluation runs. Returns the newly unlocked
 * defs so the calling action can append a notice to its message.
 */
export async function evaluateAchievements(db: Db, citizenId: number): Promise<AchDef[]> {
  const unlocked: AchDef[] = [];
  try {
    const metrics = await computeMetrics(db, citizenId);
    const earnedRows = await db.select().from(schema.achievements).where(eq(schema.achievements.citizenId, citizenId));
    const earned = new Set(earnedRows.map((r) => r.achievementId));
    // Legenda Hidup is evaluated last, against the post-grant count.
    const ordered = [...ACHIEVEMENTS.filter((a) => a.id !== "legend"), ...ACHIEVEMENTS.filter((a) => a.id === "legend")];
    for (const def of ordered) {
      if (earned.has(def.id)) continue;
      const progress = def.id === "legend" ? earned.size - (earned.has("legend") ? 1 : 0) : (metrics[def.metric] ?? 0);
      if (progress < def.target) continue;
      // Run 32 (report 10): reward intents recorded BEFORE the
      // earned-row claim and committed in the same batch — a crash
      // after the claim resumes the reward instead of losing it;
      // a conflict insert (already earned) commits nothing.
      const loaded0 = await loadCitizen(db, citizenId);
      const excluded = (loaded0?.row.selfExclUntil ?? 0) > Date.now();
      const goldAmt = def.reward.gold + (excluded ? Math.floor(def.reward.chips * 0.9) : 0);
      const chipsAmt = excluded ? 0 : def.reward.chips;
      const achKey = `ach:${citizenId}:${def.id}`;
      const keys: string[] = [];
      if (goldAmt > 0) { await recordPayoutIntent(db, `${achKey}:gold`, citizenId, goldAmt, "gold"); keys.push(`${achKey}:gold`); }
      if (chipsAmt > 0) { await recordPayoutIntent(db, `${achKey}:chips`, citizenId, chipsAmt, "chips"); keys.push(`${achKey}:chips`); }
      if (def.reward.energy > 0) { await recordPayoutIntent(db, `${achKey}:energy`, citizenId, def.reward.energy, "energy"); keys.push(`${achKey}:energy`); }
      if (def.reward.nerve > 0) { await recordPayoutIntent(db, `${achKey}:nerve`, citizenId, def.reward.nerve, "nerve"); keys.push(`${achKey}:nerve`); }
      const [inserted] = await fundAndCommit(db, [
        db.insert(schema.achievements)
          .values({ citizenId, achievementId: def.id, earnedAt: Date.now() })
          .onConflictDoNothing()
          .returning(),
      ], keys);
      if ((inserted as unknown[]).length === 0) continue; // already granted — never pay twice
      earned.add(def.id);
      if (goldAmt > 0) await creditViaLedger(db, `${achKey}:gold`, citizenId, goldAmt, "gold");
      if (chipsAmt > 0) await creditViaLedger(db, `${achKey}:chips`, citizenId, chipsAmt, "chips");
      if (def.reward.energy > 0) await creditViaLedger(db, `${achKey}:energy`, citizenId, def.reward.energy, "energy");
      if (def.reward.nerve > 0) await creditViaLedger(db, `${achKey}:nerve`, citizenId, def.reward.nerve, "nerve");
      const [me] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, citizenId));
      await logEvent(
        db,
        "achievement",
        `${me?.name ?? "Seorang warga"} membuka pencapaian "${def.name}" (${def.category}) — hadiah otomatis: ${rewardText(def.reward)}.`,
        citizenId,
      );
      unlocked.push(def);
    }
  } catch {
    // Achievements are a bonus layer over the real action; bookkeeping must
    // never break the action that earned them (same rule as bumpMission).
  }
  return unlocked;
}

/**
 * Credits a lifetime counter from a real server action, then evaluates.
 * Best-effort by design (see bumpMission): failures are swallowed.
 * Returns the achievements this bump unlocked, for the action's notice.
 */
export async function bumpAchievement(
  db: Db,
  citizenId: number,
  patch: Partial<AchStats>,
): Promise<AchDef[]> {
  try {
    // Run 33: CAS retry on statsJson — parallel bumps cannot lose increments.
    for (let attempt = 0; attempt < 3; attempt++) {
      const [row] = await db.select().from(schema.achievementStats).where(eq(schema.achievementStats.citizenId, citizenId));
      const stats = row ? parseStats(row.statsJson) : { ...EMPTY_STATS };
      let changed = false;
      for (const [k, v] of Object.entries(patch) as [keyof AchStats, number][]) {
        if (k === "bestPayout") {
          if (v > stats.bestPayout) { stats.bestPayout = v; changed = true; }
        } else if (v !== 0) { stats[k] += v; changed = true; }
      }
      if (!changed) break;
      if (!row) {
        const ins = await db.insert(schema.achievementStats).values({ citizenId, statsJson: JSON.stringify(stats) })
          .onConflictDoNothing().returning({ citizenId: schema.achievementStats.citizenId });
        if (ins.length > 0) break;
        continue;
      }
      const upd = await db.update(schema.achievementStats).set({ statsJson: JSON.stringify(stats) })
        .where(and(eq(schema.achievementStats.citizenId, citizenId), eq(schema.achievementStats.statsJson, row.statsJson)))
        .returning({ citizenId: schema.achievementStats.citizenId });
      if (upd.length > 0) break;
    }
  } catch {
    return [];
  }
  return evaluateAchievements(db, citizenId);
}

/** Sets a one-way flag counter (e.g. president = 1 after an election win). */
export async function flagAchievement(db: Db, citizenId: number, key: "president"): Promise<AchDef[]> {
  try {
    const stats = await loadStats(db, citizenId);
    if (stats[key] < 1) {
      stats[key] = 1;
      await saveStats(db, citizenId, stats);
    }
  } catch {
    return [];
  }
  return evaluateAchievements(db, citizenId);
}

/** "Pencapaian terbuka: …" suffix for an action's result message. */
export function unlockNotice(unlocked: AchDef[]): string {
  if (unlocked.length === 0) return "";
  return ` Pencapaian terbuka: ${unlocked.map((d) => `"${d.name}" (+${rewardText(d.reward)})`).join(", ")}.`;
}

// ---------------- getWorld view ----------------

export function rarityTier(pct: number): string {
  if (pct >= 20) return "Umum";
  if (pct >= 5) return "Jarang";
  if (pct >= 1) return "Epik";
  return "Legendaris";
}

/**
 * The Pencapaian panel payload: every definition with the citizen's live
 * progress, earned state/date, and the rarity share computed from the real
 * achievements table over all registered citizens. Hidden achievements are
 * masked server-side (name, description, progress) until earned, so the
 * client cannot leak their conditions.
 */
export async function achievementsView(db: Db, citizenId: number) {
  const metrics = await computeMetrics(db, citizenId);
  const earnedRows = await db.select().from(schema.achievements).where(eq(schema.achievements.citizenId, citizenId));
  const earnedAt = new Map(earnedRows.map((r) => [r.achievementId, r.earnedAt]));
  const allRows = await db.select().from(schema.achievements);
  const holders = new Map<string, number>();
  for (const r of allRows) holders.set(r.achievementId, (holders.get(r.achievementId) ?? 0) + 1);
  const citizenRows = await db.select().from(schema.citizens);
  const totalCitizens = Math.max(1, citizenRows.length);
  const list = ACHIEVEMENTS.map((def) => {
    const earned = earnedAt.has(def.id);
    const pct = Math.round(((holders.get(def.id) ?? 0) / totalCitizens) * 1000) / 10;
    const base = {
      id: def.id,
      category: def.category,
      target: def.target,
      earned,
      earnedAt: earned ? (earnedAt.get(def.id) ?? 0) : 0,
      reward: def.reward,
      rewardText: rewardText(def.reward),
      rarityPct: pct,
      rarityTier: rarityTier(pct),
    };
    if (def.hidden && !earned) {
      return { ...base, name: "???", desc: "Pencapaian tersembunyi — namanya dan syaratnya terungkap begitu kamu meraihnya.", progress: 0, target: 0, rarityPct: 0, rarityTier: "", reward: { gold: 0, energy: 0, nerve: 0, chips: 0 }, rewardText: "", hidden: true };
    }
    return {
      ...base,
      name: def.name,
      desc: def.desc,
      progress: Math.min(def.target, metrics[def.metric] ?? 0),
      hidden: def.hidden ?? false,
    };
  });
  return {
    total: ACHIEVEMENTS.length,
    earnedCount: earnedRows.length,
    categories: [...ACH_CATEGORIES],
    list,
  };
}
