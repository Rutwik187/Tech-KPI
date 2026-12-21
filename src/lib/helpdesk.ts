import type { RequestCategory, Settings, TechRequest } from './types';

export const productTasks = {
  feature: 'Build a feature from a plan',
  change: 'Change or enhancement',
  problem: 'Fix a problem',
  data: 'Data or report',
  access: 'Access or account',
  other: 'Other',
} as const;
export type ProductTask = keyof typeof productTasks;

export function productIntake(task: ProductTask, linkedTicket?: string) {
  return {
    key: 'product_' + task, category: 'request', queue: 'product', active: true,
    label: productTasks[task], help: '', fromProduct: true, linkedTicket,
  } as const;
}

export const ticketCategories = {
  query: { label: 'Query', prompt: 'Ask a question', help: 'How a tool works, where to find something, or what a number means.' },
  request: { label: 'Request', prompt: 'Ask for something', help: 'A feature, tool, change, access, or report.' },
  complaint: { label: 'Complaint', prompt: 'Report a problem', help: 'Something is broken, wrong, or slow.' },
};
export type TicketCategory = keyof typeof ticketCategories;
export type TicketQueue = 'product' | 'tech';

export function workingTicketQueue(request: Pick<TechRequest, 'intake' | 'status'>): TicketQueue {
  if (request.intake?.forProductInput) return 'product';
  if (request.status === 'forwarded' || request.status === 'assigned') return 'tech';
  return request.intake?.queue ?? 'product';
}
export interface HelpdeskTool {
  id: string;
  name: string;
  owningDepartmentId: string | null;
  accessLevels?: string[];
}

export function accessToolKind(name: string) {
  switch (name.trim().toLowerCase()) {
    case 'planner':
    case 'planners':
    case 'microsoft planner':
    case 'microsoft planners': return 'planner';
    case 'shopify':
    case 'shopify web': return 'shopify';
    default: return 'generic';
  }
}

export function catalogueToolForProject(tools: HelpdeskTool[], projectName: string) {
  const name = projectName.trim().toLowerCase();
  const exact = tools.find(tool => tool.name.trim().toLowerCase() === name);
  const kind = accessToolKind(name);
  if (exact || kind === 'generic') return exact;
  const matches = tools.filter(tool => accessToolKind(tool.name) === kind);
  return matches.length === 1 ? matches[0] : undefined;
}

export function needsDepartmentReview(type: TicketType) {
  return type.queue === 'tech' && type.category === 'request' && ['r_access_tool', 'r_access_planner', 'r_data'].includes(type.key);
}

type ApprovalState = Pick<TechRequest, 'status' | 'departmentId' | 'teamApprovalStatus' | 'intake' | 'approvalDepartmentId'> & {
  departmentApprovedAt?: string | Date | null;
};

/** A member's own team reviews first. The tool owner reviews when the ticket reaches Tech. */
export function pendingApprovalDepartment(request: ApprovalState): string | null {
  if (request.status === 'new' && request.teamApprovalStatus === 'pending') return request.departmentId;
  if (request.status !== 'new' && request.status !== 'forwarded') return null;
  if (request.status === 'new' && request.teamApprovalStatus === 'approved' && request.intake?.queue === 'product') return null;
  return request.departmentApprovedAt ? null : request.approvalDepartmentId ?? null;
}

export function heldByRequesterTeam(request: Pick<TechRequest, 'teamApprovalStatus'>) {
  return request.teamApprovalStatus === 'pending' || request.teamApprovalStatus === 'declined';
}

export interface TicketType {
  key: string;
  category: TicketCategory;
  label: string;
  help: string;
  queue: TicketQueue;
  active: boolean;
  firstReplyHours?: number;
  resolutionHours?: number;
}
export function ticketTargets(ticket: Pick<TechRequest, 'intake' | 'priority'>, settings: Settings) {
  const type = ticket.intake;
  if (type?.category === 'complaint') {
    const critical = ticket.priority === 'urgent' || type.form?.answers.impact === 'Fully blocked';
    const minutes = (time: string) => {
      const [hour, minute] = time.split(':').map(Number);
      return hour * 60 + minute;
    };
    const workdayHours = (minutes(settings.workdayEnd) - minutes(settings.workdayStart)) / 60;
    return { firstReply: type.firstReplyHours ?? (critical ? 1 : workdayHours), resolution: type.resolutionHours ?? (critical ? settings.criticalTargetHours : settings.normalTargetHours) };
  }
  const direct = type?.category === 'query' || (type?.category === 'request' && type.queue === 'tech');
  return { firstReply: type?.firstReplyHours, resolution: type?.resolutionHours ?? (direct ? 24 : undefined) };
}

export const defaultTicketTypes: TicketType[] = [
  { key: 'q_howto', category: 'query', label: 'How to use a tool', help: 'Ask how to do something in a tool.', queue: 'product', active: true },
  { key: 'q_data', category: 'query', label: 'Data or number question', help: 'Ask what a number means or how it was calculated.', queue: 'product', active: true },
  { key: 'q_other', category: 'query', label: 'Other question', help: 'Ask a question about something else.', queue: 'product', active: true },
  { key: 'r_feature', category: 'request', label: 'New feature', help: 'Add a page, filter, or capability to a tool.', queue: 'product', active: true },
  { key: 'r_tool', category: 'request', label: 'New tool', help: 'Get a tool the team does not have yet.', queue: 'product', active: true },
  { key: 'r_change', category: 'request', label: 'Change or enhancement', help: 'Update how an existing tool works.', queue: 'product', active: true },
  { key: 'r_access_tool', category: 'request', label: 'Tool access', help: 'Get access to a tool like Shopify or the CRM.', queue: 'tech', active: true },
  { key: 'r_access_planner', category: 'request', label: 'Planner access', help: 'Add or remove someone from a plan, or change their role.', queue: 'tech', active: true },
  { key: 'r_account', category: 'request', label: 'Account setup or removal', help: 'Set up, remove, reset, or unlock an account.', queue: 'tech', active: true },
  { key: 'r_data', category: 'request', label: 'Data or report', help: 'Ask for an export, a report, or a data pull.', queue: 'tech', active: true },
  { key: 'c_bug', category: 'complaint', label: 'Something is broken', help: 'Report an error or a feature that stopped working.', queue: 'tech', active: true },
  { key: 'c_data', category: 'complaint', label: 'Wrong data', help: 'Report missing or incorrect data.', queue: 'tech', active: true },
  { key: 'c_performance', category: 'complaint', label: 'Slow or down', help: 'Report a tool that is slow or unavailable.', queue: 'tech', active: true },
  { key: 'c_login', category: 'complaint', label: "Can't log in", help: 'Sign-in fails or keeps looping.', queue: 'tech', active: true },
  { key: 'c_access', category: 'complaint', label: 'Access denied', help: 'You had access before and are now blocked.', queue: 'tech', active: true },
  { key: 'c_other', category: 'complaint', label: 'Other problem', help: 'Report another problem with a tool.', queue: 'tech', active: true },
];

export const legacyTicketTypes: Record<RequestCategory, string> = {
  tool: 'r_tool', feature: 'r_feature', change: 'r_change', problem: 'c_bug',
  data: 'r_data', access: 'r_access_tool', other: 'q_other',
};

export function ticketTypes(settings: Pick<Settings, 'ticketTypes'>) {
  if (!settings.ticketTypes) return defaultTicketTypes;
  const newComplaints = defaultTicketTypes.filter(type => ['c_login', 'c_access'].includes(type.key)
    && !settings.ticketTypes?.some(saved => saved.key === type.key));
  return [...settings.ticketTypes, ...newComplaints];
}

export function legacyCategory(type: TicketType): RequestCategory {
  if (type.category === 'query') return 'other';
  if (type.category === 'complaint') return 'problem';
  if (type.key === 'r_tool') return 'tool';
  if (type.key === 'r_feature') return 'feature';
  if (type.key === 'r_change') return 'change';
  if (type.key === 'r_data') return 'data';
  return 'access';
}
