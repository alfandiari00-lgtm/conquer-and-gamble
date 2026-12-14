// Perdagangan — direct citizen-to-citizen trading (Torn Trade model), a
// Section inside the Pasar & Bursa tab: the THIRD section after Pasar
// pemain and Bursa Saham (no 10th tab). Every number and button state
// comes from the server snapshot (world.trading); the only local state
// is the create-offer form and the one-shot reveal bookkeeping. All
// rules (escrow, 6-hour expiry, 3-active-offer limits, no tax) are
// enforced by server actions — see server/src/trading.ts.

import { useEffect, useRef, useState } from "react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import { ITEM_NAMES, fmt, type TradeOfferView, type TradeSideView, type World } from "./lib";
import { Section, useToken, type Act } from "./panels";

const FIELDS = actionFields<typeof Actions>();

const STATUS_LABELS: Record<string, string> = {
  pending: "Menunggu penerimaan",
  "accepted-locked": "Terkunci — menunggu konfirmasi akhir",
  completed: "Selesai",
  cancelled: "Dibatalkan",
  rejected: "Ditolak",
  expired: "Kedaluwarsa",
};

function sideText(side: TradeSideView): string {
  const parts: string[] = [];
  if (side.gold > 0) parts.push(`${fmt(side.gold)} gold`);
  if (side.knc > 0) parts.push(`${side.knc.toLocaleString("id-ID")} KNC`);
  for (const s of side.shares) parts.push(`${fmt(s.qty)} saham ${s.companyName}`);
  for (const it of side.items) parts.push(`${fmt(it.qty)} × ${ITEM_NAMES[it.item] ?? it.itemName}`);
  return parts.length > 0 ? parts.join(" + ") : "tidak ada apa-apa (sisi hadiah)";
}

interface SideForm {
  gold: string;
  knc: string;
  shares: { companyId: number; qty: string }[];
  items: { item: string; qty: string }[];
}

const emptyForm = (): SideForm => ({ gold: "0", knc: "0", shares: [], items: [] });

function toReqSide(s: SideForm) {
  const shareMap = new Map<number, number>();
  for (const sh of s.shares) {
    const q = Math.floor(Number(sh.qty) || 0);
    if (sh.companyId > 0 && q > 0) shareMap.set(sh.companyId, (shareMap.get(sh.companyId) ?? 0) + q);
  }
  const itemMap = new Map<string, number>();
  for (const it of s.items) {
    const q = Math.floor(Number(it.qty) || 0);
    if (q > 0) itemMap.set(it.item, (itemMap.get(it.item) ?? 0) + q);
  }
  return {
    gold: Math.max(0, Math.floor(Number(s.gold) || 0)),
    knc: Math.max(0, Number(s.knc) || 0),
    shares: [...shareMap.entries()].map(([companyId, qty]) => ({ companyId, qty })),
    items: [...itemMap.entries()].map(([item, qty]) => ({ item, qty })),
  };
}

function reqText(side: ReturnType<typeof toReqSide>, companies: World["companies"]): string {
  const parts: string[] = [];
  if (side.gold > 0) parts.push(`${fmt(side.gold)} gold`);
  if (side.knc > 0) parts.push(`${side.knc.toLocaleString("id-ID")} KNC`);
  for (const s of side.shares) parts.push(`${fmt(s.qty)} saham ${companies.find((c) => c.id === s.companyId)?.name ?? `perusahaan #${s.companyId}`}`);
  for (const it of side.items) parts.push(`${fmt(it.qty)} × ${ITEM_NAMES[it.item] ?? it.item}`);
  return parts.length > 0 ? parts.join(" + ") : "tidak ada apa-apa (sisi hadiah)";
}

function OfferCard({ offer, act, fresh }: { offer: TradeOfferView; world: World; act: Act; fresh: boolean }) {
  const token = useToken();
  const iAmInitiator = offer.role === "initiator";
  const otherName = (iAmInitiator ? offer.counterpartyName : offer.initiatorName) ?? "Warga lain";
  const mySide = iAmInitiator ? offer.initiatorOffer : offer.counterpartyOffer;
  const theirSide = iAmInitiator ? offer.counterpartyOffer : offer.initiatorOffer;
  const active = offer.status === "pending" || offer.status === "accepted-locked";
  return (
    <div className={`border-b border-[var(--border)] py-3 last:border-0${fresh ? " anim-trade-in" : ""}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <strong>Tawaran #{offer.id}</strong>
        <span className="text-sm">{iAmInitiator ? `ke ${otherName}` : `dari ${otherName}`}</span>
        <span
          className="text-xs font-bold rounded-full px-2 py-0.5"
          style={{
            background: offer.status === "completed" ? "var(--gold)" : "var(--surface-2)",
            color: offer.status === "completed" ? "#171106" : "var(--text)",
            border: "1px solid var(--border)",
          }}
        >
          {STATUS_LABELS[offer.status] ?? offer.status}
        </span>
        <span className="flex-1" />
        {active && <span className="text-xs text-[var(--dim)]">Kedaluwarsa dalam {offer.expiresText}</span>}
      </div>
      <div className="mt-1 grid gap-1 text-sm">
        <p>
          <span className="font-semibold">Kamu memberi:</span> {sideText(mySide)}
          {iAmInitiator && offer.status === "pending" && <span className="text-[var(--dim)]"> (sudah di-escrow)</span>}
          {!iAmInitiator && offer.locked && <span className="text-[var(--dim)]"> (sudah di-escrow)</span>}
        </p>
        <p>
          <span className="font-semibold">{otherName} memberi:</span> {sideText(theirSide)}
          {iAmInitiator && offer.locked && <span className="text-[var(--dim)]"> (sudah di-escrow)</span>}
          {!iAmInitiator && offer.status === "pending" && <span className="text-[var(--dim)]"> (di-escrow saat kamu menekan Terima)</span>}
        </p>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {offer.status === "pending" && offer.role === "counterparty" && (
          <>
            <button type="button" className="btn btn-sm" onClick={() => act(() => api.acceptTradeOffer({ token, offerId: offer.id }))}>
              Terima — kunci tawaran
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.rejectTradeOffer({ token, offerId: offer.id }))}>
              Tolak
            </button>
            <span className="text-xs text-[var(--dim)]">Terima menahan sisimu di escrow dan mengunci isi tawaran; {otherName} lalu memberi Konfirmasi akhir.</span>
          </>
        )}
        {offer.status === "pending" && offer.role === "initiator" && (
          <>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelTradeOffer({ token, offerId: offer.id }))}>
              Batalkan
            </button>
            <span className="text-xs text-[var(--dim)]">Menunggu {otherName} menekan Terima. Batalkan kapan saja untuk menarik kembali escrow-mu utuh.</span>
          </>
        )}
        {offer.status === "accepted-locked" && offer.role === "initiator" && (
          <>
            <button type="button" className="btn btn-sm btn-gold" onClick={() => act(() => api.confirmTradeOffer({ token, offerId: offer.id }))}>
              Konfirmasi akhir — tukar sekarang
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelTradeOffer({ token, offerId: offer.id }))}>
              Batalkan
            </button>
            <span className="text-xs text-[var(--dim)]">Kedua sisi sudah terkunci di escrow. Konfirmasi akhir menukarnya sekaligus; Batalkan mengembalikan semuanya.</span>
          </>
        )}
        {offer.status === "accepted-locked" && offer.role === "counterparty" && (
          <>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => act(() => api.cancelTradeOffer({ token, offerId: offer.id }))}>
              Batalkan
            </button>
            <span className="text-xs text-[var(--dim)]">Terkunci — Konfirmasi akhir hanya bisa diberikan oleh {otherName}. Batalkan bila berubah pikiran; escrow kedua pihak kembali penuh.</span>
          </>
        )}
        {offer.status === "completed" && (
          <span className="text-xs text-[var(--dim)]">Kedua sisi sudah bertukar. Perdagangan ini menghitung ke pencapaian Pedagang / Negosiator kedua pihak.</span>
        )}
        {(offer.status === "cancelled" || offer.status === "rejected" || offer.status === "expired") && (
          <span className="text-xs text-[var(--dim)]">Semua escrow sudah dikembalikan penuh ke pemiliknya — tidak ada yang berpindah.</span>
        )}
      </div>
    </div>
  );
}

export function TradingSection({ world, act, presetCitizenId }: { world: World; act: Act; presetCitizenId: number | null }) {
  const token = useToken();
  const me = world.me;
  const t = world.trading;
  const others = world.players.filter((p) => p.id !== me.id);
  const [counterpartyId, setCounterpartyId] = useState<number>(0);
  const [mine, setMine] = useState<SideForm>(emptyForm());
  const [confirmTrade, setConfirmTrade] = useState(false);
  const [theirs, setTheirs] = useState<SideForm>(emptyForm());

  // "Tawar dagang" in the Warga tab lands here with the citizen pre-filled.
  useEffect(() => {
    if (presetCitizenId !== null && presetCitizenId !== me.id) setCounterpartyId(presetCitizenId);
  }, [presetCitizenId, me.id]);

  const counterparty = others.find((p) => p.id === counterpartyId) ?? others[0];
  const ipoCompanies = world.companies.filter((c) => c.ipo);
  const mySharesOf = (companyId: number) => world.holdings.find((h) => h.companyId === companyId && h.citizenId === me.id)?.qty ?? 0;
  const theirSharesOf = (companyId: number) =>
    counterparty ? (world.holdings.find((h) => h.companyId === companyId && h.citizenId === counterparty.id)?.qty ?? 0) : 0;
  const founderFree = (companyId: number, ownerId: number, held: number) => {
    const company = world.companies.find((c) => c.id === companyId);
    return company && company.ownerId === ownerId ? Math.max(0, held - 510) : held;
  };

  const myReq = toReqSide(mine);
  const theirReq = toReqSide(theirs);
  const bothEmpty =
    myReq.gold === 0 && myReq.knc === 0 && myReq.shares.length === 0 && myReq.items.length === 0 &&
    theirReq.gold === 0 && theirReq.knc === 0 && theirReq.shares.length === 0 && theirReq.items.length === 0;
  const createReason: string | null = !counterparty
    ? null
    : t.pendingOutgoing >= t.maxActive
      ? `Tawaran keluar sudah ${t.maxActive} yang aktif — selesaikan atau batalkan satu dulu.`
      : bothEmpty
        ? "Tawaran kosong — isi setidaknya satu sisi (gold, KNC, saham, atau barang)."
        : myReq.gold > me.gold
          ? `Emas tidak cukup: sisimu meminta ${fmt(myReq.gold)} gold, kamu punya ${fmt(me.gold)}.`
          : myReq.knc > me.knc
            ? `KNC tidak cukup: sisimu meminta ${myReq.knc.toLocaleString("id-ID")} KNC, kamu punya ${me.knc.toLocaleString("id-ID")}.`
            : (() => {
                for (const sh of myReq.shares) {
                  const free = founderFree(sh.companyId, me.id, mySharesOf(sh.companyId));
                  if (sh.qty > free) return `Saham tidak cukup: kamu bisa melepas ${fmt(free)} lembar saham ${world.companies.find((c) => c.id === sh.companyId)?.name ?? ""} (510 lembar pendiri terkunci).`;
                }
                for (const it of myReq.items) {
                  if (it.qty > (world.inventory[it.item] ?? 0)) return `Barang tidak cukup: kamu punya ${fmt(world.inventory[it.item] ?? 0)} × ${ITEM_NAMES[it.item] ?? it.item}.`;
                }
                for (const sh of theirReq.shares) {
                  const free = founderFree(sh.companyId, counterparty.id, theirSharesOf(sh.companyId));
                  if (sh.qty > free) return `${counterparty.name} hanya bisa melepas ${fmt(free)} lembar saham ${world.companies.find((c) => c.id === sh.companyId)?.name ?? ""}.`;
                }
                return null;
              })();

  // ---- one-shot reveals: a newly created offer card and a card whose
  // status just flipped to accepted-locked each get ONE 200ms reveal;
  // opening the page (or the 2.5s poll) replays nothing. ----
  const allOffers = [...t.incoming, ...t.outgoing];
  const seenRef = useRef<Set<string> | null>(null);
  const [freshKeys, setFreshKeys] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const keys = allOffers.map((o) => `${o.id}:${o.status}`);
    if (seenRef.current === null) {
      seenRef.current = new Set(keys);
      return;
    }
    const fresh = keys.filter((k) => !seenRef.current!.has(k));
    for (const k of keys) seenRef.current.add(k);
    if (fresh.length > 0) {
      setFreshKeys(new Set(fresh));
      const timer = window.setTimeout(() => setFreshKeys(new Set()), 500);
      return () => window.clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t.incoming, t.outgoing]);

  const sideForm = (
    label: string,
    note: string,
    form: SideForm,
    setFormRaw: (f: SideForm) => void,
    fieldsPrefix: "initiatorOffer" | "counterpartyOffer",
    holderSharesOf: (companyId: number) => number,
  ) => {
    const setForm = (f: SideForm) => { setFormRaw(f); setConfirmTrade(false); };
    return (
      <fieldset className="panel p-3" style={{ background: "var(--surface-2)" }}>
        <legend className="px-1 text-sm font-bold">{label}</legend>
        <p className="text-xs text-[var(--dim)] mb-2">{note}</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-sm" style={{ flex: "1 1 120px" }}>
            Gold
            <input {...FIELDS.createTradeOffer[fieldsPrefix].gold} aria-label={`${label} — gold`} className="field" value={form.gold} onChange={(e) => setForm({ ...form, gold: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-sm" style={{ flex: "1 1 120px" }}>
            KNC
            <input {...FIELDS.createTradeOffer[fieldsPrefix].knc} aria-label={`${label} — KNC`} className="field" value={form.knc} onChange={(e) => setForm({ ...form, knc: e.target.value })} />
          </label>
        </div>
        <div className="mt-3 grid gap-2">
          <p className="text-sm font-semibold">Saham (boleh beberapa perusahaan IPO)</p>
          {form.shares.map((sh, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-sm" style={{ flex: "2 1 180px" }}>
                Perusahaan saham {i + 1}
                <select aria-label={`${label} — perusahaan saham ${i + 1}`} className="field" value={sh.companyId}
                  onChange={(e) => setForm({ ...form, shares: form.shares.map((x, j) => j === i ? { ...x, companyId: Number(e.target.value) } : x) })}>
                  <option value={0}>— pilih perusahaan —</option>
                  {ipoCompanies.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} (dipegang: {fmt(holderSharesOf(c.id))})</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm" style={{ flex: "1 1 100px" }}>
                Lembar
                <input type="number" min={0} max={1000} step={1} aria-label={`${label} — jumlah lembar saham ${i + 1}`} className="field" value={sh.qty}
                  onChange={(e) => setForm({ ...form, shares: form.shares.map((x, j) => j === i ? { ...x, qty: e.target.value } : x) })} />
              </label>
              <button type="button" className="btn btn-sm btn-ghost" aria-label={`Hapus baris saham ${i + 1} dari ${label}`}
                onClick={() => setForm({ ...form, shares: form.shares.filter((_, j) => j !== i) })}>Hapus</button>
            </div>
          ))}
          <div>
            <button type="button" className="btn btn-sm btn-ghost" disabled={ipoCompanies.length === 0}
              onClick={() => setForm({ ...form, shares: [...form.shares, { companyId: ipoCompanies[0]?.id ?? 0, qty: "0" }] })}>
              + Tambah perusahaan saham
            </button>
            {ipoCompanies.length === 0 && (
              <span className="ml-2 text-xs text-[var(--dim)]">Belum ada perusahaan IPO — sisi saham aktif begitu ada perusahaan Level 5 yang IPO.</span>
            )}
          </div>
        </div>
        <div className="mt-3 grid gap-2">
          <p className="text-sm font-semibold">Barang (boleh beberapa jenis)</p>
          {form.items.map((it, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-sm" style={{ flex: "2 1 180px" }}>
                Barang {i + 1}
                <select aria-label={`${label} — barang ${i + 1}`} className="field" value={it.item}
                  onChange={(e) => setForm({ ...form, items: form.items.map((x, j) => j === i ? { ...x, item: e.target.value } : x) })}>
                  {Object.entries(ITEM_NAMES).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm" style={{ flex: "1 1 100px" }}>
                Jumlah
                <input type="number" min={0} max={100000} step={1} aria-label={`${label} — jumlah barang ${i + 1}`} className="field" value={it.qty}
                  onChange={(e) => setForm({ ...form, items: form.items.map((x, j) => j === i ? { ...x, qty: e.target.value } : x) })} />
              </label>
              <button type="button" className="btn btn-sm btn-ghost" aria-label={`Hapus baris barang ${i + 1} dari ${label}`}
                onClick={() => setForm({ ...form, items: form.items.filter((_, j) => j !== i) })}>Hapus</button>
            </div>
          ))}
          <div>
            <button type="button" className="btn btn-sm btn-ghost"
              onClick={() => setForm({ ...form, items: [...form.items, { item: "roti", qty: "0" }] })}>
              + Tambah jenis barang
            </button>
          </div>
        </div>
      </fieldset>
    );
  };
  return (
    <Section
      icon="scale"
      title="Perdagangan"
      flavour="Dagang langsung antar dua warga yang disebut namanya — lawan dari Pasar yang anonim. Tanpa pajak — dagang langsung antar warga. Alurnya: tawaran → lawan menekan Terima (kedua sisi terkunci di escrow) → kamu Konfirmasi akhir dan kedua sisi bertukar sekaligus. Tawaran kedaluwarsa dalam 6 jam; escrow dikembalikan penuh bila batal, ditolak, atau kedaluwarsa."
    >
      <p className="text-sm mb-3">
        Kamu sudah menyelesaikan <strong className="tabular-nums">{fmt(t.tradesCompleted)}</strong> perdagangan
        {t.tradesCompleted < 10 ? <> — pencapaian Negosiator menunggu di {fmt(t.tradesCompleted)}/10.</> : <> — pencapaian Negosiator (10 perdagangan) sudah terpenuhi.</>}
        {" "}Tawaran aktif: <strong className="tabular-nums">{t.pendingIncoming}</strong> masuk · <strong className="tabular-nums">{t.pendingOutgoing}</strong> keluar (maks {t.maxActive} per arah).
      </p>

      <h3 className="font-bold text-sm mb-2">Buat tawaran baru</h3>
      {others.length === 0 && (
        <p className="text-sm text-[var(--dim)]">Belum ada warga lain — perdagangan butuh lawan dagang. Daftarkan akun kedua di browser lain, lalu kembali ke sini.</p>
      )}
      {others.length > 0 && counterparty && (
        <div className="grid gap-3">
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Lawan dagang
            <select
              aria-label="Lawan dagang"
              className="field"
              style={{ width: "min(360px, 100%)" }}
              value={counterparty.id}
              onChange={(e) => { setCounterpartyId(Number(e.target.value)); setConfirmTrade(false); }}
            >
              {others.map((p) => (
                <option key={p.id} value={p.id}>{p.name} · Lv {p.level} · {p.regionName}</option>
              ))}
            </select>
          </label>
          {sideForm(
            "Kamu memberi",
            "Sisimu langsung di-escrow saat tawaran dibuat — gold, KNC, saham, dan barangnya tidak bisa dipakai untuk hal lain sampai tawaran selesai, batal, ditolak, atau kedaluwarsa.",
            mine,
            setMine,
            "initiatorOffer",
            mySharesOf,
          )}
          {sideForm(
            `${counterparty.name} memberi`,
            `Saham ${counterparty.name} diperiksa di sini dari kepemilikan publiknya; saldo gold/KNC/barangnya bersifat pribadi sehingga tidak ditampilkan — server memeriksa ketiganya terhadap kepemilikan aslinya dan menolak tawaran yang melebihi miliknya. Sisinya di-escrow saat mereka menekan Terima.`,
            theirs,
            setTheirs,
            "counterpartyOffer",
            theirSharesOf,
          )}
          <div className="flex flex-wrap items-center gap-2">
            {confirmTrade && !createReason ? (
              <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Konfirmasi escrow tawaran dagang">
                <span className="text-sm font-semibold">
                  Kirim ke {counterparty.name}? Kamu memberi <strong>{reqText(myReq, world.companies)}</strong> — langsung di-escrow dan terkunci sampai tawaran selesai/batal/ditolak/kedaluwarsa ({t.ttlHours} jam).
                  {counterparty.name} memberi <strong>{reqText(theirReq, world.companies)}</strong>, di-escrow saat mereka menekan Terima.
                </span>
                <button type="button" className="btn btn-gold"
                  onClick={() => {
                    setConfirmTrade(false);
                    act(async () => {
                      const r = await api.createTradeOffer({ token, counterpartyId: counterparty.id, initiatorOffer: myReq, counterpartyOffer: theirReq });
                      setMine(emptyForm());
                      setTheirs(emptyForm());
                      return r;
                    });
                  }}>
                  Ya, escrow & kirim
                </button>
                <button type="button" className="btn btn-ghost" onClick={() => setConfirmTrade(false)}>Batal</button>
              </span>
            ) : (
              <button type="button" className="btn btn-gold" disabled={createReason !== null} aria-expanded={false}
                onClick={() => setConfirmTrade(true)}>
                Kirim tawaran ke {counterparty.name}
              </button>
            )}
            {createReason && (
              <span className="text-xs font-semibold" style={{ color: "var(--danger)" }}>
                Tawaran nonaktif: {createReason}
              </span>
            )}
            {!createReason && (
              <span className="text-xs text-[var(--dim)]">Tanpa pajak. Tawaran berlaku {t.ttlHours} jam.</span>
            )}
          </div>
        </div>
      )}

      <h3 className="font-bold text-sm mt-5 mb-1">Tawaran masuk</h3>
      {t.incoming.length === 0 && (
        <p className="text-sm text-[var(--dim)]">Belum ada tawaran masuk. Warga lain bisa mengirim tawaran dagang kepadamu dari formulir di atas — atau tawarkan duluan lewat daftar Tawaran keluar.</p>
      )}
      {t.incoming.map((o) => (
        <OfferCard key={o.id} offer={o} world={world} act={act} fresh={freshKeys.has(`${o.id}:${o.status}`)} />
      ))}

      <h3 className="font-bold text-sm mt-5 mb-1">Tawaran keluar</h3>
      {t.outgoing.length === 0 && (
        <p className="text-sm text-[var(--dim)]">Belum ada tawaran. Pilih warga dan buat tawaran pertama.</p>
      )}
      {t.outgoing.map((o) => (
        <OfferCard key={o.id} offer={o} world={world} act={act} fresh={freshKeys.has(`${o.id}:${o.status}`)} />
      ))}
    </Section>
  );
}
