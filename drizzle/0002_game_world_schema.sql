DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE citizens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  gold INTEGER NOT NULL DEFAULT 85,
  knc_milli INTEGER NOT NULL DEFAULT 0,
  energy INTEGER NOT NULL DEFAULT 100,
  nerve INTEGER NOT NULL DEFAULT 25,
  happy INTEGER NOT NULL DEFAULT 100,
  life INTEGER NOT NULL DEFAULT 100,
  bars_updated_at INTEGER NOT NULL DEFAULT 0,
  strength INTEGER NOT NULL DEFAULT 10,
  defense INTEGER NOT NULL DEFAULT 10,
  speed INTEGER NOT NULL DEFAULT 10,
  dexterity INTEGER NOT NULL DEFAULT 10,
  crime_xp INTEGER NOT NULL DEFAULT 0,
  region_id TEXT NOT NULL DEFAULT 'jakarta',
  country_id INTEGER,
  party_id INTEGER,
  jailed_until INTEGER NOT NULL DEFAULT 0,
  hospital_until INTEGER NOT NULL DEFAULT 0,
  chips INTEGER NOT NULL DEFAULT 0,
  casino_day TEXT NOT NULL DEFAULT '',
  tickets_left INTEGER NOT NULL DEFAULT 75,
  loss_today INTEGER NOT NULL DEFAULT 0,
  self_excl_until INTEGER NOT NULL DEFAULT 0,
  rigs INTEGER NOT NULL DEFAULT 0,
  admin_post TEXT,
  supply_day TEXT NOT NULL DEFAULT '',
  last_action_at INTEGER NOT NULL DEFAULT 0,
  online_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE world (
  id INTEGER PRIMARY KEY,
  treasury_gold INTEGER NOT NULL DEFAULT 100000,
  cycle INTEGER NOT NULL DEFAULT 1,
  ballot TEXT NOT NULL DEFAULT 'parliament',
  ballot_ends_at INTEGER NOT NULL DEFAULT 0,
  next_ballot_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE regions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  deposit TEXT NOT NULL,
  country_id INTEGER,
  rebellion_points INTEGER NOT NULL DEFAULT 0,
  shield_until INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE countries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  founder_id INTEGER NOT NULL,
  president_id INTEGER NOT NULL,
  capital_region_id TEXT NOT NULL,
  treasury_gold INTEGER NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#c9a227',
  minister_economy_id INTEGER,
  minister_foreign_id INTEGER,
  minister_interior_id INTEGER,
  minister_defense_id INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE parties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  abbr TEXT NOT NULL,
  leader_id INTEGER NOT NULL,
  country_id INTEGER,
  respect INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE parliament_seats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle INTEGER NOT NULL,
  country_id INTEGER NOT NULL,
  party_id INTEGER NOT NULL,
  seats INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle INTEGER NOT NULL,
  ballot TEXT NOT NULL,
  citizen_id INTEGER NOT NULL,
  choice_id INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  product TEXT NOT NULL,
  region_id TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  exp INTEGER NOT NULL DEFAULT 0,
  stock INTEGER NOT NULL DEFAULT 0,
  inputs_json TEXT NOT NULL DEFAULT '{}',
  vault_gold INTEGER NOT NULL DEFAULT 0,
  profit_pool INTEGER NOT NULL DEFAULT 0,
  ipo INTEGER NOT NULL DEFAULT 0,
  shares_total INTEGER NOT NULL DEFAULT 0,
  dividend_week TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  citizen_id INTEGER NOT NULL,
  wage_per_block INTEGER NOT NULL DEFAULT 2,
  last_shift_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE inventory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  citizen_id INTEGER NOT NULL,
  item TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE market_listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id INTEGER NOT NULL,
  item TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price_gold INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE bursa_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  citizen_id INTEGER NOT NULL,
  company_id INTEGER NOT NULL,
  side TEXT NOT NULL,
  price INTEGER NOT NULL,
  qty INTEGER NOT NULL,
  remaining INTEGER NOT NULL,
  escrow_gold INTEGER NOT NULL DEFAULT 0,
  escrow_shares INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE share_holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  citizen_id INTEGER NOT NULL,
  company_id INTEGER NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE knc_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  citizen_id INTEGER NOT NULL,
  side TEXT NOT NULL,
  price INTEGER NOT NULL,
  qty_milli INTEGER NOT NULL,
  remaining_milli INTEGER NOT NULL,
  escrow_gold INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE bounties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  placer_id INTEGER NOT NULL,
  target_id INTEGER NOT NULL,
  amount_milli INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE wars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  region_id TEXT NOT NULL,
  attacker_country_id INTEGER,
  attacker_name TEXT NOT NULL,
  defender_name TEXT NOT NULL,
  attacker_damage REAL NOT NULL DEFAULT 0,
  defender_damage REAL NOT NULL DEFAULT 0,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE war_stakes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  war_id INTEGER NOT NULL,
  party_id INTEGER NOT NULL,
  citizen_id INTEGER NOT NULL,
  side TEXT NOT NULL,
  amount_milli INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE admin_assignments (
  citizen_id INTEGER PRIMARY KEY,
  post_key TEXT NOT NULL,
  shifts_done INTEGER NOT NULL DEFAULT 0,
  last_shift_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE casino_tables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE casino_hands (
  citizen_id INTEGER PRIMARY KEY,
  game TEXT NOT NULL,
  bet INTEGER NOT NULL,
  state_json TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  citizen_id INTEGER,
  created_at INTEGER NOT NULL
);
