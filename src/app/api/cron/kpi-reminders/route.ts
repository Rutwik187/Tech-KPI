import { cronAuthorized } from "@/server/cron-auth";
import { errorResponse } from "@/server/errors";
import { sendKpiReminders } from "@/server/kpi-reminders";

export const runtime = "nodejs";

export async function GET(request: Request) {
  if (!cronAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return Response.json(await sendKpiReminders());
  } catch (error) {
    return errorResponse(error);
  }
}
