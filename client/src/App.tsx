// Parlementer 2D Multiplayer — a server-authoritative shared world.
// The client holds only a session token; every number on screen comes from
// the server snapshot, polled every 2.5 seconds so other citizens' actions
// appear without a reload.

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { Icon, Portrait, type IconName } from "./icons";
import { MapView } from "./MapView";
import { AchievementsPanel, CitizenPanel, CompaniesPanel, KncPanel, MarketPanel, MissionsPanel, PoliticsPanel, WarPanel, WeatherPanel, WorldPanel, type Act } from "./panels";
import { CasinoPanel, GAMES } from "./casino";
import { BUILD_ID, fmt, mmss, timeLeft, REGION_CATALOG, WEATHER_TABLE, ITEM_ORDER, ITEM_NAMES, GATE_SECTIONS, type TravelState, type World } from "./lib";
import { PROVINCES } from "./assets/provinces";

const FIELDS = actionFields<typeof Actions>();

const TOKEN_KEY = "parlementer-token";

function Bar({ icon, label, value, cap, color, title }: { icon: IconName; label: string; value: number; cap: number; color: string; title?: string }) {
  // The number shown is the REAL server value, never silently clipped to
  // the cap: a bar can legitimately sit above its cap (food, courses and
  // consumables add on top), and the tooltip says so when it happens.
  const over = value > cap;
  const fullTitle = over
    ? `${title ?? ""} Nilai sebenarnya ${fmt(value)} dari batas ${fmt(cap)} — kelebihan ${fmt(value - cap)} berasal dari bonus (makanan, kursus, atau barang pakai) dan tetap terpakai; bar hanya berhenti beregenerasi saat mencapai batas.`
    : title;
  return (
    <div className="atlas-resource" title={fullTitle}>
      <span className="flex items-center gap-1 font-bold text-xs">
        <Icon name={icon} size={14} /> {label}
      </span>
      <div className="meter" role="meter" aria-label={label} aria-valuenow={Math.min(value, cap)} aria-valuemin={0} aria-valuemax={cap} aria-valuetext={`${fmt(value)} dari ${fmt(cap)}`}>
        <div style={{ transform: `scaleX(${Math.min(1, value / Math.max(1, cap))})`, background: color, width: "100%" }} />
      </div>
      <span className="atlas-resource-value tabular-nums text-xs">{fmt(value)} / {fmt(cap)}</span>
      {over && <span className="atlas-resource-bonus text-xs">+{fmt(value - cap)} bonus</span>}
    </div>
  );
}

// The casino's table count is derived from the real game lists — the 11
// Player-vs-Com games in the casino module plus the 2 PvP games (QiuQiu,
// Gaple) — so this page can never drift from the lobby it describes.
const CASINO_TABLE_COUNT = GAMES.length + 2;

// Real world preview for the landing: the actual 38 daerah polygons,
// gold exactly where the server says a country is founded (worldStats
// foundedRegionIds), white elsewhere. No invented numbers — the counts
// beside it are the same live snapshot.
function LandingMapPreview({ foundedIds, regionsFounded, regionsTotal }: { foundedIds: string[]; regionsFounded: number; regionsTotal: number }) {
  const founded = new Set(foundedIds);
  const [picked, setPicked] = useState<string | null>(null);
  const pickedProv = PROVINCES.find((pr) => pr.r === picked) ?? null;
  return (
    <figure className="panel atlas-landing-map">
      <svg viewBox="0 0 860 500" className="block w-full" role="img"
        aria-label={`Pratinjau peta dunia bersama: ${regionsFounded} dari ${regionsTotal} daerah sudah emas (negara didirikan), sisanya putih (belum ada negara).`}>
        <rect x="0" y="0" width="860" height="500" fill="#0d2b26" />
        {PROVINCES.map((prov) => (
          <g key={prov.r}>
            {prov.p.map((ring, i) => {
              const pts: string[] = [];
              for (let k = 0; k < ring.length; k += 2) pts.push(`${ring[k]},${ring[k + 1]}`);
              return (
                <polygon key={i} points={pts.join(" ")}
                  fill={founded.has(prov.r) ? "#c9a227" : "#f2eee2"}
                  stroke={picked === prov.r ? "#2f7fc4" : "#24382d"} strokeWidth={picked === prov.r ? 2 : 0.8}
                  style={{ cursor: "pointer" }}
                  onClick={() => setPicked(prov.r)}>
                  <title>{prov.n} — {founded.has(prov.r) ? "emas, sudah ada negara" : "putih, belum ada negara"}</title>
                </polygon>
              );
            })}
          </g>
        ))}
      </svg>
      <figcaption className="px-3 py-2 text-sm text-[var(--dim)]">
        Peta dunia bersama saat ini — <strong style={{ color: "var(--text)" }}>{fmt(regionsFounded)}/{fmt(regionsTotal)} daerah emas</strong> (sudah ada negara), sisanya putih dan menunggu pendiri Level 10.
        {pickedProv
          ? <> Daerah terpilih: <strong style={{ color: "var(--text)" }}>{pickedProv.n}</strong> — {founded.has(pickedProv.r) ? "emas, sudah ada negara di sana." : "putih, belum ada negara."}</>
          : " Ketuk atau arahkan kursor ke daerah mana pun untuk melihat namanya dan status emas/putihnya."}
      </figcaption>
    </figure>
  );
}

function AuthScreen({ onAuth }: { onAuth: (token: string) => void }) {
  const [mode, setMode] = useState<"login" | "register">("register");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<{ field: "name" | "password" | null; text: string }>({ field: null, text: "" });
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error.text) errorRef.current?.focus(); }, [error]);
  const statsQuery = useQuery({
    queryKey: ["worldStats"],
    queryFn: () => api.worldStats({}),
    refetchInterval: 30000,
    retry: false,
  });
  const stats = statsQuery.data;
  const mutation = useMutation({
    mutationFn: async () => (mode === "register" ? await api.register({ name, password }) : await api.login({ name, password })),
    onSuccess: (r) => {
      sessionStorage.setItem(TOKEN_KEY, r.token);
      onAuth(r.token);
    },
    onError: (e) => setError({ field: null, text: e instanceof Error ? e.message : "Terjadi kegagalan — coba lagi." }),
  });
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="atlas-landing">
        <div className="atlas-landing-grid">
          <div className="atlas-intro">
            <p className="atlas-wordmark"><Icon name="flag" size={18} /> Conquer &amp; Gamble</p>
            <h1>Indonesia di tangan para pemain.</h1>
            <p>Dirikan negara, bangun perusahaan, atau menangkan pemilu. Di 38 daerah yang saling terhubung, pemain menentukan siapa yang memimpin dan berapa harga di pasar.</p>
          </div>
          <div id="auth-panel" className="panel atlas-auth">
          <h2 className="text-xl font-extrabold mb-1">Masuk ke dunia bersama</h2>
          <p className="text-sm text-[var(--dim)] mb-4">Daftar warga baru atau masuk dengan wargamu yang sudah ada.</p>
          <div className="flex gap-2 mb-4" role="group" aria-label="Akun">
            <button type="button" aria-pressed={mode === "register"} className="chip-tab" onClick={() => setMode("register")}>Daftar</button>
            <button type="button" aria-pressed={mode === "login"} className="chip-tab" onClick={() => setMode("login")}>Masuk</button>
          </div>
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              setError({ field: null, text: "" });
              if (name.trim().length === 0) { setError({ field: "name", text: "Nama warga wajib diisi — minimal 3 karakter." }); return; }
              if (name.trim().length < 3) { setError({ field: "name", text: "Nama warga butuh minimal 3 karakter." }); return; }
              if (password.length === 0) { setError({ field: "password", text: "Kata sandi wajib diisi." }); return; }
              if (mode === "register" && password.length < 6) { setError({ field: "password", text: "Kata sandi butuh minimal 6 karakter." }); return; }
              mutation.mutate();
            }}
            className="grid gap-3"
          >
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Nama warga
              <input {...FIELDS.register.name} aria-label="Nama warga" aria-describedby="auth-name-hint" aria-invalid={error.field === "name"} className="field" value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" />
              <span id="auth-name-hint" className="text-xs font-normal text-[var(--dim)]">Minimal 3 karakter — nama ini yang dilihat warga lain di peta, pasar, dan meja kasino.</span>
            </label>
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Kata sandi
              <span className="flex gap-2">
                <input {...FIELDS.register.password} aria-label="Kata sandi" aria-describedby="auth-pass-hint" aria-invalid={error.field === "password"} type={showPassword ? "text" : "password"} className="field" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "register" ? "new-password" : "current-password"} />
                <button type="button" className="btn btn-ghost btn-sm shrink-0" aria-pressed={showPassword} aria-label={showPassword ? "Sembunyikan kata sandi" : "Tampilkan kata sandi"} onClick={() => setShowPassword((v) => !v)}>
                  {showPassword ? "Sembunyikan" : "Tampilkan"}
                </button>
              </span>
            </label>
              <span id="auth-pass-hint" className="text-xs font-normal text-[var(--dim)]">{mode === "register" ? "Minimal 6 karakter. Simpan baik-baik — belum ada pemulihan kata sandi di server, jadi kata sandi yang hilang tidak bisa direset." : "Kata sandi wargamu. Belum ada pemulihan kata sandi di server — bila lupa, akun itu tidak bisa dibuka lagi."}</span>
            {error.text && <p ref={errorRef} tabIndex={-1} role="alert" aria-live="assertive" className="text-sm font-semibold" style={{ color: "var(--danger)" }}>{error.text}</p>}
            <button type="submit" className="btn btn-gold" disabled={mutation.isPending}>
              {mutation.isPending ? "Menghubungi server…" : mode === "register" ? "Buat wargaku" : "Masuk"}
            </button>
          </form>
          <p className="mt-3 text-xs text-[var(--dim)]">
            Kata sandi di-hash di server dan tidak pernah disimpan atau ditampilkan dalam bentuk asli. Sesi login hanya tersimpan di tab browser ini (sessionStorage) — menutup tab berarti keluar, dan kamu masuk lagi dengan nama + kata sandi. Gold, chip, dan KNC adalah mata uang permainan fiktif — tidak ada uang asli, tidak ada deposit, di mana pun.
          </p>
          {stats && (
            <div className="mt-4 rounded-lg p-3 text-sm" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }} role="status" aria-label="Dunia bersama saat ini">
              <p className="font-bold">Dunia bersama saat ini</p>
              <p className="mt-1 tabular-nums">
                {fmt(stats.citizens)} warga · {fmt(stats.online)} online · {fmt(stats.countries)} negara · {fmt(stats.regionsFounded)}/{fmt(stats.regionsTotal)} daerah emas · {fmt(stats.companies)} perusahaan · {fmt(stats.tablesOpen)} meja PvP terbuka
              </p>
              <p className="mt-1 text-[var(--dim)]">{stats.regionsFounded === 0 ? "Peta masih putih semua — pendiri Level 10 pertama yang mengecat daerah pertama jadi emas." : "Daerah emas sudah punya negara; daerah putih masih menunggu pendiri Level 10."}</p>
            </div>
          )}
          </div>
          <div className="atlas-world-preview">
            <div className="mb-3">
              {stats ? (
                <>
                <LandingMapPreview foundedIds={stats.foundedRegionIds ?? []} regionsFounded={stats.regionsFounded} regionsTotal={stats.regionsTotal} />
                <p className="mt-2 text-sm text-[var(--dim)]">Legenda: daerah <strong>emas</strong> = sudah ada negara yang didirikan ({fmt(stats.regionsFounded)}/{fmt(stats.regionsTotal)}) · daerah <strong>putih</strong> = belum ada negara, menunggu pendiri Level 10 + 100 gold.</p>
                </>
              ) : (
                <figure className="panel atlas-landing-map">
                  <svg viewBox="0 0 860 500" className="block w-full" role="img" aria-label="Peta dasar Indonesia tanpa status negara">
                    <rect width="860" height="500" fill="var(--cg-sea)" />
                    {PROVINCES.map((province) => (
                      <g key={province.r} fill="#8ba59e" stroke="var(--cg-sea)" strokeWidth="0.9">
                        {province.p.map((ring, index) => <polygon key={index} points={ring.join(" ")} />)}
                      </g>
                    ))}
                  </svg>
                  <figcaption className="px-3 py-2 text-sm text-[var(--dim)]">
                    {statsQuery.isError ? "Peta dasar Indonesia. Status negara belum bisa dimuat dari server." : "Peta dasar Indonesia. Memuat status negara…"}
                  </figcaption>
                </figure>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                ["Satu peta bersama", "38 daerah mulai dari putih. Pendiri Level 10 pertama mengecat satu daerah jadi emas — dengan nama negara pilihannya sendiri. Satukan 5 daerah untuk memenangkan peta."],
                ["Ekonomi pemain murni", "Perusahaan, pasar pemain, order book Bursa Saham, dan tambang KNC — tidak ada NPC yang pernah menetapkan harga."],
                ["Politik 14 hari", "Partai, parlemen, dan presiden dalam siklus pemilu 14 hari yang nyata, plus perang 24 jam yang diputuskan oleh total kerusakan."],
                ["Kasino Nusantara & Balapan", `${CASINO_TABLE_COUNT} meja: PvP QiuQiu dan Gaple sungguhan melawan warga lain, ${GAMES.length} permainan Player-vs-Com dengan tepi rumahnya tercetak di felt — plus Balapan: lisensi, garasi, kelas E–A, dan balapan kustom berpot gold.`],
              ].map(([title, body]) => (
                <div key={title} className="panel p-4">
                  <h2 className="font-bold">{title}</h2>
                  <p className="text-sm text-[var(--dim)] mt-1">{body}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        <section className="mt-12" aria-label="Cara dunia bersama bekerja">
          <h2 className="text-2xl font-extrabold">Cara dunia bersama bekerja</h2>
          <p className="mt-1 text-[var(--dim)]">Tiga langkah dari warga baru menjadi pendiri negara — dan angka dunia saat ini, langsung dari snapshot server:</p>
          <div className="grid gap-3 mt-4 md:grid-cols-3">
            <div className="panel p-4">
              <h3 className="font-bold">1 · Hidupkan wargamu</h3>
              <p className="text-sm text-[var(--dim)] mt-1">Latih di gym, kerja shift kota atau pos ADMIN, selesaikan Misi Harian, dan naik level. Setiap angka — Energi, Nyali, gold, XP — dihitung dan disimpan server, bukan browser-mu.</p>
            </div>
            <div className="panel p-4">
              <h3 className="font-bold">2 · Bangun ekonomi</h3>
              <p className="text-sm text-[var(--dim)] mt-1">Dirikan perusahaan di daerah tempatmu berdiri, produksi barang, jual di pasar pemain, IPO-kan perusahaan Level 5 di Bursa Saham, dan tambang KNC untuk order book kripto antar-pemain.</p>
            </div>
            <div className="panel p-4">
              <h3 className="font-bold">3 · Rebut petanya</h3>
              <p className="text-sm text-[var(--dim)] mt-1">Pada Level 10 + 100 gold, dirikan negara dengan namamu sendiri di daerah putih — daerah itu berubah emas untuk semua pemain. Menangkan pemilu 14 hari, deklarasikan perang 24 jam, dan satukan 5 daerah.</p>
            </div>
          </div>
          <div className="panel mt-3 p-4" role="status" aria-label="Angka dunia saat ini dari server">
            {stats && stats.citizens === 0 ? (
              <p className="text-sm"><strong>Dunia bersama yang masih segar</strong> — belum ada warga terdaftar, ke-38 daerah masih putih, dan belum ada negara atau perusahaan. Warga pertama yang mendaftar (formulir di atas) yang mulai mengisi angka-angka ini: dirikan perusahaan, lalu pada Level 10 + 100 gold cat daerah pertama jadi emas.</p>
            ) : stats ? (
              <p className="text-sm">
                <strong className="tabular-nums">{fmt(stats.citizens)}</strong> warga terdaftar · <strong className="tabular-nums">{fmt(stats.online)}</strong> online sekarang ·{" "}
                <strong className="tabular-nums">{fmt(stats.countries)}</strong> negara didirikan · <strong className="tabular-nums">{fmt(stats.regionsFounded)}/{fmt(stats.regionsTotal)}</strong> daerah sudah emas ·{" "}
                <strong className="tabular-nums">{fmt(stats.companies)}</strong> perusahaan berjalan · <strong className="tabular-nums">{fmt(stats.tablesOpen)}</strong> meja PvP terbuka
                {stats.countries === 0 && <> — <strong>peta masih putih semua</strong>: pendiri Level 10 pertama yang mengecat daerah pertama jadi emas.</>}
              </p>
            ) : (
              <p className="text-sm text-[var(--dim)]">{statsQuery.isError ? "Angka dunia belum bisa dimuat dari server — pendaftaran dan login tetap berjalan." : "Memuat angka dunia dari server…"}</p>
            )}
          </div>
        </section>
        <p className="mt-8 text-xs text-[var(--dim)]">Versi build: {stats?.buildId ?? BUILD_ID} · Conquer & Gamble — dunia bersama server-authoritative.</p>
        <div className="landing-cta mt-4 pb-safe">
          <a href="#auth-panel" className="btn btn-gold w-full text-sm" onClick={(e) => { e.preventDefault(); document.getElementById("auth-panel")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>Ke formulir masuk / daftar</a>
        </div>
      </main>
    </div>
  );
}

type Tab = "map" | "citizen" | "companies" | "market" | "knc" | "politics" | "war" | "casino" | "world";
const TABS: { key: Tab; label: string; icon: IconName }[] = [
  { key: "map", label: "Peta", icon: "flag" },
  { key: "citizen", label: "Warga", icon: "users" },
  { key: "companies", label: "Perusahaan", icon: "factory" },
  { key: "market", label: "Pasar & Bursa", icon: "chart" },
  { key: "knc", label: "KNC", icon: "knc" },
  { key: "politics", label: "Politik", icon: "ballot" },
  { key: "war", label: "Perang", icon: "swords" },
  { key: "casino", label: "Kasino Nusantara", icon: "domino" },
  { key: "world", label: "Dunia", icon: "book" },
];

// Local 1s countdown anchored to the server snapshot (the Pendidikan
// banner pattern): ticks every second without waiting for the 2.5 s
// poll, and re-anchors whenever a fresh snapshot lands.
function useServerNow(serverNow: number, active: boolean): number {
  const [nowMs, setNowMs] = useState(serverNow);
  useEffect(() => {
    setNowMs(serverNow);
    if (!active) return;
    const baseReal = Date.now();
    const iv = window.setInterval(() => setNowMs(serverNow + (Date.now() - baseReal)), 1000);
    return () => window.clearInterval(iv);
  }, [serverNow, active]);
  return nowMs;
}

// Ticking countdown text anchored to the server snapshot (1s local tick,
// re-anchored on every poll) — jail/hospital/travel share it.
function CountdownText({ until, serverNow }: { until: number; serverNow: number }) {
  const nowMs = useServerNow(serverNow, true);
  const left = until - nowMs;
  if (left <= 0) return <span className="tabular-nums">berakhir — menyinkronkan…</span>;
  return <span className="tabular-nums">{mmss(left)}</span>;
}

// Perjalanan Dalam Transit — compact status strip under the header, on
// every tab, only while airborne. The ticking text is aria-live="off";
// screen readers get coarse polite announcements only (departed, about
// one minute left, arrived — the arrival notice lives in GameShell).
function TravelStrip({ travel, serverNow }: { travel: TravelState; serverNow: number }) {
  const nowMs = useServerNow(serverNow, true);
  const left = travel.endsAt - nowMs;
  const coarse = left <= 0
    ? `Tiba di ${travel.toName} — menyinkronkan…`
    : left <= 65_000
      ? `Sekitar satu menit lagi tiba di ${travel.toName}.`
      : `Berangkat menuju ${travel.toName}.`;
  return (
    <div key={`${travel.startedAt}-${travel.endsAt}`} className="anim-travel-in mx-3 sm:mx-4 mt-2 rounded-lg px-3 py-2 text-sm font-semibold flex flex-wrap items-center gap-x-2 gap-y-0.5"
      style={{ background: "var(--surface-2)", border: "2px solid var(--gold)" }}>
      <Icon name="plane" size={15} />
      <span aria-live="off">
        {left <= 0
          ? <>Tiba di {travel.toName} — menyinkronkan…</>
          : <>Menuju {travel.toName} · tiba dalam <span className="tabular-nums">{mmss(left)}</span></>}
      </span>
      <span className="font-normal text-[var(--dim)]">dari {travel.fromName} · akses jarak jauh tetap bisa, aksi fisik menunggu mendarat</span>
      <span className="sr-only" role="status" aria-live="polite">{coarse}</span>
    </div>
  );
}

// Perjalanan Dalam Transit — the flight panel on the Peta tab. Blocked vs
// remote lists mirror the server gates exactly (assertGrounded call sites
// in server/src/actions.ts); education is remote (studyCourse has no
// grounded gate — verified against the server).
function TravelPanel({ travel, serverNow }: { travel: TravelState; serverNow: number }) {
  const nowMs = useServerNow(serverNow, true);
  const total = Math.max(1, travel.endsAt - travel.startedAt);
  const doneMs = Math.min(total, Math.max(0, nowMs - travel.startedAt));
  const pct = Math.round((doneMs / total) * 100);
  const left = travel.endsAt - nowMs;
  return (
    <section key={`${travel.startedAt}-${travel.endsAt}`} className="panel anim-travel-in p-4" aria-label="Perjalanan">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-lg font-bold flex items-center gap-2"><Icon name="plane" size={17} /> Terbang dari {travel.fromName} menuju {travel.toName}</h2>
        <span className="text-2xl font-extrabold tabular-nums" aria-live="off">{left <= 0 ? "Tiba — menyinkronkan…" : mmss(left)}</span>
        <span className="text-sm text-[var(--dim)]">{left <= 0 ? "mendarat, menunggu snapshot server berikutnya" : `tiba dalam ${mmss(left)}`} · durasi {travel.durationMinutes} menit (terkunci saat berangkat) · jarak ~{fmt(travel.distanceKm)} km</span>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <div className="meter flex-1" role="meter" aria-label={`Progres penerbangan menuju ${travel.toName}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-valuetext={`${pct}% — ${left <= 0 ? "tiba, menyinkronkan" : `tiba dalam ${mmss(left)}`}`}>
          <div style={{ transform: `scaleX(${doneMs / total})`, background: "var(--gold)", width: "100%" }} />
        </div>
        <span className="tabular-nums text-xs shrink-0">{pct}%</span>
      </div>
      <p className="text-sm text-[var(--dim)] mt-2">
        Cuaca tujuan terkunci saat berangkat: <strong style={{ color: "var(--text)" }}>{travel.weather.label}</strong> di {travel.toName} · tarif yang dibayar:{" "}
        <strong style={{ color: "var(--text)" }}>{travel.fareType === "tiket" ? "1 Tiket" : `${fmt(travel.fareAmount)} gold`}</strong>.
        Kamu tiba otomatis begitu hitung mundurnya habis — penerbangan tidak bisa dibatalkan, dialihkan, atau didaratkan lebih awal, dan tidak ada masa tenggang setelah mendarat: kekebalan serangan berakhir saat itu juga.
      </p>
      <div className="grid gap-2 mt-3 sm:grid-cols-2 text-sm">
        <p className="rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
          <strong>Tidak bisa selama terbang (aksi fisik):</strong> terbang lagi, menyerang warga, diserang warga (kamu imun), kerja (perusahaan/ADMIN/kota), ambil pos ADMIN, melamar kerja, gym/latihan, kejahatan, menyerang front perang, mendukung pemberontakan, membebaskan warga dari penjara, ikut atau membuka Balapan (termasuk lisensi, beli/turunkan/upgrade mobil), mendirikan negara/perusahaan, ambil kewarganegaraan.
        </p>
        <p className="rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>
          <strong>Tetap bisa — akses jarak jauh:</strong> Koran, memilih dalam pemilu, deklarasi Perang Partai, pakai barang, klaim misi, pendidikan, dan membatalkan order/tawaran yang menahan escrowmu. Kasino dan ekonomi (Pasar, Bursa, KNC, Perdagangan, Properti, perusahaan) tertutup selama terbang.</p>
      </div>
    </section>
  );
}

function GameShell({ token, onLogout }: { token: string; onLogout: () => void }) {
  const queryClient = useQueryClient();
  const navRef = useRef<HTMLElement>(null);
  const [tab, setTab] = useState<Tab>("map");
  const [selectedRegion, setSelectedRegion] = useState<string | null>(null);
  // Flight payment choice (only offered when both Tiket and gold can
  // pay); null = the old default, Tiket first.
  const [payWith, setPayWith] = useState<"tiket" | "gold" | null>(null);
  // "Tawar dagang" from the Warga tab: the citizen pre-filled as the
  // Perdagangan counterparty when the Pasar & Bursa tab opens.
  const [tradePreset, setTradePreset] = useState<number | null>(null);
  const [racingSignal, setRacingSignal] = useState(0);
  const goAnchor = (nextTab: Tab, anchorId: string) => {
    setTab(nextTab);
    setNotice(null);
    window.setTimeout(() => document.getElementById(anchorId)?.scrollIntoView({ behavior: "smooth", block: "start" }), 90);
  };
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [confirmMap, setConfirmMap] = useState<string | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [confirmFlight, setConfirmFlight] = useState<string | null>(null);
  // Casino reveal wallet freeze: while a reveal plays, header gold/chip show
  // the pre-bet snapshot captured at the click — the 2.5s poll must not spoil
  // the outcome. At rest (frozenWallet null) header == server exactly.
  const [frozenWallet, setFrozenWallet] = useState<{ gold: number; chips: number } | null>(null);
  const meRef = useRef<{ gold: number; chips: number } | null>(null);
  // Poll pauses while the browser tab is hidden (no unconditional full
  // refetch in the background) and resumes the moment it is visible again.
  const [docVisible, setDocVisible] = useState<boolean>(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const onVis = () => setDocVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  // "Tab lain ›" renders ONLY when the tab strip actually overflows, and
  // reports how many tabs are still out of view.
  const [navOverflow, setNavOverflow] = useState(false);
  const [navRemaining, setNavRemaining] = useState(0);
  const measureNav = () => {
    const nav = navRef.current;
    if (!nav) return;
    const over = nav.scrollWidth > nav.clientWidth + 1;
    setNavOverflow(over);
    if (!over) { setNavRemaining(0); return; }
    const viewRight = nav.scrollLeft + nav.clientWidth;
    let rem = 0;
    for (const child of Array.from(nav.children) as HTMLElement[]) {
      if (child.offsetLeft + child.offsetWidth > viewRight + 4) rem += 1;
    }
    setNavRemaining(rem);
  };
  useEffect(() => {
    measureNav();
    window.addEventListener("resize", measureNav);
    return () => window.removeEventListener("resize", measureNav);
  });

  const worldQuery = useQuery({
    queryKey: ["world", token],
    queryFn: async () => {
      // Catalog delta (Run 24): after the first full snapshot the
      // client sends its catalog version and merges the static
      // catalogs (achievements/education/racing/property/weather
      // table) from cache instead of re-downloading them every poll.
      const cacheSlot = (globalThis as { __catalogCache?: { token: string; buildId: string; world: World } }).__catalogCache;
      const cache = cacheSlot && cacheSlot.token === token && cacheSlot.buildId === BUILD_ID ? cacheSlot.world : undefined;
      const fresh = (await api.getWorld(cache ? { token, catalogVersion: BUILD_ID, playersHash: cache.playersHash, companiesHash: cache.companiesHash, listingsHash: cache.listingsHash, educationHash: cache.education.hash, regionsHash: cache.regionsHash, leaderboardHash: cache.leaderboardHash, eventsHash: cache.eventsHash, achievementsHash: cache.achievements.hash, sectionHashes: cache.sectionHashes } : { token })) as unknown as World;
      // Run54 (report 01 B1): whole-snapshot out-of-order guard. A
      // poll that started earlier but arrived later must not roll
      // back me/countries/parties or overwrite the delta section
      // hashes with older ones (hash poison held sections stale
      // through the 30s resync cooldown). Per-section seq guards
      // below remain as defence in depth.
      if (cache && fresh.snapshotSeq !== undefined && cache.snapshotSeq !== undefined && fresh.snapshotSeq < cache.snapshotSeq) return cache;
      if (!cache) {
        // Run47 first load: regions + listings ship as tuples even
        // without a cache; decode from the bundled catalogs.
        const WKEYS = ["cerah", "berawan", "hujan", "badai"];
        const DURPCT: Record<string, number> = { cerah: -20, berawan: 0, hujan: 25, badai: 50 };
        fresh.regions = (fresh.regions as unknown[]).map((raw, i) => {
          if (!Array.isArray(raw)) return raw as World["regions"][number];
          const idx = Number(raw[0] ?? i);
          const base = REGION_CATALOG[idx] ?? REGION_CATALOG[0]!;
          const packed = Number(raw[1] ?? 0);
          const countryId = packed % 4096 || null;
          const wkey = WKEYS[Math.floor(packed / 4096) % 8] ?? "berawan";
          const fkey = WKEYS[Math.floor(packed / 32768) % 8] ?? "berawan";
          const wdef = WEATHER_TABLE.find((w) => w.key === wkey);
          const fdef = WEATHER_TABLE.find((w) => w.key === fkey);
          const country = fresh.countries.find((x) => x.id === countryId);
          const dist = Number(raw[5] ?? 0);
          return {
            id: base.id, name: base.name, deposit: base.deposit,
            countryId, countryName: country?.name ?? null, countryColor: country?.color ?? null,
            rebellionPoints: Number(raw[2] ?? 0), shieldUntil: Number(raw[3] ?? 0),
            citizensHere: Number(raw[4] ?? 0),
            weather: { key: wkey, label: wdef?.label ?? wkey, travelGold: wdef?.travelGold ?? 5, tomorrowLabel: fdef?.label ?? fkey, productionPct: wdef?.productionPct ?? 0, warPct: wdef?.warPct ?? 0 },
            travelEstimate: dist > 0 ? { distanceKm: dist, baseMinutes: Math.max(2, Math.min(12, Math.round(2 + dist / 400))), durationMinutes: Number(raw[6] ?? 0), weatherKey: wkey, weatherPct: DURPCT[wkey] ?? 0 } : null,
          } as World["regions"][number];
        });
        // Run51 first load: players + companies also ship as slim
        // tuples (sparse idDelta/owner-dictionary when it shrinks);
        // decode here from bundled catalogs + me private overlay.
        fresh.players = (fresh.players as unknown[]).map((raw) => {
          if (!Array.isArray(raw)) return raw as World["players"][number];
          const [id, name, level, regionId, countryId, partyId, online, traveling, jailed, hospital, jailedUntil, hospitalUntil, totalStats] = raw as [number, string, number, string, number | null, number | null, number, number, number, number, number, number, number];
          return { id, name, level, regionId, countryId, partyId, gold: id === fresh.me.id ? fresh.me.gold : null, regionName: regionId ? REGION_CATALOG.find((r) => r.id === regionId)?.name ?? regionId : "Dalam perjalanan", partyName: fresh.parties.find((pt) => pt.id === partyId)?.name ?? null, online: online === 1, traveling: traveling === 1, travelingTo: id === fresh.me.id ? (fresh.me.travel?.toName ?? null) : null, jailed: jailed === 1, hospital: hospital === 1, jailedUntil, hospitalUntil, totalStats } as World["players"][number];
        });
        fresh.companies = (() => {
          const KIND_ORDER = ["tambang", "pabrik", "ringan", "berat"];
          const PRODUCT_ORDER = ["gandum", "kapas", "kayu", "besi", "batubara", "tembaga", "minyak", "roti", "tiket", "listrik", "bahanbangunan", "bahanbakar", "elektronik", "senjata", "drone", "kapal"];
          let acc = 0;
          const sparse = fresh.companiesFull !== false && fresh.companiesOwners !== undefined;
          return (fresh.companies as unknown[]).map((raw0) => {
            if (!Array.isArray(raw0)) return raw0 as World["companies"][number];
            let raw = raw0 as unknown[];
            if (sparse) { acc += Number(raw[0] ?? 0); const owner = fresh.companiesOwners ? (fresh.companiesOwners[Number(raw[1] ?? 0)] ?? 0) : Number(raw[1] ?? 0); raw = [acc, owner, ...raw.slice(2)]; }
            const packed = Number(raw[2] ?? 0);
            const region = fresh.regions[packed % 64];
            const kind = KIND_ORDER[Math.floor(packed / 64) % 8] ?? "tambang";
            const level = Math.floor(packed / 512) % 32;
            const product = PRODUCT_ORDER[Math.floor(packed / 16384) % 32] ?? "gandum";
            const ipo = Math.floor(packed / 524288) % 2 === 1;
            const sharesCode = Math.floor(packed / 4194304);
            const packed2 = Number(raw[10] ?? 0);
            const id = Number(raw[0]); const ownerId = Number(raw[1]);
            const priv = (fresh.me as unknown as { companyPrivate?: Record<string, unknown[]> }).companyPrivate?.[String(id)];
            const hold = (fresh.me as unknown as { holderPrivate?: Record<string, unknown[]> }).holderPrivate?.[String(id)];
            const bt = hold?.[1] as unknown[] | null | undefined;
            const myEligibleShares = ipo ? Number(hold?.[0] ?? 0) : null;
            const dividendPoolTotal = ipo ? Number(raw[4] ?? 0) : null;
            return {
              id, ownerId, ownerName: fresh.players.find((pl) => pl.id === ownerId)?.name ?? null,
              name: String(raw[9] ?? ""), kind, product, productName: ITEM_NAMES[product] ?? product,
              regionId: region?.id ?? "", regionName: region?.name ?? "",
              weather: { label: region?.weather.label ?? "", productionPct: region?.weather.productionPct ?? 0 },
              level, exp: Number(raw[3] ?? 0), ipo, sharesTotal: sharesCode === 0 ? 0 : sharesCode === 1 ? 1000 : sharesCode - 1,
              poolSharePct: [0, 15, 30, 50][Math.floor(packed / 1048576) % 4] ?? 0,
              dividendPoolTotal, profitPool: dividendPoolTotal,
              dividendPerShare: ipo ? Math.round(((dividendPoolTotal ?? 0) / (sharesCode === 1 ? 1000 : Math.max(1, sharesCode - 1))) * 100) / 100 : null,
              lastPrice: Number(raw[5] ?? 0) || null, lastPriceQty: Number(raw[6] ?? 0) || null, lastPriceAt: null,
              bestBid: Number(raw[7] ?? 0) || null, bestAsk: Number(raw[8] ?? 0) || null,
              employees: packed2 % 32, bidDepth: Math.floor(packed2 / 32) % 16, askDepth: Math.floor(packed2 / 512) % 16,
              stock: priv ? (priv[0] as number | null) : (ownerId === fresh.me.id ? 0 : null),
              vaultGold: priv ? (priv[1] as number | null) : (ownerId === fresh.me.id ? 0 : null),
              benefitReserve: priv ? (priv[2] as number | null) : (ownerId === fresh.me.id && ipo ? 0 : null),
              poolCarry: priv ? (priv[3] as number | null) : (ownerId === fresh.me.id ? 0 : null),
              prodCarry: priv ? (priv[4] as number | null) : null,
              inputs: priv ? (priv[5] as Record<string, number>) : {},
              employeeRoster: priv ? (priv[6] as World["companies"][number]["employeeRoster"]) : [],
              mySharesTotal: (fresh.me as unknown as { myShares?: Record<string, number> }).myShares?.[String(id)] ?? 0,
              myEligibleShares,
              myDividendEstimate: ipo ? Math.floor(((dividendPoolTotal ?? 0) * (myEligibleShares ?? 0)) / (sharesCode === 1 ? 1000 : Math.max(1, sharesCode - 1))) : null,
              benefit: Array.isArray(bt) ? { ownerExcluded: bt[0] === 1, freeShares: Number(bt[1] ?? 0), blocks: Number(bt[2] ?? 0), daysHeld: Number(bt[3] ?? 0), daysTotal: 3, nextPayoutGold: Number(bt[4] ?? 0), payoutAt: (bt[5] as number | null) ?? null, dueGold: Number(bt[6] ?? 0) } : null,
              priceHistory: [],
              recipeInputs: ({ roti: { gandum: 8 }, senjata: { besi: 8 }, tiket: { minyak: 20 }, listrik: { batubara: 2 }, bahanbangunan: { besi: 4, kayu: 4 }, bahanbakar: { batubara: 4, minyak: 4 }, elektronik: { tembaga: 4, kapas: 4 }, drone: { elektronik: 2, bahanbangunan: 1, bahanbakar: 1 }, kapal: { bahanbangunan: 2, bahanbakar: 1, elektronik: 1 } } as Record<string, Record<string, number>>)[product] ?? {},
              floorPrice: ({ gandum: 1, kapas: 1, kayu: 1, besi: 1, batubara: 1, tembaga: 1, minyak: 1, roti: 12, senjata: 12, tiket: 25, listrik: 3, bahanbangunan: 12, bahanbakar: 12, elektronik: 12, drone: 60, kapal: 60 } as Record<string, number>)[product] ?? 1,
              unitsPerBlock: product === "listrik" ? 4 : ["roti", "senjata", "tiket", "bahanbangunan", "bahanbakar", "elektronik", "drone", "kapal"].includes(product) ? 1 : 2,
              upgradeNext: { level: level + 1, goldCost: 15 * (level + 1), besiBurn: Math.round(18 * Math.pow(level, 1.5)), expNeeded: Math.round((kind === "tambang" ? 200 : 275) * Math.pow(level, 1.5)) },
            } as unknown as World["companies"][number];
          });
        })();
        fresh.listings = (() => {
          let acc = 0;
          const sparse = fresh.listingsFull !== false && fresh.listingsSellers !== undefined;
          return (fresh.listings as unknown[]).map((raw0) => {
            if (!Array.isArray(raw0)) return raw0 as World["listings"][number];
            let raw = raw0 as unknown[];
            if (sparse) { acc += Number(raw[0] ?? 0); const seller = fresh.listingsSellers ? (fresh.listingsSellers[Number(raw[1] ?? 0)] ?? 0) : Number(raw[1] ?? 0); raw = [acc, seller, ...raw.slice(2)]; }
            const item = ITEM_ORDER[Number(raw[2] ?? 0)] ?? "besi";
            return { id: Number(raw[0]), sellerId: Number(raw[1]), sellerName: fresh.players.find((pl) => pl.id === Number(raw[1]))?.name ?? null, item, itemName: ITEM_NAMES[item] ?? item, qty: Number(raw[3] ?? 0), priceGold: Number(raw[4] ?? 0), expiresAt: Number(raw[5] ?? 0) * 1000, mine: Number(raw[1]) === fresh.me.id } as World["listings"][number];
          });
        })();
        (globalThis as { __catalogCache?: { token: string; buildId: string; world: World } }).__catalogCache = { token, buildId: BUILD_ID, world: fresh };
        return fresh;
      }
      // Run47 idle-section gate: gated sections arrive [] / {} and
      // are byte-identical to cache — restore before transforms.
      GATE_SECTIONS.forEach((k, i) => {
        if ((fresh.gatedMask ?? 0) & (1 << i)) {
          (fresh as unknown as Record<string, unknown>)[k] = (cache as unknown as Record<string, unknown>)[k];
        }
      });
      fresh.sectionHashes = { ...cache.sectionHashes, ...fresh.sectionHashes };
      // Run 32 payload: delta blanks derivable names — restore from
      // fresh players/parties + cached regions/companies.
      // Run36: delta players are tuples, or [] when playersHash
      // matched (roster unchanged — keep cached roster).
      // Run37: playersFull=false means per-citizen delta tuples +
      // tombstones (playersRemoved) against the cached roster.
      const decodedDelta: World["players"] = (fresh.players as unknown[]).map((raw) => {
            if (!Array.isArray(raw)) return raw as World["players"][number];
            const [id, name, level, regionId, countryId, partyId, online, traveling, jailed, hospital, jailedUntil, hospitalUntil, totalStats] = raw as [number, string, number, string, number | null, number | null, number, number, number, number, number, number, number];
            return {
              id, name, level, regionId, countryId, partyId,
              gold: id === fresh.me.id ? fresh.me.gold : null,
              regionName: "", partyName: null,
              online: online === 1, traveling: traveling === 1,
              travelingTo: id === fresh.me.id ? (fresh.me.travel?.toName ?? null) : null,
              jailed: jailed === 1, hospital: hospital === 1, jailedUntil, hospitalUntil, totalStats,
            };
          });
      const decodedPlayers: World["players"] = fresh.playersFull === false
        ? (() => { const byId = new Map(cache.players.map((pl) => [pl.id, pl])); for (const id of fresh.playersRemoved ?? []) byId.delete(id); for (const pl of decodedDelta) byId.set(pl.id, pl); return [...byId.values()]; })()
        : decodedDelta;
      // Run38 merge guard: an out-of-order older poll (seq below the
      // cached roster's) must never roll the roster backwards.
      const staleSeq = (fresh.playersSeq ?? 0) < (cache.playersSeq ?? 0);
      const effectivePlayers = staleSeq ? cache.players : decodedPlayers;
      const nameById = new Map(effectivePlayers.map((pl) => [pl.id, pl.name]));
      const partyNameById = new Map(fresh.parties.map((pt) => [pt.id, pt.name]));
      const regionNameById = new Map(cache.regions.map((r) => [r.id, r.name]));
      const merged: World = {
        ...fresh,
        players: effectivePlayers.map((pl) => ({
          ...pl,
          regionName: pl.regionName || (pl.regionId ? regionNameById.get(pl.regionId) ?? pl.regionId : "Dalam perjalanan"),
          partyName: pl.partyName ?? (pl.partyId ? partyNameById.get(pl.partyId) ?? null : null),
        })),
        countries: fresh.countries.map((c) => ({
          ...c,
          founderName: c.founderName ?? nameById.get(c.founderId) ?? null,
          presidentName: c.presidentName ?? nameById.get(c.presidentId) ?? null,
          ministers: {
            economy: c.ministers.economy ?? (c.ministerIds.economy ? nameById.get(c.ministerIds.economy) ?? null : null),
            foreign: c.ministers.foreign ?? (c.ministerIds.foreign ? nameById.get(c.ministerIds.foreign) ?? null : null),
            interior: c.ministers.interior ?? (c.ministerIds.interior ? nameById.get(c.ministerIds.interior) ?? null : null),
            defense: c.ministers.defense ?? (c.ministerIds.defense ? nameById.get(c.ministerIds.defense) ?? null : null),
          },
        })),
        parties: fresh.parties.map((pt) => ({ ...pt, leaderName: pt.leaderName ?? nameById.get(pt.leaderId) ?? null })),
        holdings: fresh.holdings.map((h) => ({ ...h, citizenName: h.citizenName ?? nameById.get(h.citizenId) ?? null })),
        // Run46 regions row-delta: tuples [idx, packedRegion,
        // rebellionPoints, shieldUntil, citizensHere, distanceKm,
        // durationMinutes]; packedRegion = countryId +
        // 4096*weatherCode + 32768*forecastCode. Changed rows only
        // (regionsFull=false) merge by idx into the cached 38;
        // labels/travelGold/pcts derive from the weather table by
        // server code — never from a stale pct.
        regions: (() => {
          const WKEYS = ["cerah", "berawan", "hujan", "badai"];
          const DURPCT: Record<string, number> = { cerah: -20, berawan: 0, hujan: 25, badai: 50 };
          const decode = (raw: unknown, idxHint: number): World["regions"][number] => {
            if (!Array.isArray(raw)) return raw as World["regions"][number];
            const idx = Number(raw[0] ?? idxHint);
            const base = cache.regions[idx] ?? cache.regions[0]!;
            const packed = Number(raw[1] ?? 0);
            const countryId = packed % 4096 || null;
            const wkey = WKEYS[Math.floor(packed / 4096) % 8] ?? "berawan";
            const fkey = WKEYS[Math.floor(packed / 32768) % 8] ?? "berawan";
            const wdef = cache.weather.table.find((w) => w.key === wkey);
            const fdef = cache.weather.table.find((w) => w.key === fkey);
            const country = fresh.countries.find((x) => x.id === countryId);
            const dist = Number(raw[5] ?? 0);
            return {
              ...base,
              countryId,
              countryName: country?.name ?? null,
              countryColor: country?.color ?? null,
              rebellionPoints: Number(raw[2] ?? 0),
              shieldUntil: Number(raw[3] ?? 0),
              citizensHere: Number(raw[4] ?? 0),
              weather: {
                key: wkey,
                label: wdef?.label ?? wkey,
                travelGold: wdef?.travelGold ?? base.weather.travelGold,
                tomorrowLabel: fdef?.label ?? fkey,
                productionPct: wdef?.productionPct ?? 0,
                warPct: wdef?.warPct ?? 0,
              },
              travelEstimate: dist > 0 ? {
                distanceKm: dist,
                baseMinutes: Math.max(2, Math.min(12, Math.round(2 + dist / 400))),
                durationMinutes: Number(raw[6] ?? 0),
                weatherKey: wkey,
                weatherPct: DURPCT[wkey] ?? 0,
              } : null,
            };
          };
          if ((fresh as { regionsFull?: boolean }).regionsFull === false) {
            if (((fresh as { regionsSeq?: number }).regionsSeq ?? 0) < ((cache as { regionsSeq?: number }).regionsSeq ?? 0)) return cache.regions;
            const mergedRegions = [...cache.regions];
            for (const raw of fresh.regions as unknown[]) {
              if (Array.isArray(raw)) mergedRegions[Number(raw[0])] = decode(raw, Number(raw[0]));
            }
            return mergedRegions;
          }
          return (fresh.regions as unknown[]).map((raw, i) => decode(raw, i));
        })(),
        weather: { ...fresh.weather, table: fresh.weather.table.length ? fresh.weather.table : cache.weather.table },
        achievements: fresh.achievements.unchanged ? cache.achievements : {
          ...fresh.achievements,
          categories: fresh.achievements.categories.length ? fresh.achievements.categories : cache.achievements.categories,
          list: cache.achievements.list.map((c) => {
            const a = fresh.achievements.list.find((x) => x.id === c.id);
            return a ? { ...c, progress: a.progress, earned: a.earned, earnedAt: a.earnedAt, rarityPct: a.rarityPct, rarityTier: a.rarityTier } : { ...c, progress: 0, earned: false, earnedAt: 0 };
          }),
        },
        education: (fresh.education as { unchanged?: boolean }).unchanged ? cache.education : {
          ...fresh.education,
          // Run38 delta tuples [stateCode, endsAt, graduatedAt] in
          // catalog order; catalog fields restored from cache.
          tracks: fresh.education.tracks.map((t) => {
            const ct = cache.education.tracks.find((x) => x.key === t.key);
            const rawCourses = t.courses as unknown[];
            return { key: t.key, name: ct?.name ?? "", totalPerk: ct?.totalPerk ?? "", completed: t.completed, courses: rawCourses.map((raw, i) => {
              const cc = ct?.courses[i];
              if (Array.isArray(raw)) {
                const state = (["lulus", "belajar", "terkunci", "tersedia"] as const)[Number(raw[0] ?? 3)] ?? "tersedia";
                return { ...(cc ?? { key: "", name: "", tier: "", tierLabel: "", gold: 0, energy: 0, durationMinutes: 0, xp: 0, perk: "", prerequisiteName: null }), state, endsAt: (raw[1] as number | null) ?? null, graduatedAt: (raw[2] as number | null) ?? null, prerequisiteName: state === "terkunci" ? cc?.prerequisiteName ?? null : null };
              }
              const c = raw as World["education"]["tracks"][number]["courses"][number];
              const found = ct?.courses.find((x) => x.key === c.key);
              return found && !c.name ? { ...c, name: found.name, perk: found.perk, durationMinutes: found.durationMinutes, energy: found.energy, gold: found.gold, xp: found.xp, tierLabel: found.tierLabel, prerequisiteName: found.prerequisiteName } : c;
            }) };
          }),
        },
        // Run38 leaderboard tuples [id, value, detail?] + mine tuple;
        // names resolved from players/countries/parties, constant
        // details rebuilt. Tombstoned ids keep a placeholder name.
        leaderboard: Object.keys(fresh.leaderboard).length === 0 ? cache.leaderboard : Object.fromEntries(Object.entries(fresh.leaderboard).map(([k, board]) => {
          const b = board as unknown as { top: unknown[]; mine: unknown };
          const nameFor = (id: number) => k === "countries" ? fresh.countries.find((c) => c.id === id)?.name ?? `Negara #${id}`
            : k === "parties" ? (() => { const pt = fresh.parties.find((x) => x.id === id); return pt ? `${pt.name} [${pt.abbr}]` : `Partai #${id}`; })()
            : nameById.get(id) ?? cache.players.find((pl) => pl.id === id)?.name ?? `Warga #${id}`;
          const detailFor = (detail: unknown) => typeof detail === "string" ? detail
            : typeof detail === "number" ? k === "level" ? `${detail} XP` : k === "military" ? `${detail} blok serangan dikerahkan` : String(detail)
            : k === "casino" ? "net ronde menang" : k === "wealth" ? "kekayaan bersih"
            : k === "achievements" ? `dari ${(board as { total?: number }).total ?? 45} pencapaian`
            : k === "racing" ? "belum punya Lisensi Balap"
            : k === "military" ? "0 blok serangan dikerahkan" : "";
          return [k, { ...(board as object), top: b.top.map((raw, i) => Array.isArray(raw) ? { rank: i + 1, id: Number(raw[0]), name: nameFor(Number(raw[0])), value: Number(raw[1]), detail: detailFor(raw[2]) } : raw),
            mine: Array.isArray(b.mine) ? { rank: Number(b.mine[0]), name: nameFor(fresh.me.id), value: Number(b.mine[1]), detail: detailFor(b.mine[2]) } : b.mine }];
        })) as unknown as World["leaderboard"],
        // Run42: events changed-only — empty means unchanged, keep cache.
        events: fresh.events.length === 0 ? cache.events : fresh.events.map((e) => ({ ...e, at: typeof e.at === "number" ? new Date(e.at).toISOString() : e.at })),
        adminPosts: fresh.adminPosts.map((p) => ({ ...p, title: p.title || cache.adminPosts.find((x) => x.key === p.key)?.title || p.key })),
        missions: { ...fresh.missions, list: fresh.missions.list.map((m) => ({ ...m, desc: m.desc || cache.missions.list.find((x) => x.key === m.key)?.desc || "" })) },
        listings: (() => {
          // Run49 sparse full: idDelta chain + optional seller dictionary.
          const rawListings = (() => {
            if (fresh.listingsFull === false || fresh.listingsSellers === undefined) return fresh.listings as unknown[];
            let acc = 0;
            return (fresh.listings as unknown[]).map((raw) => {
              if (!Array.isArray(raw)) return raw;
              acc += Number(raw[0] ?? 0);
              const seller = fresh.listingsSellers ? (fresh.listingsSellers[Number(raw[1] ?? 0)] ?? 0) : Number(raw[1] ?? 0);
              return [acc, seller, ...raw.slice(2)];
            });
          })();
          const decoded = rawListings.map((raw) => {
            // Run47 tuple [id, sellerId, itemCode, qty, price, expSec]
            const l = Array.isArray(raw)
              ? (() => { const item = ITEM_ORDER[Number(raw[2] ?? 0)] ?? "besi"; return { id: Number(raw[0]), sellerId: Number(raw[1]), sellerName: null, item, itemName: ITEM_NAMES[item] ?? item, qty: Number(raw[3] ?? 0), priceGold: Number(raw[4] ?? 0), expiresAt: Number(raw[5] ?? 0) * 1000, mine: Number(raw[1]) === fresh.me.id }; })()
              : raw as World["listings"][number];
            return { ...l, sellerName: l.sellerName ?? nameById.get(l.sellerId) ?? cache.listings.find((x) => x.id === l.id)?.sellerName ?? null, itemName: l.itemName || cache.listings.find((x) => x.item === l.item)?.itemName || l.item };
          });
          if (fresh.listingsFull !== false) return [...decoded].sort((a, b) => a.priceGold - b.priceGold || a.id - b.id);
          if ((fresh.listingsSeq ?? 0) < (cache.listingsSeq ?? 0)) return cache.listings;
          const byId = new Map(cache.listings.map((l) => [l.id, l]));
          for (const id of fresh.listingsRemoved ?? []) byId.delete(id);
          for (const l of decoded) byId.set(l.id, l);
          return [...byId.values()].sort((a, b) => a.priceGold - b.priceGold || a.id - b.id);
        })(),
        bursaOrders: fresh.bursaOrders.map((o) => ({ ...o, citizenName: o.citizenName ?? (o.citizenId ? nameById.get(o.citizenId) ?? null : null) })),
        kncOrders: fresh.kncOrders.map((o) => ({ ...o, citizenName: o.citizenName ?? (o.citizenId ? nameById.get(o.citizenId) ?? null : null) })),
        koran: { ...fresh.koran, categories: fresh.koran.categories.length ? fresh.koran.categories : cache.koran.categories },
        partyWars: { ...fresh.partyWars, rules: fresh.partyWars.rules ?? cache.partyWars.rules },
        // Run 27 C-8: delta blanks recipeInputs/priceHistory — restore
        // from cache so the shift preview/deposit select stay correct.
        companies: (() => {
          // Run46 tuple v2 decode: [id, ownerId, packed, exp,
          // dividendPoolTotal, lastPrice, lastPriceQty, bestBid,
          // bestAsk, name, packed2?]; private fields overlay from
          // me.companyPrivate / me.holderPrivate below.
          const KIND_ORDER = ["tambang", "pabrik", "ringan", "berat"];
          const PRODUCT_ORDER = ["gandum", "kapas", "kayu", "besi", "batubara", "tembaga", "minyak", "roti", "tiket", "listrik", "bahanbangunan", "bahanbakar", "elektronik", "senjata", "drone", "kapal"];
          const PRODUCT_NAMES: Record<string, string> = { gandum: "Gandum (Grain)", kapas: "Kapas (Cotton)", kayu: "Kayu (Timber)", besi: "Besi (Iron)", batubara: "Batu Bara (Coal)", tembaga: "Tembaga (Copper)", minyak: "Minyak (Oil)", roti: "Roti (Bread)", tiket: "Tiket (Ticket)", listrik: "Listrik (Electricity)", bahanbangunan: "Bahan Bangunan", bahanbakar: "Bahan Bakar (Fuel)", elektronik: "Elektronik", senjata: "Senjata (Weapons)", drone: "Drone", kapal: "Kapal (Ship)" };
          const tupleToCompany = (raw: unknown): World["companies"][number] => {
            if (!Array.isArray(raw)) return raw as World["companies"][number];
            const packed = Number(raw[2] ?? 0);
            const regionIdx = packed % 64;
            const kind = KIND_ORDER[Math.floor(packed / 64) % 8] ?? "tambang";
            const level = Math.floor(packed / 512) % 32;
            const product = PRODUCT_ORDER[Math.floor(packed / 16384) % 32] ?? "gandum";
            const ipo = Math.floor(packed / 524288) % 2 === 1;
            const poolSharePct = [0, 15, 30, 50][Math.floor(packed / 1048576) % 4] ?? 0;
            const sharesCode = Math.floor(packed / 4194304); const sharesTotal = sharesCode === 0 ? 0 : sharesCode === 1 ? 1000 : sharesCode - 1;
            const packed2 = Number(raw[10] ?? 0);
            const region = cache.regions[regionIdx];
            return {
              id: Number(raw[0]), ownerId: Number(raw[1]), name: String(raw[9] ?? ""),
              kind, product, productName: PRODUCT_NAMES[product] ?? product,
              regionId: region?.id ?? "", regionName: region?.name ?? "",
              weather: { label: region?.weather.label ?? "", productionPct: region?.weather.productionPct ?? 0 },
              level, exp: Number(raw[3] ?? 0),
              dividendPoolTotal: ipo ? Number(raw[4] ?? 0) : null,
              lastPrice: Number(raw[5] ?? 0) || null, lastPriceQty: Number(raw[6] ?? 0) || null,
              bestBid: Number(raw[7] ?? 0) || null, bestAsk: Number(raw[8] ?? 0) || null,
              ipo, sharesTotal, poolSharePct,
              employees: packed2 % 32, bidDepth: Math.floor(packed2 / 32) % 16, askDepth: Math.floor(packed2 / 512) % 16,
            } as unknown as World["companies"][number];
          };
          // Run49 sparse full: idDelta chain + optional owner dictionary.
          const rawCompanies = (() => {
            if (fresh.companiesFull === false || fresh.companiesOwners === undefined) return fresh.companies as unknown[];
            let acc = 0;
            return (fresh.companies as unknown[]).map((raw) => {
              if (!Array.isArray(raw)) return raw;
              acc += Number(raw[0] ?? 0);
              const owner = fresh.companiesOwners ? (fresh.companiesOwners[Number(raw[1] ?? 0)] ?? 0) : Number(raw[1] ?? 0);
              return [acc, owner, ...raw.slice(2)];
            });
          })();
          const decoded = rawCompanies.map(tupleToCompany).map((c) => {
          const cc = cache.companies.find((x) => x.id === c.id);
          return Object.assign({
            // Run38 delta-slim defaults (server strips null/empty)
            stock: null, vaultGold: null, profitPool: null, dividendPerShare: null,
            lastPrice: null, lastPriceQty: null, lastPriceAt: null, benefit: null,
            employeeRoster: [], dividendPoolTotal: null, benefitReserve: null,
            prodCarry: null, myEligibleShares: null, myDividendEstimate: null,
            bestBid: null, bestAsk: null, inputs: {}, poolCarry: null,
            employees: 0, bidDepth: 0, askDepth: 0, mySharesTotal: 0,
            // Run45: catalog fields derive from the row's CURRENT
            // product/kind/level — never from cache, which went
            // stale after a product change or upgrade (floorPrice
            // of the old product, upgradeNext of the old level).
            floorPrice: ({ gandum: 1, kapas: 1, kayu: 1, besi: 1, batubara: 1, tembaga: 1, minyak: 1, roti: 12, senjata: 12, tiket: 25, listrik: 3, bahanbangunan: 12, bahanbakar: 12, elektronik: 12, drone: 60, kapal: 60 } as Record<string, number>)[c.product] ?? 1,
            unitsPerBlock: c.product === "listrik" ? 4 : ["roti", "senjata", "tiket", "bahanbangunan", "bahanbakar", "elektronik", "drone", "kapal"].includes(c.product) ? 1 : 2,
            poolSharePct: c.poolSharePct ?? (c.ipo ? 30 : 0),
            upgradeNext: { level: c.level + 1, goldCost: 15 * (c.level + 1), besiBurn: Math.round(18 * Math.pow(c.level, 1.5)), expNeeded: Math.round((c.kind === "tambang" ? 200 : 275) * Math.pow(c.level, 1.5)) },
          } as unknown as World["companies"][number], c, {
            // Run41: mySharesTotal is private (me.myShares), absent
            // from delta rows — absent means 0, never the stale value.
            mySharesTotal: (fresh.me as unknown as { myShares?: Record<string, number> }).myShares?.[String(c.id)] ?? c.mySharesTotal ?? 0,
            name: c.name.endsWith("…") && cc && !cc.name.endsWith("…") ? cc.name : c.name,
            productName: c.productName || cc?.productName || c.product,
            regionName: c.regionName || regionNameById.get(c.regionId) || c.regionId,
            ownerName: c.ownerName ?? nameById.get(c.ownerId) ?? cc?.ownerName ?? null,
            priceHistory: c.priceHistory?.length ? c.priceHistory : cc?.priceHistory ?? [],
            // Run45: recipe derives from current product (mirror of
            // server RECIPES); cache restore showed the old recipe
            // after a product change.
            recipeInputs: c.recipeInputs && Object.keys(c.recipeInputs).length ? c.recipeInputs : ({ roti: { gandum: 8 }, senjata: { besi: 8 }, tiket: { minyak: 20 }, listrik: { batubara: 2 }, bahanbangunan: { besi: 4, kayu: 4 }, bahanbakar: { batubara: 4, minyak: 4 }, elektronik: { tembaga: 4, kapas: 4 }, drone: { elektronik: 2, bahanbangunan: 1, bahanbakar: 1 }, kapal: { bahanbangunan: 2, bahanbakar: 1, elektronik: 1 } } as Record<string, Record<string, number>>)[c.product] ?? {},
            exp: c.exp ?? 0, ipo: c.ipo ?? false, sharesTotal: c.sharesTotal ?? 0,
            stock: c.stock ?? (c.ownerId === fresh.me.id ? 0 : null), vaultGold: c.vaultGold ?? (c.ownerId === fresh.me.id ? 0 : null),
            // Run45 stale-zero: stripped zero/false means 0, not the
            // cached value (reserve/pool/carry falling to 0).
            benefitReserve: c.benefitReserve ?? (c.ownerId === fresh.me.id && c.ipo ? 0 : null),
            poolCarry: c.poolCarry ?? (c.ownerId === fresh.me.id ? 0 : null),
            prodCarry: c.prodCarry ?? (c.ownerId === fresh.me.id || fresh.employments.some((e) => e.companyId === c.id) ? 0 : null),
            dividendPoolTotal: c.dividendPoolTotal ?? (c.ipo ? 0 : null),
            myEligibleShares: c.myEligibleShares ?? (c.ipo ? 0 : null),
            // Run45: weather label derives from the pct via the
            // cached weather table (unique pct per key), not the
            // company's cached label from a previous day.
            weather: typeof (c.weather as unknown) === "number" ? { label: cache.weather.table.find((w) => w.productionPct === (c.weather as unknown as number))?.label ?? cc?.weather.label ?? "", productionPct: c.weather as unknown as number } : c.weather,
            myDividendEstimate: c.myDividendEstimate ?? (c.ipo ? Math.floor(((c.dividendPoolTotal ?? 0) * (c.myEligibleShares ?? 0)) / (c.sharesTotal > 0 ? c.sharesTotal : 1000)) : null),
            // Run45: delta benefit tuple decode (full rows keep the object)
            benefit: Array.isArray(c.benefit) ? { ownerExcluded: c.benefit[0] === 1, freeShares: Number(c.benefit[1] ?? 0), blocks: Number(c.benefit[2] ?? 0), daysHeld: Number(c.benefit[3] ?? 0), daysTotal: 3, nextPayoutGold: Number(c.benefit[4] ?? 0), payoutAt: (c.benefit[5] as number | null) ?? null, dueGold: Number(c.benefit[6] ?? 0) } : c.benefit ?? null,
          });
          });
          // Run46: private overlay applied to EVERY row (changed or
          // cached) from me.companyPrivate/holderPrivate — absent
          // means 0/null (ghost-zero), never the stale cached value.
          const applyMyShares = (rows: World["companies"]) => rows.map((c) => {
            const priv = (fresh.me as unknown as { companyPrivate?: Record<string, unknown[]> }).companyPrivate?.[String(c.id)];
            const hold = (fresh.me as unknown as { holderPrivate?: Record<string, unknown[]> }).holderPrivate?.[String(c.id)];
            const bt = hold?.[1] as unknown[] | null | undefined;
            const myEligibleShares = c.ipo ? Number(hold?.[0] ?? 0) : null;
            return { ...c,
              mySharesTotal: (fresh.me as unknown as { myShares?: Record<string, number> }).myShares?.[String(c.id)] ?? 0,
              stock: priv ? (priv[0] as number | null) : (c.ownerId === fresh.me.id ? 0 : null),
              vaultGold: priv ? (priv[1] as number | null) : (c.ownerId === fresh.me.id ? 0 : null),
              benefitReserve: priv ? (priv[2] as number | null) : (c.ownerId === fresh.me.id && c.ipo ? 0 : null),
              poolCarry: priv ? (priv[3] as number | null) : (c.ownerId === fresh.me.id ? 0 : null),
              prodCarry: priv ? (priv[4] as number | null) : (c.ownerId === fresh.me.id || fresh.employments.some((e) => e.companyId === c.id) ? 0 : null),
              inputs: priv ? (priv[5] as Record<string, number>) : {},
              employeeRoster: priv ? (priv[6] as World["companies"][number]["employeeRoster"]) : [],
              myEligibleShares,
              myDividendEstimate: c.ipo ? Math.floor(((c.dividendPoolTotal ?? 0) * (myEligibleShares ?? 0)) / (c.sharesTotal > 0 ? c.sharesTotal : 1000)) : null,
              benefit: Array.isArray(bt) ? { ownerExcluded: bt[0] === 1, freeShares: Number(bt[1] ?? 0), blocks: Number(bt[2] ?? 0), daysHeld: Number(bt[3] ?? 0), daysTotal: 3, nextPayoutGold: Number(bt[4] ?? 0), payoutAt: (bt[5] as number | null) ?? null, dueGold: Number(bt[6] ?? 0) } : null,
            };
          });
          if (fresh.companiesFull !== false) return applyMyShares(decoded);
          if ((fresh.companiesSeq ?? 0) < (cache.companiesSeq ?? 0)) return applyMyShares(cache.companies);
          const byId = new Map(cache.companies.map((c) => [c.id, c]));
          for (const id of fresh.companiesRemoved ?? []) byId.delete(id);
          for (const c of decoded) byId.set(c.id, c);
          return applyMyShares([...byId.values()]);
        })(),
        racing: {
          ...fresh.racing,
          catalog: fresh.racing.catalog.length ? fresh.racing.catalog : cache.racing.catalog,
          upgradeSlots: fresh.racing.upgradeSlots.length ? fresh.racing.upgradeSlots : cache.racing.upgradeSlots,
          tracks: fresh.racing.tracks.map((t) => { const ct = cache.racing.tracks.find((x) => x.id === t.id); return ct && !t.name ? { ...t, name: ct.name, regionName: ct.regionName, weather: { ...ct.weather, ...t.weather, label: ct.weather.key === t.weather.key ? ct.weather.label : t.weather.key, regionName: ct.regionName } } : t; }),
        },
        property: {
          ...fresh.property,
          catalog: fresh.property.catalog.length ? fresh.property.catalog : cache.property.catalog.map((c) => ({ ...c, owned: fresh.property.mine.some((m) => m.tierKey === c.key && !m.isGubuk) })),
        },
      };
      if (staleSeq) { merged.playersHash = cache.playersHash; merged.playersSeq = cache.playersSeq; }
      if ((fresh.companiesSeq ?? 0) < (cache.companiesSeq ?? 0)) { merged.companiesHash = cache.companiesHash; merged.companiesSeq = cache.companiesSeq; }
      if ((fresh.listingsSeq ?? 0) < (cache.listingsSeq ?? 0)) { merged.listingsHash = cache.listingsHash; merged.listingsSeq = cache.listingsSeq; }
      (globalThis as { __catalogCache?: { token: string; buildId: string; world: World } }).__catalogCache = { token, buildId: BUILD_ID, world: merged };
      return merged;
    },
    refetchInterval: docVisible ? 2500 : false,
    retry: false,
  });

  useEffect(() => {
    if (worldQuery.error) {
      const msg = worldQuery.error instanceof Error ? worldQuery.error.message : "";
      if (msg.includes("Sesi berakhir") || msg.includes("Tidak ada warga")) onLogout();
    }
  }, [worldQuery.error, onLogout]);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const act: Act = (fn, opts) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    // The busy fieldset[disabled] would drop focus to <body>; remember the
    // control that started the action and restore focus when it re-enables.
    const trigger = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    if (trigger && trigger !== document.body && trigger.tagName === "BUTTON") {
      trigger.classList.add("btn-pending");
      trigger.setAttribute("aria-busy", "true");
    }
    void (async () => {
      try {
        const r = await fn();
        if (!opts?.suppressNotice && !opts?.suppressOkNotice) setNotice({ kind: "ok", text: r.message });
      } catch (e) {
        if (!opts?.suppressNotice) setNotice({ kind: "err", text: e instanceof Error ? e.message : "Server menolak aksi itu." });
      } finally {
        if (trigger) {
          trigger.classList.remove("btn-pending");
          trigger.removeAttribute("aria-busy");
        }
        busyRef.current = false;
        setBusy(false);
        void queryClient.invalidateQueries({ queryKey: ["world", token] });
        if (trigger && trigger !== document.body) {
          window.setTimeout(() => {
            if (document.activeElement === document.body && document.contains(trigger) && !(trigger as HTMLButtonElement).disabled) trigger.focus();
          }, 0);
        }
      }
    })();
  };
  // Arrival notice: remember the flight we saw (sessionStorage survives a
  // reload mid-flight); when the snapshot shows us grounded at/past the
  // landing time, announce arrival + immunity end exactly once. Also
  // refetch right at endsAt so the countdown never sits at 0:00 polling.
  const travelSig = worldQuery.data ? ((worldQuery.data as unknown as World).me.travel ? `${(worldQuery.data as unknown as World).me.travel!.startedAt}-${(worldQuery.data as unknown as World).me.travel!.endsAt}` : null) : null;
  useEffect(() => {
    const data = worldQuery.data as unknown as World | undefined;
    if (!data) return;
    const key = `parlementer-flight-${data.me.id}`;
    if (data.me.travel) {
      try { sessionStorage.setItem(key, JSON.stringify({ toName: data.me.travel.toName, toRegionId: data.me.travel.toRegionId, endsAt: data.me.travel.endsAt })); } catch { /* storage unavailable */ }
      const ms = data.me.travel.endsAt - data.serverNow;
      if (ms > 0 && ms < 30 * 60000) {
        const t = window.setTimeout(() => { void worldQuery.refetch(); }, ms + 350);
        return () => window.clearTimeout(t);
      }
      return;
    }
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return;
      const seen = JSON.parse(raw) as { toName: string; toRegionId: string; endsAt: number };
      if (data.serverNow >= seen.endsAt && data.me.regionId === seen.toRegionId) {
        sessionStorage.removeItem(key);
        setNotice({ kind: "ok", text: `Kamu tiba di ${seen.toName}. Kekebalan serangan selama terbang berakhir — aksi fisik bisa dilakukan lagi, dan warga lain bisa menyerangmu seperti biasa.` });
      }
    } catch { /* storage unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [travelSig, worldQuery.data?.serverNow]);
  // Notice expiry: success notices fade after 8s; errors stay until dismissed.
  useEffect(() => {
    if (!notice || notice.kind !== "ok") return;
    const t = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(t);
  }, [notice]);

  if (worldQuery.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto max-w-md px-4 py-16 text-center">
          <p className="font-flavour text-lg">Membuka dunia…</p>
          <p className="text-sm text-[var(--dim)] mt-2">Memuat peta bersama, buku-buku catatannya, dan semua orang di dalamnya.</p>
        </main>
      </div>
    );
  }
  if (worldQuery.error || !worldQuery.data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto max-w-md px-4 py-16 text-center">
          <p className="font-semibold">Dunia tidak menjawab.</p>
          <p className="text-sm text-[var(--dim)] mt-2">{worldQuery.error instanceof Error ? worldQuery.error.message : "Kesalahan tidak dikenal."}</p>
          <button type="button" className="btn mt-4" onClick={() => void worldQuery.refetch()}>Coba lagi</button>
        </main>
      </div>
    );
  }

  const world = worldQuery.data as unknown as World;
  const me = world.me;
  meRef.current = { gold: me.gold, chips: me.chips };
  const goldShown = frozenWallet ? frozenWallet.gold : me.gold;
  const chipsShown = Math.max(0, frozenWallet ? frozenWallet.chips : me.chips);
  const onlineCount = world.players.filter((p) => p.online).length;
  const myRegion = world.regions.find((r) => r.id === me.regionId);
  const selected = world.regions.find((r) => r.id === (selectedRegion ?? me.regionId)) ?? myRegion;
  const jailed = me.jailedUntil > world.serverNow;
  const hospital = me.hospitalUntil > world.serverNow;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <div className="atlas-shell">
      <header className="atlas-masthead">
        <p className="atlas-wordmark"><Icon name="flag" size={18} /> Conquer &amp; Gamble</p>
        <div className="flex items-start gap-3">
          <Portrait size={40} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <h1 className="text-xl font-extrabold leading-tight">{me.name}</h1>
              <span className="font-bold" style={{ color: "var(--gold-text)" }}>Level {me.level}</span>
              <span className="text-sm text-[var(--dim)]">{fmt(me.xp)} XP · level berikutnya pada {fmt(me.xpNext)}</span>
              <span className="text-sm text-[var(--dim)]">{me.travel ? `menuju ${me.travel.toName} (berangkat dari ${me.travel.fromName})` : myRegion?.name}</span>
              <span className="flex-1" />
              {confirmLogout ? (
                <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi keluar">
                  <span className="text-sm font-semibold">Keluar dari {me.name}? Kamu masuk lagi dengan nama + kata sandi.</span>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => act(async () => { const r = await api.logout({ token }); onLogout(); return r; })}>Ya, keluar</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmLogout(false)}>Tetap di sini</button>
                </span>
              ) : (
                <button type="button" className="btn btn-ghost btn-sm" aria-expanded={false} onClick={() => setConfirmLogout(true)}>Keluar</button>
              )}
            </div>
            <div className="atlas-resources">
              <Bar icon="bolt" label="Energi" value={me.energy} cap={me.energyCap} color="#d9a441" title={`Batas Energi tumbuh +5 tiap level (100 di Level 1, maks 300). Kamu Level ${me.level} → maks ${me.energyCap}.`} />
              <Bar icon="nerve" label="Nyali" value={me.nerve} cap={me.nerveCap} color="#7a5fd0" title={`Batas Nyali tumbuh dari XP kejahatan (+5 tiap 50 XP kejahatan, maks 60). Batasmu sekarang ${me.nerveCap}.`} />
              <Bar icon="smile" label="Bahagia" value={me.happy} cap={me.happyCap} color="#3fae5a" title="Bahagia menuju 50 dengan sendirinya (di atas 50 turun perlahan, di bawah 50 pulih); Bahagia tinggi menaikkan hasil gym." />
              <Bar icon="heart" label="Nyawa" value={me.life} cap={me.lifeCap} color="#c0453a" title={`Batas Nyawa tumbuh tiap level dari 100 di Level 1. Kamu Level ${me.level} → maks ${me.lifeCap}.`} />
            </div>
            <div className="atlas-balances">
              <span className="flex items-center gap-1 font-bold"><Icon name="coin" size={16} /> <span className="tabular-nums">{fmt(goldShown)}</span> gold</span>
              <span className="tabular-nums"><strong>{me.knc}</strong> KNC</span>
              <span className="tabular-nums"><strong>{fmt(chipsShown)}</strong> chip</span>
              <span className="text-[var(--dim)]">{onlineCount} warga online</span>
              {jailed && <span className="font-bold" style={{ color: "var(--danger)" }}>DIPENJARA — tersisa <CountdownText until={me.jailedUntil} serverNow={world.serverNow} /></span>}
              {hospital && <span className="font-bold" style={{ color: "var(--danger)" }}>DI RUMAH SAKIT — tersisa <CountdownText until={me.hospitalUntil} serverNow={world.serverNow} /></span>}
            </div>
          </div>
        </div>
      </header>

      {me.travel && <TravelStrip travel={me.travel} serverNow={world.serverNow} />}

      <div className="atlas-navigation">
        <nav ref={navRef} className="atlas-tabs" role="tablist" aria-label="Bagian permainan" onScroll={measureNav}
          onKeyDown={(e) => {
            if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
            const focusedKey = (document.activeElement?.id ?? "").replace(/^tab-/, "");
            const focusedIdx = TABS.findIndex((t) => t.key === focusedKey);
            const idx = focusedIdx >= 0 ? focusedIdx : TABS.findIndex((t) => t.key === tab);
            const next = e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : (idx + (e.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length;
            e.preventDefault();
            setTab(TABS[next]!.key);
            setNotice(null);
            window.setTimeout(() => document.getElementById(`tab-${TABS[next]!.key}`)?.focus(), 0);
          }}>
          {TABS.map((t) => (
            <button key={t.key} id={`tab-${t.key}`} type="button" role="tab" aria-selected={tab === t.key} aria-controls={`panel-${t.key}`}
              tabIndex={tab === t.key ? 0 : -1} className="atlas-tab"
              onClick={() => { setTab(t.key); setNotice(null); }}>
              <Icon name={t.icon} size={15} /> {t.label}
            </button>
          ))}
        </nav>
        <div className="atlas-shortcuts" role="group" aria-label="Pintasan ke bagian di dalam tab">
          <span className="text-xs font-bold text-[var(--dim)]">Pintasan:</span>
          <button type="button" className="chip-tab" aria-label="Buka Balapan di tab Kasino Nusantara"
            onClick={() => { setRacingSignal((n) => n + 1); goAnchor("casino", "balapan"); }}>
            Balapan{world.racing.officialQueue?.joined ? " · di antrean" : world.racing.myActiveRaceId !== null ? " · terdaftar" : world.racing.cooldownUntil > world.serverNow ? ` · cooldown ${timeLeft(world.racing.cooldownUntil, world.serverNow)}` : ""}
          </button>
          <button type="button" className="chip-tab" aria-label="Buka Properti di tab Perusahaan"
            onClick={() => goAnchor("companies", "properti")}>
            Properti{world.property.purchasedCount > 0 ? ` · ${world.property.purchasedCount}/${world.property.maxPurchased} dimiliki` : ""}{world.property.auctions.length > 0 ? ` · ${world.property.auctions.length} lelang` : ""}
          </button>
          <button type="button" className="chip-tab" aria-label="Buka Koran di tab Dunia"
            onClick={() => goAnchor("world", "koran")}>
            Koran{world.koran.papers.length > 0 ? ` · ${world.koran.papers.length} koran` : ""}
          </button>
          <button type="button" className="chip-tab tabular-nums"
            aria-label={`Misi Harian: ${world.missions.completed} dari 3 selesai — buka Misi Harian di tab Peta`}
            onClick={() => {
              setTab("map");
              setNotice(null);
              window.setTimeout(() => document.getElementById("misi-harian")?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
            }}>
            Misi Harian {world.missions.completed}/3
          </button>
        </div>
        {navOverflow && navRemaining > 0 && (
          <div className="tab-scroll-helper mt-1 flex justify-end">
            <button
              type="button"
              className="btn btn-sm"
              aria-label={`Geser daftar tab sampai akhir untuk melihat ${navRemaining} tab lainnya, termasuk Dunia`}
              onClick={() => { const nav = navRef.current; if (nav) nav.scrollTo({ left: nav.scrollWidth, behavior: "smooth" }); }}
            >
              Tab lain ›{navRemaining > 0 ? ` (${navRemaining})` : ""}
            </button>
          </div>
        )}
      </div>

      {(() => {
        const grad = world.education.latestGraduation;
        if (!grad) return null;
        const seenKey = `parlementer-graduation-seen-${me.id}`;
        let seen = 0;
        try { seen = Number(localStorage.getItem(seenKey) ?? 0); } catch { seen = 0; }
        if (seen >= grad.eventId) return null;
        return (
          <div role="status" className="mx-3 sm:mx-4 mt-2 rounded-lg px-3 py-2 text-sm flex flex-col gap-2"
            style={{ background: "var(--surface-2)", border: "2px solid var(--gold)" }}>
            <div className="flex items-start gap-2">
              <span className="lulus-badge shrink-0">✓ Lulus</span>
              <span className="flex-1 min-w-0">
                <strong>{grad.courseName}</strong>{grad.trackName ? ` (Jalur ${grad.trackName}${grad.tierLabel ? ` · ${grad.tierLabel}` : ""})` : ""} selesai
                {grad.xp !== null ? <> — <strong>+{fmt(grad.xp)} XP</strong> dan keuntungan permanennya sudah milikmu</> : ""} · {new Date(grad.at).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}.
              </span>
            </div>
            <div className="flex flex-wrap gap-2 sm:justify-end">
              <button type="button" className="btn btn-sm btn-ghost shrink-0" onClick={() => goAnchor("citizen", "pendidikan")}>Lihat Pendidikan</button>
              <button type="button" className="btn btn-sm shrink-0" aria-label="Tutup pemberitahuan kelulusan"
                onClick={() => { try { localStorage.setItem(seenKey, String(grad.eventId)); } catch { /* storage unavailable */ } setNotice({ kind: "ok", text: `Kelulusan ${grad.courseName} tercatat — lencana Lulusnya ada di tab Warga, bagian Pendidikan.` }); }}>
                Mengerti
              </button>
            </div>
          </div>
        );
      })()}

      {notice && (
        <div role={notice.kind === "err" ? "alert" : "status"} className="mx-3 sm:mx-4 mt-2 rounded-lg px-3 py-2 text-sm font-semibold flex items-start gap-2"
          style={{ background: notice.kind === "ok" ? "var(--surface-2)" : "var(--notice-err-bg)", color: notice.kind === "ok" ? "var(--text)" : "var(--notice-err-text)", border: "1px solid var(--border)" }}>
          <span className="flex-1">{notice.kind === "err" ? "Gagal: " : ""}{notice.text}</span>
          <button type="button" className="btn btn-sm btn-ghost shrink-0" aria-label="Tutup pemberitahuan" onClick={() => setNotice(null)}>Tutup</button>
        </div>
      )}

      <main id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} aria-busy={busy} className="mx-3 sm:mx-4 mt-3 pb-8 pb-safe">
        <fieldset disabled={busy} style={{ display: "contents", border: 0, margin: 0, padding: 0 }}>
        {tab === "map" && (
          <div className="atlas-map-page">
            <div className="atlas-workspace">
            <div className="atlas-map-stage">
            <h2>Peta Indonesia</h2>
            <MapView regions={world.regions} myRegionId={me.regionId} selectedId={selected?.id ?? null} travel={me.travel} warRegionIds={world.wars.filter((w) => w.status === "active").map((w) => w.regionId)} serverNow={world.serverNow} onSelect={(id) => { setSelectedRegion(id); setConfirmMap(null); setPayWith(null); setConfirmFlight(null); }} />
            <p className="text-xs text-[var(--dim)] -mt-2">
              Legenda peta: <strong style={{ color: "#2f7fc4" }}>cincin biru-putih</strong> = daerah tempatmu berdiri (bukan negara) · daerah <strong>berisi emas</strong> = sudah ada negara yang didirikan di sana · daerah <strong>putih</strong> = belum ada negara · <strong>bingkai emas</strong> = daerah yang sedang kamu pilih · lencana kecil di tiap daerah: cuaca hari ini (cerah/berawan/hujan/badai), angka warga yang sedang di sana, tanda merah = front perang aktif, tanda oranye = meter pemberontakan berjalan{me.travel ? <> · <strong>garis rute + penanda TUJUAN</strong> = penerbanganmu menuju {me.travel.toName}; cincin di {me.travel.fromName} adalah titik berangkat, bukan posisimu sekarang</> : ""}.
            </p>
            </div>
            <div className="atlas-region">
            <label className="grid gap-2 text-sm font-semibold">
              Pilih daerah dari daftar
              <select
                aria-label="Pilih daerah dari daftar"
                className="field"
                style={{ width: "min(320px, 100%)" }}
                value={selected?.id ?? me.regionId}
                onChange={(e) => { setSelectedRegion(e.target.value); setConfirmMap(null); setPayWith(null); }}
              >
                {world.regions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}{r.countryName ? ` — ${r.countryName}` : " — independen"} · cuaca {r.weather.label}{r.id === me.regionId ? " (kamu di sini)" : ""}
                  </option>
                ))}
              </select>
              <span className="font-normal text-[var(--dim)]">Semua 38 daerah juga bisa diklik langsung di peta — perbesar dengan tombol + / − atau roda tetikus, seret untuk menggeser.</span>
            </label>
            {selected && (
              <section className="panel p-4">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h2 className="text-lg font-bold">{selected.name}</h2>
                  <span className="text-sm text-[var(--dim)]">deposit: {selected.deposit} · {selected.citizensHere === 0 ? "0" : selected.citizensHere <= 5 ? "1–5" : selected.citizensHere <= 15 ? "6–15" : "16+"} warga di sini (kepadatan dibucket agar tujuan penerbangan tidak bisa ditebak dari poll)</span>
                  {selected.countryName ? (
                    <span className="font-bold" style={{ color: selected.countryColor ?? "var(--gold-text)" }}>{selected.countryName}</span>
                  ) : (
                    <span className="text-sm font-semibold">Independen — putih di peta</span>
                  )}
                  {selected.shieldUntil > world.serverNow && <span className="text-sm font-semibold" style={{ color: "var(--gold-text)" }}>Terlindungi selama {timeLeft(selected.shieldUntil, world.serverNow)}</span>}
                  <span className="flex-1" />
                  {me.travel ? (
                    <span className="text-sm font-semibold">
                      {selected.id === me.travel.toRegionId
                        ? `Tujuan penerbanganmu — tiba dalam ${mmss(me.travel.endsAt - world.serverNow)}`
                        : selected.id === me.regionId
                          ? `Kamu berangkat dari sini — sedang terbang menuju ${me.travel.toName}`
                          : `Sedang terbang menuju ${me.travel.toName} — tiba dalam ${mmss(me.travel.endsAt - world.serverNow)}`}
                    </span>
                  ) : selected.id === me.regionId ? (
                    <span className="text-sm font-semibold">Kamu di sini</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={(world.inventory["tiket"] ?? 0) <= 0 && me.gold < selected.weather.travelGold}
                      aria-expanded={confirmFlight === selected.id}
                      onClick={() => setConfirmFlight(confirmFlight === selected.id ? null : selected.id)}
                    >
                      <Icon name="plane" size={14} /> Terbang ke sini{selected.travelEstimate ? ` · ${selected.travelEstimate.durationMinutes} menit` : ""} ({(world.inventory["tiket"] ?? 0) > 0 && me.gold >= selected.weather.travelGold
                        ? (payWith ?? "tiket") === "tiket" ? "bayar 1 Tiket" : `bayar ${selected.weather.travelGold} gold`
                        : (world.inventory["tiket"] ?? 0) > 0 ? "1 Tiket" : `${selected.weather.travelGold} gold`})
                    </button>
                  )}
                </div>
                {!me.travel && selected.id !== me.regionId && selected.travelEstimate && (
                  <>
                    <p className="text-sm mt-2">
                      Durasi terbang <strong>{selected.travelEstimate.durationMinutes} menit</strong> (pasti, terkunci saat berangkat — bukan perkiraan longgar) · jarak ~{fmt(selected.travelEstimate.distanceKm)} km · cuaca tujuan{" "}
                      <strong>{selected.weather.label}</strong> (tarif {selected.weather.travelGold} gold / 1 Tiket)
                      {selected.travelEstimate.weatherPct !== 0 && (
                        <> — cuaca {selected.weather.label} mengubah durasi {selected.travelEstimate.weatherPct > 0 ? "+" : ""}{selected.travelEstimate.weatherPct}% dari dasar ~{selected.travelEstimate.baseMinutes} menit</>
                      )}
                      .
                    </p>
                    <p className="text-xs text-[var(--dim)] mt-1">
                      Durasi dasar dari jarak antardaerah (2 + km/400 menit, dibatasi 2–12 menit), lalu cuaca tujuan terkunci saat berangkat: Cerah −20% · Berawan 0% · Hujan +25% · Badai +50%, minimum tetap 2 menit. Selama terbang kamu tidak bisa diserang; akses jarak jauh tetap bisa.
                    </p>
                    {(world.inventory["tiket"] ?? 0) > 0 && me.gold >= selected.weather.travelGold ? (
                      <div className="flex flex-wrap items-center gap-2 mt-2" role="group" aria-label="Pilihan pembayaran penerbangan">
                        <span className="text-sm font-semibold">Bayar:</span>
                        <button type="button" className="chip-tab" aria-pressed={(payWith ?? "tiket") === "tiket"} onClick={() => setPayWith("tiket")}>
                          1 Tiket (punya {fmt(world.inventory["tiket"] ?? 0)})
                        </button>
                        <button type="button" className="chip-tab" aria-pressed={payWith === "gold"} onClick={() => setPayWith("gold")}>
                          {selected.weather.travelGold} gold (punya {fmt(me.gold)})
                        </button>
                      </div>
                    ) : (world.inventory["tiket"] ?? 0) > 0 ? (
                      <p className="text-sm mt-2">Bayar: <strong>1 Tiket</strong> <span className="text-[var(--dim)]">(gold kamu {fmt(me.gold)} — kurang dari tarif {selected.weather.travelGold} gold)</span></p>
                    ) : me.gold >= selected.weather.travelGold ? (
                      <p className="text-sm mt-2">Bayar: <strong>{selected.weather.travelGold} gold</strong> <span className="text-[var(--dim)]">(tidak ada Tiket di tasmu)</span></p>
                    ) : null}
                    {confirmFlight === selected.id && (() => {
                      const canTiket = (world.inventory["tiket"] ?? 0) > 0;
                      const canGold = me.gold >= selected.weather.travelGold;
                      const chosenPay = canTiket && canGold ? (payWith ?? "tiket") : canTiket ? "tiket" : "gold";
                      return (
                        <div className="mt-3 rounded-lg px-3 py-2" style={{ background: "var(--surface-2)", border: "2px solid var(--gold)" }} role="group" aria-label={`Konfirmasi terbang ke ${selected.name}`}>
                          <p className="text-sm font-semibold">
                            Terbang ke {selected.name} sekarang? Ongkos {chosenPay === "tiket" ? "1 Tiket" : `${selected.weather.travelGold} gold`} dibayar saat berangkat, durasi {selected.travelEstimate.durationMinutes} menit terkunci (cuaca tujuan {selected.weather.label}).
                          </p>
                          <p className="text-sm mt-1">
                            Selama terbang aksi fisik terkunci: kerja, gym, kejahatan, menyerang warga/front perang, mendirikan negara/perusahaan, melamar kerja, ambil pos ADMIN, dukung pemberontakan, bebaskan warga dari penjara, dan Balapan. Kamu imun dari serangan selama terbang; kekebalan berakhir begitu mendarat. Penerbangan <strong>tidak bisa dibatalkan, dialihkan, atau didaratkan lebih awal</strong>. Akses jarak jauh yang tetap bisa dari pesawat hanya: Koran, memilih dalam pemilu, deklarasi Perang Partai, pakai barang, klaim misi, dan pendidikan. Kasino dan ekonomi (Pasar, Bursa, KNC, Perdagangan, Properti) tertutup selama terbang.
                          </p>
                          <div className="flex flex-wrap gap-2 mt-2">
                            <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmFlight(null); act(() => api.travel({ token, regionId: selected.id, payWith: chosenPay, expectedFare: selected.weather.travelGold, expectedDurationMinutes: selected.travelEstimate?.durationMinutes })); }}>
                              Ya, terbang — bayar {chosenPay === "tiket" ? "1 Tiket" : `${selected.weather.travelGold} gold`}
                            </button>
                            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmFlight(null)}>Batal — tetap di sini</button>
                          </div>
                        </div>
                      );
                    })()}
                  </>
                )}
                {me.travel && selected.id !== me.travel.toRegionId && (
                  <p className="text-sm font-semibold mt-2" style={{ color: "var(--danger)" }}>
                    Terbang nonaktif: kamu sedang terbang menuju {me.travel.toName} — tiba dalam {mmss(me.travel.endsAt - world.serverNow)}. Terbang lagi setelah mendarat.
                  </p>
                )}
                <p className="text-sm text-[var(--dim)] mt-2">
                  Cuaca hari ini di {selected.name}: <strong style={{ color: "var(--text)" }}>{selected.weather.label}</strong> · tarif terbang {selected.weather.travelGold} gold (Tiket tetap 1). Tarif rata — hanya cuaca tujuan yang menentukan (Cerah 3 · Berawan 5 · Hujan 7 · Badai 10 gold, atau 1 Tiket); jarak mengubah durasi, bukan tarif.
                  Besok (prakiraan, bukan kepastian — tarif dan durasi final dihitung dari cuaca pada hari kamu berangkat): {selected.weather.tomorrowLabel}. Rincian efek produksi, perang, dan crash ada di panel Cuaca &amp; Musim di bawah — tidak diulang di sini.
                </p>
                {!me.travel && selected.id !== me.regionId && (world.inventory["tiket"] ?? 0) <= 0 && me.gold < selected.weather.travelGold && (
                  <p className="text-sm font-semibold mt-1" style={{ color: "var(--danger)" }}>
                    Terbang nonaktif: cuaca {selected.weather.label} di {selected.name} menetapkan tarif {selected.weather.travelGold} gold dan kamu tidak punya Tiket — gold kurang {selected.weather.travelGold - me.gold} (kamu punya {fmt(me.gold)}).
                  </p>
                )}
                <div className="flex flex-wrap gap-2 mt-3">
                  {!me.travel && !selected.countryId && selected.id === me.regionId && (
                    <span className="text-sm text-[var(--dim)]">Dirikan negara di sini dari tab Politik (Level 10 + 100 gold, dengan nama pilihanmu).{selected.shieldUntil > world.serverNow ? ` Daerah putih ini masih berpelindung sesudah pemberontakan — pendirian negara ditolak server sampai pelindung berakhir (${timeLeft(selected.shieldUntil, world.serverNow)} lagi).` : ""}</span>
                  )}
                  {selected.countryId && selected.countryId !== me.countryId && (
                    <>
                      {confirmMap === `rebel-${selected.id}` ? (
                        <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi dukung pemberontakan ${selected.name}`}>
                          <span className="text-sm font-semibold">Tahan 50 gold untuk mendukung pemberontakan {selected.name} ({selected.rebellionPoints}/5)? Gold ditahan: hangus hanya bila pemberontakan menyala (5 pendukung), kembali bila kedaluwarsa 7 hari atau daerah berpindah tangan.</span>
                          <button type="button" className="btn btn-sm btn-danger" onClick={() => { setConfirmMap(null); act(() => api.supportRebellion({ token, regionId: selected.id })); }}>Ya, tahan 50 gold</button>
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmMap(null)}>Batal</button>
                        </span>
                      ) : (
                        <button type="button" className="btn btn-sm btn-ghost" disabled={me.gold < 50 || !!me.travel} aria-expanded={false} onClick={() => setConfirmMap(`rebel-${selected.id}`)}>
                          Dukung pemberontakan ({selected.rebellionPoints}/5) · tahan 50 gold (kembali bila kedaluwarsa 7 hari)
                        </button>
                      )}
                      {me.travel
                        ? <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Dukung pemberontakan nonaktif: kamu sedang terbang menuju {me.travel.toName} — tiba dalam {mmss(me.travel.endsAt - world.serverNow)}. Mendukung pemberontakan adalah aksi fisik; lakukan setelah mendarat.</span>
                        : me.gold < 50 && <span className="text-sm font-semibold" style={{ color: "var(--danger)" }}>Dukung pemberontakan nonaktif: butuh 50 gold untuk ditahan — gold kurang {50 - me.gold} (kamu punya {fmt(me.gold)}).</span>}
                      {!me.travel && selected.id === me.regionId && (
                        confirmMap === "citizen" ? (
                          <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi ambil kewarganegaraan">
                            <span className="text-sm font-semibold">Ambil kewarganegaraan {selected.countryName} di {selected.name}? Kewarganegaraanmu berpindah ke negara ini.</span>
                            <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmMap(null); act(() => api.takeCitizenship({ token })); }}>Ya, ambil kewarganegaraan</button>
                            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmMap(null)}>Batal</button>
                          </span>
                        ) : (
                          <button type="button" className="btn btn-sm btn-ghost" aria-expanded={false} onClick={() => setConfirmMap("citizen")}>Ambil kewarganegaraan di sini</button>
                        )
                      )}
                    </>
                  )}
                  {selected.countryId === me.countryId && selected.countryId !== null && (
                    <span className="text-sm text-[var(--dim)]">Daerah negaramu.</span>
                  )}
                </div>
                <p className="font-flavour text-sm text-[var(--dim)] mt-3">
                  Emas di peta berarti seorang warga telah mendirikan negara di sana. Putih berarti belum ada — untuk saat ini.
                </p>
              </section>
            )}
            </div>
            </div>
            {me.travel && <TravelPanel travel={me.travel} serverNow={world.serverNow} />}
            <WeatherPanel world={world} />
            <div id="misi-harian" style={{ scrollMarginTop: 12 }}>
              <MissionsPanel world={world} act={act} onGoTab={(t) => setTab(t as Tab)} />
            </div>
            <AchievementsPanel world={world} />
            <section className="panel p-4">
              <h2 className="text-lg font-bold mb-2">Negara di peta</h2>
              {world.countries.length === 0 && <p className="text-sm text-[var(--dim)]">Belum ada — semua 38 daerah masih putih. Pendiri pertama yang mengecat peta.</p>}
              <div className="flex flex-wrap gap-2">
                {world.countries.map((c) => (
                  <span key={c.id} className="panel px-3 py-2 text-sm" style={{ background: "var(--surface-2)" }}>
                    <strong style={{ color: c.color }}>{c.name}</strong> · {c.regions.length} daerah · presiden {c.presidentName}
                    {c.regions.length >= 5 ? " · MENYATUKAN 5 — peta dimenangkan" : ""}
                  </span>
                ))}
              </div>
            </section>
          </div>
        )}
        {tab === "citizen" && <CitizenPanel world={world} act={act} onTrade={(id) => { setTradePreset(id); setTab("market"); setNotice(null); }} />}
        {tab === "companies" && <CompaniesPanel world={world} act={act} />}
        {tab === "market" && <MarketPanel world={world} act={act} tradePreset={tradePreset} />}
        {tab === "knc" && <KncPanel world={world} act={act} />}
        {tab === "politics" && <PoliticsPanel world={world} act={act} onGoWar={() => { setTab("war"); setNotice(null); }} />}
        {tab === "war" && <WarPanel world={world} act={act} />}
        {tab === "casino" && <CasinoPanel world={world} act={act} racingSignal={racingSignal} onTableSwitch={() => setNotice(null)}
          onWalletFreeze={(frozen) => setFrozenWallet(frozen ? (meRef.current ? { ...meRef.current } : null) : null)} />}
        {tab === "world" && <WorldPanel world={world} act={act} onFoundCountry={() => setTab("politics")} />}
        <p className="mt-6 text-xs text-[var(--dim)]">Versi build: {world.buildId ?? BUILD_ID}{busy ? " · mengirim aksi ke server…" : ""}</p>
        </fieldset>
      </main>
      </div>
    </div>
  );
}

export function App() {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem(TOKEN_KEY));
  if (!token) return <AuthScreen onAuth={setToken} />;
  return (
    <GameShell
      token={token}
      onLogout={() => {
        sessionStorage.removeItem(TOKEN_KEY);
        for (const k of Object.keys(sessionStorage)) {
          if (k.startsWith("casino-history") || k.startsWith("casino-rounds")) sessionStorage.removeItem(k);
        }
        setToken(null);
      }}
    />
  );
}
