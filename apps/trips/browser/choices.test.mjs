// Real-browser test of Trip choices and "I'm in", one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh first (specs run in file-name order: choices, editor, ideas, sharing, timeline), in the same engine container,
// against the same Go harness (TestBrowserHarness in internal/app): the real handler and the real CSP over a fake store.
// Never the live site.
//
// It reads the seeded "Choices" trip: on 2027-05-03 a two-option afternoon choice (the castle tour has an address and an
// idea, and overlaps the outside "tram ride" plan; the owner and the editor are in on the castle tour) and on 2027-05-05 two
// together plans in no choice. Scenarios that group or ungroup work on the 2027-05-05 plans and restore them through the API
// in a finally clause; the viewer's marks are removed the same way.
//
// Env: see kit.mjs (RUN_TIMEOUT_MS defaults to 60000 here). The ready file carries {"port":N,"choices":id,...}.
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { createKit } from './kit.mjs';

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 100;
const { engine, info, rec, step, newCtx, openTrip, setWidth, noHScroll, stop, api, hasNotice, finish } = await createKit({
  runTimeoutMs: 60000,
  expectedMinChecks: EXPECTED_MIN_CHECKS,
});

const TRIP = info.choices;
const WIDTHS = [1280, 1024, 768, 767, 420, 320];
const CASTLE = 'Choices castle tour';
const PASTEIS = 'Choices pasteis';
const TRAM = 'Choices tram ride';
const LUNCH1 = 'Choices lunch one';
const LUNCH2 = 'Choices lunch two';
const GUIDE = 'Choices audio guide';

// ---- API helpers ----------------------------------------------------------------------------------------------------

let owner;
let viewer;

const view = async () => {
  const r = await api(owner, 'GET', `/api/trips/${TRIP}/view`);
  if (r.status !== 200) throw new Error(`view of trip ${TRIP}: status ${r.status}`);
  return r.json;
};
const itemId = async (title) => {
  const it = (await view()).items.find((i) => i.title === title);
  if (it === undefined) throw new Error(`no item ${title}`);
  return it.id;
};
const choiceOf = async (title) => {
  const v = await view();
  const id = v.items.find((i) => i.title === title)?.id;
  return v.choices.find((c) => c.item_ids.includes(id));
};

// Ungroups the choice holding `title`, when there is one.
async function ungroupOf(title) {
  const c = await choiceOf(title);
  if (c === undefined) return;
  const r = await api(owner, 'DELETE', `/api/trips/${TRIP}/choices/${c.id}`, { version: c.version });
  if (r.status !== 204 && r.status !== 410) throw new Error(`ungroup ${title}: status ${r.status}`);
}

// Makes sure the two lunch plans are in no choice and nobody has marked them.
const resetLunches = () => ungroupOf(LUNCH1);

// ---- page helpers ---------------------------------------------------------------------------------------------------------

// A short name for the active element: its aria-label, else "<tag>|<text>".
function describeActive() {
  const e = document.activeElement;
  if (!e || e === document.body) return 'body';
  return e.getAttribute('aria-label') || e.tagName.toLowerCase() + '|' + (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
}
const active = (page) => page.evaluate(describeActive);

// True once the active element's name satisfies `want` (a string it must equal, or a regexp source); false after the wait.
async function activeIs(page, want) {
  const re = new RegExp(want);
  const until = Date.now() + 6000;
  for (;;) {
    if (re.test(await active(page))) return true;
    if (Date.now() > until) return false;
    await page.waitForTimeout(100);
  }
}

// Resolves once web fonts have loaded and the first fork's option list keeps the same box across two consecutive frames
// (a late font swap or re-render changes label widths and the list width, which the width checks at 320 would catch mid-change).
async function layoutSettled(page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForFunction(() => {
    const el = document.querySelector('.fork ul.opts');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const key = `${Math.round(r.left)}:${Math.round(r.width)}:${Math.round(r.height)}:${document.documentElement.scrollWidth}`;
    const prev = window.__layoutKey;
    window.__layoutKey = key;
    const stable = prev === key && window.__layoutKeyFrames >= 2;
    window.__layoutKeyFrames = prev === key ? (window.__layoutKeyFrames || 0) + 1 : 0;
    return stable;
  }, null, { polling: 'raf' });
}

async function openAs(email, w, h = 900) {
  const ctx = await newCtx(email, { viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await openTrip(page, TRIP);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent?.startsWith('Choices'));
  await page.waitForFunction(
    () => document.styleSheets.length > 0 && [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => l.sheet),
  );
  await layoutSettled(page);
  return { ctx, page };
}

const submit = (page) => page.locator('.dialog button[type="submit"]').click();
const waitClosed = (page) => page.waitForSelector('.dialog', { state: 'detached' });
const dialogBtn = (page, name) => page.locator('.dialog').getByRole('button', { name, exact: true });
const countSel = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);
const markBtn = (page, kind, id) => page.locator(`button[data-mark="${kind}:${id}"]`);
const pressed = (page, kind, id) => markBtn(page, kind, id).getAttribute('aria-pressed');
const whoText = (page, sel) => page.locator(sel).innerText();

// True once the mark button reads aria-pressed=`want`.
async function pressedIs(page, kind, id, want) {
  try {
    await page.locator(`button[data-mark="${kind}:${id}"][aria-pressed="${want}"]`).waitFor({ timeout: 6000 });
    return true;
  } catch {
    return false;
  }
}

// Rounded boxes of the first fork's option cards.
const optionBoxes = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.fork ul.opts')[0].children].map((li) => {
      const r = li.getBoundingClientRect();
      return { top: Math.round(r.top + window.scrollY), left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom + window.scrollY) };
    }),
  );

// The first fork's option list box.
const optionListBox = (page) =>
  page.evaluate(() => {
    const r = document.querySelector('.fork ul.opts').getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right) };
  });

// The first fork's box and the first idea column's box, for where the option's idea sits.
const forkAndIdea = (page) =>
  page.evaluate(() => {
    const box = (e) => {
      const r = e.getBoundingClientRect();
      return { top: Math.round(r.top + window.scrollY), left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom + window.scrollY) };
    };
    const f = document.querySelector('.fork');
    const i = document.querySelector('.ideacol');
    return f && i ? { fork: box(f), idea: box(i) } : null;
  });

// True when every "I'm in" button is one line tall (a wrapped label would be about twice as tall).
const markLabelsOneLine = (page) =>
  page.evaluate(() => {
    const b = [...document.querySelectorAll('button.markbtn')];
    return b.length > 0 && b.every((x) => x.getBoundingClientRect().height <= 52 && x.scrollWidth <= x.clientWidth);
  });

// True when the first fork's maps link and overlap line sit inside the fork's box.
const insideFork = (page) =>
  page.evaluate(() => {
    const f = document.querySelector('.fork').getBoundingClientRect();
    const els = [...document.querySelectorAll('.fork a.maps, .fork .overlap')];
    return els.length >= 2 && els.every((e) => e.getBoundingClientRect().right <= f.right + 1 && e.getBoundingClientRect().left >= f.left - 1);
  });

async function done(name, ctx) {
  rec(`${name}: no CSP violation`, ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
}

// ---- scenarios --------------------------------------------------------------------------------------------------------------

owner = await newCtx('owner@x.y');
viewer = await newCtx('viewer@x.y');

// One full-width option card per row at every width, no horizontal scroll, the idea's place, and the one-line labels at 320.
async function layout(w) {
  const { ctx, page } = await openAs('owner@x.y', w);
  try {
    await setWidth(page, w);
    await layoutSettled(page);
    const forks = await countSel(page, '.fork');
    rec(`${w} layout: the seeded choice is one fork with two options`, forks === 1 && (await countSel(page, '.fork ul.opts > li')) === 2);
    const [a, b] = await optionBoxes(page);
    const list = await optionListBox(page);
    rec(`${w} layout: each option is the full width of the fork list`, [a, b].every((o) => Math.abs(o.left - list.left) <= 1 && Math.abs(o.right - list.right) <= 1), JSON.stringify([list, a, b]));
    rec(`${w} layout: the options stack, one per row, at the same left`, b.top >= a.bottom - 1 && Math.abs(a.left - b.left) <= 1, JSON.stringify([a, b]));
    rec(`${w} layout: no horizontal scroll`, await noHScroll(page));
    const fi = await forkAndIdea(page);
    if (w >= 768) {
      rec(`${w} layout: the option's idea sits right of the fork`, fi !== null && fi.idea.left >= fi.fork.right - 1, JSON.stringify(fi));
    } else if (w === 420) {
      rec(`${w} layout: the option's idea sits below the fork`, fi !== null && fi.idea.top >= fi.fork.bottom - 1, JSON.stringify(fi));
      const row = await page.evaluate(() => {
        const e = document.querySelector('.fork ul.opts .cardedit');
        const p = e && e.previousElementSibling;
        if (!p) return null;
        const a = p.getBoundingClientRect();
        const b = e.getBoundingClientRect();
        const m = document.querySelector('.fork ul.opts a.maps');
        let maps = null;
        if (m) {
          const li = m.closest('li');
          const cs = getComputedStyle(li);
          const edge = li.getBoundingClientRect().right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
          const mb = m.getBoundingClientRect();
          maps = { fromEdge: edge - mb.right, afterEdit: mb.left >= b.right - 1 };
        }
        return { gap: b.left - a.right, sameRow: Math.abs(a.top - b.top) < 30, maps };
      });
      rec(`${w} layout: Edit sits right after I'm in in an option card`, row !== null && row.sameRow && row.gap >= 0 && row.gap <= 20, JSON.stringify(row));
      const gaps = await page.evaluate(() => {
        const rowGap = (sel) => {
          for (const r of document.querySelectorAll(sel)) {
            const k = [...r.children].filter((c) => c.getBoundingClientRect().width > 0 && !c.classList.contains('maps'));
            for (let i = 1; i < k.length; i++) {
              const p = k[i - 1].getBoundingClientRect();
              const q = k[i].getBoundingClientRect();
              if (Math.abs(p.top - q.top) < 30) return q.left - p.right;
            }
          }
          return null;
        };
        return { opt: rowGap('.fork ul.opts .cardactions'), idea: rowGap('.ideaactions') };
      });
      rec(`${w} layout: adjacent action buttons have the same gap in an option card and an idea card`, gaps.opt !== null && gaps.idea !== null && Math.abs(gaps.opt - gaps.idea) <= 1, JSON.stringify(gaps));
      // Vertical breathing room: chip to action row, and action row to the card's bottom edge.
      const vgap = await page.evaluate(() => {
        const measure = (chip) => {
          const card = chip.closest('.card');
          const acts = card && card.querySelector('.cardactions');
          if (!acts) return null;
          const c = chip.getBoundingClientRect();
          const a = acts.getBoundingClientRect();
          return { chipToActions: a.top - c.bottom, actionsToBottom: card.getBoundingClientRect().bottom - a.bottom };
        };
        const opt = document.querySelector('.fork ul.opts .card .overlap');
        const plain = [...document.querySelectorAll('.overlap')].find((e) => !e.closest('.fork') && e.closest('.card') && e.closest('.card').querySelector('.cardactions'));
        return { opt: opt ? measure(opt) : null, plain: plain ? measure(plain) : null };
      });
      rec(`${w} layout: an option card has >= 8px from its overlap chip to the action row and >= 12px below the actions`, vgap.opt !== null && vgap.opt.chipToActions >= 8 && vgap.opt.actionsToBottom >= 12, JSON.stringify(vgap));
      rec(`${w} layout: a plain plan card has >= 8px from its overlap chip to the action row`, vgap.plain !== null && vgap.plain.chipToActions >= 8, JSON.stringify(vgap));
      rec(`${w} layout: the maps link is at the right content edge of its option card`, row !== null && (row.maps === null || (row.maps.afterEdit && row.maps.fromEdge >= -1 && row.maps.fromEdge <= 16)), JSON.stringify(row));
    }
    if (w === 320) {
      rec(`${w} layout: every I'm in label is on one line`, await markLabelsOneLine(page));
      rec(`${w} layout: the maps link and the outside overlap line are inside the fork`, (await countSel(page, '.fork a.maps')) === 1 && (await countSel(page, '.fork .overlap')) >= 1 && (await insideFork(page)));
    }
  } finally {
    await done(`${w} layout`, ctx);
  }
}

// All three options stack one per row, each the full width of the list; the third is simply the third row.
async function thirdWraps(w) {
  const castle = await choiceOf(CASTLE);
  const [a, b, tram] = [await itemId(CASTLE), await itemId(PASTEIS), await itemId(TRAM)];
  const put = await api(owner, 'PUT', `/api/trips/${TRIP}/choices/${castle.id}`, { version: castle.version, item_ids: [a, b, tram] });
  rec(`${w} third: the choice takes a third option`, put.status === 200, `status ${put.status}`);
  const { ctx, page } = await openAs('owner@x.y', w);
  try {
    await setWidth(page, w);
    const boxes = await optionBoxes(page);
    rec(`${w} third: three options on the fork`, boxes.length === 3);
    if (boxes.length === 3) {
      const [x, y, z] = boxes;
      rec(`${w} third: the second sits below the first`, y.top >= x.bottom - 1 && Math.abs(y.left - x.left) <= 1, JSON.stringify(boxes));
      rec(`${w} third: the third sits below the second at the left`, z.top >= y.bottom - 1 && Math.abs(z.left - x.left) <= 1, JSON.stringify(boxes));
    }
    rec(`${w} third: no horizontal scroll`, await noHScroll(page));
  } finally {
    await done(`${w} third`, ctx);
    const now = await choiceOf(CASTLE);
    if (now !== undefined) {
      const back = await api(owner, 'PUT', `/api/trips/${TRIP}/choices/${now.id}`, { version: now.version, item_ids: [a, b] });
      if (back.status !== 200) throw new Error(`restore the choice: status ${back.status}`);
    }
  }
}

// The editor's journey on the two lunch plans: make, change (cancel), refused day edit, ungroup with marks.
async function editorJourney() {
  const [l1, l2] = [await itemId(LUNCH1), await itemId(LUNCH2)];
  await resetLunches();
  const { ctx, page } = await openAs('owner@x.y', 1280);
  try {
    rec('editor: Make a choice shows on a lunch plan', (await countSel(page, `[data-make-choice="${l1}"]`)) === 1);
    rec('editor: Make a choice is absent on a plan with no partner', (await countSel(page, `[data-make-choice="${await itemId(TRAM)}"]`)) === 0);
    await page.locator(`[data-make-choice="${l1}"]`).click();
    await page.waitForSelector('.dialog');
    rec('editor: the dialog is Make a choice', (await page.locator('.dialog h2').innerText()) === 'Make a choice');
    rec('editor: both lunch plans are ticked', (await countSel(page, '.dialog input[type="checkbox"]:checked')) === 2);
    await submit(page);
    await waitClosed(page);
    rec('editor: the page says the choice was made', await hasNotice(page, 'Choice made.'));
    const made = await choiceOf(LUNCH1);
    rec('editor: the server holds the choice with both lunches', made !== undefined && made.item_ids.length === 2 && made.item_ids.includes(l2));
    rec('editor: the timeline shows two forks', (await countSel(page, '.fork')) === 2);
    rec('editor: focus is on the fork\'s Change button', await activeIs(page, '^Change choice: '), await active(page));

    // Change: Cancel on an untouched dialog closes plainly; after a tick change it asks, and Discard changes nothing.
    await page.locator(`[data-change-choice="${made.id}"]`).click();
    await page.waitForSelector('.dialog');
    rec('editor: the dialog is Change choice', (await page.locator('.dialog h2').innerText()) === 'Change choice');
    await dialogBtn(page, 'Cancel').click();
    await waitClosed(page);
    rec('editor: Cancel with no change closes without a prompt', (await page.locator('.dialog').count()) === 0);
    await page.locator(`[data-change-choice="${made.id}"]`).click();
    await page.waitForSelector('.dialog');
    await page.locator('.dialog input[type="checkbox"]').nth(1).uncheck();
    await dialogBtn(page, 'Cancel').click();
    rec('editor: Cancel after a tick change asks to discard', await page.locator('.dialog [role="group"][aria-label="Discard changes?"]').waitFor({ timeout: 6000 }).then(() => true, () => false));
    await dialogBtn(page, 'Discard').click();
    await waitClosed(page);
    const after = await choiceOf(LUNCH1);
    rec('editor: Discard leaves the choice as it was', after !== undefined && after.item_ids.length === 2 && after.version === made.version);

    // A grouped plan cannot change day.
    await page.locator(`button.cardedit[aria-label="Edit ${LUNCH1}"]`).click();
    await page.waitForSelector('.dialog');
    await page.fill('#item-start-date', '2027-05-06');
    await submit(page);
    let refused = false;
    try {
      await page.locator('.dialog', { hasText: 'Ungroup the choice first' }).waitFor({ timeout: 8000 });
      refused = true;
    } catch {
      refused = false;
    }
    rec('editor: moving a grouped plan to another day is refused with the ungroup hint', refused);
    rec('editor: the dialog stays open after the refusal', (await page.locator('.dialog').count()) === 1);
    const lunch = (await view()).items.find((i) => i.id === l1);
    rec('editor: the server kept the plan on its day', lunch.start_date === '2027-05-05');
    await dialogBtn(page, 'Cancel').click();
    await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
    await dialogBtn(page, 'Discard').click();
    await waitClosed(page);

    // Ungroup with a mark asks first, then splits.
    const mk = await api(viewer, 'PUT', `/api/trips/${TRIP}/marks`, { kind: 'option', id: l1, in: true });
    rec('editor: the viewer\'s mark is accepted', mk.status === 200, `status ${mk.status}`);
    await page.reload();
    await page.waitForSelector('ol.days');
    await page.locator(`[data-ungroup="${made.id}"]`).click();
    await page.getByRole('alertdialog', { name: 'Ungroup this choice?' }).waitFor();
    rec('editor: Ungroup with marks asks first', (await page.getByRole('alertdialog').count()) === 1);
    await page.getByRole('alertdialog').getByRole('button', { name: 'Ungroup', exact: true }).click();
    await page.waitForSelector('[role="alertdialog"]', { state: 'detached' });
    rec('editor: the page says it was ungrouped', await hasNotice(page, 'Ungrouped.'));
    rec('editor: the fork is gone and the server holds no choice for the lunches', (await countSel(page, '.fork')) === 1 && (await choiceOf(LUNCH1)) === undefined);
    rec('editor: Make a choice is back on the lunch plan', (await countSel(page, `[data-make-choice="${l1}"]`)) === 1);
  } finally {
    await done('editor journey', ctx);
    await resetLunches();
  }
}

// The viewer says I'm in on an option and on an idea, and sees no editing controls.
async function viewerJourney() {
  const castle = await itemId(CASTLE);
  const idea = (await view()).ideas.find((i) => i.title === GUIDE);
  const { ctx, page } = await openAs('viewer@x.y', 420);
  try {
    rec('viewer: no Make a choice, Change or Ungroup', (await countSel(page, '[data-make-choice], [data-change-choice], [data-ungroup]')) === 0);
    rec('viewer: the option starts not pressed', (await pressed(page, 'option', castle)) === 'false');
    rec('viewer: the who line starts without the viewer', !(await whoText(page, `#who-${castle}`)).startsWith('You'));
    await markBtn(page, 'option', castle).click();
    rec('viewer: pressing I\'m in on the option flips aria-pressed', await pressedIs(page, 'option', castle, 'true'));
    await page.locator(`#who-${castle}`, { hasText: 'You' }).waitFor();
    const who = await whoText(page, `#who-${castle}`);
    rec('viewer: the who line now starts with You', who.startsWith('You') && who.endsWith('are in'), who);
    rec('viewer: the server holds the mark', (await view()).marks.some((m) => m.kind === 'option' && m.id === castle && m.name === 'viewer'));
    await markBtn(page, 'idea', idea.id).click();
    rec('viewer: pressing I\'m in on the idea flips aria-pressed', await pressedIs(page, 'idea', idea.id, 'true'));
    await page.locator(`#who-idea-${idea.id}`, { hasText: "You're in" }).waitFor();
    rec('viewer: the idea\'s who line reads You\'re in', (await whoText(page, `#who-idea-${idea.id}`)) === "You're in");
    await markBtn(page, 'option', castle).click();
    rec('viewer: pressing again takes the option mark back', await pressedIs(page, 'option', castle, 'false'));
    rec('viewer: no horizontal scroll', await noHScroll(page));
  } finally {
    await done('viewer journey', ctx);
    for (const [kind, id] of [['option', castle], ['idea', idea.id]]) {
      await api(viewer, 'PUT', `/api/trips/${TRIP}/marks`, { kind, id, in: false });
    }
  }
}

// The same journey with the keyboard alone.
async function keyboardJourney() {
  const [l1] = [await itemId(LUNCH1)];
  await resetLunches();
  const { ctx, page } = await openAs('owner@x.y', 1280);
  try {
    await page.locator(`[data-make-choice="${l1}"]`).focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: the Make a choice dialog opens with Enter', (await page.locator('.dialog h2').innerText()) === 'Make a choice');
    rec('keyboard: focus starts on the first box', (await stop(page)).startsWith('input'), await stop(page));
    rec('keyboard: both boxes are ticked (one candidate)', (await countSel(page, '.dialog input[type="checkbox"]:checked')) === 2);
    await page.keyboard.press('Space');
    rec('keyboard: Space unticks the first box', (await countSel(page, '.dialog input[type="checkbox"]:checked')) === 1);
    await page.keyboard.press('Space');
    rec('keyboard: Space ticks it again', (await countSel(page, '.dialog input[type="checkbox"]:checked')) === 2);
    await page.keyboard.press('Enter');
    await waitClosed(page);
    rec('keyboard: Enter saved the choice', (await choiceOf(LUNCH1)) !== undefined);
    rec('keyboard: focus lands on the fork\'s Change button', await activeIs(page, '^Change choice: '), await active(page));

    // Change -> Ungroup -> first option's I'm in.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    rec('keyboard: Tab twice reaches the first option\'s I\'m in', await activeIs(page, `^I'm in: ${LUNCH1}$`), await active(page));
    await page.keyboard.press('Space');
    rec('keyboard: Space says I\'m in', await pressedIs(page, 'option', l1, 'true'));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    rec('keyboard: Shift+Tab twice is back on Change', await activeIs(page, '^Change choice: '), await active(page));
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: Enter opens Change choice', (await page.locator('.dialog h2').innerText()) === 'Change choice');
    await page.keyboard.press('Escape');
    await waitClosed(page);
    rec('keyboard: Escape closes it and focus returns to Change', await activeIs(page, '^Change choice: '), await active(page));

    await page.keyboard.press('Tab');
    rec('keyboard: Tab reaches Ungroup', await activeIs(page, '^Ungroup '), await active(page));
    await page.keyboard.press('Enter');
    await page.getByRole('alertdialog', { name: 'Ungroup this choice?' }).waitFor();
    rec('keyboard: Ungroup asks in an alertdialog named for the question', (await page.getByRole('alertdialog', { name: 'Ungroup this choice?' }).count()) === 1);
    rec('keyboard: focus is on Keep the choice', (await stop(page)) === 'button|Keep the choice', await stop(page));
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="alertdialog"]', { state: 'detached' });
    rec('keyboard: Escape goes back to Ungroup', await activeIs(page, '^Ungroup '), await active(page));
    rec('keyboard: the choice is still there', (await choiceOf(LUNCH1)) !== undefined);
    await page.keyboard.press('Enter');
    await page.getByRole('alertdialog', { name: 'Ungroup this choice?' }).waitFor();
    await page.keyboard.press('Tab');
    rec('keyboard: Tab reaches the Ungroup button', (await stop(page)) === 'button|Ungroup', await stop(page));
    await page.keyboard.press('Enter');
    await page.waitForSelector('[role="alertdialog"]', { state: 'detached' });
    rec('keyboard: the choice is ungrouped', (await choiceOf(LUNCH1)) === undefined);
    rec('keyboard: focus lands on the first option\'s Edit', await activeIs(page, `^Edit ${LUNCH1}$`), await active(page));
  } finally {
    await done('keyboard journey', ctx);
    await resetLunches();
    await api(owner, 'PUT', `/api/trips/${TRIP}/marks`, { kind: 'option', id: l1, in: false });
  }
}

for (const w of WIDTHS) await step(`layout ${w}`, () => layout(w));
for (const w of WIDTHS) await step(`third option ${w}`, () => thirdWraps(w));
await step('editor journey', editorJourney);
await step('viewer journey', viewerJourney);
await step('keyboard journey', keyboardJourney);

await step('cleanup', async () => {
  const v = await view();
  const c = await choiceOf(CASTLE);
  rec('cleanup: the seeded choice is back to two options', c !== undefined && c.item_ids.length === 2);
  rec('cleanup: no stray lunch choice', (await choiceOf(LUNCH1)) === undefined);
  rec('cleanup: only the seeded marks remain', v.marks.length === 2 && v.marks.every((m) => m.kind === 'option'), JSON.stringify(v.marks));
});

await finish();
