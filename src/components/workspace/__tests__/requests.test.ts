import { describe, expect, it } from 'vitest';
import { hidePersonalAnswers, ticketFields, validateTicketAnswers } from '@/lib/helpdesk-form';
import { createDemoData } from '@/lib/demo';
import type { TechRequest, WorkItem } from '@/lib/types';
import { mutateDemo, requestPermissions, requestStage, requestWork, roleLabel, viewAs } from '../lib';

const demo = () => createDemoData(new Date('2026-11-04T12:00:00+05:30'));
const ask = { title: 'Size chart on product pages', description: 'Customers ask which size fits. Add a size chart under the size picker.', category: 'feature', priority: 'medium', neededBy: null } as const;

describe('requests from other teams', () => {
  it('reads each stage from the work a request became', () => {
    const data = demo();
    const request = data.techRequests.find(r => r.status === 'assigned')!;
    const withStatus = (status: WorkItem['status']) => ({ ...data, items: data.items.map(item => item.id === request.itemId ? { ...item, status } : item) });
    expect(requestStage(withStatus('todo'), request)).toBe('assigned');
    expect(requestStage(withStatus('in_progress'), request)).toBe('in_progress');
    // A blocker is the tech team's to clear, so the requester sees work in progress.
    expect(requestStage(withStatus('blocked'), request)).toBe('in_progress');
    expect(requestStage(withStatus('in_review'), request)).toBe('checking');
    expect(requestStage(withStatus('done'), request)).toBe('done');
    expect(requestStage(data, { ...request, status: 'new' })).toBe('with_pm');
    expect(requestStage(data, { ...request, status: 'forwarded' })).toBe('with_lead');
    expect(requestStage(data, { ...request, status: 'declined' })).toBe('declined');
  });

  it('sends a new request straight to the tech lead when the workspace has no project manager', () => {
    const data = { ...demo(), noProjectManager: true };
    const request = data.techRequests.find(r => r.status === 'new')!;
    expect(requestStage(data, request)).toBe('with_lead');
    expect(requestStage(data, { ...request, status: 'forwarded' })).toBe('with_lead');
    // The tech lead can still assign or decline it, and the requester can still change it.
    const lead = data.members.find(m => m.role === 'tech_lead')!;
    expect(requestPermissions({ ...data, currentUser: lead }, request)).toMatchObject({ assign: true, decline: true });
  });

  it('prefers the live ticket over the server summary, and uses the summary when the ticket is not visible', () => {
    const data = demo();
    const request = data.techRequests.find(r => r.status === 'assigned')!;
    const stale: TechRequest = { ...request, work: { ...request.work!, status: 'todo', assigneeName: 'Someone else' } };
    const item = data.items.find(i => i.id === request.itemId)!;
    expect(requestWork(data, stale)).toMatchObject({ key: item.key, status: item.status, assigneeId: item.assigneeId });
    expect(requestWork({ ...data, items: [] }, stale)).toMatchObject({ status: 'todo', assigneeName: 'Someone else' });
  });

  it('shows a requester their own and their team’s requests, with progress, and nothing from the tech team', () => {
    const data = demo();
    const view = viewAs(data, 'demo-rahul');
    expect(view.currentUser.role).toBe('requester');
    expect(view.items).toEqual([]);
    expect(view.members.map(m => m.id)).toEqual(['demo-rahul', 'demo-zoya']);
    expect(view.projects).toEqual([]);
    expect(view.techRequests.length).toBeGreaterThan(0);
    expect(view.techRequests.every(r => r.departmentId === 'demo-team-2')).toBe(true);
    // Progress comes along, because the requester cannot see the ticket itself.
    const assigned = view.techRequests.find(r => r.status === 'assigned')!;
    expect(requestStage(view, assigned)).toBe(requestStage(data, assigned));
    expect(assigned.work?.assigneeName).toBe('Arjun Patil');
  });

  it('offers active Tech projects by name and uses their catalogue owner for access requests', () => {
    const data = demo();
    const commerce = data.projects.find(project => project.id === 'demo-commerce')!;
    const archived = data.projects.find(project => project.id === 'demo-inventory')!;
    archived.isArchived = true;
    data.settings.helpdeskTools = [{ id: 'demo-tool', name: 'commerce', owningDepartmentId: 'demo-team-2' }];
    const view = viewAs(data, 'demo-priya');
    expect(view.helpdeskProjects).toContainEqual({ id: commerce.id, name: commerce.name });
    expect(view.helpdeskProjects?.map(project => project.name)).not.toContain('Ad hoc');
    expect(view.helpdeskProjects?.map(project => project.id)).not.toContain(archived.id);
    const action = { action: 'createTechRequest', ...ask, subtype: 'r_access_tool', projectId: commerce.id, departmentId: 'demo-team-1',
      answers: { accessAction: 'New access', accessLevel: 'Edit', forWhom: 'Me', reason: 'New project or task', duration: 'Permanent', ownsTool: 'No' } } as const;
    const raised = mutateDemo(data, action, view.currentUser).techRequests[0];
    expect(raised).toMatchObject({ tool: 'Commerce', toolId: 'demo-tool', approvalDepartmentId: 'demo-team-2' });
    expect(() => mutateDemo(data, { ...action, projectId: archived.id }, view.currentUser)).toThrow('Choose an active Tech project.');
  });

  it('requires tool-owner approval at Tech after a member’s team sends the request to Product', () => {
    let data = demo();
    const member = data.members.find(person => person.id === 'demo-zoya')!;
    const teamLead = data.members.find(person => person.id === 'demo-rahul')!;
    const toolOwner = data.members.find(person => person.id === 'demo-priya')!;
    const product = data.members.find(person => person.role === 'project_manager')!;
    const tech = data.members.find(person => person.role === 'tech_lead')!;
    data.settings.helpdeskTools = [{ id: 'demo-tool', name: 'Commerce', owningDepartmentId: toolOwner.departmentId! }];
    data = mutateDemo(data, { action: 'createTechRequest', ...ask, subtype: 'r_access_tool', departmentId: member.departmentId!, toolId: 'demo-tool',
      answers: { accessAction: 'New access', accessLevel: 'Edit', forWhom: 'Me', reason: 'New project or task', duration: 'Permanent', ownsTool: 'No' } }, member);
    const { id } = data.techRequests[0];
    const approval = { action: 'decideDepartmentApproval', id, approved: true } as const;
    expect(viewAs(data, toolOwner.id).techRequests.some(request => request.id === id)).toBe(false);
    data = mutateDemo(data, approval, teamLead);
    expect(requestStage(data, data.techRequests[0])).toBe('with_pm');
    expect(viewAs(data, toolOwner.id).techRequests.some(request => request.id === id)).toBe(false);

    data = mutateDemo(data, { action: 'rerouteTicket', id, subtype: 'r_access_tool', reason: 'Tech handles this access request.' }, product);
    const ownerView = viewAs(data, toolOwner.id);
    expect(ownerView.techRequests.find(request => request.id === id)).toBeDefined();
    expect(requestStage(data, data.techRequests[0])).toBe('waiting_approval');
    expect(requestPermissions({ ...data, currentUser: tech }, data.techRequests[0]).assign).toBe(false);
    data = mutateDemo(data, approval, toolOwner);
    expect(requestStage(data, data.techRequests[0])).toBe('with_lead');
    expect(requestPermissions({ ...data, currentUser: tech }, data.techRequests[0]).assign).toBe(true);
  });

  it('requires only the visible answers for conditional access, account, and data forms', () => {
    const access = ticketFields({ key: 'r_access_tool', category: 'request' }, 'Microsoft Planner');
    const accessAnswers = { accessAction: 'New access', accessLevel: 'Member', forWhom: 'Me', reason: 'New joiner', duration: 'Permanent', ownsTool: 'Yes' };
    expect(validateTicketAnswers(access, accessAnswers).error).toContain('Which plan?');
    const validAccess = { ...accessAnswers, plan: 'Q1 launch', personEmail: 'unused@example.com' };
    expect(validateTicketAnswers(access, validAccess)).toEqual({ answers: { ...accessAnswers, plan: 'Q1 launch' } });
    expect(validateTicketAnswers(access, { ...validAccess, forWhom: 'Someone else' }).error).toContain('Their name');
    expect(validateTicketAnswers(access, { ...validAccess, duration: 'Custom date' }).error).toContain('End date');

    const data = ticketFields({ key: 'r_data', category: 'request' });
    const exportAnswers = { dataType: 'Orders', period: 'Custom range', detailLevel: 'By day', from: '2026-11-12', to: '2026-11-10', channels: ['Website'], format: 'CSV', recurrence: 'One-time' };
    expect(validateTicketAnswers(data, exportAnswers).error).toContain('end of the date range');
    expect(validateTicketAnswers(data, { ...exportAnswers, to: '2026-11-30', channels: [] }).error).toContain('Channels');

    const account = ticketFields({ key: 'r_account', category: 'request' }, '', ['Sales']);
    const person = { personName: 'Pat Example', personEmployeeId: 'UG-100', personEmail: 'pat@example.com', personMobile: '1234567890', department: 'Sales', managerEmail: 'manager@example.com' };
    const leaver = { accountAction: 'Leaver – system cleanup (HR)', ...person, exitType: 'Termination', lastDay: '2026-11-12', removeAccess: 'At end of last working day', removeTools: ['Microsoft Planner'] };
    expect(validateTicketAnswers(account, leaver).error).toContain('immediate');
    const complete = validateTicketAnswers(account, { ...leaver, removeAccess: 'Immediately' });
    expect(complete.error).toBeUndefined();
    const intake = { key: 'r_account', label: 'Account setup or removal', help: '', queue: 'tech', category: 'request', active: true,
      form: { subtype: 'r_account', category: 'request', answers: complete.answers } } as const;
    expect(hidePersonalAnswers(intake)?.form?.answers).toMatchObject({ removeAccess: 'Immediately' });
    expect(hidePersonalAnswers(intake)?.form?.answers.personEmail).toBeUndefined();
  });

  it('gives a developer only the requests behind their own work', () => {
    const data = demo();
    const view = viewAs(data, 'demo-arjun');
    const own = new Set(view.items.map(item => item.id));
    expect(view.techRequests.length).toBeGreaterThan(0);
    expect(view.techRequests.every(r => r.itemId && own.has(r.itemId))).toBe(true);
  });

  it('files a request under the requester’s own team, refuses anyone without a team, and only the tech lead assigns it', () => {
    let data = demo();
    const priya = data.members.find(m => m.id === 'demo-priya')!;
    // Without a team, nobody can raise a request, so nobody can pick a team and read its requests.
    const noTeam = { ...data, members: data.members.map(m => m.id === 'demo-priya' ? { ...m, departmentId: null } : m) };
    expect(() => mutateDemo(noTeam, { action: 'createTechRequest', ...ask, departmentId: 'demo-team-2' }, { ...priya, departmentId: null })).toThrow('add you to your team');
    expect(() => mutateDemo(data, { action: 'createTechRequest', ...ask, departmentId: 'demo-team-2' }, priya)).toThrow('your own team only');
    data = mutateDemo(data, { action: 'createTechRequest', ...ask, departmentId: 'demo-team-1' }, priya);
    const raised = data.techRequests.find(r => r.title === ask.title)!;
    expect(raised).toMatchObject({ status: 'new', requesterId: 'demo-priya', requesterName: 'Priya Kapoor', key: 'REQ-009', tool: '' });
    expect(raised.departmentId).toBe('demo-team-1');

    const admin = data.currentUser;
    data = mutateDemo(data, { action: 'assignTechRequest', id: raised.id, type: 'task', assigneeId: 'demo-aarav', title: ask.title, projectId: 'demo-commerce', phaseId: null, priority: 'high', estimateHours: 6, dueDate: '2026-11-09' }, admin);
    const assigned = data.techRequests.find(r => r.id === raised.id)!;
    const ticket = data.items.find(i => i.id === assigned.itemId)!;
    expect(ticket).toMatchObject({ type: 'task', status: 'todo', assigneeId: 'demo-aarav', estimateHours: 6, dueDate: '2026-11-09', description: ask.description });
    expect(assigned.work).toMatchObject({ key: ticket.key, assigneeName: 'Aarav Mehta' });
    // Once reviewed, a request no longer changes, and it cannot be decided twice.
    expect(() => mutateDemo(data, { action: 'updateTechRequest', id: raised.id, patch: { priority: 'urgent' } }, priya)).toThrow();
    expect(() => mutateDemo(data, { action: 'declineTechRequest', id: raised.id, reason: 'Too late' }, admin)).toThrow();
  });

  it('turns a broken thing into a bug with no estimate or date, and refuses archived or duplicate teams', () => {
    let data = demo();
    const rahul = data.members.find(m => m.id === 'demo-rahul')!;
    // People in other teams ask for a new tool or a new feature. A project manager files it as broken when it is.
    expect(() => mutateDemo(data, { action: 'createTechRequest', ...ask, title: 'Checkout button missing', category: 'problem', departmentId: 'demo-team-2' }, rahul)).toThrow('New tool or New feature');
    data = mutateDemo(data, { action: 'createTechRequest', ...ask, title: 'Checkout button missing', category: 'feature', departmentId: 'demo-team-2' }, rahul);
    const broken = data.techRequests.find(r => r.title === 'Checkout button missing')!;
    data = mutateDemo(data, { action: 'editTechRequest', id: broken.id, patch: { category: 'problem' } }, data.members.find(m => m.role === 'project_manager')!);
    data = mutateDemo(data, { action: 'assignTechRequest', id: broken.id, type: 'bug', assigneeId: 'demo-arjun', title: broken.title, projectId: 'demo-commerce', phaseId: null, priority: 'urgent', severity: 'critical' }, data.currentUser);
    const bug = data.items.find(i => i.id === data.techRequests.find(r => r.id === broken.id)!.itemId)!;
    expect(bug).toMatchObject({ type: 'bug', status: 'open', severity: 'critical', estimateHours: 0, dueDate: null });

    data = mutateDemo(data, { action: 'updateDepartment', id: 'demo-team-2', isArchived: true }, data.currentUser);
    expect(() => mutateDemo(data, { action: 'createTechRequest', ...ask, departmentId: 'demo-team-2' }, rahul)).toThrow('no longer takes requests');
    expect(() => mutateDemo(data, { action: 'createDepartment', name: ' sales ' }, data.currentUser)).toThrow('A team with this name already exists.');
  });

  it('lets several members of a team raise requests, and each sees the others’ requests', () => {
    const data = demo();
    expect(new Set(data.members.map(m => m.id)).size).toBe(data.members.length);
    const ecommerce = data.members.filter(m => m.role === 'requester' && m.departmentId === 'demo-team-2');
    expect(ecommerce.map(m => [m.name, roleLabel(data, m)])).toEqual([['Rahul Verma', 'E-commerce team lead'], ['Zoya Khan', 'E-commerce team']]);
    const zoyas = data.techRequests.filter(r => r.requesterId === 'demo-zoya').map(r => r.id);
    const rahuls = data.techRequests.filter(r => r.requesterId === 'demo-rahul').map(r => r.id);
    expect(zoyas.length).toBeGreaterThan(0);
    expect(rahuls.length).toBeGreaterThan(0);
    for (const id of ['demo-rahul', 'demo-zoya']) expect(viewAs(data, id).techRequests.map(r => r.id)).toEqual(expect.arrayContaining([...zoyas, ...rahuls]));
    // Another team sees neither.
    expect(viewAs(data, 'demo-priya').techRequests.some(r => [...zoyas, ...rahuls].includes(r.id))).toBe(false);
  });

  it('marks who leads a team, and clears it when the person moves to the tech team', () => {
    let data = demo();
    const admin = data.currentUser;
    data = mutateDemo(data, { action: 'createMember', name: 'Ira Sen', email: 'ira@example.com', role: 'requester', capacity: 33, departmentId: 'demo-team-1', isTeamLead: false }, admin);
    let ira = data.members.find(m => m.email === 'ira@example.com')!;
    expect(roleLabel(data, ira)).toBe('Sales team');
    data = mutateDemo(data, { action: 'updateMember', id: ira.id, patch: { isTeamLead: true } }, admin);
    ira = data.members.find(m => m.id === ira.id)!;
    // A team can have more than one lead.
    expect(data.members.filter(m => m.departmentId === 'demo-team-1' && m.isTeamLead).map(m => m.name)).toEqual(['Priya Kapoor', 'Ira Sen']);
    expect(roleLabel(data, ira)).toBe('Sales team lead');
    data = mutateDemo(data, { action: 'updateMember', id: ira.id, patch: { role: 'developer', capacity: 33 } }, admin);
    expect(data.members.find(m => m.id === ira.id)).toMatchObject({ role: 'developer', departmentId: null, isTeamLead: false });
    expect(() => mutateDemo(data, { action: 'updateMember', id: ira.id, patch: { isTeamLead: true } }, admin)).toThrow('Only someone in a team outside tech can lead it.');
    // A developer added from the Team page never leads another team.
    data = mutateDemo(data, { action: 'createMember', name: 'Dev Rao', email: 'dev@example.com', role: 'developer', capacity: 33, isTeamLead: true }, admin);
    expect(data.members.find(m => m.email === 'dev@example.com')).toMatchObject({ departmentId: null, isTeamLead: false });
    expect(roleLabel(data, { ...ira, role: 'requester', departmentId: null, isTeamLead: false })).toBe('No team yet');
  });

  it('passes a request from the project manager to the tech lead, and keeps each step in its history', () => {
    let data = demo();
    const priya = data.members.find(m => m.id === 'demo-priya')!;
    const kavya = data.members.find(m => m.id === 'demo-kavya')!;
    const lead = data.currentUser;
    data = mutateDemo(data, { action: 'createTechRequest', ...ask, tool: 'Shopify', departmentId: 'demo-team-1' }, priya);
    const id = data.techRequests.find(r => r.title === ask.title)!.id;
    const now = () => data.techRequests.find(r => r.id === id)!;
    expect(requestStage(data, now())).toBe('with_pm');
    // A project manager cannot assign. They correct the request, then forward it with a note only the tech side reads.
    expect(() => mutateDemo(data, { action: 'assignTechRequest', id, type: 'task', assigneeId: 'demo-aarav', title: ask.title, projectId: 'demo-commerce', phaseId: null, priority: 'medium', estimateHours: 4, dueDate: null }, kavya)).toThrow();
    data = mutateDemo(data, { action: 'editTechRequest', id, patch: { title: 'Size chart under the size picker' } }, kavya);
    data = mutateDemo(data, { action: 'forwardTechRequest', id, priority: 'high', note: 'Finance agreed. Start with the shirts.' }, kavya);
    expect(now()).toMatchObject({ status: 'forwarded', priority: 'high', forwardedById: 'demo-kavya', title: 'Size chart under the size picker' });
    expect(requestStage(data, now())).toBe('with_lead');
    expect(now().comments).toMatchObject([{ body: 'Finance agreed. Start with the shirts.', internal: true, authorRole: 'project_manager' }]);
    // Once forwarded, the requester and the project manager can no longer change it. Comments still work.
    expect(() => mutateDemo(data, { action: 'updateTechRequest', id, patch: { priority: 'urgent' } }, priya)).toThrow('already forwarded');
    expect(() => mutateDemo(data, { action: 'declineTechRequest', id, reason: 'Not now' }, kavya)).toThrow('already forwarded');
    data = mutateDemo(data, { action: 'addRequestComment', requestId: id, body: 'The size chart images are in the shared drive.' }, priya);
    // The tech lead sends it back with a reason, and the project manager forwards it again.
    data = mutateDemo(data, { action: 'returnTechRequest', id, reason: 'Which product types need it?' }, lead);
    expect(now()).toMatchObject({ status: 'new', forwardedById: null, forwardedAt: null });
    data = mutateDemo(data, { action: 'forwardTechRequest', id }, kavya);
    data = mutateDemo(data, { action: 'assignTechRequest', id, type: 'task', assigneeId: 'demo-aarav', title: now().title, projectId: 'demo-commerce', phaseId: null, priority: 'high', estimateHours: 6, dueDate: '2026-11-09', note: 'Aarav starts Monday.' }, lead);
    expect(requestStage(data, now())).toBe('assigned');
    expect(now().history.map(e => e.action)).toEqual(['tech_request.created', 'tech_request.updated', 'tech_request.forwarded', 'tech_request.returned', 'tech_request.forwarded', 'tech_request.assigned']);

    // The requester sees their own words and the public steps, never the tech side's notes.
    const view = viewAs(data, 'demo-priya').techRequests.find(r => r.id === id)!;
    expect(view.comments.map(c => c.body)).toEqual(['The size chart images are in the shared drive.']);
    expect(view.history.map(e => e.action)).toEqual(['tech_request.created', 'tech_request.updated', 'tech_request.forwarded', 'tech_request.forwarded', 'tech_request.assigned']);
    expect(view.history.find(e => e.action === 'tech_request.forwarded')?.note).toBeNull();
    expect(view.history.at(-1)?.note).toBe('Aarav starts Monday.');
  });

  it('lets the tech lead act on a new request when no project manager has reviewed it', () => {
    let data = demo();
    const request = data.techRequests.find(r => r.status === 'new')!;
    const lead = data.currentUser;
    expect(requestPermissions(data, request)).toMatchObject({ assign: true, decline: true, edit: true, sendBack: false });
    expect(() => mutateDemo(data, { action: 'returnTechRequest', id: request.id, reason: 'Check it' }, lead)).toThrow('still with a project manager');
    data = mutateDemo(data, { action: 'declineTechRequest', id: request.id, reason: 'Already possible in the CMS.' }, lead);
    expect(requestStage(data, data.techRequests.find(r => r.id === request.id)!)).toBe('declined');
  });

  it('gives a project manager every team’s requests and nothing from the tech team', () => {
    const data = demo();
    const view = viewAs(data, 'demo-kavya');
    expect(view.currentUser.role).toBe('project_manager');
    expect(view.techRequests.map(r => r.id)).toEqual(data.techRequests.map(r => r.id));
    expect(view).toMatchObject({ items: [], projects: [], leaves: [], requests: [], activities: [] });
    expect(view.members.map(m => m.id)).toEqual(['demo-kavya']);
    // The tech side's notes come along for a project manager.
    expect(view.techRequests.some(r => r.comments.some(c => c.internal))).toBe(true);
    const forwarded = view.techRequests.find(r => r.status === 'forwarded')!;
    const fresh = view.techRequests.find(r => r.status === 'new')!;
    expect(requestPermissions(view, fresh)).toMatchObject({ forward: true, decline: true, edit: true, assign: false, sendBack: false });
    expect(requestPermissions(view, forwarded)).toMatchObject({ forward: false, decline: false, edit: false, assign: false });
    expect(roleLabel(data, view.currentUser)).toBe('Product manager');
  });

  it('keeps tech-side comments from requesters, and lets people remove only their own comments', () => {
    let data = demo();
    const neha = data.members.find(m => m.id === 'demo-neha')!;
    const kavya = data.members.find(m => m.id === 'demo-kavya')!;
    const request = data.techRequests.find(r => r.requesterId === 'demo-neha' && r.comments.length)!;
    expect(viewAs(data, 'demo-neha').techRequests.find(r => r.id === request.id)!.comments.every(c => !c.internal)).toBe(true);
    expect(() => mutateDemo(data, { action: 'addRequestComment', requestId: request.id, body: 'Secret', internal: true }, neha)).toThrow();
    data = mutateDemo(data, { action: 'addRequestComment', requestId: request.id, body: 'Monday 10 am is the launch.' }, neha);
    const added = data.techRequests.find(r => r.id === request.id)!.comments.at(-1)!;
    expect(() => mutateDemo(data, { action: 'deleteRequestComment', id: added.id }, kavya)).toThrow('only your own');
    data = mutateDemo(data, { action: 'deleteRequestComment', id: added.id }, data.currentUser);
    expect(data.techRequests.find(r => r.id === request.id)!.comments.some(c => c.id === added.id)).toBe(false);
  });

  it('keeps a plan as a draft for the tech side, sends it in versions, and lets the requester confirm the one they read', () => {
    let data = demo();
    const kavya = data.members.find(m => m.id === 'demo-kavya')!;
    const neha = data.members.find(m => m.id === 'demo-neha')!;
    const request = data.techRequests.find(r => r.requesterId === 'demo-neha' && r.status === 'forwarded')!;
    const plan = { features: [{ id: 'a', text: 'Meta pixel on the landing page' }, { id: 'b', text: 'Purchase event' }], timeline: [{ id: 't2', title: 'Live', date: '2026-11-09' }, { id: 't1', title: 'Test event', date: '2026-11-06' }], notes: 'Add-to-cart is not included.' };
    data = mutateDemo(data, { action: 'savePlan', id: request.id, plan }, kavya);
    const now = () => data.techRequests.find(r => r.id === request.id)!;
    // The timeline is kept in date order. A draft is not sent, so the requester sees nothing yet.
    expect(now().plan?.timeline.map(t => t.title)).toEqual(['Test event', 'Live']);
    expect(now().sharedPlan).toBeNull();
    expect(viewAs(data, 'demo-neha').techRequests.find(r => r.id === request.id)?.plan).toBeNull();
    expect(() => mutateDemo(data, { action: 'confirmPlan', id: request.id, version: 1 }, neha)).toThrow('no plan');
    data = mutateDemo(data, { action: 'sharePlan', id: request.id, plan, message: 'Please check the dates.' }, kavya);
    expect(now().sharedPlan).toMatchObject({ version: 1, sharedById: 'demo-kavya', confirmedAt: null });
    const nehaView = viewAs(data, 'demo-neha').techRequests.find(r => r.id === request.id)!;
    expect(nehaView.sharedPlan?.features).toHaveLength(2);
    expect(nehaView.history.find(e => e.action === 'tech_request.plan_shared')).toMatchObject({ note: 'Please check the dates.', payload: { version: 1 } });
    // A second version arrives before Neha confirms. Confirming the first one is refused, so nobody agrees to a plan they did not read.
    data = mutateDemo(data, { action: 'sharePlan', id: request.id, plan: { ...plan, notes: 'Add-to-cart comes next month.' } }, kavya);
    expect(() => mutateDemo(data, { action: 'confirmPlan', id: request.id, version: 1 }, neha)).toThrow('newer version');
    expect(() => mutateDemo(data, { action: 'confirmPlan', id: request.id, version: 2 }, kavya)).toThrow();
    data = mutateDemo(data, { action: 'confirmPlan', id: request.id, version: 2 }, neha);
    expect(now().sharedPlan).toMatchObject({ version: 2, confirmedById: 'demo-neha' });
    // Every version stays in the conversation.
    expect(now().history.filter(e => e.action === 'tech_request.plan_shared').map(e => e.payload.version)).toEqual([1, 2]);
    expect(now().history.at(-1)?.action).toBe('tech_request.plan_confirmed');
    expect(() => mutateDemo(data, { action: 'savePlan', id: request.id, plan }, neha)).toThrow();
  });
});


describe('Product tickets for the Tech lead', () => {
  it('restricts direct creation to Product and keeps the ticket visible to both queues', () => {
    const data = demo();
    const manager = data.members.find(m => m.role === 'project_manager')!;
    const lead = data.members.find(m => m.role === 'tech_lead')!;
    const send = { action: 'raiseProductTicket', id: crypto.randomUUID(), task: 'feature', tool: 'Shopify', ...ask } as const;
    for (const actor of data.members.filter(m => m.role !== 'project_manager')) {
      expect(() => mutateDemo(data, send, actor)).toThrow('Only a Product manager');
    }
    const next = mutateDemo(data, send, manager);
    const ticket = next.techRequests[0];
    expect(ticket).toMatchObject({ requesterId: manager.id, queueOwnerId: lead.id, status: 'forwarded', itemId: null });
    expect(requestPermissions(viewAs(next, manager.id), ticket).assign).toBe(false);
    expect(requestPermissions(viewAs(next, lead.id), ticket).assign).toBe(true);
    expect(viewAs(next, manager.id).techRequests[0].id).toBe(ticket.id);
    expect(viewAs(next, 'demo-priya').techRequests.some(r => r.id === ticket.id)).toBe(false);
    const returned = mutateDemo(next, { action: 'returnTechRequest', id: ticket.id, reason: 'Please add the plan.' }, lead);
    expect(requestPermissions(viewAs(returned, manager.id), returned.techRequests[0]).forward).toBe(true);
  });

  it('keeps review notes private and lets the tech lead assign or return a ticket sent for input', () => {
    let data = demo();
    const manager = data.members.find(m => m.role === 'project_manager')!;
    const lead = data.members.find(m => m.role === 'tech_lead')!;
    const requester = data.members.find(m => m.id === 'demo-priya')!;
    const ticket = data.techRequests[0];
    Object.assign(ticket, { requesterId: requester.id, status: 'new', itemId: null, work: null, queueOwnerId: manager.id,
      productApprovedAt: null, intake: { queue: 'product', key: 'r_feature', category: 'request', label: 'New feature' } });
    const send = { action: 'forwardTechRequest', id: ticket.id, forInput: true } as const;
    expect(() => mutateDemo(data, send, manager)).toThrow('reason');
    data = mutateDemo(data, { ...send, note: 'Private feasibility check' }, manager);
    expect(requestPermissions(viewAs(data, lead.id), data.techRequests[0])).toMatchObject({ assign: true, sendBack: true });
    expect(JSON.stringify(viewAs(data, requester.id))).not.toContain('Private feasibility check');
    data = mutateDemo(data, { action: 'returnTechRequest', id: ticket.id, reason: 'Feasible' }, lead);
    expect(requestPermissions(viewAs(data, manager.id), data.techRequests[0])).toMatchObject({ approve: true, forward: false });
  });
});
