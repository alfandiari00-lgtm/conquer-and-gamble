// Roulette Eropa 3D stage — the approved Three.js prototype installed into
// Kasino Nusantara. Presentation only: the winning number, payout and net
// arrive in the spin request from the server's settled casinoPlay response,
// and the ball is animated into exactly that pocket. No client RNG decides
// any result. three.js itself is lazy-loaded as a same-origin asset script
// the first time the roulette table opens; if WebGL is unavailable the
// parent falls back to the 2D wheel and the table stays playable.
//
// Scene (ported faithfully from prototipe-roulette-three-js-vs-2d-premium):
// 3-phase cinematic camera (wide betting shot with the Menara Hasil
// Nusantara tower -> overhead -> slow-motion ball close-up -> pocket zoom
// -> wide), living batik/LED studio, bet pockets glowing on the wheel,
// diamond deflectors flashing on bounce, synthesised ball rattle, result
// ceremony with chips sliding tower-bank <-> player. No 2D dealer figure.

import { useEffect, useRef, useState } from "react";
import type * as ThreeTypes from "three";
// three@0.158.0 UMD build, copied into owned assets exactly as the approved
// prototype shipped it; loaded as a script only when the table opens. The
// .txt extension keeps the single-bundle CVM build from counting it as a
// second JS bundle; it is still executed via a classic script tag.
import threeScriptUrlRaw from "./assets/three-lib.txt" with { type: "file" };
import roomBgUrl from "./assets/roulette-room-bg.webp";
import feltUrl from "./assets/roulette-felt.webp";
import { fmt, hotCold } from "./lib";
// The bundler emits the file as an asset and the import is its URL string.
const threeScriptUrl = threeScriptUrlRaw as unknown as string;

type THREE_NS = typeof ThreeTypes;

export const ROULETTE_SPIN_MS = 6800;

export interface RouletteSpinRequest {
  seq: number;
  number: number; // server-drawn winning number
  bet: number;
  payout: number;
  net: number;
  // Every spot the player placed chips on (multi-spot table); all of
  // their pockets glow during the spin, like the prototype's bet glow.
  choices: string[];
}

const ORDER = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
const REDS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const SECTORS: Record<string, number[]> = {
  voisins: [22, 18, 29, 7, 28, 12, 35, 3, 26, 0, 32, 15, 19, 4, 21, 2, 25],
  tiers: [27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33],
  orphelins: [1, 20, 14, 31, 9, 17, 34, 6],
  zero: [12, 35, 3, 26, 0, 32, 15],
};
const STEP = (Math.PI * 2) / 37;

function colorOf(n: number): "green" | "red" | "black" {
  return n === 0 ? "green" : REDS.has(n) ? "red" : "black";
}
function norm2pi(x: number): number {
  const r = x % (Math.PI * 2);
  return r < 0 ? r + Math.PI * 2 : r;
}
function easeOutCubic(t: number): number { return 1 - Math.pow(1 - t, 3); }
function easeOutQuint(t: number): number { return 1 - Math.pow(1 - t, 5); }

// Which pockets glow for the placed bets — every server-supported
// roulette spot, unioned across all spots the player covered.
function choiceGlow(choices: string[]): { strong: Set<number>; soft: Set<number> } {
  const strong = new Set<number>();
  const soft = new Set<number>();
  for (const choice of choices) {
    if (choice.startsWith("n:")) {
      strong.add(Number(choice.slice(2)));
    } else if (choice.startsWith("sector:")) {
      for (const n of SECTORS[choice.slice(7)] ?? []) strong.add(n);
    } else {
      for (const n of ORDER) {
        let hit = false;
        if (choice === "red") hit = REDS.has(n);
        else if (choice === "black") hit = n !== 0 && !REDS.has(n);
        else if (choice === "even") hit = n !== 0 && n % 2 === 0;
        else if (choice === "odd") hit = n % 2 === 1;
        else if (choice === "low") hit = n >= 1 && n <= 18;
        else if (choice === "high") hit = n >= 19 && n <= 36;
        else if (choice.startsWith("dozen:")) {
          const d = Number(choice.slice(6));
          hit = n >= (d - 1) * 12 + 1 && n <= d * 12;
        } else if (choice.startsWith("col:")) {
          const c = Number(choice.slice(4));
          hit = n !== 0 && n % 3 === c % 3;
        }
        if (hit) soft.add(n);
      }
    }
  }
  return { strong, soft };
}


// ---- lazy three.js script loading (once per page, cached by the browser) ----
let threeLoad: Promise<THREE_NS> | null = null;
function loadThree(): Promise<THREE_NS> {
  const w = window as unknown as { THREE?: THREE_NS };
  if (w.THREE) return Promise.resolve(w.THREE);
  if (threeLoad) return threeLoad;
  threeLoad = new Promise<THREE_NS>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = threeScriptUrl;
    s.onload = () => {
      if (w.THREE) resolve(w.THREE);
      else reject(new Error("three.js termuat tanpa THREE global"));
    };
    s.onerror = () => reject(new Error("gagal memuat three.js"));
    document.head.appendChild(s);
  });
  // A failed load may be retried on the next table open.
  threeLoad.catch(() => { threeLoad = null; });
  return threeLoad;
}

interface EngineCallbacks {
  onPhase: (text: string, progress: number, live: boolean) => void;
  onBanner: (num: number, sub: string) => void;
  onContextLost: () => void;
}

interface Engine {
  spin: (req: RouletteSpinRequest) => void;
  skip: () => void;
  syncScreens: () => void;
  seatBallAtLast: () => void;
  dispose: () => void;
  debug: () => Record<string, unknown>;
}

function createEngine(
  THREE: THREE_NS,
  container: HTMLDivElement,
  opts: {
    reduced: boolean;
    soundOn: () => boolean;
    getHistory: () => number[];
    getBet: () => number;
  },
  cb: EngineCallbacks,
): Engine {
  const REDUCED = opts.reduced;
  const TRACK_R = 2.52, POCKET_R = 2.02, WHEEL_Y = 1.02;
  // Ball seating: pocket floor (inset top) sits at WHEEL_Y + 0.4125 and the
  // number plane at +0.42, divider tops at +0.46. The ball centre must ride
  // a full radius above that floor (minus a hair of sink), otherwise only a
  // flat cap of the sphere pokes out of the pocket and the ball reads as
  // gepeng. Same on the track (surface ~+0.41).
  const BALL_R = 0.145;
  const BALL_TRACK_Y = WHEEL_Y + 0.55, BALL_POCKET_Y = WHEEL_Y + 0.53;
  const WHEEL_POS = { x: 0, z: -0.3 };

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  const pixelCap = () => (Math.min(window.innerWidth, window.innerHeight) < 600 ? 1.5 : 1.75);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, pixelCap()));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.14;
  renderer.domElement.setAttribute("aria-hidden", "true");
  renderer.domElement.tabIndex = -1;
  // Software-renderer guard (run60): a software WebGL stack (SwiftShader /
  // llvmpipe) can create a context and even render into its buffer while
  // presenting a black stage, so neither context failure nor a blank-frame
  // sample catches it. The 2D wheel is strictly better there.
  {
    const gl = renderer.getContext();
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "") : "";
    if (/swiftshader|llvmpipe|softpipe|software/i.test(name)) {
      renderer.dispose();
      renderer.forceContextLoss();
      throw new Error(`WebGL software renderer (${name}) — roda 2D dipakai`);
    }
  }
  container.appendChild(renderer.domElement);
  const onContextLost = (e: Event) => { e.preventDefault(); cb.onContextLost(); };
  renderer.domElement.addEventListener("webglcontextlost", onContextLost);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x060a07);
  scene.fog = new THREE.Fog(0x060a07, 18, 34);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
  const camPos = new THREE.Vector3(0, 3.7, 11.2);
  const camLook = new THREE.Vector3(0, 1.15, -0.4);
  camera.position.copy(camPos);
  camera.lookAt(camLook);

  // ---- procedural textures ----
  function canvasTex(w: number, h: number, draw: (g: CanvasRenderingContext2D, w: number, h: number) => void) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    draw(c.getContext("2d")!, w, h);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }
  function woodTexture() {
    const t = canvasTex(512, 256, (g) => {
      g.fillStyle = "#5d3a1a"; g.fillRect(0, 0, 512, 256);
      for (let i = 0; i < 240; i++) {
        const y = Math.random() * 256;
        g.beginPath(); g.moveTo(0, y);
        for (let x = 0; x <= 512; x += 32) g.lineTo(x, y + Math.sin(x * 0.02 + i) * 3 + (Math.random() - 0.5) * 3);
        g.strokeStyle = Math.random() > 0.45 ? "rgba(28,15,3,0.35)" : "rgba(219,170,98,0.20)";
        g.lineWidth = 0.6 + Math.random() * 2.2; g.stroke();
      }
    });
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
  }
  function brushedTexture() {
    const t = canvasTex(256, 256, (g) => {
      g.fillStyle = "#8a8d94"; g.fillRect(0, 0, 256, 256);
      for (let i = 0; i < 900; i++) {
        const y = Math.random() * 256;
        g.beginPath(); g.moveTo(0, y); g.lineTo(256, y + (Math.random() - 0.5) * 2);
        g.strokeStyle = Math.random() > 0.5 ? "rgba(255,255,255,0.13)" : "rgba(20,20,26,0.16)";
        g.lineWidth = 0.7; g.stroke();
      }
    });
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
  }
  function batikTexture() {
    return canvasTex(256, 512, (g, w, h) => {
      g.fillStyle = "#0d2417"; g.fillRect(0, 0, w, h);
      g.strokeStyle = "rgba(217,164,65,0.85)"; g.lineWidth = 2.4;
      for (let row = 0; row < 6; row++) {
        for (let col = 0; col < 3; col++) {
          const cx = 42 + col * 86, cy = 46 + row * 86;
          g.beginPath(); g.arc(cx, cy, 30, 0, Math.PI * 2); g.stroke();
          g.beginPath(); g.arc(cx, cy, 19, 0, Math.PI * 2);
          g.strokeStyle = "rgba(243,210,124,0.55)"; g.stroke();
          g.strokeStyle = "rgba(217,164,65,0.85)";
          for (let k = 0; k < 8; k++) {
            const a = k * Math.PI / 4;
            g.beginPath();
            g.moveTo(cx + Math.cos(a) * 19, cy + Math.sin(a) * 19);
            g.lineTo(cx + Math.cos(a) * 30, cy + Math.sin(a) * 30);
            g.stroke();
          }
          g.fillStyle = "#d9a441";
          g.beginPath(); g.arc(cx, cy, 4.5, 0, Math.PI * 2); g.fill();
        }
      }
      g.strokeStyle = "rgba(243,210,124,0.9)"; g.lineWidth = 5; g.strokeRect(4, 4, w - 8, h - 8);
    });
  }
  function numberTexture(n: number) {
    return canvasTex(128, 128, (g) => {
      g.clearRect(0, 0, 128, 128);
      g.font = "800 60px Georgia, serif"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillStyle = "rgba(0,0,0,0.55)"; g.fillText(String(n), 66, 70);
      g.fillStyle = "#ffffff"; g.fillText(String(n), 64, 67);
    });
  }
  function chipSideTexture(hex: string) {
    const t = canvasTex(128, 32, (g) => {
      g.fillStyle = hex; g.fillRect(0, 0, 128, 32);
      g.fillStyle = "rgba(255,255,255,0.92)";
      for (let x = 0; x < 128; x += 32) g.fillRect(x, 0, 13, 32);
    });
    t.wrapS = THREE.RepeatWrapping; t.repeat.x = 3;
    return t;
  }
  function glowDiscTexture() {
    return canvasTex(256, 256, (g) => {
      const grad = g.createRadialGradient(128, 128, 8, 128, 128, 128);
      grad.addColorStop(0, "rgba(255,214,140,0.55)");
      grad.addColorStop(0.55, "rgba(217,164,65,0.18)");
      grad.addColorStop(1, "rgba(217,164,65,0)");
      g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    });
  }
  function envTexture() {
    const t = canvasTex(512, 256, (g, w, h) => {
      const grad = g.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, "#2c2416"); grad.addColorStop(0.45, "#12251a");
      grad.addColorStop(0.72, "#0a0f0a"); grad.addColorStop(1, "#050605");
      g.fillStyle = grad; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 7; i++) {
        const x = 40 + i * 72;
        const spot = g.createRadialGradient(x, 52, 2, x, 52, 46);
        spot.addColorStop(0, "rgba(255,224,160,0.95)"); spot.addColorStop(1, "rgba(255,224,160,0)");
        g.fillStyle = spot; g.fillRect(x - 46, 6, 92, 92);
      }
      g.fillStyle = "rgba(46,160,90,0.35)"; g.fillRect(0, 128, w, 14);
    });
    t.mapping = THREE.EquirectangularReflectionMapping;
    return t;
  }
  scene.environment = envTexture();

  // ---- Menara Hasil screen: live phase / last result / hot numbers ----
  let towerPhase = "Pasang taruhan";
  let towerSub: string | null = null;
  let towerCtx: CanvasRenderingContext2D | null = null;
  let towerTex: ThreeTypes.CanvasTexture | null = null;
  let histCtx: CanvasRenderingContext2D | null = null;
  let histTex: ThreeTypes.CanvasTexture | null = null;

  function hotNumbersText(): string {
    // Run34 F8: same shared hotCold definition as 2D (top4 hot).
    return hotCold(opts.getHistory()).hot;
  }
  function coldNumbersText(): string {
    return hotCold(opts.getHistory()).cold;
  }
  function drawTowerScreen() {
    if (!towerCtx) return;
    const g = towerCtx, W = 512, H = 860;
    const history = opts.getHistory();
    const bg = g.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#0c2316"); bg.addColorStop(0.55, "#07160d"); bg.addColorStop(1, "#040b06");
    g.fillStyle = bg; g.fillRect(0, 0, W, H);
    g.fillStyle = "rgba(217,164,65,0.10)";
    for (let ry = 0; ry < 10; ry++) for (let rx = 0; rx < 6; rx++) {
      g.beginPath(); g.arc(46 + rx * 84 + (ry % 2) * 42, 60 + ry * 86, 3, 0, Math.PI * 2); g.fill();
    }
    g.beginPath();
    g.moveTo(20, H - 18); g.lineTo(20, 256);
    g.arc(256, 256, 236, Math.PI, 0, false);
    g.lineTo(W - 20, H - 18); g.closePath();
    g.strokeStyle = "rgba(217,164,65,0.95)"; g.lineWidth = 5; g.stroke();
    g.beginPath();
    g.moveTo(34, H - 32); g.lineTo(34, 256);
    g.arc(256, 256, 222, Math.PI, 0, false);
    g.lineTo(W - 34, H - 32); g.closePath();
    g.strokeStyle = "rgba(243,210,124,0.35)"; g.lineWidth = 2; g.stroke();

    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillStyle = "#f3d27c"; g.font = "700 43px Georgia, serif";
    g.fillText("MENARA HASIL", 256, 138);
    g.fillStyle = "#b9b09a"; g.font = "600 25px Georgia, serif";
    g.fillText("N U S A N T A R A", 256, 182);

    const spinningPhase = towerPhase === "Bola meluncur";
    const pillGrad = g.createLinearGradient(0, 218, 0, 282);
    if (spinningPhase) { pillGrad.addColorStop(0, "#2ea05a"); pillGrad.addColorStop(1, "#0d5c30"); }
    else { pillGrad.addColorStop(0, "#f3d27c"); pillGrad.addColorStop(1, "#c99a2e"); }
    g.beginPath();
    if (g.roundRect) g.roundRect(78, 218, 356, 64, 32); else g.rect(78, 218, 356, 64);
    g.fillStyle = pillGrad; g.fill();
    g.fillStyle = spinningPhase ? "#ffffff" : "#241a05";
    g.font = "800 35px Georgia, serif";
    g.fillText(towerPhase, 256, 252);

    g.fillStyle = "#b9b09a"; g.font = "600 24px Georgia, serif";
    g.fillText("H A S I L   T E R A K H I R", 256, 326);

    const last = history.length ? history[0]! : null;
    const cx = 256, cy = 462, cr = 104;
    const ballGrad = g.createRadialGradient(cx - 34, cy - 40, 12, cx, cy, cr);
    if (last == null) { ballGrad.addColorStop(0, "#2a332a"); ballGrad.addColorStop(1, "#10160f"); }
    else if (last === 0) { ballGrad.addColorStop(0, "#25b565"); ballGrad.addColorStop(0.65, "#0d7a3f"); ballGrad.addColorStop(1, "#064d24"); }
    else if (REDS.has(last)) { ballGrad.addColorStop(0, "#e0484f"); ballGrad.addColorStop(0.65, "#c0272d"); ballGrad.addColorStop(1, "#6d0f13"); }
    else { ballGrad.addColorStop(0, "#4a4d57"); ballGrad.addColorStop(0.65, "#17181c"); ballGrad.addColorStop(1, "#000000"); }
    g.beginPath(); g.arc(cx, cy, cr, 0, Math.PI * 2); g.fillStyle = ballGrad; g.fill();
    g.strokeStyle = "#d9a441"; g.lineWidth = 5; g.stroke();
    g.beginPath(); g.arc(cx, cy, cr - 11, 0, Math.PI * 2);
    g.strokeStyle = "rgba(255,255,255,0.28)"; g.lineWidth = 2; g.stroke();
    g.fillStyle = "#ffffff"; g.font = "800 104px Georgia, serif";
    g.shadowColor = "rgba(0,0,0,0.55)"; g.shadowBlur = 8; g.shadowOffsetY = 3;
    g.fillText(last == null ? "—" : String(last), cx, cy + 4);
    g.shadowColor = "transparent"; g.shadowBlur = 0; g.shadowOffsetY = 0;

    g.fillStyle = "#f3d27c"; g.font = "700 40px Georgia, serif";
    g.fillText(last == null ? "BELUM ADA HASIL" : last === 0 ? "NOL HIJAU" : (REDS.has(last) ? "MERAH" : "HITAM"), 256, 612);
    const bet = opts.getBet();
    const sub = towerSub != null ? towerSub
      : (bet > 0 ? `Total taruhan ${fmt(bet)} chip` : "Pilih chip, ketuk kotak taruhan");
    g.fillStyle = "#f4ecd7"; g.font = "400 29px Georgia, serif";
    g.fillText(sub, 256, 660);

    g.strokeStyle = "rgba(217,164,65,0.5)"; g.lineWidth = 2;
    g.beginPath(); g.moveTo(90, 700); g.lineTo(422, 700); g.stroke();
    g.fillStyle = "#d9a441"; g.font = "700 24px Georgia, serif";
    g.fillText("A N G K A   P A N A S", 256, 728);
    g.fillStyle = "#ffffff"; g.font = "800 34px Georgia, serif";
    g.fillText(hotNumbersText(), 256, 766);
    g.fillStyle = "#9fc7e8"; g.font = "700 22px Georgia, serif";
    g.fillText(`Dingin: ${coldNumbersText()}`, 256, 806);
    if (towerTex) towerTex.needsUpdate = true;
  }
  function drawHistoryScreen() {
    if (!histCtx) return;
    const g = histCtx;
    const history = opts.getHistory();
    g.fillStyle = "#07130c"; g.fillRect(0, 0, 512, 640);
    g.strokeStyle = "rgba(217,164,65,0.9)"; g.lineWidth = 6; g.strokeRect(10, 10, 492, 620);
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillStyle = "#d9a441"; g.font = "700 38px Georgia, serif";
    g.fillText("RIWAYAT HASIL", 256, 66);
    g.fillStyle = "#b9b09a"; g.font = "400 25px Georgia, serif";
    g.fillText("Meja Roulette Nusantara", 256, 108);
    if (!history.length) {
      g.fillStyle = "#f4ecd7"; g.font = "400 30px Georgia, serif";
      g.fillText("Belum ada putaran.", 256, 300);
      g.fillStyle = "#b9b09a"; g.font = "400 25px Georgia, serif";
      g.fillText("Hasil spin akan tampil di sini.", 256, 348);
    } else {
      history.slice(0, 12).forEach((n, i) => {
        const col = i % 4, row = Math.floor(i / 4);
        const x = 92 + col * 110, y = 196 + row * 110, r = 44;
        const grad = g.createRadialGradient(x - 14, y - 16, 6, x, y, r);
        if (n === 0) { grad.addColorStop(0, "#25b565"); grad.addColorStop(1, "#064d24"); }
        else if (REDS.has(n)) { grad.addColorStop(0, "#e0484f"); grad.addColorStop(1, "#6d0f13"); }
        else { grad.addColorStop(0, "#4a4d57"); grad.addColorStop(1, "#000000"); }
        g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = grad; g.fill();
        if (i === 0) { g.strokeStyle = "#f3d27c"; g.lineWidth = 4; g.stroke(); }
        g.fillStyle = "#ffffff"; g.font = "800 40px Georgia, serif";
        g.fillText(String(n), x, y + 2);
      });
      let reds = 0, blacks = 0, zeros = 0;
      history.forEach((n) => { if (n === 0) zeros++; else if (REDS.has(n)) reds++; else blacks++; });
      g.font = "700 29px Georgia, serif";
      g.fillStyle = "#ff9a8a"; g.fillText(`Merah ${reds}`, 118, 560);
      g.fillStyle = "#f4ecd7"; g.fillText(`Hitam ${blacks}`, 256, 560);
      g.fillStyle = "#3ddc84"; g.fillText(`Nol ${zeros}`, 394, 560);
    }
    if (histTex) histTex.needsUpdate = true;
  }

  // ---- sound: synthesised ball rattle (starts after a user gesture) ----
  let audioCtx: AudioContext | null = null;
  function ensureAudio(): AudioContext | null {
    if (!opts.soundOn()) return null;
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AC) return null;
        audioCtx = new AC();
      }
      if (audioCtx.state === "suspended") void audioCtx.resume();
      return audioCtx;
    } catch { return null; }
  }
  // Unlock audio on the first tap anywhere while the table is open (the
  // Putar Roda tap included), so the rattle can start with the spin.
  const unlockAudio = () => { ensureAudio(); };
  document.addEventListener("pointerdown", unlockAudio);
  function click(vol: number, freq: number) {
    const ac = ensureAudio(); if (!ac) return;
    const t = ac.currentTime;
    const osc = ac.createOscillator(), gain = ac.createGain();
    osc.type = "triangle"; osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(900, t + 0.03);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    osc.connect(gain); gain.connect(ac.destination);
    osc.start(t); osc.stop(t + 0.05);
  }
  function thock() {
    const ac = ensureAudio(); if (!ac) return;
    const t = ac.currentTime;
    const osc = ac.createOscillator(), gain = ac.createGain();
    osc.type = "sine"; osc.frequency.setValueAtTime(320, t);
    osc.frequency.exponentialRampToValueAtTime(120, t + 0.12);
    gain.gain.setValueAtTime(0.22, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    osc.connect(gain); gain.connect(ac.destination);
    osc.start(t); osc.stop(t + 0.18);
  }
  function winChime() {
    const ac = ensureAudio(); if (!ac) return;
    [880, 1174, 1568].forEach((f, i) => {
      const t = ac.currentTime + i * 0.11;
      const osc = ac.createOscillator(), gain = ac.createGain();
      osc.type = "sine"; osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      osc.connect(gain); gain.connect(ac.destination);
      osc.start(t); osc.stop(t + 0.55);
    });
  }

  // ---- lights ----
  scene.add(new THREE.HemisphereLight(0xffe6bd, 0x0b2013, 0.55));
  const spotLight = new THREE.SpotLight(0xffd9a0, 380, 0, 0.6, 0.55, 1.6);
  spotLight.position.set(4.5, 10.5, 5);
  spotLight.castShadow = true;
  spotLight.shadow.mapSize.set(Math.min(window.innerWidth, window.innerHeight) < 600 ? 512 : 1024, Math.min(window.innerWidth, window.innerHeight) < 600 ? 512 : 1024);
  spotLight.shadow.bias = -0.0004;
  spotLight.target.position.set(0, WHEEL_Y, WHEEL_POS.z);
  scene.add(spotLight); scene.add(spotLight.target);
  const accentL = new THREE.PointLight(0x2ea05a, 60, 0, 1.8);
  accentL.position.set(-7, 4.2, -2); scene.add(accentL);
  const accentR = new THREE.PointLight(0xd9a441, 50, 0, 1.8);
  accentR.position.set(7, 4.2, -2); scene.add(accentR);
  const rimLight = new THREE.DirectionalLight(0xfff2d5, 0.7);
  rimLight.position.set(-3, 7, -6); scene.add(rimLight);

  const wood = woodTexture(), brushed = brushedTexture();
  const woodMat = new THREE.MeshPhysicalMaterial({ map: wood, roughness: 0.34, metalness: 0.05,
    clearcoat: 0.85, clearcoatRoughness: 0.22, envMapIntensity: 0.9 });
  const goldMat = new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.3, metalness: 0.95,
    roughnessMap: brushed, envMapIntensity: 1.25 });
  const steelMat = new THREE.MeshStandardMaterial({ color: 0xc9ccd4, roughness: 0.34, metalness: 0.95,
    roughnessMap: brushed, envMapIntensity: 1.15 });

  // backdrop: studio wall + illuminated batik panels + LED strips
  new THREE.TextureLoader().load(roomBgUrl, (tex) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    const bg = new THREE.Mesh(new THREE.PlaneGeometry(30, 12),
      new THREE.MeshBasicMaterial({ map: tex, color: 0x6f6a60 }));
    bg.position.set(0, 4.2, -8.2);
    scene.add(bg);
  });
  const batik = batikTexture();
  const panelMat = new THREE.MeshStandardMaterial({ map: batik, emissive: 0xd9a441,
    emissiveMap: batik, emissiveIntensity: 0.5, roughness: 0.6 });
  const ledMat = new THREE.MeshStandardMaterial({ color: 0x123d22, emissive: 0x2ea05a, emissiveIntensity: 2.4 });
  const ledGoldMat = new THREE.MeshStandardMaterial({ color: 0x3d2c0d, emissive: 0xd9a441, emissiveIntensity: 2.2 });
  for (let pi = 0; pi < 5; pi++) {
    const px = -7.6 + pi * 3.8;
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 4.6), panelMat);
    panel.position.set(px, 3.1, -7.3);
    scene.add(panel);
    const frame = new THREE.Mesh(new THREE.BoxGeometry(2.3, 4.8, 0.08), goldMat);
    frame.position.set(px, 3.1, -7.38);
    scene.add(frame);
    if (pi < 4) {
      const led = new THREE.Mesh(new THREE.BoxGeometry(0.07, 5.2, 0.07), pi % 2 ? ledGoldMat : ledMat);
      led.position.set(px + 1.9, 3.1, -7.25);
      scene.add(led);
    }
  }

  // side board: result history, balancing the tower on the left
  const histCanvas = document.createElement("canvas");
  histCanvas.width = 512; histCanvas.height = 640;
  histCtx = histCanvas.getContext("2d");
  histTex = new THREE.CanvasTexture(histCanvas);
  histTex.colorSpace = THREE.SRGBColorSpace;
  drawHistoryScreen();
  const screenMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 2.75),
    new THREE.MeshBasicMaterial({ map: histTex }));
  screenMesh.position.set(4.65, 2.8, -3.45);
  screenMesh.rotation.y = -0.34;
  scene.add(screenMesh);
  const screenFrame = new THREE.Mesh(new THREE.BoxGeometry(2.34, 2.9, 0.09), goldMat);
  screenFrame.position.set(4.68, 2.8, -3.52);
  screenFrame.rotation.y = -0.34;
  scene.add(screenFrame);
  const screenPost = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.13, 1.5, 16), goldMat);
  screenPost.position.set(4.72, 0.72, -3.58);
  screenPost.castShadow = true;
  scene.add(screenPost);

  // ===== Menara Hasil Nusantara: result tower beside the wheel =====
  const towerGroup = new THREE.Group();
  towerGroup.position.set(-4.18, 0, -1.85);
  towerGroup.rotation.y = 0.30;
  towerGroup.scale.setScalar(1.07);
  scene.add(towerGroup);

  function archShape(w: number, straightH: number) {
    const r = w / 2, s = new THREE.Shape();
    s.moveTo(-r, 0);
    s.lineTo(-r, straightH);
    s.absarc(0, straightH, r, Math.PI, 0, true);
    s.lineTo(r, 0);
    s.lineTo(-r, 0);
    return s;
  }
  const towerBodyMat = new THREE.MeshPhysicalMaterial({ color: 0x0c2417, roughness: 0.24,
    metalness: 0.18, clearcoat: 0.9, clearcoatRoughness: 0.18, envMapIntensity: 1.0 });

  const towerBase = new THREE.Mesh(new THREE.CylinderGeometry(1.26, 1.44, 0.18, 48), towerBodyMat);
  towerBase.position.y = 0.09;
  towerBase.castShadow = true; towerBase.receiveShadow = true;
  towerGroup.add(towerBase);
  const baseTrim = new THREE.Mesh(new THREE.TorusGeometry(1.3, 0.035, 10, 56), goldMat);
  baseTrim.rotation.x = Math.PI / 2; baseTrim.position.y = 0.18;
  towerGroup.add(baseTrim);
  const towerStep = new THREE.Mesh(new THREE.CylinderGeometry(0.98, 1.12, 0.22, 48),
    new THREE.MeshPhysicalMaterial({ color: 0x10351f, roughness: 0.28, metalness: 0.12,
      clearcoat: 0.85, clearcoatRoughness: 0.2, envMapIntensity: 0.95 }));
  towerStep.position.y = 0.29;
  towerStep.castShadow = true; towerStep.receiveShadow = true;
  towerGroup.add(towerStep);

  const frameGeo = new THREE.ExtrudeGeometry(archShape(2.0, 2.07),
    { depth: 0.26, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2, curveSegments: 40 });
  const towerFrame = new THREE.Mesh(frameGeo, goldMat);
  towerFrame.position.set(0, 0.34, -0.24);
  towerFrame.castShadow = true;
  towerGroup.add(towerFrame);
  const bodyGeo = new THREE.ExtrudeGeometry(archShape(1.86, 2.07),
    { depth: 0.34, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2, curveSegments: 40 });
  const towerBody = new THREE.Mesh(bodyGeo, towerBodyMat);
  towerBody.position.set(0, 0.38, -0.17);
  towerBody.castShadow = true; towerBody.receiveShadow = true;
  towerGroup.add(towerBody);

  const towerCanvas = document.createElement("canvas");
  towerCanvas.width = 512; towerCanvas.height = 860;
  towerCtx = towerCanvas.getContext("2d");
  towerTex = new THREE.CanvasTexture(towerCanvas);
  towerTex.colorSpace = THREE.SRGBColorSpace;
  towerTex.anisotropy = 4;
  drawTowerScreen();
  const towerScreenGeo = new THREE.ShapeGeometry(archShape(1.62, 1.91), 40);
  {
    const pos = towerScreenGeo.attributes.position!, uv = towerScreenGeo.attributes.uv!;
    for (let i = 0; i < pos.count; i++) {
      uv.setXY(i, (pos.getX(i) + 0.81) / 1.62, pos.getY(i) / 2.72);
    }
    uv.needsUpdate = true;
  }
  const towerScreen = new THREE.Mesh(towerScreenGeo,
    new THREE.MeshBasicMaterial({ map: towerTex }));
  towerScreen.position.set(0, 0.56, 0.215);
  towerGroup.add(towerScreen);

  const towerLedMat = new THREE.MeshStandardMaterial({ color: 0x123d22, emissive: 0x2ea05a, emissiveIntensity: 2.2 });
  [-1.06, 1.06].forEach((x) => {
    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.06, 2.45, 0.06), towerLedMat);
    strip.position.set(x, 1.66, 0.02);
    towerGroup.add(strip);
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.095, 18, 14), goldMat);
    finial.position.set(x, 2.46, 0.05);
    finial.castShadow = true;
    towerGroup.add(finial);
  });

  const capital = new THREE.Mesh(new THREE.CylinderGeometry(0.44, 0.54, 0.11, 36), towerBodyMat);
  capital.position.y = 3.46;
  capital.castShadow = true;
  towerGroup.add(capital);
  const capitalTrim = new THREE.Mesh(new THREE.TorusGeometry(0.47, 0.03, 10, 44), goldMat);
  capitalTrim.rotation.x = Math.PI / 2; capitalTrim.position.y = 3.52;
  towerGroup.add(capitalTrim);

  // gold gunungan: layered extruded mountain-of-life silhouette
  function gununganShape(w: number, h: number) {
    const hw = w / 2, s = new THREE.Shape();
    s.moveTo(-hw, 0);
    s.quadraticCurveTo(-hw * 1.08, h * 0.16, -hw * 0.74, h * 0.32);
    s.quadraticCurveTo(-hw * 0.92, h * 0.48, -hw * 0.58, h * 0.62);
    s.quadraticCurveTo(-hw * 0.72, h * 0.76, -hw * 0.34, h * 0.86);
    s.quadraticCurveTo(-hw * 0.16, h * 0.94, 0, h);
    s.quadraticCurveTo(hw * 0.16, h * 0.94, hw * 0.34, h * 0.86);
    s.quadraticCurveTo(hw * 0.72, h * 0.76, hw * 0.58, h * 0.62);
    s.quadraticCurveTo(hw * 0.92, h * 0.48, hw * 0.74, h * 0.32);
    s.quadraticCurveTo(hw * 1.08, h * 0.16, hw, 0);
    s.quadraticCurveTo(0, -h * 0.06, -hw, 0);
    return s;
  }
  function gununganLayer(w: number, h: number, mat: ThreeTypes.Material, y: number, z: number) {
    const geo = new THREE.ExtrudeGeometry(gununganShape(w, h),
      { depth: 0.09, bevelEnabled: true, bevelThickness: 0.02, bevelSize: 0.02, bevelSegments: 2, curveSegments: 28 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(0, y, z);
    mesh.castShadow = true;
    return mesh;
  }
  const gunungan = new THREE.Group();
  gunungan.position.y = 3.53;
  const gununganGreen = new THREE.MeshPhysicalMaterial({ color: 0x14532d, roughness: 0.3,
    metalness: 0.25, clearcoat: 0.75, clearcoatRoughness: 0.22, envMapIntensity: 0.95 });
  gunungan.add(gununganLayer(1.16, 1.3, goldMat, 0, -0.07));
  gunungan.add(gununganLayer(0.92, 1.08, gununganGreen, 0.07, 0.02));
  gunungan.add(gununganLayer(0.62, 0.8, goldMat, 0.16, 0.11));
  const towerGemMat = new THREE.MeshStandardMaterial({ color: 0x8f141b, roughness: 0.2, metalness: 0.3,
    emissive: 0xc0272d, emissiveIntensity: 0.9, envMapIntensity: 1.1 });
  const gem = new THREE.Mesh(new THREE.SphereGeometry(0.115, 22, 16), towerGemMat);
  gem.scale.z = 0.55;
  gem.position.set(0, 0.52, 0.25);
  gunungan.add(gem);
  [0.26, 0.78].forEach((y) => {
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.045, 14, 10), goldMat);
    dot.position.set(0, y, 0.24);
    gunungan.add(dot);
  });
  towerGroup.add(gunungan);

  const towerRingMat = new THREE.MeshStandardMaterial({ color: 0x3d2c0d, roughness: 0.35, metalness: 0.6,
    emissive: 0xd9a441, emissiveIntensity: 1.7 });
  const towerRing = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.028, 12, 72), towerRingMat);
  towerRing.position.y = 4.17;
  towerRing.rotation.x = 0.32;
  for (let bi = 0; bi < 8; bi++) {
    const beadMesh = new THREE.Mesh(new THREE.SphereGeometry(0.05, 14, 10), towerRingMat);
    const ba = bi / 8 * Math.PI * 2;
    beadMesh.position.set(Math.cos(ba) * 0.85, Math.sin(ba) * 0.85, 0);
    towerRing.add(beadMesh);
  }
  towerGroup.add(towerRing);
  const towerGlow = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 2.7),
    new THREE.MeshBasicMaterial({ map: glowDiscTexture(), transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false }));
  towerGlow.position.set(0, 4.17, -0.34);
  towerGroup.add(towerGlow);
  const towerBeamMat = new THREE.MeshBasicMaterial({ color: 0xffd9a0, transparent: true, opacity: 0.055,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
  const towerBeam = new THREE.Mesh(new THREE.ConeGeometry(0.95, 2.3, 36, 1, true), towerBeamMat);
  towerBeam.rotation.x = Math.PI;
  towerBeam.position.y = 5.32;
  towerGroup.add(towerBeam);
  const towerLight = new THREE.PointLight(0xffc978, 36, 11, 1.8);
  towerLight.position.set(0, 4.15, 1.05);
  towerGroup.add(towerLight);

  // chip stacks at the tower base (the house bank)
  [
    { x: -0.98, z: 0.78, n: 7, c: "#b01e26", top: 0xb01e26 },
    { x: 0.98, z: 0.72, n: 9, c: "#c99a2e", top: 0xd9a441 },
    { x: 0.58, z: 1.12, n: 5, c: "#1d3fae", top: 0x2b50c8 },
  ].forEach((d) => {
    const h = d.n * 0.082;
    const side = new THREE.MeshStandardMaterial({ map: chipSideTexture(d.c), roughness: 0.35 });
    const topM = new THREE.MeshStandardMaterial({ color: d.top, roughness: 0.35 });
    const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, h, 28), [side, topM, topM]);
    stack.position.set(d.x, h / 2 + 0.02, d.z);
    stack.castShadow = true; stack.receiveShadow = true;
    towerGroup.add(stack);
  });

  const nameTex = canvasTex(640, 112, (g) => {
    g.fillStyle = "#141008"; g.fillRect(0, 0, 640, 112);
    g.strokeStyle = "#d9a441"; g.lineWidth = 4; g.strokeRect(5, 5, 630, 102);
    g.fillStyle = "#f3d27c"; g.font = "700 37px Georgia, serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText("MENARA HASIL NUSANTARA", 320, 58);
  });
  const namePlate = new THREE.Mesh(new THREE.PlaneGeometry(1.78, 0.31),
    new THREE.MeshBasicMaterial({ map: nameTex }));
  namePlate.position.set(0, 0.25, 1.34);
  namePlate.rotation.x = -0.2;
  towerGroup.add(namePlate);

  function resetTowerGlow() {
    towerLight.intensity = 36;
    towerRingMat.emissiveIntensity = 1.7;
    towerGemMat.emissiveIntensity = 0.9;
    towerBeamMat.opacity = 0.055;
    towerLedMat.emissive.setHex(0x2ea05a); towerLedMat.color.setHex(0x123d22);
  }

  // glossy studio floor + felt rug with stitched ring
  const floor = new THREE.Mesh(new THREE.CircleGeometry(13, 56),
    new THREE.MeshPhysicalMaterial({ color: 0x0a120c, roughness: 0.18, metalness: 0.35,
      clearcoat: 0.55, clearcoatRoughness: 0.3, envMapIntensity: 0.55 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const feltTex = new THREE.TextureLoader().load(feltUrl, (t) => {
    t.colorSpace = THREE.SRGBColorSpace;
  });
  feltTex.wrapS = feltTex.wrapT = THREE.RepeatWrapping;
  feltTex.repeat.set(4, 4);
  const rug = new THREE.Mesh(new THREE.CircleGeometry(5.3, 56),
    new THREE.MeshStandardMaterial({ map: feltTex, roughness: 0.96, metalness: 0 }));
  rug.rotation.x = -Math.PI / 2;
  rug.position.set(0, 0.015, WHEEL_POS.z);
  rug.receiveShadow = true;
  scene.add(rug);
  const stitch = new THREE.Mesh(new THREE.TorusGeometry(4.95, 0.022, 8, 90),
    new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.5, metalness: 0.6,
      emissive: 0xd9a441, emissiveIntensity: 0.25 }));
  stitch.rotation.x = Math.PI / 2;
  stitch.position.set(0, 0.03, WHEEL_POS.z);
  scene.add(stitch);
  const pool = new THREE.Mesh(new THREE.CircleGeometry(4.4, 40),
    new THREE.MeshBasicMaterial({ map: glowDiscTexture(), transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false }));
  pool.rotation.x = -Math.PI / 2;
  pool.position.set(0, 0.04, WHEEL_POS.z);
  scene.add(pool);

  // pedestal
  const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(2.38, 2.78, WHEEL_Y, 56),
    new THREE.MeshPhysicalMaterial({ color: 0x10351f, roughness: 0.28, metalness: 0.15,
      clearcoat: 0.9, clearcoatRoughness: 0.2, envMapIntensity: 1.0 }));
  pedestal.position.set(WHEEL_POS.x, WHEEL_Y / 2, WHEEL_POS.z);
  pedestal.castShadow = true; pedestal.receiveShadow = true;
  scene.add(pedestal);
  [WHEEL_Y - 0.05, 0.09].forEach((y, idx) => {
    const trim = new THREE.Mesh(new THREE.TorusGeometry(idx ? 2.72 : 2.42, 0.045, 12, 72), goldMat);
    trim.rotation.x = Math.PI / 2;
    trim.position.set(WHEEL_POS.x, y, WHEEL_POS.z);
    scene.add(trim);
  });
  for (let fi = 0; fi < 24; fi++) {
    const fa = fi / 24 * Math.PI * 2;
    const flute = new THREE.Mesh(new THREE.BoxGeometry(0.05, WHEEL_Y - 0.24, 0.05), goldMat);
    flute.position.set(WHEEL_POS.x + Math.sin(fa) * 2.56, WHEEL_Y / 2, WHEEL_POS.z + Math.cos(fa) * 2.56);
    flute.rotation.y = fa;
    scene.add(flute);
  }

  // static rim / track / diamond deflectors
  const statik = new THREE.Group();
  statik.position.set(WHEEL_POS.x, WHEEL_Y, WHEEL_POS.z);
  scene.add(statik);
  const base = new THREE.Mesh(new THREE.CylinderGeometry(2.95, 3.08, 0.34, 72), woodMat);
  base.position.y = 0.17;
  base.castShadow = true; base.receiveShadow = true;
  statik.add(base);
  const rimRing = new THREE.Mesh(new THREE.TorusGeometry(2.68, 0.17, 22, 90), woodMat);
  rimRing.rotation.x = Math.PI / 2; rimRing.position.y = 0.34;
  rimRing.castShadow = true;
  statik.add(rimRing);
  const track = new THREE.Mesh(new THREE.TorusGeometry(TRACK_R, 0.05, 12, 90), steelMat);
  track.rotation.x = Math.PI / 2; track.position.y = 0.36;
  statik.add(track);
  const deflectors: { mesh: ThreeTypes.Mesh<ThreeTypes.OctahedronGeometry, ThreeTypes.MeshStandardMaterial>; angle: number; flash: number }[] = [];
  for (let di = 0; di < 8; di++) {
    const da = di / 8 * Math.PI * 2 + Math.PI / 8;
    const dm = new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.22, metalness: 0.95,
      emissive: 0xd9a441, emissiveIntensity: 0, envMapIntensity: 1.3 });
    const diamond = new THREE.Mesh(new THREE.OctahedronGeometry(0.11), dm);
    diamond.position.set(Math.sin(da) * 2.34, 0.4, Math.cos(da) * 2.34);
    diamond.scale.y = 1.5;
    diamond.castShadow = true;
    statik.add(diamond);
    deflectors.push({ mesh: diamond, angle: da, flash: 0 });
  }

  // rotating rotor: pockets, separators, numbers, bowl, turret
  const rotor = new THREE.Group();
  rotor.position.set(WHEEL_POS.x, WHEEL_Y, WHEEL_POS.z);
  scene.add(rotor);
  const bowl = new THREE.Mesh(new THREE.CylinderGeometry(1.7, 1.3, 0.3, 56),
    new THREE.MeshPhysicalMaterial({ color: 0x14532d, roughness: 0.32, metalness: 0.3,
      clearcoat: 0.7, clearcoatRoughness: 0.25, envMapIntensity: 0.9 }));
  bowl.position.y = 0.3; bowl.receiveShadow = true;
  rotor.add(bowl);
  const pocketGeo = new THREE.BoxGeometry(0.335, 0.1, 0.62);
  const insetGeo = new THREE.BoxGeometry(0.27, 0.035, 0.5);
  const divGeo = new THREE.BoxGeometry(0.035, 0.16, 0.62);
  const numGeo = new THREE.PlaneGeometry(0.3, 0.3);
  const pockets: ThreeTypes.Mesh<ThreeTypes.BoxGeometry, ThreeTypes.MeshPhysicalMaterial>[] = [];
  for (let i = 0; i < 37; i++) {
    const n = ORDER[i]!, phi = i * STEP;
    const col = n === 0 ? 0x0d7a3f : (REDS.has(n) ? 0xb01e26 : 0x15161a);
    const pm = new THREE.MeshPhysicalMaterial({ color: col, roughness: 0.3, metalness: 0.2,
      clearcoat: 0.65, clearcoatRoughness: 0.3, emissive: 0x000000, emissiveIntensity: 0 });
    const pocket = new THREE.Mesh(pocketGeo, pm);
    pocket.position.set(Math.sin(phi) * POCKET_R, 0.36, Math.cos(phi) * POCKET_R);
    pocket.rotation.y = phi;
    pocket.receiveShadow = true;
    rotor.add(pocket); pockets.push(pocket);
    const inset = new THREE.Mesh(insetGeo, new THREE.MeshStandardMaterial({
      color: n === 0 ? 0x12a150 : (REDS.has(n) ? 0xd42a32 : 0x23242c), roughness: 0.5, metalness: 0.15 }));
    inset.position.set(Math.sin(phi) * POCKET_R, 0.395, Math.cos(phi) * POCKET_R);
    inset.rotation.y = phi;
    rotor.add(inset);
    const div = new THREE.Mesh(divGeo, steelMat);
    const phi2 = phi + STEP / 2;
    div.position.set(Math.sin(phi2) * POCKET_R, 0.38, Math.cos(phi2) * POCKET_R);
    div.rotation.y = phi2;
    rotor.add(div);
    const numPlane = new THREE.Mesh(numGeo,
      new THREE.MeshBasicMaterial({ map: numberTexture(n), transparent: true }));
    numPlane.position.set(Math.sin(phi) * POCKET_R, 0.42, Math.cos(phi) * POCKET_R);
    numPlane.rotation.set(-Math.PI / 2, 0, Math.PI + phi);
    rotor.add(numPlane);
  }
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.14, 0.5, 20), goldMat);
  post.position.y = 0.66; post.castShadow = true; rotor.add(post);
  const arm1 = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.06, 0.17), goldMat);
  arm1.position.y = 0.85; arm1.castShadow = true; rotor.add(arm1);
  const arm2 = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.06, 1.6), goldMat);
  arm2.position.y = 0.85; arm2.castShadow = true; rotor.add(arm2);
  [[0.8, 0], [-0.8, 0], [0, 0.8], [0, -0.8]].forEach(([px, pz]) => {
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.085, 16, 12), goldMat);
    tip.position.set(px!, 0.85, pz!); tip.castShadow = true; rotor.add(tip);
  });
  const knob = new THREE.Mesh(new THREE.SphereGeometry(0.12, 20, 16), goldMat);
  knob.position.y = 0.96; knob.castShadow = true; rotor.add(knob);

  // chip stacks on the felt
  [
    { x: 3.85, z: 1.75, n: 8, c: "#b01e26", top: 0xb01e26 },
    { x: -3.55, z: 2.0, n: 6, c: "#1d3fae", top: 0x2b50c8 },
    { x: 4.25, z: -2.15, n: 10, c: "#15161a", top: 0x23242a },
    { x: 5.5, z: 0.35, n: 7, c: "#c99a2e", top: 0xd9a441 },
  ].forEach((d) => {
    const h = d.n * 0.085;
    const side = new THREE.MeshStandardMaterial({ map: chipSideTexture(d.c), roughness: 0.35 });
    const topM = new THREE.MeshStandardMaterial({ color: d.top, roughness: 0.35 });
    const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.31, 0.31, h, 28), [side, topM, topM]);
    stack.position.set(d.x, h / 2 + 0.02, d.z);
    stack.castShadow = true; stack.receiveShadow = true;
    scene.add(stack);
  });
  // ceremony chip stack: tower bank -> player on a win, player -> tower bank on a loss
  const ceremonyChips = new THREE.Group();
  for (let ci = 0; ci < 6; ci++) {
    const cSide = new THREE.MeshStandardMaterial({ map: chipSideTexture(ci % 2 ? "#c99a2e" : "#b01e26"), roughness: 0.32 });
    const cTop = new THREE.MeshStandardMaterial({ color: ci % 2 ? 0xd9a441 : 0xb01e26, roughness: 0.32 });
    const chip = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.08, 28), [cSide, cTop, cTop]);
    chip.position.y = 0.04 + ci * 0.082;
    chip.castShadow = true;
    ceremonyChips.add(chip);
  }
  ceremonyChips.position.set(0, 0.02, 3.1);
  ceremonyChips.visible = false;
  scene.add(ceremonyChips);

  // ambient dust in the light (soft sprite, never hard squares)
  const dustCount = 260, dustPos = new Float32Array(dustCount * 3);
  for (let dIdx = 0; dIdx < dustCount; dIdx++) {
    const dr = Math.sqrt(Math.random()) * 4.6, dth = Math.random() * Math.PI * 2;
    dustPos[dIdx * 3] = Math.cos(dth) * dr;
    dustPos[dIdx * 3 + 1] = 0.4 + Math.random() * 5.2;
    dustPos[dIdx * 3 + 2] = WHEEL_POS.z + Math.sin(dth) * dr;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute("position", new THREE.BufferAttribute(dustPos, 3));
  const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({
    color: 0xffe2ae, size: 0.035, transparent: true, opacity: 0.55, map: glowDiscTexture(),
    alphaTest: 0.01, blending: THREE.AdditiveBlending, depthWrite: false }));
  scene.add(dust);

  // ball: a true sphere at scene root, uniform scale, glossy ivory so the
  // specular highlight sells the roundness in close-up
  const ball = new THREE.Mesh(new THREE.SphereGeometry(BALL_R, 48, 32),
    new THREE.MeshPhysicalMaterial({ color: 0xf7f4ec, roughness: 0.08, metalness: 0.02,
      clearcoat: 1.0, clearcoatRoughness: 0.08, envMapIntensity: 1.25 }));
  ball.scale.set(1, 1, 1);
  ball.castShadow = true;
  scene.add(ball);
  const shadowTex = canvasTex(128, 128, (g) => {
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 64);
    grad.addColorStop(0, "rgba(0,0,0,0.85)");
    grad.addColorStop(0.55, "rgba(0,0,0,0.45)");
    grad.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  });
  const ballShadow = new THREE.Mesh(new THREE.CircleGeometry(0.17, 32),
    new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, opacity: 0.5,
      depthWrite: false }));
  ballShadow.rotation.x = -Math.PI / 2;
  ballShadow.renderOrder = 3;
  scene.add(ballShadow);

  // ---- animation state ----
  const S = { angle: 0, ballAngle: 0, ballR: TRACK_R, ballY: BALL_TRACK_Y, settled: false, phase: "betting" };
  interface SpinAnim { t0: number; dur: number; a0: number; a1: number; b0: number; b1: number; winIdx: number; req: RouletteSpinRequest; p: number }
  interface Ceremony { t0: number; won: boolean; fromX: number; fromZ: number; toX: number; toZ: number }
  let spinAnim: SpinAnim | null = null;
  let ceremony: Ceremony | null = null;
  let lastWinIdx = -1;
  let betGlow: typeof pockets = [];
  let winGlow: (typeof pockets)[number] | null = null;
  let glowClearAt = 0;
  let lastClickAt = 0;
  let lastPhaseLabel = "";
  let lastPhaseBucket = -1;

  function placeBall() {
    ball.position.set(
      WHEEL_POS.x + Math.sin(S.ballAngle) * S.ballR,
      S.ballY,
      WHEEL_POS.z + Math.cos(S.ballAngle) * S.ballR,
    );
    const lift = Math.max(0, S.ballY - BALL_POCKET_Y);
    ballShadow.position.set(ball.position.x, WHEEL_Y + 0.428, ball.position.z);
    const ss = 1 + Math.min(0.7, lift * 1.6);
    ballShadow.scale.set(ss, ss, 1);
    (ballShadow.material as ThreeTypes.MeshBasicMaterial).opacity = Math.max(0.16, 0.5 - lift * 1.1);
  }
  placeBall();

  function isPortrait() { return camera.aspect < 1; }
  function resize() {
    const w = container.clientWidth || 1, h = container.clientHeight || 1;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, pixelCap()));
    // renderer.setSize owns the exact pixel size (and the canvas CSS size),
    // so the drawing buffer can never be stretched out of aspect.
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.fov = camera.aspect < 1 ? 52 : 42;
    camera.updateProjectionMatrix();
  }
  resize();
  window.addEventListener("resize", resize);
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
  ro?.observe(container);

  function clearGlow() {
    betGlow.forEach((p) => { p.material.emissive.setHex(0x000000); p.material.emissiveIntensity = 0; });
    betGlow = [];
    if (winGlow) { winGlow.material.emissive.setHex(0x000000); winGlow.material.emissiveIntensity = 0; winGlow = null; }
  }
  function applyBetGlow(choices: string[]) {
    clearGlow();
    const { strong, soft } = choiceGlow(choices);
    ORDER.forEach((n, idx) => {
      const p = pockets[idx]; if (!p) return;
      if (strong.has(n)) {
        p.material.emissive.setHex(0xd9a441); p.material.emissiveIntensity = 0.95;
        betGlow.push(p);
      } else if (soft.has(n)) {
        p.material.emissive.setHex(REDS.has(n) ? 0xb01e26 : 0x8a6420);
        p.material.emissiveIntensity = 0.38;
        betGlow.push(p);
      }
    });
  }

  function reportPhase(text: string, progress: number, live: boolean) {
    const bucket = Math.round(progress * 20);
    if (text === lastPhaseLabel && bucket === lastPhaseBucket) return;
    lastPhaseLabel = text; lastPhaseBucket = bucket;
    cb.onPhase(text, progress, live);
  }

  function endCeremony() {
    if (!ceremony) return;
    ceremony = null; S.phase = "betting";
    ceremonyChips.visible = false;
    resetTowerGlow();
    towerPhase = "Pasang taruhan"; towerSub = null;
    drawTowerScreen();
    reportPhase("Pasang taruhan", 0, false);
  }

  // ---- camera choreography ----
  function easeInOut(t: number) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
  type CamTarget = { pos: [number, number, number]; look: [number, number, number] };
  function blend(a: CamTarget, b: CamTarget, t: number): CamTarget {
    return {
      pos: [lerp(a.pos[0], b.pos[0], t), lerp(a.pos[1], b.pos[1], t), lerp(a.pos[2], b.pos[2], t)],
      look: [lerp(a.look[0], b.look[0], t), lerp(a.look[1], b.look[1], t), lerp(a.look[2], b.look[2], t)],
    };
  }
  function camTargets(now: number): CamTarget {
    const wide: CamTarget = isPortrait()
      ? { pos: [-0.2, 4.8, 14.2], look: [-0.4, 1.4, -0.5] }
      : { pos: [-0.2, 3.9, 11.6], look: [-0.35, 1.35, -0.4] };
    if (!REDUCED && S.phase === "betting") {
      wide.pos[0] += Math.sin(now * 0.00022) * 0.55;
      wide.pos[1] += Math.sin(now * 0.00031) * 0.16;
    }
    const overhead: CamTarget = isPortrait()
      ? { pos: [0, 12.6, 3.6], look: [0, WHEEL_Y, WHEEL_POS.z] }
      : { pos: [0, 11.4, 3.4], look: [0, WHEEL_Y, WHEEL_POS.z] };
    if (REDUCED) return overhead;
    if (spinAnim) {
      const p = spinAnim.p || 0;
      if (p < 0.16) return blend(wide, overhead, easeInOut(p / 0.16));
      if (p < 0.62) {
        const orbit = Math.sin(p * Math.PI) * 0.7;
        return { pos: [overhead.pos[0] + orbit, overhead.pos[1], overhead.pos[2]], look: overhead.look };
      }
      const bp = ball.position;
      const outX = Math.sin(S.ballAngle), outZ = Math.cos(S.ballAngle);
      const close: CamTarget = {
        pos: [bp.x + outX * 2.5, bp.y + 1.85, bp.z + outZ * 2.5],
        look: [bp.x, bp.y, bp.z],
      };
      if (p < 0.84) return blend(overhead, close, easeInOut((p - 0.62) / 0.22));
      return close;
    }
    if (ceremony) {
      const ct = (now - ceremony.t0) / 1000;
      const pocketCam: CamTarget = { pos: [0, 2.6, 5.0], look: [0, BALL_POCKET_Y, WHEEL_POS.z + POCKET_R] };
      if (ct < 1.5) return pocketCam;
      if (ct < 3.4) return blend(pocketCam, wide, easeInOut((ct - 1.5) / 1.9));
      endCeremony();
      return wide;
    }
    return wide;
  }
  function updateCamera(now: number, dt: number) {
    const target = camTargets(now);
    const kp = REDUCED ? 1 : 1 - Math.exp(-dt * 3.4);
    const kl = REDUCED ? 1 : 1 - Math.exp(-dt * 4.6);
    camPos.x += (target.pos[0] - camPos.x) * kp;
    camPos.y += (target.pos[1] - camPos.y) * kp;
    camPos.z += (target.pos[2] - camPos.z) * kp;
    camLook.x += (target.look[0] - camLook.x) * kl;
    camLook.y += (target.look[1] - camLook.y) * kl;
    camLook.z += (target.look[2] - camLook.z) * kl;
    camera.position.copy(camPos);
    camera.lookAt(camLook);
  }

  function finishSpin() {
    if (!spinAnim) return;
    const { winIdx, req } = spinAnim;
    spinAnim = null; S.settled = true; S.phase = "ceremony";
    S.angle = norm2pi(S.angle + 0); // keep rotor where the easing landed it
    S.ballAngle = 0; S.ballR = POCKET_R; S.ballY = BALL_POCKET_Y;
    // Snap the rotor so the winning pocket is exactly under the ball.
    S.angle = norm2pi(-winIdx * STEP);
    rotor.rotation.y = S.angle;
    placeBall();
    thock();
    const n = req.number;
    const won = req.net > 0;
    winGlow = pockets[winIdx] ?? null;
    if (winGlow) { winGlow.material.emissive.setHex(0xf3d27c); winGlow.material.emissiveIntensity = 1.5; }
    glowClearAt = performance.now() + 3400;
    accentL.color.setHex(won ? 0xd9a441 : 0x2ea05a);
    accentR.color.setHex(won ? 0xf3d27c : 0xd9a441);
    accentL.intensity = won ? 130 : 60;
    accentR.intensity = won ? 120 : 50;
    if (won) {
      winChime();
      towerLight.intensity = 95;
      towerRingMat.emissiveIntensity = 3.4;
      towerGemMat.emissiveIntensity = 2.4;
      towerBeamMat.opacity = 0.14;
      towerLedMat.emissive.setHex(0xd9a441); towerLedMat.color.setHex(0x3d2c0d);
    }
    towerPhase = "Hasil";
    towerSub = won ? `Menang +${fmt(req.net)} chip`
      : req.net === 0 ? "Kembali modal"
      : req.payout > 0 ? "Sebagian chip kembali" : "Chip ke bank menara";
    const bankPt = { x: -3.8, z: -0.6 }, playerPt = { x: -1.35, z: 4.15 };
    const fromPt = won ? bankPt : playerPt, toPt = won ? playerPt : bankPt;
    if (!REDUCED) {
      ceremonyChips.visible = true;
      ceremonyChips.position.set(fromPt.x, 0.02, fromPt.z);
    }
    ceremony = { t0: performance.now(), won, fromX: fromPt.x, fromZ: fromPt.z, toX: toPt.x, toZ: toPt.z };
    reportPhase("Hasil", 1, false);
    cb.onBanner(n, won ? `Menang +${fmt(req.net)} chip`
      : req.net === 0 ? "Kembali modal"
      : req.payout > 0 ? "Sebagian kembali" : "Taruhan meleset");
    drawTowerScreen();
    drawHistoryScreen();
  }

  // ---- main loop ----
  // Rendering pauses with the tab: browsers stop firing rAF in a hidden
  // tab, and leaving the table unmounts/disposes the engine entirely. We
  // deliberately do not early-return on document.hidden — some webviews
  // report hidden while still firing rAF, and gating on it would freeze
  // the ball mid-spin while the server result commits around it.
  let raf = 0;
  let lastTs = performance.now();
  let disposed = false;
  let lastRenderTs = 0;
  function loop(ts: number) {
    if (disposed) return;
    raf = requestAnimationFrame(loop);
    // Idle drift/gunungan/dust does not need full rate; spin + ceremony do.
    if (!spinAnim && !ceremony && ts - lastRenderTs < 33) return;
    lastRenderTs = ts;
    const rawDt = (ts - lastTs) / 1000;
    const dt = Math.min(0.05, rawDt); lastTs = ts;

    if (spinAnim) {
      const p = Math.min(1, (ts - spinAnim.t0) / spinAnim.dur);
      spinAnim.p = p;
      S.phase = p < 0.16 ? "spin-wide" : (p < 0.62 ? "spin-overhead" : "spin-close");
      reportPhase(p < 0.2 ? "Bola meluncur" : p < 0.62 ? "Kamera overhead" : "Bola jatuh — slow motion",
        0.15 + p * 0.8, true);
      S.angle = spinAnim.a0 + (spinAnim.a1 - spinAnim.a0) * easeOutCubic(p);
      const ballBase = spinAnim.b0 + (spinAnim.b1 - spinAnim.b0) * easeOutQuint(p);
      if (p < 0.58) {
        S.ballAngle = ballBase; S.ballR = TRACK_R; S.ballY = BALL_TRACK_Y;
      } else if (p < 0.8) {
        const q1 = (p - 0.58) / 0.22;
        S.ballAngle = ballBase + Math.sin(q1 * Math.PI * 5) * 0.045 * (1 - q1);
        S.ballR = TRACK_R + (POCKET_R + 0.2 - TRACK_R) * easeOutCubic(q1)
          + Math.abs(Math.sin(q1 * Math.PI * 3)) * 0.07 * (1 - q1);
        S.ballY = BALL_TRACK_Y + (BALL_POCKET_Y + 0.05 - BALL_TRACK_Y) * easeOutCubic(q1)
          + Math.abs(Math.sin(q1 * Math.PI * 3.5)) * 0.15 * (1 - q1);
      } else {
        const q2 = (p - 0.8) / 0.2;
        const damp = Math.exp(-5.5 * q2);
        S.ballAngle = ballBase + Math.sin(q2 * Math.PI * 4) * 0.03 * damp;
        S.ballR = POCKET_R + 0.2 * damp * Math.cos(q2 * Math.PI * 3);
        S.ballY = BALL_POCKET_Y + 0.09 * damp * Math.abs(Math.sin(q2 * Math.PI * 3));
      }
      if (p >= 0.995) { S.ballAngle = 0; S.ballR = POCKET_R; S.ballY = BALL_POCKET_Y; }
      if (p > 0.55 && p < 0.97) {
        deflectors.forEach((d) => {
          let diff = Math.abs(norm2pi(S.ballAngle) - d.angle);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff < 0.07 && d.flash <= 0) {
            d.flash = 1;
            click(0.05 + p * 0.05, 1900 + Math.random() * 700);
          }
        });
        const interval = lerp(210, 65, (p - 0.55) / 0.42);
        if (ts - lastClickAt > interval) {
          lastClickAt = ts;
          click(0.028 + p * 0.035, 1500 + Math.random() * 900);
        }
      }
      if (p >= 1) finishSpin();
    } else if (!REDUCED && !ceremony) {
      S.angle += dt * 0.1;
      S.ballAngle += dt * 0.1;
      S.ballR += (TRACK_R - S.ballR) * Math.min(1, dt * 1.5);
      S.ballY += (BALL_TRACK_Y - S.ballY) * Math.min(1, dt * 1.5);
    }
    if (ceremony && ts - ceremony.t0 > 3400) endCeremony();
    if (ceremony && ceremonyChips.visible) {
      const ctp = Math.min(1, (ts - ceremony.t0) / 1700);
      const ce = easeOutCubic(ctp);
      ceremonyChips.position.x = ceremony.fromX + (ceremony.toX - ceremony.fromX) * ce;
      ceremonyChips.position.z = ceremony.fromZ + (ceremony.toZ - ceremony.fromZ) * ce;
      ceremonyChips.rotation.y += dt * (ceremony.won ? 2.2 : -1.4) * (1 - ctp);
    }
    if (glowClearAt && performance.now() > glowClearAt) { clearGlow(); glowClearAt = 0; }
    deflectors.forEach((d) => {
      if (d.flash > 0) {
        d.flash = Math.max(0, d.flash - dt * 3.2);
        d.mesh.material.emissiveIntensity = d.flash * 1.6;
      }
    });
    if (!REDUCED) {
      gunungan.rotation.y += dt * (spinAnim ? 0.85 : 0.42);
      gunungan.position.y = 3.53 + Math.sin(ts * 0.0013) * 0.035;
      towerRing.rotation.z -= dt * 0.3;
      towerRing.rotation.x = 0.32 + Math.sin(ts * 0.0006) * 0.1;
      dust.rotation.y += dt * 0.016;
      dust.position.y = Math.sin(ts * 0.0004) * 0.14;
    }
    if (!ceremony && accentL.intensity > 62) {
      accentL.intensity = Math.max(60, accentL.intensity - dt * 42);
      accentR.intensity = Math.max(50, accentR.intensity - dt * 42);
      if (accentL.intensity <= 62) { accentL.color.setHex(0x2ea05a); accentR.color.setHex(0xd9a441); }
    }
    rotor.rotation.y = S.angle;
    placeBall();
    updateCamera(ts, Math.min(0.3, rawDt));
    renderer.render(scene, camera);
  }
  // First frame synchronously, so the stage is never a black box while the
  // first rAF is pending.
  rotor.rotation.y = S.angle;
  placeBall();
  updateCamera(performance.now(), 1);
  renderer.render(scene, camera);
  // Blank-frame guard (run60): some environments create a WebGL context
  // that renders nothing (deprecated software fallback) — context creation
  // succeeds, so the 2D fallback never triggered and the player stared at a
  // black stage. Sample the just-rendered frame in the same task
  // (readPixels is valid before compositing); if every sample is at the
  // scene-background level, fail over to the 2D wheel instead.
  {
    const gl = renderer.getContext();
    const w = renderer.domElement.width, h = renderer.domElement.height;
    const px = new Uint8Array(4);
    let brightest = 0;
    for (const [fx, fy] of [[0.5, 0.5], [0.5, 0.75], [0.3, 0.45], [0.7, 0.45], [0.5, 0.25]] as const) {
      gl.readPixels(Math.floor(w * fx), Math.floor(h * fy), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      brightest = Math.max(brightest, px[0]!, px[1]!, px[2]!);
    }
    if (brightest <= 12) {
      renderer.domElement.removeEventListener("webglcontextlost", onContextLost);
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      throw new Error("WebGL menghasilkan frame kosong (software fallback) — roda 2D dipakai");
    }
  }
  raf = requestAnimationFrame(loop);

  return {
    spin(req) {
      const winIdx = Math.max(0, ORDER.indexOf(req.number));
      ceremony = null; lastWinIdx = winIdx;
      ceremonyChips.visible = false;
      resetTowerGlow();
      towerPhase = "Bola meluncur"; towerSub = "Tidak ada taruhan baru";
      drawTowerScreen();
      applyBetGlow(req.choices);
      ensureAudio();
      S.settled = false;
      if (REDUCED) {
        // Static overhead camera, ball seated straight in the server pocket.
        S.angle = norm2pi(-winIdx * STEP);
        S.ballAngle = 0; S.ballR = POCKET_R; S.ballY = BALL_POCKET_Y;
        spinAnim = { t0: performance.now(), dur: 1, a0: S.angle, a1: S.angle, b0: 0, b1: 0, winIdx, req, p: 1 };
        finishSpin();
        return;
      }
      S.phase = "spin-wide";
      reportPhase("Bola meluncur", 0.15, true);
      const a1 = S.angle + 3 * Math.PI * 2 + norm2pi(0 - winIdx * STEP - S.angle);
      const b1 = S.ballAngle - 5 * Math.PI * 2 - norm2pi(S.ballAngle - 0);
      spinAnim = { t0: performance.now(), dur: ROULETTE_SPIN_MS, a0: S.angle, a1, b0: S.ballAngle, b1, winIdx, req, p: 0 };
    },
    skip() {
      if (spinAnim) finishSpin();
    },
    syncScreens() {
      drawTowerScreen();
      drawHistoryScreen();
    },
    seatBallAtLast() {
      if (!REDUCED || spinAnim || ceremony) return;
      const history = opts.getHistory();
      const last = history[0];
      if (last === undefined) return;
      const idx = Math.max(0, ORDER.indexOf(last));
      lastWinIdx = idx;
      S.angle = norm2pi(-idx * STEP);
      S.ballAngle = 0; S.ballR = POCKET_R; S.ballY = BALL_POCKET_Y;
      S.settled = true;
      rotor.rotation.y = S.angle;
      placeBall();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      document.removeEventListener("pointerdown", unlockAudio);
      ro?.disconnect();
      renderer.domElement.removeEventListener("webglcontextlost", onContextLost);
      scene.traverse((obj) => {
        const mesh = obj as ThreeTypes.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = (mesh as { material?: ThreeTypes.Material | ThreeTypes.Material[] }).material;
        const mats = Array.isArray(mat) ? mat : mat ? [mat] : [];
        mats.forEach((m) => {
          const withMap = m as ThreeTypes.MeshStandardMaterial;
          if (withMap.map) withMap.map.dispose();
          if (withMap.emissiveMap) withMap.emissiveMap.dispose();
          if (withMap.roughnessMap) withMap.roughnessMap.dispose();
          m.dispose();
        });
      });
      if (scene.environment) scene.environment.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      if (audioCtx) { void audioCtx.close().catch(() => undefined); audioCtx = null; }
    },
    debug() {
      const wi = spinAnim ? spinAnim.winIdx : (lastWinIdx >= 0 ? lastWinIdx : null);
      renderer.render(scene, camera);
      const gl = renderer.getContext();
      const px = new Uint8Array(4);
      gl.readPixels(Math.floor(gl.drawingBufferWidth / 2), Math.floor(gl.drawingBufferHeight / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const px2 = new Uint8Array(4);
      gl.readPixels(Math.floor(gl.drawingBufferWidth / 2), Math.floor(gl.drawingBufferHeight * 0.75), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px2);
      return {
        phase: S.phase,
        ballAngle: norm2pi(S.ballAngle),
        ballR: S.ballR,
        ball: {
          pos: [ball.position.x, ball.position.y, ball.position.z],
          scale: [ball.scale.x, ball.scale.y, ball.scale.z],
          radius: BALL_R,
          aspect: camera.aspect,
          canvas: [renderer.domElement.width, renderer.domElement.height,
            renderer.domElement.clientWidth, renderer.domElement.clientHeight],
        },
        rotorAngle: norm2pi(S.angle),
        pocketWorldAngle: wi == null ? null : norm2pi(S.angle + wi * STEP),
        winNumber: wi == null ? null : ORDER[wi],
        camPos: [camPos.x, camPos.y, camPos.z],
        glowCount: betGlow.length,
        gl: { center: [...px], upper: [...px2], calls: renderer.info.render.calls, tris: renderer.info.render.triangles, hidden: document.hidden, vis: document.visibilityState },
        tower: {
          phase: towerPhase, sub: towerSub,
          last: opts.getHistory()[0] ?? null,
          hot: hotNumbersText(),
          gununganRotY: gunungan.rotation.y,
          chipsVisible: ceremonyChips.visible,
          chipsPos: [ceremonyChips.position.x, ceremonyChips.position.z],
        },
      };
    },
  };
}

// ---- React stage component ----
export function RouletteStage3D({ historyNums, bet, spin, skipSeq, reduced, onStatus }: {
  historyNums: number[];
  bet: number;
  spin: RouletteSpinRequest | null;
  skipSeq: number;
  reduced: boolean;
  onStatus: (status: "loading" | "ready" | "failed") => void;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const pendingSpinRef = useRef<RouletteSpinRequest | null>(null);
  const lastSpinSeqRef = useRef(0);
  const lastSkipSeqRef = useRef(skipSeq);
  const historyRef = useRef(historyNums);
  historyRef.current = historyNums;
  const betRef = useRef(bet);
  betRef.current = bet;
  const [sound, setSound] = useState(true);
  const soundRef = useRef(sound);
  soundRef.current = sound;
  const [phase, setPhase] = useState<{ text: string; progress: number; live: boolean }>({ text: "Pasang taruhan", progress: 0, live: false });
  const [banner, setBanner] = useState<{ num: number; sub: string; k: number } | null>(null);
  const bannerTimerRef = useRef<number | null>(null);
  const [ready, setReady] = useState(false);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    let cancelled = false;
    onStatusRef.current("loading");
    loadThree()
      .then((THREE) => {
        if (cancelled || !mountRef.current) return;
        const engine = createEngine(THREE, mountRef.current, {
          reduced,
          soundOn: () => soundRef.current,
          getHistory: () => historyRef.current,
          getBet: () => betRef.current,
        }, {
          onPhase: (text, progress, live) => setPhase({ text, progress, live }),
          onBanner: (num, sub) => {
            setBanner({ num, sub, k: Date.now() });
            if (bannerTimerRef.current) window.clearTimeout(bannerTimerRef.current);
            bannerTimerRef.current = window.setTimeout(() => setBanner(null), 3400);
          },
          onContextLost: () => { if (!cancelled) onStatusRef.current("failed"); },
        });
        engineRef.current = engine;
        (window as unknown as { __roulette3dDebug?: () => Record<string, unknown> }).__roulette3dDebug = () => engine.debug();
        engine.seatBallAtLast();
        setReady(true);
        onStatusRef.current("ready");
        const pending = pendingSpinRef.current;
        pendingSpinRef.current = null;
        if (pending && pending.seq !== lastSpinSeqRef.current) {
          lastSpinSeqRef.current = pending.seq;
          engine.spin(pending);
        }
      })
      .catch(() => {
        if (!cancelled) onStatusRef.current("failed");
      });
    return () => {
      cancelled = true;
      if (bannerTimerRef.current) window.clearTimeout(bannerTimerRef.current);
      engineRef.current?.dispose();
      engineRef.current = null;
      delete (window as unknown as { __roulette3dDebug?: unknown }).__roulette3dDebug;
    };
    // Engine is built once per table open; reduced-motion is read at open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!spin || spin.seq === lastSpinSeqRef.current) return;
    if (engineRef.current) {
      lastSpinSeqRef.current = spin.seq;
      engineRef.current.spin(spin);
    } else {
      pendingSpinRef.current = spin;
    }
  }, [spin]);

  useEffect(() => {
    if (skipSeq === lastSkipSeqRef.current) return;
    lastSkipSeqRef.current = skipSeq;
    engineRef.current?.skip();
  }, [skipSeq]);

  // Tower + history board + overlay stats always read real history/bet.
  useEffect(() => {
    engineRef.current?.syncScreens();
    engineRef.current?.seatBallAtLast();
  }, [historyNums, bet]);

  const { hot, cold } = hotCold(historyNums);
  const bannerColor = banner ? (banner.num === 0 ? "#3ddc84" : REDS.has(banner.num) ? "#ff6b61" : "#f4ecd7") : undefined;

  return (
    <div className="roulette3d-stage" role="img"
      aria-label={phase.live ? "Studio roulette 3D — bola sedang berputar" : "Studio roulette 3D dengan Menara Hasil Nusantara"}>
      <div ref={mountRef} className="roulette3d-mount" />
      {!ready && (
        <div className="roulette3d-loading" role="status">
          <div className="roulette3d-spinner" aria-hidden="true" />
          <p>Memuat studio 3D…</p>
        </div>
      )}
      <div className="roulette3d-live-ui">
        <div className={`roulette3d-phase-pill${phase.live ? " live" : ""}`}>
          <span className="roulette3d-phase-ring" aria-hidden="true"
            style={{ ["--p" as string]: phase.progress }} />
          <span>{phase.text}</span>
        </div>
        <button type="button" className="roulette3d-sound-btn" aria-pressed={sound}
          aria-label={sound ? "Matikan suara bola" : "Nyalakan suara bola"}
          onClick={() => setSound((s) => !s)}>
          Suara bola: {sound ? "nyala" : "mati"}
        </button>
        <div className="roulette3d-stats" aria-label="Statistik angka dari riwayat putaranmu">
          <h3>Statistik</h3>
          <div className="row hot"><span>Panas</span><b>{hot}</b></div>
          <div className="row cold"><span>Dingin</span><b>{cold}</b></div>
          <div className="roulette3d-beads">
            {historyNums.length === 0
              ? <span className="bead-empty">Belum ada hasil</span>
              : historyNums.slice(0, 10).map((n, i) => (
                <span key={`${i}-${n}`} className={`roulette3d-bead ${colorOf(n)}`}>{n}</span>
              ))}
          </div>
        </div>
        {banner && (
          <div key={banner.k} className="roulette3d-banner show" role="status">
            <div className="big-num" style={{ color: bannerColor }}>{banner.num}</div>
            <div className="big-label">{banner.num === 0 ? "Nol Hijau" : REDS.has(banner.num) ? "Merah" : "Hitam"}</div>
            <div className="big-sub">{banner.sub}</div>
          </div>
        )}
      </div>
    </div>
  );
}
