// Real-browser test of Trips sharing and access changes, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh after editor.test.mjs, in the same engine container, against the same Go harness
// (TestBrowserHarness in internal/app): the real handler and the real CSP over a fake store. Never the live site.
//
// The harness and its store live for the whole script run (every engine, width and rerun), so each scenario first restores
// the "Sharing" trip's people through the API (owner@x.y owns, editor@x.y edits, viewer@x.y views, nobody else) and
// restores them again in a finally; every item a scenario needs is created by the owner session with a title unique to the
// engine and width and deleted afterwards. The draft trip is only read.
//
// Env: see kit.mjs (RUN_TIMEOUT_MS defaults to 120000 here). The ready file carries {"port":N,"share":id,"shareDraft":id,...}.
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { createKit } from './kit.mjs';

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 237;
const { engine, info, BASE, tripUrl, log, rec, step, newCtx, noHScroll, stop, api, hasNotice, finish } = await createKit({
  runTimeoutMs: 120000,
  expectedMinChecks: EXPECTED_MIN_CHECKS,
});

const WIDE = 1280;
const PHONE = 420;
const NARROW = 320;
const DAY = '2027-05-04';
const OWNER = 'owner@x.y';
const BASE_PEOPLE = { 'editor@x.y': 'editor', 'viewer@x.y': 'viewer' };

// The two texts the dialogs show when access changes (messages.ts), spelled out so a wording change fails here.
const VIEW_ONLY_REASON = "You can now only view this trip, add ideas, say you're in and tick to-dos, so this change can't be saved. Your text is still here to copy.";
const LOST_REASON = "This trip is no longer shared with you, so this change can't be saved. Your text is still here to copy. Closing goes back to your trips.";
const LOST_NOTICE = 'This trip is no longer shared with you.';
const DRAFT_WHY = "A draft can't be shared. Share it once it's a trip.";

let owner;

// ---- the owner session: plain API calls that set the trip up and change people's access ---------------------------------

const membersPath = (trip) => `/api/trips/${trip}/members`;
const itemsPath = (trip) => `/api/trips/${trip}/items`;

async function tripView(trip) {
  const r = await api(owner, 'GET', `/api/trips/${trip}/view`);
  if (r.status !== 200) throw new Error(`view of trip ${trip}: status ${r.status}`);
  return r.json;
}

const peopleOf = async (trip) => (await tripView(trip)).members;

// Puts the Sharing trip's people back to owner, editor (editor) and viewer (viewer) and nobody else.
async function restore() {
  const trip = info.share;
  for (const m of await peopleOf(trip)) {
    if (m.role === 'owner' || BASE_PEOPLE[m.email] === m.role) continue;
    const r = BASE_PEOPLE[m.email] === undefined
      ? await api(owner, 'DELETE', membersPath(trip), { email: m.email })
      : await api(owner, 'PUT', membersPath(trip), { email: m.email, role: BASE_PEOPLE[m.email] });
    if (r.status !== 200) throw new Error(`restore ${m.email}: status ${r.status}`);
  }
  const have = new Set((await peopleOf(trip)).map((m) => m.email));
  for (const [email, role] of Object.entries(BASE_PEOPLE)) {
    if (have.has(email)) continue;
    const r = await api(owner, 'POST', membersPath(trip), { email, role });
    if (r.status !== 201) throw new Error(`restore add ${email}: status ${r.status}`);
  }
}

// Adds `n` viewers named fill<i>@x.y (the owner, editor and viewer make the 30-person trip with n = 27).
async function addMany(n) {
  for (let i = 1; i <= n; i++) {
    const r = await api(owner, 'POST', membersPath(info.share), { email: `fill${String(i).padStart(2, '0')}@x.y`, role: 'viewer' });
    if (r.status !== 201) throw new Error(`add fill${i}: status ${r.status}`);
  }
}

function itemBody(title) {
  return {
    type: 'activity', custom_type_id: null, title, start_date: DAY, start_time: null, slot: null, time_zone: 'Europe/Lisbon',
    end_date: null, end_time: null, end_time_zone: null, confirmation_number: '', address: '', link: '', cost: '', notes: '',
  };
}

async function createItem(title) {
  const r = await api(owner, 'POST', itemsPath(info.share), itemBody(title));
  if (r.status !== 201) throw new Error(`create item ${title}: status ${r.status}`);
  return r.json.item;
}

async function deleteItems(match) {
  for (const it of (await tripView(info.share)).items) {
    if (!match(it.title)) continue;
    const r = await api(owner, 'DELETE', `${itemsPath(info.share)}/${it.id}`, { version: it.version });
    if (r.status !== 204 && r.status !== 410) throw new Error(`delete item ${it.title}: status ${r.status}`);
  }
}

const roleOnServer = async (email) => (await peopleOf(info.share)).find((m) => m.email === email)?.role ?? 'none';

// ---- page helpers -------------------------------------------------------------------------------------------------

// Loads a trip and waits for its body (the day list or the empty state). A page loaded right after a membership change
// can miss its first trip read (the viewer 1280 step once timed out here for 20 s with nothing rendered), so a load that
// shows no body within 6 s is reloaded, up to 3 loads, each retry logged; a trip that never renders still fails.
async function openTripReady(page, trip) {
  for (let attempt = 1; ; attempt++) {
    await page.goto(tripUrl(trip));
    try {
      await page.waitForSelector('ol.days, .emptystate', { timeout: 6000 });
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      log(`trip ${trip} showed no body within 6s (load ${attempt} of 3); reloading`);
    }
  }
}

// Opens a trip as `email` at width `w` and waits for its heading and every stylesheet (layout checks measure computed sizes).
async function personPage(email, w, trip, name, h = 900) {
  const ctx = await newCtx(email, { viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await openTripReady(page, trip);
  await page.waitForFunction((n) => document.querySelector('h2')?.textContent === n, name);
  await page.waitForFunction(
    () => document.styleSheets.length > 0 && [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => l.sheet),
  );
  return { ctx, page };
}

const submit = (page) => page.locator('.dialog button[type="submit"]').click();
const waitClosed = (page) => page.waitForSelector('.dialog', { state: 'detached' });
const dialogBtn = (page, name) => page.locator('.dialog').getByRole('button', { name, exact: true });
const shareBtn = (page) => page.getByRole('button', { name: 'Share', exact: true });
const editBtn = (page, title) => page.locator(`button.cardedit[aria-label="Edit ${title}"]`);

// A click that lands while the trip page is still re-rendering from its first load can be swallowed (the card is replaced
// under the click), which once left the 20 s dialog wait to time out. Click again when no dialog opened within 5 s.
async function openEdit(page, title) {
  for (let attempt = 1; ; attempt++) {
    await editBtn(page, title).click();
    try {
      await page.waitForSelector('.dialog', { timeout: 5000 });
      return;
    } catch (err) {
      if (attempt === 4) throw err;
    }
  }
}

async function openShare(page) {
  await shareBtn(page).click();
  await page.waitForSelector('.dialog');
  await page.waitForFunction(() => document.activeElement?.id === 'share-email');
}

// True once the dialog's alert slot holds exactly `text`.
async function slotIs(page, text) {
  try {
    await page.waitForFunction((t) => document.getElementById('share-alert')?.textContent === t, text, { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

// True once the person's row is in (want = true) or out of the dialog's people list.
async function rowIs(page, email, want) {
  try {
    await page.waitForFunction(
      ([e, w]) => (document.querySelector(`.dialog button[aria-label="Remove ${e}"]`) !== null) === w,
      [email, want],
      { timeout: 8000 },
    );
    return true;
  } catch {
    return false;
  }
}

// The remove confirm is up and settled: its Cancel holds focus (the prompt's focus-driven scroll of the people list is done),
// so the buttons no longer move and a click aimed at Yes lands on it.
async function confirmUp(page) {
  await page.waitForSelector('.dialog [role="group"]');
  await page.waitForFunction(() => document.activeElement?.closest('.dialog [role="group"]') != null && document.activeElement?.textContent === 'Cancel');
}

// The dialog and the page both fit the width.
const dialogFits = (page) =>
  page.evaluate(() => {
    const d = document.querySelector('.dialog');
    return d !== null && d.scrollWidth <= d.clientWidth && document.documentElement.scrollWidth <= window.innerWidth;
  });

const ariaLabelOfActive = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');

function closeRec(name, ctx) {
  rec(`${name}: no CSP violation`, ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
}

async function done(name, ctx) {
  closeRec(name, ctx);
  await ctx.close();
}

// ---- scenarios ----------------------------------------------------------------------------------------------------

owner = await newCtx(OWNER);

// The owner adds a person from the combobox and by typing, changes a role and removes with the confirm.
async function ownerFlows(w) {
  await restore();
  const { ctx, page } = await personPage(OWNER, w, info.share, 'Sharing');
  const picked = 'pat.combo@x.y';
  const typed = `typed.${w}@x.y`;
  try {
    await openShare(page);
    rec(`${w} share: the dialog is named for the trip`, (await page.locator('.dialog h2').innerText()) === 'Share Sharing');
    rec(`${w} share: the dialog fits the width`, await dialogFits(page));

    await page.fill('#share-email', 'pat.c');
    await page.waitForSelector(`[role="option"]:has-text("${picked}")`);
    rec(`${w} share: the member search offers the person`, (await page.locator('[role="option"]').count()) === 1);
    await page.locator(`[role="option"]:has-text("${picked}")`).click();
    rec(`${w} share: picking a suggestion fills the field`, (await page.inputValue('#share-email')) === picked);
    await submit(page);
    rec(`${w} share: the picked person is in the list`, await rowIs(page, picked, true));
    rec(`${w} share: the slot says who it was shared with`, await slotIs(page, `Shared with ${picked}.`));
    rec(`${w} share: the server holds them as a viewer`, (await roleOnServer(picked)) === 'viewer');
    rec(`${w} share: the field is empty and focused again`, (await page.inputValue('#share-email')) === '' && (await page.evaluate(() => document.activeElement?.id)) === 'share-email');

    await page.fill('#share-email', typed);
    await page.selectOption('#share-role', 'editor');
    await submit(page);
    rec(`${w} share: the typed person is in the list`, await rowIs(page, typed, true));
    rec(`${w} share: the server holds them as an editor`, (await roleOnServer(typed)) === 'editor');
    rec(`${w} share: their role select shows Editor`, (await page.locator(`select[aria-label="Role for ${typed}"]`).inputValue()) === 'editor');

    await page.selectOption(`select[aria-label="Role for ${typed}"]`, 'viewer');
    rec(`${w} role: the slot says they can only view`, await slotIs(page, `${typed} can now only view this trip, add ideas, say they're in and tick to-dos.`));
    rec(`${w} role: the server holds the new role`, (await roleOnServer(typed)) === 'viewer');

    await page.locator(`button[aria-label="Remove ${typed}"]`).click();
    await confirmUp(page);
    rec(`${w} remove: the confirm names the person`, (await page.locator('.dialog').innerText()).includes(`Remove ${typed} from this trip?`));
    await dialogBtn(page, 'Yes, remove').click();
    rec(`${w} remove: the person leaves the list`, await rowIs(page, typed, false));
    rec(`${w} remove: the slot says they were removed`, await slotIs(page, `Removed ${typed}.`));
    rec(`${w} remove: the server no longer has them`, (await roleOnServer(typed)) === 'none');
    rec(`${w} remove: focus is on the People heading`, (await page.evaluate(() => document.activeElement?.id)) === 'people-h');

    await page.locator(`button[aria-label="Remove ${picked}"]`).click();
    await confirmUp(page);
    await dialogBtn(page, 'Cancel').click();
    rec(`${w} remove: Cancel keeps the person and returns focus to their Remove`, (await roleOnServer(picked)) === 'viewer' && (await ariaLabelOfActive(page)) === `Remove ${picked}`);

    rec(`${w} share: the dialog still fits after the changes`, await dialogFits(page));
    await dialogBtn(page, 'Done').click();
    await waitClosed(page);
    const line = await page.locator('p.sharedwith').innerText();
    rec(`${w} share: the page line lists the people`, line.includes(picked) && line.includes('editor@x.y'), line);
    rec(`${w} share: no horizontal scroll`, await noHScroll(page));
  } finally {
    await done(`${w} share`, ctx);
    await restore();
  }
}

// A draft shows Share disabled with its reason and opens nothing.
async function draft(w) {
  const { ctx, page } = await personPage(OWNER, w, info.shareDraft, 'Sharing draft');
  try {
    const btn = shareBtn(page);
    rec(`${w} draft: Share is aria-disabled`, (await btn.getAttribute('aria-disabled')) === 'true');
    rec(`${w} draft: Share is described by the reason`, (await btn.getAttribute('aria-describedby')) === 'draft-why');
    rec(`${w} draft: the reason is on the page`, (await page.locator('#draft-why').innerText()) === DRAFT_WHY);
    // aria-disabled keeps the button focusable and clickable, so Playwright's own enabled check is bypassed on purpose.
    await btn.click({ force: true });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    rec(`${w} draft: pressing Share opens no dialog`, (await page.locator('.dialog').count()) === 0);
    rec(`${w} draft: no horizontal scroll`, await noHScroll(page));
  } finally {
    await done(`${w} draft`, ctx);
  }
}

// A viewer sees the trip and who shared it, and none of the write controls.
async function viewer(w) {
  const tag = `${engine} ${w}`;
  await restore();
  await createItem(`Seen ${tag}`);
  const { ctx, page } = await personPage('viewer@x.y', w, info.share, 'Sharing');
  try {
    rec(`${w} viewer: the timeline is shown`, (await page.locator('.day').count()) > 0);
    rec(
      `${w} viewer: no Share, Add item, Types, Edit trip or card Edit`,
      (await shareBtn(page).count()) === 0 &&
        (await page.getByRole('button', { name: 'Add item', exact: true }).count()) === 0 &&
        (await page.getByRole('button', { name: 'Types', exact: true }).count()) === 0 &&
        (await page.getByRole('button', { name: 'Edit trip', exact: true }).count()) === 0 &&
        (await page.locator('.cardedit').count()) === 0,
    );
    const line = await page.locator('p.sharedwith').innerText();
    rec(`${w} viewer: the page says who shared it and the role`, line.includes('Shared by owner@x.y') && line.includes('Viewer'), line);
    rec(`${w} viewer: no horizontal scroll`, await noHScroll(page));
  } finally {
    await done(`${w} viewer`, ctx);
    await deleteItems((t) => t === `Seen ${tag}`);
  }
}

// The access change under an open item dialog. `change` is the owner's API call; `after` checks what the editor sees.
async function accessChange(w, kind) {
  const tag = `${engine} ${w}`;
  const title = `${kind} ${tag}`;
  await restore();
  await deleteItems((t) => t.startsWith(title));
  await createItem(title);
  const { ctx, page } = await personPage('editor@x.y', w, info.share, 'Sharing');
  const name = `${w} ${kind}`;
  try {
    await openEdit(page, title);
    await page.fill('#item-title', `${title} typed`);
    const res =
      kind === 'downgrade'
        ? await api(owner, 'PUT', membersPath(info.share), { email: 'editor@x.y', role: 'viewer' })
        : await api(owner, 'DELETE', membersPath(info.share), { email: 'editor@x.y' });
    rec(`${name}: the owner's change is accepted`, res.status === 200, `status ${res.status}`);
    // Nothing on the editor's page knows yet: only the refused write below may reveal the change.
    rec(
      `${name}: before Save the dialog shows no reason and Save is enabled`,
      (await page.locator('.dialog p.reason').count()) === 0 &&
        (await page.locator('.dialog button[type="submit"]').getAttribute('aria-disabled')) === null,
    );
    await submit(page);
    const want = kind === 'downgrade' ? VIEW_ONLY_REASON : LOST_REASON;
    let shown = true;
    try {
      await page.waitForFunction((t) => document.querySelector('.dialog p.reason')?.textContent === t, want, { timeout: 8000 });
    } catch {
      shown = false;
    }
    rec(`${name}: the refused Save reveals the reason`, shown, shown ? '' : await page.locator('.dialog').innerText());
    const save = page.locator('.dialog button[type="submit"]');
    rec(`${name}: Save is disabled and described by the reason`, (await save.getAttribute('aria-disabled')) === 'true' && (await save.getAttribute('aria-describedby')) === 'item-alert');
    const before = (await tripView(info.share)).items.find((i) => i.title === title);
    await save.click({ force: true });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const after = (await tripView(info.share)).items.find((i) => i.title === title);
    rec(`${name}: pressing the disabled Save again writes nothing`, before !== undefined && after !== undefined && after.version === before.version);
    rec(
      `${name}: the title field is neither disabled nor read-only`,
      await page.evaluate(() => {
        const el = document.getElementById('item-title');
        return !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') === null;
      }),
    );
    await page.focus('#item-title');
    await page.keyboard.press('ControlOrMeta+a');
    const keySelected = await page.evaluate(() => {
      const el = document.getElementById('item-title');
      return el.value.slice(el.selectionStart, el.selectionEnd);
    });
    rec(`${name}: Select all with the keyboard selects the typed text`, keySelected === `${title} typed`, keySelected);
    rec(`${name}: the dialog fits the width`, await dialogFits(page));
    rec(`${name}: the slot carries the reason too`, (await page.locator('#item-alert').innerText()) === want);
    rec(`${name}: the typed text is still in the field`, (await page.inputValue('#item-title')) === `${title} typed`);
    rec(`${name}: the page is still on the trip`, new URL(page.url()).hash === `#/trips/${info.share}`, page.url());
    rec(`${name}: nothing was saved`, !(await tripView(info.share)).items.some((i) => i.title === `${title} typed`));

    if (kind === 'downgrade') {
      await dialogBtn(page, 'Cancel').click();
      // The typed text makes Cancel ask first; Discard then closes.
      await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
      await dialogBtn(page, 'Discard').click();
      await waitClosed(page);
      rec(`${name}: after closing the controls are gone`, (await page.locator('.cardedit').count()) === 0 && (await page.getByRole('button', { name: 'Add item', exact: true }).count()) === 0);
      rec(`${name}: closing keeps the trip open`, new URL(page.url()).hash === `#/trips/${info.share}`);
      rec(`${name}: discarding saved nothing`, !(await tripView(info.share)).items.some((i) => i.title === `${title} typed`));
    } else {
      const copied = await page.evaluate(() => {
        const el = document.getElementById('item-title');
        el.focus();
        el.select();
        return el.value.slice(el.selectionStart, el.selectionEnd);
      });
      rec(`${name}: the text can be selected and copied`, copied === `${title} typed`, copied);
      await dialogBtn(page, 'Close').click();
      // The typed text makes Close ask first; Discard then leaves.
      await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
      await dialogBtn(page, 'Discard').click();
      await waitClosed(page);
      await page.waitForFunction(() => location.hash === '#/trips');
      rec(`${name}: Close lands on the trips list`, new URL(page.url()).hash === '#/trips');
      rec(`${name}: the page says the trip is no longer shared`, await hasNotice(page, LOST_NOTICE));
      rec(`${name}: discarding saved nothing`, !(await tripView(info.share)).items.some((i) => i.title === `${title} typed`));
    }
  } finally {
    await done(name, ctx);
    try {
      await deleteItems((t) => t.startsWith(title));
    } finally {
      await restore();
    }
  }
}

// 320 and 30 people: the owner's line wraps, the dialog fits, the people list scrolls, the form is reachable and the
// suggestions are not clipped by the dialog.
async function thirty(w) {
  await restore();
  await addMany(27);
  const { ctx, page } = await personPage(OWNER, w, info.share, 'Sharing', 800);
  try {
    const count = (await peopleOf(info.share)).length;
    rec(`${w} thirty: the trip holds 30 people`, count === 30, `${count}`);
    const line = await page.locator('p.sharedwith').innerText();
    rec(`${w} thirty: the line shows three emails and "and 26 more"`, /^Shared with ([^,]+, ){2}[^,]+ and 26 more$/.test(line), line);
    rec(`${w} thirty: the page has no horizontal scroll`, await noHScroll(page));
    const lineFits = await page.evaluate(() => {
      const r = document.querySelector('p.sharedwith').getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth;
    });
    rec(`${w} thirty: the line is inside the width`, lineFits);

    await openShare(page);
    rec(`${w} thirty: the dialog fits the width`, await dialogFits(page));
    const scrolls = await page.evaluate(() => {
      const u = document.querySelector('ul.people');
      return { scrolls: u.scrollHeight > u.clientHeight, y: getComputedStyle(u).overflowY };
    });
    rec(`${w} thirty: the people list scrolls`, scrolls.scrolls && scrolls.y === 'auto', JSON.stringify(scrolls));
    await page.locator('#share-email').scrollIntoViewIfNeeded();
    const reach = await page.evaluate(() => {
      const i = document.getElementById('share-email').getBoundingClientRect();
      const d = document.querySelector('.dialog').getBoundingClientRect();
      return i.top >= d.top && i.bottom <= d.bottom && i.top >= 0 && i.bottom <= window.innerHeight;
    });
    rec(`${w} thirty: the add form is reachable inside the dialog and the window`, reach);

    await page.fill('#share-email', 'pa');
    await page.waitForSelector('[role="listbox"] [role="option"]');
    const optionsIn = await page.evaluate(() => {
      const l = document.querySelector('[role="listbox"]').getBoundingClientRect();
      const d = document.querySelector('.dialog').getBoundingClientRect();
      return { ok: l.top >= d.top && l.bottom <= d.bottom && l.left >= d.left && l.right <= d.right && l.bottom <= window.innerHeight, l: [l.top, l.bottom], d: [d.top, d.bottom], h: window.innerHeight };
    });
    rec(`${w} thirty: the suggestions are not clipped by the dialog`, optionsIn.ok, JSON.stringify(optionsIn));
    rec(`${w} thirty: the suggestion options are tall enough to tap`, await page.evaluate(() => [...document.querySelectorAll('[role="option"]')].every((o) => o.getBoundingClientRect().height >= 44)));
    await page.keyboard.press('Escape');
    await page.fill('#share-email', 'one.more@x.y');
    await submit(page);
    const limitText = 'This trip already has the most people it can (30).';
    rec(`${w} thirty: a 31st person is refused with the limit text`, await slotIs(page, limitText));
    rec(`${w} thirty: the limit text is the field error and the typed email stays`, (await page.locator('#share-email-err').innerText()) === limitText && (await page.inputValue('#share-email')) === 'one.more@x.y');
    await page.fill('#share-email', '');
  } finally {
    await done(`${w} thirty`, ctx);
    await restore();
  }
}

// Keyboard only: Tab to Share, open it, add a person, find that row's Remove, confirm it and close with Escape.
async function keyboardOnly() {
  await restore();
  const email = `kbd.${engine}@x.y`;
  const { ctx, page } = await personPage(OWNER, WIDE, info.share, 'Sharing');
  try {
    let found = false;
    for (let i = 0; i < 60 && !found; i++) {
      await page.keyboard.press('Tab');
      found = (await stop(page)) === 'button|Share';
    }
    rec('keyboard: Tab reaches Share', found);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: Enter opens the dialog with focus in the email field', await page.evaluate(() => document.activeElement?.id) === 'share-email');
    await page.keyboard.type(email);
    await page.keyboard.press('Tab');
    rec('keyboard: Tab moves to the role select', (await page.evaluate(() => document.activeElement?.id)) === 'share-role');
    await page.keyboard.press('Tab');
    rec('keyboard: Tab then reaches the Share button', (await stop(page)) === 'button|Share');
    await page.keyboard.press('Enter');
    rec('keyboard: Enter shares', await rowIs(page, email, true));
    rec('keyboard: focus is back in the email field', await page.evaluate(() => document.activeElement?.id) === 'share-email');
    let onRemove = false;
    for (let i = 0; i < 12 && !onRemove; i++) {
      await page.keyboard.press('Shift+Tab');
      onRemove = (await ariaLabelOfActive(page)) === `Remove ${email}`;
    }
    rec('keyboard: Shift+Tab reaches that person\'s Remove', onRemove);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog [role="group"]');
    let onYes = false;
    for (let i = 0; i < 4 && !onYes; i++) {
      onYes = (await stop(page)) === 'button|Yes, remove';
      if (!onYes) await page.keyboard.press('Tab');
    }
    rec('keyboard: Tab reaches Yes, remove', onYes, await stop(page));
    await page.keyboard.press('Enter');
    rec('keyboard: Enter removes them', await rowIs(page, email, false));
    rec('keyboard: focus is on the People heading', (await page.evaluate(() => document.activeElement?.id)) === 'people-h');
    await page.keyboard.press('Escape');
    await waitClosed(page);
    rec('keyboard: Escape closes the dialog and focus returns to Share', (await stop(page)) === 'button|Share', await stop(page));
  } finally {
    await done('keyboard', ctx);
    await restore();
  }
}

try {
  for (const w of [WIDE, PHONE]) {
    await step(`share ${w}`, () => ownerFlows(w));
    await step(`draft ${w}`, () => draft(w));
    await step(`viewer ${w}`, () => viewer(w));
    await step(`downgrade ${w}`, () => accessChange(w, 'downgrade'));
    await step(`lost ${w}`, () => accessChange(w, 'lost'));
  }
  await step('downgrade 320', () => accessChange(NARROW, 'downgrade'));
  await step('lost 320', () => accessChange(NARROW, 'lost'));
  await step('share 320', () => ownerFlows(NARROW));
  await step('draft 320', () => draft(NARROW));
  await step('viewer 320', () => viewer(NARROW));
  await step('thirty 420', () => thirty(PHONE));
  await step('thirty 320', () => thirty(NARROW));
  await step('keyboard-only', keyboardOnly);
} finally {
  await owner.close();
}

await finish();
