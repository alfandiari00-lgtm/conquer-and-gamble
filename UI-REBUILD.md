# UI rebuild implementation guide

Read `design.md` first. The scope is the client presentation only. Do not alter server rules, API payloads, persistent data, game economy, or deploy architecture in this pass.

## Baseline before edits

From the project root:

```sh
bun run typecheck
bun run build
```

Save baseline output and capture the existing app at 390px and 1440px. If the Muse runtime is unavailable, record that limitation; do not fake a running game or screenshot.

## Suggested component boundaries

Extract presentational components without changing props or action logic:

- `client/src/ui/GameShell.tsx` — identity/resource header, global notices, navigation and task shortcuts.
- `client/src/ui/ResourceStrip.tsx` — existing `Bar` behavior, balance formatting and responsive grouping.
- `client/src/ui/Surface.tsx` — semantic section/panel primitives; keep existing `Section` exports compatible during migration.
- `client/src/ui/StatusNotice.tsx` — success/error/loading/transport notices with existing announcement semantics.
- `client/src/ui/tokens.css` — design tokens and base rules; migrate `theme.css` incrementally, avoid duplicate conflicting selectors.

Keep feature modules in place initially. No broad `App.tsx` rewrite: it is ~100 KB and embeds substantial state, action wiring and accessibility logic.

## Implementation sequence

1. Record baseline, existing typecheck/build status, and current routes/tabs.
2. Add tokens and shared layout primitives; verify rendered pages before changing information architecture.
3. Rework persistent shell and responsive navigation while preserving tab keyboard behavior, shortcuts, notices, confirmation flows and polling.
4. Recompose map + selected-region details; preserve map polygons and actions.
5. Apply consistent table/form/status patterns to economy and citizen screens.
6. Restyle political/war flows and casino/PvP separately; retain the dedicated felt context and game-specific interactions.
7. Run typecheck/build after each phase; browser-test actions and viewport behavior. Review screenshots, fix defects, rerun checks.

## Code constraints

- Keep TypeScript strictness; no `any` escape hatches or untyped server data.
- Prefer CSS classes and custom properties over scattered inline colors. Retain inline styles where values are truly dynamic (meters, map selection, chart/game rendering).
- Avoid broad selectors that override Tailwind utilities unpredictably. Keep component selectors namespaced (`.shell-*`, `.atlas-*`, `.casino-*`).
- Preserve `prefers-reduced-motion`, focus styles, minimum touch target and disabled-state contrast.
- Do not remove a DOM subtree or paragraph based on empty text; SVG/drawing nodes may carry essential visual content.
- Update this guide with any changed architectural assumptions discovered during implementation.

## Phase 1 status

Landing, shared atlas tokens, authenticated masthead and tabs, and the map/detail layout are implemented. The landing uses bundled province geometry when live ownership is unavailable; that fallback does not imply ownership or show fabricated stats.

An isolated local browser bundle passed the landing smoke test at 360, 390, 768, 1280 and 1440px (38 map regions and no horizontal overflow). Login mode switching and client-side validation were exercised without sending credentials. The official Muse build requires its host pipeline, and the raw checkout lacks the generated `@space/privileged` module. With a preview-only contract re-export in scratch, TypeScript reports the existing unused `fullRows` parameter in `server/src/actions.ts`. Live login, authenticated UI and gameplay remain unverified.

## Verification log template

- Baseline build/typecheck:
- Viewports checked:
- Tabs/actions smoke-tested:
- Accessibility checks:
- Known limitations:
