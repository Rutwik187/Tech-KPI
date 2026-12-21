import { canFastTrackChange, hidePersonalAnswers, needsCostApproval, ticketFields, ticketWorkDescription, validateTicketAnswers, type TicketAnswers } from '@/lib/helpdesk-form';
import { productIntake, type ProductTask, catalogueToolForProject, heldByRequesterTeam, legacyCategory, legacyTicketTypes, needsDepartmentReview, pendingApprovalDepartment, ticketTypes, workingTicketQueue } from '@/lib/helpdesk';
import type { BugStatus, DashboardData, Department, DueDateRequest, Holiday, Leave, Member, Project, RequestCategory, RequestEvent, RequestPlan, RequestWork, Role, Settings, TaskStatus, TechRequest, TicketRequest, WorkItem } from '@/lib/types';
import { ADHOC_PROJECT_ID } from '@/lib/project-defaults';
import { can, isOrgAdmin, isTechTeam, leadsWork, manageableRoles, refusal, aRole, ROLE_NAMES } from '@/lib/permissions';
import { creditedAt, dateKey, dueDateAfterHours, getBugKpi, getWorkCalendar, isWorkingDay, shiftDate } from '@/lib/kpi';

/** The database calls a ticket a "task". Everything a person reads says "ticket". */
export const kindLabels = { task: 'Ticket', bug: 'Bug' } as const;
export const statusLabels: Record<WorkItem['status'], string> = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', in_review: 'In review', done: 'Done', open: 'Open', fixed: 'Fixed', verified: 'Verified' };
export const bands = { on_target: 'On target', below_target: 'Below target', needs_attention: 'Needs attention', on_leave: 'No hours at work' };
export const ticketStatuses: TaskStatus[] = ['todo', 'in_progress', 'blocked', 'in_review', 'done'];
export const bugStatuses: BugStatus[] = ['open', 'in_progress', 'fixed', 'verified'];
export const priorities: WorkItem['priority'][] = ['low', 'medium', 'high', 'urgent'];
const TIMEZONE = 'Asia/Kolkata';

export function isDone(item: WorkItem) { return item.type === 'task' ? item.status === 'done' : item.status === 'verified'; }
export function today(tz = TIMEZONE) { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
export function displayDate(date: string | Date | null, options?: Intl.DateTimeFormatOptions) {
  if (!date) return 'No date';
  const parsed = typeof date === 'string' ? new Date(date.length === 10 ? `${date}T12:00:00+05:30` : date) : date;
  if (Number.isNaN(parsed.getTime())) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: TIMEZONE, ...options }).format(parsed);
}
export function displayDateTime(date: string | Date) {
  return displayDate(date, { hour: '2-digit', minute: '2-digit', hour12: false });
}
export function displayRange(start: string, end: string) {
  return start === end ? displayDate(start, { weekday: 'short' }) : `${displayDate(start)} – ${displayDate(end)}`;
}
export function percent(n: number | null) { return n === null ? '—' : `${Math.round(n)}%`; }
export function hours(n: number) { return Number(n.toFixed(1)); }
export function firstName(member?: Member) { return member?.name.split(' ')[0] ?? 'Unassigned'; }

export function findMember(data: DashboardData, id: string) { return data.members.find(m => m.id === id); }
/** Admins, tech leads, and developers: the people who can join projects. Project managers and people from other teams handle requests only. */
export function techMembers(data: DashboardData) { return data.members.filter(m => isTechTeam(m)); }
/** Everyone on the tech side, including project managers. The Team page lists them. */
export function staffMembers(data: DashboardData) { return data.members.filter(m => m.role !== 'requester'); }
/** What people read for each role. Someone from another team is a "requester" in the code. */
export const roleNames: Record<Role, string> = ROLE_NAMES;
/** Tech lead, Project manager, Developer, or someone from another team, such as "Sales team lead" or "Sales team". */
export function roleLabel(data: DashboardData, member: Member) {
  if (member.role !== 'requester') return roleNames[member.role];
  const team = findDepartment(data, member.departmentId)?.name;
  if (member.isTeamLead) return team ? `${team} team lead` : 'Team lead';
  return team ? `${team} team` : 'No team yet';
}
export function findProject(data: DashboardData, id: string) { return data.projects.find(p => p.id === id); }
/**
 * Whether removing this person deletes their account. Only someone who never signed in and left nothing behind is deleted.
 * Everyone else keeps their requests and history, and only loses access. The server makes the final check.
 */
export function removalDeletes(data: DashboardData, member: Member) {
  const id = member.id;
  // The demo has no Microsoft accounts. Its sample people count as signed in; people added during the demo do not.
  const signedIn = data.mode === 'live' ? !!member.microsoftObjectId : !data.activities.some(a => a.action === 'member.created' && a.entityId === id);
  return !signedIn && !data.techRequests.some(r => r.requesterId === id || r.comments.some(c => c.authorId === id))
    && !data.items.some(i => i.assigneeId === id) && !data.activities.some(a => a.actorId === id)
    && !data.leaves.some(l => l.userId === id) && !data.requests.some(r => r.requesterId === id) && !data.projects.some(p => p.memberIds.includes(id));
}
/** The question before removing someone, saying what happens to them. */
export function removalNote(data: DashboardData, member: Member) {
  return removalDeletes(data, member) ? `Remove ${firstName(member)}? They never signed in, so the invite is deleted.` : `Remove ${firstName(member)}? They can no longer sign in. Their requests and history stay.`;
}
export function isAdhocProject(project?: Project) { return project?.isAdhoc === true || project?.id === ADHOC_PROJECT_ID; }
/** A project's members, with the primary developer first. */
export function projectTeam(data: DashboardData, project: Project) {
  const ids = project.primaryMemberId ? [project.primaryMemberId, ...project.memberIds.filter(id => id !== project.primaryMemberId)] : project.memberIds;
  return ids.flatMap(id => { const found = findMember(data, id); return found ? [found] : []; });
}
/** Active people who may own new work in a project. A retained owner keeps existing work valid. */
export function projectMembers(data: DashboardData, projectId: string, retainedId?: string) {
  const selected = findProject(data, projectId);
  return data.members.filter(m => (m.isActive && m.role === 'developer' && (isAdhocProject(selected) || selected?.memberIds.includes(m.id))) || m.id === retainedId);
}
/**
 * Which ticket fields the person has picked by hand. An auto-fill never overwrites a hand pick,
 * and only a hand pick triggers an auto-fill, so the project and owner cannot keep changing each other.
 */
export type PickedByHand = { project: boolean; owner: boolean };
/** The project an owner usually works in: the first one they lead, then the first one they belong to, then Ad hoc. */
export function ownerHomeProject(data: DashboardData, ownerId: string) {
  const choices = selectableProjects(data).filter(p => !isAdhocProject(p));
  return (choices.find(p => p.primaryMemberId === ownerId) ?? choices.find(p => p.memberIds.includes(ownerId)))?.id ?? ADHOC_PROJECT_ID;
}
/** Owners to offer. Until a project is picked by hand, anyone active can be picked and the project follows them. */
export function ownerChoices(data: DashboardData, projectId: string, projectPicked: boolean, retainedId?: string) {
  return projectPicked ? projectMembers(data, projectId, retainedId) : data.members.filter(m => m.isActive && m.role === 'developer');
}
/** A project was picked by hand. Its primary developer becomes the owner, unless a hand-picked owner is on the project. */
export function withProject(data: DashboardData, value: WorkClassification, projectId: string, picked: PickedByHand): WorkClassification {
  const eligible = projectMembers(data, projectId);
  const fits = (id?: string | null) => !!id && eligible.some(m => m.id === id);
  const primary = findProject(data, projectId)?.primaryMemberId;
  const assigneeId = picked.owner && fits(value.assigneeId) ? value.assigneeId
    : fits(primary) ? primary! : fits(value.assigneeId) ? value.assigneeId : eligible[0]?.id ?? '';
  return { projectId, phaseId: null, assigneeId };
}
/** An owner was picked by hand. Until a project is picked by hand, the project moves to the owner's main project. */
export function withOwner(data: DashboardData, value: WorkClassification, assigneeId: string, picked: PickedByHand): WorkClassification {
  if (picked.project) return { ...value, assigneeId };
  const projectId = ownerHomeProject(data, assigneeId);
  return projectId === value.projectId ? { ...value, assigneeId } : { projectId, phaseId: null, assigneeId };
}
export function projectPhases(data: DashboardData, projectId: string) { return data.phases.filter(phase => phase.projectId === projectId).sort((a, b) => a.position - b.position); }
export function phaseName(data: DashboardData, phaseId: string | null) { return phaseId ? data.phases.find(phase => phase.id === phaseId)?.name ?? 'Unknown phase' : 'Ad hoc'; }
/** Ad hoc first, then active projects by name. A developer sees only projects they belong to. */
export function selectableProjects(data: DashboardData, retainedProjectId?: string) {
  const admin = leadsWork(data.currentUser);
  return data.projects
    .filter(p => p.id === retainedProjectId || (!p.isArchived && (admin || isAdhocProject(p) || p.memberIds.includes(data.currentUser.id))))
    .sort((a, b) => Number(isAdhocProject(b)) - Number(isAdhocProject(a)) || a.name.localeCompare(b.name));
}
export function findDepartment(data: DashboardData, id?: string | null): Department | undefined { return id ? data.departments.find(d => d.id === id) : undefined; }
/** Teams a new request can go to, in the tech lead's order. */
export function activeDepartments(data: DashboardData) { return data.departments.filter(d => !d.isArchived).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)); }

/** Kinds of request, in the words other teams use. A broken thing usually becomes a bug, everything else a ticket. */
export const requestCategories: { value: RequestCategory; label: string; hint: string }[] = [
  { value: 'tool', label: 'New tool', hint: 'A tool or software your team needs and does not have yet.' },
  { value: 'feature', label: 'New feature', hint: 'Something new on the website, the app, or a tool you already use.' },
  { value: 'change', label: 'Change to a tool', hint: 'Update a page, a tool, or how something works.' },
  { value: 'problem', label: 'Something is broken', hint: 'An error, or something that stopped working.' },
  { value: 'data', label: 'Data or report', hint: 'A report, an export, or numbers you need.' },
  { value: 'access', label: 'Access or setup', hint: 'Accounts, tools, integrations, or permissions.' },
  { value: 'other', label: 'Something else', hint: 'Anything that does not fit the other kinds.' },
];
/** People in other teams ask for one of these two. The tech side may file a request under any kind. */
export const requesterCategories = requestCategories.filter(c => c.value === 'tool' || c.value === 'feature');
export function categoryLabel(category: RequestCategory) { return requestCategories.find(c => c.value === category)?.label ?? 'Request'; }

/**
 * Where a request is, as everyone reads it. A new request is with a project manager, a forwarded one with the tech lead.
 * A blocked ticket shows as in progress, because a blocker is the tech team's to clear.
 * Work that waits for the tech lead's approval or verification shows as being checked.
 */
export type RequestStage = 'with_pm' | 'with_lead' | 'assigned' | 'in_progress' | 'checking' | 'done' | 'declined' | 'answered' | 'closed' | 'waiting_approval';
export const stageLabels: Record<RequestStage, string> = { with_pm: 'With Product manager', with_lead: 'With tech lead', assigned: 'Assigned', in_progress: 'In progress', checking: 'Being checked', done: 'Done', declined: 'Declined', answered: 'Answered', closed: 'Closed', waiting_approval: 'Waiting for approval' };
/** Stages before a developer has the request. Only then can it be changed, forwarded, assigned, or declined. */
export const REVIEW_STAGES: RequestStage[] = ['with_pm', 'with_lead'];
export const OPEN_STAGES: RequestStage[] = ['with_pm', 'with_lead', 'assigned', 'in_progress', 'checking', 'answered', 'waiting_approval'];
/** The ticket or bug a request became. The tech lead and developers hold the item itself, so it is always current; a requester gets the server's summary. */
export function requestWork(data: DashboardData, request: TechRequest): RequestWork | null {
  const item = request.itemId ? data.items.find(i => i.id === request.itemId) : undefined;
  if (!item) return request.work;
  return {
    key: item.key, type: item.type, status: item.status, assigneeId: item.assigneeId, dueDate: item.dueDate,
    assigneeName: findMember(data, item.assigneeId)?.name ?? request.work?.assigneeName ?? 'A developer',
    doneAt: item.type === 'task' ? item.completedAt : item.fixedAt,
  };
}
export function requestStage(data: DashboardData, request: TechRequest): RequestStage {
  // With no project manager in the workspace, a new request waits for the tech lead, so it never sits with nobody.
  if (pendingApprovalDepartment(request)) return 'waiting_approval';
  if (request.status === 'new') return (request.intake ? workingTicketQueue(request) === 'tech' : data.noProjectManager) ? 'with_lead' : 'with_pm';
  if (request.status === 'answered') return 'answered';
  if (request.status === 'closed') return request.intake?.category === 'query' ? 'closed' : 'done';
  if (request.status === 'forwarded') return 'with_lead';
  if (request.status === 'declined') return 'declined';
  const status = requestWork(data, request)?.status;
  return status === 'done' || status === 'verified' ? 'done' : status === 'in_review' || status === 'fixed' ? 'checking' : status === 'in_progress' || status === 'blocked' ? 'in_progress' : 'assigned';
}
/** The request a ticket or bug was made from, if any. */
export function requestForItem(data: DashboardData, itemId: string) { return data.techRequests.find(r => r.itemId === itemId); }
export function requestKey(sequence: number) { return `REQ-${String(sequence).padStart(3, '0')}`; }
/**
 * What this person can do with a request now. A project manager reviews new requests. The tech lead reviews new and forwarded
 * ones, and returns forwarded ones. A requester changes or withdraws their own request while a project manager has it.
 * The server checks the same rules.
 */
export function requestPermissions(data: DashboardData, request: TechRequest) {
  const me = data.currentUser;
  const lead = can(me, 'requests.assign'), manager = me.role === 'project_manager';
  if (request.intake) {
    const withTech = workingTicketQueue(request) === 'tech';
    const owner = !heldByRequesterTeam(request) && (isOrgAdmin(me) || ((withTech ? me.role === 'tech_lead' : manager) && (!request.queueOwnerId || request.queueOwnerId === me.id)));
    const fresh = request.status === 'new';
    const review = owner && (fresh || request.status === 'forwarded');
    const approvalDepartment = pendingApprovalDepartment(request);
    const productRequest = request.intake.category === 'request' && !withTech && !request.intake.fromProduct && !request.intake.forProductInput;
    const query = request.intake.category === 'query';
    const requester = me.role === 'requester' && request.requesterId === me.id;
    return {
      departmentApproval: !!approvalDepartment && (isOrgAdmin(me) || (can(me, 'department.lead') && me.departmentId === approvalDepartment && me.id !== request.requesterId)),
      edit: review, decline: review, reroute: review,
      approve: owner && fresh && productRequest && !request.productApprovedAt,
      forInput: manager && owner && fresh && !withTech && !request.intake.fromProduct && !request.intake.forProductInput && (query || (productRequest && (!request.productApprovedAt || !request.sharedPlan?.confirmedAt))),
      answer: review && query,
      respond: requester && request.status === 'answered',
      forward: owner && fresh && !withTech && !query && !request.intake.forProductInput && (!productRequest || !!request.productApprovedAt && !!request.sharedPlan?.confirmedAt),
      assign: review && withTech && !query && !approvalDepartment && !request.intake.forInput, sendBack: owner && request.status === 'forwarded',
      plan: owner && fresh && productRequest && !!request.productApprovedAt,
      confirmPlan: requester && fresh && !!request.sharedPlan && !request.sharedPlan.confirmedAt,
      change: requester && fresh && !request.productApprovedAt && !request.departmentApprovedAt && request.teamApprovalStatus !== 'approved',
      internalComments: me.role !== 'requester',
    };
  }
  const reviewable = lead ? request.status === 'new' || request.status === 'forwarded' : manager && request.status === 'new';
  return {
    forInput: false, departmentApproval: false, approve: false, answer: false, respond: false, reroute: reviewable,
    edit: reviewable, forward: request.status === 'new' && (manager || lead), assign: lead && reviewable, decline: reviewable,
    sendBack: lead && request.status === 'forwarded',
    // The requester confirms what was sent.
    plan: (manager || lead) && request.status !== 'declined' && request.status !== 'closed',
    confirmPlan: me.role === 'requester' && request.requesterId === me.id && !!request.sharedPlan && !request.sharedPlan.confirmedAt,
    change: me.role === 'requester' && request.requesterId === me.id && request.status === 'new',
    internalComments: me.role !== 'requester',
  };
}
/** The open request, by its key in the address. A link to it can be shared like a ticket's. */
export const REQUEST_PARAM = 'request';

export function routeFor(data: DashboardData, section: string) { return `${data.mode === 'demo' ? '/demo' : ''}/${section}`; }
/** The query parameter that opens a ticket or bug by its key, so a link can be shared. */
export const OPEN_PARAM = 'open';
/** A link that opens this ticket or bug on its list page. */
export function itemLink(data: DashboardData, item: WorkItem) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return `${origin}${routeFor(data, item.type === 'task' ? 'tickets' : 'bugs')}?${OPEN_PARAM}=${encodeURIComponent(item.key)}`;
}

export function downloadCsv(rows: (string | number | null)[][], name: string) {
  const csv = rows.map(row => row.map(value => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  URL.revokeObjectURL(url);
}

function sentBack(item: WorkItem, data: DashboardData) {
  if (item.status !== 'in_progress') return null;
  const latest = data.activities.filter(a => a.entityId === item.id && a.action.endsWith('status_changed')).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return latest?.payload.from === 'in_review' && latest.payload.to === 'in_progress' ? latest : null;
}

/** Why an item needs someone's attention now, or null. The tech lead acts on reviews; developers act on their own work. */
export function attentionReason(item: WorkItem, data: DashboardData, day = today()): string | null {
  if (isDone(item)) return null;
  const admin = leadsWork(data.currentUser);
  if (item.status === 'in_review') return admin ? 'Ready for your review' : null;
  if (item.status === 'fixed') return admin ? 'Fixed · ready to verify' : null;
  if (item.status === 'blocked') return item.blocker ? `Blocked: ${item.blocker}` : 'Blocked';
  if (item.type === 'bug') {
    const kpi = getBugKpi(item, data);
    if (kpi.overdueHours > 0) return `Past its fix-by time by ${hours(kpi.overdueHours)} working h`;
    if (item.severity === 'critical') return `Critical · fix by ${displayDateTime(kpi.deadline1)}`;
    return null;
  }
  if (item.dueDate && item.dueDate < day) return `Carried over from ${displayDate(item.dueDate)}`;
  const returned = sentBack(item, data);
  if (returned && !admin) return returned.reason ? `Sent back: ${returned.reason}` : 'Sent back for changes';
  if (!admin && item.dueDate === day) return 'For today';
  return null;
}
export function attentionItems(data: DashboardData) {
  const day = today(data.settings.timezone);
  const rank = (item: WorkItem) => item.type === 'bug' && item.severity === 'critical' ? 0 : item.status === 'blocked' ? 1 : item.status === 'in_review' || item.status === 'fixed' ? 3 : 2;
  return data.items
    .map(item => ({ item, reason: attentionReason(item, data, day) }))
    .filter((entry): entry is { item: WorkItem; reason: string } => entry.reason !== null)
    .sort((a, b) => rank(a.item) - rank(b.item));
}

export type LeaveGroup = { ids: string[]; userId: string; start: string; end: string; type: Leave['type']; note: string; days: number };
/** Shows consecutive full days of leave as one range. Weekends and holidays inside the range do not break it. */
export function groupLeaves(data: DashboardData, leaves: Leave[]): LeaveGroup[] {
  const calendar = getWorkCalendar(data);
  const tz = data.settings.timezone;
  const onlyDaysOffBetween = (from: string, to: string) => {
    let date = shiftDate(from, 1, tz);
    for (let guard = 0; date < to && guard < 10; guard++) {
      if (isWorkingDay(date, calendar)) return false;
      date = shiftDate(date, 1, tz);
    }
    return date === to;
  };
  const groups: LeaveGroup[] = [];
  for (const leave of [...leaves].sort((a, b) => a.userId.localeCompare(b.userId) || a.date.localeCompare(b.date))) {
    const last = groups.at(-1);
    if (last && last.userId === leave.userId && last.type === 'full_day' && leave.type === 'full_day' && last.note === leave.note && onlyDaysOffBetween(last.end, leave.date)) {
      last.ids.push(leave.id); last.end = leave.date; last.days += 1;
    } else {
      groups.push({ ids: [leave.id], userId: leave.userId, start: leave.date, end: leave.date, type: leave.type, note: leave.note, days: leave.type === 'half_day' ? 0.5 : 1 });
    }
  }
  return groups;
}
/** The working days among the picked days, in order. Mirrors the server: weekends and holidays are skipped, and one picked day is kept as it is. */
export function leaveDays(data: DashboardData, picked: string[]) {
  const days = [...new Set(picked)].sort();
  if (days.length <= 1) return days;
  const calendar = getWorkCalendar(data);
  return days.filter(date => isWorkingDay(date, calendar));
}
/** Days in runs, so "13, 16, 17, 18 Nov" reads "Fri 13 Nov, 16 Nov – 18 Nov". Weekends and holidays between two days do not break a run. */
export function dayRuns(data: DashboardData, days: string[]) {
  const calendar = getWorkCalendar(data);
  const runs: { start: string; end: string; days: number }[] = [];
  for (const day of [...new Set(days)].sort()) {
    const last = runs.at(-1);
    let joined = false;
    if (last) {
      let date = shiftDate(last.end, 1, data.settings.timezone);
      for (let guard = 0; date < day && guard < 10 && !isWorkingDay(date, calendar); guard++) date = shiftDate(date, 1, data.settings.timezone);
      joined = date === day;
    }
    if (last && joined) { last.end = day; last.days++; } else runs.push({ start: day, end: day, days: 1 });
  }
  return runs;
}
export function displayDays(data: DashboardData, days: string[]) {
  return dayRuns(data, days).map(run => displayRange(run.start, run.end)).join(', ');
}
/** Checks picked days like the server does, then returns the working days among them. */
function pickedLeaveDays(data: DashboardData, picked: string[], type: Leave['type']) {
  if (!picked.length) throw new Error('Pick at least one day.');
  if (picked.length > 62) throw new Error('Pick up to 62 days at a time.');
  if (type === 'half_day' && picked.length > 1) throw new Error('A half day covers one date only.');
  const days = leaveDays(data, picked);
  if (!days.length) throw new Error('These dates are weekends or holidays. No leave is needed.');
  return days;
}
/** Every working day from `start` to `end`, for filling in a run of days at once. */
export function workingDaysBetween(data: DashboardData, start: string, end: string) {
  const [first, last] = start <= end ? [start, end] : [end, start];
  const calendar = getWorkCalendar(data);
  const days: string[] = [];
  for (let date = first, guard = 0; date <= last && guard < 62; date = shiftDate(date, 1, data.settings.timezone), guard++) {
    if (isWorkingDay(date, calendar)) days.push(date);
  }
  return days;
}

export type WorkClassification = { projectId: string; phaseId: string | null; assigneeId: string };
type ItemInput = Pick<WorkItem, 'type' | 'title' | 'description' | 'projectId' | 'assigneeId' | 'priority' | 'severity' | 'estimateHours' | 'dueDate' | 'taskId' | 'phaseId'>;
/** The same ticket for several developers. With `doneOn`, it records an event they already attended as finished work. */
export type TeamTicketInput = Pick<WorkItem, 'title' | 'description' | 'projectId' | 'phaseId' | 'priority' | 'estimateHours' | 'dueDate'> & { assigneeIds: string[]; doneOn?: string };
export type RequestInput = Pick<TicketRequest, 'title' | 'description' | 'note' | 'projectId' | 'phaseId' | 'estimateHours' | 'dueDate' | 'priority'>;
export type RequestChanges = Partial<Pick<TicketRequest, 'title' | 'projectId' | 'phaseId' | 'estimateHours' | 'dueDate' | 'priority'>>;
export type PhaseDraft = { name: string; description: string };
export type TechRequestInput = Pick<TechRequest, 'title' | 'description' | 'category' | 'tool' | 'priority' | 'neededBy' | 'departmentId'>;
/** Assigning a request makes a ticket, with an estimate and a date, or a bug, which runs on its fix-by time. */
export type AssignRequestInput = { id: string; type: WorkItem['type']; assigneeId: string; title: string; projectId: string; phaseId: string | null; priority: WorkItem['priority']; severity?: WorkItem['severity']; estimateHours?: number; dueDate?: string | null; note?: string };
export type Mutation =
  | ({ action: 'createItem' } & ItemInput)
  | ({ action: 'createTickets' } & TeamTicketInput)
  | ({ action: 'requestTicket' } & RequestInput)
  | { action: 'approveTicketRequest'; id: string; patch?: RequestChanges; note?: string }
  | { action: 'declineTicketRequest'; id: string; reason: string }
  | { action: 'withdrawTicketRequest'; id: string }
  | { action: 'extendTicket'; itemId: string; hours: number; reasonCategory: DueDateRequest['reasonCategory']; reason: string }
  | { action: 'approveDueDateRequest'; id: string; hours?: number; note?: string }
  | { action: 'declineDueDateRequest'; id: string; reason: string }
  | { action: 'withdrawDueDateRequest'; id: string }
  | { action: 'updateItem'; id: string; patch: Partial<WorkItem>; reason?: string; reasonCategory?: string }
  | { action: 'createMember'; name: string; email: string; microsoftObjectId?: string; role: Member['role']; capacity: number; departmentId?: string | null; isTeamLead?: boolean }
  | { action: 'addDepartmentMember'; name: string; email: string }
  | { action: 'updateMember'; id: string; patch: Partial<Member> }
  | { action: 'removeMember'; id: string }
  | { action: 'createProject'; name: string; color: string; description: string; memberIds: string[]; primaryMemberId: string | null; phases: PhaseDraft[]; startDate: string | null; targetDate: string | null }
  | { action: 'updateProject'; id: string; patch: Partial<Project>; reason?: string; reasonCategory?: string }
  | { action: 'createPhase'; projectId: string; name: string; description: string }
  | { action: 'updatePhase'; id: string; name?: string; description?: string }
  | { action: 'saveSettings'; settings: Settings }
  | { action: 'requestLeave'; dates: string[]; type: Leave['type']; note: string }
  | { action: 'approveLeaveRequest'; id: string }
  | { action: 'declineLeaveRequest'; id: string; reason: string }
  | { action: 'withdrawLeaveRequest'; id: string }
  | ({ action: 'addLeave'; userIds: string[]; dates: string[] } & Omit<Leave, 'id' | 'userId' | 'date'>)
  | ({ action: 'addHoliday' } & Omit<Holiday, 'id'>)
  | { action: 'deleteLeave'; ids: string[] }
  | { action: 'deleteHoliday'; id: string }
  | { action: 'raiseProductTicket'; id: string; task: ProductTask; title: string; description: string; tool: string; priority: TechRequest['priority']; neededBy: string | null; linkedId?: string }
  | ({ action: 'createTechRequest'; id?: string; tool?: string; subtype?: string; toolId?: string; projectId?: string; answers?: TicketAnswers } & Omit<TechRequestInput, 'tool'>)
  | { action: 'updateTechRequest'; id: string; patch: Partial<TechRequestInput>; answers?: TicketAnswers }
  | { action: 'withdrawTechRequest'; id: string }
  | { action: 'editTechRequest'; id: string; patch: Partial<TechRequestInput>; answers?: TicketAnswers }
  | { action: 'forwardTechRequest'; attachmentIds?: string[]; id: string; forInput?: boolean; priority?: TechRequest['priority']; note?: string }
  | { action: 'followHelpdeskTicket'; id: string; follow: boolean }
  | { action: 'mergeHelpdeskTicket'; id: string; mainId: string }
  | { action: 'reassignHelpdeskTicket'; id: string; reason: string; attachmentIds?: string[] }
  | { action: 'parkProductRequest'; id: string; month: string | null }
  | { action: 'approveProductRequest'; id: string; note: string; smallChange?: boolean; costApproved?: boolean; priority?: TechRequest['priority'] }
  | { action: 'decideDepartmentApproval'; id: string; approved: boolean; reason?: string }
  | { action: 'answerQuery'; attachmentIds?: string[]; id: string; body: string }
  | { action: 'respondToAnswer'; id: string; accepted: boolean; reason?: string; note?: string; attachmentIds?: string[] }
  | { action: 'rerouteTicket'; id: string; subtype: string; reason: string }
  | { action: 'returnTechRequest'; attachmentIds?: string[]; id: string; reason: string }
  | ({ action: 'assignTechRequest' } & AssignRequestInput)
  | { action: 'completeTechRequest'; id: string }
  | { action: 'raiseRequestAgain'; id: string; note: string; title?: string; description?: string }
  | { action: 'declineTechRequest'; id: string; reason: string; invalid?: boolean }
  | { action: 'addRequestComment'; attachmentIds?: string[]; requestId: string; body: string; internal?: boolean; mode?: import('@/lib/types').RequestMessageMode; review?: { messageId: string; approved: boolean }; assign?: boolean; mentions?: string[] }
  | { action: 'savePlan'; id: string; plan: RequestPlan }
  | { action: 'sharePlan'; id: string; plan: RequestPlan; message?: string }
  | { action: 'confirmPlan'; id: string; version: number }
  | { action: 'updateMyPreferences'; emailNotifications: boolean }
  | { action: 'deleteRequestComment'; id: string }
  | { action: 'createDepartment'; name: string }
  | { action: 'updateDepartment'; id: string; name?: string; isArchived?: boolean };
export type MutationFn = (mutation: Mutation, message?: string, options?: { optimistic?: boolean }) => Promise<boolean>;
export type OnAction = (item: WorkItem, status: WorkItem['status']) => void;
export type QuickAction = { item: WorkItem; patch: Partial<WorkItem>; requireReason: boolean; label: string };
export type ModalState =
  | { type: 'item'; kind: 'task' | 'bug'; assigneeId?: string }
  | { type: 'member'; member?: Member; role?: Member['role']; departmentId?: string }
  | { type: 'departmentMember' }
  | { type: 'department'; department?: Department }
  | { type: 'project'; project?: Project }
  | { type: 'leave'; userId?: string; days?: string[] }
  | { type: 'holiday' }
  | { type: 'teamTicket' }
  | { type: 'extend'; target: ExtendTarget }
  | { type: 'techRequest'; request?: TechRequest }
  | { type: 'requestAction'; kind: RequestActionKind; request: TechRequest }
  | null;
/** The forms a request opens: forward to the tech lead, assign to a developer, decline, send back to a project manager, or edit. */
export type RequestActionKind = 'forward' | 'assign' | 'decline' | 'sendBack' | 'edit' | 'approve' | 'answer' | 'reroute' | 'departmentDecline' | 'park' | 'reopen' | 'invalid' | 'raiseAgain' | 'reassign' | 'merge';
/** What more hours do to a ticket: they join the estimate, and the due date moves by them. The server applies the same rule. */
export function ticketExtension(data: DashboardData, item: WorkItem, hours: number, now = new Date()) {
  return {
    estimate: Math.round((item.estimateHours + hours) * 100) / 100,
    dueDate: item.dueDate ? dueDateAfterHours(item.dueDate, hours, getWorkCalendar(data, item.assigneeId), now) : null,
  };
}
/** The largest estimate a ticket can hold. More work than this belongs in a new ticket. */
export const MAX_TICKET_HOURS = 80;
/** Focused hours in one working day. The estimate's day presets count in these. */
export const WORKDAY_HOURS = 6.5;
export const ESTIMATE_PRESETS = [{ label: 'Half day', hours: WORKDAY_HOURS / 2 }, { label: '1 day', hours: WORKDAY_HOURS }, { label: '2 days', hours: WORKDAY_HOURS * 2 }];
/** A ticket date or a project target that already exists and is being moved. Both need a reason. */
/** A ticket opened with `hours` adds hours even without a date. Without it, a ticket with no date gets its first one. */
export type ExtendTarget = { kind: 'ticket'; item: WorkItem; hours?: boolean } | { kind: 'project'; project: Project };

/** Why a request can no longer change at this stage. The server sends the same messages. */
function stageMessage(request: TechRequest) {
  return request.status === 'new' ? 'This request is still with a project manager.'
    : request.status === 'forwarded' ? 'A project manager already forwarded this request to the tech lead. Add a comment instead.'
    : request.status === 'assigned' ? 'This request is already assigned to a developer. Add a comment instead.'
    : request.status === 'closed' ? 'This ticket is closed.'
    : 'This request was declined. Add a comment instead.';
}

/** Applies a change to demo data in the browser. It follows the server's rules closely enough to try every flow. */
export function mutateDemo(data: DashboardData, mutation: Mutation, actor: Member): DashboardData {
  // The same role rules as the server, so the demo never allows what the live workspace refuses.
  const refused = refusal(actor, mutation.action);
  if (refused) throw new Error(refused);
  if (mutation.action === 'createMember' && !manageableRoles(actor).includes(mutation.role)) throw new Error('Only an admin can give this role.');
  if (mutation.action === 'removeMember') {
    const target = data.members.find(m => m.id === mutation.id);
    if (target && !manageableRoles(actor).includes(target.role)) throw new Error(`Only an admin can remove ${aRole(target.role)}.`);
  }
  if (mutation.action === 'updateMember') {
    const target = data.members.find(m => m.id === mutation.id);
    if (target && !manageableRoles(actor).includes(target.role)) throw new Error(`Only an admin can change ${aRole(target.role)}.`);
    if (mutation.patch.role && !manageableRoles(actor).includes(mutation.patch.role)) throw new Error('Only an admin can give this role.');
    if (mutation.id === actor.id && (mutation.patch.isActive === false || (mutation.patch.role && mutation.patch.role !== actor.role))) throw new Error('You cannot turn off your own access or change your own role.');
  }
  if (mutation.action === 'saveSettings' && !isOrgAdmin(actor) && [...mutation.settings.requestDomains].sort().join() !== [...data.settings.requestDomains].sort().join()) throw new Error('Only an admin can make this change.');
  const next = structuredClone(data);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const log = (entityId: string, action: string, payload: Record<string, unknown> = {}, reason: string | null = null) =>
    next.activities.unshift({ id: crypto.randomUUID(), entityId, actorId: actor.id, action, reason, payload, createdAt: now });
  const nextKey = () => Math.max(0, ...next.items.map(i => Number(i.key.split('-').pop()) || 0)) + 1;
  function extend(item: WorkItem, hours: number, reasonCategory: string, reason: string, request?: DueDateRequest) {
    if (item.estimateHours + hours > MAX_TICKET_HOURS) throw new Error(`This ticket already has ${item.estimateHours} h. A ticket holds up to ${MAX_TICKET_HOURS} h, so split the extra work into a new ticket.`);
    const { estimate, dueDate } = ticketExtension(next, item, hours);
    // With a due date, the date moves too. Without one, only the estimate grows.
    log(item.id, item.dueDate ? 'task.due_changed' : 'task.hours_added', {
      from: item.dueDate, to: dueDate, addedHours: hours, estimateFrom: item.estimateHours, estimateTo: estimate, reasonCategory,
      ...(request ? { requestId: request.id, requestedBy: request.requesterId, ...(hours !== request.hours ? { requestedHours: request.hours } : {}) } : {}),
    }, reason);
    Object.assign(item, { dueDate, estimateHours: estimate, updatedAt: now });
  }
  /** A step in a request's history, as the server records it. */
  function step(request: TechRequest, action: string, payload: Record<string, unknown> = {}, note: string | null = null) {
    request.history.push({ id: crypto.randomUUID(), action, actorId: actor.id, actorName: actor.name, note, payload, createdAt: now });
  }
  function comment(request: TechRequest, body: string, internal: boolean) {
    request.comments.push({ id: crypto.randomUUID(), requestId: request.id, authorId: actor.id, authorName: actor.name, authorRole: actor.role, body, internal, createdAt: now });
  }
  function reviewable(requestId: string) {
    const request = next.techRequests.find(r => r.id === requestId);
    if (!request) throw new Error('This request was not found.');
    return request;
  }
  switch (mutation.action) {
    case 'requestTicket':
      next.requests.unshift({ id, requesterId: actor.id, title: mutation.title, description: mutation.description, note: mutation.note, projectId: mutation.projectId, phaseId: mutation.phaseId,
        estimateHours: mutation.estimateHours, dueDate: mutation.dueDate, priority: mutation.priority, status: 'pending', reviewedById: null, reviewedAt: null, reviewNote: null, itemId: null, createdAt: now });
      break;
    case 'approveTicketRequest': {
      const request = next.requests.find(r => r.id === mutation.id);
      if (!request || request.status !== 'pending') throw new Error('This request was already reviewed.');
      const final = { ...request, ...mutation.patch };
      next.items.unshift({
        id, key: `UG-${String(nextKey()).padStart(3, '0')}`, type: 'task', title: final.title, description: final.description,
        projectId: final.projectId, phaseId: final.phaseId, assigneeId: request.requesterId, status: 'todo',
        priority: final.priority, severity: 'normal', estimateHours: final.estimateHours, dueDate: final.dueDate, originalDueDate: final.dueDate,
        createdAt: now, updatedAt: now, startedAt: null, completedAt: null, fixedAt: null, reportedAt: now, blocker: null, taskId: null, reopenCount: 0,
      });
      log(id, 'task.created', { estimateHours: final.estimateHours, dueDate: final.dueDate, requestId: request.id });
      Object.assign(request, { status: 'approved', reviewedById: actor.id, reviewedAt: now, reviewNote: mutation.note?.trim() || null, itemId: id });
      break;
    }
    case 'declineTicketRequest': {
      const request = next.requests.find(r => r.id === mutation.id);
      if (!request || request.status !== 'pending') throw new Error('This request was already reviewed.');
      Object.assign(request, { status: 'declined', reviewedById: actor.id, reviewedAt: now, reviewNote: mutation.reason });
      break;
    }
    case 'extendTicket': {
      const item = next.items.find(i => i.id === mutation.itemId);
      if (!item || item.type !== 'task' || !['todo', 'in_progress', 'blocked'].includes(item.status)) throw new Error('Only an open ticket can get more time.');
      if (leadsWork(actor)) { extend(item, mutation.hours, mutation.reasonCategory, mutation.reason); break; }
      if (item.estimateHours + mutation.hours > MAX_TICKET_HOURS) throw new Error(`This ticket already has ${item.estimateHours} h. A ticket holds up to ${MAX_TICKET_HOURS} h, so split the extra work into a new ticket.`);
      if (next.dueDateRequests.some(r => r.itemId === item.id && r.status === 'pending')) throw new Error('An extension for this ticket already waits for approval.');
      next.dueDateRequests.unshift({ id, itemId: item.id, requesterId: actor.id, fromDate: item.dueDate, fromEstimate: item.estimateHours, hours: mutation.hours, approvedHours: null, reasonCategory: mutation.reasonCategory, reason: mutation.reason, status: 'pending', reviewedById: null, reviewedAt: null, reviewNote: null, createdAt: now });
      log(item.id, 'task.due_change_requested', { requestId: id, from: item.dueDate, hours: mutation.hours, reasonCategory: mutation.reasonCategory }, mutation.reason);
      break;
    }
    case 'approveDueDateRequest': {
      const request = next.dueDateRequests.find(r => r.id === mutation.id);
      const item = next.items.find(i => i.id === request?.itemId);
      if (!request || request.status !== 'pending' || !item) throw new Error('This request was already reviewed.');
      if (item.dueDate !== request.fromDate || item.estimateHours !== request.fromEstimate) throw new Error('The ticket\'s date or estimate changed after this request. Decline it, and the developer can ask again.');
      const hours = mutation.hours ?? request.hours;
      extend(item, hours, request.reasonCategory, request.reason, request);
      Object.assign(request, { status: 'approved', approvedHours: hours, reviewedById: actor.id, reviewedAt: now, reviewNote: mutation.note?.trim() || null });
      break;
    }
    case 'declineDueDateRequest': {
      const request = next.dueDateRequests.find(r => r.id === mutation.id);
      if (!request || request.status !== 'pending') throw new Error('This request was already reviewed.');
      Object.assign(request, { status: 'declined', reviewedById: actor.id, reviewedAt: now, reviewNote: mutation.reason });
      log(request.itemId, 'task.due_change_declined', { requestId: request.id, from: request.fromDate, hours: request.hours }, mutation.reason);
      break;
    }
    case 'withdrawDueDateRequest': {
      const request = next.dueDateRequests.find(r => r.id === mutation.id && r.status === 'pending');
      if (!request) break;
      next.dueDateRequests = next.dueDateRequests.filter(r => r.id !== request.id);
      log(request.itemId, 'task.due_change_withdrawn', { requestId: request.id, from: request.fromDate, hours: request.hours });
      break;
    }
    case 'withdrawTicketRequest':
      next.requests = next.requests.filter(r => !(r.id === mutation.id && r.status === 'pending'));
      break;
    case 'createTickets': {
      const { timezone, workdayEnd } = next.settings;
      if (mutation.doneOn && mutation.doneOn > dateKey(new Date(), timezone)) throw new Error('Work that is already done needs a date of today or earlier.');
      // Done at the end of that workday, or now if the workday has not ended yet.
      const doneAt = mutation.doneOn ? creditedAt(mutation.doneOn, workdayEnd, timezone).toISOString() : null;
      for (const assigneeId of mutation.assigneeIds) {
        const ticketId = crypto.randomUUID();
        next.items.unshift({
          id: ticketId, key: `UG-${String(nextKey()).padStart(3, '0')}`, type: 'task', title: mutation.title, description: mutation.description,
          projectId: mutation.projectId, phaseId: mutation.phaseId, assigneeId, status: doneAt ? 'done' : 'todo', priority: mutation.priority, severity: 'normal',
          estimateHours: mutation.estimateHours, dueDate: doneAt ? null : mutation.dueDate, originalDueDate: doneAt ? null : mutation.dueDate,
          createdAt: now, updatedAt: now, startedAt: doneAt, completedAt: doneAt, fixedAt: null, reportedAt: now, blocker: null, taskId: null, reopenCount: 0,
        });
        log(ticketId, 'task.created', { estimateHours: mutation.estimateHours, dueDate: mutation.dueDate, assigneeId });
        if (doneAt) log(ticketId, 'task.completed', { from: 'todo', to: 'done', creditedHours: mutation.estimateHours, completedOn: doneAt });
      }
      break;
    }
    case 'createItem': {
      const sequence = nextKey();
      next.items.unshift({
        id, key: `${mutation.type === 'bug' ? 'BUG' : 'UG'}-${String(sequence).padStart(3, '0')}`, type: mutation.type, title: mutation.title, description: mutation.description,
        projectId: mutation.projectId, phaseId: mutation.phaseId, assigneeId: mutation.assigneeId, status: mutation.type === 'task' ? 'todo' : 'open',
        priority: mutation.priority, severity: mutation.severity, estimateHours: mutation.type === 'task' ? mutation.estimateHours : 0, dueDate: mutation.dueDate, originalDueDate: mutation.dueDate,
        createdAt: now, updatedAt: now, startedAt: null, completedAt: null, fixedAt: null, reportedAt: now, blocker: null, taskId: mutation.taskId, reopenCount: 0,
      });
      log(id, mutation.type === 'task' ? 'task.created' : 'bug.reported', { estimateHours: mutation.estimateHours, dueDate: mutation.dueDate });
      break;
    }
    case 'updateItem': {
      const item = next.items.find(i => i.id === mutation.id);
      if (!item) break;
      const before = { ...item };
      const patch = mutation.patch;
      const reason = mutation.reason ?? null;
      Object.assign(item, patch, { updatedAt: now });
      if (patch.status && patch.status !== before.status) {
        if (['in_progress', 'in_review', 'done'].includes(patch.status) && !item.startedAt) item.startedAt = now;
        if (patch.status === 'done') {
          // Approved work counts on the ticket's date, not on the day the tech lead approves it.
          const at = item.type === 'task' ? creditedAt(item.dueDate, next.settings.workdayEnd, next.settings.timezone, new Date(now)).toISOString() : now;
          item.completedAt = at;
          if (item.startedAt && item.startedAt > at) item.startedAt = at;
        }
        if (before.status === 'done') { item.completedAt = null; item.reopenCount++; }
        if (patch.status === 'fixed') item.fixedAt = now;
        if (patch.status === 'open' && ['fixed', 'verified'].includes(before.status)) { item.fixedAt = null; item.reopenCount++; }
        if (before.status === 'blocked' && patch.status !== 'blocked') item.blocker = null;
        const event = item.type === 'task' && patch.status === 'done' ? 'task.completed'
          : item.type === 'bug' && patch.status === 'fixed' ? 'bug.fixed'
          : item.type === 'bug' && patch.status === 'verified' ? 'bug.verified'
          : item.type === 'bug' && patch.status === 'open' ? 'bug.reopened' : `${item.type}.status_changed`;
        log(item.id, event, { from: before.status, to: patch.status }, reason);
      }
      if (patch.dueDate !== undefined && patch.dueDate !== before.dueDate) {
        if (!before.originalDueDate) item.originalDueDate = patch.dueDate;
        log(item.id, `${item.type}.due_changed`, { from: before.dueDate, to: patch.dueDate, ...(before.dueDate ? { reasonCategory: mutation.reasonCategory ?? 'other' } : {}) }, before.dueDate ? reason : null);
      }
      if (patch.estimateHours !== undefined && patch.estimateHours !== before.estimateHours) log(item.id, 'task.estimate_revised', { from: before.estimateHours, to: patch.estimateHours }, reason);
      const changed = (Object.keys(patch) as (keyof WorkItem)[]).filter(key => !['status', 'dueDate', 'estimateHours', 'blocker'].includes(key) && patch[key] !== before[key]);
      if (changed.length) log(item.id, `${item.type}.updated`, { changes: changed }, reason);
      break;
    }
    case 'createMember':
      next.members.push({ id, name: mutation.name, email: mutation.email.toLowerCase(), role: mutation.role, capacity: mutation.capacity, isActive: true, image: null, departmentId: mutation.role === 'requester' ? mutation.departmentId ?? null : null, isTeamLead: mutation.role === 'requester' && !!mutation.isTeamLead, ...(mutation.microsoftObjectId ? { microsoftObjectId: mutation.microsoftObjectId } : {}) });
      log(id, 'member.created', { name: mutation.name, role: mutation.role });
      break;
    case 'addDepartmentMember': {
      const { departmentId } = actor;
      if (!next.departments.some(team => team.id === departmentId && !team.isArchived)) throw new Error('Choose an active team.');
      const email = mutation.email.trim().toLowerCase();
      const existing = next.members.find(member => member.email === email);
      if (existing) {
        if (existing.role !== 'requester' || !existing.isActive || existing.departmentId) throw new Error('This email already belongs to a member. Ask an admin if their access or team needs to change.');
        Object.assign(existing, { departmentId, isTeamLead: false });
        log(existing.id, 'member.updated', { role: 'requester', departmentId });
      } else {
        next.members.push({ id, name: mutation.name, email, role: 'requester', departmentId, isActive: true, isTeamLead: false, image: null, capacity: next.settings.defaultDevCapacityHours });
        log(id, 'member.created', { name: mutation.name, role: 'requester', departmentId });
      }
      break;
    }
    case 'removeMember': {
      const found = next.members.find(m => m.id === mutation.id);
      if (!found) break;
      if (found.id === actor.id) throw new Error('You cannot remove yourself. Ask another admin.');
      if (next.items.some(i => i.assigneeId === found.id && !isDone(i))) throw new Error('Reassign this person\'s open tickets and bugs before removing them.');
      const deleted = removalDeletes(data, found);
      // Leave the added-and-removed pair in the log, as the server does.
      if (deleted) next.members = next.members.filter(m => m.id !== found.id); else found.isActive = false;
      log(found.id, 'member.removed', { name: found.name, role: found.role, deleted });
      break;
    }
    case 'updateMember': {
      const found = next.members.find(m => m.id === mutation.id);
      if (!found) break;
      if (mutation.patch.isTeamLead && (mutation.patch.role ?? found.role) !== 'requester') throw new Error('Only someone in a team outside tech can lead it.');
      Object.assign(found, mutation.patch);
      // Someone who moves to the tech team leaves their other team.
      if (found.role !== 'requester') Object.assign(found, { departmentId: null, isTeamLead: false });
      log(found.id, 'member.updated', { changes: mutation.patch });
      break;
    }
    case 'createProject':
      next.projects.push({ id, name: mutation.name, color: mutation.color, description: mutation.description, isArchived: false, memberIds: mutation.memberIds, primaryMemberId: mutation.primaryMemberId, isAdhoc: false, startDate: mutation.startDate, targetDate: mutation.targetDate, originalTargetDate: mutation.targetDate });
      mutation.phases.forEach((phase, position) => next.phases.push({ id: crypto.randomUUID(), projectId: id, name: phase.name, description: phase.description, position }));
      log(id, 'project.created', { name: mutation.name, startDate: mutation.startDate, targetDate: mutation.targetDate });
      break;
    case 'updateProject': {
      const found = next.projects.find(p => p.id === mutation.id);
      if (!found) break;
      const before = { ...found };
      Object.assign(found, mutation.patch);
      if (found.primaryMemberId && !found.memberIds.includes(found.primaryMemberId)) found.primaryMemberId = null;
      const { targetDate } = mutation.patch;
      if (targetDate !== undefined && targetDate !== before.targetDate) {
        if (before.targetDate && (mutation.reason ?? '').trim().length < 3) throw new Error('Add a short reason for this change.');
        if (!before.originalTargetDate) found.originalTargetDate = targetDate;
        log(found.id, 'project.target_changed', { from: before.targetDate, to: targetDate, ...(before.targetDate ? { reasonCategory: mutation.reasonCategory ?? 'other' } : {}) }, before.targetDate ? mutation.reason ?? null : null);
      }
      break;
    }
    case 'createPhase':
      next.phases.push({ id, projectId: mutation.projectId, name: mutation.name, description: mutation.description, position: next.phases.filter(phase => phase.projectId === mutation.projectId).length });
      break;
    case 'updatePhase': {
      const phase = next.phases.find(p => p.id === mutation.id);
      if (phase && mutation.name !== undefined) phase.name = mutation.name;
      if (phase && mutation.description !== undefined) phase.description = mutation.description;
      break;
    }
    case 'saveSettings':
      next.settings = mutation.settings;
      log('settings', 'settings.updated', {});
      break;
    case 'requestLeave': {
      if (actor.role !== 'developer' || !actor.isActive) throw new Error('Only active developers can request leave.');
      const taken = new Set([...next.leaves.filter(l => l.userId === actor.id).map(l => l.date), ...(next.leaveRequests ?? []).filter(r => r.requesterId === actor.id && r.status === 'pending').flatMap(r => r.dates)]);
      const dates = pickedLeaveDays(next, mutation.dates, mutation.type).filter(d => !taken.has(d));
      if (!dates.length) throw new Error('Leave is already recorded or waiting for approval for these days.');
      (next.leaveRequests ??= []).unshift({ id, requesterId: actor.id, dates, type: mutation.type, note: mutation.note, status: 'pending', reviewedById: null, reviewedAt: null, reviewNote: null, createdAt: now });
      log(id, 'leave.requested', { dates, type: mutation.type });
      break;
    }
    case 'approveLeaveRequest':
    case 'declineLeaveRequest':
    case 'withdrawLeaveRequest': {
      if (mutation.action !== 'withdrawLeaveRequest' && !leadsWork(actor)) throw new Error('Only the tech lead can review leave.');
      const request = next.leaveRequests?.find(r => r.id === mutation.id);
      if (!request || (mutation.action === 'withdrawLeaveRequest' && request.requesterId !== actor.id)) throw new Error('This leave request was not found.');
      if (request.status !== 'pending') throw new Error('This leave request was already reviewed.');
      if (mutation.action === 'withdrawLeaveRequest') { next.leaveRequests = next.leaveRequests.filter(r => r.id !== request.id); log(request.id, 'leave.withdrawn'); break; }
      if (mutation.action === 'approveLeaveRequest') {
        const person = next.members.find(m => m.id === request.requesterId && m.isActive && m.role === 'developer');
        if (!person) throw new Error('Choose an active developer.');
        const dates = request.dates.filter(d => !next.leaves.some(l => l.userId === request.requesterId && l.date === d));
        if (!dates.length) throw new Error('Leave is already recorded for all these days. Decline this request instead.');
        dates.forEach(date => { const leaveId = crypto.randomUUID(); next.leaves.push({ id: leaveId, userId: request.requesterId, date, type: request.type, note: request.note }); log(leaveId, 'leave.added', { date, userId: request.requesterId, requestId: request.id }); });
        request.status = 'approved';
      } else { if (!mutation.reason.trim()) throw new Error('Enter a reason.'); request.status = 'declined'; request.reviewNote = mutation.reason; }
      request.reviewedAt = now; request.reviewedById = actor.id;
      log(request.id, `leave.${request.status}`, { dates: request.dates }, request.reviewNote);
      break;
    }
    case 'addLeave': {
      const days = pickedLeaveDays(next, mutation.dates, mutation.type);
      // Days someone already has leave on are skipped, so one form can cover a whole team.
      const fresh = mutation.userIds.flatMap(userId => {
        const taken = new Set(next.leaves.filter(l => l.userId === userId).map(l => l.date));
        return days.filter(date => !taken.has(date)).map(date => ({ userId, date }));
      });
      if (!fresh.length) throw new Error('Leave is already recorded for these days.');
      fresh.forEach(({ userId, date }) => next.leaves.push({ id: crypto.randomUUID(), userId, date, type: mutation.type, note: mutation.note }));
      break;
    }
    case 'addHoliday':
      next.holidays.push({ id, date: mutation.date, name: mutation.name, type: mutation.type });
      break;
    case 'deleteLeave':
      next.leaves = next.leaves.filter(l => !mutation.ids.includes(l.id));
      break;
    case 'deleteHoliday':
      next.holidays = next.holidays.filter(h => h.id !== mutation.id);
      break;
    case 'raiseProductTicket': {
      const lead = next.members.find(m => m.isActive && m.role === 'tech_lead');
      if (!lead) throw new Error('The Tech lead is unavailable.');
      const linked = next.techRequests.find(r => r.id === mutation.linkedId);
      if (mutation.linkedId && (!linked || linked.intake?.queue !== 'product' || !['new', 'forwarded', 'assigned'].includes(linked.status))) throw new Error('Choose a Product ticket.');
      let team = next.departments.find(t => t.name.toLowerCase() === 'product');
      if (!team) {
        team = { id: crypto.randomUUID(), name: 'Product', position: next.departments.length, isArchived: false };
        next.departments.push(team);
      }
      if (team.isArchived) throw new Error('Ask an admin to restore the Product team.');
      const sequence = Math.max(0, ...next.techRequests.map(r => Number(r.key.split('-').pop()) || 0)) + 1;
      const request: TechRequest = {
        id: mutation.id, key: requestKey(sequence), requesterId: actor.id, requesterName: actor.name, departmentId: team.id,
        title: mutation.title, description: mutation.description, priority: mutation.priority, neededBy: mutation.neededBy, tool: mutation.tool,
        category: mutation.task, intake: productIntake(mutation.task, linked?.key), queueOwnerId: lead.id, queueOwnerName: lead.name,
        status: 'forwarded', forwardedById: actor.id, forwardedAt: now, reviewedById: null, reviewedAt: null,
        reviewNote: null, itemId: null, work: null, createdAt: now, updatedAt: now, comments: [], history: [], attachmentCount: 0, plan: null, sharedPlan: null,
      };
      next.techRequests.unshift(request);
      step(request, 'tech_request.created');
      step(request, 'tech_request.forwarded', { owner: lead.name });
      break;
    }
    case 'createTechRequest': {
      if (actor.role !== 'requester') throw new Error('Requests come from other teams. Add a ticket instead.');
      // As on the server: a request goes to the requester's own team, and someone without a team waits for an admin to set it.
      const ownTeam = next.members.find(m => m.id === actor.id)?.departmentId ?? actor.departmentId;
      if (!ownTeam) throw new Error('An admin needs to add you to your team before you can raise a request.');
      if (mutation.departmentId && mutation.departmentId !== ownTeam) throw new Error('You raise requests for your own team only.');
      if (!next.departments.some(d => d.id === ownTeam && !d.isArchived)) throw new Error('Your team no longer takes requests. Ask an admin to move you to another team.');
      const fields: TechRequestInput = { title: mutation.title, description: mutation.description, category: mutation.category, tool: mutation.tool ?? '', priority: mutation.priority, neededBy: mutation.neededBy, departmentId: ownTeam };
      const sequence = Math.max(0, ...next.techRequests.map(r => Number(r.key.split('-').pop()) || 0)) + 1;
      const requestId = mutation.id ?? id;
      const memberRequest = !actor.isTeamLead;
      const subtype = mutation.subtype ?? (memberRequest ? legacyTicketTypes[fields.category] : undefined);
      let intake: TechRequest['intake'] = ticketTypes(next.settings).find(type => type.active && type.key === subtype);
      if (mutation.subtype && !intake) throw new Error('Choose an active ticket type.');
      const tools = next.settings.helpdeskTools ?? [];
      const project = next.projects.find(project => project.id === mutation.projectId && !project.isArchived && !isAdhocProject(project));
      if (mutation.projectId && !project) throw new Error('Choose an active Tech project.');
      const tool = project ? catalogueToolForProject(tools, project.name) : tools.find(tool => tool.id === mutation.toolId);
      const approvalDepartmentId = intake && needsDepartmentReview(intake) && tool?.owningDepartmentId !== ownTeam ? tool?.owningDepartmentId : null;
      if (intake) {
        if (!project && mutation.toolId && !tool) throw new Error('Choose a tool from the current catalogue.');
        if (needsDepartmentReview(intake) && !project && !tool && tools.some(option => option.owningDepartmentId)) {
          throw new Error('Choose a Tech project or a tool from the catalogue so we can check who owns it.');
        }
        fields.tool = project?.name ?? tool?.name ?? fields.tool;
        if (!fields.tool && (intake.category === 'complaint' || ['q_howto', 'q_data', 'r_feature', 'r_change', 'r_access_tool', 'r_access_planner', 'r_data'].includes(intake.key))) {
          throw new Error('Choose the project or tool for this ticket.');
        }
        const form = mutation.subtype ? validateTicketAnswers(ticketFields(intake, fields.tool, activeDepartments(next).map(team => team.name), tool?.accessLevels), mutation.answers ?? {}) : null;
        if (form?.error) throw new Error(form.error);
        intake = { ...intake, queue: memberRequest ? 'product' : intake.queue,
          ...(form ? { form: { subtype: intake.key, category: intake.category, answers: form.answers, ...(tool?.accessLevels?.length ? { accessLevels: tool.accessLevels } : {}) } } : {}) };
        fields.tool = (fields.tool || String(form?.answers.toolName ?? '')).slice(0, 120);
        fields.category = legacyCategory(intake);
      }
      if (!intake && !requesterCategories.some(c => c.value === fields.category)) throw new Error('Choose New tool or New feature.');
      const owner = !memberRequest && intake ? next.members.find(m => m.isActive && m.role === (intake.queue === 'product' ? 'project_manager' : 'tech_lead')) : undefined;
      next.techRequests.unshift({ id: requestId, key: requestKey(sequence), requesterId: actor.id, requesterName: actor.name, ...fields, intake, toolId: tool?.id, approvalDepartmentId,
        teamApprovalStatus: memberRequest ? 'pending' : null, queueOwnerId: owner?.id ?? null, queueOwnerName: owner?.name ?? null,
        status: 'new', forwardedById: null, forwardedAt: null, reviewedById: null, reviewedAt: null, reviewNote: null, itemId: null, work: null, createdAt: now, updatedAt: now, comments: [], history: [], attachmentCount: 0, plan: null, sharedPlan: null });
      step(next.techRequests[0], 'tech_request.created');
      break;
    }
    case 'updateTechRequest':
    case 'editTechRequest': {
      const own = mutation.action === 'updateTechRequest';
      if (own && mutation.patch.departmentId && mutation.patch.departmentId !== next.techRequests.find(r => r.id === mutation.id)?.departmentId) throw new Error('You raise requests for your own team only.');
      const request = next.techRequests.find(r => r.id === mutation.id && (!own || r.requesterId === actor.id));
      if (!request) throw new Error('This request was not found.');
      const permissions = requestPermissions({ ...next, currentUser: actor }, request);
      if (!(own ? permissions.change : permissions.edit)) throw new Error(stageMessage(request));
      const changes = Object.keys(mutation.patch).filter(key => mutation.patch[key as keyof TechRequestInput] !== request[key as keyof TechRequestInput]);
      if (mutation.answers) {
        const intake = request.intake;
        if (!intake?.form || request.status !== 'new' || request.productApprovedAt || request.departmentApprovedAt) {
          throw new Error('This ticket’s answers can no longer be changed.');
        }
        const original = intake.form;
        const names = activeDepartments(next).map(team => team.name);
        if (typeof original.answers.department === 'string') names.push(original.answers.department);
        const result = validateTicketAnswers(ticketFields({ key: original.subtype, category: original.category }, request.tool, names, original.accessLevels), mutation.answers);
        if (result.error) throw new Error(result.error);
        request.intake = { ...intake, form: { ...original, answers: result.answers } };
        if (original.subtype === 'r_tool') request.tool = String(result.answers.toolName ?? '');
        changes.push('intake');
      }
      if (!changes.length) break;
      Object.assign(request, mutation.patch, { updatedAt: now });
      step(request, 'tech_request.updated', { changes, ...(own ? {} : { by: actor.role }) });
      break;
    }
    case 'withdrawTechRequest': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).change) throw new Error(stageMessage(request));
      next.techRequests = next.techRequests.filter(r => r.id !== request.id);
      break;
    }
    case 'parkProductRequest': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).approve) throw new Error('This ticket is no longer in Product approval.');
      request.parkedUntil = mutation.month ? `${mutation.month}-01` : null;
      step(request, mutation.month ? 'tech_request.parked' : 'tech_request.unparked');
      break;
    }
    case 'approveProductRequest':
    case 'answerQuery':
    case 'decideDepartmentApproval':
    case 'respondToAnswer':
    case 'rerouteTicket': {
      const request = reviewable(mutation.id);
      const permissions = requestPermissions({ ...next, currentUser: actor }, request);
      if (mutation.action === 'approveProductRequest' && permissions.approve) {
        if (needsCostApproval(request.intake) && !mutation.costApproved) throw new Error('Record cost approval before approving this ticket.');
        if (mutation.smallChange && (!canFastTrackChange(request.intake) || !mutation.priority)) throw new Error('Choose a priority to send a small change to Tech.');
        request.productApprovedAt = now;
        comment(request, mutation.note, true);
        step(request, 'tech_request.product_approved', { smallChange: !!mutation.smallChange, ...(mutation.costApproved ? { costApproved: true } : {}) });
        if (mutation.smallChange) {
          const lead = next.members.find(m => m.isActive && m.role === 'tech_lead');
          Object.assign(request, { status: 'forwarded', forwardedById: actor.id, forwardedAt: now,
            queueOwnerId: lead?.id, queueOwnerName: lead?.name, priority: mutation.priority ?? request.priority });
        }
      } else if (mutation.action === 'decideDepartmentApproval' && permissions.departmentApproval) {
        const ownTeam = request.teamApprovalStatus === 'pending';
        if (mutation.approved) {
          if (ownTeam) {
            const manager = next.members.find(member => member.isActive && member.role === 'project_manager');
            Object.assign(request, { teamApprovalStatus: 'approved', queueOwnerId: manager?.id ?? null, queueOwnerName: manager?.name ?? null });
          } else request.departmentApprovedAt = now;
          step(request, ownTeam ? 'tech_request.team_approved' : 'tech_request.department_approved');
        } else {
          if (!mutation.reason || mutation.reason.trim().length < 3) throw new Error('Add a short reason for this change.');
          if (ownTeam) request.teamApprovalStatus = 'declined';
          Object.assign(request, { status: 'declined', reviewedAt: now, reviewedById: actor.id, reviewNote: mutation.reason });
          step(request, 'tech_request.declined', {}, mutation.reason);
        }
      } else if (mutation.action === 'answerQuery' && permissions.answer) {
        request.status = 'answered';
        comment(request, mutation.body, false);
        step(request, 'tech_request.answered');
      } else if (mutation.action === 'respondToAnswer' && permissions.respond) {
        request.status = mutation.accepted ? 'closed' : request.intake?.forInput ? 'forwarded' : 'new';
        step(request, mutation.accepted ? 'tech_request.closed' : 'tech_request.reopened');
      } else if (mutation.action === 'rerouteTicket' && permissions.reroute) {
        const intake = ticketTypes(next.settings).find(type => type.active && type.key === mutation.subtype);
        if (!intake) throw new Error('Choose an active ticket type.');
        const tool = next.settings.helpdeskTools?.find(tool => tool.id === request.toolId);
        const approvalDepartmentId = needsDepartmentReview(intake) && tool?.owningDepartmentId !== request.departmentId ? tool?.owningDepartmentId : null;
        const owner = next.members.find(member => member.isActive && member.role === (intake.queue === 'product' ? 'project_manager' : 'tech_lead'));
        Object.assign(request, { intake: { ...intake, form: request.intake?.form }, approvalDepartmentId, departmentApprovedAt: null, category: legacyCategory(intake), status: 'new',
          queueOwnerId: owner?.id ?? null, queueOwnerName: owner?.name ?? null, forwardedAt: null, forwardedById: null, productApprovedAt: null, plan: null, sharedPlan: null,
          priority: intake.category === 'complaint' ? request.priority : 'low' });
        comment(request, `Moved to ${intake.label}. ${mutation.reason}`, false);
        step(request, 'tech_request.rerouted');
      } else throw new Error(stageMessage(request));
      request.updatedAt = now;
      break;
    }
    case 'forwardTechRequest': {
      const request = reviewable(mutation.id);
      const permissions = requestPermissions({ ...next, currentUser: actor }, request);
      if (!(mutation.forInput ? permissions.forInput : permissions.forward)) throw new Error(stageMessage(request));
      const note = mutation.note?.trim();
      if (mutation.forInput && (!note || note.length < 3)) throw new Error('Add a short reason for this change.');
      if (mutation.forInput && request.intake) request.intake.forInput = true;
      const lead = next.members.find(m => m.isActive && m.role === 'tech_lead');
      if (!lead) throw new Error('The Tech lead is unavailable.');
      request.queueOwnerId = lead.id;
      request.queueOwnerName = lead.name;
      const priority = mutation.priority && mutation.priority !== request.priority ? mutation.priority : null;
      Object.assign(request, { status: 'forwarded', forwardedById: actor.id, forwardedAt: now, updatedAt: now, ...(priority ? { priority } : {}) });
      if (note) comment(request, note, true);
      step(request, 'tech_request.forwarded', { owner: lead.name, ...(priority ? { priorityTo: priority } : {}) }, note ?? null);
      break;
    }
    case 'returnTechRequest': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).sendBack) throw new Error(stageMessage(request));
      request.queueOwnerId = request.forwardedById;
      request.queueOwnerName = next.members.find(m => m.id === request.forwardedById)?.name;
      if (request.intake) request.intake.forInput = false;
      Object.assign(request, { status: 'new', forwardedById: null, forwardedAt: null, updatedAt: now });
      comment(request, mutation.reason, true);
      step(request, 'tech_request.returned', {}, mutation.reason);
      break;
    }
    case 'assignTechRequest': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).assign) throw new Error(stageMessage(request));
      const bug = mutation.type === 'bug';
      const dueDate = bug ? null : mutation.dueDate ?? null;
      next.items.unshift({
        id, key: `${bug ? 'BUG' : 'UG'}-${String(nextKey()).padStart(3, '0')}`, type: mutation.type, title: mutation.title, description: ticketWorkDescription(request.description, request.intake, request.tool),
        projectId: mutation.projectId, phaseId: mutation.phaseId, assigneeId: mutation.assigneeId, status: bug ? 'open' : 'todo', priority: mutation.priority,
        severity: bug ? mutation.severity ?? 'normal' : 'normal', estimateHours: bug ? 0 : mutation.estimateHours ?? 1, dueDate, originalDueDate: dueDate,
        createdAt: now, updatedAt: now, startedAt: null, completedAt: null, fixedAt: null, reportedAt: now, blocker: null, taskId: null, reopenCount: 0,
      });
      log(id, bug ? 'bug.reported' : 'task.created', { estimateHours: bug ? 0 : mutation.estimateHours, dueDate, techRequestId: request.id });
      Object.assign(request, { status: 'assigned', itemId: id, reviewedById: actor.id, reviewedAt: now, reviewNote: mutation.note?.trim() || null, updatedAt: now });
      request.work = requestWork(next, request);
      step(request, 'tech_request.assigned', { itemId: id, type: mutation.type, assigneeId: mutation.assigneeId }, mutation.note?.trim() || null);
      break;
    }
    case 'declineTechRequest': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).decline) throw new Error(stageMessage(request));
      Object.assign(request, { status: 'declined', invalid: !!mutation.invalid, reviewedById: actor.id, reviewedAt: now, reviewNote: mutation.reason, updatedAt: now });
      step(request, 'tech_request.declined', { by: actor.role }, mutation.reason);
      break;
    }
    case 'completeTechRequest': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).assign) throw new Error(stageMessage(request));
      request.status = 'closed';
      request.updatedAt = now;
      step(request, 'tech_request.completed');
      break;
    }
    case 'addRequestComment': {
      const request = next.techRequests.find(r => r.id === mutation.requestId);
      if (!request) throw new Error('This request was not found.');
      const internal = mutation.mode === 'internal' || !!mutation.internal;
      if (internal && actor.role === 'requester') throw new Error('Your comments are for everyone on the request.');
      const body = mutation.body.trim();
      if (!body) throw new Error('Write a comment first.');
      comment(request, body, internal);
      request.updatedAt = now;
      break;
    }
    case 'savePlan':
    case 'sharePlan': {
      const request = reviewable(mutation.id);
      if (!requestPermissions({ ...next, currentUser: actor }, request).plan) throw new Error('This request was declined. Add a comment instead.');
      const plan: RequestPlan = { features: mutation.plan.features, timeline: [...mutation.plan.timeline].sort((a, b) => a.date.localeCompare(b.date)), notes: mutation.plan.notes.trim() };
      request.plan = plan; request.updatedAt = now;
      if (mutation.action === 'savePlan') break;
      if (!plan.features.length && !plan.timeline.length && !plan.notes) throw new Error('Add a feature, a timeline step, or a note before you send the plan.');
      const version = (request.sharedPlan?.version ?? 0) + 1;
      const message = mutation.message?.trim() || null;
      request.sharedPlan = { ...plan, version, sharedAt: now, sharedById: actor.id, sharedByName: actor.name, confirmedAt: null, confirmedById: null };
      step(request, 'tech_request.plan_shared', { version, plan }, message);
      break;
    }
    case 'confirmPlan': {
      const request = next.techRequests.find(r => r.id === mutation.id && r.requesterId === actor.id);
      if (!request?.sharedPlan) throw new Error('There is no plan to confirm yet.');
      if (request.sharedPlan.version !== mutation.version) throw new Error('A newer version of the plan arrived. Read it before you confirm.');
      if (request.sharedPlan.confirmedAt) break;
      request.sharedPlan = { ...request.sharedPlan, confirmedAt: now, confirmedById: actor.id };
      step(request, 'tech_request.plan_confirmed', { version: mutation.version });
      break;
    }
    case 'updateMyPreferences': {
      const me = next.members.find(m => m.id === actor.id);
      if (me) me.emailNotifications = mutation.emailNotifications;
      if (next.currentUser.id === actor.id) next.currentUser = { ...next.currentUser, emailNotifications: mutation.emailNotifications };
      break;
    }
    case 'deleteRequestComment': {
      const request = next.techRequests.find(r => r.comments.some(c => c.id === mutation.id));
      const found = request?.comments.find(c => c.id === mutation.id);
      if (!request || !found) throw new Error('This comment was not found.');
      if (found.authorId !== actor.id && !leadsWork(actor)) throw new Error('You can remove only your own comments.');
      request.comments = request.comments.filter(c => c.id !== found.id);
      break;
    }
    case 'createDepartment': {
      const name = mutation.name.trim();
      if (next.departments.some(d => d.name.toLowerCase() === name.toLowerCase())) throw new Error('A team with this name already exists.');
      next.departments.push({ id, name, position: Math.max(-1, ...next.departments.map(d => d.position)) + 1, isArchived: false });
      break;
    }
    case 'updateDepartment': {
      const department = next.departments.find(d => d.id === mutation.id);
      const name = mutation.name?.trim();
      if (!department) break;
      if (name && next.departments.some(d => d.id !== department.id && d.name.toLowerCase() === name.toLowerCase())) throw new Error('A team with this name already exists.');
      if (name) department.name = name;
      if (mutation.isArchived !== undefined) department.isArchived = mutation.isArchived;
      break;
    }
  }
  return next;
}

/** The demo shows what one developer would see, using the same filters as the server. */
export function viewAs(data: DashboardData, viewerId: string | null): DashboardData {
  const viewer = viewerId ? data.members.find(m => m.id === viewerId && m.isActive) : undefined;
  if (!viewer || viewer.id === data.currentUser.id) return data;
  if (isOrgAdmin(viewer)) return { ...data, currentUser: viewer };
  if (leadsWork(viewer)) {
    // A tech lead sees the whole tech team, but not the people in teams outside tech, or changes to those teams.
    const requesterIds = new Set(data.members.filter(m => m.role === 'requester').map(m => m.id));
    const privateRequests = new Set(data.techRequests.filter(heldByRequesterTeam).map(r => r.id));
    return { ...data, currentUser: viewer, members: data.members.filter(m => m.role !== 'requester'),
      techRequests: data.techRequests.filter(r => !privateRequests.has(r.id)),
      activities: data.activities.filter(a => !a.action.startsWith('department.') && !requesterIds.has(a.entityId) && !privateRequests.has(a.entityId)) };
  }
  const requestsOnly = { members: [viewer], projects: [], phases: [], items: [], requests: [], dueDateRequests: [], activities: [], leaves: [], leaveRequests: [], holidays: [] };
  if (viewer.role === 'project_manager') {
    // Every team's requests, with comments and a summary of the work each became. No tickets, people, or scores.
    return { ...data, ...requestsOnly, currentUser: viewer,
      productTechLead: data.members.find(m => m.isActive && m.role === 'tech_lead')?.name,
      helpdeskProjects: data.projects.filter(p => !p.isArchived && !isAdhocProject(p)).map(({ id, name }) => ({ id, name })),
      techRequests: data.techRequests.filter(r => !heldByRequesterTeam(r) && (!r.intake || r.intake.queue === 'product')).map(r => ({ ...r, work: requestWork(data, r) })) };
  }
  if (viewer.role === 'requester') {
    // Their own and their team's requests, each with a summary of the work it became. Nothing from the tech team's side.
    const lead = can(viewer, 'department.lead');
    const techRequests = data.techRequests.filter(r => r.requesterId === viewer.id || (!!viewer.departmentId && (r.departmentId === viewer.departmentId
      || (lead && pendingApprovalDepartment(r) === viewer.departmentId)))).map(r => forRequester({ ...r, work: requestWork(data, r) }, viewer.id));
    return { ...data, ...requestsOnly, currentUser: viewer, techRequests,
      members: lead ? data.members.filter(m => m.isActive && m.role === 'requester' && m.departmentId === viewer.departmentId) : [viewer],
      helpdeskProjects: data.projects.filter(project => !project.isArchived && !isAdhocProject(project)).map(({ id, name }) => ({ id, name })),
    };
  }
  const items = data.items.filter(item => item.assigneeId === viewer.id);
  const requests = data.requests.filter(request => request.requesterId === viewer.id);
  const dueDateRequests = data.dueDateRequests.filter(request => request.requesterId === viewer.id);
  const itemIds = new Set(items.map(item => item.id));
  const history = new Set([...items, ...requests].map(row => row.projectId));
  const projects = data.projects.filter(p => isAdhocProject(p) || p.memberIds.includes(viewer.id) || history.has(p.id));
  const projectIds = new Set(projects.map(p => p.id));
  return {
    ...data, currentUser: viewer, members: [viewer], items, requests, dueDateRequests, projects,
    techRequests: data.techRequests.filter(r => !!r.itemId && itemIds.has(r.itemId)),
    phases: data.phases.filter(phase => projectIds.has(phase.projectId)),
    activities: data.activities.filter(a => itemIds.has(a.entityId) || (projectIds.has(a.entityId) && a.action === 'project.target_changed')),
    leaveRequests: (data.leaveRequests ?? []).filter(r => r.requesterId === viewer.id),
    leaves: data.leaves.filter(l => l.userId === viewer.id),
  };
}

/** History steps a requester reads, as on the server. Returns to a project manager are tech-side housekeeping. */
const REQUESTER_EVENTS = new Set(['tech_request.created', 'tech_request.updated', 'tech_request.team_approved', 'tech_request.department_approved', 'tech_request.forwarded', 'tech_request.assigned', 'tech_request.completed', 'tech_request.declined', 'tech_request.plan_shared', 'tech_request.plan_confirmed', 'attachment.added', 'attachment.removed']);
/** A request as its requester receives it: public comments only, and no tech-side notes in its history. */
export function forRequester(request: TechRequest, viewerId = request.requesterId): TechRequest {
  const publicNote = (event: RequestEvent) => event.action === 'tech_request.declined' || event.action === 'tech_request.assigned' || event.action === 'tech_request.plan_shared';
  return {
    ...request, intake: viewerId === request.requesterId ? request.intake : hidePersonalAnswers(request.intake), plan: null, comments: request.comments.filter(c => !c.internal),
    history: request.history.filter(e => REQUESTER_EVENTS.has(e.action)).map(e => ({ ...e, note: publicNote(e) ? e.note : null, payload: Object.fromEntries(Object.entries(e.payload).filter(([key]) => ['name', 'changes', 'type', 'version', 'plan'].includes(key))) })),
  };
}

export const DEMO_DATA_KEY = 'urban-gabru-kpi-demo-v11';
/** The extension waiting for approval on a ticket, if any. */
export function pendingExtension(data: DashboardData, itemId: string) {
  return data.dueDateRequests.find(request => request.itemId === itemId && request.status === 'pending');
}
const DEMO_VIEWER_KEY = 'urban-gabru-kpi-demo-viewer';
let demoCacheText: string | null = null;
let demoCacheData: DashboardData | null = null;
export function demoSnapshot(initialData: DashboardData) {
  if (initialData.mode !== 'demo') return initialData;
  let value: string | null = null;
  try { value = localStorage.getItem(DEMO_DATA_KEY); } catch { return initialData; }
  if (!value) return initialData;
  if (value !== demoCacheText) {
    demoCacheText = value;
    try { demoCacheData = JSON.parse(value) as DashboardData; } catch { demoCacheData = null; }
  }
  const valid = demoCacheData?.mode === 'demo' && demoCacheData.currentUser.id === initialData.currentUser.id
    && Array.isArray(demoCacheData.techRequests) && demoCacheData.techRequests.every(r => Array.isArray(r.comments) && Array.isArray(r.history)) && Array.isArray(demoCacheData.departments)
    && Array.isArray(demoCacheData.phases) && demoCacheData.phases.every(phase => typeof phase.description === 'string')
    && demoCacheData.projects.every(p => Array.isArray(p.memberIds) && typeof p.isAdhoc === 'boolean' && p.targetDate !== undefined && p.primaryMemberId !== undefined);
  return valid ? demoCacheData! : initialData;
}
export function saveDemo(data: DashboardData) {
  localStorage.setItem(DEMO_DATA_KEY, JSON.stringify(data));
  window.dispatchEvent(new Event('ug-demo-change'));
}
export function demoViewer(): string | null {
  try { return localStorage.getItem(DEMO_VIEWER_KEY); } catch { return null; }
}
export function setDemoViewer(id: string | null) {
  try { if (id) localStorage.setItem(DEMO_VIEWER_KEY, id); else localStorage.removeItem(DEMO_VIEWER_KEY); } catch { /* The demo still works without storage. */ }
  window.dispatchEvent(new Event('ug-demo-change'));
}
export function subscribeDemo(callback: () => void) {
  window.addEventListener('storage', callback);
  window.addEventListener('ug-demo-change', callback);
  return () => { window.removeEventListener('storage', callback); window.removeEventListener('ug-demo-change', callback); };
}
