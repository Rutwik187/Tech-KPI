import { and, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { activities, notifications, techRequests } from "@/db/schema";
import { notify } from "@/server/notify";
import { cronAuthorized } from "@/server/cron-auth";
import { deliverPending } from "@/server/mailer";
import { errorResponse } from "@/server/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Daily: sends emails still waiting, for example after Microsoft was briefly unavailable. Needs the cron secret. */
export async function GET(request: Request) {
  if (!cronAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const { reminded, closed } = await db.transaction(async tx => {
      const closed = await tx.update(techRequests).set({ status: "closed", updatedAt: new Date() }).where(and(
        sql`${techRequests.status} = 'answered'`, sql`${techRequests.resolvedAt} <= now() - interval '48 hours'`,
      )).returning({ id: techRequests.id, actorId: techRequests.queueOwnerId, requesterId: techRequests.requesterId });
      if (closed.length) await tx.insert(activities).values(closed.map(ticket => ({
        entityId: ticket.id, actorId: ticket.actorId ?? ticket.requesterId, action: "tech_request.auto_closed", payload: {},
      })));

      const bot = { id: "helpdesk", name: "UG Helpdesk", role: "admin", email: "", capacity: 0, image: null, isActive: true } as const;
      const closing = await tx.select({ id: techRequests.id }).from(techRequests).where(and(
        sql`${techRequests.status} = 'answered' AND ${techRequests.resolvedAt} <= now() - interval '24 hours'`,
        sql`NOT EXISTS (SELECT 1 FROM ${notifications} WHERE ${notifications.entityId} = ${techRequests.id}::text
          AND ${notifications.kind} = 'request.close_reminder' AND ${notifications.createdAt} >= ${techRequests.resolvedAt})`,
      )).limit(200).for("update", { skipLocked: true });
      for (const row of closing) await notify(tx, bot, { kind: "request.close_reminder", requestId: row.id });
      const now = new Date().toISOString();
      const rows = await tx.select().from(techRequests).where(and(
        inArray(techRequests.status, ["new", "forwarded", "assigned"]),
        sql`(${techRequests.conversation}->'waiting'->>'reminderAt') <= ${now}`,
        sql`${techRequests.conversation}->'waiting'->>'remindedAt' IS NULL`,
      )).limit(200).for("update", { skipLocked: true });
      for (const row of rows) {
        const waiting = row.conversation?.waiting;
        if (!waiting) continue;
        await notify(tx, bot, { kind: "request.info_reminder", requestId: row.id });
        await tx.update(techRequests).set({ conversation: { ...row.conversation, waiting: { ...waiting, remindedAt: now } } })
          .where(sql`${techRequests.id} = ${row.id}`);
      }
      return { reminded: rows.length, closed: closed.length };
    });
    return Response.json({ reminded, closed, sent: await deliverPending(200) });
  }
  catch (error) { return errorResponse(error); }
}
