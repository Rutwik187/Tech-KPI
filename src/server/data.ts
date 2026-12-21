import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { headers } from "next/headers";
import { productLead } from "./product-lead";
import { db } from "@/db";
import { account, activities, attachments, departments, dueDateRequests, holidays, leaves, leaveRequests, memberProfiles, projectMembers, projectPhases, projects, requestComments, settings, techRequests, ticketFollowers, ticketRequests, user, workItems } from "@/db/schema";
import type { DashboardData, DueDateRequest, Member, RequestComment, RequestEvent, Role, TechRequest, TicketRequest, WorkItem } from "@/lib/types";
import { withDefaults } from "./default-settings";
import { memberRole, requireSession } from "./authz";
import { can, isOrgAdmin, leadsWork, manageableRoles } from "@/lib/permissions";
import { hidePersonalAnswers } from "@/lib/helpdesk-form";
import { ADHOC_PROJECT_ID } from "@/lib/project-defaults";

type ItemRow = typeof workItems.$inferSelect;
function itemKey(item: Pick<ItemRow, "type" | "sequence">) {
  return `${item.type === "bug" ? "BUG" : "UG"}-${String(item.sequence).padStart(3, "0")}`;
}
export function serializeItem(item: ItemRow): WorkItem {
  return {
    id: item.id, key: itemKey(item),
    type: item.type, title: item.title, description: item.description,
    projectId: item.projectId, phaseId: item.phaseId, assigneeId: item.assigneeId, status: item.status, priority: item.priority,
    severity: item.severity, estimateHours: item.estimateHours, dueDate: item.dueDate, originalDueDate: item.originalDueDate,
    createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString(),
    startedAt: item.startedAt?.toISOString() ?? null, completedAt: item.completedAt?.toISOString() ?? null,
    fixedAt: item.fixedAt?.toISOString() ?? null, reportedAt: item.reportedAt.toISOString(),
    blocker: item.blocker, taskId: item.taskId, reopenCount: item.reopenCount,
  };
}

export function serializeDueDateRequest(request: typeof dueDateRequests.$inferSelect): DueDateRequest {
  return { ...request, reviewedAt: request.reviewedAt?.toISOString() ?? null, createdAt: request.createdAt.toISOString() };
}

export function serializeRequest(request: typeof ticketRequests.$inferSelect): TicketRequest {
  return {
    ...request, reviewedAt: request.reviewedAt?.toISOString() ?? null, createdAt: request.createdAt.toISOString(),
  };
}

function loadDepartments() {
  return db.select({ id: departments.id, name: departments.name, position: departments.position, isArchived: departments.isArchived })
    .from(departments).orderBy(departments.position, departments.name);
}

const assignee = alias(user, "assignee");
/**
 * History steps a requester may read. Returning a request to a project manager, and comment removals, are tech-side
 * housekeeping, so the requester's history leaves them out. Their stage already shows where the request is.
 */
const REQUESTER_EVENTS = new Set(["tech_request.created", "tech_request.rerouted", "tech_request.reassigned", "tech_request.product_approved", "tech_request.parked", "tech_request.unparked", "tech_request.team_approved", "tech_request.department_approved", "tech_request.answered", "tech_request.closed", "tech_request.auto_closed", "tech_request.reopened", "tech_request.updated", "tech_request.forwarded", "tech_request.assigned", "tech_request.completed", "tech_request.info_requested", "tech_request.info_received", "tech_request.files_shared", "tech_request.files_reviewed", "tech_request.declined", "tech_request.invalid", "tech_request.merged", "tech_request.raised_again", "tech_request.plan_shared", "tech_request.plan_confirmed", "attachment.added", "attachment.removed"]);
/** History steps everyone on the tech side reads. Comments are shown as comments, so they are not repeated as steps. */
const HIDDEN_EVENTS = new Set(["tech_request.commented", "tech_request.comment_removed", "tech_request.plan_saved"]);

/**
 * Requests with their requester's name, the work they became, their comments, their history, and how many files they have.
 * New ones come first, then the newest. A requester gets public comments only, and history without tech-side notes.
 */
async function loadTechRequests(where: SQL | undefined, limit: number, viewer: Role, viewerId?: string): Promise<TechRequest[]> {
  const holder = alias(user, "holder");
  const rows = await db.select({ queueOwnerName: holder.name, request: techRequests, requesterName: user.name, item: workItems, assigneeName: assignee.name })
    .from(techRequests).innerJoin(user, eq(user.id, techRequests.requesterId))
    .leftJoin(holder, eq(holder.id, techRequests.queueOwnerId))
    .leftJoin(workItems, eq(workItems.id, techRequests.itemId)).leftJoin(assignee, eq(assignee.id, workItems.assigneeId))
    .where(where).orderBy(sql`${techRequests.status} IN ('new', 'forwarded') DESC`, desc(techRequests.createdAt)).limit(limit);
  const ids = rows.map(({ request }) => request.id);
  const requester = viewer === "requester";
  const author = alias(user, "author");
  const [commentRows, eventRows, fileCounts, messageFiles, followed] = ids.length ? await Promise.all([
    db.select({ comment: requestComments, authorName: author.name, authorRole: author.role }).from(requestComments)
      .innerJoin(author, eq(author.id, requestComments.authorId))
      .where(and(inArray(requestComments.requestId, ids), requester ? eq(requestComments.internal, false) : undefined))
      .orderBy(requestComments.createdAt),
    db.select({ event: activities, actorName: author.name }).from(activities).innerJoin(author, eq(author.id, activities.actorId))
      .where(and(inArray(activities.entityId, ids), sql`(${activities.action} LIKE 'tech_request.%' OR ${activities.action} LIKE 'attachment.%')`))
      .orderBy(activities.createdAt),
    db.select({ requestId: attachments.requestId, count: sql<number>`count(*)::int` }).from(attachments)
      .where(and(inArray(attachments.requestId, ids), eq(attachments.draft, false), isNull(attachments.commentId))).groupBy(attachments.requestId),
    db.select({ id: attachments.id, name: attachments.name, commentId: requestComments.id }).from(attachments)
      .innerJoin(requestComments, eq(requestComments.id, attachments.commentId))
      .where(and(inArray(attachments.requestId, ids), requester ? eq(requestComments.internal, false) : undefined))
      .orderBy(attachments.createdAt),
    viewerId ? db.select({ id: ticketFollowers.requestId }).from(ticketFollowers).where(and(eq(ticketFollowers.userId, viewerId), inArray(ticketFollowers.requestId, ids))) : [],
  ]) : [[], [], [], [], []];
  const following = new Set(followed.map(row => row.id));
  const filesByComment = new Map<string, { id: string; name: string }[]>();
  for (const { commentId, id, name } of messageFiles) {
    const files = filesByComment.get(commentId) ?? [];
    files.push({ id, name });
    filesByComment.set(commentId, files);
  }
  const comments = new Map<string, RequestComment[]>();
  for (const { comment, authorName, authorRole } of commentRows) {
    const list = comments.get(comment.requestId) ?? [];
    list.push({ id: comment.id, requestId: comment.requestId, authorId: comment.authorId, authorName, authorRole: memberRole(authorRole), body: comment.body, files: filesByComment.get(comment.id), internal: comment.internal, createdAt: comment.createdAt.toISOString() });
    comments.set(comment.requestId, list);
  }
  const history = new Map<string, RequestEvent[]>();
  for (const { event, actorName } of eventRows) {
    if (HIDDEN_EVENTS.has(event.action) || (requester && !REQUESTER_EVENTS.has(event.action))) continue;
    // A forwarding note is for the tech lead. The decline reason and the assignment note are written for the requester.
    const publicNote = event.action === "tech_request.invalid" || event.action === "tech_request.declined" || event.action === "tech_request.assigned" || event.action === "tech_request.plan_shared";
    const list = history.get(event.entityId) ?? [];
    list.push({
      id: event.id, action: event.action, actorId: event.actorId, actorName, createdAt: event.createdAt.toISOString(),
      note: requester && !publicNote ? null : event.reason,
      payload: requester ? pick(event.payload, ["name", "changes", "type", "version", "plan", "smallChange", "approved"]) : event.payload,
    });
    history.set(event.entityId, list);
  }
  const files = new Map(fileCounts.map((row) => [row.requestId, row.count]));
  return rows.map(({ request, requesterName, item, assigneeName, queueOwnerName }) => ({
    id: request.id, key: `REQ-${String(request.sequence).padStart(3, "0")}`, requesterId: request.requesterId, requesterName, departmentId: request.departmentId,
    title: request.title, description: request.description, category: request.category, tool: request.tool, priority: request.priority, neededBy: request.neededBy,
    toolId: request.toolId, teamApprovalStatus: request.teamApprovalStatus, approvalDepartmentId: request.approvalDepartmentId, departmentApprovedAt: request.departmentApprovedAt?.toISOString() ?? null,
    intake: requester && request.requesterId !== viewerId ? hidePersonalAnswers(request.intake) : request.intake, queueOwnerName, queueOwnerId: request.queueOwnerId, productApprovedAt: request.productApprovedAt?.toISOString() ?? null,
    status: request.status, forwardedById: request.forwardedById, forwardedAt: request.forwardedAt?.toISOString() ?? null,
    reviewedById: request.reviewedById, reviewedAt: request.reviewedAt?.toISOString() ?? null, reviewNote: request.reviewNote,
    itemId: request.itemId, createdAt: request.createdAt.toISOString(), updatedAt: request.updatedAt.toISOString(),
    work: item ? {
      key: itemKey(item), type: item.type, status: item.status, assigneeId: item.assigneeId, assigneeName: assigneeName ?? "A developer", dueDate: item.dueDate,
      doneAt: (item.type === "task" ? item.completedAt : item.fixedAt)?.toISOString() ?? null,
    } : null,
    following: following.has(request.id), duplicateOf: request.duplicateOf,
    invalid: request.invalid, raisedAgainFrom: request.raisedAgainFrom, raisedAgainAs: request.raisedAgainAs,
    resolvedAt: request.resolvedAt?.toISOString() ?? null,
    parkedUntil: request.parkedUntil, conversation: request.conversation,
    comments: comments.get(request.id) ?? [], history: history.get(request.id) ?? [], attachmentCount: files.get(request.id) ?? 0,
    // A requester reads the plan that was sent, never the draft.
    plan: requester ? null : request.plan ?? null, sharedPlan: request.planShared ?? null,
  }));
}
function pick(value: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]]));
}

export async function getDashboardData(requestHeaders?: Headers): Promise<DashboardData> {
  const currentUser = await requireSession(requestHeaders ?? await headers());
  return loadDashboardData(currentUser);
}

/** Whether anyone active has the project manager role. Without one, new requests wait for the tech lead instead. */
async function noProjectManager(): Promise<boolean> {
  const [row] = await db.select({ id: user.id }).from(user).leftJoin(memberProfiles, eq(memberProfiles.userId, user.id))
    .where(and(eq(user.role, "project_manager"), sql`${user.banned} IS NOT TRUE`, sql`${memberProfiles.isActive} IS NOT FALSE`)).limit(1);
  return !row;
}

const visibleToQueues = sql`(${techRequests.teamApprovalStatus} IS NULL OR ${techRequests.teamApprovalStatus} = 'approved')`;
const withdrawn = alias(activities, "withdrawn");

/** A requester sees their team's requests. Team leads also see their team roster and requests waiting for tool approval. */
async function loadRequesterData(currentUser: Member): Promise<DashboardData> {
  const departmentId = currentUser.departmentId;
  const lead = can(currentUser, "department.lead") && !!departmentId;
  const [departmentRows, settingRows, requests, noManager, helpdeskProjects, teammates] = await Promise.all([
    loadDepartments(),
    db.select().from(settings).where(eq(settings.id, 1)),
    loadTechRequests(or(eq(techRequests.requesterId, currentUser.id), departmentId ? eq(techRequests.departmentId, departmentId) : undefined,
      lead ? and(eq(techRequests.approvalDepartmentId, departmentId), visibleToQueues, sql`${techRequests.departmentApprovedAt} IS NULL`,
        or(eq(techRequests.status, "forwarded"), and(eq(techRequests.status, "new"),
          sql`(${techRequests.teamApprovalStatus} IS NULL OR ${techRequests.intake}->>'queue' IS DISTINCT FROM 'product')`))) : undefined), 300, "requester", currentUser.id),
    noProjectManager(),
    db.select({ id: projects.id, name: projects.name }).from(projects)
      .where(and(eq(projects.isArchived, false), eq(projects.isAdhoc, false))).orderBy(asc(projects.name)),
    lead ? db.select({ id: user.id, name: user.name, email: user.email, image: user.image, isTeamLead: memberProfiles.isTeamLead })
      .from(user).innerJoin(memberProfiles, eq(memberProfiles.userId, user.id))
      .where(and(eq(memberProfiles.departmentId, departmentId), eq(user.role, "requester"), eq(memberProfiles.isActive, true),
        sql`${user.banned} IS NOT TRUE`, notInArray(user.id, [currentUser.id]))).orderBy(user.name) : [],
  ]);
  return {
    currentUser, members: [currentUser, ...teammates.map((member): Member => ({ ...member, role: "requester", departmentId, isActive: true, capacity: 0 }))],
    projects: [], phases: [], items: [], requests: [], dueDateRequests: [], activities: [], leaves: [], leaveRequests: [], holidays: [],
    settings: withDefaults(settingRows[0]?.value), mode: "live", departments: departmentRows, techRequests: requests,
    helpdeskProjects,
    ...(noManager ? { noProjectManager: true } : {}),
  };
}

/**
 * A project manager sees every team's requests, with their comments and progress, and the teams. No tickets, people, or scores.
 * Names of requesters, commenters, and developers come with each request, so no list of people is needed.
 */
async function loadManagerData(currentUser: Member): Promise<DashboardData> {
  const [departmentRows, settingRows, requests, lead, helpdeskProjects, holidayRows] = await Promise.all([
    loadDepartments(), db.select().from(settings).where(eq(settings.id, 1)), loadTechRequests(and(visibleToQueues, or(eq(techRequests.requesterId, currentUser.id), sql`(${techRequests.intake} IS NULL OR ${techRequests.intake}->>'queue' = 'product' OR ${techRequests.intake}->>'forProductInput' = 'true')`)), 500, "project_manager", currentUser.id),
    productLead(db),
    db.select({ id: projects.id, name: projects.name }).from(projects)
      .where(and(eq(projects.isArchived, false), eq(projects.isAdhoc, false))).orderBy(asc(projects.name)),
    db.select().from(holidays),
  ]);
  return {
    currentUser, members: [currentUser], projects: [], phases: [], items: [], requests: [], dueDateRequests: [], activities: [], leaves: [], leaveRequests: [], holidays: holidayRows,
    settings: withDefaults(settingRows[0]?.value), mode: "live", departments: departmentRows, techRequests: requests, productTechLead: lead?.name, productTechLeadId: lead?.id, helpdeskProjects,
  };
}

async function loadDashboardData(currentUser: Member): Promise<DashboardData> {
  if (currentUser.role === "requester") return loadRequesterData(currentUser);
  if (currentUser.role === "project_manager") return loadManagerData(currentUser);
  // The admin and the tech lead see the whole tech team. Only an admin also sees the people in teams outside tech.
  const isAdmin = leadsWork(currentUser);
  const orgAdmin = isOrgAdmin(currentUser);
  const [itemRows, identities, projectRows, membershipRows, phaseRows, leaveRows, holidayRows, settingRows, requestRows, dueDateRows, departmentRows, leaveRequestRows] = await Promise.all([
    db.select().from(workItems).where(isAdmin ? undefined : eq(workItems.assigneeId, currentUser.id)).orderBy(desc(workItems.createdAt)),
    db.select({ identity: user, profile: memberProfiles, microsoftObjectId: account.accountId }).from(user)
      .leftJoin(memberProfiles, eq(memberProfiles.userId, user.id))
      .leftJoin(account, and(eq(account.userId, user.id), eq(account.providerId, "microsoft")))
      .where(orgAdmin ? undefined : isAdmin ? sql`${user.role} IS DISTINCT FROM 'requester'` : eq(user.id, currentUser.id)),
    db.select().from(projects),
    db.select().from(projectMembers),
    db.select().from(projectPhases).orderBy(projectPhases.position, projectPhases.name),
    db.select().from(leaves).where(isAdmin ? undefined : eq(leaves.userId, currentUser.id)),
    db.select().from(holidays), db.select().from(settings).where(eq(settings.id, 1)),
    // The tech lead reviews everyone's requests. A developer sees only their own.
    db.select().from(ticketRequests).where(isAdmin ? undefined : eq(ticketRequests.requesterId, currentUser.id)).orderBy(desc(ticketRequests.createdAt)).limit(200),
    db.select().from(dueDateRequests).where(isAdmin ? undefined : eq(dueDateRequests.requesterId, currentUser.id)).orderBy(desc(dueDateRequests.createdAt)).limit(200),
    loadDepartments(),
    db.select().from(leaveRequests).where(isAdmin ? undefined : eq(leaveRequests.requesterId, currentUser.id)).orderBy(desc(leaveRequests.createdAt)),
  ]);
  const itemIds = itemRows.map((item) => item.id);
  // The tech lead triages every team's requests. A developer sees the requests behind their own tickets and bugs.
  const techRequestRows = isAdmin ? await loadTechRequests(orgAdmin ? undefined : visibleToQueues, 500, currentUser.role, currentUser.id)
    : itemIds.length ? await loadTechRequests(inArray(techRequests.itemId, itemIds), 500, "developer") : [];
  const assignedProjects = new Set(membershipRows.filter((row) => row.userId === currentUser.id).map((row) => row.projectId));
  const historicalProjects = new Set([...itemRows, ...requestRows].map((row) => row.projectId));
  const visibleProjects = projectRows.filter((project) => isAdmin || project.id === ADHOC_PROJECT_ID || assignedProjects.has(project.id) || historicalProjects.has(project.id));
  const visibleProjectIds = new Set(visibleProjects.map((project) => project.id));
  // Developers see their own work's history and why their projects' targets moved, nothing else.
  // An admin reads the whole activity log. A tech lead reads the tech team's: not changes to teams outside tech or their people.
  const requesterIds = orgAdmin || !isAdmin ? [] : (await db.select({ id: user.id }).from(user).where(eq(user.role, "requester"))).map((row) => row.id);
  const activityRows = isAdmin
    ? await db.select().from(activities).where(orgAdmin ? undefined : and(sql`${activities.action} NOT LIKE 'department.%'`,
      // A removed requester has no account to match any more, so their removal is matched by the role it records.
      sql`NOT (${activities.action} LIKE 'member.%' AND ${activities.payload}->>'role' = 'requester')`,
      sql`${activities.entityId} NOT IN (
        SELECT ${techRequests.id}::text FROM ${techRequests} WHERE NOT ${visibleToQueues}
        UNION ALL
        SELECT ${withdrawn.entityId} FROM ${activities} AS ${sql.identifier("withdrawn")}
        WHERE ${withdrawn.action} = 'tech_request.withdrawn' AND ${withdrawn.payload}->>'teamApprovalStatus' = 'pending'
      )`,
      requesterIds.length ? notInArray(activities.entityId, requesterIds) : undefined)).orderBy(desc(activities.createdAt))
    : await db.select().from(activities).where(or(
      itemIds.length ? inArray(activities.entityId, itemIds) : undefined,
      and(inArray(activities.entityId, [...visibleProjectIds]), eq(activities.action, "project.target_changed")),
    )).orderBy(desc(activities.createdAt));
  const appSettings = withDefaults(settingRows[0]?.value);
  const manageable = new Set(manageableRoles(currentUser));
  const members: Member[] = identities.map(({ identity, profile, microsoftObjectId }) => ({
    id: identity.id, name: identity.name, email: identity.email,
    role: memberRole(identity.role), image: identity.image,
    capacity: profile?.capacity ?? (leadsWork(memberRole(identity.role)) ? appSettings.defaultLeadCapacityHours : appSettings.defaultDevCapacityHours),
    isActive: !identity.banned && profile?.isActive !== false,
    joinedOn: profile?.joinedOn, departmentId: profile?.departmentId ?? null, isTeamLead: profile?.isTeamLead ?? false,
    ...(identity.id === currentUser.id ? { emailNotifications: profile?.emailNotifications ?? true } : {}),
    // A Microsoft ID shows whether someone has signed in. Only people who may change that person receive it.
    ...(microsoftObjectId && manageable.has(memberRole(identity.role)) ? { microsoftObjectId } : {}),
  }));
  return {
    currentUser: members.find((member) => member.id === currentUser.id) ?? currentUser, members,
    projects: visibleProjects.map((project) => {
      const rows = membershipRows.filter((row) => row.projectId === project.id);
      return { ...project, memberIds: rows.map((row) => row.userId), primaryMemberId: rows.find((row) => row.isPrimary)?.userId ?? null };
    }),
    phases: phaseRows.filter((phase) => visibleProjectIds.has(phase.projectId)),
    items: itemRows.map(serializeItem), requests: requestRows.map(serializeRequest), dueDateRequests: dueDateRows.map(serializeDueDateRequest), activities: activityRows.map((activity) => ({ ...activity, createdAt: activity.createdAt.toISOString() })),
    leaveRequests: leaveRequestRows.map(r => ({ ...r, reviewedAt: r.reviewedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString() })), leaves: leaveRows, holidays: holidayRows, settings: appSettings, mode: "live",
    departments: departmentRows, techRequests: techRequestRows,
    ...(await noProjectManager() ? { noProjectManager: true } : {}),
  };
}
