// PvP tables — Domino QiuQiu and Gaple, laid out like the real Indonesian
// rooms (Higgs Domino / IDN-style): seats around a green felt, pot in the
// centre, your dominoes at the bottom, a decision clock on the seat to act,
// empty seats with Sit buttons, room codes, and a side strip with history,
// reactions and the house rules. All state comes from the server snapshot;
// every button is a server action.

import { useEffect, useRef, useState } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { Icon, Portrait } from "./icons";
import { fmt, timeLeft, type CasinoTable, type TableSeat, type World } from "./lib";
import { Section, useToken, type Act } from "./panels";

const FIELDS = actionFields<typeof Actions>();

type Tile = [number, number];

// How long ago a lobby was opened, from the server's own timestamps.
export function lobbyAgeText(createdAt: number, serverNow: number): string {
  const mins = Math.max(0, Math.floor((serverNow - createdAt) / 60000));
  if (mins < 1) return "baru saja";
  if (mins < 60) return `${mins} menit lalu`;
  return `${Math.floor(mins / 60)} jam ${mins % 60} menit lalu`;
}

const DOTS: Record<number, [number, number][]> = {
  0: [],
  1: [[1, 1]],
  2: [[0, 0], [2, 2]],
  3: [[0, 0], [1, 1], [2, 2]],
  4: [[0, 0], [0, 2], [2, 0], [2, 2]],
  5: [[0, 0], [0, 2], [1, 1], [2, 0], [2, 2]],
  6: [[0, 0], [0, 2], [1, 0], [1, 2], [2, 0], [2, 2]],
};

function Half({ value, small }: { value: number; small?: boolean }) {
  const dots = DOTS[value] ?? [];
  const sz = small ? 4 : 6;
  return (
    <span className="grid" style={{ gridTemplateColumns: `repeat(3, ${sz}px)`, gridTemplateRows: `repeat(3, ${sz}px)`, gap: 1, padding: small ? 2 : 3 }} aria-hidden="true">
      {Array.from({ length: 9 }, (_, i) => {
        const r = Math.floor(i / 3);
        const c = i % 3;
        const on = dots.some(([pr, pc]) => pr === r && pc === c);
        return <span key={i} style={{ width: sz, height: sz, borderRadius: 999, background: on ? "#7a1f16" : "transparent" }} />;
      })}
    </span>
  );
}

export function DominoTile({
  tile,
  horizontal,
  small,
  back,
  dimmed,
  highlight,
  dead,
}: {
  tile?: Tile;
  horizontal?: boolean;
  small?: boolean;
  back?: boolean;
  dimmed?: boolean;
  highlight?: boolean;
  dead?: boolean;
}) {
  if (back) {
    return (
      <span
        className="inline-block rounded-[4px]"
        style={{
          width: small ? 18 : 26,
          height: small ? 28 : 38,
          background: "#7a1f16",
          border: "1px solid var(--gold)",
          outline: "2px solid rgba(201,162,39,0.4)",
          outlineOffset: -5,
          flexShrink: 0,
        }}
        aria-label="Kartu domino tertutup"
      />
    );
  }
  const t = tile ?? [0, 0];
  const w = horizontal ? (small ? 44 : 56) : small ? 26 : 38;
  const h = horizontal ? (small ? 24 : 30) : small ? 42 : 58;
  return (
    <span
      className="inline-flex rounded-[5px]"
      style={{
        width: w,
        height: h,
        flexDirection: horizontal ? "row" : "column",
        alignItems: "center",
        justifyContent: "center",
        background: dead ? "#d8d2bd" : "#f5f1e3",
        border: "1px solid #b9b090",
        outline: highlight ? "2px solid var(--gold-bright)" : undefined,
        opacity: dimmed ? 0.45 : 1,
        flexShrink: 0,
      }}
      role="img"
      aria-label={`Domino ${t[0]} lawan ${t[1]}`}
    >
      <Half value={t[0]} small={small} />
      <span style={horizontal ? { width: 1, alignSelf: "stretch", background: "#b9b090", margin: "3px 0" } : { height: 1, alignSelf: "stretch", background: "#b9b090", margin: "0 3px" }} />
      <Half value={t[1]} small={small} />
    </span>
  );
}

// ONE shared 1-second ticker for every visible TimerRing: a module-level
// singleton interval fans out to all subscribers, instead of one 250 ms
// interval per seat. The interval exists only while a ring is mounted.
const tickerListeners = new Set<() => void>();
let tickerId: number | null = null;
function subscribeTicker(fn: () => void): () => void {
  tickerListeners.add(fn);
  if (tickerId === null) {
    tickerId = window.setInterval(() => { for (const l of [...tickerListeners]) l(); }, 1000);
  }
  return () => {
    tickerListeners.delete(fn);
    if (tickerListeners.size === 0 && tickerId !== null) {
      window.clearInterval(tickerId);
      tickerId = null;
    }
  };
}
function useSharedNow(): number {
  const [nowLocal, setNowLocal] = useState(() => Date.now());
  useEffect(() => subscribeTicker(() => setNowLocal(Date.now())), []);
  return nowLocal;
}

export function TimerRing({ endsAt, totalSec, serverNow, size = 36, announce = false }: { endsAt: number; totalSec: number; serverNow: number; size?: number; announce?: boolean }) {
  const nowLocal = useSharedNow();
  const pair = useRef({ s: serverNow, l: Date.now() });
  if (serverNow !== pair.current.s) pair.current = { s: serverNow, l: Date.now() };
  const remainMs = Math.max(0, endsAt - (pair.current.s + (nowLocal - pair.current.l)));
  const frac = totalSec > 0 ? Math.min(1, remainMs / (totalSec * 1000)) : 0;
  const r = size / 2 - 3;
  const c = 2 * Math.PI * r;
  const secs = Math.ceil(remainMs / 1000);
  // Screen readers get coarse announcements only: the text changes at
  // multiples of 10 and in the final 5 seconds, never every second, and
  // it is never empty between marks (browsing SR users still find it).
  // Exactly ONE ring per table passes announce (the turn-seat ring); the
  // duplicate "giliranmu" ring renders the same text non-live so the
  // announcement is never doubled.
  const coarse = secs <= 5 ? secs : Math.ceil(secs / 10) * 10;
  return (
    <>
    <span className="sr-only" role="timer" aria-live={announce ? "polite" : "off"} aria-atomic="true">Sisa waktu giliran sekitar {coarse} detik</span>
    <svg width={size} height={size} aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="rgba(0,0,0,0.35)" stroke="rgba(243,239,224,0.3)" strokeWidth={2.5} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={frac <= 0.25 ? "#e06a52" : "var(--gold-bright)"}
        strokeWidth={2.5}
        strokeDasharray={c}
        strokeDashoffset={c * (1 - frac)}
        className="timer-ring-progress"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        strokeLinecap="round"
      />
      <text x={size / 2} y={size / 2 + 4} textAnchor="middle" fontSize={size * 0.34} fontWeight={800} fill="#f3efe0">
        {secs}
      </text>
    </svg>
    </>
  );
}

function SeatChip({ seat, teamLabel }: { seat: TableSeat; teamLabel?: string }) {
  return (
    <div
      className="flex flex-col items-center gap-0.5 rounded-lg px-2 py-1.5 text-center"
      style={{
        background: seat.isTurn ? "rgba(201,162,39,0.20)" : "rgba(0,0,0,0.25)",
        border: seat.isTurn ? "1.5px solid var(--gold-bright)" : "1.5px solid transparent",
        minWidth: 76,
      }}
    >
      <div className="flex items-center gap-1.5">
        <span className="flex items-center justify-center rounded-full font-extrabold" style={{ width: 26, height: 26, background: "var(--gold)", color: "#171106", fontSize: 12 }} aria-hidden="true">
          {seat.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="font-bold text-sm leading-tight truncate" title={seat.name} aria-label={seat.name} style={{ color: "#f3efe0", maxWidth: 110 }}>{seat.name}</span>
        {seat.isDealer && (
          <span className="rounded px-1 text-xs font-extrabold" style={{ background: "#f3efe0", color: "#171106" }} aria-label="Bandar (dealer)">
            D
          </span>
        )}
      </div>
      <span className="text-xs tabular-nums" style={{ color: "#b9c9bc" }}>
        {fmt(seat.chips)} chip{teamLabel ? ` · ${teamLabel}` : ""}
      </span>
      {seat.isTurn && <span className="text-xs font-extrabold" style={{ color: "#e3c34c" }}>GILIRAN</span>}
      {seat.folded && <span className="text-xs font-bold" style={{ color: "#ffb59d" }}>LIPAT</span>}
      {seat.contribution > 0 && <span className="text-xs tabular-nums" style={{ color: "#e3c34c" }}>di pot: {fmt(seat.contribution)}</span>}
    </div>
  );
}

function EmoteRow({ table, act }: { table: CasinoTable; act: Act }) {
  const token = useToken();
  const emotes = ["Mantap!", "Gas!", "Ayo!", "Hmm…", "Tunggu…", "Kartu bagus.", "Ampun, bandar.", "Lanjut!"];
  const reasonId = `emote-reason-${table.id}`;
  // Identical consecutive reactions collapse into one chip (×N) so a spam
  // of the same emote reads once, visually and in the live region.
  const deduped: { name: string; emote: string; count: number }[] = [];
  for (const e of table.emotes) {
    const last = deduped[deduped.length - 1];
    if (last && last.name === e.name && last.emote === e.emote) last.count++;
    else deduped.push({ name: e.name, emote: e.emote, count: 1 });
  }
  const latest = deduped[deduped.length - 1];
  return (
    <div className="mt-3">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Reaksi cepat meja">
        {emotes.map((e) => (
          <button key={e} type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} disabled={!table.seated}
            aria-describedby={!table.seated ? reasonId : undefined}
            onClick={() => act(() => api.tableEmote({ token, tableId: table.id, emote: e as never }))}>
            {e}
          </button>
        ))}
      </div>
      {!table.seated && (
        <p id={reasonId} className="mt-1.5 text-sm" style={{ color: "#e8dfae" }}>
          Reaksi cepat nonaktif: kamu sedang MENONTON meja ini — hanya pemain yang duduk yang bisa mengirim reaksi.{" "}
          {table.phase === "play"
            ? "Ronde sedang berjalan: tunggu ronde ini selesai dan meja kembali ke lobi, lalu duduk untuk ikut bermain dan bereaksi."
            : "Meja sedang di lobi: duduk sekarang untuk ikut bermain dan bereaksi."}
        </p>
      )}
      {table.seated && (
        <p className="mt-1.5 text-xs" style={{ color: "#b9c9bc" }}>Satu reaksi per ketukan; server membatasi aksi ke satu per 0,4 detik, jadi reaksi beruntun yang terlalu cepat ditolak.</p>
      )}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {latest ? `Reaksi meja: ${latest.name}: ${latest.emote}${latest.count > 1 ? ` (×${latest.count})` : ""}` : ""}
      </span>
      {deduped.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-2" aria-label="Reaksi terakhir di meja">
          {deduped.map((e, i) => (
            <span key={i} className="rounded-full px-2 py-0.5 text-xs" style={{ background: "rgba(243,239,224,0.12)", color: "#f3efe0" }}>
              <strong>{e.name}:</strong> {e.emote}{e.count > 1 ? ` ×${e.count}` : ""}
            </span>
          ))}
        </div>
      )}
      {table.history.length > 0 && (
        <div className="mt-3 pt-2" style={{ borderTop: "1px solid rgba(243,239,224,0.18)" }}>
          <p className="text-xs font-bold mb-1" style={{ color: "#b9c9bc" }}>RIWAYAT MEJA</p>
          <ul className="grid gap-0.5">
            {[...table.history].reverse().map((h, i) => (
              <li key={i} className="text-xs" style={{ color: i === 0 ? "#f3efe0" : "#b9c9bc" }}>{h}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function TableHeader({ table, world, act, orphanReason, children }: { table: CasinoTable; world: World; act: Act; orphanReason?: string | null; children?: React.ReactNode }) {
  const token = useToken();
  const me = world.me;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Portrait size={36} />
      <div className="min-w-0">
        <p className="font-bold leading-tight" style={{ color: "#f3efe0" }}>
          {table.game === "qiuqiu" ? "Domino QiuQiu" : table.variant === "turnamen" ? "Gaple Turnamen" : "Gaple Rakyat"} · Meja {table.code}
        </p>
        <p className="text-xs" style={{ color: "#b9c9bc" }}>
          Tier {table.tierLabel} · ante {fmt(table.ante)} · jam {table.clockSec} dtk
          {table.game === "gaple" && ` · taruhan ${table.stakePerPip} chip/pip`}
          {table.game === "qiuqiu" && ` · rake 3% (cap 1× ante)`}
        </p>
        {table.phase === "lobby" && (
          <p className="text-xs" style={{ color: "#f0b3a3" }}>
            Lobi dibuka {lobbyAgeText(table.createdAt, world.serverNow)} · bila tak terisi, server menutup lobi dan mengembalikan semua ante otomatis dalam {timeLeft(table.lobbyExpiresAt, world.serverNow)} — atau berdiri sekarang untuk mengambil kembali antemu seketika.
          </p>
        )}
      </div>
      <span className="flex-1" />
      {children}
      {table.seated && table.phase === "lobby" && (
        <button type="button" className="btn btn-sm btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} onClick={() => act(() => api.leaveTable({ token, tableId: table.id }))}>
          {table.isHost ? "Ambil kembali ante" : "Berdiri"}
        </button>
      )}
      {orphanReason && table.seated && (
        <span className="text-sm font-semibold" style={{ color: "#f0b3a3" }} role="status">{orphanReason}</span>
      )}
      {table.seated && table.phase === "play" && (
        <span className="text-sm font-semibold" style={{ color: "#f0b3a3" }} role="status">
          Ronde berjalan — kamu tidak bisa berdiri sampai ronde selesai (server menolak keluar di tengah ronde; chip di pot tetap dipertaruhkan).
        </span>
      )}
      {table.seated && table.isHost && table.phase === "lobby" && (
        <button type="button" className="btn btn-sm btn-gold"
          disabled={!!orphanReason || (table.game === "qiuqiu" ? table.seats.length < 2 : table.seats.length !== 4)}
          onClick={() => act(() => api.startTableRound({ token, tableId: table.id }))}>
          {table.game === "qiuqiu" ? "Mulai ronde" : "Bagikan babak"}
        </button>
      )}
      {!table.seated && table.phase === "lobby" && (
        <span className="flex flex-col items-end gap-0.5">
          <button type="button" className="btn btn-sm btn-gold" disabled={me.chips < table.ante || !!orphanReason} onClick={() => act(() => api.joinTable({ token, tableId: table.id }))}>
            Duduk · ante {fmt(table.ante)}
          </button>
          {orphanReason && <span className="text-sm font-semibold" style={{ color: "#f0b3a3" }}>{orphanReason}</span>}
          {!orphanReason && me.chips < table.ante && <span className="text-sm" style={{ color: "#f0b3a3" }}>butuh {fmt(table.ante - me.chips)} chip lagi untuk ante ini</span>}
        </span>
      )}
    </div>
  );
}

// ---------------- QiuQiu table ----------------

function QqTableView({ table, world, act, orphanReason }: { table: CasinoTable; world: World; act: Act; orphanReason?: string | null }) {
  const token = useToken();
  const me = world.me;
  const qq = table.qq;
  const mySeat = table.seats.find((s) => s.citizenId === me.id);
  const opponents = table.seats.filter((s) => s.citizenId !== me.id);
  const myTurn = !!qq && qq.turnCitizenId === me.id && table.phase === "play";
  const myBet = qq?.myBet;
  const toCall = qq ? Math.max(0, qq.currentBet - (myBet?.round ?? 0)) : 0;
  const stageLabel = table.phase !== "play" ? "Lobi — menunggu ronde" : qq?.stage === "bet1" ? "Putaran taruhan 1 · 3 kartu" : "Putaran taruhan 2 · 4 kartu — pilih pasanganmu";
  return (
    <div className="rounded-xl overflow-hidden" style={{ border: "1px solid var(--gold)" }}>
      <div className="p-3" style={{ background: "#101b13", color: "#f3efe0" }}>
        <TableHeader table={table} world={world} act={act} orphanReason={orphanReason}>
          <span className="text-sm text-right">
            <span style={{ color: "#b9c9bc" }}>Jackpot </span>
            <strong className="tabular-nums" style={{ color: "var(--gold-bright)" }}>{fmt(table.jackpot)}</strong>
            <span style={{ color: "#b9c9bc" }}> chip</span>
          </span>
        </TableHeader>
      </div>
      <fieldset disabled={!!orphanReason} className="p-3 sm:p-4" style={{ background: "var(--felt)", color: "#f3efe0", border: 0, margin: 0, minWidth: 0 }}>
        <div className="flex flex-wrap justify-center gap-2" aria-label="Pemain lain di meja">
          {opponents.map((s) => (
            <div key={s.citizenId} className="flex flex-col items-center gap-1">
              <SeatChip seat={s} />
              <span className="flex gap-0.5" aria-hidden="true">
                {Array.from({ length: table.phase === "play" ? s.tileCount : 0 }, (_, i) => (
                  <DominoTile key={i} back small />
                ))}
              </span>
              {qq?.showdown && (
                <span className="flex gap-0.5">
                  {(qq.showdown.hands[String(s.citizenId)] ?? []).map((t, i) => (
                    <DominoTile key={i} tile={t} small />
                  ))}
                </span>
              )}
              {qq?.showdown && <span className="text-xs font-bold" style={{ color: "var(--gold-bright)" }}>{qq.showdown.evals[String(s.citizenId)] ?? ""}</span>}
              {s.isTurn && qq && <TimerRing endsAt={qq.turnEndsAt} totalSec={table.clockSec} serverNow={world.serverNow} size={30} announce />}
            </div>
          ))}
          {table.phase === "lobby" &&
            Array.from({ length: 6 - table.seats.length }, (_, i) => (
              <div key={i} className="flex flex-col items-center gap-1 rounded-lg px-2 py-1.5" style={{ border: "1.5px dashed rgba(243,239,224,0.35)", minWidth: 76 }}>
                <span className="text-xs font-bold" style={{ color: "#b9c9bc" }}>Kursi kosong</span>
                {!table.seated && (
                  <>
                    <button type="button" className="btn btn-sm btn-gold" disabled={me.chips < table.ante} onClick={() => act(() => api.joinTable({ token, tableId: table.id }))}>
                      Duduk
                    </button>
                    {me.chips < table.ante && <span className="text-xs text-center" style={{ color: "#f0b3a3" }}>butuh {fmt(table.ante - me.chips)} chip lagi</span>}
                  </>
                )}
              </div>
            ))}
        </div>

        <div className="mx-auto my-3 max-w-xs rounded-lg px-3 py-2 text-center" style={{ background: "rgba(0,0,0,0.30)", border: "1px solid rgba(201,162,39,0.55)" }}>
          <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>POT</p>
          <p className="text-2xl font-extrabold tabular-nums leading-tight">{fmt(table.pot)} <span className="text-sm font-bold">chip</span></p>
          <p className="text-xs" style={{ color: "#b9c9bc" }}>
            {stageLabel}
            {table.phase === "play" && qq && ` · taruhan berjalan ${fmt(qq.currentBet)} chip`}
          </p>
        </div>
        {myTurn && (
          <p role="alert" className="mx-auto mt-2 max-w-lg rounded-lg px-3 py-2 text-center text-base font-extrabold anim-callout" style={{ background: "var(--gold)", color: "#171106" }}>
            GILIRANMU — pilih aksimu sebelum jam habis (habis = lipat otomatis)
          </p>
        )}

        {table.lastResult && (
          <p role="status" className="mx-auto max-w-lg rounded-lg px-3 py-2 text-center text-sm font-semibold" style={{ background: "rgba(0,0,0,0.30)", border: "1px solid var(--gold)" }}>
            {table.lastResult}
          </p>
        )}

        {mySeat && (
          <div className="mt-3 text-center">
            <div className="flex items-center justify-center gap-2">
              <SeatChip seat={mySeat} />
              {myTurn && qq && <TimerRing endsAt={qq.turnEndsAt} totalSec={table.clockSec} serverNow={world.serverNow} size={40} />}
            </div>
            {table.phase === "play" && qq && (
              <>
                <div className="flex justify-center gap-1.5 mt-2" aria-label="Kartu domino kamu">
                  {qq.myTiles.map((t, i) => (
                    <DominoTile key={i} tile={t} highlight={myTurn} />
                  ))}
                  {qq.myTiles.length === 3 && <DominoTile back />}
                </div>
                {myBet && (
                  <p className="text-xs mt-1" style={{ color: "#b9c9bc" }}>
                    Kontribusimu di pot: <strong style={{ color: "#f3efe0" }}>{fmt(myBet.total)} chip</strong>
                    {myBet.folded ? " · kamu sudah lipat" : myBet.allin ? " · ALL-IN" : ""}
                    {qq.myEval && qq.myTiles.length === 4 ? ` · tangan: ${qq.myEval}` : ""}
                  </p>
                )}
                {qq.myPairingOptions.length > 0 && !myBet?.folded && (
                  <div className="mt-2">
                    <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>PILIH PASANGANMU (menentukan showdown)</p>
                    <div className="flex flex-wrap justify-center gap-2 mt-1" role="radiogroup" aria-label="Pilihan pasangan QiuQiu">
                      {qq.myPairingOptions.map((opt) => {
                        const selected = (qq.myPairing ?? -1) === opt.idx;
                        const auto = qq.myPairing === null && opt.idx === qq.myPairingOptions.reduce((b, o) => (o.hi > qq.myPairingOptions[b]!.hi || (o.hi === qq.myPairingOptions[b]!.hi && o.lo > qq.myPairingOptions[b]!.lo) ? o.idx : b), 0);
                        return (
                          <button key={opt.idx} type="button" role="radio" aria-checked={selected || auto}
                            className="rounded-lg px-2 py-1.5"
                            style={{ background: selected || auto ? "rgba(201,162,39,0.25)" : "rgba(0,0,0,0.25)", border: selected || auto ? "1.5px solid var(--gold-bright)" : "1.5px solid rgba(243,239,224,0.25)", color: "#f3efe0" }}
                            onClick={() => act(() => api.qiuSetPairing({ token, tableId: table.id, pairing: opt.idx }))}>
                            <span className="flex gap-1 justify-center">
                              <span className="flex gap-0.5"><DominoTile tile={opt.pairs[0]![0]} small /><DominoTile tile={opt.pairs[0]![1]} small /></span>
                              <span className="self-center font-extrabold">= {opt.hi}</span>
                              <span className="flex gap-0.5"><DominoTile tile={opt.pairs[1]![0]} small /><DominoTile tile={opt.pairs[1]![1]} small /></span>
                              <span className="self-center font-extrabold">= {opt.lo}</span>
                            </span>
                            <span className="text-xs" style={{ color: "#b9c9bc" }}>{selected ? "pilihanmu" : auto ? "otomatis (terbaik)" : "pilih"}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {myTurn && myBet && !myBet.folded && (
                  <div className="flex flex-wrap justify-center gap-2 mt-3" role="group" aria-label="Aksi taruhan QiuQiu">
                    <button type="button" className="btn" disabled={toCall > 0} onClick={() => act(() => api.qiuAct({ token, tableId: table.id, move: "cek" }))}>Cek</button>
                    <button type="button" className="btn btn-gold" disabled={toCall <= 0 || me.chips <= 0} onClick={() => act(() => api.qiuAct({ token, tableId: table.id, move: "ikut" }))}>
                      Ikut {toCall > 0 ? `· ${fmt(Math.min(toCall, me.chips))}` : ""}
                    </button>
                    <button type="button" className="btn" disabled={me.chips <= 0} onClick={() => act(() => api.qiuAct({ token, tableId: table.id, move: "naik" }))}>
                      Naik · +{fmt(table.ante)}
                    </button>
                    <button type="button" className="btn" disabled={me.chips <= 0} style={{ background: "#7a1f16", color: "#f3efe0" }} onClick={() => act(() => api.qiuAct({ token, tableId: table.id, move: "allin" }))}>
                      All-in · {fmt(me.chips)}
                    </button>
                    <button type="button" className="btn btn-ghost" style={{ color: "#f3efe0", borderColor: "rgba(243,239,224,0.4)" }} onClick={() => act(() => api.qiuAct({ token, tableId: table.id, move: "lipat" }))}>
                      Lipat
                    </button>
                  </div>
                )}
                {myTurn && <p className="text-xs mt-1" style={{ color: "#b9c9bc" }}>Jam {table.clockSec} detik — kehabisan waktu berarti lipat otomatis, tidak pernah auto-ikut.</p>}
                {!myTurn && !myBet?.folded && table.phase === "play" && (
                  <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>Menunggu {table.seats.find((s) => s.citizenId === qq.turnCitizenId)?.name ?? "pemain lain"}…</p>
                )}
              </>
            )}
            {table.phase === "lobby" && qq?.showdown && (
              <div className="mt-2">
                <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>SHOWDOWN TERAKHIR — KARTUMU</p>
                <div className="flex justify-center gap-1.5 mt-1">
                  {(qq.showdown.hands[String(me.id)] ?? []).map((t, i) => (
                    <DominoTile key={i} tile={t} small />
                  ))}
                </div>
                <p className="text-xs mt-1" style={{ color: "var(--gold-bright)" }}>{qq.showdown.evals[String(me.id)] ?? ""}</p>
              </div>
            )}
            {table.phase === "lobby" && (
              <div className="flex flex-wrap justify-center gap-2 mt-3">
                <button type="button" className="btn btn-sm" disabled={qq?.hasTicket || me.chips < table.ticketPrice}
                  onClick={() => act(() => api.buyJackpotTicket({ token, tableId: table.id }))}>
                  {qq?.hasTicket ? "Tiket jackpot di tangan" : `Beli tiket jackpot · ${fmt(table.ticketPrice)} chip`}
                </button>
              </div>
            )}
          </div>
        )}
        <EmoteRow table={table} act={act} />
      </fieldset>
    </div>
  );
}

// ---------------- Gaple table ----------------

function GapleTableView({ table, world, act, orphanReason }: { table: CasinoTable; world: World; act: Act; orphanReason?: string | null }) {
  const token = useToken();
  const me = world.me;
  const g = table.gaple;
  const meta = table.gapleMeta;
  const folk = table.variant === "rakyat";
  const [selected, setSelected] = useState<number | null>(null);
  const myIdx = table.seats.findIndex((s) => s.citizenId === me.id);
  const myTurn = !!g && g.turnCitizenId === me.id && table.phase === "play";
  const teamOf = (seatIdx: number) => (seatIdx % 2 === 0 ? "Tim A" : "Tim B");
  const fits = (t: Tile) => {
    if (!g) return { l: false, r: false };
    if (g.playedCount === 0) return { l: true, r: true };
    return { l: t[0] === g.boardLeft || t[1] === g.boardLeft, r: t[0] === g.boardRight || t[1] === g.boardRight };
  };
  const leadOk = (t: Tile) => {
    if (!g || g.playedCount > 0) return true;
    if (g.leadTile) return t[0] === g.leadTile[0] && t[1] === g.leadTile[1];
    if (g.leadDouble) return t[0] === t[1];
    return true;
  };
  const playTile = (idx: number, side: "left" | "right") => {
    setSelected(null);
    act(() => api.gaplePlay({ token, tableId: table.id, tileIndex: idx, side }));
  };
  const onTileClick = (idx: number) => {
    if (!g || !myTurn) return;
    const t = g.myHand[idx]!;
    if (folk && g.stuck) {
      act(() => api.gapleDiscard({ token, tableId: table.id, tileIndex: idx }));
      return;
    }
    const f = fits(t);
    if (g.playedCount === 0) {
      if (leadOk(t)) playTile(idx, "right");
      return;
    }
    if (f.l && f.r && g.boardLeft !== g.boardRight) {
      setSelected(selected === idx ? null : idx);
    } else if (f.l) playTile(idx, "left");
    else if (f.r) playTile(idx, "right");
  };
  const opponents = table.seats.map((s, i) => ({ seat: s, idx: i })).filter(({ seat }) => seat.citizenId !== me.id);
  return (
    <div className="rounded-xl overflow-hidden" style={{ border: "1px solid var(--gold)" }}>
      <div className="p-3" style={{ background: "#101b13", color: "#f3efe0" }}>
        <TableHeader table={table} world={world} act={act} orphanReason={orphanReason}>
          {!folk && meta && (
            <span className="text-sm">
              <span style={{ color: "var(--gold-bright)" }}>Tim A {meta.teamPoints[0]}</span>
              <span style={{ color: "#b9c9bc" }}> — </span>
              <span style={{ color: "#f3efe0" }}>Tim B {meta.teamPoints[1]}</span>
              <span style={{ color: "#b9c9bc" }}> · babak {meta.deal} · target 7</span>
            </span>
          )}
          {folk && <span className="text-sm" style={{ color: "#b9c9bc" }}>pip terendah menang · selisih pip × {table.stakePerPip} chip</span>}
        </TableHeader>
      </div>
      <fieldset disabled={!!orphanReason} className="p-3 sm:p-4" style={{ background: "var(--felt)", color: "#f3efe0", border: 0, margin: 0, minWidth: 0 }}>
        {myTurn && (
          <p role="alert" className="mx-auto mb-2 max-w-lg rounded-lg px-3 py-2 text-center text-base font-extrabold anim-callout" style={{ background: "var(--gold)", color: "#171106" }}>
            GILIRANMU — mainkan kartumu sebelum jam habis
          </p>
        )}
        <div className="flex flex-wrap justify-center gap-2" aria-label="Pemain lain di meja">
          {opponents.map(({ seat, idx }) => (
            <div key={seat.citizenId} className="flex flex-col items-center gap-1">
              <SeatChip seat={seat} teamLabel={teamOf(idx)} />
              <span className="text-xs" style={{ color: "#b9c9bc" }}>
                {g ? `${g.handCounts[String(seat.citizenId)] ?? 0} kartu` : ""}
                {folk && g && (g.deadCounts[String(seat.citizenId)] ?? 0) > 0 ? ` · ${g.deadCounts[String(seat.citizenId)]} kartu mati` : ""}
              </span>
              {seat.isTurn && g && <TimerRing endsAt={g.turnEndsAt} totalSec={table.clockSec} serverNow={world.serverNow} size={30} announce />}
            </div>
          ))}
          {Array.from({ length: Math.max(0, 4 - table.seats.length) }, (_, i) => (
            <div key={`empty-${i}`} className="flex flex-col items-center gap-1 rounded-lg px-2 py-1.5" style={{ background: "rgba(0,0,0,0.25)", border: "1.5px dashed rgba(243,239,224,0.4)", minWidth: 76 }}>
              <span className="text-xs font-bold" style={{ color: "#b9c9bc" }}>Kursi kosong · {teamOf(table.seats.length + i)}</span>
              {!table.seated && table.phase === "lobby" ? (
                <button type="button" className="btn btn-sm btn-gold" disabled={me.chips < table.ante}
                  aria-label={`Duduk di kursi kosong Gaple, ante ${fmt(table.ante)} chip`}
                  onClick={() => act(() => api.joinTable({ token, tableId: table.id }))}>
                  Duduk · {fmt(table.ante)}
                </button>
              ) : (
                <span className="text-xs" style={{ color: "#b9c9bc" }}>{table.phase === "lobby" ? "menunggu pemain" : "babak berjalan"}</span>
              )}
            </div>
          ))}
        </div>

        <div className="mx-auto my-3 max-w-2xl rounded-lg px-3 py-3" style={{ background: "rgba(0,0,0,0.25)" }} aria-label="Rantai domino di meja">
          {g && g.playedCount > 0 ? (
            <>
              <div className="flex items-center gap-2">
                <span className="rounded-md px-2 py-1 text-xs font-extrabold" style={{ background: "var(--gold)", color: "#171106" }} aria-label={`Ujung kiri terbuka ${g.boardLeft}`}>
                  ◀ {g.boardLeft}
                </span>
                <div className="flex flex-wrap gap-1 flex-1 justify-center">
                  {g.played.map((p, i) => (
                    <DominoTile key={i} tile={p.tile} horizontal small />
                  ))}
                </div>
                <span className="rounded-md px-2 py-1 text-xs font-extrabold" style={{ background: "var(--gold)", color: "#171106" }} aria-label={`Ujung kanan terbuka ${g.boardRight}`}>
                  {g.boardRight} ▶
                </span>
              </div>
              <p className="text-center text-xs mt-2" style={{ color: "#b9c9bc" }}>
                Ujung terbuka: <strong style={{ color: "var(--gold-bright)" }}>{g.boardLeft}</strong> dan <strong style={{ color: "var(--gold-bright)" }}>{g.boardRight}</strong> — mainkan kartu yang memuat angka itu.
              </p>
            </>
          ) : (
            <p className="text-center text-sm" style={{ color: "#b9c9bc" }}>
              {table.phase === "play" ? (g?.leadNote ?? "Menunggu kartu pembuka…") : "Rantai masih kosong — babak belum dibagikan."}
            </p>
          )}
        </div>

        {g?.lastDealResult && table.phase === "play" && (
          <p className="mx-auto max-w-lg text-center text-xs mb-2" style={{ color: "#b9c9bc" }}>{g.lastDealResult}</p>
        )}
        {table.lastResult && table.phase === "lobby" && (
          <p role="status" className="mx-auto max-w-lg rounded-lg px-3 py-2 text-center text-sm font-semibold mb-2" style={{ background: "rgba(0,0,0,0.30)", border: "1px solid var(--gold)" }}>
            {table.lastResult}
          </p>
        )}

        {myIdx >= 0 && (
          <div className="text-center">
            <div className="flex items-center justify-center gap-2">
              <SeatChip seat={table.seats[myIdx]!} teamLabel={teamOf(myIdx)} />
              {myTurn && g && <TimerRing endsAt={g.turnEndsAt} totalSec={table.clockSec} serverNow={world.serverNow} size={40} />}
            </div>
            {g && table.phase === "play" && (
              <>
                <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>
                  {myTurn
                    ? g.stuck
                      ? folk
                        ? "Buntu! Tidak ada kartu yang cocok — ketuk satu kartu untuk dibuang sebagai kartu mati (pip-nya tetap dihitung melawanmu)."
                        : "Buntu! Tidak ada kartu yang cocok — kamu boleh lewati giliran ini."
                      : g.playedCount === 0
                        ? (g.leadNote ?? "Kamu membuka — ketuk satu kartu.")
                        : "Giliranmu — ketuk kartu yang cocok dengan salah satu ujung emas."
                    : `Menunggu ${table.seats.find((s) => s.citizenId === g.turnCitizenId)?.name ?? "pemain lain"}…`}
                </p>
                <div className="flex flex-wrap justify-center gap-1.5 mt-2" role="group" aria-label="Kartu domino kamu">
                  {g.myHand.map((t, i) => {
                    const f = fits(t);
                    const playable = myTurn && !g.stuck && (g.playedCount === 0 ? leadOk(t) : f.l || f.r);
                    return (
                      <button key={i} type="button" disabled={!myTurn || (!playable && !(folk && g.stuck))}
                        aria-label={`Mainkan domino ${t[0]} lawan ${t[1]}`}
                        className="rounded-[6px] p-0.5"
                        style={{ background: selected === i ? "rgba(201,162,39,0.35)" : "transparent", cursor: myTurn ? "pointer" : "default" }}
                        onClick={() => onTileClick(i)}>
                        <DominoTile tile={t} highlight={playable || (folk && g.stuck && myTurn)} dimmed={myTurn && !playable && !g.stuck} />
                      </button>
                    );
                  })}
                </div>
                {selected !== null && g.myHand[selected] && (
                  <div className="flex justify-center gap-2 mt-2">
                    <span className="text-xs self-center" style={{ color: "#b9c9bc" }}>Kartu ini cocok di dua ujung — pasang di:</span>
                    <button type="button" className="btn btn-sm btn-gold" onClick={() => playTile(selected, "left")}>Kiri ({g.boardLeft})</button>
                    <button type="button" className="btn btn-sm btn-gold" onClick={() => playTile(selected, "right")}>Kanan ({g.boardRight})</button>
                  </div>
                )}
                {!folk && myTurn && g.stuck && (
                  <button type="button" className="btn btn-gold mt-3" onClick={() => act(() => api.gaplePass({ token, tableId: table.id }))}>
                    Lewati giliran (pass)
                  </button>
                )}
                {folk && g.myDead.length > 0 && (
                  <div className="mt-3">
                    <p className="text-xs font-bold" style={{ color: "#b9c9bc" }}>KARTU MATIMU (pip dihitung melawanmu)</p>
                    <div className="flex justify-center gap-1 mt-1">
                      {g.myDead.map((t, i) => (
                        <DominoTile key={i} tile={t} small dead />
                      ))}
                    </div>
                  </div>
                )}
                <p className="text-xs mt-2" style={{ color: "#b9c9bc" }}>
                  Jam {table.clockSec} detik per giliran — kehabisan waktu memainkan kartu legal acak{folk ? " atau membuang kartu mati acak" : " atau lewati"}.
                </p>
              </>
            )}
          </div>
        )}
        <EmoteRow table={table} act={act} />
      </fieldset>
    </div>
  );
}

// ---------------- lobby + rules ----------------

// Option labels stay short enough to never truncate at 390px; the clock /
// jackpot-ticket / per-pip detail for the SELECTED tier renders as helper
// text under the select instead of being crammed into the option string.
const QQ_TIER_OPTS = [
  { key: "pemula", label: "Pemula — ante 10", detail: "Jam keputusan 30 dtk · tiket jackpot 10 chip" },
  { key: "standar", label: "Standar — ante 25", detail: "Jam keputusan 30 dtk · tiket jackpot 50 chip" },
  { key: "ekspres", label: "Ekspres — ante 10", detail: "Jam keputusan 15 dtk · tiket jackpot 25 chip" },
] as const;
const GAPLE_TIER_OPTS = [
  { key: "rendah", label: "Rendah — ante 10", detail: "Taruhan 1 chip per pip" },
  { key: "menengah", label: "Menengah — ante 50", detail: "Taruhan 5 chip per pip" },
  { key: "tinggi", label: "Tinggi — ante 250", detail: "Taruhan 25 chip per pip" },
] as const;
const EMOTE_NOTE = "Reaksi cepat saja — belum ada chat terbuka di meja.";

export function PvpSection({ world, act, orphanReason }: { world: World; act: Act; orphanReason?: string | null }) {
  const token = useToken();
  const me = world.me;
  const [game, setGame] = useState<"qiuqiu" | "gaple">("qiuqiu");
  const [qqTier, setQqTier] = useState<string>("pemula");
  const [gapleTier, setGapleTier] = useState<string>("rendah");
  const [variant, setVariant] = useState<"rakyat" | "turnamen">("rakyat");
  const [code, setCode] = useState("");
  const [focusId, setFocusId] = useState<number | null>(null);
  // Spectator guard: "Lihat meja" on another table while you are seated
  // must never silently pull your focus away — it asks first.
  const [spectateWarn, setSpectateWarn] = useState<CasinoTable | null>(null);
  const seatedTable = world.tables.find((t) => t.seated);
  const focused = world.tables.find((t) => t.id === focusId) ?? seatedTable ?? null;
  const tier = game === "qiuqiu" ? qqTier : gapleTier;
  const createAnte = game === "qiuqiu" ? (qqTier === "standar" ? 25 : 10) : gapleTier === "menengah" ? 50 : gapleTier === "tinggi" ? 250 : 10;
  return (
    <div className="grid gap-4">
      <Section icon="users" title="Meja PvP — warga asli, chip asli" flavour="Lobi meja bertier menurut besar taruhan: kode ruang untuk meja privat atau faksi, buy-in tertulis sebelum duduk, satu akun satu meja. Pengamat boleh menonton 1–2 ronde sebelum ikut — semua meja terlihat di bawah.">
        <div className="flex flex-wrap items-end gap-2 mb-3">
          <label className="flex flex-col gap-1 text-sm font-semibold">Permainan
            <select aria-label="Permainan meja baru" className="field" style={{ width: "min(210px, 100%)" }} value={game} onChange={(e) => setGame(e.target.value as "qiuqiu" | "gaple")}>
              <option value="qiuqiu">Domino QiuQiu (2–6)</option>
              <option value="gaple">Gaple 2v2 (4)</option>
            </select>
          </label>
          {game === "qiuqiu" ? (
            <span className="flex flex-col gap-1">
              <label className="flex flex-col gap-1 text-sm font-semibold">Tier QiuQiu
                <select aria-label="Tier QiuQiu" className="field" style={{ width: "min(240px, 100%)" }} value={qqTier} onChange={(e) => setQqTier(e.target.value)}>
                  {QQ_TIER_OPTS.map((t) => (
                    <option key={t.key} value={t.key}>{t.label}</option>
                  ))}
                </select>
              </label>
              <span className="text-xs font-normal text-[var(--dim)]">{QQ_TIER_OPTS.find((t) => t.key === qqTier)?.detail}</span>
            </span>
          ) : (
            <>
              <label className="flex flex-col gap-1 text-sm font-semibold">Sistem Gaple
                <select aria-label="Sistem Gaple" className="field" style={{ width: "min(240px, 100%)" }} value={variant} onChange={(e) => setVariant(e.target.value as "rakyat" | "turnamen")}>
                  <option value="rakyat">Rakyat — folk/Pagat</option>
                  <option value="turnamen">Turnamen — PORDI 2025</option>
                </select>
              </label>
              <span className="flex flex-col gap-1">
                <label className="flex flex-col gap-1 text-sm font-semibold">Tier Gaple
                  <select aria-label="Tier Gaple" className="field" style={{ width: "min(240px, 100%)" }} value={gapleTier} onChange={(e) => setGapleTier(e.target.value)}>
                    {GAPLE_TIER_OPTS.map((t) => (
                      <option key={t.key} value={t.key}>{t.label}</option>
                    ))}
                  </select>
                </label>
                <span className="text-xs font-normal text-[var(--dim)]">{GAPLE_TIER_OPTS.find((t) => t.key === gapleTier)?.detail}</span>
              </span>
            </>
          )}
          <span className="flex flex-col gap-1">
            <button type="button" className="btn" disabled={me.chips < createAnte || !!seatedTable || !!orphanReason}
              onClick={() => act(() => api.createTable({ token, game, tier: tier as never, variant }))}>
              Buka meja {game === "qiuqiu" ? "QiuQiu" : "Gaple"} · ante {fmt(createAnte)}
            </button>
            {orphanReason && (
              <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>{orphanReason}</span>
            )}
            {!orphanReason && me.chips < createAnte && (
              <span className="text-sm font-normal" style={{ color: "var(--danger)" }}>Nonaktif: butuh {fmt(createAnte - me.chips)} chip lagi untuk ante tier ini (chipmu {fmt(me.chips)}) — beli chip di dompet kasino di atas.</span>
            )}
            {!!seatedTable && (
              <span className="text-xs font-normal text-[var(--dim)]">Nonaktif: kamu sudah duduk di meja {seatedTable.code} — berdiri dulu untuk membuka meja baru.</span>
            )}
          </span>
          <span className="flex items-end gap-1">
            <label className="flex flex-col gap-1 text-sm font-semibold">Kode ruang
              <input {...FIELDS.joinTableByCode.code} aria-label="Kode ruang meja" className="field" style={{ width: 110, textTransform: "uppercase" }} value={code} onChange={(e) => setCode(e.target.value.replace(/\s+/g, "").toUpperCase())} placeholder="ABC123" autoCapitalize="characters" autoCorrect="off" />
            </label>
            <span className="flex flex-col gap-1">
              <button type="button" className="btn btn-ghost" disabled={code.trim().length < 4 || !!seatedTable || !!orphanReason} onClick={() => act(() => api.joinTableByCode({ token, code: code.trim().toUpperCase() }))}>
                Gabung via kode
              </button>
              {code.trim().length > 0 && code.trim().length < 4 && (
                <span className="text-xs font-normal" style={{ color: "var(--danger)" }}>Kode ruang 4–8 karakter — ketik {4 - code.trim().length} karakter lagi.</span>
              )}
            </span>
          </span>
        </div>
        {seatedTable && <p className="text-xs text-[var(--dim)] mb-2">Kamu sedang duduk di meja {seatedTable.code} — satu akun hanya boleh duduk di satu meja (aturan anti multi-tabling).</p>}
        <div className="grid gap-2">
          {world.tables.map((t) => {
            const max = t.game === "qiuqiu" ? 6 : 4;
            return (
              <div key={t.id} className="flex flex-wrap items-center gap-2 rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                <Icon name="domino" size={18} />
                <strong>{t.game === "qiuqiu" ? "Domino QiuQiu" : t.variant === "turnamen" ? "Gaple Turnamen" : "Gaple Rakyat"} · {t.code}</strong>
                <span className="text-xs text-[var(--dim)]">
                  Tier {t.tierLabel} · ante {fmt(t.ante)}{t.game === "gaple" ? ` · ${t.stakePerPip} chip/pip` : ` · jackpot ${fmt(t.jackpot)}`} · {t.phase === "play" ? "ronde berjalan" : `lobi · dibuka ${lobbyAgeText(t.createdAt, world.serverNow)} · ante kembali otomatis dalam ${timeLeft(t.lobbyExpiresAt, world.serverNow)}`}
                </span>
                <span className="flex items-center gap-1" aria-label={`${t.seats.length} dari ${max} kursi terisi`}>
                  {Array.from({ length: max }, (_, i) => (
                    <span key={i} className="rounded-full" style={{ width: 10, height: 10, background: i < t.seats.length ? "var(--gold)" : "transparent", border: "1.5px solid var(--dim)" }} />
                  ))}
                  <span className="text-xs text-[var(--dim)]">{t.seats.length}/{max}</span>
                </span>
                <span className="text-xs text-[var(--dim)]">{t.seats.map((s) => s.name).join(", ") || "kosong"}</span>
                <span className="flex-1" />
                <button type="button" className="btn btn-sm btn-ghost" aria-pressed={focused?.id === t.id}
                  onClick={() => {
                    if (focused?.id === t.id) { setFocusId(null); return; }
                    if (seatedTable && seatedTable.id !== t.id) { setSpectateWarn(t); return; }
                    setFocusId(t.id);
                  }}>
                  {focused?.id === t.id ? (t.seated ? "Sembunyikan meja" : "Tutup tampilan") : "Lihat meja"}
                </button>
                {!t.seated && t.phase === "lobby" && (
                  <span className="flex flex-col items-end gap-0.5 max-w-full min-w-0">
                    <button type="button" className="btn btn-sm" disabled={me.chips < t.ante || !!seatedTable || !!orphanReason} onClick={() => act(() => api.joinTable({ token, tableId: t.id }))}>
                      Duduk · {fmt(t.ante)}
                    </button>
                    {orphanReason && <span className="text-sm font-semibold text-right" style={{ color: "var(--danger)", overflowWrap: "break-word" }}>{orphanReason}</span>}
                    {me.chips < t.ante && <span className="text-xs text-right" style={{ color: "var(--danger)", overflowWrap: "break-word" }}>butuh {fmt(t.ante - me.chips)} chip lagi</span>}
                    {me.chips >= t.ante && !!seatedTable && <span className="text-xs text-[var(--dim)] text-right" style={{ overflowWrap: "break-word" }}>kamu sudah duduk di meja {seatedTable.code}</span>}
                  </span>
                )}
                {t.seated && t.phase === "lobby" && (
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.leaveTable({ token, tableId: t.id }))}>Berdiri (ante kembali)</button>
                )}
                {t.seated && t.phase === "play" && (
                  <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Ronde berjalan — berdiri terkunci sampai ronde selesai. "Sembunyikan meja" hanya menyembunyikan tampilan, kamu tetap duduk.</span>
                )}
                {t.seated && t.isHost && t.phase === "lobby" && (
                  <button type="button" className="btn btn-sm btn-gold" disabled={!!orphanReason || (t.game === "qiuqiu" ? t.seats.length < 2 : t.seats.length !== 4)}
                    onClick={() => act(() => api.startTableRound({ token, tableId: t.id }))}>
                    Mulai
                  </button>
                )}
              </div>
            );
          })}
          {world.tables.length === 0 && <p className="text-sm text-[var(--dim)]">Belum ada meja terbuka. Buka satu — kode ruangnya bisa dibagikan ke faksimu.</p>}
        </div>
        <p className="text-xs text-[var(--dim)] mt-2">{EMOTE_NOTE} Chip hanya fiktif — tidak ada uang asli di meja mana pun.</p>
      </Section>

      {spectateWarn && seatedTable && (
        <div role="alert" className="panel p-4" style={{ borderColor: "var(--gold)", background: "var(--surface-2)" }}>
          <p className="font-bold">Kamu sedang duduk di meja {seatedTable.code}.</p>
          <p className="text-sm text-[var(--dim)] mt-1">
            Membuka meja {spectateWarn.code} tidak mengeluarkanmu dari mejamu — kamu tetap duduk dan bermain di sana — tetapi fokus tampilan berpindah dan kamu bisa melewatkan giliranmu. Menonton meja lain selalu sebagai penonton (mode Menonton), tanpa kursi dan tanpa kartu.
          </p>
          <div className="flex flex-wrap gap-2 mt-3">
            <button type="button" className="btn btn-gold btn-sm" onClick={() => { setFocusId(spectateWarn.id); setSpectateWarn(null); }}>
              Tetap duduk di mejaku — menonton meja {spectateWarn.code}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSpectateWarn(null)}>
              Batal — tetap di meja {seatedTable.code}
            </button>
          </div>
        </div>
      )}

      {focused && !focused.seated && (
        <div role="status" className="panel spectator-sticky px-4 py-3 flex flex-wrap items-center gap-2" style={{ borderColor: "var(--gold)", borderWidth: 2 }}>
          <span className="rounded px-2 py-1 text-xs font-extrabold" style={{ background: "var(--gold)", color: "#171106" }}>MENONTON</span>
          <p className="text-sm">
            Kamu hanya menyaksikan meja {focused.code} — bukan pemain di meja ini, tidak ada kartu atau chip-mu yang terlibat.
            {seatedTable && focused.id !== seatedTable.id ? ` Kamu tetap duduk dan bermain di meja ${seatedTable.code}.` : ""}
          </p>
        </div>
      )}
      {focused && (focused.game === "qiuqiu" ? <QqTableView table={focused} world={world} act={act} orphanReason={orphanReason} /> : <GapleTableView table={focused} world={world} act={act} orphanReason={orphanReason} />)}

      <Section icon="book" title="Aturan rumah — tertulis di meja" flavour="Dua sistem Gaple tidak pernah dicampur di satu meja; definisi tangan spesial QiuQiu juga satu versi per meja.">
        <details className="mb-2">
          <summary className="font-bold cursor-pointer">Domino QiuQiu — aturan kanonik (sumber: Pagat, ruangan IDN)</summary>
          <div className="text-sm grid gap-1.5 mt-2 text-[var(--dim)]">
            <p><strong className="text-[var(--text)]">Alur:</strong> ante → 3 kartu → putaran taruhan 1 → kartu ke-4 → putaran taruhan 2 → showdown. Aksi: Cek, Ikut, Lipat, Naik (batas tetap +1 ante), All-in. Pot samping (side pot) berlaku — pemain all-in hanya bisa memenangkan chip yang ia tutupi.</p>
            <p><strong className="text-[var(--text)]">Nilai:</strong> empat kartu dibagi dua pasang; nilai pasang = total pip mod-10. Pasangan atas dibandingkan dulu, lalu pasangan bawah, lalu pip tertinggi. Kamu <em>memilih sendiri</em> pasanganmu dari 3 kemungkinan — itu inti skill QiuQiu; tanpa pilihan, server memakai pasangan terbaikmu.</p>
            <p><strong className="text-[var(--text)]">Tangan spesial (di atas 9-9):</strong> Enam Dewa → Murni Besar (total pip ≥ 39) → Murni Kecil (total pip ≤ 9) → Tiga Balak (tiga kartu ganda, mengalahkan 9-9).</p>
            <p><strong className="text-[var(--text)]">Definisi rumah Enam Dewa:</strong> empat balak (versi operator). Versi rakyat Pagat memakai empat kartu yang memuat angka 6 ([6|0], [5|1], [4|2], [3|3]). Keduanya tidak pernah dicampur — versi operator dipakai di semua meja sampai pemilik memutuskan sebaliknya.</p>
            <p><strong className="text-[var(--text)]">Rake 3%</strong> dari pot dibulatkan ke bawah (mis. pot 90 → rake 2, pemenang menerima 88; seri pot 90 → 44/44), cap 1× ante, pot mikro (di bawah 5× ante) bebas rake — mengikuti tarif IDN (flat 3%) dan kisaran pasar 1–5% yang tercatat di riset.</p>
            <p><strong className="text-[var(--text)]">Jackpot:</strong> hanya dari tiket yang dibeli sukarela di lobi sebelum kartu dibagikan; pemegang tiket yang memenangkan showdown dengan tangan spesial (Murni Besar/Kecil, Enam Dewa) mengambil pool — bila lebih dari satu pemenang, pool dibagi rata dibulatkan ke bawah per pemenang dan sisanya tetap di pool sebagai carry-over ronde berikut (mis. pool 101, dua pemenang: 50/50, sisa 1 carry). Berdiri di lobi mengembalikan ante + harga tiket dan mengeluarkan kontribusimu dari pool; carry-over yang belum dimenangkan kembali sebanding kontribusi ke pembeli tiket saat meja tutup/kedaluwarsa, termasuk pembeli yang sudah berdiri. Kartu yang dilipat tidak pernah lolos jackpot.</p>
            <p><strong className="text-[var(--text)]">Jam:</strong> 30 detik per keputusan (15 detik di meja Ekspres). Kehabisan waktu = cek otomatis bila gratis, lipat otomatis bila menghadapi taruhan — tidak pernah auto-ikut. Jam giliran berikutnya berurutan dari tenggat sebelumnya, jadi meja yang semua pemainnya AFK selesai dalam satu sweep server, bukan satu giliran per poll. Setiap ronde memakai 1 Tiket Kasino per pemain dan kerugian PvP dihitung ke batas rugi harian 2.000 chip. Riwayat tangan dan nilai tanganmu selalu terlihat di meja.</p>
          </div>
        </details>
        <details>
          <summary className="font-bold cursor-pointer">Gaple — Rakyat (folk/Pagat) vs Turnamen (PORDI 2025)</summary>
          <div className="text-sm grid gap-1.5 mt-2 text-[var(--dim)]">
            <p><strong className="text-[var(--text)]">Rakyat:</strong> 7 kartu, semua 28 kartu terbagi. Babak pertama dibuka pemegang [0|0]; babak berikutnya dibuka pemenang lalu dan wajib balak (hak berpindah bila tak punya). <em>Buntu = buang satu kartu mati tertutup</em> — pip kartu mati tetap dihitung melawanmu. Ada bagi-ulang bila seseorang memegang 5+ balak. [0|0] bernilai 25 bila kamu tak memegang kartu blank lain. Pemenang = pip tim terendah (rekan seberang dijumlahkan); domi membuat tim pemain itu menang. Bayaran: selisih pip tim × tarif per pip, dibagi dua pemain per tim; kekurangan di atas ante diambil dari dompet, dibatasi sisa batas rugi harianmu. Setiap pertandingan memakai 1 Tiket Kasino per pemain.</p>
            <p><strong className="text-[var(--text)]">Turnamen:</strong> 7 kartu; babak pertama dibuka pemegang [6|6], babak berikutnya oleh pemenang babak (kartu apa pun). Buntu = <em>lewati (pass)</em>, tidak ada kartu mati. Domi berpoin: biasa +1, Balak +2, Ceki +2, Ceki Habis +3, Ceki Balak +3, Ceki Palang +4. Papan terkunci (Domi Kandang): tim pengunci berpip lebih rendah +2, seri → lawan +1, lawan lebih rendah → lawan +3. Tim pertama mencapai 7 poin memenangkan pertandingan dan membagi pot. Jam 15 detik; kehabisan waktu memainkan kartu legal acak atau pass.</p>
            <p><strong className="text-[var(--text)]">Rake Gaple 3%</strong> (cap 10 chip) adalah <em>pilihan desain</em> dengan basis berbeda per varian: Rakyat 3% dari kemenangan bersih tim pemenang (2× bayaran per pemain, dibulatkan ke bawah — pot 200 dengan selisih pip kecil bisa ber-rake 0), Turnamen 3% dari pot. Tidak ada angka rake Gaple yang diterbitkan di mana pun; Higgs memonetisasi lewat penjualan chip/VIP, bukan rake. Tidak ada house edge yang diaudit untuk domino Indonesia — permainan PvP tidak punya house edge; satu-satunya potongan rumah adalah rake di atas.</p>
            <p><strong className="text-[var(--text)]">Sumber:</strong> pagat.com (QiuQiu & Gaple rakyat), gaple.ankassa-digital.com (aturan aplikasi PORDI 2025 — label aplikasinya sendiri), Higgs Domino & IDN Poker untuk bentuk lobi/ruangan. Stakes rupiah dan jackpot operator di sumber adalah milik operator, bukan aturan universal — di sini semua chip fiktif.</p>
          </div>
        </details>
      </Section>
    </div>
  );
}
