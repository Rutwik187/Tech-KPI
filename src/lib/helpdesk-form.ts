import { accessToolKind, type TicketType } from './helpdesk';

export type TicketAnswers = Record<string, string | string[]>;
export type TicketIntake = TicketType & { fromProduct?: boolean; linkedTicket?: string; forInput?: boolean; forProductInput?: boolean; form?: { subtype: string; category: TicketType['category']; answers: TicketAnswers; accessLevels?: readonly string[] } };

type FieldKind = 'select' | 'text' | 'textarea' | 'date' | 'email' | 'emails' | 'phone' | 'multi';
type FieldOptions = {
  required?: boolean;
  when?: (answers: TicketAnswers) => boolean;
  placeholder?: string;
  hint?: string;
  section?: string;
  wide?: boolean;
  maxLength?: number;
};
type Field = FieldOptions & { key: string; label: string; kind: FieldKind; choices?: readonly string[] };

const field = (key: string, label: string, kind: FieldKind = 'text', options: FieldOptions = {}): Field => ({
  key, label, kind, required: true, ...options,
});
const select = (key: string, label: string, choices: readonly string[], options?: FieldOptions): Field => ({
  ...field(key, label, 'select', options), choices,
});
const multi = (key: string, label: string, choices: readonly string[], section?: string): Field => ({
  ...field(key, label, 'multi', { wide: true, section }), choices,
});
const is = (key: string, choice: string) => (answers: TicketAnswers) => answers[key] === choice;
const audience = ['Only me', 'My team', 'Multiple teams', 'Customers'];
const cadence = ['Daily', 'Weekly', 'Monthly', 'Occasionally'];
const who = select('audience', 'Who will use it?', audience);
const count = select('people', 'How many people?', ['1–5', '6–20', '20+'], { required: false });
const frequency = select('frequency', 'How often will it be used?', cadence);
const today = select('currentMethod', 'How do you do this today?', ['Manually in Sheets', 'In another tool', 'Ask someone', "Can't do it today"], { required: false });
export const EXPECTED_IMPACTS = ['Revenue', 'Time saved', 'Customer experience', 'Compliance', 'Other'];
const impact = select('impact', 'Expected impact', EXPECTED_IMPACTS);
const tools = ['Microsoft 365 (email, Teams)', 'OneDrive / SharePoint', 'Microsoft Planner', 'Shopify', 'CRM', 'DRR dashboard', 'Meta Ads', 'Google Sheets / Drive', 'UG Helpdesk', 'Other'];
const channels = ['Website', 'Amazon', 'Flipkart', 'Myntra', 'Nykaa', 'Blinkit', 'Offline', 'Other'];
const setup = 'New joiner setup';
const cleanup = 'Leaver – system cleanup (HR)';
const sameAccess = field('colleagueEmail', 'Same access as a colleague?', 'email', { required: false, placeholder: "Colleague's work email" });
const page = field('page', 'Which page or screen?', 'text', { placeholder: 'e.g. DRR overview, channel table' });
export const ACCESS_LEVELS = ['View only', 'Edit', 'Admin'];
export const PLANNER_LEVELS = ['Member', 'Owner'];
export const FULLY_BLOCKED = 'Fully blocked';
export const CHANGE_SIZES = ['Small (text, label, one field)', 'Medium (one page)', 'Large (several pages or the flow)'];

export function ticketFields(type: Pick<TicketType, 'key' | 'category'>, target = '', departments: readonly string[] = [], accessLevels?: readonly string[]): Field[] {
  if (type.category === 'complaint') {
    return [
      ...(['c_access', 'c_login'].includes(type.key) ? [] : [page]),
      select('blocked', 'Is your work blocked?', [FULLY_BLOCKED, 'Partly (I have a workaround)', 'Not blocked']),
      field('errorMessage', 'Error message', 'text', { required: false, placeholder: 'Paste what the screen shows' }),
    ];
  }
  switch (type.key) {
    case 'r_feature':
      return [
        select('featureType', 'Feature type', ['New page or screen', 'New report or dashboard view', 'New filter, column or field', 'Export or download', 'Automation or alert', 'Connect with another tool', 'Other']),
        who, count, frequency, today, impact,
      ];
    case 'r_tool':
      return [
        select('toolCategory', 'Tool category', ['Communication (chat, inbox)', 'Reporting or dashboard', 'Marketing or ads', 'Sales or CRM', 'Operations or inventory', 'Finance or billing', 'Design or content', 'Automation', 'Other']),
        who, count, frequency, today,
        select('integration', 'Needs to connect with', ['None', 'Shopify', 'CRM', 'DRR dashboard', 'Meta Ads', 'Google Sheets', 'Other'], { required: false }),
        select('cost', 'Paid tool or cost involved?', ['No', 'Yes', 'Not sure']), impact,
        select('hasTool', 'Do you have a tool in mind?', ["Yes, I'll name it", 'No, suggest one']),
        field('toolName', 'Tool name', 'text', { when: is('hasTool', "Yes, I'll name it"), placeholder: 'e.g. Freshdesk, Zoho, Canva', maxLength: 120 }),
      ];
    case 'r_change':
      return [
        select('changeType', 'What do you want to change?', ['Layout or design', 'Data or calculation', 'Filter, column or field', 'Workflow or steps', 'Text or labels', 'Speed or performance', 'Permissions', 'Other']),
        page, select('changeSize', 'Size of change', CHANGE_SIZES),
        select('audience', 'Who is affected?', audience),
        select('frequency', 'How often is it used?', cadence, { required: false }), impact,
        field('currentBehavior', 'How it works now', 'textarea', { wide: true, placeholder: 'What happens today?' }),
      ];
    case 'r_access_tool':
    case 'r_access_planner': {
      const kind = type.key === 'r_access_planner' ? 'planner' : accessToolKind(target);
      const levels = accessLevels?.length ? accessLevels : kind === 'planner' ? PLANNER_LEVELS : ACCESS_LEVELS;
      const otherPerson = { when: is('forWhom', 'Someone else') };
      return [
        select('accessAction', 'Action', ['New access', 'Change access level', 'Remove access']),
        ...(kind === 'planner' ? [
          field('plan', 'Which plan?', 'text', { placeholder: 'Plan name or link' }),
          field('bucket', 'Bucket name', 'text', { required: false, placeholder: 'Bucket within the plan', maxLength: 120 }),
        ] : []),
        ...(kind === 'shopify' ? [
          field('shopifyStore', 'Shopify store', 'text', { required: false, placeholder: 'Store name or admin URL', maxLength: 240 }),
        ] : []),
        select('accessLevel', 'Access level', levels),
        select('forWhom', 'For whom?', ['Me', 'Someone else']),
        field('personName', 'Their name', 'text', otherPerson),
        field('personEmail', 'Their work email', 'email', otherPerson),
        field('personEmployeeId', 'Their Emp ID', 'text', otherPerson),
        field('personMobile', 'Their mobile number', 'phone', otherPerson),
        select('reason', 'Reason', ['New joiner', 'Role change', 'New project or task', 'Covering for a colleague', 'Lost access', 'Other']),
        select('duration', 'Until when?', ['Permanent', '1 week', '1 month', '3 months', 'Custom date']),
        field('otherReason', 'Other reason', 'text', { when: is('reason', 'Other') }),
        field('endDate', 'End date', 'date', { when: is('duration', 'Custom date') }),
        select('ownsTool', 'Is the tool owned by your department?', ['Yes', 'No', 'Not sure'], { hint: 'If the catalogue lists an owner in another department, that department approves first.' }),
        sameAccess,
      ];
    }
    case 'r_account': {
      const employee = { when: (answers: TicketAnswers) => !!answers.accountAction, section: 'Employee details' };
      const joining = { when: is('accountAction', setup), section: 'Setup' };
      const leaving = { when: is('accountAction', cleanup), section: 'System cleanup' };
      return [
        select('accountAction', 'Action', [setup, cleanup]),
        field('personName', 'Employee name', 'text', employee),
        field('personEmployeeId', 'Emp ID', 'text', employee),
        field('personEmail', 'Work email', 'email', employee),
        field('personMobile', 'Mobile number', 'phone', employee),
        select('department', 'Department', departments, employee),
        field('managerEmail', 'Reporting manager email', 'email', employee),
        field('joiningDate', 'Joining date', 'date', joining),
        { ...sameAccess, ...joining },
        { ...multi('setupTools', 'Tools to set up', tools), ...joining },
        select('exitType', 'Exit type', ['Resignation', 'Termination', 'Contract end', 'Absconding'], {
          ...leaving, hint: 'For termination or absconding, remove access immediately.',
        }),
        field('lastDay', 'Last working day', 'date', leaving),
        select('removeAccess', 'Remove access', ['At end of last working day', 'Immediately'], leaving),
        { ...multi('removeTools', 'Tools to remove access from', tools), ...leaving },
      ];
    }
    case 'r_data': {
      const custom = { when: is('period', 'Custom range') };
      return [
        select('dataType', 'Data type', ['Sales', 'Orders', 'Inventory', 'Customers', 'Marketing or ads', 'Finance', 'Returns', 'Other']),
        select('period', 'Period', ['Yesterday', 'Last 7 days', 'Last 30 days', 'This month', 'Last month', 'Custom range']),
        select('detailLevel', 'Level of detail', ['Summary (totals)', 'By day', 'By channel', 'By SKU', 'By city or state', 'Order-level (every row)']),
        field('from', 'From', 'date', custom),
        field('to', 'To', 'date', custom),
        multi('channels', 'Channels', channels),
        select('format', 'Format', ['Excel', 'CSV', 'Google Sheet', 'PDF', 'Dashboard view']),
        select('recurrence', 'One-time or recurring', ['One-time', 'Daily', 'Weekly', 'Monthly']),
        select('purpose', 'Purpose', ['Review meeting', 'Planning or forecast', 'Audit', 'Customer or partner', 'Other'], { required: false }),
        field('shareWith', 'Share with', 'emails', { required: false, placeholder: 'Extra emails, comma separated' }),
      ];
    }
    default:
      return [];
  }
}

export function detailPrompt(type?: Pick<TicketType, 'category' | 'key'>) {
  if (type?.category === 'query') return { label: 'Description', placeholder: 'Describe your question. What do you want to know?' };
  if (type?.category === 'complaint') return { label: 'What happened?', placeholder: 'What went wrong?' };
  switch (type?.key) {
    case 'r_feature': return { label: 'Problem or goal', placeholder: 'What should happen, and why does your team need it?' };
    case 'r_tool': return { label: 'Problem or goal', placeholder: 'What should the tool do, and why does your team need it?' };
    case 'r_change': return { label: 'How it should work', placeholder: 'What should happen instead?' };
    case 'r_data': return { label: 'Details', placeholder: 'Exact columns, filters, or anything else we should know.' };
    case 'r_access_tool':
    case 'r_access_planner':
    case 'r_account': return null;
    default: return { label: 'Details', placeholder: 'What should happen, and why does your team need it?' };
  }
}

export function validateTicketAnswers(fields: Field[], input: TicketAnswers): { answers: TicketAnswers; error?: string } {
  const answers: TicketAnswers = {};
  for (const item of fields) {
    if (item.when && !item.when(input)) continue;
    const raw = input[item.key];
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (!value?.length) {
      if (item.required) return { answers, error: `Complete “${item.label}”.` };
      continue;
    }
    if (item.kind === 'multi' ? !Array.isArray(value) || value.some(choice => !item.choices?.includes(choice))
      : typeof value !== 'string' || (item.choices && !item.choices.includes(value))) {
      return { answers, error: `Choose a valid answer for “${item.label}”.` };
    }
    if (typeof value === 'string') {
      if (item.maxLength && value.length > item.maxLength) return { answers, error: `Keep “${item.label}” within ${item.maxLength} characters.` };
      const email = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
      const date = item.kind === 'date' ? new Date(value) : null;
      if ((item.kind === 'email' && !email.test(value)) ||
          (item.kind === 'emails' && value.split(',').some(entry => !email.test(entry.trim()))) ||
          (item.kind === 'phone' && (!/^\+?[\d\s()-]+$/.test(value) || !/^\d{10,15}$/.test(value.replace(/\D/g, '')))) ||
          (date && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value))) {
        return { answers, error: `Enter a valid value for “${item.label}”.` };
      }
    }
    answers[item.key] = Array.isArray(value) ? [...new Set(value)] : value;
  }
  if (typeof answers.from === 'string' && typeof answers.to === 'string' && answers.from > answers.to) {
    return { answers, error: 'The end of the date range must be on or after the start.' };
  }
  if (['Termination', 'Absconding'].includes(String(answers.exitType)) && answers.removeAccess !== 'Immediately') {
    return { answers, error: 'Select immediate access removal for termination or absconding.' };
  }
  return { answers };
}

export function filedAnswers(intake: TicketIntake | null | undefined, target: string) {
  if (!intake?.form) return [];
  const { subtype, answers } = intake.form;
  // The ticket may be re-routed later. Keep labels from the form that was originally filed.
  const category = intake.form.category;
  return ticketFields({ key: subtype, category }, target).flatMap(({ key, label }) => {
    const value = answers[key];
    return value ? [{ label, value: Array.isArray(value) ? value.join(', ') : value }] : [];
  });
}

export function ticketWorkDescription(description: string, intake: TicketIntake | null | undefined, target: string) {
  return [description, ...filedAnswers(intake, target).map(({ label, value }) => `${label}: ${value}`)].join('\n\n');
}

export function needsCostApproval(intake: TicketIntake | null | undefined) {
  return intake?.key === 'r_tool' && ['Yes', 'Not sure'].includes(String(intake.form?.answers.cost));
}

export function canFastTrackChange(intake: TicketIntake | null | undefined) {
  return intake?.key === 'r_change' && (!intake.form || intake.form.answers.changeSize === CHANGE_SIZES[0]);
}

/** The requested changes are shared with the team. Keep employee and contact data private to the requester and staff. */
export function hidePersonalAnswers(intake: TicketIntake | null | undefined) {
  if (!intake?.form) return intake;
  const answers = { ...intake.form.answers };
  for (const key of ['personName', 'personEmployeeId', 'personEmail', 'personMobile', 'managerEmail', 'colleagueEmail', 'shareWith']) delete answers[key];
  return { ...intake, form: { ...intake.form, answers } };
}

export function sameTicketAnswers(current: TicketAnswers, previous: TicketAnswers) {
  const keys = Object.keys(current);
  return keys.length === Object.keys(previous).length && keys.every(key =>
    JSON.stringify(current[key]) === JSON.stringify(previous[key]));
}
