// Game panels: Citizen, Companies, Market/Bursa, KNC, Politics, War, World.
// Every control calls a server action; nothing here keeps game state locally.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { Icon, type IconName } from "./icons";
import { ITEM_NAMES, fmt, pctText, timeLeft, travelBlockReason, type KoranArticle, type WeatherEffect, type World } from "./lib";
import { PropertySection } from "./property";
import { TradingSection } from "./trading";
import { api } from "./api";

const FIELDS = actionFields<typeof Actions>();

export type Act = (fn: () => Promise<{ message: string }>, opts?: { suppressNotice?: boolean; suppressOkNotice?: boolean }) => void;

export function Section({ icon, title, flavour, children }: { icon: IconName; title: string; flavour?: string; children: ReactNode }) {
  return (
    <section className="panel p-4">
      <div className="mb-1 flex items-center gap-2">
        <span className="text-[var(--gold-text)]"><Icon name={icon} size={20} /></span>
        <h2 className="text-lg font-bold">{title}</h2>
      </div>
      {flavour && <p className="font-flavour mb-3 text-sm text-[var(--dim)]">{flavour}</p>}
      {children}
    </section>
  );
}

export function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 py-2 border-b border-[var(--border)] last:border-0">{children}</div>;
}

// Price sparkline from REAL server-recorded trade prices only. Fewer than
// two recorded fills renders an honest empty state, never invented points.
export function PriceSparkline({ prices, label }: { prices: number[]; label: string }) {
  if (prices.length < 2) {
    return <p className="text-xs text-[var(--dim)]">Riwayat harga {label}: baru {prices.length} transaksi tercatat di server — grafik muncul setelah minimal 2 transaksi.</p>;
  }
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const span = Math.max(1, max - min);
  const pts = prices.map((v, i) => `${(i / (prices.length - 1)) * 116 + 2},${30 - ((v - min) / span) * 26}`).join(" ");
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <svg width="120" height="34" role="img" aria-label={`Grafik riwayat harga ${label}: ${prices.length} transaksi tercatat, dari ${fmt(prices[0]!)} ke ${fmt(prices[prices.length - 1]!)} gold, terendah ${fmt(min)}, tertinggi ${fmt(max)}`}>
        <polyline points={pts} fill="none" stroke="var(--gold)" strokeWidth="2" />
      </svg>
      <span className="text-xs text-[var(--dim)] tabular-nums">{prices.length} transaksi tercatat · {fmt(prices[0]!)} → {fmt(prices[prices.length - 1]!)} gold · rendah {fmt(min)} · tinggi {fmt(max)}</span>
    </span>
  );
}

function weatherEffectLine(w: WeatherEffect): string {
  return `produksi perusahaan ${pctText(w.productionPct)} · damage perang ${pctText(w.warPct)} · tarif terbang ${w.travelGold} gold · crash balapan +${w.crashAddPp} poin persen`;
}

// Cuaca & Musim — the Peta panel directly under the map legend, above
// Misi Harian. Every number is the server snapshot's (world.weather):
// season state, my daerah today + tomorrow forecast, and the full printed
// effect/probability table for the current season. A new UTC day's
// weather plays ONE 200 ms reveal (seen-day pattern, like Peristiwa
// Bursa) — the 2.5 s poll and opening the page replay nothing. The map
// polygons are never recoloured for weather: gold/white stays founding.
export function WeatherPanel({ world }: { world: World }) {
  const w = world.weather;
  const seenDayRef = useRef<number | null>(null);
  const [freshDay, setFreshDay] = useState<number | null>(null);
  useEffect(() => {
    if (seenDayRef.current === null) {
      seenDayRef.current = w.day;
      return;
    }
    if (seenDayRef.current !== w.day) {
      seenDayRef.current = w.day;
      setFreshDay(w.day);
      const t = setTimeout(() => setFreshDay(null), 700);
      return () => clearTimeout(t);
    }
  }, [w.day]);
  const cols = "grid grid-cols-3 sm:grid-cols-6 items-baseline gap-x-2 gap-y-0.5 text-xs tabular-nums";
  return (
    <section className={`panel p-4${freshDay === w.day ? " anim-weather-in" : ""}`} aria-label="Cuaca dan musim">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="text-[var(--gold-text)]"><Icon name="cloud" size={20} /></span>
        <h2 className="text-lg font-bold">Cuaca &amp; Musim</h2>
        <span className="w-full text-sm text-[var(--dim)] sm:w-auto">
          Musim <strong style={{ color: "var(--text)" }}>{w.seasonLabel}</strong> · hari {w.phaseDay}/{w.phaseDays} · berikutnya ({w.nextSeasonLabel}) dalam {w.daysToNextSeason} hari
        </span>
        <span className="flex-1" />
        <span className="w-full text-xs text-[var(--dim)] sm:w-auto">Cuaca berganti dalam {timeLeft(w.expiresAt, world.serverNow)} (tengah malam UTC)</span>
      </div>
      <div className="grid gap-1 text-sm">
        <p>
          Hari ini di <strong>{w.myRegionName}</strong>: <strong>{w.today.label}</strong> — {weatherEffectLine(w.today)}.
        </p>
        <p className="text-[var(--dim)]">
          Besok (prakiraan, bukan kepastian): <strong style={{ color: "var(--text)" }}>{w.tomorrow.label}</strong> — rincian efeknya sama seperti baris {w.tomorrow.label} di tabel bawah bila prakiraan itu yang terjadi.
        </p>
      </div>
      <div className="mt-3 rounded-lg p-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }} aria-label={`Tabel efek cuaca musim ${w.seasonLabel}`}>
        <div className={`${cols} font-bold text-[var(--dim)] hidden sm:grid`}>
          <span>Cuaca</span><span>Peluang</span><span>Produksi</span><span>Perang</span><span>Tarif</span><span>Crash balapan</span>
        </div>
        {w.table.map((row) => (
          <div key={row.key} className={`${cols} mt-2 sm:mt-1${row.key === w.today.key ? " font-bold" : ""}`}>
            <span className="col-span-3 sm:col-span-1">{row.label}{row.key === w.today.key ? " (di sini hari ini)" : ""}</span>
            <span><span className="sm:hidden text-[var(--dim)]">Peluang </span>{row.probabilityPct}%</span>
            <span><span className="sm:hidden text-[var(--dim)]">Produksi </span>{pctText(row.productionPct)}</span>
            <span><span className="sm:hidden text-[var(--dim)]">Perang </span>{pctText(row.warPct)}</span>
            <span><span className="sm:hidden text-[var(--dim)]">Tarif </span>{row.travelGold} gold</span>
            <span><span className="sm:hidden text-[var(--dim)]">Crash </span>+{row.crashAddPp} pp</span>
          </div>
        ))}
        <p className="mt-2 text-sm text-[var(--dim)]">
          <strong style={{ color: "var(--text)" }}>Crash +4 pp</strong> artinya peluang tabrakan balapan naik 4 poin persen di atas peluang dasarmu (mis. dasar 4% menjadi 8%) — bukan naik 4% dari angka dasar. Total peluang crash maks 8%.
          Peluang adalah peluang musim {w.seasonLabel} per daerah per hari; produksi dibulatkan ke bawah.
        </p>
      </div>
      <p className="mt-2 text-sm text-[var(--dim)]">Siklus musim permainan 28 hari — bukan data BMKG. Satu langit untuk semua warga. Besok di atas adalah <strong>prakiraan</strong>, bukan kepastian: tarif terbang dan durasi final selalu dihitung dari cuaca pada hari kamu berangkat.</p>
      {(() => {
        const counts = new Map<string, number>();
        for (const r of world.regions) counts.set(r.weather.label, (counts.get(r.weather.label) ?? 0) + 1);
        return (
          <details className="mt-3">
            <summary className="text-sm font-semibold cursor-pointer" style={{ minHeight: "2.75rem", display: "flex", alignItems: "center" }}>
              Cuaca 38 daerah hari ini — {[...counts.entries()].map(([k, v]) => `${k} ${v}`).join(" · ")} (ketuk untuk rincian + prakiraan besok)
            </summary>
            <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3 text-sm mt-1">
              {world.regions.map((r) => (
                <p key={r.id} className="rounded-lg px-2 py-1" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                  <strong>{r.name}</strong>: {r.weather.label} · tarif {r.weather.travelGold} gold
                  <span className="block text-xs text-[var(--dim)]">Besok (prakiraan): {r.weather.tomorrowLabel}</span>
                </p>
              ))}
            </div>
          </details>
        );
      })()}
    </section>
  );
}

// Mirrors the server's CRIMES table (server/src/game.ts) — the server rolls
// the dice; these are the exact base odds and pay ranges it resolves with.
const CRIMES = [
  { key: "search", name: "Cari Uang Receh", desc: "Menggeledah saku dan laci yang terlupakan.", nerve: 2, chance: 92, payMin: 3, payMax: 7, jailMin: 5 },
  { key: "shoplift", name: "Mengutil di Toko", desc: "Menyelipkan barang dagangan ke dalam jaket.", nerve: 4, chance: 85, payMin: 8, payMax: 18, jailMin: 10 },
  { key: "pickpocket", name: "Copet Dompet", desc: "Mengambil dompet di tengah keramaian pasar.", nerve: 5, chance: 80, payMin: 10, payMax: 24, jailMin: 15 },
  { key: "graffiti", name: "Corat-coret Grafiti", desc: "Mencoret tembok kota dengan cat semprot.", nerve: 3, chance: 88, payMin: 5, payMax: 12, jailMin: 8 },
  { key: "skimming", name: "Skimming Kartu ATM", desc: "Memasang alat penyalin data di mesin ATM.", nerve: 6, chance: 72, payMin: 15, payMax: 32, jailMin: 25 },
  { key: "burglary", name: "Bobol Rumah", desc: "Membobol rumah kosong di malam hari.", nerve: 8, chance: 66, payMin: 22, payMax: 48, jailMin: 40 },
  { key: "bootleg", name: "Jual Miras Ilegal", desc: "Mengedarkan minuman keras tanpa izin.", nerve: 10, chance: 60, payMin: 32, payMax: 66, jailMin: 60 },
];
const CITY_JOBS = [
  { key: "army", name: "Tentara — Prajurit", pay: 13, xp: 9, minLevel: 1, energy: 10 },
  { key: "grocer", name: "Toko Kelontong — Penata Rak", pay: 15, xp: 5, minLevel: 1, energy: 10 },
  { key: "dealer", name: "Kasino — Bandar Meja", pay: 18, xp: 6, minLevel: 5, energy: 10 },
  { key: "medic", name: "Medis — Mahasiswa Koas", pay: 24, xp: 8, minLevel: 10, energy: 15 },
];
const STAT_LABELS: Record<string, string> = { strength: "Kekuatan", defense: "Pertahanan", speed: "Kecepatan", dexterity: "Ketangkasan" };

export function CitizenPanel({ world, act, onTrade }: { world: World; act: Act; onTrade: (citizenId: number) => void }) {
  const me = world.me;
  const token = useToken();
  const [target, setTarget] = useState<number>(0);
  const [outcome, setOutcome] = useState<"leave" | "mug" | "hospitalise">("leave");
  const [confirmAttack, setConfirmAttack] = useState(false);
  const [confirmBust, setConfirmBust] = useState<number | null>(null);
  const [confirmUse, setConfirmUse] = useState<string | null>(null);
  const [gymFeedback, setGymFeedback] = useState<{ seq: number; text: string } | null>(null);
  const [crimeFeedback, setCrimeFeedback] = useState<{ seq: number; text: string } | null>(null);
  const others = world.players.filter((p) => p.id !== me.id);
  const chosen = others.find((p) => p.id === target) ?? others[0];
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2">
        <Section icon="heart" title="Batas bar & levelmu" flavour="Kenapa batasnya di atas 100? Karena batas bar tumbuh bersama level — angka di header adalah batas Levelmu saat ini, dihitung server.">
          <p className="text-sm">Kamu <strong>Level {me.level}</strong> — batas bar-mu sekarang:</p>
          <div className="mt-2 grid grid-cols-2 gap-2 lg:grid-cols-4">
            {[
              ["ENERGI", me.energyCap, "100 + 5 × (Level − 1), mentol 300"],
              ["NYAWA", me.lifeCap, "tumbuh tiap level dari 100 di Level 1"],
              ["NYALI", me.nerveCap, `dari XP kejahatan (+5 tiap 50 XP, mentol 60) — XP kejahatanmu ${fmt(me.crimeXp)}`],
              ["BAHAGIA", 100, "selalu 100"],
            ].map(([label, cap, how]) => (
              <div key={label as string} className="rounded-lg p-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                <p className="text-xs font-extrabold tracking-wide text-[var(--dim)]">{label}</p>
                <p className="text-2xl font-extrabold tabular-nums">{fmt(cap as number)}</p>
                <p className="text-sm text-[var(--dim)]">{how}</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-sm text-[var(--dim)]">Naikkan level lewat gym, kerja, misi, dan perang untuk menaikkan batas Energi dan Nyawa.</p>
        </Section>
      </div>
      <Section icon="dumbbell" title="Gym" flavour="Bahagia adalah penggandanya — warga yang bahagia berlatih lebih keras.">
        {gymFeedback && (
          <p key={gymFeedback.seq} role="status" className="mb-2"><span className="feedback-chip anim-stat-pop">{gymFeedback.text}</span></p>
        )}
        {(["strength", "defense", "speed", "dexterity"] as const).map((stat) => {
          const myCountryGym = world.countries.find((c) => c.id === me.countryId);
          const gymCost = myCountryGym && myCountryGym.policy === "latihan" && myCountryGym.policyUntil > world.serverNow ? 9 : 10;
          const gain = Math.min(1000 - me[stat], Math.max(1, Math.round((6 * (1 - me[stat] / 1000) + 2) * (0.5 + me.happy / 100) * (1 + world.education.bonuses.gymPct / 100))));
          const gymBlocked = me.jailedUntil > world.serverNow ? "kamu di penjara" : me.hospitalUntil > world.serverNow ? "kamu di rumah sakit" : me[stat] >= 1000 ? "stat sudah di batas maksimum 1.000" : null;
          return (
          <Row key={stat}>
            <span className="w-28 font-semibold">{STAT_LABELS[stat]}</span>
            <span className="tabular-nums">{fmt(me[stat])}</span>
            <span className="text-xs text-[var(--dim)]">pratinjau: +{fmt(gain)} → {fmt(me[stat] + gain)} · −{gymCost} Energi{gymCost === 9 ? " (kebijakan Latihan −10%)" : ""} · Bahagia tidak terbakar · +2 XP</span>
            <span className="flex-1" />
            <button type="button" className="btn btn-sm" disabled={me.energy < gymCost || !!me.travel || !!gymBlocked}
              onClick={() => act(async () => {
                const r = await api.trainGym({ token, stat });
                setGymFeedback({ seq: Date.now(), text: `+${fmt(gain)} ${STAT_LABELS[stat]} — sekarang ${fmt(me[stat] + gain)}` });
                return r;
              }, { suppressOkNotice: true })}>
              Latih · {gymCost} Energi
            </button>
            {me.travel
              ? <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Latih")}</span>
              : gymBlocked
                ? <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Latih nonaktif: {gymBlocked}.</span>
                : me.energy < gymCost && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Latih nonaktif: butuh {gymCost} Energi, kamu punya {fmt(me.energy)}.</span>}
          </Row>
          );
        })}
        <p className="mt-2 text-xs text-[var(--dim)]">Pratinjau memakai rumus server persis (hasil menurun: (6×(1−stat/1000)+2) × pengganda Bahagia{world.education.bonuses.gymPct > 0 ? ` × ${(1 + world.education.bonuses.gymPct / 100).toLocaleString("id-ID")} Jalur Ilmu Olahraga (+${world.education.bonuses.gymPct}%)` : ""}) — hasil sebenarnya sama dengan pratinjau ini.</p>
      </Section>

      <Section icon="mask" title="Kejahatan" flavour="Nyali adalah modal nekatmu. Gagal berarti penjara atau rumah sakit — diputuskan server, bukan browser-mu.">
        {crimeFeedback && (
          <p key={crimeFeedback.seq} role="status" className="mb-2"><span className="feedback-chip anim-stat-pop">{crimeFeedback.text}</span></p>
        )}
        {CRIMES.map((c) => {
          const psych = world.education.bonuses.crimePp;
          const xpBonus = Math.min(10, me.crimeXp / 20);
          const eff = Math.min(97, c.chance + xpBonus + psych);
          const failP = 100 - eff;
          const jailP = failP * 0.6;
          const hospP = failP * 0.2;
          const fizzleP = failP * 0.2;
          const pct = (n: number) => `${n.toLocaleString("id-ID", { maximumFractionDigits: 1 })}%`;
          return (
          <Row key={c.key}>
            <span className="min-w-0">
              <span className="font-semibold block">{c.name}</span>
              <span className="text-sm text-[var(--dim)] block">{c.desc}</span>
              <span className="text-xs text-[var(--dim)] block">
                Biaya {c.nerve} Nyali · peluang berhasilmu {pct(eff)} (dasar {c.chance}% + XP kejahatan {pct(xpBonus)}{psych ? ` + Jalur Psikologi ${psych}%` : " — Jalur Psikologi menambah sampai +15%"}, maks 97%) ·
                bayaran {c.payMin}–{c.payMax} gold · gagal: penjara {c.jailMin} menit ({pct(jailP)}), rumah sakit 30 menit + nyawa separuh ({pct(hospP)}), meleset tanpa apa-apa ({pct(fizzleP)})
              </span>
            </span>
            <span className="flex-1" />
            <button type="button" className="btn btn-sm" disabled={me.nerve < c.nerve || !!me.travel}
              onClick={() => act(async () => {
                const r = await api.commitCrime({ token, crime: c.key });
                setCrimeFeedback({ seq: Date.now(), text: r.message });
                return r;
              }, { suppressOkNotice: true })}>
              Lakukan
            </button>
            {me.travel
              ? <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Kejahatan")}</span>
              : me.nerve < c.nerve && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Nonaktif: butuh {c.nerve} Nyali, kamu punya {me.nerve}.</span>}
          </Row>
          );
        })}
        <p className="mt-2 text-xs text-[var(--dim)]">XP Kejahatan {fmt(me.crimeXp)} (maks 400) — setiap 50 XP menaikkan batas Nyali alamimu sebesar 5 (maks 60). Berhasil: +Nyali yang dipakai sebagai XP Kejahatan, XP warga sebanding tingkatnya, dan misi/pencapaian kejahatan hanya dihitung dari keberhasilan. Gagal tertangkap: penjara + XP Kejahatan −sebesar Nyali kejahatannya; terluka/meleset: −setengahnya (dibulatkan ke atas).</p>
      </Section>

      <Section icon="swords" title="Serang warga" flavour="25 Energi. Kecepatan mengalahkan Ketangkasan untuk mendaratkan pukulan; Kekuatan mengalahkan Pertahanan untuk melukai.">
        {world.partyWars.myWar && (
          <p className="mb-3 rounded-lg px-3 py-2 text-sm font-semibold" style={{ background: "var(--surface-2)", border: "1px solid var(--gold)" }} role="status">
            Perang Partai aktif: partaimu melawan <strong>{world.partyWars.myWar.enemyName}</strong> (skor {fmt(world.partyWars.myWar.attacker.score)}–{fmt(world.partyWars.myWar.defender.score)}, berakhir dalam {timeLeft(world.partyWars.myWar.endsAt, world.serverNow)}).
            Menang dengan hasil <strong>Rampok</strong> atau <strong>Masukkan rumah sakit</strong> atas anggota roster {world.partyWars.myWar.enemyName} mencetak poin untuk partaimu — hasil Lepaskan tidak mencetak poin.
          </p>
        )}
        {others.length === 0 && <p className="text-sm text-[var(--dim)]">Belum ada warga lain — multiplayer butuh pemain kedua. Daftarkan akun lain di browser kedua untuk berlatih tanding.</p>}
        {others.length > 0 && chosen && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-sm">
              Sasaran
              <select aria-label="Sasaran serangan" className="field" value={chosen.id} onChange={(e) => { setTarget(Number(e.target.value)); setConfirmAttack(false); }}>
                {others.map((p) => {
                  const est = world.regions.find((r) => r.id === p.regionId)?.travelEstimate;
                  const dist = p.regionId === me.regionId ? "daerah yang sama" : est ? `~${fmt(est.distanceKm)} km dari sini` : p.regionName;
                  return (
                    <option key={p.id} value={p.id}>{p.name} · Lv {p.level} · {p.traveling ? `sedang terbang dari ${p.regionName}` : `${p.regionName} (${dist})`} · total stat {fmt(p.totalStats)}{p.jailed ? " (di penjara)" : p.hospital ? " (di rumah sakit)" : ""}</option>
                  );
                })}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Hasil bila menang
              <select aria-label="Hasil serangan bila menang" className="field" value={outcome} onChange={(e) => { setOutcome(e.target.value as typeof outcome); setConfirmAttack(false); }}>
                <option value="leave">Lepaskan (XP terbanyak)</option>
                <option value="mug">Rampok (curi 5–15% gold)</option>
                <option value="hospitalise">Masukkan rumah sakit (kumpulkan bounty KNC)</option>
              </select>
            </label>
            {!confirmAttack ? (
              <button type="button" className="btn btn-danger" disabled={me.energy < 25 || chosen.jailed || chosen.hospital || chosen.traveling || !!me.travel || chosen.regionId !== me.regionId}
                aria-expanded={false}
                onClick={() => setConfirmAttack(true)}>
                Serang · 25 Energi
              </button>
            ) : (
              <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi serangan">
                <span className="text-sm font-semibold">
                  Serang {chosen.name} (Lv {chosen.level}) untuk 25 Energi? Bila menang: {outcome === "leave" ? "dia dibiarkan berdiri, kamu +8 XP" : outcome === "mug" ? "kamu merampok 5–15% goldnya (maks 500 gold, dikurangi 5% per level selisih di atasnya, min 20% dari hasil) dan dia masuk rumah sakit 40 menit, kamu +8 XP" : "dia masuk rumah sakit 120–210 menit dan bounty KNC atasnya (bila ada) dibayar kepadamu, kamu +5 XP"}. Bila kalah, kamu yang masuk rumah sakit 15–30 menit.
                </span>
                <button type="button" className="btn btn-danger" onClick={() => { setConfirmAttack(false); act(() => api.attackPlayer({ token, targetId: chosen.id, outcome })); }}>
                  Ya, serang {chosen.name}
                </button>
                <button type="button" className="btn btn-ghost" onClick={() => setConfirmAttack(false)}>Batal</button>
              </span>
            )}
            {(me.energy < 25 || chosen.jailed || chosen.hospital || chosen.traveling || me.travel) && (
              <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                {me.travel
                  ? `Serang nonaktif: kamu sedang terbang menuju ${me.travel.toName} — menyerang warga tidak bisa dari pesawat.`
                  : chosen.traveling
                    ? `${chosen.name} sedang terbang — warga yang sedang terbang tidak bisa diserang (tujuannya tidak diumumkan).`
                    : chosen.jailed ? `${chosen.name} sedang di penjara — tidak bisa diserang.` : chosen.hospital ? `${chosen.name} sedang di rumah sakit — tidak bisa diserang.` : `Serang nonaktif: butuh 25 Energi, kamu punya ${fmt(me.energy)}.`}
              </span>
            )}
            <button type="button" className="btn btn-ghost" onClick={() => onTrade(chosen.id)}>
              Tawar dagang
            </button>
          </div>
        )}
        {others.length > 0 && chosen && (
          <p className="mt-2 text-xs text-[var(--dim)]">
            Aturan jarak: serangan hanya bisa dilakukan di daerah yang sama — terbang ke daerah sasaran dulu. Sasaran yang baru mendarat kebal selama jendela penyamaran singkatnya, dan pasangan yang sama punya jeda 4 jam setelah serangan menang (Lepaskan/Rampok/Rumah sakit) sebelum bisa diserang lagi demi XP/gold.
          </p>
        )}
        {others.length > 0 && chosen && (
          <p className="mt-2 text-xs text-[var(--dim)]">Tawar dagang membuka tab Pasar &amp; Bursa dengan {chosen.name} sudah terpilih sebagai lawan dagang di bagian Perdagangan — tukar gold, KNC, saham, dan barang langsung, tanpa pajak.</p>
        )}
        {(() => {
          const law = world.education.bonuses;
          const selfCost = Math.max(1, Math.ceil(me.nerveCap / 2) - law.bustNerveDiscount);
          const otherCost = Math.max(1, 5 - law.bustNerveDiscount);
          const bustChance = Math.min(95, Math.min(90, 45 + me.dexterity / 5) + law.bustChancePp);
          const jailedOthers = world.players.filter((p) => p.jailed && p.id !== me.id && p.regionId === me.regionId);
          const jailedElsewhere = world.players.filter((p) => p.jailed && p.id !== me.id && p.regionId !== me.regionId).length;
          if (me.jailedUntil <= world.serverNow && jailedOthers.length === 0 && jailedElsewhere === 0) return null;
          return (
            <div className="mt-3">
              <p className="text-sm">
                <strong>Bebaskan dari penjara:</strong> peluang berhasilmu {bustChance.toLocaleString("id-ID", { maximumFractionDigits: 1 })}%
                {law.bustChancePp > 0 || law.bustNerveDiscount > 0
                  ? ` (termasuk Jalur Hukum: peluang +${law.bustChancePp} poin persen, biaya Nyali −${law.bustNerveDiscount})`
                  : " — Jalur Hukum menaikkan peluang (+3/+7 poin persen) dan memotong biaya Nyali (−1/−1)"}
                . Biaya: diri sendiri ½ bar Nyali{law.bustNerveDiscount > 0 ? ` − ${law.bustNerveDiscount}` : ""}  = {selfCost} Nyali · warga lain {otherCost} Nyali (min 1). Nyali tetap terpakai bila gagal dan hukuman penjara bertambah 5 menit (maks 60 menit dari sekarang).
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {me.jailedUntil > world.serverNow && (
                  <>
                    {confirmBust === me.id ? (
                      <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi bebaskan diri">
                        <span className="text-sm font-semibold">Coba bebaskan diri seharga {selfCost} Nyali? Nyali tetap terpakai bila gagal.</span>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setConfirmBust(null); act(() => api.bustOut({ token, targetId: me.id })); }}>Ya, coba bebaskan diri</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmBust(null)}>Batal</button>
                      </span>
                    ) : (
                      <button type="button" className="btn btn-ghost btn-sm" disabled={me.nerve < selfCost || !!me.travel} aria-expanded={false} onClick={() => setConfirmBust(me.id)}>
                        Bebaskan diri ({selfCost} Nyali)
                      </button>
                    )}
                    {me.travel
                  ? <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Bebaskan diri")}</span>
                  : me.nerve < selfCost && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Bebaskan diri nonaktif: butuh {selfCost} Nyali, kamu punya {me.nerve}.</span>}
                  </>
                )}
                {jailedOthers.map((p) => (
                  <span key={p.id} className="flex flex-wrap items-center gap-2">
                    {confirmBust === p.id ? (
                      <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi bebaskan ${p.name}`}>
                        <span className="text-sm font-semibold">Coba bebaskan {p.name} seharga {otherCost} Nyali? Nyali tetap terpakai bila gagal.</span>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setConfirmBust(null); act(() => api.bustOut({ token, targetId: p.id })); }}>Ya, coba bebaskan {p.name}</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmBust(null)}>Batal</button>
                      </span>
                    ) : (
                      <>
                        <button type="button" className="btn btn-ghost btn-sm" disabled={me.nerve < otherCost || !!me.travel} aria-expanded={false} onClick={() => setConfirmBust(p.id)}>
                          Bebaskan {p.name} ({otherCost} Nyali)
                        </button>
                        {p.jailedUntil ? <span className="text-xs text-[var(--dim)]">sisa hukuman {timeLeft(p.jailedUntil, world.serverNow)}</span> : null}
                      </>
                    )}
                    {me.travel
                      ? <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, `Bebaskan ${p.name}`)}</span>
                      : me.nerve < otherCost && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Nonaktif: butuh {otherCost} Nyali, kamu punya {me.nerve}.</span>}
                  </span>
                ))}
              </div>
              {jailedElsewhere > 0 && <p className="mt-1 text-xs text-[var(--dim)]">{jailedElsewhere} warga lain dipenjara di daerah lain — pembebasan harus dilakukan dari daerah yang sama, jadi mereka tidak ditampilkan sebagai tombol di sini.</p>}
            </div>
          );
        })()}
      </Section>

      <Section icon="briefcase" title="Kerja" flavour="Shift kota dibayar harian; pos ADMIN dibayar per jam dari kas dunia — dan berhenti tersedia begitu kamu mencapai Level 10.">
        <div className="mb-3">
          {me.supplyClaimedToday ? (
            <p className="text-sm font-semibold text-[var(--dim)]">Pasokan harian hari ini sudah diklaim (+10 gold, +10 XP) — pasokan berikutnya datang pukul 07.00 WIB (tengah malam UTC).</p>
          ) : (
            <button type="button" className="btn btn-gold btn-sm" onClick={() => act(() => api.claimSupply({ token }))}>
              Klaim pasokan harian (+10 gold, +10 XP)
            </button>
          )}
        </div>
        <h3 className="font-semibold text-sm mb-1">Pekerjaan kota (1 shift/hari)</h3>
        {me.cityJobDoneToday && (
          <p className="text-sm font-semibold text-[var(--dim)] mb-1">Shift kota hari ini sudah selesai — kembali setelah pukul 07.00 WIB (tengah malam UTC).</p>
        )}
        {CITY_JOBS.map((j) => (
          <Row key={j.key}>
            <span>{j.name}</span>
            <span className="text-sm text-[var(--dim)]">{j.pay} gold · +{j.xp} XP · −{j.energy} Energi · Level {j.minLevel}+</span>
            <span className="flex-1" />
            {!me.cityJobDoneToday && (
              <>
                <button type="button" className="btn btn-sm btn-ghost" disabled={!!me.travel || me.level < j.minLevel || me.energy < j.energy} onClick={() => act(() => api.cityJobShift({ token, job: j.key }))}>Kerja shift</button>{me.level < j.minLevel && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Butuh Level {j.minLevel}.</span>}
                {me.travel && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Kerja shift kota")}</span>}
              </>
            )}
          </Row>
        ))}
        <h3 className="font-semibold text-sm mt-4 mb-1">Pos ADMIN — dibayar kas dunia, slot langka, Level 1–9</h3>
        {(me.level === 8 || me.level === 9) && <p className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Sunset ADMIN: kamu Level {me.level} — pos ADMIN berhenti dan slot dilepas otomatis saat kamu mencapai Level 10. Siapkan penghasilan pengganti (perusahaan/politik).</p>}
        <p className="text-xs text-[var(--dim)]">Pos dilepas otomatis bila tidak ada shift dalam 48 jam, dan masa jabatan maksimum 14 hari lalu berotasi — slot tidak bisa diduduki selamanya.</p>
        {world.adminPosts.map((p) => (
          <Row key={p.key}>
            <span className="font-semibold">{p.title}</span>
            <span className="text-sm text-[var(--dim)]">{p.pay} gold/shift · +4 XP · −10 Energi · 1 shift/jam · {p.taken}/{p.slots} terisi{p.holders.length ? ` · ${p.holders.filter(Boolean).join(", ")}` : ""}</span>
            <span className="flex-1" />
            {p.mine ? (
              <>
                {me.adminShiftReadyAt > world.serverNow ? (
                  <span className="text-sm font-semibold text-[var(--dim)]">Shift berikutnya dalam {timeLeft(me.adminShiftReadyAt, world.serverNow)} (1 shift per jam).</span>
                ) : (
                  <>
                    <button type="button" className="btn btn-sm" disabled={!!me.travel} onClick={() => act(() => api.adminShift({ token }))}>Kerja shift</button>
                    {me.travel && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Kerja shift ADMIN")}</span>}
                  </>
                )}
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.resignAdminPost({ token }))}>Lepas jabatan</button>
              </>
            ) : (
              <>
                <button type="button" className="btn btn-sm" disabled={!!me.adminPost || p.taken >= p.slots || me.level >= 10 || !!me.travel}
                  onClick={() => act(() => api.takeAdminPost({ token, post: p.key }))}>
                  Ambil pos
                </button>
                {(!!me.adminPost || p.taken >= p.slots || me.level >= 10 || !!me.travel) && (
                  <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                    {me.travel ? travelBlockReason(world, "Ambil pos ADMIN") : `Ambil pos nonaktif: ${me.level >= 10 ? `pos ADMIN hanya untuk Level 1–9 — kamu Level ${me.level}` : me.adminPost ? "kamu sudah memegang pos ADMIN lain — lepas jabatan itu dulu" : `pos ini penuh (${p.taken}/${p.slots} terisi)`}.`}
                  </span>
                )}
              </>
            )}
          </Row>
        ))}
      </Section>

      <div id="pendidikan" style={{ scrollMarginTop: 12 }} className="lg:col-span-2">
        <EducationSection world={world} act={act} />
      </div>

      <Section icon="bag" title="Tasmu" flavour="Semua yang ada di sini dibuat oleh pemain, di perusahaan milik pemain.">
        {Object.entries(world.inventory).filter(([k, q]) => q > 0 && !k.startsWith("_") && k !== "traderpass" && !k.startsWith("course_")).length === 0 && (
          <p className="text-sm text-[var(--dim)]">Kosong. Dirikan perusahaan atau beli dari pasar.</p>
        )}
        {(() => {
          const usable: Record<string, string> = { roti: "+10 Energi", adrenal: "+50 Energi", serotonin: "+25% Nyawa maks", blackout: "keluar penjara seketika" };
          const entries = Object.entries(world.inventory).filter(([k, q]) => q > 0 && !k.startsWith("_") && k !== "traderpass" && !k.startsWith("course_"));
          const useNow = entries.filter(([k]) => k in usable);
          const inert = entries.filter(([k]) => !(k in usable));
          return (
            <div className="grid gap-3">
              <div>
                <h3 className="font-semibold text-sm mb-1">Bisa dipakai langsung</h3>
                {useNow.length === 0 && <p className="text-sm text-[var(--dim)]">Tidak ada barang pakai langsung — Roti dari Pabrik, barang pasar gelap dari KNC.</p>}
                <div className="flex flex-wrap gap-2">
                  {useNow.map(([item, qty]) => (
                    <span key={item} className="panel px-3 py-2 text-sm" style={{ background: "var(--surface-2)" }}>
                      <strong>{ITEM_NAMES[item] ?? item}</strong> × {fmt(qty)} <span className="text-[var(--dim)]">({usable[item]})</span>
                      {confirmUse === item ? (
                        <span className="ml-2 inline-flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi pakai ${ITEM_NAMES[item] ?? item}`}>
                          <span className="text-sm font-semibold">Pakai 1 × {ITEM_NAMES[item] ?? item} ({usable[item]})? Barang terpakai permanen.</span>
                          <button type="button" className="btn btn-sm" onClick={() => { setConfirmUse(null); act(() => api.useItem({ token, item })); }}>Ya, pakai</button>
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmUse(null)}>Batal</button>
                        </span>
                      ) : (
                        <button type="button" className="btn btn-sm ml-2" aria-expanded={false} onClick={() => setConfirmUse(item)}>Pakai</button>
                      )}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <h3 className="font-semibold text-sm mb-1">Bahan & dagangan (tidak bisa dipakai langsung)</h3>
                {inert.length === 0 && <p className="text-sm text-[var(--dim)]">Tidak ada bahan/dagangan.</p>}
                <div className="flex flex-wrap gap-2">
                  {inert.map(([item, qty]) => (
                    <span key={item} className="panel px-3 py-2 text-sm" style={{ background: "var(--surface-2)" }}>
                      <strong>{ITEM_NAMES[item] ?? item}</strong> × {fmt(qty)}
                    </span>
                  ))}
                </div>
                {inert.length > 0 && <p className="text-xs text-[var(--dim)] mt-1">Barang di kelompok ini dipakai lewat sistem lain: jual di Pasar pemain, setor sebagai bahan perusahaan, bakar Senjata di perang / Listrik di rig KNC, atau Tiket untuk terbang.</p>}
              </div>
            </div>
          );
        })()}
        {me.traderPassUntil > world.serverNow && (
          <p className="mt-2 text-sm text-[var(--gold-text)]">Trader Pass aktif sampai {new Date(me.traderPassUntil).toLocaleString("id-ID")} ({timeLeft(me.traderPassUntil, world.serverNow)} lagi) — pajak penjualanmu (Pasar 5%→2,5%, Bursa/KNC 1%→0,5%) setengah harga. Harga beli 2 KNC; impas bila pajak yang kamu hemat melewati nilai 2 KNC itu.</p>
        )}
      </Section>
    </div>
  );
}


// Jalur Pendidikan — 5 tracks × 3 tiers (Pengantar → Menengah → Sarjana),
// rendered entirely from the server snapshot (world.education): the
// client holds no course catalog of its own. One course at a time, paid
// at enrollment; the perk + XP land when the timer finishes. A newly
// enrolled banner / newly graduated course plays ONE 200 ms reveal
// (seen-state pattern, like Cuaca & Musim) — the 2.5 s poll and opening
// the tab replay nothing; reduced-motion collapses it to a fade.
function EducationSection({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const me = world.me;
  const edu = world.education;
  const [confirmCancel, setConfirmCancel] = useState(false);
  const cancelTriggerRef = useRef<HTMLButtonElement>(null);
  const cancelConfirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { setConfirmCancel(false); }, [edu.active?.courseKey]);
  useEffect(() => { if (confirmCancel) cancelConfirmRef.current?.focus(); }, [confirmCancel]);
  // Local 1s countdown anchored to the server snapshot (no poll-only jumps).
  const [nowMs, setNowMs] = useState(world.serverNow);
  const activeEndsAt = edu.active?.endsAt ?? null;
  useEffect(() => {
    if (activeEndsAt === null) return;
    const baseServer = world.serverNow;
    const baseReal = Date.now();
    setNowMs(baseServer);
    const iv = window.setInterval(() => setNowMs(baseServer + (Date.now() - baseReal)), 1000);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEndsAt]);
  const completedKeys = edu.tracks.flatMap((t) => t.courses.filter((c) => c.state === "lulus").map((c) => c.key));
  const seenRef = useRef<{ completed: Set<string>; activeKey: string | null } | null>(null);
  const [freshKeys, setFreshKeys] = useState<Set<string>>(new Set());
  const [freshBanner, setFreshBanner] = useState(false);
  const completedSig = completedKeys.join(",");
  const activeKey = edu.active?.courseKey ?? null;
  useEffect(() => {
    const current = new Set(completedSig ? completedSig.split(",") : []);
    if (seenRef.current === null) {
      seenRef.current = { completed: current, activeKey };
      return;
    }
    const newly = [...current].filter((k) => !seenRef.current!.completed.has(k));
    const bannerNew = activeKey !== null && seenRef.current.activeKey !== activeKey;
    seenRef.current = { completed: current, activeKey };
    if (newly.length === 0 && !bannerNew) return;
    if (newly.length > 0) setFreshKeys(new Set(newly));
    if (bannerNew) setFreshBanner(true);
    const t = setTimeout(() => { setFreshKeys(new Set()); setFreshBanner(false); }, 700);
    return () => clearTimeout(t);
  }, [completedSig, activeKey]);
  const durationText = (min: number) => (min < 60 ? `${min} menit` : `${min / 60} jam`);
  const jailed = me.jailedUntil > world.serverNow;
  const hospital = me.hospitalUntil > world.serverNow;
  const trackBonusLine = (trackKey: string): string => {
    const b = edu.bonuses;
    switch (trackKey) {
      case "sports": return b.gymPct > 0 ? `Bonusmu sekarang: hasil gym +${b.gymPct}%.` : "Belum ada bonus dari jalur ini.";
      case "psych": return b.crimePp > 0 ? `Bonusmu sekarang: peluang kejahatan +${b.crimePp} poin persen (maks 97%).` : "Belum ada bonus dari jalur ini.";
      case "law": return b.bustChancePp > 0 || b.bustNerveDiscount > 0 ? `Bonusmu sekarang: peluang membebaskan +${b.bustChancePp} poin persen, biaya Nyali membebaskan −${b.bustNerveDiscount} (min 1).` : "Belum ada bonus dari jalur ini.";
      case "business": return b.businessPct > 0 ? `Bonusmu sekarang: output shift perusahaan +${b.businessPct}%.` : "Belum ada bonus dari jalur ini.";
      case "strategy": return b.warPct > 0 ? `Bonusmu sekarang: damage serangan perang +${b.warPct}%.` : "Belum ada bonus dari jalur ini.";
      default: return "";
    }
  };
  return (
    <Section icon="book" title="Pendidikan — Jalur Pendidikan" flavour="Lima jalur, tiga tingkat tiap jalur: Pengantar (10 menit) → Menengah (30 menit) → Sarjana (2 jam). Satu kursus dalam satu waktu, dibayar di muka dengan gold + Energi; keuntungan permanen dan XP-nya mendarat saat kamu lulus.">
      <p className="text-sm text-[var(--dim)]">Pendidikan adalah akses jarak jauh: mendaftar dan belajar tetap bisa selama kamu terbang. Ekonomi (Pasar, Bursa, KNC, Perdagangan, Properti) tertutup selama terbang.</p>
      <p className="text-sm mt-1">
        <strong className="tabular-nums">{edu.completedCount}/{edu.totalCourses} kursus lulus</strong>
        {edu.completedCount >= edu.totalCourses
          ? " — semua jalur tamat. Akademisi sejati."
          : " — keuntungan tiap tingkat menumpuk di dalam jalurnya dan tidak pernah hilang."}
      </p>
      {edu.active ? (
        <div role="status" className={`mt-3 rounded-lg px-4 py-3${freshBanner ? " anim-education-in" : ""}`} style={{ background: "var(--surface-2)", border: "2px solid var(--gold)" }}>
          <p className="font-bold">
            Sedang belajar: {edu.active.courseName} <span className="font-semibold text-[var(--dim)]">(Jalur {edu.active.trackName} · {edu.active.tierLabel})</span> — selesai dalam {timeLeft(edu.active.endsAt, nowMs)}.
          </p>
          {(() => {
            const total = Math.max(1, edu.active.endsAt - edu.active.startedAt);
            const doneMs = Math.min(total, Math.max(0, nowMs - edu.active.startedAt));
            const pct = Math.round((doneMs / total) * 100);
            return (
              <div className="mt-2 flex items-center gap-2">
                <div className="meter flex-1" role="meter" aria-label={`Progres kursus ${edu.active.courseName}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-valuetext={`${pct}% — selesai dalam ${timeLeft(edu.active.endsAt, nowMs)}`}>
                  <div style={{ transform: `scaleX(${doneMs / total})`, background: "var(--gold)", width: "100%" }} />
                </div>
                <span className="tabular-nums text-xs shrink-0">{pct}%</span>
              </div>
            );
          })()}
          <p className="text-sm text-[var(--dim)] mt-1">Kelulusan diproses server begitu waktunya habis — kamu tidak perlu menunggu di tab ini. Selama kursus ini berjalan, kursus lain tidak bisa dimulai.</p>
          {!confirmCancel ? (
            <button ref={cancelTriggerRef} type="button" className="btn btn-ghost btn-sm mt-2" aria-expanded={false} onClick={() => setConfirmCancel(true)}>
              Batalkan kursus ini
            </button>
          ) : (
            <span className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi pembatalan kursus">
              <span className="text-sm font-semibold">Batalkan {edu.active.courseName}? Gold dan Energi yang sudah dibayar tidak kembali — slot belajarmu langsung bebas, tapi kursus ini harus dimulai dari awal bila diambil lagi.</span>
              <button type="button" className="btn btn-danger btn-sm" onClick={() => { setConfirmCancel(false); act(() => api.cancelCourse({ token })); }}>
                Ya, batalkan — tanpa pengembalian
              </button>
              <button ref={cancelConfirmRef} type="button" className="btn btn-ghost btn-sm" onClick={() => { setConfirmCancel(false); window.setTimeout(() => cancelTriggerRef.current?.focus(), 0); }}>Tetap belajar</button>
            </span>
          )}
        </div>
      ) : (
        edu.completedCount < edu.totalCourses && (
          <p className="mt-2 text-sm text-[var(--dim)]">Belum ada kursus aktif — mulai dari Pengantar jalur mana pun di bawah ini.</p>
        )
      )}
      {(edu.active || jailed || hospital) && edu.completedCount < edu.totalCourses && (
        <p className="mt-3 text-sm font-semibold" style={{ color: "var(--danger)" }}>
          Belajar nonaktif untuk semua kursus tersedia: {edu.active ? `sedang belajar ${edu.active.courseName} — satu kursus dalam satu waktu` : jailed ? "kamu di penjara — bebaskan diri atau tunggu dulu" : "kamu di rumah sakit — tunggu pulih dulu"}.
        </p>
      )}
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        {edu.tracks.map((track, trackIdx) => (
          <div key={track.key} className={`rounded-lg p-3 ${trackIdx < 3 ? "lg:col-span-2" : "lg:col-span-3"}`} style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h3 className="font-bold">{track.name}</h3>
              <span className="text-xs font-semibold tabular-nums" style={{ color: track.completed >= 3 ? "var(--gold-text)" : "var(--dim)" }}>{track.completed}/3 lulus</span>
            </div>
            <p className="text-xs text-[var(--dim)] mt-0.5">{track.totalPerk}</p>
            <p className="text-xs font-semibold mt-0.5">{trackBonusLine(track.key)}</p>
            <div className="mt-2 grid gap-2">
              {track.courses.map((course) => {
                const shortfalls: string[] = [];
                const globalBlock = !!edu.active || jailed || hospital;
                if (course.state === "tersedia" && me.gold < course.gold) shortfalls.push(`Gold kurang ${fmt(course.gold - me.gold)} (harga ${fmt(course.gold)}, kamu punya ${fmt(me.gold)}).`);
                if (course.state === "tersedia" && me.energy < course.energy) shortfalls.push(`Energi kurang ${fmt(course.energy - me.energy)} (butuh ${fmt(course.energy)}, kamu punya ${fmt(me.energy)}).`);
                return (
                  <div key={course.key} className={`border-t border-[var(--border)] pt-2${freshKeys.has(course.key) ? " anim-education-in" : ""}`}>
                    <p className="text-sm">
                      <span className="text-xs font-bold text-[var(--dim)]">{course.tierLabel}</span>{" "}
                      <strong>{course.name}</strong>
                    </p>
                    <p className="text-sm text-[var(--dim)]">{course.perk} · +{course.xp} XP saat lulus</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      {course.state === "lulus" && (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <span className="lulus-badge">✓ Lulus</span>
                          {course.graduatedAt !== null && (
                            <span className="text-sm text-[var(--dim)]">{new Date(course.graduatedAt).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}</span>
                          )}
                        </span>
                      )}
                      {course.state === "belajar" && (
                        <span className="text-sm font-bold">Sedang belajar — selesai dalam {course.endsAt ? timeLeft(course.endsAt, nowMs) : "sebentar lagi"}</span>
                      )}
                      {course.state === "terkunci" && (
                        <span className="text-sm font-semibold text-[var(--dim)]">Terkunci: selesaikan {course.prerequisiteName} dulu</span>
                      )}
                      {course.state === "tersedia" && (
                        <>
                          <button type="button" className="btn btn-sm" disabled={shortfalls.length > 0 || globalBlock}
                            aria-label={`Belajar ${course.name} · ${fmt(course.gold)} gold · ${fmt(course.energy)} Energi · ${durationText(course.durationMinutes)}`}
                            onClick={() => act(() => api.studyCourse({ token, course: course.key }))}>
                            Belajar · {fmt(course.gold)} gold · {fmt(course.energy)} Energi · {durationText(course.durationMinutes)}
                          </button>
                          {shortfalls.length > 0 && (
                            <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Belajar nonaktif: {shortfalls.join(" ")}</span>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

// The token lives in sessionStorage of the page (session only, never game state).
export function useToken(): string {
  return sessionStorage.getItem("parlementer-token") ?? "";
}

const KIND_PRODUCTS = {
  tambang: { label: "Tambang — menambang deposit daerah ini (100 gold)", cost: 100, products: [] },
  pabrik: { label: "Pabrik (100 gold)", cost: 100, products: ["roti", "senjata", "tiket", "listrik"] },
  ringan: { label: "Industri Ringan (250 gold)", cost: 250, products: ["bahanbangunan", "bahanbakar", "elektronik"] },
  berat: { label: "Industri Berat (500 gold)", cost: 500, products: ["drone", "kapal"] },
};

export function CompaniesPanel({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const me = world.me;
  const [name, setName] = useState("");
  const [kind, setKind] = useState<keyof typeof KIND_PRODUCTS>("pabrik");
  const [product, setProduct] = useState("roti");
  // Numeric inputs keep the raw typed string (empty stays empty while
  // typing, never coerced to 0); parsing/validation happens per control.
  const [blocksByCompany, setBlocksByCompany] = useState<Record<number, string>>({});
  const [withdrawQty, setWithdrawQty] = useState<Record<number, string>>({});
  const [stockQty, setStockQty] = useState<Record<number, string>>({});
  const [depositQty, setDepositQty] = useState<Record<number, { item: string; qty: string }>>({});
  const [sellQty, setSellQty] = useState<Record<number, string>>({});
  const mine = world.companies.filter((c) => c.ownerId === me.id);
  const employedAt = new Set(world.employments.map((e) => e.companyId));
  const [companyFilter, setCompanyFilter] = useState<"semua" | "milikku" | "kerja" | "lainnya">("semua");
  const [companyQuery, setCompanyQuery] = useState("");
  const [companySort, setCompanySort] = useState<"nama" | "level" | "stok" | "karyawan">("level");
  const [companyShown, setCompanyShown] = useState(10);
  const [confirmUpgrade, setConfirmUpgrade] = useState<number | null>(null);
  const visibleCompanies = world.companies
    .filter((c) =>
      companyFilter === "semua" ? true
      : companyFilter === "milikku" ? c.ownerId === me.id
      : companyFilter === "kerja" ? c.ownerId === me.id || employedAt.has(c.id)
      : c.ownerId !== me.id && !employedAt.has(c.id))
    .filter((c) => {
      const q = companyQuery.trim().toLowerCase();
      return !q || c.name.toLowerCase().includes(q) || c.productName.toLowerCase().includes(q) || c.regionName.toLowerCase().includes(q) || (c.ownerName ?? "").toLowerCase().includes(q);
    })
    .sort((a, b) =>
      companySort === "nama" ? a.name.localeCompare(b.name)
      : companySort === "stok" ? (b.stock ?? -1) - (a.stock ?? -1) || b.level - a.level
      : companySort === "karyawan" ? b.employees - a.employees || b.level - a.level
      : b.level - a.level || a.name.localeCompare(b.name));
  return (
    <div className="grid gap-4">
      <Section icon="factory" title="Dirikan perusahaan" flavour={`Kamu berdiri di ${world.regions.find((r) => r.id === me.regionId)?.name}. Perusahaan didirikan di tempatmu berdiri.`}>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-sm">Nama perusahaan
            <input {...FIELDS.foundCompany.name} aria-label="Nama perusahaan" className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="mis. Baja Nusantara" />
          </label>
          <label className="flex flex-col gap-1 text-sm">Jenis
            <select aria-label="Jenis perusahaan" className="field" value={kind} onChange={(e) => { const k = e.target.value as keyof typeof KIND_PRODUCTS; setKind(k); setProduct(KIND_PRODUCTS[k].products[0] ?? ""); }}>
              {Object.entries(KIND_PRODUCTS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
          </label>
          {kind !== "tambang" && (
            <label className="flex flex-col gap-1 text-sm">Produk
              <select aria-label="Produk perusahaan" className="field" value={product} onChange={(e) => setProduct(e.target.value)}>
                {KIND_PRODUCTS[kind].products.map((p) => <option key={p} value={p}>{ITEM_NAMES[p]}</option>)}
              </select>
            </label>
          )}
          <button type="button" className="btn btn-gold" disabled={name.trim().length < 3 || me.gold < KIND_PRODUCTS[kind].cost || !!me.travel}
            onClick={() => act(async () => { const r = await api.foundCompany({ token, name: name.trim(), kind, product }); setName(""); return r; })}>
            Dirikan · {KIND_PRODUCTS[kind].cost} gold
          </button>
        </div>
        {(name.trim().length < 3 || me.gold < KIND_PRODUCTS[kind].cost || !!me.travel) && (
          <p className="mt-2 text-xs font-semibold" style={{ color: "var(--danger)" }}>
            {me.travel ? travelBlockReason(world, "Dirikan perusahaan") : name.trim().length < 3
              ? `Dirikan nonaktif: nama perusahaan butuh minimal 3 karakter (sekarang ${name.trim().length} karakter).`
              : `Dirikan nonaktif: butuh ${fmt(KIND_PRODUCTS[kind].cost - me.gold)} gold lagi untuk jenis ini — biaya ${fmt(KIND_PRODUCTS[kind].cost)} gold, kamu punya ${fmt(me.gold)} gold. Kecilkan jenisnya atau kumpulkan gold dulu (kerja shift, pos ADMIN, Misi Harian).`}
          </p>
        )}
        {kind === "tambang" && <p className="mt-2 text-sm text-[var(--dim)]">Tambang di sini menghasilkan {ITEM_NAMES[world.regions.find((r) => r.id === me.regionId)?.deposit ?? ""] ?? "deposit setempat"} — tanpa bahan masukan.</p>}
      </Section>

      <Section icon="pickaxe" title="Semua perusahaan di dunia" flavour="Kerja shift untuk berproduksi. Karyawan dibayar pemilik; pemilik dibayar dalam barang.">
        <div className="flex flex-wrap gap-2 mb-2" role="group" aria-label="Saring perusahaan">
          {([["semua", `Semua (${world.companies.length})`], ["milikku", `Milikku (${mine.length})`], ["kerja", "Tempatku bekerja"], ["lainnya", "Perusahaan lain"]] as const).map(([k, label]) => (
            <button key={k} type="button" aria-pressed={companyFilter === k} className="chip-tab" onClick={() => { setCompanyFilter(k); setConfirmUpgrade(null); }}>{label}</button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-2 mb-2">
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Cari perusahaan
            <input aria-label="Cari perusahaan berdasarkan nama, produk, daerah, atau pemilik" className="field" value={companyQuery}
              onChange={(e) => { setCompanyQuery(e.target.value); setCompanyShown(10); }} placeholder="Nama, produk, daerah, pemilik…" />
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Urutkan
            <select aria-label="Urutan perusahaan" className="field" value={companySort} onChange={(e) => setCompanySort(e.target.value as typeof companySort)}>
              <option value="level">Level tertinggi</option>
              <option value="nama">Nama A–Z</option>
              <option value="stok">Stok terbanyak (output tersimpan)</option>
              <option value="karyawan">Karyawan terbanyak</option>
            </select>
          </label>
          <span className="text-sm text-[var(--dim)] tabular-nums">Menampilkan {Math.min(companyShown, visibleCompanies.length)} dari {visibleCompanies.length} perusahaan</span>
        </div>
        {world.companies.length > 0 && visibleCompanies.length === 0 && (
          <p className="text-sm text-[var(--dim)]">Tidak ada perusahaan di kelompok ini — {companyFilter === "milikku" ? "kamu belum mendirikan perusahaan; formulirnya di atas." : companyFilter === "kerja" ? "kamu belum bekerja di mana pun; ambil pekerjaan dari daftar Semua." : "semua perusahaan yang ada milikmu atau tempatmu bekerja."}</p>
        )}
        {world.companies.length === 0 && (
          <div className="text-sm text-[var(--dim)]">
            <p>Belum ada perusahaan — belum ada warga yang mendirikannya, jadi belum ada tempat bekerja, berproduksi, atau berdagang barang. Satu-satunya pengisi daftar ini adalah pendirian pertama.</p>
            <p className="font-semibold mt-2" style={{ color: "var(--text)" }}>Langkah berikutnya — dirikan yang pertama:</p>
            <ul className="list-disc pl-5 mt-1 grid gap-0.5">
              <li>Isi nama perusahaan (minimal 3 karakter) dan pilih jenis di formulir di atas: Tambang / Pabrik 100 gold · Industri Ringan 250 gold · Industri Berat 500 gold. Goldmu sekarang {fmt(me.gold)}.</li>
              <li>Perusahaan berdiri di daerah tempatmu berdiri sekarang ({world.regions.find((r) => r.id === me.regionId)?.name}) — terbang dulu bila ingin daerah lain.</li>
              <li>Mendirikan membuka: produksi barang tiap shift, lowongan kerja untuk warga lain, penjualan stok, dan jalur IPO di Bursa Saham saat perusahaan mencapai Level 5.</li>
            </ul>
          </div>
        )}
        {visibleCompanies.slice(0, companyShown).map((c) => {
          const isMine = c.ownerId === me.id;
          const depRaw = depositQty[c.id] ?? { item: Object.keys(c.recipeInputs)[0] ?? "besi", qty: "10" };
          const dep = { item: depRaw.item, qty: Number(depRaw.qty) };
          const blocksRaw = blocksByCompany[c.id] ?? "5";
          const blocks = Number(blocksRaw);
          const blocksValid = blocksRaw.trim() !== "" && Number.isInteger(blocks) && blocks >= 1 && blocks <= 30;
          const maxWithdraw = Math.max(0, (c.vaultGold ?? 0) - (c.benefitReserve ?? 0));
          const withdrawRaw = withdrawQty[c.id] ?? "0";
          const withdraw = Number(withdrawRaw);
          const sellRaw = sellQty[c.id] ?? "1";
          const sellQ = Number(sellRaw);
          const stockRaw = stockQty[c.id] ?? "1";
          const stockQ = Number(stockRaw);
          return (
            <div key={c.id} className="border-b border-[var(--border)] py-3 last:border-0">
              <div className="flex flex-wrap items-center gap-2">
                <strong>{c.name}</strong>
                <span className="text-sm text-[var(--dim)]">{c.kind} · {c.productName} · Lv {c.level} · {c.regionName} · pemilik {c.ownerName} · stok {c.stock === null ? "— (milik pemilik)" : fmt(c.stock)} · karyawan {c.employees}/{c.level}{c.ipo ? " · TERCATAT di Bursa" : ""}</span>
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]">Cuaca di {c.regionName}: <strong style={{ color: "var(--text)" }}>{c.weather.label}</strong> — rincian efek produksinya ada di panel Cuaca &amp; Musim tab Peta, tidak diulang di sini.{world.education.bonuses.businessPct > 0 ? <> Jalur Manajemen Bisnis kamu: output shift <strong style={{ color: "var(--text)" }}>+{world.education.bonuses.businessPct}%</strong>.</> : null}</p>
              {(() => {
                const recipeEntries = Object.entries(c.recipeInputs);
                let effBlocks = Math.min(blocks, Math.floor(me.energy / 10));
                for (const [item, perUnit] of recipeEntries) {
                  effBlocks = Math.min(effBlocks, Math.floor(Math.floor((c.inputs[item] ?? 0) / perUnit) / c.unitsPerBlock));
                }
                let units = Math.floor((c.prodCarry ?? 0) + Math.max(0, effBlocks) * c.unitsPerBlock * (1 + (c.level - 1) * (c.kind === "tambang" ? 0.01 : 0.02)) * (1 + c.weather.productionPct / 100) * (1 + world.education.bonuses.businessPct / 100));
                for (const [item, perUnit] of recipeEntries) units = Math.min(units, Math.floor((c.inputs[item] ?? 0) / perUnit));
                return (
                  <p className="mt-1 text-sm">
                    {recipeEntries.length === 0
                      ? <>Resep: tanpa bahan masukan — tambang menghasilkan {c.productName} langsung.</>
                      : <>Resep per unit {c.productName}: {recipeEntries.map(([item, perUnit]) => `${perUnit} × ${ITEM_NAMES[item] ?? item} (gudang: ${fmt(c.inputs[item] ?? 0)})`).join(" + ")}.</>}
                    {" "}Pratinjau shift {blocksValid ? blocks : 0} blok: <strong>{fmt(Math.max(0, units))} × {c.productName}</strong>
                    {effBlocks < blocks ? ` — server MENOLAK shift di atas kapasitas (maks ${Math.max(0, effBlocks)} blok dari ${me.energy < blocks * 10 ? "Energimu" : "bahan di gudang"}), tidak ada shift sebagian` : ""} · biaya {(blocksValid ? blocks : 0) * 10} Energi · +{(blocksValid ? blocks : 0) * 4} XP{c.prodCarry !== null && c.prodCarry > 0 ? ` · sisa produksi terbawa ${c.prodCarry} unit` : ""}{employedAt.has(c.id) ? (() => { const emp = world.employments.find((e) => e.companyId === c.id); const wpb = emp?.wagePerBlock ?? 2; const paidHere = emp?.wagePaidToday ?? 0; const paidAll = me.wagePaidToday ?? 0; return ` · upah total ${fmt((blocksValid ? blocks : 0) * wpb)} gold dari pemilik (${wpb}/blok; sisa batas hari ini: ${fmt(Math.max(0, 60 - paidHere))} gold di perusahaan ini, ${fmt(Math.max(0, 180 - paidAll))} gold total semua perusahaan — shift ditolak utuh bila melewati salah satu batas, tidak ada bayaran sebagian)`; })() : ""}.
                  </p>
                );
              })()}
              <div className="mt-2 grid gap-3">
              <details open className="company-box rounded-lg p-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                <summary className="text-xs font-extrabold tracking-wide text-[var(--dim)]">PRODUKSI <span className="font-semibold normal-case tracking-normal">— stok {c.stock === null ? "— (milik pemilik)" : fmt(c.stock)} × {c.productName} · ketuk untuk lipat/buka</span></summary>
                <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1 text-sm">Blok
                  <input {...FIELDS.workShift.blocks} aria-label={`Blok shift di ${c.name}`} className="field" style={{ width: 76 }} value={blocksRaw} onChange={(e) => setBlocksByCompany({ ...blocksByCompany, [c.id]: e.target.value })} />
                </label>
                {(isMine || employedAt.has(c.id)) ? (
                  <>
                    <button type="button" className="btn btn-sm" disabled={!blocksValid || me.energy < 10 || !!me.travel} onClick={() => act(() => api.workShift({ token, companyId: c.id, blocks }))}>Kerja shift</button>
                    {employedAt.has(c.id) && <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.quitCompanyJob({ token, companyId: c.id }))}>Keluar kerja</button>}
                    {me.travel
                      ? <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Kerja shift perusahaan")}</span>
                      : (!blocksValid || me.energy < 10) && (
                      <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                        Kerja shift nonaktif: {!blocksValid ? "isi jumlah blok (bilangan bulat minimal 1)" : `butuh minimal 10 Energi untuk 1 blok — kamu punya ${fmt(me.energy)} Energi`}.
                      </span>
                    )}
                    {blocksValid && blocks * 10 > me.energy && me.energy >= 10 && (
                      <span className="text-xs text-[var(--dim)]">Energimu hanya cukup {Math.floor(me.energy / 10)} blok — turunkan bloknya, server menolak shift melebihi kapasitas.</span>
                    )}
                  </>
                ) : (
                  <>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={!!me.travel} onClick={() => act(() => api.applyCompanyJob({ token, companyId: c.id }))}>Ambil pekerjaan di sini</button>
                    {me.travel && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Melamar kerja")}</span>}
                  </>
                )}
                </div>
              </details>
                {isMine && (
                  <>
                  <details className="company-box rounded-lg p-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                    <summary className="text-xs font-extrabold tracking-wide text-[var(--dim)]">GUDANG &amp; STOK <span className="font-semibold normal-case tracking-normal">— stok {c.stock === null ? "— (milik pemilik)" : fmt(c.stock)} · setor bahan, jual &amp; tarik stok · ketuk untuk buka</span></summary>
                    <div className="flex flex-wrap items-center gap-2">
                    {Object.keys(c.recipeInputs).length === 0 ? (
                      <span className="text-xs text-[var(--dim)]">Setor bahan tidak berlaku: tambang tidak memakai bahan masukan.</span>
                    ) : (<>
                    <label className="flex items-center gap-1 text-sm">
                      <select aria-label={`Barang setoran untuk ${c.name}`} className="field" value={dep.item} onChange={(e) => setDepositQty({ ...depositQty, [c.id]: { ...depRaw, item: e.target.value } })}>
                        {Object.keys(c.recipeInputs).map((k) => <option key={k} value={k}>{ITEM_NAMES[k]} (kamu punya {fmt(world.inventory[k] ?? 0)})</option>)}
                      </select>
                      <input {...FIELDS.depositCompanyInput.qty} aria-label={`Jumlah setoran untuk ${c.name}`} className="field" style={{ width: 76 }} value={depRaw.qty} onChange={(e) => setDepositQty({ ...depositQty, [c.id]: { ...depRaw, qty: e.target.value } })} />
                    </label>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={(world.inventory[dep.item] ?? 0) < dep.qty || dep.qty <= 0} onClick={() => act(() => api.depositCompanyInput({ token, companyId: c.id, item: dep.item, qty: dep.qty }))}>Setor bahan</button>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={(c.inputs[dep.item] ?? 0) < dep.qty || dep.qty <= 0} onClick={() => act(() => api.withdrawCompanyInput({ token, companyId: c.id, item: dep.item, qty: dep.qty }))}>Tarik bahan ({fmt(c.inputs[dep.item] ?? 0)} di gudang)</button>
                    {((world.inventory[dep.item] ?? 0) < dep.qty || dep.qty <= 0) && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Setor nonaktif: {dep.qty <= 0 ? "jumlah harus di atas 0" : `kamu hanya punya ${fmt(world.inventory[dep.item] ?? 0)} × ${ITEM_NAMES[dep.item] ?? dep.item}`}. Hanya bahan resep yang bisa disetor — barang lain tidak dipakai perusahaan ini.</span>}
                    </>)}
                    <label className="flex items-center gap-1 text-sm">Jual
                      <input {...FIELDS.sellCompanyStock.qty} aria-label={`Jumlah jual stok ${c.name}`} className="field" style={{ width: 76 }} value={sellRaw} onChange={(e) => setSellQty({ ...sellQty, [c.id]: e.target.value })} />
                    </label>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={(c.stock ?? 0) <= 0 || !(sellQ >= 1) || sellQ > (c.stock ?? 0)} onClick={() => act(() => api.sellCompanyStock({ token, companyId: c.id, qty: sellQ }))}>Jual stok ke Bank Dunia</button>
                    {sellQ >= 1 && <span className="text-xs text-[var(--dim)]">Harga lantai {fmt(c.floorPrice)} gold/unit → pendapatan {fmt(sellQ * c.floorPrice)} gold{c.ipo ? `: ${c.poolSharePct}% — kolam dividen menerima ${fmt(Math.floor((c.poolCarry ?? 0) + sellQ * c.floorPrice * c.poolSharePct / 100))} gold (termasuk sisa pecahan terbawa ${(c.poolCarry ?? 0).toLocaleString("id-ID", { maximumFractionDigits: 2 })} gold), brankas menerima ${fmt(sellQ * c.floorPrice - Math.floor((c.poolCarry ?? 0) + sellQ * c.floorPrice * c.poolSharePct / 100))} gold. Menjual stok melewati Bursa tidak menghindari potongan dividen ini` : " seluruhnya ke brankas (belum IPO, tanpa potongan dividen)"}.</span>}
                    {(c.stock ?? 0) > 0 && sellQ > (c.stock ?? 0) && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Jual stok nonaktif: jumlah melebihi stok — stok {c.name} hanya {fmt(c.stock ?? 0)}.</span>}
                    {(c.stock ?? 0) > 0 && !(sellQ >= 1) && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Jual stok nonaktif: isi jumlah minimal 1.</span>}
                    <label className="flex items-center gap-1 text-sm">Tarik stok
                      <input {...FIELDS.withdrawCompanyStock.qty} aria-label={`Jumlah tarik stok ${c.name} ke inventaris`} className="field" style={{ width: 76 }} value={stockRaw} onChange={(e) => setStockQty({ ...stockQty, [c.id]: e.target.value })} />
                    </label>
                    <button type="button" className="btn btn-sm" disabled={(c.stock ?? 0) <= 0 || !(stockQ >= 1) || stockQ > (c.stock ?? 0) || c.ipo} onClick={() => act(() => api.withdrawCompanyStock({ token, companyId: c.id, qty: stockQ }))}>Tarik stok ke inventaris</button>
                    {c.ipo && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Tarik stok nonaktif: perusahaan tercatat di Bursa — stok hanya boleh keluar lewat penjualan stok perusahaan agar kolam dividen/Blok Manfaat tetap terdanai (server menolak penarikan stok perusahaan IPO).</span>}
                    {(c.stock ?? 0) > 0 && stockQ > (c.stock ?? 0) && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Tarik stok nonaktif: jumlah melebihi stok {c.stock === null ? "— (milik pemilik)" : fmt(c.stock)}.</span>}
                    </div>
                  </details>
                  <details className="company-box rounded-lg p-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                    <summary className="text-xs font-extrabold tracking-wide text-[var(--dim)]">BRANKAS, NAIK LEVEL &amp; IPO <span className="font-semibold normal-case tracking-normal">— brankas {fmt(c.vaultGold ?? 0)} gold · Lv {c.level}{c.ipo ? " · tercatat di Bursa" : " · IPO pada Lv 5"} · ketuk untuk buka</span></summary>
                    {c.employeeRoster.length > 0 && (
                      <div className="mb-2 grid gap-1">
                        <p className="text-sm font-semibold">Karyawan ({c.employeeRoster.length}/{c.level}):</p>
                        {c.employeeRoster.map((e) => (
                          <span key={e.citizenId} className="flex flex-wrap items-center gap-2 text-sm">
                            {e.name ?? `#${e.citizenId}`} · upah {fmt(e.wagePerBlock)} gold/blok{e.pendingWage > 0 ? ` → turun ke ${fmt(e.pendingWage)} gold/blok berlaku ${new Date(e.pendingWageAt).toLocaleString("id-ID")} (upah lama tetap dibayar sampai saat itu)` : ""}{(e.prevWage ?? 0) > 0 && e.prevWage !== e.wagePerBlock ? ` · sebelumnya ${fmt(e.prevWage ?? 0)}` : ""}
                            <button type="button" className="btn btn-sm btn-ghost" aria-label={`Turunkan upah ${e.name ?? e.citizenId}`} disabled={e.wagePerBlock <= 1} onClick={() => act(() => api.setWagePerBlock({ token, companyId: c.id, citizenId: e.citizenId, wagePerBlock: e.wagePerBlock - 1 }))}>Upah −</button>
                            <button type="button" className="btn btn-sm btn-ghost" aria-label={`Naikkan upah ${e.name ?? e.citizenId}`} disabled={e.wagePerBlock >= 50} onClick={() => act(() => api.setWagePerBlock({ token, companyId: c.id, citizenId: e.citizenId, wagePerBlock: e.wagePerBlock + 1 }))}>Upah +</button>
                            <button type="button" className="btn btn-sm btn-ghost" aria-label={`Pecat ${e.name ?? e.citizenId} dari ${c.name}`} onClick={() => act(() => api.fireEmployee({ token, companyId: c.id, citizenId: e.citizenId }))}>Pecat</button>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1 text-sm">Brankas
                      <input {...FIELDS.withdrawCompanyVault.qty} aria-label={`Jumlah tarik dari brankas ${c.name}`} className="field" style={{ width: 76 }} value={withdrawRaw} onChange={(e) => setWithdrawQty({ ...withdrawQty, [c.id]: e.target.value })} />
                    </label>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={maxWithdraw <= 0 || withdraw <= 0 || withdraw > maxWithdraw} onClick={() => act(() => api.withdrawCompanyVault({ token, companyId: c.id, qty: withdraw }))}>Tarik (brankas {fmt(c.vaultGold ?? 0)}g{(c.benefitReserve ?? 0) > 0 ? `, cadangan Blok Manfaat ${fmt(c.benefitReserve ?? 0)}g, maks tarik ${fmt(maxWithdraw)}g` : ""})</button>
                    {confirmUpgrade === c.id ? (
                      <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi peningkatan ${c.name}`}>
                        <span className="text-sm font-semibold">
                          Tingkatkan {c.name} ke Level {c.upgradeNext.level}? Biaya persis: {fmt(c.upgradeNext.goldCost)} gold + bakar {fmt(c.upgradeNext.besiBurn)} Besi dari inventarismu (kamu punya {fmt(world.inventory["besi"] ?? 0)} Besi, {fmt(me.gold)} gold), butuh {fmt(c.upgradeNext.expNeeded)} EXP perusahaan (sekarang {fmt(c.exp)}{c.exp >= 99999 ? "+" : ""}).
                        </span>
                        <button type="button" className="btn btn-sm btn-gold" disabled={me.gold < c.upgradeNext.goldCost || (world.inventory["besi"] ?? 0) < c.upgradeNext.besiBurn || c.exp < c.upgradeNext.expNeeded}
                          onClick={() => { setConfirmUpgrade(null); act(() => api.upgradeCompany({ token, companyId: c.id })); }}>
                          Ya, tingkatkan — bayar {fmt(c.upgradeNext.goldCost)} gold + {fmt(c.upgradeNext.besiBurn)} Besi
                        </button>
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmUpgrade(null)}>Batal</button>
                        {(me.gold < c.upgradeNext.goldCost || (world.inventory["besi"] ?? 0) < c.upgradeNext.besiBurn || c.exp < c.upgradeNext.expNeeded) && (
                          <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                            Belum bisa: {[c.exp < c.upgradeNext.expNeeded ? `EXP kurang ${fmt(c.upgradeNext.expNeeded - c.exp)} (produksi lebih banyak)` : null, me.gold < c.upgradeNext.goldCost ? `gold kurang ${fmt(c.upgradeNext.goldCost - me.gold)}` : null, (world.inventory["besi"] ?? 0) < c.upgradeNext.besiBurn ? `Besi kurang ${fmt(c.upgradeNext.besiBurn - (world.inventory["besi"] ?? 0))}` : null].filter(Boolean).join(" · ")}.
                          </span>
                        )}
                      </span>
                    ) : c.level >= 20 ? (
                      <span className="text-sm font-semibold">Level maksimum (20) — tidak ada peningkatan lagi.</span>
                    ) : (
                      <button type="button" className="btn btn-sm btn-ghost" aria-expanded={false} onClick={() => setConfirmUpgrade(c.id)}>
                        Tingkatkan ke Lv {c.upgradeNext.level} · {fmt(c.upgradeNext.goldCost)} gold + {fmt(c.upgradeNext.besiBurn)} Besi · {fmt(c.upgradeNext.expNeeded)} EXP
                      </button>
                    )}
                    {!c.ipo && <button type="button" className="btn btn-sm btn-gold" disabled={c.level < 5} onClick={() => act(() => api.ipoCompany({ token, companyId: c.id }))}>IPO di Bursa (Lv 5+)</button>}
                    {!c.ipo && c.level < 5 && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>IPO nonaktif: butuh perusahaan Level 5 — {c.name} sekarang Level {c.level}. Tingkatkan lewat tombol Tingkatkan.</span>}
                    {(c.stock ?? 0) <= 0 && <span className="text-xs text-[var(--dim)]">Jual stok dan Tarik stok nonaktif: stok {c.name} kosong — jalankan shift produksi dulu.</span>}
                    {(c.stock ?? 0) > 0 && <span className="text-xs text-[var(--dim)]">Tarik stok memindahkan {c.productName} ke inventarismu — dari sana bisa dipasang di pasar (tab Pasar &amp; Bursa), dipakai langsung, atau dibakar di rig KNC (untuk Listrik).</span>}
                    </div>
                  </details>
                  </>
                )}
              </div>
            </div>
          );
        })}
        {visibleCompanies.length > companyShown && (
          <button type="button" className="btn btn-sm btn-ghost mt-2" onClick={() => setCompanyShown((n) => n + 10)}>
            Tampilkan lebih banyak perusahaan ({fmt(visibleCompanies.length - companyShown)} lagi)
          </button>
        )}
        {mine.length > 0 && <p className="mt-2 text-xs text-[var(--dim)]">Perusahaanmu: {mine.map((c) => c.name).join(", ")}. Perusahaan tercatat menyisihkan sebagian pendapatan penjualan (dasar 30%, bisa berubah oleh peristiwa pasar hari ini — lihat panel Bursa) sebagai dana dividen mingguan. Peringatan margin IPO: setelah potongan dana dividen, produk hasil karyawan umumnya rugi — hitung harga lantai + dana sebelum menjual stok.</p>}
      </Section>

      <div id="properti" style={{ scrollMarginTop: 12 }}>
        <div className="panel p-4 mb-4" style={{ borderColor: "var(--gold)", borderWidth: 2 }}>
          <p className="font-extrabold">Properti ada di bawah ini — masih di tab Perusahaan</p>
          <p className="text-sm text-[var(--dim)] mt-1">
            Beli properti dari Agen, klaim sewa harian, jual kembali, dan lelang antarwarga. Kamu memiliki {world.property.purchasedCount}/{world.property.maxPurchased} properti
            {world.property.auctions.length > 0 ? ` · ${world.property.auctions.length} lelang aktif` : " · belum ada lelang aktif"}.
            Properti tertutup selama terbang — kelola saat di darat.
          </p>
        </div>
        <PropertySection world={world} act={act} />
      </div>
    </div>
  );
}

// Peristiwa Bursa — the highlighted daily-event block at the TOP of the
// Bursa Saham section, seen before any trading: today's event with its
// exact numbers, the Indeks Bursa (or the honest no-trades state), and
// the viewer's Blok Manfaat summary. A new UTC day's event plays ONE
// 200 ms reveal (seen-day pattern, like Koran) — the 2.5 s poll and
// opening the page replay nothing.
export function BursaEventBlock({ world }: { world: World }) {
  const ev = world.bursaEvent;
  const seenDayRef = useRef<number | null>(null);
  const [freshDay, setFreshDay] = useState<number | null>(null);
  useEffect(() => {
    if (seenDayRef.current === null) {
      seenDayRef.current = ev.day;
      return;
    }
    if (seenDayRef.current !== ev.day) {
      seenDayRef.current = ev.day;
      setFreshDay(ev.day);
      const t = setTimeout(() => setFreshDay(null), 700);
      return () => clearTimeout(t);
    }
  }, [ev.day]);
  const mb = ev.myBenefit;
  return (
    <div
      className={`rounded-lg p-3 mb-3${freshDay === ev.day ? " anim-bursa-in" : ""}`}
      style={{ background: "var(--surface-2)", boxShadow: "inset 0 0 0 1px var(--gold)" }}
      aria-label="Peristiwa Bursa hari ini"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-extrabold px-2 py-0.5 rounded-full" style={{ background: "var(--gold)", color: "#171106" }}>PERISTIWA BURSA</span>
        <strong className="text-base">{ev.title}</strong>
        <span className="text-sm text-[var(--dim)]">Sasaran: {ev.targetLabel}</span>
        <span className="flex-1" />
        <span className="text-xs text-[var(--dim)]">Berakhir dalam {timeLeft(ev.expiresAt, world.serverNow)} (tengah malam UTC)</span>
      </div>
      <p className="font-flavour text-sm text-[var(--dim)] mt-1">{ev.flavour}</p>
      <p className="text-sm font-semibold mt-1">{ev.effectText}</p>
      <p className="text-xs text-[var(--dim)] mt-1">
        Trader Pass tetap memotong setengah pajak akhir (0% tetap 0%, 2% menjadi 1%, 1% menjadi 0,5%). Peristiwa berlaku untuk transaksi yang TERJADI hari ini:
        order yang sudah menunggu di buku diselesaikan dengan tarif saat terisi, bukan saat dipasang.
      </p>
      <div className="mt-2 grid gap-1 text-sm">
        <p>
          Indeks Bursa:{" "}
          {ev.index !== null ? (
            <><strong className="tabular-nums">{fmt(ev.index)} gold/lembar</strong> <span className="text-[var(--dim)]">— median VWAP terpotong (anti-wash) dari {fmt(ev.indexCount)} perusahaan tercatat yang harganya terbentuk.</span></>
          ) : (
            <span className="text-[var(--dim)]">belum ada harga terbentuk — VWAP butuh volume nyata dari banyak pihak selama rentang waktu, jadi Indeks belum terbit.</span>
          )}
        </p>
        <p>
          Blok Manfaatmu:{" "}
          {mb.totalBlocks > 0 ? (
            <><strong className="tabular-nums">{fmt(mb.totalBlocks)} blok aktif</strong>{mb.soonestPayoutAt !== null && <span className="text-[var(--dim)]"> · payout berikutnya +{fmt(mb.soonestGold)} gold dalam {timeLeft(mb.soonestPayoutAt, world.serverNow)}</span>}</>
          ) : (
            <span className="text-[var(--dim)]">belum ada blok aktif.</span>
          )}
        </p>
        <p className="text-xs text-[var(--dim)]">
          Pegang 100+ lembar selama 3 hari berturut-turut: +20 gold per blok 100 lembar, dibayar dari brankas perusahaan (bukan dana dividen — dana dividen mingguan terpisah dari brankas; bila brankas kurang, payout menunggu, tidak hangus). Total benefit dibatasi 80 gold per warga per jendela bergulir 72 jam di semua perusahaan (bukan 4 blok per perusahaan); bila beberapa perusahaan jatuh tempo bersamaan, batas 80 dibagi pro-rata menurut besar kewajiban yang tersisa (bukan rata, bukan perusahaan pertama mengambil semua), sisa pembulatan diberikan ke kewajiban tersisa terbesar — mis. jatuh tempo 40/40/40 dibayar 27/27/26, jatuh tempo 100/10/10 dibayar 68/6/6, jatuh tempo 90/30/10 dibayar 56/18/6, jatuh tempo 10/100/100 dibayar 3/39/38, jatuh tempo 81/80 dibayar 41/39 (seri sisa pembulatan ke perusahaan ber-id terkecil), dan jatuh tempo 98/1/1 dibayar 80/0/0 — kewajiban sangat kecil bisa menerima 0 pada jendela itu, sisanya menunggu jendela berikutnya. Dividen mingguan dibayar pada poll/aksi pertama minggu baru kepada pemegang saat itu, dan setiap pintu jual-beli saham menyelesaikan dividen lama lebih dulu sebelum saham berpindah. Turun di bawah 100, jamnya reset. Pemilik perusahaan tidak ikut.
          Saham yang sedang kamu pasang sebagai ask (di escrow) tidak dihitung sebagai lembar pegangan.
        </p>
        {ev.listedCount === 0 && (
          <p className="text-sm">
            <strong>Belum ada perusahaan tercatat.</strong>{" "}
            <span className="text-[var(--dim)]">Peristiwa harian tetap berjalan dan langsung berlaku begitu ada yang IPO: dirikan perusahaan di tab Perusahaan, naikkan ke Level 5, lalu tekan tombol IPO-nya di sana.</span>
          </p>
        )}
      </div>
    </div>
  );
}

export function MarketPanel({ world, act, tradePreset }: { world: World; act: Act; tradePreset: number | null }) {
  const token = useToken();
  const me = world.me;
  const [item, setItem] = useState("roti");
  const [qtyRaw, setQtyRaw] = useState("5");
  const [priceRaw, setPriceRaw] = useState("10");
  const qty = Number(qtyRaw);
  const price = Number(priceRaw);
  const [onlyOwned, setOnlyOwned] = useState(false);
  const [buyQty, setBuyQty] = useState<Record<number, string>>({});
  const [listingQuery, setListingQuery] = useState("");
  const [listingSort, setListingSort] = useState<"murah" | "mahal" | "stok" | "nama">("murah");
  const [listingShown, setListingShown] = useState(10);
  const [bookShown, setBookShown] = useState<Record<number, number>>({});
  const [order, setOrder] = useState<{ companyId: number; side: "bid" | "ask"; priceRaw: string; qtyRaw: string }>({ companyId: 0, side: "bid", priceRaw: "10", qtyRaw: "10" });
  const orderPrice = Number(order.priceRaw);
  const orderQty = Number(order.qtyRaw);
  const listed = world.companies.filter((c) => c.ipo);
  const orderCompany = listed.find((c) => c.id === order.companyId) ?? listed[0];
  const mySharesOf = (companyId: number) => world.holdings.find((h) => h.companyId === companyId && h.mine)?.qty ?? 0;
  // Same founder-free rule as Perdagangan: the owner's 510 locked founder
  // shares can never be asked — validate against held − 510 up front,
  // with the reason naming the lock, instead of letting the server reject.
  const founderFreeOf = (_companyId: number, ownerId: number, held: number) =>
    ownerId === me.id ? Math.max(0, held - 510) : held;
  const orderFree = orderCompany ? founderFreeOf(orderCompany.id, orderCompany.ownerId, mySharesOf(orderCompany.id)) : 0;
  const bursaReason: string | null = !orderCompany
    ? null
    : order.priceRaw.trim() === ""
      ? "Isi harga per lembar dulu — kolom kosong tidak dianggap 0."
      : order.qtyRaw.trim() === ""
        ? "Isi jumlah lembar dulu — kolom kosong tidak dianggap 0."
        : !Number.isFinite(orderPrice) || orderPrice < 1
      ? "Harga minimal 1 gold per lembar."
      : !Number.isFinite(orderQty) || orderQty < 1
        ? "Jumlah minimal 1 lembar saham."
        : order.side === "bid" && orderPrice * orderQty > me.gold
          ? `Gold kurang ${fmt(orderPrice * orderQty - me.gold)} untuk bid ini (butuh ${fmt(orderPrice * orderQty)} gold, kamu punya ${fmt(me.gold)}).`
          : order.side === "ask" && orderQty > orderFree
            ? orderCompany.ownerId === me.id
              ? `Kamu memegang ${fmt(mySharesOf(orderCompany.id))} lembar ${orderCompany.name}, tetapi 510 lembar pendiri terkunci — ask hanya bisa sampai ${fmt(orderFree)} lembar.`
              : `Kamu hanya memegang ${fmt(mySharesOf(orderCompany.id))} lembar saham ${orderCompany.name} — ask tidak bisa melebihi kepemilikanmu.`
            : null;
  const [marketView, setMarketView] = useState<"pasar" | "bursa" | "dagang">("pasar");
  return (
    <div className="grid gap-4">
      <nav className="flex flex-wrap gap-2" aria-label="Bagian Pasar dan Bursa">
        {([["pasar", "Pasar pemain"], ["bursa", "Bursa Saham"], ["dagang", "Perdagangan"]] as const).map(([k, label]) => (
          <button key={k} type="button" aria-pressed={marketView === k} className="chip-tab" onClick={() => setMarketView(k)}>{label}</button>
        ))}
        <span className="text-sm text-[var(--dim)] self-center">Tiga sistem berbeda: listing barang anonim, order book saham, dagang langsung antar warga.</span>
      </nav>
      {marketView === "pasar" && (
      <Section icon="bag" title="Pasar pemain" flavour="Tidak ada NPC yang menetapkan harga di sini — setiap listing adalah barang milik warga lain. Pajak penjualan 5% masuk ke kas negara.">
        {world.depth && (world.depth.listings ?? 0) > world.listings.length && <p className="text-sm text-[var(--dim)]">Snapshot menampilkan {fmt(world.listings.length)} listing termurah (+ listing kamu) dari {fmt(world.depth.listings ?? 0)} listing terbuka — harga termurah yang bisa dibeli selalu terlihat.</p>}
        <div className="flex flex-wrap items-end gap-2 mb-3">
          <label className="flex flex-col gap-1 text-sm">Barang
            <select aria-label="Barang untuk dijual" className="field" value={item} onChange={(e) => setItem(e.target.value)}>
              {Object.entries(ITEM_NAMES)
                .filter(([k]) => !onlyOwned || (world.inventory[k] ?? 0) > 0)
                .map(([k, v]) => <option key={k} value={k}>{v} — kamu punya {fmt(world.inventory[k] ?? 0)}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">Jumlah
            <input {...FIELDS.listItem.qty} aria-label="Jumlah jualan" className="field" style={{ width: 80 }} value={qtyRaw} onChange={(e) => setQtyRaw(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">Gold per unit
            <input {...FIELDS.listItem.priceGold} aria-label="Harga jual per unit" className="field" style={{ width: 90 }} value={priceRaw} onChange={(e) => setPriceRaw(e.target.value)} />
          </label>
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input type="checkbox" checked={onlyOwned} onChange={(e) => setOnlyOwned(e.target.checked)} style={{ width: 22, height: 22 }} />
            Hanya barang yang kumiliki
          </label>
          <button type="button" className="btn" disabled={(world.inventory[item] ?? 0) < qty || qty <= 0 || price <= 0} onClick={() => act(() => api.listItem({ token, item, qty, priceGold: price }))}>Pasang jualan</button>
        </div>
        <p className="text-sm mb-3">
          Kamu punya <strong>{fmt(world.inventory[item] ?? 0)} × {ITEM_NAMES[item]}</strong>.
          {qty > 0 && price > 0
            ? (() => { const rate = me.traderPassUntil > world.serverNow ? 0.025 : 0.05; const tax = Math.floor(qty * price * rate); return <> Jual {fmt(qty)} × {fmt(price)} gold = {fmt(qty * price)} gold kotor bila laku semua; pajak penjualan {rate === 0.025 ? "2,5% (Trader Pass)" : "5%"} ≈ {fmt(tax)} gold (pecahan pajak terbawa antar-transaksi, jadi memecah penjualan tidak menghindarinya; setengahnya ke kas negaramu bila kamu warga negara, sisanya kas dunia); <strong>bersih untukmu ≈{fmt(qty * price - tax)} gold</strong>. Dagang langsung antarwarga pajaknya 0%.</>; })()
            : " Isi jumlah dan harga di atas 0 untuk melihat pratinjau bersihnya."}
          {(world.inventory[item] ?? 0) < qty && <span className="font-semibold" style={{ color: "var(--danger)" }}> Pasang jualan nonaktif: jumlah melebihi milikmu.</span>}
        </p>
        {world.listings.length > 0 && (
          <div className="flex flex-wrap items-end gap-2 mb-2">
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Cari listing
              <input aria-label="Cari listing berdasarkan barang atau penjual" className="field" value={listingQuery}
                onChange={(e) => { setListingQuery(e.target.value); setListingShown(10); }} placeholder="Barang atau penjual…" />
            </label>
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Urutkan
              <select aria-label="Urutan listing pasar" className="field" value={listingSort} onChange={(e) => setListingSort(e.target.value as typeof listingSort)}>
                <option value="murah">Harga termurah</option>
                <option value="mahal">Harga termahal</option>
                <option value="stok">Stok terbanyak</option>
                <option value="nama">Nama barang A–Z</option>
              </select>
            </label>
          </div>
        )}
        {world.listings.length === 0 && <p className="text-sm text-[var(--dim)]">Belum ada listing — belum ada warga yang menjual apa pun. Produksi barang dulu (kerja shift di perusahaan, atau dirikan satu di tab Perusahaan), lalu pasang dengan formulir di atas dan tetapkan harga pertama.</p>}
        {world.listings
          .filter((l) => { const q = listingQuery.trim().toLowerCase(); return !q || l.itemName.toLowerCase().includes(q) || (l.sellerName ?? "").toLowerCase().includes(q); })
          .sort((a, b) => listingSort === "mahal" ? b.priceGold - a.priceGold : listingSort === "stok" ? b.qty - a.qty : listingSort === "nama" ? a.itemName.localeCompare(b.itemName) : a.priceGold - b.priceGold)
          .slice(0, listingShown)
          .map((l) => {
          const wantRaw = buyQty[l.id] ?? "1";
          const want = Number(wantRaw);
          const total = want * l.priceGold;
          const invalid = want < 1 || want > l.qty || total > me.gold;
          return (
            <Row key={l.id}>
              <span className="font-semibold">{l.itemName}</span>
              <span className="text-sm">× {fmt(l.qty)} tersedia · {fmt(l.priceGold)} gold per unit · {l.sellerName}</span>
              <span className="flex-1" />
              {l.mine ? (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelListing({ token, listingId: l.id }))}>Batalkan</button>
              ) : (
                <span className="flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-1 text-sm">Jumlah
                    <input {...FIELDS.buyListing.qty} aria-label={`Jumlah beli ${l.itemName}`} className="field" style={{ width: 70 }} value={wantRaw} onChange={(e) => setBuyQty({ ...buyQty, [l.id]: e.target.value })} />
                  </label>
                  <span className="text-sm tabular-nums">Total {fmt(total)} gold</span>
                  <button type="button" className="btn btn-sm" disabled={invalid} onClick={() => act(() => api.buyListing({ token, listingId: l.id, qty: want }))}>Beli</button>
                  {want > l.qty && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Stok hanya {fmt(l.qty)}.</span>}
                  {want <= l.qty && total > me.gold && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Gold kurang {fmt(total - me.gold)}.</span>}
                </span>
              )}
            </Row>
          );
        })}
        {world.listings.length > listingShown && (
          <button type="button" className="btn btn-sm btn-ghost mt-2" onClick={() => setListingShown((n) => n + 10)}>
            Tampilkan lebih banyak listing ({fmt(world.listings.length - listingShown)} lagi dari {fmt(world.listings.length)})
          </button>
        )}
      </Section>
      )}
      {marketView === "bursa" && (
      <Section icon="chart" title="Bursa Saham" flavour="Order book pemain sungguhan. Bid menahan gold sebagai escrow, ask menahan saham; transaksi selesai pada harga order yang menunggu, dengan pajak dasar 1% — Peristiwa Bursa harian di blok emas di bawah bisa mengubah pajak atau bagian kolam dividen sektor tertentu untuk hari ini. Saham pendiri 51% terkunci — tidak akan pernah bisa dijual.">
        <BursaEventBlock world={world} />
        {listed.length === 0 && (() => {
          const mine = world.companies.filter((c) => c.ownerId === me.id);
          const best = mine.sort((a, b) => b.level - a.level)[0];
          return (
            <div className="rounded-lg p-3 mb-3" style={{ background: "var(--surface-2)", border: "1px solid var(--gold)" }}>
              <p className="font-bold">IPO pertama membuka Bursa ini.</p>
              {best ? (
                <>
                  <p className="text-sm text-[var(--dim)] mt-1">
                    Perusahaan tertinggimu <strong style={{ color: "var(--text)" }}>{best.name}</strong> sekarang Level {best.level} dari Level 5 yang dibutuhkan untuk IPO
                    {best.level >= 5 ? " — sudah memenuhi syarat, tekan tombol IPO di kartunya." : ` — kurang ${5 - best.level} level lagi. Tingkatkan lewat kotak BRANKAS, NAIK LEVEL & IPO di kartunya.`}
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <div className="meter flex-1" role="meter" aria-label={`Progres ${best.name} menuju IPO`} aria-valuenow={Math.min(5, best.level)} aria-valuemin={0} aria-valuemax={5} aria-valuetext={`Level ${best.level} dari 5`}>
                      <div style={{ transform: `scaleX(${Math.min(1, best.level / 5)})`, background: "var(--gold)", width: "100%" }} />
                    </div>
                    <span className="tabular-nums text-sm shrink-0">Lv {best.level}/5</span>
                  </div>
                </>
              ) : (
                <p className="text-sm text-[var(--dim)] mt-1">Kamu belum punya perusahaan — dirikan satu di tab Perusahaan (Tambang/Pabrik 100 gold), naikkan ke Level 5, lalu IPO-kan untuk membuka order book pertama.</p>
              )}
            </div>
          );
        })()}
        {listed.map((c) => {
          const book = world.bursaOrders.filter((o) => o.companyId === c.id);
          const holders = world.holdings.filter((h) => h.companyId === c.id);
          const myShares = holders.find((h) => h.mine)?.qty ?? 0;
          return (
            <div key={c.id} className="border-b border-[var(--border)] py-3 last:border-0">
              <div className="flex flex-wrap gap-2 items-baseline">
                <strong>{c.name}</strong>
                <span className="text-sm text-[var(--dim)]">Lv {c.level} · {c.productName} · kamu memegang {fmt(myShares)} / {fmt(c.sharesTotal)} lembar</span>
              </div>
              <p className="text-xs text-[var(--dim)] mt-0.5">
                Dividen mingguan: kolam {fmt(c.dividendPoolTotal ?? 0)} gold dari 1.000 lembar diterbitkan (510 pendiri ikut; lot berumur &lt;3 hari belum ikut; sisa kolam terbawa ke minggu berikutnya). Saham layak-dividenmu {fmt(c.myEligibleShares ?? 0)} dari {fmt(c.mySharesTotal)} lembar (termasuk escrow ask/dagang) — estimasi bagianmu {fmt(c.myDividendEstimate ?? 0)} gold bila kolam dibayar sekarang. Bid terbaik {c.bestBid === null ? "—" : `${fmt(c.bestBid)}g`} (kedalaman {c.bidDepth >= 15 ? "15+" : fmt(c.bidDepth)}) · ask terbaik {c.bestAsk === null ? "—" : `${fmt(c.bestAsk)}g`} (kedalaman {c.askDepth >= 15 ? "15+" : fmt(c.askDepth)}){c.lastPrice !== null ? ` · transaksi terakhir ${fmt(c.lastPrice)}g × ${fmt(c.lastPriceQty ?? 0)} lembar` : ""}.
              </p>
              <p className="text-sm mt-0.5">
                {c.lastPrice !== null ? (
                  <>Transaksi terakhir: <strong className="tabular-nums">{fmt(c.lastPrice)} gold/lembar</strong></>
                ) : (
                  <span className="text-[var(--dim)]">Belum pernah ditransaksikan</span>
                )}
                <span className="block mt-1"><PriceSparkline prices={c.priceHistory ?? []} label={`saham ${c.name}`} /></span>
              </p>
              {(() => {
                const bids = book.filter((o) => o.side === "bid").sort((a, b) => b.price - a.price);
                const asks = book.filter((o) => o.side === "ask").sort((a, b) => a.price - b.price);
                const bestBid = bids[0]?.price ?? null;
                const bestAsk = asks[0]?.price ?? null;
                return (
                  <p className="text-sm mt-0.5">
                    Spread: {bestBid !== null && bestAsk !== null ? <><strong className="tabular-nums">{fmt(bestAsk - bestBid)} gold</strong> (bid terbaik {fmt(bestBid)} · ask terbaik {fmt(bestAsk)})</> : "belum bisa dihitung — butuh bid dan ask sekaligus"}
                    {" "}· kedalaman buku: {fmt(bids.reduce((t, o) => t + o.remaining, 0))} lembar bid / {fmt(asks.reduce((t, o) => t + o.remaining, 0))} lembar ask
                    {" "}<span className="text-[var(--dim)]">(daftar di bawah menampilkan {Math.min(bookShown[c.id] ?? 5, Math.max(book.filter((o) => o.side === "bid").length, book.filter((o) => o.side === "ask").length))} order teratas per sisi dari {book.length} order terbuka)</span>
                  </p>
                );
              })()}
              {c.benefit && (
                <div className="mt-1 text-sm">
                  {c.benefit.ownerExcluded ? (
                    <p className="text-[var(--dim)]">Blok Manfaat: kamu pemilik perusahaan ini — pemilik tidak ikut Blok Manfaat.</p>
                  ) : c.benefit.blocks >= 1 ? (
                    <>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold shrink-0">Blok Manfaat: {fmt(c.benefit.blocks)} blok</span>
                        <div className="meter flex-1" role="meter" aria-label={`Blok Manfaat ${c.name}`} aria-valuenow={c.benefit.daysHeld} aria-valuemin={0} aria-valuemax={c.benefit.daysTotal} aria-valuetext={`hari pegang ${c.benefit.daysHeld} dari ${c.benefit.daysTotal}`}>
                          <div style={{ transform: `scaleX(${Math.min(1, c.benefit.daysHeld / c.benefit.daysTotal)})`, background: "var(--gold)", width: "100%" }} />
                        </div>
                        <span className="tabular-nums text-xs shrink-0">{c.benefit.daysHeld}/{c.benefit.daysTotal} hari</span>
                      </div>
                      <p className="text-xs text-[var(--dim)] mt-0.5">
                        {(world.benefitPaidThisPoll?.[String(c.id)] ?? 0) > 0 ? <>Baru dibayar poll ini +{fmt(world.benefitPaidThisPoll![String(c.id)]!)} gold · </> : null}Payout berikutnya (sisa) +{fmt(c.benefit.nextPayoutGold)} gold{c.benefit.dueGold > 0 ? ` · sudah jatuh tempo ${fmt(c.benefit.dueGold)} gold (dibayar dari brankas perusahaan, dibatasi isi brankas & cadangan)` : ""}{c.benefit.payoutAt !== null ? ` dalam ${timeLeft(c.benefit.payoutAt, world.serverNow)}` : ""} — berlaku selama {fmt(c.benefit.freeShares)} lembar bebasmu tidak turun di bawah {fmt(c.benefit.blocks * 100)}.
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold shrink-0">Blok Manfaat</span>
                        <div className="meter flex-1" role="meter" aria-label={`Blok Manfaat ${c.name}`} aria-valuenow={Math.min(100, c.benefit.freeShares)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={`${fmt(c.benefit.freeShares)} dari 100 lembar menuju blok pertama`}>
                          <div style={{ transform: `scaleX(${Math.min(1, c.benefit.freeShares / 100)})`, background: "var(--gold)", width: "100%" }} />
                        </div>
                        <span className="tabular-nums text-xs shrink-0">{fmt(c.benefit.freeShares)}/100 lembar</span>
                      </div>
                      <p className="text-xs text-[var(--dim)] mt-0.5">
                        {c.benefit.freeShares > 0 ? "Jam pegang mulai begitu kamu memegang 100 lembar bebas." : "Pegang 100+ lembar bebas untuk memulai jam pegang Blok Manfaat."}
                        {c.benefit.dueGold > 0 ? ` Kewajiban Blok Manfaatmu yang sudah jatuh tempo: ${fmt(c.benefit.dueGold)} gold — tetap menunggu brankas perusahaan terisi walau saham bebasmu kini di bawah 100.` : ""}
                      </p>
                    </>
                  )}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1 text-sm">
                <div>
                  <p className="font-semibold text-[var(--gold-text)]">Bid (beli)</p>
                  {book.filter((o) => o.side === "bid").sort((a, b) => b.price - a.price).slice(0, bookShown[c.id] ?? 5).map((o) => (
                    <p key={o.id} className="tabular-nums break-words">{fmt(o.remaining)} @ {fmt(o.price)}g · {o.citizenName}{o.mine ? " (kamu)" : ""}</p>
                  ))}
                  {book.every((o) => o.side !== "bid") && <p className="text-[var(--dim)]">Belum ada bid — pasang yang pertama dengan formulir order di bawah.</p>}
                </div>
                <div>
                  <p className="font-semibold text-[var(--gold-text)]">Ask (jual)</p>
                  {book.filter((o) => o.side === "ask").sort((a, b) => a.price - b.price).slice(0, bookShown[c.id] ?? 5).map((o) => (
                    <p key={o.id} className="tabular-nums break-words">{fmt(o.remaining)} @ {fmt(o.price)}g · {o.citizenName}{o.mine ? " (kamu)" : ""}</p>
                  ))}
                  {book.every((o) => o.side !== "ask") && <p className="text-[var(--dim)]">Belum ada ask — pemegang saham bisa membuka sisi ask dengan formulir order di bawah.</p>}
                </div>
              </div>
              {book.length > (bookShown[c.id] ?? 5) * 2 && (
                <button type="button" className="btn btn-sm btn-ghost mt-1" onClick={() => setBookShown({ ...bookShown, [c.id]: (bookShown[c.id] ?? 5) + 10 })}>
                  Tampilkan lebih banyak order {c.name} (sekarang {bookShown[c.id] ?? 5} per sisi)
                </button>
              )}
              <p className="text-xs text-[var(--dim)] mt-1">Pemegang saham: {holders.map((h) => `${h.citizenName} ${fmt(h.qty)}`).join(" · ") || "belum ada"}</p>
            </div>
          );
        })}
        {orderCompany && (
          <div className="mt-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-sm">Perusahaan
                <select aria-label="Perusahaan di Bursa" className="field" value={orderCompany.id} onChange={(e) => setOrder({ ...order, companyId: Number(e.target.value) })}>
                  {listed.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">Sisi
                <select aria-label="Sisi order Bursa" className="field" value={order.side} onChange={(e) => setOrder({ ...order, side: e.target.value as "bid" | "ask" })}>
                  <option value="bid">Bid (beli)</option>
                  <option value="ask">Ask (jual)</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">Harga
                <input {...FIELDS.placeBursaOrder.price} aria-label="Harga Bursa" className="field" style={{ width: 90 }} value={order.priceRaw} onChange={(e) => setOrder({ ...order, priceRaw: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-sm">Lembar
                <input {...FIELDS.placeBursaOrder.qty} aria-label="Jumlah lembar Bursa" className="field" style={{ width: 90 }} value={order.qtyRaw} onChange={(e) => setOrder({ ...order, qtyRaw: e.target.value })} />
              </label>
              <button type="button" className="btn" disabled={bursaReason !== null} onClick={() => act(() => api.placeBursaOrder({ token, companyId: orderCompany.id, side: order.side, price: orderPrice, qty: orderQty }))}>Pasang order</button>
            </div>
            {bursaReason && <p className="mt-1 text-xs font-semibold" style={{ color: "var(--danger)" }}>Order nonaktif: {bursaReason}</p>}
            {!bursaReason && (() => {
              const book = world.bursaOrders.filter((o) => o.companyId === orderCompany.id && !o.mine);
              const opposite = book.filter((o) => o.side !== order.side && (order.side === "bid" ? o.price <= orderPrice : o.price >= orderPrice))
                .sort((a, b) => order.side === "bid" ? a.price - b.price : b.price - a.price);
              let left = orderQty; let filled = 0; let value = 0;
              for (const o of opposite) { const take = Math.min(left, o.remaining); filled += take; value += take * o.price; left -= take; if (left <= 0) break; }
              return (
                <p className="mt-1 text-xs text-[var(--dim)]">
                  Pratinjau isi: {filled > 0
                    ? <>{fmt(filled)} dari {fmt(orderQty)} lembar langsung terisi senilai {fmt(value)} gold pada harga order lawan{left > 0 ? `; sisa ${fmt(left)} lembar menunggu di buku` : ""}.</>
                    : <>tidak ada order lawan yang cocok — seluruh {fmt(orderQty)} lembar menunggu di buku.</>}
                  {order.side === "bid" ? ` Bid menahan ${fmt(orderPrice * orderQty)} gold sebagai escrow; selisih harga kembali bila terisi lebih murah.` : ` Ask menahan ${fmt(orderQty)} lembar saham sebagai escrow.`}
                </p>
              );
            })()}
            {!bursaReason && order.side === "ask" && orderCompany.ownerId === me.id && <p className="mt-1 text-xs text-[var(--dim)]">510 lembar pendirimu terkunci — ask memakai lembar bebasmu ({fmt(orderFree)} lembar tersedia).</p>}
          </div>
        )}
        {world.myBursaOrders.map((o) => (
          <Row key={o.id}>
            <span className="text-sm">{o.side === "bid" ? "Bid" : "Ask"} kamu: {fmt(o.remaining)} lembar {world.companies.find((c) => c.id === o.companyId)?.name} @ {fmt(o.price)}g · kedaluwarsa dalam {timeLeft(o.expiresAt, world.serverNow)} (escrow kembali otomatis)</span>
            <span className="flex-1" />
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelBursaOrder({ token, orderId: o.id }))}>Batalkan</button>
          </Row>
        ))}
      </Section>

      )}
      {marketView === "dagang" && (
        <TradingSection world={world} act={act} presetCitizenId={tradePreset} />
      )}
    </div>
  );
}

export function KncPanel({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const me = world.me;
  const [mineRuns, setMineRuns] = useState(1);
  const [confirmMine, setConfirmMine] = useState(false);
  const [side, setSide] = useState<"bid" | "ask">("bid");
  const [priceRaw, setPriceRaw] = useState("20");
  const [qtyRaw, setQtyRaw] = useState("1");
  const price = Number(priceRaw);
  const qty = Number(qtyRaw);
  const [kncBookShown, setKncBookShown] = useState(6);
  const [confirmDark, setConfirmDark] = useState<string | null>(null);
  const [bountyTarget, setBountyTarget] = useState(0);
  const [bountyAmtRaw, setBountyAmtRaw] = useState("5");
  const bountyAmt = Number(bountyAmtRaw);
  const [confirmBounty, setConfirmBounty] = useState(false);
  const [confirmRig, setConfirmRig] = useState(false);
  const targets = world.players.filter((p) => p.id !== me.id);
  const chosenTarget = targets.find((t) => t.id === bountyTarget) ?? targets[0];
  const kncReason: string | null =
    priceRaw.trim() === ""
      ? "Isi harga per KNC dulu — kolom kosong tidak dianggap 0."
      : qtyRaw.trim() === ""
        ? "Isi jumlah KNC dulu — kolom kosong tidak dianggap 0."
        : !Number.isFinite(price) || price < 1
      ? "Harga minimal 1 gold per KNC."
      : !Number.isFinite(qty) || qty < 1
        ? "Jumlah minimal 1 KNC."
        : side === "bid" && price * qty > me.gold
          ? `Gold kurang ${fmt(price * qty - me.gold)} untuk bid ini (butuh ${fmt(price * qty)} gold, kamu punya ${fmt(me.gold)}).`
          : side === "ask" && qty > me.knc
            ? `Saldo KNC-mu hanya ${me.knc} — ask tidak bisa melebihi saldo. Tambang atau beli KNC dulu.`
            : null;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section icon="knc" title="Koin Nusantara (KNC)" flavour="Pasokan hanya dari tambang: rig membakar Listrik buatan pemain. Jalur Listriknya: Pabrik memproduksi ke stok perusahaan → pemilik menarik stok ke inventarisnya (tab Perusahaan) → dipasang di pasar → kamu beli di sana. Tidak ada harga NPC — order book di bawah inilah harganya.">
        <Row>
          <span>Saldomu</span>
          <strong className="tabular-nums">{me.knc} KNC</strong>
          <span className="text-sm text-[var(--dim)]">· rig: {me.rigs} · Listrik di tangan: {world.inventory["listrik"] ?? 0}</span>
          <span className="flex-1" />
          {confirmRig ? (
            <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi beli rig KNC">
              <span className="text-sm font-semibold">Beli 1 rig seharga 50 gold? Gold sesudahnya ≈{fmt(me.gold - 50)}.</span>
              <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmRig(false); act(() => api.buyRig({ token })); }}>Ya, beli rig 50 gold</button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmRig(false)}>Batal</button>
            </span>
          ) : (
            <button type="button" className="btn btn-sm btn-ghost" disabled={me.gold < 50} aria-expanded={false} onClick={() => setConfirmRig(true)}>Beli rig · 50 gold</button>
          )}
          <label className="flex items-center gap-1 text-sm">Putaran
            <select aria-label="Jumlah rig yang dijalankan (total, bukan pengali)" className="field" value={mineRuns} onChange={(e) => { setMineRuns(Number(e.target.value)); setConfirmMine(false); }}>
              {[1, 2, 3, 5, 10, 20, 50].map((n) => <option key={n} value={n}>{n} rig</option>)}
            </select>
          </label>
          {confirmMine ? (
            <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi tambang KNC">
              <span className="text-sm font-semibold">Jalankan {fmt(Math.min(mineRuns, me.rigs, Math.floor((world.inventory["listrik"] ?? 0) / 10)))} rig, bakar {fmt(10 * Math.min(mineRuns, me.rigs, Math.floor((world.inventory["listrik"] ?? 0) / 10)))} Listrik? Listrik yang terbakar tidak kembali.</span>
              <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmMine(false); act(() => api.mineKnc({ token, runs: Math.min(mineRuns, me.rigs, Math.floor((world.inventory["listrik"] ?? 0) / 10)) })); }}>Ya, tambang</button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmMine(false)}>Batal</button>
            </span>
          ) : (
            <button type="button" className="btn btn-sm" disabled={me.rigs === 0 || (world.inventory["listrik"] ?? 0) < 10} aria-expanded={false} onClick={() => setConfirmMine(true)}>Tambang ({fmt(Math.min(mineRuns, me.rigs, Math.floor((world.inventory["listrik"] ?? 0) / 10)))} rig, {fmt(10 * Math.min(mineRuns, me.rigs, Math.floor((world.inventory["listrik"] ?? 0) / 10)))} Listrik)</button>
          )}
        </Row>
        {(() => {
          const listrik = world.inventory["listrik"] ?? 0;
          const runs = Math.min(mineRuns, me.rigs, Math.floor(listrik / 10));
          return (
            <p className="text-sm">
              Pratinjau hasil tambang: <strong>{fmt(runs)} KNC</strong> dari {fmt(me.rigs)} rig, membakar {fmt(runs * 10)} Listrik (kamu punya {fmt(listrik)}).
              {me.rigs === 0 && <span className="font-semibold" style={{ color: "var(--danger)" }}> Tambang nonaktif: kamu belum punya rig — beli rig 50 gold dulu.</span>}
              {me.rigs > 0 && listrik < 10 && <span className="font-semibold" style={{ color: "var(--danger)" }}> Tambang nonaktif: butuh minimal 10 Listrik untuk 1 rig, kamu punya {fmt(listrik)} — beli Listrik di Pasar pemain atau tarik dari stok Pabrik Listrikmu.</span>}
              {me.rigs > 0 && listrik >= 10 && runs < me.rigs && <span className="text-[var(--dim)]"> Hanya {fmt(runs)} dari {fmt(me.rigs)} rig yang jalan — Listrik kurang {fmt(me.rigs * 10 - listrik)} untuk semua rig.</span>}
              {me.gold < 50 && <span className="text-[var(--dim)]"> Beli rig nonaktif: gold kurang {fmt(50 - me.gold)}.</span>}
            </p>
          );
        })()}
        <p className="text-xs text-[var(--dim)] mt-1">
          Kedalaman order book KNC: {fmt(world.kncOrders.filter((o) => o.side === "bid").reduce((t, o) => t + o.remainingKnc, 0))} KNC bid / {fmt(world.kncOrders.filter((o) => o.side === "ask").reduce((t, o) => t + o.remainingKnc, 0))} KNC ask dari {world.kncOrders.length} order terbuka — daftar di bawah menampilkan {kncBookShown} order teratas per sisi.{world.depth && ((world.depth.kncAsk ?? 0) + (world.depth.kncBid ?? 0)) > world.kncOrders.length ? ` Snapshot dibatasi pada 50 ask termurah + 50 bid tertinggi (+ order kamu) dari ${fmt((world.depth.kncAsk ?? 0) + (world.depth.kncBid ?? 0))} order — harga terbaik yang bisa terisi selalu terlihat.` : ""}
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2 text-sm">
          <div>
            <p className="font-semibold text-[var(--gold-text)]">Bid (gold per KNC)</p>
            {world.kncOrders.filter((o) => o.side === "bid").sort((a, b) => b.price - a.price).slice(0, kncBookShown).map((o) => (
              <p key={o.id} className="tabular-nums break-words">{o.remainingKnc} KNC @ {fmt(o.price)}g · {o.citizenName}{o.mine ? " (kamu)" : ""}</p>
            ))}
            {world.kncOrders.every((o) => o.side !== "bid") && <p className="text-[var(--dim)]">Belum ada bid — pasang bid pertama dengan formulir order di bawah; gold-mu ditahan sebagai escrow sampai terisi atau kamu batalkan.</p>}
          </div>
          <div>
            <p className="font-semibold text-[var(--gold-text)]">Ask (jual)</p>
            {world.kncOrders.filter((o) => o.side === "ask").sort((a, b) => a.price - b.price).slice(0, kncBookShown).map((o) => (
              <p key={o.id} className="tabular-nums break-words">{o.remainingKnc} KNC @ {fmt(o.price)}g · {o.citizenName}{o.mine ? " (kamu)" : ""}</p>
            ))}
            {world.kncOrders.every((o) => o.side !== "ask") && <p className="text-[var(--dim)]">Belum ada ask — tambang KNC dengan rig, lalu tawarkan dengan formulir order di bawah.</p>}
          </div>
        </div>
        <p className="text-sm mt-1">Harga acuan KNC (VWAP transaksi nyata, cetakan wash disaring): {world.kncLastPrice ? `${fmt(world.kncLastPrice)} gold / KNC` : "pasar tipis — KNC belum dinilai (butuh ≥100 KNC benar-benar diperdagangkan); order pertamamu tetap bisa dipasang."}</p>
        <div className="mt-1"><PriceSparkline prices={world.kncPriceHistory ?? []} label="KNC" /></div>
        {world.kncOrders.length > kncBookShown * 2 && (
          <button type="button" className="btn btn-sm btn-ghost mt-1" onClick={() => setKncBookShown((n) => n + 10)}>
            Tampilkan lebih banyak order KNC (sekarang {kncBookShown} per sisi dari {world.kncOrders.length} order)
          </button>
        )}
        <div className="flex flex-wrap items-end gap-2 mt-2">
          <label className="flex flex-col gap-1 text-sm">Sisi
            <select aria-label="Sisi order KNC" className="field" value={side} onChange={(e) => setSide(e.target.value as "bid" | "ask")}>
              <option value="bid">Bid (beli KNC)</option>
              <option value="ask">Ask (jual KNC)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">Harga (gold/KNC)
            <input {...FIELDS.placeKncOrder.price} aria-label="Harga KNC" className="field" style={{ width: 100 }} value={priceRaw} onChange={(e) => setPriceRaw(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">KNC
            <input {...FIELDS.placeKncOrder.qtyKnc} aria-label="Jumlah KNC" className="field" style={{ width: 90 }} value={qtyRaw} onChange={(e) => setQtyRaw(e.target.value)} />
          </label>
          <button type="button" className="btn" disabled={kncReason !== null} onClick={() => act(() => api.placeKncOrder({ token, side, price, qtyKnc: qty }))}>Pasang order</button>
        </div>
        {kncReason && <p className="mt-1 text-xs font-semibold" style={{ color: "var(--danger)" }}>Order nonaktif: {kncReason}</p>}
        {world.myKncOrders.map((o) => (
          <Row key={o.id}>
            <span className="text-sm">{o.side === "bid" ? "Bid (beli)" : "Ask (jual)"} kamu: {o.remainingKnc} KNC @ {fmt(o.price)}g · kedaluwarsa dalam {timeLeft(o.expiresAt, world.serverNow)} (escrow kembali otomatis)</span>
            <span className="flex-1" />
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelKncOrder({ token, orderId: o.id }))}>Batalkan</button>
          </Row>
        ))}
      </Section>

      <Section icon="mask" title="Pasar gelap & bounty" flavour="Hanya KNC. Tidak ada nama yang tercatat pada bounty — umpan hanya mengumumkan jumlahnya, tidak pernah pembelinya.">
        <div className="flex flex-wrap gap-2">
          {([["adrenal", "Adrenal Shot (+50 Energi)", 3], ["serotonin", "Serotonin (+25% Nyawa)", 2], ["blackout", "Blackout Kit (keluar penjara)", 5], ["traderpass", "Trader Pass (pajak penjualan Pasar/Bursa/KNC ½, 24 jam; dagang langsung pajaknya 0% jadi pass tidak berpengaruh di sana)", 2]] as const).map(([item, label, cost]) => (
            <span key={item} className="flex flex-col gap-1">
              {confirmDark === item ? (
                <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi beli ${label} di pasar gelap`}>
                  <span className="text-sm font-semibold">Beli {label} seharga {cost} KNC? Saldo sesudahnya {fmt(me.knc - cost)} KNC; pembelian pasar gelap tidak bisa dibatalkan.</span>
                  <button type="button" className="btn btn-sm btn-danger" onClick={() => { setConfirmDark(null); act(() => api.darkMarketBuy({ token, item })); }}>Ya, bayar {cost} KNC</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmDark(null)}>Batal</button>
                </span>
              ) : (
                <button type="button" className="btn btn-ghost btn-sm" disabled={me.knc < cost} aria-expanded={false}
                  onClick={() => setConfirmDark(item)}>
                  {label} · {cost} KNC
                </button>
              )}
              {me.knc < cost && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>KNC kurang {fmt(cost - me.knc)} (saldo {fmt(me.knc)} KNC).</span>}
            </span>
          ))}
        </div>
        <h3 className="font-semibold text-sm mt-4 mb-1">Bounty anonim</h3>
        <p className="text-xs text-[var(--dim)]">Batas: total aktif per sasaran 50 KNC; pemasang maks 5 bounty aktif / 100 KNC. Koleksi per hari (UTC): per pasangan pemasang→pengumpul maks 10 KNC dan 1 koleksi, per pengumpul 20 KNC, per sasaran 20 KNC — sisa di atas batas tetap aktif.</p>
        <p className="text-xs text-[var(--dim)]">Bounty kedaluwarsa 7 hari dengan escrow kembali penuh. Pemasang tidak bisa mengumpulkan bounty-nya sendiri, dan sasaran tidak bisa mengumpulkan bounty atas dirinya. Batas harian: maks 10 KNC per pasangan pemasang→pengumpul (1 pengumpulan), 20 KNC per pengumpul, dan 20 KNC per sasaran; pengumpulan sebagian menyisakan sisanya tetap aktif.</p>
        {world.bounties.length === 0 && <p className="text-sm text-[var(--dim)]">Belum ada bounty terbuka — belum ada yang memasang harga di kepala siapa pun. Pasang yang pertama dengan formulir di bawah (dibayar KNC, anonim); siapa pun yang memasukkan sasaran ke rumah sakit yang mengumpulkannya.</p>}
        {world.bounties.map((b) => (
          <Row key={b.id}><span>Untuk <strong>{b.targetName}</strong>{b.mine ? " (bounty-mu)" : ""}</span><span className="flex-1" /><strong className="tabular-nums">{b.amountKnc} KNC</strong>{b.mine && <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelBounty({ token, bountyId: b.id }))}>Batalkan — KNC kembali</button>}</Row>
        ))}
        {chosenTarget && (
          <div className="flex flex-wrap items-end gap-2 mt-2">
            <label className="flex flex-col gap-1 text-sm">Sasaran
              <select aria-label="Sasaran bounty" className="field" value={chosenTarget.id} onChange={(e) => { setBountyTarget(Number(e.target.value)); setConfirmBounty(false); }}>
                {targets.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.regionName}{t.traveling ? ` · sedang terbang (imun sampai mendarat)` : t.jailed ? " · di penjara" : t.hospital ? " · di rumah sakit" : ""}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">KNC
              <input {...FIELDS.placeBounty.amountKnc} aria-label="Jumlah bounty dalam KNC" className="field" style={{ width: 90 }} value={bountyAmtRaw} onChange={(e) => { setBountyAmtRaw(e.target.value); setConfirmBounty(false); }} />
            </label>
            {!confirmBounty ? (
              <button type="button" className="btn btn-danger" disabled={me.knc < bountyAmt || bountyAmt <= 0} aria-expanded={false} onClick={() => setConfirmBounty(true)}>Pasang bounty anonim</button>
            ) : (
              <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi bounty">
                <span className="text-sm font-semibold">
                  Pasang bounty {fmt(bountyAmt)} KNC atas {chosenTarget.name}? KNC langsung di-escrow selama 7 hari — bisa kamu batalkan (KNC kembali) atau kedaluwarsa otomatis — siapa pun yang memasukkannya ke rumah sakit yang mengumpulkannya, dan namamu tidak tercatat.
                </span>
                <button type="button" className="btn btn-danger" onClick={() => { setConfirmBounty(false); act(() => api.placeBounty({ token, targetId: chosenTarget.id, amountKnc: bountyAmt })); }}>
                  Ya, escrow {fmt(bountyAmt)} KNC
                </button>
                <button type="button" className="btn btn-ghost" onClick={() => setConfirmBounty(false)}>Batal</button>
              </span>
            )}
            {(me.knc < bountyAmt || bountyAmt <= 0) && (
              <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                {bountyAmtRaw.trim() === "" ? "Isi jumlah bounty dulu — kolom kosong tidak dianggap 0." : bountyAmt <= 0 ? "Bounty minimal 1 KNC." : `KNC kurang ${fmt(bountyAmt - me.knc)} untuk bounty ini (saldo ${fmt(me.knc)} KNC).`}
              </span>
            )}
            {(chosenTarget.traveling || chosenTarget.jailed || chosenTarget.hospital) && (
              <span className="text-xs text-[var(--dim)]">
                {chosenTarget.traveling
                  ? `${chosenTarget.name} sedang terbang — imun dari serangan sampai mendarat; bounty tetap bisa dipasang sekarang dan berlaku setelah ia mendarat.`
                  : chosenTarget.jailed
                    ? `${chosenTarget.name} sedang di penjara — tidak bisa diserang sampai bebas; bounty berlaku setelahnya.`
                    : `${chosenTarget.name} sedang di rumah sakit — bounty baru bisa dikumpulkan setelah ia pulih dan diserang lagi.`}
              </span>
            )}
          </div>
        )}
      </Section>
    </div>
  );
}

export function PoliticsPanel({ world, act, onGoWar }: { world: World; act: Act; onGoWar: () => void }) {
  const token = useToken();
  const me = world.me;
  const [partyName, setPartyName] = useState("");
  const [partyAbbr, setPartyAbbr] = useState("");
  const [countryName, setCountryName] = useState("");
  const [minister, setMinister] = useState<{ seat: "economy" | "foreign" | "interior" | "defense"; citizenId: number }>({ seat: "economy", citizenId: 0 });
  const [confirmMinister, setConfirmMinister] = useState(false);
  const [confirmParty, setConfirmParty] = useState<string | null>(null);
  const [confirmCitizen, setConfirmCitizen] = useState(false);
  const [confirmVote, setConfirmVote] = useState<number | null>(null);
  const [partyQuery, setPartyQuery] = useState("");
  const [partySort, setPartySort] = useState<"respek" | "anggota" | "nama">("respek");
  const [partyShown, setPartyShown] = useState(10);
  const visibleParties = world.parties
    .filter((pt) => { const q = partyQuery.trim().toLowerCase(); return !q || pt.name.toLowerCase().includes(q) || pt.abbr.toLowerCase().includes(q) || (pt.leaderName ?? "").toLowerCase().includes(q); })
    .sort((a, b) => partySort === "anggota" ? b.members - a.members : partySort === "nama" ? a.name.localeCompare(b.name) : b.respect - a.respect || b.members - a.members);
  const partyControls = world.parties.length > 0 ? (
    <div className="flex flex-wrap items-end gap-2 mb-2">
      <label className="flex flex-col gap-1 text-sm font-semibold">
        Cari partai
        <input aria-label="Cari partai berdasarkan nama, singkatan, atau ketua" className="field" value={partyQuery}
          onChange={(e) => { setPartyQuery(e.target.value); setPartyShown(10); }} placeholder="Nama, singkatan, ketua…" />
      </label>
      <label className="flex flex-col gap-1 text-sm font-semibold">
        Urutkan
        <select aria-label="Urutan partai" className="field" value={partySort} onChange={(e) => setPartySort(e.target.value as typeof partySort)}>
          <option value="respek">Respek tertinggi</option>
          <option value="anggota">Anggota terbanyak</option>
          <option value="nama">Nama A–Z</option>
        </select>
      </label>
      <span className="text-sm text-[var(--dim)] tabular-nums">{Math.min(partyShown, visibleParties.length)} dari {visibleParties.length} partai</span>
    </div>
  ) : null;
  const partyShowMore = visibleParties.length > partyShown ? (
    <button type="button" className="btn btn-sm btn-ghost mt-2" onClick={() => setPartyShown((n) => n + 10)}>
      Tampilkan lebih banyak partai ({fmt(visibleParties.length - partyShown)} lagi)
    </button>
  ) : null;
  const myCountry = world.countries.find((c) => c.id === me.countryId);
  const myParty = world.parties.find((p) => p.id === me.partyId);
  const region = world.regions.find((r) => r.id === me.regionId);
  const amPresident = myCountry?.presidentId === me.id;
  const myCitizens = world.players.filter((p) => p.countryId === me.countryId && p.id !== me.id);
  const chosenMinister = myCitizens.find((c) => c.id === minister.citizenId) ?? myCitizens[0];
  const el = world.election;
  const parliamentOptions = myCountry ? world.parties.filter((p) => !p.countryId || p.countryId === myCountry.id) : [];
  const presidentOptions = myCountry
    ? world.players.filter((p) => p.countryId === myCountry.id && (world.parties.some((pt) => pt.leaderId === p.id) || p.id === myCountry.presidentId))
    : [];
  const settledMetaCountryId = (() => {
    const ev = world.events.find((e) => e.kind === "election" && e.meta && (e.meta.settlement === "president" || e.meta.settlement === "parliament"));
    return typeof ev?.meta?.countryId === "number" ? ev.meta.countryId : null;
  })();
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section icon="ballot" title="Partai — faksimu" flavour="Satu organisasi, dua papan skor: kursi di parlemen, respek di jalanan. Respek adalah papan skor — saat ini belum bisa dibelanjakan.">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button type="button" className="chip-tab" onClick={onGoWar}>Perang Partai — buka tab Perang</button>
          <span className="text-sm text-[var(--dim)]">
            {world.partyWars.myWar
              ? `Partaimu sedang berperang melawan ${world.partyWars.myWar.enemyName} (skor ${fmt(world.partyWars.myWar.attacker.score)}–${fmt(world.partyWars.myWar.defender.score)}).`
              : "Ketua partai bisa mendeklarasikan perang 12 jam ke partai rival untuk respek dan pot gold."}
          </span>
        </div>
        {myParty ? (
          <div>
            <p><strong>{myParty.name}</strong> [{myParty.abbr}] · ketua {myParty.leaderName} · {myParty.members} anggota · respek {fmt(myParty.respect)}</p>
            {myParty.leaderId === me.id && world.players.filter((pl) => pl.partyId === myParty.id && pl.id !== me.id).map((pl) => (
              <Row key={pl.id}><span>{pl.name} · Lv {pl.level}</span><span className="flex-1" />
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.transferPartyLeadership({ token, citizenId: pl.id }))}>Jadikan ketua</button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.kickPartyMember({ token, citizenId: pl.id }))}>Keluarkan</button>
              </Row>
            ))}
            {confirmParty === "leave" ? (
              <span className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi keluar partai">
                <span className="text-sm font-semibold">Keluar dari {myParty.name} [{myParty.abbr}]? Kamu kehilangan keanggotaan dan respek partai ini.</span>
                <button type="button" className="btn btn-danger btn-sm" onClick={() => { setConfirmParty(null); act(() => api.leaveParty({ token })); }}>Ya, keluar partai</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmParty(null)}>Batal</button>
              </span>
            ) : (
              <>
                <button type="button" className="btn btn-ghost btn-sm mt-2" disabled={!!world.partyWars.myParty?.isLeader && !!world.partyWars.myParty?.atWar} aria-expanded={false} onClick={() => setConfirmParty("leave")}>Keluar partai</button>
                {world.partyWars.myParty?.isLeader && world.partyWars.myParty?.atWar && (
                  <span className="ml-2 text-xs font-semibold" style={{ color: "var(--danger)" }}>Keluar nonaktif: ketua tidak bisa keluar partai selama Perang Partai aktif.</span>
                )}
              </>
            )}
            <h3 className="font-semibold text-sm mt-4 mb-1">Semua partai (termasuk rival)</h3>
            {partyControls}
            {visibleParties.slice(0, partyShown).map((p) => (
              <Row key={p.id}>
                <span><strong>{p.name}</strong> [{p.abbr}] · {p.members} anggota · respek {fmt(p.respect)} · ketua {p.leaderName}{p.id === myParty.id ? " · partaimu" : ""}</span>
                <span className="flex-1" />
                {p.id !== myParty.id && <span className="text-xs text-[var(--dim)]">Keluar dari {myParty.abbr} dulu untuk gabung</span>}
              </Row>
            ))}
            {partyShowMore}
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-sm">Nama partai
                <input {...FIELDS.foundParty.name} aria-label="Nama partai" className="field" value={partyName} onChange={(e) => setPartyName(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">Singkatan
                <input {...FIELDS.foundParty.abbr} aria-label="Singkatan partai" className="field" style={{ width: 80 }} value={partyAbbr} onChange={(e) => setPartyAbbr(e.target.value)} />
              </label>
              <button type="button" className="btn btn-gold" disabled={me.level < 10 || me.gold < 50 || partyName.trim().length < 3}
                onClick={() => act(() => api.foundParty({ token, name: partyName.trim(), abbr: partyAbbr.trim() || "PT" }))}>
                Dirikan partai · Lv 10, 50 gold
              </button>
            </div>
            {(me.level < 10 || me.gold < 50 || partyName.trim().length < 3) && (
              <p className="mt-2 text-xs font-semibold" style={{ color: "var(--danger)" }}>
                Dirikan partai nonaktif: {[
                  me.level < 10 ? `butuh Level 10 (kamu Level ${me.level})` : null,
                  me.gold < 50 ? `butuh ${fmt(50 - me.gold)} gold lagi (kamu punya ${fmt(me.gold)} gold)` : null,
                  partyName.trim().length < 3 ? `nama partai minimal 3 karakter (sekarang ${partyName.trim().length})` : null,
                ].filter(Boolean).join(" · ")}.
              </p>
            )}
            <div className="mt-3">
              {partyControls}
              {visibleParties.slice(0, partyShown).map((p) => (
                <Row key={p.id}>
                  <span><strong>{p.name}</strong> [{p.abbr}] · {p.members} anggota · respek {fmt(p.respect)} · ketua {p.leaderName}</span>
                  <span className="flex-1" />
                  {confirmParty === `join-${p.id}` ? (
                    <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi gabung ${p.name}`}>
                      <span className="text-sm font-semibold">Gabung {p.name} [{p.abbr}]?</span>
                      <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmParty(null); act(() => api.joinParty({ token, partyId: p.id })); }}>Ya, gabung</button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmParty(null)}>Batal</button>
                    </span>
                  ) : (
                    <button type="button" className="btn btn-sm btn-ghost" aria-expanded={false} onClick={() => setConfirmParty(`join-${p.id}`)}>Gabung</button>
                  )}
                </Row>
              ))}
              {partyShowMore}
              {world.parties.length > 0 && visibleParties.length === 0 && <p className="text-sm text-[var(--dim)]">Tidak ada partai yang cocok dengan "{partyQuery}".</p>}
              {world.parties.length === 0 && (
                <div className="text-sm text-[var(--dim)]">
                  <p>Belum ada partai — belum ada warga yang mendirikannya, jadi ballot parlemen belum punya pilihan dan belum ada ketua partai yang bisa mencalonkan diri sebagai presiden.</p>
                  <p className="font-semibold mt-2" style={{ color: "var(--text)" }}>Langkah berikutnya — dirikan partai pertama:</p>
                  <ul className="list-disc pl-5 mt-1 grid gap-0.5">
                    <li>Capai Level 10 (kamu Level {me.level}) dan siapkan 50 gold (kamu punya {fmt(me.gold)} gold).</li>
                    <li>Isi nama partai (minimal 3 karakter) dan singkatan di formulir di atas, lalu ketuk Dirikan partai.</li>
                    <li>Mendirikan membuka: pilihan pada ballot parlemen siklus berjalan, perekrutan anggota, dan jalur ketua partai menjadi calon presiden.</li>
                  </ul>
                </div>
              )}
            </div>
          </>
        )}
      </Section>

      <Section icon="flag" title="Negaramu" flavour="Didirikan pada Level 10 + 100 gold di daerah independen, dengan nama pilihanmu sendiri. Satukan 5 daerah untuk memenangkan peta.">
        {myCountry ? (
          <div>
            <p><strong style={{ color: myCountry.color }}>{myCountry.name}</strong> · presiden {myCountry.presidentName} · pendiri {myCountry.founderName} · ibu kota {world.regions.find((r) => r.id === myCountry.capitalRegionId)?.name} · {myCountry.regions.length} daerah · {myCountry.citizens} warga · kas {fmt(myCountry.treasuryGold)} gold</p>
            <p className="text-xs text-[var(--dim)] mt-1">Kas negara terisi dari: biaya pendirian 100 gold, setengah pajak dagang warga negara ini (Pasar/Bursa/KNC), dan setengah biaya lelang properti penjual warga negara ini. Kas dipakai untuk kebijakan (50g), mobilisasi (100g), hari libur (50g), deklarasi perang (100g), dan bonus Pasokan (+2/warga/hari dari kas, untuk warga yang sudah 24 jam menjadi warga negara ini; pendiri pun menunggu 24 jam pertama).</p>
            <div className="grid gap-2 mt-2 sm:grid-cols-2">
              <p className="rounded-lg px-3 py-2 text-sm" style={{ background: "var(--surface-2)", border: "1px solid var(--gold)" }}>
                <strong>Menteri Pertahanan:</strong> {myCountry.ministers.defense ?? "—"}
                <span className="block text-xs text-[var(--dim)]">Kursi mekanis: bisa mendeklarasikan perang atas nama negara.</span>
              </p>
              {([["Ekonomi", myCountry.ministers.economy, "Menetapkan kebijakan anggaran 7 hari: Pasokan / Latihan / Dana Perang (50 gold kas)."], ["Luar Negeri", myCountry.ministers.foreign, "Bisa mendukung pemberontakan di negara lain secara diam-diam dari jauh."], ["Dalam Negeri", myCountry.ministers.interior, "Menetapkan hari libur nasional: semua warga +20 Happy (50 gold kas)."]] as const).map(([label, holder, effect]) => (
                <p key={label} className="rounded-lg px-3 py-2 text-sm" style={{ background: "var(--surface-2)", border: "1px solid var(--gold)" }}>
                  <strong>Menteri {label}:</strong> {holder ?? "—"}
                  <span className="block text-xs text-[var(--dim)]">{effect}</span>
                </p>
              ))}
            </div>
            {myCountry.regions.length >= 5 && <p className="font-flavour mt-2" style={{ color: "var(--gold-text)" }}>Lima daerah di bawah satu panji — {myCountry.name} telah menyatukan bagian peta yang memenangkan permainan.</p>}
            {amPresident && myCitizens.length > 0 && chosenMinister && (
              <div className="flex flex-wrap items-end gap-2 mt-3">
                <label className="flex flex-col gap-1 text-sm">Kursi
                  <select aria-label="Kursi menteri" className="field" value={minister.seat} onChange={(e) => { setMinister({ ...minister, seat: e.target.value as typeof minister.seat }); setConfirmMinister(false); }}>
                    <option value="economy">Ekonomi</option>
                    <option value="foreign">Luar Negeri</option>
                    <option value="interior">Dalam Negeri</option>
                    <option value="defense">Pertahanan</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-sm">Warga
                  <select aria-label="Warga untuk kursi menteri" className="field" value={chosenMinister.id} onChange={(e) => { setMinister({ ...minister, citizenId: Number(e.target.value) }); setConfirmMinister(false); }}>
                    {myCitizens.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </label>
                {!confirmMinister ? (
                  <>
                  <button type="button" className="btn btn-sm" aria-expanded={false} onClick={() => setConfirmMinister(true)}>Angkat menteri</button>
                  <button type="button" className="btn btn-sm btn-ghost" aria-label="Berhentikan menteri kursi terpilih" onClick={() => act(() => api.appointMinister({ token, seat: minister.seat, citizenId: 0 }))}>Berhentikan menteri kursi ini</button>
                  </>
                ) : (
                  <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi pengangkatan menteri">
                    <span className="text-sm font-semibold">
                      Angkat {chosenMinister.name} sebagai Menteri {minister.seat === "defense" ? "Pertahanan — ia bisa mendeklarasikan perang atas nama negara" : minister.seat === "economy" ? "Ekonomi — ia menetapkan kebijakan anggaran negara" : minister.seat === "foreign" ? "Luar Negeri — ia bisa mendukung pemberontakan asing diam-diam" : "Dalam Negeri — ia menetapkan hari libur nasional"}, menggantikan pemegang kursi saat ini?
                    </span>
                    <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmMinister(false); act(() => api.appointMinister({ token, seat: minister.seat, citizenId: chosenMinister.id })); }}>
                      Ya, angkat {chosenMinister.name}
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmMinister(false)}>Batal</button>
                  </span>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <span className="text-sm">Kebijakan: <strong>{myCountry.policy || "—"}</strong>{myCountry.policy && myCountry.policyUntil > world.serverNow ? ` (berakhir dalam ${timeLeft(myCountry.policyUntil, world.serverNow)})` : ""}{myCountry.mobilisationUntil > world.serverNow ? ` · mobilisasi aktif (+10% damage perang, berakhir dalam ${timeLeft(myCountry.mobilisationUntil, world.serverNow)})` : ""}{myCountry.holidayUntil > world.serverNow ? ` · hari libur (berakhir dalam ${timeLeft(myCountry.holidayUntil, world.serverNow)})` : ""}</span>
              {(amPresident || myCountry.ministerIds.economy === me.id) && (<>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.setCountryPolicy({ token, policy: "pasokan" }))}>Pasokan · 50g kas</button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.setCountryPolicy({ token, policy: "latihan" }))}>Latihan · 50g kas</button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.setCountryPolicy({ token, policy: "dana-perang" }))}>Dana Perang · 50g kas</button>
              </>)}
              {(amPresident || myCountry.ministerIds.defense === me.id) && <button type="button" className="btn btn-sm btn-ghost" disabled={myCountry.mobilisationUntil > world.serverNow} onClick={() => act(() => api.mobiliseCountry({ token }))}>Mobilisasi 24 jam · 100g kas</button>}
              {(amPresident || myCountry.ministerIds.interior === me.id) && <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.declareHoliday({ token }))}>{myCountry.holidayUntil > world.serverNow ? "Lanjutkan hari libur (tanpa debit)" : "Hari libur · 50g kas"}</button>}
            </div>
            {amPresident && <p className="text-sm text-[var(--dim)] mt-2">Sebagai presiden, kamu (atau menteri pertahananmu) mendeklarasikan perang dari tab Perang; daerah-daerahmu tercantum di panel peta.</p>}
          </div>
        ) : (
          <div>
            <p className="text-sm">Kamu {region?.countryId ? `berdiri di daerah milik ${region.countryName}` : `berdiri di ${region?.name} yang independen`}. {region?.countryId ? "Ambil kewarganegaraan di sini, atau terbang ke daerah putih dan dirikan negaramu sendiri." : "Daerah ini putih di peta — belum diklaim."}</p>
            {region?.countryId ? (
              confirmCitizen ? (
                <span className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi ambil kewarganegaraan">
                  <span className="text-sm font-semibold">Ambil kewarganegaraan {region.countryName}? Kewarganegaraanmu berpindah ke negara ini.</span>
                  <button type="button" className="btn btn-gold" onClick={() => { setConfirmCitizen(false); act(() => api.takeCitizenship({ token })); }}>Ya, ambil kewarganegaraan</button>
                  <button type="button" className="btn btn-ghost" onClick={() => setConfirmCitizen(false)}>Batal</button>
                </span>
              ) : (
                <>
                  <button type="button" className="btn mt-2" disabled={!!me.travel} aria-expanded={false} onClick={() => setConfirmCitizen(true)}>Ambil kewarganegaraan {region.countryName}</button>
                  {me.travel && <p className="mt-1 text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Ambil kewarganegaraan")}</p>}
                </>
              )
            ) : (
              <>
              <div className="flex flex-wrap items-end gap-2 mt-2">
                <label className="flex flex-col gap-1 text-sm">Nama negara
                  <input {...FIELDS.foundCountry.name} aria-label="Nama negara" className="field" value={countryName} onChange={(e) => setCountryName(e.target.value)} placeholder="Beri nama negaramu" />
                </label>
                <button type="button" className="btn btn-gold" disabled={me.level < 10 || me.gold < 100 || countryName.trim().length < 3 || !!me.travel}
                  onClick={() => act(() => api.foundCountry({ token, name: countryName.trim(), color: "#c9a227" }))}>
                  Dirikan negara di sini · Lv 10, 100 gold
                </button>
              </div>
              {(me.level < 10 || me.gold < 100 || countryName.trim().length < 3 || !!me.travel) && (
                <p className="mt-2 text-xs font-semibold" style={{ color: "var(--danger)" }}>
                  {me.travel ? travelBlockReason(world, "Dirikan negara") : <>Dirikan negara nonaktif: {[
                    me.level < 10 ? `butuh Level 10 (kamu Level ${me.level})` : null,
                    me.gold < 100 ? `butuh ${fmt(100 - me.gold)} gold lagi (kamu punya ${fmt(me.gold)} gold)` : null,
                    countryName.trim().length < 3 ? `nama negara minimal 3 karakter (sekarang ${countryName.trim().length})` : null,
                  ].filter(Boolean).join(" · ")}.</>}
                </p>
              )}
              </>
            )}
          </div>
        )}
        <h3 className="font-semibold text-sm mt-4 mb-1">Semua negara</h3>
        {world.countries.map((c) => (
          <Row key={c.id}>
            <span><strong style={{ color: c.color }}>{c.name}</strong> · {c.regions.length} daerah · presiden {c.presidentName}</span>
          </Row>
        ))}
        {world.countries.length === 0 && (
          <div className="text-sm text-[var(--dim)]">
            <p>Peta masih putih semua — belum ada negara yang didirikan, jadi belum ada presiden, menteri, pemilu, atau perang di dunia ini.</p>
            <p className="font-semibold mt-2" style={{ color: "var(--text)" }}>Langkah berikutnya — jadilah pendiri pertama:</p>
            <ul className="list-disc pl-5 mt-1 grid gap-0.5">
              <li>Capai Level 10 (kamu Level {me.level}) dan siapkan 100 gold (kamu punya {fmt(me.gold)} gold).</li>
              <li>Berdiri di daerah putih (independen) — kamu sekarang di {region?.name ?? "—"}{region?.countryId ? ", yang sudah milik negara lain; terbang ke daerah putih dulu" : ""}.</li>
              <li>Isi nama negaramu sendiri di formulir di atas dan ketuk Dirikan negara — daerah itu berubah emas untuk semua pemain.</li>
              <li>Mendirikan membuka: kursi presiden, empat kursi menteri, pemilu 14 hari, deklarasi perang 24 jam, dan jalur menyatukan 5 daerah.</li>
            </ul>
          </div>
        )}
      </Section>

      <Section icon="ballot" title={`Pemilu — siklus ${el.cycle}`} flavour="Setiap 14 hari: ballot parlemen 24 jam, lalu ballot presiden 24 jam. Warga Level 5+ yang berhak memilih. 20 kursi dibagi metode sisa terbesar (largest remainder); seri sisa dimenangkan suara terbanyak, lalu partai ber-id terkecil. Jujur: kursi parlemen saat ini papan skor politik — kebijakan anggaran ditetapkan presiden/Menteri Ekonomi, bukan divote parlemen.">
        {(() => {
          const settled = world.events.find((e) => e.kind === "election" && e.meta && (e.meta.settlement === "president" || e.meta.settlement === "parliament"));
          if (!settled && world.seats.length === 0) {
            return (
              <div role="status" className="mb-3 rounded-lg px-4 py-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                <p className="font-bold">Hasil penyelesaian pemilu</p>
                <p className="text-sm text-[var(--dim)] mt-1">Belum ada ballot yang ditutup dan diselesaikan di dunia ini — belum ada kursi yang dibagikan dan belum ada presiden yang terpilih lewat pemilu. Begitu ballot pertama selesai, pemenang, suara, partisipasi, dan kursi tampil besar di sini dari catatan server.</p>
              </div>
            );
          }
          const meta = (settled?.meta ?? {}) as Record<string, unknown>;
          const seatRows = Array.isArray(meta.seats) ? (meta.seats as { partyId: number; votes: number; seats: number }[]) : [];
          return (
            <div role="status" className="mb-3 rounded-lg px-4 py-3" style={{ background: "var(--surface-2)", border: "2px solid var(--gold)" }}>
              <p className="text-xs font-extrabold" style={{ color: "var(--gold-text)" }}>HASIL PENYELESAIAN PEMILU TERBARU{typeof meta.cycle === "number" ? ` — SIKLUS ${meta.cycle}` : ""}</p>
              {settled && <p className="text-base font-bold mt-1">{settled.text}</p>}
              {settled && (
                <p className="text-sm text-[var(--dim)] mt-0.5">
                  {typeof meta.totalVotes === "number" && typeof meta.eligibleVoters === "number"
                    ? <>Partisipasi: {fmt(meta.totalVotes)} dari {fmt(meta.eligibleVoters)} warga berhak (Level 5+){meta.eligibleVoters > 0 ? ` — ${Math.round((meta.totalVotes / meta.eligibleVoters) * 100)}%` : ""}. </>
                    : null}
                  Dicatat server pada {new Date(settled.at).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}.
                </p>
              )}
              {seatRows.length > 0 && (
                <p className="text-sm mt-1">
                  Kursi dari ballot itu: {seatRows.map((r) => `${world.parties.find((pt) => pt.id === r.partyId)?.name ?? "Partai"} — ${r.seats} kursi (${fmt(r.votes)} suara)`).join(" · ")}.
                </p>
              )}
              {!settled && world.seats.length > 0 && (
                <p className="text-sm mt-1">
                  Kursi parlemen saat ini: {world.seats.map((s2) => `${s2.partyName ?? "Partai"} — ${s2.seats} kursi di ${world.countries.find((c) => c.id === s2.countryId)?.name ?? "negaranya"}`).join(" · ")}.
                </p>
              )}
            </div>
          );
        })()}
        {el.ballot === "closed" ? (
          <p className="text-sm">Tidak ada ballot terbuka. Pemilu berikutnya dibuka dalam {el.nextBallotAt ? timeLeft(el.nextBallotAt, world.serverNow) : "sebentar lagi — server sedang membuka siklus berikutnya"}.</p>
        ) : (
          <>
            <p className="text-sm mb-2">Ballot <strong>{el.ballot === "parliament" ? "parlemen" : "presiden"}</strong> terbuka — ditutup dalam {timeLeft(el.ballotEndsAt, world.serverNow)}. Pilihanmu bisa diganti sampai ballot ditutup.</p>
            <p className="text-sm text-[var(--dim)] mb-2">Aturan hitung server: 20 kursi parlemen dibagi proporsional sisa-terbesar (selalu berjumlah tepat 20; seri sisa → suara terbanyak → id partai terkecil). Seri suara presiden → kandidat id warga terkecil menang. Presiden baru mengosongkan kursi menteri lama.</p>
            {myCountry && (
              <p className="text-sm mb-2">Partisipasi {myCountry.name}: <strong className="tabular-nums">{fmt(el.votesCast)} dari {fmt(el.eligibleVoters)}</strong> warga berhak (Level 5+) sudah memilih{el.eligibleVoters > 0 ? ` — ${Math.round((el.votesCast / el.eligibleVoters) * 100)}%` : ""}.</p>
            )}
            {myCountry && el.myChoiceId !== null && (
              <p className="text-sm mb-2 rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--gold)" }}>
                Pilihanmu saat ini: <strong>{el.ballot === "parliament"
                  ? (world.parties.find((p) => p.id === el.myChoiceId)?.name ?? "—")
                  : (world.players.find((p) => p.id === el.myChoiceId)?.name ?? "—")}</strong> — pilih opsi lain untuk menggantinya sebelum ballot ditutup.
              </p>
            )}
            {!myCountry && <p className="text-sm text-[var(--dim)]">Kamu belum punya kewarganegaraan — ambil kewarganegaraan untuk bisa memilih.</p>}
            {myCountry && el.ballot === "parliament" && parliamentOptions.length === 0 && (
              <p className="text-sm font-semibold rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                Belum ada partai yang mencalonkan diri — dirikan partai untuk ikut pemilu. Ballot parlemen ini terbuka, tetapi belum ada satu pun partai di {myCountry.name} yang bisa dipilih; partai pertama yang didirikan (Level 10 + 50 gold, formulir Partai di atas) langsung masuk ballot ini.
              </p>
            )}
            {myCountry && el.ballot === "president" && presidentOptions.length === 0 && (
              <p className="text-sm font-semibold rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                Belum ada kandidat presiden — kandidat adalah ketua partai dan presiden petahana di {myCountry.name}. Dirikan partai dan pimpin partaimu untuk mencalonkan diri pada ballot presiden berikutnya.
              </p>
            )}
            {myCountry && el.myChoiceId === null && me.level >= 5 && ((el.ballot === "parliament" && parliamentOptions.length > 0) || (el.ballot === "president" && presidentOptions.length > 0)) && (
              <p className="text-sm mb-2 text-[var(--dim)]">Kamu belum memilih di ballot ini.</p>
            )}
            {myCountry && me.level < 5 && ((el.ballot === "parliament" && parliamentOptions.length > 0) || (el.ballot === "president" && presidentOptions.length > 0)) && (
              <p className="text-sm mb-2 font-semibold" style={{ color: "var(--danger)" }}>Tombol Pilih nonaktif: memilih butuh Level 5 — kamu Level {me.level}. Naik level lewat gym, kerja kota/ADMIN, dan Misi Harian.</p>
            )}
            {myCountry && el.ballot === "parliament" && parliamentOptions.map((p) => (
              <Row key={p.id}>
                <span className="min-w-0 break-words"><strong>{p.name}</strong> [{p.abbr}] <span className="text-sm text-[var(--dim)] tabular-nums">· {fmt(el.tallies.find((t) => t.choiceId === p.id)?.votes ?? 0)} suara</span>{el.myChoiceId === p.id && <span className="ml-2 text-xs font-bold" style={{ color: "var(--gold-text)" }}>PILIHANMU</span>}</span>
                <span className="flex-1" />
                {el.myChoiceId === p.id ? (
                  <button type="button" className="btn btn-sm" disabled aria-label={`${p.name} adalah pilihanmu saat ini`}>Dipilih</button>
                ) : confirmVote === p.id && el.myChoiceId !== null ? (
                  <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi ganti pilihan ke ${p.name}`}>
                    <span className="text-sm font-semibold">Ganti pilihanmu ke {p.name}?</span>
                    <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmVote(null); act(() => api.vote({ token, choiceId: p.id })); }}>Ya, ganti ke {p.name}</button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmVote(null)}>Batal</button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-sm" disabled={me.level < 5} aria-expanded={el.myChoiceId !== null ? false : undefined}
                    onClick={() => { if (el.myChoiceId !== null) setConfirmVote(p.id); else act(() => api.vote({ token, choiceId: p.id })); }}>Pilih</button>
                )}
              </Row>
            ))}
            {myCountry && el.ballot === "president" && presidentOptions.length > 0 && (
              <div>
                {presidentOptions.map((cand) => (
                  <Row key={cand.id}>
                    <span className="min-w-0 break-words"><strong>{cand.name}</strong> <span className="text-sm text-[var(--dim)] tabular-nums">· {fmt(el.tallies.find((t) => t.choiceId === cand.id)?.votes ?? 0)} suara</span>{el.myChoiceId === cand.id && <span className="ml-2 text-xs font-bold" style={{ color: "var(--gold-text)" }}>PILIHANMU</span>}</span>
                    <span className="flex-1" />
                    {el.myChoiceId === cand.id ? (
                      <button type="button" className="btn btn-sm" disabled aria-label={`${cand.name} adalah pilihanmu saat ini`}>Dipilih</button>
                    ) : confirmVote === cand.id && el.myChoiceId !== null ? (
                      <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi ganti pilihan ke ${cand.name}`}>
                        <span className="text-sm font-semibold">Ganti pilihanmu ke {cand.name}?</span>
                        <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmVote(null); act(() => api.vote({ token, choiceId: cand.id })); }}>Ya, ganti ke {cand.name}</button>
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmVote(null)}>Batal</button>
                      </span>
                    ) : (
                      <button type="button" className="btn btn-sm" disabled={me.level < 5} aria-expanded={el.myChoiceId !== null ? false : undefined}
                        onClick={() => { if (el.myChoiceId !== null) setConfirmVote(cand.id); else act(() => api.vote({ token, choiceId: cand.id })); }}>Pilih {cand.name}</button>
                    )}
                  </Row>
                ))}
              </div>
            )}
          </>
        )}
        {world.seats.some((s) => s.countryId !== settledMetaCountryId) && (
          <div className="mt-3">
            <h3 className="font-semibold text-sm mb-1">Kursi parlemen negara lain (siklus ini)</h3>
            {world.seats.filter((s) => s.countryId !== settledMetaCountryId).map((s, i) => (
              <p key={i} className="text-sm">{s.partyName} — {s.seats} kursi di {world.countries.find((c) => c.id === s.countryId)?.name}</p>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

// Perang Partai (party war) — second section of the Perang tab, between
// Ruang perang and Deklarasi perang. Everything renders from the server
// snapshot (world.partyWars): scores, chains, rosters, eligibility reasons
// and the printed rules all come from server/src/party-war.ts.
function PartyWarSection({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const pw = world.partyWars;
  const rules = pw.rules;
  const [confirmDeclare, setConfirmDeclare] = useState<number | null>(null);
  // One short 200ms reveal when my war's score changes or a new war is
  // declared — keyed by war id + score signature, never on first sight,
  // never replayed by the 2.5s poll. Reduced-motion collapses it to a
  // fade via .anim-party-war-in in theme.css.
  const myWar = pw.myWar;
  const sig = myWar ? `${myWar.id}:${myWar.attacker.score}-${myWar.defender.score}` : "none";
  const prevSigRef = useRef<string | null>(null);
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (prevSigRef.current === null) {
      prevSigRef.current = sig;
      return;
    }
    if (prevSigRef.current !== sig) {
      prevSigRef.current = sig;
      setFresh(true);
      const t = setTimeout(() => setFresh(false), 700);
      return () => clearTimeout(t);
    }
  }, [sig]);

  const chainMeter = (label: string, chain: number, best: number) => {
    const next = rules.milestones.find((m) => m.chain > chain);
    const target = next?.chain ?? chain;
    return (
      <div className="min-w-0 flex-1" style={{ minWidth: 140 }}>
        <p className="text-xs font-bold text-[var(--dim)]">{label}</p>
        <p className="text-sm tabular-nums">
          Rantai <strong>×{chain}</strong> · terbaik ×{best}
          {next ? <span className="text-[var(--dim)]"> · milestone berikutnya rantai {next.chain} (+{next.bonus} poin)</span> : <span className="text-[var(--dim)]"> · semua milestone rantai tercapai</span>}
        </p>
        <div className="meter mt-1" role="meter" aria-label={`Rantai ${label}`} aria-valuenow={chain} aria-valuemin={0} aria-valuemax={Math.max(1, target)} aria-valuetext={`rantai ${chain} dari ${target}`}>
          <div style={{ transform: `scaleX(${Math.min(1, chain / Math.max(1, target))})`, background: "var(--gold-bright)", width: "100%" }} />
        </div>
      </div>
    );
  };

  return (
    <Section
      icon="swords"
      title="Perang Partai"
      flavour="Perang antarpartai untuk respek: ketua mendeklarasikan, roster terkunci, dan serangan antaranggota roster yang mencetak poin."
    >
      {myWar ? (
        <div className={fresh ? "anim-party-war-in" : undefined} role="status" aria-label="Perang Partai partaimu">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <p className="text-lg font-extrabold">
              {myWar.attacker.name} <span className="tabular-nums">{fmt(myWar.attacker.score)}–{fmt(myWar.defender.score)}</span> {myWar.defender.name}
            </p>
            <span className="text-sm text-[var(--dim)]">
              berakhir dalam {timeLeft(myWar.endsAt, world.serverNow)} · pot {fmt(myWar.feePot)} gold · unggul {myWar.leadToWin} poin menang seketika
            </span>
          </div>
          {(() => {
            const total = myWar.attacker.score + myWar.defender.score;
            const atkPct = total === 0 ? 50 : (myWar.attacker.score / total) * 100;
            return (
              <div
                className="mt-2 flex overflow-hidden rounded-lg"
                style={{ height: 18, border: "1px solid var(--border)" }}
                role="meter"
                aria-label={`Skor Perang Partai ${myWar.attacker.name} melawan ${myWar.defender.name}`}
                aria-valuenow={myWar.attacker.score}
                aria-valuemin={0}
                aria-valuemax={Math.max(1, total)}
                aria-valuetext={`${myWar.attacker.name} ${myWar.attacker.score} vs ${myWar.defender.name} ${myWar.defender.score}`}
              >
                <div style={{ width: `${atkPct}%`, background: "var(--danger)", transition: "width 200ms cubic-bezier(0.23, 1, 0.32, 1)" }} />
                <div style={{ flex: 1, background: "var(--gold-bright)", transition: "width 200ms cubic-bezier(0.23, 1, 0.32, 1)" }} />
              </div>
            );
          })()}
          <div className="mt-1 flex flex-wrap justify-between gap-2 text-xs font-bold">
            <span style={{ color: "var(--danger)" }}>{myWar.attacker.name} [{myWar.attacker.abbr}]{myWar.mySide === "attacker" ? " (partaimu)" : ""}</span>
            <span style={{ color: "var(--gold-text)" }}>{myWar.defender.name} [{myWar.defender.abbr}]{myWar.mySide === "defender" ? " (partaimu)" : ""}</span>
          </div>
          <div className="mt-3 flex flex-wrap gap-4">
            {chainMeter(`Rantai ${myWar.attacker.name}`, myWar.attacker.chain, myWar.attacker.bestChain)}
            {chainMeter(`Rantai ${myWar.defender.name}`, myWar.defender.chain, myWar.defender.bestChain)}
          </div>
          <p className="mt-3 text-sm">
            Cetak poin dari tab Warga → Serang warga: menang dengan <strong>Rampok</strong> atau <strong>Masukkan rumah sakit</strong> atas anggota roster {myWar.enemyName}.
            Hasil <strong>Lepaskan</strong> tidak mencetak poin. Hanya anggota roster snapshot yang masih di partainya yang bisa mencetak dan dikenai poin.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {[myWar.attacker, myWar.defender].map((side) => (
              <div key={side.partyId} className="rounded-lg p-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                <p className="text-sm font-bold">Roster {side.name} [{side.abbr}]</p>
                {side.roster.map((m) => (
                  <p key={m.citizenId} className="text-sm tabular-nums">
                    {m.name} · {fmt(m.hits)} pukulan mencetak poin
                    {!m.stillInParty && <span className="text-[var(--dim)]"> · sudah keluar partai (tidak bisa mencetak poin)</span>}
                  </p>
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p className="text-sm text-[var(--dim)]">
          {pw.myParty
            ? `${pw.myParty.name} tidak sedang dalam Perang Partai. ${pw.myParty.isLeader ? "Deklarasikan ke partai rival di bawah." : "Ketua partaimu yang bisa mendeklarasikannya ke partai rival di bawah."}`
            : "Kamu belum punya partai — Perang Partai adalah perang antarpartai. Dirikan atau gabung partai dulu (tab Politik), lalu ketua bisa mendeklarasikan perang ke partai rival."}
        </p>
      )}

      <h3 className="mt-4 mb-1 text-sm font-bold">Deklarasikan Perang Partai</h3>
      {pw.declareReasons.length > 0 && (
        <div className="mb-2 grid gap-0.5">
          {pw.declareReasons.map((r) => (
            <p key={r} className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Deklarasi nonaktif: {r}</p>
          ))}
        </div>
      )}
      {pw.rivals.length === 0 ? (
        <p className="text-sm text-[var(--dim)]">Belum ada partai rival — {world.parties.length === 0 ? "belum ada partai sama sekali di dunia ini" : "partaimu satu-satunya partai"}. Perang Partai butuh dua partai yang masing-masing minimal {rules.minMembers} anggota.</p>
      ) : (
        <div className="grid gap-2">
          {pw.rivals.map((r) => (
            <div key={r.id} className="rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1" style={{ minWidth: 180 }}>
                  <strong className="block break-words">{r.name} [{r.abbr}]</strong>
                  <span className="text-xs text-[var(--dim)] tabular-nums">{fmt(r.members)} anggota · respek {fmt(r.respect)} · ketua {r.leaderName ?? "—"}</span>
                </span>
                {confirmDeclare === r.id ? (
                  <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi deklarasi Perang Partai ke ${r.name}`}>
                    <span className="text-sm font-semibold">
                      Deklarasikan Perang Partai ke {r.name}? Biaya {rules.feeGold} gold dari gold pribadimu masuk pot, perang berjalan {rules.durationHours} jam, dan roster kedua partai terkunci saat ini juga.
                    </span>
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => { setConfirmDeclare(null); act(() => api.declarePartyWar({ token, rivalPartyId: r.id })); }}>
                      Ya, deklarasikan — bayar {rules.feeGold} gold
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmDeclare(null)}>Batal</button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-sm btn-danger" disabled={!r.eligible} aria-expanded={false} onClick={() => setConfirmDeclare(r.id)}>
                    Perang Partai ke {r.name} · {rules.feeGold} gold
                  </button>
                )}
              </div>
              {!r.eligible && r.reasons.length > 0 && (
                <p className="mt-1 text-xs font-semibold" style={{ color: "var(--danger)" }}>{r.reasons.join(" ")}</p>
              )}
            </div>
          ))}
        </div>
      )}

      {pw.fronts.length > 0 && (
        <>
          <h3 className="mt-4 mb-1 text-sm font-bold">Front Perang Partai lain</h3>
          {pw.fronts.map((f) => (
            <p key={f.id} className="py-1 text-sm tabular-nums">
              <strong>{f.attacker.name}</strong> {fmt(f.attacker.score)}–{fmt(f.defender.score)} <strong>{f.defender.name}</strong>
              <span className="text-[var(--dim)]"> · rantai ×{f.attacker.chain} vs ×{f.defender.chain} · berakhir dalam {timeLeft(f.endsAt, world.serverNow)} · pot {fmt(f.feePot)} gold</span>
            </p>
          ))}
        </>
      )}

      {pw.recent.length > 0 && (
        <>
          <h3 className="mt-4 mb-1 text-sm font-bold">Hasil Perang Partai terakhir</h3>
          {pw.recent.map((r) => (
            <p key={r.id} className="py-1 text-sm tabular-nums">
              {r.status === "draw" ? (
                <><strong>{r.attackerName}</strong> vs <strong>{r.defenderName}</strong> seri {fmt(r.attackerScore)}–{fmt(r.defenderScore)}</>
              ) : (
                <><strong>{r.status === "attacker" ? r.attackerName : r.defenderName}</strong> mengalahkan {r.status === "attacker" ? r.defenderName : r.attackerName} {fmt(r.attackerScore)}–{fmt(r.defenderScore)}</>
              )}
              <span className="text-[var(--dim)]">
                {" "}· respek {r.attackerName} +{fmt(r.respectAttacker)}, {r.defenderName} +{fmt(r.respectDefender)}
                {r.status === "draw"
                  ? ` · pot ${fmt(r.feePot)} gold dikembalikan ke ketua pendiri deklarasi`
                  : ` · pot ${fmt(r.feePot)} gold dibagi ${fmt(r.potPerMember)} gold/orang roster pemenang${r.potRemainder > 0 ? ` (sisa ${fmt(r.potRemainder)} gold hangus)` : ""}`}
                {" "}· rantai terbaik ×{r.attackerBestChain} vs ×{r.defenderBestChain}
              </span>
            </p>
          ))}
        </>
      )}

      <div className="mt-4 rounded-lg p-3 text-sm" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }} aria-label="Aturan Perang Partai">
        <p className="font-bold">Aturan Perang Partai</p>
        <ul className="mt-1 grid list-disc gap-0.5 pl-5">
          <li>Hanya ketua partai yang mendeklarasikan. Kedua partai minimal {rules.minMembers} anggota, tidak ada yang sedang berperang partai, dan pasangan yang sama masa tenang {rules.cooldownHours} jam setelah perang terakhir mereka selesai.</li>
          <li>Biaya deklarasi {rules.feeGold} gold dari gold pribadi ketua pendiri deklarasi masuk pot — tidak ada kas partai. Perang berjalan {rules.durationHours} jam; roster kedua partai terkunci (snapshot) saat deklarasi.</li>
          <li>Anggota yang gabung setelah deklarasi tidak masuk roster: tidak bisa mencetak poin dan tidak bisa dikenai poin. Anggota roster yang keluar partai tidak bisa lagi mencetak poin. Ketua tidak bisa keluar partai selama perang aktif.</li>
          <li>Poin dicetak lewat Serang warga (tab Warga): menang dengan Rampok atau Masukkan rumah sakit atas anggota roster lawan = 1 poin. Hasil Lepaskan tidak mencetak poin (bisa di-farm dan tidak ada kunci rumah sakit).</li>
          <li>Rantai: pukulan mencetak poin berikutnya dari partaimu dalam {rules.chainWindowMinutes} menit menaikkan rantai; lewat dari itu rantai mulai lagi dari 1. Rantai lawan berjalan sendiri dan tidak memutus rantai partaimu. Milestone rantai (sekali per rentetan rantai): {rules.milestones.map((m) => `rantai ${m.chain} = +${m.bonus} poin bonus`).join(", ")}.</li>
          <li>Balas dendam: menyerang anggota lawan yang baru mencetak poin melawan partaimu dalam {rules.retaliationWindowMinutes} menit terakhir memberi +1 poin bonus.</li>
          <li>Unggul {rules.leadToWin} poin menang seketika. Jika tidak, skor tertinggi saat {rules.durationHours} jam habis yang menang; seri berarti seri — berbeda dari perang negara 24 jam, yang serinya dimenangkan pihak bertahan.</li>
          <li>Hadiah sekali per perang: partai pemenang respek = min(50, 5 + 5×selisih skor) — menang 1–0 hanya +10; partai kalah min(5, skornya). Seri berskor: masing-masing min(5, skornya); 0–0 = 0. Respek Perang Partai dibatasi total 50 per partai per hari UTC (termasuk respek peti perang); hari batasnya adalah hari UTC saat perang berakhir (atau hari penyelesaian bila menang cepat), bukan hari kamu membuka halaman — menunda membuka halaman tidak memindahkan respek ke jatah hari baru.</li>
          <li>Pot {rules.feeGold} gold dibagi rata ke anggota roster snapshot partai pemenang (sisa pembagian bulat dibagikan +1 gold ke anggota pertama, tidak hangus). Seri: pot dikembalikan utuh ke ketua pendiri deklarasi.</li>
        </ul>
      </div>
    </Section>
  );
}

export function WarPanel({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const me = world.me;
  const [stake, setStake] = useState<Record<number, string>>({});
  const [blocks, setBlocks] = useState<Record<number, string>>({});
  const [confirmStrike, setConfirmStrike] = useState<{ warId: number; side: "attacker" | "defender" } | null>(null);
  const [confirmDeclare, setConfirmDeclare] = useState<string | null>(null);
  const [confirmStake, setConfirmStake] = useState<{ warId: number; side: "attacker" | "defender" } | null>(null);
  const [confirmRebel, setConfirmRebel] = useState<string | null>(null);
  const myCountry = world.countries.find((c) => c.id === me.countryId);
  const canDeclare = myCountry && (myCountry.presidentId === me.id || myCountry.ministerIds.defense === me.id);
  const activeWars = world.wars.filter((w) => w.status === "active");
  // Mirrors the server's strikeWar cost model (server/src/actions.ts):
  // 10 Energi per block, and each block burns this many Senjata at my level.
  const burnPerBlock = 1 + Math.floor(15 * Math.pow(me.level / 120, 0.9));
  const senjataHeld = world.inventory["senjata"] ?? 0;
  const droneHeld = world.inventory["drone"] ?? 0;
  const kapalHeld = world.inventory["kapal"] ?? 0;
  const munitionUnits = senjataHeld + 5 * (droneHeld + kapalHeld);
  const maxBlocks = Math.max(0, Math.min(30, Math.floor(me.energy / 10), Math.floor(munitionUnits / Math.max(1, burnPerBlock))));
  return (
    <div className="grid gap-4">
      <Section icon="swords" title="Ruang perang" flavour="Front 24 jam. Total kerusakan yang menentukan daerahnya; seri berarti pihak bertahan menang. Berdiri di daerahnya dan serang — XP perang adalah levelling tercepat di permainan ini.">
        {(() => {
          const settled = world.wars.filter((w) => w.status !== "active");
          const latest = settled[0];
          if (!latest) {
            return (
              <div role="status" className="mb-3 rounded-lg px-4 py-3" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                <p className="font-bold">Hasil penyelesaian perang</p>
                <p className="text-sm text-[var(--dim)] mt-1">Belum ada perang atau pemberontakan yang selesai di dunia ini — belum ada front 24 jam yang mencapai batas waktunya. Begitu front pertama berakhir, pemenang, total kerusakan, tanggal penyelesaian, dan nasib daerahnya tampil besar di sini.</p>
              </div>
            );
          }
          const winner = latest.status === "attacker" ? latest.attackerName : latest.defenderName;
          const consequence = latest.kind === "rebellion"
            ? latest.status === "attacker"
              ? `${latest.regionName} merdeka — daerah itu lepas dari negaranya dan berpelindung selama 7 hari.`
              : `Pemberontakan gagal — ${latest.regionName} tetap milik negaranya dan tidak bisa memberontak lagi selama 7 hari.`
            : latest.status === "attacker"
              ? `${latest.regionName} berpindah tangan ke ${latest.attackerName}.`
              : `${latest.regionName} berhasil dipertahankan oleh ${latest.defenderName}.`;
          return (
            <div role="status" className="mb-3 rounded-lg px-4 py-3" style={{ background: "var(--surface-2)", border: "2px solid var(--gold)" }}>
              <p className="text-xs font-extrabold" style={{ color: "var(--gold-text)" }}>HASIL PENYELESAIAN {latest.kind === "rebellion" ? "PEMBERONTAKAN" : "PERANG"} TERBARU</p>
              <p className="text-lg font-extrabold mt-1">{winner} memenangkan {latest.regionName}</p>
              <p className="text-sm mt-1">
                {latest.attackerName} <strong className="tabular-nums">{fmt(latest.attackerDamage)}</strong> kerusakan vs {latest.defenderName} <strong className="tabular-nums">{fmt(latest.defenderDamage)}</strong> kerusakan ·
                selesai {new Date(latest.endsAt).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}.
              </p>
              <p className="text-sm font-semibold mt-1">{consequence}</p>
            </div>
          );
        })()}
        {activeWars.length === 0 && <p className="text-sm text-[var(--dim)]">Tidak ada front aktif — {world.countries.length === 0 ? "belum ada negara, jadi belum ada yang bisa mendeklarasikannya. Dirikan negara dulu (tab Politik, Level 10 + 100 gold), jadilah presidennya, dan deklarasikan dari panel di bawah." : "belum ada presiden yang mendeklarasikannya. Presiden dan menteri pertahanan mendeklarasikan dari panel di bawah; warga mana pun juga bisa menyokong pemberontakan di peta (5 pendukung × 50 gold ditahan, hangus saat menyala) untuk membuka front."}</p>}
        {activeWars.map((w) => {
          const here = me.regionId === w.regionId;
          const total = Math.max(1, w.attackerDamage + w.defenderDamage);
          const chosenRaw = blocks[w.id] ?? "5";
          const chosen = Math.min(30, Math.max(1, Number(chosenRaw) || 1));
          const stakeRaw = stake[w.id] ?? "5";
          const stakeAmt = Number(stakeRaw);
          const stakeShort = stakeAmt > me.knc;
          return (
            <div key={w.id} className="border-b border-[var(--border)] py-3 last:border-0">
              <p><strong>{w.regionName}</strong> — {w.attackerName} vs {w.defenderName} · {w.kind === "rebellion" ? "pemberontakan" : "perang"} · berakhir dalam {timeLeft(w.endsAt, world.serverNow)}</p>
              <p className="text-xs text-[var(--dim)] mt-0.5">Cuaca di {w.regionName}: <strong style={{ color: "var(--text)" }}>{w.weather.label}</strong> — damage perang {pctText(w.weather.warPct)} hari ini untuk kedua pihak.</p>
              <div className="meter mt-2" role="meter" aria-label={`Keseimbangan kerusakan perang ${w.regionName}`} aria-valuenow={w.attackerDamage} aria-valuemin={0} aria-valuemax={total} aria-valuetext={`${w.attackerName} ${fmt(w.attackerDamage)} vs ${w.defenderName} ${fmt(w.defenderDamage)} kerusakan`}>
                <div style={{ width: `${(w.attackerDamage / total) * 100}%`, background: "var(--danger)", height: "100%" }} />
              </div>
              <p className="text-sm tabular-nums mt-1">{fmt(w.attackerDamage)} vs {fmt(w.defenderDamage)} kerusakan</p>
              <div className="flex flex-wrap items-center gap-2 mt-2">
                <label className="flex items-center gap-1 text-sm">Blok serangan
                  <input {...FIELDS.strikeWar.blocks} aria-label={`Blok serangan untuk front ${w.regionName}`} className="field" style={{ width: 76 }} value={chosenRaw} onChange={(e) => { setBlocks({ ...blocks, [w.id]: e.target.value }); setConfirmStrike(null); }} />
                </label>
                <span className="text-sm text-[var(--dim)]">Biaya {chosen * 10} Energi · bakar {chosen * burnPerBlock} unit amunisi (Senjata dulu, lalu Drone/Kapal yang masing-masing bernilai 5 unit dan hangus utuh bila sisa kebutuhan membulatkan ke atas; kamu punya {fmt(senjataHeld)} Senjata, {fmt(droneHeld)} Drone, {fmt(kapalHeld)} Kapal, {fmt(me.energy)} Energi)</span>
                {(() => {
                  const perWeapon = 5 + 300 * Math.pow(me.strength / 300, 0.9);
                  const atkCountry = world.countries.find((c) => c.id === w.attackerCountryId);
                  const defCountry = world.countries.find((c) => c.regions.includes(w.regionId));
                  const sideMult = (c: typeof atkCountry) => (c && c.policy === "dana-perang" && c.policyUntil > world.serverNow ? 1.1 : 1) * (c && c.mobilisationUntil > world.serverNow ? 1.1 : 1);
                  const atkMult = sideMult(atkCountry);
                  const defMult = sideMult(defCountry);
                  const base = chosen * burnPerBlock * perWeapon * (1 + world.education.bonuses.warPct / 100) * (1 + w.weather.warPct / 100);
                  return (
                    <span className="text-sm w-full">
                      Proyeksi kerusakan {chosen} blok: penyerang <strong className="tabular-nums">≈{fmt(Math.round(base * atkMult * 0.9))}–{fmt(Math.round(base * atkMult * 1.1))}</strong> · bertahan <strong className="tabular-nums">≈{fmt(Math.round(base * defMult * 0.9))}–{fmt(Math.round(base * defMult * 1.1))}</strong>
                      <span className="text-[var(--dim)]"> (kekuatan {fmt(me.strength)}{world.education.bonuses.warPct > 0 ? ` · Jalur Strategi Militer +${world.education.bonuses.warPct}%` : ""} · cuaca {pctText(w.weather.warPct)}{atkMult > 1 ? ` · penyerang Dana Perang/Mobilisasi ×${atkMult.toFixed(2)}` : ""}{defMult > 1 ? ` · bertahan Dana Perang/Mobilisasi ×${defMult.toFixed(2)}` : ""} · acak ±10% · 5% peluang kritis ×1,5)</span>
                    </span>
                  );
                })()}
                <span className="flex flex-wrap gap-2 w-full" role="group" aria-label={`Pilih pihak untuk front ${w.regionName}`}>
                  <span className="flex flex-col gap-1">
                    <span className="text-xs font-bold" style={{ color: "var(--danger)" }}>PIHAK PENYERANG</span>
                    {confirmStrike?.warId === w.id && confirmStrike.side === "attacker" ? (
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold">Bertarung untuk penyerang {w.attackerName} di {w.regionName} — {chosen} blok, {chosen * 10} Energi, bakar {chosen * burnPerBlock} Senjata?</span>
                        <button type="button" className="btn btn-sm btn-danger" onClick={() => { setConfirmStrike(null); act(() => api.strikeWar({ token, warId: w.id, side: "attacker", blocks: chosen })); }}>Ya, untuk {w.attackerName}</button>
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmStrike(null)}>Batal</button>
                      </span>
                    ) : (
                      <button type="button" className="btn btn-sm btn-danger" disabled={!here || chosen > maxBlocks || !!me.travel} aria-expanded={false} onClick={() => setConfirmStrike({ warId: w.id, side: "attacker" })}>
                        Serang untuk {w.attackerName} (penyerang)
                      </button>
                    )}
                  </span>
                  <span className="flex flex-col gap-1">
                    <span className="text-xs font-bold">PIHAK BERTAHAN</span>
                    {confirmStrike?.warId === w.id && confirmStrike.side === "defender" ? (
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold">Bertarung untuk pihak bertahan {w.defenderName} di {w.regionName} — {chosen} blok, {chosen * 10} Energi, bakar {chosen * burnPerBlock} Senjata?</span>
                        <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmStrike(null); act(() => api.strikeWar({ token, warId: w.id, side: "defender", blocks: chosen })); }}>Ya, untuk {w.defenderName}</button>
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmStrike(null)}>Batal</button>
                      </span>
                    ) : (
                      <button type="button" className="btn btn-sm" disabled={!here || chosen > maxBlocks || !!me.travel} aria-expanded={false} onClick={() => setConfirmStrike({ warId: w.id, side: "defender" })}>
                        Serang untuk {w.defenderName} (bertahan)
                      </button>
                    )}
                  </span>
                </span>
                {me.travel
                  ? <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Menyerang front perang")}</span>
                  : !here && <span className="text-sm text-[var(--dim)]">Terbang ke {w.regionName} untuk menyerang front ini.</span>}
                {here && chosen > maxBlocks && <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Serangan nonaktif: dengan Energi dan Senjata yang kamu punya, maksimal {maxBlocks} blok. Kecilkan bloknya, isi Energi, atau beli Senjata dari pemilik Pabrik.</span>}
                {me.partyId && world.parties.find((p) => p.id === me.partyId)?.leaderId !== me.id && (
                  <span className="text-sm text-[var(--dim)]">Peti perang: hanya ketua partai yang memasang (KNC pribadi ketua, atas nama partai; satu partai satu pihak per perang). Pemasangan ditutup 1 jam sebelum perang berakhir.</span>
                )}
                {me.partyId && world.parties.find((p) => p.id === me.partyId)?.leaderId === me.id && (
                  <>
                    <label className="flex items-center gap-1 text-sm">Pasang KNC ketua
                      <input {...FIELDS.stakeWarChest.amountKnc} aria-label={`Taruhan KNC pada perang ${w.id}`} className="field" style={{ width: 76 }} value={stakeRaw} onChange={(e) => { setStake({ ...stake, [w.id]: e.target.value }); setConfirmStake(null); }} />
                    </label>
                    <span className="text-sm w-full">
                      Peti perang saat ini: penyerang <strong className="tabular-nums">{fmt(w.stakeAttackerKnc)} KNC</strong> vs bertahan <strong className="tabular-nums">{fmt(w.stakeDefenderKnc)} KNC</strong>
                      {w.myStakeKnc > 0 ? <> · taruhanmu tercatat {fmt(w.myStakeKnc)} KNC</> : null}.
                      <span className="text-[var(--dim)]"> Pemenang membagi peti pihak kalah pro-rata taruhan (sisa debu milli dibagikan per warga, seri pecahan ke warga/partai ber-id terkecil — mis. tiga partai menang 1/1/1 KNC atas peti kalah 10 KNC menerima bagian 3,334/3,333/3,333 KNC); yang kalah hangus, dan seri kerusakan dimenangkan pihak bertahan. Respek partai pemenang maks +10 total per perang, dibagi pro-rata taruhan partai, hanya bila peti kalah minimal 10 KNC dan kedua pihak sama-sama mencapai 100 kerusakan. Respek peti perang juga dibatasi 10 per partai per hari dan total respek partai (peti perang + Perang Partai) maks 50 per partai per hari UTC; kelebihan di atas batas harian tidak dibayar. Satu partai satu pihak (pergantian ketua tidak membuka lindung nilai). Pemasangan ditutup {timeLeft(w.endsAt - 3600_000, world.serverNow)} lagi (1 jam sebelum perang berakhir).{" "}
                      {stakeAmt >= 1 && w.stakeDefenderKnc > 0 ? `Pasang ${fmt(stakeAmt)} KNC untuk penyerang: bila penyerang menang sekarang, bagianmu ≈${fmt(Math.floor((w.stakeDefenderKnc * stakeAmt) / (w.stakeAttackerKnc + stakeAmt)))} KNC di atas taruhan kembali. ` : ""}
                      {stakeAmt >= 1 && w.stakeAttackerKnc > 0 ? `Pasang ${fmt(stakeAmt)} KNC untuk bertahan: bila bertahan menang sekarang, bagianmu ≈${fmt(Math.floor((w.stakeAttackerKnc * stakeAmt) / (w.stakeDefenderKnc + stakeAmt)))} KNC di atas taruhan kembali.` : ""}
                      {w.stakeAttackerKnc === 0 && w.stakeDefenderKnc === 0 ? " Belum ada taruhan — peti pihak lawan masih kosong, jadi belum ada bagian kemenangan untuk dibagi." : ""}
                      </span>
                    </span>
                    {(["attacker", "defender"] as const).map((side) => {
                      const sideName = side === "attacker" ? w.attackerName : w.defenderName;
                      return confirmStake?.warId === w.id && confirmStake.side === side ? (
                        <span key={side} className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi pasang KNC untuk ${sideName}`}>
                          <span className="text-sm font-semibold">Pasang {fmt(stakeAmt)} KNC untuk {sideName}? KNC masuk peti perang dan hangus bila pihak itu kalah.</span>
                          <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmStake(null); act(() => api.stakeWarChest({ token, warId: w.id, side, amountKnc: stakeAmt })); }}>Ya, pasang {fmt(stakeAmt)} KNC</button>
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmStake(null)}>Batal</button>
                        </span>
                      ) : (
                        <button key={side} type="button" className="btn btn-sm btn-ghost" disabled={stakeShort || !(stakeAmt >= 1)} aria-expanded={false}
                          onClick={() => setConfirmStake({ warId: w.id, side })}>
                          Pasang untuk {side === "attacker" ? "penyerang" : "bertahan"} {sideName}
                        </button>
                      );
                    })}
                    {stakeShort && <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Pasang taruhan nonaktif: KNC kurang {stakeAmt - me.knc} untuk taruhan ini (saldo {me.knc} KNC).</span>}
                    {!stakeShort && !(stakeAmt >= 1) && <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Pasang taruhan nonaktif: taruhan minimum 1 KNC.</span>}
                  </>
                )}
                {!me.partyId && (
                  <span className="text-sm text-[var(--dim)]">Taruhan peti perang nonaktif: memasang KNC di peti perang adalah aksi partai — gabung atau dirikan partai dulu (tab Politik), lalu taruhanmu tercatat atas nama partaimu.</span>
                )}
              </div>
            </div>
          );
        })}
        {world.wars.filter((w) => w.status !== "active").slice(0, 5).map((w) => (
          <p key={w.id} className="text-sm text-[var(--dim)] py-1">{w.regionName}: {w.status === "attacker" ? w.attackerName : w.defenderName} menang ({fmt(w.attackerDamage)} vs {fmt(w.defenderDamage)}).</p>
        ))}
      </Section>

      <PartyWarSection world={world} act={act} />

      <Section icon="flag" title="Deklarasi perang & pemberontakan" flavour="Pemberontakan butuh 5 pendukung × 50 gold ditahan (hangus hanya saat menyala; kembali bila kedaluwarsa 7 hari atau daerah berpindah tangan). Daerah yang bebas terlindungi selama 7 hari.">
        {canDeclare ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {world.regions.filter((r) => r.countryId !== null && r.countryId !== myCountry!.id).map((r) => (
              confirmDeclare === r.id ? (
                <span key={r.id} className="flex flex-wrap items-center gap-2 w-full" role="group" aria-label={`Konfirmasi deklarasi perang ke ${r.name}`}>
                  <span className="text-sm font-semibold">Deklarasikan perang {myCountry!.name} ke {r.name} ({r.countryName})? Front 24 jam langsung menyala; total kerusakan menentukan pemilik daerah, seri berarti {r.countryName} mempertahankannya.</span>
                  <button type="button" className="btn btn-sm btn-danger" onClick={() => { setConfirmDeclare(null); act(() => api.declareWar({ token, regionId: r.id })); }}>Ya, deklarasikan perang ke {r.name}</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmDeclare(null)}>Batal</button>
                </span>
              ) : (
                <span key={r.id} className="flex flex-wrap items-center gap-2 rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                  <span className="min-w-0 flex-1"><strong className="block break-words">{r.name}</strong><span className="text-xs text-[var(--dim)]">{r.countryName}{r.shieldUntil > world.serverNow ? ` · berpelindung ${timeLeft(r.shieldUntil, world.serverNow)}` : ""}</span></span>
                  <button type="button" className="btn btn-sm btn-danger" disabled={r.shieldUntil > world.serverNow} aria-expanded={false}
                    onClick={() => setConfirmDeclare(r.id)}>
                    Perang ke {r.name}
                  </button>
                </span>
              )
            ))}
            {world.regions.every((r) => r.countryId === null || r.countryId === myCountry!.id) && (
              <p className="text-sm text-[var(--dim)]">Tidak ada target perang: hanya daerah milik negara lain yang bisa diserang. Daerah independen (putih) diklaim dengan mendirikan negara di sana, bukan dengan perang.</p>
            )}
            {world.regions.some((r) => r.countryId !== null && r.countryId !== myCountry!.id && r.shieldUntil > world.serverNow) && (
              <p className="text-sm text-[var(--dim)]">Tombol perang yang nonaktif berarti daerah itu sedang berpelindung (baru bebas/didirikan) — perisai berakhir sesuai hitung mundur di panel daerahnya pada tab Peta.</p>
            )}
          </div>
        ) : (
          <p className="text-sm text-[var(--dim)]">Hanya presiden atau menteri pertahanan yang mendeklarasikan perang.{myCountry ? "" : " Dirikan atau gabung negara dulu."}</p>
        )}
        <h3 className="font-semibold text-sm mt-4 mb-1">Meter pemberontakan</h3>
        {world.regions.every((r) => !r.countryId || r.countryId === me.countryId) && (
          <p className="text-sm text-[var(--dim)] rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
            Meter ini mengukur dukungan kemerdekaan di daerah milik negara lain. Setiap pendukung menahan 50 gold untuk menambah 1 titik meter daerah itu (hangus hanya bila pemberontakan menyala pada 5 pendukung; kembali bila dukungan kedaluwarsa 7 hari atau daerah berpindah tangan) (tombolnya muncul di sini dan di panel daerah pada tab Peta). Pada 5 pendukung, meter penuh dan perang pemberontakan 24 jam menyala: bila pemberontak menang total kerusakan, daerah itu merdeka dan berpelindung 7 hari. Saat ini meter kosong karena {world.countries.length === 0 ? "belum ada negara yang didirikan — belum ada daerah milik negara lain yang bisa memberontak" : "tidak ada daerah milik negara lain di peta saat ini"}.
          </p>
        )}
        <div className="grid gap-2">
          {world.regions.filter((r) => r.countryId && r.countryId !== me.countryId).map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1" style={{ minWidth: 180 }}>
                <span className="text-sm font-semibold block">{r.name} ({r.countryName}) — {r.rebellionPoints}/5 pendukung{r.rebellionPoints >= 4 ? " · satu pendukung lagi menyalakan front 24 jam" : ""}</span>
                <span className="meter block mt-1" role="meter" aria-label={`Pemberontakan ${r.name}: ${r.rebellionPoints} dari 5 pendukung`} aria-valuenow={r.rebellionPoints} aria-valuemin={0} aria-valuemax={5}>
                  <span style={{ display: "block", height: "100%", transform: `scaleX(${Math.min(1, r.rebellionPoints / 5)})`, transformOrigin: "left", background: "var(--danger)" }} />
                </span>
              </span>
              {confirmRebel === r.id ? (
                <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi dukung pemberontakan ${r.name}`}>
                  <span className="text-sm font-semibold">Tahan 50 gold untuk pemberontakan {r.name} ({r.rebellionPoints}/5)? Hangus hanya bila menyala (5 pendukung); kembali bila kedaluwarsa 7 hari atau daerah berpindah tangan.</span>
                  <button type="button" className="btn btn-sm btn-danger" onClick={() => { setConfirmRebel(null); act(() => api.supportRebellion({ token, regionId: r.id })); }}>Ya, tahan 50 gold</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmRebel(null)}>Batal</button>
                </span>
              ) : (
                <button type="button" className="btn btn-sm btn-ghost" disabled={me.gold < 50 || r.shieldUntil > world.serverNow || !!me.travel} aria-expanded={false}
                  onClick={() => setConfirmRebel(r.id)}>
                  Dukung pemberontakan — {r.name} · tahan 50 gold{r.shieldUntil > world.serverNow ? ` · berpelindung ${timeLeft(r.shieldUntil, world.serverNow)}` : ""}
                </button>
              )}
            </div>
          ))}
        </div>
        {me.travel && world.regions.some((r) => r.countryId && r.countryId !== me.countryId) && (
          <p className="text-sm font-semibold mt-1" style={{ color: "var(--danger)" }}>{travelBlockReason(world, "Dukung pemberontakan")}</p>
        )}
        {!me.travel && me.gold < 50 && world.regions.some((r) => r.countryId && r.countryId !== me.countryId) && (
          <p className="text-sm font-semibold mt-1" style={{ color: "var(--danger)" }}>Dukung pemberontakan nonaktif: butuh 50 gold untuk ditahan — gold kurang {50 - me.gold} (kamu punya {fmt(me.gold)}). Tombol juga nonaktif selama daerahnya berpelindung.</p>
        )}
      </Section>
    </div>
  );
}

const MISSION_TAB: Record<string, { tab: string; label: string }> = {
  train: { tab: "citizen", label: "Ke Gym (tab Warga)" },
  work: { tab: "citizen", label: "Ke pos ADMIN (tab Warga)" },
  crime: { tab: "citizen", label: "Ke Kejahatan (tab Warga)" },
  edu: { tab: "citizen", label: "Ke Kursus (tab Warga)" },
  invest: { tab: "market", label: "Ke Bursa Saham" },
  casino: { tab: "casino", label: "Ke Kasino Nusantara" },
  company: { tab: "companies", label: "Ke Perusahaan" },
  produce: { tab: "companies", label: "Ke Perusahaan" },
  knc: { tab: "knc", label: "Ke KNC" },
  recruit: { tab: "war", label: "Ke Perang" },
  travel: { tab: "map", label: "Ke Peta — terbang" },
};

export function MissionsPanel({ world, act, onGoTab }: { world: World; act: Act; onGoTab?: (tab: string) => void }) {
  const token = useToken();
  const ms = world.missions;
  const [confirmReroll, setConfirmReroll] = useState<number | null>(null);
  const nextReset = (Math.floor(world.serverNow / 86400000) + 1) * 86400000;
  return (
    <Section
      icon="missions"
      title="Misi Harian"
      flavour="Tiga misi baru setiap hari, digambar server untukmu. Progres tercatat di server dari aksimu yang sebenarnya — klaim hadiahnya di sini."
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span
          className="static-chip"
          aria-label={`Streak ${ms.streak} hari`}
          style={{ background: "var(--surface-2)", color: "var(--gold-text)", borderColor: "var(--gold)" }}
        >
          Streak {ms.streak} hari
        </span>
        <span className="text-sm font-semibold tabular-nums">{ms.completed}/3 selesai</span>
        <span className="text-sm tabular-nums text-[var(--dim)]">{ms.claimed}/3 terklaim</span>
        <span className="flex-1" />
        <span className="text-sm text-[var(--dim)]">Bonus streak berikutnya di hari ke-{ms.nextStreakBonusAt}: +150 gold + 25 chip kasino · misi berganti dalam {timeLeft(nextReset, world.serverNow)} (tengah malam UTC)</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {ms.list.map((m) => {
          const complete = m.progress >= m.target;
          const claimable = complete && !m.claimed;
          return (
            <div key={m.slot} className="panel p-3" style={{ background: "var(--surface-2)" }}>
              <h3 className="font-bold">{m.name}</h3>
              <p className="mt-1 text-sm text-[var(--dim)]">{m.desc}</p>
              <p className="mt-1 text-sm">
                Hadiah: <strong style={{ color: "var(--gold-text)" }}>{m.rewardText}</strong>
              </p>
              <div className="mt-2 flex items-center gap-2">
                <div className="meter flex-1" role="meter" aria-label={`Progres ${m.name}`} aria-valuenow={m.progress} aria-valuemin={0} aria-valuemax={m.target} aria-valuetext={`${m.progress} dari ${m.target}`}>
                  <div style={{ transform: `scaleX(${Math.min(1, m.progress / Math.max(1, m.target))})`, background: "var(--gold-bright)", width: "100%" }} />
                </div>
                <span className="text-xs tabular-nums" style={{ minWidth: 34, textAlign: "right" }}>{m.progress}/{m.target}</span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {m.claimed ? (
                  <span className="text-sm font-semibold">Sudah diklaim — hadiah {m.rewardText} sudah dibayar.</span>
                ) : (
                  <button
                    type="button"
                    className={`btn btn-sm${claimable ? " btn-gold" : ""}`}
                    disabled={!claimable}
                    onClick={() => act(() => api.claimMission({ token, slot: m.slot }))}
                  >
                    Klaim {m.rewardText}
                  </button>
                )}
                {!m.claimed && !complete && MISSION_TAB[m.key] && onGoTab && (
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => onGoTab(MISSION_TAB[m.key]!.tab)}>
                    {MISSION_TAB[m.key]!.label}
                  </button>
                )}
                {!m.claimed && (
                  confirmReroll === m.slot && m.rerollCost !== null && (m.rerollCost ?? 0) > 0 ? (
                    <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi ganti misi ${m.name}`}>
                      <span className="text-sm font-semibold">Ganti {m.name} seharga {m.rerollCost} gold? Progres {m.progress}/{m.target} hangus dan misi pengganti digambar server.</span>
                      <button type="button" className="btn btn-sm btn-gold" disabled={world.me.gold < m.rerollCost}
                        onClick={() => { setConfirmReroll(null); act(() => api.rerollMission({ token, slot: m.slot })); }}>
                        Ya, bayar {m.rerollCost} gold
                      </button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmReroll(null)}>Batal</button>
                      {world.me.gold < m.rerollCost && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>Gold kurang {fmt(m.rerollCost - world.me.gold)}.</span>}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={complete || m.rerollCost === null}
                      aria-expanded={(m.rerollCost ?? 0) > 0 ? false : undefined}
                      aria-label={complete ? `Ganti misi ${m.name} — tidak tersedia, misi sudah selesai` : m.rerollCost === null ? `Ganti misi ${m.name} — maks 6 ganti per hari tercapai` : `Ganti misi ${m.name}`}
                      onClick={() => { if ((m.rerollCost ?? 0) > 0) setConfirmReroll(m.slot); else act(() => api.rerollMission({ token, slot: m.slot })); }}
                    >
                      {m.rerollCost === null ? "Ganti misi · maks 6/hari tercapai" : `Ganti misi${(m.rerollCost ?? 0) > 0 ? ` · ${m.rerollCost} gold` : " · gratis"}`}
                    </button>
                  )
                )}
              </div>
              {!m.claimed && !complete && (
                <p className="mt-2 text-xs font-semibold" style={{ color: "var(--danger)" }}>
                  Klaim nonaktif: progres {m.progress}/{m.target} — kurang {m.target - m.progress} lagi. {m.desc}
                </p>
              )}
              {!m.claimed && complete && (
                <p className="mt-2 text-xs text-[var(--dim)]">Selesai — klaim hadiahnya. Ganti misi nonaktif karena misi sudah selesai.</p>
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-3 text-sm text-[var(--dim)]">
        {ms.claimed === 3 ? (
          <><strong style={{ color: "var(--text)" }}>Ketiga misi hari ini sudah diklaim.</strong> Bonus +50 gold sudah dibayar, dan streak bertambah.</>
        ) : (
          <><strong style={{ color: "var(--text)" }}>Bonus selesaikan ketiganya:</strong> klaim semua 3 misi hari ini untuk +50 gold ({ms.claimed}/3 terklaim). Streak putus bila satu hari lewat tanpa ketiga misi diklaim.</>
        )}
      </p>
    </Section>
  );
}

export function AchievementsPanel({ world }: { world: World }) {
  const ach = world.achievements;
  // Unlock reveal: a tile that flips to "diraih" between two world snapshots
  // plays one short gold reveal — a rare, first-time moment, so the delight
  // budget lives here (Emil Kowalski animate skill). The seen-set is seeded
  // on first render, so opening the page never replays old unlocks.
  const seenRef = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const earnedIds = ach.list.filter((a) => a.earned).map((a) => a.id);
    if (seenRef.current === null) {
      seenRef.current = new Set(earnedIds);
      return;
    }
    const freshIds = earnedIds.filter((id) => !seenRef.current!.has(id));
    if (freshIds.length === 0) return;
    for (const id of freshIds) seenRef.current.add(id);
    setFresh(new Set(freshIds));
    const t = setTimeout(() => setFresh(new Set()), 2800);
    return () => clearTimeout(t);
  }, [ach]);

  return (
    <Section
      icon="trophy"
      title="Pencapaian"
      flavour={`${fmt(ach.total)} pencapaian — hadiahnya dibayar otomatis oleh server begitu syaratnya terpenuhi, tepat satu kali. Tidak ada tombol klaim.`}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span
          className="static-chip"
          aria-label={`${ach.earnedCount} dari ${ach.total} pencapaian diraih`}
          style={{ background: "var(--surface-2)", color: "var(--gold-text)", borderColor: "var(--gold)" }}
        >
          {ach.earnedCount}/{ach.total} diraih
        </span>
        <span className="flex-1" />
        <span className="text-sm text-[var(--dim)]">Kelangkaan dihitung dari semua warga terdaftar di server ini.</span>
      </div>
      {ach.earnedCount === 0 && (
        <p className="mb-3 text-sm text-[var(--dim)]">
          <strong style={{ color: "var(--text)" }}>Belum ada pencapaian</strong> — mainkan misi, gym, dan kasino untuk membuka yang pertama.
        </p>
      )}
      {ach.categories.map((cat) => {
        const tiles = ach.list.filter((a) => a.category === cat);
        if (tiles.length === 0) return null;
        const earnedInCat = tiles.filter((a) => a.earned).length;
        return (
          <div key={cat} className="mb-4 last:mb-0">
            <h3 className="mb-2 text-sm font-bold tracking-wide text-[var(--dim)]">
              {cat} · <span className="tabular-nums">{earnedInCat}/{tiles.length}</span>
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {tiles.map((a) => {
                const masked = a.hidden && !a.earned;
                return (
                  <div
                    key={a.id}
                    className={`panel p-3${fresh.has(a.id) ? " anim-ach-reveal" : ""}`}
                    style={
                      a.earned
                        ? { background: "var(--surface-2)", borderColor: "var(--gold)", boxShadow: "inset 0 0 0 1px var(--gold)" }
                        : { background: "var(--surface-2)" }
                    }
                  >
                    <div className="flex items-start gap-2">
                      <span style={{ color: a.earned ? "var(--gold-text)" : "var(--dim)" }}>
                        <Icon name="trophy" size={17} />
                      </span>
                      <h4 className="font-bold leading-snug">{a.name}</h4>
                      {a.earned && (
                        <span className="ml-auto shrink-0 text-xs font-bold" style={{ color: "var(--gold-text)" }}>
                          Diraih{" "}
                          {new Date(a.earnedAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-sm text-[var(--dim)]">{a.desc}</p>
                    {!masked && (
                      <p className="mt-1 text-sm">
                        {a.earned ? "Hadiah didapat: " : "Hadiah: "}
                        <strong style={{ color: "var(--gold-text)" }}>{a.rewardText}</strong>
                      </p>
                    )}
                    {masked ? (
                      <p className="mt-2 text-sm font-semibold text-[var(--dim)]">Syarat tersembunyi</p>
                    ) : a.earned ? (
                      <p className="mt-2 text-sm tabular-nums text-[var(--dim)]">
                        Diraih {a.rarityPct.toLocaleString("id-ID")}% warga · {a.rarityTier}
                      </p>
                    ) : (
                      <>
                        <div className="mt-2 flex items-center gap-2">
                          <div className="meter flex-1" role="meter" aria-label={`Progres ${a.name}`} aria-valuenow={a.progress} aria-valuemin={0} aria-valuemax={a.target} aria-valuetext={`${fmt(a.progress)} dari ${fmt(a.target)}`}>
                            <div style={{ transform: `scaleX(${Math.min(1, a.progress / Math.max(1, a.target))})`, background: "var(--gold-bright)", width: "100%" }} />
                          </div>
                          <span className="text-xs tabular-nums" style={{ minWidth: 44, textAlign: "right" }}>
                            {fmt(a.progress)}/{fmt(a.target)}
                          </span>
                        </div>
                        <p className="mt-1 text-sm tabular-nums text-[var(--dim)]">
                          Diraih {a.rarityPct.toLocaleString("id-ID")}% warga · {a.rarityTier}
                        </p>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </Section>
  );
}

type LbKey = "wealth" | "level" | "military" | "casino" | "achievements" | "racing" | "countries" | "parties";
const LB_CATS: { key: LbKey; label: string; format: (v: number, total: number) => string }[] = [
  { key: "wealth", label: "Kekayaan", format: (v) => `${fmt(v)} gold` },
  { key: "level", label: "Level", format: (v) => `Level ${v}` },
  { key: "military", label: "Militer", format: (v) => `${fmt(v)} total stats` },
  { key: "casino", label: "Kasino", format: (v) => `${fmt(v)} chip` },
  { key: "achievements", label: "Prestasi", format: (v, total) => `${v}/${total}` },
  { key: "racing", label: "Balapan", format: (v) => `${fmt(v)} poin balap` },
  { key: "countries", label: "Negara", format: (v) => `${fmt(v)} warga` },
  { key: "parties", label: "Partai", format: (v) => `${fmt(v)} respek` },
];

export function LeaderboardPanel({ world, onFoundCountry }: { world: World; onFoundCountry: () => void }) {
  const lb = world.leaderboard;
  const [cat, setCat] = useState<LbKey>("wealth");
  const data = lb[cat];
  const total = cat === "achievements" ? lb.achievements.total : 0;
  const format = LB_CATS.find((c) => c.key === cat)!.format;
  // One short gold flash on the "Posisi kamu" row when MY rank in the
  // selected category changes between two server snapshots — never on
  // first sight, never looping. Reduced-motion collapses it to a fade
  // via the .anim-lb-flash rule in theme.css.
  const prevRankRef = useRef<Partial<Record<LbKey, number>>>({});
  const [flash, setFlash] = useState(false);
  const myRank = data.mine?.rank;
  useEffect(() => {
    const prev = prevRankRef.current[cat];
    if (myRank !== undefined) prevRankRef.current[cat] = myRank;
    if (prev === undefined || myRank === undefined || prev === myRank) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 1800);
    return () => clearTimeout(t);
  }, [cat, myRank]);

  return (
    <Section
      icon="crown"
      title="Papan Peringkat"
      flavour="Sepuluh besar dunia bersama, dihitung server dari database setiap snapshot — bukan dari browser siapa pun. Nilai peringkat bersifat publik; saldo lengkap warga lain tidak pernah ditampilkan."
    >
      <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Kategori papan peringkat">
        {LB_CATS.map((c) => (
          <button key={c.key} type="button" aria-pressed={cat === c.key} className="chip-tab" onClick={() => setCat(c.key)}>
            {c.label}
          </button>
        ))}
      </div>

      {cat === "parties" && data.top.length === 0 ? (
        <div>
          <p className="text-sm">
            <strong>Belum ada partai</strong> — belum ada warga yang mendirikan partai, jadi belum ada respek partai yang bisa diperingkat. Dirikan partai pada Level 10 + 50 gold (tab Politik), rekrut minimal 3 anggota, lalu ketua bisa mendeklarasikan Perang Partai untuk respek.
          </p>
        </div>
      ) : cat === "countries" && data.top.length === 0 ? (
        <div>
          <p className="text-sm">
            <strong>Belum ada negara</strong> — belum ada negara dengan warga di peta ini, jadi belum ada yang bisa diperingkat.
          </p>
          <button type="button" className="btn btn-gold btn-sm mt-3" onClick={onFoundCountry}>
            Dirikan negara
          </button>
          <p className="mt-2 text-sm text-[var(--dim)]">Pendirian negara ada di tab Politik: Level 10 + 100 gold, dengan nama pilihanmu sendiri.</p>
        </div>
      ) : (
        <div>
          {data.top.map((e) => (
            <Row key={e.id}>
              <span className="tabular-nums font-extrabold" style={{ minWidth: 34, color: e.rank <= 3 ? "var(--gold-text)" : "var(--dim)" }}>
                #{e.rank}
              </span>
              <span className="font-semibold">{e.name}</span>
              <span className="text-sm text-[var(--dim)]">{e.detail}</span>
              <span className="flex-1" />
              <span className="font-bold tabular-nums">{format(e.value, total)}</span>
            </Row>
          ))}
        </div>
      )}

      <div
        className={`mt-3 rounded-lg px-3 py-2${flash ? " anim-lb-flash" : ""}`}
        style={{ background: "var(--surface-2)", border: "1px solid var(--gold)", boxShadow: "inset 0 0 0 1px var(--gold)" }}
        aria-label="Posisi kamu di papan peringkat ini"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-bold" style={{ color: "var(--gold-text)" }}>Posisi kamu</span>
          {data.mine ? (
            <>
              <span className="tabular-nums font-extrabold" style={{ color: "var(--gold-text)" }}>#{data.mine.rank}</span>
              <span className="font-semibold">{data.mine.name}</span>
              <span className="text-sm text-[var(--dim)]">{data.mine.detail}</span>
              <span className="flex-1" />
              <span className="font-bold tabular-nums">{format(data.mine.value, total)}</span>
            </>
          ) : (
            <>
              <span className="font-extrabold" style={{ color: "var(--gold-text)" }}>—</span>
              <span className="text-sm text-[var(--dim)]">
                {cat === "parties"
                  ? "Kamu belum masuk peringkat ini — kamu belum punya partai. Gabung partai yang ada atau dirikan partaimu sendiri dari tab Politik (Level 10 + 50 gold)."
                  : "Kamu belum masuk peringkat ini — belum ada negara yang kamu wargai. Ambil kewarganegaraan di daerah milik sebuah negara, atau dirikan negaramu sendiri dari tab Politik."}
              </span>
            </>
          )}
        </div>
      </div>

      {cat === "parties" && (
        <p className="mt-3 text-sm text-[var(--dim)]">Partai diperingkat dari respeknya — didapat terutama dari memenangkan Perang Partai (tab Perang) dan dari taruhan peti perang negara yang menang. Detail tiap partai menunjukkan jumlah anggota dan kemenangan Perang Partainya.</p>
      )}
      {cat === "racing" && (
        <p className="mt-3 text-sm text-[var(--dim)]">Poin balap didapat dari Balapan Resmi — buka bagian Balapan di tab Kasino Nusantara untuk lisensi, garasi, dan antrean balapannya.</p>
      )}
      {cat === "wealth" && (
        <p className="mt-3 text-sm text-[var(--dim)]">
          Kekayaan bersih = gold + saham × VWAP Bursa (hanya perusahaan dengan ≥10 lembar benar-benar tertransaksi; di bawah itu saham dihitung 0) + KNC × harga perdagangan terakhir + total level perusahaan × 100 gold + harga beli properti.
          {!lb.wealth.kncPriced && " Belum ada perdagangan KNC yang tercatat di server — komponen KNC dihitung 0 untuk semua orang."}
          {lb.wealth.unpricedShares && " Sebagian saham belum pernah diperdagangkan dengan harga tercatat — saham itu dihitung 0, bukan ditebak."}
        </p>
      )}
      {cat === "casino" && (
        <p className="mt-3 text-sm text-[var(--dim)]">
          Total keuntungan BERSIH ronde menang seumur hidup (payout dikurangi taruhan ronde itu; seri/push = 0, kekalahan tidak mengurangi). Kredit dibatasi 100 chip/hari per lawan dan 300 chip/hari total dari semua sumber — chipnya sendiri tetap dibayar penuh.
        </p>
      )}
      {cat === "military" && (
        <p className="mt-3 text-sm text-[var(--dim)]">
          Nilai peringkat adalah total empat stat tempur (Kekuatan + Pertahanan + Kecepatan + Ketangkasan). Angka blok serangan adalah total blok serangan perang yang pernah kamu kerahkan — cara dunia ini mengerahkan pasukan ke front.
        </p>
      )}
    </Section>
  );
}

function relTime(at: number, serverNow: number): string {
  const diff = Math.max(0, serverNow - at);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "baru saja";
  if (mins < 60) return `${mins} mnt lalu`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} jam lalu`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} hari lalu`;
  return new Date(at).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
}

function CategoryChip({ category }: { category: string }) {
  return (
    <span className="static-chip" style={{ color: "var(--gold-text)", borderColor: "var(--gold)" }}>
      {category}
    </span>
  );
}

function VoteButton({ a, act }: { a: KoranArticle; act: Act }) {
  const token = useToken();
  if (a.mine) {
    return (
      <button type="button" className="btn btn-sm" style={{ minHeight: "2.75rem" }} disabled aria-label="Artikelmu sendiri — vote sendiri tidak diperbolehkan">
        Artikelmu · {fmt(a.votes)} vote
      </button>
    );
  }
  if (a.votedByMe) {
    return (
      <button type="button" className="btn btn-sm" style={{ minHeight: "2.75rem" }} disabled aria-label={`Kamu sudah memberi vote pada artikel "${a.title}"`}>
        Sudah divote · {fmt(a.votes)}
      </button>
    );
  }
  return (
    <button
      type="button"
      className="btn btn-sm"
      style={{ minHeight: "2.75rem" }}
      aria-label={`Beri vote pada artikel "${a.title}"`}
      onClick={() => act(() => api.voteArticle({ token, articleId: a.id }))}
    >
      Vote · {fmt(a.votes)}
    </button>
  );
}

function ArticleRow({ a, world, act, fresh }: { a: KoranArticle; world: World; act: Act; fresh: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={fresh ? "anim-koran-in" : undefined}>
      <Row>
        <button
          type="button"
          className="font-semibold text-left"
          style={{ minHeight: "2.75rem" }}
          aria-expanded={open}
          aria-label={`${open ? "Tutup" : "Baca"} artikel "${a.title}"`}
          onClick={() => setOpen((v) => !v)}
        >
          {a.title}
        </button>
        <CategoryChip category={a.category} />
        <span className="text-sm text-[var(--dim)]">
          {a.newspaperName} · oleh {a.authorName ?? "—"} · {relTime(a.createdAt, world.serverNow)}
        </span>
        <span className="flex-1" />
        <VoteButton a={a} act={act} />
      </Row>
      {open && <p className="py-2 text-sm whitespace-pre-wrap break-words">{a.body}</p>}
    </div>
  );
}

export function KoranPanel({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const koran = world.koran;
  const me = world.me;
  const [onlySubs, setOnlySubs] = useState(false);
  const [openPopular, setOpenPopular] = useState<number | null>(null);
  const [showArchive, setShowArchive] = useState(false);
  const [paperName, setPaperName] = useState("");
  const [foundError, setFoundError] = useState("");
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState<"Politik" | "Perang" | "Ekonomi" | "Kasino" | "Panduan" | "Hiburan">("Politik");
  const [body, setBody] = useState("");
  const [publishError, setPublishError] = useState("");

  // New-article reveal: the first snapshot seeds the seen-set (opening the
  // page never animates old news); an article id that appears afterwards
  // plays the one 200 ms reveal, then is marked seen. Nothing else in this
  // section moves.
  const seenRef = useRef<Set<number> | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    const ids = [koran.featured, ...koran.latest, ...koran.archive].filter((a) => a !== null).map((a) => a.id);
    if (seenRef.current === null) {
      seenRef.current = new Set(ids);
      return;
    }
    const freshIds = ids.filter((id) => !seenRef.current!.has(id));
    if (freshIds.length === 0) return;
    for (const id of freshIds) seenRef.current.add(id);
    setFresh(new Set(freshIds));
    const t = setTimeout(() => setFresh(new Set()), 600);
    return () => clearTimeout(t);
  }, [koran]);

  const subSet = new Set(koran.mySubscriptions);
  const inFilter = (a: KoranArticle) => !onlySubs || subSet.has(a.newspaperId);
  const latest = koran.latest.filter(inFilter);
  const popular = koran.popular.filter(inFilter);
  const archive = koran.archive.filter(inFilter);
  const hasArticles = koran.featured !== null;
  const foundBlocked = me.level < koran.minLevel ? `butuh Level ${koran.minLevel}, kamu Level ${me.level}` : me.gold < koran.cost ? `butuh ${koran.cost} gold, gold kamu kurang ${koran.cost - me.gold}` : null;

  return (
    <Section
      icon="newspaper"
      title="Koran"
      flavour="Pers nusantara ditulis oleh warganya sendiri — satu koran per warga, satu artikel per hari, dan vote pembaca yang memutuskan mana yang layak dibaca semua orang."
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={onlySubs}
          className="chip-tab"
          onClick={() => setOnlySubs((v) => !v)}
        >
          Langganan saya{onlySubs ? " (aktif)" : ""}
        </button>
        {onlySubs && koran.mySubscriptions.length === 0 && (
          <span className="text-sm text-[var(--dim)]">Kamu belum berlangganan koran mana pun — langganan dari daftar koran di bawah.</span>
        )}
      </div>

      {!hasArticles && (
        <p className="mb-3 text-sm">
          <strong>Belum ada artikel.</strong> <span className="text-[var(--dim)]">Dirikan koran dan terbitkan artikel pertama — formulirnya ada tepat di bawah daftar ini.</span>
        </p>
      )}

      {koran.featured && inFilter(koran.featured) && (
        <article
          className={`panel p-4 mb-3${fresh.has(koran.featured.id) ? " anim-koran-in" : ""}`}
          style={{ background: "var(--surface-2)" }}
          aria-label="Artikel terbaru"
        >
          <div className="flex flex-wrap items-center gap-2">
            <CategoryChip category={koran.featured.category} />
            <span className="text-sm text-[var(--dim)]">
              {koran.featured.newspaperName} · oleh {koran.featured.authorName ?? "—"} · {relTime(koran.featured.createdAt, world.serverNow)}
            </span>
            <span className="flex-1" />
            <VoteButton a={koran.featured} act={act} />
          </div>
          <h3 className="mt-2 text-xl font-extrabold leading-snug">{koran.featured.title}</h3>
          <p className="mt-2 text-sm whitespace-pre-wrap break-words">{koran.featured.body}</p>
        </article>
      )}

      {onlySubs && koran.featured && !inFilter(koran.featured) && (
        <p className="text-sm text-[var(--dim)] mb-2">Artikel unggulan disembunyikan oleh filter Langganan saya — korannya bukan langgananmu.</p>
      )}
      {hasArticles && latest.length === 0 && !onlySubs && <p className="text-sm text-[var(--dim)]">Baru satu artikel terbit sejauh ini — artikel berikutnya menyusul di sini.</p>}
      {latest.map((a) => (
        <ArticleRow key={a.id} a={a} world={world} act={act} fresh={fresh.has(a.id)} />
      ))}
      {onlySubs && hasArticles && latest.length === 0 && (
        <p className="text-sm text-[var(--dim)]">Tidak ada artikel lain dari koran langgananmu di halaman depan.</p>
      )}

      <h3 className="mt-4 mb-1 font-bold">Terpopuler</h3>
      <p className="mb-1 text-sm text-[var(--dim)]">Lima artikel dengan vote terbanyak dalam 3 hari terakhir.</p>
      {popular.length === 0 ? (
        <p className="text-sm text-[var(--dim)]">Belum ada artikel dalam 3 hari terakhir.</p>
      ) : (
        popular.map((a) => (
          <div key={a.id}>
            <Row>
              <span className="font-semibold">{a.title}</span>
              <CategoryChip category={a.category} />
              <span className="text-sm text-[var(--dim)]">{a.newspaperName} · oleh {a.authorName ?? "—"} · {relTime(a.createdAt, world.serverNow)}</span>
              <span className="flex-1" />
              <span className="font-bold tabular-nums">{fmt(a.votes)} vote</span>
              <VoteButton a={a} act={act} />
              <button type="button" className="btn btn-sm btn-ghost" aria-expanded={openPopular === a.id}
                aria-label={`${openPopular === a.id ? "Tutup" : "Baca"} artikel populer "${a.title}"`}
                onClick={() => setOpenPopular(openPopular === a.id ? null : a.id)}>
                {openPopular === a.id ? "Tutup" : "Baca"}
              </button>
            </Row>
            {openPopular === a.id && <p className="py-2 text-sm whitespace-pre-wrap break-words">{a.body}</p>}
          </div>
        ))
      )}

      {koran.archive.length > 0 && (
        <div className="mt-4">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ minHeight: "2.75rem" }}
            aria-expanded={showArchive}
            onClick={() => setShowArchive((v) => !v)}
          >
            Arsip ({fmt(koran.archive.length)} artikel) {showArchive ? "— tutup" : "— buka"}
          </button>
          {showArchive &&
            (archive.length === 0 ? (
              <p className="mt-2 text-sm text-[var(--dim)]">Tidak ada artikel arsip dari koran langgananmu.</p>
            ) : (
              archive.map((a) => <ArticleRow key={a.id} a={a} world={world} act={act} fresh={false} />)
            ))}
        </div>
      )}

      <div className="mt-5 border-t border-[var(--border)] pt-4">
        {koran.myPaper ? (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-bold">Koranmu — {koran.myPaper.name}</h3>
              <span className="text-sm text-[var(--dim)]">{fmt(koran.myPaper.subscribers)} pelanggan</span>
            </div>
            <form
              noValidate
              className="mt-3 grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                setPublishError("");
                if (koran.publishedToday) return;
                if (title.trim().length === 0) { setPublishError("Judul artikel wajib diisi."); return; }
                if (title.trim().length > 80) { setPublishError(`Judul ${title.trim().length} karakter — batasnya 80 karakter. Pendekkan ${title.trim().length - 80} karakter.`); return; }
                if (body.trim().length === 0) { setPublishError("Isi artikel wajib diisi."); return; }
                act(async () => {
                  const r = await api.publishArticle({ token, title: title.trim(), body: body.trim(), category });
                  setTitle("");
                  setBody("");
                  return r;
                });
              }}
            >
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Judul artikel
                <input {...FIELDS.publishArticle.title} aria-label="Judul artikel" aria-describedby="koran-title-count" className="field" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Judul yang layak dibaca se-nusantara" />
                <span id="koran-title-count" className="text-sm tabular-nums font-normal" style={{ color: title.length >= 80 ? "var(--danger)" : "var(--dim)" }}>
                  {title.length}/80 karakter{title.length >= 80 ? " — batas judul tercapai, server menolak judul lebih panjang dari 80 karakter" : title.length >= 70 ? ` — tersisa ${80 - title.length} karakter` : ""}
                </span>
              </label>
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Kategori
                <select aria-label="Kategori artikel" className="field" value={category} onChange={(e) => setCategory(e.target.value as typeof category)}>
                  {koran.categories.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Isi artikel
                <textarea {...FIELDS.publishArticle.body} aria-label="Isi artikel" className="field" rows={5} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Tulis beritamu di sini — maksimal 2.000 karakter." />
              </label>
              <span className="text-xs tabular-nums text-[var(--dim)]">{body.length}/2.000 karakter</span>
              {publishError && <p role="alert" className="text-sm font-semibold" style={{ color: "var(--danger)" }}>{publishError}</p>}
              <div className="flex flex-wrap items-center gap-2">
                <button type="submit" className="btn btn-gold" disabled={koran.publishedToday}>
                  Terbitkan
                </button>
                {koran.publishedToday ? (
                  <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>
                    Terbitkan nonaktif: kamu sudah menerbitkan artikel hari ini — batasnya 1 artikel per hari, artikel berikutnya bisa terbit besok.
                  </span>
                ) : (
                  <span className="text-sm text-[var(--dim)]">Batas 1 artikel per hari. Artikel pertama yang kamu terbitkan membuka pencapaian Jurnalis (+25 gold).</span>
                )}
              </div>
            </form>
          </div>
        ) : (
          <div>
            <h3 className="font-bold">Dirikan koran</h3>
            <p className="mt-1 text-sm text-[var(--dim)]">
              Satu koran per warga, nama 6–25 karakter dan unik di seluruh dunia. Syarat: Level {koran.minLevel} dan {koran.cost} gold — kamu Level {me.level} dengan {fmt(me.gold)} gold.
            </p>
            <form
              noValidate
              className="mt-3 grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                setFoundError("");
                if (foundBlocked) return;
                const name = paperName.trim();
                if (name.length < 6) { setFoundError("Nama koran butuh 6–25 karakter."); return; }
                act(async () => {
                  const r = await api.createNewspaper({ token, name });
                  setPaperName("");
                  return r;
                });
              }}
            >
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Nama koran
                <input {...FIELDS.createNewspaper.name} aria-label="Nama koran" className="field" value={paperName} onChange={(e) => setPaperName(e.target.value)} placeholder="Mis. Warta Nusantara" />
              </label>
              {foundError && <p role="alert" className="text-sm font-semibold" style={{ color: "var(--danger)" }}>{foundError}</p>}
              <div className="flex flex-wrap items-center gap-2">
                <button type="submit" className="btn btn-gold" disabled={foundBlocked !== null}>
                  Dirikan koran ({koran.cost} gold)
                </button>
                {foundBlocked && (
                  <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Dirikan koran nonaktif: {foundBlocked}.</span>
                )}
              </div>
            </form>
          </div>
        )}
      </div>

      <div className="mt-5 border-t border-[var(--border)] pt-4">
        <h3 className="mb-1 font-bold">Koran-koran di dunia ini</h3>
        {koran.papers.length === 0 ? (
          <p className="text-sm text-[var(--dim)]">Belum ada koran yang didirikan — jadilah penerbit pertama lewat formulir di atas.</p>
        ) : (
          koran.papers.map((p) => (
            <Row key={p.id}>
              <span className="font-semibold">{p.name}</span>
              <span className="text-sm text-[var(--dim)]">oleh {p.ownerName ?? "—"} · {fmt(p.subscribers)} pelanggan</span>
              <span className="flex-1" />
              {p.mine ? (
                <span className="text-sm font-semibold" style={{ color: "var(--gold-text)" }}>Koranmu — tidak bisa berlangganan koran sendiri</span>
              ) : p.subscribed ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ minHeight: "2.75rem" }}
                  aria-label={`Berhenti berlangganan ${p.name}`}
                  onClick={() => act(() => api.unsubscribeNewspaper({ token, newspaperId: p.id }))}
                >
                  Berhenti langganan
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ minHeight: "2.75rem" }}
                  aria-label={p.paidBefore ? `Berlangganan lagi ${p.name} gratis` : `Berlangganan ${p.name} seharga 5 gold`}
                  onClick={() => act(() => api.subscribeNewspaper({ token, newspaperId: p.id }))}
                >
                  {p.paidBefore ? "Langganan lagi · gratis (sudah pernah bayar)" : "Langganan · 5 gold ke pemilik"}
                </button>
              )}
            </Row>
          ))
        )}
      </div>
    </Section>
  );
}

export function WorldPanel({ world, act, onFoundCountry }: { world: World; act: Act; onFoundCountry: () => void }) {
  const online = world.players.filter((p) => p.online);
  const [rosterQuery, setRosterQuery] = useState("");
  const [kronikFilter, setKronikFilter] = useState("semua");
  const [rosterShown, setRosterShown] = useState(20);
  const [kronikShown, setKronikShown] = useState(20);
  const roster = [...world.players]
    .filter((p) => {
      const q = rosterQuery.trim().toLowerCase();
      return !q || p.name.toLowerCase().includes(q) || p.regionName.toLowerCase().includes(q) || (p.partyName ?? "").toLowerCase().includes(q);
    })
    .sort((a, b) => Number(b.online) - Number(a.online) || b.level - a.level || a.name.localeCompare(b.name));
  const kronikKinds = [...new Set(world.events.map((e) => e.kind))];
  const KIND_LABEL: Record<string, string> = {
    country: "Negara", party: "Partai", war: "Perang", election: "Pemilu", company: "Perusahaan",
    market: "Pasar", bursa: "Bursa", knc: "KNC", casino: "Kasino", koran: "Koran", racing: "Balapan",
    property: "Properti", trade: "Perdagangan", citizen: "Warga", system: "Sistem",
    weather: "Cuaca", "test-grant": "Grant uji", admin: "ADMIN",
  };
  const kronik = world.events.filter((e) => kronikFilter === "semua" || e.kind === kronikFilter);
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <nav className="flex flex-wrap gap-2 lg:col-span-2" aria-label="Bagian tab Dunia">
        {([["dunia-warga", "Warga"], ["dunia-kronik", "Kronik"], ["dunia-peringkat", "Papan Peringkat"], ["koran", "Koran"]] as const).map(([id, label]) => (
          <button key={id} type="button" className="chip-tab" onClick={() => jump(id)}>{label}</button>
        ))}
      </nav>
      <div id="dunia-warga" style={{ scrollMarginTop: 12 }}>
      <Section icon="users" title={`Warga — ${online.length} online sekarang`} flavour="Setiap nama di sini adalah akun asli di server ini. Urutan: online dulu, lalu level tertinggi.">
        <label className="flex flex-col gap-1 text-sm font-semibold mb-2">
          Cari warga
          <input aria-label="Cari warga berdasarkan nama, daerah, atau partai" className="field" value={rosterQuery}
            onChange={(e) => { setRosterQuery(e.target.value); setRosterShown(20); }} placeholder="Nama, daerah, atau partai…" />
        </label>
        {roster.length === 0 && <p className="text-sm text-[var(--dim)]">Tidak ada warga yang cocok dengan "{rosterQuery}" — coba kata lain atau kosongkan pencarian.</p>}
        {roster.slice(0, rosterShown).map((p) => (
          <Row key={p.id}>
            <span className="inline-block h-2.5 w-2.5 rounded-full shrink-0" style={{ background: p.online ? "#3fae5a" : "var(--border)" }} aria-hidden="true" />
            <span className="font-semibold break-words">{p.name}</span>
            <span className="text-xs font-bold">{p.online ? "ONLINE" : "OFFLINE"}</span>
            <span className="text-sm text-[var(--dim)]">Lv {p.level} · {p.regionName}{p.partyName ? ` · ${p.partyName}` : ""}{p.jailed ? " · DIPENJARA" : p.hospital ? " · DI RUMAH SAKIT" : ""}</span>
            {p.traveling && <span className="rounded px-1.5 py-0.5 text-xs font-extrabold" style={{ background: "var(--gold)", color: "#171106" }}>SEDANG TERBANG</span>}
            <span className="flex-1" />
            {p.gold !== null && p.gold !== undefined && <span className="text-sm tabular-nums">{fmt(p.gold)} gold</span>}
          </Row>
        ))}
        {roster.length > rosterShown && (
          <button type="button" className="btn btn-sm btn-ghost mt-2" onClick={() => setRosterShown((n) => n + 20)}>
            Tampilkan lebih banyak warga ({fmt(roster.length - rosterShown)} lagi)
          </button>
        )}
      </Section>
      </div>
      <div id="dunia-kronik" style={{ scrollMarginTop: 12 }}>
      <Section icon="book" title="Kronik — umpan langsung" flavour="Apa yang dunia lakukan, persis saat itu terjadi.">
        <div className="flex flex-wrap gap-2 mb-2" role="group" aria-label="Saring kronik">
          <button type="button" aria-pressed={kronikFilter === "semua"} className="chip-tab" onClick={() => { setKronikFilter("semua"); setKronikShown(20); }}>Semua</button>
          {kronikKinds.map((k) => (
            <button key={k} type="button" aria-pressed={kronikFilter === k} className="chip-tab" onClick={() => { setKronikFilter(k); setKronikShown(20); }}>{KIND_LABEL[k] ?? k}</button>
          ))}
        </div>
        {kronik.slice(0, kronikShown).map((e) => (
          <div key={e.id} className="py-1.5 border-b border-[var(--border)] last:border-0 text-sm">
            <span className="text-[var(--dim)] tabular-nums">
              {new Date(e.at).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })} · {new Date(e.at).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" })}
            </span>{" "}
            <span className="text-xs font-bold">{KIND_LABEL[e.kind] ?? e.kind}</span> · {e.text}
          </div>
        ))}
        {world.events.length === 0 && <p className="text-sm text-[var(--dim)]">Belum ada apa-apa. Warga pertama yang menulis baris pertama.</p>}
        {world.events.length > 0 && kronik.length === 0 && <p className="text-sm text-[var(--dim)]">Tidak ada peristiwa jenis ini di kronik terbaru — pilih Semua.</p>}
        {kronik.length > kronikShown && (
          <button type="button" className="btn btn-sm btn-ghost mt-2" onClick={() => setKronikShown((n) => n + 20)}>
            Tampilkan lebih banyak peristiwa ({fmt(kronik.length - kronikShown)} lagi)
          </button>
        )}
      </Section>
      </div>
      <div id="dunia-peringkat" style={{ scrollMarginTop: 12 }} className="lg:col-span-2">
        <LeaderboardPanel world={world} onFoundCountry={onFoundCountry} />
      </div>
      <div id="koran" style={{ scrollMarginTop: 12 }} className="lg:col-span-2">
        <KoranPanel world={world} act={act} />
      </div>
    </div>
  );
}
