import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { holidays, leaves, memberProfiles, notifications, settings, user, workItems } from "@/db/schema";
import { dateKey, isWorkingDay, localDate } from "@/lib/kpi/calendar";
import { withDefaults } from "./default-settings";
import { isTestAddress, KPI_REMINDER_KIND, sendMail } from "./mailer";
import { compose } from "./notify";

const TECH_MAILBOX = "tech@urbangabru.in";
const SCHEDULE_TIMEZONE = "Asia/Kolkata";

/** Records each send attempt before calling Microsoft, so overlapping runs cannot send it twice. */
export async function sendKpiReminders(now = new Date()) {
  const scheduleDate = dateKey(now, SCHEDULE_TIMEZONE);
  if (now < localDate(scheduleDate, "17:30", SCHEDULE_TIMEZONE)
    || now >= localDate(scheduleDate, "18:30", SCHEDULE_TIMEZONE)) return { sent: 0, failed: 0 };

  const waiting = await db.transaction(async (tx) => {
    const [saved] = await tx.select({ value: settings.value }).from(settings).where(eq(settings.id, 1));
    const calendar = withDefaults(saved?.value);
    const date = dateKey(now, calendar.timezone);
    const holidaysToday = await tx.select({ date: holidays.date }).from(holidays).where(eq(holidays.date, date));
    if (!isWorkingDay(date, { ...calendar, holidays: new Set(holidaysToday.map((holiday) => holiday.date)) })) return [];

    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${KPI_REMINDER_KIND}), hashtext(${date}))`);
    const previous = await tx.select({ userId: notifications.userId }).from(notifications)
      .where(and(eq(notifications.kind, KPI_REMINDER_KIND), eq(notifications.entityId, date)));
    const attempted = new Set(previous.map((row) => row.userId));
    const people = await tx.select({
      id: user.id,
      name: user.name,
      email: user.email,
      count: sql<number>`count(*)::int`,
    }).from(workItems)
      .innerJoin(user, eq(user.id, workItems.assigneeId))
      .leftJoin(memberProfiles, eq(memberProfiles.userId, user.id))
      .leftJoin(leaves, and(eq(leaves.userId, user.id), eq(leaves.date, date), eq(leaves.type, "full_day")))
      .where(and(
        eq(workItems.type, "task"),
        inArray(workItems.status, ["todo", "in_progress", "blocked"]),
        lte(workItems.dueDate, date),
        sql`${user.banned} IS NOT TRUE`,
        sql`${memberProfiles.isActive} IS NOT FALSE`,
        sql`${memberProfiles.emailNotifications} IS NOT FALSE`,
        isNull(leaves.id),
      ))
      .groupBy(user.id);

    const rows = people.filter((person) => !attempted.has(person.id) && !isTestAddress(person.email)).map((person) => ({
      userId: person.id,
      email: person.email,
      kind: KPI_REMINDER_KIND,
      entityId: date,
      attempts: 1,
      ...compose({
        workspace: "KPI Dashboard",
        subject: "KPI Dashboard ticket reminder",
        heading: "A quick ticket update",
        intro: [
          `Hi ${person.name},`,
          `You have ${person.count} open ${person.count === 1 ? "ticket" : "tickets"} due today or overdue.`,
          "When you have a moment, please share any status changes or blockers so the team can help.",
        ],
        footer: "You can turn off these reminders on My account.",
        button: { label: "Open KPI Dashboard", path: "/dashboard" },
      }),
    }));
    if (!rows.length) return [];
    return tx.insert(notifications).values(rows).returning();
  });

  let sent = 0;
  let failed = 0;
  for (const row of waiting) {
    try {
      await sendMail({ to: row.email, subject: row.subject, html: row.html, requiredFrom: TECH_MAILBOX });
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 500) : "Unknown error";
      await db.update(notifications).set({ status: "failed", lastError: reason }).where(eq(notifications.id, row.id));
      failed++;
      continue;
    }
    await db.update(notifications).set({ status: "sent", sentAt: new Date() }).where(eq(notifications.id, row.id));
    sent++;
  }
  return { sent, failed };
}
