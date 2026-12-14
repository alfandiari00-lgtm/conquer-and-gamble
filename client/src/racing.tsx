// Balapan (racing) — a full-width Section inside the Kasino tab, between
// the PvP tables and the House floor. Every number and every button
// state comes from the server snapshot (world.racing); the only local
// state is the custom-race form and the one-shot reveal bookkeeping.
// All rules (license, garage, classes, cooldown, pots) are enforced by
// server actions — see server/src/racing.ts.

import { useEffect, useRef, useState } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { Icon } from "./icons";
import { fmt, timeLeft, travelBlockReason, type World } from "./lib";
import { Section, useToken, type Act } from "./panels";

const FIELDS = actionFields<typeof Actions>();

const CLASS_ORDER = ["E", "D", "C", "B", "A"];

function StatLine({ label, value }: { label: string; value: number }) {
  return (
    <span className="flex items-center gap-1 text-xs">
      <span className="text-[var(--dim)]">{label}</span>
      <strong className="tabular-nums">{value}</strong>
    </span>
  );
}

export function RacingSection({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const me = world.me;
  const r = world.racing;
  const nowMs = world.serverNow;

  // ---- custom-race form (in-flight input only; the server re-validates) ----
  const [crName, setCrName] = useState("");
  const [crTrack, setCrTrack] = useState<string>(r.tracks[0]?.id ?? "sentul");
  const [crLaps, setCrLaps] = useState(3);
  const [crFee, setCrFee] = useState(25);
  const [crMax, setCrMax] = useState(4);
  const [crWait, setCrWait] = useState(10);
  const [crError, setCrError] = useState("");
  const [confirmRace, setConfirmRace] = useState<string | null>(null);

  // ---- one-shot reveals (seeded seen-sets: opening the page replays nothing) ----
  const seenResultsRef = useRef<Set<number> | null>(null);
  const [freshResults, setFreshResults] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    const ids = r.results.map((x) => x.raceId);
    if (seenResultsRef.current === null) {
      seenResultsRef.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seenResultsRef.current!.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) seenResultsRef.current.add(id);
    setFreshResults(new Set(fresh));
    const t = setTimeout(() => setFreshResults(new Set()), 1200);
    return () => clearTimeout(t);
  }, [r.results]);

  const prevClassRef = useRef<string | null>(null);
  const [classFlash, setClassFlash] = useState(false);
  useEffect(() => {
    if (prevClassRef.current === null) {
      prevClassRef.current = r.raceClass;
      return;
    }
    const prev = CLASS_ORDER.indexOf(prevClassRef.current);
    const next = CLASS_ORDER.indexOf(r.raceClass);
    prevClassRef.current = r.raceClass;
    if (next <= prev) return;
    setClassFlash(true);
    const t = setTimeout(() => setClassFlash(false), 1400);
    return () => clearTimeout(t);
  }, [r.raceClass]);

  const activeCar = r.cars.find((c) => c.active) ?? null;
  const inRace = r.myActiveRaceId !== null;
  const onCooldown = r.cooldownUntil > nowMs;
  const canRace = r.hasLicense && activeCar !== null;
  const customRaces = r.openRaces.filter((x) => x.kind === "custom");
  const q = r.officialQueue;

  const travelBlocked = me.travel ? travelBlockReason(world, "Balapan dan garasi") : null;
  const licenseBlocked = travelBlocked ?? (me.level < r.licenseMinLevel ? `butuh Level ${r.licenseMinLevel} — kamu Level ${me.level}` : me.gold < r.licenseCost ? `butuh ${r.licenseCost} gold — kurang ${fmt(r.licenseCost - me.gold)} gold` : null);
  const joinBlocked = travelBlocked ?? (!r.hasLicense
    ? "Beli Lisensi Balap dulu"
    : !activeCar
      ? "Belum ada mobil aktif — beli dan turunkan mobil di Garasi dulu"
      : inRace
        ? "Kamu sudah terdaftar di balapan lain yang belum mulai"
        : onCooldown
          ? `Cooldown balapan resmi — tersisa ${timeLeft(r.cooldownUntil, nowMs)}`
          : null);

  return (
    <Section
      icon="raceFlag"
      title="Balapan"
      flavour="Sirkuit resmi bergaya Torn Raceway, sepenuhnya dihitung server: Lisensi Balap seumur hidup, garasi dengan satu mobil aktif, upgrade permanen, kelas E sampai A dari poin balap, dan balapan kustom berpot gold antar warga. Hasil dihitung server saat waktu mulai lewat — tidak ada timer live, balapan diselesaikan pada snapshot pertama setelah waktunya tiba."
    >
      {travelBlocked && (
        <p className="text-sm font-semibold mb-3" style={{ color: "var(--danger)" }}>
          {travelBlocked} Lisensi, garasi, dan ikut/membuat balapan menunggu kamu mendarat; keluar dari antrean balapan tetap bisa dari pesawat.
        </p>
      )}
      {/* ---------- Sub-blok 1: Lisensi & profil pembalap ---------- */}
      <h3 className="font-bold">Lisensi &amp; Profil Pembalap</h3>
      {!r.hasLicense ? (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm text-[var(--dim)]">
            Kamu belum punya Lisensi Balap. Lisensi berharga {fmt(r.licenseCost)} gold, dibeli sekali seumur hidup, dan syaratnya Level {r.licenseMinLevel}+.
            Tanpa lisensi kamu tidak bisa membeli mobil atau ikut balapan apa pun.
          </p>
          {confirmRace === "license" ? (
            <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi beli Lisensi Balap">
              <span className="text-sm font-semibold">Beli Lisensi Balap seumur hidup seharga {fmt(r.licenseCost)} gold? Gold sesudahnya ≈{fmt(me.gold - r.licenseCost)}.</span>
              <button type="button" className="btn btn-gold" onClick={() => { setConfirmRace(null); act(() => api.buyRacingLicense({ token })); }}>Ya, beli lisensi {fmt(r.licenseCost)} gold</button>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmRace(null)}>Batal</button>
            </span>
          ) : (
            <button type="button" className="btn btn-gold" disabled={licenseBlocked !== null} aria-expanded={false} onClick={() => setConfirmRace("license")}>
              Beli Lisensi Balap — {fmt(r.licenseCost)} gold
            </button>
          )}
          {licenseBlocked && <p className="w-full text-sm font-semibold" style={{ color: "var(--danger)" }}>Lisensi belum bisa dibeli: {licenseBlocked}.</p>}
        </div>
      ) : (
        <div className="mt-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-extrabold${classFlash ? " anim-race-class" : ""}`}
              style={{ background: "var(--surface-2)", border: "1px solid var(--gold)", color: "var(--gold-text)" }}
              aria-label={`Kelas balap kamu: Kelas ${r.raceClass}`}
            >
              <Icon name="raceFlag" size={16} /> Kelas {r.raceClass}
            </span>
            <span className="text-sm">
              <strong className="tabular-nums">{fmt(r.racingPoints)}</strong> poin balap
              {r.nextClassAt !== null ? (
                <span className="text-[var(--dim)]"> · kelas berikutnya pada {fmt(r.nextClassAt)} poin (kurang {fmt(r.nextClassAt - r.racingPoints)})</span>
              ) : (
                <span className="text-[var(--dim)]"> · kelas tertinggi</span>
              )}
            </span>
            <span className="text-sm text-[var(--dim)]">
              {fmt(r.racesFinished)} balapan selesai · {fmt(r.racesWon)} kemenangan
            </span>
            {onCooldown && (
              <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>
                Cooldown balapan resmi: tersisa {timeLeft(r.cooldownUntil, nowMs)} (aturan Torn, 15 menit)
              </span>
            )}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className="text-xs font-bold" style={{ minWidth: 86 }}>SKILL BALAP</span>
            <div className="meter flex-1" role="meter" aria-label="Skill balap" aria-valuenow={r.skill} aria-valuemin={0} aria-valuemax={r.skillCap} aria-valuetext={`${r.skill} dari ${r.skillCap}`}>
              <div style={{ transform: `scaleX(${Math.min(1, r.skill / Math.max(1, r.skillCap))})`, background: "var(--gold-bright)", width: "100%" }} />
            </div>
            <span className="tabular-nums text-xs" style={{ minWidth: 64, textAlign: "right" }}>
              {r.skill.toLocaleString("id-ID")} / {r.skillCap}
            </span>
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Pot balapan kustom dibagi 50/30/20 untuk podium; bila hanya 2 finisher, renormalisasi jadi 62,5/37,5. Mobil yang sudah dibeli tidak bisa dijual kembali — tidak ada jalur jual mobil. Kelas naik dari poin balap Balapan Resmi (juara 1/2/3 = 3/2/1 poin): D pada 25, C pada 100, B pada 250, A pada 475 poin. Skill naik setiap balapan selesai — lebih besar di trek panjang, melawan lebih banyak pembalap, dan saat finis di depan; Balapan Resmi memberi skill 2× lipat.
          </p>
        </div>
      )}

      {/* ---------- Sub-blok 2: Garasi ---------- */}
      <h3 className="mt-5 font-bold">Garasi</h3>
      <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {r.catalog.map((car) => {
          const owned = r.cars.some((c) => c.modelKey === car.key);
          const buyBlocked = travelBlocked ?? (!r.hasLicense ? "Beli Lisensi Balap dulu" : owned ? "sudah ada di garasimu — model yang sama tidak bisa dibeli dua kali" : me.gold < car.price ? `gold kurang ${fmt(car.price - me.gold)}` : null);
          return (
            <article key={car.key} className="panel p-3">
              <div className="flex items-center gap-2">
                <span className="text-[var(--gold-text)]"><Icon name="car" size={20} /></span>
                <strong className="leading-tight">{car.name}</strong>
                <span className="flex-1" />
                <span className="font-bold tabular-nums">{fmt(car.price)} gold</span>
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                <StatLine label="Kecepatan" value={car.speed} />
                <StatLine label="Akselerasi" value={car.accel} />
                <StatLine label="Handling" value={car.handling} />
              </div>
              {confirmRace === `buy-${car.key}` ? (
                <span className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi beli ${car.name}`}>
                  <span className="text-sm font-semibold">Beli {car.name} seharga {fmt(car.price)} gold? Gold sesudahnya ≈{fmt(me.gold - car.price)}.</span>
                  <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmRace(null); act(() => api.buyCar({ token, modelKey: car.key as "kijang" | "sedan" | "sportgt" | "garuda" })); }}>Ya, beli {fmt(car.price)} gold</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmRace(null)}>Batal</button>
                </span>
              ) : (
                <button type="button" className="btn btn-sm mt-3" disabled={buyBlocked !== null} aria-expanded={false} onClick={() => setConfirmRace(`buy-${car.key}`)}>
                  Beli mobil ini · {fmt(car.price)} gold
                </button>
              )}
              {buyBlocked && <p className="mt-1 text-xs font-semibold" style={{ color: "var(--danger)" }}>Tidak bisa dibeli: {buyBlocked}.</p>}
            </article>
          );
        })}
      </div>

      {r.cars.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">Garasimu masih kosong — beli mobil pertama di atas{r.hasLicense ? "" : " setelah Lisensi Balap terbeli"}. Mobil pertama yang kamu beli langsung diturunkan (enlist) sebagai mobil aktif.</p>
      ) : (
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {r.cars.map((car) => (
            <article key={car.id} className="panel p-3" style={car.active ? { borderColor: "var(--gold)" } : undefined}>
              <div className="flex items-center gap-2">
                <strong className="leading-tight">{car.name}</strong>
                <span className="flex-1" />
                {car.active ? (
                  <span className="text-xs font-extrabold" style={{ color: "var(--gold-text)" }}>MOBIL AKTIF</span>
                ) : (
                  confirmRace === `enlist-${car.id}` ? (
                    <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi turunkan ${car.name}`}>
                      <span className="text-sm font-semibold">Jadikan {car.name} mobil aktif? Mobil aktif sekarang berganti.</span>
                      <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmRace(null); act(() => api.enlistCar({ token, carId: car.id })); }}>Ya, turunkan</button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmRace(null)}>Batal</button>
                    </span>
                  ) : (
                    <>
                      <button type="button" className="btn btn-sm btn-ghost" disabled={!!me.travel} aria-expanded={false} onClick={() => setConfirmRace(`enlist-${car.id}`)}>
                        Turunkan (enlist)
                      </button>
                      {travelBlocked && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{travelBlocked}</span>}
                    </>
                  )
                )}
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                <StatLine label="Kecepatan" value={car.stats.speed} />
                <StatLine label="Akselerasi" value={car.stats.accel} />
                <StatLine label="Handling" value={car.stats.handling} />
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">
                Mesin Lv{car.engineLv} · Turbo Lv{car.turboLv} · Ban Lv{car.banLv}
              </p>
            </article>
          ))}
        </div>
      )}

      {activeCar && (
        <div className="mt-3 panel p-3">
          <p className="text-sm font-bold">Upgrade — {activeCar.name} (mobil aktif)</p>
          <p className="text-xs text-[var(--dim)]">Setiap level +4 ke stat terkait. Upgrade menempel permanen di mobil dan tidak bisa dilepas (aturan Torn).</p>
          <div className="mt-2 grid gap-2">
            {r.upgradeSlots.map((slot) => {
              const lv = slot.key === "engine" ? activeCar.engineLv : slot.key === "turbo" ? activeCar.turboLv : activeCar.banLv;
              const cost = lv < 3 ? (slot.costs[lv] ?? 0) : 0;
              const blocked = travelBlocked ?? (lv >= 3 ? "sudah Level 3 — maksimum" : me.gold < cost ? `gold kurang ${fmt(cost - me.gold)}` : null);
              return (
                <div key={slot.key} className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-sm" style={{ minWidth: 130 }}>{slot.name} → {slot.stat}</span>
                  <span className="flex gap-1" aria-label={`Level ${lv} dari 3`}>
                    {[1, 2, 3].map((n) => (
                      <span key={n} style={{ width: 18, height: 8, borderRadius: 4, background: n <= lv ? "var(--gold-bright)" : "var(--surface-2)", border: "1px solid var(--border)" }} />
                    ))}
                  </span>
                  <span className="text-sm tabular-nums">Lv{lv}/3</span>
                  <span className="flex-1" />
                  {lv < 3 ? (
                    <>
                      {confirmRace === `upgrade-${slot.key}` ? (
                        <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi upgrade ${slot.name}`}>
                          <span className="text-sm font-semibold">Upgrade {slot.name} {activeCar.name} ke Lv{lv + 1} seharga {fmt(cost)} gold? Permanen, tidak bisa dilepas.</span>
                          <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmRace(null); act(() => api.upgradeCar({ token, slot: slot.key as "engine" | "turbo" | "ban" })); }}>Ya, upgrade {fmt(cost)} gold</button>
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmRace(null)}>Batal</button>
                        </span>
                      ) : (
                        <button type="button" className="btn btn-sm" disabled={blocked !== null} aria-expanded={false} onClick={() => setConfirmRace(`upgrade-${slot.key}`)}>
                          Upgrade ke Lv{lv + 1} — {fmt(cost)} gold
                        </button>
                      )}
                      {blocked && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{blocked}</span>}
                    </>
                  ) : (
                    <span className="text-xs font-semibold text-[var(--dim)]">Maksimum</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ---------- Sub-blok 3: Balapan ---------- */}
      <h3 className="mt-5 font-bold">Balapan</h3>
      <div className="mt-2 grid gap-3 lg:grid-cols-2">
        <article className="panel p-3">
          <div className="flex items-center gap-2">
            <span className="text-[var(--gold-text)]"><Icon name="trophy" size={20} /></span>
            <strong>Balapan Resmi — Kelas {r.raceClass}</strong>
            <span className="flex-1" />
            <span className="text-xs font-bold">GRATIS</span>
          </div>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Hadiah juara 1/2/3: 100/50/25 gold dan 3/2/1 poin balap pada lapangan penuh 6 pembalap — hadiah dan poin diskalakan menurut jumlah pembalap (2 pembalap: 33/16 gold, 1/0 poin). Balapan mulai saat {r.officialMaxRacers} pembalap sekelas terkumpul, atau 10 menit setelah pendaftar pertama bila sudah ada minimal {r.officialMinRacers} pembalap.
            Peluang tabrakan dasar 4% dan berkurang oleh handling mobilmu (minimum 1%) — yang tabrakan finis terakhir.
            Cuaca daerah trek terkunci saat balapan dibuat: Hujan menambah peluang crash +2 poin persen, Badai +4 poin persen (total maks 8%).
          </p>
          {q ? (
            <div className="mt-2 text-sm">
              <p>
                Trek: <strong>{q.trackName}</strong> · {q.entrants.length}/{r.officialMaxRacers} pembalap
                {q.entrants.length >= r.officialMaxRacers ? " · grid penuh — dimulai sekarang" : ` · mulai dalam ${timeLeft(q.startsAt, nowMs)} bila grid tidak penuh lebih dulu`}
              </p>
              <p className="mt-1">Cuaca terkunci: <strong>{q.weather.label}</strong> di {q.weather.regionName} — crash +{q.weather.crashAddPp} poin persen.</p>
              <p className="mt-1 text-[var(--dim)]">{q.entrants.map((e) => e.name ?? "?").join(" · ") || "Belum ada pembalap."}</p>
            </div>
          ) : (
            <p className="mt-2 text-sm text-[var(--dim)]">Antrean Kelas {r.raceClass} sedang kosong — pendaftar pertama membuka antrean baru, server memilih treknya, dan cuaca daerah trek itu terkunci saat itu juga (tampil di sini sebelum pembalap berikutnya bergabung).</p>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {q?.joined ? (
              confirmRace === "leave-official" ? (
                <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi keluar antrean balapan resmi">
                  <span className="text-sm font-semibold">Keluar dari antrean Balapan Resmi? Cooldown 15 menit berlaku — kamu tidak bisa ikut Balapan Resmi selama itu.</span>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => { setConfirmRace(null); act(() => api.leaveOfficialRace({ token })); }}>Ya, keluar — cooldown 15 mnt</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmRace(null)}>Tetap di antrean</button>
                </span>
              ) : (
                <button type="button" className="btn btn-ghost btn-sm" aria-expanded={false} onClick={() => setConfirmRace("leave-official")}>
                  Keluar dari antrean (cooldown 15 mnt berlaku)
                </button>
              )
            ) : (
              <button type="button" className="btn btn-gold btn-sm" disabled={joinBlocked !== null} onClick={() => act(() => api.joinOfficialRace({ token }))}>
                Ikut Balapan Resmi
              </button>
            )}
            {!q?.joined && joinBlocked && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{joinBlocked}.</span>}
          </div>
        </article>

        <article className="panel p-3">
          <div className="flex items-center gap-2">
            <span className="text-[var(--gold-text)]"><Icon name="flag" size={20} /></span>
            <strong>Balapan Kustom</strong>
          </div>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Buat balapanmu sendiri: pot dari biaya masuk semua pembalap dibagi 50/30/20 untuk 3 besar. Balapan kustom tidak memberi poin balap — hanya skill. Bila hanya 1 pembalap saat waktu tunggu habis, balapan batal dan biaya masuk kembali penuh; keluar sebelum mulai juga mengembalikan biaya masuk.
          </p>
          {customRaces.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">Belum ada balapan kustom yang terbuka.</p>
          ) : (
            <div className="mt-2 grid gap-2">
              {customRaces.map((race) => {
                const pot = race.entryFee * race.entrants.length;
                const full = race.entrants.length >= race.maxRacers;
                const joinCustomBlocked = race.joined
                  ? null
                  : travelBlocked
                    ? travelBlocked
                  : !canRace
                    ? !r.hasLicense
                      ? "Beli Lisensi Balap dulu"
                      : "Belum ada mobil aktif"
                    : inRace
                      ? "Kamu sudah terdaftar di balapan lain"
                      : full
                        ? "Balapan sudah penuh"
                        : me.gold < race.entryFee
                          ? `gold kurang ${fmt(race.entryFee - me.gold)}`
                          : null;
                return (
                  <div key={race.id} className="rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <strong className="text-sm">{race.name}</strong>
                      <span className="text-xs text-[var(--dim)]">
                        {race.trackName} · {race.laps} putaran · oleh {race.creatorName ?? "?"} · mulai dalam {timeLeft(race.startsAt, nowMs)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-[var(--dim)]">Cuaca terkunci: <strong style={{ color: "var(--text)" }}>{race.weather.label}</strong> di {race.weather.regionName} — crash +{race.weather.crashAddPp} poin persen.</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                      <span className="tabular-nums">{race.entrants.length}/{race.maxRacers} pembalap</span>
                      <span className="tabular-nums">biaya {fmt(race.entryFee)} gold · pot {fmt(pot)} gold</span>
                      <span className="flex-1" />
                      {race.joined ? (
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.leaveCustomRace({ token }))}>
                          Keluar — kembalikan {fmt(race.entryFee)} gold
                        </button>
                      ) : (
                        <>
                          <button type="button" className="btn btn-sm" disabled={joinCustomBlocked !== null} onClick={() => act(() => api.joinCustomRace({ token, raceId: race.id }))}>
                            Ikut — {fmt(race.entryFee)} gold
                          </button>
                          {joinCustomBlocked && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{joinCustomBlocked}.</span>}
                        </>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-[var(--dim)]">{race.entrants.map((e) => e.name ?? "?").join(" · ")}</p>
                  </div>
                );
              })}
            </div>
          )}

          <form
            className="mt-3 grid gap-2"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              setCrError("");
              if (travelBlocked) { setCrError(travelBlocked); return; }
              if (!r.hasLicense) { setCrError("Beli Lisensi Balap dulu — tanpa lisensi tidak bisa membuat balapan."); return; }
              if (!activeCar) { setCrError("Belum ada mobil aktif — beli dan turunkan mobil di Garasi dulu."); return; }
              if (inRace) { setCrError("Kamu sudah terdaftar di balapan lain yang belum mulai — satu balapan aktif per warga."); return; }
              if (crName.trim().length < 3) { setCrError("Nama balapan butuh minimal 3 karakter."); return; }
              if (me.gold < crFee) { setCrError(`Biaya masuk ${fmt(crFee)} gold — gold kamu kurang ${fmt(crFee - me.gold)}.`); return; }
              act(() => api.createCustomRace({ token, name: crName.trim(), trackId: crTrack as "sentul" | "mandalika" | "bsd" | "ancol" | "surabaya" | "toba", laps: crLaps, entryFee: crFee, maxRacers: crMax, waitMinutes: crWait }));
            }}
          >
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Nama balapan
              <input {...FIELDS.createCustomRace.name} aria-label="Nama balapan kustom" className="field" value={crName} onChange={(e) => setCrName(e.target.value)} placeholder="mis. Duel Senja" />
            </label>
            <div className="flex flex-wrap gap-2">
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Trek
                <select aria-label="Trek balapan kustom" className="field" value={crTrack} onChange={(e) => setCrTrack(e.target.value)}>
                  {r.tracks.map((t) => (
                    <option key={t.id} value={t.id}>{t.name} ({t.regionName}) — {t.km.toLocaleString("id-ID")} km · cuaca {t.weather.label}, crash +{t.weather.crashAddPp} pp</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Putaran
                <input {...FIELDS.createCustomRace.laps} aria-label="Jumlah putaran" type="number" className="field" style={{ width: 90 }} value={crLaps} onChange={(e) => setCrLaps(Number(e.target.value))} />
              </label>
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Maks pembalap
                <input {...FIELDS.createCustomRace.maxRacers} aria-label="Maksimum pembalap" type="number" className="field" style={{ width: 90 }} value={crMax} onChange={(e) => setCrMax(Number(e.target.value))} />
              </label>
            </div>
            {(() => {
              const t = r.tracks.find((x) => x.id === crTrack);
              return t ? (
                <p className="text-xs text-[var(--dim)]">
                  Trek {t.name} berada di {t.regionName}: cuaca hari ini <strong style={{ color: "var(--text)" }}>{t.weather.label}</strong> — crash +{t.weather.crashAddPp} poin persen.
                  Cuaca itu terkunci saat balapan dibuat dan tidak digambar ulang saat hasil dihitung.
                </p>
              ) : null;
            })()}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">Biaya masuk</span>
              {r.customFees.map((f) => (
                <button key={f} type="button" className="chip-tab" aria-pressed={crFee === f} aria-label={`Biaya masuk ${f} gold`} onClick={() => setCrFee(f)}>{fmt(f)} gold</button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">Waktu tunggu</span>
              {r.customWaits.map((w) => (
                <button key={w} type="button" className="chip-tab" aria-pressed={crWait === w} aria-label={`Waktu tunggu ${w} menit`} onClick={() => setCrWait(w)}>{w} mnt</button>
              ))}
            </div>
            {crError && <p role="alert" className="text-sm font-semibold" style={{ color: "var(--danger)" }}>{crError}</p>}
            <div>
              <button type="submit" className="btn btn-gold btn-sm" disabled={!r.hasLicense || !activeCar || inRace || me.gold < crFee || !!me.travel}>
                Buka balapan — daftar dengan {fmt(crFee)} gold
              </button>
              {(!r.hasLicense || !activeCar || inRace || me.gold < crFee) && (
                <span className="ml-2 text-xs font-semibold" style={{ color: "var(--danger)" }}>
                  {!r.hasLicense ? "Beli Lisensi Balap dulu." : !activeCar ? "Belum ada mobil aktif." : inRace ? "Kamu sudah terdaftar di balapan lain." : `Gold kurang ${fmt(crFee - me.gold)}.`}
                </span>
              )}
            </div>
          </form>
        </article>
      </div>

      {/* ---------- Sub-blok 4: Hasil ---------- */}
      <h3 className="mt-5 font-bold">Hasil Balapan Terakhir</h3>
      {r.results.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">Belum ada hasil — 10 balapan terakhirmu yang selesai akan tercatat di sini, lengkap dengan posisi finis, poin, hadiah, dan tabrakan bila ada.</p>
      ) : (
        <div className="mt-2 grid gap-2">
          {r.results.map((res) => (
            <div
              key={res.raceId}
              className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-3 py-2${freshResults.has(res.raceId) ? " anim-race-in" : ""}`}
              style={{ background: "var(--surface-2)", border: `1px solid ${res.position === 1 ? "var(--gold)" : "var(--border)"}` }}
            >
              <span className="tabular-nums font-extrabold" style={{ minWidth: 40, color: res.position <= 3 ? "var(--gold-text)" : "var(--dim)" }}>
                #{res.position}
              </span>
              <span className="font-semibold text-sm">{res.raceName}</span>
              <span className="text-sm text-[var(--dim)]">{res.trackName} · {res.entrants} pembalap · {res.kind === "official" ? "Resmi" : "Kustom"} · cuaca {res.weather.label} di {res.weather.regionName} (crash +{res.weather.crashAddPp} pp)</span>
              {res.crashed && <span className="text-xs font-bold" style={{ color: "var(--danger)" }}>TABRAKAN</span>}
              <span className="flex-1" />
              <span className="text-sm tabular-nums">
                {res.points > 0 ? `+${res.points} poin · ` : ""}{res.gold > 0 ? `+${fmt(res.gold)} gold · ` : ""}skill +{res.skillGain.toLocaleString("id-ID")}
              </span>
              <div className="w-full">
                <div className={`race-lane${freshResults.has(res.raceId) ? " anim-race-run" : ""}`} role="img"
                  aria-label={`Visual finis ${res.raceName}: posisi ${res.position} dari ${res.entrants} pembalap${res.crashed ? ", tabrakan" : ""}. Penanda menunjukkan posisi finis relatif terhadap garis finis.`}>
                  <span className="race-finish" aria-hidden="true" />
                  <span className="race-marker" aria-hidden="true"
                    style={{ left: `${res.entrants <= 1 ? 92 : Math.max(6, 92 - ((res.position - 1) / (res.entrants - 1)) * 80)}%`, background: res.crashed ? "var(--danger)" : undefined, color: res.crashed ? "#fff7f2" : undefined }}>
                    #{res.position}
                  </span>
                </div>
                <p className="mt-1 text-sm text-[var(--dim)]">
                  Finis #{res.position} dari {res.entrants} pembalap{res.position === 1 ? " — menyentuh garis finis pertama" : ""}{res.crashed ? " — tabrakan, finis di belakang" : ""}. Penanda = posisi finis relatif, bukan waktu tempuh.
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}
