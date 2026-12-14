# Conquer & Gamble

Server-authoritative multiplayer geopolitics + casino browser game.
38 regions, countries, companies, Bursa/KNC order books, elections, wars,
rebellions, and 13 fictional-currency casino games. No real-money gambling:
all currency is fictional and cannot be bought, sold, or cashed out.

## Stack
- Client: React 19 + Phaser 3 + Three.js (roulette), TypeScript, Tailwind 4
- Server: TypeScript actions, Drizzle ORM, SQLite
- Package manager: Bun

## Layout
- `client/src/` — game UI (map, panels, casino, PvP, trading, racing, property)
- `server/src/` — authoritative game logic (actions, casino, trading, party-war, ...)
- `drizzle/` — SQL migrations
- `DATA-PLAN.md` — design/mechanics log

## Status
Limited beta. Currently built/run inside the Muse spaces runtime
(`@hatch/space-sdk`); porting the action layer to a standalone HTTP server
is the next step for public hosting.
