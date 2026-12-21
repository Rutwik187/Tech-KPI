"use client";

import { useState, type FormEvent } from 'react';
import { Download } from 'lucide-react';
import { FormDate, FormField, FormSelect, Modal } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { FieldGroup } from '@/components/ui/field';
import { ticketCategories, ticketTargets } from '@/lib/helpdesk';
import { dateKey, getWorkCalendar } from '@/lib/kpi';
import { workingHoursBetween } from '@/lib/kpi/calendar';
import type { DashboardData, TechRequest } from '@/lib/types';
import { categoryLabel, downloadCsv, findDepartment, OPEN_STAGES, requestStage, requestWork, stageLabels } from './lib';
import { FormFooter } from './forms';

const priorityLabels = { low: 'P4', medium: 'P3', high: 'P2', urgent: 'P1' };

function saveExcel(rows: string[][], name: string) {
  const xml = (value: string) => Array.from(value, character => {
    const code = character.codePointAt(0)!;
    return code < 32 && ![9, 10, 13].includes(code) ? '' : character;
  }).join('').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const table = rows.map(row => `<Row>${row.map(cell => `<Cell><Data ss:Type="String">${xml(cell)}</Data></Cell>`).join('')}</Row>`).join('');
  const source = `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Tickets"><Table>${table}</Table></Worksheet></Workbook>`;
  const url = URL.createObjectURL(new Blob([source], { type: 'application/vnd.ms-excel' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name}.xml`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TicketDownload({ data, tickets }: { data: DashboardData; tickets: TechRequest[] }) {
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState('month');
  const [error, setError] = useState('');
  const timezone = data.settings.timezone;
  const tech = data.currentUser.role !== 'project_manager';
  const calendar = getWorkCalendar(data);
  const owners = [...new Map(tickets.flatMap(ticket => {
    const work = requestWork(data, ticket);
    return work ? [[work.assigneeId, work.assigneeName] as const] : [];
  }))].sort((a, b) => a[1].localeCompare(b[1]));

  function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const today = dateKey(new Date(), timezone);
    const quarterMonth = String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0');
    const start = period === 'month' ? `${today.slice(0, 7)}-01`
      : period === 'quarter' ? `${today.slice(0, 4)}-${quarterMonth}-01`
      : period === 'recent' ? dateKey(new Date(Date.now() - 29 * 86_400_000), timezone) : String(values.get('start'));
    const end = period === 'custom' ? String(values.get('end')) : today;
    if (end < start) { setError('The end date must be on or after the start date.'); return; }
    const status = values.get('status');
    const category = values.get('category');
    const owner = values.get('owner');
    const rows = tickets.flatMap(ticket => {
      const raised = dateKey(ticket.createdAt, timezone);
      const stage = requestStage(data, ticket);
      const work = requestWork(data, ticket);
      const isOpen = OPEN_STAGES.includes(stage);
      if (raised < start || raised > end || (status !== 'both' && isOpen !== (status === 'open'))
        || (category !== 'all' && category !== (ticket.intake?.category ?? 'request'))
        || (owner && owner !== 'all' && owner !== work?.assigneeId)) return [];
      const resolved = ticket.resolvedAt ?? work?.doneAt ?? ticket.history.findLast(entry => entry.action === 'tech_request.completed')?.createdAt;
      const hours = resolved ? workingHoursBetween(new Date(ticket.createdAt), new Date(resolved), calendar) : null;
      const target = ticketTargets(ticket, data.settings).resolution;
      return [[
        ticket.key, ticket.title, ticket.intake ? ticketCategories[ticket.intake.category].label : 'Request',
        ticket.intake?.label ?? categoryLabel(ticket.category), ticket.tool, findDepartment(data, ticket.departmentId)?.name ?? '',
        ticket.requesterName, priorityLabels[ticket.priority], ticket.invalid ? 'Invalid' : stageLabels[stage],
        work?.assigneeName ?? ticket.queueOwnerName ?? '', ticket.createdAt, resolved ?? '', hours?.toFixed(2) ?? '',
        hours !== null && target !== undefined ? hours <= target ? 'On time' : 'Late' : '',
        String(ticket.history.filter(entry => entry.action === 'tech_request.reopened').length),
      ]];
    });
    if (!rows.length) { setError('No tickets match these filters.'); return; }
    const headings = ['ID', 'Title', 'Category', 'Type', 'Tool', 'Team', 'Raised by', 'Priority', 'Status', 'Assignee', 'Raised at', 'Resolved at', 'Working hours', 'Target', 'Reopens'];
    const name = tech ? 'tech-tickets' : 'product-tickets';
    if (values.get('format') === 'excel') saveExcel([headings, ...rows], name);
    else downloadCsv([headings, ...rows].map(row => row.map(value => /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value)), `${name}.csv`);
    setOpen(false);
  }
  return <>
    <Button variant="outline" onClick={() => { setOpen(true); setError(''); }} disabled={!tickets.length}><Download data-icon="inline-start" />Download tickets</Button>
    {open && <Modal title="Download tickets" onClose={() => setOpen(false)}>
      <form onSubmit={download} onChange={() => setError('')}>
        <FieldGroup className="modal-form-body">
          <FormField>Status<FormSelect name="status" defaultValue="both"><option value="both">Open and closed</option><option value="open">Open</option><option value="closed">Closed</option></FormSelect></FormField>
          <FormField>Raised in<FormSelect value={period} onValueChange={setPeriod}><option value="month">This month</option><option value="recent">Last 30 days</option><option value="quarter">This quarter</option><option value="custom">Custom dates</option></FormSelect></FormField>
          {period === 'custom' && <><FormField>Start date<FormDate name="start" required /></FormField><FormField>End date<FormDate name="end" required /></FormField></>}
          <FormField>Category<FormSelect name="category" defaultValue="all"><option value="all">All categories</option>
            {Object.entries(ticketCategories).map(([key, category]) => <option key={key} value={key}>{category.label}</option>)}
          </FormSelect></FormField>
          {tech && <FormField>Assignee<FormSelect name="owner" defaultValue="all"><option value="all">Whole Tech team</option>
            {owners.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </FormSelect></FormField>}
          <FormField>Format<FormSelect name="format" defaultValue="csv"><option value="csv">CSV</option><option value="excel">Excel XML</option></FormSelect></FormField>
          {tickets.length >= 500 && <p>Downloads include up to 500 tickets available in this queue.</p>}
          {error && <p role="alert" className="field-error">{error}</p>}
        </FieldGroup>
        <FormFooter busy={false} onClose={() => setOpen(false)} label="Download" />
      </form>
    </Modal>}
  </>;
}
