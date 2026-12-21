"use client";

import { useMemo, useState } from 'react';
import { Bar, BarChart, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ChartColumn, Download, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FormField, FormSelect, Modal } from '@/components/ui';
import { dateKey, getWeekStart, getWorkCalendar, shiftDate, workingHoursBetween } from '@/lib/kpi';
import { Input } from '@/components/ui/input';
import { ticketCategories, ticketTargets } from '@/lib/helpdesk';
import { categoryLabel, downloadCsv, findDepartment, OPEN_STAGES, requestStage, requestWork } from './lib';
import type { DashboardData, TechRequest } from '@/lib/types';

const measures = {
  raised: 'Tickets raised', resolved: 'Tickets resolved', open: 'Open tickets', late: 'Late tickets',
  onTime: 'Resolved within target (%)', firstReply: 'Median first reply (working hours)', duration: 'Median time to resolve (working hours)',
  reopen: 'Reopen rate (%)', approval: 'Approved within 24 working hours (%)', ideation: 'Plan shared within 48 working hours (%)',
  queries: 'Queries answered within 24 working hours (%)', critical: 'Critical complaints with a first reply within 1 working hour (%)',
};
const groups = { time: 'Over time', team: 'Team', category: 'Category', type: 'Ticket type', tool: 'Tool', priority: 'Priority', owner: 'Owner' };
type Measure = keyof typeof measures;
type Group = keyof typeof groups;
type SavedReport = { name: string; measure: Measure; group: Group; interval: string; duration: string; category: string; team: string; priority: string; view: string };

function savedReports(key: string): SavedReport[] {
  try {
    const reports = JSON.parse(localStorage.getItem(key) ?? '[]') as SavedReport[];
    return Array.isArray(reports) ? reports.filter(report => report && typeof report.name === 'string'
      && Object.hasOwn(measures, report.measure) && Object.hasOwn(groups, report.group)).slice(0, 30) : [];
  } catch { return []; }
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length ? values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2 : null;
}
function percent(values: (boolean | null)[]) {
  const valid = values.filter(value => value !== null);
  return valid.length ? 100 * valid.filter(Boolean).length / valid.length : null;
}

function reportRows(data: DashboardData, tickets: TechRequest[], measure: Measure, group: Group, interval: string, filters: { duration: string; category: string; team: string; priority: string }, now: Date) {
  const calendar = getWorkCalendar(data);
  const today = dateKey(now, calendar.timezone);
  const hours = (start: string, end?: string | null) => end ? workingHoursBetween(new Date(start), new Date(end), calendar) : null;
  const quarter = Math.floor((Number(today.slice(5, 7)) - 1) / 3);
  const firstMonth = (offset: number) => new Date(Date.UTC(Number(today.slice(0, 4)), quarter * 3 + offset, 1)).toISOString().slice(0, 10);
  const start = filters.duration === 'quarter' ? firstMonth(0) : filters.duration === 'previous' ? firstMonth(-3)
    : filters.duration === 'year' ? `${today.slice(0, 4)}-01-01` : shiftDate(today, filters.duration === 'six' ? -182 : -29, calendar.timezone);
  const end = filters.duration === 'previous' ? firstMonth(0) : shiftDate(today, 1, calendar.timezone);
  const rows = tickets.flatMap(ticket => {
    const raised = dateKey(ticket.createdAt, calendar.timezone);
    const category = ticket.intake?.category ?? 'request';
    if (raised < start || raised >= end || (filters.category !== 'all' && category !== filters.category)
      || (filters.team !== 'all' && ticket.departmentId !== filters.team) || (filters.priority !== 'all' && ticket.priority !== filters.priority)) return [];
    const eventAt = (...actions: string[]) => ticket.history.find(event => actions.includes(event.action))?.createdAt;
    const work = requestWork(data, ticket);
    const resolvedAt = ticket.resolvedAt ?? work?.doneAt ?? eventAt('tech_request.completed', 'tech_request.answered');
    const reply = ticket.comments.find(comment => !comment.internal && comment.authorId !== ticket.requesterId)?.createdAt;
    const firstAction = eventAt('tech_request.assigned', 'tech_request.answered', 'tech_request.product_approved', 'tech_request.parked', 'tech_request.declined');
    const first = [reply, firstAction].filter((at): at is string => !!at).sort()[0];
    const critical = category === 'complaint' && (ticket.priority === 'urgent' || ticket.intake?.form?.answers.impact === 'Fully blocked');
    const target = ticketTargets(ticket, data.settings).resolution;
    const duration = hours(ticket.createdAt, resolvedAt);
    const age = hours(ticket.createdAt, now.toISOString());
    const replyHours = hours(ticket.createdAt, first);
    const approvalHours = hours(eventAt('tech_request.team_approved') ?? ticket.createdAt, ticket.productApprovedAt);
    const ideationHours = ticket.productApprovedAt ? hours(ticket.productApprovedAt, ticket.sharedPlan?.sharedAt) : null;
    const open = OPEN_STAGES.includes(requestStage(data, ticket));
    const key = {
      time: interval === 'week' ? getWeekStart(raised, calendar.timezone) : interval === 'quarter' ? `${raised.slice(0, 4)} Q${Math.ceil(Number(raised.slice(5, 7)) / 3)}` : raised.slice(0, 7),
      team: findDepartment(data, ticket.departmentId)?.name ?? 'Unknown team', category: ticketCategories[category].label,
      type: ticket.intake?.label ?? categoryLabel(ticket.category), tool: ticket.tool || 'No tool',
      priority: { urgent: 'P1', high: 'P2', medium: 'P3', low: 'P4' }[ticket.priority], owner: work?.assigneeName ?? ticket.queueOwnerName ?? 'Unassigned',
    }[group];
    return [{ key, resolved: !!resolvedAt, open, duration, replyHours, late: open && !resolvedAt && !ticket.conversation?.waiting && target !== undefined && age !== null && age > target,
      onTime: target !== undefined && duration !== null ? duration <= target : null,
      approval: approvalHours !== null ? approvalHours <= 24 : null, ideation: ideationHours !== null ? ideationHours <= 48 : null,
      queries: category === 'query' && duration !== null ? duration <= 24 : null,
      critical: critical && replyHours !== null ? replyHours <= 1 : null,
      reopen: resolvedAt || eventAt('tech_request.reopened') ? !!eventAt('tech_request.reopened') : null }];
  });
  const byKey = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byKey.get(row.key) ?? [];
    list.push(row);
    byKey.set(row.key, list);
  }
  return [...byKey].map(([name, values]) => {
    const value = measure === 'raised' ? values.length : measure === 'resolved' || measure === 'open' || measure === 'late' ? values.filter(row => row[measure]).length
      : measure === 'firstReply' || measure === 'duration' ? median(values.flatMap(row => {
        const value = measure === 'firstReply' ? row.replyHours : row.duration;
        return value === null ? [] : [value];
      })) : percent(values.map(row => row[measure]));
    return { name, value: value === null ? null : Number(value.toFixed(1)) };
  }).sort((a, b) => group === 'time' ? a.name.localeCompare(b.name) : (b.value ?? -1) - (a.value ?? -1) || a.name.localeCompare(b.name));
}

export function HelpdeskReports({ data, tickets }: { data: DashboardData; tickets: TechRequest[] }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="outline" onClick={() => setOpen(true)}><ChartColumn data-icon="inline-start" />Ticket reports</Button>
    {open && <ReportDialog data={data} tickets={tickets} onClose={() => setOpen(false)} />}
  </>;
}

function ReportDialog({ data, tickets, onClose }: { data: DashboardData; tickets: TechRequest[]; onClose: () => void }) {
  const [measure, setMeasure] = useState<Measure>('raised');
  const [group, setGroup] = useState<Group>('time');
  const [interval, setInterval] = useState('week');
  const [duration, setDuration] = useState('recent');
  const [category, setCategory] = useState('all');
  const [team, setTeam] = useState('all');
  const [priority, setPriority] = useState('all');
  const [view, setView] = useState('chart');
  const [now] = useState(() => new Date());
  const storageKey = `helpdesk-reports:${data.currentUser.id}`;
  const [saved, setSaved] = useState(() => savedReports(storageKey));
  const [name, setName] = useState('');
  const [saveError, setSaveError] = useState('');
  function selectSaved(label: string) {
    const report = saved.find(entry => entry.name === label);
    if (!report) return;
    setName(report.name);
    setMeasure(report.measure);
    setGroup(report.group);
    setInterval(report.interval);
    setDuration(report.duration);
    setCategory(report.category);
    setTeam(report.team);
    setPriority(report.priority);
    setView(report.view);
  }
  function saveReport() {
    const label = name.trim();
    if (!label) return;
    const newList = [{ name: label, measure, group, interval, duration, category, team, priority, view },
      ...saved.filter(report => report.name !== label)].slice(0, 30);
    try {
      localStorage.setItem(storageKey, JSON.stringify(newList));
      setSaved(newList);
      setSaveError('');
    } catch { setSaveError('This browser could not save the report.'); }
  }
  const rows = useMemo(() => reportRows(data, tickets, measure, group, interval, { duration, category, team, priority }, now),
    [data, tickets, measure, group, interval, duration, category, team, priority, now]);
  const chart = group === 'time'
    ? <LineChart data={rows}><XAxis dataKey="name" /><YAxis /><Tooltip /><Line dataKey="value" name={measures[measure]} stroke="var(--primary)" /></LineChart>
    : <BarChart data={rows} layout="vertical"><XAxis type="number" /><YAxis type="category" dataKey="name" width={110} /><Tooltip /><Bar dataKey="value" name={measures[measure]} fill="var(--primary)" /></BarChart>;

  function options<T extends string>(entries: Record<T, string>) {
    return Object.entries<string>(entries).map(([key, label]) => <option key={key} value={key}>{label}</option>);
  }

  return <Modal title="Ticket reports" onClose={onClose} drawer>
    <div className="modal-form-body">
      {!!saved.length && <FormField>Saved reports<FormSelect value="" onValueChange={selectSaved}>
        <option value="">Choose a saved report</option>
        {saved.map(report => <option key={report.name}>{report.name}</option>)}
      </FormSelect></FormField>}
      <div className="form-grid">
        <FormField>Measure<FormSelect value={measure} onValueChange={value => setMeasure(value as Measure)}>{options(measures)}</FormSelect></FormField>
        <FormField>Break down by<FormSelect value={group} onValueChange={value => setGroup(value as Group)}>{options(groups)}</FormSelect></FormField>
        {group === 'time' && <FormField>Interval<FormSelect value={interval} onValueChange={setInterval}>{options({ week: 'Week', month: 'Month', quarter: 'Quarter' })}</FormSelect></FormField>}
        <FormField>Period<FormSelect value={duration} onValueChange={setDuration}>{options({ recent: 'Last 30 days', quarter: 'This quarter', previous: 'Last quarter', six: 'Last six months', year: 'This year' })}</FormSelect></FormField>
        <FormField>Category<FormSelect value={category} onValueChange={setCategory}>{options({ all: 'All categories', query: 'Query', request: 'Request', complaint: 'Complaint' })}</FormSelect></FormField>
        <FormField>Team<FormSelect value={team} onValueChange={setTeam}><option value="all">All teams</option>{data.departments.map(department => <option key={department.id} value={department.id}>{department.name}</option>)}</FormSelect></FormField>
        <FormField>Priority<FormSelect value={priority} onValueChange={setPriority}>{options({ all: 'All priorities', urgent: 'P1', high: 'P2', medium: 'P3', low: 'P4' })}</FormSelect></FormField>
        <FormField>Show as<FormSelect value={view} onValueChange={setView}>{options({ chart: 'Chart', table: 'Table' })}</FormSelect></FormField>
      </div>
      {tickets.length >= 500 && <p>The report uses up to 500 tickets available in the workspace queue.</p>}
      {!rows.some(row => row.value !== null) ? <p>No results for this measure and period.</p>
        : view === 'chart' ? <ResponsiveContainer width="100%" height={group === 'time' ? 280 : Math.max(280, rows.length * 25)}>{chart}</ResponsiveContainer>
          : <table className="product-queue-table"><thead><tr><th scope="col">{groups[group]}</th><th scope="col">{measures[measure]}</th></tr></thead>
            <tbody>{rows.map(row => <tr key={row.name}><th scope="row">{row.name}</th><td>{row.value ?? '—'}</td></tr>)}</tbody></table>}
      <FormField>Report name<Input value={name} onChange={event => setName(event.target.value)} maxLength={80} /></FormField>
      <div className="comment-form-actions">
      <Button variant="outline" disabled={!name.trim()} onClick={saveReport}><Save data-icon="inline-start" />Save report</Button>
      <Button variant="outline" disabled={!rows.length} onClick={() => downloadCsv([[groups[group], measures[measure]],
        ...rows.map(row => [/^\s*[=+@-]|^[\t\r\n]/.test(row.name) ? "'" + row.name : row.name, String(row.value ?? '')])], 'helpdesk-report.csv')}><Download data-icon="inline-start" />Export CSV</Button>
      </div>
      {saveError && <p role="alert" className="field-error">{saveError}</p>}
    </div>
  </Modal>;
}
