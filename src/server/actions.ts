import { productLead } from "./product-lead";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { account, activities, attachments, departments, dueDateRequests, holidays, leaves, leaveRequests, memberProfiles, projectMembers, projectPhases, projects, requestComments, session, settings, techRequests, ticketFollowers, ticketRequests, user, workItems } from "@/db/schema";
import type { Member, TechRequestStatus } from "@/lib/types";
import { attachmentBucket, storageClient } from "@/lib/storage";
import { canSeeRequest } from "./request-access";
import { notify, type NotifyEvent } from "./notify";
import { deliverPending } from "./mailer";
import { waitUntil } from "@vercel/functions";
import { memberRole, requireCapability, storedRole } from "./authz";
import { ACTION_CAPABILITY, can, isOrgAdmin, isTechTeam, leadsWork, manageableRoles, mayDo, ownsNoWork, aRole, type Capability } from "@/lib/permissions";
import { AppError } from "./errors";
import type { DataAction } from "./validation";
import { DEFAULT_SETTINGS } from "./default-settings";
import { addWorkingHours, creditedAt, dateKey, dueDateAfterHours, isWorkingDay, shiftDate, workingHoursBetween, type WorkCalendar } from "@/lib/kpi/calendar";
import { linkMicrosoftAccount } from "./microsoft-accounts";
import { productIntake, catalogueToolForProject, heldByRequesterTeam, legacyCategory, legacyTicketTypes, needsDepartmentReview, pendingApprovalDepartment, ticketTypes, workingTicketQueue, type TicketQueue } from "@/lib/helpdesk";
import { canFastTrackChange, needsCostApproval, sameTicketAnswers, ticketFields, ticketWorkDescription, validateTicketAnswers } from "@/lib/helpdesk-form";
import { ADHOC_PROJECT_ID } from "@/lib/project-defaults";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ItemRow = typeof workItems.$inferSelect;
function audit(tx: Tx, actor: Member, entityId: string, action: string, payload: Record<string, unknown>, reason?: string) {
  return tx.insert(activities).values({ actorId: actor.id, entityId, action, payload, reason: reason || null });
}
async function addRequestMessage(tx: Tx, actor: Member, requestId: string, body: string, internal: boolean, attachmentIds?: string[]) {
  const [comment] = await tx.insert(requestComments).values({
    requestId, authorId: actor.id, body: body || 'Attached files', internal,
  }).returning();
  if (attachmentIds?.length) {
    const files = await tx.update(attachments).set({ commentId: comment.id, draft: false }).where(and(
      inArray(attachments.id, attachmentIds), eq(attachments.uploadedById, actor.id),
      eq(attachments.requestId, requestId), eq(attachments.draft, true),
    )).returning({ id: attachments.id });
    if (files.length !== attachmentIds.length) throw new AppError("Some files are no longer available. Attach them again and retry.", 409);
  }
  return comment;
}

async function assertEmailFree(tx: Tx, email: string) {
  const [taken] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email));
  if (taken) throw new AppError("A team member with this email already exists.", 409);
}
function requireReason(reason?: string) {
  if (!reason || reason.trim().length < 3) throw new AppError("Add a short reason for this change.");
}
/** Full-day holidays are days off. A half-day holiday keeps the office open and only lowers hours at work. */
function daysOff(rows: { date: string; type: string }[]) {
  return new Set(rows.filter((row) => row.type !== "half_day").map((row) => row.date));
}
/** Working days and hours from settings and holidays. With a person, their full days of leave are days off too. */
async function workCalendar(tx: Tx, userId?: string): Promise<WorkCalendar> {
  const [saved] = await tx.select().from(settings).where(eq(settings.id, 1));
  const config = saved?.value ?? DEFAULT_SETTINGS;
  const holidayRows = await tx.select({ date: holidays.date, type: holidays.type }).from(holidays);
  const leaveRows = userId ? await tx.select({ date: leaves.date }).from(leaves).where(and(eq(leaves.userId, userId), eq(leaves.type, "full_day"))) : [];
  return {
    timezone: config.timezone, workingDays: config.workingDays, workdayStart: config.workdayStart, workdayEnd: config.workdayEnd,
    holidays: daysOff(holidayRows), ...(userId ? { extraDaysOff: new Set(leaveRows.map((row) => row.date)) } : {}),
  };
}
/**
 * One leave row per working day. Weekends and holidays are skipped because they already cost no hours.
 * The days come as a list of picked days, or as a first and last day from older pages. One picked day is kept as it is.
 */
async function leaveDates(tx: Tx, asked: { dates?: string[]; date?: string; endDate?: string }) {
  const calendar = await workCalendar(tx);
  let days: string[];
  if (asked.dates) days = [...new Set(asked.dates)].sort();
  else {
    const first = asked.date!, last = asked.endDate ?? first;
    days = [];
    for (let date = first; date <= last; date = shiftDate(date, 1, calendar.timezone)) {
      if (days.length >= 62) throw new AppError("Record up to two months of leave at a time.");
      days.push(date);
    }
  }
  const dates = days.length === 1 ? days : days.filter((date) => isWorkingDay(date, calendar));
  if (!dates.length) throw new AppError("These dates are weekends or holidays. No leave is needed.");
  return dates;
}
async function assertAssignee(tx: Tx, id: string) {
  const [member] = await tx.select({ id: user.id, role: user.role, banned: user.banned, isActive: memberProfiles.isActive }).from(user)
    .leftJoin(memberProfiles, eq(memberProfiles.userId, user.id)).where(eq(user.id, id));
  if (!member || member.banned || member.isActive === false) throw new AppError("Choose an active team member.");
  // The tech lead manages the work and is not scored. Project managers and requesters only handle requests. Tickets and bugs belong to developers.
  if (memberRole(member.role) !== "developer") throw new AppError("Tickets and bugs belong to developers. Choose a developer.");
}
async function assertProject(tx: Tx, id: string) {
  // Project edits take an update lock, keeping membership stable during a work assignment.
  const [project] = await tx.select().from(projects).where(eq(projects.id, id)).for("share");
  if (!project || project.isArchived) throw new AppError("Choose an active project.");
  return project;
}
async function assertProjectOwner(tx: Tx, projectId: string, assigneeId: string) {
  if (projectId === ADHOC_PROJECT_ID) return;
  const [membership] = await tx.select({ userId: projectMembers.userId }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, assigneeId)));
  if (!membership) throw new AppError("Add this owner to the project before assigning work.");
}
async function assertPhase(tx: Tx, projectId: string, phaseId: string | null) {
  if (!phaseId) return;
  const [phase] = await tx.select({ id: projectPhases.id }).from(projectPhases)
    .where(and(eq(projectPhases.id, phaseId), eq(projectPhases.projectId, projectId)));
  if (!phase) throw new AppError("Choose a phase from this project.");
}
async function linkedTask(tx: Tx, taskId: string | null | undefined, projectId: string) {
  if (!taskId) return null;
  const [task] = await tx.select().from(workItems).where(eq(workItems.id, taskId)).for("share");
  if (!task || task.type !== "task" || task.projectId !== projectId) throw new AppError("Link a task from the same project.");
  return task;
}
function protectAdhoc(project: typeof projects.$inferSelect) {
  if (project.id === ADHOC_PROJECT_ID || project.isAdhoc) throw new AppError("The built-in Ad hoc project cannot be changed.");
}
function assertProjectName(name: string) {
  if (name.toLowerCase() === "ad hoc") throw new AppError("Use the built-in Ad hoc project for unplanned work.");
}
async function assertProjectMembers(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  const members = await tx.select({ id: user.id, role: user.role, banned: user.banned, isActive: memberProfiles.isActive }).from(user)
    .leftJoin(memberProfiles, eq(memberProfiles.userId, user.id)).where(inArray(user.id, ids));
  if (members.length !== ids.length || members.some((member) => member.banned || member.isActive === false)) throw new AppError("Choose active team members for this project.");
  if (members.some((member) => memberRole(member.role) === "requester")) throw new AppError("People from other teams raise requests and do not join projects. Choose people from the tech team.");
  if (members.some((member) => !isTechTeam(memberRole(member.role)))) throw new AppError("Project managers handle requests and do not join projects. Choose people from the tech team.");
}
function assertPrimaryMember(ids: string[], primaryId: string | null) {
  if (primaryId && !ids.includes(primaryId)) throw new AppError("The primary developer must be a member of this project.");
}
async function replaceProjectMembers(tx: Tx, projectId: string, ids: string[], primaryId: string | null) {
  assertPrimaryMember(ids, primaryId);
  const existingMembers = await tx.select({ userId: projectMembers.userId }).from(projectMembers)
    .where(eq(projectMembers.projectId, projectId));
  const existingIds = new Set(existingMembers.map((member) => member.userId));
  // Disabling access must not prevent unrelated project edits or erase existing ownership.
  await assertProjectMembers(tx, ids.filter((id) => !existingIds.has(id)));
  const removedOwners = await tx.select({ id: workItems.id }).from(workItems).where(and(
    eq(workItems.projectId, projectId), notInArray(workItems.status, ["done", "verified"]),
    ids.length ? notInArray(workItems.assigneeId, ids) : undefined,
  )).limit(1);
  if (removedOwners.length) throw new AppError("Finish or reassign a member's unfinished work before removing them from this project.");
  await tx.delete(projectMembers).where(eq(projectMembers.projectId, projectId));
  if (ids.length) await tx.insert(projectMembers).values(ids.map((userId) => ({ projectId, userId, isPrimary: userId === primaryId })));
}
function statusChange(item: ItemRow, next: string, actor: Member, reason?: string, requesterReopen = false): Partial<typeof workItems.$inferInsert> {
  if (next === item.status) return {};
  const admin = leadsWork(actor) || requesterReopen;
  const now = new Date();
  if (item.type === "task") {
    // Open work completes in one step: to review for a developer, straight to done for the tech lead.
    const complete = admin ? ["in_review", "done"] : ["in_review"];
    const allowed: Record<string, string[]> = {
      todo: ["in_progress", "blocked", ...complete], in_progress: ["blocked", ...complete],
      blocked: ["in_progress", "todo", ...complete], in_review: admin ? ["done", "in_progress"] : [],
      done: admin ? ["in_progress"] : [],
    };
    if (!allowed[item.status]?.includes(next)) throw new AppError("That task state change is not allowed.");
    if (item.status === "in_review" && next === "in_progress" || item.status === "done") requireReason(reason);
    return {
      status: next as ItemRow["status"],
      ...(["in_progress", "in_review", "done"].includes(next) && !item.startedAt ? { startedAt: now } : {}),
      ...(next === "in_review" || next === "done" && item.status !== "in_review" ? { submittedAt: now } : {}),
      ...(next === "done" ? { completedAt: now } : {}),
      ...(item.status === "done" ? { completedAt: null, submittedAt: null, reopenCount: item.reopenCount + 1 } : {}),
      ...(item.status === "blocked" ? { blocker: null } : {}),
    };
  }
  const allowed: Record<string, string[]> = {
    open: ["in_progress", "fixed"], in_progress: ["fixed"],
    fixed: admin ? ["verified", "open"] : [], verified: admin ? ["open"] : [],
  };
  if (!allowed[item.status]?.includes(next)) throw new AppError("That bug state change is not allowed.");
  if (next === "open") requireReason(reason);
  return {
    status: next as ItemRow["status"],
    ...(next === "in_progress" && !item.startedAt ? { startedAt: now } : {}),
    ...(next === "fixed" ? { fixedAt: now } : {}),
    ...(next === "verified" ? { verifiedAt: now } : {}),
    ...(next === "open" ? { fixedAt: null, verifiedAt: null, reopenCount: item.reopenCount + 1 } : {}),
  };
}

/** Fields a ticket's owner may change. Estimates, owners, and projects stay with the tech lead because they change the score. */
const OWNER_FIELDS = new Set(["status", "blocker", "dueDate", "title", "description", "priority"]);

// Every change the server accepts has an entry in the shared table, so the demo and the server follow the same rules.
const ACTION_RULES: Record<DataAction["action"], readonly Capability[] | null> = ACTION_CAPABILITY;
/** Refuses a change this person's role cannot make, before anything is read. */
function assertAllowed(actor: Member, action: DataAction["action"]) {
  const needed = ACTION_RULES[action];
  if (needed && !mayDo(actor, action)) requireCapability(actor, needed[0]);
}
/**
 * Whether a person left anything behind: a Microsoft sign-in, requests, comments, files, tickets, leave, or any change
 * they made. Deleting their account would delete or orphan these, so such a person keeps their account with access turned off.
 */
async function hasHistory(tx: Tx, id: string): Promise<boolean> {
  const checks = await Promise.all([
    tx.select({ id: account.id }).from(account).where(and(eq(account.userId, id), eq(account.providerId, "microsoft"))).limit(1),
    tx.select({ id: activities.id }).from(activities).where(eq(activities.actorId, id)).limit(1),
    tx.select({ id: techRequests.id }).from(techRequests).where(eq(techRequests.requesterId, id)).limit(1),
    tx.select({ id: requestComments.id }).from(requestComments).where(eq(requestComments.authorId, id)).limit(1),
    tx.select({ id: attachments.id }).from(attachments).where(eq(attachments.uploadedById, id)).limit(1),
    tx.select({ id: workItems.id }).from(workItems).where(or(eq(workItems.assigneeId, id), eq(workItems.createdById, id))).limit(1),
    tx.select({ id: ticketRequests.id }).from(ticketRequests).where(eq(ticketRequests.requesterId, id)).limit(1),
    tx.select({ id: leaveRequests.id }).from(leaveRequests).where(eq(leaveRequests.requesterId, id)).limit(1),
    tx.select({ id: leaves.id }).from(leaves).where(eq(leaves.userId, id)).limit(1),
    tx.select({ userId: projectMembers.userId }).from(projectMembers).where(eq(projectMembers.userId, id)).limit(1),
  ]);
  return checks.some((rows) => rows.length > 0);
}
/** The actor's role as saved now. A role changed a moment ago applies to people changes already on their way. */
async function savedActor(tx: Tx, actor: Member): Promise<Member> {
  const [row] = await tx.select({ role: user.role, banned: user.banned }).from(user).where(eq(user.id, actor.id)).for("share");
  if (!row || row.banned) throw new AppError("This account is inactive. Ask an admin to turn it back on.", 403);
  const role = memberRole(row.role);
  if (!can(role, "people.manage")) throw new AppError("Only an admin or the tech lead can change people.", 403);
  return { ...actor, role };
}
async function savedRequester(tx: Tx, actor: Member): Promise<Member> {
  const [row] = await tx.select({ role: user.role, banned: user.banned, profile: memberProfiles }).from(user)
    .innerJoin(memberProfiles, eq(memberProfiles.userId, user.id)).where(eq(user.id, actor.id)).for("share");
  if (!row || row.role !== "requester" || row.banned || !row.profile.isActive) {
    throw new AppError("An active team membership is required.", 403);
  }
  return { ...actor, role: "requester", departmentId: row.profile.departmentId, isTeamLead: row.profile.isTeamLead };
}
/**
 * A person this actor may change, and the role they may give. An admin changes anyone. A tech lead changes developers and
 * project managers, and may make someone only a developer or a project manager. Nobody turns off or demotes themselves,
 * and the last active admin always stays, so the organisation is never locked out.
 */
function assertMayManage(actor: Member, current: string | null, next: string | undefined) {
  const allowed = manageableRoles(actor);
  if (current !== null && !allowed.includes(memberRole(current))) throw new AppError(`Only an admin can change ${aRole(memberRole(current))}.`, 403);
  if (next && !allowed.includes(next as Member["role"])) throw new AppError(`Only an admin can make someone ${aRole(next as Member["role"])}.`, 403);
}
async function assertAnotherAdmin(tx: Tx, leavingId: string) {
  const [other] = await tx.select({ id: user.id }).from(user).leftJoin(memberProfiles, eq(memberProfiles.userId, user.id))
    .where(and(eq(user.role, "admin"), ne(user.id, leavingId), sql`${user.banned} IS NOT TRUE`, sql`${memberProfiles.isActive} IS NOT FALSE`)).limit(1);
  if (!other) throw new AppError("Make someone else an admin first. The organisation always needs one active admin.");
}
/** The kinds of request people in other teams raise. */
const REQUESTER_KINDS: string[] = ["tool", "feature"];
const OPEN_TICKET = ["todo", "in_progress", "blocked"];

type ItemInput = Extract<DataAction, { action: "createItem" }> | (Omit<Extract<DataAction, { action: "createItem" }>, "action">);
/** Creates a ticket or bug after the same checks every path uses. An approved request passes its developer as the creator. */
async function insertItem(tx: Tx, actor: Member, input: ItemInput, origin: { createdById?: string; requestId?: string; techRequestId?: string } = {}) {
  const projectId = input.projectId ?? ADHOC_PROJECT_ID;
  await assertAssignee(tx, input.assigneeId);
  await assertProject(tx, projectId);
  await assertProjectOwner(tx, projectId, input.assigneeId);
  const task = input.type === "bug" ? await linkedTask(tx, input.taskId, projectId) : null;
  if (input.type === "task" && input.taskId) throw new AppError("Only a bug can link to a task.");
  const phaseId = input.phaseId === undefined ? task?.phaseId ?? null : input.phaseId;
  if (task && task.phaseId !== phaseId) throw new AppError("A linked bug must use its task's phase.");
  await assertPhase(tx, projectId, phaseId);
  const estimate = input.type === "task" ? input.estimateHours ?? 1 : 0;
  if (input.type === "task" && (estimate <= 0 || estimate > 80)) throw new AppError("Task estimates must be between 0.01 and 80 hours.");
  if (input.type === "bug" && input.estimateHours) throw new AppError("Bug fixes are included in the task estimate.");
  const [item] = await tx.insert(workItems).values({
    type: input.type, title: input.title, description: input.description ?? "", projectId, phaseId,
    assigneeId: input.assigneeId, createdById: origin.createdById ?? actor.id, status: input.type === "task" ? "todo" : "open",
    priority: input.priority ?? "medium", severity: input.severity ?? "normal",
    estimateHours: estimate, originalEstimateHours: estimate, dueDate: input.dueDate, originalDueDate: input.dueDate,
    taskId: input.type === "bug" ? input.taskId : null,
  }).returning();
  await audit(tx, actor, item.id, input.type === "task" ? "task.created" : "bug.reported", {
    estimateHours: estimate, dueDate: item.dueDate, assigneeId: item.assigneeId, severity: item.severity, taskId: item.taskId, projectId, phaseId,
    ...(origin.requestId ? { requestId: origin.requestId } : {}),
    ...(origin.techRequestId ? { techRequestId: origin.techRequestId } : {}),
  });
  return item;
}
/** Only an open ticket can get more hours, and a ticket holds at most 80. */
function assertExtendable(item: ItemRow, hours: number) {
  if (item.type !== "task" || !OPEN_TICKET.includes(item.status)) throw new AppError("Only an open ticket can get more time.");
  if (item.estimateHours + hours > 80) throw new AppError(`This ticket already has ${item.estimateHours} h. A ticket holds up to 80 h, so split the extra work into a new ticket.`);
}
/**
 * Adds the hours to the estimate. With a due date, the date moves by those working hours too.
 * The reason goes into the ticket's history.
 */
async function applyExtension(tx: Tx, actor: Member, item: ItemRow, hours: number, reasonCategory: string, reason: string, request?: typeof dueDateRequests.$inferSelect) {
  const to = item.dueDate ? dueDateAfterHours(item.dueDate, hours, await workCalendar(tx, item.assigneeId)) : null;
  const estimate = Math.round((item.estimateHours + hours) * 100) / 100;
  await tx.update(workItems).set({ dueDate: to, estimateHours: estimate, updatedAt: new Date() }).where(eq(workItems.id, item.id));
  // An approved request names who asked, so the history reads the same as a direct extension.
  await audit(tx, actor, item.id, item.dueDate ? "task.due_changed" : "task.hours_added", {
    from: item.dueDate, to, addedHours: hours, estimateFrom: item.estimateHours, estimateTo: estimate, reasonCategory,
    ...(request ? { requestId: request.id, requestedBy: request.requesterId, ...(hours !== request.hours ? { requestedHours: request.hours } : {}) } : {}),
  }, reason);
}
async function pendingDueDateRequest(tx: Tx, id: string) {
  const [request] = await tx.select().from(dueDateRequests).where(eq(dueDateRequests.id, id)).for("update");
  if (!request) throw new AppError("This request was not found.", 404);
  if (request.status !== "pending") throw new AppError("This request was already reviewed.", 409);
  return request;
}
/** A team a request can go to. Archived teams keep their old requests but take no new ones. */
async function activeDepartment(tx: Tx, id: string) {
  const [department] = await tx.select().from(departments).where(eq(departments.id, id)).for("share");
  if (!department || department.isArchived) throw new AppError("Choose a team from the list.");
  return department;
}
async function assertDepartmentNameFree(tx: Tx, name: string, exceptId?: string) {
  const [taken] = await tx.select({ id: departments.id }).from(departments)
    .where(and(sql`lower(${departments.name}) = lower(${name})`, exceptId ? ne(departments.id, exceptId) : undefined));
  if (taken) throw new AppError("A team with this name already exists.", 409);
}
async function assertNeededBy(tx: Tx, neededBy: string | null | undefined) {
  if (neededBy && neededBy < dateKey(new Date(), (await workCalendar(tx)).timezone)) throw new AppError("Pick today or a later date for when you need it.");
}
/** Open stages a role can act on, subject to the ticket’s queue and approvals. */
function openStages(actor: Member): TechRequestStatus[] {
  return can(actor, "requests.assign") ? ["new", "forwarded"] : ["new"];
}
async function helpdeskSettings(tx: Tx) {
  const [saved] = await tx.select({ value: settings.value }).from(settings).where(eq(settings.id, 1));
  return saved?.value ?? DEFAULT_SETTINGS;
}

function activeTicketType(config: typeof DEFAULT_SETTINGS, key?: string) {
  const type = ticketTypes(config).find((type) => type.key === key && type.active);
  if (!type) throw new AppError("Choose an active ticket type.");
  return type;
}

async function requiredProductLead(tx: Tx) {
  const lead = await productLead(tx);
  if (!lead) throw new AppError("The designated Tech lead is unavailable. Ask an admin to check the account.", 409);
  return lead;
}

async function queueOwner(tx: Tx, queue: TicketQueue) {
  const role = queue === "product" ? "project_manager" : "tech_lead";
  const [owner] = await tx.select({ id: user.id }).from(user).leftJoin(memberProfiles, eq(memberProfiles.userId, user.id))
    .where(and(eq(user.role, role), sql`${user.banned} IS NOT TRUE`, sql`${memberProfiles.isActive} IS NOT FALSE`))
    .orderBy(user.id).limit(1);
  return owner?.id ?? null;
}

function requireQueueAccess(actor: Member, request: typeof techRequests.$inferSelect) {
  if (heldByRequesterTeam(request)) {
    if (!isOrgAdmin(actor)) throw new AppError("This request was not found.", 404);
    throw new AppError("The requester’s team lead must review this ticket first.", 409);
  }
  if (!request.intake || isOrgAdmin(actor)) return;
  const queue = workingTicketQueue(request);
  if (actor.role !== (queue === "product" ? "project_manager" : "tech_lead") || (request.queueOwnerId && request.queueOwnerId !== actor.id)) {
    throw new AppError("This ticket belongs to another queue owner.", 403);
  }
}

function requireTechWorkReady(actor: Member, request: typeof techRequests.$inferSelect) {
  requireQueueAccess(actor, request);
  if (request.approvalDepartmentId && !request.departmentApprovedAt) {
    throw new AppError("The department that owns this tool must approve the ticket before Tech can complete or assign it.", 409);
  }
  if (request.intake?.forInput) throw new AppError("Send this ticket back to Product for approval before completing or assigning it.", 409);
  if (request.intake?.category === "query") throw new AppError("Answer the query or change its ticket type.", 409);
  if (request.intake?.queue === "product" && request.status !== "forwarded") {
    throw new AppError("This ticket needs to reach the Tech queue before it can be completed or assigned.", 409);
  }
}

async function reassignForInput(tx: Tx, actor: Member, request: typeof techRequests.$inferSelect, reason: string, attachmentIds?: string[]) {
  requireQueueAccess(actor, request);
  const intake = request.intake;
  if (!intake || !["new", "forwarded"].includes(request.status) || pendingApprovalDepartment(request)) {
    throw new AppError("This ticket is not ready to reassign.", 409);
  }
  requireReason(reason);
  const from = workingTicketQueue(request);
  const to = from === "tech" ? "product" : "tech";
  const returning = intake.forInput || intake.forProductInput;
  const owner = to === "tech" ? (await productLead(tx))?.id ?? await queueOwner(tx, "tech") : await queueOwner(tx, "product");
  if (!owner) throw new AppError(`No ${to === "tech" ? "Tech lead" : "Product manager"} is available for this ticket.`, 409);
  const now = new Date();
  await tx.update(techRequests).set({
    status: to === "tech" && intake.queue === "product" ? "forwarded" : "new",
    forwardedAt: to === "tech" && intake.queue === "product" ? request.forwardedAt ?? now : null,
    forwardedById: to === "tech" && intake.queue === "product" ? request.forwardedById ?? actor.id : null,
    queueOwnerId: owner,
    intake: { ...intake, forInput: !returning && to === "tech", forProductInput: !returning && to === "product" },
    updatedAt: now,
  }).where(eq(techRequests.id, request.id));
  await addRequestMessage(tx, actor, request.id, reason, true, attachmentIds);
  await audit(tx, actor, request.id, "tech_request.reassigned", { from, to });
  return owner;
}

const STAGE_MESSAGES: Record<TechRequestStatus, string> = {
  new: "This ticket is still in its first queue.",
  forwarded: "This ticket is already with Tech. Add a comment instead.",
  assigned: "This request is already assigned to a developer. Add a comment instead.",
  declined: "This request was declined. Add a comment instead.",
  answered: "This query has already been answered.",
  closed: "This ticket is closed.",
};
/** A request locked for a change, in one of the given stages. With `requesterId`, only that person's own request. */
async function openTechRequest(tx: Tx, id: string, stages: TechRequestStatus[], requesterId?: string) {
  const [request] = await tx.select().from(techRequests).where(eq(techRequests.id, id)).for("update");
  if (!request || (requesterId && request.requesterId !== requesterId)) throw new AppError("This request was not found.", 404);
  if (!stages.includes(request.status)) throw new AppError(STAGE_MESSAGES[request.status], 409);
  return request;
}
/** The fields of a request that differ from the patch. Unchanged values are left out, so the history shows real changes only. */
function requestChanges(request: typeof techRequests.$inferSelect, patch: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(patch).filter(([key, value]) => value !== undefined && request[key as keyof typeof request] !== value));
}
async function pendingRequest(tx: Tx, id: string) {
  const [request] = await tx.select().from(ticketRequests).where(eq(ticketRequests.id, id)).for("update");
  if (!request) throw new AppError("This request was not found.", 404);
  if (request.status !== "pending") throw new AppError("This request was already reviewed.", 409);
  return request;
}

export async function executeAction(actor: Member, action: DataAction): Promise<void> {
  assertAllowed(actor, action.action);
  // Files of a withdrawn request leave storage after its rows are gone.
  const removedObjects: string[] = [];
  // Emails are written with the change, and sent once it is saved.
  let queued = 0;
  await db.transaction(async (tx) => {
    const tell = async (event: NotifyEvent) => { queued += await notify(tx, actor, event); };
    switch (action.action) {
      case "createItem": {
        await insertItem(tx, actor, action);
        break;
      }
      case "createTickets": {
        const { assigneeIds, doneOn, title, description, projectId, phaseId, priority, estimateHours, dueDate } = action;
        let completedAt: Date | null = null;
        if (doneOn) {
          const calendar = await workCalendar(tx);
          if (doneOn > dateKey(new Date(), calendar.timezone)) throw new AppError("Work that is already done needs a date of today or earlier.");
          // Done at the end of that workday, or now if the workday has not ended yet.
          completedAt = creditedAt(doneOn, calendar.workdayEnd, calendar.timezone);
        }
        for (const assigneeId of assigneeIds) {
          const item = await insertItem(tx, actor, { type: "task", title, description, projectId, phaseId, priority, estimateHours, assigneeId, dueDate: doneOn ? null : dueDate });
          if (!completedAt) continue;
          await tx.update(workItems).set({ status: "done", startedAt: completedAt, submittedAt: completedAt, completedAt, updatedAt: new Date() }).where(eq(workItems.id, item.id));
          await audit(tx, actor, item.id, "task.completed", { from: "todo", to: "done", creditedHours: item.estimateHours, completedOn: completedAt.toISOString() });
        }
        break;
      }
      case "requestTicket": {
        if (leadsWork(actor)) throw new AppError("You add tickets directly. Requests are for developers.");
        const projectId = action.projectId ?? ADHOC_PROJECT_ID;
        const phaseId = action.phaseId ?? null;
        await assertAssignee(tx, actor.id);
        await assertProject(tx, projectId);
        await assertProjectOwner(tx, projectId, actor.id);
        await assertPhase(tx, projectId, phaseId);
        const [request] = await tx.insert(ticketRequests).values({
          requesterId: actor.id, title: action.title, description: action.description ?? "", note: action.note ?? "",
          projectId, phaseId, estimateHours: action.estimateHours, dueDate: action.dueDate ?? null, priority: action.priority ?? "medium",
        }).returning();
        await audit(tx, actor, request.id, "ticket_request.created", { estimateHours: request.estimateHours, projectId, phaseId, dueDate: request.dueDate });
        break;
      }
      case "approveTicketRequest": {
        const request = await pendingRequest(tx, action.id);
        const patch = action.patch ?? {};
        // The tech lead may adjust the request before approving. The ticket belongs to the developer who asked.
        const item = await insertItem(tx, actor, {
          type: "task", title: patch.title ?? request.title, description: request.description,
          projectId: patch.projectId ?? request.projectId, phaseId: patch.phaseId !== undefined ? patch.phaseId : patch.projectId && patch.projectId !== request.projectId ? null : request.phaseId,
          assigneeId: request.requesterId, priority: patch.priority ?? request.priority, estimateHours: patch.estimateHours ?? request.estimateHours,
          dueDate: patch.dueDate !== undefined ? patch.dueDate : request.dueDate,
        }, { createdById: request.requesterId, requestId: request.id });
        await tx.update(ticketRequests).set({ status: "approved", reviewedById: actor.id, reviewedAt: new Date(), reviewNote: action.note?.trim() || null, itemId: item.id }).where(eq(ticketRequests.id, request.id));
        const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => request[key as keyof typeof request] !== value));
        await audit(tx, actor, request.id, "ticket_request.approved", { itemId: item.id, changes }, action.note);
        break;
      }
      case "declineTicketRequest": {
        const request = await pendingRequest(tx, action.id);
        await tx.update(ticketRequests).set({ status: "declined", reviewedById: actor.id, reviewedAt: new Date(), reviewNote: action.reason }).where(eq(ticketRequests.id, request.id));
        await audit(tx, actor, request.id, "ticket_request.declined", {}, action.reason);
        break;
      }
      case "extendTicket": {
        const admin = leadsWork(actor);
        const [item] = await tx.select().from(workItems).where(eq(workItems.id, action.itemId)).for("update");
        if (!item || (!admin && item.assigneeId !== actor.id)) throw new AppError("This item was not found.", 404);
        assertExtendable(item, action.hours);
        if (admin) { await applyExtension(tx, actor, item, action.hours, action.reasonCategory, action.reason); break; }
        // A developer's extension waits for the tech lead. Nothing on the ticket changes until then.
        const [waiting] = await tx.select({ id: dueDateRequests.id }).from(dueDateRequests).where(and(eq(dueDateRequests.itemId, item.id), eq(dueDateRequests.status, "pending")));
        if (waiting) throw new AppError("An extension for this ticket already waits for approval.", 409);
        const [request] = await tx.insert(dueDateRequests).values({ itemId: item.id, requesterId: actor.id, fromDate: item.dueDate, fromEstimate: item.estimateHours, hours: action.hours, reasonCategory: action.reasonCategory, reason: action.reason }).returning();
        await audit(tx, actor, item.id, "task.due_change_requested", { requestId: request.id, from: item.dueDate, hours: action.hours, reasonCategory: action.reasonCategory }, action.reason);
        break;
      }
      case "approveDueDateRequest": {
        const request = await pendingDueDateRequest(tx, action.id);
        const [item] = await tx.select().from(workItems).where(eq(workItems.id, request.itemId)).for("update");
        if (!item || !OPEN_TICKET.includes(item.status)) throw new AppError("This ticket is no longer open. Decline the request instead.", 409);
        if (item.dueDate !== request.fromDate || item.estimateHours !== request.fromEstimate) throw new AppError("The ticket's date or estimate changed after this request. Decline it, and the developer can ask again.", 409);
        const hours = action.hours ?? request.hours;
        assertExtendable(item, hours);
        await applyExtension(tx, actor, item, hours, request.reasonCategory, request.reason, request);
        await tx.update(dueDateRequests).set({ status: "approved", approvedHours: hours, reviewedById: actor.id, reviewedAt: new Date(), reviewNote: action.note?.trim() || null }).where(eq(dueDateRequests.id, request.id));
        break;
      }
      case "declineDueDateRequest": {
        const request = await pendingDueDateRequest(tx, action.id);
        await tx.update(dueDateRequests).set({ status: "declined", reviewedById: actor.id, reviewedAt: new Date(), reviewNote: action.reason }).where(eq(dueDateRequests.id, request.id));
        await audit(tx, actor, request.itemId, "task.due_change_declined", { requestId: request.id, from: request.fromDate, hours: request.hours }, action.reason);
        break;
      }
      case "withdrawDueDateRequest": {
        const [request] = await tx.select().from(dueDateRequests).where(eq(dueDateRequests.id, action.id)).for("update");
        if (!request || request.requesterId !== actor.id) throw new AppError("This request was not found.", 404);
        if (request.status !== "pending") throw new AppError("This request was already reviewed.", 409);
        await tx.delete(dueDateRequests).where(eq(dueDateRequests.id, request.id));
        await audit(tx, actor, request.itemId, "task.due_change_withdrawn", { requestId: request.id, from: request.fromDate, hours: request.hours });
        break;
      }
      case "withdrawTicketRequest": {
        const [request] = await tx.select().from(ticketRequests).where(eq(ticketRequests.id, action.id)).for("update");
        if (!request || request.requesterId !== actor.id) throw new AppError("This request was not found.", 404);
        if (request.status !== "pending") throw new AppError("This request was already reviewed.", 409);
        await tx.delete(ticketRequests).where(eq(ticketRequests.id, request.id));
        break;
      }
      case "raiseProductTicket": {
        const lead = await requiredProductLead(tx);
        await assertNeededBy(tx, action.neededBy);
        let linkedTicket: string | undefined;
        if (action.linkedId) {
          const linked = await openTechRequest(tx, action.linkedId, ["new", "forwarded", "assigned"]);
          if (linked.intake?.queue !== "product" || !await canSeeRequest(tx, actor, linked)) throw new AppError("Choose a Product ticket.", 403);
          linkedTicket = "REQ-" + String(linked.sequence).padStart(3, "0");
        }
        // Product managers have no department on their profiles. Record the origin on the ticket.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7201204)`);
        let [team] = await tx.select().from(departments).where(sql`lower(${departments.name}) = 'product'`);
        if (!team) {
          const [last] = await tx.select().from(departments).orderBy(desc(departments.position)).limit(1);
          [team] = await tx.insert(departments).values({ name: "Product", position: (last?.position ?? -1) + 1 }).returning();
          await audit(tx, actor, team.id, "department.created", { name: team.name });
        }
        if (team.isArchived) throw new AppError("Ask an admin to restore the Product team.", 409);
        const intake = productIntake(action.task, linkedTicket);
        const [created] = await tx.insert(techRequests).values({
          id: action.id, departmentId: team.id, requesterId: actor.id, title: action.title, description: action.description,
          intake, category: action.task, priority: action.priority, tool: action.tool, neededBy: action.neededBy,
          status: "forwarded", forwardedAt: new Date(), forwardedById: actor.id, queueOwnerId: lead.id,
        }).onConflictDoNothing().returning({ id: techRequests.id });
        if (!created) throw new AppError("This ticket was already sent.", 409);
        await audit(tx, actor, action.id, "tech_request.created", { departmentId: team.id, subtype: intake.key, linkedTicket });
        await audit(tx, actor, action.id, "tech_request.forwarded", { owner: lead.name });
        await tell({ kind: "request.forwarded", requestId: action.id });
        break;
      }
      case "createTechRequest": {
        const legacyKind = action.category && REQUESTER_KINDS.includes(action.category) ? legacyTicketTypes[action.category] : undefined;
        const config = await helpdeskSettings(tx);
        const intake = activeTicketType(config, action.subtype ?? legacyKind);
        const tools = config.helpdeskTools ?? [];
        const project = action.projectId ? await assertProject(tx, action.projectId) : null;
        if (project?.isAdhoc) throw new AppError("Choose an active Tech project.");
        const tool = project ? catalogueToolForProject(tools, project.name) : tools.find(tool => tool.id === action.toolId);
        if (!project && action.toolId && !tool) throw new AppError("Choose a tool from the current catalogue.");
        if (needsDepartmentReview(intake) && !project && !tool && tools.some(tool => tool.owningDepartmentId)) {
          throw new AppError("Choose a Tech project or a tool from the catalogue so we can check who owns it.");
        }
        const priority = action.subtype || intake.category === "complaint" ? action.priority : "low";
        const toolName = project?.name ?? tool?.name ?? action.tool ?? "";
        if (action.subtype && !toolName && (intake.category === "complaint" ||
          ["q_howto", "q_data", "r_feature", "r_change", "r_access_tool", "r_access_planner", "r_data"].includes(intake.key))) {
          throw new AppError("Choose the project or tool for this ticket.");
        }
        const accountTeams = intake.key === "r_account" ? await tx.select({ name: departments.name }).from(departments).where(eq(departments.isArchived, false)) : [];
        const form = action.subtype ? validateTicketAnswers(ticketFields(intake, toolName, accountTeams.map(team => team.name), tool?.accessLevels), action.answers ?? {}) : null;
        if (form?.error) throw new AppError(form.error);
        // People raise requests for the team an admin put them in. Someone without a team waits until an admin sets it,
        // so nobody can choose a team and then read its requests.
        const requester = await savedRequester(tx, actor);
        const departmentId = requester.departmentId;
        if (!departmentId) throw new AppError("An admin needs to add you to your team before you can raise a request.", 403);
        if (action.departmentId && action.departmentId !== departmentId) throw new AppError("You raise requests for your own team only.");
        const [team] = await tx.select().from(departments).where(eq(departments.id, departmentId)).for("share");
        if (!team || team.isArchived) throw new AppError("Your team no longer takes requests. Ask an admin to move you to another team.");
        await assertNeededBy(tx, action.neededBy);
        if (action.id) {
          // The id the page chose must be new everywhere. Request and ticket history share one audit table, keyed by id.
          const [taken] = await tx.select({ id: techRequests.id }).from(techRequests).where(eq(techRequests.id, action.id));
          const [ticket] = taken ? [] : await tx.select({ id: workItems.id }).from(workItems).where(eq(workItems.id, action.id));
          if (taken || ticket) throw new AppError("This request was already sent.", 409);
        }
        const memberRequest = !requester.isTeamLead;
        const ticketIntake = { ...intake, queue: memberRequest ? "product" as const : intake.queue,
          ...(form ? { form: { subtype: intake.key, category: intake.category, answers: form.answers, ...(tool?.accessLevels?.length ? { accessLevels: tool.accessLevels } : {}) } } : {}) };
        const [request] = await tx.insert(techRequests).values({
          ...(action.id ? { id: action.id } : {}), requesterId: actor.id, departmentId, title: action.title, description: action.description,
          category: legacyCategory(intake),
          intake: ticketIntake,
          teamApprovalStatus: memberRequest ? "pending" : null,
          queueOwnerId: memberRequest ? null : await queueOwner(tx, intake.queue),
          tool: (toolName || String(form?.answers.toolName ?? "")).slice(0, 120), toolId: tool?.id,
          approvalDepartmentId: needsDepartmentReview(intake) && tool?.owningDepartmentId !== departmentId ? tool?.owningDepartmentId ?? null : null,
          priority, neededBy: action.neededBy,
        }).returning();
        await audit(tx, actor, request.id, "tech_request.created", { departmentId: request.departmentId, category: request.category, priority: request.priority, neededBy: request.neededBy, subtype: intake.key, queue: ticketIntake.queue });
        await tell({ kind: "request.created", requestId: request.id });
        break;
      }
      case "updateTechRequest":
      case "editTechRequest": {
        // A requester changes their own request while a project manager has it. The tech side corrects it until it is assigned.
        const own = action.action === "updateTechRequest";
        const request = await openTechRequest(tx, action.id, own ? ["new"] : openStages(actor), own ? actor.id : undefined);
        if (!own) requireQueueAccess(actor, request);
        const patch = action.patch;
        if (request.intake) {
          if (patch.departmentId && patch.departmentId !== request.departmentId) throw new AppError("A helpdesk ticket stays with the team that raised it.");
          const accessForm = ["r_access_tool", "r_access_planner"].includes(request.intake.form?.subtype ?? "");
          if ((request.toolId || accessForm) && patch.tool !== undefined && patch.tool !== request.tool) throw new AppError("The selected tool is fixed for this ticket.");
          if (patch.category && patch.category !== request.category) throw new AppError("Use Change ticket type to move this ticket.");
          if (own && request.intake.category !== "complaint" && patch.priority && patch.priority !== request.priority) throw new AppError("The queue owner sets ticket priority.");
          if (own && (request.productApprovedAt || request.departmentApprovedAt || request.teamApprovalStatus === "approved")) throw new AppError("This ticket was already approved. Add a comment instead.", 409);
          if (request.intake.category === "complaint" && patch.tool === "") throw new AppError("Enter the tool or system where the problem happened.");
        }
        if (own && patch.category && patch.category !== request.category && !REQUESTER_KINDS.includes(patch.category)) throw new AppError("Choose New tool or New feature.");
        // A requester's request stays with their team. A project manager or the tech lead may move it to the right team.
        if (own && patch.departmentId && patch.departmentId !== request.departmentId) throw new AppError("You raise requests for your own team only.");
        if (patch.departmentId && patch.departmentId !== request.departmentId) await activeDepartment(tx, patch.departmentId);
        if (patch.neededBy !== undefined && patch.neededBy !== request.neededBy) await assertNeededBy(tx, patch.neededBy);
        const changes = requestChanges(request, patch);
        if (action.answers) {
          const intake = request.intake;
          if (!intake?.form || request.status !== "new" || request.productApprovedAt || request.departmentApprovedAt) {
            throw new AppError("This ticket’s answers can no longer be changed.", 409);
          }
          const original = intake.form;
          const teams = original.subtype === "r_account" ? await tx.select({ name: departments.name }).from(departments).where(eq(departments.isArchived, false)) : [];
          const names = teams.map(team => team.name);
          if (typeof original.answers.department === "string") names.push(original.answers.department);
          const result = validateTicketAnswers(ticketFields({ key: original.subtype, category: original.category }, request.tool, names, original.accessLevels), action.answers);
          if (result.error) throw new AppError(result.error);
          if (!sameTicketAnswers(result.answers, original.answers)) {
            changes.intake = { ...intake, form: { ...original, answers: result.answers } };
            if (original.subtype === "r_tool") changes.tool = String(result.answers.toolName ?? "");
          }
        }
        if (!Object.keys(changes).length) break;
        await tx.update(techRequests).set({ ...changes, updatedAt: new Date() }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.updated", { changes: Object.keys(changes), ...(own ? {} : { by: actor.role }) });
        break;
      }
      case "withdrawTechRequest": {
        const request = await openTechRequest(tx, action.id, ["new"], actor.id);
        if (request.productApprovedAt || request.departmentApprovedAt || request.teamApprovalStatus === "approved") throw new AppError("This ticket was already approved. Add a comment instead.", 409);
        const files = await tx.select({ objectKey: attachments.objectKey }).from(attachments).where(eq(attachments.requestId, request.id));
        removedObjects.push(...files.map((file) => file.objectKey));
        await tx.delete(techRequests).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.withdrawn", { title: request.title, teamApprovalStatus: request.teamApprovalStatus });
        break;
      }
      case "followHelpdeskTicket": {
        const [request] = await tx.select().from(techRequests).where(eq(techRequests.id, action.id)).for("share");
        if (!request || !(await canSeeRequest(tx, actor, request))) throw new AppError("This ticket was not found.", 404);
        const follower = { userId: actor.id, requestId: request.id };
        if (action.follow) await tx.insert(ticketFollowers).values(follower).onConflictDoNothing();
        else await tx.delete(ticketFollowers).where(and(eq(ticketFollowers.requestId, request.id), eq(ticketFollowers.userId, actor.id)));
        break;
      }
      case "mergeHelpdeskTicket": {
        if (action.id === action.mainId) throw new AppError("Choose a different ticket.");
        const tickets = await tx.select().from(techRequests).where(inArray(techRequests.id, [action.id, action.mainId]))
          .orderBy(techRequests.id).for("update");
        const source = tickets.find(ticket => ticket.id === action.id);
        const main = tickets.find(ticket => ticket.id === action.mainId);
        if (!source || !main || !(await canSeeRequest(tx, actor, source)) || !(await canSeeRequest(tx, actor, main))) {
          throw new AppError("One of these tickets was not found.", 404);
        }
        if (!["new", "forwarded"].includes(source.status) || !["new", "forwarded", "assigned"].includes(main.status)
          || pendingApprovalDepartment(source) || heldByRequesterTeam(main)) {
          throw new AppError("Choose two open tickets that have cleared team approval. Assigned work cannot be merged.", 409);
        }
        const sameTeam = source.departmentId === main.departmentId;
        const requesterCanSee = sameTeam;
        const key = `REQ-${String(main.sequence).padStart(3, "0")}`;
        const now = new Date();
        await tx.update(techRequests).set({ status: "declined", duplicateOf: requesterCanSee ? key : "restricted", reviewedAt: now,
          reviewedById: actor.id, reviewNote: sameTeam ? `Merged into ${key}.` : "Merged into a related ticket.", updatedAt: now })
          .where(eq(techRequests.id, source.id));
        const followers = await tx.select({ userId: ticketFollowers.userId }).from(ticketFollowers).where(eq(ticketFollowers.requestId, source.id));
        await tx.insert(ticketFollowers).values([...new Set([source.requesterId, ...followers.map(row => row.userId)])]
          .map(userId => ({ userId, requestId: main.id }))).onConflictDoNothing();
        await audit(tx, actor, source.id, "tech_request.merged", { mainId: main.id, sameTeam });
        await tell({ kind: "request.duplicate", requestId: source.id, mainKey: sameTeam ? key : undefined });
        break;
      }
      case "reassignHelpdeskTicket": {
        const request = await openTechRequest(tx, action.id, ["new", "forwarded"]);
        const owner = await reassignForInput(tx, actor, request, action.reason, action.attachmentIds);
        await tell({ kind: "request.reassigned", requestId: request.id, owner, reason: action.reason });
        break;
      }
      case "parkProductRequest": {
        const request = await openTechRequest(tx, action.id, ["new"]);
        requireQueueAccess(actor, request);
        if (request.intake?.queue !== "product" || request.intake.category !== "request" || request.productApprovedAt) {
          throw new AppError("You can only park a Product request during approval.", 409);
        }
        const now = new Date();
        const calendar = await workCalendar(tx);
        const date = action.month ? `${action.month}-01` : null;
        if (date && date <= dateKey(now, calendar.timezone)) throw new AppError("Choose a future review month.");
        await tx.update(techRequests).set({ parkedUntil: date, updatedAt: now }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, date ? "tech_request.parked" : "tech_request.unparked", {});
        break;
      }
      case "approveProductRequest": {
        const request = await openTechRequest(tx, action.id, ["new"]);
        requireQueueAccess(actor, request);
        if (request.parkedUntil && request.parkedUntil > dateKey(new Date(), (await workCalendar(tx)).timezone)) {
          throw new AppError("Bring this request back to approval before approving it.", 409);
        }
        if (request.intake?.queue !== "product" || request.intake.category !== "request" || request.productApprovedAt) {
          throw new AppError("This ticket is not waiting for Product approval.", 409);
        }
        if (needsCostApproval(request.intake) && !action.costApproved) throw new AppError("Record cost approval before approving this ticket.");
        if (action.smallChange && (!canFastTrackChange(request.intake) || !action.priority)) {
          throw new AppError("Choose a priority to send a small change to Tech.");
        }
        const now = new Date();
        await tx.update(techRequests).set({ productApprovedAt: now, updatedAt: now, ...(action.smallChange ? {
          status: "forwarded", forwardedById: actor.id, forwardedAt: now, queueOwnerId: (await productLead(tx))?.id ?? await queueOwner(tx, "tech"), priority: action.priority,
        } : {}) }).where(eq(techRequests.id, request.id));
        await tx.insert(requestComments).values({ requestId: request.id, authorId: actor.id, body: action.note, internal: true });
        await audit(tx, actor, request.id, "tech_request.product_approved", { smallChange: !!action.smallChange, ...(action.costApproved ? { costApproved: true } : {}) });
        if (action.smallChange) await tell({ kind: "request.forwarded", requestId: request.id });
        break;
      }
      case "decideDepartmentApproval": {
        const reviewer = isOrgAdmin(actor) ? await savedActor(tx, actor) : await savedRequester(tx, actor);
        const request = await openTechRequest(tx, action.id, ["new", "forwarded"]);
        const approvingTeam = pendingApprovalDepartment(request);
        if (!approvingTeam) throw new AppError("This ticket is no longer waiting for team approval.", 409);
        if (!isOrgAdmin(reviewer) && (!can(reviewer, "department.lead") || reviewer.departmentId !== approvingTeam || reviewer.id === request.requesterId)) {
          throw new AppError("Only a lead of the team reviewing this ticket can approve or decline it.", 403);
        }
        const ownTeam = request.teamApprovalStatus === "pending";
        const now = new Date();
        if (action.approved) {
          await tx.update(techRequests).set({ updatedAt: now, ...(ownTeam
            ? { teamApprovalStatus: "approved", queueOwnerId: await queueOwner(tx, "product") }
            : { departmentApprovedAt: now }) }).where(eq(techRequests.id, request.id));
          await audit(tx, actor, request.id, ownTeam ? "tech_request.team_approved" : "tech_request.department_approved", {});
          await tell({ kind: ownTeam ? "request.team_approved" : "request.department_approved", requestId: request.id });
        } else {
          requireReason(action.reason);
          const reason = action.reason!;
          await tx.update(techRequests).set({ status: "declined", reviewedById: actor.id, reviewedAt: now, reviewNote: reason, updatedAt: now,
            ...(ownTeam ? { teamApprovalStatus: "declined" } : {}) }).where(eq(techRequests.id, request.id));
          await audit(tx, actor, request.id, "tech_request.declined", { by: actor.role }, reason);
          await tell({ kind: "request.declined", requestId: request.id, reason });
        }
        break;
      }
      case "answerQuery": {
        const request = await openTechRequest(tx, action.id, ["new", "forwarded"]);
        requireQueueAccess(actor, request);
        if (request.intake?.category !== "query") throw new AppError("Only queries can be answered.", 409);
        const comment = await addRequestMessage(tx, actor, request.id, action.body, false, action.attachmentIds);
        await tx.update(techRequests).set({ status: "answered", resolvedAt: new Date(), updatedAt: new Date(), conversation: { ...request.conversation, waiting: undefined } }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.answered", {});
        await tell({ kind: "request.resolved", requestId: request.id, commentId: comment.id });
        break;
      }
      case "respondToAnswer": {
        // Item updates lock the work item before its source ticket. Use the same order when reopening.
        const [origin] = await tx.select({ itemId: techRequests.itemId }).from(techRequests)
          .where(and(eq(techRequests.id, action.id), eq(techRequests.requesterId, actor.id)));
        const [item] = origin?.itemId && !action.accepted
          ? await tx.select().from(workItems).where(eq(workItems.id, origin.itemId)).for("update") : [];
        const request = await openTechRequest(tx, action.id, ["answered"], actor.id);
        const now = new Date();
        if (!request.resolvedAt || now.getTime() - request.resolvedAt.getTime() >= 48 * 60 * 60 * 1000) {
          throw new AppError("The 48-hour review window has ended. Raise a new ticket if you still need help.", 409);
        }
        if (!action.accepted) {
          if (!action.reason || !action.note) throw new AppError("Pick a reason and explain what is still wrong.");
          await addRequestMessage(tx, actor, request.id, `${action.reason} — ${action.note}`, false, action.attachmentIds);
          if (request.itemId) {
            if (!item || request.itemId !== item.id || !["done", "verified"].includes(item.status)) {
              throw new AppError("The work state changed. Reload the ticket and try again.", 409);
            }
            await assertProject(tx, item.projectId);
            await assertAssignee(tx, item.assigneeId);
            await assertProjectOwner(tx, item.projectId, item.assigneeId);
            const change = statusChange(item, item.type === "bug" ? "open" : "in_progress", actor, action.note, true);
            await tx.update(workItems).set({ ...change, status: "in_progress", updatedAt: now }).where(eq(workItems.id, item.id));
            await audit(tx, actor, item.id, `${item.type}.reopened`, { from: item.status, to: "in_progress" }, action.note);
          }
        }
        await tx.update(techRequests).set({
          status: action.accepted ? "closed" : item ? "assigned" : request.forwardedAt ? "forwarded" : "new",
          reviewedAt: item ? now : null,
          resolvedAt: action.accepted ? request.resolvedAt : null, updatedAt: now,
        }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, action.accepted ? "tech_request.closed" : "tech_request.reopened", {});
        if (!action.accepted) await tell({ kind: "request.reopened", requestId: request.id });
        break;
      }
      case "rerouteTicket": {
        const request = await openTechRequest(tx, action.id, ["new", "forwarded"]);
        requireQueueAccess(actor, request);
        const config = await helpdeskSettings(tx);
        const intake = activeTicketType(config, action.subtype);
        const tool = config.helpdeskTools?.find(tool => tool.id === request.toolId);
        if (needsDepartmentReview(intake) && !tool && config.helpdeskTools?.some(tool => tool.owningDepartmentId)) {
          throw new AppError("A catalogue tool is required for this ticket type.");
        }
        if (request.intake?.key === intake.key && request.intake?.queue === intake.queue && request.intake?.category === intake.category) break;
        await tx.update(techRequests).set({
          intake: { ...intake, form: request.intake?.form }, category: legacyCategory(intake), queueOwnerId: await queueOwner(tx, intake.queue), status: "new",
          forwardedAt: null, forwardedById: null, productApprovedAt: null, plan: null, planShared: null,
          approvalDepartmentId: needsDepartmentReview(intake) && tool?.owningDepartmentId !== request.departmentId ? tool?.owningDepartmentId ?? null : null,
          departmentApprovedAt: null, priority: intake.category === "complaint" ? request.priority : "low", updatedAt: new Date(),
        }).where(eq(techRequests.id, request.id));
        const [comment] = await tx.insert(requestComments).values({
          requestId: request.id, authorId: actor.id, body: `Moved to ${intake.label}. ${action.reason}`, internal: false,
        }).returning();
        await audit(tx, actor, request.id, "tech_request.rerouted", { from: request.intake?.key ?? request.category, to: intake.key }, action.reason);
        await tell({ kind: "request.created", requestId: request.id });
        await tell({ kind: "request.commented", requestId: request.id, commentId: comment.id });
        break;
      }
      case "forwardTechRequest": {
        const request = await openTechRequest(tx, action.id, ["new"]);
        requireQueueAccess(actor, request);
        if (action.forInput) {
          if (actor.role !== "project_manager" || request.intake?.queue !== "product" || request.intake.fromProduct) {
            throw new AppError("Only a Product manager can send a Product ticket for input.", 403);
          }
          requireReason(action.note);
        } else if (request.intake && !request.intake.fromProduct) {
          if (request.intake.queue !== "product" || request.intake.category === "query") {
            throw new AppError("Change the ticket type to move this ticket to another queue.", 409);
          }
          if (request.intake.category === "request" && (!request.productApprovedAt || !request.planShared?.confirmedAt)) {
            throw new AppError("Record Product approval and get the requester to confirm the plan before sending this ticket to Tech.", 409);
          }
        }
        const now = new Date();
        const priority = action.priority && action.priority !== request.priority ? { priority: action.priority } : {};
        const lead = action.forInput || request.intake?.fromProduct ? await requiredProductLead(tx) : await productLead(tx);
        await tx.update(techRequests).set({
          status: "forwarded", forwardedById: actor.id, forwardedAt: now, updatedAt: now,
          queueOwnerId: lead?.id ?? await queueOwner(tx, "tech"), ...priority,
          ...(action.forInput && request.intake ? { intake: { ...request.intake, forInput: true } } : {}),
        }).where(eq(techRequests.id, request.id));
        // A note for the tech lead stays on the tech side.
        const note = action.note?.trim();
        if (note || action.attachmentIds?.length) await addRequestMessage(tx, actor, request.id, note ?? "", true, action.attachmentIds);
        await audit(tx, actor, request.id, "tech_request.forwarded", { owner: lead?.name, ...(priority.priority ? { priorityFrom: request.priority, priorityTo: priority.priority } : {}) }, note);
        await tell({ kind: "request.forwarded", requestId: request.id, note });
        break;
      }
      case "returnTechRequest": {
        const request = await openTechRequest(tx, action.id, ["forwarded"]);
        requireQueueAccess(actor, request);
        const now = new Date();
        const [sender] = request.forwardedById ? await tx.select({ id: user.id }).from(user)
          .innerJoin(memberProfiles, eq(memberProfiles.userId, user.id))
          .where(and(eq(user.id, request.forwardedById), eq(user.role, "project_manager"),
            eq(memberProfiles.isActive, true), sql`${user.banned} IS NOT TRUE`)) : [];
        await tx.update(techRequests).set({
          status: "new", forwardedById: null, forwardedAt: null, updatedAt: now,
          queueOwnerId: sender?.id ?? await queueOwner(tx, "product"),
          ...(request.intake?.forInput ? { intake: { ...request.intake, forInput: false } } : {}),
        }).where(eq(techRequests.id, request.id));
        await addRequestMessage(tx, actor, request.id, action.reason, true, action.attachmentIds);
        await audit(tx, actor, request.id, "tech_request.returned", { forwardedById: request.forwardedById }, action.reason);
        await tell({ kind: "request.returned", requestId: request.id, reason: action.reason });
        break;
      }
      case "assignTechRequest": {
        const request = await openTechRequest(tx, action.id, ["new", "forwarded"]);
        requireTechWorkReady(actor, request);
        const ticket = action.type === "task";
        // The request's details become the work's description. The link back shows who asked and for which team.
        const item = await insertItem(tx, actor, {
          type: action.type, title: action.title, description: ticketWorkDescription(request.description, request.intake, request.tool), projectId: action.projectId, phaseId: action.phaseId,
          assigneeId: action.assigneeId, priority: action.priority ?? request.priority, severity: ticket ? undefined : action.severity,
          estimateHours: ticket ? action.estimateHours : undefined, dueDate: ticket ? action.dueDate ?? null : null,
        }, { techRequestId: request.id });
        const now = new Date();
        await tx.update(techRequests).set({ status: "assigned", itemId: item.id, reviewedById: actor.id, reviewedAt: now, reviewNote: action.note?.trim() || null, updatedAt: now }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.assigned", { itemId: item.id, type: item.type, assigneeId: item.assigneeId, skippedReview: !request.intake && request.status === "new" }, action.note);
        await tell({ kind: "request.assigned", requestId: request.id, note: action.note?.trim() || undefined });
        break;
      }
      case "completeTechRequest": {
        const request = await openTechRequest(tx, action.id, ["new", "forwarded"]);
        requireTechWorkReady(actor, request);
        const review = request.intake?.queue === "tech" && !request.intake.fromProduct;
        const now = new Date();
        await tx.update(techRequests).set({ status: review ? "answered" : "closed", resolvedAt: review ? now : null, updatedAt: now,
          conversation: { ...request.conversation, waiting: undefined } })
          .where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.completed", {});
        await tell({ kind: review ? "request.resolved" : "request.done", requestId: request.id });
        break;
      }
      case "raiseRequestAgain": {
        const original = await openTechRequest(tx, action.id, ["declined", "closed"], actor.id);
        if (!original.intake) throw new AppError("Raise a new ticket with the details of this request.");
        if (original.raisedAgainAs || (original.invalid && original.raisedAgainFrom)) {
          throw new AppError("This ticket cannot be raised again.", 409);
        }
        const profile = await savedRequester(tx, actor);
        if (profile.departmentId !== original.departmentId) throw new AppError("Raise a new ticket for your current team.", 409);
        const config = await helpdeskSettings(tx);
        const type = activeTicketType(config, original.intake.key);
        const key = `REQ-${String(original.sequence).padStart(3, "0")}`;
        const pending = !profile.isTeamLead;
        const [copy] = await tx.insert(techRequests).values({
          requesterId: actor.id, departmentId: original.departmentId, title: action.title ?? original.title,
          description: `${action.description ?? original.description}\n\nWhat's new: ${action.note}`, category: original.category,
          tool: original.tool, toolId: original.toolId, priority: original.priority,
          intake: { ...original.intake, ...type, forInput: false, queue: pending ? "product" : type.queue, linkedTicket: key },
          teamApprovalStatus: pending ? "pending" : null, queueOwnerId: pending ? null : await queueOwner(tx, type.queue),
          approvalDepartmentId: original.approvalDepartmentId, raisedAgainFrom: key,
        }).returning();
        const newKey = `REQ-${String(copy.sequence).padStart(3, "0")}`;
        await tx.update(techRequests).set({ raisedAgainAs: newKey }).where(eq(techRequests.id, original.id));
        await audit(tx, actor, original.id, "tech_request.raised_again", {});
        await audit(tx, actor, copy.id, "tech_request.created", { linkedTicket: key });
        await tell({ kind: "request.created", requestId: copy.id });
        break;
      }
      case "declineTechRequest": {
        const request = await openTechRequest(tx, action.id, openStages(actor));
        requireQueueAccess(actor, request);
        const now = new Date();
        const stage = request.intake?.category === "query" ? "Query"
          : request.status === "forwarded" || request.intake?.queue === "tech" ? "Tech" : !request.productApprovedAt ? "Approval"
            : request.planShared ? "Discussion" : "Ideation";
        await tx.update(techRequests).set({ status: "declined", invalid: !!action.invalid, reviewedById: actor.id, reviewedAt: now, reviewNote: action.reason, updatedAt: now }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, action.invalid ? "tech_request.invalid" : "tech_request.declined", { by: actor.role, stage }, action.reason);
        await tell({ kind: action.invalid ? "request.invalid" : "request.declined", requestId: request.id, reason: action.reason });
        break;
      }
      case "addRequestComment": {
        const [request] = await tx.select().from(techRequests).where(eq(techRequests.id, action.requestId)).for("update");
        if (!request || !(await canSeeRequest(tx, actor, request))) throw new AppError("This request was not found.", 404);
        const mode = action.mode ?? (action.internal ? "internal" : "reply");
        if (action.assign) {
          if (!["reply", "internal"].includes(mode) || action.review) throw new AppError("Use a handover note to reassign this ticket.");
          const owner = await reassignForInput(tx, actor, request, action.body, action.attachmentIds);
          await tell({ kind: "request.reassigned", requestId: request.id, owner, reason: action.body });
          break;
        }
        const internal = mode === "internal";
        if (internal && actor.role === "requester") throw new AppError("Your comments are for everyone on the request.", 403);

        const now = new Date();
        const conversation = { ...request.conversation };
        if (mode === "info" || mode === "approval") {
          if (!["new", "forwarded", "assigned"].includes(request.status)) throw new AppError("This ticket is no longer open for review.", 409);
          requireQueueAccess(actor, request);
          if (!["project_manager", "tech_lead", "admin"].includes(actor.role)) throw new AppError("Only Product or Tech can send this message.", 403);
          if (!action.body) throw new AppError("Write a message for the requester.");
          if (mode === "approval" && !action.attachmentIds?.length) throw new AppError("Attach at least one file for approval.");
          if (mode === "info" && conversation.waiting) throw new AppError("This ticket is already waiting for more information.", 409);
        }
        if (action.review) {
          if (mode !== "reply" || actor.id !== request.requesterId) throw new AppError("Only the requester can review these files.", 403);
          if (conversation.approval?.state !== "waiting" || conversation.approval.messageId !== action.review.messageId) {
            throw new AppError("This approval is no longer waiting. Open the latest files and try again.", 409);
          }
          if (!action.review.approved && !action.body) throw new AppError("Tell the team what needs to change.");
        }

        const body = action.review?.approved ? "Approved the shared files." : action.body;
        const comment = await addRequestMessage(tx, actor, request.id, body, internal, action.attachmentIds);
        if (mode === "info") {
          const calendar = await workCalendar(tx);
          const minutes = (time: string) => {
            const [hour, minute] = time.split(":").map(Number);
            return hour * 60 + minute;
          };
          const hours = (minutes(calendar.workdayEnd) - minutes(calendar.workdayStart)) / 60;
          conversation.waiting = { messageId: comment.id, reminderAt: addWorkingHours(now, hours, calendar).toISOString() };
          await audit(tx, actor, request.id, "tech_request.info_requested", {});
        } else if (mode === "approval") {
          conversation.approval = { messageId: comment.id, state: "waiting" };
          await audit(tx, actor, request.id, "tech_request.files_shared", {});
        } else if (mode === "reply" && actor.id === request.requesterId && conversation.waiting) {
          delete conversation.waiting;
          await audit(tx, actor, request.id, "tech_request.info_received", {});
        }
        if (action.review) {
          conversation.approval = { messageId: action.review.messageId, state: action.review.approved ? "approved" : "changes", responseId: comment.id };
          await audit(tx, actor, request.id, "tech_request.files_reviewed", { approved: action.review.approved });
        }
        await tx.update(techRequests).set({ conversation, updatedAt: now }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.commented", { commentId: comment.id, internal });
        const mentionIds = [...new Set(action.mentions)].filter(id => id !== actor.id);
        const participants = mentionIds.length ? await tx.selectDistinct({ id: requestComments.authorId }).from(requestComments)
          .where(and(eq(requestComments.requestId, request.id), inArray(requestComments.authorId, mentionIds),
            actor.role === "requester" ? eq(requestComments.internal, false) : undefined)) : [];
        const allowedMentions = new Set([request.requesterId, request.queueOwnerId, ...participants.map(person => person.id)]);
        if (request.itemId && mentionIds.length) {
          const [work] = await tx.select({ assigneeId: workItems.assigneeId }).from(workItems).where(eq(workItems.id, request.itemId));
          if (work) allowedMentions.add(work.assigneeId);
        }
        await tell({ kind: "request.commented", requestId: request.id, commentId: comment.id, mode,
          mentions: mentionIds.filter(id => allowedMentions.has(id) && (!internal || id !== request.requesterId)) });
        break;
      }
      case "savePlan":
      case "sharePlan": {
        // Project managers and the tech lead keep the plan while the request is open. Saving keeps a draft only they see.
        // Sending makes the next version, which the requester reads and can confirm. Every version stays in the history.
        const [request] = await tx.select().from(techRequests).where(eq(techRequests.id, action.id)).for("update");
        if (!request) throw new AppError("This request was not found.", 404);
        if (request.status === "declined") throw new AppError("This request was declined. Add a comment instead.", 409);
        if (request.status === "closed") throw new AppError("This ticket is closed. Add a comment instead.", 409);
        if (request.intake) {
          requireQueueAccess(actor, request);
          if (request.intake.queue !== "product" || request.intake.category !== "request" || !request.productApprovedAt || request.status !== "new") {
            throw new AppError("The plan is available after Product approval and before handoff to Tech.", 409);
          }
        }
        const plan = { features: action.plan.features, timeline: [...action.plan.timeline].sort((a, b) => a.date.localeCompare(b.date)), notes: action.plan.notes };
        const now = new Date();
        if (action.action === "savePlan") {
          await tx.update(techRequests).set({ plan, updatedAt: now }).where(eq(techRequests.id, request.id));
          await audit(tx, actor, request.id, "tech_request.plan_saved", { features: plan.features.length, timeline: plan.timeline.length });
          break;
        }
        if (!plan.features.length && !plan.timeline.length && !plan.notes) throw new AppError("Add a feature, a timeline step, or a note before you send the plan.");
        const [lastPlan] = !request.planShared ? await tx.select({
          version: sql<number>`coalesce(max((${activities.payload}->>'version')::int), 0)`,
        }).from(activities).where(and(eq(activities.entityId, request.id), eq(activities.action, "tech_request.plan_shared"))) : [];
        const version = (request.planShared?.version ?? lastPlan?.version ?? 0) + 1;
        const message = action.message?.trim() || undefined;
        const planShared = { ...plan, version, sharedAt: now.toISOString(), sharedById: actor.id, sharedByName: actor.name, confirmedAt: null, confirmedById: null };
        await tx.update(techRequests).set({ plan, planShared, updatedAt: now }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.plan_shared", { version, plan }, message);
        await tell({ kind: "plan.shared", requestId: request.id, version, message });
        break;
      }
      case "confirmPlan": {
        const [request] = await tx.select().from(techRequests).where(eq(techRequests.id, action.id)).for("update");
        if (!request || request.requesterId !== actor.id) throw new AppError("This request was not found.", 404);
        const shared = request.planShared;
        if (!shared) throw new AppError("There is no plan to confirm yet.", 409);
        // Only the version the requester read. A newer one arrived meanwhile needs reading first.
        if (shared.version !== action.version) throw new AppError("A newer version of the plan arrived. Read it before you confirm.", 409);
        if (shared.confirmedAt) break;
        await tx.update(techRequests).set({ planShared: { ...shared, confirmedAt: new Date().toISOString(), confirmedById: actor.id }, updatedAt: new Date() }).where(eq(techRequests.id, request.id));
        await audit(tx, actor, request.id, "tech_request.plan_confirmed", { version: shared.version });
        await tell({ kind: "plan.confirmed", requestId: request.id, version: shared.version });
        break;
      }
      case "updateMyPreferences": {
        await tx.insert(memberProfiles).values({ userId: actor.id, emailNotifications: action.emailNotifications })
          .onConflictDoUpdate({ target: memberProfiles.userId, set: { emailNotifications: action.emailNotifications } });
        break;
      }
      case "deleteRequestComment": {
        const [comment] = await tx.select().from(requestComments).where(eq(requestComments.id, action.id));
        const [request] = comment ? await tx.select().from(techRequests).where(eq(techRequests.id, comment.requestId)).for("update") : [];
        if (!comment || !request || !(await canSeeRequest(tx, actor, request)) || (comment.internal && actor.role === "requester")) throw new AppError("This comment was not found.", 404);
        // People remove their own words. The tech lead can also remove anything posted by mistake.
        if (comment.authorId !== actor.id && !leadsWork(actor)) throw new AppError("You can remove only your own comments.", 403);
        if (request.conversation?.waiting?.messageId === comment.id || request.conversation?.approval?.messageId === comment.id) {
          throw new AppError("This message records a request for information or approval and must stay in the conversation.", 409);
        }
        const files = await tx.select({ objectKey: attachments.objectKey }).from(attachments).where(eq(attachments.commentId, comment.id));
        removedObjects.push(...files.map(file => file.objectKey));
        await tx.delete(requestComments).where(eq(requestComments.id, comment.id));
        await audit(tx, actor, request.id, "tech_request.comment_removed", { commentId: comment.id, authorId: comment.authorId });
        break;
      }
      case "createDepartment": {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7201204)`);
        await assertDepartmentNameFree(tx, action.name);
        const [last] = await tx.select({ position: departments.position }).from(departments).orderBy(desc(departments.position)).limit(1);
        const [department] = await tx.insert(departments).values({ name: action.name, position: (last?.position ?? -1) + 1 }).returning();
        await audit(tx, actor, department.id, "department.created", { name: department.name });
        break;
      }
      case "updateDepartment": {
        const [department] = await tx.select().from(departments).where(eq(departments.id, action.id)).for("update");
        if (!department) throw new AppError("This team was not found.", 404);
        if (action.name !== undefined && action.name !== department.name) await assertDepartmentNameFree(tx, action.name, department.id);
        const changes = { ...(action.name !== undefined && action.name !== department.name ? { name: action.name } : {}), ...(action.isArchived !== undefined && action.isArchived !== department.isArchived ? { isArchived: action.isArchived } : {}) };
        if (!Object.keys(changes).length) break;
        await tx.update(departments).set(changes).where(eq(departments.id, department.id));
        await audit(tx, actor, department.id, "department.updated", { from: department.name, ...changes });
        break;
      }
      case "updateItem": {
        const [item] = await tx.select().from(workItems).where(eq(workItems.id, action.id)).for("update");
        const lead = leadsWork(actor);
        if (!item || !lead && item.assigneeId !== actor.id) throw new AppError("This item was not found.", 404);
        const patch = { ...action.patch };
        if (!lead && Object.keys(patch).some((key) => !OWNER_FIELDS.has(key))) requireCapability(actor, "work.manage");
        if (item.type === "task" && patch.taskId) throw new AppError("Only a bug can link to a task.");
        const projectId = patch.projectId ?? item.projectId;
        const assigneeId = patch.assigneeId ?? item.assigneeId;
        const projectChanged = projectId !== item.projectId;
        const ownerChanged = assigneeId !== item.assigneeId;
        if (ownerChanged) await assertAssignee(tx, assigneeId);
        // Work can outlive membership after completion. Reopening must restore a valid assignment.
        const reopening = ["done", "verified"].includes(item.status) && patch.status && !["done", "verified"].includes(patch.status);
        if (projectChanged || ownerChanged || reopening) {
          await assertProject(tx, projectId);
          await assertAssignee(tx, assigneeId);
          await assertProjectOwner(tx, projectId, assigneeId);
        }
        if (projectChanged && patch.phaseId === undefined) patch.phaseId = null;
        if (item.type === "bug") {
          const task = await linkedTask(tx, patch.taskId === undefined ? item.taskId : patch.taskId, projectId);
          if (task) {
            if (action.patch.phaseId !== undefined && action.patch.phaseId !== task.phaseId) throw new AppError("A linked bug must use its task's phase.");
            patch.phaseId = task.phaseId;
          }
        }
        const phaseId = patch.phaseId === undefined ? item.phaseId : patch.phaseId;
        if (projectChanged || phaseId !== item.phaseId) await assertPhase(tx, projectId, phaseId);
        if (item.type === "task" && (projectChanged || phaseId !== item.phaseId)) {
          const linkedBugs = await tx.select({ id: workItems.id }).from(workItems).where(eq(workItems.taskId, item.id)).limit(1);
          if (linkedBugs.length) throw new AppError("Unlink this task's bugs before changing its project or phase.");
        }
        if (patch.estimateHours !== undefined && patch.estimateHours !== item.estimateHours) {
          if (item.type === "bug") throw new AppError("Bug fixes are included in the task estimate.");
          if (patch.estimateHours <= 0) throw new AppError("Task estimates must be greater than zero.");
          requireReason(action.reason);
          if (action.reasonCategory && action.reasonCategory !== "scope_change") throw new AppError("Estimate revisions need a scope change reason.");
        }
        if (patch.dueDate !== undefined && patch.dueDate !== item.dueDate) {
          if (item.type === "bug") throw new AppError("Bugs use their fix-by time instead of a date.");
          if (item.status === "done") throw new AppError("Reopen this ticket before changing its date.");
          // Setting the first due date is planning. Moving an existing one is an extension: the tech lead's needs a reason,
          // and a developer asks for it, so the date moves only after the tech lead approves.
          if (item.dueDate && !lead) throw new AppError("Use Extend to ask for more hours. Your tech lead approves it.", 403);
          if (item.dueDate) requireReason(action.reason);
        }
        if (item.status === "done" && patch.status !== "in_progress" && Object.keys(patch).some((key) => ["estimateHours", "assigneeId", "projectId", "phaseId"].includes(key))) throw new AppError("Reopen this task before changing its estimate, owner, project, or phase.");
        const transition = patch.status ? statusChange(item, patch.status, actor, action.reason) : {};
        if (item.type === "task" && transition.completedAt) {
          // Approved work counts on the ticket's date, not on the day the tech lead approves it.
          const calendar = await workCalendar(tx);
          const at = creditedAt(patch.dueDate !== undefined ? patch.dueDate : item.dueDate, calendar.workdayEnd, calendar.timezone, transition.completedAt as Date);
          transition.completedAt = at;
          for (const key of ["startedAt", "submittedAt"] as const) {
            const value = (transition[key] ?? item[key]) as Date | null;
            if (value && value > at) transition[key] = at;
          }
        }
        const nextStatus = patch.status ?? item.status;
        if (nextStatus === "blocked" && !(patch.blocker ?? item.blocker)?.trim()) throw new AppError("Add what is blocking this task.");
        if (item.type === "bug" && patch.blocker !== undefined) throw new AppError("Only tasks can be marked blocked.");
        const changes: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(patch)) {
          const previous = item[key as keyof ItemRow];
          if (previous !== value) changes[key] = [previous, value];
        }
        if (!Object.keys(changes).length) break;
        // The first due date set is the original. Later moves keep it, so the size of each extension stays visible.
        const firstDueDate = changes.dueDate && !item.originalDueDate ? { originalDueDate: patch.dueDate } : {};
        await tx.update(workItems).set({ ...patch, ...transition, ...firstDueDate, updatedAt: new Date() }).where(eq(workItems.id, item.id));
        const genericChanges = Object.fromEntries(Object.entries(changes).filter(([key]) => !["status", "estimateHours", "dueDate"].includes(key)));
        const reasonPayload = action.reason ? { reasonCategory: action.reasonCategory ?? "other" } : {};
        if (Object.keys(genericChanges).length) await audit(tx, actor, item.id, `${item.type}.updated`, { changes: genericChanges, ...reasonPayload }, action.reason);
        if (changes.estimateHours) await audit(tx, actor, item.id, "task.estimate_revised", { from: item.estimateHours, to: patch.estimateHours, reasonCategory: "scope_change" }, action.reason);
        if (changes.dueDate) await audit(tx, actor, item.id, `${item.type}.due_changed`, { from: item.dueDate, to: patch.dueDate, ...reasonPayload }, action.reason);
        if (changes.status) {
          const event = item.type === "task" && nextStatus === "done" ? "task.completed"
            : item.type === "bug" && nextStatus === "fixed" ? "bug.fixed"
            : item.type === "bug" && nextStatus === "verified" ? "bug.verified"
            : item.type === "bug" && nextStatus === "open" ? "bug.reopened" : `${item.type}.status_changed`;
          let resolutionWorkingHours: number | undefined;
          if (item.type === "bug" && nextStatus === "fixed") {
            const configRows = await tx.select().from(settings).where(eq(settings.id, 1));
            const holidaysRows = await tx.select().from(holidays);
            const leaveRows = await tx.select().from(leaves).where(eq(leaves.userId, patch.assigneeId ?? item.assigneeId));
            const calendar = configRows[0]?.value ?? DEFAULT_SETTINGS;
            resolutionWorkingHours = Number(workingHoursBetween(item.reportedAt, transition.fixedAt as Date, {
              timezone: calendar.timezone, workingDays: calendar.workingDays,
              workdayStart: calendar.workdayStart, workdayEnd: calendar.workdayEnd,
              holidays: daysOff(holidaysRows),
              extraDaysOff: new Set(leaveRows.filter((leave) => leave.type === "full_day").map((leave) => leave.date)),
            }).toFixed(2));
          }
          // A finished Tech request or verified complaint enters the requester's review window.
          if (nextStatus === "done" || nextStatus === "verified" || reopening) {
            const [origin] = await tx.select().from(techRequests).where(eq(techRequests.itemId, item.id)).for("update");
            if (origin) {
              const review = origin.intake?.queue === "tech" && !origin.intake.fromProduct;
              const now = new Date();
              if (reopening && origin.resolvedAt) {
                await tx.update(techRequests).set({ status: "assigned", resolvedAt: null, reviewedAt: now, updatedAt: now })
                  .where(eq(techRequests.id, origin.id));
              } else if (!reopening) {
                if (review) {
                  await tx.update(techRequests).set({ status: "answered", resolvedAt: now, reviewedAt: null, updatedAt: now,
                    conversation: { ...origin.conversation, waiting: undefined } }).where(eq(techRequests.id, origin.id));
                  await audit(tx, actor, origin.id, "tech_request.completed", {});
                }
                await tell({ kind: review ? "request.resolved" : "request.done", requestId: origin.id });
              }
            }
          }
          await audit(tx, actor, item.id, event, {
            from: item.status, to: nextStatus,
            ...(nextStatus === "done" ? { creditedHours: patch.estimateHours ?? item.estimateHours, completedOn: (transition.completedAt as Date).toISOString() } : {}),
            ...(nextStatus === "open" ? { reopenCount: item.reopenCount + 1 } : {}),
            ...(resolutionWorkingHours !== undefined ? { workingHours: resolutionWorkingHours } : {}),
            ...reasonPayload,
          }, action.reason);
        }
        break;
      }
      case "createMember":
      case "addDepartmentMember": {
        const scoped = action.action === "addDepartmentMember";
        let ownTeam: string | undefined;
        const email = action.email.trim().toLowerCase();
        if (scoped) {
          // Keep membership stable while an admin may also be changing the account.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(7201201)`);
          const lead = await savedRequester(tx, actor);
          requireCapability(lead, "department.lead");
          ownTeam = (await activeDepartment(tx, lead.departmentId!)).id;
          const [existing] = await tx.select({ id: user.id, role: user.role, banned: user.banned, profile: memberProfiles }).from(user)
            .leftJoin(memberProfiles, eq(memberProfiles.userId, user.id)).where(eq(user.email, email));
          if (existing) {
            if (existing.role !== "requester" || existing.banned || !existing.profile?.isActive || existing.profile.departmentId) {
              throw new AppError("This email already belongs to a member. Ask an admin if their access or team needs to change.", 409);
            }
            await tx.update(memberProfiles).set({ departmentId: ownTeam, isTeamLead: false }).where(eq(memberProfiles.userId, existing.id));
            await audit(tx, actor, existing.id, "member.updated", { role: "requester", departmentId: ownTeam });
            break;
          }
        }
        const [saved] = await tx.select().from(settings).where(eq(settings.id, 1));
        const defaults = saved?.value ?? DEFAULT_SETTINGS;
        const id = randomUUID();
        const role = scoped ? "requester" : action.role ?? "developer";
        const microsoftObjectId = scoped ? undefined : action.microsoftObjectId;
        if (!scoped) {
          assertMayManage(await savedActor(tx, actor), null, role);
          if (role !== "requester" && action.departmentId) throw new AppError("Only someone in a team outside tech has a team.");
        }
        await assertEmailFree(tx, email);
        // A requester belongs to a team, such as Sales, and may lead it. Nobody else has a team.
        const departmentId = scoped ? ownTeam! : role === "requester" ? (await activeDepartment(tx, action.departmentId!)).id : null;
        const isTeamLead = !scoped && role === "requester" && !!action.isTeamLead;
        await tx.insert(user).values({ id, name: action.name, email, emailVerified: false, role: storedRole(role) });
        // Without an Object ID, the member links their Microsoft account on first sign-in with this work email.
        if (microsoftObjectId) await linkMicrosoftAccount(tx, id, microsoftObjectId);
        const capacity = (scoped ? undefined : action.capacity) ?? (leadsWork(role) ? defaults.defaultLeadCapacityHours : defaults.defaultDevCapacityHours);
        await tx.insert(memberProfiles).values({ userId: id, capacity, departmentId, isTeamLead });
        await audit(tx, actor, id, "member.created", { name: action.name, role, departmentId, isTeamLead, microsoftObjectId: microsoftObjectId?.toLowerCase() ?? null });
        break;
      }
      case "removeMember": {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7201201)`);
        const [member] = await tx.select().from(user).where(eq(user.id, action.id)).for("update");
        if (!member) throw new AppError("This person was not found.", 404);
        assertMayManage(await savedActor(tx, actor), member.role, undefined);
        if (member.id === actor.id) throw new AppError("You cannot remove yourself. Ask another admin.");
        if (member.role === "admin") await assertAnotherAdmin(tx, member.id);
        const role = memberRole(member.role);
        const [openWork] = await tx.select({ id: workItems.id }).from(workItems).where(and(eq(workItems.assigneeId, member.id), notInArray(workItems.status, ["done", "verified"]))).limit(1);
        if (openWork) throw new AppError("Reassign this person's open tickets and bugs before removing them.");
        const deleted = !(await hasHistory(tx, member.id));
        if (deleted) {
          // Added by mistake, or never used: nothing refers to them, so the account goes.
          await tx.delete(user).where(eq(user.id, member.id));
        } else {
          // Their requests, comments, and history stay. They can no longer sign in, and an admin can restore them.
          await tx.update(user).set({ banned: true, updatedAt: new Date() }).where(eq(user.id, member.id));
          await tx.insert(memberProfiles).values({ userId: member.id, isActive: false })
            .onConflictDoUpdate({ target: memberProfiles.userId, set: { isActive: false } });
          await tx.delete(session).where(eq(session.userId, member.id));
        }
        await audit(tx, actor, member.id, "member.removed", { name: member.name, email: member.email, role, deleted });
        break;
      }
      case "updateMember": {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(7201201)`);
        const [member] = await tx.select().from(user).where(eq(user.id, action.id));
        if (!member) throw new AppError("This team member was not found.", 404);
        const patch = action.patch;
        assertMayManage(await savedActor(tx, actor), member.role, patch.role);
        if (action.id === actor.id && (patch.isActive === false || (patch.role && patch.role !== actor.role))) throw new AppError(`You cannot turn off your own access or change your own role. Ask ${isOrgAdmin(actor) ? "another admin" : "an admin"}.`);
        // The last active admin stays an admin, so someone can always manage the organisation.
        if (member.role === "admin" && (patch.isActive === false || (patch.role && patch.role !== "admin"))) await assertAnotherAdmin(tx, member.id);
        const databaseRole = patch.role ? storedRole(patch.role) : undefined;
        const [existingProfile] = await tx.select().from(memberProfiles).where(eq(memberProfiles.userId, action.id));
        const nextRole = patch.role ?? memberRole(member.role);
        if (patch.role && ownsNoWork(patch.role) && !ownsNoWork(memberRole(member.role))) {
          // Requesters and project managers own no work and join no project. Move these to someone else first.
          const where = patch.role === "requester" ? "to a team outside tech" : "to project manager";
          const [openWork] = await tx.select({ id: workItems.id }).from(workItems).where(and(eq(workItems.assigneeId, action.id), notInArray(workItems.status, ["done", "verified"]))).limit(1);
          if (openWork) throw new AppError(`Reassign this person's open tickets and bugs before moving them ${where}.`);
          const [membership] = await tx.select({ projectId: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.userId, action.id)).limit(1);
          if (membership) throw new AppError(`Remove this person from their projects before moving them ${where}.`);
        }
        if (patch.departmentId) await activeDepartment(tx, patch.departmentId);
        if (nextRole === "requester" && !(patch.departmentId !== undefined ? patch.departmentId : existingProfile?.departmentId)) throw new AppError("Choose a team for this person.");
        if (patch.isTeamLead && nextRole !== "requester") throw new AppError("Only someone in a team outside tech can lead it.");
        // Someone who moves to the tech team leaves their other team.
        const leavesTeam = nextRole !== "requester" && !!(existingProfile?.departmentId || existingProfile?.isTeamLead);
        const email = patch.email?.toLowerCase();
        if (email && email !== member.email) {
          // The email is how a member is first matched at sign-in. After that, the Microsoft account is the identity.
          const [microsoft] = await tx.select({ id: account.id }).from(account).where(and(eq(account.userId, action.id), eq(account.providerId, "microsoft")));
          if (microsoft) throw new AppError("This member has signed in already. Their email can change only before their first sign-in.");
          await assertEmailFree(tx, email);
        }
        await tx.update(user).set({ ...(patch.name ? { name: patch.name } : {}), ...(email ? { email } : {}), ...(databaseRole ? { role: databaseRole } : {}), ...(patch.isActive !== undefined ? { banned: !patch.isActive } : {}), updatedAt: new Date() }).where(eq(user.id, action.id));
        if (!existingProfile || patch.capacity !== undefined || patch.isActive !== undefined || patch.departmentId !== undefined || patch.isTeamLead !== undefined || leavesTeam) {
          const capacity = patch.capacity ?? existingProfile?.capacity ?? (leadsWork(memberRole(member.role)) ? 10 : 33);
          const isActive = patch.isActive ?? existingProfile?.isActive ?? true;
          const departmentId = nextRole !== "requester" ? null : patch.departmentId !== undefined ? patch.departmentId : existingProfile?.departmentId ?? null;
          const isTeamLead = nextRole === "requester" && (patch.isTeamLead ?? existingProfile?.isTeamLead ?? false);
          await tx.insert(memberProfiles).values({ userId: action.id, capacity, isActive, departmentId, isTeamLead })
            .onConflictDoUpdate({ target: memberProfiles.userId, set: { capacity, isActive, departmentId, isTeamLead } });
        }
        const linked = patch.microsoftObjectId ? await linkMicrosoftAccount(tx, action.id, patch.microsoftObjectId) : false;
        if (linked) await tx.delete(account).where(and(eq(account.userId, action.id), eq(account.providerId, "credential")));
        if (patch.isActive === false || databaseRole && databaseRole !== member.role || linked) await tx.delete(session).where(eq(session.userId, action.id));
        await audit(tx, actor, action.id, "member.updated", { changes: patch, ...(linked ? { microsoftLinked: true } : {}) });
        break;
      }
      case "createProject": {
        assertProjectName(action.name);
        await assertProjectMembers(tx, action.memberIds);
        const primaryMemberId = action.primaryMemberId ?? null;
        assertPrimaryMember(action.memberIds, primaryMemberId);
        const targetDate = action.targetDate ?? null;
        const [project] = await tx.insert(projects).values({ name: action.name, description: action.description ?? "", color: action.color ?? "#2563eb", startDate: action.startDate ?? null, targetDate, originalTargetDate: targetDate }).returning();
        if (action.memberIds.length) await tx.insert(projectMembers).values(action.memberIds.map((userId) => ({ projectId: project.id, userId, isPrimary: userId === primaryMemberId })));
        if (action.phases.length) await tx.insert(projectPhases).values(action.phases.map((phase, position) => ({ projectId: project.id, name: phase.name, description: phase.description ?? "", position })));
        await audit(tx, actor, project.id, "project.created", { name: project.name, memberIds: action.memberIds, primaryMemberId, phaseNames: action.phases.map((phase) => phase.name), startDate: project.startDate, targetDate }); break;
      }
      case "updateProject": {
        const [project] = await tx.select().from(projects).where(eq(projects.id, action.id)).for("update");
        if (!project) throw new AppError("This project was not found.", 404);
        protectAdhoc(project);
        if (action.patch.name) assertProjectName(action.patch.name);
        const { memberIds, primaryMemberId, targetDate, ...details } = action.patch;
        const targetChanged = targetDate !== undefined && targetDate !== project.targetDate;
        const startChanged = details.startDate !== undefined && details.startDate !== project.startDate;
        if ((targetChanged || startChanged) && project.isArchived && details.isArchived !== false) throw new AppError("Restore this project before changing its timeline.");
        // Setting the first target is planning. Moving an existing one is an extension and needs a reason.
        if (targetChanged && project.targetDate) requireReason(action.reason);
        const nextStart = details.startDate === undefined ? project.startDate : details.startDate;
        const nextTarget = targetDate ?? project.targetDate;
        if (nextStart && nextTarget && nextTarget < nextStart) throw new AppError("The target date must be on or after the start date.");
        let primaryChanged = false;
        if (memberIds !== undefined || primaryMemberId !== undefined) {
          const current = await tx.select().from(projectMembers).where(eq(projectMembers.projectId, project.id));
          const currentPrimary = current.find((row) => row.isPrimary)?.userId ?? null;
          const nextIds = memberIds ?? current.map((row) => row.userId);
          // Keep the current primary unless it is changed or that person leaves the project.
          const nextPrimary = primaryMemberId !== undefined ? primaryMemberId : currentPrimary && nextIds.includes(currentPrimary) ? currentPrimary : null;
          primaryChanged = nextPrimary !== currentPrimary;
          if (memberIds !== undefined) await replaceProjectMembers(tx, project.id, nextIds, nextPrimary);
          else if (primaryChanged) {
            assertPrimaryMember(nextIds, nextPrimary);
            await tx.update(projectMembers).set({ isPrimary: false }).where(eq(projectMembers.projectId, project.id));
            if (nextPrimary) await tx.update(projectMembers).set({ isPrimary: true }).where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, nextPrimary)));
          }
        }
        const timeline = targetChanged ? { targetDate, ...(project.originalTargetDate ? {} : { originalTargetDate: targetDate }) } : {};
        if (Object.keys(details).length || targetChanged) await tx.update(projects).set({ ...details, ...timeline }).where(eq(projects.id, project.id));
        const otherChanges = { ...details, ...(memberIds !== undefined ? { memberIds } : {}), ...(primaryChanged ? { primaryMemberId: primaryMemberId ?? null } : {}) };
        if (Object.keys(otherChanges).length) await audit(tx, actor, action.id, "project.updated", { changes: otherChanges });
        if (targetChanged) await audit(tx, actor, action.id, "project.target_changed", { from: project.targetDate, to: targetDate, ...(project.targetDate ? { reasonCategory: action.reasonCategory ?? "other" } : {}) }, project.targetDate ? action.reason : undefined);
        break;
      }
      case "createPhase": {
        const [project] = await tx.select().from(projects).where(eq(projects.id, action.projectId)).for("update");
        if (!project) throw new AppError("This project was not found.", 404);
        protectAdhoc(project);
        if (project.isArchived) throw new AppError("Restore this project before adding a phase.");
        const [last] = await tx.select({ position: projectPhases.position }).from(projectPhases)
          .where(eq(projectPhases.projectId, project.id)).orderBy(sql`${projectPhases.position} DESC`).limit(1);
        const [phase] = await tx.insert(projectPhases).values({ projectId: project.id, name: action.name, description: action.description ?? "", position: (last?.position ?? -1) + 1 }).returning();
        await audit(tx, actor, project.id, "phase.created", { phaseId: phase.id, name: phase.name, position: phase.position }); break;
      }
      case "updatePhase": {
        const [phase] = await tx.select().from(projectPhases).where(eq(projectPhases.id, action.id));
        if (!phase) throw new AppError("This phase was not found.", 404);
        const [project] = await tx.select().from(projects).where(eq(projects.id, phase.projectId)).for("update");
        if (!project) throw new AppError("This project was not found.", 404);
        protectAdhoc(project);
        if (project.isArchived) throw new AppError("Restore this project before changing a phase.");
        if (action.name === undefined && action.description === undefined) break;
        await tx.update(projectPhases).set({ ...(action.name !== undefined ? { name: action.name } : {}), ...(action.description !== undefined ? { description: action.description } : {}) }).where(eq(projectPhases.id, phase.id));
        await audit(tx, actor, project.id, "phase.updated", { phaseId: phase.id, from: phase.name, to: action.name ?? phase.name, ...(action.description !== undefined ? { description: action.description } : {}) }); break;
      }
      case "saveSettings": {
        // Who can sign in is an organisation choice. A tech lead changes the team's working hours and scores, not the sign-in list.
        const [previous] = await tx.select().from(settings).where(eq(settings.id, 1)).for("update");
        if (!isOrgAdmin(actor) && action.settings.ticketTypes && JSON.stringify(action.settings.ticketTypes) !== JSON.stringify(ticketTypes(previous?.value ?? {}))) {
          requireCapability(actor, "org.manage");
        }
        if (!isOrgAdmin(actor)) {
          // Locked, so an admin's change to the sign-in list at the same moment cannot be written back over.
          const before = [...(previous?.value.requestDomains ?? [])].sort().join(",");
          if ([...action.settings.requestDomains].sort().join(",") !== before) requireCapability(actor, "org.manage");
        }
        if (!isOrgAdmin(actor) && action.settings.helpdeskTools && JSON.stringify(action.settings.helpdeskTools) !== JSON.stringify(previous?.value.helpdeskTools ?? [])) {
          requireCapability(actor, "org.manage");
        }
        if (isOrgAdmin(actor) && action.settings.helpdeskTools) {
          const ids = new Set(action.settings.helpdeskTools.flatMap(tool => tool.owningDepartmentId ? [tool.owningDepartmentId] : []));
          for (const id of ids) await activeDepartment(tx, id);
        }
        const value = { ...action.settings, helpdeskTools: isOrgAdmin(actor) ? action.settings.helpdeskTools ?? previous?.value.helpdeskTools : previous?.value.helpdeskTools, ticketTypes: isOrgAdmin(actor) ? action.settings.ticketTypes ?? previous?.value.ticketTypes : previous?.value.ticketTypes };
        await tx.insert(settings).values({ id: 1, value }).onConflictDoUpdate({ target: settings.id, set: { value, updatedAt: new Date() } });
        await audit(tx, actor, "settings", "settings.updated", { settings: action.settings }); break;
      }
      case "requestLeave": {
        if (actor.role !== "developer") throw new AppError("Only developers can request leave.", 403);
        await assertAssignee(tx, actor.id);
        // Serialize requests for this person so overlapping submissions cannot both pass.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${actor.id}), 12)`);
        const dates = await leaveDates(tx, action);
        const recorded = await tx.select().from(leaves).where(eq(leaves.userId, actor.id));
        const pending = await tx.select().from(leaveRequests).where(and(eq(leaveRequests.requesterId, actor.id), eq(leaveRequests.status, "pending")));
        const taken = new Set([...recorded.map(l => l.date), ...pending.flatMap(r => r.dates)]);
        const fresh = dates.filter(date => !taken.has(date));
        if (!fresh.length) throw new AppError("Leave is already recorded or waiting for approval for these days.");
        const [request] = await tx.insert(leaveRequests).values({ requesterId: actor.id, dates: fresh, type: action.type, note: action.note ?? "" }).returning();
        await audit(tx, actor, request.id, "leave.requested", { dates: fresh, type: action.type });
        break;
      }
      case "approveLeaveRequest":
      case "declineLeaveRequest":
      case "withdrawLeaveRequest": {
        const [request] = await tx.select().from(leaveRequests).where(eq(leaveRequests.id, action.id)).for("update");
        if (!request || (action.action === "withdrawLeaveRequest" && request.requesterId !== actor.id)) throw new AppError("This leave request was not found.", 404);
        if (request.status !== "pending") throw new AppError("This leave request was already reviewed.", 409);
        if (action.action === "withdrawLeaveRequest") {
          await tx.delete(leaveRequests).where(eq(leaveRequests.id, request.id));
          await audit(tx, actor, request.id, "leave.withdrawn", {});
          break;
        }
        const approved = action.action === "approveLeaveRequest";
        if (approved) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${request.requesterId}), 12)`);
          await assertAssignee(tx, request.requesterId);
          const saved = await tx.insert(leaves).values(request.dates.map(date => ({ userId: request.requesterId, date, type: request.type, note: request.note })))
            .onConflictDoNothing({ target: [leaves.userId, leaves.date] }).returning();
          if (!saved.length) throw new AppError("Leave is already recorded for all these days. Decline this request instead.", 409);
          for (const leave of saved) await audit(tx, actor, leave.id, "leave.added", { userId: leave.userId, date: leave.date, type: leave.type, requestId: request.id });
        }
        const reviewNote = action.action === "declineLeaveRequest" ? action.reason : null;
        await tx.update(leaveRequests).set({ status: approved ? "approved" : "declined", reviewedById: actor.id, reviewedAt: new Date(), reviewNote }).where(eq(leaveRequests.id, request.id));
        await audit(tx, actor, request.id, approved ? "leave.approved" : "leave.declined", { dates: request.dates, requesterId: request.requesterId }, reviewNote ?? undefined);
        break;
      }
      case "addLeave": {
        for (const userId of action.userIds) await assertAssignee(tx, userId);
        const dates = await leaveDates(tx, action);
        // Days someone already has leave on are skipped, so one form can cover a whole team.
        const saved = await tx.insert(leaves).values(action.userIds.flatMap((userId) => dates.map((date) => ({ userId, date, type: action.type, note: action.note ?? "" }))))
          .onConflictDoNothing({ target: [leaves.userId, leaves.date] }).returning();
        if (!saved.length) throw new AppError("Leave is already recorded for these days.");
        for (const leave of saved) await audit(tx, actor, leave.id, "leave.added", { userId: leave.userId, date: leave.date, type: action.type });
        break;
      }
      case "addHoliday": {
        const [holiday] = await tx.insert(holidays).values({ date: action.date, name: action.name, type: action.type }).returning();
        await audit(tx, actor, holiday.id, "holiday.added", { date: action.date, name: action.name, type: action.type }); break;
      }
      case "deleteLeave": {
        const removed = await tx.delete(leaves).where(inArray(leaves.id, action.ids)).returning();
        if (removed.length !== new Set(action.ids).size) throw new AppError("This leave was not found.", 404);
        for (const leave of removed) await audit(tx, actor, leave.id, "leave.removed", { date: leave.date, userId: leave.userId });
        break;
      }
      case "deleteHoliday": {
        const [holiday] = await tx.delete(holidays).where(eq(holidays.id, action.id)).returning();
        if (!holiday) throw new AppError("This holiday was not found.", 404);
        await audit(tx, actor, action.id, "holiday.removed", { date: holiday.date }); break;
      }
    }
  });
  // Sends the emails this change wrote, after the response, without slowing it down.
  if (queued) waitUntil(deliverPending().catch((error) => console.error("Email delivery failed", error instanceof Error ? error.message : error)));
  if (removedObjects.length) {
    try {
      const s3 = storageClient();
      await Promise.all(removedObjects.map((key) => s3.send(new DeleteObjectCommand({ Bucket: attachmentBucket(), Key: key })).catch(() => undefined)));
    } catch { /* Storage is not configured here. The rows are already gone, so nothing links to these files. */ }
  }
}
