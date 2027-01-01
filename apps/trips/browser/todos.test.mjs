// Real-browser test of trip to-dos and the "Still to book" strip, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh (specs run in file-name order: choices, editor, ideas, sharing, timeline, todos), in the
// same engine container, against the same Go harness (TestBrowserHarness in internal/app): the real handler and the real
// CSP over a fake store. Never the live site.
//
// It reads the seeded "Todos" trip (seedTodosTrip): every date is fixed in 2000 or 2099, so nothing here depends on the run
// date. Open: "Todos overdue passport" (overdue, unlinked), a long unbroken title (due 2099-04-01), "Todos hotel deposit"
// (linked to the hotel, ends 2099-05-02); done: "Todos visas". Scenarios create their own to-dos through the UI or the API and
// remove them again; a date a scenario types is in 2099 (Start defaults to today and is never asserted).
//
// Env: see kit.mjs (RUN_TIMEOUT_MS defaults to 60000 here). The ready file carries {"port":N,"todos":id,...}.
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { createKit } from './kit.mjs';

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 75;
const { info, rec, step, newCtx, openTrip, setWidth, noHScroll, stop, api, hasNotice, finish } = await createKit({
  runTimeoutMs: 60000,
  expectedMinChecks: EXPECTED_MIN_CHECKS,
});

const TRIP = info.todos;
const WIDTHS = [1280, 420, 320];
const OVERDUE = 'Todos overdue passport';
const HOTEL_TODO = 'Todos hotel deposit';
const DONE_TODO = 'Todos visas';
const CASTLE = 'Todos castle tour';
const MINE = 'Todos browser booking';
const KEYS = 'Todos keyboard booking';

let owner;
let viewer;

// ---- API helpers ----------------------------------------------------------------------------------------------------

const view = async () => {
  const r = await api(owner, 'GET', `/api/trips/${TRIP}/view`);
  if (r.status !== 200) throw new Error(`view of trip ${TRIP}: status ${r.status}`);
  return r.json;
};
const todoByTitle = async (title) => (await view()).todos.find((t) => t.title === title);

async function removeByTitle(title) {
  const t = await todoByTitle(title);
  if (t === undefined) return;
  const r = await api(owner, 'DELETE', `/api/trips/${TRIP}/todos/${t.id}`, { version: t.version });
  if (r.status !== 204 && r.status !== 410) throw new Error(`delete ${title}: status ${r.status}`);
}

// ---- page helpers ---------------------------------------------------------------------------------------------------------

async function openAs(email, w, h = 900) {
  const ctx = await newCtx(email, { viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await openTrip(page, TRIP);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent?.startsWith('Todos'));
  await page.waitForSelector('[data-open-list]');
  await page.waitForFunction(
    () => document.styleSheets.length > 0 && [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => l.sheet),
  );
  return { ctx, page };
}

const submit = (page) => page.locator('.dialog button[type="submit"]').click();
const waitClosed = (page) => page.waitForSelector('.dialog', { state: 'detached' });
const countSel = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);
const boxOf = (page, id) => page.locator(`input[data-todo="${id}"]`);
const rowMeta = (page, id) => page.locator(`li:has(input[data-todo="${id}"]) .meta`).innerText();

// The active element as "todo:<id>", "book:<id>", "edit:<id>", "summary", "heading" or the tag name.
const activeKind = (page) =>
  page.evaluate(() => {
    const e = document.activeElement;
    if (!e || e === document.body) return 'body';
    if (e.dataset.todo) return `todo:${e.dataset.todo}`;
    if (e.dataset.bookTodo) return `book:${e.dataset.bookTodo}`;
    if (e.dataset.editTodo) return `edit:${e.dataset.editTodo}`;
    if (e.hasAttribute('data-done-summary')) return 'summary';
    if (e.hasAttribute('data-todos-heading')) return 'heading';
    return e.tagName.toLowerCase();
  });

// True once the active element reads `want`; false after the wait.
async function activeIs(page, want) {
  const until = Date.now() + 6000;
  for (;;) {
    if ((await activeKind(page)) === want) return true;
    if (Date.now() > until) return false;
    await page.waitForTimeout(100);
  }
}

// True once the server holds the to-do's done state `want`.
async function serverDone(title, want) {
  const until = Date.now() + 6000;
  for (;;) {
    const t = await todoByTitle(title);
    if (t !== undefined && t.done === want) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const doneSummary = (page) => page.locator('[data-done-summary]').innerText();

// True once the Done header reads `want` (a tick's write has landed in the page); false after the wait.
const summaryIs = (page, want) =>
  page.waitForFunction((w) => document.querySelector('[data-done-summary]')?.textContent?.trim() === w, want, { timeout: 6000 }).then(
    () => true,
    () => false,
  );

async function done(name, ctx) {
  rec(`${name}: no CSP violation`, ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
}

// ---- scenarios --------------------------------------------------------------------------------------------------------------

owner = await newCtx('owner@x.y');
viewer = await newCtx('viewer@x.y');

// The seeded screen at one width: the strip, the card line, the list, no horizontal scroll, the long title inside the page.
async function layout(w) {
  const { ctx, page } = await openAs('owner@x.y', w);
  try {
    await setWidth(page, w);
    const v = await view();
    const hotel = v.todos.find((t) => t.title === HOTEL_TODO);
    rec(`${w} layout: the strip lists the three open to-dos`, (await countSel(page, '[data-book-todo]')) === 3);
    rec(`${w} layout: the strip says Overdue for the old one`, (await page.locator(`[data-book-todo]`, { hasText: OVERDUE }).innerText()).includes('Overdue'));
    rec(`${w} layout: the strip lists the overdue to-do first`, (await page.locator('[data-book-todo]').first().innerText()).startsWith(OVERDUE));
    rec(`${w} layout: the hotel plan card has a to-do line`, (await countSel(page, `[data-card-todo="${hotel.id}"]`)) === 1);
    rec(`${w} layout: the open list holds three rows`, (await countSel(page, '[data-open-list] > li')) === 3);
    rec(`${w} layout: Done is a closed fold of one`, (await doneSummary(page)) === 'Done (1)' && (await page.locator('details.donebox').getAttribute('open')) === null);
    const fits = await page.evaluate(
      () => [...document.querySelectorAll('[data-open-list] .todobody')].every((b) => b.getBoundingClientRect().right <= window.innerWidth + 1),
    );
    rec(`${w} layout: every row body ends inside the page (the long title wraps)`, fits);
    rec(`${w} layout: no horizontal scroll`, await noHScroll(page));
  } finally {
    await done(`${w} layout`, ctx);
  }
}

// The editor adds a to-do tied to a plan; it shows in the strip and on the card.
async function addJourney() {
  const { ctx, page } = await openAs('owner@x.y', 1280);
  try {
    await page.locator('[data-add-todo]').click();
    await page.waitForSelector('.dialog');
    rec('editor add: the dialog is Add to-do', (await page.locator('.dialog h2').innerText()) === 'Add to-do');
    await page.fill('#todo-title', MINE);
    await page.fill('#todo-due', '2099-04-20');
    const castle = await page.locator('#todo-plan option', { hasText: CASTLE }).getAttribute('value');
    await page.selectOption('#todo-plan', castle);
    await submit(page);
    await waitClosed(page);
    rec('editor add: the page says it was added', await hasNotice(page, `Added ${MINE}.`));
    const t = await todoByTitle(MINE);
    rec('editor add: the server holds it tied to the castle plan', t !== undefined && t.item_id !== null);
    rec('editor add: the creator is the only assignee', t !== undefined && t.assignees.length === 1 && t.assignees[0].mine === true);
    rec('editor add: the strip has it', (await page.locator('[data-book-todo]', { hasText: MINE }).count()) === 1);
    rec('editor add: the castle plan card has its line', t !== undefined && (await countSel(page, `[data-card-todo="${t.id}"]`)) === 1);
    rec('editor add: the list row names the plan', t !== undefined && (await rowMeta(page, t.id)).includes(`with ${CASTLE}`));
    rec('editor add: focus is back on the Add button or a page control', (await activeKind(page)) !== 'body');
  } finally {
    await done('editor add', ctx);
  }
}

// The viewer ticks and unticks, with no Edit or Add control anywhere.
async function viewerJourney() {
  const t = await todoByTitle(MINE);
  if (t === undefined) throw new Error('the editor add step left no to-do');
  const { ctx, page } = await openAs('viewer@x.y', 420);
  try {
    rec('viewer: no Add or Edit control', (await countSel(page, '[data-add-todo], [data-edit-todo]')) === 0);
    rec('viewer: the checkbox is enabled', await boxOf(page, t.id).isEnabled());
    await boxOf(page, t.id).focus();
    await boxOf(page, t.id).click();
    rec('viewer: the page says it was marked done', await hasNotice(page, `Marked ${MINE} done`));
    rec('viewer: the server holds it done', await serverDone(MINE, true));
    rec('viewer: it is out of the open list', (await countSel(page, `[data-open-list] input[data-todo="${t.id}"]`)) === 0);
    rec('viewer: Done reads 2', (await doneSummary(page)) === 'Done (2)');
    rec('viewer: the strip no longer lists it', (await page.locator('[data-book-todo]', { hasText: MINE }).count()) === 0);
    rec('viewer: focus goes to the Done header (it was the last open row)', await activeIs(page, 'summary'), await activeKind(page));
    await page.locator('[data-done-summary]').click();
    rec('viewer: the fold opens', (await page.locator('details.donebox').getAttribute('open')) !== null);
    rec('viewer: the row says done by you', (await rowMeta(page, t.id)).startsWith('Done by you'), await rowMeta(page, t.id));
    rec('viewer: the seeded done row names who finished it', (await page.locator('li', { hasText: DONE_TODO }).innerText()).includes('Done by editor'));
    // A click, not uncheck(): the box is controlled and flips only after the server's answer.
    await boxOf(page, t.id).click();
    rec('viewer: the page says it was marked not done', await hasNotice(page, `Marked ${MINE} not done`));
    rec('viewer: the server holds it not done', await serverDone(MINE, false));
    rec('viewer: the to-do is back in the open list', await page.waitForSelector(`[data-open-list] input[data-todo="${t.id}"]`).then(() => true, () => false));
    rec('viewer: focus stays on that to-do', await activeIs(page, `todo:${t.id}`), await activeKind(page));
    rec('viewer: no horizontal scroll', await noHScroll(page));
    // The viewer's write is refused by the server for anything but a tick.
    const put = await api(viewer, 'POST', `/api/trips/${TRIP}/todos`, { title: 'Todos viewer write', start_date: '2099-01-01' });
    rec('viewer: creating a to-do is refused', put.status === 403, `status ${put.status}`);
  } finally {
    await done('viewer journey', ctx);
  }
}

// The editor edits and deletes it.
async function editDeleteJourney() {
  const t = await todoByTitle(MINE);
  if (t === undefined) throw new Error('the editor add step left no to-do');
  const { ctx, page } = await openAs('owner@x.y', 1280);
  try {
    await page.locator(`[data-edit-todo="${t.id}"]`).click();
    await page.waitForSelector('.dialog');
    rec('editor edit: the dialog is Edit to-do', (await page.locator('.dialog h2').innerText()) === 'Edit to-do');
    rec('editor edit: the title is filled in', (await page.inputValue('#todo-title')) === MINE);
    await page.fill('#todo-title', `${MINE} changed`);
    await submit(page);
    await waitClosed(page);
    rec('editor edit: the page says it was saved', await hasNotice(page, `Saved ${MINE} changed.`));
    const after = await todoByTitle(`${MINE} changed`);
    rec('editor edit: the server holds the new title and a higher version', after !== undefined && after.version > t.version);
    await page.locator(`[data-edit-todo="${t.id}"]`).click();
    await page.waitForSelector('.dialog');
    await page.locator('.dialog').getByRole('button', { name: 'Delete to-do…', exact: true }).click();
    await page.locator('.dialog').getByRole('button', { name: 'Delete to-do', exact: true }).click();
    await waitClosed(page);
    rec('editor edit: the page says it was deleted', await hasNotice(page, `Deleted ${MINE} changed.`));
    rec('editor edit: the server no longer holds it', (await todoByTitle(`${MINE} changed`)) === undefined);
    rec('editor edit: the card line is gone', (await countSel(page, `[data-card-todo="${t.id}"]`)) === 0);
  } finally {
    await done('editor edit', ctx);
    await removeByTitle(MINE);
    await removeByTitle(`${MINE} changed`);
  }
}

// The same with the keyboard alone: strip entry, checkbox, dialog, tick.
async function keyboardJourney() {
  const made = await api(owner, 'POST', `/api/trips/${TRIP}/todos`, { title: KEYS, start_date: '2099-01-01', due_date: '2099-06-01', assignees: [] });
  if (made.status !== 201) throw new Error(`create ${KEYS}: status ${made.status}`);
  const id = made.json.todo.id;
  const { ctx, page } = await openAs('owner@x.y', 1280);
  try {
    await page.locator('[data-book-todo]').first().focus();
    let reached = false;
    for (let i = 0; i < 8 && !reached; i++) {
      if ((await activeKind(page)) === `book:${id}`) reached = true;
      else await page.keyboard.press('Tab');
    }
    rec('keyboard: Tab reaches the strip entry', reached, await activeKind(page));
    await page.keyboard.press('Enter');
    rec('keyboard: Enter moves focus to the to-do checkbox', await activeIs(page, `todo:${id}`), await activeKind(page));
    await page.keyboard.press('Tab');
    rec('keyboard: Tab reaches the row Edit button', (await activeKind(page)) === `edit:${id}`, await activeKind(page));
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: Enter opens the Edit to-do dialog', (await page.locator('.dialog h2').innerText()) === 'Edit to-do');
    rec('keyboard: focus starts on the title', (await stop(page)).startsWith('input'), await stop(page));
    await page.keyboard.press('Escape');
    await waitClosed(page);
    rec('keyboard: Escape closes it and focus returns to Edit', await activeIs(page, `edit:${id}`), await activeKind(page));
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    await page.keyboard.press('End');
    await page.keyboard.type(' x');
    await page.keyboard.press('Enter');
    await waitClosed(page);
    rec('keyboard: Enter saves the edit', (await todoByTitle(`${KEYS} x`)) !== undefined);
    rec('keyboard: focus is back on the Edit button', await activeIs(page, `edit:${id}`), await activeKind(page));
    await page.keyboard.press('Shift+Tab');
    rec('keyboard: Shift+Tab reaches the checkbox', await activeIs(page, `todo:${id}`), await activeKind(page));
    await page.keyboard.press('Space');
    rec('keyboard: Space ticks it', await serverDone(`${KEYS} x`, true));
    rec('keyboard: the Done fold now counts 2', await summaryIs(page, 'Done (2)'));
    // KEYS ends 2099-06-01, after every other open to-do, so no open checkbox follows it: focus goes to the Done header.
    rec('keyboard: focus moved to the Done header', await activeIs(page, 'summary'), await activeKind(page));
  } finally {
    await done('keyboard journey', ctx);
    await removeByTitle(KEYS);
    await removeByTitle(`${KEYS} x`);
  }
}

for (const w of WIDTHS) await step(`layout ${w}`, () => layout(w));
await step('editor add', addJourney);
await step('viewer journey', viewerJourney);
await step('editor edit and delete', editDeleteJourney);
await step('keyboard journey', keyboardJourney);

await step('cleanup', async () => {
  const v = await view();
  rec('cleanup: only the four seeded to-dos remain', v.todos.length === 4, String(v.todos.length));
  rec('cleanup: the seeded open ones are still open', v.todos.filter((t) => !t.done).length === 3);
  rec('cleanup: the seeded done one is still done', v.todos.filter((t) => t.done).length === 1 && v.todos.some((t) => t.title === DONE_TODO && t.done));
});

await finish();
