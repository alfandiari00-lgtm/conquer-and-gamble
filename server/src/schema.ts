// Drizzle schema for Parlementer 2D Multiplayer.
// All game state lives here, on the server. The client holds only a session
// token; every number below is written by a validated server action.

import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const accounts = sqliteTable("accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  passHash: text("pass_hash").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const sessions = sqliteTable("sessions", {
  token: text("token").primaryKey(),
  accountId: integer("account_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const citizens = sqliteTable("citizens", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accountId: integer("account_id").notNull().unique(),
  name: text("name").notNull(),
  xp: integer("xp").notNull().default(0),
  gold: integer("gold").notNull().default(85),
  kncMilli: integer("knc_milli").notNull().default(0),
  // Bars are stored as of barsUpdatedAt; regen is applied lazily server-side.
  energy: integer("energy").notNull().default(100),
  nerve: integer("nerve").notNull().default(25),
  happy: integer("happy").notNull().default(100),
  life: integer("life").notNull().default(100),
  barsUpdatedAt: integer("bars_updated_at").notNull().default(0),
  strength: integer("strength").notNull().default(10),
  defense: integer("defense").notNull().default(10),
  speed: integer("speed").notNull().default(10),
  dexterity: integer("dexterity").notNull().default(10),
  crimeXp: integer("crime_xp").notNull().default(0),
  regionId: text("region_id").notNull().default("jakarta"),
  countryId: integer("country_id"),
  partyId: integer("party_id"),
  jailedUntil: integer("jailed_until").notNull().default(0),
  // Run 30: cumulative failed-bust jail extension minutes this
  // sentence (budget 30), bust XP daily cap counters.
  jailExtUsed: integer("jail_ext_used").notNull().default(0),
  bustXpDay: text("bust_xp_day").notNull().default(""),
  bustXpToday: integer("bust_xp_today").notNull().default(0),
  hospitalUntil: integer("hospital_until").notNull().default(0),
  // Casino wallet + daily limits, keyed to the UTC day string.
  chips: integer("chips").notNull().default(0),
  // Lifetime gross chips the casino has paid out to this citizen (PvC
  // payouts + PvP settlement credits) — the Papan Peringkat "Kasino"
  // ranking value. Bumped only at real payout sites, never on refunds.
  casinoWon: integer("casino_won").notNull().default(0),
  casinoDay: text("casino_day").notNull().default(""),
  ticketsLeft: integer("tickets_left").notNull().default(75),
  lossToday: integer("loss_today").notNull().default(0),
  selfExclUntil: integer("self_excl_until").notNull().default(0),
  rigs: integer("rigs").notNull().default(0),
  // One-time test-level grant marker for the named test citizen
  // (grantTestLevel action): 0 = never used, 1 = already granted. The
  // column is the durable once-only guard — a second grant is rejected
  // server-side even across sessions.
  testGrantUsed: integer("test_grant_used").notNull().default(0),
  adminPost: text("admin_post"),
  // Run 20 hardening: ADMIN shift cooldown lives on the citizen (resign
  // cannot erase it), city-job day is a real column (no sentinel rows),
  // last arrival drives the post-flight ground time, regen_json holds
  // per-bar regen timestamps so fractional regen is never discarded.
  adminLastShiftAt: integer("admin_last_shift_at").notNull().default(0),
  // Run 27: ADMIN tenure/idle anchors live on the citizen so resign +
  // retake cannot reset the 48h idle / 14d tenure sweeps.
  adminTenureStartAt: integer("admin_tenure_start_at").notNull().default(0),
  adminLastResignAt: integer("admin_last_resign_at").notNull().default(0),
  // Run 28: daily attack-XP cap counter + mining cooldown stamp.
  attackXpDay: integer("attack_xp_day").notNull().default(-1),
  attackXpToday: integer("attack_xp_today").notNull().default(0),
  lastMineAt: integer("last_mine_at").notNull().default(0),
  cityJobDay: integer("city_job_day").notNull().default(-1),
  lastArrivalAt: integer("last_arrival_at").notNull().default(0),
  regenJson: text("regen_json").notNull().default(""),
  supplyDay: text("supply_day").notNull().default(""),
  // Run 21: last UTC game day a Libur Negara Happy grant was received
  // (once per citizen per day globally — hopping countries cannot refarm),
  // and the last citizenship change stamp (hop cooldown).
  holidayDay: integer("holiday_day").notNull().default(-1),
  citizenshipAt: integer("citizenship_at").notNull().default(0),
  lastActionAt: integer("last_action_at").notNull().default(0),
  arrivalRevealAt: integer("arrival_reveal_at").notNull().default(0),
  onlineAt: integer("online_at").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton row (id = 1): world clock, treasury, election cycle.
export const world = sqliteTable("world", {
  id: integer("id").primaryKey(),
  treasuryGold: integer("treasury_gold").notNull().default(100000),
  cycle: integer("cycle").notNull().default(1),
  ballot: text("ballot").notNull().default("parliament"), // parliament | president | closed
  ballotEndsAt: integer("ballot_ends_at").notNull().default(0),
  nextBallotAt: integer("next_ballot_at").notNull().default(0),
  // Run 24 server-only salt for weather/mission/bursa-event draws.
  weatherSalt: integer("weather_salt").notNull().default(0),
});

export const regions = sqliteTable("regions", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  deposit: text("deposit").notNull(),
  countryId: integer("country_id"),
  rebellionPoints: integer("rebellion_points").notNull().default(0),
  shieldUntil: integer("shield_until").notNull().default(0),
});

export const countries = sqliteTable("countries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  founderId: integer("founder_id").notNull(),
  presidentId: integer("president_id").notNull(),
  capitalRegionId: text("capital_region_id").notNull(),
  treasuryGold: integer("treasury_gold").notNull().default(0),
  color: text("color").notNull().default("#c9a227"),
  ministerEconomyId: integer("minister_economy_id"),
  ministerForeignId: integer("minister_foreign_id"),
  ministerInteriorId: integer("minister_interior_id"),
  ministerDefenseId: integer("minister_defense_id"),
  // Minister wiring (Run 20): economy policy, defence mobilisation,
  // interior holiday, declare-war cooldown stamp.
  policy: text("policy").notNull().default(""),
  policyUntil: integer("policy_until").notNull().default(0),
  mobilisationUntil: integer("mobilisation_until").notNull().default(0),
  holidayUntil: integer("holiday_until").notNull().default(0),
  lastWarAt: integer("last_war_at").notNull().default(0),
  // Run 23: fractional half-tax carry (0 or 1 half-gold units). Half of
  // every trade tax/auction fee belongs to this treasury; odd taxes
  // carry their half forward instead of rounding per transaction, so
  // splitting a sale cannot inflate or erase the country share.
  taxCarryHalf: integer("tax_carry_half").notNull().default(0),
  nameNorm: text("name_norm").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const parties = sqliteTable("parties", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  abbr: text("abbr").notNull(),
  leaderId: integer("leader_id").notNull(),
  countryId: integer("country_id"),
  respect: integer("respect").notNull().default(0),
  nameNorm: text("name_norm").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const parliamentSeats = sqliteTable("parliament_seats", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cycle: integer("cycle").notNull(),
  countryId: integer("country_id").notNull(),
  partyId: integer("party_id").notNull(),
  seats: integer("seats").notNull().default(0),
});

export const votes = sqliteTable("votes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cycle: integer("cycle").notNull(),
  ballot: text("ballot").notNull(),
  citizenId: integer("citizen_id").notNull(),
  choiceId: integer("choice_id").notNull(), // party id (parliament) or citizen id (president)
});

export const companies = sqliteTable("companies", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerId: integer("owner_id").notNull(),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["tambang", "pabrik", "ringan", "berat"] }).notNull(),
  product: text("product").notNull(),
  regionId: text("region_id").notNull(),
  level: integer("level").notNull().default(1),
  exp: integer("exp").notNull().default(0),
  stock: integer("stock").notNull().default(0),
  inputsJson: text("inputs_json").notNull().default("{}"),
  vaultGold: integer("vault_gold").notNull().default(0),
  profitPool: integer("profit_pool").notNull().default(0),
  ipo: integer("ipo").notNull().default(0), // 0/1
  sharesTotal: integer("shares_total").notNull().default(0),
  dividendWeek: text("dividend_week").notNull().default(""),
  // Fractional production / dividend-pool remainders carried between
  // calls so splitting shifts/sales cannot farm rounding.
  prodCarry: real("prod_carry").notNull().default(0),
  poolCarry: real("pool_carry").notNull().default(0), // Run 28: fractional sale carry only, always in [0,1)
  dividendCarry: integer("dividend_carry").notNull().default(0), // Run 28: integer dividend remainder, separate from poolCarry
  nameNorm: text("name_norm").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const employees = sqliteTable("employees", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull(),
  citizenId: integer("citizen_id").notNull(),
  wagePerBlock: integer("wage_per_block").notNull().default(2),
  lastShiftAt: integer("last_shift_at").notNull().default(0),
  hiredAt: integer("hired_at").notNull().default(0),
  wageChangedAt: integer("wage_changed_at").notNull().default(0),
  prevWage: integer("prev_wage").notNull().default(0),
  // Run 30: wage DECREASES take effect after 24h notice.
  pendingWage: integer("pending_wage").notNull().default(0),
  pendingWageAt: integer("pending_wage_at").notNull().default(0),
});

export const inventory = sqliteTable("inventory", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  item: text("item").notNull(),
  qty: integer("qty").notNull().default(0),
});

export const marketListings = sqliteTable("market_listings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sellerId: integer("seller_id").notNull(),
  item: text("item").notNull(),
  qty: integer("qty").notNull(),
  priceGold: integer("price_gold").notNull(), // per unit
  sellerCountryId: integer("seller_country_id"), // snapshot at listing (Run 24)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const bursaOrders = sqliteTable("bursa_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  companyId: integer("company_id").notNull(),
  side: text("side", { enum: ["bid", "ask"] }).notNull(),
  price: integer("price").notNull(), // gold per share
  qty: integer("qty").notNull(),
  remaining: integer("remaining").notNull(),
  escrowGold: integer("escrow_gold").notNull().default(0),
  escrowShares: integer("escrow_shares").notNull().default(0),
  sellerCountryId: integer("seller_country_id"), // ask snapshot at placement (Run 24)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const shareHoldings = sqliteTable("share_holdings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  companyId: integer("company_id").notNull(),
  qty: integer("qty").notNull().default(0),
  // UTC game day the current position was last increased by an
  // acquisition (buy fill / trade delivery / IPO). Dividend record-date
  // rule: only positions held >= 3 full days share the weekly pool, so
  // buying the float the day before payout cannot snipe it. Escrow
  // returns (cancelled ask / refunded trade) do not restamp.
  acquiredDay: integer("acquired_day").notNull().default(0),
});

export const kncOrders = sqliteTable("knc_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  side: text("side", { enum: ["bid", "ask"] }).notNull(),
  price: integer("price").notNull(), // gold per whole KNC
  qtyMilli: integer("qty_milli").notNull(),
  remainingMilli: integer("remaining_milli").notNull(),
  escrowGold: integer("escrow_gold").notNull().default(0),
  sellerCountryId: integer("seller_country_id"), // ask snapshot at placement (Run 24)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const bounties = sqliteTable("bounties", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  placerId: integer("placer_id").notNull(),
  targetId: integer("target_id").notNull(),
  amountMilli: integer("amount_milli").notNull(),
  active: integer("active").notNull().default(1),
  expiresAt: integer("expires_at").notNull().default(0), // ms epoch; 0 = legacy, no expiry
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const wars = sqliteTable("wars", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["war", "rebellion"] }).notNull(),
  regionId: text("region_id").notNull(),
  attackerCountryId: integer("attacker_country_id"),
  attackerName: text("attacker_name").notNull(),
  defenderName: text("defender_name").notNull(),
  attackerDamage: real("attacker_damage").notNull().default(0),
  defenderDamage: real("defender_damage").notNull().default(0),
  endsAt: integer("ends_at").notNull(),
  status: text("status").notNull().default("active"), // active | attacker | defender
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const warStakes = sqliteTable("war_stakes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  warId: integer("war_id").notNull(),
  partyId: integer("party_id").notNull(),
  citizenId: integer("citizen_id").notNull(),
  side: text("side", { enum: ["attacker", "defender"] }).notNull(),
  amountMilli: integer("amount_milli").notNull(),
});

export const adminAssignments = sqliteTable("admin_assignments", {
  citizenId: integer("citizen_id").primaryKey(),
  postKey: text("post_key").notNull(),
  shiftsDone: integer("shifts_done").notNull().default(0),
  lastShiftAt: integer("last_shift_at").notNull().default(0),
  takenAt: integer("taken_at").notNull().default(0),
});

export const casinoTables = sqliteTable("casino_tables", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  game: text("game", { enum: ["qiuqiu", "gaple"] }).notNull(),
  stateJson: text("state_json").notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One in-progress Player-vs-Com hand per citizen (blackjack, video poker…).
export const casinoHands = sqliteTable("casino_hands", {
  citizenId: integer("citizen_id").primaryKey(),
  game: text("game").notNull(),
  bet: integer("bet").notNull(),
  stateJson: text("state_json").notNull(),
  // Run 27: orphan-hand expiry anchor (0 = legacy, stamped on first read).
  createdAt: integer("created_at").notNull().default(0),
});

// Misi Harian (daily missions): one row per citizen. `day` is the UTC game
// day number (floor(now / 86400000)) the 3 drawn missions belong to; the draw
// itself is deterministic from (day, citizenId) — see server/src/missions.ts.
// missionsJson holds [{key, progress, claimed, rerollsUsed} × 3].
export const dailyMissions = sqliteTable("daily_missions", {
  citizenId: integer("citizen_id").primaryKey(),
  day: integer("day").notNull().default(0),
  missionsJson: text("missions_json").notNull().default("[]"),
  streak: integer("streak").notNull().default(0),
  lastClaimDay: integer("last_claim_day").notNull().default(0),
  allBonusDay: integer("all_bonus_day").notNull().default(0),
  streakBonusDay: integer("streak_bonus_day").notNull().default(0),
});

// Pencapaian (achievements): one row per citizen per unlocked achievement.
// The (citizen_id, achievement_id) primary key is the idempotency guard —
// a reward can only ever be credited on the first insert for that pair.
export const achievements = sqliteTable(
  "achievements",
  {
    citizenId: integer("citizen_id").notNull(),
    achievementId: text("achievement_id").notNull(),
    earnedAt: integer("earned_at").notNull().default(0), // ms epoch
  },
  (t) => [primaryKey({ columns: [t.citizenId, t.achievementId] })],
);

// Lifetime counters the achievement thresholds read (gym sessions, crimes,
// shares bought, casino rounds…). One JSON row per citizen, bumped only by
// real server actions — see server/src/achievements.ts.
export const achievementStats = sqliteTable("achievement_stats", {
  citizenId: integer("citizen_id").primaryKey(),
  statsJson: text("stats_json").notNull().default("{}"),
});

export const events = sqliteTable("events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  text: text("text").notNull(),
  // Structured payload (JSON) for facts other systems derive from the feed —
  // e.g. the last KNC trade price lives here as {price}, never parsed back
  // out of the human-readable text.
  metaJson: text("meta_json").notNull().default(""),
  citizenId: integer("citizen_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------------- Koran (in-game press) ----------------
// One newspaper per citizen (owner_citizen_id unique), name unique across
// the world. Articles carry a denormalised vote count; article_votes is the
// one-vote-per-citizen guard (composite PK). subscriptions is the
// newspaper+citizen composite — a citizen can never subscribe to their own
// paper (enforced in the subscribe action, owner check server-side).
// created_at here is a plain ms-epoch integer, written by the actions.
export const newspapers = sqliteTable("newspapers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerCitizenId: integer("owner_citizen_id").notNull(),
  name: text("name").notNull(),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

export const articles = sqliteTable("articles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  newspaperId: integer("newspaper_id").notNull(),
  authorCitizenId: integer("author_citizen_id").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  category: text("category").notNull(),
  votes: integer("votes").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

export const articleVotes = sqliteTable(
  "article_votes",
  {
    articleId: integer("article_id").notNull(),
    citizenId: integer("citizen_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.citizenId] })],
);

export const subscriptions = sqliteTable(
  "subscriptions",
  {
    newspaperId: integer("newspaper_id").notNull(),
    citizenId: integer("citizen_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.newspaperId, t.citizenId] })],
);

// ---------------- Balapan (racing, Torn Raceway model) ----------------
// One profile row per citizen (created lazily by the racing actions):
// license flag, driver skill in milli-points (skill × 1000, capped at
// 100.000), lifetime racing points (class E/D/C/B/A thresholds), the
// official-race cooldown deadline, the enlisted (active) car, and the
// finish/win counters the Balapan achievements read.
export const racingProfiles = sqliteTable("racing_profiles", {
  citizenId: integer("citizen_id").primaryKey(),
  license: integer("license").notNull().default(0), // 0/1
  skillMilli: integer("skill_milli").notNull().default(0),
  racingPoints: integer("racing_points").notNull().default(0),
  cooldownUntil: integer("cooldown_until").notNull().default(0), // ms epoch
  activeCarId: integer("active_car_id"),
  racesFinished: integer("races_finished").notNull().default(0),
  racesWon: integer("races_won").notNull().default(0),
});

// Owned cars. Upgrades are levels per slot (engine/turbo/ban, 0–3) and
// are permanently attached to the car (Torn rule — never removable).
export const racingCars = sqliteTable("racing_cars", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  modelKey: text("model_key").notNull(),
  engineLv: integer("engine_lv").notNull().default(0),
  turboLv: integer("turbo_lv").notNull().default(0),
  banLv: integer("ban_lv").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

// One race (official queue or player-made custom). Status flow:
// open → finished | cancelled. Resolution is lazy: settleRaces() runs
// inside settleAll on the first action/snapshot after starts_at passes.
export const races = sqliteTable("races", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["official", "custom"] }).notNull(),
  name: text("name").notNull(),
  trackId: text("track_id").notNull(),
  laps: integer("laps").notNull().default(3),
  entryFee: integer("entry_fee").notNull().default(0),
  maxRacers: integer("max_racers").notNull().default(6),
  classTier: text("class_tier").notNull().default(""), // official only: E/D/C/B/A
  status: text("status").notNull().default("open"), // open | finished | cancelled
  creatorId: integer("creator_id"),
  // Cuaca & Musim: the track daerah's weather LOCKED at race creation
  // (key + UTC game day). Settlement reads these, never re-draws — a race
  // created before this column existed has '' / -1 and derives its locked
  // weather from created_at instead (same pure function).
  weatherKey: text("weather_key").notNull().default(""),
  weatherDay: integer("weather_day").notNull().default(-1),
  startsAt: integer("starts_at").notNull(), // ms epoch
  resolvedAt: integer("resolved_at").notNull().default(0), // ms epoch
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

export const raceEntries = sqliteTable("race_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  raceId: integer("race_id").notNull(),
  citizenId: integer("citizen_id").notNull(),
  carId: integer("car_id").notNull(),
  finishPos: integer("finish_pos"), // null until the race resolves
  pointsEarned: integer("points_earned").notNull().default(0),
  goldEarned: integer("gold_earned").notNull().default(0),
  crashed: integer("crashed").notNull().default(0), // 0/1
  skillGainMilli: integer("skill_gain_milli").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

// ---------------- Properti (property & auctions, Torn Estate Agency model) ----------------
// One row per purchased property. The starting Gubuk is NOT a row: it is the
// virtual default home (value 0, no rent, never sellable/auctionable) that
// propertyView synthesises for every citizen. last_rent_day is the UTC game
// day number (floor(now / 86400000), the Misi Harian day) of the last rent
// claim — the once-per-day-per-property guard.
export const properties = sqliteTable("properties", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  tierKey: text("tier_key").notNull(),
  purchasePrice: integer("purchase_price").notNull(),
  lastRentDay: integer("last_rent_day").notNull().default(-1),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

// One auction per listing. Status flow: active → sold | expired |
// cancelled. Resolution is lazy: settlePropertyAuctions() runs inside
// settleAll on the first action/snapshot after ends_at passes. The
// winning bid's gold stays escrowed (already deducted at bid time) and
// is paid to the seller minus the 5% fee at resolution; outbid bidders
// are refunded in full at the moment they are outbid.
export const propertyAuctions = sqliteTable("property_auctions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  propertyId: integer("property_id").notNull(),
  sellerId: integer("seller_id").notNull(),
  startPrice: integer("start_price").notNull(),
  status: text("status").notNull().default("active"), // active | sold | expired | cancelled
  winnerId: integer("winner_id"),
  finalPrice: integer("final_price"),
  endsAt: integer("ends_at").notNull(), // ms epoch
  // Run 23: the deadline as listed, before anti-snipe extensions. The
  // anti-snipe cap is original_ends_at + 60 minutes (0 = legacy row
  // listed before this column; its current ends_at is the baseline).
  originalEndsAt: integer("original_ends_at").notNull().default(0),
  resolvedAt: integer("resolved_at").notNull().default(0), // ms epoch
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

export const propertyBids = sqliteTable("property_bids", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  auctionId: integer("auction_id").notNull(),
  citizenId: integer("citizen_id").notNull(),
  amount: integer("amount").notNull(), // gold, escrowed at bid time
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

// ---------------- Perdagangan (direct citizen-to-citizen trading) ----------------
// One row per direct trade offer between two named citizens (Torn Trade
// model). Each side's contents live in a JSON column:
// { gold, kncMilli, shares: [{companyId, qty}], items: [{item, qty}] }.
// The initiator's side is escrowed at creation; the counterparty's side is
// escrowed when they accept (status → accepted-locked). Status flow:
// pending → accepted-locked → completed, with cancelled / rejected /
// expired reachable before the final confirmation. Expiry is lazy:
// settleExpiredTrades() runs inside settleAll after expires_at
// (created_at + 6 hours) passes and refunds every escrowed side in full.
// Direct trades carry NO tax (unlike the 5% market tax and 1% Bursa tax).
export const tradeOffers = sqliteTable("trade_offers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  initiatorId: integer("initiator_id").notNull(),
  counterpartyId: integer("counterparty_id").notNull(),
  initiatorOfferJson: text("initiator_offer_json").notNull().default("{}"),
  counterpartyOfferJson: text("counterparty_offer_json").notNull().default("{}"),
  status: text("status").notNull().default("pending"), // pending | accepted-locked | completed | cancelled | rejected | expired
  createdAt: integer("created_at").notNull().default(0), // ms epoch
  expiresAt: integer("expires_at").notNull().default(0), // ms epoch, created_at + 6 jam
  acceptedAt: integer("accepted_at").notNull().default(0), // ms epoch
  completedAt: integer("completed_at").notNull().default(0), // ms epoch
});

// ---------------- Peristiwa Bursa & Blok Manfaat ----------------
// One row per UTC game day: the day's market event, drawn once
// deterministically (seeded by the day number, the Misi Harian pattern)
// and created lazily inside settleAll. The primary key on `day` is the
// guard — the 2.5 s poll can never re-draw or double-log an event.
export const bursaEvents = sqliteTable("bursa_events", {
  day: integer("day").primaryKey(), // UTC game day number (floor(now / 86400000))
  eventKey: text("event_key").notNull(),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

// Blok Manfaat hold clocks: one row per citizen+company while a non-owner
// citizen continuously holds >= 100 free (non-escrowed) shares of a listed
// company. since_day is the UTC game day the current 3-day cycle started;
// last_payout_day + cycles make the once-per-cycle payout idempotent under
// the 2.5 s poll. Dropping below 100 free shares deletes the row (reset).
export const benefitHolds = sqliteTable("benefit_holds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  companyId: integer("company_id").notNull(),
  sinceDay: integer("since_day").notNull(),
  lastPayoutDay: integer("last_payout_day").notNull().default(-1),
  cycles: integer("cycles").notNull().default(0),
  // Blocks held when the current cycle started: a last-minute top-up
  // does not inflate this cycle's payout.
  blocksAtStart: integer("blocks_at_start").notNull().default(0),
  dueGold: integer("due_gold").notNull().default(0),
  dueBlocks: integer("due_blocks").notNull().default(0),
});

// ---------------- Cuaca & Musim (weather & seasons) ----------------
// One row per UTC game day, created lazily inside settleAll — the primary
// key on `day` is the guard that the daily Kronik weather line is logged
// exactly once, never per 2.5 s poll (the bursa_events pattern). The
// weather itself is a pure function of (day, regionId) in
// server/src/weather.ts; this row only records that the day was announced.
export const weatherDays = sqliteTable("weather_days", {
  day: integer("day").primaryKey(), // UTC game day number (floor(now / 86400000))
  seasonKey: text("season_key").notNull(),
  badaiCount: integer("badai_count").notNull().default(0),
  hujanCount: integer("hujan_count").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0), // ms epoch
});

// ---------------- Jalur Pendidikan (education tracks) ----------------
// One active enrollment per citizen — the citizen_id primary key IS the
// one-course-at-a-time rule (the casino_hands / admin_assignments
// pattern). Gold + Energy are deducted at enrollment; completion is
// lazy-settled (settleEducation in server/src/education.ts) on the first
// getWorld/studyCourse after ends_at passes, and deleting this row is
// the exactly-once guard for the course grant, XP, mission and
// achievement credit. Completed courses live on as `course_<key>`
// inventory sentinels, exactly as the old instant courses did.
export const educationEnrollments = sqliteTable("education_enrollments", {
  citizenId: integer("citizen_id").primaryKey(),
  courseKey: text("course_key").notNull(),
  startedAt: integer("started_at").notNull().default(0), // ms epoch
  endsAt: integer("ends_at").notNull().default(0), // ms epoch
  paidGold: integer("paid_gold").notNull().default(0),
  paidEnergy: integer("paid_energy").notNull().default(0),
});

// ---------------- Perang Partai (party/guild war, Torn faction warfare) ----
// One row per declared party war. Status flow: active → attacker |
// defender | draw. Settlement is lazy (settlePartyWars inside settleAll,
// plus immediately at a scoring hit that opens a 25-point lead) and
// status-guarded so respect/pot can only ever be paid once. The fee pot is
// the declaring leader's personal 50 gold (there is no party treasury).
// respect_attacker/respect_defender record what settlement awarded each
// side; pot_per_member/pot_remainder record the equal split of the pot
// among the winning snapshot roster (remainder burned, disclosed in-panel).
export const partyWars = sqliteTable("party_wars", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  attackerPartyId: integer("attacker_party_id").notNull(),
  defenderPartyId: integer("defender_party_id").notNull(),
  declaringLeaderId: integer("declaring_leader_id").notNull(),
  status: text("status").notNull().default("active"), // active | attacker | defender | draw
  attackerScore: integer("attacker_score").notNull().default(0),
  defenderScore: integer("defender_score").notNull().default(0),
  attackerChain: integer("attacker_chain").notNull().default(0),
  defenderChain: integer("defender_chain").notNull().default(0),
  attackerBestChain: integer("attacker_best_chain").notNull().default(0),
  defenderBestChain: integer("defender_best_chain").notNull().default(0),
  attackerLastScoreAt: integer("attacker_last_score_at").notNull().default(0), // ms epoch
  defenderLastScoreAt: integer("defender_last_score_at").notNull().default(0), // ms epoch
  feePot: integer("fee_pot").notNull().default(0),
  respectAttacker: integer("respect_attacker").notNull().default(0),
  respectDefender: integer("respect_defender").notNull().default(0),
  potPerMember: integer("pot_per_member").notNull().default(0),
  potRemainder: integer("pot_remainder").notNull().default(0),
  startedAt: integer("started_at").notNull().default(0), // ms epoch
  endsAt: integer("ends_at").notNull(), // ms epoch
  settledAt: integer("settled_at").notNull().default(0), // ms epoch
});

// Snapshot roster locked at declaration: only these citizens can score or
// be scored on (and only while still in their party). hits/last_score_at
// feed the retaliation bonus and the roster display.
export const partyWarMembers = sqliteTable(
  "party_war_members",
  {
    warId: integer("war_id").notNull(),
    partyId: integer("party_id").notNull(),
    citizenId: integer("citizen_id").notNull(),
    hits: integer("hits").notNull().default(0),
    lastScoreAt: integer("last_score_at").notNull().default(0), // ms epoch
  },
  (t) => [primaryKey({ columns: [t.warId, t.citizenId] })],
);

// ---------------- Perjalanan Dalam Transit (in-transit travel) -----------
// One active flight per citizen — the citizen_id primary key IS the
// one-journey-at-a-time rule (the education_enrollments pattern).
// citizens.region_id stays at the ORIGIN until arrival; the fare is paid
// at departure and the destination weather is locked at departure.
// Arrival is lazy-settled (settleTravel in server/src/travel.ts) on the
// first getWorld / location-dependent action after ends_at passes, and
// deleting this row is the exactly-once guard for the region move, the
// visit record, the Terbang Sekali mission credit and the travel
// achievement counters. No Kronik event is written for a flight.
export const travelJourneys = sqliteTable("travel_journeys", {
  citizenId: integer("citizen_id").primaryKey(),
  fromRegion: text("from_region").notNull(),
  toRegion: text("to_region").notNull(),
  startedAt: integer("started_at").notNull().default(0), // ms epoch
  endsAt: integer("ends_at").notNull(), // ms epoch
  durationMinutes: integer("duration_minutes").notNull(),
  distanceKm: integer("distance_km").notNull(),
  fareType: text("fare_type", { enum: ["tiket", "gold"] }).notNull(),
  fareAmount: integer("fare_amount").notNull(), // 1 (Tiket) or the gold fare
  weather: text("weather").notNull(), // destination weather key, locked at departure
  flagDelayMs: integer("flag_delay_ms").notNull().default(60000),
});

// Daerah a citizen has stood in (Lintas Nusantara metric): the origin of
// the first journey is recorded at departure, the destination at arrival.
// The composite PK makes recording idempotent.
export const regionVisits = sqliteTable(
  "region_visits",
  {
    citizenId: integer("citizen_id").notNull(),
    regionId: text("region_id").notNull(),
    firstAt: integer("first_at").notNull().default(0), // ms epoch
  },
  (t) => [primaryKey({ columns: [t.citizenId, t.regionId] })],
);

// ---------------- Run 20 hardening tables ----------------
// Unique rebellion supporters: one point per citizen per daerah, with a
// timestamp so stale support decays. The regions.rebellion_points meter
// is kept in sync as the count of unexpired supporters.
export const rebellionSupports = sqliteTable(
  "rebellion_supports",
  {
    regionId: text("region_id").notNull(),
    citizenId: integer("citizen_id").notNull(),
    createdAt: integer("created_at").notNull().default(0), // ms epoch
    uid: text("uid").notNull().default(""), // Run 28: unique refund-ledger identity
  },
  (t) => [primaryKey({ columns: [t.regionId, t.citizenId] })],
);

// One side per citizen per war: the first strike locks the side until
// settlement (no mercenary two-sided XP farming).
export const warSideLocks = sqliteTable(
  "war_side_locks",
  {
    warId: integer("war_id").notNull(),
    citizenId: integer("citizen_id").notNull(),
    side: text("side", { enum: ["attacker", "defender"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.warId, t.citizenId] })],
);

// Blok Manfaat daily-cap ledger (Run 21): blocks actually paid per
// citizen per UTC game day. The cap is 4 blocks per rolling 3-day
// window, enforced against this persistent table — the old in-memory
// per-settle Map let the next 2.5 s poll pay the next company again.
export const benefitPaid = sqliteTable("benefit_paid", {
  // Run36: one row PER PAYMENT (was PK citizen+day, which refreshed
  // paid_at for the whole day's merged blocks on every later payment
  // and froze the rolling-72h release). Each payment now ages out of
  // the 80-gold/72h cap on its own paid_at (exclusive boundary:
  // paid_at > now - 72h counts; legacy paid_at=0 rows keep the old
  // 3-calendar-day bucket fallback).
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  day: integer("day").notNull(),
  blocks: integer("blocks").notNull().default(0),
  paidAt: integer("paid_at").notNull().default(0),
});

// Run 22 idempotency receipts: one row per (citizen, client request id).
// The row is inserted as 'processing' BEFORE the handler runs and updated
// with the JSON result after; a retry with the same request id replays the
// stored result (or is told it is still processing) and never re-executes
// the money path. The composite PK is the exactly-once guard.
export const requestReceipts = sqliteTable(
  "request_receipts",
  {
    citizenId: integer("citizen_id").notNull(),
    requestId: text("request_id").notNull(),
    action: text("action").notNull(),
    // Run 23: SHA-256 of the canonical args (minus token/requestId).
    // A request id replayed with a different action or different args
    // is rejected as a mismatch, never replayed as a false success.
    argsHash: text("args_hash").notNull().default(""),
    status: text("status").notNull().default("processing"), // processing | done
    resultJson: text("result_json").notNull().default(""),
    createdAt: integer("created_at").notNull().default(0), // ms epoch
  },
  (t) => [primaryKey({ columns: [t.citizenId, t.requestId] })],
);

// Run 23 casino anti-dumping ledger: net casinoWon credited and PvP wins
// counted per (winner, opponent, UTC game day). Caps: 100 net chip and
// 3 wins per pair per day — fold-dumping between two accounts stops
// feeding the Kasino leaderboard/achievements after that, while the
// chips themselves still settle normally.
export const casinoPairDaily = sqliteTable(
  "casino_pair_daily",
  {
    citizenId: integer("citizen_id").notNull(),
    opponentId: integer("opponent_id").notNull(),
    day: integer("day").notNull(),
    netCredited: integer("net_credited").notNull().default(0),
    wins: integer("wins").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.citizenId, t.opponentId, t.day] })],
);

// Run 24: one rent claim per citizen+tier+UTC day (rebuy cannot re-claim).
export const rentClaims = sqliteTable("rent_claims", {
  citizenId: integer("citizen_id").notNull(),
  tierKey: text("tier_key").notNull(),
  day: integer("day").notNull(),
  // Run 28: the property this claim paid rent for; unique per
  // (property_id, day) so seller+winner cannot both collect same day.
  propertyId: integer("property_id").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.citizenId, t.tierKey, t.day] })]);

// Run 24 press anti-farm ledgers: first paid subscription per pair, and
// bounty collections per placer/collector/day.
export const subscriptionPayments = sqliteTable("subscription_payments", {
  newspaperId: integer("newspaper_id").notNull(),
  citizenId: integer("citizen_id").notNull(),
  paidAt: integer("paid_at").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.newspaperId, t.citizenId] })]);

export const bountyCollections = sqliteTable("bounty_collections", {
  placerId: integer("placer_id").notNull(),
  collectorId: integer("collector_id").notNull(),
  targetId: integer("target_id").notNull().default(0),
  day: integer("day").notNull(),
  amountMilli: integer("amount_milli").notNull().default(0),
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.placerId, t.collectorId, t.targetId, t.day] })]);

// Run 25 dividend lots: ownership lots with their own acquired_day so
// buying 1 share never restamps an eligible position, and escrow
// (ask/trade) keeps the lot until actual delivery.
export const shareLots = sqliteTable("share_lots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  citizenId: integer("citizen_id").notNull(),
  companyId: integer("company_id").notNull(),
  qty: integer("qty").notNull().default(0),
  acquiredDay: integer("acquired_day").notNull().default(0),
});

// Run 25 election candidate snapshot at ballot open.
export const electionCandidates = sqliteTable("election_candidates", {
  cycle: integer("cycle").notNull(),
  ballot: text("ballot").notNull(),
  countryId: integer("country_id").notNull(),
  choiceId: integer("choice_id").notNull(),
}, (t) => [primaryKey({ columns: [t.cycle, t.ballot, t.countryId, t.choiceId] })]);

// Run 25 staff wage daily cap + rehire cooldown ledger.
export const staffLedger = sqliteTable("staff_ledger", {
  citizenId: integer("citizen_id").notNull(),
  companyId: integer("company_id").notNull(),
  day: integer("day").notNull(),
  wagePaid: integer("wage_paid").notNull().default(0),
  leftAt: integer("left_at").notNull().default(0),
  // Run 43: wage + pending decrease at fire/quit, restored on rehire
  // within 24h so fire+rehire cannot bypass the decrease notice.
  lastWage: integer("last_wage").notNull().default(0),
  pendingWage: integer("pending_wage").notNull().default(0),
  pendingWageAt: integer("pending_wage_at").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.citizenId, t.companyId, t.day] })]);

// Run 25 respect daily cap ledger (per party + staking leader).
export const respectDaily = sqliteTable("respect_daily", {
  partyId: integer("party_id").notNull(),
  citizenId: integer("citizen_id").notNull(),
  day: integer("day").notNull(),
  amount: integer("amount").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.partyId, t.citizenId, t.day] })]);

// Run 27 persistent payout ledger: one row per (settlement, recipient),
// written BEFORE the credit. The credit itself is conditional on
// paid_at = 0 and batched atomically with the paid_at stamp, so a crash
// at any point can be resumed by settleAll without double-pay or a
// stranded escrow. Keys are namespaced: div:/benefit:/war:/partywar:/
// expiry:/auction:/mission: etc.
export const payoutLedger = sqliteTable("payout_ledger", {
  ledgerKey: text("ledger_key").primaryKey(),
  citizenId: integer("citizen_id").notNull(),
  amount: integer("amount").notNull(),
  currency: text("currency").notNull(), // gold | kncMilli | chips
  paidAt: integer("paid_at").notNull().default(0),
  // Run 29: 1 only once the funding debit/CAS has committed.
  // resumePayouts pays committed rows only; a pre-CAS intent left by
  // a crash/throw is never payable (mint-on-crash, reports 03-06/10).
  committed: integer("committed").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0),
});

// Run 27 sandbox-only fault injection points (armed only through the
// probe-gated probeFaultAt action; never armed in live).
export const faultPoints = sqliteTable("fault_points", {
  point: text("point").primaryKey(),
  armed: integer("armed").notNull().default(0),
});
