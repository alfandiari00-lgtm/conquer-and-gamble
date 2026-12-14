// Shared client types (mirrors the getWorld snapshot) and tiny UI helpers.

// Build identifier — kept in step with BUILD_ID in server/src/actions.ts;
// the snapshot's own buildId (world.buildId) wins wherever it is shown.
export const BUILD_ID = "2026-12-14-review76-r1";

export interface Me {
  id: number;
  name: string;
  level: number;
  xp: number;
  xpNext: number;
  gold: number;
  knc: number;
  energy: number;
  energyCap: number;
  nerve: number;
  nerveCap: number;
  happy: number;
  happyCap: number;
  life: number;
  lifeCap: number;
  strength: number;
  defense: number;
  speed: number;
  dexterity: number;
  crimeXp: number;
  regionId: string;
  countryId: number | null;
  partyId: number | null;
  jailedUntil: number;
  hospitalUntil: number;
  chips: number;
  ticketsLeft: number;
  lossToday: number;
  selfExcluded: boolean;
  rigs: number;
  adminPost: string | null;
  online: boolean;
  supplyClaimedToday: boolean; wagePaidToday?: number; wageCapToday?: number;
  cityJobDoneToday: boolean;
  adminShiftReadyAt: number;
  nextDailyResetAt: number;
  groundReadyAt: number;
  // Perjalanan Dalam Transit: my active flight, or null grounded.
  travel: TravelState | null;
  traderPassUntil: number;
  taxCarryMilli: number;
}

// Perjalanan Dalam Transit — mirrors server/src/travel.ts journeyView.
export interface TravelState {
  fromRegionId: string;
  fromName: string;
  toRegionId: string;
  toName: string;
  startedAt: number;
  endsAt: number;
  durationMinutes: number;
  distanceKm: number;
  fareType: "tiket" | "gold";
  fareAmount: number;
  weather: { key: string; label: string };
}

// Server flight estimate from where I stand (travelEstimate in
// server/src/travel.ts) — the client never recomputes the formula.
export interface TravelEstimate {
  distanceKm: number;
  baseMinutes: number;
  durationMinutes: number;
  weatherKey: string;
  weatherPct: number;
}

// Cuaca & Musim — mirrors server/src/weather.ts. The client only
// displays these; every modifier is recomputed server-side in the action.
export interface WeatherEffect {
  key: string; // cerah | berawan | hujan | badai
  label: string;
  productionPct: number;
  warPct: number;
  travelGold: number;
  crashAddPp: number;
}

export interface RegionWeather {
  key: string;
  label: string;
  travelGold: number;
  tomorrowLabel: string;
  productionPct: number;
  warPct: number;
}

export interface WeatherState {
  day: number;
  seasonKey: string;
  seasonLabel: string;
  cycleDay: number;
  phaseDay: number;
  phaseDays: number;
  cycleDays: number;
  daysToNextSeason: number;
  nextSeasonLabel: string;
  expiresAt: number;
  msLeft: number;
  myRegionId: string;
  myRegionName: string;
  today: WeatherEffect;
  tomorrow: WeatherEffect;
  table: (WeatherEffect & { probabilityPct: number })[];
}

export interface RegionState {
  id: string;
  name: string;
  deposit: string;
  countryId: number | null;
  countryName: string | null;
  countryColor: string | null;
  rebellionPoints: number;
  shieldUntil: number;
  citizensHere: number;
  weather: RegionWeather;
  travelEstimate: TravelEstimate | null;
}

export interface Country {
  id: number;
  name: string;
  color: string;
  founderId: number;
  founderName: string | null;
  presidentId: number;
  presidentName: string | null;
  capitalRegionId: string;
  treasuryGold: number;
  regions: string[];
  citizens: number;
  ministers: Record<string, string | null>;
  ministerIds: Record<string, number | null>;
  policy: string;
  policyUntil: number;
  mobilisationUntil: number;
  holidayUntil: number;
}

export interface Party {
  id: number;
  name: string;
  abbr: string;
  leaderId: number;
  leaderName: string | null;
  countryId: number | null;
  respect: number;
  members: number;
}

export interface Player {
  id: number;
  name: string;
  level: number;
  // Saldo gold bersifat pribadi: server hanya mengirim gold milik warga
  // yang sedang melihat; warga lain null dan tidak dirender.
  gold: number | null;
  regionId: string;
  regionName: string;
  countryId: number | null;
  partyId: number | null;
  partyName: string | null;
  online: boolean;
  traveling: boolean;
  // Own destination only; other citizens never see where you fly.
  travelingTo: string | null;
  jailed: boolean;
  hospital: boolean;
  jailedUntil?: number;
  hospitalUntil?: number;
  totalStats: number;
}

export interface CompanyBenefit {
  ownerExcluded: boolean;
  freeShares: number;
  blocks: number;
  daysHeld: number;
  daysTotal: number;
  nextPayoutGold: number;
  payoutAt: number | null;
  dueGold: number;
}

export interface Company {
  id: number;
  name: string;
  kind: string;
  product: string;
  productName: string;
  regionId: string;
  regionName: string;
  weather: { label: string; productionPct: number };
  level: number;
  exp: number;
  stock: number | null;
  vaultGold: number | null;
  profitPool: number | null;
  dividendPerShare: number | null;
  ipo: boolean;
  sharesTotal: number;
  lastPrice: number | null;
  lastPriceQty: number | null;
  lastPriceAt: number | null;
  priceHistory: number[];
  benefit: CompanyBenefit | null;
  ownerId: number;
  ownerName: string | null;
  employees: number;
  employeeRoster: { citizenId: number; name: string | null; wagePerBlock: number; prevWage?: number; wageChangedAt?: number; pendingWage: number; pendingWageAt: number }[];
  dividendPoolTotal: number | null;
  benefitReserve: number | null;
  prodCarry: number | null;
  myEligibleShares: number | null;
  mySharesTotal: number;
  myDividendEstimate: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  bidDepth: number;
  askDepth: number;
  inputs: Record<string, number>;
  recipeInputs: Record<string, number>;
  unitsPerBlock: number;
  floorPrice: number;
  poolSharePct: number;
  poolCarry: number | null;
  upgradeNext: { level: number; goldCost: number; besiBurn: number; expNeeded: number };
}

export interface BursaEventState {
  day: number;
  key: string;
  title: string;
  flavour: string;
  target: string;
  targetLabel: string;
  effect: string;
  effectText: string;
  taxPct: number | null;
  poolPct: number | null;
  expiresAt: number;
  msLeft: number;
  index: number | null;
  indexCount: number;
  listedCount: number;
  myBenefit: { totalBlocks: number; soonestPayoutAt: number | null; soonestGold: number };
}

export interface Listing {
  id: number;
  sellerId: number;
  sellerName: string | null;
  item: string;
  itemName: string;
  qty: number;
  priceGold: number;
  expiresAt: number;
  mine: boolean;
}

export interface BursaOrder {
  id: number;
  citizenId?: number;
  companyId: number;
  side: string;
  price: number;
  remaining: number;
  citizenName: string | null;
  mine: boolean;
}

export interface Holding {
  citizenId: number;
  citizenName: string | null;
  companyId: number;
  qty: number;
  mine: boolean;
}

export interface KncOrder {
  id: number;
  citizenId?: number;
  side: string;
  price: number;
  remainingKnc: number;
  citizenName: string | null;
  mine: boolean;
}

export interface Bounty {
  id: number;
  targetId: number;
  targetName: string | null;
  amountKnc: number;
  mine: boolean;
  expiresAt: number;
}

export interface War {
  id: number;
  kind: string;
  regionId: string;
  regionName: string;
  weather: { label: string; warPct: number };
  attackerName: string;
  defenderName: string;
  attackerCountryId: number | null;
  attackerDamage: number;
  defenderDamage: number;
  endsAt: number;
  status: string;
  stakeAttackerKnc: number;
  stakeDefenderKnc: number;
  myStakeKnc: number;
}

export interface TableSeat {
  citizenId: number;
  name: string;
  chips: number;
  folded: boolean;
  contribution: number;
  tileCount: number;
  isDealer: boolean;
  isTurn: boolean;
}
export interface GapleView {
  myHand: [number, number][];
  boardLeft: number;
  boardRight: number;
  playedCount: number;
  played: { citizenId: number; tile: [number, number] }[];
  turnCitizenId: number | null;
  turnEndsAt: number;
  handCounts: Record<string, number>;
  deadCounts: Record<string, number>;
  myDead: [number, number][];
  teamPoints: [number, number];
  deal: number;
  lastDealResult: string | null;
  leadNote: string | null;
  leadTile: [number, number] | null;
  leadDouble: boolean;
  stuck: boolean;
  lastPlayerId: number | null;
}
export interface QqBetView {
  total: number;
  round: number;
  folded: boolean;
  acted: boolean;
  allin: boolean;
}
export interface QqView {
  stage: "bet1" | "bet2" | null;
  currentBet: number;
  myTiles: [number, number][];
  myBet: QqBetView | null;
  turnCitizenId: number | null;
  turnEndsAt: number;
  dealerCitizenId: number | null;
  myPairing: number | null;
  myPairingOptions: { idx: number; pairs: [number, number][][]; hi: number; lo: number }[];
  myEval: string | null;
  hasTicket: boolean;
  showdown: { hands: Record<string, [number, number][]>; evals: Record<string, string> } | null;
}
export interface CasinoTable {
  id: number;
  game: string;
  phase: string;
  createdAt: number;
  lobbyExpiresAt: number;
  code: string;
  tier: string;
  tierLabel: string;
  variant: string;
  clockSec: number;
  stakePerPip: number;
  ticketPrice: number;
  jackpot: number;
  seats: TableSeat[];
  pot: number;
  ante: number;
  lastResult: string | null;
  seated: boolean;
  isHost: boolean;
  history: string[];
  emotes: { citizenId: number; name: string; emote: string; at: number }[];
  qq: QqView | null;
  gaple: GapleView | null;
  gapleMeta: { teamPoints: [number, number]; deal: number; lastDealResult: string | null } | null;
  hands: null;
}

export interface AdminPost {
  key: string;
  title: string;
  pay: number;
  slots: number;
  taken: number;
  holders: (string | null)[];
  mine: boolean;
}

export interface MissionSlotView {
  slot: number;
  key: string;
  name: string;
  desc: string;
  target: number;
  progress: number;
  claimed: boolean;
  rerollsUsed: number;
  rerollCost: number | null;
  rewardText: string;
}

export interface MissionsState {
  day: number;
  streak: number;
  completed: number;
  claimed: number;
  nextStreakBonusAt: number;
  list: MissionSlotView[];
}

export interface AchievementView {
  id: string;
  name: string;
  desc: string;
  category: string;
  target: number;
  progress: number;
  earned: boolean;
  earnedAt: number;
  reward: { gold: number; energy: number; nerve: number; chips: number };
  rewardText: string;
  rarityPct: number;
  rarityTier: string;
  hidden: boolean;
}

export interface AchievementsState {
  hash?: string;
  unchanged?: boolean;
  total: number;
  earnedCount: number;
  categories: string[];
  list: AchievementView[];
}

export interface LeaderboardEntry {
  rank: number;
  id: number;
  name: string;
  value: number;
  detail: string;
}

export interface LeaderboardMine {
  rank: number;
  name: string;
  value: number;
  detail: string;
}

export interface LeaderboardCategory {
  top: LeaderboardEntry[];
  mine: LeaderboardMine | null;
}

export interface Leaderboard {
  wealth: LeaderboardCategory & { kncPriced: boolean; unpricedShares: boolean };
  level: LeaderboardCategory;
  military: LeaderboardCategory;
  casino: LeaderboardCategory;
  achievements: LeaderboardCategory & { total: number };
  racing: LeaderboardCategory;
  countries: LeaderboardCategory;
  parties: LeaderboardCategory;
}

export interface RacingCarView {
  id: number;
  modelKey: string;
  name: string;
  price: number;
  stats: { speed: number; accel: number; handling: number };
  engineLv: number;
  turboLv: number;
  banLv: number;
  active: boolean;
}

export interface LockedRaceWeather {
  key: string;
  label: string;
  crashAddPp: number;
  regionId: string;
  regionName: string;
  day: number;
}

export interface RacingOpenRace {
  id: number;
  kind: string;
  name: string;
  trackId: string;
  trackName: string;
  laps: number;
  entryFee: number;
  maxRacers: number;
  classTier: string;
  startsAt: number;
  creatorName: string | null;
  weather: LockedRaceWeather;
  entrants: { citizenId: number; name: string | null; mine: boolean }[];
  joined: boolean;
}

export interface RacingResult {
  raceId: number;
  kind: string;
  raceName: string;
  trackName: string;
  position: number;
  entrants: number;
  points: number;
  gold: number;
  crashed: boolean;
  skillGain: number;
  resolvedAt: number;
  weather: LockedRaceWeather;
}

export interface RacingState {
  hasLicense: boolean;
  licenseCost: number;
  licenseMinLevel: number;
  skill: number;
  skillCap: number;
  racingPoints: number;
  raceClass: string;
  nextClassAt: number | null;
  cooldownUntil: number;
  racesFinished: number;
  racesWon: number;
  activeCarId: number | null;
  catalog: { key: string; name: string; price: number; speed: number; accel: number; handling: number }[];
  tracks: { id: string; name: string; km: number; regionId: string; regionName: string; weather: LockedRaceWeather }[];
  upgradeSlots: { key: string; name: string; stat: string; costs: number[] }[];
  customFees: number[];
  customWaits: number[];
  officialMaxRacers: number;
  officialMinRacers: number;
  cars: RacingCarView[];
  openRaces: RacingOpenRace[];
  officialQueue: RacingOpenRace | null;
  myActiveRaceId: number | null;
  results: RacingResult[];
  serverNow: number;
}

export interface KoranArticle {
  id: number;
  newspaperId: number;
  newspaperName: string;
  authorId: number;
  authorName: string | null;
  title: string;
  body: string;
  category: string;
  votes: number;
  createdAt: number; // ms epoch
  votedByMe: boolean;
  mine: boolean;
}

export interface KoranPaper {
  id: number;
  name: string;
  ownerId: number;
  ownerName: string | null;
  subscribers: number;
  mine: boolean;
  subscribed: boolean;
  paidBefore: boolean;
}

export interface KoranState {
  categories: string[];
  featured: KoranArticle | null;
  latest: KoranArticle[];
  popular: KoranArticle[];
  archive: KoranArticle[];
  papers: KoranPaper[];
  myPaper: KoranPaper | null;
  mySubscriptions: number[];
  publishedToday: boolean;
  cost: number;
  minLevel: number;
}

export interface PropertyTierView {
  key: string;
  name: string;
  price: number;
  rent: number;
  upkeep: number;
  net: number;
  agentValue: number;
  owned: boolean;
}

export interface MyPropertyView {
  id: number; // 0 = the virtual Gubuk row
  tierKey: string;
  name: string;
  purchasePrice: number;
  rent: number;
  upkeep: number;
  net: number;
  agentValue: number;
  rentClaimedToday: boolean;
  minStart: number;
  maxStart: number;
  inAuction: boolean;
  auctionId: number | null;
  isGubuk: boolean;
}

export interface PropertyAuctionView {
  id: number;
  propertyId: number;
  tierKey: string;
  propertyName: string;
  purchasePrice: number;
  sellerId: number;
  sellerName: string | null;
  mine: boolean;
  startPrice: number;
  highestBid: number | null;
  highestBidderName: string | null;
  bidCount: number;
  minBid: number;
  myTopBid: boolean;
  rentClaimedToday: boolean;
  winnerBasis: number | null;
  netRent: number | null;
  agentValue: number | null;
  endsAt: number;
  createdAt: number;
}

export interface PropertyResultView {
  id: number;
  propertyName: string;
  sellerName: string | null;
  status: string; // sold | expired | cancelled
  winnerName: string | null;
  finalPrice: number | null;
  resolvedAt: number;
  mine: boolean;
}

export interface PropertyState {
  catalog: PropertyTierView[];
  maxPurchased: number;
  purchasedCount: number;
  agentSellRatePct: number;
  auctionFeePct: number;
  auctionDurationsMin: number[];
  auctionMinStart: number;
  auctionMaxStartMult: number;
  mine: MyPropertyView[];
  auctions: PropertyAuctionView[];
  results: PropertyResultView[];
  serverNow: number;
}

export interface TradeSideView {
  gold: number;
  knc: number;
  shares: { companyId: number; companyName: string; qty: number }[];
  items: { item: string; itemName: string; qty: number }[];
  empty: boolean;
}

export interface TradeOfferView {
  id: number;
  initiatorId: number;
  initiatorName: string | null;
  counterpartyId: number;
  counterpartyName: string | null;
  role: "initiator" | "counterparty";
  initiatorOffer: TradeSideView;
  counterpartyOffer: TradeSideView;
  status: string; // pending | accepted-locked | completed | cancelled | rejected | expired
  locked: boolean;
  createdAt: number;
  expiresAt: number;
  expiresText: string;
  acceptedAt: number;
  completedAt: number;
  nextActor: "initiator" | "counterparty" | null;
}

export interface TradingState {
  maxActive: number;
  ttlHours: number;
  pendingOutgoing: number;
  pendingIncoming: number;
  tradesCompleted: number;
  incoming: TradeOfferView[];
  outgoing: TradeOfferView[];
  serverNow: number;
}

// Jalur Pendidikan — mirrors server/src/education.ts educationView.
// The catalog is served by the server; the client holds no course list.
export interface EducationGraduation {
  eventId: number;
  courseKey: string | null;
  courseName: string;
  trackName: string | null;
  tierLabel: string | null;
  xp: number | null;
  at: number; // ms epoch, from the server education event
  text: string;
}

export interface EducationCourse {
  key: string;
  name: string;
  tier: string; // intro | mid | finale
  tierLabel: string; // Pengantar | Menengah | Sarjana
  gold: number;
  energy: number;
  durationMinutes: number;
  xp: number;
  perk: string;
  state: string; // lulus | belajar | terkunci | tersedia
  prerequisiteName: string | null;
  endsAt: number | null;
  graduatedAt: number | null; // ms epoch from the server graduation event, when known
}

export interface EducationTrack {
  key: string;
  name: string;
  totalPerk: string;
  completed: number; // of 3
  courses: EducationCourse[];
}

export interface EducationState {
  hash?: string;
  unchanged?: boolean;
  graduations: EducationGraduation[];
  latestGraduation: EducationGraduation | null;
  tracks: EducationTrack[];
  active: {
    courseKey: string;
    courseName: string;
    trackName: string;
    tierLabel: string;
    startedAt: number;
    endsAt: number;
  } | null;
  completedCount: number;
  totalCourses: number;
  bonuses: {
    gymPct: number;
    crimePp: number;
    bustChancePp: number;
    bustNerveDiscount: number;
    businessPct: number;
    warPct: number;
  };
}

// Perang Partai — mirrors server/src/party-war.ts partyWarsView. Rules and
// eligibility reasons are computed server-side; the client only renders.
export interface PartyWarRosterMember {
  citizenId: number;
  name: string;
  hits: number;
  stillInParty: boolean;
}
export interface PartyWarSide {
  partyId: number;
  name: string;
  abbr: string;
  score: number;
  chain: number;
  bestChain: number;
  roster: PartyWarRosterMember[];
}
export interface PartyWarView {
  id: number;
  status: string; // active | attacker | defender | draw
  attacker: PartyWarSide;
  defender: PartyWarSide;
  feePot: number;
  startedAt: number;
  endsAt: number;
  leadToWin: number;
  mySide: "attacker" | "defender" | null;
  enemyName: string | null;
}
export interface PartyWarResult {
  id: number;
  status: string;
  attackerName: string;
  defenderName: string;
  attackerScore: number;
  defenderScore: number;
  attackerBestChain: number;
  defenderBestChain: number;
  feePot: number;
  respectAttacker: number;
  respectDefender: number;
  potPerMember: number;
  potRemainder: number;
  settledAt: number;
  endsAt: number;
}
export interface PartyWarRival {
  id: number;
  name: string;
  abbr: string;
  members: number;
  respect: number;
  leaderName: string | null;
  eligible: boolean;
  reasons: string[];
  cooldownUntil: number;
}
export interface PartyWarsState {
  rules: {
    feeGold: number;
    durationHours: number;
    minMembers: number;
    chainWindowMinutes: number;
    retaliationWindowMinutes: number;
    leadToWin: number;
    cooldownHours: number;
    milestones: { chain: number; bonus: number }[];
    winnerRespectBase: number;
    winnerRespectMarginCap: number;
    loserRespect: number;
    drawRespect: number;
  };
  myParty: { id: number; name: string; abbr: string; members: number; isLeader: boolean; atWar: boolean } | null;
  declareReasons: string[];
  myWar: PartyWarView | null;
  fronts: PartyWarView[];
  recent: PartyWarResult[];
  rivals: PartyWarRival[];
}

export interface World {
  me: Me;
  missions: MissionsState;
  education: EducationState;
  achievements: AchievementsState;
  leaderboard: Leaderboard;
  regionsHash?: string;
  regionsSeq?: number;
  regionsFull?: boolean;
  eventsHash?: string;
  benefitPaidThisPoll?: Record<string, number>;
  leaderboardHash?: string;
  koran: KoranState;
  racing: RacingState;
  property: PropertyState;
  trading: TradingState;
  partyWars: PartyWarsState;
  inventory: Record<string, number>;
  regions: RegionState[];
  countries: Country[];
  parties: Party[];
  players: Player[];
  playersHash?: string;
  playersSeq?: number;
  playersRemoved?: number[];
  playersFull?: boolean;
  playersLegend?: string[];
  companies: Company[];
  companiesHash?: string;
  companiesSeq?: number;
  companiesRemoved?: number[];
  companiesFull?: boolean;
  companiesOwners?: number[] | null;
  myCompanies: number[];
  employments: { companyId: number; wagePerBlock: number; prevWage?: number; pendingWage?: number; pendingWageAt?: number; wagePaidToday?: number; wageCapCompany?: number }[];
  listings: Listing[];
  listingsHash?: string;
  listingsSeq?: number;
  listingsRemoved?: number[];
  listingsFull?: boolean;
  listingsSellers?: number[] | null;
  bursaOrders: BursaOrder[];
  myBursaOrders: { id: number; companyId: number; side: string; price: number; remaining: number; expiresAt: number }[];
  bursaEvent: BursaEventState;
  weather: WeatherState;
  holdings: Holding[];
  kncOrders: KncOrder[];
  myKncOrders: { id: number; side: string; price: number; remainingKnc: number; expiresAt: number }[];
  kncLastPrice: number | null;
  kncPriceHistory: number[];
  bounties: Bounty[];
  wars: War[];
  tables: CasinoTable[];
  casinoHand: {
    game: string;
    bet: number;
    wagered: number;
    expiresAt: number | null;
    hand: { game: string; phase: string; playerCards: string[]; dealerCards: string[] };
  } | null;
  adminPosts: AdminPost[];
  election: {
    cycle: number; ballot: string; ballotEndsAt: number; nextBallotAt: number; myChoiceId: number | null;
    tallies: { choiceId: number; votes: number }[]; votesCast: number; eligibleVoters: number;
  };
  seats: { countryId: number; partyId: number; partyName: string | null; seats: number }[];
  events: { id: number; kind: string; text: string; at: string; meta?: Record<string, unknown> }[];
  treasuryGold: number;
  serverNow: number;
  snapshotSeq?: number;
  buildId: string;
  depth?: Record<string, number>;
  payloadBytes?: Record<string, number>;
  sectionHashes?: Record<string, string>;
  gatedMask?: number;
}

/** Signed percent as printed by the server: +10% / 0% / -10%. */
export function pctText(pct: number): string {
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

export function fmt(n: number): string {
  return n.toLocaleString("id-ID");
}

/** mm:ss countdown text for a remaining-ms span (ceil, like the server). */
export function mmss(msLeft: number): string {
  const secs = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

export function timeLeft(ms: number, serverNow: number): string {
  const diff = ms - serverNow;
  if (diff <= 0) return "berakhir";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins} mnt`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} jam ${mins % 60} mnt`;
  return `${Math.floor(hrs / 24)} hari ${hrs % 24} jam`;
}

export const ITEM_NAMES: Record<string, string> = {
  gandum: "Gandum", kapas: "Kapas", kayu: "Kayu", besi: "Besi", batubara: "Batu Bara",
  tembaga: "Tembaga", minyak: "Minyak", roti: "Roti", tiket: "Tiket", listrik: "Listrik",
  bahanbangunan: "Bahan Bangunan", bahanbakar: "Bahan Bakar", elektronik: "Elektronik",
  senjata: "Senjata", drone: "Drone", kapal: "Kapal",
  adrenal: "Adrenal Shot", serotonin: "Serotonin", blackout: "Blackout Kit",
};

/** Indonesian disabled-reason for a physical action while airborne.
 *  Mirrors the server assertGrounded gate exactly (destination + remaining). */
export function travelBlockReason(world: World, actionLabel: string): string | null {
  const t = world.me.travel;
  if (!t) return null;
  const left = t.endsAt - world.serverNow;
  const when = left <= 0 ? "tiba — menyinkronkan" : `tiba dalam ${mmss(left)}`;
  return `${actionLabel} nonaktif: kamu sedang terbang menuju ${t.toName} (${when}) — aksi fisik tidak bisa dilakukan dari pesawat.`;
}

/** Shared roulette hot/cold definition (2D + 3D identical, Run 33):
 * hot = top4 by count, tie most-recent first; cold = top4 of all 37
 * by count ascending, tie longest-unseen first (unseen shown x0).
 * nums[0] is the most recent spin. */
export function hotCold(nums: number[]): { hot: string; cold: string } {
  if (!nums.length) return { hot: "—", cold: "—" };
  const counts = new Map<number, number>();
  const lastSeen = new Map<number, number>();
  nums.forEach((n, idx) => {
    counts.set(n, (counts.get(n) ?? 0) + 1);
    if (!lastSeen.has(n)) lastSeen.set(n, idx);
  });
  const all = Array.from({ length: 37 }, (_, i) => i);
  const byHot = all.filter((n) => (counts.get(n) ?? 0) > 0)
    .sort((a, b) => ((counts.get(b) ?? 0) - (counts.get(a) ?? 0)) || ((lastSeen.get(a) ?? 1e9) - (lastSeen.get(b) ?? 1e9)));
  const byCold = all.slice()
    .sort((a, b) => ((counts.get(a) ?? 0) - (counts.get(b) ?? 0)) || ((lastSeen.get(b) ?? 1e9) - (lastSeen.get(a) ?? 1e9)));
  return {
    hot: byHot.slice(0, 4).map((n) => `${n}×${counts.get(n)}`).join(" · "),
    cold: byCold.slice(0, 4).map((n) => `${n}×${counts.get(n) ?? 0}`).join(" · "),
  };
}

// Run47: bundled static catalogs so first load ships region tuples
// (not 14.7KB objects). Order = server regionRows (id asc); tuple
// idx indexes this list. Weather table mirrors server WEATHER_DEFS.
export const REGION_CATALOG: { id: string; name: string; deposit: string }[] = [
  { id: "aceh", name: "Aceh", deposit: "minyak" },
  { id: "babel", name: "Kepulauan Bangka Belitung", deposit: "tembaga" },
  { id: "bali", name: "Bali", deposit: "kapas" },
  { id: "banten", name: "Banten", deposit: "kapas" },
  { id: "bengkulu", name: "Bengkulu", deposit: "gandum" },
  { id: "gorontalo", name: "Gorontalo", deposit: "gandum" },
  { id: "jabar", name: "Jawa Barat", deposit: "kapas" },
  { id: "jakarta", name: "Jakarta Raya", deposit: "elektronik" },
  { id: "jambi", name: "Jambi", deposit: "batubara" },
  { id: "jateng", name: "Jawa Tengah", deposit: "gandum" },
  { id: "jatim", name: "Jawa Timur", deposit: "gandum" },
  { id: "kalbar", name: "Kalimantan Barat", deposit: "kayu" },
  { id: "kalsel", name: "Kalimantan Selatan", deposit: "batubara" },
  { id: "kaltara", name: "Kalimantan Utara", deposit: "minyak" },
  { id: "kalteng", name: "Kalimantan Tengah", deposit: "kayu" },
  { id: "kaltim", name: "Kalimantan Timur", deposit: "minyak" },
  { id: "kepri", name: "Kepulauan Riau", deposit: "tembaga" },
  { id: "lampung", name: "Lampung", deposit: "gandum" },
  { id: "maluku", name: "Maluku", deposit: "kayu" },
  { id: "malut", name: "Maluku Utara", deposit: "besi" },
  { id: "ntb", name: "Nusa Tenggara Barat", deposit: "tembaga" },
  { id: "ntt", name: "Nusa Tenggara Timur", deposit: "kayu" },
  { id: "papua", name: "Papua", deposit: "kayu" },
  { id: "papuabarat", name: "Papua Barat", deposit: "minyak" },
  { id: "papuabaratdaya", name: "Papua Barat Daya", deposit: "tembaga" },
  { id: "papuapegunungan", name: "Papua Pegunungan", deposit: "gandum" },
  { id: "papuaselatan", name: "Papua Selatan", deposit: "gandum" },
  { id: "papuatengah", name: "Papua Tengah", deposit: "tembaga" },
  { id: "riau", name: "Riau", deposit: "minyak" },
  { id: "sulbar", name: "Sulawesi Barat", deposit: "gandum" },
  { id: "sulsel", name: "Sulawesi Selatan", deposit: "besi" },
  { id: "sulteng", name: "Sulawesi Tengah", deposit: "besi" },
  { id: "sultra", name: "Sulawesi Tenggara", deposit: "besi" },
  { id: "sulut", name: "Sulawesi Utara", deposit: "tembaga" },
  { id: "sumbar", name: "Sumatera Barat", deposit: "batubara" },
  { id: "sumsel", name: "Sumatera Selatan", deposit: "batubara" },
  { id: "sumut", name: "Sumatera Utara", deposit: "minyak" },
  { id: "yogyakarta", name: "Yogyakarta", deposit: "kapas" },
];
export const WEATHER_TABLE = [
  { key: "cerah", label: "Cerah", productionPct: 10, warPct: 5, travelGold: 3, crashAddPp: 0 },
  { key: "berawan", label: "Berawan", productionPct: 0, warPct: 0, travelGold: 5, crashAddPp: 0 },
  { key: "hujan", label: "Hujan", productionPct: -10, warPct: -5, travelGold: 7, crashAddPp: 2 },
  { key: "badai", label: "Badai", productionPct: -20, warPct: -10, travelGold: 10, crashAddPp: 4 },
];
export const ITEM_ORDER = ["gandum", "kapas", "kayu", "besi", "batubara", "tembaga", "minyak", "roti", "tiket", "listrik", "bahanbangunan", "bahanbakar", "elektronik", "senjata", "drone", "kapal"];

export const GATE_SECTIONS = ["countries", "parties", "employments", "bursaOrders", "myBursaOrders", "bursaEvent", "weather", "holdings", "kncOrders", "myKncOrders", "kncPriceHistory", "bounties", "wars", "tables", "adminPosts", "election", "missions", "koran", "racing", "property", "trading", "partyWars", "seats", "depth", "inventory", "myCompanies", "me"];
