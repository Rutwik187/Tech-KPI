import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { techRequests, workItems } from "@/db/schema";
import type { Member } from "@/lib/types";
import { can } from "@/lib/permissions";
import { heldByRequesterTeam, pendingApprovalDepartment } from "@/lib/helpdesk";
import { AppError } from "./errors";

type Executor = Pick<typeof db, "select">;
type RequestRow = typeof techRequests.$inferSelect;

/**
 * A requester sees their own and their team's requests. Team leads can also see requests waiting for their tool approval.
 * Requests still with the requester's team are private to that team and admins.
 */
export async function canSeeRequest(executor: Executor, actor: Member, request: Pick<RequestRow, "requesterId" | "departmentId" | "itemId" | "intake" | "teamApprovalStatus" | "approvalDepartmentId" | "departmentApprovedAt" | "status">): Promise<boolean> {
  if (can(actor, "requests.review")) return actor.role === "admin" || (!heldByRequesterTeam(request) && (actor.role !== "project_manager" || request.requesterId === actor.id || !request.intake || (request.intake.queue === "product" || !!request.intake.forProductInput)));
  if (actor.role === "requester") return request.requesterId === actor.id || (!!actor.departmentId && (request.departmentId === actor.departmentId
    || (can(actor, "department.lead") && pendingApprovalDepartment(request) === actor.departmentId)));
  if (!request.itemId) return false;
  const [item] = await executor.select({ id: workItems.id }).from(workItems)
    .where(and(eq(workItems.id, request.itemId), eq(workItems.assigneeId, actor.id)));
  return !!item;
}

/** The request, when this person may see it. Otherwise "not found", so a request id reveals nothing. */
export async function visibleRequest(executor: Executor, actor: Member, id: string): Promise<RequestRow> {
  const [request] = await executor.select().from(techRequests).where(eq(techRequests.id, id));
  if (!request || !(await canSeeRequest(executor, actor, request))) throw new AppError("This request was not found.", 404);
  return request;
}
