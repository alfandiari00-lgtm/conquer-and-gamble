// Koran (in-game press) — fully server-side, following the Misi Harian /
// Pencapaian pattern: the client only renders what getWorld returns and can
// never publish, vote or subscribe on its own authority.
//
// Model (Torn City Times front page + eRepublik Media Module, adapted):
// - One newspaper per citizen; founding needs Level 5 and costs 25 gold;
//   the name is 6–25 characters and unique across the world.
// - Articles: title ≤ 80 chars, body ≤ 2000 chars, one of 6 categories;
//   at most 1 article per citizen per UTC day (server-enforced).
// - Voting is upvote-only, once per citizen per article — the
//   article_votes composite primary key is the guard; the denormalised
//   articles.votes counter is bumped only on a successful first insert.
// - Subscriptions: any citizen may subscribe to any newspaper except their
//   own; the subscriptions composite primary key keeps counts honest.
// - Front page (Torn pattern): newest article featured, then up to 6
//   older ones; everything older still ships in `archive` so it stays
//   readable. "Terpopuler" (eRepublik pattern): the 5 most-voted articles
//   of the last 3 days.
// - Rewards ride the Pencapaian system: Jurnalis (first article, +25 gold)
//   via the `articles` lifetime counter, Media Mogul (10 subscribers,
//   +50 gold) via the `subscribers` snapshot metric — both credited exactly
//   once by the achievements table's primary key.

import { desc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { levelOf, type Db } from "./game";

export const KORAN_CATEGORIES = ["Politik", "Perang", "Ekonomi", "Kasino", "Panduan", "Hiburan"] as const;
export type KoranCategory = (typeof KORAN_CATEGORIES)[number];

export const NEWSPAPER_COST_GOLD = 25;
export const NEWSPAPER_MIN_LEVEL = 5;
export const ARTICLE_TITLE_MAX = 80;
export const ARTICLE_BODY_MAX = 2000;

const DAY_MS = 24 * 3600_000;
const POPULAR_WINDOW_MS = 3 * DAY_MS;
// The archive ships in full for now (a small shared world); the cap keeps
// the 2.5 s snapshot bounded if the press ever grows past it.
const ARCHIVE_CAP = 60; // Run 29: archive reachable beyond 27 articles (report 10 E7)

export interface KoranArticleView {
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

export interface KoranPaperView {
  id: number;
  name: string;
  ownerId: number;
  ownerName: string | null;
  subscribers: number;
  mine: boolean;
  subscribed: boolean;
  paidBefore: boolean;
}

/**
 * The Koran block of the getWorld snapshot: the front page (featured +
 * 6 latest), the Terpopuler row, the full archive, every newspaper with
 * its live subscriber count, and the viewer's own paper / subscriptions /
 * vote state / today's-published flag so the client can render honest
 * disabled reasons without guessing.
 */
export async function koranView(db: Db, citizenId: number, nowMs: number) {
  const paperRows = await db.select().from(schema.newspapers).orderBy(schema.newspapers.id);
  const articleRows = await db.select().from(schema.articles).orderBy(desc(schema.articles.id));
  const subRows = await db.select().from(schema.subscriptions);
  const voteRows = await db.select().from(schema.articleVotes).where(eq(schema.articleVotes.citizenId, citizenId));
  const citizenRows = await db.select().from(schema.citizens);
  const nameOf = (id: number | null) => citizenRows.find((c) => c.id === id)?.name ?? null;

  const subCount = new Map<number, number>();
  const levelById = new Map(citizenRows.map((c) => [c.id, levelOf(c.xp)]));
  // Only Lv5+ subscribers count toward Media Mogul / displayed count.
  for (const s of subRows) if ((levelById.get(s.citizenId) ?? 0) >= 5) subCount.set(s.newspaperId, (subCount.get(s.newspaperId) ?? 0) + 1);
  const mySubs = new Set(subRows.filter((s) => s.citizenId === citizenId).map((s) => s.newspaperId));
  const paidRows = await db.select().from(schema.subscriptionPayments).where(eq(schema.subscriptionPayments.citizenId, citizenId));
  const myPaid = new Set(paidRows.map((r) => r.newspaperId));
  const myVotes = new Set(voteRows.map((v) => v.articleId));
  const paperName = new Map(paperRows.map((p) => [p.id, p.name]));

  const toView = (a: (typeof articleRows)[number]): KoranArticleView => ({
    id: a.id,
    newspaperId: a.newspaperId,
    newspaperName: paperName.get(a.newspaperId) ?? "—",
    authorId: a.authorCitizenId,
    authorName: nameOf(a.authorCitizenId),
    title: a.title,
    body: a.body,
    category: a.category,
    votes: a.votes,
    createdAt: a.createdAt,
    votedByMe: myVotes.has(a.id),
    mine: a.authorCitizenId === citizenId,
  });

  // articleRows are newest-first (desc by id).
  const all = articleRows.map(toView);
  const featured = all[0] ?? null;
  const latest = all.slice(1, 7);
  const archive = all.slice(7, 7 + ARCHIVE_CAP);
  // Run 26 B5: only the featured article is excluded — excluding the
  // 7 latest made Terpopuler unreachable for every new article.
  const frontIds = new Set([featured?.id].filter((x) => x !== undefined));
  const popular = all
    .filter((a) => !frontIds.has(a.id) && a.createdAt >= nowMs - POPULAR_WINDOW_MS)
    .sort((x, y) => y.votes - x.votes || y.id - x.id)
    .slice(0, 5);

  const papers: KoranPaperView[] = paperRows.map((p) => ({
    id: p.id,
    name: p.name,
    ownerId: p.ownerCitizenId,
    ownerName: nameOf(p.ownerCitizenId),
    subscribers: subCount.get(p.id) ?? 0,
    mine: p.ownerCitizenId === citizenId,
    subscribed: mySubs.has(p.id),
    paidBefore: myPaid.has(p.id),
  }));
  const myPaper = papers.find((p) => p.mine) ?? null;
  const todayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const publishedToday = articleRows.some((a) => a.authorCitizenId === citizenId && a.createdAt >= todayStart);

  return {
    categories: [...KORAN_CATEGORIES],
    featured,
    latest,
    popular,
    archive,
    archiveTotal: Math.max(0, all.length - 7),
    papers,
    myPaper,
    mySubscriptions: [...mySubs],
    publishedToday,
    cost: NEWSPAPER_COST_GOLD,
    minLevel: NEWSPAPER_MIN_LEVEL,
  };
}
