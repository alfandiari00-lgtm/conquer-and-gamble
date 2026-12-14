// The shared Indonesia map in Phaser 3.60: 38 daerah polygons on a deep teal
// sea. White = no country founded; a country's colour (gold by default) =
// founded. Redraws whenever the polled world snapshot changes, so other
// players' foundings, conquests and rebellions appear without a reload.
//
// Labels: every daerah is labelled. Big provinces carry their name inside
// the polygon; small ones (Bali, Yogyakarta, Kepri, Babel, Jakarta…) get a
// pill label nudged into open sea with a leader line, resolved against the
// labels already placed so names never stack, and clamped inside the canvas
// so nothing clips at the edges. Click zones are the real polygons plus a
// generous pad around small provinces. The camera zooms (buttons, wheel)
// and pans (drag) so tight corners stay readable.

import { useEffect, useRef, useState } from "react";
import Phaser from "phaser";
import { PROVINCES } from "./assets/provinces";
import type { RegionState, TravelState } from "./lib";

interface MapProps {
  regions: RegionState[];
  myRegionId: string;
  selectedId: string | null;
  travel?: TravelState | null;
  warRegionIds?: string[];
  serverNow?: number;
  onSelect: (id: string) => void;
}

const WEATHER_GLYPH: Record<string, { glyph: string; color: string }> = {
  cerah: { glyph: "☀", color: "#e3c34c" },
  berawan: { glyph: "☁", color: "#cfd8cf" },
  hujan: { glyph: "☂", color: "#7db8e8" },
  badai: { glyph: "⚡", color: "#c9a7eb" },
};

const WORLD_W = 860;
const WORLD_H = 500;


interface LabelSpot {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  outside: boolean;
}

function pointInProvince(prov: (typeof PROVINCES)[number], wx: number, wy: number): boolean {
  const inRing = (ring: number[]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const xi = ring[i]!;
      const yi = ring[i + 1]!;
      const xj = ring[j]!;
      const yj = ring[j + 1]!;
      if (yi > wy !== yj > wy && wx < ((xj - xi) * (wy - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  return prov.p.some(inRing);
}

// A label only "fits on land" when its whole span — left edge, centre and
// right edge at that height — sits inside the province. Archipelago
// provinces fail this even with wide bounding boxes, and get pill labels.
function labelFitsOnLand(prov: (typeof PROVINCES)[number], w: number, cx?: number, cy?: number): boolean {
  const ax = cx ?? prov.c[0];
  const ay = cy ?? prov.c[1];
  return (
    pointInProvince(prov, ax, ay) &&
    pointInProvince(prov, ax - w / 2 + 3, ay) &&
    pointInProvince(prov, ax + w / 2 - 3, ay)
  );
}

// Place every label: provinces sorted largest-first claim their anchor;
// each label takes the first candidate spot that doesn't overlap a placed
// one, then everything is clamped inside the canvas. A label counts as
// "inside" only when the polygon is big enough AND the anchor actually
// sits on land — archipelago provinces (Kepri, Maluku, NTT) have wide
// bounding boxes but sea at their anchor, so they get pill labels too.
// Widths/heights come from REAL Phaser text measurement at draw time
// (sizes), never from a character-count estimate — an estimate is what
// let the east-edge Papua labels run off the canvas in earlier builds.
function placeLabels(myRegionId: string, sizes: Map<string, { w: number; h: number }>): Map<string, LabelSpot> {
  const items = PROVINCES.map((prov) => {
    const xs = prov.p.flatMap((ring) => ring.filter((_, i) => i % 2 === 0));
    const ys = prov.p.flatMap((ring) => ring.filter((_, i) => i % 2 === 1));
    const bw = Math.max(...xs) - Math.min(...xs);
    const bh = Math.max(...ys) - Math.min(...ys);
    return { prov, bw, bh, area: bw * bh };
  }).sort((a, b) => b.area - a.area);
  const placed: LabelSpot[] = [];
  const out = new Map<string, LabelSpot>();
  const anchors = new Map<string, [number, number]>();
  // Clearance 5 around the measured pill, so a spot the pass calls free
  // is free on screen too.
  const overlapArea = (a: LabelSpot, b: LabelSpot) => {
    const ox = (a.w + b.w) / 2 + 5 - Math.abs(a.x - b.x);
    const oy = (a.h + b.h) / 2 + 5 - Math.abs(a.y - b.y);
    return ox > 0 && oy > 0 ? ox * oy : 0;
  };
  for (const { prov, bh } of items) {
    const size = sizes.get(prov.r) ?? { w: prov.n.length * 6 + 8, h: 18 };
    const w = size.w;
    const h = size.h;
    anchors.set(prov.r, prov.c);
    const [ax, ay] = prov.c;
    const inside = bh >= 16 && labelFitsOnLand(prov, w);
    // The "you are here" ring sits on my anchor — my label always rides
    // above it so the ring can never cover the name.
    const mine = prov.r === myRegionId;
    // East-edge provinces (Papua Pegunungan, Papua Selatan, Papua): their
    // anchors sit so close to the canvas edge that a centred pill of the
    // measured width would cross it — try westward spots first so the
    // label lands inside the map instead of being clamped onto the ring.
    const eastBias: [number, number][] =
      !inside && ax + w / 2 > WORLD_W - 110
        ? [
            [ax - w / 2 - 14, ay],
            [ax - w / 2 - 14, ay - 22],
            [ax - w / 2 - 14, ay + 22],
            [ax - w / 2 - 34, ay - 12],
            [ax - w / 2 - 34, ay + 12],
          ]
        : [];
    const candidates: [number, number][] = inside && !mine
      ? // On-land labels start at the anchor but may nudge within the
        // province (each nudge re-checked against the land) to dodge a
        // neighbour's label.
        ([[ax, ay], [ax, ay - 12], [ax, ay + 12], [ax - 16, ay], [ax + 16, ay], [ax, ay - 24], [ax, ay + 24], [ax - 28, ay - 12], [ax + 28, ay - 12], [ax - 28, ay + 12], [ax + 28, ay + 12]] as [number, number][]).filter(
          ([cx, cy], i) => i === 0 || labelFitsOnLand(prov, w, cx, cy),
        )
      : [
          ...eastBias,
          [ax, ay - 17],
          [ax, ay + 17],
          [ax, ay - 34],
          [ax, ay + 34],
          [ax - w / 2 - 16, ay],
          [ax + w / 2 + 16, ay],
          [ax - 34, ay - 20],
          [ax + 34, ay - 20],
          [ax - 34, ay + 20],
          [ax + 34, ay + 20],
          [ax - 52, ay - 30],
          [ax + 52, ay - 30],
          [ax - 52, ay + 30],
          [ax + 52, ay + 30],
          // Second ring — dense fallbacks so a crowded neighbourhood
          // (Riau between Sumatera Barat and Kepulauan Riau) still finds
          // a free spot instead of settling for the least-bad overlap.
          [ax - 70, ay],
          [ax + 70, ay],
          [ax, ay - 58],
          [ax, ay + 58],
          [ax - 62, ay - 42],
          [ax + 62, ay - 42],
          [ax - 62, ay + 42],
          [ax + 62, ay + 42],
          [ax - 88, ay - 24],
          [ax + 88, ay - 24],
          [ax - 88, ay + 24],
          [ax + 88, ay + 24],
          // Last resorts for provinces enclosed by a big neighbour (Papua
          // Pegunungan inside Papua): a long leader line to open sea/land.
          [ax - 78, ay - 8],
          [ax + 78, ay - 8],
          [ax, ay - 54],
          [ax, ay + 54],
          [ax, ay],
        ];
    let best: LabelSpot | null = null;
    let bestOverlap = Infinity;
    for (const [cx, cy] of candidates) {
      const spot: LabelSpot = {
        id: prov.r,
        x: Math.min(WORLD_W - w / 2 - 10, Math.max(w / 2 + 10, cx)),
        y: Math.min(WORLD_H - h / 2 - 10, Math.max(h / 2 + 10, cy)),
        w,
        h,
        outside: !inside,
      };
      const overlap = placed.reduce((sum, p) => sum + overlapArea(spot, p), 0);
      if (overlap === 0) {
        best = spot;
        break;
      }
      if (overlap < bestOverlap) {
        bestOverlap = overlap;
        best = spot;
      }
    }
    const spot = best ?? { id: prov.r, x: ax, y: ay, w, h, outside: !inside };
    placed.push(spot);
    out.set(prov.r, spot);
  }
  // Repair pass: any label that still overlaps a neighbour (dense corners
  // like Riau, wedged between Sumatera Barat, Jambi and Kepulauan Riau)
  // spirals out from its anchor in 8px steps until it finds a spot that is
  // free of every other label. Inside labels prefer spots that stay on
  // their own land; a pill in open sea beats an unreadable overlap.
  const provById = new Map(PROVINCES.map((p) => [p.r, p]));
  for (let i = placed.length - 1; i >= 0; i--) {
    const spot = placed[i]!;
    const others = placed.filter((p) => p !== spot);
    if (!others.some((p) => overlapArea(spot, p) > 0)) continue;
    const anchor = anchors.get(spot.id);
    const prov = provById.get(spot.id);
    if (!anchor || !prov) continue;
    let fixed: { x: number; y: number } | null = null;
    outer: for (let r = 16; r <= 104; r += 8) {
      for (let deg = 0; deg < 360; deg += 15) {
        const rad = (deg * Math.PI) / 180;
        const cx = Math.min(WORLD_W - spot.w / 2 - 10, Math.max(spot.w / 2 + 10, anchor[0] + Math.cos(rad) * r));
        const cy = Math.min(WORLD_H - spot.h / 2 - 10, Math.max(spot.h / 2 + 10, anchor[1] + Math.sin(rad) * r));
        const cand: LabelSpot = { ...spot, x: cx, y: cy };
        if (others.some((p) => overlapArea(cand, p) > 0)) continue;
        if (!spot.outside && !labelFitsOnLand(prov, spot.w, cx, cy)) continue;
        fixed = { x: cx, y: cy };
        break outer;
      }
    }
    if (!fixed) {
      // No on-land spot freed it — accept the nearest fully clear spot
      // even off-land rather than leave the overlap.
      outer2: for (let r = 16; r <= 104; r += 8) {
        for (let deg = 0; deg < 360; deg += 15) {
          const rad = (deg * Math.PI) / 180;
          const cx = Math.min(WORLD_W - spot.w / 2 - 10, Math.max(spot.w / 2 + 10, anchor[0] + Math.cos(rad) * r));
          const cy = Math.min(WORLD_H - spot.h / 2 - 10, Math.max(spot.h / 2 + 10, anchor[1] + Math.sin(rad) * r));
          const cand: LabelSpot = { ...spot, x: cx, y: cy };
          if (others.some((p) => overlapArea(cand, p) > 0)) continue;
          fixed = { x: cx, y: cy };
          spot.outside = true;
          break outer2;
        }
      }
    }
    if (fixed) {
      spot.x = fixed.x;
      spot.y = fixed.y;
    }
  }
  return out;
}

export function MapView({ regions, myRegionId, selectedId, travel = null, warRegionIds = [], serverNow = 0, onSelect }: MapProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const gameRef = useRef<Phaser.Game | null>(null);
  const drawRef = useRef<(() => void) | null>(null);
  const camRef = useRef<{ zoomBy: (f: number) => void; reset: () => void; panBy: (dx: number, dy: number) => void; centerOn: (id: string) => void; applyInitial: (narrowNow: boolean) => void } | null>(null);
  const propsRef = useRef({ regions, myRegionId, selectedId, travel, warRegionIds, serverNow, onSelect, onZoomOut: () => setFullMapSeen(true) });
  propsRef.current = { regions, myRegionId, selectedId, travel, warRegionIds, serverNow, onSelect, onZoomOut: () => setFullMapSeen(true) };
  // On a phone-width canvas the map opens zoomed 1.8× onto the player's own
  // daerah (labels stay readable); the "Lihat seluruh peta" button is shown
  // until the player first zooms out to the whole archipelago.
  const [narrow, setNarrow] = useState(false);
  const [fullMapSeen, setFullMapSeen] = useState(false);
  const narrowRef = useRef<boolean | null>(null);
  useEffect(() => {
    const update = () => {
      const nowNarrow = (hostRef.current?.clientWidth ?? 999) < 560;
      // Rotate/resize across the breakpoint: the full-map hint returns and
      // the narrow initial zoom (or full map on wide) is re-applied.
      if (narrowRef.current !== null && narrowRef.current !== nowNarrow) {
        setFullMapSeen(false);
        camRef.current?.applyInitial(nowNarrow);
      }
      narrowRef.current = nowNarrow;
      setNarrow(nowNarrow);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    if (!hostRef.current || gameRef.current) return;
    const scene: Phaser.Types.Scenes.SettingsConfig = { key: "map" };
    class MapScene extends Phaser.Scene {
      private layer: Phaser.GameObjects.Container | null = null;
      private downAt: { x: number; y: number } | null = null;
      private dragged = false;
      private labelObjs: { text: Phaser.GameObjects.Text; hx: number; hy: number; ax: number; ay: number }[] = [];
      private leaderLines: Phaser.GameObjects.Graphics | null = null;
      // The visible world rect as last set by applyView — tracked here
      // instead of read from cam.worldView, which Phaser only refreshes
      // on preRender and can be a frame (or a throttled poll) stale.
      private viewRect: { x: number; y: number; right: number; bottom: number } | null = null;
      constructor() {
        super(scene);
      }
      // In the zoomed phone view the camera shows a sub-rectangle of the
      // world, and a label whose home sits half outside that rectangle
      // renders cut mid-word ("ulawesi Tengah"). Any label that intersects
      // the visible rect is pulled fully inside it; labels wholly outside
      // keep their home spot. Runs after every camera move and every draw.
      clampLabelsToView() {
        const view = this.viewRect;
        if (!view) {
          for (const l of this.labelObjs) {
            l.text.x = l.hx;
            l.text.y = l.hy;
          }
        } else {
          for (const l of this.labelObjs) {
            const hw = l.text.width / 2;
            const hh = l.text.height / 2;
            const intersects = l.hx + hw > view.x && l.hx - hw < view.right && l.hy + hh > view.y && l.hy - hh < view.bottom;
            if (!intersects) {
              l.text.x = l.hx;
              l.text.y = l.hy;
              continue;
            }
            l.text.x = Math.min(view.right - hw - 4, Math.max(view.x + hw + 4, l.hx));
            l.text.y = Math.min(view.bottom - hh - 4, Math.max(view.y + hh + 4, l.hy));
          }
          // Clamping can push neighbouring labels on top of each other
          // (Aceh / Sumatera Utara / Sumatera Barat at 1.8x on a narrow
          // screen): re-run overlap repair against the FINAL clamped
          // positions, nudging labels apart inside the view.
          const visible = this.labelObjs.filter((l) =>
            l.text.x + l.text.width / 2 > view.x && l.text.x - l.text.width / 2 < view.right &&
            l.text.y + l.text.height / 2 > view.y && l.text.y - l.text.height / 2 < view.bottom);
          for (let pass = 0; pass < 4; pass++) {
            let moved = false;
            for (let i = 0; i < visible.length; i++) {
              for (let j = i + 1; j < visible.length; j++) {
                const a = visible[i]!;
                const b = visible[j]!;
                const ox = (a.text.width + b.text.width) / 2 + 4 - Math.abs(a.text.x - b.text.x);
                const oy = (a.text.height + b.text.height) / 2 + 4 - Math.abs(a.text.y - b.text.y);
                if (ox <= 0 || oy <= 0) continue;
                // Separate along the smaller penetration axis.
                if (oy <= ox) {
                  const dir = b.text.y >= a.text.y ? 1 : -1;
                  const shift = oy / 2 + 1;
                  a.text.y -= dir * shift;
                  b.text.y += dir * shift;
                } else {
                  const dir = b.text.x >= a.text.x ? 1 : -1;
                  const shift = ox / 2 + 1;
                  a.text.x -= dir * shift;
                  b.text.x += dir * shift;
                }
                for (const l of [a, b]) {
                  const hw = l.text.width / 2;
                  const hh = l.text.height / 2;
                  l.text.x = Math.min(view.right - hw - 4, Math.max(view.x + hw + 4, l.text.x));
                  l.text.y = Math.min(view.bottom - hh - 4, Math.max(view.y + hh + 4, l.text.y));
                }
                moved = true;
              }
            }
            if (!moved) break;
          }
        }
        // Leader lines always point at the FINAL label position.
        if (this.leaderLines) {
          this.leaderLines.clear();
          this.leaderLines.lineStyle(1, 0xc9a227, 0.75);
          for (const l of this.labelObjs) {
            if (Math.hypot(l.text.x - l.ax, l.text.y - l.ay) > 13) {
              this.leaderLines.lineBetween(l.ax, l.ay, l.text.x, l.text.y);
            }
          }
        }
      }
      create() {
        drawRef.current = () => this.draw();
        const cam = this.cameras.main;
        const applyView = (zoom: number, cx: number, cy: number) => {
          const z = Math.min(3, Math.max(1, zoom));
          if (z < cam.zoom - 0.001) propsRef.current.onZoomOut();
          cam.setZoom(z);
          if (z <= 1.01) {
            cam.centerOn(WORLD_W / 2, WORLD_H / 2);
            this.viewRect = null;
            this.clampLabelsToView();
            return;
          }
          const hw = WORLD_W / (2 * z);
          const hh = WORLD_H / (2 * z);
          const ccx = Math.min(WORLD_W - hw, Math.max(hw, cx));
          const ccy = Math.min(WORLD_H - hh, Math.max(hh, cy));
          cam.centerOn(ccx, ccy);
          this.viewRect = { x: ccx - hw, y: ccy - hh, right: ccx + hw, bottom: ccy + hh };
          this.clampLabelsToView();
        };
        camRef.current = {
          zoomBy: (f: number) => applyView(cam.zoom * f, cam.midPoint.x, cam.midPoint.y),
          reset: () => applyView(1, WORLD_W / 2, WORLD_H / 2),
          panBy: (dx: number, dy: number) => applyView(cam.zoom, cam.midPoint.x + dx, cam.midPoint.y + dy),
          centerOn: (id: string) => {
            const prov = PROVINCES.find((pr) => pr.r === id);
            if (prov) applyView(cam.zoom, prov.c[0], prov.c[1]);
          },
          applyInitial: (narrowNow: boolean) => {
            if (narrowNow) {
              const mine = PROVINCES.find((pr) => pr.r === propsRef.current.myRegionId);
              if (mine) applyView(1.8, mine.c[0], mine.c[1]);
            } else {
              applyView(1, WORLD_W / 2, WORLD_H / 2);
            }
          },
        };
        this.input.on("wheel", (pointer: Phaser.Input.Pointer, _objs: unknown, _dx: number, dy: number, _dz: number, event: WheelEvent) => {
          // Never hijack page scroll: zoom only with Ctrl/⌘ held or while
          // the map itself has keyboard focus (hint printed under the map).
          const focused = hostRef.current?.dataset.focused === "1";
          if (!event?.ctrlKey && !event?.metaKey && !focused) return;
          event?.preventDefault?.();
          const world = pointer.positionToCamera(cam) as Phaser.Math.Vector2;
          applyView(cam.zoom * (dy > 0 ? 0.87 : 1.15), world.x, world.y);
        });
        // Pinch zoom: two active pointers scale the camera around their midpoint.
        let pinchDist = 0;
        this.input.on("pointermove", () => {
          const p1 = this.input.pointer1;
          const p2 = this.input.pointer2;
          if (p1?.isDown && p2?.isDown) {
            const d = Math.hypot(p1.x - p2.x, p1.y - p2.y);
            if (pinchDist > 0 && d > 0) {
              const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
              const worldPt = cam.getWorldPoint(mid.x, mid.y);
              applyView(cam.zoom * (d / pinchDist), worldPt.x, worldPt.y);
            }
            pinchDist = d;
            this.dragged = true;
          } else {
            pinchDist = 0;
          }
        });
        this.input.on("pointerdown", (p: Phaser.Input.Pointer) => {
          this.downAt = { x: p.x, y: p.y };
          this.dragged = false;
        });
        this.input.on("pointermove", (p: Phaser.Input.Pointer) => {
          if (!p.isDown || !this.downAt || cam.zoom <= 1.01) return;
          const dx = p.x - this.downAt.x;
          const dy = p.y - this.downAt.y;
          if (Math.abs(dx) + Math.abs(dy) > 5) this.dragged = true;
          if (this.dragged) {
            applyView(cam.zoom, cam.midPoint.x - dx / cam.zoom, cam.midPoint.y - dy / cam.zoom);
            this.downAt = { x: p.x, y: p.y };
          }
        });
        this.input.on("pointerup", (p: Phaser.Input.Pointer) => {
          // A tap (not a drag) picks the daerah under the pointer: small
          // provinces get a generous pad around their anchor first, then an
          // exact point-in-polygon test, smallest provinces first so their
          // clicks are never swallowed by a big neighbour's bounding area.
          if (!this.dragged) {
            const w = p.positionToCamera(cam) as Phaser.Math.Vector2;
            this.pick(w.x, w.y);
          }
          window.setTimeout(() => {
            this.dragged = false;
          }, 0);
          this.downAt = null;
        });
        // Label placement is recomputed from REAL text measurements, so it
        // must run again once (a) the bundled font has actually loaded —
        // measuring in a fallback font understates widths and shoved the
        // east-edge Papua labels off-canvas — and (b) the Phaser FIT scale
        // is known, and again on every later resize. The Scale Manager
        // fires "resize" when FIT first sizes the canvas and on every
        // parent resize after that, so one listener covers (b) and resize.
        if (typeof document !== "undefined" && document.fonts?.ready) {
          void document.fonts.ready.then(() => this.draw());
        }
        this.scale.on("resize", () => this.draw());
        this.draw();
        // On a phone-width canvas the whole archipelago fits but the labels
        // shrink below readable size — open zoomed in on the player's own
        // daerah instead; Reset (or pinching out via the − button) returns
        // to the full map.
        const parentW = hostRef.current?.clientWidth ?? WORLD_W;
        if (parentW > 0 && parentW < 560) {
          const mine = PROVINCES.find((p) => p.r === propsRef.current.myRegionId);
          if (mine) applyView(1.8, mine.c[0], mine.c[1]);
        }
      }
      pick(wx: number, wy: number) {
        const { onSelect } = propsRef.current;
        const items = PROVINCES.map((prov) => {
          const xs = prov.p.flatMap((ring) => ring.filter((_, i) => i % 2 === 0));
          const ys = prov.p.flatMap((ring) => ring.filter((_, i) => i % 2 === 1));
          const bw = Math.max(...xs) - Math.min(...xs);
          const bh = Math.max(...ys) - Math.min(...ys);
          return { prov, bw, bh, area: bw * bh };
        }).sort((a, b) => a.area - b.area);
        // Run69 (report 01): the old smallest-first 26-unit pad made
        // anchor taps land on the wrong daerah (Banten/Jabar anchors
        // picked Jakarta, Jateng picked Yogyakarta, Kepri anchor —
        // archipelago bbox, anchor over sea — picked nothing: 34/38).
        // Now: a small province whose anchor is the NEAREST small
        // anchor within 12 units wins first (Jakarta ±4 tap target),
        // then exact polygon smallest-first, then nearest anchor
        // within 26 as sea/archipelago fallback. Anchor taps 38/38.
        const smallAnchors = items
          .filter(({ bw, bh }) => bw < 46 || bh < 34)
          .map(({ prov }) => ({ prov, d: Math.hypot(wx - prov.c[0], wy - prov.c[1]) }))
          .sort((a, b) => a.d - b.d);
        if (smallAnchors[0] && smallAnchors[0].d <= 12) {
          onSelect(smallAnchors[0].prov.r);
          return;
        }
        const inRing = (ring: number[]) => {
          let inside = false;
          for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
            const xi = ring[i]!;
            const yi = ring[i + 1]!;
            const xj = ring[j]!;
            const yj = ring[j + 1]!;
            if (yi > wy !== yj > wy && wx < ((xj - xi) * (wy - yi)) / (yj - yi) + xi) inside = !inside;
          }
          return inside;
        };
        for (const { prov } of items) {
          if (prov.p.some(inRing)) {
            onSelect(prov.r);
            return;
          }
        }
        const nearest = items
          .map(({ prov }) => ({ prov, d: Math.hypot(wx - prov.c[0], wy - prov.c[1]) }))
          .sort((a, b) => a.d - b.d)[0];
        if (nearest && nearest.d <= 26) onSelect(nearest.prov.r);
      }
      draw() {
        const { regions, myRegionId, selectedId, travel, warRegionIds, serverNow } = propsRef.current;
        if (this.layer) this.layer.destroy();
        const layer = this.add.container(0, 0);
        this.layer = layer;
        this.labelObjs = [];
        const g = this.add.graphics();
        layer.add(g);
        // Sea
        g.fillStyle(0x0d2b26, 1);
        g.fillRect(0, 0, WORLD_W, WORLD_H);
        g.lineStyle(1, 0x1d4a41, 0.6);
        for (let x = 0; x < WORLD_W; x += 43) g.lineBetween(x, 0, x, WORLD_H);
        for (let y = 0; y < WORLD_H; y += 43) g.lineBetween(0, y, WORLD_W, y);
        const byId = new Map(regions.map((r) => [r.id, r]));
        // Measure every label with a real Phaser text object in the exact
        // style it will render in — placement, clamping and overlap repair
        // all work from these rendered sizes, not character estimates.
        const measurer = this.add
          .text(-100, -100, "", {
            fontFamily: "Plus Jakarta Sans, sans-serif",
            fontSize: "12px",
            fontStyle: "bold",
            padding: { x: 4, y: 2 },
          })
          .setVisible(false);
        const sizes = new Map<string, { w: number; h: number }>();
        for (const prov of PROVINCES) {
          measurer.setText(prov.n);
          sizes.set(prov.r, { w: measurer.width, h: measurer.height });
        }
        measurer.destroy();
        const spots = placeLabels(myRegionId, sizes);
        // Polygons (clicks are resolved by the scene-level pick()).
        for (const prov of PROVINCES) {
          const state = byId.get(prov.r);
          const founded = !!state?.countryId;
          // Gold = founded, white = not founded — ALWAYS. A country's chosen
          // colour may appear in panels, never as the map fill.
          const fill = founded ? 0xc9a227 : 0xf2eee2;
          for (const ring of prov.p) {
            const pts: number[] = ring;
            g.fillStyle(fill, 1);
            g.lineStyle(prov.r === selectedId ? 2.4 : 0.8, prov.r === selectedId ? 0xe3c34c : 0x24382d, 1);
            g.beginPath();
            g.moveTo(pts[0]!, pts[1]!);
            for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i]!, pts[i + 1]!);
            g.closePath();
            g.fillPath();
            g.strokePath();
          }
          if (prov.r === myRegionId) {
            // The "you are here" marker is deliberately NOT gold: gold fill
            // means a founded country and the selection stroke is gold too,
            // so the player's own daerah wears a white-and-blue double ring
            // that cannot be mistaken for either at a glance.
            const marker = this.add.graphics();
            const ringColor = travel ? 0x8a958c : 0x2f7fc4;
            marker.lineStyle(5, 0xf5f1e3, 1);
            marker.strokeCircle(prov.c[0], prov.c[1], 11);
            marker.lineStyle(2.4, ringColor, 1);
            marker.strokeCircle(prov.c[0], prov.c[1], 11);
            if (!travel) {
              marker.fillStyle(0x2f7fc4, 1);
              marker.fillCircle(prov.c[0], prov.c[1], 3);
            }
            // Depth 1: the ring and dot always render UNDER the labels
            // (depth 3) — they mark the daerah, they never cover its name.
            marker.setDepth(1);
            layer.add(marker);
          }
        }
        // Pass 3: leader lines (depth 2), then labels (depth 3) on top of
        // everything — including the selection stroke and the "you are
        // here" ring, which therefore never cover a name.
        const lines = this.add.graphics();
        lines.setDepth(2);
        this.leaderLines = lines;
        layer.add(lines);
        for (const prov of PROVINCES) {
          const spot = spots.get(prov.r);
          if (!spot) continue;
          const state = byId.get(prov.r);
          const founded = !!state?.countryId;
          // Every label rides on a pill — dark over the sea, light over
          // land — so a polygon outline (including the gold selected /
          // current-region strokes) can never strike through the glyphs,
          // and the text keeps its contrast on white and gold land alike.
          const label = this.add
            .text(spot.x, spot.y, prov.n, {
              fontFamily: "Plus Jakarta Sans, sans-serif",
              fontSize: "12px",
              fontStyle: "bold",
              color: founded ? "#171106" : "#1d2a21",
              backgroundColor: "rgba(245,241,227,0.97)",
              padding: { x: 4, y: 2 },
            })
            .setOrigin(0.5, 0.5)
            .setDepth(3);
          // Belt and braces: re-assert the pill after creation so no
          // camera state (zoom, pan, view-clamp) can ever render a label
          // as bare text over a polygon outline.
          label.setBackgroundColor("rgba(245,241,227,0.97)");
          // Placement already used this label's measured size; re-clamp
          // with the real rendered size as a final guard so nothing
          // (Papua Pegunungan, Papua Selatan, …) can cross the canvas edge.
          const hw = label.width / 2;
          const hh = label.height / 2;
          label.x = Math.min(WORLD_W - hw - 8, Math.max(hw + 8, label.x));
          label.y = Math.min(WORLD_H - hh - 8, Math.max(hh + 8, label.y));
          // Sea or land is decided by where the pill ACTUALLY landed after
          // clamping/repair — if its centre sits over open water (not
          // inside any province polygon), it gets the dark high-contrast
          // sea pill; over land it keeps the light pill.
          const onLand = PROVINCES.some((p) => pointInProvince(p, label.x, label.y));
          if (!onLand) {
            label.setColor("#ece7d9");
            label.setBackgroundColor("rgba(9,26,20,0.95)");
          }
          layer.add(label);
          this.labelObjs.push({ text: label, hx: label.x, hy: label.y, ax: prov.c[0], ay: prov.c[1] });
        }
        // Server-data markers (depth 2, under labels): weather glyph,
        // citizen density, active war front, rebellion meter. Gold/white
        // polygon semantics are untouched.
        const warSet = new Set(warRegionIds);
        for (const prov of PROVINCES) {
          const state = byId.get(prov.r);
          if (!state) continue;
          const wg = WEATHER_GLYPH[state.weather.key] ?? WEATHER_GLYPH.berawan!;
          const badge = this.add.text(prov.c[0] + 15, prov.c[1] + 13, wg.glyph, {
            fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "11px", fontStyle: "bold",
            color: wg.color, backgroundColor: "rgba(9,26,20,0.82)", padding: { x: 2, y: 0 },
          }).setOrigin(0.5).setDepth(2);
          layer.add(badge);
          if (state.citizensHere > 0) {
            layer.add(this.add.text(prov.c[0] - 15, prov.c[1] + 13, state.citizensHere <= 5 ? "1–5" : state.citizensHere <= 15 ? "6–15" : "16+", {
              fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "10px", fontStyle: "bold",
              color: "#ffffff", backgroundColor: "rgba(47,127,196,0.92)", padding: { x: 3, y: 0 },
            }).setOrigin(0.5).setDepth(2));
          }
          if (state.countryId) {
            layer.add(this.add.text(prov.c[0] - 15, prov.c[1] - 13, "◆", {
              fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "10px", fontStyle: "bold",
              color: "#171106", backgroundColor: "rgba(227,195,76,0.95)", padding: { x: 3, y: 0 },
            }).setOrigin(0.5).setDepth(2));
          }
          if (warSet.has(prov.r)) {
            layer.add(this.add.text(prov.c[0] + 15, prov.c[1] - 13, "!", {
              fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "11px", fontStyle: "bold",
              color: "#ffffff", backgroundColor: "rgba(179,64,46,0.95)", padding: { x: 4, y: 0 },
            }).setOrigin(0.5).setDepth(2));
          } else if (state.rebellionPoints > 0) {
            layer.add(this.add.text(prov.c[0] + 15, prov.c[1] - 13, String(state.rebellionPoints), {
              fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "10px", fontStyle: "bold",
              color: "#171106", backgroundColor: "rgba(227,140,60,0.95)", padding: { x: 3, y: 0 },
            }).setOrigin(0.5).setDepth(2));
          }
        }
        // Flight route arc + destination marker + progress plane.
        if (travel) {
          const from = PROVINCES.find((pr) => pr.r === travel.fromRegionId);
          const to = PROVINCES.find((pr) => pr.r === travel.toRegionId);
          if (from && to) {
            const [x1, y1] = from.c;
            const [x2, y2] = to.c;
            const mx = (x1 + x2) / 2;
            const my = Math.min(y1, y2) - Math.max(24, Math.hypot(x2 - x1, y2 - y1) * 0.18);
            const route = this.add.graphics();
            route.setDepth(2);
            route.lineStyle(2.2, 0xe3c34c, 0.95);
            route.beginPath();
            for (let i = 0; i <= 40; i++) {
              const t = i / 40;
              const x = (1 - t) * (1 - t) * x1 + 2 * (1 - t) * t * mx + t * t * x2;
              const y = (1 - t) * (1 - t) * y1 + 2 * (1 - t) * t * my + t * t * y2;
              if (i === 0) route.moveTo(x, y); else route.lineTo(x, y);
            }
            route.strokePath();
            route.lineStyle(3, 0xf5f1e3, 1);
            route.strokeCircle(x2, y2, 13);
            route.lineStyle(2.4, 0xe3c34c, 1);
            route.strokeCircle(x2, y2, 13);
            route.fillStyle(0xe3c34c, 1);
            route.fillCircle(x2, y2, 3.5);
            layer.add(route);
            const totalMs = Math.max(1, travel.endsAt - travel.startedAt);
            const frac = Math.min(1, Math.max(0, ((serverNow || travel.startedAt) - travel.startedAt) / totalMs));
            const px = (1 - frac) * (1 - frac) * x1 + 2 * (1 - frac) * frac * mx + frac * frac * x2;
            const py = (1 - frac) * (1 - frac) * y1 + 2 * (1 - frac) * frac * my + frac * frac * y2;
            layer.add(this.add.text(px, py, "✈", {
              fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "15px", fontStyle: "bold",
              color: "#171106", backgroundColor: "rgba(227,195,76,0.95)", padding: { x: 3, y: 1 },
            }).setOrigin(0.5).setDepth(4));
            layer.add(this.add.text(x2, y2 - 24, "TUJUAN", {
              fontFamily: "Plus Jakarta Sans, sans-serif", fontSize: "10px", fontStyle: "bold",
              color: "#171106", backgroundColor: "rgba(227,195,76,0.95)", padding: { x: 4, y: 1 },
            }).setOrigin(0.5).setDepth(4));
          }
        }
        this.clampLabelsToView();
      }
    }
    const game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: hostRef.current,
      width: WORLD_W,
      height: WORLD_H,
      backgroundColor: "#0d2b26",
      scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
      scene: [MapScene],
      input: { activePointers: 3 },
      render: { antialias: true },
    });
    gameRef.current = game;
    return () => {
      game.destroy(true);
      gameRef.current = null;
      drawRef.current = null;
      camRef.current = null;
    };
  }, []);

  // Memoised redraw: the 2.5s poll delivers a fresh regions array every
  // time, but the map only repaints when something it draws actually
  // changed (founding/conquest per daerah, my daerah, selection).
  const mapSig = regions.map((r) => `${r.id}:${r.countryId ?? 0}:${r.weather.key}:${r.citizensHere}:${r.rebellionPoints}`).join("|")
    + `#${myRegionId}#${selectedId ?? ""}#${warRegionIds.join(",")}#${travel ? `${travel.startedAt}-${travel.endsAt}-${Math.floor(serverNow / 30000)}` : ""}`;
  const lastSigRef = useRef<string>("");
  useEffect(() => {
    if (lastSigRef.current === mapSig) return;
    lastSigRef.current = mapSig;
    drawRef.current?.();
  }, [mapSig]);

  return (
    <div>
      <div className="relative">
      <div
        ref={hostRef}
        className="map-host w-full overflow-hidden rounded-[10px] border border-[var(--border)]"
        style={{ aspectRatio: "860 / 500", background: "#0d2b26" }}
        role="img"
        tabIndex={0}
        aria-label="Peta Indonesia: 38 daerah, emas dengan penanda ◆ di daerah yang sudah didirikan negaranya, putih tanpa penanda yang belum. Fokuskan peta lalu: tombol + dan − untuk zoom, tombol panah untuk menggeser, tombol [ dan ] untuk berpindah daerah, Home untuk seluruh peta. Daerah juga bisa dipilih dari daftar tepat di bawah peta."
        onFocus={(e) => { e.currentTarget.dataset.focused = "1"; }}
        onBlur={(e) => { e.currentTarget.dataset.focused = "0"; }}
        onKeyDown={(e) => {
          const cam = camRef.current;
          if (!cam) return;
          if (e.key === "+" || e.key === "=") { e.preventDefault(); cam.zoomBy(1.3); }
          else if (e.key === "-" || e.key === "_") { e.preventDefault(); cam.zoomBy(1 / 1.3); }
          else if (e.key === "ArrowLeft") { e.preventDefault(); cam.panBy(-70, 0); }
          else if (e.key === "ArrowRight") { e.preventDefault(); cam.panBy(70, 0); }
          else if (e.key === "ArrowUp") { e.preventDefault(); cam.panBy(0, -50); }
          else if (e.key === "ArrowDown") { e.preventDefault(); cam.panBy(0, 50); }
          else if (e.key === "Home") { e.preventDefault(); cam.reset(); }
          else if (e.key === "[" || e.key === "]") {
            e.preventDefault();
            const ids = PROVINCES.map((pr) => pr.r);
            const cur = ids.indexOf(selectedId ?? myRegionId);
            const next = ids[(cur + (e.key === "]" ? 1 : -1) + ids.length) % ids.length]!;
            onSelect(next);
            cam.centerOn(next);
          }
        }}
      />
      <p className="sr-only" role="status" aria-live="polite">
        {(() => {
          const sel = regions.find((r) => r.id === (selectedId ?? myRegionId));
          return sel ? `Daerah terpilih: ${sel.name}${sel.countryName ? ` — negara ${sel.countryName}` : " — independen, putih di peta"}${sel.id === myRegionId ? " — kamu di sini" : ""}.` : "";
        })()}
      </p>
      <div className="absolute left-2 bottom-2 sm:top-2 sm:bottom-auto flex gap-1" style={{ zIndex: 5 }}>
        <button type="button" className="btn btn-sm" aria-label="Perbesar peta" onClick={() => camRef.current?.zoomBy(1.3)}>+</button>
        <button type="button" className="btn btn-sm" aria-label="Perkecil peta" onClick={() => camRef.current?.zoomBy(1 / 1.3)}>−</button>
        <button type="button" className="btn btn-sm btn-ghost" style={{ background: "var(--surface)" }} aria-label="Atur ulang tampilan peta" onClick={() => camRef.current?.reset()}>Reset</button>
      </div>
      <div aria-hidden="true" className="absolute bottom-2 right-2 flex flex-col items-center rounded-full px-2 py-1" style={{ zIndex: 5, background: "rgba(9,26,20,0.85)", color: "#e3c34c", border: "1px solid rgba(227,195,76,0.7)" }}>
        <span className="text-sm font-extrabold leading-none">U</span>
        <span className="text-base leading-none">↑</span>
      </div>
      {narrow && !fullMapSeen && (
        <button
          type="button"
          className="btn btn-gold absolute top-2 right-2 whitespace-nowrap"
          style={{ zIndex: 5 }}
          onClick={() => { camRef.current?.reset(); setFullMapSeen(true); }}
        >
          Lihat seluruh peta
        </button>
      )}
      </div>
      <details className="mt-1">
        <summary className="text-sm font-semibold text-[var(--dim)] cursor-pointer" style={{ minHeight: "2.75rem", display: "flex", alignItems: "center" }}>
          Cara memakai peta — ketuk daerah, cubit (pinch) atau +/− untuk zoom, keyboard: panah/[ ]/Home
        </summary>
        <p className="text-sm text-[var(--dim)]">
          Seret untuk menggeser saat diperbesar · cubit (pinch) atau tombol +/− untuk zoom ·
          roda tetikus hanya memperbesar peta bila Ctrl/⌘ ditahan atau peta sedang terfokus, supaya gulir halaman tidak dibajak.
          Keyboard: fokuskan peta, lalu +/− zoom, panah menggeser (tanpa memaksa zoom — pada peta penuh seluruh daerah sudah terlihat), [ ] berpindah daerah pada zoom saat ini, Home seluruh peta.
          Label nama kecil di peta penuh — perbesar, atau pilih daerah dari daftar tepat di bawah peta ini.
        </p>
      </details>
    </div>
  );
}
