// Properti — a Section at the end of the Perusahaan tab (no 10th tab).
// Every number and every button state comes from the server snapshot
// (world.property); the only local state is the auction/bid forms and the
// one-shot reveal bookkeeping. All rules (catalog prices, rent day,
// 75% Agen resale, escrowed bids, 5% auction fee) are enforced by server
// actions — see server/src/property.ts.

import { useEffect, useRef, useState } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { Icon } from "./icons";
import { fmt, timeLeft, type World } from "./lib";
import { Section, useToken, type Act } from "./panels";

const FIELDS = actionFields<typeof Actions>();

function durationLabel(minutes: number): string {
  if (minutes === 30) return "30 menit";
  if (minutes === 120) return "2 jam";
  if (minutes === 720) return "12 jam";
  return `${minutes} menit`;
}

export function PropertySection({ world, act }: { world: World; act: Act }) {
  const token = useToken();
  const me = world.me;
  const p = world.property;

  // ---- forms (in-flight input only; the server re-validates everything) ----
  const [startPriceByProp, setStartPriceByProp] = useState<Record<number, string>>({});
  const [durationByProp, setDurationByProp] = useState<Record<number, number>>({});
  const [bidByAuction, setBidByAuction] = useState<Record<number, string>>({});
  const [confirmProp, setConfirmProp] = useState<string | null>(null);

  // ---- one-shot reveals: a newly bought property row and a newly
  // resolved auction result each get ONE 200ms reveal; opening the page
  // (or the 2.5s poll) replays nothing. ----
  const seenPropsRef = useRef<Set<number> | null>(null);
  const [freshProps, setFreshProps] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    const ids = p.mine.filter((m) => !m.isGubuk).map((m) => m.id);
    if (seenPropsRef.current === null) {
      seenPropsRef.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seenPropsRef.current!.has(id));
    seenPropsRef.current = new Set(ids);
    if (fresh.length === 0) return;
    setFreshProps(new Set(fresh));
    const t = setTimeout(() => setFreshProps(new Set()), 1200);
    return () => clearTimeout(t);
  }, [p.mine]);

  const seenResultsRef = useRef<Set<number> | null>(null);
  const [freshResults, setFreshResults] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    const ids = p.results.map((x) => x.id);
    if (seenResultsRef.current === null) {
      seenResultsRef.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seenResultsRef.current!.has(id));
    for (const id of fresh) seenResultsRef.current.add(id);
    if (fresh.length === 0) return;
    setFreshResults(new Set(fresh));
    const t = setTimeout(() => setFreshResults(new Set()), 1200);
    return () => clearTimeout(t);
  }, [p.results]);

  const slotsFull = p.purchasedCount >= p.maxPurchased;

  return (
    <Section
      icon="home"
      title="Properti"
      flavour="Beli dari Agen Properti, kumpulkan sewa bersih tiap hari, jual kembali ke Agen seharga 75% dari nilai terendah antara harga beli dan harga katalog, atau lelang ke warga lain. Properti menaikkan Kekayaan di Papan Peringkat — batas Bahagia tetap 100 untuk semua orang; manfaat properti murni ekonomi. Properti tertutup selama terbang: beli, klaim sewa, jual, lelang, dan menawar menunggu kamu mendarat (membatalkan lelang tanpa penawar tetap bisa)."
    >
      {/* ---------- Agen Properti ---------- */}
      <h3 className="font-bold mt-1">Agen Properti</h3>
      <p className="text-sm text-[var(--dim)] mt-0.5">
        Maksimal {p.maxPurchased} properti yang dibeli per warga, tiap tier satu saja. Kamu memiliki {p.purchasedCount} dari {p.maxPurchased} slot
        {slotsFull ? " — slot penuh." : "."} Sewa bersih = sewa − upkeep, diklaim sekali per properti per hari UTC.
      </p>
      <div className="grid gap-2 mt-3 sm:grid-cols-2">
        {p.catalog.map((t) => {
          const goldShort = me.gold < t.price;
          const disabled = t.owned || slotsFull || goldShort;
          const reason = t.owned
            ? `Sudah kamu miliki — tiap tier maksimal satu per warga.`
            : slotsFull
              ? `Slot properti penuh (${p.purchasedCount}/${p.maxPurchased}) — jual satu ke Agen atau lewat lelang dulu.`
              : goldShort
                ? `Gold kurang ${fmt(t.price - me.gold)} — harga ${fmt(t.price)} gold, kamu punya ${fmt(me.gold)} gold.`
                : null;
          return (
            <div key={t.key} className="rounded-lg border border-[var(--border)] p-3" style={{ background: "var(--surface-2)" }}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong>{t.name}</strong>
                <span className="tabular-nums font-bold" style={{ color: "var(--gold-text)" }}>{fmt(t.price)} gold</span>
                {t.owned && <span className="text-xs font-bold">DIMILIKI</span>}
              </div>
              <p className="text-sm text-[var(--dim)] mt-1 tabular-nums">
                Sewa {fmt(t.rent)}/hari · upkeep {fmt(t.upkeep)}/hari · <strong style={{ color: "var(--text)" }}>net {fmt(t.net)}/hari</strong> · jual ke Agen {fmt(t.agentValue)} gold
              </p>
              <div className="flex flex-wrap items-center gap-2 mt-2">
                {confirmProp === `buy-${t.key}` ? (
                  <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi beli ${t.name}`}>
                    <span className="text-sm font-semibold">Beli {t.name} seharga {fmt(t.price)} gold? Gold sesudahnya ≈{fmt(me.gold - t.price)}; net sewa {fmt(t.net)}/hari; jual ke Agen {fmt(t.agentValue)} gold.</span>
                    <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmProp(null); act(() => api.buyProperty({ token, tierKey: t.key as "kontrakan" })); }}>Ya, beli {fmt(t.price)} gold</button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmProp(null)}>Batal</button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-sm btn-gold" disabled={disabled} aria-expanded={false}
                    onClick={() => setConfirmProp(`buy-${t.key}`)}>
                    Beli · {fmt(t.price)} gold
                  </button>
                )}
                {reason && <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>{reason}</span>}
              </div>
            </div>
          );
        })}
      </div>

      {/* ---------- Properti Saya ---------- */}
      <h3 className="font-bold mt-5">Properti Saya</h3>
      <div className="mt-1">
        {p.mine.map((m) => {
          if (m.isGubuk) {
            return (
              <div key="gubuk" className="border-b border-[var(--border)] py-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <strong>Gubuk</strong>
                  <span className="text-sm text-[var(--dim)]">tempat tinggal awal setiap warga</span>
                </div>
                <p className="text-sm text-[var(--dim)] mt-0.5">Nilai 0 gold · tanpa sewa · tidak bisa dijual ke Agen dan tidak bisa dilelang.</p>
              </div>
            );
          }
          const startPriceRaw = startPriceByProp[m.id] ?? String(Math.min(m.maxStart, Math.max(m.minStart, Math.floor(m.purchasePrice / 2))));
          const startPrice = Number(startPriceRaw);
          const duration = durationByProp[m.id] ?? p.auctionDurationsMin[0] ?? 30;
          const maxStart = m.maxStart;
          const startInvalid = startPrice < m.minStart || startPrice > maxStart;
          return (
            <div key={m.id} className={`border-b border-[var(--border)] py-3 last:border-0${freshProps.has(m.id) ? " anim-prop-in" : ""}`}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong>{m.name}</strong>
                <span className="text-sm text-[var(--dim)]">nilai beli {fmt(m.purchasePrice)} gold · net {fmt(m.net)}/hari</span>
                {m.inAuction && <span className="text-xs font-bold" style={{ color: "var(--gold-text)" }}>SEDANG DILELANG</span>}
              </div>
              <p className="text-sm text-[var(--dim)] mt-0.5">
                {m.rentClaimedToday
                  ? "Sewa hari ini: sudah dikumpulkan — klaim berikutnya setelah pukul 07.00 WIB (tengah malam UTC)."
                  : `Sewa hari ini: belum dikumpulkan (${fmt(m.rent)} sewa − ${fmt(m.upkeep)} upkeep = +${fmt(m.net)} gold).`}
              </p>
              <div className="flex flex-wrap items-center gap-2 mt-2">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={m.rentClaimedToday}
                  onClick={() => act(() => api.collectRent({ token, propertyId: m.id }))}
                >
                  Kumpulkan sewa (+{fmt(m.net)})
                </button>
                {confirmProp === `sell-${m.id}` ? (
                  <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi jual ${m.name} ke Agen`}>
                    <span className="text-sm font-semibold">Jual {m.name} ke Agen sekarang seharga {fmt(m.agentValue)} gold (75% × min(harga beli {fmt(m.purchasePrice)}, katalog))? Properti dan sewanya hilang permanen.</span>
                    <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmProp(null); act(() => api.sellToAgent({ token, propertyId: m.id })); }}>Ya, jual {fmt(m.agentValue)} gold</button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmProp(null)}>Batal</button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-sm btn-ghost" disabled={m.inAuction} aria-expanded={false}
                    onClick={() => setConfirmProp(`sell-${m.id}`)}>
                    Jual ke Agen ({fmt(m.agentValue)} gold)
                  </button>
                )}
                {m.inAuction && (
                  <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                    Jual ke Agen nonaktif: {m.name} sedang dalam lelang aktif — tunggu sampai lelang selesai.
                  </span>
                )}
              </div>
              {!m.inAuction && (
                <div className="flex flex-wrap items-end gap-2 mt-2">
                  <label className="flex flex-col gap-1 text-sm">Harga awal lelang
                    <input
                      {...FIELDS.listAuction.startPrice}
                      aria-label={`Harga awal lelang ${m.name}`}
                      className="field"
                      style={{ width: 120 }}
                      type="number"
                      value={startPriceRaw}
                      onChange={(e) => { setStartPriceByProp({ ...startPriceByProp, [m.id]: e.target.value }); setConfirmProp(null); }}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">Durasi
                    <select
                      aria-label={`Durasi lelang ${m.name}`}
                      className="field"
                      value={duration}
                      onChange={(e) => { setDurationByProp({ ...durationByProp, [m.id]: Number(e.target.value) }); setConfirmProp(null); }}
                    >
                      {p.auctionDurationsMin.map((d) => (
                        <option key={d} value={d}>{durationLabel(d)}</option>
                      ))}
                    </select>
                  </label>
                  {confirmProp === `auction-${m.id}` ? (
                    <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi lelang ${m.name}`}>
                      <span className="text-sm font-semibold">
                        Lelang {m.name} mulai {fmt(startPrice)} gold selama {durationLabel(duration)}? Bila terjual di harga awal, kamu menerima {fmt(startPrice - Math.max(1, Math.ceil(startPrice * p.auctionFeePct / 100)))} gold setelah fee lelang {p.auctionFeePct}% (dibulatkan ke atas, minimal 1 gold; setengah fee masuk kas negara penjual, sisanya kas dunia).
                      </span>
                      <button type="button" className="btn btn-sm btn-gold" onClick={() => { setConfirmProp(null); act(() => api.listAuction({ token, propertyId: m.id, startPrice, durationMinutes: duration as 30 })); }}>Ya, mulai lelang</button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmProp(null)}>Batal</button>
                    </span>
                  ) : (
                    <button type="button" className="btn btn-sm" disabled={startInvalid} aria-expanded={false}
                      onClick={() => setConfirmProp(`auction-${m.id}`)}>
                      <Icon name="scale" size={14} /> Lelang
                    </button>
                  )}
                  {startInvalid && (
                    <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                      Harga awal harus {fmt(m.minStart)}–{fmt(maxStart)} gold (min 25% katalog, maks 2× harga beli {fmt(m.purchasePrice)} gold; properti legacy murah tetap bisa dilelang di harga lantai). Basis pemenang dibatasi harga katalog sehingga sewa tidak bisa digelembungkan.
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* ---------- Lelang Properti ---------- */}
      <h3 className="font-bold mt-5">Lelang Properti</h3>
      <p className="text-sm text-[var(--dim)] mt-0.5">
        Tawaran di-escrow penuh; penawar yang kalah dikembalikan utuh begitu ada tawaran lebih tinggi. Anti-snipe: tawaran pada 5 menit terakhir memperpanjang batas lelang jadi 5 menit dari tawaran itu, total perpanjangan maks 60 menit dari batas awal. Pemenang membayar harga akhir, penjual menerima harga akhir dikurangi fee lelang {p.auctionFeePct}%. Hasil lelang diputuskan server saat batas waktu lewat — buka lagi panel ini setelah hitung mundur habis.
      </p>
      {p.auctions.length === 0 && (
        <p className="text-sm text-[var(--dim)] mt-2">Belum ada lelang aktif — belum ada warga yang melelang propertinya. Lelang pertamamu bisa dimulai dari daftar Properti Saya di atas.</p>
      )}
      <div className="mt-1">
        {p.auctions.map((a) => {
          const typedBidRaw = bidByAuction[a.id];
          const bidRaw = typedBidRaw ?? String(a.minBid);
          const bid = Number(bidRaw);
          const bidTooLow = !(bid >= a.minBid);
          const goldShort = !bidTooLow && me.gold < bid;
          return (
            <div key={a.id} className="border-b border-[var(--border)] py-3 last:border-0">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong>{a.propertyName}</strong>
                <span className="text-sm text-[var(--dim)]">penjual {a.sellerName ?? "—"} · nilai beli {fmt(a.purchasePrice)} gold</span>
                <span className="flex-1" />
                <span className="text-sm font-semibold tabular-nums">berakhir dalam {timeLeft(a.endsAt, world.serverNow)}</span>
              </div>
              <p className="text-sm text-[var(--dim)] mt-0.5 tabular-nums">
                {a.highestBid !== null
                  ? <>Tawaran tertinggi <strong style={{ color: "var(--text)" }}>{fmt(a.highestBid)} gold</strong> oleh {a.highestBidderName ?? "—"} · {a.bidCount} tawaran · tawaran minimum berikutnya {fmt(a.minBid)} gold</>
                  : <>Belum ada tawaran · harga awal {fmt(a.startPrice)} gold · tawaran minimum {fmt(a.minBid)} gold</>}
              </p>
              <p className="text-sm text-[var(--dim)] mt-0.5 tabular-nums">
                Basis pemenang bila menang di tawaran tertinggi: {a.winnerBasis !== null ? `${fmt(a.winnerBasis)} gold` : "—"} · sewa bersih/hari pada basis penjual: {a.netRent !== null ? `${fmt(a.netRent)} gold` : "—"} · nilai jual ke Agen: {a.agentValue !== null ? `${fmt(a.agentValue)} gold` : "—"} · sewa hari ini {a.rentClaimedToday ? "sudah diklaim penjual (pemenang tetap bisa klaim di hari penyelesaian — basis sewa direset saat lelang selesai)" : "belum diklaim"}.
              </p>
              {a.mine ? (
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  <span className="text-sm font-semibold">Lelangmu sendiri.</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={a.bidCount > 0}
                    onClick={() => act(() => api.cancelAuction({ token, auctionId: a.id }))}
                  >
                    Batalkan lelang
                  </button>
                  {a.bidCount > 0 && (
                    <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                      Batalkan nonaktif: sudah ada {a.bidCount} tawaran masuk — lelang berjalan sampai batas waktunya.
                    </span>
                  )}
                </div>
              ) : a.myTopBid ? (
                <p className="text-sm font-semibold mt-2" style={{ color: "var(--gold-text)" }}>
                  Kamu penawar tertinggi saat ini ({fmt(a.highestBid ?? 0)} gold di-escrow). Bila ada tawaran lebih tinggi, goldmu kembali penuh otomatis. Bila menang: penjual menerima harga akhir dikurangi fee lelang 5% (dibulatkan ke atas, min 1) — separuh fee ke kas negara penjual, sisanya ke kas dunia.
                </p>
              ) : (
                <div className="flex flex-wrap items-end gap-2 mt-2">
                  <label className="flex flex-col gap-1 text-sm">Tawaranmu (gold)
                    <input
                      {...FIELDS.placeBid.amount}
                      aria-label={`Tawaran untuk lelang ${a.propertyName}`}
                      className="field"
                      style={{ width: 130 }}
                      type="number"
                      value={bidRaw}
                      onChange={(e) => { setBidByAuction({ ...bidByAuction, [a.id]: e.target.value }); setConfirmProp(null); }}
                    />
                  </label>
                  {confirmProp === `bid-${a.id}` ? (
                    <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Konfirmasi tawaran lelang ${a.propertyName}`}>
                      <span className="text-sm font-semibold">Tawar {fmt(bid)} gold untuk {a.propertyName}? Seluruhnya di-escrow sekarang; kembali penuh otomatis bila ada tawaran lebih tinggi; bila menang kamu membayar {fmt(bid)} gold.</span>
                      <button type="button" className="btn btn-sm btn-gold" disabled={goldShort} onClick={() => { setConfirmProp(null); act(() => api.placeBid({ token, auctionId: a.id, amount: bid })); }}>Ya, escrow {fmt(bid)} gold</button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmProp(null)}>Batal</button>
                    </span>
                  ) : (
                    <button type="button" className="btn btn-sm btn-gold" disabled={goldShort || bidTooLow} aria-expanded={false}
                      onClick={() => setConfirmProp(`bid-${a.id}`)}>
                      Tawar {fmt(bid)} gold
                    </button>
                  )}
                  {(bidTooLow || goldShort) && (
                    <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                      {bidTooLow
                        ? `Tawar nonaktif: tawaran minimum lelang ini ${fmt(a.minBid)} gold.`
                        : `Tawar nonaktif: gold kurang ${fmt(bid - me.gold)} — tawaran di-escrow penuh saat dipasang.`}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {p.results.length > 0 && (
        <>
          <h4 className="font-bold mt-4 text-sm">Lelang terakhir yang selesai</h4>
          <div className="mt-1">
            {p.results.map((r) => (
              <div
                key={r.id}
                className={`flex flex-wrap items-baseline gap-x-2 border-b border-[var(--border)] py-2 last:border-0 text-sm${freshResults.has(r.id) ? " anim-prop-in" : ""}`}
              >
                <strong>{r.propertyName}</strong>
                <span className="text-[var(--dim)]">dari {r.sellerName ?? "—"}</span>
                {r.status === "sold" && (
                  <span>terjual ke <strong>{r.winnerName ?? "—"}</strong> seharga <strong className="tabular-nums">{fmt(r.finalPrice ?? 0)} gold</strong></span>
                )}
                {r.status === "expired" && <span>berakhir tanpa tawaran — properti kembali ke pemiliknya</span>}
                {r.status === "cancelled" && <span>dibatalkan penjual sebelum ada tawaran</span>}
                {r.mine && <span className="text-xs font-bold" style={{ color: "var(--gold-text)" }}>MELIBATKANMU</span>}
              </div>
            ))}
          </div>
        </>
      )}
    </Section>
  );
}
