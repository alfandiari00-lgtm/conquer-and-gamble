# Conquer & Gamble — UI redesign brief

**Status:** implementation-ready design spec · **Product language:** Indonesian · **Audience:** multiplayer strategy/economy players on desktop and mobile.

## Product direction

Make a living Indonesian archipelago feel like a strategy game first and a casino second. The primary job is to help a citizen understand *where they stand*, *what needs attention*, and *what consequential action is available*. Preserve server-authoritative behavior, existing game rules, actions, copy meaning, and accessible interactions. This is a visual and information-architecture rebuild, not a mechanics rewrite.

### The visual idea: an atlas desk

A dark, ink-blue navigation frame surrounds warm cartographic paper; deep sea-green marks the world map and casino felt; brass/gold is reserved for ownership, currency and high-value actions. The memorable element is a tactile, living map of Indonesia—not a dashboard of interchangeable cards. Use map-grid lines, restrained coast/topographic details and clear territorial states. No gradients, glass blur, generic SaaS cards, or casino neon.

## Design tokens

| Token | Value | Use |
|---|---|---|
| Ink | `#14231F` | Primary text, dark chrome |
| Deep sea | `#102B2A` | Map/casino canvas |
| Sea slate | `#315552` | Secondary dark surfaces |
| Paper | `#F2EBDD` | Main light canvas |
| Raised paper | `#FBF8F0` | Content surfaces |
| Map line | `#D4CBB7` | Dividers and quiet borders |
| Brass | `#B58A2A` | Gold, owned regions, key actions |
| Brass light | `#E3C66D` | Dark-surface selected/hover accent |
| Terracotta | `#A64C3C` | Destructive / conflict status only |
| Teal | `#2E7468` | Positive / active status |
| Muted | `#526259` | Secondary text on paper |

Contrast rule: never use brass as small text on paper; use Ink or dark Brass. Status must include text/icon as well as color. Keep light/dark mode readable; do not let OS dark mode invert the intentional atlas palette unexpectedly.

### Type

- UI and body: bundled **Plus Jakarta Sans**, retaining the current local font (fast, reliable, familiar).
- Editorial titles and map/place names: bundled **Lora italic** sparingly; use the existing local face.
- Use sentence case, tabular numerals for balances/timers, and a clear scale: 12 / 14 / 16 / 20 / 26 / 36px. Avoid all-caps micro-labels and over-bold paragraphs.

### Geometry and spacing

4px base spacing; 8px control radius, 12px panel radius, 18px major map/game frame radius. Borders are 1px solid Map line on paper, and low-contrast sea-slate on dark surfaces. Shadows only for floating menus/dialogs. Main content max-width 1440px; 16–24px gutters; avoid nesting panels inside panels.

## Information architecture

### Persistent shell

1. **Top identity bar:** compact brand mark + citizen name, level and location; logout is quiet and behind a confirmation as today.
2. **Resource strip:** energy, nerve, happiness and life as labeled compact meters; gold, KNC and chips as distinct balances. On wide screens place in a consistent right rail; on small screens allow a two-row strip. Never truncate a value or hide its unit.
3. **Primary navigation:** grouped, horizontally scrollable on mobile, with clear active state and existing keyboard tab behavior. Primary sections remain Peta, Warga, Perusahaan, Pasar & Bursa, KNC, Politik, Perang, Kasino Nusantara, Dunia.
4. **Task shortcuts:** Misi, Properti, Balapan, Koran; visually subordinate to primary navigation, but retain current real counts/status and destinations.
5. **Context notice:** travel, graduation and action results occupy one shared notice lane, not several competing banners.

### Page patterns

- **Peta:** map is the dominant workspace (wide, ideally 2/3), with selected-region details and action panel alongside on desktop; stack map then details on mobile. Map legend stays visible. Use distinct ownership, player location, war and selection states. Keep travel controls near destination details.
- **Warga:** profile and progression first; organize activities into clearly named sections. Put education and achievements in secondary hierarchy.
- **Perusahaan / Pasar / KNC:** make player-driven supply, orders and prices legible. Tables use aligned numeric columns, compact rows, explicit empty states, and action buttons in row context; chart is supporting evidence, not decoration.
- **Politik / Perang:** show office, election/war status and deadline before available actions. Separate irreversible actions and confirmations.
- **Kasino:** dedicated dark sea-green felt environment. Keep lobby and active table visually distinct. Tables have a clear seat/pot/action hierarchy; show fictional-currency disclosure and house edge/RTP near wager controls. No real-money visual cues. Preserve all existing games and server-settled outcome reveals.
- **Dunia:** content-first layout for weather, news and world status; long-form text uses comfortable line width.

## Layout sketches

Desktop shell:
```text
┌ brand / citizen / level / location ───────────── balances ┐
├ energy ─────────── nerve ─────────── happiness ─── life ──┤
├ Peta  Warga  Perusahaan  Pasar  KNC  Politik  Perang ... ┤
├ task shortcuts / mission status ──────────────────────────┤
│                                                          │
│  Map (dominant)                         Region / action   │
│  38 regions, legible legend             details           │
│                                                          │
└──────────────────────────────────────────────────────────┘
```
Mobile:
```text
┌ citizen + level/location ───────────┐
├ balances: gold · KNC · chips         ┤
├ compact resource meters              ┤
├ scrollable primary tabs               ┤
├ task shortcuts (wrap/scroll)          ┤
│ map                                   │
│ selected region + actions             │
└───────────────────────────────────────┘
```

All primary content is left-aligned; only game tables and compact balance values may center. Numeric columns align right.

## Interaction and accessibility

- Keep existing server action functions, API contracts, polling and server-authoritative values unchanged.
- Keep semantic buttons, inputs, labels, tab roles/keyboard support, live announcements, and focus management. Do not replace controls with clickable divs.
- Focus indicator: 3px Brass light on dark / dark teal on paper, offset 2px.
- Minimum interactive target 44×44px. Avoid horizontal page overflow; horizontal scrolling is allowed only for tab strips and deliberate data tables.
- Reduced motion respected. Use movement only to explain a user action or settled game result; no ambient animation.
- Every loading, empty, error and disabled state must state what is happening and the next useful step. Disabled controls remain visibly disabled.
- Confirmation for destructive or costly actions; spell out what will be spent or changed.

## Responsive breakpoints

- **<640px:** one column, compact resource strip, scrollable primary tabs, full-width map and forms, sticky action bar only when it does not cover content.
- **640–1023px:** two-column summaries where useful; map and details may stack.
- **≥1024px:** atlas workspace with map/details split; content capped at 1440px.
- Test 360px, 390px, 768px, 1280px and 1440px widths, portrait and landscape where game tables require it.

## Migration guardrails

1. Inspect and preserve all current behaviors before moving components. `App.tsx`, `panels.tsx`, `casino.tsx`, `pvp.tsx`, `property.tsx`, `trading.tsx`, `racing.tsx`, and `theme.css` contain substantial live behavior; do not replace them wholesale with static mockups.
2. Recompose incrementally: shell/navigation → map workspace → economy and citizen panels → politics/war → casino and racing.
3. Keep Indonesian user-facing terminology and existing factual disclosures. The project currently runs inside Muse spaces; UI work must not imply the deploy/hosting port is complete.
4. Do not invent data. Use actual world snapshot values; maintain honest empty states.
5. Preserve local bundled font assets and game assets; avoid new runtime/CDN dependencies unless explicitly approved.

## Acceptance checklist

- [ ] Existing typecheck and production build pass.
- [ ] Login/register and authenticated shell work.
- [ ] Every tab, shortcut, action and confirmation still reaches the same server behavior.
- [ ] Live balances/status match server snapshots; loading/error/empty cases remain clear.
- [ ] Map selection, travel, war and founding states remain distinguishable.
- [ ] Casino tables, PvP turns, betting and settled reveals remain functional and accessible.
- [ ] Keyboard-only navigation and visible focus; reduced-motion mode checked.
- [ ] No clipped content or page-level horizontal overflow at the listed widths.
- [ ] Screenshots reviewed at mobile and desktop sizes before deployment.
