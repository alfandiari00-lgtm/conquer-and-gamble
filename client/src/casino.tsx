// Kasino Nusantara — the casino floor.
// QiuQiu and Gaple are real PvP tables against other logged-in citizens.
// The other 11 games are Player vs Com, resolved on the server, each showing
// its drafted house edge / RTP. The PvC floor is laid out like a real live
// casino (dealer bar, felt, chip tray, history strip) in the Kasino
// Nusantara colours: felt green, sovereign gold, songkok dealer.
// Chip are fictional; no real money anywhere.

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { Icon, Portrait, type IconName } from "./icons";
import { fmt, hotCold, type World } from "./lib";
import { Section, Row, useToken, type Act } from "./panels";
import { PvpSection } from "./pvp";
import { RacingSection } from "./racing";
import { RouletteStage3D, ROULETTE_SPIN_MS, type RouletteSpinRequest } from "./roulette3d";
import rouletteFeltUrl from "./assets/roulette-felt.webp";

const FIELDS = actionFields<typeof Actions>();

// ---- reveal-animation plumbing ----
// Every PvC outcome is settled on the server first; these helpers only
// animate the reveal of that settled result. Reduced motion collapses the
// whole sequence to an instant commit (CSS fades handle the rest).
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const fn = () => setReduced(mq.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);
  return reduced;
}

// Counts a displayed number toward its target with a strong ease-out curve.
function useAnimatedNumber(target: number, durationMs: number, reduced: boolean, startFrom?: number): number {
  const [display, setDisplay] = useState<number>(startFrom ?? target);
  const currentRef = useRef<number>(startFrom ?? target);
  useEffect(() => {
    const from = currentRef.current;
    if (reduced || from === target || durationMs <= 0) {
      currentRef.current = target;
      setDisplay(target);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    // Read performance.now() directly — never mix it with the rAF callback
    // timestamp; the two clocks can disagree and the count would diverge.
    const stepFn = () => {
      const p = Math.min(1, Math.max(0, (performance.now() - t0) / durationMs));
      const eased = 1 - Math.pow(1 - p, 3);
      const v = Math.round(from + (target - from) * eased);
      currentRef.current = v;
      setDisplay(v);
      if (p < 1) raf = requestAnimationFrame(stepFn);
    };
    raf = requestAnimationFrame(stepFn);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs, reduced]);
  return display;
}

// The win/lose amount in the callout, counting up from zero on mount.
function CountUpNum({ value }: { value: number }) {
  const reduced = useReducedMotion();
  const v = useAnimatedNumber(Math.abs(value), 650, reduced, 0);
  return <>{fmt(v)}</>;
}

// A small stack of chip that flies between the tray, the betting spot and
// the dealer. Purely presentational — it mirrors the settled money movement.
function ChipStackFx({ fx }: { fx: { dir: "spot" | "player" | "dealer"; k: number } | null }) {
  if (!fx) return null;
  const cls = fx.dir === "spot" ? "anim-chip-spot" : fx.dir === "player" ? "anim-chip-player" : "anim-chip-dealer";
  return (
    <div key={fx.k} className={`chipfx ${cls}`} aria-hidden="true">
      {[250, 100, 25].map((d, i) => (
        <span key={d} className="chipbtn" style={{ background: CHIP_COLORS[d], width: 34, height: 34, minHeight: 34, fontSize: 10, position: "absolute", left: i * 8, top: -i * 5 }}>{d}</span>
      ))}
    </div>
  );
}

interface HandView {
  game: string;
  phase: string;
  playerCards: string[];
  dealerCards: string[];
}

type OneShotKey = "koprok" | "roulette" | "baccarat" | "slots" | "craps" | "keno";
type HandKey = "blackjack" | "videopoker" | "threecard" | "caribbean" | "paigow";
type PvcKey = OneShotKey | HandKey;

interface GameMeta {
  key: PvcKey;
  name: string;
  meja: string;
  edge: string;
  min: number;
  max: number;
  cat: "kartu" | "roda" | "angka";
  icon: IconName;
  blurb: string;
}

export const GAMES: GameMeta[] = [
  { key: "blackjack", name: "Blackjack", meja: "Meja BJ-01", edge: "Tepi rumah ~0,42% · satu dek, tanpa split · Blackjack 3:2", min: 5, max: 2000, cat: "kartu", icon: "card", blurb: "Tujuh spot, satu bandar. Kalahkan tangannya tanpa melewati 21." },
  { key: "baccarat", name: "Baccarat", meja: "Meja BAC-02", edge: "Bandar 1,06% · Pemain 1,24% · Seri 14,36%", min: 5, max: 2000, cat: "kartu", icon: "card", blurb: "Bandar atau Pemain — yang paling dekat ke sembilan mengambil pot." },
  { key: "roulette", name: "Roulette Eropa", meja: "Meja ROU-03", edge: "Tepi rumah 2,70% · RTP 97,30% · satu nol", min: 5, max: 2000, cat: "roda", icon: "wheel", blurb: "Studio 3D langsung dengan Menara Hasil — grid penuh 0–36, sektor racetrack, angka panas dan dingin." },
  { key: "koprok", name: "Koprok / Dadu", meja: "Meja KOP-04", edge: "Tepi rumah 2,78% di Kecil/Besar · Triple 30,56%", min: 5, max: 2000, cat: "roda", icon: "dice", blurb: "Tiga dadu di bawah mangkuk. Kecil, Besar, atau tebak triple-nya." },
  { key: "craps", name: "Craps", meja: "Meja CRA-05", edge: "Pass/Come 1,41% · Don't Pass/Come 1,36% · Field 2,78% · Odds 0%", min: 5, max: 2000, cat: "roda", icon: "dice", blurb: "Ikuti point penembak, bertaruh melawan lemparan, atau ambil Field untuk satu lemparan." },
  { key: "videopoker", name: "Video Poker 9/6", meja: "Mesin VP-06", edge: "Tepi rumah 0,46% permainan optimal · Royal 800×", min: 5, max: 500, cat: "kartu", icon: "card", blurb: "Tahan yang membayar, tarik sisanya. Tabel bayar penuh tertulis di kaca mesin." },
  { key: "threecard", name: "Three Card Poker", meja: "Meja TCP-07", edge: "Ante/Main 3,37% per ante · bonus ante hingga 5:1", min: 5, max: 1000, cat: "kartu", icon: "card", blurb: "Tiga kartu, satu keputusan: main atau lipat melawan bandar." },
  { key: "caribbean", name: "Caribbean Stud", meja: "Meja CAR-08", edge: "Tepi rumah 5,22%", min: 5, max: 1000, cat: "kartu", icon: "card", blurb: "Stud lima kartu melawan bandar, yang butuh Ace-King untuk lolos kualifikasi." },
  { key: "paigow", name: "Pai Gow Poker", meja: "Meja PAI-09", edge: "Tepi rumah ~1,6% · komisi 5% dari kemenangan", min: 5, max: 1000, cat: "kartu", icon: "card", blurb: "Tujuh kartu dibagi menjadi tangan lima kartu dan tangan dua kartu." },
  { key: "slots", name: "Slots Senayan", meja: "Mesin SLO-10", edge: "RTP 94,0% · tepi rumah 6,0%", min: 5, max: 500, cat: "angka", icon: "coin", blurb: "Tiga reel, satu tuas. Tiga angka 7 dibayar 200× taruhan." },
  { key: "keno", name: "Keno Nusantara", meja: "Papan KEN-11", edge: "Tepi rumah 25–28% — mesin uangnya rumah", min: 5, max: 500, cat: "angka", icon: "ballot", blurb: "Pilih sampai 10 angka di papan 80. Dua puluh angka ditarik tiap ronde." },
];

const ONE_SHOT_CHOICES: Record<OneShotKey, { value: string; label: string }[]> = {
  koprok: [
    { value: "small", label: "Kecil (4–10)" }, { value: "big", label: "Besar (11–17)" }, { value: "triple", label: "Triple apa pun · 24:1" }],
  roulette: [
    { value: "red", label: "Merah" }, { value: "black", label: "Hitam" }, { value: "even", label: "Genap" },
    { value: "odd", label: "Ganjil" }, { value: "low", label: "1–18" }, { value: "high", label: "19–36" }],
  baccarat: [
    { value: "banker", label: "Bandar" }, { value: "player", label: "Pemain" }, { value: "tie", label: "Seri · 8:1" }],
  slots: [{ value: "spin", label: "Putar" }],
  craps: [
    { value: "pass", label: "Pass Line · 1,41%" }, { value: "dontpass", label: "Don't Pass · 1,36%" },
    { value: "come", label: "Come · 1,41%" }, { value: "dontcome", label: "Don't Come · 1,36%" },
    { value: "field", label: "Field · 1 lemparan · 2,78%" },
    { value: "odds", label: "Pass + Odds · Odds 0%" },
  ],
  keno: [{ value: "draw", label: "Tarik" }],
};

const HAND_ACTIONS: Record<HandKey, { key: string; label: string }[]> = {
  blackjack: [{ key: "hit", label: "Tambah kartu" }, { key: "stand", label: "Berhenti" }, { key: "double", label: "Gandakan" }],
  videopoker: [{ key: "draw", label: "Tarik kartu" }],
  threecard: [{ key: "play", label: "Main (samai ante)" }, { key: "fold", label: "Lipat" }],
  caribbean: [{ key: "raise", label: "Naikkan (2× ante)" }, { key: "fold", label: "Lipat" }],
  paigow: [{ key: "settle", label: "Settle — bandingkan (cara rumah)" }],
};

// Server hand phases, always shown in Indonesian — never the raw key.
export const PHASE_LABELS: Record<string, string> = {
  play: "giliranmu memutuskan (tambah kartu, berhenti, atau gandakan)",
  draw: "pilih kartu yang ditahan, lalu tarik sisanya",
  decide: "giliranmu memutuskan (main atau lipat)",
  set: "tekan settle — split cara rumah",
  done: "tangan selesai",
};
export function phaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? "menunggu keputusanmu";
}

const CHIP_DENOMS = [5, 10, 25, 50, 100, 250];
const CHIP_COLORS: Record<number, string> = {
  5: "#b3402e", 10: "#31517d", 25: "#1d7040", 50: "#2b2b2b", 100: "#7a5fd0", 250: "#a37f14",
};

interface HistEntry {
  id: number;
  text: string;
  net: number | null;
  tone: "win" | "lose" | "push" | "info";
  num?: number; // roulette number, for the stats panel
  side?: string; // baccarat winner, for the bead road
}

const REDS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const WHEEL_ORDER = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
const SECTORS: { key: string; name: string; nums: number[] }[] = [
  { key: "voisins", name: "Voisins du Zéro", nums: [22, 18, 29, 7, 28, 12, 35, 3, 26, 0, 32, 15, 19, 4, 21, 2, 25] },
  { key: "tiers", name: "Tiers du Cylindre", nums: [27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33] },
  { key: "orphelins", name: "Orphelins", nums: [1, 20, 14, 31, 9, 17, 34, 6] },
  { key: "zero", name: "Jeu Zéro", nums: [12, 35, 3, 26, 0, 32, 15] },
];
function sectorOf(n: number): string {
  if ([12, 35, 3, 26, 0, 32, 15].includes(n) && n !== 0) return "Jeu Zéro / Voisins";
  return SECTORS.find((s) => s.nums.includes(n))?.name ?? "—";
}

// ---------------- small drawn pieces ----------------

// Each table has its own named house dealer (the Com side is always the
// house — labelled as such, never dressed up as another player).
const DEALERS: Record<string, { name: string; variant: number }> = {
  blackjack: { name: "Bandar Raka", variant: 1 },
  baccarat: { name: "Bandar Sinta", variant: 2 },
  roulette: { name: "Bandar Prasetyo", variant: 3 },
  koprok: { name: "Bandar Dedi", variant: 4 },
  craps: { name: "Bandar Yoga", variant: 0 },
  videopoker: { name: "Bandar Sinta", variant: 2 },
  threecard: { name: "Bandar Raka", variant: 1 },
  caribbean: { name: "Bandar Maya", variant: 2 },
  paigow: { name: "Bandar Liang", variant: 3 },
  slots: { name: "Bandar Dedi", variant: 4 },
  keno: { name: "Bandar Prasetyo", variant: 3 },
};

// A drawn card shoe, side profile: the tall back plate on the left, the
// sloped deck the cards slide down, the stack of patterned card backs
// fanned at the mouth, and the front lip that stops the deck. It reads as
// a shoe at a glance; on narrow tables it is dropped entirely (hidden
// below sm) instead of shrinking into placeholder boxes.
export function ShoeGraphic() {
  return (
    <svg width="96" height="50" viewBox="0 0 96 50" role="img" aria-label="Shoe kartu berisi setumpuk kartu berpola" className="hidden sm:block">
      <defs>
        <pattern id="shoe-lattice" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="7" height="7" fill="#7a1f16" />
          <path d="M0 0H7M0 3.5H7" stroke="#c9a227" strokeWidth="1" />
        </pattern>
      </defs>
      {/* base tray */}
      <path d="M4 44 L92 44 L92 48 L4 48 Z" fill="#171106" stroke="#c9a227" strokeWidth="1.2" />
      {/* back plate the deck leans against */}
      <path d="M8 44 L8 10 Q8 6 12 6 L20 6 L20 44 Z" fill="#22312a" stroke="#c9a227" strokeWidth="1.4" />
      {/* sloped deck floor from the plate to the front lip */}
      <path d="M20 44 L84 30 L84 44 Z" fill="#2c4636" stroke="#c9a227" strokeWidth="1.2" />
      {/* the card stack, fanned at the mouth of the shoe */}
      <rect x="30" y="18" width="34" height="22" rx="2" fill="url(#shoe-lattice)" stroke="#e3c34c" strokeWidth="1.2" transform="rotate(-9 47 29)" />
      <rect x="38" y="20" width="34" height="22" rx="2" fill="url(#shoe-lattice)" stroke="#e3c34c" strokeWidth="1.2" transform="rotate(-5 55 31)" />
      <rect x="46" y="23" width="34" height="22" rx="2" fill="#f5f1e3" stroke="#e3c34c" strokeWidth="1.2" transform="rotate(-2 63 34)" />
      {/* front lip */}
      <path d="M84 26 L90 26 L90 44 L84 44 Z" fill="#22312a" stroke="#c9a227" strokeWidth="1.4" />
    </svg>
  );
}

export function DealerBar({ meja, note, nodKey, gameKey }: { meja: string; note: string; nodKey?: number; gameKey?: string }) {
  const dealer = (gameKey && DEALERS[gameKey]) || { name: "Bandar Senayan", variant: 0 };
  return (
    <div className="flex items-center gap-3">
      <span key={nodKey ?? 0} className={nodKey ? "anim-dealer-nod" : undefined} style={{ display: "inline-flex" }}>
        <Portrait size={44} variant={dealer.variant} />
      </span>
      <div className="min-w-0">
        <p className="font-bold leading-tight" style={{ color: "#f3efe0" }}>{dealer.name} <span className="font-normal" style={{ color: "#b9c9bc" }}>· bandar rumah (Com)</span></p>
        <p className="text-xs" style={{ color: "#b9c9bc" }}>{meja} · {note}</p>
      </div>
      <span className="flex-1" />
      <ShoeGraphic />
    </div>
  );
}

export function PlayingCard({ label, held, dealDelay, decorative }: { label: string; held?: boolean; dealDelay?: number; decorative?: boolean }) {
  const anim = dealDelay !== undefined ? { className: " anim-card-deal", delay: { animationDelay: `${dealDelay}ms` } } : { className: "", delay: {} };
  if (label === "🂠") return <span className={`pcard pcard-back${anim.className}`} style={anim.delay} {...(decorative ? { "aria-hidden": true } : { "aria-label": "Kartu tertutup" })} />;
  const suit = label.slice(-1);
  const rank = label.slice(0, -1);
  const red = suit === "♥" || suit === "♦";
  return (
    <span className={`pcard${anim.className}`} style={{ color: red ? "#b3402e" : "#1d2a21", outline: held ? "2px solid var(--gold-bright)" : undefined, ...anim.delay }} {...(decorative ? { "aria-hidden": true } : { "aria-label": `Kartu ${rank} ${suit}` })}>
      <span className="font-extrabold leading-none">{rank}</span>
      <span className="leading-none" style={{ fontSize: 15 }}>{suit}</span>
    </span>
  );
}

const PIP_MAP: Record<number, [number, number][]> = {
  1: [[1, 1]], 2: [[0, 0], [2, 2]], 3: [[0, 0], [1, 1], [2, 2]],
  4: [[0, 0], [0, 2], [2, 0], [2, 2]], 5: [[0, 0], [0, 2], [1, 1], [2, 0], [2, 2]],
  6: [[0, 0], [0, 2], [1, 0], [1, 2], [2, 0], [2, 2]],
};
export function DieFace({ value, decorative }: { value: number; decorative?: boolean }) {
  const pips = PIP_MAP[value] ?? [];
  return (
    <span className="die" {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": `Dadu menunjukkan ${value}` })}>
      {Array.from({ length: 9 }, (_, i) => {
        const r = Math.floor(i / 3);
        const c = i % 3;
        const on = pips.some(([pr, pc]) => pr === r && pc === c);
        return <span key={i} style={{ width: 7, height: 7, borderRadius: 999, background: on ? "#1d2a21" : "transparent" }} />;
      })}
    </span>
  );
}

// Slot reel symbols are drawn (SVG paths / a plain digit glyph), never
// emoji — they render identically with or without an emoji font. The
// server sends the symbol keys ("seven", "star", "cherry", …).
export function SlotSymbol({ sym, size = 36, decorative }: { sym: string; size?: number; decorative?: boolean }) {
  const s = size;
  if (decorative) return <span aria-hidden="true" className="inline-flex"><SlotSymbol sym={sym} size={size} /></span>;
  if (sym === "seven") {
    return (
      <span role="img" aria-label="Tujuh" className="font-extrabold leading-none" style={{ fontSize: s, color: "#b3402e" }}>7</span>
    );
  }
  if (sym === "star") {
    return (
      <svg width={s} height={s} viewBox="0 0 40 40" role="img" aria-label="Bintang">
        <polygon points="20,3 24.7,14.8 37.2,15.4 27.4,23.2 30.6,35.3 20,28.4 9.4,35.3 12.6,23.2 2.8,15.4 15.3,14.8" fill="#c9a227" stroke="#8a6d0f" strokeWidth="1.6" />
      </svg>
    );
  }
  if (sym === "cherry") {
    return (
      <svg width={s} height={s} viewBox="0 0 40 40" role="img" aria-label="Ceri">
        <path d="M14 17 C16 9 22 5 30 4 M26 20 C25 13 26 8 30 4" fill="none" stroke="#1d7040" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M30 4 C33 1 37 2 38 3 C36 6 32 7 30 4 Z" fill="#3fae5a" />
        <circle cx="13" cy="26" r="8" fill="#b3402e" />
        <circle cx="27" cy="29" r="7" fill="#c0453a" />
        <circle cx="10.5" cy="23" r="2.4" fill="#e8a49b" />
        <circle cx="24.5" cy="26.5" r="2" fill="#e8a49b" />
      </svg>
    );
  }
  if (sym === "lemon") {
    return (
      <svg width={s} height={s} viewBox="0 0 40 40" role="img" aria-label="Lemon">
        <path d="M5 20 C5 12 12 6 20 6 C28 6 35 12 35 20 C35 28 28 34 20 34 C12 34 5 28 5 20 Z" fill="#e3c34c" stroke="#a37f14" strokeWidth="1.6" transform="rotate(-24 20 20)" />
        <path d="M13 27 C16 30 24 30 27 27" fill="none" stroke="#a37f14" strokeWidth="1.6" strokeLinecap="round" transform="rotate(-24 20 20)" />
      </svg>
    );
  }
  if (sym === "bell") {
    return (
      <svg width={s} height={s} viewBox="0 0 40 40" role="img" aria-label="Lonceng">
        <path d="M20 6 C24 6 26 9 26 12 C31 14 33 19 33 25 L34 30 L6 30 L7 25 C7 19 9 14 14 12 C14 9 16 6 20 6 Z" fill="#c9a227" stroke="#8a6d0f" strokeWidth="1.6" />
        <circle cx="20" cy="34" r="3.2" fill="#8a6d0f" />
      </svg>
    );
  }
  if (sym === "grape") {
    return (
      <svg width={s} height={s} viewBox="0 0 40 40" role="img" aria-label="Anggur">
        <path d="M20 10 L20 5 M20 5 C24 2 28 3 30 4 C28 7 23 8 20 5 Z" fill="#3fae5a" stroke="#1d7040" strokeWidth="1.2" />
        <g fill="#7a5fd0" stroke="#5a439e" strokeWidth="1">
          <circle cx="13" cy="15" r="5" /><circle cx="23" cy="15" r="5" />
          <circle cx="10" cy="23" r="5" /><circle cx="18" cy="23" r="5" /><circle cx="26" cy="23" r="5" />
          <circle cx="14" cy="30" r="5" /><circle cx="22" cy="30" r="5" />
          <circle cx="18" cy="36" r="4" />
        </g>
      </svg>
    );
  }
  return (
    <span role="img" aria-label={sym} className="font-extrabold leading-none" style={{ fontSize: s * 0.8, color: "#1d2a21" }}>?</span>
  );
}

export function ChipTray({ bet, setBet, max, min, balance }: { bet: number; setBet: (n: number) => void; max: number; min: number; balance: number }) {
  // Single-chip undo: remembers the last denomination tapped here. If the
  // bet changes elsewhere (typed input), the undo target no longer matches
  // and the button explains instead of guessing.
  const [lastChip, setLastChip] = useState<number | null>(null);
  const cap = Math.min(max, balance);
  const capReason = balance < max
    ? `saldo chipmu ${fmt(balance)}`
    : `batas maks meja ${fmt(max)} chip`;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-bold" style={{ color: "#b9c9bc" }}>TRAY CHIP</span>
        {CHIP_DENOMS.map((d) => {
          const over = bet + d > cap;
          return (
            <button key={d} type="button" className="chipbtn" style={{ background: CHIP_COLORS[d] }} disabled={over}
              aria-label={over ? `Chip ${d} nonaktif: taruhan ${fmt(bet)} + ${d} melewati ${capReason}` : `Tambah ${d} chip ke taruhanmu`}
              title={over ? `Melewati ${capReason}` : undefined}
              onClick={() => { setLastChip(d); setBet(bet + d); }}>
              {d}
            </button>
          );
        })}
        <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }}
          disabled={lastChip === null || bet - lastChip < min}
          aria-label={lastChip === null ? "Urungkan chip terakhir — belum ada chip yang ditambahkan dari tray ini" : `Urungkan chip terakhir (${lastChip})`}
          onClick={() => { if (lastChip !== null) { setBet(bet - lastChip); setLastChip(null); } }}>
          Urungkan{lastChip !== null ? ` chip ${lastChip}` : ""}
        </button>
        <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }}
          disabled={bet <= min}
          aria-label={bet <= min ? `Bersihkan nonaktif: taruhan sudah di minimum meja ${fmt(min)} chip` : `Bersihkan taruhan kembali ke minimum meja ${fmt(min)} chip`}
          onClick={() => { setLastChip(null); setBet(min); }}>
          Bersihkan ke minimum ({fmt(min)})
        </button>
        <span className="flex-1" />
        <span className="text-sm" style={{ color: "#f3efe0" }} aria-live="polite" aria-atomic="true">Total taruhan: <strong className="tabular-nums">{fmt(bet)}</strong> chip</span>
      </div>
      <p className="text-xs mt-1.5" style={{ color: "#b9c9bc" }}>
        Chip yang akan melewati {capReason} nonaktif (tidak dipotong diam-diam). Bersihkan kembali ke taruhan minimum meja {fmt(min)} chip, bukan 0.
        {bet <= min ? ` Taruhanmu sudah di minimum ${fmt(min)}.` : ""}
        {lastChip !== null && bet - lastChip < min ? ` Urungkan nonaktif: melepas chip ${lastChip} akan turun di bawah minimum ${fmt(min)}.` : ""}
      </p>
    </div>
  );
}

export function HistoryStrip({ entries, kind, inProgress }: { entries: HistEntry[]; kind?: string; inProgress?: boolean }) {
  if (entries.length === 0) {
    if (inProgress) {
      return <p className="text-xs" style={{ color: "#b9c9bc" }}>Tangan berjalan… — belum ada putaran selesai di meja ini; hasil tangan yang sedang berjalan muncul di sini begitu selesai.</p>;
    }
    return <p className="text-xs" style={{ color: "#b9c9bc" }}>Riwayat sesi ini — belum ada putaran di meja ini sejak halaman dibuka. Hasil terakhir muncul di sini.</p>;
  }
  return (
    <div>
      <p className="text-xs font-bold mb-1" style={{ color: "#b9c9bc" }}>RIWAYAT SESI INI — menampilkan {Math.min(15, entries.length)} dari {entries.length} putaran sejak halaman dibuka</p>
      <div className="flex flex-wrap gap-1.5">
        {entries.slice(0, 15).map((e) => {
          const netText = e.net === null ? "" : e.net > 0 ? `+${fmt(e.net)} chip` : e.net < 0 ? `${fmt(e.net)} chip` : "Push (0 chip)";
          if (kind === "roulette" && e.num !== undefined) {
            const bg = e.num === 0 ? "#1d7040" : REDS.has(e.num) ? "#b3402e" : "#22252a";
            return (
              <span key={e.id} className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs anim-hist-in" style={{ background: "rgba(0,0,0,0.25)", color: "#f3efe0" }}>
                <span className="histball" style={{ background: bg }}>{e.num}</span>
                <span className="font-semibold">{netText}</span><span style={{ color: "#b9c9bc" }}>{e.text}</span>
              </span>
            );
          }
          if (kind === "baccarat" && e.side) {
            const bg = e.side === "banker" ? "#b3402e" : e.side === "player" ? "#31517d" : "#1d7040";
            const ch = e.side === "banker" ? "B" : e.side === "player" ? "P" : "T";
            const sideName = e.side === "banker" ? "Bandar" : e.side === "player" ? "Pemain" : "Seri";
            return (
              <span key={e.id} className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs anim-hist-in" style={{ background: "rgba(0,0,0,0.25)", color: "#f3efe0" }}>
                <span className="histball" style={{ background: bg }}>{ch}</span>
                <span className="font-semibold">{sideName} · {netText}</span><span style={{ color: "#b9c9bc" }}>{e.text}</span>
              </span>
            );
          }
          const bg = e.tone === "win" ? "#1d7040" : e.tone === "lose" ? "#5a2d24" : "#3c4a3f";
          return (
            <span key={e.id} className="rounded-md px-2 py-1 text-xs anim-hist-in" style={{ background: bg, color: "#f3efe0" }}>
              <strong>{netText || (e.tone === "win" ? "Menang" : e.tone === "lose" ? "Kalah" : "Push")}</strong> · {e.text}
            </span>
          );
        })}
      </div>
    </div>
  );
}

// ---------------- per-game felts ----------------

interface WheelFx {
  rot: number;
  ballRot: number;
  spinning: boolean;
  dropped: boolean;
}

// The wheel itself: pockets in real European order. The disc and the ball
// both ease out to rotations computed from the server's number, so the ball
// can only ever settle in the pocket the server drew.
function RouletteWheel({ fx, reduced }: { fx: WheelFx; reduced: boolean }) {
  const stepDeg = 360 / 37;
  return (
    <div className="flex justify-center mb-3">
      <div className="relative" style={{ width: 232, height: 232, maxWidth: "100%" }} role="img" aria-label={fx.spinning ? "Roda roulette berputar" : "Roda roulette"}>
        <span aria-hidden="true" className="absolute left-1/2 z-10" style={{ top: -7, transform: "translateX(-50%)", width: 0, height: 0, borderLeft: "7px solid transparent", borderRight: "7px solid transparent", borderTop: "11px solid var(--gold-bright)" }} />
        <div className="absolute inset-0 rounded-full" style={{ background: "#0d1710", border: "3px solid var(--gold)", transform: `rotate(${fx.rot}deg)`, transition: reduced ? "none" : "transform 2250ms cubic-bezier(0.12, 0.55, 0.08, 1)" }}>
          {WHEEL_ORDER.map((n, i) => {
            const bg = n === 0 ? "#1d7040" : REDS.has(n) ? "#b3402e" : "#22252a";
            return (
              <span key={n} aria-hidden="true" className="absolute font-bold"
                style={{ left: "50%", top: "50%", width: 20, marginLeft: -10, marginTop: -10, textAlign: "center", fontSize: 11.5, lineHeight: "20px", borderRadius: 3, background: bg, color: "#f3efe0", transform: `rotate(${i * stepDeg}deg) translateY(-98px)` }}>
                {n}
              </span>
            );
          })}
          <span aria-hidden="true" className="absolute rounded-full" style={{ left: "50%", top: "50%", width: 68, height: 68, marginLeft: -34, marginTop: -34, background: "var(--felt)", border: "2px solid var(--gold)" }} />
        </div>
        <div className="absolute inset-0" style={{ transform: `rotate(${fx.ballRot}deg)`, transition: reduced ? "none" : "transform 2350ms cubic-bezier(0.1, 0.65, 0.05, 1)" }}>
          <span aria-hidden="true" className="absolute rounded-full"
            style={{ left: "50%", top: 3, width: 12, height: 12, marginLeft: -6, background: "#f5f1e3", border: "1px solid #a89f7d", boxShadow: "0 1px 3px rgba(0,0,0,0.5)", transform: `translateY(${fx.dropped ? 9 : 0}px)`, transition: reduced ? "none" : "transform 300ms cubic-bezier(0.23, 1, 0.32, 1)" }} />
        </div>
      </div>
    </div>
  );
}

// ---- Roulette betting table: the approved prototype layout ----
// Chips are placed physically on spots: pick a denomination in the curved
// tray, tap a spot, a glossy stack sits there and tapping again adds
// another chip. Several spots can be covered at once; the server settles
// every placed chip against the one number it draws. This exact layout —
// grid, tray, racetrack, placed chips — is shared by the 3D stage and the
// WebGL-fallback 2D wheel; only the wheel stage above it changes.
export interface RouletteBetSpot { amount: number; chips: number[] }

const ROULETTE_CHIP_DEFS: { v: number; c1: string; c2: string; dark?: boolean }[] = [
  { v: 5, c1: "#fdfdfd", c2: "#8f8f8f", dark: true },
  { v: 10, c1: "#5b8cff", c2: "#1d3fae" },
  { v: 25, c1: "#3ecf6f", c2: "#0d7a3f" },
  { v: 50, c1: "#4b4e59", c2: "#0c0c10" },
  { v: 100, c1: "#c99a2e", c2: "#7a5410" },
];
function rouletteChipDef(v: number) {
  return ROULETTE_CHIP_DEFS.find((d) => d.v === v) ?? ROULETTE_CHIP_DEFS[2]!;
}

// The placed stack: up to three offset denomination discs (the last chips
// placed on the spot), total amount readable on the top chip.
function PlacedChipStack({ spot, small }: { spot: RouletteBetSpot; small?: boolean }) {
  const layers = spot.chips.slice(-3);
  const top = rouletteChipDef(layers[layers.length - 1] ?? 25);
  return (
    <span className={`rbet-stack${small ? " small" : ""}${top.dark ? " dark-amt" : ""}`} aria-hidden="true">
      {layers.map((v, i) => {
        const d = rouletteChipDef(v);
        const off = (layers.length - 1 - i) * 3;
        return (
          <span key={i} className="disc"
            style={{ ["--c1" as string]: d.c1, ["--c2" as string]: d.c2, transform: `translate(${-off}px, ${off}px)` }} />
        );
      })}
      <span className="amt">{fmt(spot.amount)}</span>
    </span>
  );
}

function RouletteFelt({ bets, selectedChip, setSelectedChip, placeBet, clearBets, undoBet, canUndo, totalBet, balance, tickets, settled, notice, placingDisabled, spinDisabled, spinReason, onSpin, lastNum, wheelFx, reduced, settledNum, wonChoices, historyNums, spin, skipSeq, stageStatus, onStageStatus }: {
  bets: Record<string, RouletteBetSpot>;
  selectedChip: number; setSelectedChip: (v: number) => void;
  placeBet: (choice: string) => void; clearBets: () => void; undoBet: () => void; canUndo: boolean;
  totalBet: number; balance: number; tickets: number; settled: boolean; notice: string;
  placingDisabled: boolean; spinDisabled: boolean; spinReason: string | null; onSpin: () => void;
  lastNum: number | null;
  wheelFx: WheelFx; reduced: boolean; settledNum: number | null; wonChoices: string[];
  historyNums: number[];
  spin: RouletteSpinRequest | null;
  skipSeq: number;
  stageStatus: "loading" | "ready" | "failed";
  onStageStatus: (status: "loading" | "ready" | "failed") => void;
}) {
  const rows: { nums: number[]; col: number }[] = [
    { nums: [3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36], col: 3 },
    { nums: [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35], col: 2 },
    { nums: [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 34], col: 1 },
  ];
  const cap = Math.min(2000, balance);
  const effectiveTotal = settled ? 0 : totalBet;
  const spotBtn = (choice: string, label: ReactNode, aria: string, cls: string, style?: CSSProperties, smallStack?: boolean) => {
    const spot = bets[choice];
    const hit = wonChoices.includes(choice);
    return (
      <button key={choice} type="button" aria-pressed={!!spot}
        aria-label={spot ? `${aria} — terpasang ${fmt(spot.amount)} chip, ketuk untuk menambah chip ${selectedChip}` : `${aria} — ketuk untuk memasang chip ${selectedChip}`}
        className={`rbet-cell ${cls}${hit ? " hit" : ""}`} style={style} disabled={placingDisabled}
        onClick={() => placeBet(choice)}>
        <span className="rbet-label">{label}</span>
        {spot && <PlacedChipStack spot={spot} small={smallStack} />}
      </button>
    );
  };
  const numCell = (n: number) => {
    const cls = n === 0 ? "zero" : REDS.has(n) ? "red" : "black";
    const hitNum = settledNum === n;
    const spot = bets[`n:${n}`];
    return (
      <button key={n} type="button" aria-pressed={!!spot}
        aria-label={spot
          ? `Taruhan langsung pada angka ${n} — terpasang ${fmt(spot.amount)} chip, ketuk untuk menambah chip ${selectedChip}`
          : `Taruhan langsung pada angka ${n} — ketuk untuk memasang chip ${selectedChip}`}
        className={`rbet-cell ${cls}${hitNum || wonChoices.includes(`n:${n}`) ? " hit" : ""}`}
        disabled={placingDisabled} onClick={() => placeBet(`n:${n}`)}>
        <span className="rbet-label">{n}</span>
        {spot && <PlacedChipStack spot={spot} small />}
      </button>
    );
  };
  const sectorBtn = (s: { key: string; name: string; nums: number[] }, short: string, sub: string) => {
    const choice = `sector:${s.key}`;
    const spot = bets[choice];
    return (
      <button key={s.key} type="button" aria-pressed={!!spot}
        aria-label={spot
          ? `Taruhan sektor ${s.name}, ${s.nums.length} angka — terpasang ${fmt(spot.amount)} chip, ketuk untuk menambah chip ${selectedChip}`
          : `Taruhan sektor ${s.name}, ${s.nums.length} angka — ketuk untuk memasang chip ${selectedChip}`}
        title={`${s.nums.length} angka — chip dibagi rata`}
        className={`rbet-sector-btn${wonChoices.includes(choice) ? " hit" : ""}`}
        disabled={placingDisabled} onClick={() => placeBet(choice)}>
        <span className="rbet-label">{short}<small>{sub}</small></span>
        {spot && <PlacedChipStack spot={spot} small />}
      </button>
    );
  };
  return (
    <div>
      <div className="rbet-stage-wrap">
        {stageStatus === "failed" ? (
          <div className="roulette3d-stage" style={{ display: "flex", alignItems: "center", justifyContent: "center", background: "radial-gradient(80% 80% at 50% 40%, #16240f 0%, #070907 75%)" }}>
            <RouletteWheel fx={wheelFx} reduced={reduced} />
          </div>
        ) : (
          <RouletteStage3D historyNums={historyNums} bet={totalBet} spin={spin} skipSeq={skipSeq}
            reduced={reduced} onStatus={onStageStatus} />
        )}
        {/* Racetrack overlay, bottom-left of the stage in both renderers —
            the prototype's sector placement, never a separate layout. */}
        <div className="rbet-racetrack" aria-label="Racetrack taruhan sektor">
          <h3>Racetrack · Sektor</h3>
          <div className="rbet-sector-grid">
            {sectorBtn(SECTORS[0]!, "Voisins", "17 angka · sekitar 0")}
            {sectorBtn(SECTORS[1]!, "Tiers", "12 angka · seberang 0")}
            {sectorBtn(SECTORS[2]!, "Orphelins", "8 angka sisa")}
            {sectorBtn(SECTORS[3]!, "Zero", "7 angka · permainan 0")}
          </div>
        </div>
      </div>
      {stageStatus === "failed" && (
        <p className="text-xs text-center mb-1" style={{ color: "#e8dfae" }} role="status">
          Mode 3D tidak tersedia di perangkat ini (WebGL gagal dimuat) — roda 2D di atas, pilihan angka dan chip tetap sama persis.
        </p>
      )}
      <div className="rbet-hud" aria-label="Saldo dan taruhan">
        <div className="cell"><div className="k">Saldo Chip</div><div className="v gold">{fmt(balance)}</div></div>
        <div className="cell"><div className="k">Total Taruhan</div><div className="v">{fmt(totalBet)}</div></div>
        <div className="cell"><div className="k">Tiket Kasino</div><div className="v">{tickets}</div></div>
      </div>
      <div className="rbet-chips-label">Pilih nilai chip</div>
      <div className="rbet-tray" role="group" aria-label="Pilih nilai chip">
        {ROULETTE_CHIP_DEFS.map((d) => {
          const over = effectiveTotal + d.v > cap;
          return (
            <button key={d.v} type="button" className="rbet-chip-btn"
              style={{ ["--c1" as string]: d.c1, ["--c2" as string]: d.c2, ...(d.dark ? { color: "#22242a" } : {}) }}
              aria-pressed={selectedChip === d.v} disabled={placingDisabled || over}
              aria-label={over
                ? `Chip ${d.v} nonaktif: total taruhan ${fmt(effectiveTotal)} + ${d.v} melewati ${balance < 2000 ? `saldo chipmu ${fmt(balance)}` : "batas maks meja 2.000 chip"}`
                : `Pilih chip ${d.v}`}
              onClick={() => setSelectedChip(d.v)}>
              <span>{d.v}</span>
            </button>
          );
        })}
      </div>
      {notice && <p className="text-xs text-center mt-2" style={{ color: "#e8dfae" }} role="status" aria-live="polite">{notice}</p>}
      <div className="rbet-grid-wrap" style={{ backgroundImage: `url(${rouletteFeltUrl})` }}>
        <div className="rbet-grid" aria-label="Angka roulette 0 sampai 36">
          {numCell(0)}
          {rows.flatMap((row) => [
            ...row.nums.map((n) => numCell(n)),
            spotBtn(`col:${row.col}`, "2:1",
              `Taruhan kolom ${row.col} (${row.nums[0]}·${row.nums[1]}…${row.nums[11]}), dibayar 2 banding 1`,
              "colbet", undefined, true),
          ])}
        </div>
        <div className="rbet-grid" style={{ marginTop: 3 }} aria-label="Taruhan belasan">
          <div aria-hidden="true" />
          {[1, 2, 3].map((d) => spotBtn(`dozen:${d}`, `${(d - 1) * 12 + 1}–${d * 12} · 2:1`,
            `Taruhan belasan ${d}, angka ${(d - 1) * 12 + 1} sampai ${d * 12}, dibayar 2 banding 1`,
            "outside", { gridColumn: "span 4" }))}
          <div aria-hidden="true" />
        </div>
        <div className="rbet-grid" style={{ marginTop: 3 }} aria-label="Taruhan genap-uang">
          <div aria-hidden="true" />
          {spotBtn("low", "1–18", "Taruhan 1 sampai 18, dibayar 1 banding 1", "outside", { gridColumn: "span 2" })}
          {spotBtn("even", "GENAP", "Taruhan genap, dibayar 1 banding 1", "outside", { gridColumn: "span 2" })}
          {spotBtn("red", <><span className="rbet-diamond r" aria-hidden="true" />MERAH</>, "Taruhan merah, dibayar 1 banding 1", "outside red", { gridColumn: "span 2" })}
          {spotBtn("black", <><span className="rbet-diamond b" aria-hidden="true" />HITAM</>, "Taruhan hitam, dibayar 1 banding 1", "outside black", { gridColumn: "span 2" })}
          {spotBtn("odd", "GANJIL", "Taruhan ganjil, dibayar 1 banding 1", "outside", { gridColumn: "span 2" })}
          {spotBtn("high", "19–36", "Taruhan 19 sampai 36, dibayar 1 banding 1", "outside", { gridColumn: "span 2" })}
          <div aria-hidden="true" />
        </div>
      </div>
      <div className="rbet-controls">
        <button type="button" className="rbet-btn-clear" disabled={placingDisabled || totalBet === 0}
          aria-label={totalBet === 0 ? "Bersihkan nonaktif: belum ada chip terpasang" : `Bersihkan semua chip terpasang (${fmt(totalBet)} chip)`}
          onClick={clearBets}>
          Bersihkan
        </button>
        <button type="button" className="rbet-btn-clear" disabled={placingDisabled || !canUndo}
          aria-label={canUndo ? "Urungkan chip terakhir yang dipasang" : "Urungkan nonaktif: belum ada chip yang dipasang"}
          onClick={undoBet}>
          Urungkan
        </button>
        <button type="button" className="rbet-btn-spin" disabled={spinDisabled}
          aria-label={totalBet > 0 ? `Putar roda dengan total taruhan ${fmt(totalBet)} chip` : "Putar roda — pasang chip dulu"}
          onClick={onSpin}>
          SPIN{totalBet > 0 ? ` · ${fmt(totalBet)}` : ""}
        </button>
      </div>
      {spinReason && <p className="text-xs text-center mt-2" style={{ color: "#b9c9bc" }} role="status">{spinReason}</p>}
      <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>
        Ketuk kotak untuk memasang chip terpilih di spot itu; ketuk lagi untuk menumpuk. Beberapa spot boleh dipasang sekaligus —
        semua chip diselesaikan server terhadap satu angka hasil putaran. Chip sektor racetrack dibagi rata ke semua angka sektornya;
        yang kena membayar bagiannya 35:1. Bila hasil bagi sektor berupa pecahan chip (mis. Voisins 10 chip = 21,18),
        pembayarannya dibulatkan acak ke bawah/atas sebanding pecahannya (21 atau 22) supaya RTP tetap persis 97,30% — bukan dipotong diam-diam. Total taruhan meja 5–2.000 chip.
        {lastNum !== null ? ` Bola terakhir ${lastNum} jatuh di sektor ${sectorOf(lastNum)}.` : ""}
        {settled && totalBet > 0 ? " Chip hasil putaran terakhir tetap di meja: tekan SPIN untuk mengulang taruhan yang sama, Bersihkan untuk mengosongkan, atau pasang chip baru untuk mulai dari meja kosong." : ""}
      </p>
      <div className="mt-3">
        <RouletteStats nums={historyNums} />
      </div>
    </div>
  );
}

function RouletteStats({ nums }: { nums: number[] }) {
  const lastNum = nums[0] ?? null;
  const { hot, cold } = hotCold(nums);
  const dozen = [0, 0, 0];
  const colCount = [0, 0, 0];
  for (const n of nums) {
    if (n >= 1 && n <= 36) {
      dozen[Math.floor((n - 1) / 12)]! += 1;
      colCount[n % 3 === 0 ? 0 : n % 3 === 2 ? 1 : 2]! += 1;
    }
  }
  return (
    <div className="rounded-lg p-3" style={{ background: "rgba(0,0,0,0.22)" }}>
      <p className="text-xs font-bold mb-1" style={{ color: "#b9c9bc" }}>STATISTIK MEJA — dari {nums.length} putaran yang diselesaikan server di mejamu</p>
      {nums.length === 0 ? (
        <p className="text-xs" style={{ color: "#b9c9bc" }}>Belum ada putaran di sesi ini — angka panas/dingin, belasan dan kolom terisi dari hasil putaranmu sendiri, bukan angka karangan. Roda Eropa satu nol: setiap angka punya peluang yang sama di tiap putaran.</p>
      ) : (
        <div className="grid gap-1 text-xs" style={{ color: "#b9c9bc" }}>
          <p>Panas (paling sering keluar): <strong style={{ color: "#f3efe0" }}>{hot}</strong></p>
          <p>Dingin (paling jarang keluar): <strong style={{ color: "#f3efe0" }}>{cold}</strong></p>
          <p>Belasan: <strong style={{ color: "#f3efe0" }}>1–12 ×{dozen[0]} · 13–24 ×{dozen[1]} · 25–36 ×{dozen[2]}</strong></p>
          <p>Kolom: <strong style={{ color: "#f3efe0" }}>3·6… ×{colCount[0]} · 2·5… ×{colCount[1]} · 1·4… ×{colCount[2]}</strong></p>
          {lastNum !== null && <p>Terakhir: <strong style={{ color: "#f3efe0" }}>{lastNum}</strong> · {lastNum === 0 ? "hijau" : REDS.has(lastNum) ? "merah" : "hitam"} · {lastNum === 0 ? "nol" : lastNum % 2 === 0 ? "genap" : "ganjil"}</p>}
          <p>Statistik menggambarkan masa lalu — peluang putaran berikutnya tidak berubah.</p>
        </div>
      )}
    </div>
  );
}

// The covered dice bowl shown before the first roll (and between rounds
// until a roll settles): a neutral state that can never be mistaken for a
// settled result — no pips anywhere.
export function KoprokBowl() {
  return (
    <svg width="104" height="52" viewBox="0 0 104 52" role="img" aria-label="Mangkuk dadu tertutup — belum ada putaran" style={{ flexShrink: 0 }}>
      {/* dome of the bowl */}
      <path d="M14 38 A38 30 0 0 1 90 38 Z" fill="#7a1f16" stroke="#c9a227" strokeWidth="1.6" />
      <path d="M26 30 A28 20 0 0 1 62 12" fill="none" stroke="rgba(227,195,76,0.55)" strokeWidth="2" strokeLinecap="round" />
      {/* knob */}
      <circle cx="52" cy="7" r="4" fill="#c9a227" stroke="#8a6d0f" strokeWidth="1" />
      {/* rim / plate */}
      <rect x="6" y="38" width="92" height="5" rx="2.5" fill="#22312a" stroke="#c9a227" strokeWidth="1.2" />
      <rect x="16" y="46" width="72" height="3" rx="1.5" fill="rgba(201,162,39,0.5)" />
    </svg>
  );
}

function KoprokFelt({ choice, setChoice, dice, fx, wonChoice }: {
  choice: string; setChoice: (v: string) => void; dice: number[] | null;
  fx: { faces: number[]; locked: number } | null; wonChoice: string | null;
}) {
  const shown = fx ? fx.faces : dice;
  const sum = !fx && dice ? dice.reduce((a, b) => a + b, 0) : null;
  return (
    <div>
      <div className="flex items-center justify-center gap-3 py-2">
        {shown ? (
          <div className="flex gap-2" aria-label={dice && !fx ? `Dadu ${dice.join(", ")}` : "Dadu sedang dikocok"}>
            {shown.map((d, i) => (
              <span key={i} className={fx ? (i < fx.locked ? "anim-die-land" : "anim-die-tumble") : undefined}
                style={{ display: "inline-flex", outline: fx && i < fx.locked ? "2px solid var(--gold-bright)" : undefined, borderRadius: 8 }}>
                <DieFace value={d} />
              </span>
            ))}
          </div>
        ) : (
          <KoprokBowl />
        )}
        <div className="text-center">
          <p className="text-xs" style={{ color: "#b9c9bc" }}>MANGKUK DADU</p>
          <p className="font-extrabold text-lg leading-tight" style={{ color: "#f3efe0" }}>{fx ? "Mengocok…" : sum === null ? "Belum ada putaran" : `Total ${sum}`}</p>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-1 mt-1">
        {ONE_SHOT_CHOICES.koprok.map((c) => (
          <button key={c.value} type="button" aria-pressed={choice === c.value}
            className={`spot spot-lg${wonChoice === c.value ? " anim-spot-win" : ""}`} style={choice === c.value ? { background: "var(--gold)", color: "#171106", borderColor: "var(--gold-bright)" } : undefined}
            onClick={() => setChoice(c.value)}>
            {c.label}
          </button>
        ))}
      </div>
      <p className="text-xs mt-2 text-center" style={{ color: "#b9c9bc" }}>Triple apa pun membatalkan Kecil dan Besar — begitulah tepi rumah 2,78% bekerja.</p>
    </div>
  );
}

function BaccaratFelt({ choice, setChoice, data, shown, winnerSide, wonChoice }: {
  choice: string; setChoice: (v: string) => void; data: Record<string, unknown> | null;
  shown: { p: number; b: number } | null; winnerSide: string | null; wonChoice: string | null;
}) {
  const allPlayer = (data?.player as string[] | undefined) ?? [];
  const allBanker = (data?.banker as string[] | undefined) ?? [];
  const player = shown ? allPlayer.slice(0, shown.p) : allPlayer;
  const banker = shown ? allBanker.slice(0, shown.b) : allBanker;
  const complete = !shown && data !== null;
  return (
    <div>
      <div className="grid grid-cols-2 gap-3 mb-3">
        <div className={`rounded-lg p-3 text-center${complete && winnerSide === "player" ? " anim-win-pulse" : ""}`} style={{ background: "rgba(49,81,125,0.35)" }}>
          <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>PEMAIN {complete ? `· ${String(data.pv)}` : ""}</p>
          <div className="flex justify-center gap-1 mt-2 min-h-[52px] card-row">
            {player.length ? player.map((c, i) => <PlayingCard key={`${i}-${c}`} label={c} dealDelay={0} />) : <span className="text-xs" style={{ color: "#b9c9bc" }}>menunggu kartu</span>}
          </div>
        </div>
        <div className={`rounded-lg p-3 text-center${complete && winnerSide === "banker" ? " anim-win-pulse" : ""}`} style={{ background: "rgba(179,64,46,0.30)" }}>
          <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>BANDAR {complete ? `· ${String(data.bv)}` : ""}</p>
          <div className="flex justify-center gap-1 mt-2 min-h-[52px] card-row">
            {banker.length ? banker.map((c, i) => <PlayingCard key={`${i}-${c}`} label={c} dealDelay={0} />) : <span className="text-xs" style={{ color: "#b9c9bc" }}>menunggu kartu</span>}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-1">
        {ONE_SHOT_CHOICES.baccarat.map((c) => (
          <button key={c.value} type="button" aria-pressed={choice === c.value}
            className={`spot spot-lg${wonChoice === c.value ? " anim-spot-win" : ""}`} style={choice === c.value ? { background: "var(--gold)", color: "#171106", borderColor: "var(--gold-bright)" } : undefined}
            onClick={() => setChoice(c.value)}>
            {c.label}
          </button>
        ))}
      </div>
      <p className="text-xs mt-2 text-center" style={{ color: "#b9c9bc" }}>Bandar menang membayar 95% (komisi 5%) — bead road di riwayat mencatat B (Bandar) / P (Pemain) / T (Seri) tiap ronde.</p>
    </div>
  );
}

function SlotsFelt({ reels, fx, tease, won }: {
  reels: string[] | null;
  fx: { faces: string[]; stopped: number } | null; tease: boolean; won: boolean;
}) {
  const shown = fx ? fx.faces : reels ?? ["seven", "star", "cherry"];
  const symRow = (sym: string, label: string) => (
    <span className="flex items-start gap-1.5 min-w-0">
      <span className="shrink-0" style={{ display: "inline-flex" }}><SlotSymbol sym={sym} size={15} /></span>
      <span className="leading-snug">{label}</span>
    </span>
  );
  return (
    <div>
      <div className={`mx-auto max-w-sm rounded-xl p-4${won ? " anim-win-pulse" : ""}`} style={{ background: "#101b13", border: "2px solid var(--gold)" }}>
        <p className="text-center font-extrabold tracking-wide" style={{ color: "var(--gold-bright)" }}>SLOTS SENAYAN</p>
        <div className="flex justify-center gap-2 mt-3" aria-label={reels && !fx ? `Reel ${shown.join(" ")}` : "Reel berputar"}>
          {shown.map((s, i) => {
            const spinning = fx !== null && i >= fx.stopped;
            const cls = spinning ? "anim-reel-spin" : fx ? "anim-reel-stop" : undefined;
            return (
              <span key={i} className={`flex items-center justify-center rounded-lg${tease && fx && i === 2 && fx.stopped === 2 ? " anim-reel-tease" : ""}`} style={{ width: 64, height: 72, background: "#f5f1e3" }}>
                <span className={cls} style={{ display: "inline-flex" }}><SlotSymbol sym={s} size={38} /></span>
              </span>
            );
          })}
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 mt-4 text-xs" style={{ color: "#b9c9bc" }}>
          {symRow("seven", "Tiga 7 — 200×")}
          {symRow("star", "Tiga bintang — 60×")}
          {symRow("grape", "Tiga anggur — 25×")}
          {symRow("bell", "Tiga lonceng — 15×")}
          {symRow("lemon", "Tiga lemon — 8×")}
          {symRow("cherry", "Tiga ceri — 5×")}
          {symRow("cherry", "Dua ceri — 1:1")}
          {/* Full-width last row: in the 2-column grid this line wrapped
              mid-phrase at phone width; on its own row it reads whole. */}
          <span className="col-span-2">{symRow("cherry", "Ceri di reel 1 — taruhan kembali")}</span>
        </div>
      </div>
    </div>
  );
}

// The pre-roll state of the craps felt: two dice still covered in the
// shooter's hand — drawn backs, no pips, so an untouched table never
// reads as a settled roll (the craps counterpart of Koprok's bowl).
export function CoveredDice() {
  return (
    <svg width="104" height="52" viewBox="0 0 104 52" role="img" aria-label="Dadu tertutup — belum ada lemparan" style={{ flexShrink: 0 }}>
      <defs>
        <pattern id="dice-cover" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="7" height="7" fill="#7a1f16" />
          <path d="M0 0H7M0 3.5H7" stroke="#c9a227" strokeWidth="1" />
        </pattern>
      </defs>
      <rect x="14" y="10" width="34" height="34" rx="7" fill="url(#dice-cover)" stroke="#e3c34c" strokeWidth="1.4" transform="rotate(-8 31 27)" />
      <rect x="56" y="10" width="34" height="34" rx="7" fill="url(#dice-cover)" stroke="#e3c34c" strokeWidth="1.4" transform="rotate(7 73 27)" />
    </svg>
  );
}

function CrapsFelt({ choice, setChoice, data, fx, wonChoice }: {
  choice: string; setChoice: (v: string) => void; data: Record<string, unknown> | null;
  fx: { shown: number; faces: [number, number]; tumbling: boolean } | null; wonChoice: string | null;
}) {
  const allRolls = (data?.rolls as number[] | undefined) ?? [];
  // The dice on the felt are the server's own dice (data.diceFaces) —
  // each pair sums exactly to the server total beside it.
  const allFaces = (data?.diceFaces as [number, number][] | undefined) ?? [];
  const rolls = fx ? allRolls.slice(0, fx.shown) : allRolls;
  const fullPoint = (data?.point as number | undefined) ?? 0;
  const point = fx ? (fx.shown >= 1 ? fullPoint : 0) : fullPoint;
  return (
    <div>
      <div className="rounded-lg p-3 mb-3" style={{ background: "rgba(0,0,0,0.22)" }}>
        <div className="flex justify-between text-center text-sm font-bold gap-1" style={{ color: "#b9c9bc" }} role="status"
          aria-label={point ? `Kotak point: point penembak ${point}, keping ON di angka ${point}` : "Kotak point: belum ada point, keping OFF"}>
          {["4", "5", "6", "8", "9", "10"].map((p) => {
            const pv = Number(p);
            const isPoint = point === pv;
            return (
              <span key={p} className="flex-1 rounded flex flex-col items-center justify-center gap-0.5 py-1" style={{ minHeight: 52, border: "1px solid rgba(243,239,224,0.35)", background: isPoint ? "var(--gold)" : "transparent", color: isPoint ? "#171106" : "#b9c9bc" }}>
                <span>{p}</span>
                {isPoint && <span className="anim-puck-in" aria-hidden="true" style={{ width: 30, height: 30, borderRadius: 999, background: "#f5f1e3", color: "#171106", fontSize: 11, fontWeight: 800, display: "inline-flex", alignItems: "center", justifyContent: "center", border: "2px solid #a89f7d" }}>ON</span>}
              </span>
            );
          })}
        </div>
        <p className="text-center text-xs font-bold mt-2" style={{ color: "#b9c9bc" }}>KOTAK POINT — keping ON menandai point penembak{point ? `: ${point}` : " (belum ada point)"} · Field membayar di 3·4·9·10·11, 2 membayar 2:1, 12 membayar 3:1</p>
      </div>
      {(fx || allRolls.length > 0) ? (
        <div className="flex items-center gap-3 mb-2">
          <div className="flex gap-2" aria-label={fx ? "Dadu bergulir" : `Lemparan terakhir ${allRolls[allRolls.length - 1] ?? ""}`}>
            {(fx ? fx.faces : allFaces[allFaces.length - 1] ?? [3, 4]).map((d, i) => (
              <span key={i} className={fx?.tumbling ? "anim-die-tumble" : fx ? "anim-die-land" : undefined} style={{ display: "inline-flex" }}>
                <DieFace value={d} />
              </span>
            ))}
          </div>
          {rolls.length > 0 && <p className="text-sm" style={{ color: "#f3efe0" }}>Lemparan: <strong>{rolls.join(" · ")}</strong>{point ? ` — point ${point}` : ""}</p>}
          {fx && rolls.length === 0 && <p className="text-sm" style={{ color: "#f3efe0" }}>Dadu bergulir…</p>}
        </div>
      ) : (
        <div className="flex items-center gap-3 mb-2">
          <CoveredDice />
          <div>
            <p className="text-xs" style={{ color: "#b9c9bc" }}>DADU PENEMBAK</p>
            <p className="font-extrabold text-lg leading-tight" style={{ color: "#f3efe0" }}>Belum ada lemparan</p>
          </div>
        </div>
      )}
      {(() => {
        const spot = (value: string, extra?: string) => {
          const c = ONE_SHOT_CHOICES.craps.find((x) => x.value === value)!;
          return (
            <button key={value} type="button" aria-pressed={choice === value}
              className={`spot spot-lg w-full${wonChoice === value ? " anim-spot-win" : ""}`}
              style={choice === value ? { background: "var(--gold)", color: "#171106", borderColor: "var(--gold-bright)" } : undefined}
              onClick={() => setChoice(value)}>
              {c.label}{extra ? <span className="block text-xs font-semibold opacity-80">{extra}</span> : null}
            </button>
          );
        };
        // Real craps layout: Pass/Don't Pass are long lines around the felt,
        // Field is the centre one-roll box, Come/Don't Come sit inside.
        return (
          <div className="grid gap-1" role="group" aria-label="Garis taruhan Craps">
            {spot("dontpass", "garis luar — melawan penembak")}
            <div className="grid grid-cols-2 gap-1">{spot("come")}{spot("dontcome")}</div>
            {spot("field", "kotak tengah — selesai satu lemparan · 2 membayar 2:1 · 12 membayar 3:1")}
            {spot("odds", "di belakang garis Pass")}
            {spot("pass", "garis Pass — ikut penembak")}
          </div>
        );
      })()}
      <p className="text-xs mt-2 text-center" style={{ color: "#b9c9bc" }}>Semua taruhan di atas nyata dan diselesaikan server: Pass/Come ikut penembak, Don't Pass/Don't Come melawannya (12 di lemparan pembuka = push), Field selesai dalam satu lemparan. Pass + Odds membagi taruhanmu ¼ Pass / ¾ Odds di belakang garis — begitu point terbentuk, bagian Odds membayar peluang sejati (2:1 di 4/10, 3:2 di 5/9, 6:5 di 6/8), tepi rumah 0% untuk bagian Odds itu.</p>
    </div>
  );
}

function KenoFelt({ picks, setPicks, drawn, settled, locked }: { picks: number[]; setPicks: (n: number[]) => void; drawn: number[] | null; settled: boolean; locked?: boolean }) {
  return (
    <div>
      <div className="flex items-baseline gap-2 mb-2">
        <p className="text-sm font-bold" style={{ color: "#f3efe0" }}>Papan 1–80</p>
        <p className="text-xs" style={{ color: "#b9c9bc" }}>{picks.length}/10 dipilih · 20 angka ditarik tiap ronde{picks.length >= 5 ? ` · tangkap ${picks.length} semua membayar hingga ${picks.length === 10 ? "8.000×" : picks.length >= 8 ? "2.000×" : picks.length >= 7 ? "1.000×" : picks.length >= 6 ? "400×" : "120×"}` : ""}</p>
      </div>
      {drawn && drawn.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-2" aria-label={`Angka yang ditarik: ${drawn.join(", ")}`}>
          {drawn.map((n) => (
            <span key={n} className="histball anim-ball-drop" style={{ background: picks.includes(n) ? "var(--gold)" : "#31517d", color: picks.includes(n) ? "#171106" : "#f3efe0" }}>{n}</span>
          ))}
        </div>
      )}
      <div className="grid gap-1" style={{ gridTemplateColumns: "repeat(8, minmax(0,1fr))" }} role="group" aria-label="Papan Keno, pilih sampai 10 angka">
        {Array.from({ length: 80 }, (_, i) => i + 1).map((n) => {
          const picked = picks.includes(n);
          const hit = drawn?.includes(n);
          const bg = hit && picked ? "var(--gold)" : hit ? "#31517d" : picked ? "#1d7040" : "rgba(0,0,0,0.25)";
          return (
            <button key={n} type="button" aria-label={`Angka Keno ${n}`} aria-pressed={picked} disabled={locked}
              className={`numcell${settled && hit && picked ? " anim-spot-win" : ""}`} style={{ background: bg, color: picked || hit ? "#f3efe0" : "#b9c9bc", fontWeight: picked || hit ? 800 : 500 }}
              onClick={() => setPicks(picked ? picks.filter((x) => x !== n) : picks.length >= 10 ? picks : [...picks, n])}>
              {n}
            </button>
          );
        })}
      </div>
      {picks.length >= 10 && <p className="text-xs mt-2 font-semibold" style={{ color: "#f3efe0" }}>Maks 10 angka — lepas satu dulu untuk mengganti pilihan.</p>}
      {locked && <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>Pilihan terkunci selama penarikan berjalan — yang diselesaikan server adalah pilihan saat taruhan dipasang.</p>}
      <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>Emas = pilihanmu yang kena · Biru = angka yang ditarik · Hijau = pilihanmu. Tabel bayar penuh dihitung server dari jumlah spot dan tangkapan.</p>
      {picks.length > 0 && (
        <p className="text-xs mt-1" style={{ color: "#b9c9bc" }}>
          Tabel bayar {picks.length} spot:{" "}
          <strong style={{ color: "#f3efe0" }}>
            {({
              1: "1 kena — 3×", 2: "2 kena — 12×", 3: "2 kena — 2× · 3 kena — 32×",
              4: "2 kena — 1× · 3 kena — 9× · 4 kena — 40×", 5: "3 kena — 5× · 4 kena — 20× · 5 kena — 120×",
              6: "3 kena — 2× · 4 kena — 8× · 5 kena — 60× · 6 kena — 400×",
              7: "4 kena — 6× · 5 kena — 32× · 6 kena — 150× · 7 kena — 1.000×",
              8: "4 kena — 3× · 5 kena — 15× · 6 kena — 60× · 7 kena — 400× · 8 kena — 2.000×",
              9: "4 kena — 1× · 5 kena — 7× · 6 kena — 40× · 7 kena — 200× · 8 kena — 1.000× · 9 kena — 4.000×",
              10: "5 kena — 4× · 6 kena — 24× · 7 kena — 100× · 8 kena — 500× · 9 kena — 2.000× · 10 kena — 8.000×",
            } as Record<number, string>)[picks.length] ?? ""}
          </strong>
        </p>
      )}
    </div>
  );
}

// Client mirror of the server's house-way Pai Gow split, for display only —
// the server still sets and settles the real hands.
interface CCard { r: number; s: number }
function parseCard(label: string): CCard {
  const suit = "♠♥♦♣".indexOf(label.slice(-1));
  const rk = label.slice(0, -1);
  const r = rk === "A" ? 14 : rk === "K" ? 13 : rk === "Q" ? 12 : rk === "J" ? 11 : Number(rk);
  return { r, s: suit < 0 ? 0 : suit };
}
function eval5m(hand: CCard[]): number[] {
  const ranks = hand.map((c) => c.r).sort((a, b) => b - a);
  const flush = hand.every((c) => c.s === hand[0]!.s);
  const uniq = [...new Set(ranks)];
  let sh = 0;
  if (uniq.length === 5) {
    if (uniq[0]! - uniq[4]! === 4) sh = uniq[0]!;
    else if (uniq[0] === 14 && uniq[1] === 5) sh = 5;
  }
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  const groups = [...counts.entries()].map(([r, n]) => ({ r, n })).sort((a, b) => b.n - a.n || b.r - a.r);
  if (sh && flush) return [8, sh];
  if (groups[0]!.n === 4) return [7, groups[0]!.r, groups[1]!.r];
  if (groups[0]!.n === 3 && groups[1]!.n === 2) return [6, groups[0]!.r, groups[1]!.r];
  if (flush) return [5, ...ranks];
  if (sh) return [4, sh];
  if (groups[0]!.n === 3) return [3, groups[0]!.r];
  if (groups[0]!.n === 2 && groups[1]!.n === 2) return [2];
  if (groups[0]!.n === 2) return [1];
  return [0];
}
function paiGowPreview(labels: string[]): { high: string[]; low: string[] } {
  const cards = labels.map((label) => ({ label, ...parseCard(label) }));
  const sorted = [...cards].sort((a, b) => b.r - a.r);
  const counts = new Map<number, number>();
  for (const c of sorted) counts.set(c.r, (counts.get(c.r) ?? 0) + 1);
  const pairRank = [...counts.entries()].filter(([, n]) => n >= 2).map(([r]) => r).sort((a, b) => b - a)[0];
  if (pairRank !== undefined && counts.get(pairRank) === 2) {
    const low = sorted.filter((c) => c.r === pairRank);
    const high = sorted.filter((c) => c.r !== pairRank);
    if (eval5m(high)[0]! >= 1) return { high: high.map((c) => c.label), low: low.map((c) => c.label) };
  }
  return { high: sorted.slice(0, 5).map((c) => c.label), low: sorted.slice(5).map((c) => c.label) };
}
function bjTotal(labels: string[]): number {
  let total = 0;
  let aces = 0;
  for (const l of labels) {
    if (l === "🂠") continue;
    const { r } = parseCard(l);
    if (r === 14) { aces++; total += 11; } else total += Math.min(10, r);
  }
  while (total > 21 && aces > 0) { total -= 10; aces--; }
  return total;
}

// Blackjack hand facts for the status line: the dealer's visible up-card
// and its value, the player's total (flagged soft when an ace counts 11),
// and the actions the server will actually accept right now.
function bjInfo(labels: string[]): { total: number; soft: boolean } {
  let hard = 0;
  let aces = 0;
  for (const l of labels) {
    if (l === "🂠") continue;
    const { r } = parseCard(l);
    if (r === 14) { aces++; hard += 1; } else hard += Math.min(10, r);
  }
  if (aces > 0 && hard + 10 <= 21) return { total: hard + 10, soft: true };
  return { total: hard, soft: false };
}

const VP_PAYTABLE: [string, string][] = [
  ["Royal Flush", "800×"], ["Straight Flush", "50×"], ["Empat Sejenis", "25×"], ["Full House", "9×"],
  ["Flush", "6×"], ["Straight", "4×"], ["Tiga Sejenis", "3×"], ["Dua Pasang", "2×"], ["Jacks atau Lebih Baik", "1× (taruhan kembali)"],
];

// The video-poker paytable row a finished hand lands on (display only — the
// server scored and paid the hand).
function vpPaytableRow(labels: string[]): string | null {
  if (labels.length !== 5) return null;
  const cards = labels.map(parseCard);
  const score = eval5m(cards);
  const cat = score[0]!;
  if (cat === 8) return score[1] === 14 ? "Royal Flush" : "Straight Flush";
  if (cat === 7) return "Empat Sejenis";
  if (cat === 6) return "Full House";
  if (cat === 5) return "Flush";
  if (cat === 4) return "Straight";
  if (cat === 3) return "Tiga Sejenis";
  if (cat === 2) return "Dua Pasang";
  if (cat === 1) {
    const counts = new Map<number, number>();
    for (const c of cards) counts.set(c.r, (counts.get(c.r) ?? 0) + 1);
    const pairRank = [...counts.entries()].find(([, n]) => n === 2)?.[0] ?? 0;
    return pairRank >= 11 ? "Jacks atau Lebih Baik" : null;
  }
  return null;
}

function CardHandFelt({ game, hand, holds, setHolds, fx, outcome, settled }: {
  game: HandKey; hand: HandView | null; holds: number[]; setHolds: (h: number[]) => void;
  fx?: { pDelays: Record<number, number>; dDelays: Record<number, number> } | null;
  outcome?: "win" | "lose" | "push" | null; settled?: boolean;
}) {
  const vpRow = game === "videopoker" && settled && hand ? vpPaytableRow(hand.playerCards) : null;
  const paytable = game === "videopoker" ? (
    <div className="rounded-lg px-3 py-2 mb-3" style={{ background: "rgba(0,0,0,0.30)", border: "1px solid var(--gold)" }}>
      <div className="grid grid-cols-3 gap-x-3 gap-y-0.5 text-xs" style={{ color: "#b9c9bc" }}>
        {VP_PAYTABLE.map(([n, p]) => (
          <span key={n} className={vpRow === n ? "anim-spot-win" : undefined} style={vpRow === n ? { background: "var(--gold)", color: "#171106", borderRadius: 4, padding: "0 3px" } : undefined}>
            {n} — <strong style={{ color: vpRow === n ? "#171106" : "#f3efe0" }}>{p}</strong>
          </span>
        ))}
      </div>
    </div>
  ) : null;
  if (!hand) {
    return (
      <div className="text-center py-4">
        {paytable}
        {game === "blackjack" && (
          <>
            <div className="flex justify-center gap-1.5 mb-3" aria-hidden="true">
              {Array.from({ length: 7 }, (_, i) => (
                <span key={i} className="betcircle" style={i === 3 ? { borderColor: "var(--gold-bright)", color: "var(--gold-bright)" } : undefined}>{i === 3 ? "Kamu" : ""}</span>
              ))}
            </div>
            <p className="font-extrabold tracking-wide" style={{ color: "#f3efe0" }}>BLACKJACK DIBAYAR 3:2</p>
            <p className="text-xs mt-1" style={{ color: "#b9c9bc" }}>Satu dek baru tiap tangan · bandar berhenti di semua 17 · gandakan hanya dua kartu pertama · tanpa split/asuransi</p>
          </>
        )}
        {game === "threecard" && (
          <div>
            <p className="font-flavour text-base" style={{ color: "var(--gold-bright)" }}>Tangan Kualifikasi Bandar — Queen atau Lebih Baik</p>
            <div className="flex justify-center gap-4 mt-3" aria-hidden="true">
              {["ANTE", "PLAY"].map((s) => (
                <span key={s} className="betcircle" style={{ width: 58, height: 58, fontSize: 11 }}>{s}</span>
              ))}
            </div>
            <p className="text-xs mt-3" style={{ color: "#b9c9bc" }}>Bonus ante: straight flush 5:1 · tiga sejenis 4:1 · straight 1:1 — dibayar bila kamu main, termasuk saat bandar tidak lolos kualifikasi.</p>
          </div>
        )}
        {game === "caribbean" && (
          <div>
            <p className="text-sm" style={{ color: "#b9c9bc" }}>Lingkaran <strong style={{ color: "#f3efe0" }}>ANTE</strong> di felt · bandar hanya bermain dengan Ace-King atau lebih baik.</p>
            <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>Taruhan naik (raise) membayar: Royal Flush 100:1 · Straight Flush 50:1 · Empat Sejenis 20:1 · Full House 7:1 · Flush 5:1 · Straight 4:1 · Tiga Sejenis 3:1 · Dua Pasang 2:1 · Pasangan / A-K 1:1</p>
          </div>
        )}
        {game === "paigow" && <p className="text-sm" style={{ color: "#b9c9bc" }}>Area split tujuh kartu: lima kartu tangan tinggi, dua kartu tangan rendah — rumah menyusun dengan house way.</p>}
        <p className="font-flavour text-sm mt-3" style={{ color: "#b9c9bc" }}>Pasang taruhanmu di tray, lalu bagikan kartunya.</p>
      </div>
    );
  }
  // The house-way split grouping is shown only once the hand has settled —
  // before Settle the seven cards sit unsplit, exactly as dealt.
  const pgSplit = game === "paigow" && settled ? paiGowPreview(hand.playerCards) : null;
  return (
    <div>
      {paytable}
      <div className={game === "videopoker" ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
        {game !== "videopoker" && (
        <div className={`rounded-lg p-3 min-w-0${settled && outcome === "lose" ? " anim-win-pulse" : ""}`} style={{ background: "rgba(0,0,0,0.22)" }}>
          <p className="text-xs font-bold mb-2 relative" style={{ color: "#b9c9bc", zIndex: 1 }}>BANDAR{game === "blackjack" ? ` — menunjukkan ${bjTotal(hand.dealerCards)}` : ""}</p>
          <div className="flex flex-wrap gap-1 card-row">
            {hand.dealerCards.map((c, i) => <PlayingCard key={`${i}-${c}`} label={c} dealDelay={fx?.dDelays[i]} />)}
          </div>
          {game === "caribbean" && <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>Satu kartu bandar terbuka saat dibagikan; empat lainnya tertutup sampai kamu menaikkan taruhan (raise) atau melipat (fold). Raise membayar hingga 100:1 (royal flush).</p>}
          {game === "paigow" && hand.dealerCards.length === 7 && hand.dealerCards.every((c) => c === "🂠") && (
            <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>Kartu bandar tertutup sampai kamu menekan Settle; split bandar disusun dengan cara rumah saat settle dan terbaca di pesan hasil.</p>
          )}
        </div>
        )}
        <div className={`rounded-lg p-3 min-w-0${settled && outcome === "win" ? " anim-win-pulse" : ""}`} style={{ background: "rgba(0,0,0,0.22)" }}>
          <p className="text-xs font-bold mb-2 relative" style={{ color: "#b9c9bc", zIndex: 1, overflowWrap: "break-word" }}>{pgSplit ? "SPLIT CARA RUMAH — HASIL SETTLE" : game === "blackjack" ? `KARTUMU — total ${bjTotal(hand.playerCards)}` : "KARTUMU"}</p>
          {pgSplit ? (
            <div className="grid gap-2">
              <div>
                <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>TANGAN TINGGI (5)</p>
                <div className="flex flex-wrap gap-1 mt-1 card-row">{pgSplit.high.map((c, i) => <PlayingCard key={`${i}-${c}`} label={c} dealDelay={fx?.pDelays[hand.playerCards.indexOf(c)]} />)}</div>
              </div>
              <div>
                <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>TANGAN RENDAH (2)</p>
                <div className="flex flex-wrap gap-1 mt-1 card-row">{pgSplit.low.map((c, i) => <PlayingCard key={`${i}-${c}`} label={c} dealDelay={fx?.pDelays[hand.playerCards.indexOf(c)]} />)}</div>
              </div>
              <p className="text-xs" style={{ color: "#b9c9bc" }}>Beginilah server menyusun kartumu (cara rumah) saat settle; hasil menang/kalah per tangan terbaca di pesan hasil.</p>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1 card-row">
              {hand.playerCards.map((c, i) => <PlayingCard key={`${i}-${c}`} label={c} held={game === "videopoker" && holds.includes(i)} dealDelay={fx?.pDelays[i]} />)}
            </div>
          )}
          {game === "paigow" && !pgSplit && (
            <p className="text-xs mt-2 leading-relaxed" style={{ color: "#b9c9bc", overflowWrap: "break-word" }}>
              Bandar menyusun kedua tangan dengan cara rumah — ketuk Settle untuk membandingkan tangan tinggi dan tangan rendahmu dengan milik bandar.
            </p>
          )}
          {game === "videopoker" && (
            <div className="flex flex-wrap gap-1 mt-2">
              {hand.playerCards.map((c, i) => (
                <button key={i} type="button" className="btn btn-sm" aria-pressed={holds.includes(i)}
                  style={holds.includes(i) ? { background: "var(--gold)", color: "#171106" } : { background: "transparent", color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }}
                  onClick={() => setHolds(holds.includes(i) ? holds.filter((h) => h !== i) : [...holds, i])}>
                  {holds.includes(i) ? `TAHAN ${c}` : `Tahan ${c}`}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {game === "blackjack" && (() => {
        const upCard = hand.dealerCards.find((c) => c !== "🂠");
        const up = upCard ? bjInfo([upCard]) : null;
        const mine = bjInfo(hand.playerCards);
        const dealerFull = bjInfo(hand.dealerCards.filter((c) => c !== "🂠"));
        return (
          <p role="status" className="text-xs mt-2 text-center font-semibold" style={{ color: "#f3efe0" }}>
            {settled
              ? `Status: tangan selesai — bandar ${dealerFull.total}, kartumu ${mine.total}${mine.soft ? " (lunak)" : ""}.`
              : `Status: bandar menunjukkan ${upCard ?? "—"} (nilai ${up?.total ?? "—"}) · kartumu total ${mine.total}${mine.soft ? " (lunak — As bernilai 11)" : ""} · aksi tersedia: Tambah kartu, Berhenti${hand.playerCards.length === 2 ? ", Gandakan" : ""}.`}
          </p>
        );
      })()}
      {game === "threecard" && <p className="text-xs mt-2 text-center" style={{ color: "#b9c9bc" }}>Spot ANTE terpasang · PLAY menyamai ante · bonus ante: straight flush 5:1, tiga sejenis 4:1, straight 1:1.</p>}
      {game === "caribbean" && <p className="text-xs mt-2 text-center" style={{ color: "#b9c9bc" }}>Spot ANTE terpasang · NAIKKAN (raise) = 2× ante · LIPAT (fold) menyerahkan ante · bandar kualifikasi dengan Ace-King atau lebih baik.</p>}
    </div>
  );
}

// ---------------- the floor ----------------

export function CasinoPanel({ world, act, onTableSwitch, onWalletFreeze, racingSignal = 0 }: { world: World; act: Act; onTableSwitch?: () => void; onWalletFreeze?: (frozen: boolean) => void; racingSignal?: number }) {
  const token = useToken();
  const me = world.me;
  const [buyAmt, setBuyAmt] = useState(100);
  const [cashAmt, setCashAmt] = useState(0); // 0 = semua chip
  // Two-step confirmations for the two irreversible wallet actions:
  // cashing out (10% tax is taken the moment it lands) and Tutup Kasino
  // (a 24-hour self-exclusion lock that cannot be undone).
  const [confirmAction, setConfirmAction] = useState<"cashout" | "exclude" | null>(null);
  const [bet, setBet] = useState(25);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [kenoPicks, setKenoPicks] = useState<number[]>([]);
  const [hand, setHand] = useState<HandView | null>(null);
  const [handGame, setHandGame] = useState<string>("");
  const [holds, setHolds] = useState<number[]>([]);
  const [lastResult, setLastResult] = useState<string>("");
  const [active, setActive] = useState<PvcKey | null>(null);
  const [category, setCategory] = useState<"semua" | "kartu" | "roda" | "angka">("semua");
  const catStripRef = useRef<HTMLDivElement>(null);
  const [catOverflow, setCatOverflow] = useState(false);
  const measureCatStrip = () => {
    const el = catStripRef.current;
    if (!el) return;
    setCatOverflow(el.scrollWidth > el.clientWidth + 1 && el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  };
  useEffect(() => {
    measureCatStrip();
    window.addEventListener("resize", measureCatStrip);
    return () => window.removeEventListener("resize", measureCatStrip);
  });
  const histKey = `casino-history-${me.id}`;
  const roundsKey = `casino-rounds-${me.id}`;
  const [history, setHistory] = useState<Record<string, HistEntry[]>>(() => {
    try { return JSON.parse(localStorage.getItem(histKey) ?? "{}") as Record<string, HistEntry[]>; } catch { return {}; }
  });
  const [lastData, setLastData] = useState<Record<string, Record<string, unknown>>>({});
  const [rounds, setRounds] = useState<Record<string, number>>(() => {
    try { return JSON.parse(localStorage.getItem(roundsKey) ?? "{}") as Record<string, number>; } catch { return {}; }
  });
  useEffect(() => { try { localStorage.setItem(histKey, JSON.stringify(history)); } catch { /* session only */ } }, [history, histKey]);
  useEffect(() => { try { localStorage.setItem(roundsKey, JSON.stringify(rounds)); } catch { /* session only */ } }, [rounds, roundsKey]);
  const [lastNet, setLastNet] = useState<number | null>(null);
  // The persistent "Hasil terakhir" line: the last settled result at the
  // table you are sitting at (game, stake, outcome, payout — all from the
  // server's response). It survives until the next result replaces it and
  // is cleared when you switch or leave a table.
  const [lastOutcome, setLastOutcome] = useState<{ game: string; gameKey: string; bet: number; payout: number; net: number; text: string } | null>(null);
  const [handBet, setHandBet] = useState(0);

  // ---- reveal sequencer state ----
  const reduced = useReducedMotion();
  const [animating, setAnimating] = useState(false);
  // Single-flight from the CLICK (before any await): a second tap during
  // server latency can never send a duplicate bet/hand. Released only at
  // commit (reveal end) or on error / non-done hand response.
  const inFlightRef = useRef(false);
  const [inFlight, setInFlight] = useState(false);
  const [frozenChips, setFrozenChips] = useState<number | null>(null);
  const suppressNoticeRef = useRef(false);
  const tableGenRef = useRef(0);
  const [dealerNod, setDealerNod] = useState(0);
  const [chipFx, setChipFx] = useState<{ dir: "spot" | "player" | "dealer"; k: number } | null>(null);
  const [calloutSeq, setCalloutSeq] = useState(0);
  const [justSettled, setJustSettled] = useState<string>("");
  const [settledHandGame, setSettledHandGame] = useState("");
  const [handOutcome, setHandOutcome] = useState<"win" | "lose" | "push" | null>(null);
  const [handFx, setHandFx] = useState<{ pDelays: Record<number, number>; dDelays: Record<number, number> } | null>(null);
  const [bacShown, setBacShown] = useState<{ p: number; b: number } | null>(null);
  const [koprokFx, setKoprokFx] = useState<{ faces: number[]; locked: number } | null>(null);
  const [wheelFx, setWheelFx] = useState<WheelFx>({ rot: 0, ballRot: 0, spinning: false, dropped: false });
  // Roulette 3D stage: the settled server result handed to the stage for its
  // ball animation, a skip counter for tap-to-fast-forward, and the stage
  // load status ("failed" = WebGL unavailable, 2D wheel fallback). The spin
  // button waits for "ready"/"failed" so a spin can never start before the
  // stage can animate it.
  const [rouletteSpin, setRouletteSpin] = useState<RouletteSpinRequest | null>(null);
  const [rouletteSkipSeq, setRouletteSkipSeq] = useState(0);
  const [rouletteStage, setRouletteStage] = useState<"loading" | "ready" | "failed">("loading");
  const rouletteSpinSeqRef = useRef(0);
  // Prototype table state: chips physically placed on spots. bets maps a
  // server choice ("n:7", "red", "dozen:2", "col:3", "sector:voisins"…) to
  // the stack sitting there; placements is the tap order for undo. After a
  // spin settles the chips stay on the table (SPIN repeats them, a fresh
  // placement sweeps the table first) — settled marks that state.
  const [rouletteBets, setRouletteBets] = useState<Record<string, RouletteBetSpot>>({});
  const [roulettePlacements, setRoulettePlacements] = useState<{ choice: string; denom: number }[]>([]);
  const [rouletteChip, setRouletteChip] = useState(25);
  const [rouletteSettled, setRouletteSettled] = useState(false);
  const [rouletteWon, setRouletteWon] = useState<string[]>([]);
  const [rouletteNotice, setRouletteNotice] = useState("");
  const rouletteTotal = Object.values(rouletteBets).reduce((t, b) => t + b.amount, 0);

  const [slotFx, setSlotFx] = useState<{ faces: string[]; stopped: number } | null>(null);
  const [slotTease, setSlotTease] = useState(false);
  const [crapsFx, setCrapsFx] = useState<{ shown: number; faces: [number, number]; tumbling: boolean } | null>(null);
  const [kenoFx, setKenoFx] = useState<{ shown: number; drawn: number[] } | null>(null);
  const timersRef = useRef<number[]>([]);
  const finishRef = useRef<(() => void) | null>(null);
  const histIdRef = useRef(0);

  // The chip wallet renders ONLY the server snapshot's chip value — the
  // same number the page header shows. It is never interpolated, frozen, or
  // otherwise computed on the client (an earlier build animated it and the
  // count diverged into huge negative numbers), and the guard below means
  // it can never render a negative balance. Buy/cash-out go through act(),
  // which invalidates the world query, so the snapshot is refetched before
  // the wallet repaints.
  // Optimistic wallet: the moment a bet is placed, the stake leaves the
  // displayed wallet — the player never watches a stale balance through
  // a 1.5 s reveal while the server has already taken the chip. The
  // optimistic value is cleared when the settled result commits (the
  // act() invalidation refetches the true snapshot), and it is clamped
  // so the wallet can never render a negative figure.
  // No optimistic wallet: the displayed balance is ALWAYS the server
  // snapshot (me.chips), identical to the page header, clamped at 0.
  // Frozen during flight/reveal at the pre-bet snapshot so the 2.5s poll
  // cannot spoil the outcome; at rest this is exactly the server value.
  const chipsShown = Math.max(0, frozenChips ?? me.chips);
  const beginFlight = (): boolean => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    setInFlight(true);
    setFrozenChips(me.chips);
    onWalletFreeze?.(true);
    return true;
  };
  const endFlight = () => {
    inFlightRef.current = false;
    setInFlight(false);
    setFrozenChips(null);
    onWalletFreeze?.(false);
  };
  // Commit path for every casino result: unfreezes the wallet exactly when
  // the result lands, and honours notice suppression on table switch.
  const commitAct = (r: { message: string }) => {
    const suppress = suppressNoticeRef.current;
    suppressNoticeRef.current = false;
    endFlight();
    act(async () => r, { suppressNotice: suppress });
  };

  const clearTimers = () => {
    timersRef.current.forEach((t) => window.clearTimeout(t));
    timersRef.current = [];
  };
  const later = (fn: () => void, ms: number) => {
    timersRef.current.push(window.setTimeout(fn, ms));
  };
  useEffect(() => () => clearTimers(), []);
  // Run 27 C1: WebGL context loss mid-spin commits the server result
  // immediately (2D fallback shows the number) instead of locking
  // wallet/history until the 6.8s 3D timer.
  useEffect(() => {
    if (rouletteStage === "failed" && finishRef.current) {
      const t = window.setTimeout(() => finishRef.current?.(), 300);
      return () => window.clearTimeout(t);
    }
  }, [rouletteStage]);

  // Runs one reveal: flies the bet chip to the spot and commits the
  // settled result when the sequence ends (or instantly, under reduced
  // motion). The wallet display is frozen at the pre-bet snapshot for the
  // whole flight+reveal (beginFlight) and unfreezes at commit, so the poll
  // never spoils the outcome. Tapping the felt fast-forwards via
  // skipReveal — always to the same settled result.
  const beginReveal = (durationMs: number, finish: () => void) => {
    clearTimers();
    setDealerNod((n) => n + 1);
    setChipFx({ dir: "spot", k: Date.now() });
    if (reduced) {
      finish();
      return;
    }
    setAnimating(true);
    finishRef.current = () => {
      clearTimers();
      finishRef.current = null;
      setAnimating(false);
      finish();
    };
    later(() => finishRef.current?.(), durationMs);
  };
  const skipReveal = () => {
    // Fast-forward the 3D ball to its settled pocket in the same tap that
    // commits the result — banner, tower and wallet land together.
    setRouletteSkipSeq((s) => s + 1);
    finishRef.current?.();
  };
  const settleChipFx = (net: number) => {
    setChipFx({ dir: net >= 0 ? "player" : "dealer", k: Date.now() });
    window.setTimeout(() => setChipFx(null), 900);
  };

  const placeRouletteBet = (choice: string) => {
    if (animating || inFlight) return;
    const baseBets = rouletteSettled ? {} : rouletteBets;
    const basePlacements = rouletteSettled ? [] : roulettePlacements;
    const baseTotal = Object.values(baseBets).reduce((t, b) => t + b.amount, 0);
    if (baseTotal + rouletteChip > 2000) {
      setRouletteNotice(`Chip ${rouletteChip} tidak terpasang: total taruhan ${fmt(baseTotal)} + ${rouletteChip} melewati batas maks meja 2.000 chip.`);
      return;
    }
    if (baseTotal + rouletteChip > chipsShown) {
      setRouletteNotice(`Chip ${rouletteChip} tidak terpasang: total taruhan ${fmt(baseTotal + rouletteChip)} melewati saldo chipmu ${fmt(chipsShown)}. Beli chip dengan gold di atas.`);
      return;
    }
    const prev = baseBets[choice];
    setRouletteBets({
      ...baseBets,
      [choice]: { amount: (prev?.amount ?? 0) + rouletteChip, chips: [...(prev?.chips ?? []), rouletteChip] },
    });
    setRoulettePlacements([...basePlacements, { choice, denom: rouletteChip }]);
    setRouletteSettled(false);
    setRouletteWon([]);
    setRouletteNotice("");
    setJustSettled("");
  };
  const clearRouletteBets = () => {
    if (animating || inFlight) return;
    setRouletteBets({});
    setRoulettePlacements([]);
    setRouletteSettled(false);
    setRouletteWon([]);
    setRouletteNotice("Taruhan dibersihkan — meja kosong.");
    setJustSettled("");
  };
  const undoRouletteBet = () => {
    if (animating || inFlight || roulettePlacements.length === 0) return;
    const last = roulettePlacements[roulettePlacements.length - 1]!;
    const spot = rouletteBets[last.choice];
    const next = { ...rouletteBets };
    if (spot && spot.amount > last.denom) {
      next[last.choice] = { amount: spot.amount - last.denom, chips: spot.chips.slice(0, -1) };
    } else {
      delete next[last.choice];
    }
    setRouletteBets(next);
    setRoulettePlacements(roulettePlacements.slice(0, -1));
    setRouletteSettled(false);
    setRouletteWon([]);
    setRouletteNotice("");
  };

  const pushHistory = (game: string, entry: Omit<HistEntry, "id">) => {
    histIdRef.current += 1;
    const withId: HistEntry = { ...entry, id: histIdRef.current };
    setHistory((h) => ({ ...h, [game]: [withId, ...(h[game] ?? [])].slice(0, 30) }));
    setRounds((r) => ({ ...r, [game]: (r[game] ?? 0) + 1 }));
  };

  const playOneShot = (meta: GameMeta) => {
    if (animating || !beginFlight()) return;
    const gen = tableGenRef.current;
    const game = meta.key as OneShotKey;
    const choice = choices[game] ?? ONE_SHOT_CHOICES[game][0]!.value;
    // Roulette places chips on several spots at once (prototype table):
    // the stake is the total placed and every covered spot goes to the
    // server, which settles them all against its one drawn number.
    const rouletteChoices = game === "roulette" ? Object.keys(rouletteBets) : [];
    const betNow = game === "roulette" ? rouletteTotal : bet;
    const stageAtClick = rouletteStage;
    void (async () => {
      let r: { ok: true; message: string; payout: number; net: number; data: Record<string, unknown> };
      try {
        r = game === "roulette"
          ? await api.casinoRouletteSpin({
              token,
              bets: Object.entries(rouletteBets).map(([c, spot]) => ({ choice: c, amount: spot.amount })),
            })
          : await api.casinoPlay({ token, game, bet: betNow, choice, picks: game === "keno" ? kenoPicks : [] });
      } catch (e) {
        endFlight();
        act(async () => { throw e; }, { suppressNotice: gen !== tableGenRef.current });
        return;
      }
      if (gen !== tableGenRef.current) {
        // Switched tables while the bet was in flight: record history
        // silently, never paint the old table's reveal/notice here.
        // Run 27 C1: history keeps the server number even when the
        // table was switched mid-spin.
        pushHistory(game, { text: r.message, net: r.net, tone: r.net > 0 ? "win" : r.net < 0 ? "lose" : "push", num: typeof (r.data as Record<string, unknown>)?.number === "number" ? (r.data as Record<string, unknown>).number as number : undefined });
        if (game === "roulette") setRouletteSettled(true);
        endFlight();
        act(async () => r, { suppressNotice: true });
        return;
      }
      const data = r.data as Record<string, unknown>;
      const commit = (withData: boolean) => {
        if (withData) setLastData((d) => ({ ...d, [game]: data }));
        setLastResult(r.message);
        setLastNet(r.net);
        setLastOutcome({ game: meta.name, gameKey: meta.key, bet: betNow, payout: r.payout, net: r.net, text: r.message });
        setCalloutSeq((s) => s + 1);
        setJustSettled(game);
        if (game === "roulette") {
          const results = (data.results as { choice: string; payout: number }[] | undefined) ?? [];
          setRouletteWon(results.filter((x) => x.payout > 0).map((x) => x.choice));
          setRouletteSettled(true);
        }
        // The 3D ceremony already slides chips tower-bank <-> player; the
        // 2D chip flight would double it. Fallback 2D keeps the flight.
        if (!(game === "roulette" && stageAtClick === "ready")) settleChipFx(r.net);
        pushHistory(game, {
          text: r.message,
          net: r.net,
          tone: r.net > 0 ? "win" : r.net < 0 ? "lose" : "push",
          num: typeof data.number === "number" ? data.number : undefined,
          side: typeof data.winner === "string" ? data.winner : undefined,
        });
        commitAct(r);
      };
      setJustSettled("");
      if (reduced) {
        if (game === "roulette") {
          const n = typeof data.number === "number" ? data.number : 0;
          const idx = Math.max(0, WHEEL_ORDER.indexOf(n));
          const target = -idx * (360 / 37);
          setWheelFx((w) => {
            const rel = ((target - w.rot) % 360 + 360) % 360;
            const d = ((w.ballRot) % 360 + 360) % 360; // ball ends at the top (0°), where the disc rotated the winning pocket
            return { rot: w.rot + rel, ballRot: w.ballRot - d, spinning: false, dropped: true };
          });
          // Static overhead camera; the stage seats the ball straight in
          // the server pocket and shows the banner.
          rouletteSpinSeqRef.current += 1;
          setRouletteSpin({ seq: rouletteSpinSeqRef.current, number: n, bet: betNow, payout: r.payout, net: r.net, choices: rouletteChoices });
        }
        commit(true);
        return;
      }
      switch (game) {
        case "koprok": {
          const target = (data.dice as number[] | undefined) ?? [1, 1, 1];
          // Tumbling faces start from a random throw — never a fixed
          // 6-6-6, which would read as a settled triple mid-animation.
          setKoprokFx({ faces: [1 + Math.floor(Math.random() * 6), 1 + Math.floor(Math.random() * 6), 1 + Math.floor(Math.random() * 6)], locked: 0 });
          beginReveal(1550, () => { setKoprokFx(null); commit(true); });
          const iv = window.setInterval(() => {
            setKoprokFx((fx) => (fx ? { ...fx, faces: fx.faces.map((f, i) => (i < fx.locked ? f : 1 + Math.floor(Math.random() * 6))) } : fx));
          }, 90);
          timersRef.current.push(iv);
          later(() => setKoprokFx((fx) => (fx ? { faces: [target[0]!, fx.faces[1]!, fx.faces[2]!], locked: 1 } : fx)), 620);
          later(() => setKoprokFx((fx) => (fx ? { faces: [target[0]!, target[1]!, fx.faces[2]!], locked: 2 } : fx)), 950);
          later(() => {
            window.clearInterval(iv);
            setKoprokFx((fx) => (fx ? { faces: [target[0]!, target[1]!, target[2]!], locked: 3 } : fx));
          }, 1280);
          break;
        }
        case "roulette": {
          const n = typeof data.number === "number" ? data.number : 0;
          const idx = Math.max(0, WHEEL_ORDER.indexOf(n));
          const target = -idx * (360 / 37);
          setWheelFx((w) => {
            const rel = ((target - w.rot) % 360 + 360) % 360;
            const d = ((w.ballRot) % 360 + 360) % 360; // ball ends at the top (0°), where the disc rotated the winning pocket
            return { rot: w.rot + 5 * 360 + rel, ballRot: w.ballRot - 6 * 360 - d, spinning: true, dropped: false };
          });
          // The 3D stage animates the ball into the server's pocket over
          // ROULETTE_SPIN_MS; the wallet stays frozen until that reveal
          // commits. WebGL fallback keeps the 2.4 s 2D reveal.
          rouletteSpinSeqRef.current += 1;
          setRouletteSpin({ seq: rouletteSpinSeqRef.current, number: n, bet: betNow, payout: r.payout, net: r.net, choices: rouletteChoices });
          const revealMs = stageAtClick === "ready" ? ROULETTE_SPIN_MS : 2400;
          beginReveal(revealMs, () => {
            setWheelFx((w) => ({ ...w, spinning: false }));
            commit(true);
          });
          later(() => setWheelFx((w) => ({ ...w, dropped: true })), revealMs - 400);
          break;
        }
        case "baccarat": {
          const pLen = ((data.player as string[] | undefined) ?? []).length;
          const bLen = ((data.banker as string[] | undefined) ?? []).length;
          setLastData((d) => ({ ...d, [game]: data }));
          setBacShown({ p: 0, b: 0 });
          beginReveal(1500, () => { setBacShown(null); commit(false); });
          later(() => setBacShown({ p: 1, b: 0 }), 100);
          later(() => setBacShown({ p: 1, b: 1 }), 280);
          later(() => setBacShown({ p: 2, b: 1 }), 460);
          later(() => setBacShown({ p: 2, b: 2 }), 640);
          if (pLen > 2) later(() => setBacShown((s) => ({ p: 3, b: s?.b ?? 2 })), 900);
          if (bLen > 2) later(() => setBacShown({ p: pLen, b: 3 }), 1150);
          break;
        }
        case "slots": {
          const target = (data.reels as string[] | undefined) ?? ["cherry", "cherry", "cherry"];
          const SYMS = ["cherry", "lemon", "bell", "grape", "star", "seven"];
          const nearMiss = target[0] === target[1] && target[2] !== target[0];
          setSlotTease(nearMiss);
          setSlotFx({ faces: [SYMS[0]!, SYMS[1]!, SYMS[2]!], stopped: 0 });
          beginReveal(nearMiss ? 2300 : 1900, () => { setSlotFx(null); setSlotTease(false); commit(true); });
          const iv = window.setInterval(() => {
            setSlotFx((fx) => (fx ? { ...fx, faces: fx.faces.map((f, i) => (i >= fx.stopped ? SYMS[Math.floor(Math.random() * SYMS.length)]! : f)) } : fx));
          }, 75);
          timersRef.current.push(iv);
          later(() => setSlotFx((fx) => (fx ? { ...fx, faces: [target[0]!, fx.faces[1]!, fx.faces[2]!], stopped: 1 } : fx)), 650);
          later(() => setSlotFx((fx) => (fx ? { ...fx, faces: [target[0]!, target[1]!, fx.faces[2]!], stopped: 2 } : fx)), 1150);
          later(() => {
            window.clearInterval(iv);
            setSlotFx((fx) => (fx ? { faces: [target[0]!, target[1]!, target[2]!], stopped: 3 } : fx));
          }, nearMiss ? 2050 : 1650);
          break;
        }
        case "craps": {
          const rolls = (data.rolls as number[] | undefined) ?? [];
          const faces = (data.diceFaces as [number, number][] | undefined) ?? [];
          setLastData((d) => ({ ...d, [game]: data }));
          setCrapsFx({ shown: 0, faces: faces[0] ?? [3, 4], tumbling: true });
          const stepMs = Math.max(120, Math.min(240, Math.floor(1500 / Math.max(1, rolls.length))));
          beginReveal(450 + rolls.length * stepMs + 350, () => { setCrapsFx(null); commit(false); });
          const iv = window.setInterval(() => {
            setCrapsFx((fx) => (fx && fx.shown === 0 ? { ...fx, faces: [1 + Math.floor(Math.random() * 6), 1 + Math.floor(Math.random() * 6)] } : fx));
          }, 90);
          timersRef.current.push(iv);
          later(() => window.clearInterval(iv), 460);
          rolls.forEach((_, i) => {
            later(() => setCrapsFx({ shown: i + 1, faces: faces[i] ?? [3, 4], tumbling: false }), 450 + i * stepMs);
          });
          break;
        }
        case "keno": {
          const drawnNums = (data.drawn as number[] | undefined) ?? [];
          setKenoFx({ shown: 0, drawn: drawnNums });
          beginReveal(120 + drawnNums.length * 85 + 350, () => { setKenoFx(null); commit(true); });
          drawnNums.forEach((_, i) => {
            later(() => setKenoFx((fx) => (fx ? { ...fx, shown: i + 1 } : fx)), 120 + i * 85);
          });
          break;
        }
      }
    })();
  };

  // Deal/draw animation delays for a hand transition: a fresh deal staggers
  // every card; afterwards only changed or new cards fly in (the blackjack
  // hole card flipping face-up counts as changed), dealer cards slower.
  const computeHandFx = (prev: HandView | null, next: HandView): { pDelays: Record<number, number>; dDelays: Record<number, number> } => {
    const pDelays: Record<number, number> = {};
    const dDelays: Record<number, number> = {};
    if (!prev) {
      next.playerCards.forEach((_, i) => { pDelays[i] = i * 115; });
      next.dealerCards.forEach((_, j) => { dDelays[j] = 60 + j * 115; });
      return { pDelays, dDelays };
    }
    let k = 0;
    next.playerCards.forEach((c, i) => {
      if (prev.playerCards[i] !== c) { pDelays[i] = k * 140; k += 1; }
    });
    let m = 0;
    next.dealerCards.forEach((c, j) => {
      if (prev.dealerCards[j] !== c) { dDelays[j] = 200 + m * 180; m += 1; }
    });
    return { pDelays, dDelays };
  };

  const startHandGame = (meta: GameMeta) => {
    if (animating || !beginFlight()) return;
    const gen = tableGenRef.current;
    const g = meta.key as HandKey;
    const betNow = bet;
    setHandBet(betNow);
    void (async () => {
      let r: Awaited<ReturnType<typeof api.casinoStartHand>>;
      try {
        r = await api.casinoStartHand({ token, game: g, bet: betNow });
      } catch (e) {
        endFlight();
        act(async () => { throw e; }, { suppressNotice: gen !== tableGenRef.current });
        return;
      }
      if (gen !== tableGenRef.current) {
        // Switched during the deal: the open hand stays on the server and
        // surfaces via the orphan Lanjutkan/Batalkan banner; a settled
        // hand is recorded in history only.
        if (r.done) pushHistory(g, { text: r.message, net: r.net, tone: r.net > 0 ? "win" : r.net < 0 ? "lose" : "push" });
        endFlight();
        act(async () => r, { suppressNotice: true });
        return;
      }
      const nextHand = r.hand as HandView | null;
      setHandFx(nextHand ? computeHandFx(null, nextHand) : null);
      setHand(nextHand);
      setHolds([]);
      setLastNet(null);
      setHandOutcome(null);
      if (r.done) {
        // Show the final hand on the felt for the whole reveal; the outcome
        // (pulse, callout, history) only lands when the reveal commits.
        setSettledHandGame(g);
        const outcome = r.net > 0 ? "win" : r.net < 0 ? "lose" : "push";
        const commit = () => {
          setHandOutcome(outcome);
          setCalloutSeq((s) => s + 1);
          setLastNet(r.net);
          setLastResult(r.message);
          setLastOutcome({ game: meta.name, gameKey: meta.key, bet: betNow, payout: r.payout, net: r.net, text: r.message });
          settleChipFx(r.net);
          pushHistory(g, { text: r.message, net: r.net, tone: outcome });
          commitAct(r);
        };
        if (reduced) commit();
        else beginReveal(1400, commit);
      } else {
        setSettledHandGame("");
        setHandGame(g);
        setLastResult(r.message);
        commitAct(r);
      }
    })();
  };

  const actHandGame = (action: string) => {
    if (animating || !beginFlight()) return;
    const gen = tableGenRef.current;
    const g = handGame as HandKey;
    const prevHand = hand;
    const holdsNow = holds;
    void (async () => {
      let r: Awaited<ReturnType<typeof api.casinoActHand>>;
      try {
        r = await api.casinoActHand({ token, action, holds: holdsNow });
      } catch (e) {
        endFlight();
        act(async () => { throw e; }, { suppressNotice: gen !== tableGenRef.current });
        return;
      }
      if (gen !== tableGenRef.current) {
        if (r.done) pushHistory(g, { text: r.message, net: r.net, tone: r.net > 0 ? "win" : r.net < 0 ? "lose" : "push" });
        endFlight();
        act(async () => r, { suppressNotice: true });
        return;
      }
      const nextHand = r.hand as HandView | null;
      const fx = nextHand ? computeHandFx(prevHand, nextHand) : null;
      setHandFx(fx);
      setHand(nextHand);
      if (r.done) {
        setHandGame("");
        setSettledHandGame(g);
        const dealerChanged = fx ? Object.keys(fx.dDelays).length : 0;
        const playerChanged = fx ? Object.keys(fx.pDelays).length : 0;
        const outcome: "win" | "lose" | "push" = r.net > 0 ? "win" : r.net < 0 ? "lose" : "push";
        const commit = () => {
          setHandOutcome(outcome);
          setCalloutSeq((s) => s + 1);
          setLastNet(r.net);
          setLastResult(r.message);
          setLastOutcome({ game: GAMES.find((x) => x.key === g)?.name ?? g, gameKey: g, bet: r.payout - r.net, payout: r.payout, net: r.net, text: r.message });
          settleChipFx(r.net);
          pushHistory(g, { text: r.message, net: r.net, tone: outcome });
          commitAct(r);
        };
        if (reduced) commit();
        else beginReveal(600 + dealerChanged * 180 + playerChanged * 140, commit);
      } else {
        setLastResult(r.message);
        commitAct(r);
      }
    })();
  };

  // Switching tables (or leaving to the lobby) kills every in-flight
  // reveal: timers cleared, the finish callback dropped, and the previous
  // table's result banner cleared so it can never leak into the next table.
  const resetReveal = () => {
    // A settled result ALWAYS commits (history, rounds) before any
    // table-switch reset — switching mid-reveal can never drop it. Its
    // notice is suppressed: commitAct runs in a microtask after the
    // synchronous onTableSwitch clear, so without suppression the old
    // table's result would leak into the new table/lobby.
    tableGenRef.current += 1;
    const pendingFinish = finishRef.current;
    if (pendingFinish) {
      suppressNoticeRef.current = true;
      pendingFinish();
      suppressNoticeRef.current = false;
    }
    clearTimers();
    finishRef.current = null;
    setAnimating(false);
    setChipFx(null);
    setKoprokFx(null);
    setSlotFx(null);
    setSlotTease(false);
    setCrapsFx(null);
    setKenoFx(null);
    setBacShown(null);
    setWheelFx((w) => ({ ...w, spinning: false }));
    // A settled spin request never replays on the next table open.
    setRouletteSpin(null);
  };

  const openTable = (meta: GameMeta) => {
    resetReveal();
    onTableSwitch?.();
    if (meta.key === "roulette") setRouletteStage("loading");
    setActive(meta.key);
    // True per-table reset: every table opens at ITS OWN default stake
    // (the table minimum), never at whatever the previous table left in
    // the shared bet box — and this game's history strip starts empty,
    // so a new table never shows the old table's hands.
    setBet(meta.min);
    // History and rounds persist across table switches (per-citizen
    // sessionStorage); the last outcome belongs to the old table and clears.
    setLastOutcome(null);
    setLastResult("");
    setLastNet(null);
    setHandFx(null);
    setJustSettled("");
  };

  const [localOrphan, setLocalOrphan] = useState<{ game: string; bet: number; wagered: number; expiresAt: number | null; hand: HandView } | null>(null);
  const [showRacing, setShowRacing] = useState(false);
  useEffect(() => {
    if (racingSignal > 0) setShowRacing(true);
  }, [racingSignal]);
  const closeTable = () => {
    resetReveal();
    onTableSwitch?.();
    if (handGame && hand) {
      // Mid-hand close: hand the open hand to the orphan banner right away
      // (server snapshot casinoHand is the authority and replaces this local
      // copy on the next poll) so the lobby is never dead-ended.
      setLocalOrphan({ game: handGame, bet: handBet, wagered: world.casinoHand?.wagered ?? handBet, expiresAt: world.casinoHand?.expiresAt ?? null, hand });
      setHand(null);
      setHandGame("");
      setHolds([]);
    }
    setLastOutcome(null);
    setLastResult("");
    setLastNet(null);
    setActive(null);
  };

  // A hand left open on the server (reload, closed tab) rides in the world
  // snapshot as world.casinoHand. It is never silently overwritten: the
  // panel offers Lanjutkan (restore it onto its table) or Batalkan (the
  // server refunds every chip wagered on it).
  const orphan = world.casinoHand ?? localOrphan;
  const orphanMeta = orphan ? GAMES.find((g) => g.key === orphan.game) ?? null : null;
  const orphanPending = !!orphan && handGame !== orphan.game && settledHandGame !== orphan.game;
  const orphanReason = orphanPending && orphanMeta
    ? `Nonaktif: tangan ${orphanMeta.name} kamu belum selesai (${fmt(orphan?.wagered ?? 0)} chip dipertaruhkan) — tekan Lanjutkan tangan atau Batalkan di banner di atas dulu. Server juga menolak meja dan permainan lain selama tangan itu terbuka.`
    : null;
  // A resumed/running PvC hand is no longer an orphan, but the server still
  // rejects PvP entry/play while that hand row is open — mirror it here so
  // Duduk/Buka meja never look enabled only to fail on the server.
  const activeHandMeta = handGame ? GAMES.find((g) => g.key === handGame) ?? null : null;
  const pvpGateReason = orphanReason ?? (handGame && hand
    ? `Nonaktif: tangan ${activeHandMeta?.name ?? handGame} kamu sedang berjalan di mejanya — selesaikan atau batalkan tangan itu dulu. Server juga menolak meja PvP selama tangan itu terbuka.`
    : null);
  const orphanBannerRef = useRef<HTMLDivElement>(null);
  const orphanFocusKey = orphanPending && orphan ? `${orphan.game}-${orphan.bet}-${orphan.wagered}` : "";
  useEffect(() => {
    if (!orphanFocusKey) return;
    const t = window.setTimeout(() => {
      orphanBannerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      orphanBannerRef.current?.focus({ preventScroll: true });
    }, 60);
    return () => window.clearTimeout(t);
  }, [orphanFocusKey]);
  const resumeOrphan = () => {
    if (!orphan || !orphanMeta) return;
    setLocalOrphan(null);
    openTable(orphanMeta);
    setHand(orphan.hand as HandView);
    setHandGame(orphan.game);
    setHandBet(orphan.bet);
    setHolds([]);
    setHandFx(null);
    setSettledHandGame("");
    setHandOutcome(null);
    setLastResult("");
  };

  const activeMeta = GAMES.find((g) => g.key === active) ?? null;
  const activeHist = active ? history[active] ?? [] : [];
  const activeData = active ? lastData[active] ?? null : null;
  const activeChoice = active ? choices[active] ?? (ONE_SHOT_CHOICES[active as OneShotKey]?.[0]?.value ?? "") : "";
  const setActiveChoice = (v: string) => { if (active) setChoices({ ...choices, [active]: v }); };
  const rouletteNums = (history["roulette"] ?? []).map((e) => e.num).filter((n): n is number => n !== undefined);
  const canPlay = !me.selfExcluded && me.ticketsLeft > 0 && chipsShown >= bet && !inFlight && !orphanPending;
  const rouletteSpinReason: string | null =
    orphanReason ? orphanReason
    : me.selfExcluded ? "Tutup Kasino aktif — lantai ditutup untukmu."
    : me.ticketsLeft <= 0 ? "Tiket Kasino habis untuk hari ini."
    : rouletteStage === "loading" ? "SPIN menunggu studio 3D selesai dimuat — sebentar lagi. Chip tetap bisa dipasang."
    : animating || inFlight ? "Bola sedang berputar — taruhan baru dibuka setelah hasil keluar."
    : rouletteTotal < 5 ? "Pasang chip dulu — pilih nilai chip, lalu ketuk kotak taruhan. Total taruhan minimum 5 chip."
    : rouletteTotal > 2000 ? `Total taruhan ${fmt(rouletteTotal)} melewati batas maks meja 2.000 chip — urungkan atau bersihkan sebagian.`
    : chipsShown < rouletteTotal ? `Chip tidak cukup — total taruhan ${fmt(rouletteTotal)} chip, dompetmu ${fmt(chipsShown)} chip. Beli chip dengan gold di atas.`
    : null;

  return (
    <div className="grid gap-4 [&>*]:min-w-0">
      <div className="panel p-4" style={{ background: "var(--felt)", color: "#f3efe0" }}>
        <div className="flex flex-wrap items-center gap-3">
          <Icon name="domino" size={26} />
          <div className="min-w-0">
            <h2 className="text-lg font-bold leading-tight">Kasino Nusantara</h2>
            <p className="font-flavour text-sm opacity-80">Warung Kartu Senayan — felt-nya asli, lawan di meja PvP juga asli.</p>
          </div>
          <span className="flex-1" />
          <div className="text-right">
            <p className="text-sm opacity-80">Dompet chip</p>
            <p className="text-2xl font-extrabold tabular-nums">{fmt(chipsShown)} chip</p>
            <p className="text-xs opacity-80">{me.ticketsLeft} Tiket Kasino tersisa hari ini · kerugian hari ini {fmt(me.lossToday)}/2.000</p>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2 mt-3">
          <label className="flex flex-col gap-1 text-sm">Gold → chip (1:1)
            <input {...FIELDS.buyChips.gold} aria-label="Gold untuk ditukar jadi chip" className="field" style={{ width: 110, background: "rgba(255,255,255,0.12)", color: "#f3efe0", borderColor: "rgba(255,255,255,0.3)" }} value={Number.isFinite(buyAmt) ? buyAmt : ""} onChange={(e) => setBuyAmt(e.target.value === "" ? 0 : Number(e.target.value))} />
          </label>
          <button type="button" className="btn btn-gold max-w-full" disabled={animating || inFlight || me.gold < buyAmt || me.selfExcluded || buyAmt < 10 || buyAmt > 100000} onClick={() => act(() => api.buyChips({ token, gold: buyAmt }))}>Beli chip</button>
          <button type="button" className="btn btn-ghost max-w-full" style={{ color: "#f3efe0", borderColor: "rgba(255,255,255,0.4)" }} disabled={chipsShown <= 0 || animating || inFlight}
            aria-expanded={confirmAction === "cashout"}
            onClick={() => setConfirmAction(confirmAction === "cashout" ? null : "cashout")}>
            Tarik chip (pajak 10%)
          </button>
          <label className="flex flex-col gap-1 text-sm">Chip ditarik (0 = semua)
            <input aria-label="Jumlah chip yang ditarik, 0 berarti semua" type="number" min={0} className="field" style={{ width: 110, background: "rgba(255,255,255,0.12)", color: "#f3efe0", borderColor: "rgba(255,255,255,0.3)" }} value={cashAmt} onChange={(e) => setCashAmt(Math.max(0, Math.floor(Number(e.target.value) || 0)))} />
          </label>
          <button type="button" className="btn btn-ghost max-w-full" style={{ color: "#f3efe0", borderColor: "rgba(255,255,255,0.4)" }} disabled={me.selfExcluded}
            aria-expanded={confirmAction === "exclude"}
            onClick={() => setConfirmAction(confirmAction === "exclude" ? null : "exclude")}>
            Tutup Kasino — self-exclude 24h
          </button>
        </div>
        {confirmAction === "cashout" && chipsShown > 0 && (
          <div role="group" aria-label="Konfirmasi penarikan chip" className="mt-3 rounded-lg px-3 py-2 text-sm" style={{ background: "rgba(0,0,0,0.25)", border: "1px solid var(--gold)" }}>
            <p>
              Tarik <strong className="tabular-nums">{fmt(cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown)}</strong> chip sekarang? Pajak 10% ={" "}
              <strong className="tabular-nums">{fmt((cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown) - Math.floor((cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown) * 0.9))}</strong> gold dipotong rumah — kamu menerima bersih{" "}
              <strong className="tabular-nums">{fmt(Math.floor((cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown) * 0.9))} gold</strong>{cashAmt > 0 && cashAmt < chipsShown ? " dan sisa chip tetap di dompet" : " dan dompet chipmu kosong"}.
            </p>
            <div className="flex flex-wrap gap-2 mt-2">
              <button type="button" className="btn btn-gold btn-sm" disabled={(cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown) < 10} onClick={() => { setConfirmAction(null); act(() => api.cashOutChips({ token, chips: cashAmt > 0 ? Math.min(cashAmt, Math.max(0, me.chips)) : Math.max(0, me.chips) })); }}>
                {(cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown) < 10 ? "Tarik nonaktif — penarikan minimum 10 chip (server menolak di bawah itu)" : `Ya, tarik — terima ${fmt(Math.floor((cashAmt > 0 ? Math.min(cashAmt, chipsShown) : chipsShown) * 0.9))} gold bersih`}
              </button>
              <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(255,255,255,0.4)" }} onClick={() => setConfirmAction(null)}>Batal</button>
            </div>
          </div>
        )}
        {confirmAction === "exclude" && !me.selfExcluded && (
          <div role="group" aria-label="Konfirmasi Tutup Kasino" className="mt-3 rounded-lg px-3 py-2 text-sm" style={{ background: "rgba(0,0,0,0.25)", border: "1px solid var(--danger)" }}>
            <p>
              Tutup Kasino <strong>mengunci seluruh lantai kasino untukmu selama 24 jam</strong> — tidak bisa dibatalkan, tidak bisa dibuka lebih awal,
              Kamu tidak bisa membeli chip atau bermain, tetapi chip yang sudah ada tetap bisa ditarik (pajak 10%) kapan pun. Yakin?
            </p>
            <div className="flex flex-wrap gap-2 mt-2">
              <button type="button" className="btn btn-danger btn-sm" onClick={() => { setConfirmAction(null); act(() => api.selfExclude({ token })); }}>
                Ya, kunci kasino 24 jam
              </button>
              <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(255,255,255,0.4)" }} onClick={() => setConfirmAction(null)}>Batal</button>
            </div>
          </div>
        )}
        {(me.gold < buyAmt || chipsShown <= 0 || me.selfExcluded || buyAmt < 10 || buyAmt > 100000 || me.ticketsLeft <= 0) && (
          <p className="mt-2 text-xs" style={{ color: "#e8dfae" }}>
            {me.selfExcluded
              ? "Tutup Kasino aktif — pembelian chip dan permainan ditutup sampai masa pengecualian berakhir; penarikan chip tetap bisa (termasuk saat di penjara/rumah sakit — penarikan adalah pintu keluar, bukan permainan)."
              : buyAmt < 10
                ? "Beli chip nonaktif: pembelian minimum 10 chip (1 gold = 1 chip) — naikkan jumlahnya."
                : buyAmt > 100000
                  ? "Beli chip nonaktif: pembelian maksimum 100.000 chip sekali beli — kecilkan jumlahnya."
                  : me.gold < buyAmt
                    ? `Beli chip nonaktif: butuh ${fmt(buyAmt - me.gold)} gold lagi untuk membeli ${fmt(buyAmt)} chip (kamu punya ${fmt(me.gold)} gold). Kecilkan jumlahnya atau kumpulkan gold dulu.`
                    : ""}
            {chipsShown <= 0 && !me.selfExcluded ? " Penarikan nonaktif: dompet chipmu kosong — beli chip dulu, menangkan, baru tarik (pajak 10%)." : ""}
            {me.ticketsLeft <= 0 && !me.selfExcluded ? " Tiket Kasino hari ini habis (75/hari) — meja tidak bisa dimainkan sampai ganti hari UTC; beli chip tetap bisa." : ""}
          </p>
        )}
        {me.selfExcluded && <p className="mt-2 text-sm font-semibold">Kamu sedang dalam masa Tutup Kasino. Lantai ditutup untukmu sampai masa pengecualian berakhir.</p>}
      </div>

      {orphanPending && orphan && orphanMeta && (
        <div ref={orphanBannerRef} tabIndex={-1} role="alert" aria-label={`Tangan ${orphanMeta.name} belum selesai`} className="panel p-4" style={{ borderColor: "var(--gold)", borderWidth: 2 }}>
          <div className="flex flex-wrap items-center gap-3">
            <Icon name="card" size={22} />
            <div className="min-w-0 flex-1">
              <p className="font-bold">Tangan {orphanMeta.name} belum selesai — taruhan {fmt(orphan.bet)} chip{orphan.wagered > orphan.bet ? ` (${fmt(orphan.wagered)} chip sudah dipertaruhkan termasuk double/raise)` : ""}, fase: {phaseLabel(orphan.hand.phase)}.</p>
              <p className="text-sm text-[var(--dim)]">Tangan ini tersimpan di server dan tidak hilang saat halaman dimuat ulang. Selama tangan ini terbuka, semua meja lain terkunci — server menolak permainan lain. Tangan yang dibiarkan lebih dari 24 jam hangus otomatis (taruhan hilang, dihitung ke batas rugi harian){orphan.expiresAt ? ` — batas hangus tangan ini: ${new Date(orphan.expiresAt).toLocaleString("id-ID")}` : ""}. Lanjutkan di mejanya, atau lepaskan tangan ini (forfeit): kartu sudah terlihat, jadi semua chip yang dipertaruhkan hangus dan dihitung ke batas rugi harian — tidak ada pengembalian.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-gold" disabled={inFlight} onClick={resumeOrphan}>Lanjutkan tangan</button>
              <button type="button" className="btn btn-ghost" disabled={inFlight} onClick={() => { setLocalOrphan(null); act(() => api.casinoCancelHand({ token })); }}>Lepaskan — hanguskan {fmt(orphan.wagered)} chip</button>
            </div>
          </div>
        </div>
      )}

      <PvpSection world={world} act={act} orphanReason={pvpGateReason} />

      {/* Balapan lives behind a toggle so the 13 casino games stay primary;
          it is never removed, just collapsed. */}
      <div id="balapan" style={{ scrollMarginTop: 12, borderColor: "var(--gold)" }} className="panel p-4 flex flex-wrap items-center gap-3" >
        <Icon name="raceFlag" size={26} />
        <div className="min-w-0">
          <strong className="text-base">Balapan — sirkuit, garasi &amp; kelas E–A</strong>
          <p className="text-sm text-[var(--dim)]">Lisensi seumur hidup, mobil yang bisa di-upgrade, Balapan Resmi gratis berpoin, dan balapan kustom berpot gold. Poin balapmu juga tampil di Papan Peringkat (tab Dunia, kategori Balapan).</p>
        </div>
        <span className="flex-1" />
        <button type="button" className="btn btn-gold" aria-expanded={showRacing} onClick={() => setShowRacing((v) => !v)}>
          {showRacing ? "Sembunyikan Balapan" : "Buka Balapan"}
        </button>
      </div>
      {showRacing && <RacingSection world={world} act={act} />}

      {!activeMeta && (
        <Section icon="dice" title="Lantai House — Player vs Com" flavour="Sebelas meja melawan rumah. Pilih meja, duduk, dan main di felt-nya — batas dan tepi rumah tertulis sebelum kamu bertaruh. Rumah menang dalam jangka panjang: di Koprok Small/Big, 2.78% berarti ±278 chip per 10.000 yang dipertaruhkan; Keno mengambil 25–28% (2.500–2.800 chip per 10.000).">
          <div className="mb-3">
            <div ref={catStripRef} className="flex gap-2 overflow-x-auto pb-1" role="group" aria-label="Kategori meja PvC" onScroll={measureCatStrip}>
              {([["semua", "Semua Meja"], ["kartu", "Meja Kartu"], ["roda", "Roda & Dadu"], ["angka", "Mesin & Angka"]] as const).map(([k, label]) => (
                <button key={k} type="button" aria-pressed={category === k} className="chip-tab shrink-0" onClick={() => setCategory(k)}>{label}</button>
              ))}
            </div>
            {catOverflow && (
              <div className="mt-1 flex justify-end">
                <button type="button" className="btn btn-sm" aria-label="Geser kategori meja sampai akhir"
                  onClick={() => { const el = catStripRef.current; if (el) el.scrollTo({ left: el.scrollWidth, behavior: "smooth" }); }}>
                  Kategori lain ›
                </button>
              </div>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {GAMES.filter((g) => category === "semua" || g.cat === category).map((g) => {
              const played = rounds[g.key] ?? 0;
              return (
                <article key={g.key} className="panel overflow-hidden">
                  <div className="p-3" style={{ background: "var(--felt)", color: "#f3efe0" }}>
                    <div className="flex items-center gap-2">
                      <Icon name={g.icon} size={20} />
                      <strong className="leading-tight">{g.name}</strong>
                      <span className="flex-1" />
                      <span className="text-xs font-bold" style={{ color: "var(--gold-bright)" }}>{g.meja}</span>
                    </div>
                    <p className="font-flavour text-sm mt-1" style={{ color: "#b9c9bc" }}>{g.blurb}</p>
                    <div className="flex gap-1.5 mt-3" aria-hidden="true">
                      {g.key === "roulette" && [0, 32, 15, 19, 4].map((n) => (
                        <span key={n} className="histball" style={{ background: n === 0 ? "#1d7040" : REDS.has(n) ? "#b3402e" : "#22252a", width: 24, height: 24, fontSize: 11 }}>{n}</span>
                      ))}
                      {g.key === "koprok" && [3, 5, 2].map((d, i) => <DieFace key={i} value={d} decorative />)}
                      {g.key === "blackjack" && (<><PlayingCard label="A♠" decorative /><PlayingCard label="K♠" decorative /></>)}
                      {g.key === "baccarat" && (<><PlayingCard label="9♦" decorative /><PlayingCard label="8♣" decorative /></>)}
                      {g.key === "videopoker" && (<><PlayingCard label="A♥" decorative /><PlayingCard label="K♥" decorative /><PlayingCard label="Q♥" decorative /><PlayingCard label="J♥" decorative /></>)}
                      {g.key === "threecard" && (<><PlayingCard label="3♠" decorative /><PlayingCard label="3♥" decorative /><PlayingCard label="3♦" decorative /></>)}
                      {g.key === "caribbean" && (<><PlayingCard label="A♣" decorative /><PlayingCard label="K♣" decorative /><PlayingCard label="🂠" decorative /><PlayingCard label="🂠" decorative /></>)}
                      {g.key === "paigow" && (
                        <span className="flex items-center gap-1" aria-hidden="true">
                          {Array.from({ length: 7 }, (_, i) => (
                            <span key={i} className="pcard pcard-back" style={{ width: 20, height: 28 }} />
                          ))}
                        </span>
                      )}
                      {g.key === "craps" && [4, 6].map((d, i) => <DieFace key={i} value={d} decorative />)}
                      {g.key === "slots" && (
                        <span className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5" style={{ background: "#f5f1e3" }}>
                          <SlotSymbol sym="seven" size={22} decorative /><SlotSymbol sym="star" size={22} decorative /><SlotSymbol sym="cherry" size={22} decorative />
                        </span>
                      )}
                      {g.key === "keno" && [3, 7, 12, 21, 33].map((n) => (
                        <span key={n} className="histball" style={{ background: "#1d7040", width: 24, height: 24, fontSize: 11 }}>{n}</span>
                      ))}
                    </div>
                  </div>
                  <div className="p-3">
                    <p className="text-xs font-semibold">{g.edge}</p>
                    <p className="text-xs text-[var(--dim)] mt-0.5">Batas meja {fmt(g.min)}–{fmt(g.max)} chip{played ? ` · ${played} putaranmu di sesi ini` : ""}</p>
                    <button type="button" className="btn btn-gold w-full mt-2" disabled={!!handGame || orphanPending}
                      aria-label={orphanPending ? `Duduk di ${g.meja} nonaktif — selesaikan tangan ${orphanMeta?.name ?? ""} yang belum selesai dulu` : undefined}
                      onClick={() => openTable(g)}>
                      Duduk di {g.meja} — Main
                    </button>
                    {orphanReason && <p className="text-sm font-semibold mt-1" style={{ color: "var(--danger)" }}>{orphanReason}</p>}
                    {!orphanPending && !!handGame && <p className="text-sm text-[var(--dim)] mt-1">{handGame === g.key ? "Tanganmu di meja ini belum selesai — gunakan Lanjutkan tangan di banner atas." : "Selesaikan tanganmu yang sedang berjalan dulu (banner Lanjutkan/Batalkan di atas)."}</p>}
                  </div>
                </article>
              );
            })}
          </div>
          <Row>
            <span className="text-sm text-[var(--dim)]">Catatan PvP: di meja QiuQiu dan Gaple rumah tidak ikut bermain — rumah hanya mengambil rake: QiuQiu 3% dari pot (cap 1× ante, pot mikro bebas rake), Gaple Rakyat 3% dari kemenangan bersih tim pemenang (cap 10 chip, bukan dari pot), Gaple Turnamen 3% dari pot (cap 10 chip). Di semua meja lain, tepi di atas adalah cara rumah menang dalam jangka panjang.</span>
          </Row>
        </Section>
      )}

      {activeMeta && (
        <section className="panel overflow-hidden anim-table-in" aria-label={`Meja ${activeMeta.name}`}>
          <div className="p-3 sm:p-4" style={{ background: "#101b13", color: "#f3efe0" }}>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} onClick={closeTable}>
                ← Lobi Kasino
              </button>
              <h2 className="text-lg font-extrabold leading-tight">{activeMeta.name}</h2>
              <span className="text-xs font-bold px-2 py-1 rounded" style={{ background: "rgba(201,162,39,0.18)", color: "var(--gold-bright)" }}>
                {activeMeta.meja} · Ronde #{(rounds[activeMeta.key] ?? 0) + 1}
              </span>
              <span className="flex-1" />
              <span className="text-sm">Saldo <strong className="tabular-nums">{fmt(chipsShown)}</strong> chip · Tiket <strong>{me.ticketsLeft}</strong></span>
            </div>
            <p className="text-xs mt-1" style={{ color: "#b9c9bc" }}>{activeMeta.edge} · Batas {fmt(activeMeta.min)}–{fmt(activeMeta.max)} chip{activeMeta.key === "roulette" ? " (total chip terpasang)" : ""} · {handGame === activeMeta.key ? "Tangan berjalan — selesaikan tanganmu sebelum bertaruh lagi." : settledHandGame === activeMeta.key && hand ? "Tangan terakhir selesai — pasang taruhan untuk tangan berikutnya." : "Taruhan dibuka — pasang chip-mu."}</p>
            <div className="mt-3">
              {activeMeta.key === "roulette" ? (
                /* No 2D dealer figure at the 3D roulette table — the
                   Menara Hasil Nusantara in the studio is the house bank. */
                <div className="flex items-center gap-3">
                  <Icon name="wheel" size={26} />
                  <div className="min-w-0">
                    <p className="font-bold leading-tight" style={{ color: "#f3efe0" }}>Menara Hasil Nusantara <span className="font-normal" style={{ color: "#b9c9bc" }}>· bank rumah (Com)</span></p>
                    <p className="text-xs" style={{ color: "#b9c9bc" }}>{activeMeta.meja} · studio langsung — roda, menara hasil, dan riwayat di panggung 3D</p>
                  </div>
                </div>
              ) : (
                <DealerBar meja={activeMeta.meja} gameKey={activeMeta.key} note={activeMeta.key === "slots" || activeMeta.key === "keno" || activeMeta.key === "videopoker" ? "mesin dijaga bandar" : "bandar memegang shoe dan tray"} nodKey={dealerNod} />
              )}
            </div>
          </div>

          <div className="p-3 sm:p-4 relative" style={{ background: "var(--felt)" }}
            onClick={(e) => {
              if (animating && !(e.target as HTMLElement).closest("button, input, select, a")) skipReveal();
            }}>
            {activeMeta.key === "roulette" && (
              <RouletteFelt bets={rouletteBets} selectedChip={rouletteChip} setSelectedChip={setRouletteChip}
                placeBet={placeRouletteBet} clearBets={clearRouletteBets} undoBet={undoRouletteBet}
                canUndo={roulettePlacements.length > 0} totalBet={rouletteTotal} balance={chipsShown}
                tickets={me.ticketsLeft} settled={rouletteSettled} notice={rouletteNotice}
                placingDisabled={animating || inFlight} spinDisabled={rouletteSpinReason !== null}
                spinReason={rouletteSpinReason} onSpin={() => playOneShot(activeMeta)}
                lastNum={rouletteNums[0] ?? null} wheelFx={wheelFx} reduced={reduced}
                settledNum={justSettled === "roulette" ? rouletteNums[0] ?? null : null}
                wonChoices={rouletteWon} historyNums={rouletteNums} spin={rouletteSpin}
                skipSeq={rouletteSkipSeq} stageStatus={rouletteStage} onStageStatus={setRouletteStage} />
            )}
            {activeMeta.key === "koprok" && <KoprokFelt choice={activeChoice} setChoice={setActiveChoice} dice={(activeData?.dice as number[] | undefined) ?? null} fx={koprokFx} wonChoice={justSettled === "koprok" && lastNet !== null && lastNet > 0 ? activeChoice : null} />}
            {activeMeta.key === "baccarat" && <BaccaratFelt choice={activeChoice} setChoice={setActiveChoice} data={activeData} shown={bacShown} winnerSide={justSettled === "baccarat" ? (activeData?.winner as string | undefined) ?? null : null} wonChoice={justSettled === "baccarat" && lastNet !== null && lastNet > 0 ? activeChoice : null} />}
            {activeMeta.key === "slots" && <SlotsFelt reels={(activeData?.reels as string[] | undefined) ?? null} fx={slotFx} tease={slotTease} won={justSettled === "slots" && lastNet !== null && lastNet > 0} />}
            {activeMeta.key === "craps" && <CrapsFelt choice={activeChoice} setChoice={setActiveChoice} data={activeData} fx={crapsFx} wonChoice={justSettled === "craps" && lastNet !== null && lastNet > 0 ? activeChoice : null} />}
            {activeMeta.key === "keno" && (
              <div className="flex flex-wrap items-center justify-center gap-2 mb-2">
                <p className="text-sm font-semibold" style={{ color: "#f3efe0" }}>{kenoPicks.length} dari maks 10 angka dipilih{kenoPicks.length < 1 ? " — pilih minimal 1 untuk bisa menarik" : ""}</p>
                <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} disabled={animating || inFlight}
                  onClick={() => setKenoPicks([3, 7, 12, 21, 33])}>Pilih cepat 5 angka</button>
                {kenoPicks.length > 0 && (
                  <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} disabled={animating || inFlight}
                    onClick={() => setKenoPicks([])}>Kosongkan pilihan</button>
                )}
              </div>
            )}
            {activeMeta.key === "keno" && <KenoFelt picks={kenoPicks} setPicks={setKenoPicks} locked={animating || inFlight} drawn={kenoFx ? kenoFx.drawn.slice(0, kenoFx.shown) : (activeData?.drawn as number[] | undefined) ?? null} settled={justSettled === "keno"} />}
            {(["blackjack", "videopoker", "threecard", "caribbean", "paigow"] as HandKey[]).includes(activeMeta.key as HandKey) && (
              <CardHandFelt game={activeMeta.key as HandKey} hand={handGame === activeMeta.key || settledHandGame === activeMeta.key ? hand : null} holds={holds} setHolds={setHolds} fx={handFx} outcome={settledHandGame === activeMeta.key ? handOutcome : null} settled={settledHandGame === activeMeta.key && handOutcome !== null} />
            )}
            <ChipStackFx fx={chipFx} />
            {animating && <p className="text-center text-xs mt-2" style={{ color: "#b9c9bc", position: "relative", zIndex: 7 }}>Ketuk meja untuk mempercepat…</p>}
          </div>

          <div className="p-3 sm:p-4" style={{ background: "#101b13", color: "#f3efe0" }}>
            {lastResult && (
              <div key={calloutSeq} role="status" className={`rounded-lg px-3 py-2 text-sm font-semibold mb-3 ${lastNet !== null && bet > 0 && lastNet >= bet * 1.5 ? "anim-callout-big" : "anim-callout"}`}
                style={{ background: lastNet !== null && lastNet > 0 ? "#1d7040" : lastNet !== null && lastNet < 0 ? "#5a2d24" : "rgba(243,239,224,0.10)", border: "1px solid var(--gold)" }}>
                {lastNet !== null && lastNet > 0 ? <>MENANG +<CountUpNum value={lastNet} /> chip — </> : lastNet !== null && lastNet < 0 ? <>Kalah <CountUpNum value={lastNet} /> chip — </> : ""}{lastResult}
              </div>
            )}
            {activeMeta.key !== "roulette" && (
              <>
              <ChipTray bet={bet} setBet={setBet} max={activeMeta.max} min={activeMeta.min} balance={chipsShown} />
              <div className="flex flex-wrap items-end gap-2 mt-3">
                <label className="flex flex-col gap-1 text-sm">Taruhan (chip)
                  <input {...FIELDS.casinoPlay.bet} aria-label="Taruhan dalam chip di meja ini" className="field" style={{ width: 110, background: "rgba(255,255,255,0.10)", color: "#f3efe0", borderColor: "rgba(255,255,255,0.3)" }} value={Number.isFinite(bet) ? bet : ""} onChange={(e) => setBet(e.target.value === "" ? 0 : Number(e.target.value))} />
                </label>
                {(["koprok", "baccarat", "slots", "craps", "keno"] as OneShotKey[]).includes(activeMeta.key as OneShotKey) && (
                  <button type="button" className="btn btn-gold" disabled={!canPlay || animating || inFlight || bet < activeMeta.min || bet > activeMeta.max || (activeMeta.key === "keno" && kenoPicks.length < 1)}
                    onClick={() => playOneShot(activeMeta)}>
                    {activeMeta.key === "slots" ? "Putar" : activeMeta.key === "keno" ? "Tarik Angka" : activeMeta.key === "koprok" ? "Kocok Dadu" : activeMeta.key === "craps" ? "Lempar Dadu" : "Bagikan"} · {fmt(bet)} chip
                  </button>
                )}
                {(["blackjack", "videopoker", "threecard", "caribbean", "paigow"] as HandKey[]).includes(activeMeta.key as HandKey) && (
                  handGame === activeMeta.key && hand ? (
                    <div className="flex flex-wrap gap-2">
                      {HAND_ACTIONS[activeMeta.key as HandKey].map((a) => {
                        const doubleBlocked = a.key === "double"
                          ? hand.playerCards.length !== 2
                            ? "Gandakan hanya pada keputusan pertama (2 kartu)"
                            : chipsShown < handBet
                              ? `Gandakan butuh ${fmt(handBet)} chip lagi — dompetmu ${fmt(chipsShown)} chip`
                              : null
                          : null;
                        return (
                          <span key={a.key} className="flex flex-col gap-1">
                            <button type="button" className="btn btn-gold" disabled={animating || inFlight || doubleBlocked !== null} onClick={() => actHandGame(a.key)}>{a.label}</button>
                            {doubleBlocked && <span className="text-xs" style={{ color: "#f0b3a3" }}>{doubleBlocked}.</span>}
                          </span>
                        );
                      })}
                      <button type="button" className="btn btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} disabled={animating || inFlight}
                        onClick={() => act(async () => { const r = await api.casinoCancelHand({ token }); setHand(null); setHandGame(""); setHolds([]); return r; })}>
                        Lepas tangan (forfeit) — taruhan hangus
                      </button>
                    </div>
                  ) : (
                    <button type="button" className="btn btn-gold" disabled={!canPlay || animating || inFlight || !!handGame || bet < activeMeta.min || bet > activeMeta.max}
                      onClick={() => startHandGame(activeMeta)}>
                      Bagikan · {fmt(bet)} chip
                    </button>
                  )
                )}
                <span className="text-xs self-center" style={{ color: "#b9c9bc" }}>
                  {orphanReason ? orphanReason
                    : me.selfExcluded ? "Tutup Kasino aktif — lantai ditutup untukmu."
                    : me.ticketsLeft <= 0 ? "Tiket Kasino habis untuk hari ini."
                    : activeMeta.key === "keno" && kenoPicks.length < 1 ? "Tarik Angka nonaktif: pilih minimal 1 angka di papan Keno dulu (maks 10)."
                    : !Number.isFinite(bet) || bet <= 0 ? `Taruhan belum diisi — pasang chip di tray atau ketik jumlahnya (batas meja ${fmt(activeMeta.min)}–${fmt(activeMeta.max)} chip).`
                    : bet < activeMeta.min ? `Taruhan di bawah batas meja — minimum ${fmt(activeMeta.min)} chip di ${activeMeta.meja}.`
                    : bet > activeMeta.max ? `Taruhan di atas batas meja — maksimum ${fmt(activeMeta.max)} chip di ${activeMeta.meja}.`
                    : chipsShown < bet ? `Chip tidak cukup — taruhan ${fmt(bet)} chip, dompetmu ${fmt(chipsShown)} chip. Beli chip dengan gold di atas.`
                    : `Saldo setelah taruhan: ${fmt(Math.max(0, chipsShown - bet))} chip`}
                </span>
              </div>
              </>
            )}
            <div className="mt-4 pt-3" style={{ borderTop: "1px solid rgba(243,239,224,0.18)" }}>
              {lastOutcome && lastOutcome.gameKey === activeMeta.key && (
                <p role="status" className="text-sm font-semibold mb-2" style={{ color: "#f3efe0" }}>
                  Hasil terakhir — {lastOutcome.game}: taruhan {fmt(lastOutcome.bet)} chip ·{" "}
                  {lastOutcome.net > 0
                    ? `menang — dibayar ${fmt(lastOutcome.payout)} chip (net +${fmt(lastOutcome.net)})`
                    : lastOutcome.net < 0
                      ? `kalah ${fmt(-lastOutcome.net)} chip — dibayar ${fmt(lastOutcome.payout)} chip`
                      : `push — taruhan kembali, dibayar ${fmt(lastOutcome.payout)} chip`}
                  . <span className="font-normal" style={{ color: "#b9c9bc" }}>{lastOutcome.text}</span>
                </p>
              )}
              <HistoryStrip entries={activeHist} kind={activeMeta.key === "roulette" ? "roulette" : activeMeta.key === "baccarat" ? "baccarat" : undefined} inProgress={handGame === activeMeta.key} />
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
