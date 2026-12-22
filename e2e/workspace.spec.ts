import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createDemoData } from '../src/lib/demo';
import { dateKey, dueDateAfterHours, getWeekStart, getWorkCalendar, shiftDate } from '../src/lib/kpi';
import { daysBetween } from '../src/lib/timeline';
import { ADHOC_PROJECT } from '../src/lib/project-defaults';
import type { DashboardData } from '../src/lib/types';
import { createSession, type SessionFixture } from './session';

// Session fixture cookies must never enter trace artifacts. This suite does not exercise Microsoft OAuth.
/** The overview greets the signed-in person by the time of day. */
const OVERVIEW = /^Good (morning|afternoon|evening), /;
test.use({ timezoneId: 'Asia/Kolkata', trace: 'off', screenshot: 'off', video: 'off' });

async function openDemo(page: Page, section = 'dashboard') {
  await page.goto(`/demo/${section}`);
  await expect(page.locator('.demo-banner')).toBeVisible();
  await expect(page.getByText('Demo workspace', { exact: true })).toBeAttached();
}

async function chooseOption(page: Page, trigger: Locator, label: string) {
  await trigger.click();
  await page.getByRole('option', { name: label, exact: true }).click();
  await expect(trigger).toHaveText(label);
}

/** Clicks a calendar day (`YYYY-MM-DD`) in the open shadcn calendar, moving month by month. */
async function clickDay(page: Page, iso: string) {
  const calendar = page.locator('[data-slot="popover-content"][data-state="open"] [data-slot="calendar"]');
  for (let step = 0; step < 24; step++) {
    const cell = calendar.locator(`td[data-day="${iso}"]:not([data-outside])`);
    if (await cell.count()) { await cell.getByRole('button').click(); return; }
    const shown = await calendar.locator('td[data-day]:not([data-outside])').first().getAttribute('data-day');
    await calendar.getByRole('button', { name: (shown ?? '') < iso ? /next month/i : /previous month/i }).click();
  }
}

/** Picks a calendar day (`YYYY-MM-DD`) in a shadcn date picker. */
/** Closes the open details panel with its close button, and waits until it is gone. */
async function closeDrawer(page: Page) {
  await page.locator('.drawer').getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.locator('.drawer')).toHaveCount(0);
}

async function pickDate(page: Page, trigger: Locator, iso: string) {
  await trigger.click();
  await clickDay(page, iso);
  await expect(trigger).toHaveAttribute('data-value', iso);
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
}

/** Clicks a day (`YYYY-MM-DD`) in the leave form's calendar, which stays open. With Shift, it adds every working day since the last click. */
async function pickLeaveDay(dialog: Locator, iso: string, shift = false) {
  await (await leaveDay(dialog, iso)).click(shift ? { modifiers: ['Shift'] } : undefined);
}
/** Shows the month that holds a day (`YYYY-MM-DD`) in the leave form's calendar, and returns that day's button. */
async function leaveDay(dialog: Locator, iso: string) {
  const calendar = dialog.locator('.form-days [data-slot="calendar"]');
  for (let step = 0; step < 24; step++) {
    const cell = calendar.locator(`td[data-day="${iso}"]:not([data-outside])`);
    if (await cell.count()) return cell.getByRole('button');
    const shown = await calendar.locator('td[data-day]:not([data-outside])').first().getAttribute('data-day');
    await calendar.getByRole('button', { name: (shown ?? '') < iso ? /next month/i : /previous month/i }).click();
  }
  throw new Error(`Day ${iso} was not found in the leave calendar.`);
}

/** Picks the first and last day in a shadcn date range picker. The same day twice picks one day. */
async function pickDateRange(page: Page, trigger: Locator, start: string, end: string) {
  await trigger.click();
  await clickDay(page, start);
  await clickDay(page, end);
  await expect(trigger).toHaveAttribute('data-start', start);
  await expect(trigger).toHaveAttribute('data-end', end);
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
}

/** Removes a demo ticket's date, like a ticket made before every ticket had one. */
async function clearDemoDate(page: Page, title: string) {
  await page.evaluate((title) => {
    const data = JSON.parse(localStorage.getItem('urban-gabru-kpi-demo-v11')!) as DashboardData;
    data.items = data.items.map(item => item.title === title ? { ...item, dueDate: null, originalDueDate: null } : item);
    localStorage.setItem('urban-gabru-kpi-demo-v11', JSON.stringify(data));
  }, title);
  await page.reload();
}

async function readDemoData(page: Page): Promise<DashboardData> {
  return page.evaluate(() => {
    const saved = localStorage.getItem('urban-gabru-kpi-demo-v11');
    if (!saved) throw new Error('Demo changes did not persist.');
    return JSON.parse(saved) as DashboardData;
  });
}

async function saveLiveForm(page: Page, dialog: Locator, label: string | RegExp) {
  const started = Date.now();
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/data') && response.request().method() === 'POST', { timeout: 45_000 }),
    dialog.getByRole('button', typeof label === 'string' ? { name: label, exact: true } : { name: label }).click(),
  ]);
  console.log(`[live verification] ${label}: API ${response.status()} in ${Date.now() - started} ms`);
  if (!response.ok()) {
    const body = await response.json() as { error?: string };
    console.log(`[live verification] Public API error: ${typeof body.error === 'string' ? body.error : 'No error message'}`);
  }
  expect(response.status()).toBe(200);
  await expect(dialog).toBeHidden({ timeout: 10_000 });
}

type OfflineFixture = SessionFixture;

/** Local verification only. It proves session authorization, not Microsoft OAuth login. */
async function authenticateWithFixture(page: Page): Promise<OfflineFixture> {
  const started = Date.now();
  // A unique name keeps a leftover from an interrupted run from matching the same owner option.
  const fixture = await createSession('admin', `Browser verification administrator ${randomUUID().slice(0, 6)}`);
  console.log(`[fixture verification] Offline session created in ${Date.now() - started} ms`);
  try {
    await page.context().addCookies([fixture.cookie]);
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { level: 1, name: /^(Good (morning|afternoon|evening)|We couldn’t load your workspace\.)/ })).toBeVisible({ timeout: 30_000 });
    if (await page.getByRole('heading', { name: 'We couldn’t load your workspace.', exact: true }).isVisible()) {
      throw new Error('Offline fixture GET /dashboard rendered the workspace error boundary before team data loaded.');
    }
    await expect(page.getByRole('heading', { level: 1, name: OVERVIEW })).toBeVisible({ timeout: 30_000 });
    console.log(`[fixture verification] Authenticated dashboard ready in ${Date.now() - started} ms`);
    return fixture;
  } catch (error) {
    await fixture.dispose();
    throw error;
  }
}

test('signed-out visitors are sent to the login page for protected workspaces', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: 'Tech support for every team.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in to UG Helpdesk' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Microsoft/i })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByLabel('Work email')).toHaveCount(0);
  const demo = page.getByRole('link', { name: /Explore demo/ });
  if (process.env.TEST_PRODUCTION === '1') await expect(demo).toHaveCount(0);
  else await expect(demo).toHaveAttribute('href', '/demo/dashboard');
});

test('theme choices persist across login and demo and follow the system without hydration errors', async ({ page }) => {
  const pageErrors: string[] = [];
  const hydrationErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /hydrat|did not match|didn't match/i.test(message.text())) hydrationErrors.push(message.text());
  });
  await page.goto('/login');
  const html = page.locator('html');
  await expect(html).toHaveClass(/\blight\b/);
  await page.getByRole('button', { name: 'Change theme', exact: true }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Light', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('menuitemradio', { name: 'Dark', exact: true }).click();
  await expect(html).toHaveClass(/\bdark\b/);
  await page.reload();
  await expect(html).toHaveClass(/\bdark\b/);
  await page.goto('/demo/dashboard');
  await expect(page).toHaveURL(/\/demo\/dashboard$/);
  await expect(html).toHaveClass(/\bdark\b/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('button', { name: 'Change theme', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'System', exact: true }).click();
  await expect(html).toHaveClass(/\bdark\b/);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveClass(/\blight\b/);
  await page.getByRole('button', { name: 'Change theme', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Light', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveClass(/\blight\b/);
  expect(pageErrors).toEqual([]);
  expect(hydrationErrors).toEqual([]);
});

test('demo navigation keeps every page in the demo workspace', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openDemo(page);
  const sidebar = page.locator('[data-slot="sidebar"]');
  const destinations = [
    { label: /^Daily standup/, path: 'standup', heading: /^Daily standup/ },
    { label: /^Tickets/, path: 'tickets', heading: /^Tickets/ },
    { label: /^Bugs/, path: 'bugs', heading: /^Bugs/ },
    { label: /^Approvals/, path: 'approvals', heading: /^Approvals/ },
    { label: /^Leave/, path: 'leave', heading: /^Leave$/ },
    { label: /^Requests/, path: 'requests', heading: /^Requests/ },
    { label: /^Team$/, path: 'team', heading: /^Team/ },
    { label: /^Other teams$/, path: 'other-teams', heading: /^Other teams/ },
    { label: /^Projects$/, path: 'projects', heading: /^Projects/ },
    { label: /^People$/, path: 'people', heading: /^People/ },
    { label: /^Activity$/, path: 'activity', heading: /^Activity/ },
    { label: /^Settings$/, path: 'settings', heading: /^Settings/ },
    { label: /Rohan Desai/, path: 'account', heading: /^My account/ },
    { label: /^Overview$/, path: 'dashboard', heading: OVERVIEW },
  ];
  for (const destination of destinations) {
    const link = sidebar.getByRole('link', { name: destination.label });
    await expect(link).toHaveAttribute('href', `/demo/${destination.path}`);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/demo/${destination.path}$`));
    await expect(page.getByRole('heading', { level: 1, name: destination.heading })).toBeVisible();
    await expect(page.locator('.demo-banner')).toBeVisible();
  }
  await sidebar.getByRole('link', { name: /Urban Gabru/i }).click();
  await expect(page).toHaveURL(/\/demo\/dashboard$/);
  expect(pageErrors).toEqual([]);
});

test('ticket details render creation events that have no changed due-date payload', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openDemo(page, 'tickets');
  const title = 'Simplify the checkout address form';
  await page.getByRole('button', { name: title, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: /^Timeline/ })).toBeVisible();
  await expect(dialog.locator('.timeline')).toContainText('created this ticket');
  await expect(page.getByRole('heading', { name: 'We couldn’t load your workspace.' })).toBeHidden();
  expect(pageErrors).toEqual([]);
});

test('the ticket list shows today by default, with the work done and hours earned for the picked dates', async ({ page }) => {
  await openDemo(page, 'tickets');
  const day = dateKey(new Date(), 'Asia/Kolkata');
  const dates = page.getByRole('button', { name: 'Filter by date', exact: true });
  await expect(dates).toHaveAttribute('data-start', day);
  await expect(dates).toHaveAttribute('data-end', day);
  await expect(page.getByRole('radio', { name: 'Today', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.filter-meta')).toContainText(/\d+ done · [\d.]+ h earned on /);
  await expect(page.getByRole('columnheader', { name: 'Date', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Due date', exact: true })).toHaveCount(0);

  const title = 'Browser verification: ticket dated today';
  await page.locator('.page-actions').getByRole('button', { name: 'New ticket', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Owner', exact: true }), 'Aarav Mehta');
  await dialog.getByRole('button', { name: 'Create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('textbox', { name: 'Search tickets' }).fill(title);
  const row = page.getByRole('row').filter({ hasText: title });
  // A new ticket is dated today.
  await expect(row.locator('.due-date')).not.toHaveClass(/due-overdue/);
  expect((await readDemoData(page)).items.find(item => item.title === title)?.dueDate).toBe(day);

  // A ticket added today is not part of an earlier week.
  const weekBefore = shiftDate(getWeekStart(day, 'Asia/Kolkata'), -7, 'Asia/Kolkata');
  await pickDateRange(page, dates, weekBefore, shiftDate(weekBefore, 6, 'Asia/Kolkata'));
  await expect(page.getByRole('radio', { name: 'Today', exact: true })).toHaveAttribute('aria-checked', 'false');
  await expect(row).toHaveCount(0);
  await page.getByRole('radio', { name: 'This week', exact: true }).click();
  await expect(dates).toHaveAttribute('data-start', getWeekStart(day, 'Asia/Kolkata'));
  await expect(row).toBeVisible();
});

test('a ticket without a date gets one from its details, then gets more hours from the same place with a reason', async ({ page }) => {
  await openDemo(page, 'tickets');
  const title = 'Browser verification: date from the details';
  await page.locator('.page-actions').getByRole('button', { name: 'New ticket', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Owner', exact: true }), 'Aarav Mehta');
  await dialog.getByRole('button', { name: 'Create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await readDemoData(page)).items.find(item => item.title === title)?.dueDate).toBe(dateKey(new Date(), 'Asia/Kolkata'));
  await clearDemoDate(page, title);
  await page.getByRole('textbox', { name: 'Search tickets' }).fill(title);
  await page.getByRole('row').filter({ hasText: title }).getByRole('button', { name: title, exact: true }).click();
  // Setting the first due date is planning, so no reason is asked.
  await page.getByRole('button', { name: 'Set date', exact: true }).click();
  const setDialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Set date', exact: true }) });
  await expect(setDialog.getByRole('textbox', { name: 'Reason', exact: true })).toHaveCount(0);
  const day = dateKey(new Date(), 'Asia/Kolkata');
  const due = shiftDate(day, 7, 'Asia/Kolkata');
  await setDialog.getByRole('button', { name: /^Set date to / }).click();
  await expect(setDialog).toBeHidden();
  let saved = (await readDemoData(page)).items.find(item => item.title === title);
  expect(saved).toMatchObject({ dueDate: due, originalDueDate: due });
  // An extension asks for extra hours, with a reason. The hours join the estimate and the due date moves by them.
  await page.getByRole('button', { name: 'Extend', exact: true }).click();
  const extend = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Give this ticket more time', exact: true }) });
  await expect(extend.getByRole('spinbutton', { name: 'Extra hours needed', exact: true })).toHaveValue('2');
  await extend.getByRole('button', { name: '+4 h', exact: true }).click();
  const data = await readDemoData(page);
  const moved = dueDateAfterHours(due, 4, getWorkCalendar(data, 'demo-aarav'));
  await expect(extend.locator('.extend-preview')).toContainText('Estimate 4 h → 8 h');
  await extend.getByRole('textbox', { name: 'Reason', exact: true }).fill('Waiting for the warehouse API keys.');
  await extend.getByRole('button', { name: 'Add 4 hours', exact: true }).click();
  await expect(extend).toBeHidden();
  saved = (await readDemoData(page)).items.find(item => item.title === title);
  expect(saved).toMatchObject({ estimateHours: 8, dueDate: moved, originalDueDate: due });
  expect(daysBetween(due, moved)).toBeGreaterThan(0);
});

test('a ticket needs only a title, owner and estimate, survives reload, and appears on the board', async ({ page }) => {
  await openDemo(page, 'tickets');
  const title = 'Browser verification: inventory search';
  await page.getByRole('button', { name: 'New ticket', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(ADHOC_PROJECT.name);
  await expect(dialog.getByRole('combobox', { name: 'Phase', exact: true })).toBeDisabled();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  const owner = dialog.getByRole('combobox', { name: 'Owner', exact: true });
  await owner.focus();
  await owner.press('Enter');
  // Typing searches once the list is open. The search box keeps focus; the highlighted option is marked selected.
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.type('Aarav');
  await expect(page.getByRole('option', { name: 'Aarav Mehta', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(owner).toHaveText('Aarav Mehta');
  await dialog.getByLabel(/^Estimate/).fill('4.5');
  const description = 'Match stock levels by SKU and warehouse.';
  const contextToggle = dialog.getByRole('button', { name: /^Add details/ });
  await contextToggle.click();
  await dialog.getByRole('textbox', { name: 'Description', exact: true }).fill(description);
  await contextToggle.click();
  await expect(dialog.getByRole('textbox', { name: 'Description', exact: true })).toBeHidden();
  await dialog.getByRole('button', { name: 'Create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  const savedDescription = await page.evaluate(title => {
    const saved = localStorage.getItem('urban-gabru-kpi-demo-v11');
    if (!saved) throw new Error('Demo ticket did not persist.');
    return (JSON.parse(saved) as { items: { title: string; description: string }[] }).items.find(item => item.title === title)?.description;
  }, title);
  expect(savedDescription).toBe(description);
  const savedTask = (await readDemoData(page)).items.find(item => item.title === title);
  // Picking the owner first fills in their main project: Aarav leads Commerce.
  expect(savedTask?.projectId).toBe('demo-commerce');
  expect(savedTask?.phaseId).toBeNull();
  const search = page.getByRole('textbox', { name: 'Search tickets' });
  await search.fill(title);
  let row = page.getByRole('row').filter({ hasText: title });
  await expect(row).toContainText('4.5 h');
  await expect(row).toContainText('To do');
  // The demo user is an admin, so Complete finishes the ticket in one step.
  await row.getByRole('button', { name: /^Complete/ }).click();
  await expect(row).toContainText('Done');
  await page.reload();
  await page.getByRole('textbox', { name: 'Search tickets' }).fill(title);
  row = page.getByRole('row').filter({ hasText: title });
  await expect(row).toContainText('Done');
  await page.getByRole('radio', { name: 'Board view', exact: true }).click();
  const card = page.locator('.task-card').filter({ hasText: title });
  await expect(card).toBeVisible();
  await expect(card).toContainText('4.5 h');
  await expect(card).toContainText('Completed');
  await page.getByRole('textbox', { name: 'Search tickets' }).fill('a search with no possible matching work 98jds');
  await expect(page.getByRole('heading', { name: 'No matches' })).toBeVisible();
  await page.getByRole('button', { name: /^Clear filters/ }).click();
  await expect(page.getByRole('heading', { name: 'No matches' })).toBeHidden();
  await expect(page.locator('.kanban-column')).toHaveCount(5);
});

test('estimate presets fill a day count in focused hours', async ({ page }) => {
  await openDemo(page, 'tickets');
  const title = 'Browser verification: day estimate';
  await page.getByRole('button', { name: 'New ticket', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  const estimate = dialog.getByRole('spinbutton', { name: /^Estimate/ });
  await dialog.getByRole('button', { name: 'Half day', exact: true }).click();
  await expect(estimate).toHaveValue('3.25');
  await dialog.getByRole('button', { name: '2 days', exact: true }).click();
  await expect(estimate).toHaveValue('13');
  await dialog.getByRole('button', { name: '1 day', exact: true }).click();
  await expect(estimate).toHaveValue('6.5');
  await expect(dialog.getByRole('button', { name: '1 day', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await readDemoData(page)).items.find(item => item.title === title)?.estimateHours).toBe(6.5);
});

test('project members and custom phases can be created on mobile and edited after reload', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openDemo(page, 'projects');
  const projectName = 'Browser verification: fulfilment planning';
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Project title', exact: true }).fill(projectName);
  await dialog.getByRole('checkbox', { name: /Aarav Mehta/ }).check();
  await dialog.getByRole('checkbox', { name: /Ananya Rao/ }).check();
  for (const phase of ['Discovery', 'Delivery']) {
    await dialog.getByRole('textbox', { name: 'New phase name', exact: true }).fill(phase);
    await dialog.getByRole('button', { name: 'Add phase', exact: true }).click();
    await expect(dialog).toContainText(phase);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(376);
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(dialog).toBeHidden();
  let data = await readDemoData(page);
  const project = data.projects.find(project => project.name === projectName);
  if (!project) throw new Error('The new demo project did not persist.');
  expect(project.isAdhoc).toBe(false);
  expect(project.memberIds.sort()).toEqual(['demo-aarav', 'demo-ananya']);
  expect(data.phases.filter(phase => phase.projectId === project.id).sort((a, b) => a.position - b.position).map(phase => phase.name)).toEqual(['Discovery', 'Delivery']);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await page.getByRole('button', { name: `Edit ${projectName}`, exact: true }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox', { name: /Aarav Mehta/ })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: /Ananya Rao/ })).toBeChecked();
  await dialog.getByRole('checkbox', { name: /Aarav Mehta/ }).uncheck();
  await dialog.getByRole('checkbox', { name: /Sanya Gupta/ }).check();
  await dialog.getByRole('textbox', { name: 'Phase name: Discovery', exact: true }).fill('Planning');
  await dialog.getByRole('button', { name: 'Save phase Discovery', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'Phase name: Planning', exact: true })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'New phase name', exact: true }).fill('Quality checks');
  await dialog.getByRole('button', { name: 'Add phase', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'Phase name: Quality checks', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save project', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  data = await readDemoData(page);
  expect(data.projects.find(candidate => candidate.id === project.id)?.memberIds.sort()).toEqual(['demo-ananya', 'demo-sanya']);
  expect(data.phases.filter(phase => phase.projectId === project.id).sort((a, b) => a.position - b.position).map(phase => phase.name)).toEqual(['Planning', 'Delivery', 'Quality checks']);
  const adhoc = page.locator('.project-card').filter({ has: page.getByRole('button', { name: ADHOC_PROJECT.name, exact: true }) });
  await expect(adhoc).toBeVisible();
  await expect(adhoc.getByRole('button', { name: /^Edit / })).toHaveCount(0);
  await expect(adhoc.getByRole('button', { name: /^Archive$/ })).toHaveCount(0);
});

test('project selection scopes owners and phases and linked bugs inherit those choices', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await openDemo(page, 'tickets');
  const taskTitle = 'Browser verification: project-scoped payment task';
  await page.getByRole('button', { name: 'New ticket', exact: true }).click();
  let dialog = page.getByRole('dialog');
  const owner = dialog.getByRole('combobox', { name: 'Owner', exact: true });
  const phase = dialog.getByRole('combobox', { name: 'Phase', exact: true });
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(ADHOC_PROJECT.name);
  await expect(phase).toBeDisabled();
  await chooseOption(page, owner, 'Ananya Rao');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Project', exact: true }), 'Commerce');
  await expect(owner).not.toHaveText('Ananya Rao');
  await expect(phase).toBeEnabled();
  await expect(phase).toHaveText(/Ad\s?hoc/i);
  await owner.click();
  await expect(page.getByRole('option', { name: 'Ananya Rao', exact: true })).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'Aarav Mehta', exact: true })).toBeVisible();
  await page.getByRole('option', { name: 'Arjun Patil', exact: true }).click();
  await phase.click();
  await expect(page.getByRole('option', { name: 'Warehouse dispatch', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Payments reliability', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(taskTitle);
  await dialog.getByLabel(/^Estimate/).fill('2');
  await dialog.getByRole('button', { name: 'Create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  let data = await readDemoData(page);
  const task = data.items.find(item => item.title === taskTitle);
  if (!task) throw new Error('The project-scoped demo task did not persist.');
  expect(task.projectId).toBe('demo-commerce');
  expect(task.assigneeId).toBe('demo-arjun');
  expect(data.phases.find(phase => phase.id === task.phaseId)?.name).toBe('Payments reliability');
  await page.getByRole('button', { name: taskTitle, exact: true }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.locator('.phase-tag')).toHaveText('Payments reliability');
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.goto('/demo/bugs');
  await page.getByRole('button', { name: 'Log bug', exact: true }).click();
  dialog = page.getByRole('dialog');
  const bugTitle = 'Browser verification: linked project-phase bug';
  await dialog.getByLabel('What went wrong?').fill(bugTitle);
  await chooseOption(page, dialog.getByRole('combobox', { name: /^Linked ticket/ }), `${task.key} · ${taskTitle}`);
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText('Commerce');
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('combobox', { name: 'Phase', exact: true })).toHaveText('Payments reliability');
  await expect(dialog.getByRole('combobox', { name: 'Phase', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('combobox', { name: 'Owner', exact: true })).toHaveText('Arjun Patil');
  await dialog.getByRole('button', { name: 'Log bug', exact: true }).click();
  await expect(dialog).toBeHidden();
  data = await readDemoData(page);
  const bug = data.items.find(item => item.title === bugTitle);
  expect(bug).toMatchObject({ projectId: task.projectId, phaseId: task.phaseId, assigneeId: task.assigneeId, taskId: task.id });
  expect(pageErrors).toEqual([]);
});

test('a quick-added ticket is dated today unless another date is picked', async ({ page }) => {
  await openDemo(page, 'standup');
  const date = page.locator('.standup-quick-form').getByRole('button', { name: 'Date', exact: true });
  const day = dateKey(new Date(), 'Asia/Kolkata');
  await expect(date).toHaveAttribute('data-value', day);
  await date.click();
  await expect(page.getByRole('button', { name: 'Clear date', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const tomorrow = shiftDate(day, 1, 'Asia/Kolkata');
  await pickDate(page, date, tomorrow);
});

test('comboboxes search short lists, recover from no matches, and support keyboard selection', async ({ page }) => {
  await openDemo(page, 'tickets');
  const sort = page.getByRole('combobox', { name: 'Sort tickets' });
  await sort.click();
  let search = page.getByRole('combobox', { name: 'Search options', exact: true });
  await expect(search).toBeFocused();
  await search.fill('no matching choice 932');
  await expect(page.getByText('No matches.', { exact: true })).toBeVisible();
  await search.fill('Priority');
  await expect(page.getByRole('option')).toHaveCount(1);
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(sort).toHaveText('Priority');
  await expect(sort).toBeFocused();
  await page.getByRole('link', { name: 'Bugs', exact: true }).click();
  await page.getByRole('button', { name: 'Log bug', exact: true }).click();
  const linked = page.getByRole('dialog').getByRole('combobox', { name: /^Linked ticket/ });
  await linked.click();
  search = page.getByRole('combobox', { name: 'Search options', exact: true });
  await search.fill('UG-005');
  await page.getByRole('option', { name: /UG-005/ }).click();
  await expect(linked).toContainText('UG-005');
});

test('standup quick entry supports Enter and retains the developer for the next ticket', async ({ page }) => {
  await openDemo(page, 'standup');
  const form = page.locator('.standup-quick-form');
  const developer = form.getByRole('combobox', { name: 'Owner', exact: true });
  await chooseOption(page, developer, 'Ananya Rao');
  await chooseOption(page, form.getByRole('combobox', { name: 'Project', exact: true }), 'Inventory management');
  await form.getByRole('spinbutton', { name: 'Hours', exact: true }).fill('2');
  const title = form.getByRole('textbox', { name: 'Ticket title' });
  await title.fill('Browser verification: stock count');
  await title.press('Enter');
  await expect(page.getByRole('button', { name: 'Browser verification: stock count', exact: true })).toBeVisible();
  await expect(title).toHaveValue('');
  await expect(title).toBeFocused();
  await expect(developer).toHaveText('Ananya Rao');
});

test('logging a linked bug fills its owner and project, then supports fix and verification', async ({ page }) => {
  await openDemo(page, 'bugs');
  const overdueRow = page.getByRole('row').filter({ hasText: 'Dispatch export drops one warehouse column' });
  await expect(overdueRow).toContainText('working h late');
  const title = 'Browser verification: SKU import duplicate';
  await page.getByRole('button', { name: 'Log bug', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('What went wrong?').fill(title);
  await chooseOption(page, dialog.getByRole('combobox', { name: /^Linked ticket/ }), 'UG-005 · Reconcile stock counts with the dispatch export');
  await expect(dialog.getByRole('combobox', { name: 'Owner', exact: true })).toHaveText('Ananya Rao');
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText('Inventory management');
  await expect(dialog.getByRole('combobox', { name: 'Phase', exact: true })).toHaveText('Warehouse dispatch');
  await dialog.getByRole('radio', { name: 'Critical', exact: true }).click();
  await dialog.getByRole('button', { name: 'Log bug', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('textbox', { name: 'Search bugs' }).fill(title);
  const row = page.getByRole('row').filter({ hasText: title });
  await expect(row).toContainText('Ananya');
  await expect(row).toContainText('Critical');
  await row.getByRole('button', { name: /^Mark fixed/ }).click();
  await expect(row).toContainText('Fixed');
  await row.getByRole('button', { name: /^Verify/ }).click();
  await expect(row).toContainText('Verified');
  const standaloneTitle = 'Browser verification: an issue without a source task';
  await page.getByRole('button', { name: 'Log bug', exact: true }).click();
  await dialog.getByLabel('What went wrong?').fill(standaloneTitle);
  const linkedTask = dialog.getByRole('combobox', { name: /^Linked ticket/ });
  await chooseOption(page, linkedTask, 'UG-005 · Reconcile stock counts with the dispatch export');
  await chooseOption(page, linkedTask, 'No linked ticket');
  await dialog.getByRole('button', { name: 'Log bug', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('textbox', { name: 'Search bugs' }).fill(standaloneTitle);
  await expect(page.getByRole('row').filter({ hasText: standaloneTitle })).toBeVisible();
  const storedTaskId = await page.evaluate(title => {
    const saved = localStorage.getItem('urban-gabru-kpi-demo-v11');
    if (!saved) throw new Error('Demo bug did not persist.');
    return (JSON.parse(saved) as { items: { title: string; taskId: string | null }[] }).items.find(item => item.title === title)?.taskId;
  }, standaloneTitle);
  expect(storedTaskId).toBeNull();
});

test('working-day buttons save ISO weekdays including Sunday as seven in the demo', async ({ page }) => {
  await openDemo(page, 'settings');
  for (const name of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveAttribute('data-state', 'on');
  }
  const sunday = page.getByRole('button', { name: 'Sun', exact: true });
  await expect(sunday).toHaveAttribute('data-state', 'off');
  await sunday.click();
  await page.getByRole('button', { name: /^Save settings/ }).click();
  const workingDays = await page.evaluate(() => {
    const saved = localStorage.getItem('urban-gabru-kpi-demo-v11');
    if (!saved) throw new Error('Demo settings did not persist.');
    return (JSON.parse(saved) as { settings: { workingDays: number[] } }).settings.workingDays;
  });
  expect(workingDays.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 7]);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sun', exact: true })).toHaveAttribute('data-state', 'on');
});

test('mobile navigation and dialogs work at 375 pixels with keyboard focus', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openDemo(page);
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  const navigation = page.getByRole('dialog', { name: 'Sidebar', exact: true });
  await expect(navigation).toBeVisible();
  await navigation.getByRole('link', { name: /^Tickets/ }).click();
  await expect(page).toHaveURL(/\/demo\/tickets$/);
  await expect(navigation).toBeHidden();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(376);
  const trigger = page.getByRole('button', { name: 'New ticket', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Title', exact: true })).toBeFocused();
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(ADHOC_PROJECT.name);
  await expect(dialog.getByRole('combobox', { name: 'Phase', exact: true })).toBeDisabled();
  for (let i = 0; i < 18; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((root) => root.contains(document.activeElement))).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath('mobile-ticket-entry.png'), fullPage: true });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('a developer requests a ticket, asks for more hours, and completes it after the tech lead approves both', async ({ page }) => {
  await openDemo(page, 'tickets');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  await chooseOption(page, viewAs, 'Aarav Mehta · Developer');
  await expect(page.getByRole('heading', { level: 1, name: /^My tickets/ })).toBeVisible();
  await expect(page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Team$/ })).toHaveCount(0);
  await page.locator('.page-actions').getByRole('button', { name: 'Request ticket', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Request a ticket', exact: true })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Bug', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('combobox', { name: 'Owner', exact: true })).toHaveCount(0);
  await dialog.getByRole('combobox', { name: 'Project', exact: true }).click();
  await expect(page.getByRole('option', { name: 'Inventory management', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Commerce', exact: true }).click();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Phase', exact: true }), 'Payments reliability');
  await expect(dialog).toContainText('Payment callbacks, retries, and refunds.');
  const title = 'Browser verification: webhook signature check';
  const day = dateKey(new Date(), 'Asia/Kolkata');
  const due = shiftDate(day, 7, 'Asia/Kolkata');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  await dialog.getByLabel(/^Estimate/).fill('6');
  await pickDate(page, dialog.getByRole('button', { name: /^Date/ }), due);
  await dialog.getByRole('textbox', { name: /^Description/ }).fill('Verify webhook signatures before processing.');
  await dialog.getByRole('textbox', { name: /^Note for your tech lead/ }).fill('The payment provider now signs every callback.');
  await dialog.getByRole('button', { name: 'Send for approval', exact: true }).click();
  await expect(dialog).toBeHidden();
  let data = await readDemoData(page);
  const request = data.requests.find(row => row.title === title);
  if (!request) throw new Error('The ticket request did not persist.');
  expect(request).toMatchObject({ requesterId: 'demo-aarav', projectId: 'demo-commerce', estimateHours: 6, dueDate: due, status: 'pending', note: 'The payment provider now signs every callback.' });
  // A request is not a ticket until it is approved.
  expect(data.items.some(item => item.title === title)).toBe(false);
  await page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Approvals/ }).click();
  const mine = page.locator('.request-card').filter({ hasText: title });
  await expect(mine).toContainText('Waiting for approval');

  // The admin lowers the estimate while approving.
  await chooseOption(page, viewAs, 'Rohan Desai · Admin');
  const card = page.locator('.request-card').filter({ hasText: title });
  await expect(card).toContainText('Aarav Mehta');
  await expect(card).toContainText('The payment provider now signs every callback.');
  // Approve on the card approves at once. Edit opens the form first.
  await card.getByRole('button', { name: /^Edit before approving/ }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Edit and approve ticket request', exact: true })).toBeVisible();
  await dialog.getByLabel(/^Estimate/).fill('5');
  await dialog.getByRole('textbox', { name: /^Note for Aarav/ }).fill('Five hours is enough.');
  await dialog.getByRole('button', { name: 'Approve and create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  data = await readDemoData(page);
  const ticket = data.items.find(item => item.title === title);
  if (!ticket) throw new Error('The approved request did not create a ticket.');
  expect(ticket).toMatchObject({ assigneeId: 'demo-aarav', projectId: 'demo-commerce', estimateHours: 5, status: 'todo', dueDate: due });
  expect(data.requests.find(row => row.id === request.id)).toMatchObject({ status: 'approved', itemId: ticket.id, reviewNote: 'Five hours is enough.' });

  // Back as the developer: the request shows as approved. More hours on the ticket is a request too.
  await chooseOption(page, viewAs, 'Aarav Mehta · Developer');
  await expect(mine).toContainText('Approved');
  await mine.getByRole('button', { name: /^Open ticket/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Ask to extend/ }).click();
  const extend = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Ask for more time', exact: true }) });
  await extend.getByRole('spinbutton', { name: 'Extra hours needed', exact: true }).fill('3');
  await expect(extend.locator('.extend-preview')).toContainText('Estimate 5 h → 8 h');
  await extend.getByRole('radio', { name: 'Took longer', exact: true }).click();
  await extend.getByRole('textbox', { name: 'Reason', exact: true }).fill('Signature keys need a second review.');
  await extend.getByRole('button', { name: 'Ask for 3 hours more', exact: true }).click();
  await expect(extend).toBeHidden();
  // Nothing on the ticket changes until the admin approves.
  data = await readDemoData(page);
  expect(data.items.find(item => item.id === ticket.id)).toMatchObject({ estimateHours: 5, dueDate: due });
  const asked = data.dueDateRequests.find(row => row.itemId === ticket.id);
  expect(asked).toMatchObject({ requesterId: 'demo-aarav', fromDate: due, fromEstimate: 5, hours: 3, status: 'pending', reasonCategory: 'underestimated' });
  let drawer = page.getByRole('dialog');
  await expect(drawer.locator('.extension-waiting')).toHaveText('Asked for 3 more hours · waits for approval');
  await expect(drawer.getByRole('button', { name: /^Ask to extend/ })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).click();

  // The admin approves 2 of the 3 hours.
  await chooseOption(page, viewAs, 'Rohan Desai · Admin');
  await page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Approvals/ }).click();
  const ask = page.locator('.request-card').filter({ hasText: ticket.key });
  await expect(ask).toContainText('+3 h');
  await expect(ask).toContainText('5 h → 8 h');
  await ask.getByRole('button', { name: 'Edit the hours before approving', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('spinbutton', { name: 'Hours to approve', exact: true }).fill('2');
  await expect(dialog).toContainText('Estimate 5 h → 7 h');
  await dialog.getByRole('textbox', { name: /^Note for Aarav/ }).fill('Two hours covers the review.');
  await dialog.getByRole('button', { name: 'Approve +2 h', exact: true }).click();
  await expect(dialog).toBeHidden();
  data = await readDemoData(page);
  const moved = dueDateAfterHours(due, 2, getWorkCalendar(data, 'demo-aarav'));
  expect(data.items.find(item => item.id === ticket.id)).toMatchObject({ estimateHours: 7, dueDate: moved, originalDueDate: due });
  expect(data.dueDateRequests.find(row => row.id === asked!.id)).toMatchObject({ status: 'approved', approvedHours: 2, reviewNote: 'Two hours covers the review.' });
  expect(data.activities.find(activity => activity.entityId === ticket.id && activity.action === 'task.due_changed'))
    .toMatchObject({ actorId: 'demo-lead', reason: 'Signature keys need a second review.', payload: { from: due, to: moved, addedHours: 2, requestedHours: 3, estimateFrom: 5, estimateTo: 7, requestedBy: 'demo-aarav' } });

  // Back as the developer: the history shows the hours, who asked, and why.
  await chooseOption(page, viewAs, 'Aarav Mehta · Developer');
  await page.locator('.request-card').filter({ hasText: ticket.key }).getByRole('button', { name: new RegExp(ticket.key) }).click();
  drawer = page.getByRole('dialog');
  await expect(drawer.locator('.extension-history')).toContainText('+2 h');
  await expect(drawer.locator('.extension-history')).toContainText('Estimate 5 h → 7 h · asked for 3 h');
  await expect(drawer.locator('.extension-history')).toContainText('Signature keys need a second review.');
  await expect(drawer.locator('.extension-history')).toContainText('Took longer');
  await expect(drawer.locator('.extension-history')).toContainText('You asked');
  // Developers complete their own tickets. The ticket then waits for the admin's review.
  await drawer.getByRole('button', { name: /^Complete/ }).click();
  await expect.poll(async () => (await readDemoData(page)).items.find(item => item.id === ticket.id)?.status).toBe('in_review');
});

test('the tech lead declines a ticket request with a reason the developer can read', async ({ page }) => {
  await openDemo(page, 'approvals');
  const card = page.locator('.request-card').filter({ hasText: 'Low-stock email digest for warehouse leads' });
  await card.getByRole('button', { name: 'Decline', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Decline request', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Why are you declining it/ }).fill('Use the existing stock alert instead.');
  await dialog.getByRole('button', { name: 'Decline request', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await readDemoData(page)).requests.find(row => row.id === 'demo-request-2')).toMatchObject({ status: 'declined', reviewNote: 'Use the existing stock alert instead.' });
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as', exact: true }), 'Ananya Rao · Developer');
  const mine = page.locator('.request-card').filter({ hasText: 'Low-stock email digest for warehouse leads' });
  await expect(mine).toContainText('Declined');
  await expect(mine).toContainText('Use the existing stock alert instead.');
});

test('an approved request’s ticket is completed from its request card', async ({ page }) => {
  await openDemo(page, 'approvals');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  const title = 'Add UPI autopay to checkout';
  // Approve on the card approves the request as asked, without a form.
  const asked = createDemoData().requests.find(row => row.id === 'demo-request-1')!;
  await page.locator('.request-card').filter({ hasText: title }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(async () => (await readDemoData(page)).requests.find(row => row.id === 'demo-request-1')?.status).toBe('approved');
  const itemId = (await readDemoData(page)).requests.find(row => row.id === 'demo-request-1')?.itemId;
  expect((await readDemoData(page)).items.find(item => item.id === itemId)).toMatchObject({ title, assigneeId: asked.requesterId, estimateHours: asked.estimateHours, priority: asked.priority, projectId: asked.projectId });

  // The developer completes it from their request, so it waits for review.
  await chooseOption(page, viewAs, 'Aarav Mehta · Developer');
  const mine = page.locator('.request-card').filter({ hasText: title });
  await mine.getByRole('button', { name: 'Complete', exact: true }).click();
  await expect(mine).toContainText('Waiting for review');
  expect((await readDemoData(page)).items.find(item => item.id === itemId)).toMatchObject({ status: 'in_review' });

  // The admin approves it from the reviewed card.
  await chooseOption(page, viewAs, 'Rohan Desai · Admin');
  const reviewed = page.locator('.request-list-compact .request-card').filter({ hasText: title });
  await reviewed.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(reviewed).toContainText('Completed');
  await expect(reviewed.getByRole('button', { name: /^Open ticket/ })).toBeVisible();
  expect((await readDemoData(page)).items.find(item => item.id === itemId)).toMatchObject({ status: 'done' });
});

test('the tech lead extends a project timeline with a reason and the history shows why', async ({ page }) => {
  await openDemo(page, 'projects');
  const sample = createDemoData().projects.find(project => project.id === 'demo-inventory')!;
  const later = shiftDate(sample.targetDate!, 14, 'Asia/Kolkata');
  const card = page.locator('.project-card').filter({ has: page.getByRole('button', { name: 'Inventory management', exact: true }) });
  await expect(card.locator('.extension-badge')).toHaveCount(0);
  await card.getByRole('button', { name: 'Extend', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Extend project timeline', exact: true }) });
  await dialog.getByRole('button', { name: '+2 weeks', exact: true }).click();
  await expect(dialog.getByRole('button', { name: /^New target date/ })).toHaveAttribute('data-value', later);
  await expect(dialog).toContainText('Moves the date by 14 days');
  // The reason is required, so the dialog stays open without one.
  await dialog.getByRole('button', { name: /^Extend to / }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: 'Scope grew', exact: true }).click();
  const reason = 'The warehouse team added barcode labels to the scope.';
  await dialog.getByRole('textbox', { name: 'Reason', exact: true }).fill(reason);
  await dialog.getByRole('button', { name: /^Extend to / }).click();
  await expect(dialog).toBeHidden();
  const data = await readDemoData(page);
  expect(data.projects.find(project => project.id === sample.id)).toMatchObject({ targetDate: later, originalTargetDate: sample.originalTargetDate });
  expect(data.activities.find(activity => activity.entityId === sample.id && activity.action === 'project.target_changed'))
    .toMatchObject({ reason, payload: { from: sample.targetDate, to: later, reasonCategory: 'scope_change' } });
  await expect(card.locator('.extension-badge')).toHaveText('+14 days');
  await card.getByRole('button', { name: 'Inventory management', exact: true }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('heading', { name: /^Timeline changes/ })).toBeVisible();
  await expect(drawer.locator('.extension-history li')).toHaveCount(1);
  await expect(drawer.locator('.extension-history')).toContainText(reason);
  await expect(drawer.locator('.extension-history')).toContainText('Scope grew');
  await expect(drawer.locator('.burnup-chart .recharts-surface').first()).toBeVisible();
  await page.reload();
  await expect(card.locator('.extension-badge')).toHaveText('+14 days');
});

test('hours are added, never rewritten, on a ticket without a due date', async ({ page }) => {
  await openDemo(page, 'tickets');
  const title = 'Browser verification: add hours without a due date';
  await page.locator('.page-actions').getByRole('button', { name: 'New ticket', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Owner', exact: true }), 'Aarav Mehta');
  await dialog.getByRole('button', { name: 'Create ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  await clearDemoDate(page, title);
  await page.getByRole('textbox', { name: 'Search tickets' }).fill(title);
  await page.getByRole('button', { name: title, exact: true }).click();
  let drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('button', { name: /^Revise/ })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Add hours', exact: true }).click();
  dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Give this ticket more time', exact: true }) });
  await expect(dialog).toContainText('No date');
  await dialog.getByRole('button', { name: '+2 h', exact: true }).click();
  await expect(dialog.locator('.extend-preview')).toContainText('Estimate 4 h → 6 h');
  await dialog.getByRole('radio', { name: 'Scope grew', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Reason', exact: true }).fill('The client added an export button.');
  await dialog.getByRole('button', { name: 'Add 2 hours', exact: true }).click();
  await expect(dialog).toBeHidden();
  let data = await readDemoData(page);
  const ticket = data.items.find(item => item.title === title)!;
  expect(ticket).toMatchObject({ estimateHours: 6, dueDate: null });
  expect(data.activities.find(activity => activity.entityId === ticket.id && activity.action === 'task.hours_added'))
    .toMatchObject({ reason: 'The client added an export button.', payload: { addedHours: 2, estimateFrom: 4, estimateTo: 6, reasonCategory: 'scope_change' } });
  drawer = page.getByRole('dialog');
  await expect(drawer.locator('.timeline')).toContainText('added 2 more hours, so the estimate went from 4 h to 6 h');
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).click();

  // The developer asks for hours on the same ticket. It waits for the admin.
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as', exact: true }), 'Aarav Mehta · Developer');
  await page.getByRole('textbox', { name: 'Search tickets' }).fill(title);
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Ask for hours', exact: true }).click();
  dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Ask for more time', exact: true }) });
  await dialog.getByRole('button', { name: '+1 h', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Reason', exact: true }).fill('The export needs a CSV and a PDF.');
  await dialog.getByRole('button', { name: 'Ask for 1 hour more', exact: true }).click();
  await expect(dialog).toBeHidden();
  data = await readDemoData(page);
  expect(data.items.find(item => item.id === ticket.id)?.estimateHours).toBe(6);
  expect(data.dueDateRequests.find(row => row.itemId === ticket.id)).toMatchObject({ fromDate: null, fromEstimate: 6, hours: 1, status: 'pending' });
});

test('more hours that push a ticket past its project target warn before saving', async ({ page }) => {
  await openDemo(page, 'tickets');
  const title = 'Add retry handling for failed payment callbacks';
  // Demo dates follow today, so find enough hours to cross the Commerce target. Nothing has changed yet, so use the starting data.
  const data = createDemoData();
  const item = data.items.find(row => row.title === title)!;
  const target = data.projects.find(project => project.id === item.projectId)!.targetDate!;
  const calendar = getWorkCalendar(data, item.assigneeId);
  const late = [8, 16, 24, 40, 60].find(hours => dueDateAfterHours(item.dueDate!, hours, calendar) > target);
  if (!late) throw new Error('No hours value crosses the project target.');
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Extend/ }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Give this ticket more time', exact: true }) });
  await expect(dialog).toContainText('Extended before');
  await dialog.getByRole('button', { name: '+1 h', exact: true }).click();
  await expect(dialog.locator('.extend-warning')).toHaveCount(0);
  await dialog.getByRole('spinbutton', { name: 'Extra hours needed', exact: true }).fill(String(late));
  await expect(dialog.locator('.extend-warning')).toContainText('after the Commerce target date');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
});

test('overview charts render with table twins and a project timeline row opens its project', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openDemo(page);
  await expect(page.locator('.trend-chart .recharts-surface').first()).toBeVisible();
  await expect(page.locator('.trend-panel table.sr-only tbody tr')).toHaveCount(7);
  await expect(page.locator('.trend-stats')).toContainText('Best week');
  await expect(page.locator('.highlights .highlight')).toHaveCount(3);
  const rows = page.locator('.gantt-row');
  await expect(rows).toHaveCount(4);
  await expect(page.locator('.gantt table.sr-only tbody tr')).toHaveCount(4);
  await expect(page.locator('.streak-badge').first()).toBeVisible();
  await rows.filter({ hasText: 'Creator marketplace' }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('heading', { name: 'Creator marketplace', exact: true })).toBeVisible();
  await expect(drawer.locator('.extension-history li')).toHaveCount(2);
  await expect(drawer.locator('.extension-badge')).toHaveText('+14 days · 2×');
  expect(pageErrors).toEqual([]);
});

test('a developer reads why their project moved but cannot extend it', async ({ page }) => {
  await openDemo(page, 'projects');
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as', exact: true }), 'Aarav Mehta · Developer');
  const card = page.locator('.project-card').filter({ has: page.getByRole('button', { name: 'Commerce', exact: true }) });
  await expect(card.locator('.extension-badge')).toHaveText('+7 days');
  await expect(card.getByRole('button', { name: 'Extend', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: 'Commerce', exact: true }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.locator('.extension-history')).toContainText('callback format');
  await expect(drawer.getByRole('button', { name: /Extend/ })).toHaveCount(0);
});

test('the tech lead records several days of leave from the team table and sees one range', async ({ page }) => {
  await openDemo(page, 'team');
  await expect(page.locator('.member-table .person-text').first()).toHaveCSS('flex-direction', 'column');
  const nextMonday = shiftDate(getWeekStart(new Date(), 'Asia/Kolkata'), 7, 'Asia/Kolkata');
  const friday = shiftDate(nextMonday, 4, 'Asia/Kolkata');
  const monday = shiftDate(nextMonday, 7, 'Asia/Kolkata');
  const tuesday = shiftDate(nextMonday, 8, 'Asia/Kolkata');
  await page.getByRole('button', { name: 'Add leave for Ananya Rao', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox', { name: 'Ananya Rao', exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(1);
  await pickLeaveDay(dialog, friday);
  await pickLeaveDay(dialog, tuesday, true);
  await expect(dialog.getByRole('radio', { name: 'Half day', exact: true })).toBeDisabled();
  // Friday to Tuesday skips the weekend: three working days.
  await expect(dialog).toContainText('3 working days');
  await dialog.getByRole('button', { name: 'Add leave', exact: true }).click();
  await expect(dialog).toBeHidden();
  const data = await readDemoData(page);
  expect(data.leaves.filter(leave => leave.userId === 'demo-ananya').map(leave => leave.date).sort()).toEqual([friday, monday, tuesday]);
  const row = page.locator('.availability-row').filter({ hasText: 'Ananya Rao' });
  await expect(row).toContainText('3 days');
  await row.getByRole('button', { name: /^Remove/ }).click();
  await row.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(row).toBeHidden();
  expect((await readDemoData(page)).leaves.filter(leave => leave.userId === 'demo-ananya')).toEqual([]);
});

test.describe('date-only labels in other browser timezones', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });
  test('a ticket due date stays on the India calendar date in a Los Angeles browser', async ({ page }) => {
    const title = 'Simplify the checkout address form';
    const dueDate = createDemoData().items.find((item) => item.title === title)?.dueDate;
    if (!dueDate) throw new Error('The known demo ticket needs a due date.');
    const expected = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })
      .format(new Date(`${dueDate}T12:00:00Z`));
    await openDemo(page, 'tickets');
    await page.getByRole('row').filter({ hasText: title }).getByRole('button', { name: title, exact: true }).click();
    await expect(page.locator('.detail-facts > div').filter({ has: page.getByText('Date', { exact: true }) }).locator('strong')).toHaveText(new RegExp(`^${expected}`));
  });
});

test.describe('local fixture authentication — Microsoft OAuth is not exercised', () => {
  test('an offline admin session has private workspace access and can sign out', async ({ page }) => {
    const fixture = await authenticateWithFixture(page);
    try {
    const response = await page.request.get('/api/data');
    expect(response.status()).toBe(200);
    const identity = (await response.json() as { currentUser: { id: string; role: string; isActive: boolean } }).currentUser;
    await expect(page.getByRole('heading', { level: 1, name: OVERVIEW })).toBeVisible();
    await expect(page.getByText('Live workspace', { exact: true })).toBeVisible();
    await expect(page.locator('.demo-banner')).toBeHidden();
    expect(identity.role).toBe('admin');
    expect(identity.isActive).toBe(true);
    expect(identity.id).toBe(fixture.userId);
    await expect(page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Team$/ })).toBeVisible();
    await page.getByRole('link', { name: 'Open my account' }).click();
    await page.getByRole('button', { name: /^Sign out/ }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await page.request.get('/api/data')).status()).toBe(401);
    } finally { await fixture.dispose(); }
  });

  test('live ticket and linked bug entry pass through the API to Neon and render after reload', async ({ page }) => {
    test.setTimeout(120_000);
    const started = Date.now();
    const prefix = `Browser verification ${randomUUID()}`;
    const taskTitle = `${prefix} task`;
    const bugTitle = `${prefix} bug`;
    const createdIds = new Set<string>();
    let actorId: string | undefined;
    let fixture: OfflineFixture | undefined;
    // Admins own no tickets, so the test brings its own temporary developer as the owner.
    let owner: { userId: string; member: { name: string }; dispose(): Promise<void> } | undefined;
    type Item = { id: string; key: string; title: string; type: string; status: string; estimateHours: number; dueDate: string | null; originalDueDate: string | null; projectId: string; phaseId: string | null; assigneeId: string; taskId: string | null };
    const readItems = async () => {
      const response = await page.request.get('/api/data');
      expect(response.status()).toBe(200);
      return (await response.json() as { items: Item[] }).items;
    };
    try {
      fixture = await authenticateWithFixture(page);
      actorId = fixture.userId;
      owner = await createSession('developer', `Browser verification developer ${randomUUID().slice(0, 6)}`);
      page.setDefaultTimeout(15_000);
      page.setDefaultNavigationTimeout(45_000);
      await page.goto('/tickets');
      await expect(page.getByRole('heading', { level: 1, name: /^Tickets/ })).toBeVisible({ timeout: 10_000 });
      // An empty workspace also shows New ticket in its empty state. Use the page action.
      await page.locator('.page-actions').getByRole('button', { name: 'New ticket', exact: true }).click();
      let dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(ADHOC_PROJECT.name);
      await expect(dialog.getByRole('combobox', { name: 'Phase', exact: true })).toBeDisabled();
      await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(taskTitle);
      await chooseOption(page, dialog.getByRole('combobox', { name: 'Owner', exact: true }), owner.member.name);
      const projectLabel = await dialog.getByRole('combobox', { name: 'Project', exact: true }).innerText();
      await dialog.getByLabel(/^Estimate/).fill('2');
      await saveLiveForm(page, dialog, 'Create ticket');
      const task = (await readItems()).find((item) => item.title === taskTitle);
      if (!task) throw new Error('The created task did not persist in Neon.');
      createdIds.add(task.id);
      expect(task.estimateHours).toBe(2);
      expect(task.assigneeId).toBe(owner.userId);
      expect(task.projectId).toBe(ADHOC_PROJECT.id);
      expect(task.phaseId).toBeNull();
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: /^Tickets/ })).toBeVisible({ timeout: 10_000 });
      await page.getByRole('textbox', { name: 'Search tickets' }).fill(taskTitle);
      const row = page.getByRole('row').filter({ hasText: taskTitle });
      await expect(row).toContainText('2 h');
      await row.getByRole('button', { name: taskTitle, exact: true }).click();
      // Adding hours never rewrites the estimate. It adds to it, with a reason. Every ticket has a date, so the date moves too.
      const firstDue = task.dueDate!;
      await page.getByRole('button', { name: 'Add hours', exact: true }).click();
      dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Give this ticket more time', exact: true }) });
      await dialog.getByRole('button', { name: '+1 h', exact: true }).click();
      await expect(dialog.locator('.extend-preview')).toContainText('Estimate 2 h → 3 h');
      await dialog.getByRole('textbox', { name: 'Reason', exact: true }).fill('Additional scope agreed during browser verification');
      await saveLiveForm(page, dialog, 'Add 1 hour');
      expect((await readItems()).find((item) => item.id === task.id)?.estimateHours).toBe(3);
      await page.getByRole('dialog').getByRole('button', { name: /^Extend/ }).click();
      dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Give this ticket more time', exact: true }) });
      await dialog.getByRole('button', { name: '+8 h', exact: true }).click();
      await dialog.getByRole('textbox', { name: 'Reason', exact: true }).fill('Waiting for the payment sandbox during browser verification');
      await saveLiveForm(page, dialog, 'Add 8 hours');
      const extended = (await readItems()).find((item) => item.id === task.id);
      expect(extended?.estimateHours).toBe(11);
      expect(extended?.dueDate && extended.dueDate > firstDue).toBe(true);
      expect(extended?.originalDueDate).toBe(firstDue);
      await expect(page.getByRole('dialog').locator('.extension-history')).toContainText('Waiting for the payment sandbox');
      await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
      // Status changes show before the server answers.
      const startedAt = Date.now();
      await row.getByRole('button', { name: /^Complete/ }).click();
      await expect(row.getByText('Done', { exact: true })).toBeVisible({ timeout: 1_500 });
      console.log(`[live verification] Complete shown in ${Date.now() - startedAt} ms`);
      await expect.poll(async () => (await readItems()).find((item) => item.id === task.id)?.status, { timeout: 30_000 }).toBe('done');
      await page.goto('/bugs');
      await expect(page.getByRole('heading', { level: 1, name: /^Bugs/ })).toBeVisible({ timeout: 10_000 });
      await page.locator('.page-actions').getByRole('button', { name: 'Log bug', exact: true }).click();
      dialog = page.getByRole('dialog');
      await dialog.getByLabel('What went wrong?').fill(bugTitle);
      await chooseOption(page, dialog.getByRole('combobox', { name: /^Linked ticket/ }), `${task.key} · ${taskTitle}`);
      await expect(dialog.getByRole('combobox', { name: 'Owner', exact: true })).toHaveText(owner.member.name);
      await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(projectLabel.trim());
      await saveLiveForm(page, dialog, 'Log bug');
      const bug = (await readItems()).find((item) => item.title === bugTitle);
      if (!bug) throw new Error('The created bug did not persist in Neon.');
      createdIds.add(bug.id);
      expect(bug.type).toBe('bug');
      expect(bug.taskId).toBe(task.id);
      expect(bug.projectId).toBe(task.projectId);
      expect(bug.phaseId).toBeNull();
      await page.getByRole('textbox', { name: 'Search bugs' }).fill(bugTitle);
      await expect(page.getByRole('row').filter({ hasText: bugTitle })).toBeVisible();
    } catch (error) {
      console.log(`[live verification] Failed before cleanup at ${Date.now() - started} ms: ${error instanceof Error ? error.message.split('\n')[0] : 'Unknown error'}`);
      throw error;
    } finally {
      try {
      if (actorId) {
        const { config } = await import('dotenv');
        config({ path: resolve('.env.local'), quiet: true });
        const { Pool } = await import('pg');
        const cleanup = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
        try {
          await cleanup.query('BEGIN');
          // Recover IDs if a UI failure happened after the server committed its response.
          const owned = await cleanup.query<{ id: string }>('SELECT id FROM tech_kpi_work_item WHERE created_by_id = $1 AND title = ANY($2::text[])', [actorId, [taskTitle, bugTitle]]);
          owned.rows.forEach((item) => createdIds.add(item.id));
          if (createdIds.size) {
            const ids = [...createdIds];
            await cleanup.query('DELETE FROM tech_kpi_attachment WHERE item_id = ANY($1::uuid[])', [ids]);
            await cleanup.query('DELETE FROM tech_kpi_activity WHERE entity_id = ANY($1::text[])', [ids]);
            await cleanup.query('DELETE FROM tech_kpi_work_item WHERE id = ANY($1::uuid[])', [ids]);
          }
          await cleanup.query('COMMIT');
          console.log('[live verification] Temporary item cleanup committed');
        } catch (error) {
          await cleanup.query('ROLLBACK');
          throw error;
        } finally { await cleanup.end(); }
      }
      } finally { await owner?.dispose(); await fixture?.dispose(); console.log('[live verification] Temporary identity cleanup completed'); }
    }
  });
});

test('the tech lead gives every developer the same half day of leave in one step', async ({ page }) => {
  await openDemo(page, 'team');
  const nextMonday = shiftDate(getWeekStart(new Date(), 'Asia/Kolkata'), 7, 'Asia/Kolkata');
  await page.getByRole('button', { name: 'Add leave', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Choose who is on leave.');
  await dialog.getByRole('button', { name: 'Select all', exact: true }).click();
  const developers = createDemoData().members.filter(m => m.isActive && m.role === 'developer');
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(developers.length);
  await pickLeaveDay(dialog, nextMonday);
  await dialog.getByRole('radio', { name: 'Half day', exact: true }).click();
  await expect(dialog).toContainText(`${developers.length} developers’ hours at work`);
  await dialog.getByRole('button', { name: `Add leave for ${developers.length}`, exact: true }).click();
  await expect(dialog).toBeHidden();
  const leaves = (await readDemoData(page)).leaves.filter(leave => leave.date === nextMonday);
  expect(leaves.map(leave => leave.userId).sort()).toEqual(developers.map(m => m.id).sort());
  expect(leaves.every(leave => leave.type === 'half_day')).toBe(true);
});

test('a team event becomes finished work for every chosen developer', async ({ page }) => {
  await openDemo(page, 'team');
  const title = 'Browser verification: quarterly planning';
  await page.getByRole('button', { name: 'Team ticket', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: 'Event already held', exact: true })).toHaveAttribute('aria-checked', 'true');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  // Every active developer starts selected. One is left out.
  const developers = createDemoData().members.filter(m => m.isActive && m.role === 'developer');
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(developers.length);
  const [skipped, ...chosen] = developers;
  await dialog.getByRole('checkbox', { name: skipped.name, exact: true }).click();
  await dialog.getByRole('button', { name: '1 day', exact: true }).click();
  await dialog.getByRole('button', { name: `Add for ${chosen.length} developers`, exact: true }).click();
  await expect(dialog).toBeHidden();
  const saved = (await readDemoData(page)).items.filter(item => item.title === title);
  expect(saved.map(item => item.assigneeId).sort()).toEqual(chosen.map(m => m.id).sort());
  for (const item of saved) {
    expect(item).toMatchObject({ type: 'task', status: 'done', estimateHours: 6.5, dueDate: null });
    expect(item.completedAt && new Date(item.completedAt) <= new Date()).toBe(true);
  }
});

test('team work to do follows the project members', async ({ page }) => {
  await openDemo(page, 'team');
  const title = 'Browser verification: security training';
  const data = createDemoData();
  const project = data.projects.find(p => !p.isAdhoc && p.memberIds.length > 1)!;
  await page.getByRole('button', { name: 'Team ticket', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Work to do', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Project', exact: true }), project.name);
  const members = data.members.filter(m => m.isActive && m.role === 'developer' && project.memberIds.includes(m.id));
  await expect(dialog.getByRole('checkbox')).toHaveCount(members.length);
  await dialog.getByRole('button', { name: `Add for ${members.length} developer${members.length === 1 ? '' : 's'}`, exact: true }).click();
  await expect(dialog).toBeHidden();
  const saved = (await readDemoData(page)).items.filter(item => item.title === title);
  expect(saved.map(item => item.assigneeId).sort()).toEqual(members.map(m => m.id).sort());
  expect(saved.every(item => item.status === 'todo' && item.projectId === project.id && item.estimateHours === 4)).toBe(true);
});

test('a half-day holiday is listed and saved as a half day', async ({ page }) => {
  await openDemo(page, 'settings');
  const nextMonday = shiftDate(getWeekStart(new Date(), 'Asia/Kolkata'), 7, 'Asia/Kolkata');
  await page.getByRole('button', { name: 'Add holiday', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Holiday name', exact: true }).fill('Founders day');
  await pickDate(page, dialog.getByRole('button', { name: /^Date/ }), nextMonday);
  await dialog.getByRole('radio', { name: 'Half day', exact: true }).click();
  await dialog.getByRole('button', { name: 'Add holiday', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await readDemoData(page)).holidays).toContainEqual(expect.objectContaining({ name: 'Founders day', date: nextMonday, type: 'half_day' }));
  await expect(page.locator('.holiday-list')).toContainText('Founders dayHalf day');
});

test('the tech lead filters projects by developer', async ({ page }) => {
  await openDemo(page, 'projects');
  const card = (name: string) => page.locator('.project-card').filter({ has: page.getByRole('button', { name, exact: true }) });
  await expect(card('Inventory management')).toBeVisible();
  // Aarav is on Commerce, and not on Inventory management.
  await chooseOption(page, page.getByRole('combobox', { name: 'Filter by developer', exact: true }), 'Aarav Mehta');
  await expect(page.locator('.project-toolbar')).toContainText('with Aarav Mehta');
  await expect(card('Commerce')).toBeVisible();
  await expect(card('Inventory management')).toHaveCount(0);
  await chooseOption(page, page.getByRole('combobox', { name: 'Filter by developer', exact: true }), 'All developers');
  await expect(card('Inventory management')).toBeVisible();
});

test('search finds a ticket by its number and opens it at an address that can be shared', async ({ page }) => {
  await openDemo(page, 'tickets');
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('combobox', { name: 'Search the workspace', exact: true });
  await expect(search).toBeFocused();
  // The number alone finds UG-007.
  await search.fill('7');
  await expect(page.getByRole('option').first()).toContainText('UG-007');
  await search.press('Enter');
  const title = 'Finish creator payout reconciliation';
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(page).toHaveURL(/[?&]open=UG-007/);
  // The same address opens the same ticket after a reload.
  await page.reload();
  await expect(page.getByRole('dialog').getByRole('heading', { name: title, exact: true })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page).not.toHaveURL(/open=/);
  await expect(page.getByRole('textbox', { name: 'Search tickets' })).toBeVisible();
});

test('a blocked ticket is unblocked from its details and goes back to in progress', async ({ page }) => {
  await openDemo(page, 'tickets?open=UG-007');
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('heading', { name: 'Finish creator payout reconciliation', exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Unblock', exact: true }).click();
  await expect.poll(async () => (await readDemoData(page)).items.find(item => item.key === 'UG-007')).toMatchObject({ status: 'in_progress', blocker: null });
  await expect(drawer.getByRole('button', { name: 'Mark blocked', exact: true })).toBeVisible();
  await expect(drawer.locator('.timeline')).toContainText('unblocked it');
});

test('shortcuts search the list and add a ticket, and the chosen grouping stays after a reload', async ({ page }) => {
  await openDemo(page, 'tickets');
  await page.keyboard.press('/');
  await expect(page.getByRole('textbox', { name: 'Search tickets' })).toBeFocused();
  await page.getByRole('heading', { level: 1 }).click();
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'New ticket', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await chooseOption(page, page.getByRole('combobox', { name: 'Group tickets', exact: true }), 'Owner');
  await expect(page.locator('.work-group-label').first()).toHaveText('Aarav Mehta');
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Group tickets', exact: true })).toHaveText('Owner');
  await expect(page.locator('.work-group-label').first()).toHaveText('Aarav Mehta');
  // Grouped by owner, the owner column would repeat the heading, so it hides. Status shows instead.
  await expect(page.getByRole('columnheader', { name: 'Owner', exact: true })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: 'Status', exact: true })).toBeVisible();
});

test('a developer’s overview starts with their own work, with what needs them first', async ({ page }) => {
  await openDemo(page);
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as', exact: true }), 'Vivaan Shah · Developer');
  const work = page.locator('.my-work-panel');
  await expect(work.getByRole('heading', { name: /^My work/ })).toBeVisible();
  const attention = work.getByRole('region', { name: 'Needs attention', exact: true });
  await expect(attention).toContainText('Finish creator payout reconciliation');
  await expect(attention).toContainText('Blocked: Waiting for the finance team');
  await expect(work.getByRole('button', { name: /^Complete/ }).first()).toBeVisible();
});

test('someone from another team raises a request, a project manager forwards it, the tech lead assigns it, and they follow it without seeing tickets', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openDemo(page, 'requests');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  await chooseOption(page, viewAs, 'Priya Kapoor · Sales team lead');
  await expect(page.getByRole('heading', { level: 1, name: 'My tickets' })).toBeVisible();
  // A requester's workspace is their requests. No tickets, no search, no team pages.
  const sidebar = page.locator('[data-slot="sidebar"]');
  await expect(sidebar.getByRole('link', { name: 'My tickets', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('link', { name: /^Tickets/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Search tickets/ })).toHaveCount(0);

  // C raises a request, as it adds a ticket for the tech team.
  await page.getByRole('heading', { level: 1, name: 'My tickets' }).click();
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Raise a ticket' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'User information' })).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Title', exact: true })).toHaveCount(0);
  await dialog.getByRole('textbox', { name: 'Which project or tool?' }).fill('Commerce');
  await dialog.getByRole('button', { name: 'Commerce', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Invoice download for B2B orders');
  await dialog.getByRole('button', { name: /^Request/ }).click();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Request type' }), 'Change or enhancement');
  await expect(dialog.getByRole('status')).toHaveText('Product manager');
  await expect(dialog.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Invoice download for B2B orders');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'What do you want to change?' }), 'Filter, column or field');
  await dialog.getByRole('textbox', { name: 'Which page or screen?' }).fill('B2B order page');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Size of change' }), 'Small (text, label, one field)');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Who is affected?' }), 'Customers');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Expected impact' }), 'Time saved');
  await dialog.getByRole('textbox', { name: 'How it works now' }).fill('The sales team requests invoices manually.');
  await dialog.getByRole('textbox', { name: 'How it should work' }).fill('B2B customers need a GST invoice PDF on the order page. Sample: https://example.com/sample-invoice');
  await expect(dialog.getByRole('combobox', { name: 'Team', exact: true })).toHaveCount(0);
  await expect(dialog.locator('.request-team-fact')).toContainText('Sales');
  await expect(dialog.getByRole('combobox', { name: 'Priority', exact: true })).toHaveText('P3 · Medium');
  await dialog.getByRole('button', { name: 'Raise ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: 'Invoice download for B2B orders' });
  await expect(row).toContainText('In approval');
  await expect(row).toContainText('Product manager');
  await row.getByRole('button', { name: 'Invoice download for B2B orders' }).click();
  const drawer = page.locator('.drawer');
  await expect(drawer.getByRole('link', { name: 'https://example.com/sample-invoice' })).toHaveAttribute('target', '_blank');

  // Until a project manager forwards it, the requester can change it.
  await drawer.getByRole('button', { name: 'Edit', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('GST invoice download for B2B orders');
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await closeDrawer(page);
  const raised = (await readDemoData(page)).techRequests.find(request => request.title === 'GST invoice download for B2B orders')!;
  expect(raised).toMatchObject({ status: 'new', category: 'change', tool: 'Commerce', priority: 'medium', requesterId: 'demo-priya', departmentId: 'demo-team-1' });

  // A project manager reviews it first. They ask a question, then forward it with a note only the tech side reads.
  await chooseOption(page, viewAs, 'Kavya Menon · Product manager');
  await expect(page.getByRole('heading', { level: 1, name: 'Product queue' })).toBeVisible();
  await expect(page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Tickets/ })).toHaveCount(0);
  await page.getByRole('radio', { name: /^Approval/ }).click();
  await page.getByRole('button', { name: 'GST invoice download for B2B orders', exact: true }).click();
  await expect(drawer.getByRole('heading', { name: 'GST invoice download for B2B orders' })).toBeVisible();
  await expect(drawer.locator('.helpdesk-filed-fields')).toContainText('The sales team requests invoices manually.');
  await drawer.getByRole('textbox', { name: 'Write a message', exact: true }).fill('Is this for every B2B order, or only GST-registered customers?');
  await drawer.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(drawer.locator('.comment')).toContainText('only GST-registered customers?');
  await expect(drawer.getByRole('button', { name: 'Forward to the tech lead', exact: true })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Record approval', exact: true }).click();
  await dialog.getByRole('textbox', { name: /^CEO discussion and approval note/ }).fill('Only GST-registered customers. Finance confirmed.');
  await dialog.getByRole('switch', { name: /Send this small change straight to Tech/ }).click();
  await dialog.getByRole('button', { name: 'Approve and send to Tech', exact: true }).click();
  // The details panel opens again, now with the tech lead.
  await expect(drawer.locator('.detail-status-row')).toContainText('With tech lead');
  await expect(drawer.locator('.comment.is-internal')).toContainText('Finance confirmed.');
  await expect(drawer.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  // The requester sees the question and the new step, never the note for the tech lead. They answer in the comments.
  await chooseOption(page, viewAs, 'Priya Kapoor · Sales team lead');
  await expect(row).toContainText('With Tech');
  await row.getByRole('button', { name: 'GST invoice download for B2B orders' }).click();
  await expect(drawer.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await expect(drawer.locator('.comment')).toHaveCount(1);
  await expect(drawer).not.toContainText('Finance confirmed.');
  await expect(drawer.getByRole('switch')).toHaveCount(0);
  await drawer.getByRole('textbox', { name: 'Write a message', exact: true }).fill('Only GST-registered customers.');
  await drawer.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(drawer.locator('.comment')).toHaveCount(2);
  await page.keyboard.press('Escape');

  // The tech lead assigns it to a developer. That makes the developer's ticket.
  await chooseOption(page, viewAs, 'Rohan Desai · Admin');
  await expect(page.getByRole('heading', { level: 1, name: 'Tech queue' })).toBeVisible();
  await expect(page.getByRole('radio', { name: /^To assign/ })).toHaveAttribute('aria-checked', 'true');
  await page.locator('.tech-request-card').filter({ hasText: 'GST invoice download for B2B orders' }).getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Choose an owner', exact: true })).toBeDisabled();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Owner', exact: true }), 'Aarav Mehta');
  await dialog.getByRole('textbox', { name: /^Note for Priya/ }).fill('Aarav starts on Monday.');
  await dialog.getByRole('button', { name: 'Assign to Aarav', exact: true }).click();
  await expect(dialog).toBeHidden();
  const saved = await readDemoData(page);
  const assigned = saved.techRequests.find(request => request.id === raised.id)!;
  expect(assigned).toMatchObject({ status: 'assigned', reviewNote: 'Aarav starts on Monday.' });
  expect(saved.items.find(item => item.id === assigned.itemId)).toMatchObject({ type: 'task', status: 'todo', assigneeId: 'demo-aarav', title: 'GST invoice download for B2B orders' });

  // The ticket shows who asked. The requester sees who works on it, and can no longer change it.
  await page.getByRole('radio', { name: /^In progress/ }).click();
  await page.locator('.tech-request-card').filter({ hasText: 'GST invoice download for B2B orders' }).getByRole('button', { name: /^Open ticket/ }).click();
  await expect(page.locator('.detail-fact-request')).toContainText('Priya Kapoor');
  await page.keyboard.press('Escape');
  await chooseOption(page, viewAs, 'Priya Kapoor · Sales team lead');
  await expect(row).toContainText('Assigned');
  await expect(row).toContainText('Aarav Mehta');
  await row.getByRole('button', { name: 'GST invoice download for B2B orders' }).click();
  await expect(drawer).toContainText('Aarav starts on Monday.');
  await expect(drawer.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('tool access updates its fields and saves only the selected tool’s answers', async ({ page }) => {
  const seed = createDemoData();
  const project = seed.projects.find(item => item.name === 'Commerce')!;
  seed.projects.push({ ...project, id: randomUUID(), name: 'Planners' }, { ...project, id: randomUUID(), name: 'Shopify Web' });
  seed.settings.helpdeskTools = [
    { id: randomUUID(), name: 'Microsoft Planner', owningDepartmentId: null },
    { id: randomUUID(), name: 'Shopify', owningDepartmentId: null },
    { id: randomUUID(), name: 'CRM', owningDepartmentId: null, accessLevels: ['Sales user', 'Sales manager'] },
  ];
  await page.addInitScript(data => localStorage.setItem('urban-gabru-kpi-demo-v11', JSON.stringify(data)), seed);
  await openDemo(page, 'requests');
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as' }), 'Priya Kapoor · Sales team lead');
  await page.getByRole('button', { name: 'Raise a ticket', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^Request/ }).click();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Request type' }), 'Tool access');
  const tool = dialog.getByRole('combobox', { name: 'Which project or tool?' });
  await expect(dialog.getByRole('combobox', { name: 'Access level' })).toHaveCount(0);

  await chooseOption(page, tool, 'Planners');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Launch plan access');
  await dialog.getByRole('textbox', { name: 'Which plan?' }).fill('Q1 launch');
  await dialog.getByRole('textbox', { name: 'Bucket name' }).fill('Content');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Access level' }), 'Member');

  await chooseOption(page, tool, 'Shopify Web');
  await expect(dialog.getByRole('textbox', { name: 'Bucket name' })).toHaveCount(0);
  await expect(dialog.getByRole('combobox', { name: 'Access level' })).toHaveText('Select');
  await dialog.getByRole('textbox', { name: 'Shopify store' }).fill('Online store');
  await chooseOption(page, tool, 'CRM');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Access level' }), 'Sales user');
  await expect(dialog.getByRole('textbox', { name: 'Shopify store' })).toHaveCount(0);

  await chooseOption(page, tool, 'Planners');
  await expect(dialog.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Launch plan access');
  await expect(dialog.getByRole('textbox', { name: 'Which plan?' })).toHaveValue('');
  await dialog.getByRole('textbox', { name: 'Which plan?' }).fill('Q1 launch');
  await dialog.getByRole('textbox', { name: 'Bucket name' }).fill('Content');
  const answers = { accessAction: 'New access', accessLevel: 'Member', forWhom: 'Me', reason: 'New project or task', duration: 'Permanent', ownsTool: 'Yes' };
  for (const [label, answer] of [
    ['Action', answers.accessAction], ['Access level', answers.accessLevel], ['For whom?', answers.forWhom],
    ['Reason', answers.reason], ['Until when?', answers.duration], ['Is the tool owned by your department?', answers.ownsTool],
  ]) await chooseOption(page, dialog.getByRole('combobox', { name: label, exact: true }), answer);
  await dialog.getByRole('button', { name: 'Raise ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  const saved = (await readDemoData(page)).techRequests.find(ticket => ticket.title === 'Launch plan access');
  expect(saved?.intake?.form?.answers).toEqual({ ...answers, plan: 'Q1 launch', bucket: 'Content' });
  await page.getByRole('button', { name: 'Launch plan access', exact: true }).click();
  await expect(page.locator('.drawer')).toContainText('Bucket name');
  await expect(page.locator('.drawer')).toContainText('Content');
});

test('a new feature requires the specified answers and shows them in the saved ticket', async ({ page }) => {
  await openDemo(page, 'requests');
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as' }), 'Priya Kapoor · Sales team lead');
  await page.getByRole('button', { name: 'Raise a ticket', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^Request/ }).click();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Request type' }), 'New feature');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Which project or tool?' }), 'Commerce');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Add a delivery date filter');
  await dialog.getByRole('textbox', { name: 'Problem or goal' }).fill('Let the sales team find orders due for delivery this week.');
  const raise = dialog.getByRole('button', { name: 'Raise ticket', exact: true });
  await expect(raise).toBeDisabled();
  await expect(dialog.locator('.modal-footer-missing')).toHaveText('Complete “Feature type”.');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Feature type' }), 'New filter, column or field');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Who will use it?' }), 'My team');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'How often will it be used?' }), 'Daily');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Expected impact' }), 'Time saved');
  await raise.click();
  await expect(dialog).toBeHidden();
  const ticket = page.getByRole('button', { name: 'Add a delivery date filter', exact: true });
  const filter = page.getByRole('combobox', { name: 'Filter by ticket category' });
  await chooseOption(page, filter, 'Query');
  await expect(ticket).toHaveCount(0);
  await chooseOption(page, filter, 'Request');
  await ticket.click();
  const details = page.locator('.drawer .helpdesk-filed-fields');
  await expect(details).toContainText('New filter, column or field');
  await expect(details).toContainText('Time saved');
  await page.keyboard.press('Escape');
  await ticket.click();
  await page.locator('.drawer').getByRole('button', { name: 'Edit', exact: true }).click();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Expected impact' }), 'Customer experience');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(details).toContainText('Customer experience');
});

test('a change request marks its description as required and says what is missing', async ({ page }) => {
  await openDemo(page, 'requests');
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as' }), 'Priya Kapoor · Sales team lead');
  await page.getByRole('button', { name: 'Raise a ticket', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  const missing = dialog.locator('.modal-footer-missing');
  await dialog.getByRole('button', { name: /^Request/ }).click();
  await expect(missing).toHaveText('Choose the request type.');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Request type' }), 'Change or enhancement');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Which project or tool?' }), 'Commerce');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Hide traffic campaigns from the overview');
  for (const [label, answer] of [
    ['What do you want to change?', 'Data or calculation'], ['Size of change', 'Large (several pages or the flow)'],
    ['Who is affected?', 'My team'], ['Expected impact', 'Revenue'],
  ]) await chooseOption(page, dialog.getByRole('combobox', { name: label, exact: true }), answer);
  await dialog.getByRole('textbox', { name: 'Which page or screen?' }).fill('Overview');
  await dialog.getByRole('textbox', { name: 'How it works now' }).fill('It shows every campaign.');
  // Every field with a star is filled except the description, the case that blocked a real requester.
  for (const label of ['Request type', 'Priority', 'Which project or tool?', 'Title', 'How it should work']) {
    await expect(dialog.locator('label', { hasText: label }).first().locator('.intake-required')).toBeVisible();
  }
  const raise = dialog.getByRole('button', { name: 'Raise ticket', exact: true });
  await expect(raise).toBeDisabled();
  await expect(missing).toHaveText('Complete “How it should work” with at least 10 characters.');
  await dialog.getByRole('textbox', { name: 'How it should work' }).fill('Leave traffic campaigns out of the totals.');
  await expect(missing).toHaveCount(0);
  await raise.click();
  await expect(dialog).toBeHidden();
});

test('the tech lead declines a forwarded request with a reason, and a requester withdraws one that waits', async ({ page }) => {
  await openDemo(page, 'requests');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  const pixel = page.locator('.tech-request-card').filter({ hasText: 'Add the Meta pixel to the new landing page' });
  await pixel.getByRole('button', { name: 'Decline', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: /^Why are you declining it/ }).fill('The pixel is already on every page through Tag Manager.');
  await dialog.getByRole('button', { name: 'Decline request', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.tech-request-card').filter({ hasText: 'Add the Meta pixel' })).toHaveCount(0);
  await page.getByRole('radio', { name: /^Declined/ }).click();
  await expect(pixel).toContainText('The pixel is already on every page through Tag Manager.');

  await chooseOption(page, viewAs, 'Neha Joshi · Digital marketing team lead');
  const declined = page.getByRole('row').filter({ hasText: 'Add the Meta pixel to the new landing page' });
  await expect(declined).toHaveCount(0);
  await page.getByRole('radio', { name: /^Closed/ }).click();
  await expect(declined).toContainText('Declined');
  await declined.getByRole('button', { name: 'Add the Meta pixel to the new landing page', exact: true }).click();
  const drawer = page.locator('.drawer');
  await expect(drawer).toContainText('The pixel is already on every page through Tag Manager.');
  await closeDrawer(page);

  await chooseOption(page, viewAs, 'Priya Kapoor · Sales team lead');
  const waiting = page.getByRole('row').filter({ hasText: 'Bulk order form for corporate gifting' });
  await waiting.getByRole('button', { name: 'Bulk order form for corporate gifting', exact: true }).click();
  await drawer.getByRole('button', { name: 'Withdraw', exact: true }).click();
  await drawer.getByRole('button', { name: 'Withdraw', exact: true }).click();
  await expect(waiting).toHaveCount(0);
  expect((await readDemoData(page)).techRequests.some(request => request.title === 'Bulk order form for corporate gifting')).toBe(false);
});

test('a department lead adds a member and approves their ticket before Product review', async ({ page }) => {
  await openDemo(page, 'other-teams');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  await expect(page.locator('.sign-in-panel')).toContainText('Only people added to a team can sign in.');
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Team name', exact: true }).fill('Customer support');
  await dialog.getByRole('button', { name: 'Create team', exact: true }).click();
  await expect(dialog).toBeHidden();
  const support = page.locator('.other-team-card').filter({ hasText: 'Customer support' });
  await expect(support).toContainText('No one yet');

  // Adding from a team's card already knows the role and the team. The first person is its lead, unless the admin says no.
  await support.getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Add someone to Customer support' })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Developer', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('combobox', { name: 'Team', exact: true })).toHaveText('Customer support');
  await expect(dialog.getByRole('checkbox', { name: /^Team lead/ })).toBeChecked();
  await dialog.getByLabel(/^Full name/).fill('Sneha Pillai');
  await dialog.getByLabel(/^Work email/).fill('sneha.pillai@urbangabru.in');
  await dialog.getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(support).toContainText('Sneha PillaiTeam lead');

  // The admin still manages teams and access.
  await page.getByRole('button', { name: 'More actions for Graphics', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive team', exact: true }).click();
  await expect(page.locator('.other-team-card').filter({ hasText: 'Graphics' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /archived teams \(1\)/ })).toBeVisible();

  const sidebar = page.locator('[data-slot="sidebar"]');
  await chooseOption(page, viewAs, 'Sneha Pillai · Customer support team lead');
  await sidebar.getByRole('link', { name: 'My team', exact: true }).click();
  await page.getByRole('button', { name: 'Add member', exact: true }).click();
  await dialog.getByLabel('Full name', { exact: true }).fill('Farah Ali');
  await dialog.getByLabel('Microsoft work email', { exact: true }).fill('farah.ali@urbangabru.in');
  await dialog.getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.team-person-name strong')).toHaveText(['Sneha PillaiTeam lead', 'Farah Ali']);
  const saved = await readDemoData(page);
  const supportTeam = saved.departments.find(team => team.name === 'Customer support')!;
  expect(saved.members.find(member => member.email === 'sneha.pillai@urbangabru.in')).toMatchObject({ role: 'requester', departmentId: supportTeam.id, isTeamLead: true });
  expect(saved.members.find(member => member.email === 'farah.ali@urbangabru.in')).toMatchObject({ role: 'requester', departmentId: supportTeam.id, isTeamLead: false });

  await chooseOption(page, viewAs, 'Farah Ali · Customer support team');
  await expect(sidebar.getByRole('link', { name: 'My team', exact: true })).toHaveCount(0);
  await expect(sidebar.getByRole('link', { name: 'Approvals', exact: true })).toHaveCount(0);
  await sidebar.getByRole('link', { name: 'My tickets', exact: true }).click();
  await page.getByRole('button', { name: 'Raise a ticket', exact: true }).first().click();
  await dialog.getByRole('button', { name: /^Complaint/ }).click();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Complaint type' }), 'Something is broken');
  await expect(dialog.getByRole('status')).toHaveText('Your team lead');
  await expect(dialog.locator('.request-team-fact')).toContainText('Customer support');
  await expect(dialog.getByRole('combobox', { name: 'Priority' })).toHaveText('Select priority');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Which project or tool?' }), 'Other');
  await dialog.getByRole('textbox', { name: 'Project or tool name' }).fill('Checkout');
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Coupon field rejects valid codes');
  await dialog.getByRole('textbox', { name: 'Which page or screen?' }).fill('Apply coupon at checkout');
  await dialog.getByRole('textbox', { name: 'What happened?' }).fill('Since this morning, WELCOME10 shows as invalid at checkout on mobile.');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Is your work blocked?' }), 'Fully blocked');
  await expect(dialog.getByRole('combobox', { name: 'Priority' })).toHaveText('P1 · Critical');
  await dialog.getByRole('button', { name: 'Raise ticket', exact: true }).click();
  await expect(dialog).toBeHidden();
  const title = 'Coupon field rejects valid codes';
  await expect(page.getByRole('row').filter({ hasText: title })).toContainText('Waiting for team approval');

  await chooseOption(page, viewAs, 'Kavya Menon · Product manager');
  await page.getByRole('radio', { name: /^All/ }).click();
  await expect(page.getByRole('row').filter({ hasText: title })).toHaveCount(0);
  await chooseOption(page, viewAs, 'Sneha Pillai · Customer support team lead');
  await sidebar.getByRole('link', { name: 'Approvals', exact: true }).click();
  const pending = page.locator('.tech-request-card').filter({ hasText: title });
  await expect(pending).toContainText('Farah Ali');
  await pending.getByRole('button', { name: title, exact: true }).click();
  await dialog.getByRole('button', { name: 'Approve and send to Product', exact: true }).click();
  await expect(dialog.getByText(/approved for Product review/)).toBeVisible();
  await closeDrawer(page);
  await expect(page.getByText('No tickets to approve')).toBeVisible();

  await chooseOption(page, viewAs, 'Kavya Menon · Product manager');
  await sidebar.getByRole('link', { name: 'Product queue', exact: true }).click();
  await page.getByRole('radio', { name: /^Approval/ }).click();
  await page.getByRole('button', { name: title, exact: true }).click();
  await dialog.getByRole('button', { name: /^Assign to / }).click();
  await dialog.getByRole('button', { name: 'Assign ticket', exact: true }).click();
  await closeDrawer(page);

  // Product forwarded the complaint, so Tech can file it as a bug.
  await chooseOption(page, viewAs, 'Rohan Desai · Admin');
  await page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Tech queue/ }).click();
  const coupon = page.locator('.tech-request-card').filter({ hasText: 'Coupon field rejects valid codes' });
  await coupon.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(dialog.getByRole('radio', { name: 'Bug', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByRole('radio', { name: 'Critical', exact: true })).toHaveAttribute('aria-checked', 'true');
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Owner', exact: true }), 'Arjun Patil');
  await dialog.getByRole('button', { name: 'Assign to Arjun', exact: true }).click();
  await expect(dialog).toBeHidden();
  const after = await readDemoData(page);
  const request = after.techRequests.find(row => row.title === 'Coupon field rejects valid codes')!;
  expect(request).toMatchObject({ departmentId: supportTeam.id, status: 'assigned', teamApprovalStatus: 'approved' });
  expect(after.items.find(item => item.id === request.itemId)).toMatchObject({ type: 'bug', status: 'open', severity: 'critical', assigneeId: 'demo-arjun', estimateHours: 0 });
});

test('a teammate picks separate days of leave and the tech lead approves them', async ({ page }) => {
  await openDemo(page, 'approvals');
  const viewer = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  await chooseOption(page, viewer, 'Aarav Mehta · Developer');
  await page.locator('.page-actions').getByRole('button', { name: 'Request leave', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Request leave', exact: true })).toBeVisible();
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  // Friday, then Monday and Tuesday of the week after. Each click adds one day, and the calendar stays open.
  const friday = shiftDate(getWeekStart(new Date(), 'Asia/Kolkata'), 11, 'Asia/Kolkata');
  const monday = shiftDate(friday, 3, 'Asia/Kolkata');
  const tuesday = shiftDate(friday, 4, 'Asia/Kolkata');
  const wednesday = shiftDate(friday, 5, 'Asia/Kolkata');
  for (const day of [friday, monday, tuesday, wednesday]) await pickLeaveDay(dialog, day);
  // A second click removes a day.
  await pickLeaveDay(dialog, wednesday);
  await expect(dialog.locator('.picked-days')).toContainText('3 days picked');
  await expect(dialog).toContainText('3 working days');
  await dialog.getByRole('textbox', { name: /^Note/ }).fill('Bulk leave approval test');
  await dialog.getByRole('button', { name: 'Request 3 working days', exact: true }).click();
  await expect(dialog).toBeHidden();
  let data = await readDemoData(page);
  expect(data.leaveRequests.find(r => r.note === 'Bulk leave approval test')?.dates).toEqual([friday, monday, tuesday]);
  let card = page.locator('.request-card').filter({ hasText: 'Bulk leave approval test' });
  await expect(card).toContainText('Waiting for approval');
  await expect(card.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  expect(data.leaves.some(l => l.userId === 'demo-aarav' && l.date === friday)).toBe(false);

  // Days that wait for approval cannot be picked again.
  await page.locator('.page-actions').getByRole('button', { name: 'Request leave', exact: true }).click();
  await expect(await leaveDay(dialog, friday)).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  await chooseOption(page, viewer, 'Rohan Desai · Admin');
  await expect(page.getByRole('button', { name: /^Needs attention:/ })).toBeVisible();
  card = page.locator('.request-card').filter({ hasText: 'Bulk leave approval test' });
  await expect(card).toContainText('Aarav Mehta');
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  // Approvals shows only what waits, so the approved request moves to the Leave page.
  await expect(card).toHaveCount(0);
  data = await readDemoData(page);
  expect(data.leaves.filter(l => l.userId === 'demo-aarav').map(l => l.date).sort()).toEqual([friday, monday, tuesday]);
  await page.locator('[data-slot="sidebar"]').getByRole('link', { name: /^Leave/ }).click();
  await expect(page.locator('.request-card').filter({ hasText: 'Bulk leave approval test' })).toContainText('Approved');

  // The developer sees the decision and the days on their Leave page.
  await chooseOption(page, viewer, 'Aarav Mehta · Developer');
  await expect(page.getByRole('heading', { level: 1, name: 'My leave' })).toBeVisible();
  await expect(page.locator('.request-card').filter({ hasText: 'Bulk leave approval test' })).toContainText('Approved');
  await expect(page.locator('.availability-row').filter({ hasText: 'Bulk leave approval test' })).toContainText('3 days');
});

test('a developer requests leave from a day on the leave calendar', async ({ page }) => {
  await openDemo(page, 'leave');
  await chooseOption(page, page.getByRole('combobox', { name: 'View the demo as', exact: true }), 'Aarav Mehta · Developer');
  const days = page.locator('td.leave-day');
  const index = await days.evaluateAll(cells => cells.findIndex(cell => !!cell.querySelector('button.leave-day-number')));
  expect(index).toBeGreaterThanOrEqual(0);
  const cell = days.nth(index);
  const label = await cell.locator('button.leave-day-number').getAttribute('aria-label');
  await cell.locator('button.leave-day-number').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.picked-days')).toContainText('1 day picked');
  await dialog.getByRole('button', { name: /^Request 1 working day/ }).click();
  await expect(dialog).toBeHidden();
  // The day now shows as waiting, and can no longer be picked.
  await expect(cell.locator('.leave-mark-waiting')).toHaveCount(1);
  await expect(page.getByRole('button', { name: label ?? '', exact: true })).toHaveCount(0);
});

test('an admin changes a role on People and reads it in the activity log, and a tech lead runs the tech team without organisation pages', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openDemo(page, 'people');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  await expect(page.getByRole('heading', { level: 1, name: 'People' })).toBeVisible();
  // Everyone in the organisation is listed, in every role.
  await expect(page.locator('.people-table')).toContainText('Priya Kapoor');
  await expect(page.locator('.people-table')).toContainText('Kavya Menon');
  await page.getByRole('radio', { name: /^Tech leads/ }).click();
  await expect(page.locator('.people-table tbody tr')).toHaveCount(1);
  await page.getByRole('radio', { name: /^Everyone/ }).click();
  await page.getByRole('button', { name: 'Edit Kabir Sethi', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: 'Admin', exact: true })).toBeVisible();
  await dialog.getByRole('radio', { name: 'Tech lead', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save member', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await readDemoData(page)).members.find(m => m.id === 'demo-kabir')?.role).toBe('tech_lead');
  await page.locator('[data-slot="sidebar"]').getByRole('link', { name: 'Activity', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search the activity log', exact: true }).fill('Kabir');
  await expect(page.locator('.activity-line').first()).toContainText('Rohan Desai changed Kabir Sethi’s role to tech lead');
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await page.getByRole('radio', { name: /^Requests/ }).click();
  await expect(page.locator('.activity-line').first()).toContainText('REQ-');

  // The tech lead has the tech team's pages and settings, but no organisation pages, and changes only developers and project managers.
  await chooseOption(page, viewAs, 'Siddharth Rao · Tech lead');
  const sidebar = page.locator('[data-slot="sidebar"]');
  await expect(page.getByRole('heading', { name: 'This page is for admins' })).toBeVisible();
  for (const name of ['People', 'Other teams', 'Activity']) await expect(sidebar.getByRole('link', { name, exact: true })).toHaveCount(0);
  for (const name of ['Team', 'Settings', 'Daily standup']) await expect(sidebar.getByRole('link', { name, exact: true })).toBeVisible();
  await sidebar.getByRole('link', { name: 'Team', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit Rohan Desai', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit Kavya Menon', exact: true })).toBeVisible();
  await page.locator('.page-actions').getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog.getByRole('radio', { name: 'Product manager', exact: true })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Admin', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('radio', { name: 'Tech lead', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  // Forwarded requests wait for the tech lead too.
  await sidebar.getByRole('link', { name: /^Tech queue/ }).click();
  await expect(page.getByRole('radio', { name: /^To assign/ })).toHaveAttribute('aria-checked', 'true');
  expect(pageErrors).toEqual([]);
});

test('an admin removes people from a team: an unused invite is deleted, and someone with requests keeps them and can be restored', async ({ page }) => {
  await openDemo(page, 'other-teams');
  const sales = page.locator('.other-team-card').filter({ hasText: 'Sales' }).first();
  await sales.getByRole('button', { name: 'Add member', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^Full name/).fill('Typo Invite');
  await dialog.getByLabel(/^Work email/).fill('typo.invite@urbangabru.in');
  await dialog.getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog).toBeHidden();
  // Never signed in and nothing raised: removing it deletes the invite.
  await sales.getByRole('button', { name: 'Remove Typo Invite', exact: true }).click();
  await expect(sales).toContainText('They never signed in, so the invite is deleted.');
  await sales.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(sales).not.toContainText('Typo Invite');
  expect((await readDemoData(page)).members.some(m => m.email === 'typo.invite@urbangabru.in')).toBe(false);
  // Priya raised requests: she loses access, her requests stay, and she can be restored.
  await sales.getByRole('button', { name: 'Remove Priya Kapoor', exact: true }).click();
  await expect(sales).toContainText('Their requests and history stay.');
  await sales.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(sales.getByRole('button', { name: 'Remove Priya Kapoor', exact: true })).toHaveCount(0);
  await expect(sales).toContainText('No one yet');
  let data = await readDemoData(page);
  expect(data.members.find(m => m.id === 'demo-priya')?.isActive).toBe(false);
  expect(data.techRequests.some(r => r.requesterId === 'demo-priya')).toBe(true);
  await sales.getByRole('button', { name: 'Show removed (1)', exact: true }).click();
  await sales.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(sales.getByRole('button', { name: 'Remove Priya Kapoor', exact: true })).toBeVisible();
  data = await readDemoData(page);
  expect(data.members.find(m => m.id === 'demo-priya')?.isActive).toBe(true);
});


test('an admin adds someone to a team outside tech from People, and a new person starts as a developer', async ({ page }) => {
  await openDemo(page, 'people');
  await page.locator('.page-actions').getByRole('button', { name: 'Add person', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Add a person' })).toBeVisible();
  // The least access is the default, so nobody becomes an admin by accident.
  await expect(dialog.getByRole('radio', { name: 'Developer', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByRole('combobox', { name: 'Team', exact: true })).toHaveCount(0);
  await dialog.getByRole('radio', { name: 'Other team', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Add someone from another team' })).toBeVisible();
  await chooseOption(page, dialog.getByRole('combobox', { name: 'Team', exact: true }), 'Sales');
  // Sales already has a team lead, so the new person is not ticked as one.
  await expect(dialog.getByRole('checkbox', { name: /^Team lead/ })).not.toBeChecked();
  await dialog.getByLabel(/^Full name/).fill('Isha Nair');
  await dialog.getByLabel(/^Work email/).fill('isha.nair@urbangabru.in');
  await dialog.getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await readDemoData(page)).members.find(m => m.email === 'isha.nair@urbangabru.in')).toMatchObject({ role: 'requester', departmentId: 'demo-team-1', isTeamLead: false });
  await expect(page.locator('.people-table tr').filter({ hasText: 'Isha Nair' })).toContainText('Sales');
});

test('an admin removes and restores people from the People list, and deletes an unused invite', async ({ page }) => {
  await openDemo(page, 'people');
  const dialog = page.getByRole('dialog');
  // Someone with open tickets keeps them until they are reassigned. Nobody removes themselves.
  await expect(page.getByRole('button', { name: 'Remove Rohan Desai', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove Aarav Mehta', exact: true }).click();
  await expect(dialog).toContainText('Reassign them first.');
  await expect(dialog.getByRole('button', { name: 'Remove access', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  // A project manager who has worked here loses access, keeps their history, and comes back with Restore.
  await page.getByRole('button', { name: 'Remove Kavya Menon', exact: true }).click();
  await expect(dialog).toContainText('can no longer sign in');
  await dialog.getByRole('button', { name: 'Remove access', exact: true }).click();
  await expect(dialog).toBeHidden();
  const kavya = page.locator('.people-table tr').filter({ hasText: 'Kavya Menon' });
  await expect(kavya).toContainText('No access');
  expect((await readDemoData(page)).members.find(m => m.id === 'demo-kavya')?.isActive).toBe(false);
  await kavya.getByRole('button', { name: 'Restore Kavya Menon', exact: true }).click();
  await expect(kavya).toContainText('Active');
  // A new invite that was never used is deleted.
  await page.locator('.page-actions').getByRole('button', { name: 'Add person', exact: true }).click();
  await dialog.getByLabel(/^Full name/).fill('Wrong Email');
  await dialog.getByLabel(/^Work email/).fill('wrong.email@urbangabru.in');
  await dialog.getByRole('button', { name: 'Add member', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Remove Wrong Email', exact: true }).click();
  await expect(dialog).toContainText('never signed in');
  await dialog.getByRole('button', { name: 'Delete invite', exact: true }).click();
  await expect(page.locator('.people-table')).not.toContainText('Wrong Email');
  expect((await readDemoData(page)).members.some(m => m.email === 'wrong.email@urbangabru.in')).toBe(false);
});

test('a project manager writes a plan and sends it, and the team member confirms it in the conversation', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openDemo(page, 'requests');
  const viewAs = page.getByRole('combobox', { name: 'View the demo as', exact: true });
  const drawer = page.locator('.drawer');
  await chooseOption(page, viewAs, 'Kavya Menon · Product manager');
  await page.getByRole('radio', { name: /^With Tech/ }).click();
  await page.getByRole('button', { name: 'Add the Meta pixel to the new landing page', exact: true }).click();
  const plan = drawer.locator('.plan-section');
  await plan.getByRole('button', { name: 'Write a plan', exact: true }).click();
  await plan.getByRole('textbox', { name: 'Feature 1', exact: true }).fill('Meta pixel on the landing page');
  await page.keyboard.press('Enter');
  await plan.getByRole('textbox', { name: 'Feature 2', exact: true }).fill('Purchase event');
  await plan.getByRole('button', { name: 'Add a step', exact: true }).click();
  const goLive = shiftDate(dateKey(new Date(), 'Asia/Kolkata'), 3, 'Asia/Kolkata');
  await pickDate(page, plan.getByRole('button', { name: /^Date of step 1/ }), goLive);
  await plan.getByRole('textbox', { name: 'Step 1', exact: true }).fill('Live on the landing page');
  await plan.getByRole('textbox', { name: 'Notes', exact: true }).fill('Add-to-cart is not included.');
  await plan.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(plan.locator('.plan-view')).toContainText('Purchase event');
  // A draft stays with the tech side.
  await closeDrawer(page);
  await chooseOption(page, viewAs, 'Neha Joshi · Digital marketing team lead');
  await page.getByRole('button', { name: 'Add the Meta pixel to the new landing page', exact: true }).click();
  await expect(drawer.locator('.plan-section')).toHaveCount(0);
  await closeDrawer(page);

  // Sent, it becomes version 1, with a message, in the plan and in the conversation.
  await chooseOption(page, viewAs, 'Kavya Menon · Product manager');
  await page.getByRole('radio', { name: /^With Tech/ }).click();
  await page.getByRole('button', { name: 'Add the Meta pixel to the new landing page', exact: true }).click();
  await plan.getByRole('button', { name: 'Edit plan', exact: true }).click();
  await plan.getByRole('button', { name: 'Send to Neha', exact: true }).click();
  await plan.getByRole('textbox', { name: 'Message for Neha', exact: true }).fill('Please check the go-live date.');
  await plan.getByRole('button', { name: 'Send version 1 to Neha', exact: true }).click();
  await expect(plan.locator('.plan-status')).toContainText('Version 1');
  await expect(plan.locator('.plan-status')).toContainText('Waiting for Neha');
  await expect(drawer.locator('.conversation-plan')).toContainText('sent version 1 of the plan');
  await closeDrawer(page);

  // The team member reads it and confirms it. Both sides see it confirmed.
  await chooseOption(page, viewAs, 'Neha Joshi · Digital marketing team lead');
  await page.getByRole('button', { name: 'Add the Meta pixel to the new landing page', exact: true }).click();
  await expect(plan.locator('.plan-view')).toContainText('Live on the landing page');
  await expect(drawer.locator('.conversation-plan')).toContainText('Please check the go-live date.');
  await plan.getByRole('button', { name: 'Looks good', exact: true }).click();
  await expect(plan.locator('.plan-status')).toContainText('You confirmed it');
  await expect(drawer.locator('.conversation')).toContainText('confirmed version 1 of the plan');
  await closeDrawer(page);
  await chooseOption(page, viewAs, 'Kavya Menon · Product manager');
  await page.getByRole('radio', { name: /^With Tech/ }).click();
  await page.getByRole('button', { name: 'Add the Meta pixel to the new landing page', exact: true }).click();
  await expect(plan.locator('.plan-status')).toContainText('Neha confirmed it');
  await closeDrawer(page);

  // Each person chooses whether to get request emails.
  await chooseOption(page, viewAs, 'Neha Joshi · Digital marketing team lead');
  await page.goto('/demo/account');
  const toggle = page.getByRole('switch', { name: 'Email me workspace updates', exact: true });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect((await readDemoData(page)).members.find(m => m.id === 'demo-neha')?.emailNotifications).toBe(false);
  expect(pageErrors).toEqual([]);
});

test('Product manager raises a ticket and the Tech lead completes it directly', async ({ page }) => {
  await openDemo(page, 'requests');
  const viewer = page.getByRole('combobox', { name: 'View the demo as' });
  await chooseOption(page, viewer, 'Kavya Menon · Product manager');
  await page.getByRole('button', { name: 'Raise ticket to Tech' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Siddharth Rao (Tech lead)');
  const title = 'Add the sales channel filter';
  await dialog.locator('[name="title"]').fill(title);
  await chooseOption(page, dialog.getByRole('combobox', { name: /Task type/ }), 'Change or enhancement');
  await dialog.locator('[name="tool"]').fill('Commerce');
  await chooseOption(page, dialog.getByRole('combobox', { name: /Priority/ }), 'P2 · High');
  await dialog.locator('[name="description"]').fill('Filter by channel before exporting a report.');
  await dialog.getByRole('button', { name: 'Raise ticket', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: title })).toBeVisible();
  await expect(dialog).toContainText('Siddharth Rao');
  await expect(dialog.getByText('Assign to a developer')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Mark complete' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('radio', { name: /^With Tech/ }).click();
  await expect(page.getByRole('button', { name: title })).toBeVisible();
  await chooseOption(page, viewer, 'Siddharth Rao · Tech lead');
  await page.getByRole('radio', { name: /^From Product/ }).click();
  const card = page.locator('.tech-request-card').filter({ hasText: title });
  await card.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Mark complete' })).toBeVisible();
  await closeDrawer(page);
  const before = await readDemoData(page);
  await card.getByRole('button', { name: 'Mark complete' }).click();
  await expect(card).toHaveCount(0);
  const after = await readDemoData(page);
  expect(after.items).toHaveLength(before.items.length);
  expect(after.techRequests.find(request => request.title === title)).toMatchObject({ status: 'closed', itemId: null });
  await chooseOption(page, viewer, 'Kavya Menon · Product manager');
  await page.getByRole('radio', { name: /^Closed/ }).click();
  const completed = page.getByRole('row').filter({ hasText: title });
  await expect(completed).toContainText('Done');
  await completed.getByRole('button', { name: title, exact: true }).click();
  await expect(dialog.getByText('Completed by Siddharth Rao.')).toBeVisible();
});
