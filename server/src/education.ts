// Jalur Pendidikan (education tracks) — enrollment settlement + snapshot
// view. The catalog and perk sums live in server/src/game.ts; this module
// owns the timer: one active enrollment per citizen
// (education_enrollments, citizen_id PK), gold + Energy paid at
// enrollment, completion lazy-settled here on the first getWorld /
// studyCourse / cancelCourse after ends_at passes.
//
// Exactly-once: settleEducation deletes the enrollment row FIRST and
// only grants when that delete actually removed a row, so the 2.5 s poll
// can never re-grant the course, its XP, the Belajar mission credit or
// the achievement credit. Belajar/achievements credit ONLY on completion,
// never on enrollment.

import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { EDUCATION_TRACKS, TOTAL_COURSES, completedCourseCount, courseByKey, educationBonuses, getInventory, loadCitizen, logEvent, prerequisiteOf, saveCitizen, trackOfCourse, recordPayoutIntent, creditViaLedger, type CourseDef, type Db, } from "./game";
import { bumpMission } from "./missions";
import { evaluateAchievements } from "./achievements";

export interface EducationCompletion {
  course: CourseDef;
  trackName: string;
  xp: number;
}

/**
 * Settles a due enrollment for one citizen. Returns the completion when
 * a course just graduated, null when there is nothing due. Safe to call
 * on every poll: a not-yet-due or absent enrollment is a no-op, and a
 * due one is consumed by the delete before anything is granted.
 */
export async function settleEducation(db: Db, citizenId: number): Promise<EducationCompletion | null> {
  const [enrollment] = await db
    .select()
    .from(schema.educationEnrollments)
    .where(eq(schema.educationEnrollments.citizenId, citizenId));
  if (!enrollment || enrollment.endsAt > Date.now()) return null;
  const course = courseByKey(enrollment.courseKey);
  const inv = await getInventory(db, citizenId);
  const sentinelQty = course ? (inv[`course_${course.key}`] ?? 0) : 0;
  const alreadyHeld = sentinelQty > 0;
  // Run 26 crash-window: the sentinel qty encodes THIS enrollment's
  // endsAt. Grant-before-delete is safe: a crash re-settle sees
  // qty === endsAt (granted by this enrollment, no refund, XP still
  // granted below) instead of the refund branch making it free.
  const grantedByThis = alreadyHeld && sentinelQty === enrollment.endsAt;
  if (course && !alreadyHeld) {
    // Run35: sentinel grant gated on the enrollment row still
    // standing (cancel-vs-settle cannot leave a free perk).
    await db.run(sql`INSERT INTO inventory (citizen_id, item, qty)
      SELECT ${citizenId}, ${`course_${course.key}`}, ${enrollment.endsAt}
      WHERE EXISTS (SELECT 1 FROM education_enrollments WHERE citizen_id = ${citizenId} AND course_key = ${enrollment.courseKey} AND ends_at = ${enrollment.endsAt})
      ON CONFLICT(citizen_id, item) DO UPDATE SET qty = ${enrollment.endsAt}`);
  }
  const deleted = await db
    .delete(schema.educationEnrollments)
    .where(and(
      eq(schema.educationEnrollments.citizenId, citizenId),
      eq(schema.educationEnrollments.courseKey, enrollment.courseKey),
      eq(schema.educationEnrollments.endsAt, enrollment.endsAt),
    ))
    .returning();
  if (deleted.length === 0) return null;
  if (!course || (alreadyHeld && !grantedByThis)) {
    // Run 25 refund: unknown/already-held enrollment returns the
    // recorded payment instead of silently eating it.
    if (enrollment.paidGold > 0 || enrollment.paidEnergy > 0) {
      const loadedR = await loadCitizen(db, citizenId);
      if (loadedR) {
        await saveCitizen(db, { ...loadedR.row, gold: loadedR.row.gold + enrollment.paidGold, energy: loadedR.row.energy + enrollment.paidEnergy });
      }
    }
    await logEvent(db, "education", `Pendaftaran kursus ${enrollment.courseKey} dibatalkan saat penyelesaian — pembayaran ${enrollment.paidGold} gold + ${enrollment.paidEnergy} Energi dikembalikan.`, citizenId, { courseKey: enrollment.courseKey });
    return null;
  }
  // Run 30 (report 03 F4): XP is a committed ledger intent recorded
  // BEFORE the mission bump — crash after the marker can no longer
  // lose XP (resumePayouts pays currency "xp"), and the ledger key
  // (course+endsAt) makes re-settle exactly-once.
  const xpKey = `course-xp:${citizenId}:${course.key}:${enrollment.endsAt}`;
  await recordPayoutIntent(db, xpKey, citizenId, course.xp, "xp", true);
  const xpMarker = inv[`course_xp_${course.key}`] ?? 0;
  if (xpMarker !== enrollment.endsAt) {
    await db.insert(schema.inventory).values({ citizenId, item: `course_xp_${course.key}`, qty: enrollment.endsAt })
      .onConflictDoUpdate({ target: [schema.inventory.citizenId, schema.inventory.item], set: { qty: enrollment.endsAt } });
    await bumpMission(db, citizenId, "edu", 1, enrollment.endsAt);
  }
  await creditViaLedger(db, xpKey, citizenId, course.xp, "xp");
  const loaded = await loadCitizen(db, citizenId);
  const track = trackOfCourse(course);
  await logEvent(
    db,
    "education",
    `${loaded?.row.name ?? "Seorang warga"} lulus ${course.name} (${track.name} · ${course.tierLabel}).`,
    citizenId,
    { courseKey: course.key, courseName: course.name, trackName: track.name, tierLabel: course.tierLabel, xp: course.xp },
  );
  await evaluateAchievements(db, citizenId);
  return { course, trackName: track.name, xp: course.xp };
}

export type CourseState = "lulus" | "belajar" | "terkunci" | "tersedia";

/**
 * The getWorld education payload, served entirely from the server catalog
 * (the client keeps no course list of its own): every track with its
 * three courses and this citizen's state for each, the active enrollment
 * (or null), the completed count, and the summed perk bonuses the
 * gym/crime/bust/company/war previews print.
 */
export async function educationView(db: Db, citizenId: number, inv: Record<string, number>) {
  // Graduation history from the server event feed (kind=education, own
  // citizen only): powers the Lulus badge date and the off-tab / return
  // graduation banner. Older events without meta still surface via text.
  const graduationRows = await db
    .select()
    .from(schema.events)
    .where(and(eq(schema.events.kind, "education"), eq(schema.events.citizenId, citizenId)))
    .orderBy(desc(schema.events.id))
    .limit(15);
  const graduations = graduationRows.map((row) => {
    let meta: Record<string, unknown> = {};
    try { meta = row.metaJson ? (JSON.parse(row.metaJson) as Record<string, unknown>) : {}; } catch { meta = {}; }
    const courseKey = typeof meta.courseKey === "string" ? meta.courseKey : null;
    const course = courseKey ? courseByKey(courseKey) : null;
    const track = course ? trackOfCourse(course) : null;
    return {
      eventId: row.id,
      courseKey,
      courseName: typeof meta.courseName === "string" ? meta.courseName : course?.name ?? "kursus",
      trackName: typeof meta.trackName === "string" ? meta.trackName : track?.name ?? null,
      tierLabel: typeof meta.tierLabel === "string" ? meta.tierLabel : course?.tierLabel ?? null,
      xp: typeof meta.xp === "number" ? meta.xp : course?.xp ?? null,
      at: row.createdAt.getTime(),
      text: row.text,
    };
  });
  const graduatedAtByKey = new Map<string, number>();
  for (const g of graduations) if (g.courseKey && !graduatedAtByKey.has(g.courseKey)) graduatedAtByKey.set(g.courseKey, g.at);
  const [enrollment] = await db
    .select()
    .from(schema.educationEnrollments)
    .where(eq(schema.educationEnrollments.citizenId, citizenId));
  const activeCourse = enrollment ? courseByKey(enrollment.courseKey) : null;
  // Run 28: held-or-higher consistency — a grandfathered finale
  // holder sees lower tiers as lulus (bonuses/counts already read
  // them that way), never locked/available for re-buy.
  const tierRankView: Record<string, number> = { intro: 0, mid: 1, finale: 2 };
  const heldOrHigher = (track: (typeof EDUCATION_TRACKS)[number], course: CourseDef) =>
    track.courses.some((c) => (tierRankView[c.tier] ?? 0) >= (tierRankView[course.tier] ?? 0) && (inv[`course_${c.key}`] ?? 0) > 0);
  const tracks = EDUCATION_TRACKS.map((track) => ({
    key: track.key,
    name: track.name,
    totalPerk: track.totalPerk,
    completed: track.courses.filter((c) => heldOrHigher(track, c)).length,
    courses: track.courses.map((course) => {
      const prereq = prerequisiteOf(course);
      const state: CourseState =
        heldOrHigher(track, course)
          ? "lulus"
          : enrollment?.courseKey === course.key
            ? "belajar"
            : prereq && !heldOrHigher(track, prereq)
              ? "terkunci"
              : "tersedia";
      return {
        key: course.key,
        name: course.name,
        tier: course.tier,
        tierLabel: course.tierLabel,
        gold: course.gold,
        energy: course.energy,
        durationMinutes: course.durationMinutes,
        xp: course.xp,
        perk: course.perk,
        state,
        prerequisiteName: state === "terkunci" && prereq ? prereq.name : null,
        endsAt: state === "belajar" && enrollment ? enrollment.endsAt : null,
        graduatedAt: state === "lulus" ? graduatedAtByKey.get(course.key) ?? null : null,
      };
    }),
  }));
  return {
    graduations,
    latestGraduation: graduations[0] ?? null,
    tracks,
    active:
      enrollment && activeCourse
        ? {
            courseKey: activeCourse.key,
            courseName: activeCourse.name,
            trackName: trackOfCourse(activeCourse).name,
            tierLabel: activeCourse.tierLabel,
            startedAt: enrollment.startedAt,
            endsAt: enrollment.endsAt,
          }
        : null,
    completedCount: completedCourseCount(inv),
    totalCourses: TOTAL_COURSES,
    bonuses: educationBonuses(inv),
  };
}
