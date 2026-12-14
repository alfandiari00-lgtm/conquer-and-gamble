// Perang Partai (party/guild war) — Torn faction warfare adapted to this
// world's small population (wiki.torn.com Factions; torn.ing war guide):
// leaders declare war for respect, hits chain inside a time window with
// milestone bonuses, retaliation pays extra, and a tug-of-war lead wins.
//
// Adapted numbers (printed in-panel from PARTY_WAR_RULES below, so the
// client can never drift from the server):
// - Chain window 30 minutes (Torn: 5) and retaliation window 30 minutes
//   (Torn: 10) — with only a handful of citizens online, 5-minute chains
//   would never form.
// - Chain milestones scaled down: chain 5 = +2, 10 = +5, 15 = +10,
//   25 = +25 bonus points, once per chain run per milestone.
// - 12-hour wars, 25-point lead wins immediately, tie = draw (unlike the
//   24h country war, where a tie goes to the defender).
// - Declaration fee 50 gold from the declaring leader's PERSONAL gold into
//   the pot — there is no party treasury in this game and none is invented.
// - Both parties need at least 3 members; rosters are snapshotted at
//   declaration. Joiners after declaration cannot score or be scored on;
//   a snapshot member who leaves their party can no longer score.
// - Scoring happens only inside attackPlayer's win branches with outcome
//   mug or hospitalise. "Leave" never scores: it is farmable and carries
//   no hospital lockout.
//
// Settlement is lazy (settlePartyWars inside settleAll, no cron) and
// status-guarded: the update that flips active → attacker/defender/draw
// is the exactly-once claim for respect, pot and achievements.

import { and, desc, eq, gte, sql } from "drizzle-orm";
import * as schema from "./schema";
import { creditViaLedger, recordPayoutIntent, faultPoint, logEvent, fundAndCommit, type Citizen, type Db } from "./game";
import { bumpAchievement, unlockNotice } from "./achievements";

export const PARTY_WAR_RULES = {
  feeGold: 50,
  durationHours: 12,
  minMembers: 3,
  chainWindowMinutes: 30,
  retaliationWindowMinutes: 30,
  leadToWin: 25,
  cooldownHours: 48,
  milestones: [
    { chain: 5, bonus: 2 },
    { chain: 10, bonus: 5 },
    { chain: 15, bonus: 10 },
    { chain: 25, bonus: 25 },
  ] as { chain: number; bonus: number }[],
  winnerRespectBase: 5,
  winnerRespectMarginCap: 50,
  loserRespect: 5,
  drawRespect: 5, // Run 26: one source — settlement and panel both min(5, score)
};

const HOUR = 3600_000;
type PartyWarRow = typeof schema.partyWars.$inferSelect;

/** Chain after a scoring hit: increments inside the window, else restarts. */
export function nextChain(prevChain: number, lastScoreAt: number, atMs: number): number {
  if (lastScoreAt > 0 && atMs - lastScoreAt <= PARTY_WAR_RULES.chainWindowMinutes * 60_000) {
    return prevChain + 1;
  }
  return 1;
}

/** Milestone bonus for a chain that just reached `chain` (0 = no milestone). */
export function milestoneBonus(chain: number): number {
  return PARTY_WAR_RULES.milestones.find((m) => m.chain === chain)?.bonus ?? 0;
}

async function partyMembers(db: Db, partyId: number) {
  return db.select().from(schema.citizens).where(eq(schema.citizens.partyId, partyId));
}

export async function activePartyWarOf(db: Db, partyId: number): Promise<PartyWarRow | null> {
  const rows = await db.select().from(schema.partyWars).where(eq(schema.partyWars.status, "active"));
  return rows.find((w) => w.attackerPartyId === partyId || w.defenderPartyId === partyId) ?? null;
}

/** When the same pair may declare again (0 = no cooldown in force). */
async function pairCooldownUntil(db: Db, a: number, b: number, atMs: number): Promise<number> {
  const settled = await db.select().from(schema.partyWars).orderBy(desc(schema.partyWars.id));
  for (const w of settled) {
    if (w.status === "active") continue;
    const samePair =
      (w.attackerPartyId === a && w.defenderPartyId === b) ||
      (w.attackerPartyId === b && w.defenderPartyId === a);
    if (!samePair) continue;
    const settledAt = w.settledAt > 0 ? w.settledAt : w.endsAt;
    const until = settledAt + PARTY_WAR_RULES.cooldownHours * HOUR;
    return until > atMs ? until : 0;
  }
  return 0;
}

function cooldownText(until: number, atMs: number): string {
  const mins = Math.max(1, Math.ceil((until - atMs) / 60000));
  if (mins < 60) return `${mins} menit lagi`;
  const hrs = Math.floor(mins / 60);
  return mins % 60 === 0 ? `${hrs} jam lagi` : `${hrs} jam ${mins % 60} menit lagi`;
}

// ---------------- declaration ----------------

export async function declarePartyWar(db: Db, me: Citizen, rivalPartyId: number): Promise<string> {
  await settlePartyWars(db);
  const atMs = Date.now();
  if (!me.partyId) throw new Error("Kamu tidak berada di partai mana pun — Perang Partai dideklarasikan ketua partai.");
  const [myParty] = await db.select().from(schema.parties).where(eq(schema.parties.id, me.partyId));
  if (!myParty) throw new Error("Partaimu sudah tidak ada lagi.");
  if (myParty.leaderId !== me.id) {
    throw new Error(`Hanya ketua partai yang bisa mendeklarasikan Perang Partai — ketua ${myParty.name} bukan kamu.`);
  }
  if (rivalPartyId === myParty.id) throw new Error("Kamu tidak bisa mendeklarasikan Perang Partai ke partaimu sendiri.");
  const [rival] = await db.select().from(schema.parties).where(eq(schema.parties.id, rivalPartyId));
  if (!rival) throw new Error("Partai rival itu tidak ditemukan.");
  const myMembers = await partyMembers(db, myParty.id);
  const rivalMembers = await partyMembers(db, rival.id);
  if (myMembers.length < PARTY_WAR_RULES.minMembers) {
    throw new Error(`Partaimu butuh minimal ${PARTY_WAR_RULES.minMembers} anggota untuk Perang Partai — sekarang ${myMembers.length}. Rekrut anggota dulu (tab Politik).`);
  }
  if (rivalMembers.length < PARTY_WAR_RULES.minMembers) {
    throw new Error(`${rival.name} baru punya ${rivalMembers.length} anggota — Perang Partai butuh kedua partai minimal ${PARTY_WAR_RULES.minMembers} anggota.`);
  }
  const myActive = await activePartyWarOf(db, myParty.id);
  if (myActive) throw new Error(`${myParty.name} sedang dalam Perang Partai aktif — satu perang partai dalam satu waktu.`);
  const rivalActive = await activePartyWarOf(db, rival.id);
  if (rivalActive) throw new Error(`${rival.name} sedang dalam Perang Partai aktif melawan partai lain.`);
  // Per-citizen cooldown: shell parties cannot bypass the 48h quiet
  // period — any roster member who fought in a settled party war within
  // 48h blocks a new declaration involving them.
  const rosterIds = new Set([...myMembers, ...rivalMembers].map((m) => m.id));
  const recentWars = await db.select().from(schema.partyWars);
  for (const w of recentWars) {
    if (w.status === "active") continue;
    const settledAt = w.settledAt > 0 ? w.settledAt : w.endsAt;
    if (atMs - settledAt >= PARTY_WAR_RULES.cooldownHours * HOUR) continue;
    const members = await db.select().from(schema.partyWarMembers).where(eq(schema.partyWarMembers.warId, w.id));
    if (members.some((m) => rosterIds.has(m.citizenId))) {
      throw new Error(`Ada anggota roster yang baru selesai Perang Partai — masa tenang ${PARTY_WAR_RULES.cooldownHours} jam berlaku per warga, bukan hanya per pasangan partai (partai cangkang tidak menghindarinya).`);
    }
  }
  const cooldownUntil = await pairCooldownUntil(db, myParty.id, rival.id, atMs);
  if (cooldownUntil > atMs) {
    throw new Error(`Pasangan partai ini baru selesai berperang — masa tenang ${PARTY_WAR_RULES.cooldownHours} jam, deklarasi berikutnya bisa ${cooldownText(cooldownUntil, atMs)}.`);
  }
  if (me.gold < PARTY_WAR_RULES.feeGold) {
    throw new Error(`Deklarasi Perang Partai berharga ${PARTY_WAR_RULES.feeGold} gold dari gold pribadimu (tidak ada kas partai) — gold kurang ${PARTY_WAR_RULES.feeGold - me.gold} (kamu punya ${me.gold}).`);
  }
  // Run 23: conditional debit + compensation if the war insert fails.
  const endsAt = atMs + PARTY_WAR_RULES.durationHours * HOUR;
  // Run 33: debit + war + full roster snapshot ONE batch.
  const rosterStmts = [
    // Run42 P0: last_insert_rowid() drifts to the first roster row's
    // id after one insert, so only ~2 attacker roster rows landed
    // (51-member party split the pot among 2). Same started_at
    // subquery the defender side already used.
    ...myMembers.map((m) => db.run(sql`INSERT INTO party_war_members (war_id, party_id, citizen_id)
      SELECT (SELECT id FROM party_wars WHERE attacker_party_id = ${myParty.id} AND started_at = ${atMs} ORDER BY id DESC LIMIT 1), ${myParty.id}, ${m.id}
      WHERE EXISTS (SELECT 1 FROM party_wars WHERE attacker_party_id = ${myParty.id} AND started_at = ${atMs})`)),
    ...rivalMembers.map((m) => db.run(sql`INSERT INTO party_war_members (war_id, party_id, citizen_id)
      SELECT (SELECT id FROM party_wars WHERE attacker_party_id = ${myParty.id} AND started_at = ${atMs} ORDER BY id DESC LIMIT 1), ${rival.id}, ${m.id}
      WHERE EXISTS (SELECT 1 FROM party_wars WHERE attacker_party_id = ${myParty.id} AND started_at = ${atMs})`)),
  ];
  const declareResults = await db.batch([
    db.update(schema.citizens).set({ gold: sql`${schema.citizens.gold} - ${PARTY_WAR_RULES.feeGold}` })
      .where(and(eq(schema.citizens.id, me.id), gte(schema.citizens.gold, PARTY_WAR_RULES.feeGold),
        sql`NOT EXISTS (SELECT 1 FROM party_wars WHERE status = 'active' AND (attacker_party_id IN (${myParty.id}, ${rival.id}) OR defender_party_id IN (${myParty.id}, ${rival.id})))`))
      .returning({ id: schema.citizens.id }),
    db.run(sql`INSERT INTO party_wars (attacker_party_id, defender_party_id, declaring_leader_id, status, fee_pot, started_at, ends_at)
      SELECT ${myParty.id}, ${rival.id}, ${me.id}, 'active', ${PARTY_WAR_RULES.feeGold}, ${atMs}, ${endsAt}
      WHERE changes() > 0 RETURNING id`),
    ...rosterStmts,
  ] as never) as unknown[];
  if ((declareResults[0] as unknown[]).length === 0) throw new Error(`Deklarasi Perang Partai gagal — gold tidak cukup atau salah satu partai sudah berperang. Tidak ada gold terpotong.`);
  const [war] = await db.select().from(schema.partyWars)
    .where(and(eq(schema.partyWars.attackerPartyId, myParty.id), eq(schema.partyWars.startedAt, atMs)));
  if (!war) throw new Error("Deklarasi Perang Partai gagal — muat ulang.");
  await logEvent(
    db,
    "party-war",
    `PERANG PARTAI: ${myParty.name} [${myParty.abbr}] mendeklarasikan perang ke ${rival.name} [${rival.abbr}] — ${PARTY_WAR_RULES.durationHours} jam, pot ${PARTY_WAR_RULES.feeGold} gold, roster terkunci (${myMembers.length} vs ${rivalMembers.length}).`,
    me.id,
    { warId: war.id, attackerPartyId: myParty.id, defenderPartyId: rival.id },
  );
  return `Perang Partai dideklarasikan: ${myParty.name} vs ${rival.name} selama ${PARTY_WAR_RULES.durationHours} jam. Biaya ${PARTY_WAR_RULES.feeGold} gold dari gold pribadimu masuk pot. Roster terkunci (${myMembers.length} vs ${rivalMembers.length}) — rampok atau masukkan rumah sakit anggota roster lawan untuk mencetak poin; unggul ${PARTY_WAR_RULES.leadToWin} poin menang seketika.`;
}

// ---------------- scoring (attackPlayer win-branch hook) ----------------

/**
 * Called ONLY from attackPlayer's win branches. Returns the message suffix
 * describing the party-war score, or "" when the attack does not score
 * (leave outcome, either citizen outside the snapshot rosters, either no
 * longer in their party, or no active war between their parties).
 */
export async function scorePartyWarHit(
  db: Db,
  attacker: Citizen,
  target: Citizen,
  outcome: "leave" | "mug" | "hospitalise",
  stolenGold: number = 0,
): Promise<string> {
  if (outcome === "leave") return "";
  // A mug that stole 0 gold scores 0 (Run 21): empty-wallet alts cannot
  // be farmed for party-war points. Hospitalise still scores (it costs
  // the target 2–3.5 hours, a real consequence).
  if (outcome === "mug" && stolenGold <= 0) return " Perang Partai: rampokan 0 gold tidak mencetak poin.";
  if (!attacker.partyId || !target.partyId || attacker.partyId === target.partyId) return "";
  await settlePartyWars(db);
  const atMs = Date.now();
  const war = await activePartyWarOf(db, attacker.partyId);
  if (!war) return "";
  const attackerIsAttackerSide = war.attackerPartyId === attacker.partyId;
  const enemyPartyId = attackerIsAttackerSide ? war.defenderPartyId : war.attackerPartyId;
  if (target.partyId !== enemyPartyId) return "";
  const roster = await db.select().from(schema.partyWarMembers).where(eq(schema.partyWarMembers.warId, war.id));
  const myRow = roster.find((r) => r.citizenId === attacker.id && r.partyId === attacker.partyId);
  const targetRow = roster.find((r) => r.citizenId === target.id && r.partyId === target.partyId);
  if (!myRow || !targetRow) return "";

  const prevChain = attackerIsAttackerSide ? war.attackerChain : war.defenderChain;
  const prevLast = attackerIsAttackerSide ? war.attackerLastScoreAt : war.defenderLastScoreAt;
  const chain = nextChain(prevChain, prevLast, atMs);
  const chainBonus = milestoneBonus(chain);
  const retaliation =
    targetRow.lastScoreAt > 0 &&
    atMs - targetRow.lastScoreAt <= PARTY_WAR_RULES.retaliationWindowMinutes * 60_000
      ? 1
      : 0;
  const points = 1 + chainBonus + retaliation;

  // Run45 (report 08 B1): score lands as an atomic increment gated
  // on endsAt in the statement — parallel hits cannot lost-update
  // each other, and a hit at/after endsAt scores 0 even if it read
  // the war row before settlement flipped it.
  const scoredRows = await db
    .update(schema.partyWars)
    .set(
      attackerIsAttackerSide
        ? {
            attackerScore: sql`${schema.partyWars.attackerScore} + ${points}`,
            attackerChain: chain,
            attackerBestChain: Math.max(war.attackerBestChain, chain),
            attackerLastScoreAt: atMs,
          }
        : {
            defenderScore: sql`${schema.partyWars.defenderScore} + ${points}`,
            defenderChain: chain,
            defenderBestChain: Math.max(war.defenderBestChain, chain),
            defenderLastScoreAt: atMs,
          },
    )
    .where(and(eq(schema.partyWars.id, war.id), eq(schema.partyWars.status, "active"), sql`${schema.partyWars.endsAt} > ${atMs}`))
    .returning({ attackerScore: schema.partyWars.attackerScore, defenderScore: schema.partyWars.defenderScore });
  if (scoredRows.length === 0) return " Perang Partai: perang sudah berakhir — poin tidak dihitung.";
  const attackerScore = scoredRows[0]!.attackerScore;
  const defenderScore = scoredRows[0]!.defenderScore;
  await db
    .update(schema.partyWarMembers)
    .set({ hits: sql`${schema.partyWarMembers.hits} + 1`, lastScoreAt: atMs })
    .where(and(eq(schema.partyWarMembers.warId, war.id), eq(schema.partyWarMembers.citizenId, attacker.id)));

  const [myParty] = await db.select().from(schema.parties).where(eq(schema.parties.id, attacker.partyId));
  const [enemyParty] = await db.select().from(schema.parties).where(eq(schema.parties.id, enemyPartyId));
  const bonusParts: string[] = [];
  if (chainBonus > 0) bonusParts.push(`bonus rantai ${chain} +${chainBonus}`);
  if (retaliation > 0) bonusParts.push(`bonus balas dendam +1 (${target.name} mencetak poin melawan partaimu dalam ${PARTY_WAR_RULES.retaliationWindowMinutes} menit terakhir)`);
  let suffix =
    ` Perang Partai: +${points} poin untuk ${myParty?.name ?? "partaimu"} ` +
    `(skor ${attackerScore}–${defenderScore} melawan ${enemyParty?.name ?? "lawan"}, rantai ×${chain}` +
    `${bonusParts.length > 0 ? `; ${bonusParts.join("; ")}` : ""}).`;

  // Pencapaian "Prajurit Partai" — first scoring hit, PK-guarded once.
  suffix += unlockNotice(await bumpAchievement(db, attacker.id, { partyWarHits: 1 }));

  // Tug-of-war: a 25+ point lead ends the war at this very hit.
  if (Math.abs(attackerScore - defenderScore) >= PARTY_WAR_RULES.leadToWin) {
    const [fresh] = await db.select().from(schema.partyWars).where(eq(schema.partyWars.id, war.id));
    if (fresh && fresh.status === "active") {
      const settled = await settlePartyWar(db, fresh, atMs);
      if (settled) suffix += ` ${settled}`;
    }
  }
  return suffix;
}

// ---------------- settlement ----------------

/**
 * Settles one war exactly once. The status flip is the claim: if another
 * path already settled it, the guarded update matches nothing and this
 * returns null without paying anything.
 */
export async function settlePartyWar(db: Db, war: PartyWarRow, atMs: number, depth = 0): Promise<string | null> {
  const margin = Math.abs(war.attackerScore - war.defenderScore);
  const status = war.attackerScore > war.defenderScore ? "attacker" : war.defenderScore > war.attackerScore ? "defender" : "draw";
  let respectAttacker = 0;
  let respectDefender = 0;
  if (status === "attacker") {
    respectAttacker = Math.min(50, 5 + 5 * margin);
    respectDefender = Math.min(PARTY_WAR_RULES.loserRespect, war.defenderScore);
  } else if (status === "defender") {
    respectDefender = Math.min(50, 5 + 5 * margin);
    respectAttacker = Math.min(PARTY_WAR_RULES.loserRespect, war.attackerScore);
  } else if (war.attackerScore > 0 && war.defenderScore > 0) {
    respectAttacker = Math.min(PARTY_WAR_RULES.drawRespect, war.attackerScore);
    respectDefender = Math.min(PARTY_WAR_RULES.drawRespect, war.defenderScore);
  }

  const roster = await db.select().from(schema.partyWarMembers).where(eq(schema.partyWarMembers.warId, war.id));
  const winnerPartyId = status === "attacker" ? war.attackerPartyId : status === "defender" ? war.defenderPartyId : null;
  const winnerRoster = winnerPartyId === null ? [] : roster.filter((r) => r.partyId === winnerPartyId).sort((a, b) => a.citizenId - b.citizenId); // Run34 remainder round-robin lowest citizenId first, sum=pot
  const potPerMember = winnerRoster.length > 0 ? Math.floor(war.feePot / winnerRoster.length) : 0;
  const potRemainder = winnerPartyId === null ? 0 : war.feePot - potPerMember * winnerRoster.length;

  // Run 26: party-war respect is capped per party per UTC day (50),
  // recorded in respect_daily under sentinel citizenId 0 — roster
  // rotation cannot mint unbounded respect across wars in one day.
  // Run65 (report 03 B1): cap day is the war's end day (early
  // lead-win settles on its settle day), never the lazy detection
  // day — offline delay cannot move respect into a fresh 50/day
  // bucket, matching war-chest's endsAt cap day.
  const day = Math.floor(Math.min(atMs, war.endsAt) / 86400_000);
  const capRespect = async (partyId: number, want: number): Promise<number> => {
    if (want <= 0) return 0;
    // Run 27: combined cap — war-chest respect (citizen rows) counts
    // toward the same 50/day/party ceiling as party-war respect.
    const rows = await db.select().from(schema.respectDaily)
      .where(and(eq(schema.respectDaily.partyId, partyId), eq(schema.respectDaily.day, day)));
    const paid = rows.reduce((t, r) => t + r.amount, 0);
    return Math.max(0, Math.min(want, 50 - paid));
  };
  respectAttacker = await capRespect(war.attackerPartyId, respectAttacker);
  respectDefender = await capRespect(war.defenderPartyId, respectDefender);

  // Run 28: all pot/refund intents BEFORE the CAS flip.
  if (status === "draw") {
    if (war.feePot > 0) await recordPayoutIntent(db, `partywar:${war.id}:refund`, war.declaringLeaderId, war.feePot, "gold");
  } else {
    let rem0 = potRemainder;
    for (const member of winnerRoster) {
      const extra = rem0 > 0 ? 1 : 0; rem0 -= extra;
      if (potPerMember + extra > 0) await recordPayoutIntent(db, `partywar:${war.id}:pot:${member.citizenId}`, member.citizenId, potPerMember + extra, "gold");
    }
  }
  // Run 30 (report 09 V2): status CAS + pot/refund commits + respect
  // ledger/party respect ONE batch — kill post-CAS can no longer
  // strand pot (uncommitted void) or respect (never recorded).
  const potKeys = status === "draw"
    ? (war.feePot > 0 ? [`partywar:${war.id}:refund`] : [])
    : winnerRoster.filter((_m, i) => potPerMember + (i < potRemainder ? 1 : 0) > 0).map((m) => `partywar:${war.id}:pot:${m.citizenId}`);
  const respectStmts: unknown[] = [];
  for (const [partyId, amount] of [[war.attackerPartyId, respectAttacker], [war.defenderPartyId, respectDefender]] as [number, number][]) {
    if (amount <= 0) continue;
    // Evidence-gated on THIS settlement's settledAt stamp so an
    // already-settled war (CAS 0 rows) records no respect twice.
    respectStmts.push(db.run(sql`INSERT INTO respect_daily (party_id, citizen_id, day, amount)
      SELECT ${partyId}, 0, ${day}, ${amount}
      WHERE EXISTS (SELECT 1 FROM party_wars WHERE id = ${war.id} AND settled_at = ${atMs})
      ON CONFLICT(party_id, citizen_id, day) DO UPDATE SET amount = amount + ${amount}`));
    respectStmts.push(db.update(schema.parties).set({ respect: sql`${schema.parties.respect} + ${amount}` })
      .where(and(eq(schema.parties.id, partyId), sql`EXISTS (SELECT 1 FROM party_wars WHERE id = ${war.id} AND settled_at = ${atMs})`)));
  }
  const [claimedRows] = await fundAndCommit(db, [
    db.update(schema.partyWars)
      .set({ status, respectAttacker, respectDefender, potPerMember, potRemainder, settledAt: atMs })
      // Run 50 r2: score-guarded CAS — a hit that landed between the
      // caller's read and this flip must not be settled on stale
      // scores (wrong winner/pot/respect, or a draw refund over a
      // nonzero score). 0 rows + still active = re-read and retry.
      .where(and(eq(schema.partyWars.id, war.id), eq(schema.partyWars.status, "active"),
        eq(schema.partyWars.attackerScore, war.attackerScore), eq(schema.partyWars.defenderScore, war.defenderScore)))
      .returning(),
    ...respectStmts,
  ], potKeys);
  if ((claimedRows as unknown[]).length === 0) {
    if (depth < 3) {
      const [fresh] = await db.select().from(schema.partyWars).where(eq(schema.partyWars.id, war.id));
      if (fresh && fresh.status === "active" && fresh.endsAt <= atMs) return settlePartyWar(db, fresh, atMs, depth + 1);
    }
    return null; // already settled — never pay twice
  }
  await faultPoint(db, "partywar.afterCasBeforeCommit");
  const [attackerParty] = await db.select().from(schema.parties).where(eq(schema.parties.id, war.attackerPartyId));
  const [defenderParty] = await db.select().from(schema.parties).where(eq(schema.parties.id, war.defenderPartyId));
  let potText: string;
  if (status === "draw") {
    const [leader] = await db.select().from(schema.citizens).where(eq(schema.citizens.id, war.declaringLeaderId));
    if (leader && war.feePot > 0) {
      await recordPayoutIntent(db, `partywar:${war.id}:refund`, leader.id, war.feePot, "gold");
      await faultPoint(db, "partywar.afterCas");
      await creditViaLedger(db, `partywar:${war.id}:refund`, leader.id, war.feePot, "gold");
    }
    potText = `pot ${war.feePot} gold dikembalikan ke ketua pendiri deklarasi`;
  } else {
    let remainderLeft = potRemainder;
    for (const member of winnerRoster) {
      // Run 26: pot remainder is distributed +1 to the first members,
      // never burned.
      const extra = remainderLeft > 0 ? 1 : 0;
      remainderLeft -= extra;
      if (potPerMember + extra > 0) {
        await recordPayoutIntent(db, `partywar:${war.id}:pot:${member.citizenId}`, member.citizenId, potPerMember + extra, "gold");
        await faultPoint(db, "partywar.afterCas");
        await creditViaLedger(db, `partywar:${war.id}:pot:${member.citizenId}`, member.citizenId, potPerMember + extra, "gold");
      }
      // Pencapaian "Juara Partai" — snapshot members of the winning party.
      await bumpAchievement(db, member.citizenId, { partyWarWins: 1 });
    }
    potText =
      `pot ${war.feePot} gold dibagi rata ke ${winnerRoster.length} anggota roster pemenang ` +
      `(${potPerMember} gold/orang${potRemainder > 0 ? `, sisa ${potRemainder} gold dibagi +1 ke anggota pertama` : ""})`;
  }

  const attackerName = attackerParty?.name ?? "Partai penyerang";
  const defenderName = defenderParty?.name ?? "Partai bertahan";
  const resultText =
    status === "draw"
      ? `${attackerName} vs ${defenderName} berakhir SERI ${war.attackerScore}–${war.defenderScore}`
      : `${status === "attacker" ? attackerName : defenderName} memenangkan Perang Partai melawan ${status === "attacker" ? defenderName : attackerName} dengan skor ${war.attackerScore}–${war.defenderScore}`;
  await logEvent(
    db,
    "party-war",
    `Perang Partai selesai: ${resultText}. Respek: ${attackerName} +${respectAttacker}, ${defenderName} +${respectDefender}; ${potText}.`,
    undefined,
    {
      warId: war.id, status, attackerScore: war.attackerScore, defenderScore: war.defenderScore,
      respectAttacker, respectDefender, potPerMember, potRemainder,
    },
  );
  return `Perang Partai selesai: ${resultText}. Respek ${attackerName} +${respectAttacker}, ${defenderName} +${respectDefender}; ${potText}.`;
}

/** Lazy settlement of every due party war (called from settleAll). */
export async function settlePartyWars(db: Db): Promise<void> {
  const atMs = Date.now();
  const active = await db.select().from(schema.partyWars).where(eq(schema.partyWars.status, "active"));
  for (const war of active) {
    if (war.endsAt > atMs) continue;
    await settlePartyWar(db, war, atMs);
  }
}

// ---------------- getWorld view ----------------

export async function partyWarsView(db: Db, me: Citizen) {
  const atMs = Date.now();
  const partyRows = await db.select().from(schema.parties);
  const citizenRows = await db.select().from(schema.citizens);
  const warRows = await db.select().from(schema.partyWars).orderBy(desc(schema.partyWars.id));
  const memberRows = await db.select().from(schema.partyWarMembers);
  const partyOf = (id: number) => partyRows.find((p) => p.id === id) ?? null;
  const nameOf = (id: number) => citizenRows.find((c) => c.id === id)?.name ?? "—";
  const memberCount = (partyId: number) => citizenRows.filter((c) => c.partyId === partyId).length;

  const sideView = (war: PartyWarRow, side: "attacker" | "defender") => {
    const partyId = side === "attacker" ? war.attackerPartyId : war.defenderPartyId;
    const party = partyOf(partyId);
    return {
      partyId,
      name: party?.name ?? "Partai terhapus",
      abbr: party?.abbr ?? "—",
      score: side === "attacker" ? war.attackerScore : war.defenderScore,
      chain: side === "attacker" ? war.attackerChain : war.defenderChain,
      bestChain: side === "attacker" ? war.attackerBestChain : war.defenderBestChain,
      roster: memberRows
        .filter((r) => r.warId === war.id && r.partyId === partyId)
        .map((r) => ({
          citizenId: r.citizenId,
          name: nameOf(r.citizenId),
          hits: r.hits,
          stillInParty: citizenRows.find((c) => c.id === r.citizenId)?.partyId === partyId,
        })),
    };
  };
  const warView = (war: PartyWarRow) => ({
    id: war.id,
    status: war.status,
    attacker: sideView(war, "attacker"),
    defender: sideView(war, "defender"),
    feePot: war.feePot,
    startedAt: war.startedAt,
    endsAt: war.endsAt,
    leadToWin: PARTY_WAR_RULES.leadToWin,
    mySide:
      me.partyId === war.attackerPartyId ? ("attacker" as const) : me.partyId === war.defenderPartyId ? ("defender" as const) : null,
    enemyName:
      me.partyId === war.attackerPartyId
        ? (partyOf(war.defenderPartyId)?.name ?? null)
        : me.partyId === war.defenderPartyId
          ? (partyOf(war.attackerPartyId)?.name ?? null)
          : null,
  });

  const active = warRows.filter((w) => w.status === "active");
  const myWarRow = me.partyId
    ? active.find((w) => w.attackerPartyId === me.partyId || w.defenderPartyId === me.partyId) ?? null
    : null;
  const myParty = me.partyId ? partyOf(me.partyId) : null;
  const isLeader = !!myParty && myParty.leaderId === me.id;

  // Eligibility reasons computed server-side, mirroring declarePartyWar.
  const globalReasons: string[] = [];
  if (!myParty) globalReasons.push("Kamu belum punya partai — dirikan atau gabung partai dulu (tab Politik).");
  else if (!isLeader) globalReasons.push(`Hanya ketua partai yang bisa mendeklarasikan — ketua ${myParty.name} adalah ${nameOf(myParty.leaderId)}.`);
  if (myParty && memberCount(myParty.id) < PARTY_WAR_RULES.minMembers) {
    globalReasons.push(`Partaimu baru ${memberCount(myParty.id)} anggota — butuh minimal ${PARTY_WAR_RULES.minMembers}.`);
  }
  if (myWarRow) globalReasons.push(`${myParty?.name ?? "Partaimu"} sedang dalam Perang Partai aktif.`);
  if (me.gold < PARTY_WAR_RULES.feeGold) {
    globalReasons.push(`Biaya deklarasi ${PARTY_WAR_RULES.feeGold} gold dari gold pribadimu — kurang ${PARTY_WAR_RULES.feeGold - me.gold} (kamu punya ${me.gold}).`);
  }

  const rivals = [];
  for (const p of partyRows) {
    if (myParty && p.id === myParty.id) continue;
    const reasons: string[] = [...globalReasons];
    let cooldownUntil = 0;
    if (memberCount(p.id) < PARTY_WAR_RULES.minMembers) {
      reasons.push(`${p.name} baru ${memberCount(p.id)} anggota — butuh minimal ${PARTY_WAR_RULES.minMembers}.`);
    }
    if (active.some((w) => w.attackerPartyId === p.id || w.defenderPartyId === p.id)) {
      reasons.push(`${p.name} sedang dalam Perang Partai aktif.`);
    }
    if (myParty) {
      cooldownUntil = await pairCooldownUntil(db, myParty.id, p.id, atMs);
      if (cooldownUntil > atMs) {
        reasons.push(`Masa tenang ${PARTY_WAR_RULES.cooldownHours} jam setelah perang terakhir pasangan ini — bisa deklarasi lagi ${cooldownText(cooldownUntil, atMs)}.`);
      }
    }
    rivals.push({
      id: p.id,
      name: p.name,
      abbr: p.abbr,
      members: memberCount(p.id),
      respect: p.respect,
      leaderName: nameOf(p.leaderId),
      eligible: reasons.length === 0,
      reasons,
      cooldownUntil,
    });
  }

  return {
    rules: PARTY_WAR_RULES,
    myParty: myParty
      ? { id: myParty.id, name: myParty.name, abbr: myParty.abbr, members: memberCount(myParty.id), isLeader, atWar: !!myWarRow }
      : null,
    declareReasons: globalReasons,
    myWar: myWarRow ? warView(myWarRow) : null,
    fronts: active.filter((w) => !myWarRow || w.id !== myWarRow.id).map(warView),
    recent: warRows
      .filter((w) => w.status !== "active")
      .slice(0, 10)
      .map((w) => ({
        id: w.id,
        status: w.status,
        attackerName: partyOf(w.attackerPartyId)?.name ?? "Partai terhapus",
        defenderName: partyOf(w.defenderPartyId)?.name ?? "Partai terhapus",
        attackerScore: w.attackerScore,
        defenderScore: w.defenderScore,
        attackerBestChain: w.attackerBestChain,
        defenderBestChain: w.defenderBestChain,
        feePot: w.feePot,
        respectAttacker: w.respectAttacker,
        respectDefender: w.respectDefender,
        potPerMember: w.potPerMember,
        potRemainder: w.potRemainder,
        settledAt: w.settledAt,
        endsAt: w.endsAt,
      })),
    rivals,
  };
}

/** Settled party-war wins per party id — the Partai leaderboard detail. */
export async function partyWarWinsByParty(db: Db): Promise<Map<number, number>> {
  const rows = await db.select().from(schema.partyWars);
  const wins = new Map<number, number>();
  for (const w of rows) {
    if (w.status === "attacker") wins.set(w.attackerPartyId, (wins.get(w.attackerPartyId) ?? 0) + 1);
    else if (w.status === "defender") wins.set(w.defenderPartyId, (wins.get(w.defenderPartyId) ?? 0) + 1);
  }
  return wins;
}
