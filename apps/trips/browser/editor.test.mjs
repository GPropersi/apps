// Real-browser test of the Trips item and type editor, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh after timeline.test.mjs, in the same engine container, against the same Go harness
// (TestBrowserHarness in internal/app): the real handler and the real CSP over a fake store. Never the live site.
//
// The harness and its store live for the whole script run (every engine, width and rerun), so no scenario relies on state
// beyond the fixed seed items it only reads: each scenario creates its own records at its start through a second session
// (the editor persona, plain API calls), with a title unique to the engine and width, and changes or destroys only those.
// The one shared emptiness is the "Editing empty" trip: its scenarios run one after the other, each starts by deleting every
// item through the second session and asserting the empty state, and deletes what it made in a finally.
//
// Env: see kit.mjs (RUN_TIMEOUT_MS defaults to 120000 here). The ready file carries {"port":N,"edit":id,"editEmpty":id,...}.
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { createKit } from './kit.mjs';

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 159;
const { engine, info, BASE, rec, step, newCtx, openTrip, noHScroll, stop, api, hasNotice, finish } = await createKit({
  runTimeoutMs: 120000,
  expectedMinChecks: EXPECTED_MIN_CHECKS,
});

const WIDE = 1280;
const PHONE = 420;
const NARROW = 320;
const DAY = '2027-05-04';

// ---- the second session: plain API calls that make real 409 and 410 answers -----------------------------------------

let second;

const itemsPath = (trip) => `/api/trips/${trip}/items`;
const itemPath = (trip, id) => `/api/trips/${trip}/items/${id}`;

function itemBody(title, date, over = {}) {
  return {
    type: 'activity',
    custom_type_id: null,
    title,
    start_date: date,
    start_time: null,
    slot: null,
    time_zone: 'Europe/Lisbon',
    end_date: null,
    end_time: null,
    end_time_zone: null,
    confirmation_number: '',
    address: '',
    link: '',
    cost: '',
    notes: '',
    ...over,
  };
}

async function createItem(trip, title, date = DAY, over = {}) {
  const r = await api(second, 'POST', itemsPath(trip), itemBody(title, date, over));
  if (r.status !== 201) throw new Error(`create item ${title}: status ${r.status}`);
  return r.json.item;
}

async function tripItems(trip) {
  const r = await api(second, 'GET', `/api/trips/${trip}/view`);
  if (r.status !== 200) throw new Error(`view of trip ${trip}: status ${r.status}`);
  return r.json.items;
}

// Deletes every item of the trip whose title passes `keep` (all of them by default); a 410 means it is already gone.
async function deleteItems(trip, match = () => true) {
  for (const it of await tripItems(trip)) {
    if (!match(it.title)) continue;
    const r = await api(second, 'DELETE', itemPath(trip, it.id), { version: it.version });
    if (r.status !== 204 && r.status !== 410) throw new Error(`delete item ${it.title}: status ${r.status}`);
  }
}

const serverHas = async (trip, title) => (await tripItems(trip)).some((i) => i.title === title);

// ---- page helpers -------------------------------------------------------------------------------------------------

// The active element as a short string, computed in the page. Evaluated as a string so the same text serves both the
// one-off read and the polling wait.
const DESCRIBE = `(() => {
  const e = document.activeElement;
  if (!e || e === document.body) return 'body';
  if (e.matches('h3[data-day]')) return 'h3:' + e.dataset.day;
  if (e.hasAttribute('data-empty-add')) return 'empty-add';
  if (e.dataset.edit) return 'row-edit:' + e.dataset.edit;
  if (e.matches('h2')) return 'h2';
  return e.getAttribute('aria-label') || (e.tagName.toLowerCase() + '|' + (e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40));
})()`;

const active = (page) => page.evaluate(DESCRIBE);

// True once the active element reads `want` (focus moves after a refetch, so it is polled); false after the wait.
async function activeIs(page, want) {
  try {
    await page.waitForFunction(`${DESCRIBE} === ${JSON.stringify(want)}`, undefined, { timeout: 6000 });
    return true;
  } catch {
    return false;
  }
}

async function ownerPage(w, trip, h = 900) {
  const ctx = await newCtx('owner@x.y', { viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await openTrip(page, trip);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent?.startsWith('Editing'));
  // Layout checks measure computed sizes, so every stylesheet must be applied first (an unstyled page once measured
  // a 53px svg in the 320 phase).
  await page.waitForFunction(
    () => document.styleSheets.length > 0 && [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => l.sheet),
  );
  return { ctx, page };
}

const editBtn = (page, title) => page.locator(`button.cardedit[aria-label="Edit ${title}"]`);
const submit = (page) => page.locator('.dialog button[type="submit"]').click();
const waitClosed = (page) => page.waitForSelector('.dialog', { state: 'detached' });
const dialogBtn = (page, name) => page.locator('.dialog').getByRole('button', { name, exact: true });

async function openAdd(page) {
  await page.getByRole('button', { name: 'Add item', exact: true }).click();
  await page.waitForSelector('.dialog');
}

async function openEdit(page, title) {
  await editBtn(page, title).click();
  await page.waitForSelector('.dialog');
}

// Edits the title of an existing card and saves it; true when the saved message reached the page region.
async function saveEdit(page, from, to) {
  await openEdit(page, from);
  await page.fill('#item-title', to);
  await submit(page);
  await waitClosed(page);
  return hasNotice(page, `Saved ${to}.`);
}

// The dialog and the page both fit the width.
const dialogFits = (page) =>
  page.evaluate(() => {
    const d = document.querySelector('.dialog');
    return d !== null && d.scrollWidth <= d.clientWidth && document.documentElement.scrollWidth <= window.innerWidth;
  });

// Closes a dialog that holds typed or changed input: Cancel, then Discard on the prompt.
async function discardClose(page) {
  await dialogBtn(page, 'Cancel').click();
  if ((await page.locator('.dialog [role="group"][aria-label="Discard changes?"]').count()) > 0) {
    await dialogBtn(page, 'Discard').click();
  }
  await waitClosed(page);
}

function closeRec(name, ctx) {
  rec(`${name}: no CSP violation`, ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
}

// Ends a scenario's browser context, recording the CSP result first.
async function done(name, ctx) {
  closeRec(name, ctx);
  await ctx.close();
}

// ---- scenarios ----------------------------------------------------------------------------------------------------

second = await newCtx('editor@x.y');

// Add from the header, edit and save, and the discard prompt, on the Editing trip.
async function addEditDiscard(w) {
  const tag = `${engine} ${w}`;
  const { ctx, page } = await ownerPage(w, info.edit);
  try {
    const title = `New plan ${tag}`;
    await openAdd(page);
    rec(`${w} add: the dialog is the Add item form`, (await page.locator('.dialog h2').innerText()) === 'Add item');
    await page.fill('#item-title', title);
    await page.fill('#item-start-date', DAY);
    await submit(page);
    await waitClosed(page);
    rec(`${w} add: the page message names the new plan`, await hasNotice(page, `Added ${title}.`));
    rec(`${w} add: the plan is on the timeline and on the server`, (await editBtn(page, title).count()) === 1 && (await serverHas(info.edit, title)));

    const renamed = `${title} v2`;
    rec(`${w} edit: saving shows the saved message`, await saveEdit(page, title, renamed));
    rec(`${w} edit: focus returns to the card's Edit button`, await activeIs(page, `Edit ${renamed}`), await active(page));
    rec(`${w} edit: the server holds the new title`, await serverHas(info.edit, renamed));

    // The discard prompt appears only after typing, and declining keeps the input.
    await openEdit(page, renamed);
    await page.keyboard.press('Escape');
    const promptShown = await page.locator('.dialog [role="group"][aria-label="Discard changes?"]').count();
    await waitClosed(page);
    rec(`${w} discard: Escape on an untouched dialog closes it without a prompt`, promptShown === 0 && (await page.locator('.dialog').count()) === 0);
    await openEdit(page, renamed);
    await page.fill('#item-title', `${renamed} typed`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
    rec(`${w} discard: Escape after typing shows the prompt with focus on Keep editing`, (await stop(page)) === 'button|Keep editing');
    await dialogBtn(page, 'Keep editing').click();
    rec(`${w} discard: Keep editing leaves the typed title in the form`, (await page.inputValue('#item-title')) === `${renamed} typed`);
    await dialogBtn(page, 'Cancel').click();
    await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
    await dialogBtn(page, 'Discard').click();
    await waitClosed(page);
    rec(`${w} discard: Discard closes without saving`, (await editBtn(page, renamed).count()) === 1 && (await serverHas(info.edit, renamed)));
    rec(`${w} discard: focus is back on the card's Edit button`, await activeIs(page, `Edit ${renamed}`), await active(page));
  } finally {
    await done(`${w} add-edit-discard`, ctx);
  }
}

// A conflict made by the second session's PUT: the typed title survives and Keep mine saves it.
async function conflict(w) {
  const tag = `${engine} ${w}`;
  const base = `Conflict ${tag}`;
  const it = await createItem(info.edit, base);
  const { ctx, page } = await ownerPage(w, info.edit);
  try {
    await openEdit(page, base);
    await page.fill('#item-title', `Mine ${tag}`);
    const put = await api(second, 'PUT', itemPath(info.edit, it.id), { ...itemBody(`Theirs ${tag}`, DAY), version: it.version });
    rec(`${w} conflict: the second session's PUT is accepted`, put.status === 200, `status ${put.status}`);
    await submit(page);
    await page.waitForSelector('.dialog h3');
    rec(`${w} conflict: the view names the situation and takes focus`, (await stop(page)) === 'h3|Changed by someone else', await stop(page));
    const alertText = await page.locator('#item-alert').innerText();
    rec(`${w} conflict: the alert slot carries the instruction`, alertText.includes('Keep mine to save them over theirs'), alertText.slice(0, 80));
    const diff = (await page.locator('table.compare tr.diff').allInnerTexts()).join(' | ');
    rec(`${w} conflict: the compare table shows the changed title, theirs and the typed one`, diff.includes(`Mine ${tag}`) && diff.includes(`Theirs ${tag}`), diff.slice(0, 120));
    rec(`${w} conflict: the wide dialog fits the width`, await dialogFits(page));
    await dialogBtn(page, 'Keep mine').click();
    await waitClosed(page);
    rec(`${w} conflict: Keep mine saves the typed title`, (await hasNotice(page, `Saved Mine ${tag}.`)) && (await serverHas(info.edit, `Mine ${tag}`)));
  } finally {
    await done(`${w} conflict`, ctx);
  }
}

// A deletion made by the second session's DELETE: both choices are offered, Keep mine re-creates, Use theirs closes.
async function deletedElsewhere(w) {
  const tag = `${engine} ${w}`;
  const keep = await createItem(info.edit, `Gone keep ${tag}`);
  const drop = await createItem(info.edit, `Gone drop ${tag}`);
  const { ctx, page } = await ownerPage(w, info.edit);
  try {
    await openEdit(page, `Gone keep ${tag}`);
    await page.fill('#item-title', `Gone mine ${tag}`);
    const del = await api(second, 'DELETE', itemPath(info.edit, keep.id), { version: keep.version });
    rec(`${w} deleted: the second session's DELETE is accepted`, del.status === 204, `status ${del.status}`);
    await submit(page);
    await page.waitForSelector('.dialog h3');
    rec(`${w} deleted: the view names the situation`, (await stop(page)) === 'h3|Deleted by someone else', await stop(page));
    rec(
      `${w} deleted: both choices are offered`,
      (await dialogBtn(page, 'Keep mine').count()) === 1 && (await dialogBtn(page, 'Use theirs').count()) === 1,
    );
    const alertText = await page.locator('#item-alert').innerText();
    rec(`${w} deleted: the alert slot carries the instruction`, alertText.includes('Keep mine to add it again'), alertText.slice(0, 80));
    // Keep mine re-creates the plan: wait for the create's answer itself (a swallowed click or a slow server then fails
    // here by name, not as a 20 s wait for the dialog to detach), then for the dialog to go away and the list refresh.
    const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/trips/${info.edit}/items`));
    await dialogBtn(page, 'Keep mine').click();
    await created;
    await waitClosed(page);
    rec(`${w} deleted: Keep mine adds the plan again`, (await hasNotice(page, `Added Gone mine ${tag} again.`)) && (await serverHas(info.edit, `Gone mine ${tag}`)));

    await openEdit(page, `Gone drop ${tag}`);
    await page.fill('#item-title', `Gone typed ${tag}`);
    const del2 = await api(second, 'DELETE', itemPath(info.edit, drop.id), { version: drop.version });
    rec(`${w} deleted: the second DELETE is accepted`, del2.status === 204, `status ${del2.status}`);
    await submit(page);
    await page.waitForSelector('.dialog h3');
    await dialogBtn(page, 'Use theirs').click();
    await waitClosed(page);
    rec(`${w} deleted: Use theirs closes and says it was deleted by someone else`, await hasNotice(page, `Gone drop ${tag} was deleted by someone else.`));
    rec(`${w} deleted: Use theirs leaves the typed title unsaved and focus on the day heading`, !(await serverHas(info.edit, `Gone typed ${tag}`)) && (await activeIs(page, `h3:${DAY}`)), await active(page));
  } finally {
    await done(`${w} deleted`, ctx);
  }
}

// Delete from the dialog lands focus on the day heading.
async function deleteFromDialog(w) {
  const tag = `${engine} ${w}`;
  const title = `Del ${tag}`;
  await createItem(info.edit, title);
  const { ctx, page } = await ownerPage(w, info.edit);
  try {
    await openEdit(page, title);
    await dialogBtn(page, 'Delete item…').click();
    await page.waitForSelector('#item-del-p');
    rec(`${w} delete: the confirm names the plan`, (await page.locator('.dialog h2').innerText()) === `Delete ${title}?`);
    await dialogBtn(page, 'Delete item').click();
    await waitClosed(page);
    rec(`${w} delete: the page message says it was deleted`, await hasNotice(page, `Deleted ${title}.`));
    rec(`${w} delete: focus lands on the day heading`, await activeIs(page, `h3:${DAY}`), await active(page));
    rec(`${w} delete: the plan is gone from the server`, !(await serverHas(info.edit, title)));
  } finally {
    await done(`${w} delete`, ctx);
  }
}

// The empty trip: add from the empty-state button, and deleting the last item lands focus on that button.
async function emptyTrip(w) {
  const tag = `${engine} ${w}`;
  await deleteItems(info.editEmpty);
  const ctx = await newCtx('owner@x.y', { viewport: { width: w, height: 900 } });
  try {
    const page = await ctx.newPage();
    await openTrip(page, info.editEmpty);
    await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Editing empty');
    rec(
      `${w} empty: the empty state shows its Add item button above the day headings and the Anytime section`,
      (await page.locator('[data-empty-add]').count()) === 1 &&
        (await page.locator('h3[data-day]').count()) > 0 &&
        (await page.locator('section.anytime').count()) === 1,
    );
    const emptyAdd = await buttonIconSane(page.locator('[data-empty-add]'));
    rec(`${w} empty: the empty-state Add item button and its icon are normal-sized`, emptyAdd.ok, emptyAdd.text);
    const title = `First ${tag}`;
    await page.locator('[data-empty-add]').click();
    await page.waitForSelector('.dialog');
    await page.fill('#item-title', title);
    await page.fill('#item-start-date', '2027-07-02');
    await submit(page);
    await waitClosed(page);
    rec(`${w} empty: the first plan is added and shown`, (await hasNotice(page, `Added ${title}.`)) && (await editBtn(page, title).count()) === 1);
    await openEdit(page, title);
    await dialogBtn(page, 'Delete item…').click();
    await dialogBtn(page, 'Delete item').click();
    await waitClosed(page);
    rec(`${w} empty: deleting the last plan shows the empty state again`, (await hasNotice(page, `Deleted ${title}.`)) && (await page.locator('[data-empty-add]').count()) === 1);
    rec(`${w} empty: focus lands on the empty-state button`, await activeIs(page, 'empty-add'), await active(page));
  } finally {
    await done(`${w} empty`, ctx);
    await deleteItems(info.editEmpty);
  }
}

// A deep save: the focus target is in view, the message is in the region and focus did not move into the region.
async function deepSave(w) {
  const tag = `${engine} ${w}`;
  const mine = (t) => t.startsWith(`Fill ${tag}`) || t.startsWith(`Deep ${tag}`);
  const target = `Deep ${tag}`;
  const days = ['2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', '2027-05-06'];
  for (let i = 0; i < 16; i++) await createItem(info.edit, `Fill ${tag} ${i}`, days[i % days.length]);
  await createItem(info.edit, target, '2027-05-07');
  const { ctx, page } = await ownerPage(w, info.edit, 700);
  try {
    rec(`${w} deep: the timeline is taller than the window`, await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight * 2));
    const saved = await saveEdit(page, target, `${target} v2`);
    rec(`${w} deep: the saved message is in the page region`, saved);
    rec(`${w} deep: focus is on the card's Edit button`, await activeIs(page, `Edit ${target} v2`), await active(page));
    const geom = await page.evaluate(() => {
      const a = document.activeElement;
      const r = a.getBoundingClientRect();
      // Not under the fixed bottom tab bar or a sticky head either: the element at its centre is the element itself.
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      const visible = hit !== null && (hit === a || a.contains(hit));
      return { inView: r.top >= 0 && r.bottom <= window.innerHeight && visible, inRegion: a.closest('section.notices') !== null, top: Math.round(r.top), bottom: Math.round(r.bottom), h: window.innerHeight, y: Math.round(window.scrollY) };
    });
    rec(`${w} deep: the focus target is inside the window`, geom.inView, JSON.stringify(geom));
    rec(`${w} deep: focus did not move into the region`, !geom.inRegion);
  } finally {
    await done(`${w} deep`, ctx);
    await deleteItems(info.edit, mine);
  }
}

// The trips list: after an outcome focus is on the row's Edit button or the heading, and the region sits within the first
// window height (right under the heading) even for a long list.
async function tripsList(w) {
  const tag = `${engine} ${w}`;
  const lister = await newCtx(`lister-${engine}-${w}@x.y`, { viewport: { width: w, height: 600 } });
  try {
    let lastId = 0;
    for (let n = 1; n <= 12; n++) {
      const d = String(n).padStart(2, '0');
      const e = String(n + 1).padStart(2, '0');
      const r = await api(lister, 'POST', '/api/trips', { name: `List ${tag} ${n}`, start_date: `2030-01-${d}`, end_date: `2030-01-${e}`, time_zone: 'Europe/Lisbon' });
      if (r.status !== 201) throw new Error(`create trip ${n}: status ${r.status}`);
      lastId = r.json.trip.id;
    }
    const page = await lister.newPage();
    await page.goto(`${BASE}/#/trips`);
    await page.waitForSelector('ul.trips li');
    rec(`${w} list: the list is taller than the window`, await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight));
    await page.locator(`button[data-edit="${lastId}"]`).click();
    await page.waitForSelector('.dialog');
    await page.fill('#trip-name', `List ${tag} 9 v2`);
    await submit(page);
    await waitClosed(page);
    await page.locator('section.notices').waitFor();
    const focusOk = (await activeIs(page, `row-edit:${lastId}`)) || (await activeIs(page, 'h2'));
    rec(`${w} list: focus is on the row's Edit button or the list heading`, focusOk, await active(page));
    const region = await page.evaluate(() => {
      const r = document.querySelector('section.notices').getBoundingClientRect();
      return { bottom: r.bottom + window.scrollY, inWindow: r.bottom + window.scrollY <= window.innerHeight, text: document.querySelector('section.notices').textContent.length };
    });
    rec(`${w} list: the message region sits within the window height`, region.inWindow, `bottom ${Math.round(region.bottom)} of 600`);
    rec(`${w} list: the region holds the outcome message`, region.text > 0);
    closeRec(`${w} list`, lister);
  } finally {
    await lister.close();
  }
}

// A button carrying an icon stays a normal button: under 4rem tall and its svg no larger than 1.5rem (an unsized svg once
// filled the whole button).
async function buttonIconSane(locator) {
  // The measurement is retried for up to 3 s: under host load it once ran before the stylesheet's rules applied
  // (button 77px, svg 53px, the unstyled sizes) although the link's sheet existed; a real layout bug still fails.
  let last = await measureButtonIcon(locator);
  for (let i = 0; i < 20 && !last.ok; i++) {
    await new Promise((r) => setTimeout(r, 150));
    last = await measureButtonIcon(locator);
  }
  return last;
}

async function measureButtonIcon(locator) {
  return locator.evaluate((b) => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const s = b.querySelector('svg');
    if (!s) return { ok: false, text: 'no svg' };
    const bh = b.getBoundingClientRect().height;
    const sr = s.getBoundingClientRect();
    return { ok: bh < 4 * rem && sr.width <= 1.5 * rem && sr.height <= 1.5 * rem, text: `button h ${Math.round(bh)}px, svg ${Math.round(sr.width)}x${Math.round(sr.height)}px` };
  });
}

// Phone-width dialogs fit; the card's Edit button and a wrapped title stay inside the width.
async function narrowLayout(w) {
  const tag = `${engine} ${w}`;
  const long = `Wrap ${tag} ${'plan'.repeat(12)} and some more words to wrap`;
  await createItem(info.edit, long, '2027-05-06');
  const base = `Narrow ${tag}`;
  await createItem(info.edit, base, '2027-05-06');
  const { ctx, page } = await ownerPage(w, info.edit, 700);
  try {
    rec(`${w} narrow: no horizontal scroll with a long title on the timeline`, await noHScroll(page));
    const addItem = await buttonIconSane(page.locator('.tripactions button.primary'));
    rec(`${w} narrow: the header Add item button and its icon are normal-sized`, addItem.ok, addItem.text);
    rec(
      `${w} narrow: the long card's Edit button is inside the width`,
      await page.evaluate((t) => {
        const b = document.querySelector(`button.cardedit[aria-label="Edit ${t}"]`);
        const r = b.getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth;
      }, long),
    );
    await openAdd(page);
    rec(`${w} narrow: the Add item dialog fits`, await dialogFits(page));
    await page.locator('.dialog label.pickopt', { hasText: 'Travel' }).click();
    rec(`${w} narrow: the travel form (two zones) fits`, await dialogFits(page));
    await discardClose(page);
    await openEdit(page, long);
    rec(`${w} narrow: the edit dialog for the long title fits`, await dialogFits(page));
    await dialogBtn(page, 'Cancel').click();
    await waitClosed(page);
    await page.getByRole('button', { name: 'Types', exact: true }).click();
    await page.waitForSelector('.dialog');
    rec(`${w} narrow: the Types list fits`, await dialogFits(page));
    const addType = await buttonIconSane(page.locator('.dialog button:has-text("Add type")'));
    rec(`${w} narrow: the Add type button and its icon are normal-sized`, addType.ok, addType.text);
    await page.locator('.dialog button:has-text("Add type")').click();
    await page.waitForSelector('#type-name');
    rec(`${w} narrow: the type editor with icon and colour pickers fits`, await dialogFits(page));
    await dialogBtn(page, 'Cancel').click();
    await dialogBtn(page, 'Done').click();
    await waitClosed(page);

    if (w === NARROW) {
      // Three outcomes stack three messages; the region must stay in the flow and clear of what has focus.
      let ok = true;
      const names = [base, `${base} 1`, `${base} 2`, `${base} 3`];
      for (let i = 0; i < 3; i++) ok = (await saveEdit(page, names[i], names[i + 1])) && ok;
      rec(`${w} narrow: three saves post three messages`, ok);
      const g = await page.evaluate(() => {
        const s = document.querySelector('section.notices');
        const r = s.getBoundingClientRect();
        const a = document.activeElement;
        const ar = a.getBoundingClientRect();
        return {
          pos: getComputedStyle(s).position,
          n: s.querySelectorAll('.notice').length,
          overlap: r.left < ar.right && ar.left < r.right && r.top < ar.bottom && ar.top < r.bottom,
        };
      });
      rec(`${w} narrow: the region is static or relative`, g.pos === 'static' || g.pos === 'relative', g.pos);
      rec(`${w} narrow: the region shows all three messages`, g.n === 3, `${g.n}`);
      rec(`${w} narrow: the region does not overlap the focused element`, !g.overlap);
      const head = await page.evaluate(() => {
        const h = document.querySelector('h3[data-day]');
        h.focus();
        const r = document.querySelector('section.notices').getBoundingClientRect();
        const hr = h.getBoundingClientRect();
        return document.activeElement === h && !(r.left < hr.right && hr.left < r.right && r.top < hr.bottom && hr.top < r.bottom);
      });
      rec(`${w} narrow: the region does not overlap a focused day heading`, head);
      const h = await page.evaluate(() => document.querySelector('button.cardedit').getBoundingClientRect().height);
      rec(`${w} narrow: the first card's Edit button is at least 44 px tall`, h >= 44, `${h}`);
    }
  } finally {
    await done(`${w} narrow`, ctx);
    await deleteItems(info.edit, (t) => t.startsWith(`Narrow ${tag}`) || t.startsWith(`Wrap ${tag}`));
  }
}

// Keyboard only: Tab to a card's Edit, Enter, change the title, Enter to save, focus returns to that Edit button.
async function keyboardOnly() {
  const tag = `${engine} ${WIDE}`;
  const title = `Kbd ${tag}`;
  await createItem(info.edit, title);
  const { ctx, page } = await ownerPage(WIDE, info.edit);
  try {
    let found = false;
    for (let i = 0; i < 200 && !found; i++) {
      await page.keyboard.press('Tab');
      found = (await active(page)) === `Edit ${title}`;
    }
    rec('keyboard: Tab reaches the card\'s Edit button', found);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: Enter opens the edit dialog with focus in the title', (await page.evaluate(() => document.activeElement?.id)) === 'item-title');
    await page.keyboard.press('End');
    await page.keyboard.type(' typed');
    await page.keyboard.press('Enter');
    await waitClosed(page);
    rec('keyboard: Enter saves and the message reaches the region', await hasNotice(page, `Saved ${title} typed.`));
    rec('keyboard: focus returns to that Edit button', await activeIs(page, `Edit ${title} typed`), await active(page));
  } finally {
    await done('keyboard', ctx);
    await deleteItems(info.edit, (t) => t.startsWith(`Kbd ${tag}`));
  }
}

// The type manager: add a type, an in-use type cannot be deleted (the refusal names the plan), delete the new type.
async function typeManager() {
  const tag = `${engine} ${WIDE}`;
  const name = `Type ${tag}`;
  const { ctx, page } = await ownerPage(WIDE, info.edit);
  try {
    await page.getByRole('button', { name: 'Types', exact: true }).click();
    await page.waitForSelector('.dialog');
    rec('types: the list shows the seeded custom type', (await page.locator('.typelist').innerText()).includes('Photo walk'));
    await page.locator('.dialog button:has-text("Add type")').click();
    await page.waitForSelector('#type-name');
    await page.fill('#type-name', name);
    await submit(page);
    await page.waitForSelector('.typelist li:has-text("' + name + '")');
    rec('types: the new type is in the list and the slot says so', (await page.locator('#type-alert').innerText()).includes(`Added type ${name}.`) || (await page.waitForFunction((n) => document.querySelector('#type-alert')?.textContent?.includes(`Added type ${n}.`), name).then(() => true)));

    await page.locator('button[aria-label="Edit Photo walk"]').click();
    await page.waitForSelector('#type-name');
    await dialogBtn(page, 'Delete type…').click();
    await page.waitForSelector('#types-del-p');
    await dialogBtn(page, 'Delete type').click();
    await page.waitForSelector('#type-strand');
    const strand = await page.locator('#type-strand').innerText();
    rec('types: deleting an in-use type is refused and names the plan', strand.includes('Edit sunset photo walk'), strand.slice(0, 80));
    rec('types: the refusal text says how many plans use it', (await page.locator('#type-alert').innerText()).includes('1 plan uses this type'));
    await dialogBtn(page, 'Cancel').click();
    await dialogBtn(page, 'Cancel').click();
    await page.waitForSelector('.typelist');
    rec('types: the in-use type is still listed', (await page.locator('.typelist').innerText()).includes('Photo walk'));

    await page.locator(`button[aria-label="Edit ${name}"]`).click();
    await page.waitForSelector('#type-name');
    await dialogBtn(page, 'Delete type…').click();
    await dialogBtn(page, 'Delete type').click();
    await page.waitForSelector('.typelist');
    rec('types: an unused type deletes', (await page.locator(`button[aria-label="Edit ${name}"]`).count()) === 0);
    await dialogBtn(page, 'Done').click();
    await waitClosed(page);
  } finally {
    await done('types', ctx);
  }
}

// Focus ring and size of the radio pills and icon tiles: Tab onto the radio input, then read its adjacent span.
const radioFace = (page) =>
  page.evaluate(() => {
    const i = document.activeElement;
    if (!(i instanceof HTMLInputElement) || i.type !== 'radio') return null;
    const s = i.nextElementSibling;
    const cs = getComputedStyle(s);
    return { focusVisible: i.matches(':focus-visible'), style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), height: s.getBoundingClientRect().height, tile: s.classList.contains('tile') };
  });

async function tabToRadio(page) {
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press('Tab');
    const f = await radioFace(page);
    if (f !== null) return f;
  }
  return null;
}

async function focusRing() {
  const { ctx, page } = await ownerPage(PHONE, info.edit);
  try {
    await openAdd(page);
    const pill = await tabToRadio(page);
    rec('ring: Tab reaches a radio pill in the item dialog', pill !== null && pill.focusVisible);
    rec('ring: the focused pill has an outline of at least 2px', pill !== null && pill.style !== 'none' && pill.width >= 2, JSON.stringify(pill));
    rec('ring: the pill is at least 44 px tall', pill !== null && pill.height >= 44, `${pill?.height}`);
    await discardClose(page).catch(async () => {
      await page.keyboard.press('Escape');
      await waitClosed(page);
    });

    await page.getByRole('button', { name: 'Types', exact: true }).click();
    await page.waitForSelector('.dialog');
    await page.locator('.dialog button:has-text("Add type")').click();
    await page.waitForSelector('#type-name');
    const tile = await tabToRadio(page);
    rec('ring: Tab reaches an icon tile in the types dialog', tile !== null && tile.focusVisible && tile.tile);
    rec('ring: the focused tile has an outline of at least 2px', tile !== null && tile.style !== 'none' && tile.width >= 2, JSON.stringify(tile));
    rec('ring: the tile is at least 44 px tall', tile !== null && tile.height >= 44, `${tile?.height}`);
  } finally {
    await done('ring', ctx);
  }
}

// A viewer sees the timeline and no editing controls.
async function viewer() {
  const ctx = await newCtx('viewer@x.y', { viewport: { width: WIDE, height: 900 } });
  try {
    const page = await ctx.newPage();
    await openTrip(page, info.edit);
    await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Editing');
    rec('viewer: the timeline is shown', (await page.locator('.day').count()) > 0);
    rec(
      'viewer: no Add item, Types, Edit trip or card Edit buttons',
      (await page.getByRole('button', { name: 'Add item', exact: true }).count()) === 0 &&
        (await page.getByRole('button', { name: 'Types', exact: true }).count()) === 0 &&
        (await page.getByRole('button', { name: 'Edit trip', exact: true }).count()) === 0 &&
        (await page.locator('.cardedit').count()) === 0,
    );
    rec('viewer: the editor persona does see the controls', await (async () => {
      const p = await second.newPage();
      await openTrip(p, info.edit);
      const n = (await p.getByRole('button', { name: 'Add item', exact: true }).count()) + (await p.locator('.cardedit').count());
      await p.close();
      return n > 1;
    })());
  } finally {
    await done('viewer', ctx);
  }
}

try {
  for (const w of [WIDE, PHONE]) {
    await step(`add-edit-discard ${w}`, () => addEditDiscard(w));
    await step(`conflict ${w}`, () => conflict(w));
    await step(`deleted ${w}`, () => deletedElsewhere(w));
    await step(`delete ${w}`, () => deleteFromDialog(w));
    await step(`empty ${w}`, () => emptyTrip(w));
    await step(`deep ${w}`, () => deepSave(w));
    await step(`list ${w}`, () => tripsList(w));
    await step(`narrow ${w}`, () => narrowLayout(w));
  }
  await step('narrow 320', () => narrowLayout(NARROW));
  await step('keyboard-only', keyboardOnly);
  await step('types', typeManager);
  await step('ring', focusRing);
  await step('viewer', viewer);
} finally {
  await second.close();
}

await finish();
