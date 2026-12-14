// One drawn icon family: single-weight stroke SVGs, no emoji, no icon font.
import type { ReactNode } from "react";

const P = {
  bolt: "M13 2 4.5 13.5H11L9.5 22 19 10h-6.5L13 2Z",
  nerve: "M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1",
  heart: "M12 20.5C7 16.5 3.5 13.3 3.5 9.6 3.5 7 5.5 5 8 5c1.7 0 3.2.9 4 2.3C12.8 5.9 14.3 5 16 5c2.5 0 4.5 2 4.5 4.6 0 3.7-3.5 6.9-8.5 10.9Z",
  smile: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8.5 14.5c.8 1.2 2 2 3.5 2s2.7-.8 3.5-2M9 9.5h.01M15 9.5h.01",
  coin: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 7v10M15 9.2c-.6-.7-1.7-1-3-1-1.7 0-3 .8-3 2 0 2.8 6 1.4 6 3.8 0 1.2-1.3 2-3 2-1.3 0-2.4-.3-3-1",
  dumbbell: "M6.5 6.5v11M17.5 6.5v11M3 9v6M21 9v6M6.5 12h11",
  mask: "M4 10c2.5-2 5-3 8-3s5.5 1 8 3c-.5 4-1.5 7-3 9-1.5-1.5-3.2-2.2-5-2.2S8.5 17.5 7 19C5.5 17 4.5 14 4 10ZM9 12.5h.01M15 12.5h.01",
  briefcase: "M4 8h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1ZM9 8V6a3 3 0 0 1 3-3v0a3 3 0 0 1 3 3v2M3 13h18",
  factory: "M3 21V10l5 3v-3l5 3V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v15M3 21h18M7 17h2M12 17h2M17 17h0",
  pickaxe: "M4 20 14.5 9.5M14.5 9.5c2-2.8 4.8-4.4 8-4.7-.6 3.2-2.3 5.9-5 7.9M14.5 9.5 12 7c-2.6 2-4.2 4.6-4.8 7.7 3-.4 5.6-1.9 7.3-5.2Z",
  chart: "M4 4v16h16M8 16v-5M12 16V8M16 16v-8M20 16V6",
  knc: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8 17V7l8 10V7",
  ballot: "M5 11h14v9H5zM5 11l2-7h10l2 7M9 11V7M12 14.5h3",
  flag: "M5 21V4c4-2 7 2 12 0v9c-5 2-8-2-12 0",
  raceFlag: "M5 21V4c2.7-1.3 4.7-.2 7.5.3C15.3 4.8 17.3 5.6 20 4.6v8.2c-2.7 1-4.7.2-7.5-.3-2.8-.5-4.8-1.6-7.5-.3M9.2 4.9v7.6M13.4 5.2v7.4M17.6 5.4v7",
  car: "M4 16.5 5.6 10a2 2 0 0 1 1.9-1.5h9a2 2 0 0 1 1.9 1.5L20 16.5M3 16.5h18M3 16.5V19a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-2.5M21 16.5V19a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-2.5M7.5 13.5h.01M16.5 13.5h.01M6 16.5h12",
  swords: "M4 4l11 11M20 4 9 15M4 4v5M4 4h5M20 4v5M20 4h-5M13.5 13.5 19 19M10.5 10.5 5 16",
  shield: "M12 3 5 5.8v5.4c0 4.6 3 7.7 7 9.3 4-1.6 7-4.7 7-9.3V5.8L12 3Z",
  domino: "M7 3h10a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM6 12h12M9.5 7.5h.01M14.5 16.5h.01M9.5 16.5h.01M14.5 7.5h.01",
  dice: "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8.5 8.5h.01M15.5 15.5h.01M12 12h.01M15.5 8.5h.01M8.5 15.5h.01",
  card: "M6 3h13a1 1 0 0 1 1 1v13M6 3a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-3M9 8.5 12 12l-3 3.5M15 8.5 12 12l3 3.5",
  wheel: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 12 5.5 6.5M12 12l7-4M12 12v8M12 12 5 15M12 12h.01",
  home: "M4 11 12 4l8 7M6 9.5V20h12V9.5M10 20v-5h4v5",
  book: "M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4ZM5 17a3 3 0 0 1 3-3h11M9 8h6",
  newspaper: "M4 5h12v14H6a2 2 0 0 1-2-2V5ZM16 9h2.5A1.5 1.5 0 0 1 20 10.5V17a2 2 0 0 1-2 2h-2M7 8.5h6M7 12h6M7 15.5h3.5",
  missions: "M5.5 6.5h13V21h-13zM9.3 2.8h5.4v3.6H9.3zM8.8 11.4l1.5 1.5 2.7-3M8.8 16.9l1.5 1.5 2.7-3",
  users: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM3 20c.6-3.2 3-5 6-5s5.4 1.8 6 5M16 4.5a3.5 3.5 0 0 1 0 6.5M17.5 15.3c2 .7 3.2 2.3 3.6 4.7",
  crown: "M4 18h16M4 18 3 8l5 4 4-7 4 7 5-4-1 10",
  trophy: "M8 3h8v6a4 4 0 0 1-8 0V3ZM8 4.5H4.5A2.5 2.5 0 0 0 8 9.5M16 4.5h3.5A2.5 2.5 0 0 1 16 9.5M12 13v3M9.5 21h5M10.3 16h3.4l.6 5H9.7l.6-5Z",
  plane: "M10.5 13.5 3 11l1.5-1.5L11 11 15.5 4.5a2.1 2.1 0 0 1 3.5 2L13 13l1.5 6.5L13 21l-2.5-7.5Z",
  bag: "M6 8h12l1 13H5L6 8ZM9 10V6a3 3 0 0 1 6 0v4",
  jail: "M6 3v18M12 3v18M18 3v18M3 8h18M3 16h18",
  bandage: "M4 15 15 4a3.5 3.5 0 0 1 5 5L9 20a3.5 3.5 0 0 1-5-5ZM10 10h.01M13 13h.01M10 14l4-4",
  rig: "M5 5h14v10H5zM5 19h14M9 9h2M13 9h2M9 12h6",
  cloud: "M7 18h9.5a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 6.6 8.6 4.5 4.5 0 0 0 7 18ZM16.5 3.5l.9-1.6M19.5 5.5l1.6-.9M20.5 9h1.8",
  scale: "M12 4v16M7 20h10M12 4 6 6m6-2 6 2M6 6l-2.5 6a3.5 3.5 0 0 0 7 0L8 6M16 6l-2.5 6a3.5 3.5 0 0 0 7 0L18 6",
} as const;

export type IconName = keyof typeof P;

export function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d={P[name]} />
    </svg>
  );
}

// Citizen portrait: songkok with a gold band, suit — drawn, not a photo.
// `variant` recolours the songkok, band and suit so different people (the
// casino's per-table dealers, for instance) don't all share one face.
const PORTRAIT_VARIANTS = [
  { skin: "#c9a186", songkok: "#22312a", band: "var(--gold-bright)", suit: "#2c3e50", tie: "var(--danger)" },
  { skin: "#a9744f", songkok: "#3a1512", band: "#e3c34c", suit: "#4a2430", tie: "#c9a227" },
  { skin: "#e0b48f", songkok: "#1d2f4a", band: "#f3efe0", suit: "#233d2b", tie: "#31517d" },
  { skin: "#8a5a3b", songkok: "#101b13", band: "#c0453a", suit: "#37474f", tie: "#e3c34c" },
  { skin: "#d9a878", songkok: "#402a12", band: "#e3c34c", suit: "#5b2333", tie: "#f3efe0" },
] as const;

export function Portrait({ size = 56, variant = 0 }: { size?: number; variant?: number }) {
  const v = PORTRAIT_VARIANTS[Math.abs(variant) % PORTRAIT_VARIANTS.length]!;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="shrink-0">
      <rect x="2" y="2" width="60" height="60" rx="10" fill="var(--surface-2)" stroke="var(--border)" />
      <circle cx="32" cy="26" r="10" fill={v.skin} />
      <path d="M21 22c0-8 4-13 11-13s11 5 11 13c-7-2.5-15-2.5-22 0Z" fill={v.songkok} />
      <rect x="21" y="20.5" width="22" height="2.6" fill={v.band} />
      <path d="M14 56c1.5-9 8-14 18-14s16.5 5 18 14" fill={v.suit} />
      <path d="M27 43h10l-5 8z" fill="#f3efe0" />
      <path d="M30.5 46h3l-1 6h-1z" fill={v.tie} />
    </svg>
  );
}
