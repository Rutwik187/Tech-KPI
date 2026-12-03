import { cronAuthorized } from "@/server/cron-auth";
import { deliverPending } from "@/server/mailer";
import { errorResponse } from "@/server/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Daily: sends emails still waiting, for example after Microsoft was briefly unavailable. Needs the cron secret. */
export async function GET(request: Request) {
  if (!cronAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  try { return Response.json({ sent: await deliverPending(200) }); }
  catch (error) { return errorResponse(error); }
}
