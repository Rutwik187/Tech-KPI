"use client";

import { Fragment, useMemo, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { toast } from 'sonner';
import { useSearchParams } from 'next/navigation';
import { ArrowUpRight, Briefcase, Bug, CalendarDays, ChartColumn, Check, CircleHelp, Clock3, Forward, Hourglass, Inbox, KeyRound, Link2, ListChecks, ListTodo, Lock, MessageSquareText, Paperclip, Pencil, PencilLine, Plus, Search, Send, Sparkles, Ticket, Trash2, TriangleAlert, Undo2, Wrench, X } from 'lucide-react';
import type { DashboardData, Member, RequestCategory, RequestComment, RequestEvent, RequestMessageMode, RequestPlan, TechRequest, WorkItem } from '@/lib/types';
import { productTasks, type ProductTask, accessToolKind, catalogueToolForProject, legacyCategory, needsDepartmentReview, pendingApprovalDepartment, ticketCategories, ticketTargets, ticketTypes, workingTicketQueue, type TicketCategory } from '@/lib/helpdesk';
import { canFastTrackChange, detailPrompt, EXPECTED_IMPACTS, filedAnswers, FULLY_BLOCKED, needsCostApproval, sameTicketAnswers, ticketFields, validateTicketAnswers, type TicketAnswers } from '@/lib/helpdesk-form';
import { HelpdeskFields, requiredMark } from './helpdesk-fields';
import { isOrgAdmin, leadsWork } from '@/lib/permissions';
import { ADHOC_PROJECT_ID } from '@/lib/project-defaults';
import { addWorkingHours, dateKey, getWorkCalendar } from '@/lib/kpi';
import { workingHoursBetween } from '@/lib/kpi/calendar';
import { daysBetween } from '@/lib/timeline';
import { Avatar, EmptyState, FormDate, FormField, FormSelect, Modal, Panel, PriorityBadge } from '@/components/ui';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FieldGroup } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { activeDepartments, requesterCategories, categoryLabel, displayDate, displayDateTime, findDepartment, findMember, firstName, OPEN_STAGES, priorities, REQUEST_PARAM, requestCategories, requestPermissions, requestStage, requestWork, roleNames, routeFor, stageLabels, today, type MutationFn, type RequestActionKind, type RequestStage, type TechRequestInput, type WorkClassification } from './lib';
import { ClassificationFields, EstimateField, FormChoice, FormFooter } from './forms';
import { AttachmentDownloads, AttachmentPanel, FilePicker, uploadFiles, useMessageFiles } from './attachments';
import { PlanSection, PlanView } from './plan';
import { plural } from './timeline';
import { TicketDownload } from './ticket-download';
import { HelpdeskReports } from './helpdesk-reports';

const PRIORITY_OPTIONS = [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'urgent', label: 'Urgent' }];
const TICKET_PRIORITIES = [
  { value: 'urgent', label: 'P1 · Critical' },
  { value: 'high', label: 'P2 · High' },
  { value: 'medium', label: 'P3 · Medium' },
  { value: 'low', label: 'P4 · Low' },
];
const categoryIcons: Record<RequestCategory, ReactNode> = {
  tool: <Wrench aria-hidden="true" />, feature: <Sparkles aria-hidden="true" />, change: <PencilLine aria-hidden="true" />, problem: <TriangleAlert aria-hidden="true" />,
  data: <ChartColumn aria-hidden="true" />, access: <KeyRound aria-hidden="true" />, other: <CircleHelp aria-hidden="true" />,
};

/** Opens a request's details by putting its key in the address, so the link can be shared and survives a reload. */
export type OpenRequest = (request: TechRequest | null) => void;
/** Starts one of a request's forms: forward, assign, decline, send back, or edit. */
export type ActOnRequest = (kind: RequestActionKind, request: TechRequest) => void;

/**
 * The same team always gets the same colour, so a long list is easy to scan. Teams are numbered in the order they
 * were added, and each step of the golden angle lands far from the hues before it.
 */
function teamHue(data: DashboardData, id: string) {
  return Math.round(((findDepartment(data, id)?.position ?? 0) * 137.508 + 20) % 360);
}
/** A team's colour dot and name. Without `name`, only the dot shows, for rows that already show the name. */
export function TeamTag({ data, id, name = true }: { data: DashboardData; id: string; name?: boolean }) {
  const team = findDepartment(data, id);
  return <span className="team-tag" style={{ '--team-hue': teamHue(data, id) } as CSSProperties}><i aria-hidden="true" />{name && (team?.name ?? 'Former team')}</span>;
}
export function StageBadge({ stage, label = stageLabels[stage] }: { stage: RequestStage; label?: string }) {
  return <Badge variant="outline" className={clsx('stage-badge', `stage-${stage}`)}><i aria-hidden="true" />{label}</Badge>;
}
/** Someone named on a request appears with their avatar, even when this person sees no one else's profile. */
function personOf(data: DashboardData, id: string, name: string, role: Member['role'] = 'requester'): Member {
  return findMember(data, id) ?? { id, name, email: '', role, image: null, capacity: 0, isActive: true };
}
function requesterOf(data: DashboardData, request: TechRequest): Member {
  return personOf(data, request.requesterId, request.requesterName);
}
/** "today at 11:15", "yesterday", "3 days ago", then the date. */
function when(data: DashboardData, iso: string) {
  const timezone = data.settings.timezone;
  const days = daysBetween(dateKey(iso, timezone), today(timezone));
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timezone }).format(new Date(iso));
  return days <= 0 ? `today at ${time}` : days === 1 ? `yesterday at ${time}` : days < 7 ? `${days} days ago` : displayDate(iso);
}

/** Text with its web links made clickable. Requests often point to a sheet, a design, or an example page. */
function LinkedText({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"']+)/g);
  return <>{parts.map((part, index) => index % 2 === 1
    ? <a key={index} href={part.replace(/[.,;:!?)]+$/, '')} target="_blank" rel="noopener noreferrer">{part}</a>
    : <Fragment key={index}>{part}</Fragment>)}</>;
}
function RequestDetails({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 240 || text.split('\n').length > 4;
  return <div className="tech-request-details">
    <p className={clsx('request-description', long && !open && 'is-clamped')}><LinkedText text={text} /></p>
    {long && <Button variant="link" size="sm" className="details-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? 'Show less' : 'Show more'}</Button>}
  </div>;
}

const STEPS = ['Raised', 'Project manager', 'Tech lead', 'In progress', 'Done'];
/** Raised, project manager, tech lead, in progress, done. Each step says who does what next, in plain words. */
function RequestProgress({ data, request }: { data: DashboardData; request: TechRequest }) {
  const stage = requestStage(data, request);
  if (stage === 'answered' && request.intake?.category !== 'query') return <p className="request-progress-line">Tech resolved this ticket. The requester has 48 hours to close or reopen it.</p>;
  if (request.status === 'closed' && stage === 'done') {
    const completion = request.history.findLast(event => event.action === 'tech_request.completed');
    return <p className="request-progress-line">{completion ? `Completed by ${completion.actorName}.` : 'This ticket is complete.'}</p>;
  }
  const work = requestWork(data, request);
  // With no project manager, a request goes from raised straight to the tech lead, so that step is left out.
  if (request.intake) {
    const { category, queue } = request.intake;
    const smallChange = request.history.some(event => event.action === 'tech_request.product_approved' && event.payload.smallChange);
    const productStage = !request.productApprovedAt ? 'Approval' : !request.sharedPlan ? 'Ideation' : 'Discussion';
    const steps = category === 'query' ? ['Raised', queue === 'product' && !request.intake.forInput ? 'Product manager' : 'Tech lead', 'Answered']
      : queue === 'product' && category === 'request' && !smallChange && !request.intake.fromProduct && !request.intake.forInput ? ['Raised', 'Approval', 'Ideation', 'Discussion', 'Tech', 'Done']
      : category === 'complaint' ? ['Raised', ...(queue === 'product' ? ['Product'] : []), 'Tech', 'Fixing', 'Verify', 'Closed']
      : request.intake.fromProduct && stage === 'with_pm' ? ['Raised', 'Product', 'Tech', 'Done']
      : ['Raised', 'Tech', 'Done'];
    const queryStep = steps[1];
    if (request.teamApprovalStatus) steps.splice(1, 0, 'Team approval');
    if (request.approvalDepartmentId && steps.includes('Tech')) steps.splice(steps.indexOf('Tech'), 0, 'Tool approval');
    const active = stage === 'waiting_approval' ? (request.teamApprovalStatus === 'pending' ? 'Team approval' : 'Tool approval')
      : category === 'query' ? (stage === 'answered' || stage === 'closed' ? 'Answered' : queryStep)
      : stage === 'with_pm' && request.intake.fromProduct ? 'Product'
      : stage === 'with_pm' ? (category === 'request' ? productStage : 'Product')
      : stage === 'done' ? steps.at(-1)
      : category === 'complaint' && stage === 'checking' ? 'Verify'
      : category === 'complaint' && (stage === 'assigned' || stage === 'in_progress') ? 'Fixing' : 'Tech';
    const current = steps.indexOf(active ?? '');
    const complete = stage === 'done' || stage === 'closed';
    const instruction = stage === 'waiting_approval' ? (request.teamApprovalStatus === 'pending' ? 'The requester’s team lead reviews this ticket before it goes to Product.' : 'The team lead who owns this tool or data reviews it before Tech takes it.')
      : stage === 'answered' ? 'Read the answer and let the queue owner know if it helped.'
      : stage === 'closed' ? 'The query is closed.'
      : stage === 'with_pm' && request.intake.fromProduct ? 'Update the details and send the ticket back to Tech.'
      : stage === 'with_lead' && request.intake.forInput ? 'The Tech lead will reply, send it back to Product, or assign it to a developer.'
      : stage === 'with_pm' && category === 'request' ? (productStage === 'Approval' ? 'The Product manager reviews this with the CEO.'
        : productStage === 'Ideation' ? 'The Product manager is preparing a plan.' : request.sharedPlan?.confirmedAt ? 'The Product manager can now hand the confirmed plan to Tech.' : 'Review the plan before Product sends it to Tech.')
      : stage === 'with_pm' && category === 'query' ? 'The Product manager will reply here.'
      : stage === 'with_pm' ? 'The Product manager will review this ticket.'
      : stage === 'with_lead' ? 'The Tech lead will review this ticket.'
      : stage === 'done' ? 'The work is complete.' : work ? `${work.assigneeName} has the work.` : '';
    return <div className="request-progress">
      <ol className="request-steps" style={{ '--request-step-count': steps.length } as CSSProperties} aria-label={`Progress: ${active ?? stageLabels[stage]}`}>
        {steps.map((label, index) => <li key={label} className={clsx((complete || index < current) && 'is-done', !complete && index === current && 'is-current')} aria-current={!complete && index === current ? 'step' : undefined}>
          <span aria-hidden="true">{complete || index < current ? <Check /> : null}</span><em>{label}</em>
        </li>)}
      </ol>
      {smallChange && request.forwardedAt && <p className="request-progress-line">Small change, sent to Tech</p>}
      <p className="request-progress-line">{instruction}</p>
    </div>;
  }
  const steps = data.noProjectManager ? STEPS.filter(label => label !== 'Project manager') : STEPS;
  const step = (stage === 'with_pm' ? 1 : stage === 'with_lead' ? 2 : stage === 'done' ? 4 : 3) - (data.noProjectManager && stage !== 'with_pm' ? 1 : 0);
  const last = steps.length - 1;
  const who = work ? work.assigneeName.split(' ')[0] : 'A developer';
  const planned = work?.type === 'task' && work.dueDate && stage !== 'done' ? ` It is planned for ${displayDate(work.dueDate, { weekday: 'short' })}.` : '';
  const line = stage === 'with_pm' ? `A project manager is reviewing it.${data.currentUser.role === 'requester' ? ' They may ask you a question in the comments.' : ''}`
    : stage === 'with_lead' ? 'The tech lead is choosing who works on it.'
    : stage === 'assigned' ? `${who} will work on it.${planned}`
    : stage === 'in_progress' ? `${who} is working on it.${planned}`
    : stage === 'checking' ? `${who} finished it. The tech lead is checking it.`
    : `Done${work?.doneAt ? ` on ${displayDate(work.doneAt, { weekday: 'short' })}` : ''}.`;
  return <div className="request-progress">
    <ol className="request-steps" style={{ '--request-step-count': steps.length } as CSSProperties} aria-label={`Progress: ${stageLabels[stage]}`}>
      {steps.map((label, index) => <li key={label} className={clsx(index < step && 'is-done', index === step && 'is-current', step === last && 'is-done')}>
        <span aria-hidden="true">{index < step || step === last ? <Check /> : null}</span><em>{label}</em>
      </li>)}
    </ol>
    <p className="request-progress-line">{line}</p>
  </div>;
}

/** The ticket or bug a request became: its key, owner, and date. The tech lead and its developer can open it. */
function WorkLine({ data, request, onOpenItem }: { data: DashboardData; request: TechRequest; onOpenItem?: (id: string) => void }) {
  const work = requestWork(data, request);
  if (!work) return null;
  const owner = personOf(data, work.assigneeId, work.assigneeName, 'developer');
  const stage = requestStage(data, request);
  return <div className="request-work">
    <span className="request-work-kind" aria-hidden="true">{work.type === 'task' ? <ListTodo /> : <Bug />}</span>
    <span className="item-key">{work.key}</span>
    <span className="request-work-owner"><Avatar member={owner} size="small" />{owner.name}</span>
    {work.type === 'task' && work.dueDate && stage !== 'done' && <span className="request-work-date"><CalendarDays />{displayDate(work.dueDate)}</span>}
    {onOpenItem && request.itemId && data.items.some(i => i.id === request.itemId) && <Button variant="ghost" size="sm" className="request-work-open" onClick={() => onOpenItem(request.itemId!)}>Open {work.type === 'task' ? 'ticket' : 'bug'}<ArrowUpRight data-icon="inline-end" /></Button>}
  </div>;
}

type CardProps = { data: DashboardData; request: TechRequest; showRequester: boolean; onOpen: OpenRequest; actions?: ReactNode; children?: ReactNode };
function TechRequestCard({ data, request, showRequester, onOpen, actions, children }: CardProps) {
  const stage = requestStage(data, request);
  const day = today(data.settings.timezone);
  const late = !!request.neededBy && request.neededBy < day && stage !== 'done' && stage !== 'declined';
  const soon = !!request.neededBy && !late && daysBetween(day, request.neededBy) <= 2 && (stage === 'with_pm' || stage === 'with_lead');
  const { firstReply, resolution } = ticketTargets(request, data.settings);
  const firstAction = request.comments.some(comment => comment.authorRole !== 'requester')
    || request.history.some(event => ['tech_request.assigned', 'tech_request.reassigned', 'tech_request.forwarded'].includes(event.action));
  const target = !firstAction && firstReply ? firstReply : resolution;
  const elapsed = target && OPEN_STAGES.includes(stage) && stage !== 'waiting_approval' && stage !== 'answered' && !request.conversation?.waiting
    ? elapsedTicketHours(request, new Date(request.history.findLast(event => event.action === 'tech_request.reopened' || event.action === 'tech_request.department_approved')?.createdAt ?? request.createdAt), new Date(), getWorkCalendar(data)) : null;
  const remaining = target && elapsed !== null ? target - elapsed : null;
  return <article className={clsx('request-card', 'tech-request-card', `tech-request-${stage}`)}>
    <header className="request-card-head">
      <span className="item-key">{request.key}</span>
      <TeamTag data={data} id={request.departmentId} />
      <StageBadge stage={stage} label={request.invalid || request.duplicateOf || stage === 'answered' ? requesterTicketStatus(request, stage) : request.conversation?.waiting && OPEN_STAGES.includes(stage) ? 'Waiting for info' : stageLabels[stage]} />
    </header>
    <Button variant="ghost" className="request-title-link" onClick={() => onOpen(request)}>{request.title}</Button>
    <div className="request-facts">
      <span className="request-category">{categoryIcons[request.category]}{request.intake ? `${ticketCategories[request.intake.category].label} · ${request.intake.label}` : categoryLabel(request.category)}</span>
      {request.intake && <Badge variant="outline">{workingTicketQueue(request) === 'tech' ? 'Tech' : 'Product'}</Badge>}
      {request.intake?.forInput && <Badge variant="outline">From Product manager</Badge>}
      {request.intake?.forProductInput && <Badge variant="outline">From Tech lead</Badge>}
      {request.tool && <span className="request-tool">{request.tool}</span>}
      {request.intake ? <Badge variant="secondary">{TICKET_PRIORITIES.find(option => option.value === request.priority)?.label}</Badge> : <PriorityBadge priority={request.priority} />}
      {remaining !== null && <span className={remaining < 0 ? 'due-overdue' : undefined}><Clock3 aria-hidden="true" />{remaining < 0 ? `Late by ${plural(Math.ceil(-remaining), 'working hour')}` : `${plural(Math.ceil(remaining), 'working hour')} left`}</span>}
      {request.neededBy && <span className={clsx((late || soon) && 'due-overdue')}><CalendarDays />Needed by {displayDate(request.neededBy, { weekday: 'short' })}</span>}
    </div>
    <RequestDetails text={request.description} />
    <p className="request-raised">{showRequester && <><Avatar member={requesterOf(data, request)} size="small" /><strong>{request.requesterName}</strong></>}<span>Raised {when(data, request.createdAt)}</span>
      <span className="request-counts">
        {request.comments.length > 0 && <button type="button" onClick={() => onOpen(request)} aria-label={`${plural(request.comments.length, 'comment')} on ${request.key}`}><MessageSquareText aria-hidden="true" />{request.comments.length}</button>}
        {request.attachmentCount > 0 && <button type="button" onClick={() => onOpen(request)} aria-label={`${plural(request.attachmentCount, 'file')} on ${request.key}`}><Paperclip aria-hidden="true" />{request.attachmentCount}</button>}
      </span>
    </p>
    {children}
    {request.reviewNote && <p className="request-review"><MessageSquareText size={14} /><span><strong>{stage === 'declined' ? 'Why it was declined' : 'Note from the tech team'}:</strong> {request.reviewNote}</span></p>}
    <footer className="request-card-actions">
      <Button variant="ghost" size="sm" onClick={() => onOpen(request)}>Details</Button>
      {actions}
    </footer>
  </article>;
}

function requesterTicketStatus(request: TechRequest, stage: RequestStage) {
  if (request.duplicateOf) return 'Duplicate';
  if (request.invalid) return request.raisedAgainFrom ? 'Closed as invalid (final)' : 'Closed as invalid';
  if (request.teamApprovalStatus === 'pending') return 'Waiting for team approval';
  if (stage === 'with_pm' && request.parkedUntil && request.parkedUntil > today()) return 'Parked';
  if (OPEN_STAGES.includes(stage) && request.conversation?.waiting) return 'Needs your info';
  if (OPEN_STAGES.includes(stage) && request.conversation?.approval?.state === 'waiting') return 'Needs your approval';
  if (stage === 'with_pm' && request.intake?.category === 'request') {
    if (!request.productApprovedAt) return 'In approval';
    if (!request.sharedPlan) return 'Being planned';
    return request.sharedPlan.confirmedAt ? 'Plan confirmed' : 'Plan shared · your review';
  }
  if (stage === 'answered' && request.resolvedAt) {
    const hours = Math.ceil((Date.parse(request.resolvedAt) + 48 * 3_600_000 - Date.now()) / 3_600_000);
    return hours > 0 ? `${request.intake?.category === 'query' ? 'Answered' : 'Resolved'} · ${hours}h left to reopen` : 'Review window ended';
  }
  if (stage === 'with_lead') return 'With Tech';
  if (stage === 'in_progress' && request.intake?.category === 'complaint') return 'Being fixed';
  return stageLabels[stage];
}

function requesterTicketOwner(data: DashboardData, request: TechRequest, stage: RequestStage) {
  if (stage === 'answered') return request.requesterId === data.currentUser.id ? 'Your review' : `${request.requesterName}’s review`;
  if (stage === 'waiting_approval') {
    const department = findDepartment(data, pendingApprovalDepartment(request));
    return department ? `${department.name} team lead` : 'Owning team lead';
  }
  if (stage === 'with_pm') {
    if (request.sharedPlan && !request.sharedPlan.confirmedAt) return request.requesterId === data.currentUser.id ? 'Your review' : `${request.requesterName}’s review`;
    return 'Product manager';
  }
  return requestWork(data, request)?.assigneeName ?? request.queueOwnerName ?? 'Tech lead';
}

function requesterTicketClosedAt(data: DashboardData, request: TechRequest, stage: RequestStage) {
  if (stage === 'done') return requestWork(data, request)?.doneAt ?? request.history.findLast(event => event.action === 'tech_request.completed')?.createdAt;
  if (stage === 'declined') return request.reviewedAt;
  return request.history.findLast(event => event.action === 'tech_request.closed')?.createdAt;
}

export function DepartmentApprovals({ data, onOpen }: { data: DashboardData; onOpen: OpenRequest }) {
  const approvals = data.techRequests.filter(request => requestPermissions(data, request).departmentApproval);
  return <Panel title="Waiting for your review" count={approvals.length}>
    {approvals.length ? <div className="request-list">{approvals.map(request => <TechRequestCard key={request.id} data={data} request={request} showRequester onOpen={onOpen} />)}</div>
      : <EmptyState compact title="No tickets to approve" description="New tickets that need your review will appear here." />}
  </Panel>;
}

export function MyRequests({ data, onOpen }: { data: DashboardData; onOpen: OpenRequest }) {
  const me = data.currentUser;
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const tickets = data.techRequests.filter(request => request.departmentId === me.departmentId || request.requesterId === me.id)
    .map(request => {
      const stage = requestStage(data, request);
      const category = request.intake?.category ?? (request.category === 'problem' ? 'complaint' : 'request');
      return { request, stage, category, closed: !OPEN_STAGES.includes(stage), closedAt: requesterTicketClosedAt(data, request, stage) };
    });
  const filtered = tickets.filter(ticket => categoryFilter === 'all' || ticket.category === categoryFilter);
  const closedCount = filtered.filter(ticket => ticket.closed).length;
  const shown = filtered.filter(ticket => ticket.closed === (tab === 'closed')).sort((a, b) => tab === 'open'
    ? b.request.createdAt.localeCompare(a.request.createdAt)
    : (b.closedAt ?? b.request.updatedAt).localeCompare(a.closedAt ?? a.request.updatedAt));

  return <Card className="work-list-panel my-tickets-panel">
      <div className="work-list-tabs my-tickets-toolbar">
        <ToggleGroup type="single" value={tab} onValueChange={value => { if (value) setTab(value as typeof tab); }} className="status-tabs" aria-label="Filter by ticket status">
          <ToggleGroupItem value="open">Open<span className="tab-count">{filtered.length - closedCount}</span></ToggleGroupItem>
          <ToggleGroupItem value="closed">Closed<span className="tab-count">{closedCount}</span></ToggleGroupItem>
        </ToggleGroup>
        <FormSelect aria-label="Filter by ticket category" value={categoryFilter} onValueChange={setCategoryFilter}>
          <option value="all">All categories</option>
          {Object.entries(ticketCategories).map(([key, category]) => <option key={key} value={key}>{category.label}</option>)}
        </FormSelect>
      </div>
      {shown.length ? <div className="product-queue-scroll my-tickets-scroll" role="region" aria-label="Tickets" tabIndex={0}>
        <table className="product-queue-table my-tickets-table">
          <thead><tr>{['Ticket', 'Type', 'Priority', 'Status', tab === 'open' ? 'With' : 'Closed'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{shown.map(({ request, category, stage, closedAt }) => <tr key={request.id}>
            <th scope="row">
              <small className="my-ticket-meta"><span className="item-key">{request.key}</span><span>{when(data, request.createdAt)}</span>
                {request.requesterId !== me.id && <span>{request.requesterName}</span>}</small>
              <button type="button" className="product-ticket-link" onClick={() => onOpen(request)}>{request.title}</button>
            </th>
            <td><Badge variant="secondary" className={`my-ticket-category my-ticket-category-${category}`}>{ticketCategories[category].label}</Badge>
              <small>{request.intake?.label ?? categoryLabel(request.category)}</small></td>
            <td><Badge variant="secondary">{TICKET_PRIORITIES.find(option => option.value === request.priority)?.label.split(' · ')[0]}</Badge></td>
            <td><StageBadge stage={stage} label={requesterTicketStatus(request, stage)} /></td>
            <td className="my-ticket-owner">{tab === 'open'
              ? requesterTicketOwner(data, request, stage)
              : closedAt ? <time dateTime={closedAt}>{displayDate(dateKey(closedAt, data.settings.timezone))}</time> : '—'}</td>
          </tr>)}</tbody>
        </table>
      </div> : <EmptyState compact title={tab === 'open' ? 'No open tickets' : 'No closed tickets'}
        description={categoryFilter !== 'all' ? 'Choose another category to see more tickets.' : tab === 'open' ? 'Tickets raised by you or your team appear here.' : 'Completed and declined tickets appear here.'} />}
    </Card>;
}

type InboxTab = 'product' | 'product_input' | 'approval' | 'answered' | 'with_pm' | 'with_lead' | 'active' | 'done' | 'declined' | 'all';
const ALL_STAGES: RequestStage[] = ['with_pm', 'with_lead', 'assigned', 'in_progress', 'checking', 'done', 'declined', 'answered', 'closed', 'waiting_approval'];
/** The tabs in the order each person works: a project manager starts with new requests, the tech lead with forwarded ones. */
function inboxTabs(lead: boolean, noManager = false): { id: InboxTab; label: string; stages: RequestStage[] }[] {
  const pm = { id: 'with_pm' as const, label: lead ? 'With Product' : 'To review', stages: ['with_pm'] as RequestStage[] };
  const tl = { id: 'with_lead' as const, label: lead ? 'To assign' : 'With tech lead', stages: ['with_lead'] as RequestStage[] };
  // With no project manager, new requests wait for the tech lead, so the project manager tab would always be empty.
  return [...(lead ? noManager ? [tl] : [tl, pm] : [pm, tl]),
    ...(lead ? [{ id: 'product' as const, label: 'From Product', stages: ['with_lead'] as RequestStage[] }, { id: 'product_input' as const, label: 'From Product manager', stages: ['with_lead'] as RequestStage[] }, { id: 'approval' as const, label: 'Department approval', stages: ['waiting_approval'] as RequestStage[] }] : []),
    { id: 'answered', label: 'Answered', stages: ['answered'] },
    { id: 'active', label: 'In progress', stages: ['assigned', 'in_progress', 'checking'] },
    { id: 'done', label: 'Closed', stages: ['done', 'closed'] },
    { id: 'declined', label: 'Declined', stages: ['declined'] },
    { id: 'all', label: 'All', stages: ALL_STAGES }];
}
type InboxProps = { data: DashboardData; onOpen: OpenRequest; onAct: ActOnRequest; onOpenItem: (id: string) => void; mutate: MutationFn; busy: boolean };

const PRODUCT_TABS = [
  { id: 'queries', label: 'Queries' },
  { id: 'approval', label: 'Approval' },
  { id: 'ideation', label: 'Ideation' },
  { id: 'discussion', label: 'Discussion' },
  { id: 'parked', label: 'Parked' },
  { id: 'tech', label: 'With Tech' },
  { id: 'returned', label: 'From Tech lead' },
  { id: 'closed', label: 'Closed' },
  { id: 'raised', label: 'Raised by me' },
  { id: 'all', label: 'All' },
] as const;
type ProductTab = typeof PRODUCT_TABS[number]['id'];

function productTab(request: TechRequest, stage: RequestStage, date: string): ProductTab {
  if (!OPEN_STAGES.includes(stage)) return 'closed';
  if (request.intake?.forProductInput) return 'returned';
  if (stage === 'answered' || (stage === 'with_pm' && request.intake?.category === 'query')) return 'queries';
  if (stage !== 'with_pm') return 'tech';
  if (request.parkedUntil && request.parkedUntil > date) return 'parked';
  if (!request.productApprovedAt) return 'approval';
  return request.sharedPlan ? 'discussion' : 'ideation';
}

function elapsedTicketHours(request: TechRequest, from: Date, now: Date, calendar: ReturnType<typeof getWorkCalendar>) {
  let elapsed = workingHoursBetween(from, now, calendar);
  let pausedAt: Date | undefined;
  for (const event of request.history) {
    const at = new Date(event.createdAt);
    if (event.action === 'tech_request.info_requested') pausedAt = at;
    if (event.action === 'tech_request.info_received' && pausedAt) {
      if (at > from) elapsed -= workingHoursBetween(pausedAt < from ? from : pausedAt, at, calendar);
      pausedAt = undefined;
    }
  }
  if (pausedAt && request.conversation?.waiting) elapsed -= workingHoursBetween(pausedAt < from ? from : pausedAt, now, calendar);
  return Math.max(0, elapsed);
}

function productStageHours(request: TechRequest, tab: ProductTab, data: DashboardData) {
  const calendar = getWorkCalendar(data);
  const now = new Date();
  const latest = (action: string) => request.history.findLast(event => event.action === `tech_request.${action}`)?.createdAt;
  const start = tab === 'queries' ? latest('reopened') ?? request.createdAt
    : tab === 'approval' ? latest('unparked') ?? request.parkedUntil ?? latest('team_approved') ?? request.createdAt
    : tab === 'ideation' ? request.productApprovedAt : tab === 'discussion'
      ? request.history.find(event => event.action === 'tech_request.plan_shared')?.createdAt ?? request.sharedPlan?.sharedAt : null;
  if (!start || request.status === 'answered' || (tab === 'discussion' && request.sharedPlan?.confirmedAt)) return null;
  const from = new Date(start.length === 10 ? `${start}T00:00:00+05:30` : start);
  const elapsed = elapsedTicketHours(request, from, now, calendar);
  const minutes = (time: string) => {
    const [hour, minute] = time.split(':').map(Number);
    return hour * 60 + minute;
  };
  const target = tab === 'queries' ? ticketTargets(request, data.settings).resolution ?? 24 : tab === 'ideation' ? 48 : tab === 'discussion' ? 7 * (minutes(calendar.workdayEnd) - minutes(calendar.workdayStart)) / 60 : 24;
  return target - Math.max(0, elapsed);
}

function ProductQueue({ data, onOpen }: Pick<InboxProps, 'data' | 'onOpen'>) {
  const query = useSearchParams();
  const [tab, setTab] = useState<ProductTab>(() => {
    const status = query.get('status');
    return PRODUCT_TABS.find(option => option.id === status)?.id
      ?? (status === 'with_lead' || status === 'active' ? 'tech' : status === 'with_pm' || status === 'new' ? 'approval' : query.get('q') ? 'all' : 'queries');
  });
  const [team, setTeam] = useState(query.get('team') ?? 'all');
  const [search, setSearch] = useState(query.get('q') ?? '');
  const [type, setType] = useState('all');
  const [priority, setPriority] = useState('all');
  const [impact, setImpact] = useState('all');
  const [raisedStatus, setRaisedStatus] = useState<'open' | 'closed'>('open');
  const date = today(data.settings.timezone);
  const tickets = data.techRequests.map(request => {
    const stage = requestStage(data, request);
    const due = request.work?.dueDate ?? request.neededBy;
    const open = OPEN_STAGES.includes(stage);
    const tab = productTab(request, stage, date);
    const hours = productStageHours(request, tab, data);
    const reopened = stage === 'with_pm' && request.history.findLast(event =>
      event.action === 'tech_request.reopened' || event.action === 'tech_request.answered')?.action === 'tech_request.reopened';
    return {
      request, stage, tab, due, open, reopened, hours,
      late: open && !request.conversation?.waiting && (hours !== null ? hours < 0 : !!due && due < date),
      type: request.intake?.key ?? request.category,
      typeLabel: request.intake?.label ?? categoryLabel(request.category),
    };
  });
  const teams = data.departments.filter(department => !department.isArchived || tickets.some(({ request }) => request.departmentId === department.id));
  const types = [...new Map(tickets.map(ticket => [ticket.type, ticket.typeLabel]))].sort((a, b) => a[1].localeCompare(b[1]));
  const needle = search.trim().toLowerCase();
  const filtered = tickets.filter(({ request, type: key }) => (team === 'all' || team === request.departmentId)
    && (type === 'all' || type === key) && (priority === 'all' || priority === request.priority)
    && (impact === 'all' || impact === request.intake?.form?.answers.impact)
    && `${request.key} ${request.title}`.toLowerCase().includes(needle));
  const inProductTab = (ticket: typeof filtered[number], key: ProductTab) => key === 'raised'
    ? ticket.request.requesterId === data.currentUser.id
    : key === 'all' || ticket.tab === key;
  const shown = filtered.filter(ticket => inProductTab(ticket, tab) && (tab !== 'raised' || ticket.open === (raisedStatus === 'open')))
    .sort((a, b) => Number(b.reopened || b.late) - Number(a.reopened || a.late) || a.request.createdAt.localeCompare(b.request.createdAt));
  const metrics = [
    { label: 'Open', value: tickets.filter(ticket => ticket.open).length },
    { label: 'Late', value: tickets.filter(ticket => ticket.late).length },
    { label: 'Waiting for your approval', value: tickets.filter(ticket => ticket.tab === 'approval').length },
    { label: 'Handed to Tech this month', value: tickets.filter(({ request }) => request.forwardedAt && dateKey(request.forwardedAt, data.settings.timezone).slice(0, 7) === date.slice(0, 7)).length },
  ];
  return <div className="product-queue">
    <div className="product-queue-actions"><TicketDownload data={data} tickets={filtered.map(ticket => ticket.request)} /><HelpdeskReports data={data} tickets={data.techRequests} /></div>
    <dl className="product-queue-metrics">
      {metrics.map(metric => <div key={metric.label}><dt>{metric.label}</dt><dd>{metric.value}</dd></div>)}
    </dl>
    <Card className="work-list-panel">
      <div className="work-list-tabs">
        <ToggleGroup type="single" value={tab} onValueChange={value => { if (value) setTab(value as ProductTab); }} className="status-tabs" aria-label="Filter by stage">
          {PRODUCT_TABS.map(option => <ToggleGroupItem key={option.id} value={option.id}>{option.label}<span className="tab-count">{filtered.filter(ticket => inProductTab(ticket, option.id)).length}</span></ToggleGroupItem>)}
        </ToggleGroup>
      </div>
      <div className="list-toolbar">
        {tab === 'raised' && <ToggleGroup type="single" value={raisedStatus} onValueChange={value => { if (value) setRaisedStatus(value as 'open' | 'closed'); }} aria-label="Filter tickets you raised">
          <ToggleGroupItem value="open">Open</ToggleGroupItem><ToggleGroupItem value="closed">Closed</ToggleGroupItem>
        </ToggleGroup>}
        <Input data-page-search aria-label="Search title or ticket ID" placeholder="Search title or ticket ID" value={search} onChange={event => setSearch(event.target.value)} className="product-queue-search" />
        <div className="filter-controls">
          <FormSelect aria-label="Filter by team" value={team} onValueChange={setTeam}><option value="all">All teams</option>{teams.map(department => <option key={department.id} value={department.id}>{department.name}</option>)}</FormSelect>
          <FormSelect aria-label="Filter by type" value={type} onValueChange={setType}><option value="all">All types</option>{types.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</FormSelect>
          <FormSelect aria-label="Filter by priority" value={priority} onValueChange={setPriority}><option value="all">All priorities</option>{TICKET_PRIORITIES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</FormSelect>
          <FormSelect aria-label="Filter by expected impact" value={impact} onValueChange={setImpact}><option value="all">All impacts</option>{EXPECTED_IMPACTS.map(value => <option key={value} value={value}>{value}</option>)}</FormSelect>
        </div>
        <span className="product-queue-order">Reopened and late first, then oldest</span>
      </div>
      {shown.length ? <div className="product-queue-scroll"><table className="product-queue-table">
        <thead><tr>{['Ticket', 'Raised by', 'Type', 'Priority', 'Stage', 'Time left'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{shown.map(({ request, typeLabel, stage, due, open, late, hours, tab: ticketTab, reopened }) => {
          const days = due ? daysBetween(date, due) : 0;
          return <tr key={request.id}>
            <th scope="row"><span className="item-key">{request.key}</span><button type="button" className="product-ticket-link" onClick={() => onOpen(request)}>{request.title}</button></th>
            <td>{request.requesterName}<small>{findDepartment(data, request.departmentId)?.name ?? 'Former team'} · {when(data, request.createdAt)}</small></td>
            <td><Badge variant="secondary">{request.intake ? ticketCategories[request.intake.category].label : 'Request'}</Badge><small>{typeLabel}</small></td>
            <td><Badge variant="secondary">{TICKET_PRIORITIES.find(option => option.value === request.priority)?.label.split(' · ')[0]}</Badge></td>
            <td><StageBadge stage={stage} label={ticketTab === 'parked' ? 'Parked' : request.conversation?.waiting ? 'Waiting for info' : stageLabels[stage]} />{reopened && <small>Reopened</small>}</td>
            <td className={late ? 'due-overdue' : undefined}>{request.conversation?.waiting && open ? 'Paused' : ticketTab === 'parked' ? `Review in ${request.parkedUntil?.slice(0, 7)}` : hours !== null ? hours < 0 ? `Late by ${plural(Math.ceil(-hours), 'working hour')}` : `${plural(Math.ceil(hours), 'working hour')} left` : !due || !open ? '—' : late ? `Late by ${plural(-days, 'day')}` : days === 0 ? 'Due today' : `${plural(days, 'day')} left`}</td>
          </tr>;
        })}</tbody>
      </table></div> : <EmptyState compact title="No tickets here" description="Try another tab or change your filters." />}
    </Card>
  </div>;
}

/**
 * The inbox for requests from other teams. A project manager reviews new requests and forwards them. The tech lead assigns
 * forwarded ones, and can act on new ones too. Requests to review come first: the most urgent, then the soonest needed, then the oldest.
 */
export function RequestInbox(props: InboxProps) {
  return props.data.currentUser.role === 'project_manager'
    ? <ProductQueue data={props.data} onOpen={props.onOpen} />
    : <TechQueue {...props} />;
}

function TechQueue({ data, onOpen, onAct, onOpenItem, mutate, busy }: InboxProps) {
  const query = useSearchParams();
  const lead = leadsWork(data.currentUser);
  const noManager = !!data.noProjectManager;
  const tabs = inboxTabs(lead, noManager && !data.techRequests.some(request => request.intake?.queue === 'product'));
  // Older links say status=new. They mean the first tab: what waits for this person.
  const asked = query.get('status');
  const [tab, setTab] = useState<InboxTab>(() => tabs.find(t => t.id === asked)?.id ?? (asked === 'new' ? tabs[0].id : query.get('q') ? 'all' : tabs[0].id));
  const [teamId, setTeamId] = useState(query.get('team') ?? 'all');
  const [search, setSearch] = useState(query.get('q') ?? '');
  const stages = useMemo(() => new Map(data.techRequests.map(r => [r.id, requestStage(data, r)])), [data]);
  const stageOf = (request: TechRequest) => stages.get(request.id) ?? 'with_pm';
  const needle = search.trim().toLowerCase();
  const base = data.techRequests.filter(r => (teamId === 'all' || r.departmentId === teamId)
    && (!needle || `${r.key} ${r.title} ${r.description} ${r.requesterName} ${r.tool}`.toLowerCase().includes(needle)));
  const inTab = (request: TechRequest, id: InboxTab) => tabs.find(t => t.id === id)!.stages.includes(stageOf(request)) && (id !== 'product' || (request.status === 'forwarded' && !request.intake?.forInput)) && (id !== 'product_input' || !!request.intake?.forInput);
  const urgency = (request: TechRequest) => priorities.indexOf(request.priority);
  const criticalComplaint = (request: TechRequest) => request.intake?.category === 'complaint'
    && (request.priority === 'urgent' || request.intake.form?.answers.impact === FULLY_BLOCKED);
  const reopened = (request: TechRequest) => request.history.findLast(event => ['tech_request.reopened', 'tech_request.completed', 'tech_request.answered'].includes(event.action))?.action === 'tech_request.reopened';
  const reviewing = tab === 'with_pm' || tab === 'with_lead' || tab === 'product' || tab === 'product_input';
  const shown = base.filter(r => inTab(r, tab)).sort((a, b) => reviewing
    ? Number(criticalComplaint(b)) - Number(criticalComplaint(a)) || Number(reopened(b)) - Number(reopened(a)) || urgency(b) - urgency(a) || (a.neededBy ?? '9999').localeCompare(b.neededBy ?? '9999') || (a.forwardedAt ?? a.createdAt).localeCompare(b.forwardedAt ?? b.createdAt)
    : b.updatedAt.localeCompare(a.updatedAt));
  const mineStage: RequestStage = lead ? 'with_lead' : 'with_pm';
  const waiting = data.techRequests.filter(r => stageOf(r) === mineStage);
  const otherStage = data.techRequests.filter(r => stageOf(r) === (lead ? 'with_pm' : 'with_lead')).length;
  const oldest = [...waiting].sort((a, b) => (a.forwardedAt ?? a.createdAt).localeCompare(b.forwardedAt ?? b.createdAt))[0];
  const oldestDays = oldest ? daysBetween(dateKey(oldest.forwardedAt ?? oldest.createdAt, data.settings.timezone), today(data.settings.timezone)) : 0;
  const teams = data.departments.filter(d => !d.isArchived || data.techRequests.some(r => r.departmentId === d.id));
  const filtering = teamId !== 'all' || !!needle;

  const actions = (request: TechRequest) => {
    const can = requestPermissions(data, request);
    if (request.intake?.forInput && can.sendBack) return <>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('sendBack', request)}>Send back</Button>
      {can.assign && <Button size="sm" disabled={busy} onClick={() => onAct('assign', request)}><Check data-icon="inline-start" />Assign</Button>}
    </>;
    if (!can.decline && !can.forward && !can.assign) return undefined;
    return <>
      {can.decline && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('decline', request)}><X data-icon="inline-start" />Decline</Button>}
      {can.assign && <CompleteRequestButton request={request} mutate={mutate} busy={busy} />}
      {lead ? can.assign && <Button size="sm" disabled={busy} onClick={() => onAct('assign', request)}><Check data-icon="inline-start" />Assign</Button>
        : can.forward && <Button size="sm" disabled={busy} onClick={() => onAct('forward', request)}><Forward data-icon="inline-start" />Forward</Button>}
    </>;
  };

  return <>
    <div className="team-overview-strip approvals-strip">
      <div><span className="mini-metric-icon"><Inbox /></span><strong>{waiting.length}</strong><span>{waiting.length === 1 ? 'ticket waits' : 'tickets wait'} for {lead ? 'Tech' : 'Product'}</span></div>
      {<div><span className="mini-metric-icon"><Forward /></span><strong>{otherStage}</strong><span>{lead ? 'with Product' : 'with Tech'}</span></div>}
      <div><span className="mini-metric-icon"><Clock3 /></span><strong>{data.techRequests.filter(r => inTab(r, 'active')).length}</strong><span>with a developer</span></div>
      <div><span className="mini-metric-icon"><Hourglass /></span><strong>{oldest ? oldestDays <= 0 ? 'Today' : plural(oldestDays, 'day') : '—'}</strong><span>{oldest ? 'the oldest one has waited' : 'nothing waits for you'}</span></div>
    </div>
    <Card className="work-list-panel">
      <div className="work-list-tabs">
        <ToggleGroup type="single" value={tab} onValueChange={value => { if (value) setTab(value as InboxTab); }} className="status-tabs" aria-label="Filter by stage">
          {tabs.map(t => <ToggleGroupItem key={t.id} value={t.id}>{t.label}<span className="tab-count">{base.filter(r => inTab(r, t.id)).length}</span></ToggleGroupItem>)}
        </ToggleGroup>
      </div>
      <div className="list-toolbar">
        <TicketDownload data={data} tickets={base.filter(ticket => ticket.intake?.queue === 'tech' || !!ticket.forwardedAt || !!ticket.itemId)} />
        <HelpdeskReports data={data} tickets={data.techRequests} />
        <InputGroup className="search-control">
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput data-page-search aria-label="Search requests" placeholder="Search by title, key, tool, or person…" value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Escape' && search) { event.stopPropagation(); setSearch(''); } }} />
          {search && <InputGroupAddon align="inline-end"><Button variant="ghost" size="icon-xs" aria-label="Clear search" onClick={() => setSearch('')}><X /></Button></InputGroupAddon>}
        </InputGroup>
        <div className="filter-controls">
          <FormSelect aria-label="Filter by team" value={teamId} onValueChange={setTeamId}><option value="all">All teams</option>{teams.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</FormSelect>
          {filtering && <Button variant="ghost" size="sm" onClick={() => { setTeamId('all'); setSearch(''); }}>Clear filters</Button>}
        </div>
      </div>
      {shown.length
        ? <div className="request-list inbox-list">{shown.map(request => {
            const stage = stageOf(request);
            return <TechRequestCard key={request.id} data={data} request={request} showRequester onOpen={onOpen} actions={actions(request)}>
              {stage === 'with_lead' && request.forwardedById && <p className="request-forwarded"><Forward aria-hidden="true" />Forwarded {request.forwardedAt ? when(data, request.forwardedAt) : ''}{forwarder(request) ? ` by ${forwarder(request)}` : ''}</p>}
              {!REVIEWING.includes(stage) && stage !== 'declined' && <WorkLine data={data} request={request} onOpenItem={onOpenItem} />}
            </TechRequestCard>;
          })}</div>
        : <EmptyState title={filtering ? 'No matches' : reviewing ? 'Nothing waits here' : 'Nothing here yet'}
            description={filtering ? 'Try another search or team.' : tab === 'with_pm' ? 'Queries and requests for features, tools, and changes appear here.' : tab === 'with_lead' ? 'Direct Tech tickets and requests handed over from Product appear here.' : 'Tickets appear here as their status changes.'} />}
    </Card>
    {isOrgAdmin(data.currentUser) && <p className="inbox-footnote"><Briefcase size={13} aria-hidden="true" />Create teams, add their members, and choose who can sign in on <Link href={routeFor(data, 'other-teams')}>Other teams</Link>. Give people the project manager role on <Link href={routeFor(data, 'people')}>People</Link>.</p>}
  </>;
}
const REVIEWING: RequestStage[] = ['with_pm', 'with_lead'];
/** Who forwarded a request, from its history. */
function forwarder(request: TechRequest) {
  return [...request.history].reverse().find(e => e.action === 'tech_request.forwarded')?.actorName ?? null;
}

const FIELD_WORDS: Record<string, string> = { intake: 'the ticket information', title: 'the title', description: 'the details', category: 'the kind', tool: 'the tool', priority: 'the urgency', neededBy: 'the date needed', departmentId: 'the team' };
/** One history step in plain words, such as "forwarded it to the tech lead". */
function eventText(data: DashboardData, request: TechRequest, event: RequestEvent) {
  const name = typeof event.payload.name === 'string' ? event.payload.name : 'a file';
  switch (event.action) {
    case 'tech_request.created': return 'raised the request';
    case 'tech_request.team_approved': return 'approved for Product review';
    case 'tech_request.department_approved': return 'approved for Tech review';
    case 'tech_request.updated': {
      const fields = Array.isArray(event.payload.changes) ? event.payload.changes.map(key => FIELD_WORDS[String(key)]).filter(Boolean) : [];
      return fields.length ? `changed ${fields.length > 1 ? `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)}` : fields[0]}` : 'changed the request';
    }
    case 'tech_request.forwarded':
      if (typeof event.payload.owner === 'string') return 'assigned it to ' + event.payload.owner;
      return `forwarded it to the tech lead${typeof event.payload.priorityTo === 'string' ? ` as ${event.payload.priorityTo}` : ''}`;
    case 'tech_request.returned': return 'sent it back to the project manager';
    case 'tech_request.assigned': {
      const owner = typeof event.payload.assigneeId === 'string' ? findMember(data, event.payload.assigneeId)?.name : undefined;
      return `assigned it to ${owner ?? request.work?.assigneeName ?? 'a developer'}${event.payload.type === 'bug' ? ' as a bug' : ''}`;
    }
    case 'tech_request.declined': return 'declined it';
    case 'tech_request.completed': return 'marked it complete';
    case 'tech_request.plan_shared': return `sent version ${event.payload.version ?? ''} of the plan`;
    case 'tech_request.plan_confirmed': return `confirmed version ${event.payload.version ?? ''} of the plan`;
    case 'tech_request.merged': return 'merged the ticket as a duplicate';
    case 'tech_request.reassigned': return 'reassigned the ticket';
    case 'tech_request.invalid': return 'marked the ticket invalid';
    case 'tech_request.raised_again': return 'raised a ticket linked to this one';
    case 'tech_request.auto_closed': return 'closed the ticket automatically after 48 hours';
    case 'tech_request.parked': return 'parked the ticket';
    case 'tech_request.unparked': return 'brought the ticket back to Approval';
    case 'tech_request.info_requested': return 'asked for more information';
    case 'tech_request.info_received': return 'replied with more information';
    case 'tech_request.files_shared': return 'shared files for approval';
    case 'tech_request.files_reviewed': return event.payload.approved ? 'approved the shared files' : 'asked for changes to the shared files';
    case 'attachment.added': return `added ${name}`;
    case 'attachment.removed': return `removed ${name}`;
    default: return event.action.replace('tech_request.', '').replaceAll('_', ' ');
  }
}

type DrawerProps = { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void; onAct: ActOnRequest; onEdit: (request: TechRequest) => void; onOpenItem?: (id: string) => void; onFilesChanged?: () => void };

function CompleteRequestButton({ request, mutate, busy }: { request: TechRequest; mutate: MutationFn; busy: boolean }) {
  return <Button variant="outline" size="sm" disabled={busy} onClick={() => void mutate({ action: 'completeTechRequest', id: request.id }, 'Ticket marked complete')}>
    Mark complete
  </Button>;
}

/**
 * Everything about one request, for everyone who can see it: details, progress, files, comments, and history.
 * The buttons at the top are the next steps this person can take.
 */
export function RequestDrawer({ data, request, mutate, busy, onClose, onAct, onEdit, onOpenItem, onFilesChanged }: DrawerProps) {
  const [withdrawing, setWithdrawing] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const stage = requestStage(data, request);
  const can = requestPermissions(data, request);
  const me = data.currentUser;
  const lead = leadsWork(me);
  const requester = requesterOf(data, request);
  const day = today(data.settings.timezone);
  const late = !!request.neededBy && request.neededBy < day && stage !== 'done' && stage !== 'declined';
  const forwardedBy = forwarder(request);
  const teamReview = request.teamApprovalStatus === 'pending';
  async function copyLink() {
    try { await navigator.clipboard.writeText(`${window.location.origin}${routeFor(data, 'requests')}?${REQUEST_PARAM}=${encodeURIComponent(request.key)}`); toast.success('Link copied'); }
    catch { toast.error('Could not copy the link.'); }
  }
  const parked = !!request.parkedUntil && request.parkedUntil > day;
  const canRespond = can.respond && (!request.resolvedAt || Date.parse(request.resolvedAt) + 48 * 3_600_000 > openedAt);
  const canRaiseAgain = data.mode === 'live' && !!request.intake && me.role === 'requester' && request.requesterId === me.id && ['closed', 'declined'].includes(request.status)
    && !request.raisedAgainAs && !(request.invalid && request.raisedAgainFrom);
  const canReassign = data.mode === 'live' && can.edit && !!request.intake && !pendingApprovalDepartment(request);
  const next = canReassign || canRaiseAgain || can.forInput || can.edit || can.forward || can.assign || can.decline || can.sendBack || can.change || can.approve || can.answer || can.respond || can.reroute || can.departmentApproval;
  return <Modal title={request.key} subtitle="Request" onClose={onClose} drawer titleIcon={<Inbox className="drawer-kind-icon" aria-hidden="true" />}
    headerActions={<Button variant="ghost" size="icon-sm" onClick={() => void copyLink()} aria-label={`Copy link to ${request.key}`} title="Copy link"><Link2 /></Button>}>
    <div className="item-drawer-body request-drawer-body">
      <div className="detail-title-row"><h2>{request.title}</h2></div>
      <div className="detail-status-row"><StageBadge stage={stage} />{request.intake ? <Badge variant="secondary">{TICKET_PRIORITIES.find(option => option.value === request.priority)?.label}</Badge> : <PriorityBadge priority={request.priority} />}<span className="request-category">{categoryIcons[request.category]}{request.intake ? `${ticketCategories[request.intake.category].label} · ${request.intake.label}` : categoryLabel(request.category)}</span></div>
      {next && <div className="detail-actions">
        {can.departmentApproval && <>
          <Button size="sm" disabled={busy} onClick={() => void mutate({ action: 'decideDepartmentApproval', id: request.id, approved: true }, teamReview ? 'Ticket approved and sent to Product.' : 'Approval recorded. Tech can now review this ticket.')}>{teamReview ? 'Approve and send to Product' : 'Approve for Tech'}</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('departmentDecline', request)}>Decline approval</Button>
        </>}
        {can.approve && (parked
          ? <Button size="sm" disabled={busy} onClick={() => void mutate({ action: 'parkProductRequest', id: request.id, month: null }, 'Returned to Approval')}>Bring back to approval</Button>
          : <><Button size="sm" disabled={busy} onClick={() => onAct('approve', request)}>Record approval</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onAct('park', request)}>Park</Button></>)}
        {can.answer && <Button size="sm" disabled={busy} onClick={() => onAct('answer', request)}>Answer query</Button>}
        {can.reroute && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('reroute', request)}>Change ticket type</Button>}
        {canRespond && <>
          <Button size="sm" disabled={busy} onClick={() => void mutate({ action: 'respondToAnswer', id: request.id, accepted: true }, 'Ticket closed')}>Yes, close it</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('reopen', request)}>Reopen</Button>
        </>}
        {can.assign && <Button size="sm" disabled={busy} onClick={() => onAct('assign', request)}><Check data-icon="inline-start" />Assign to a developer</Button>}
        {can.assign && <CompleteRequestButton request={request} mutate={mutate} busy={busy} />}
        {(can.forward || can.forInput) && <Button size="sm" disabled={busy || (can.forInput && !data.productTechLead)} onClick={() => onAct('forward', request)}><Forward data-icon="inline-start" />{data.productTechLead ? 'Assign to ' + data.productTechLead : can.forInput ? 'Tech lead unavailable' : 'Forward to the tech lead'}</Button>}
        {can.edit && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('edit', request)}><Pencil data-icon="inline-start" />Edit</Button>}
        {canReassign && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('merge', request)}>Merge into</Button>}
        {canReassign && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('reassign', request)}>{request.intake?.forInput || request.intake?.forProductInput ? "Send back" : "Reassign"}</Button>}
        {can.sendBack && !canReassign && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('sendBack', request)}><Undo2 data-icon="inline-start" />Send back</Button>}
        {canRaiseAgain && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('raiseAgain', request)}>{request.status === 'closed' ? 'Raise a linked ticket' : 'Raise again'}</Button>}
        {can.decline && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('invalid', request)}>Mark invalid</Button>}
        {can.decline && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct('decline', request)}><X data-icon="inline-start" />Decline</Button>}
        {can.change && (withdrawing
          ? <span className="confirm-inline"><span>Withdraw this request?</span><Button size="sm" variant="destructive" disabled={busy} onClick={async () => { if (await mutate({ action: 'withdrawTechRequest', id: request.id }, 'Request withdrawn')) onClose(); }}>Withdraw</Button><Button size="sm" variant="ghost" onClick={() => setWithdrawing(false)}>Keep</Button></span>
          : <><Button variant="outline" size="sm" onClick={() => onEdit(request)}><Pencil data-icon="inline-start" />Edit</Button><Button variant="ghost" size="sm" onClick={() => setWithdrawing(true)}>Withdraw</Button></>)}
      </div>}
      {stage === 'declined'
        ? <Alert variant="destructive" className="detail-blocker"><X /><AlertTitle>{request.invalid || request.duplicateOf ? requesterTicketStatus(request, stage) : 'Declined'}</AlertTitle><AlertDescription>{request.reviewNote}</AlertDescription></Alert>
        : <RequestProgress data={data} request={request} />}
      {stage !== 'declined' && request.reviewNote && <p className="request-review"><MessageSquareText size={14} /><span><strong>Note from the tech team:</strong> {request.reviewNote}</span></p>}

      <div className="detail-facts">
        <div className="detail-fact"><span className="detail-fact-label">Asked by</span><strong className="detail-fact-value"><span className="detail-person"><Avatar member={requester} size="small" />{request.requesterId === me.id ? 'You' : request.requesterName}</span></strong></div>
        <div className="detail-fact"><span className="detail-fact-label">Team</span><strong className="detail-fact-value"><TeamTag data={data} id={request.departmentId} /></strong></div>
        <div className="detail-fact"><span className="detail-fact-label">Raised</span><strong className="detail-fact-value">{displayDateTime(request.createdAt)}</strong></div>
        <div className={clsx('detail-fact', late && 'detail-fact-late')}><span className="detail-fact-label">Needed by</span><strong className="detail-fact-value">{request.neededBy ? displayDate(request.neededBy, { weekday: 'short', year: 'numeric' }) : 'No date'}</strong></div>
        <div className="detail-fact"><span className="detail-fact-label">Tool or system</span><strong className="detail-fact-value">{request.tool || '—'}</strong></div>
        {stage === 'with_lead' && request.queueOwnerName && <div className="detail-fact"><span className="detail-fact-label">Assigned to</span><strong className="detail-fact-value">{request.queueOwnerName}</strong></div>}
        {request.raisedAgainAs && <div className="detail-fact"><span className="detail-fact-label">Raised again as</span><Link className="underline" href={routeFor(data, 'requests') + '?request=' + request.raisedAgainAs}>{request.raisedAgainAs}</Link></div>}
        {request.intake?.linkedTicket && <div className="detail-fact"><span className="detail-fact-label">Linked ticket</span><Link className="underline" href={routeFor(data, 'requests') + '?request=' + request.intake.linkedTicket}>{request.intake.linkedTicket}</Link></div>}
        {request.forwardedAt && <div className="detail-fact"><span className="detail-fact-label">Forwarded</span><strong className="detail-fact-value">{displayDateTime(request.forwardedAt)}{forwardedBy && <small> · by {forwardedBy}</small>}</strong></div>}
      </div>
      {request.itemId && <section className="drawer-section"><h3 className="detail-section-heading">Work</h3><WorkLine data={data} request={request} onOpenItem={onOpenItem} /></section>}
      <section className="drawer-section detail-description"><h3 className="detail-section-heading">Details</h3><p className="request-description"><LinkedText text={request.description} /></p><FiledTicketFields request={request} /></section>
      <PlanSection data={data} request={request} mutate={mutate} busy={busy} onAskForChanges={() => { const box = document.getElementById(`reply-${request.id}`); box?.scrollIntoView({ behavior: 'smooth', block: 'center' }); box?.focus({ preventScroll: true }); }} />
      <AttachmentPanel data={data} target={{ requestId: request.id }} title="Files" onChange={onFilesChanged} />
      <RequestConversation data={data} request={request} mutate={mutate} busy={busy} />
    </div>
    <div className="drawer-footer"><span>Updated {displayDateTime(request.updatedAt)}</span>{lead && !request.intake && request.status === 'new' && !data.noProjectManager && <span>A project manager has not forwarded it yet. You can still assign it.</span>}</div>
  </Modal>;
}

function ConversationFilePicker({ live, files, busy, children }: { live: boolean; files: ReturnType<typeof useMessageFiles>; busy: boolean; children: ReactNode }) {
  if (!live) return <>{children}</>;
  return <FilePicker files={files.files} onChange={files.setFiles} disabled={busy || files.uploading}>{children}</FilePicker>;
}

type ConversationEntry = { at: string; comment: RequestComment; event?: never } | { at: string; event: RequestEvent; comment?: never };
/**
 * The whole conversation on a request, oldest first: comments, each version of the plan that was sent, and each step,
 * such as forwarded or assigned. A requester and the tech side talk here, so nothing needs a meeting or an email thread.
 * The tech side can also leave a note only they see.
 */
function RequestConversation({ data, request, mutate, busy }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean }) {
  const me = data.currentUser;
  const can = requestPermissions(data, request);
  const [body, setBody] = useState('');
  const files = useMessageFiles(request.id);
  const [mode, setMode] = useState<RequestMessageMode>('reply');
  const [changes, setChanges] = useState(false);
  const [assign, setAssign] = useState(false);
  const [mentions, setMentions] = useState<string[]>([]);
  const [removing, setRemoving] = useState<string | null>(null);
  const who = firstName(personOf(data, request.requesterId, request.requesterName));
  const internal = mode === 'internal';
  const active = ['new', 'forwarded', 'assigned'].includes(request.status);
  const withTech = workingTicketQueue(request) === 'tech';
  const owner = isOrgAdmin(me) || (me.role === (withTech ? 'tech_lead' : 'project_manager') && (!request.queueOwnerId || request.queueOwnerId === me.id));
  const canRequest = data.mode === 'live' && active && owner && !pendingApprovalDepartment(request);
  const own = request.requesterId === me.id;
  const approval = request.conversation?.approval;
  const showReview = active && own && approval?.state === 'waiting';
  const ask = canRequest && mode === 'info';
  const share = canRequest && mode === 'approval';
  const currentMode = ask || share || internal ? mode : 'reply';
  const canAssign = canRequest && !!request.intake && ['new', 'forwarded'].includes(request.status) && !ask && !share && !changes;
  const transfer = canAssign && assign;
  const needsText = ask || share || changes || transfer;
  const assignLabel = withTech ? 'Product manager' : data.productTechLead ?? 'Tech lead';
  const assignPerson = withTech ? data.members.find(person => person.role === 'project_manager' && person.isActive)
    : data.productTechLeadId ? { id: data.productTechLeadId, name: data.productTechLead ?? 'Tech lead' } : undefined;
  const participants = [...new Map([
    { id: request.requesterId, name: request.requesterName },
    ...(request.queueOwnerId && request.queueOwnerName ? [{ id: request.queueOwnerId, name: request.queueOwnerName }] : []),
    ...request.comments.map(comment => ({ id: comment.authorId, name: comment.authorName })),
  ].filter(person => person.id !== me.id && (!internal || person.id !== request.requesterId)).map(person => [person.id, person])).values()];
  const mentionText = /(?:^|\s)@([^\n@]*)$/.exec(body)?.[1].toLowerCase();
  const matches = mentionText === undefined || data.mode !== 'live' ? [] : participants.filter(person =>
    person.name.toLowerCase().includes(mentionText) && !mentions.includes(person.id)).slice(0, 6);
  const assignMatch = canAssign && mentionText !== undefined && assignLabel.toLowerCase().includes(mentionText) && !assign;
  function chooseMention(name: string, id?: string) {
    setBody(current => current.replace(/(^|\s)@[^\n@]*$/, `$1@${name} `));
    if (id) setMentions(current => [...new Set([...current, id])].slice(0, 10));
    document.getElementById(`reply-${request.id}`)?.focus();
  }
  const disabled = busy || files.uploading || (!body.trim() && (needsText || !files.files.length)) || (share && !files.files.length);
  const labels: Record<RequestMessageMode, string> = { reply: 'Send reply', info: 'Send and wait for info', approval: 'Send for approval', internal: 'Add note' };
  const sharedFiles = request.comments.find(comment => comment.id === approval?.messageId)?.files;
  const requesterWaiting = active && own && request.conversation?.waiting;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const text = body.trim();
    if (await files.send(attachmentIds => mutate({
      action: 'addRequestComment', requestId: request.id, body: text, mode: currentMode, attachmentIds,
      ...(transfer ? { assign: true } : {}),
      mentions: participants.filter(person => mentions.includes(person.id) && text.includes(`@${person.name}`)).map(person => person.id),
      ...(showReview && changes ? { review: { messageId: approval.messageId, approved: false } } : {}),
    }, transfer ? 'Ticket reassigned' : changes ? 'Changes sent' : 'Message sent', { optimistic: false }))) {
      setBody('');
      setMode('reply');
      setChanges(false);
      setAssign(false);
      setMentions([]);
    }
  }
  const canRemove = (comment: RequestComment) => (comment.authorId === me.id || leadsWork(me))
    && comment.id !== request.conversation?.waiting?.messageId && comment.id !== approval?.messageId;
  const entries: ConversationEntry[] = [
    ...request.comments.map(comment => ({ at: comment.createdAt, comment })),
    ...request.history.map(event => ({ at: event.createdAt, event })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const latestVersion = request.sharedPlan?.version;
  return <section className="drawer-section request-conversation">
    <h3 className="detail-section-heading">Conversation <span>{request.comments.length}</span></h3>
    <ol className="conversation">{entries.map(entry => {
      if (entry.comment) {
        const comment = entry.comment;
        const author = personOf(data, comment.authorId, comment.authorName, comment.authorRole);
        return <li key={comment.id} className={clsx('comment', comment.internal && 'is-internal', comment.authorId === me.id && 'is-mine')}>
          <Avatar member={author} size="small" />
          <div className="comment-body">
            <p className="comment-meta"><strong>{comment.authorId === me.id ? 'You' : comment.authorName}</strong><span>{comment.authorRole === 'requester' ? findDepartment(data, request.departmentId)?.name ?? 'Other team' : roleNames[comment.authorRole]}</span><time dateTime={comment.createdAt}>{when(data, comment.createdAt)}</time>
              {comment.internal && <Badge variant="outline" className="internal-tag"><Lock aria-hidden="true" />Tech team only</Badge>}</p>
            <p className="comment-text"><LinkedText text={comment.body} /></p>
            {!!comment.files?.length && <AttachmentDownloads files={comment.files} />}
            {canRemove(comment) && (removing === comment.id
              ? <span className="confirm-inline"><span>Remove this message?</span><Button size="sm" variant="destructive" disabled={busy} onClick={async () => { if (await mutate({ action: 'deleteRequestComment', id: comment.id }, 'Message removed')) setRemoving(null); }}>Remove</Button><Button size="sm" variant="ghost" onClick={() => setRemoving(null)}>Keep</Button></span>
              : <Button variant="link" size="sm" className="comment-remove" onClick={() => setRemoving(comment.id)}><Trash2 data-icon="inline-start" />Remove</Button>)}
          </div>
        </li>;
      }
      const event = entry.event;
      const actor = event.actorId === me.id ? 'You' : event.actorName;
      if (event.action === 'tech_request.plan_shared') {
        const plan = event.payload.plan as RequestPlan | undefined;
        const version = Number(event.payload.version);
        return <li key={event.id} className="conversation-plan">
          <p className="conversation-plan-head"><ListChecks aria-hidden="true" /><span><strong>{actor}</strong> sent version {version} of the plan{version === latestVersion ? <Badge variant="outline" className="plan-latest">Latest</Badge> : null}</span><time dateTime={event.createdAt}>{when(data, event.createdAt)}</time></p>
          {event.note && <p className="comment-text"><LinkedText text={event.note} /></p>}
          {/* The latest version is open in the Plan section above, so every version here starts folded. */}
          {plan && <details><summary>Show version {version}</summary><PlanView plan={plan} compact /></details>}
        </li>;
      }
      return <li key={event.id} className="conversation-step">
        <span aria-hidden="true" />
        <p><strong>{actor}</strong> {eventText(data, request, event)}<time dateTime={event.createdAt}> · {when(data, event.createdAt)}</time></p>
        {event.note && event.action !== 'tech_request.created' && <blockquote>{event.note}</blockquote>}
      </li>;
    })}</ol>
    {requesterWaiting && <Alert><MessageSquareText /><AlertTitle>More info needed</AlertTitle>
      <AlertDescription>Reply below with the details the team asked for.</AlertDescription></Alert>}
    {approval && (showReview || can.internalComments) && <Alert>
      <Paperclip /><AlertTitle>{showReview ? 'Review the shared files' : `File approval · ${approval.state === 'waiting' ? 'Waiting' : approval.state === 'approved' ? 'Approved' : 'Changes requested'}`}</AlertTitle>
      <AlertDescription className="flex min-w-0 flex-col gap-2">
        {!!sharedFiles?.length && <AttachmentDownloads files={sharedFiles} />}
        {showReview && <div className="comment-form-actions">
          <Button size="sm" disabled={busy || files.uploading} onClick={() => void mutate({ action: 'addRequestComment', requestId: request.id, body: '', review: { messageId: approval.messageId, approved: true } }, 'Files approved', { optimistic: false })}>Approve</Button>
          <Button size="sm" variant="outline" disabled={busy || files.uploading} onClick={() => {
            setChanges(true);
            document.getElementById(`reply-${request.id}`)?.focus();
          }}>Ask for changes</Button>
        </div>}
      </AlertDescription>
    </Alert>}
    <form className="comment-form" onSubmit={submit}>
      {can.internalComments && <fieldset className="comment-form-actions">
        <legend className="sr-only">Message type</legend>
        <FormChoice options={[
          { value: 'reply', label: 'Reply to requester' },
          ...(canRequest ? [{ value: 'info', label: 'Ask for more info', disabled: !!request.conversation?.waiting }, { value: 'approval', label: 'Share for approval' }] : []),
          { value: 'internal', label: 'Internal note' },
        ]} value={currentMode} disabled={busy || files.uploading} onValueChange={value => setMode(value as RequestMessageMode)} />
      </fieldset>}
      {changes && <p>Tell the team what needs to change. You can attach your own markup.</p>}
      {ask && <p>The ticket waits for the requester’s reply. The target timer pauses.</p>}
      {share && <p>Attach a file and tell the requester what to review.</p>}
      <ConversationFilePicker live={data.mode === "live"} files={files} busy={busy}>
      <Textarea id={`reply-${request.id}`} disabled={busy || files.uploading} aria-label={changes ? "What should change?" : "Write a message"} value={body} onChange={event => setBody(event.target.value)} rows={2} maxLength={5000} placeholder={internal ? 'A note only the tech team sees…' : me.role === 'requester' ? 'Ask a question, add details, or ask for changes to the plan…' : `Write to ${who}…`}
        onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
      </ConversationFilePicker>
      {(matches.length > 0 || assignMatch) && <div className="comment-form-actions" role="group" aria-label="Mention people">
        {matches.map(person => <Button key={person.id} type="button" size="sm" variant="outline" onClick={() => chooseMention(person.name, person.id)}>{person.name}</Button>)}
        {assignMatch && <Button type="button" size="sm" variant="outline" onClick={() => {
          chooseMention(assignPerson?.name ?? assignLabel, assignPerson?.id);
          setAssign(true);
        }}>Assign to {assignLabel}</Button>}
      </div>}
      {canAssign && <FormField>Assign to<FormSelect value={assign ? 'other' : 'keep'} onValueChange={value => setAssign(value === 'other')} disabled={busy || files.uploading}>
        <option value="keep">Don’t change</option><option value="other">{assignLabel}</option>
      </FormSelect></FormField>}
      <div className="comment-form-actions">
        <span className="comment-form-hint">{transfer ? "The handover note stays internal." : internal ? `${who} will not see this.` : me.role === 'requester' ? 'The tech team sees this and gets an email.' : `${who} sees this and gets an email.`}</span>
        <Button type="submit" size="sm" disabled={disabled}><Send data-icon="inline-start" />{files.uploading ? "Sending…" : transfer ? "Send and reassign" : changes ? "Send changes" : requesterWaiting ? "Send details" : labels[currentMode]}</Button>
      </div>
    </form>
  </section>;
}

/** Opens the form for a request's next step. Each form closes on success, and the details panel opens again. */
export function RequestActionForm({ data, kind, request, mutate, busy, onClose }: { data: DashboardData; kind: RequestActionKind; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  switch (kind) {
    case 'merge': return <MergeRequestForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'reassign': return <ReassignRequestForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'raiseAgain':
    case 'invalid': return <ClosureRequestForm kind={kind} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'reopen': return <ReopenRequestForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'park': return <ParkRequestForm request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'approve':
    case 'answer':
    case 'reroute':
    case 'departmentDecline': return <TicketDecisionForm key={kind} data={data} kind={kind} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'assign': return <AssignRequestForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'decline': return <DeclineTechRequestForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'forward': return <ForwardRequestForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'sendBack': return <SendBackForm data={data} request={request} mutate={mutate} busy={busy} onClose={onClose} />;
    case 'edit': return <TechRequestForm data={data} editing={request} staff mutate={mutate} busy={busy} onClose={onClose} />;
  }
}

function MergeRequestForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const [search, setSearch] = useState('');
  const [mainId, setMainId] = useState('');
  const candidates = data.techRequests.filter(candidate => candidate.id !== request.id && ['new', 'forwarded', 'assigned'].includes(candidate.status)
    && !pendingApprovalDepartment(candidate) && `${candidate.key} ${candidate.title}`.toLowerCase().includes(search.toLowerCase())).slice(0, 30);
  return <Modal title="Merge duplicate ticket" subtitle={request.key} onClose={onClose}>
    <form onSubmit={async event => {
      event.preventDefault();
      if (await mutate({ action: 'mergeHelpdeskTicket', id: request.id, mainId }, 'Ticket merged')) onClose();
    }}>
      <FieldGroup className="modal-form-body">
        <FormField>Find a ticket<Input value={search} onChange={event => { setSearch(event.target.value); setMainId(''); }} /></FormField>
        <FormField>Main ticket<FormSelect value={mainId} onValueChange={setMainId} required>
          <option value="">Choose a ticket</option>
          {candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.key} · {candidate.title}</option>)}
        </FormSelect></FormField>
        <p>The original ticket closes as a duplicate.</p>
      </FieldGroup>
      <FormFooter busy={busy} onClose={onClose} label="Merge ticket" disabled={!mainId} missing="Choose the main ticket." />
    </form>
  </Modal>;
}

function ReassignRequestForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const files = useMessageFiles(request.id);
  const to = workingTicketQueue(request) === 'tech' ? 'Product manager' : data.productTechLead ?? 'Tech lead';
  return <Modal title={`Reassign to ${to}`} subtitle={request.key} onClose={onClose}>
    <form onSubmit={async event => {
      event.preventDefault();
      const reason = String(new FormData(event.currentTarget).get('reason')).trim();
      if (!reason) { toast.error('Write a reason for the handover.'); return; }
      if (await files.send(attachmentIds => mutate({ action: 'reassignHelpdeskTicket', id: request.id, reason, attachmentIds }, 'Ticket reassigned'))) onClose();
    }}>
      <FieldGroup className="modal-form-body">
        <FormField>Handover reason<Textarea name="reason" required rows={3} maxLength={5000} />
          <span className="field-help">The reason and any files stay internal.</span>
        </FormField>
        <FilePicker files={files.files} onChange={files.setFiles} disabled={busy || files.uploading} />
      </FieldGroup>
      <FormFooter busy={busy || files.uploading} onClose={onClose} label="Reassign" />
    </form>
  </Modal>;
}

function ClosureRequestForm({ kind, request, mutate, busy, onClose }: { kind: 'invalid' | 'raiseAgain'; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const invalid = kind === 'invalid';
  const title = invalid ? 'Mark invalid' : 'Raise a linked ticket';
  const reasons = ['Test or spam', 'Raised by mistake', 'Duplicate', 'Wrong or missing information', 'Works as designed', 'Wrong helpdesk', 'Other'];
  return <Modal title={title} subtitle={request.key} onClose={onClose}>
    <form onSubmit={async event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const note = String(values.get('note')).trim();
      if (!invalid && !note) { toast.error('Tell the team what is new or what was missing.'); return; }
      const reason = String(values.get('reason'));
      const title = String(values.get('title') ?? '').trim();
      const description = String(values.get('description') ?? '').trim();
      const ok = invalid
        ? await mutate({ action: 'declineTechRequest', id: request.id, invalid: true, reason: note ? `${reason} — ${note}` : reason }, 'Ticket marked invalid')
        : await mutate({ action: 'raiseRequestAgain', id: request.id, note, title, description }, 'Linked ticket raised');
      if (ok) onClose();
    }}>
      <FieldGroup className="modal-form-body">
        {invalid && <FormField>Reason<FormSelect name="reason" defaultValue="" required>
          <option value="" disabled>Choose a reason</option>
          {reasons.map(reason => <option key={reason}>{reason}</option>)}
        </FormSelect></FormField>}
        {!invalid && <>
          <FormField>Title<Input name="title" required minLength={3} maxLength={200} defaultValue={request.title} /></FormField>
          <FormField>Details<Textarea name="description" required rows={3} maxLength={5000} defaultValue={request.description} /></FormField>
        </>}
        {invalid && request.raisedAgainFrom && <p>This ticket was raised again. Marking it invalid closes it for good.</p>}
        <FormField>{invalid ? 'Note to the requester (optional)' : 'What is new or what was missing?'}<Textarea name="note" required={!invalid} rows={3} maxLength={1800} /></FormField>
      </FieldGroup>
      <FormFooter busy={busy} onClose={onClose} label={title} />
    </form>
  </Modal>;
}

function ReopenRequestForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const files = useMessageFiles(request.id);
  const reasons = request.intake?.category === 'query' ? ['The answer did not help', 'I have a follow-up question']
    : request.intake?.category === 'complaint' ? ['The problem came back', 'It was not fully fixed', 'A related problem appeared']
      : ['Access is not working', 'Wrong access level or tool', 'Data is wrong or incomplete'];
  return <Modal title="Reopen ticket" subtitle={request.key} onClose={onClose}>
    <form onSubmit={async event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const reason = String(values.get('reason'));
      const note = String(values.get('note')).trim();
      if (!note) { toast.error('Explain what is still wrong.'); return; }
      if (await files.send(attachmentIds => mutate({ action: 'respondToAnswer', id: request.id, accepted: false, reason, note, attachmentIds }, 'Ticket reopened'))) onClose();
    }}>
      <FieldGroup className="modal-form-body">
        <FormField>Reason<FormSelect name="reason" defaultValue="" required>
          <option value="" disabled>Choose a reason</option>
          {reasons.concat('Other').map(reason => <option key={reason}>{reason}</option>)}
        </FormSelect></FormField>
        <FormField>What is still wrong?<Textarea name="note" required rows={3} maxLength={5000} /></FormField>
        {data.mode === 'live' && <FilePicker files={files.files} onChange={files.setFiles} disabled={busy || files.uploading} />}
      </FieldGroup>
      <FormFooter busy={busy || files.uploading} onClose={onClose} label="Reopen ticket" />
    </form>
  </Modal>;
}

function ParkRequestForm({ request, mutate, busy, onClose }: { request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  return <Modal title="Park ticket" subtitle={request.key} onClose={onClose}>
    <form onSubmit={async event => {
      event.preventDefault();
      const month = String(new FormData(event.currentTarget).get('month'));
      if (await mutate({ action: 'parkProductRequest', id: request.id, month }, 'Ticket parked')) onClose();
    }}>
      <FieldGroup className="modal-form-body">
        <FormField>Review month<Input name="month" type="month" required />
          <span className="field-help">The ticket returns to Approval at the start of this month.</span>
        </FormField>
      </FieldGroup>
      <FormFooter busy={busy} onClose={onClose} label="Park ticket" />
    </form>
  </Modal>;
}

function TicketDecisionForm({ data, kind, request, mutate, busy, onClose }: { data: DashboardData; kind: 'approve' | 'answer' | 'reroute' | 'departmentDecline'; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const files = useMessageFiles(request.id);
  const [smallChange, setSmallChange] = useState(false);
  const [costApproved, setCostApproved] = useState(false);
  const needsCost = kind === 'approve' && needsCostApproval(request.intake);
  const label = kind === 'approve' ? 'Record approval' : kind === 'answer' ? 'Send answer' : kind === 'departmentDecline' ? 'Decline approval' : 'Change ticket type';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = String(fields.get('note')).trim();
    const ok = kind === 'approve' ? await mutate({ action: 'approveProductRequest', id: request.id, note: text, smallChange, costApproved, ...(smallChange ? { priority: String(fields.get('priority')) as TechRequest['priority'] } : {}) }, smallChange ? 'Small change sent to Tech' : 'Approval recorded')
      : kind === 'answer' ? await files.send(attachmentIds => mutate({ action: 'answerQuery', id: request.id, body: text, attachmentIds }, 'Answer sent'))
      : kind === 'departmentDecline' ? await mutate({ action: 'decideDepartmentApproval', id: request.id, approved: false, reason: text }, 'Approval declined')
      : await mutate({ action: 'rerouteTicket', id: request.id, subtype: String(fields.get('subtype')), reason: text }, 'Ticket moved');
    if (ok) onClose();
  }
  return <Modal title={label} subtitle={request.key} onClose={onClose}>
    <form className="item-form" onSubmit={submit}>
      <FieldGroup className="modal-form-body">
        <RequestContext data={data} request={request} />
        {kind === 'reroute' && <FormField>New ticket type<FormSelect name="subtype" required defaultValue="">
          <option value="" disabled>Choose a ticket type</option>
          {ticketTypes(data.settings).filter(type => type.active && (type.key !== request.intake?.key || type.queue !== request.intake.queue || type.category !== request.intake.category)).map(type => <option key={type.key} value={type.key}>{ticketCategories[type.category].label} · {type.label} · {type.queue === 'product' ? 'Product' : 'Tech'}</option>)}
        </FormSelect></FormField>}
        <FormField>{kind === 'approve' ? 'CEO discussion and approval note' : kind === 'answer' ? 'Your answer' : kind === 'departmentDecline' ? 'Reason for declining' : 'Reason for moving this ticket'}
          <Textarea name="note" minLength={kind === 'answer' ? 1 : 3} maxLength={kind === 'answer' ? 5000 : 2000} required rows={4} />
          <span className="field-help">{kind === 'approve' ? 'The tech team can read this note.' : 'The requester can read this message.'}</span>
        </FormField>
        {kind === 'answer' && data.mode === 'live' && <FilePicker files={files.files} onChange={files.setFiles} disabled={busy || files.uploading} />}
        {needsCost && <label className="internal-toggle"><Switch checked={costApproved} onCheckedChange={setCostApproved} />Cost approved</label>}
        {kind === 'approve' && canFastTrackChange(request.intake) && <label className="internal-toggle"><Switch checked={smallChange} onCheckedChange={setSmallChange} />Send this small change straight to Tech</label>}
        {smallChange && <FormField>Priority<FormChoice name="priority" defaultValue="low" options={PRIORITY_OPTIONS} /></FormField>}
      </FieldGroup>
      <FormFooter busy={busy || files.uploading} disabled={needsCost && !costApproved} missing="This ticket has a cost. Turn on “Cost approved” first." label={smallChange ? 'Approve and send to Tech' : label} onClose={onClose} />
    </form>
  </Modal>;
}

function FiledTicketFields({ request }: { request: TechRequest }) {
  const answers = filedAnswers(request.intake, request.tool);
  if (!answers.length) return null;
  return <dl className="helpdesk-filed-fields">
    {answers.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd><LinkedText text={value} /></dd></div>)}
  </dl>;
}

/** A short summary of the request at the top of each decision form. */
function RequestContext({ data, request }: { data: DashboardData; request: TechRequest }) {
  return <div className="request-context">
    <p><strong>{request.intake ? `${ticketCategories[request.intake.category].label} · ${request.intake.label}` : categoryLabel(request.category)}{request.tool ? ` · ${request.tool}` : ''}</strong><LinkedText text={request.description} /></p>
    <FiledTicketFields request={request} />
    {request.neededBy && <p><strong>Needed by</strong>{displayDate(request.neededBy, { weekday: 'short', year: 'numeric' })}</p>}
    {(request.comments.length > 0 || request.attachmentCount > 0) && <p className="request-context-counts">{[request.comments.length && plural(request.comments.length, 'comment'), request.attachmentCount && plural(request.attachmentCount, 'file')].filter(Boolean).join(' · ')}. Open the request to read them.</p>}
    <p className="sr-only">From {request.requesterName}, {findDepartment(data, request.departmentId)?.name ?? 'their team'}</p>
  </div>;
}

/** A project manager sends a reviewed request to the tech lead. They can set how urgent it is, and leave a note for the tech lead. */
function ForwardRequestForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const files = useMessageFiles(request.id);
  const forInput = requestPermissions(data, request).forInput;
  const owner = data.productTechLead ?? 'the tech lead';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const note = String(fields.get('note') ?? '').trim();
    const priority = String(fields.get('priority')) as TechRequest['priority'];
    const ok = await files.send(attachmentIds => mutate({ action: 'forwardTechRequest', id: request.id, forInput, attachmentIds, ...(priority !== request.priority ? { priority } : {}), ...(note ? { note } : {}) }, 'Assigned to ' + owner + '.'));
    if (ok) onClose();
  }
  return <Modal title={"Assign to " + owner} subtitle={`${request.key} · “${request.title}” from ${request.requesterName}, ${findDepartment(data, request.departmentId)?.name ?? 'their team'}`} onClose={onClose}>
    <form onSubmit={submit} className="item-form">
      <FieldGroup className="modal-form-body">
        <RequestContext data={data} request={request} />
        <FormField>How urgent is it?<FormChoice name="priority" defaultValue={request.priority} options={PRIORITY_OPTIONS} /><span className="field-help">Tech uses this priority to schedule the work.</span></FormField>
        {forInput ? <FormField>What do you need from Tech?<Textarea name="note" required minLength={3} maxLength={5000} rows={3} /><span className="field-help">This note stays internal. Tech can reply, send the ticket back, or assign it to a developer.</span></FormField> :
        <FormField>Note for the tech lead <span className="optional">optional</span><Textarea name="note" rows={3} maxLength={5000} placeholder="For example, what you agreed with the team, who to ask, or what matters most." /><span className="field-help">Only the tech team sees this note.</span></FormField>}
        {data.mode === 'live' && <FilePicker files={files.files} onChange={files.setFiles} disabled={busy || files.uploading} />}
      </FieldGroup>
      <FormFooter busy={busy || files.uploading} onClose={onClose} label={data.productTechLead ? 'Assign ticket' : 'Forward request'} />
    </form>
  </Modal>;
}

/** The tech lead returns a forwarded request to the project managers, for example when it needs more detail first. */
function SendBackForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const files = useMessageFiles(request.id);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason')).trim();
    if (await files.send(attachmentIds => mutate({ action: 'returnTechRequest', id: request.id, reason, attachmentIds }, 'Sent back to Product.'))) onClose();
  }
  return <Modal title="Send back to the Product manager" subtitle={`${request.key} · “${request.title}”`} onClose={onClose}>
    <form onSubmit={submit}>
      <FieldGroup className="modal-form-body">
        <RequestContext data={data} request={request} />
        <FormField>What should the Product manager check?<Textarea name="reason" required minLength={3} maxLength={5000} rows={3} placeholder="For example, which pages this covers, or whether finance agreed to the cost." /><span className="field-help">This becomes a comment only the tech team sees. The request goes back to the Product managers.</span></FormField>
        {data.mode === 'live' && <FilePicker files={files.files} onChange={files.setFiles} disabled={busy || files.uploading} />}
      </FieldGroup>
      <FormFooter busy={busy || files.uploading} onClose={onClose} label="Send back" />
    </form>
  </Modal>;
}

/** Assigning makes a ticket or a bug for a developer. A ticket needs an estimate; a broken thing is usually a bug with a fix-by time. */
function AssignRequestForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const [type, setType] = useState<WorkItem['type']>(request.category === 'problem' ? 'bug' : 'task');
  const [classification, setClassification] = useState<WorkClassification>({ projectId: ADHOC_PROJECT_ID, phaseId: null, assigneeId: '' });
  const [severity, setSeverity] = useState<WorkItem['severity']>(request.priority === 'urgent' ? 'critical' : 'normal');
  const day = today(data.settings.timezone);
  const owner = findMember(data, classification.assigneeId);
  const requester = request.requesterName.split(' ')[0];
  const team = findDepartment(data, request.departmentId)?.name ?? 'their team';
  const target = severity === 'critical' ? data.settings.criticalTargetHours : data.settings.normalTargetHours;
  const fixBy = type === 'bug' ? addWorkingHours(new Date(), target, getWorkCalendar(data, classification.assigneeId || undefined)) : null;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const note = String(fields.get('note') ?? '').trim();
    const ok = await mutate({
      action: 'assignTechRequest', id: request.id, type, title: String(fields.get('title')).trim(), ...classification,
      priority: String(fields.get('priority')) as WorkItem['priority'],
      ...(type === 'task' ? { estimateHours: Number(fields.get('estimateHours')), dueDate: String(fields.get('dueDate')) || null } : { severity }),
      ...(note ? { note } : {}),
    }, `Assigned to ${owner ? firstName(owner) : 'the developer'}. ${requester} can follow it now.`);
    if (ok) onClose();
  }
  return <Modal title="Assign request" subtitle={`${request.key} · from ${request.requesterName}, ${team}`} onClose={onClose}>
    <form onSubmit={submit} className="item-form">
      <FieldGroup className="modal-form-body">
        <RequestContext data={data} request={request} />
        {!request.intake && request.status === 'new' && !data.noProjectManager && <Alert><Inbox /><AlertDescription>A project manager has not reviewed this request yet. Assigning it now skips that step.</AlertDescription></Alert>}
        <FormField>Create as<FormChoice value={type} onValueChange={value => setType(value as WorkItem['type'])} options={[{ value: 'task', label: 'Ticket' }, { value: 'bug', label: 'Bug' }]} />
          <span className="field-help">{type === 'task' ? 'A ticket has an estimate. Its hours count when you approve it.' : 'A bug has a fix-by time from its severity. It earns bug points.'}</span></FormField>
        <FormField>Title<Input name="title" required minLength={3} maxLength={200} defaultValue={request.title} /></FormField>
        <ClassificationFields data={data} value={classification} onChange={setClassification} />
        <FieldGroup className="form-grid">
          {type === 'task'
            ? <><EstimateField defaultValue={4} />
                <FormField>Date<FormDate key="dueDate" name="dueDate" required defaultValue={request.neededBy && request.neededBy >= day ? request.neededBy : day} /><span className="field-help">{request.neededBy ? `${requester} needs it by ${displayDate(request.neededBy)}.` : 'The day this work is for.'}</span></FormField></>
            : <><FormField>Severity<FormChoice value={severity} onValueChange={value => setSeverity(value as WorkItem['severity'])} options={[{ value: 'normal', label: 'Normal' }, { value: 'critical', label: 'Critical' }]} /><span className="field-help">Target: {target} working hours.</span></FormField>
                <Alert className="bug-report-note"><Clock3 /><AlertTitle>Fix by {fixBy ? displayDateTime(fixBy) : '—'}</AlertTitle><AlertDescription>The clock starts when you assign it.</AlertDescription></Alert></>}
          <FormField>Priority<FormChoice name="priority" defaultValue={request.priority} options={PRIORITY_OPTIONS} /></FormField>
        </FieldGroup>
        <FormField>Note for {requester} <span className="optional">optional</span><Textarea name="note" rows={2} maxLength={2000} placeholder="For example, when to expect it, or what you need from them." /><span className="field-help">The developer sees the request, its files, and its comments from the ticket.</span></FormField>
      </FieldGroup>
      <FormFooter busy={busy} disabled={!classification.assigneeId} missing="Choose who owns this work." onClose={onClose} label={owner ? `Assign to ${firstName(owner)}` : 'Choose an owner'} />
    </form>
  </Modal>;
}

function DeclineTechRequestForm({ data, request, mutate, busy, onClose }: { data: DashboardData; request: TechRequest; mutate: MutationFn; busy: boolean; onClose: () => void }) {
  const requester = request.requesterName.split(' ')[0];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const note = String(values.get('reason')).trim();
    if (!note) { toast.error('Write a note for the requester.'); return; }
    const reason = `${values.get('reasonType')} — ${note}`;
    if (await mutate({ action: 'declineTechRequest', id: request.id, reason }, `Request declined. ${requester} sees your reason.`)) onClose();
  }
  return <Modal title="Decline request" subtitle={`${request.key} · “${request.title}” from ${request.requesterName}, ${findDepartment(data, request.departmentId)?.name ?? 'their team'}`} onClose={onClose}>
    <form onSubmit={submit}>
      <FieldGroup className="modal-form-body">
        <FormField>Reason<FormSelect name="reasonType" defaultValue="" required>
          <option value="" disabled>Choose a reason</option>
          {['Not needed or low value', 'Duplicate', 'Out of scope', 'Not possible right now', 'Not enough detail', 'Access not approved', 'Other']
            .map(reason => <option key={reason}>{reason}</option>)}
        </FormSelect></FormField>
        <FormField>Note to the requester<Textarea name="reason" required minLength={3} maxLength={1800} rows={3} placeholder="For example, this already exists, here is how to use it. Or, it is not planned this quarter." /><span className="field-help">{requester} sees this reason. Say what they can do instead, if anything. To ask a question instead, add a comment.</span></FormField>
      </FieldGroup>
      <FormFooter busy={busy} onClose={onClose} label="Decline request" />
    </form>
  </Modal>;
}

type RequestFormProps = { data: DashboardData; editing?: TechRequest; staff?: boolean; mutate: MutationFn; onClose: () => void; busy: boolean; onFilesChanged?: () => void; onOpenRaised?: (id: string) => void };

/**
 * A requester raises a request, or changes it while a project manager has it. A project manager or the tech lead corrects it
 * (`staff`) until it is assigned. Only changed values are sent. Files chosen here upload once the request exists.
 */
export function TechRequestForm(props: RequestFormProps) {
  if (props.data.currentUser.role === 'project_manager' && !props.editing) return <ProductTicketForm {...props} />;
  return <DepartmentTicketForm {...props} />;
}

function ProductTicketForm({ data, busy, mutate, onClose, onFilesChanged, onOpenRaised }: RequestFormProps) {
  const [neededBy, setNeededBy] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const lead = data.productTechLead;
  const tools = [...new Set(['General', ...(data.helpdeskProjects ?? []).map(p => p.name), ...(data.settings.helpdeskTools ?? []).map(t => t.name)])];
  const links = data.techRequests.filter(r => r.intake?.queue === 'product' && OPEN_STAGES.includes(requestStage(data, r)) && r.status !== 'answered');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lead || busy || uploading) return;
    const fields = new FormData(event.currentTarget);
    const read = (name: string) => String(fields.get(name) ?? '').trim();
    const id = crypto.randomUUID();
    if (!await mutate({
      action: 'raiseProductTicket', id, title: read('title'), task: read('task') as ProductTask, tool: read('tool'),
      priority: read('priority') as TechRequest['priority'], neededBy: neededBy || null, description: read('description'),
      linkedId: read('linkedId') || undefined,
    }, 'Ticket assigned to ' + lead + '.')) return;
    if (files.length) {
      setUploading(true);
      const count = await uploadFiles({ requestId: id }, files);
      if (count < files.length) toast.error('Ticket sent. Add the missing attachments again under Files.');
      onFilesChanged?.();
    }
    onClose();
    onOpenRaised?.(id);
  }
  return <Modal title="Raise ticket to Tech" subtitle={lead ? 'Assigned directly to ' + lead + ' (Tech lead)' : 'The Tech lead is unavailable. Contact an admin.'} onClose={onClose}>
    <form className="item-form" onSubmit={submit}>
      <FieldGroup className="modal-form-body">
        <FormField>Title<Input name="title" required maxLength={200} placeholder="Add a channel filter to the sales export" /></FormField>
        <FieldGroup className="form-grid">
          <FormField>Task type<FormSelect name="task" required defaultValue=""><option value="" disabled>Select type</option>{Object.entries(productTasks).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</FormSelect></FormField>
          <FormField>Project or tool<Input name="tool" list="product-tools" required maxLength={120} placeholder="Tool name" /><datalist id="product-tools">{tools.map(name => <option key={name} value={name} />)}</datalist></FormField>
          <FormField>Priority<FormSelect name="priority" required defaultValue=""><option value="" disabled>Select priority</option>{TICKET_PRIORITIES.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}</FormSelect></FormField>
          <FormField>Wanted by (optional)<FormDate value={neededBy} min={today(data.settings.timezone)} onValueChange={setNeededBy} placeholder="No date" /></FormField>
        </FieldGroup>
        {links.length > 0 && <FormField>Linked ticket (optional)<FormSelect name="linkedId" defaultValue=""><option value="">None</option>{links.map(r => <option key={r.id} value={r.id}>{r.key} · {r.title}</option>)}</FormSelect></FormField>}
        <FormField>What Tech should do<Textarea name="description" required minLength={10} maxLength={20000} rows={4} placeholder="Describe the work, expected result and any links to the plan." /><span className="field-help">At least 10 characters.</span></FormField>
        {data.mode === 'live' && <FormField>Attachments <span className="optional">optional</span>
          <FilePicker files={files} onChange={setFiles} disabled={busy || uploading} />
        </FormField>}
      </FieldGroup>
      <FormFooter busy={busy || uploading} disabled={!lead} missing="The Tech lead is unavailable. Contact an admin." onClose={onClose} label={uploading ? 'Uploading files…' : 'Raise ticket'} />
    </form>
  </Modal>;
}

function SimilarTickets({ data, title, busy, mutate }: { data: DashboardData; title: string; busy: boolean; mutate: MutationFn }) {
  const normalize = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const words = normalize(title);
  if (title.trim().length < 5 || !words.length || !data.currentUser.departmentId) return null;
  const tickets = data.techRequests.filter(ticket => ticket.departmentId === data.currentUser.departmentId && OPEN_STAGES.includes(requestStage(data, ticket)))
    .map(ticket => ({ ticket, score: normalize(ticket.title).filter(word => words.includes(word)).length }))
    .filter(match => match.score >= Math.min(2, words.length)).sort((a, b) => b.score - a.score).slice(0, 3);
  if (!tickets.length) return null;
  return <Alert><Search /><AlertTitle>Is it one of these?</AlertTitle><AlertDescription>
    {tickets.map(({ ticket }) => <div key={ticket.id} className="comment-form-actions">
      <span>{ticket.key} · {ticket.title}</span>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void mutate({
        action: 'followHelpdeskTicket', id: ticket.id, follow: !ticket.following,
      }, ticket.following ? 'Ticket unfollowed' : 'Following ticket')}>{ticket.following ? 'Unfollow' : 'Follow'}</Button>
    </div>)}
  </AlertDescription></Alert>;
}

function DepartmentTicketForm({ data, editing, staff = false, mutate, onClose, busy, onFilesChanged, onOpenRaised }: RequestFormProps) {
  const teams = activeDepartments(data);
  // Someone from another team raises requests for their own team only. The tech side may move a request to the right team.
  const ownTeam = teams.find(t => t.id === data.currentUser.departmentId);
  const pickTeam = staff && !editing?.intake;
  const noTeam = !pickTeam && !editing && !ownTeam;
  // An older request keeps its kind as a choice, so editing it never changes the kind by surprise.
  const types = ticketTypes(data.settings).filter(type => type.active && type.key !== 'r_access_planner');
  const firstType = types.find(type => type.key === 'q_howto') ?? types[0];
  const [ticketCategory, setTicketCategory] = useState<TicketCategory | undefined>(firstType?.category);
  const [subtype, setSubtype] = useState(firstType?.key ?? '');
  const [priority, setPriority] = useState(editing?.priority ?? (firstType?.category === 'request' ? 'medium' : firstType?.category === 'complaint' ? '' : 'low'));
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const recorded = editing?.intake?.form;
  const [answersByType, setAnswersByType] = useState<Record<string, TicketAnswers>>(() =>
    recorded ? { [recorded.subtype]: recorded.answers } : {});
  const editableAnswers = !!(recorded && editing?.status === 'new' && !editing.productApprovedAt && !editing.departmentApprovedAt && (staff || editing.teamApprovalStatus !== 'approved'));
  const formKey = editing ? recorded?.subtype ?? '' : subtype;
  const [toolSearch, setToolSearch] = useState('');
  const [toolName, setToolName] = useState('');
  const [targetId, setTargetId] = useState('');
  const selected = types.find(type => type.key === subtype);
  const tools = data.settings.helpdeskTools ?? [];
  const projects = data.helpdeskProjects ?? [];
  const projectTargets = projects.map(project => ({ id: project.id, name: project.name, projectId: project.id, tool: catalogueToolForProject(tools, project.name) }));
  const matchedTools = new Set(projectTargets.map(project => project.tool?.id));
  const targets = [
    ...projectTargets,
    ...tools.filter(tool => !matchedTools.has(tool.id)).map(tool => ({ id: tool.id, name: tool.name, projectId: undefined, tool })),
  ];
  const target = targets.find(option => option.id === targetId);
  function clearToolAccessAnswers() {
    setAnswersByType(previous => {
      const next = { ...previous };
      for (const key of ['r_access_tool', 'r_access_planner']) {
        if (previous[key]) next[key] = { ...previous[key], accessLevel: '', plan: '', bucket: '', shopifyStore: '' };
      }
      return next;
    });
  }
  function chooseTarget(id: string) {
    if (id === targetId) return;
    setTargetId(id);
    clearToolAccessAnswers();
  }
  const answers = answersByType[formKey] ?? {};
  const formType = editing ? recorded && { key: recorded.subtype, category: recorded.category } : selected;
  const teamNames = teams.map(team => team.name);
  const previousDepartment = recorded?.answers.department;
  if (typeof previousDepartment === 'string' && !teamNames.includes(previousDepartment)) teamNames.push(previousDepartment);
  const currentFields = formType ? ticketFields(formType, editing?.tool ?? target?.name ?? (targetId === 'other' ? toolName : ''), teamNames, editing ? recorded?.accessLevels : target?.tool?.accessLevels) : [];
  const visibleFields = currentFields.filter(item => !item.when || item.when(answers));
  const validation = validateTicketAnswers(currentFields, answers);
  const prompt = detailPrompt(formType);
  function changeAnswer(key: string, value: string | string[]) {
    setAnswersByType(previous => ({
      ...previous,
      [formKey]: {
        ...previous[formKey], [key]: value,
        ...(key === 'exitType' && (value === 'Termination' || value === 'Absconding') ? { removeAccess: 'Immediately' } : {}),
      },
    }));
    if (key === 'blocked' && value === FULLY_BLOCKED) setPriority('urgent');
  }
  const requiresTool = ['q_howto', 'q_data'].includes(subtype) || selected?.category === 'complaint'
    || ['r_feature', 'r_change', 'r_access_tool', 'r_access_planner', 'r_data'].includes(subtype);
  const showTool = !!selected && !['r_tool', 'r_account'].includes(subtype);
  const toolAccess = subtype === 'r_access_tool' || subtype === 'r_access_planner';
  const revealDetails = !!selected && (toolAccess ? !!target || (targetId === 'other' && !!toolName.trim())
    : selected.key !== 'q_howto' || !!target || targetId === 'other');
  const departmentReview = selected && needsDepartmentReview(selected);
  const requiresKnownTarget = departmentReview && tools.some(tool => tool.owningDepartmentId);
  const awaitsApproval = departmentReview && target?.tool?.owningDepartmentId && target.tool.owningDepartmentId !== ownTeam?.id;
  const kinds = staff ? requestCategories : requestCategories.filter(c => requesterCategories.includes(c) || c.value === editing?.category);
  const [category, setCategory] = useState<RequestCategory>(editing?.category ?? 'tool');
  const [departmentId, setDepartmentId] = useState(editing?.departmentId ?? ownTeam?.id ?? '');
  const [neededBy, setNeededBy] = useState(editing?.neededBy ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const day = today(data.settings.timezone);
  const live = data.mode === 'live';
  // A team that is archived now still shows for a request filed under it.
  const teamChoices = editing && !teams.some(t => t.id === editing.departmentId) ? [...teams, ...data.departments.filter(d => d.id === editing.departmentId)] : teams;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const values: TechRequestInput = {
      title: String(fields.get('title')).trim(), description: String(fields.get('description') ?? editing?.description ?? '').trim(), category: !editing && selected ? legacyCategory(selected) : category, tool: String(fields.get('tool') ?? '').trim(),
      priority: (fields.get('priority') ?? editing?.priority ?? 'low') as TechRequest['priority'], neededBy: neededBy || null, departmentId,
    };
    if (!editing) {
      if (!selected || !canRaise || busy || uploading) return;
      values.tool = showTool && targetId === 'other' ? toolName.trim() : '';
      const source = showTool && target?.projectId ? { projectId: target.projectId } : showTool && target?.tool ? { toolId: target.tool.id } : {};
      values.neededBy = null;
      if (!prompt) values.description = String(answers.accountAction ?? answers.accessAction ?? selected.label);
      const id = crypto.randomUUID();
      if (!await mutate({ action: 'createTechRequest', id, subtype, answers: validation.answers, ...source, ...values }, files.length && live ? 'Ticket raised. Uploading your files…' : 'Ticket raised. You can follow it here.')) return;
      if (files.length && live) {
        setUploading(true);
        const attached = await uploadFiles({ requestId: id }, files);
        setUploading(false);
        if (attached) toast.success(attached === 1 ? 'File attached to your request' : `${attached} files attached to your request`);
        onFilesChanged?.();
        // The request is sent either way. Open it, so the files that did not attach can be added again from Files.
        if (attached < files.length) {
          toast.error(`Your request was sent, but ${plural(files.length - attached, 'file')} did not attach. Add ${files.length - attached === 1 ? 'it' : 'them'} again under Files.`, { duration: 10_000 });
          onClose();
          onOpenRaised?.(id);
          return;
        }
      }
      onClose();
      return;
    }
    if (editableAnswers && validation.error) return;
    const patch = Object.fromEntries(Object.entries(values).filter(([key, value]) => editing[key as keyof TechRequestInput] !== value)) as Partial<TechRequestInput>;
    const editedAnswers = editableAnswers && !sameTicketAnswers(validation.answers, recorded.answers)
      ? { answers: validation.answers } : {};
    if (!Object.keys(patch).length && !editedAnswers.answers) { onClose(); return; }
    const requester = editing.requesterName.split(' ')[0];
    if (await mutate({ action: staff ? 'editTechRequest' : 'updateTechRequest', id: editing.id, patch, ...editedAnswers }, staff ? `Request updated. ${requester} sees the change in its history.` : 'Request updated')) onClose();
  }
  // The first thing still missing, in the order the form shows it. The button stays off until this is empty.
  const toolMissing = (requiresTool && !target && !(targetId === 'other' && toolName.trim())) || (requiresKnownTarget && !target) || (showTool && !revealDetails);
  const missing = noTeam || !departmentId ? 'Ask an admin to add you to a team first.'
    : !selected ? `Choose the ${ticketCategory ? ticketCategories[ticketCategory].label.toLowerCase() : 'ticket'} type.`
    : !priority ? 'Choose a priority.'
    : toolMissing ? targetId === 'other' && !requiresKnownTarget ? 'Enter the project or tool name.' : 'Choose the project or tool.'
    : title.trim().length < 3 ? 'Add a title of at least 3 characters.'
    : validation.error ? validation.error
    : prompt && description.trim().length < 10 ? `Complete “${prompt.label}” with at least 10 characters.`
    : '';
  const canRaise = !!selected && revealDetails && !missing;
  if (!editing) {
    const me = data.currentUser;
    const teamReview = !me.isTeamLead && !!ownTeam;
    const queue = selected?.queue ?? (ticketCategory === 'query' ? 'product' : ticketCategory === 'complaint' ? 'tech' : undefined);
    return <Modal title="Raise a ticket" subtitle={teamReview ? 'Your team lead reviews your ticket before it goes to Product.' : 'We’ll send your ticket to the right team. You can follow it here.'} onClose={onClose} wide
      titleIcon={<span className="intake-title-icon"><Ticket size={22} aria-hidden="true" /></span>}>
      <form onSubmit={submit} className="item-form">
        <div className="modal-form-body intake-body">
          {noTeam && <Alert variant="destructive"><Briefcase /><AlertTitle>You are not in a team yet</AlertTitle><AlertDescription>Ask an admin to add you to a team before you raise a ticket.</AlertDescription></Alert>}
          <IntakeSection number={1} title="User information">
            <div className="intake-profile">
              <Avatar member={me} />
              <dl className="intake-columns">
                <div><dt>Full name</dt><dd>{me.name}</dd></div>
                <div><dt>Raised by (email ID)</dt><dd>{me.email}</dd></div>
                <div className="request-team-fact"><dt>Department</dt><dd>{ownTeam?.name ?? 'No team yet'}</dd></div>
              </dl>
            </div>
          </IntakeSection>
          <IntakeSection number={2} title="Ticket type">
            <div className="intake-columns" role="group" aria-label="Ticket category">
              {(Object.keys(ticketCategories) as TicketCategory[]).filter(key => types.some(type => type.category === key)).map(key => {
                const info = ticketCategories[key];
                const Icon = key === 'query' ? CircleHelp : key === 'request' ? Plus : TriangleAlert;
                return <Button key={key} type="button" variant="outline" aria-pressed={ticketCategory === key} className={`intake-category intake-category-${key}`} onClick={() => {
                  if (ticketCategory === key) return;
                  setTicketCategory(key);
                  if (targetId === 'none') setTargetId('');
                  setSubtype(key === 'query' ? types.find(type => type.key === 'q_howto')?.key ?? '' : '');
                  setPriority(key === 'query' ? 'low' : key === 'request' ? 'medium' : '');
                  setToolSearch('');
                }}>
                  <span className="intake-category-icon"><Icon aria-hidden="true" /></span>
                  <span><strong>{info.label}</strong><small>{info.prompt}</small></span>
                  <i aria-hidden="true" />
                </Button>;
              })}
            </div>
            <div className="intake-columns">
              <FormField>{ticketCategory ? ticketCategories[ticketCategory].label : 'Ticket'} type {requiredMark}
                <FormSelect required name="subtype" value={subtype} onValueChange={value => { setSubtype(value); setToolSearch(''); if (targetId === 'none') setTargetId(''); }}>
                  <option value="" disabled>Select type</option>
                  {types.filter(type => type.category === ticketCategory).map(type => <option key={type.key} value={type.key}>{type.label}</option>)}
                </FormSelect>
                {selected && <span className="field-help">{selected.help}</span>}
              </FormField>
              <FormField>Priority {requiredMark}
                <FormSelect name="priority" required value={priority} onValueChange={setPriority}>
                  <option value="" disabled>Select priority</option>
                  {TICKET_PRIORITIES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </FormSelect>
              </FormField>
              <div className="intake-assignment">
                <div>Assigned to <small>automatic</small></div>
                <p role="status">{teamReview ? 'Your team lead' : queue ? <><ArrowUpRight size={15} aria-hidden="true" />{queue === 'product' ? 'Product manager' : 'Tech lead'}</> : 'Set by ticket type'}</p>
                {awaitsApproval && <span className="field-help">{teamReview ? 'The tool owner also reviews access before Tech assigns the work.' : 'Department approval first'}</span>}
              </div>
            </div>
          </IntakeSection>
          <IntakeSection number={3} title="Ticket information">
            {!selected && <p className="field-help">Choose a ticket type to see its fields.</p>}
            {showTool && (subtype === 'q_howto' && !revealDetails ? <div className="intake-tool-field">
              <label htmlFor="intake-tool-search">Which project or tool? {requiredMark}</label>
              <div className="intake-tool-list">
                <Input id="intake-tool-search" placeholder="Search projects and tools…" value={toolSearch} onChange={event => setToolSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
                <div role="group" aria-label="Projects and tools">
                  {targets.filter(option => option.name.toLowerCase().includes(toolSearch.trim().toLowerCase())).map(option =>
                    <button key={option.id} type="button" onClick={() => chooseTarget(option.id)}>
                      <span aria-hidden="true">{option.name.split(' ').slice(0, 2).map(word => word[0]).join('')}</span>
                      <span>{option.name}</span>
                    </button>)}
                  <button type="button" onClick={() => chooseTarget('other')}><span aria-hidden="true">+</span><span>Other</span></button>
                </div>
              </div>
              <p className="field-help">Pick a project or tool to see the question fields.</p>
            </div> : <FormField>{subtype === 'r_data' ? 'Source project or tool' : 'Which project or tool?'} {requiresTool ? requiredMark : <span className="optional">optional</span>}
              <FormSelect name="toolChoice" required={requiresTool} value={requiresKnownTarget && targetId === 'other' ? '' : targetId} onValueChange={chooseTarget}>
                <option value="" disabled={requiresTool}>Select project or tool</option>
                {!requiresTool && <option value="none">No tool</option>}
                {targets.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                {!requiresKnownTarget && <option value="other">Other</option>}
              </FormSelect>
            </FormField>)}
            {showTool && targetId === 'other' && !requiresKnownTarget && <FormField>Project or tool name {requiresTool && requiredMark}<Input required={requiresTool} maxLength={120} value={toolName} onChange={event => { if (accessToolKind(toolName) !== accessToolKind(event.target.value)) clearToolAccessAnswers(); setToolName(event.target.value); }} /></FormField>}
            {revealDetails && <>
              <FormField>Title {requiredMark}<Input name="title" required minLength={3} maxLength={200} value={title} onChange={event => setTitle(event.target.value)} autoComplete="off" /></FormField>
              {!editing && data.mode === 'live' && <SimilarTickets data={data} title={title} busy={busy} mutate={mutate} />}
              {!!visibleFields.length && <HelpdeskFields fields={visibleFields} answers={answers} onChange={changeAnswer} />}
              {prompt && <FormField>{prompt.label} {requiredMark}
                <Textarea name="description" required minLength={10} maxLength={20000} rows={4} value={description} onChange={event => setDescription(event.target.value)} placeholder={prompt.placeholder} />
                <span className="field-help">At least 10 characters.</span>
              </FormField>}
              <FormField>Attachments <span className="optional">optional</span>
                {live ? <FilePicker files={files} onChange={setFiles} disabled={busy || uploading} /> : <span className="field-help">Attachments are available in the live workspace.</span>}
                {selected?.category === 'complaint' && <span className="field-help">A screenshot or short screen recording helps Tech fix it faster.</span>}
              </FormField>
            </>}
          </IntakeSection>
        </div>
        <FormFooter busy={busy || uploading} disabled={!canRaise} missing={missing} onClose={onClose} label={uploading ? 'Uploading files…' : 'Raise ticket'} />
      </form>
    </Modal>;
  }
  return <Modal title="Edit ticket" subtitle={`${editing.key} · ${staff ? `from ${editing.requesterName}. Changes appear in the ticket history.` : 'You can update the details while this ticket awaits review.'}`} onClose={onClose}>
    <form onSubmit={submit} className="item-form">
      <FieldGroup className="modal-form-body">
        <FormField className="title-label">Title {editing.intake && requiredMark}<Input className="task-title-input" name="title" required minLength={3} maxLength={200} defaultValue={editing.title} autoComplete="off" /></FormField>
        {!editing.intake && <FormField>What kind of request is it?
          <ToggleGroup type="single" variant="outline" value={category} onValueChange={value => { if (value) setCategory(value as RequestCategory); }} className="category-choice" aria-label="Kind of request">
            {kinds.map(c => <ToggleGroupItem key={c.value} value={c.value}>{categoryIcons[c.value]}{c.label}</ToggleGroupItem>)}
          </ToggleGroup>
          <span className="field-help">{kinds.find(c => c.value === category)?.hint}</span></FormField>}
        <FormField>Which tool or system is it about? {editing.intake?.category === 'complaint' && requiredMark}<Input name="tool" readOnly={!!editing.toolId || ['r_access_tool', 'r_access_planner'].includes(recorded?.subtype ?? '')} required={editing.intake?.category === 'complaint'} maxLength={120} defaultValue={editing.tool} autoComplete="off" /></FormField>
        {editableAnswers && !!visibleFields.length ? <HelpdeskFields fields={visibleFields} answers={answers} onChange={changeAnswer} /> : <FiledTicketFields request={editing} />}
        {prompt && <FormField>{prompt.label} {editing.intake && requiredMark}<Textarea name="description" required minLength={10} maxLength={20000} rows={5} defaultValue={editing.description} /></FormField>}
        {editableAnswers && validation.error && <p className="field-help">{validation.error}</p>}
        {!editing.intake && <FieldGroup className="form-grid">
          {pickTeam
            ? <FormField>Team<FormSelect required value={departmentId} onValueChange={setDepartmentId}><option value="" disabled>Choose the team</option>{teamChoices.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</FormSelect></FormField>
            : <div className="request-team-fact"><span>For</span>{departmentId ? <TeamTag data={data} id={departmentId} /> : <em>No team yet</em>}</div>}
          <FormField>Needed by <span className="optional">optional</span><FormDate value={neededBy} min={day} onValueChange={setNeededBy} placeholder="No date" /></FormField>
        </FieldGroup>}
        {(!editing.intake || editing.intake.category === 'complaint') && <FormField>Priority<FormSelect name="priority" value={priority} onValueChange={setPriority}>
          {TICKET_PRIORITIES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </FormSelect></FormField>}
        <p className="form-help">To add or remove files, open the ticket and use Files.</p>
      </FieldGroup>
      <FormFooter busy={busy} disabled={!departmentId || !!(editableAnswers && validation.error)} missing={!departmentId ? 'Choose the team.' : validation.error} onClose={onClose} label="Save changes" />
    </form>
  </Modal>;
}

function IntakeSection({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return <section className="intake-section">
    <h3><span aria-hidden="true">{number}</span>{title}</h3>
    <div className="intake-section-body">{children}</div>
  </section>;
}
