// Kasino Nusantara — server-side game resolution.
// Chips are fictional game currency only. House edges / RTP are the drafted
// values and are shown to the player in the UI next to every game.

import { randInt, roundPayout, shuffle } from "./game";

export const PVC_GAMES: Record<
  string,
  { name: string; edge: string; minBet: number; maxBet: number }
> = {
  koprok: { name: "Koprok / Dadu", edge: "Tepi rumah 2,78% di Kecil/Besar · Triple 30,56%", minBet: 5, maxBet: 2000 },
  blackjack: { name: "Blackjack", edge: "Tepi rumah ~0,42% dengan strategi dasar (satu dek, tanpa split)", minBet: 5, maxBet: 2000 },
  baccarat: { name: "Baccarat", edge: "Bandar 1,06% · Pemain 1,24% · Seri 14,36%", minBet: 5, maxBet: 2000 },
  roulette: { name: "European Roulette", edge: "Tepi rumah 2,70% (satu nol)", minBet: 5, maxBet: 2000 },
  slots: { name: "Slots", edge: "RTP 94,0% (tepi rumah 6,0%)", minBet: 5, maxBet: 500 },
  craps: { name: "Craps", edge: "Pass Line 1.41% · Don't Pass 1.36%", minBet: 5, maxBet: 2000 },
  videopoker: { name: "Video Poker 9/6", edge: "Tepi rumah 0,46% dengan permainan optimal · Royal 800×", minBet: 5, maxBet: 500 },
  threecard: { name: "Three Card Poker", edge: "Ante/Main 3,37% per ante · bonus ante SF 5:1, trips 4:1, straight 1:1", minBet: 5, maxBet: 1000 },
  caribbean: { name: "Caribbean Stud", edge: "Tepi rumah 5,22%", minBet: 5, maxBet: 1000 },
  paigow: { name: "Pai Gow Poker", edge: "Tepi rumah ~1,6% (komisi 5% dari kemenangan, split cara rumah)", minBet: 5, maxBet: 1000 },
  keno: { name: "Keno", edge: "Tepi rumah 25–28% — mesin uangnya rumah", minBet: 5, maxBet: 500 },
};

// ---------------- cards ----------------
export interface Card {
  r: number; // 2..14 (11 J, 12 Q, 13 K, 14 A)
  s: number; // 0..3
}
export function newDeck(): Card[] {
  const deck: Card[] = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) deck.push({ r, s });
  return shuffle(deck);
}
export function cardLabel(c: Card): string {
  const rank = c.r === 14 ? "A" : c.r === 13 ? "K" : c.r === 12 ? "Q" : c.r === 11 ? "J" : String(c.r);
  return `${rank}${"♠♥♦♣"[c.s]}`;
}
export function bjValue(hand: Card[]): number {
  let total = 0;
  let aces = 0;
  for (const c of hand) {
    if (c.r === 14) {
      aces++;
      total += 11;
    } else total += Math.min(10, c.r);
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return total;
}

// Poker hand evaluation for 5 cards: returns [category, ...tiebreak ranks]
// categories: 8 straight flush, 7 quads, 6 full house, 5 flush, 4 straight,
// 3 trips, 2 two pair, 1 pair, 0 high card.
export function eval5(hand: Card[]): number[] {
  const ranks = hand.map((c) => c.r).sort((a, b) => b - a);
  const flush = hand.every((c) => c.s === hand[0]!.s);
  const uniq = [...new Set(ranks)];
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0]! - uniq[4]! === 4) straightHigh = uniq[0]!;
    else if (uniq[0] === 14 && uniq[1] === 5) straightHigh = 5; // wheel
  }
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  const groups = [...counts.entries()]
    .map(([r, n]) => ({ r, n }))
    .sort((a, b) => b.n - a.n || b.r - a.r);
  if (straightHigh && flush) return [8, straightHigh];
  if (groups[0]!.n === 4) return [7, groups[0]!.r, groups[1]!.r];
  if (groups[0]!.n === 3 && groups[1]!.n === 2) return [6, groups[0]!.r, groups[1]!.r];
  if (flush) return [5, ...ranks];
  if (straightHigh) return [4, straightHigh];
  if (groups[0]!.n === 3) return [3, groups[0]!.r, ...groups.slice(1).map((g) => g.r).sort((a, b) => b - a)];
  if (groups[0]!.n === 2 && groups[1]!.n === 2)
    return [2, ...groups.slice(0, 2).map((g) => g.r).sort((a, b) => b - a), groups[2]!.r];
  if (groups[0]!.n === 2) return [1, groups[0]!.r, ...groups.slice(1).map((g) => g.r).sort((a, b) => b - a)];
  return [0, ...ranks];
}
export function cmpScore(a: number[], b: number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}


// ---------------- roulette (single- and multi-spot) ----------------
// One payout table for every roulette bet the table offers, shared by the
// legacy single-choice resolveOneShot path and the multi-spot
// resolveRouletteBets path (chips placed on several spots, prototype-style,
// all settled against the ONE server-drawn number).
export const ROULETTE_REDS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

export const ROULETTE_SECTORS: Record<string, { label: string; nums: number[] }> = {
  voisins: { label: "Voisins du Zéro", nums: [22, 18, 29, 7, 28, 12, 35, 3, 26, 0, 32, 15, 19, 4, 21, 2, 25] },
  tiers: { label: "Tiers du Cylindre", nums: [27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33] },
  orphelins: { label: "Orphelins", nums: [1, 20, 14, 31, 9, 17, 34, 6] },
  zero: { label: "Jeu Zéro", nums: [12, 35, 3, 26, 0, 32, 15] },
};

export function rouletteChoiceLabel(choice: string): string {
  if (choice.startsWith("n:")) return `angka ${choice.slice(2)}`;
  if (choice.startsWith("dozen:")) {
    const d = Number(choice.slice(6));
    return `belasan ${d} (${(d - 1) * 12 + 1}–${d * 12})`;
  }
  if (choice.startsWith("col:")) return `kolom ${choice.slice(4)}`;
  if (choice.startsWith("sector:")) return `sektor ${ROULETTE_SECTORS[choice.slice(7)]?.label ?? choice.slice(7)}`;
  return ({ red: "Merah", black: "Hitam", even: "Genap", odd: "Ganjil", low: "1–18", high: "19–36" } as Record<string, string>)[choice] ?? choice;
}

export function isValidRouletteChoice(choice: string): boolean {
  if (/^n:(?:[0-9]|[12][0-9]|3[0-6])$/.test(choice)) return true;
  if (/^(?:dozen|col):[123]$/.test(choice)) return true;
  if (choice.startsWith("sector:")) return choice.slice(7) in ROULETTE_SECTORS;
  return ["red", "black", "even", "odd", "low", "high"].includes(choice);
}

// Payout (stake included) for one placed bet against the drawn number.
export function rouletteBetPayout(choice: string, bet: number, n: number): { payout: number; note: string } {
  let payout = 0;
  let note = "";
  if (choice.startsWith("n:")) {
    const target = Number(choice.slice(2));
    if (n === target) { payout = bet * 36; note = `Angka ${target} kena langsung — dibayar 35:1.`; }
    else note = `Bola jatuh di ${n}, bukan ${target}.`;
  } else if (choice.startsWith("dozen:")) {
    const d = Number(choice.slice(6));
    const win = n >= (d - 1) * 12 + 1 && n <= d * 12;
    if (win) { payout = bet * 3; note = `Belasan ${d} kena — dibayar 2:1.`; }
    else note = n === 0 ? "Nol — belasan kalah." : `${n} di luar belasan ${d}.`;
  } else if (choice.startsWith("col:")) {
    const c = Number(choice.slice(4)); // 3 = top row (3,6,…36), 2 = middle, 1 = bottom
    const win = n !== 0 && n % 3 === c % 3;
    if (win) { payout = bet * 3; note = `Kolom kena — dibayar 2:1.`; }
    else note = n === 0 ? "Nol — kolom kalah." : `${n} ada di kolom lain.`;
  } else if (choice.startsWith("sector:")) {
    // Racetrack sector bets: the stake is spread evenly over every
    // number in the sector as straight-up bets; a hit pays that share
    // at 35:1, so the return is bet × 36 / (numbers in the sector) and
    // the single-zero edge stays exactly 2.70%.
    const sector = ROULETTE_SECTORS[choice.slice(7)];
    if (sector && sector.nums.includes(n)) {
      payout = roundPayout((bet * 36) / sector.nums.length);
      note = `${n} ada di sektor ${sector.label} — bagian sektor dibayar.`;
    } else if (sector) {
      note = `${n} di luar sektor ${sector.label}.`;
    } else {
      note = "Sektor tidak dikenal.";
    }
  } else {
    const choiceLabel = rouletteChoiceLabel(choice);
    const win =
      (choice === "red" && ROULETTE_REDS.has(n)) ||
      (choice === "black" && n !== 0 && !ROULETTE_REDS.has(n)) ||
      (choice === "even" && n !== 0 && n % 2 === 0) ||
      (choice === "odd" && n % 2 === 1) ||
      (choice === "low" && n >= 1 && n <= 18) ||
      (choice === "high" && n >= 19 && n <= 36);
    if (win) { payout = bet * 2; note = `${choiceLabel} menang.`; }
    else note = n === 0 ? "Nol — rumah mengambil taruhan genap-uang." : `${n} — ${choiceLabel} kalah.`;
  }
  return { payout, note };
}

export interface RoulettePlacedBet { choice: string; amount: number }

// Multi-spot spin: every placed chip settles against the same drawn number.
export function resolveRouletteBets(bets: RoulettePlacedBet[], forcedNumber?: number): OneShotResult {
  // forcedNumber is a sandbox-probe fixture only (probeSeedCasino
  // marker, consumed once in the action); undefined = real draw.
  const n = forcedNumber !== undefined && forcedNumber >= 0 && forcedNumber <= 36 ? forcedNumber : randInt(0, 36);
  const results = bets.map((b) => {
    const { payout } = rouletteBetPayout(b.choice, b.amount, n);
    return { choice: b.choice, amount: b.amount, payout };
  });
  const payout = results.reduce((t, r) => t + r.payout, 0);
  const color = n === 0 ? "green" : ROULETTE_REDS.has(n) ? "red" : "black";
  const colorName = n === 0 ? "hijau" : ROULETTE_REDS.has(n) ? "merah" : "hitam";
  const won = results.filter((r) => r.payout > 0);
  const wonText = won.length
    ? `Yang membayar: ${won.map((r) => `${rouletteChoiceLabel(r.choice)} ${r.amount}→${r.payout}`).join(", ")}.`
    : "Tidak ada spot yang membayar.";
  return {
    payout,
    detail: `Roda: ${n} ${colorName}. ${wonText}`,
    data: { number: n, color, results },
  };
}

// ---------------- one-shot games ----------------
export interface OneShotResult {
  payout: number; // total chips returned to the player (stake included on a win/push)
  detail: string;
  data: Record<string, unknown>;
}

export function resolveOneShot(game: string, bet: number, choice: string, picks: number[]): OneShotResult {
  switch (game) {
    case "koprok": {
      const dice = [randInt(1, 6), randInt(1, 6), randInt(1, 6)];
      const sum = dice[0]! + dice[1]! + dice[2]!;
      const triple = dice[0] === dice[1] && dice[1] === dice[2];
      let payout = 0;
      let note = "";
      if (choice === "small") {
        if (!triple && sum >= 4 && sum <= 10) { payout = bet * 2; note = "Kecil menang."; }
        else note = triple ? "Triple membatalkan Kecil." : "Total besar — Kecil kalah.";
      } else if (choice === "big") {
        if (!triple && sum >= 11 && sum <= 17) { payout = bet * 2; note = "Besar menang."; }
        else note = triple ? "Triple membatalkan Besar." : "Total kecil — Besar kalah.";
      } else if (choice === "triple") {
        if (triple) { payout = bet * 25; note = "Triple! Dibayar 24:1."; }
        else note = "Tidak ada triple.";
      }
      return { payout, detail: `Dadu ${dice.join(" + ")} = ${sum}. ${note}`, data: { dice, sum } };
    }
    case "roulette": {
      const n = randInt(0, 36);
      const { payout, note } = rouletteBetPayout(choice, bet, n);
      const color = n === 0 ? "green" : ROULETTE_REDS.has(n) ? "red" : "black";
      const colorName = n === 0 ? "hijau" : ROULETTE_REDS.has(n) ? "merah" : "hitam";
      return { payout, detail: `Roda: ${n} ${colorName}. ${note}`, data: { number: n, color } };
    }
    case "baccarat": {
      const deck = newDeck();
      const val = (h: Card[]) => h.reduce((t, c) => t + (c.r >= 10 ? 0 : c.r === 14 ? 1 : c.r), 0) % 10;
      const player = [deck.pop()!, deck.pop()!];
      const banker = [deck.pop()!, deck.pop()!];
      const pNat = val(player) >= 8 || val(banker) >= 8;
      if (!pNat) {
        let pThird: Card | null = null;
        if (val(player) <= 5) {
          pThird = deck.pop()!;
          player.push(pThird);
        }
        const bv = val(banker);
        if (pThird === null) {
          if (bv <= 5) banker.push(deck.pop()!);
        } else {
          const t = pThird.r >= 10 ? 0 : pThird.r === 14 ? 1 : pThird.r;
          const draw =
            bv <= 2 ||
            (bv === 3 && t !== 8) ||
            (bv === 4 && t >= 2 && t <= 7) ||
            (bv === 5 && t >= 4 && t <= 7) ||
            (bv === 6 && (t === 6 || t === 7));
          if (draw) banker.push(deck.pop()!);
        }
      }
      const pv = val(player);
      const bv = val(banker);
      const winner = pv > bv ? "player" : bv > pv ? "banker" : "tie";
      let payout = 0;
      if (choice === winner) {
        payout = winner === "tie" ? bet * 9 : winner === "banker" ? roundPayout(bet * 1.95) : bet * 2;
      } else if (winner === "tie" && choice !== "tie") payout = bet; // push on tie
      return {
        payout,
        detail: `Pemain ${player.map(cardLabel).join(" ")} = ${pv} · Bandar ${banker.map(cardLabel).join(" ")} = ${bv}. ${winner === "tie" ? "Hasil seri." : winner === "banker" ? "Bandar menang." : "Pemain menang."}`,
        data: { player: player.map(cardLabel), banker: banker.map(cardLabel), pv, bv, winner },
      };
    }
    case "slots": {
      // Reel symbols travel as plain text keys; the client draws each one
      // as an SVG/text glyph so nothing depends on emoji fonts.
      const symbols = ["cherry", "lemon", "bell", "grape", "star", "seven"];
      const symbolNames: Record<string, string> = {
        cherry: "ceri", lemon: "lemon", bell: "lonceng", grape: "anggur", star: "bintang", seven: "7",
      };
      // Weights tuned so the exact RTP of the displayed paytable is 94,0%
      // (enumerated over all reel outcomes; the old weights paid 101,5%).
      const weights = [26, 28, 20, 14, 7, 5];
      const spin = () => {
        const total = weights.reduce((a, b) => a + b, 0);
        let roll = randInt(1, total);
        for (let i = 0; i < weights.length; i++) {
          roll -= weights[i]!;
          if (roll <= 0) return symbols[i]!;
        }
        return symbols[0]!;
      };
      const reels = [spin(), spin(), spin()];
      const pay3: Record<string, number> = { cherry: 5, lemon: 8, bell: 15, grape: 25, star: 60, seven: 200 };
      let payout = 0;
      let note = "Tidak ada garis yang membayar.";
      if (reels[0] === reels[1] && reels[1] === reels[2]) {
        payout = bet * pay3[reels[0]!]!;
        note = `Tiga ${symbolNames[reels[0]!]} — dibayar ${pay3[reels[0]!]}× taruhan (total kembali).`;
      } else if (reels.filter((r) => r === "cherry").length === 2) {
        payout = bet * 2;
        note = "Dua ceri — dibayar 1:1.";
      } else if (reels[0] === "cherry") {
        payout = bet;
        note = "Ceri di reel 1 — taruhan kembali.";
      }
      return { payout, detail: `${reels.map((r) => symbolNames[r] ?? r).join(" | ")} — ${note}`, data: { reels } };
    }
    case "craps": {
      const rolls: number[] = [];
      // The individual die faces are rolled and returned to the client —
      // the client displays exactly these dice and never reconstructs
      // faces from a sum.
      const diceFaces: [number, number][] = [];
      const roll = () => {
        const d1 = randInt(1, 6);
        const d2 = randInt(1, 6);
        const s = d1 + d2;
        rolls.push(s);
        diceFaces.push([d1, d2]);
        return s;
      };
      if (choice === "field") {
        // Field: a single roll. 3, 4, 9, 10, 11 pay 1:1; 2 pays 2:1 and
        // 12 pays 3:1; 5, 6, 7, 8 lose. House edge 2.78%.
        const s = roll();
        const payout = s === 12 ? bet * 4 : s === 2 ? bet * 3 : [3, 4, 9, 10, 11].includes(s) ? bet * 2 : 0;
        return {
          payout,
          detail: `Lemparan Field: ${s}. ${s === 12 ? "Dibayar 3:1." : s === 2 ? "Dibayar 2:1." : payout > 0 ? "Dibayar 1:1." : "Field kalah di 5, 6, 7, dan 8."}`,
          data: { rolls, diceFaces, point: 0 },
        };
      }
      if (choice === "odds") {
        // Pass + Odds: the stake splits ¼ Pass Line / ¾ Odds behind the
        // line. The Odds portion is only at risk once a point exists and
        // pays TRUE odds (2:1 on 4/10, 3:2 on 5/9, 6:5 on 6/8) — a 0%
        // house edge on that portion, exactly as the felt advertises.
        const passStake = Math.max(1, Math.floor(bet / 4));
        const oddsStake = bet - passStake;
        const comeOut = roll();
        if (comeOut === 7 || comeOut === 11) {
          return {
            payout: bet + passStake,
            detail: `Lemparan: ${rolls.join(", ")}. Come-out ${comeOut} — Pass menang sebelum point terbentuk, jadi bagian Odds (${oddsStake} chip) tidak pernah terpasang dan kembali utuh. Pass ${passStake} chip dibayar 1:1.`,
            data: { rolls, diceFaces, point: 0, passStake, oddsStake, oddsRatio: "" },
          };
        }
        if (comeOut === 2 || comeOut === 3 || comeOut === 12) {
          return {
            payout: oddsStake,
            detail: `Lemparan: ${rolls.join(", ")}. Come-out ${comeOut} adalah craps — Pass ${passStake} chip kalah, bagian Odds (${oddsStake} chip) kembali karena belum ada point.`,
            data: { rolls, diceFaces, point: 0, passStake, oddsStake, oddsRatio: "" },
          };
        }
        const pt = comeOut;
        const ratio: Record<number, [number, number]> = { 4: [2, 1], 10: [2, 1], 5: [3, 2], 9: [3, 2], 6: [6, 5], 8: [6, 5] };
        const [num, den] = ratio[pt]!;
        let made = false;
        for (let i = 0; i < 50; i++) {
          const r = roll();
          if (r === pt) { made = true; break; }
          if (r === 7) { made = false; break; }
        }
        const oddsProfit = roundPayout((oddsStake * num) / den);
        return {
          payout: made ? bet + passStake + oddsProfit : 0,
          detail: `Lemparan: ${rolls.join(", ")} (point ${pt}). ${made ? `Point tercapai — Pass ${passStake} chip dibayar 1:1 dan Odds ${oddsStake} chip dibayar peluang sejati ${num}:${den} (+${oddsProfit} chip, tepi rumah 0%).` : `Seven out — Pass ${passStake} chip dan Odds ${oddsStake} chip sama-sama kalah.`}`,
          data: { rolls, diceFaces, point: pt, passStake, oddsStake, oddsRatio: `${num}:${den}` },
        };
      }
      // Pass / Come resolve with the shooter; Don't Pass / Don't Come
      // against (a Come bet is a fresh pass-line bet taken after a point
      // exists — resolved here as its own come-out sequence).
      const against = choice === "dontpass" || choice === "dontcome";
      const comeOut = roll();
      let point = 0;
      let shooterWins: boolean;
      if (comeOut === 7 || comeOut === 11) shooterWins = true;
      else if (comeOut === 2 || comeOut === 3 || comeOut === 12) shooterWins = false;
      else {
        point = comeOut;
        shooterWins = false;
        for (let i = 0; i < 50; i++) {
          const r = roll();
          if (r === point) { shooterWins = true; break; }
          if (r === 7) { shooterWins = false; break; }
        }
      }
      const passWins = shooterWins;
      const win = against ? !passWins && comeOut !== 12 : passWins;
      // Don't bets push on come-out 12 (bar 12).
      const push = against && comeOut === 12 && !passWins;
      const payout = push ? bet : win ? bet * 2 : 0;
      return {
        payout,
        detail: `Lemparan: ${rolls.join(", ")}${point ? ` (point ${point})` : ""}. ${push ? "Bar 12 — push, taruhan kembali." : passWins ? "Penembak berhasil." : "Seven out / craps — penembak kalah."}`,
        data: { rolls, diceFaces, point },
      };
    }
    case "keno": {
      const chosen = [...new Set(picks)].filter((n) => n >= 1 && n <= 80).slice(0, 10);
      const drawn = shuffle(Array.from({ length: 80 }, (_, i) => i + 1)).slice(0, 20);
      const hits = chosen.filter((n) => drawn.includes(n)).length;
      // Paytable (total return multiplier on the stake). Exact
      // hypergeometric RTP per spot count is 72,2–75,0% (edge 25–28%)
      // for every choice 1–10 — verified by enumeration.
      const table: Record<number, Record<number, number>> = {
        1: { 1: 3 },
        2: { 2: 12 },
        3: { 2: 2, 3: 32 },
        4: { 2: 1, 3: 9, 4: 40 },
        5: { 3: 5, 4: 20, 5: 120 },
        6: { 3: 2, 4: 8, 5: 60, 6: 400 },
        7: { 4: 6, 5: 32, 6: 150, 7: 1000 },
        8: { 4: 3, 5: 15, 6: 60, 7: 400, 8: 2000 },
        9: { 4: 1, 5: 7, 6: 40, 7: 200, 8: 1000, 9: 4000 },
        10: { 5: 4, 6: 24, 7: 100, 8: 500, 9: 2000, 10: 8000 },
      };
      const mult = table[chosen.length]?.[hits] ?? 0;
      return {
        payout: Math.floor(bet * mult),
        detail: `Kamu memilih ${chosen.length} spot, kena ${hits}. ${mult > 0 ? `Dibayar ${mult}× taruhanmu.` : "Tidak ada tangkapan yang membayar."}`,
        data: { drawn, hits, chosen },
      };
    }
    default:
      throw new Error(`Permainan sekali lempar tidak dikenal: ${game}`);
  }
}

// ---------------- stateful hands ----------------
export interface HandState {
  phase: string;
  player: Card[];
  dealer: Card[];
  deck: Card[];
  extra: Record<string, unknown>;
}
export interface HandStep {
  state: HandState | null; // null when finished
  done: boolean;
  payout: number; // total returned when done
  extraCost: number; // additional chips the player must pay for this step
  detail: string;
}

function ser(cards: Card[]): string {
  return cards.map(cardLabel).join(" ");
}

export function startHand(game: string, _bet: number): HandStep {
  const deck = newDeck();
  if (game === "blackjack") {
    const player = [deck.pop()!, deck.pop()!];
    const dealer = [deck.pop()!, deck.pop()!];
    const state: HandState = { phase: "play", player, dealer, deck, extra: {} };
    if (bjValue(player) === 21) {
      const dv = bjValue(dealer);
      const finalState: HandState = { phase: "done", player, dealer, deck, extra: {} };
      if (dv === 21) return { state: finalState, done: true, payout: _bet, extraCost: 0, detail: `Blackjack dua arah — push. Kamu ${ser(player)}, bandar ${ser(dealer)}.` };
      return { state: finalState, done: true, payout: roundPayout(_bet * 2.5), extraCost: 0, detail: `Blackjack! Kartumu ${ser(player)} dibayar 3:2.` };
    }
    if (bjValue(dealer) === 21) {
      // Dealer peeks: a dealer blackjack ends the hand at once — the
      // player loses only the original bet, never a double into it.
      const finalState: HandState = { phase: "done", player, dealer, deck, extra: {} };
      return { state: finalState, done: true, payout: 0, extraCost: 0, detail: `Bandar blackjack (${ser(dealer)}) — tangan berakhir, taruhan awal hilang. Kartumu ${ser(player)}.` };
    }
    return { state, done: false, payout: 0, extraCost: 0, detail: `Kartumu ${ser(player)} (${bjValue(player)}) vs bandar ${cardLabel(dealer[0]!)} + kartu tertutup. Tambah kartu atau berhenti?` };
  }
  if (game === "videopoker") {
    const player = [deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!];
    const state: HandState = { phase: "draw", player, dealer: [], deck, extra: {} };
    return { state, done: false, payout: 0, extraCost: 0, detail: `Dibagikan: ${ser(player)}. Pilih kartu untuk ditahan, lalu tarik.` };
  }
  if (game === "threecard") {
    const player = [deck.pop()!, deck.pop()!, deck.pop()!];
    const dealer = [deck.pop()!, deck.pop()!, deck.pop()!];
    const state: HandState = { phase: "decide", player, dealer, deck, extra: {} };
    return { state, done: false, payout: 0, extraCost: 0, detail: `Tanganmu: ${ser(player)}. Main (samai antemu) atau lipat?` };
  }
  if (game === "caribbean") {
    const player = [deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!];
    const dealer = [deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!];
    const state: HandState = { phase: "decide", player, dealer, deck, extra: {} };
    return { state, done: false, payout: 0, extraCost: 0, detail: `Tanganmu: ${ser(player)}. Bandar menunjukkan ${cardLabel(dealer[0]!)}. Naikkan (2× ante) atau lipat?` };
  }
  if (game === "paigow") {
    const player = [deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!];
    const dealer = [deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!];
    const state: HandState = { phase: "set", player, dealer, deck, extra: {} };
    return { state, done: false, payout: 0, extraCost: 0, detail: `Tujuh kartumu: ${ser(player)}. Bandar menyusun kedua tangan dengan cara rumah — ketuk Settle untuk membandingkan.` };
  }
  throw new Error(`Unknown hand game ${game}`);
}

// Split 7 cards into a 5-card high hand and 2-card low hand (house way, simple):
// keep the strongest 5 as high unless a pair can split off for low.
export function paiGowSet(cards: Card[]): { high: Card[]; low: Card[] } {
  const sorted = [...cards].sort((a, b) => b.r - a.r);
  const counts = new Map<number, number>();
  for (const c of sorted) counts.set(c.r, (counts.get(c.r) ?? 0) + 1);
  const pairRank = [...counts.entries()].filter(([, n]) => n >= 2).map(([r]) => r).sort((a, b) => b - a)[0];
  if (pairRank !== undefined && counts.get(pairRank) === 2) {
    const low = sorted.filter((c) => c.r === pairRank);
    const high = sorted.filter((c) => c.r !== pairRank);
    // Only split the pair to low if the remaining 5 still hold a pair or better.
    if (eval5(high)[0]! >= 1) return { high, low };
  }
  return { high: sorted.slice(0, 5), low: sorted.slice(5) };
}

export function actHand(game: string, state: HandState, action: string, holds: number[], bet: number): HandStep {
  if (game === "blackjack") {
    const { player, dealer, deck } = state;
    if (action === "hit") {
      player.push(deck.pop()!);
      const v = bjValue(player);
      if (v > 21) return { state: { ...state, player, deck, phase: "done" }, done: true, payout: 0, extraCost: 0, detail: `Kartumu ${ser(player)} = ${v} — bust. Bandar ${ser(dealer)}.` };
      if (v === 21) return finishBlackjack(state, bet);
      return { state: { ...state, player, deck }, done: false, payout: 0, extraCost: 0, detail: `Kartumu ${ser(player)} (${v}) vs bandar ${cardLabel(dealer[0]!)}. Tambah kartu atau berhenti?` };
    }
    if (action === "stand") return finishBlackjack(state, bet);
    if (action === "double") {
      if (player.length !== 2) throw new Error("Gandakan hanya boleh pada dua kartu pertama.");
      player.push(deck.pop()!);
      const v = bjValue(player);
      if (v > 21) return { state: { ...state, player, phase: "done" }, done: true, payout: 0, extraCost: bet, detail: `Gandakan: ${ser(player)} = ${v} — bust, kedua taruhan hilang.` };
      const fin = finishBlackjack({ ...state, player }, bet * 2);
      return { ...fin, extraCost: bet, detail: `Gandakan. ${fin.detail}` };
    }
    throw new Error("Aksi blackjack tidak dikenal.");
  }
  if (game === "videopoker") {
    if (action !== "draw") throw new Error("Aksi video poker tidak dikenal.");
    const next = state.player.map((c, i) => (holds.includes(i) ? c : state.deck.pop()!));
    const score = eval5(next);
    const cat = score[0]!;
    const jacksPlus = cat === 1 && score[1]! >= 11;
    const mult = cat === 8 && score[1] === 14 ? 800 : cat === 8 ? 50 : cat === 7 ? 25 : cat === 6 ? 9 : cat === 5 ? 6 : cat === 4 ? 4 : cat === 3 ? 3 : cat === 2 ? 2 : jacksPlus ? 1 : 0;
    const names = ["kartu tinggi", "satu pasang", "dua pasang", "tiga sejenis", "straight", "flush", "full house", "empat sejenis", "straight flush"];
    return {
      state: { phase: "done", player: next, dealer: [], deck: state.deck, extra: {} },
      done: true,
      // Paytable numbers are TOTAL return (9/6 Jacks or Better, royal
      // 800×): payout is bet × mult, stake included — never +bet again.
      payout: bet * mult,
      extraCost: 0,
      detail: `Tangan akhir: ${ser(next)} — ${mult > 0 ? `${names[cat]}${cat === 1 ? " (Jacks atau lebih baik)" : ""}, dibayar ${mult}× taruhan (total kembali).` : "tidak ada apa-apa. Tangan ini kalah."}`,
    };
  }
  if (game === "threecard") {
    const { player, dealer } = state;
    const fin: HandState = { ...state, phase: "done" };
    if (action === "fold") return { state: fin, done: true, payout: 0, extraCost: 0, detail: `Kamu lipat ${ser(player)}. Ante hilang.` };
    if (action !== "play") throw new Error("Aksi three card tidak dikenal.");
    const pScore = eval3(player);
    const dScore = eval3(dealer);
    // Standard ante bonus (paid on a Play hand whatever the dealer does,
    // including not qualifying): straight flush 5:1, trips 4:1, straight 1:1.
    const bonus = pScore[0]! === 5 ? bet * 5 : pScore[0]! === 4 ? bet * 4 : pScore[0]! === 3 ? bet : 0;
    const dealerQualifies = dScore[0]! > 0 || dScore[1]! >= 12;
    if (!dealerQualifies) {
      return { state: fin, done: true, payout: bet * 3 + bonus, extraCost: bet, detail: `Bandar ${ser(dealer)} tidak lolos kualifikasi (butuh Q-high) — ante dibayar 1:1, taruhan main dikembalikan${bonus ? ", bonus ante tetap dibayar" : ""}.` };
    }
    const cmp = cmpScore(pScore, dScore);
    if (cmp > 0) return { state: fin, done: true, payout: bet * 4 + bonus, extraCost: bet, detail: `Kartumu ${ser(player)} mengalahkan bandar ${ser(dealer)} — ante dan taruhan main sama-sama dibayar 1:1${bonus ? `, plus bonus ante` : ""}.` };
    if (cmp === 0) return { state: fin, done: true, payout: bet * 2 + bonus, extraCost: bet, detail: `Push dengan bandar ${ser(dealer)} — kedua taruhan dikembalikan${bonus ? ", bonus ante tetap dibayar" : ""}.` };
    return { state: fin, done: true, payout: bonus, extraCost: bet, detail: `Bandar ${ser(dealer)} mengalahkan kartumu ${ser(player)}.${bonus ? " Bonus antemu tetap dibayar." : ""}` };
  }
  if (game === "caribbean") {
    const { player, dealer } = state;
    const fin: HandState = { ...state, phase: "done" };
    if (action === "fold") return { state: fin, done: true, payout: 0, extraCost: 0, detail: `Kamu lipat ${ser(player)}. Ante hilang.` };
    if (action !== "raise") throw new Error("Aksi caribbean tidak dikenal.");
    const pScore = eval5(player);
    const dScore = eval5(dealer);
    const qualifies = dScore[0]! > 0 || (dScore[1]! >= 14 && dScore[2]! >= 13);
    if (!qualifies) return { state: fin, done: true, payout: bet * 3, extraCost: bet * 2, detail: `Bandar ${ser(dealer)} tidak lolos kualifikasi (butuh A-K) — ante dibayar 1:1, raise dikembalikan.` };
    const cmp = cmpScore(pScore, dScore);
    if (cmp > 0) {
      const ratio = pScore[0]! === 8 ? (pScore[1] === 14 ? 100 : 50) : pScore[0]! === 7 ? 20 : pScore[0]! === 6 ? 7 : pScore[0]! === 5 ? 5 : pScore[0]! === 4 ? 4 : pScore[0]! === 3 ? 3 : pScore[0]! === 2 ? 2 : 1;
      return { state: fin, done: true, payout: bet * 2 + bet * 2 * ratio + bet * 2, extraCost: bet * 2, detail: `Kartumu ${ser(player)} mengalahkan bandar ${ser(dealer)} — ante 1:1, raise dibayar ${ratio}:1.` };
    }
    if (cmp === 0) return { state: fin, done: true, payout: bet * 3, extraCost: bet * 2, detail: `Push dengan bandar ${ser(dealer)} — ante dan raise dikembalikan.` };
    return { state: fin, done: true, payout: 0, extraCost: bet * 2, detail: `Bandar ${ser(dealer)} mengalahkan kartumu ${ser(player)}.` };
  }
  if (game === "paigow") {
    if (action !== "settle") throw new Error("Aksi pai gow tidak dikenal.");
    const p = paiGowSet(state.player);
    const d = paiGowSet(state.dealer);
    const highCmp = cmpScore(eval5(p.high), eval5(d.high));
    const lowCmp = cmpScore(eval2(p.low), eval2(d.low));
    const detail = `Kamu: tinggi ${ser(p.high)} / rendah ${ser(p.low)}. Rumah: tinggi ${ser(d.high)} / rendah ${ser(d.low)}.`;
    const fin: HandState = { ...state, phase: "done" };
    if (highCmp > 0 && lowCmp > 0) return { state: fin, done: true, payout: bet + roundPayout(bet * 0.95), extraCost: 0, detail: `${detail} Kamu memenangkan kedua tangan — dibayar dengan komisi 5%.` };
    if (highCmp < 0 && lowCmp < 0) return { state: fin, done: true, payout: 0, extraCost: 0, detail: `${detail} Rumah memenangkan kedua tangan.` };
    return { state: fin, done: true, payout: bet, extraCost: 0, detail: `${detail} Split — push, taruhan dikembalikan.` };
  }
  throw new Error(`Unknown hand game ${game}`);
}

function finishBlackjack(state: HandState, totalBet: number): HandStep {
  const { player, dealer, deck } = state;
  while (bjValue(dealer) < 17) dealer.push(deck.pop()!);
  const pv = bjValue(player);
  const dv = bjValue(dealer);
  const fin: HandState = { phase: "done", player, dealer, deck, extra: state.extra };
  if (dv > 21) return { state: fin, done: true, payout: totalBet * 2, extraCost: 0, detail: `Bandar ${ser(dealer)} = ${dv} — bust. Kartumu ${pv} menang.` };
  if (pv > dv) return { state: fin, done: true, payout: totalBet * 2, extraCost: 0, detail: `Kartumu ${ser(player)} (${pv}) mengalahkan bandar ${ser(dealer)} (${dv}).` };
  if (pv === dv) return { state: fin, done: true, payout: totalBet, extraCost: 0, detail: `Push di ${pv}. Bandar ${ser(dealer)}.` };
  return { state: fin, done: true, payout: 0, extraCost: 0, detail: `Bandar ${ser(dealer)} (${dv}) mengalahkan kartumu ${pv}.` };
}

// 3-card poker hand: categories 5 straight flush, 4 trips, 3 straight, 2 flush, 1 pair, 0 high.
export function eval3(hand: Card[]): number[] {
  const ranks = hand.map((c) => c.r).sort((a, b) => b - a);
  const flush = hand.every((c) => c.s === hand[0]!.s);
  const uniq = [...new Set(ranks)];
  let straightHigh = 0;
  if (uniq.length === 3) {
    if (uniq[0]! - uniq[2]! === 2) straightHigh = uniq[0]!;
    else if (uniq[0] === 14 && uniq[1] === 3) straightHigh = 3;
  }
  if (straightHigh && flush) return [5, straightHigh];
  if (uniq.length === 1) return [4, ranks[0]!];
  if (straightHigh) return [3, straightHigh];
  if (flush) return [2, ...ranks];
  if (uniq.length === 2) {
    const pair = ranks.find((r, i) => ranks.indexOf(r) !== i)!;
    const kicker = ranks.find((r) => r !== pair)!;
    return [1, pair, kicker];
  }
  return [0, ...ranks];
}

export function eval2(hand: Card[]): number[] {
  if (hand[0]!.r === hand[1]!.r) return [1, hand[0]!.r];
  const ranks = hand.map((c) => c.r).sort((a, b) => b - a);
  return [0, ...ranks];
}

// ---------------- PvP dominoes ----------------
export type Tile = [number, number];
export function dominoSet(): Tile[] {
  const tiles: Tile[] = [];
  for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++) tiles.push([a, b]);
  return tiles;
}
export function tilePips(t: Tile): number {
  return t[0] + t[1];
}
// The three ways to split 4 tiles into two pairs.
export function qiuPairings(hand: Tile[]): [Tile[], Tile[]][] {
  return [
    [[hand[0]!, hand[1]!], [hand[2]!, hand[3]!]],
    [[hand[0]!, hand[2]!], [hand[1]!, hand[3]!]],
    [[hand[0]!, hand[3]!], [hand[1]!, hand[2]!]],
  ];
}
export function pairValue(pair: Tile[]): number {
  return (tilePips(pair[0]!) + tilePips(pair[1]!)) % 10;
}

// QiuQiu hand evaluation with the Kasino Nusantara house special hands.
// HOUSE RULE (operator definition, kept pending the owner's decision — the
// folk Pagat definition of Enam Dewa is the four tiles containing a 6; the
// two definitions are never mixed at one table):
//   tier 50 Enam Dewa  — four doubles (balak)
//   tier 40 Murni Besar — total pips >= 39
//   tier 30 Murni Kecil — total pips <= 9
//   tier 20 Tiga Balak — exactly three doubles (beats 9-9, not a jackpot hand)
//   tier 0  ordinary    — best two pairs mod-10, 9-9 on top
export interface QiuEval {
  tier: number;
  name: string;
  hi: number;
  lo: number;
  tb: number; // tiebreak: total pips for specials, highest tile pips otherwise
  pairing: [Tile[], Tile[]];
  pairingIdx: number;
}
export function qiuEvaluate(hand: Tile[], pairingIdx?: number): QiuEval {
  const total = hand.reduce((t, x) => t + tilePips(x), 0);
  const doubles = hand.filter((t) => t[0] === t[1]).length;
  const splits = qiuPairings(hand);
  const evalSplit = (idx: number) => {
    const [p1, p2] = splits[idx]!;
    const v1 = pairValue(p1);
    const v2 = pairValue(p2);
    return { hi: Math.max(v1, v2), lo: Math.min(v1, v2) };
  };
  let chosen = 0;
  let best = evalSplit(0);
  for (let i = 1; i < 3; i++) {
    const s = evalSplit(i);
    if (s.hi > best.hi || (s.hi === best.hi && s.lo > best.lo)) {
      best = s;
      chosen = i;
    }
  }
  if (pairingIdx !== undefined && splits[pairingIdx]) {
    chosen = pairingIdx;
    best = evalSplit(pairingIdx);
  }
  const tb = Math.max(...hand.map(tilePips));
  const base = { hi: best.hi, lo: best.lo, pairing: splits[chosen]!, pairingIdx: chosen };
  if (doubles === 4) return { ...base, tier: 50, name: "Enam Dewa", tb: total };
  if (total >= 39) return { ...base, tier: 40, name: "Murni Besar", tb: total };
  if (total <= 9) return { ...base, tier: 30, name: "Murni Kecil", tb: total };
  if (doubles === 3) return { ...base, tier: 20, name: "Tiga Balak", tb: total };
  return { ...base, tier: 0, name: best.hi === 9 && best.lo === 9 ? "Qiu Qiu (9-9)" : `Qiu ${best.hi}/${best.lo}`, tb };
}
export function qiuCompare(a: QiuEval, b: QiuEval): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.hi !== b.hi) return a.hi - b.hi;
  if (a.lo !== b.lo) return a.lo - b.lo;
  return a.tb - b.tb;
}

// Gaple pip count. Folk rule: dead (discarded) tiles count against the
// player, and a held [0-0] counts 25 when the player holds no other tile
// containing a blank (Pagat variant, ON at Rakyat tables).
export function gaplePips(hand: Tile[], dead: Tile[], folk: boolean): number {
  const all = [...hand, ...dead];
  let pips = all.reduce((t, x) => t + tilePips(x), 0);
  if (folk) {
    const has00 = all.some((t) => t[0] === 0 && t[1] === 0);
    const otherBlank = all.some((t) => (t[0] === 0 || t[1] === 0) && !(t[0] === 0 && t[1] === 0));
    if (has00 && !otherBlank) pips += 25;
  }
  return pips;
}
export function countDoubles(hand: Tile[]): number {
  return hand.filter((t) => t[0] === t[1]).length;
}

// QiuQiu: best split of 4 tiles into two pairs; each pair scores sum % 10.
// Returns [highPair, lowPair, tiebreakPips].
export function qiuScore(hand: Tile[]): [number, number, number] {
  const splits: [Tile[], Tile[]][] = [
    [[hand[0]!, hand[1]!], [hand[2]!, hand[3]!]],
    [[hand[0]!, hand[2]!], [hand[1]!, hand[3]!]],
    [[hand[0]!, hand[3]!], [hand[1]!, hand[2]!]],
  ];
  let best: [number, number, number] = [0, 0, 0];
  for (const [p1, p2] of splits) {
    const v1 = (tilePips(p1[0]!) + tilePips(p1[1]!)) % 10;
    const v2 = (tilePips(p2[0]!) + tilePips(p2[1]!)) % 10;
    const hi = Math.max(v1, v2);
    const lo = Math.min(v1, v2);
    const tb = Math.max(...hand.map(tilePips));
    if (hi > best[0] || (hi === best[0] && lo > best[1]) || (hi === best[0] && lo === best[1] && tb > best[2])) {
      best = [hi, lo, tb];
    }
  }
  return best;
}
