// Real-browser test of Trip ideas, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh after editor.test.mjs (specs run in file-name order), in the same engine container, against the same
// Go harness (TestBrowserHarness in internal/app): the real handler and the real CSP over a fake store. Never the live site.
//
// It reads only the seeded "Ideas" trip (a stay with one idea, a timed item with two, a day idea, two Anytime ideas, one of them
// by the viewer and one by a former member). Every scenario creates its own records through a second session (the editor
// persona, plain API calls) with a title that starts "Spec ", and a finally clause deletes every "Spec " idea and item, so the
// fixed seed is left as it was.
//
// Env: see kit.mjs (RUN_TIMEOUT_MS defaults to 120000 here). The ready file carries {"port":N,"ideas":id,...}.
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { createKit } from './kit.mjs';

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 88;
const { engine, info, rec, step, newCtx, openTrip, setWidth, noHScroll, api, hasNotice, finish } = await createKit({
  runTimeoutMs: 120000,
  expectedMinChecks: EXPECTED_MIN_CHECKS,
});

const TRIP = info.ideas;
const DAY6 = '2027-05-06';
const WIDTHS = [1280, 1024, 768, 767, 420, 320];

// ---- the second session: plain API calls --------------------------------------------------------------------------------

let second;

async function createIdea(title, over = {}) {
  const r = await api(second, 'POST', `/api/trips/${TRIP}/ideas`, {
    title,
    type: 'explore',
    custom_type_id: null,
    note: '',
    item_id: null,
    day: null,
    ...over,
  });
  if (r.status !== 201) throw new Error(`create idea ${title}: status ${r.status}`);
  return r.json.idea;
}

const tripView = async () => {
  const r = await api(second, 'GET', `/api/trips/${TRIP}/view`);
  if (r.status !== 200) throw new Error(`view of trip ${TRIP}: status ${r.status}`);
  return r.json;
};

// Deletes every idea and item this spec made (titles start "Spec "); a 410 means it is already gone.
// In a scenario's finally it must not mask the scenario's own error; the final cleanup step uses the strict form.
async function purge() {
  try {
    await purgeStrict();
  } catch {
    // the strict cleanup step at the end reports a leftover
  }
}

async function purgeStrict() {
  const v = await tripView();
  for (const i of v.ideas.filter((x) => x.title.startsWith('Spec '))) {
    const r = await api(second, 'DELETE', `/api/trips/${TRIP}/ideas/${i.id}`, { version: i.version });
    if (r.status !== 204 && r.status !== 410) throw new Error(`delete idea ${i.title}: status ${r.status}`);
  }
  for (const it of v.items.filter((x) => x.title.startsWith('Spec '))) {
    const r = await api(second, 'DELETE', `/api/trips/${TRIP}/items/${it.id}`, { version: it.version });
    if (r.status !== 204 && r.status !== 410) throw new Error(`delete item ${it.title}: status ${r.status}`);
  }
}

// ---- page helpers ---------------------------------------------------------------------------------------------------------

// The active element as a short string, computed in the page.
function describeActive() {
  const e = document.activeElement;
  if (!e || e === document.body) return 'body';
  if (e.closest('section.notices.pinned') && e.matches('button.primary')) return 'undo';
  if (e.matches('h3[data-day]')) return 'h3:' + e.dataset.day;
  if (e.id === 'anytime-heading') return 'anytime-h';
  if (e.id === 'plan-day') return 'plan-day';
  if (e.id === 'idea-title') return 'idea-title';
  if (e.matches('h2')) return 'h2';
  return e.getAttribute('aria-label') || e.tagName.toLowerCase() + '|' + (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

const active = (page) => page.evaluate(describeActive);

// True once the active element reads `want` (focus moves after a refetch, so it is polled from here: a string passed to
// waitForFunction is evaluated in the page, where the page's CSP blocks it); false after the wait.
async function activeIs(page, want) {
  const until = Date.now() + 6000;
  for (;;) {
    if ((await active(page)) === want) return true;
    if (Date.now() > until) return false;
    await page.waitForTimeout(100);
  }
}

async function openAs(email, w, h = 700) {
  const ctx = await newCtx(email, { viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await openTrip(page, TRIP);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent?.startsWith('Ideas'));
  await page.waitForFunction(
    () => document.styleSheets.length > 0 && [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => l.sheet),
  );
  return { ctx, page };
}

const submit = (page) => page.locator('.dialog button[type="submit"]').click();
const waitClosed = (page) => page.waitForSelector('.dialog', { state: 'detached' });
const dialogBtn = (page, name) => page.locator('.dialog').getByRole('button', { name, exact: true });
const planBtn = (page, id) => page.locator(`button[data-plan-idea="${id}"]`);
const undoBtn = (page) => page.locator('section.notices.pinned button.primary');
const ideaCount = (page, title) => page.evaluate((t) => [...document.querySelectorAll('.idea')].filter((i) => i.textContent.includes(t)).length, title);
const countSel = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);

// Whether the title is now a plan card of the day (an item, not an idea).
const cardInDay = (page, day, title) =>
  page.evaluate(
    ([day, title]) => {
      const d = document.querySelector(`h3[data-day="${day}"]`)?.closest('.day');
      return d !== null && d !== undefined && [...d.querySelectorAll('.card h4')].some((h) => h.textContent.includes(title));
    },
    [day, title],
  );
const ideaInDay = (page, day, title) =>
  page.evaluate(
    ([day, title]) => {
      const d = document.querySelector(`h3[data-day="${day}"]`)?.closest('.day');
      return d !== null && d !== undefined && [...d.querySelectorAll('.idea')].some((i) => i.textContent.includes(title));
    },
    [day, title],
  );
const ideaInAnytime = (page, title) =>
  page.evaluate((t) => [...document.querySelectorAll('section.anytime .idea')].some((i) => i.textContent.includes(t)), title);

// Where the castle tour's idea sits against its card: right of it (fourth track) or below it.
const castleBoxes = (page) =>
  page.evaluate(() => {
    const card = [...document.querySelectorAll('.card')].find((c) => c.querySelector('h4')?.textContent.includes('Ideas castle tour'));
    const idea = [...document.querySelectorAll('.idea')].find((i) => i.textContent.includes('Queue tip for the castle'));
    if (!card || !idea) return { found: false };
    const c = card.getBoundingClientRect();
    const i = idea.getBoundingClientRect();
    return { found: true, right: i.left >= c.right - 0.5, below: i.top >= c.bottom - 0.5, inside: i.left >= 0 && i.right <= window.innerWidth + 0.5, detail: `card ${Math.round(c.left)}-${Math.round(c.right)}x${Math.round(c.top)}-${Math.round(c.bottom)} idea ${Math.round(i.left)}-${Math.round(i.right)}x${Math.round(i.top)}-${Math.round(i.bottom)}` };
  });

// Every "+ Add idea" control is inside the width and at least 44 px in both directions.
const addButtonsSane = (page) =>
  page.evaluate(() => {
    const all = [...document.querySelectorAll('button.ideaadd')];
    return all.length > 0 && all.every((b) => {
      const r = b.getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.width >= 43.5 && r.height >= 43.5;
    });
  });

// Every day head is at most 4.5rem (the headings' scroll margin) tall.
const dayHeadsWithinMargin = (page) =>
  page.evaluate(() => {
    const heads = [...document.querySelectorAll('.dayhead')];
    const max = Math.max(...heads.map((h) => h.getBoundingClientRect().height));
    return { ok: heads.length > 0 && max <= 72.5, max: Math.round(max) };
  });

// Focus the first day heading that starts below the fold; its day's first row must sit below the sticky head and on screen.
const focusBelowFold = (page) =>
  page.evaluate(async () => {
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const h = [...document.querySelectorAll('.dayhead h3[data-day]')].find((x) => x.dataset.day !== 'outside' && x.getBoundingClientRect().top >= window.innerHeight);
    if (!h) return { found: false };
    // Scrolled the way the page scrolls a heading it focuses (its own scrollIntoView, which honours the 4.5rem scroll margin).
    h.scrollIntoView({ block: 'start' });
    h.focus({ preventScroll: true });
    // Wait for the scroll to settle: the position is the same for five frames in a row.
    let last = -1;
    let same = 0;
    for (let i = 0; i < 120 && same < 5; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      same = window.scrollY === last ? same + 1 : 0;
      last = window.scrollY;
    }
    const day = h.closest('.day');
    const head = day.querySelector('.dayhead').getBoundingClientRect();
    const row = day.querySelector('.r').getBoundingClientRect();
    const hb = h.getBoundingClientRect();
    return {
      found: true,
      focused: document.activeElement === h,
      hIn: hb.top >= 0 && hb.bottom <= window.innerHeight,
      rowBelow: row.top >= head.bottom - 0.5 && row.top < window.innerHeight,
      detail: `day ${h.dataset.day} scrollY ${Math.round(window.scrollY)} of ${document.documentElement.scrollHeight} focused ${document.activeElement === h} h ${Math.round(hb.top)}-${Math.round(hb.bottom)} head-bottom ${Math.round(head.bottom)} row ${Math.round(row.top)}-${Math.round(row.bottom)} vh ${window.innerHeight}`,
    };
  });

// The pinned message's box, the Undo button's box and the bottom edge it must stay above (the tab bar when one shows).
const pinnedBox = (page) =>
  page.evaluate(() => {
    const p = document.querySelector('section.notices.pinned');
    if (!p) return null;
    const r = p.getBoundingClientRect();
    const u = p.querySelector('button.primary')?.getBoundingClientRect();
    const nav = document.querySelector('nav.tabs');
    const floor = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : window.innerHeight;
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, uTop: u ? u.top : -1, uBottom: u ? u.bottom : -1, floor, vh: window.innerHeight };
  });

function closeRec(name, ctx) {
  rec(`${name}: no CSP violation`, ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
}

async function done(name, ctx) {
  closeRec(name, ctx);
  await ctx.close();
}

// ---- scenarios -------------------------------------------------------------------------------------------------------------

second = await newCtx('editor@x.y');

// 1. Layout at every width, as the owner: the column on desktop, the elbow below the card on phones.
await step('layout', async () => {
  const { ctx, page } = await openAs('owner@x.y', 1280);
  try {
    for (const w of WIDTHS) {
      await setWidth(page, w, 700);
      rec(`${w} layout: no horizontal scroll`, await noHScroll(page));
      const b = await castleBoxes(page);
      if (w >= 768) {
        rec(`${w} layout: the idea sits right of its card`, b.found && b.right && b.inside, b.detail);
      } else {
        rec(`${w} layout: the idea sits below its card`, b.found && b.below && b.inside, b.detail);
      }
      rec(`${w} layout: a stay's idea appears once`, (await ideaCount(page, 'Rooftop bar near the hotel')) === 1);
      rec(`${w} layout: every Add idea control fits and is at least 44px`, await addButtonsSane(page));
    }
    for (const w of [420, 320]) {
      await setWidth(page, w, 700);
      const h = await dayHeadsWithinMargin(page);
      rec(`${w} layout: every day head stays within the 4.5rem scroll margin`, h.ok, `tallest ${h.max}px`);
      const f = await focusBelowFold(page);
      rec(`${w} layout: a scrolled-to day heading leaves its first row clear of the sticky head`, f.found && f.focused && f.hIn && f.rowBelow, f.detail);
    }
    await setWidth(page, 1280, 700);
    rec('layout: the Anytime section follows the last day', await page.evaluate(() => {
      const days = document.querySelector('ol.days');
      const any = document.querySelector('section.anytime');
      return !!days && !!any && !!(days.compareDocumentPosition(any) & Node.DOCUMENT_POSITION_FOLLOWING);
    }));
  } finally {
    await done('layout', ctx);
  }
});

// 2. The pinned message at the phone widths (the checks Steps 8 and 9 left for the browser).
async function pinnedAt(w) {
  const tag = `${engine} ${w}`;
  const title = `Spec pin ${tag}`;
  const { ctx, page } = await openAs('editor@x.y', w, 700).catch(() => ({ ctx: null, page: null }));
  if (ctx === null) {
    rec(`${w} pinned: page opened`, false);
    return;
  }
  try {
    const idea = await createIdea(title, { day: DAY6 });
    await page.reload();
    await page.waitForSelector('ol.days');
    const btn = planBtn(page, idea.id);
    await btn.scrollIntoViewIfNeeded();
    rec(`${w} pinned: the page is scrolled down before converting`, (await page.evaluate(() => window.scrollY)) > 0);
    await btn.click();
    await page.locator('section.notices.pinned', { hasText: `Added “${title}” to Day 6.` }).waitFor();
    const m = await pinnedBox(page);
    rec(`${w} pinned: the message and Undo are inside the viewport above the tab bar`, m !== null && m.top >= 0 && m.bottom <= m.floor + 0.5 && m.uTop >= 0 && m.uBottom <= m.floor + 0.5, JSON.stringify(m));
    await page.waitForTimeout(300);
    rec(`${w} pinned: a pointer conversion does not move focus to Undo`, (await active(page)) !== 'undo', await active(page));

    // Tab through the Anytime section with the message showing: no focused control sits under it.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.evaluate(() => document.getElementById('anytime-heading').focus({ preventScroll: true }));
    let tabbed = 0;
    let hits = 0;
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press('Tab');
      const r = await page.evaluate(() => {
        const a = document.activeElement;
        const p = document.querySelector('section.notices.pinned');
        if (!a || a === document.body || !p) return 'none';
        if (p.contains(a)) return 'msg';
        const b = a.getBoundingClientRect();
        const q = p.getBoundingClientRect();
        return b.left < q.right && q.left < b.right && b.top < q.bottom && q.top < b.bottom ? 'hit' : 'ok';
      });
      if (r === 'msg' || r === 'none') break;
      tabbed++;
      if (r === 'hit') hits++;
    }
    rec(`${w} pinned: no tabbed control overlaps the message`, tabbed >= 4 && hits === 0, `${tabbed} controls, ${hits} overlapped`);

    // Scrolled to the bottom, the last Anytime control is clear of the message.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(150);
    const clear = await page.evaluate(() => {
      const all = [...document.querySelectorAll('section.anytime button')];
      const last = all[all.length - 1];
      const p = document.querySelector('section.notices.pinned');
      if (!last || !p) return { ok: false, detail: 'missing' };
      const b = last.getBoundingClientRect();
      const q = p.getBoundingClientRect();
      return { ok: b.bottom <= q.top + 0.5 && b.top >= 0, detail: `last ${Math.round(b.top)}-${Math.round(b.bottom)} msg top ${Math.round(q.top)}` };
    });
    rec(`${w} pinned: the last Anytime control is clear of the message at the bottom`, clear.ok, clear.detail);

    // An open dialog sits above the message.
    const mb = await pinnedBox(page);
    const cx = (mb.left + mb.right) / 2;
    const cy = (mb.top + mb.bottom) / 2;
    const under = (x, y) => page.evaluate(([x, y]) => ({ pinned: !!document.elementFromPoint(x, y)?.closest('section.notices.pinned'), backdrop: !!document.elementFromPoint(x, y)?.closest('.backdrop') }), [x, y]);
    rec(`${w} pinned: the message is on top at its own position before a dialog opens`, (await under(cx, cy)).pinned);
    await page.evaluate(() => document.querySelector('button[data-add-idea="any"]').focus());
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec(`${w} pinned: an open dialog's backdrop is on top at the message's position`, (await under(cx, cy)).backdrop);
    await page.keyboard.press('Escape');
    await waitClosed(page);

    // A failed Undo posts the message again without scrolling the page.
    await page.route('**/undo-add-to-plan', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server"}' }));
    // Mid-page: at the very bottom, dismissing the message drops its page padding and the browser clamps the scroll.
    await page.evaluate(() => window.scrollTo(0, Math.max(0, document.documentElement.scrollHeight - window.innerHeight - 500)));
    await page.waitForTimeout(150);
    const sy0 = await page.evaluate(() => window.scrollY);
    await undoBtn(page).click();
    await page.locator('section.notices.pinned', { hasText: 'is still in the plan' }).waitFor();
    // The scroll risk is the focus move that follows the repost: wait for it before measuring.
    await page.waitForTimeout(400);
    const sy1 = await page.evaluate(() => window.scrollY);
    rec(`${w} pinned: a failed Undo posts the message again without scrolling`, Math.abs(sy1 - sy0) <= 1, `${sy0} -> ${sy1}`);
    await page.unroute('**/undo-add-to-plan');
    await undoBtn(page).click();
    rec(`${w} pinned: Undo then restores the idea`, await hasNotice(page, `Restored “${title}”.`));
  } finally {
    await done(`${w} pinned`, ctx);
    await purge();
  }
}

await step('pinned 420', () => pinnedAt(420));
await step('pinned 320', () => pinnedAt(320));

// 3. A viewer.
await step('viewer', async () => {
  const title = `Spec viewer ${engine}`;
  const edited = `${title} v2`;
  const { ctx, page } = await openAs('viewer@x.y', 420, 900);
  try {
    rec('viewer: Add idea controls are offered', (await countSel(page, 'button.ideaadd')) > 0);
    rec('viewer: no Add to plan button', (await countSel(page, 'button.ideaplan')) === 0 && (await countSel(page, 'button[data-plan-idea]')) === 0);
    rec('viewer: Edit only on the idea they wrote', (await countSel(page, 'button.ideaedit')) === 1 && (await countSel(page, 'button[data-edit-idea]')) === 1 && (await countSel(page, 'button[aria-label="Edit idea Bookshop browse"]')) === 1);
    rec('viewer: no Edit on the former member\'s idea', await page.evaluate(() => {
      const li = [...document.querySelectorAll('.idea')].find((i) => i.textContent.includes('Fado night'));
      return !!li && li.textContent.includes('Added by former member') && !li.querySelector('.ideaedit');
    }));
    await page.locator('button[data-add-idea="any"]').scrollIntoViewIfNeeded();
    await page.locator('button[data-add-idea="any"]').click();
    await page.waitForSelector('.dialog');
    await page.fill('#idea-title', title);
    await submit(page);
    await waitClosed(page);
    rec('viewer: adding an idea says so', await hasNotice(page, `Added ${title}.`));
    rec('viewer: the new idea shows their email and an Edit button', await page.evaluate((t) => {
      const li = [...document.querySelectorAll('.idea')].find((i) => i.textContent.includes(t));
      return !!li && li.textContent.includes('Added by viewer@x.y') && !!li.querySelector('.ideaedit') && !li.querySelector('.ideaplan');
    }, title));
    await page.locator(`button[aria-label="Edit idea ${title}"]`).click();
    await page.waitForSelector('.dialog');
    await page.fill('#idea-title', edited);
    await submit(page);
    await waitClosed(page);
    rec('viewer: editing their own idea saves it', await hasNotice(page, `Saved ${edited}.`));
    rec('viewer: the saved title shows', (await ideaCount(page, edited)) === 1);
  } finally {
    await done('viewer', ctx);
    await purge();
  }
});

// 4. An editor, pointer: one-tap conversion, Undo, and Undo refused after the new item was edited.
await step('editor convert', async () => {
  const title = `Spec convert ${engine}`;
  const { ctx, page } = await openAs('editor@x.y', 1280, 900);
  try {
    const idea = await createIdea(title, { day: DAY6 });
    await page.reload();
    await page.waitForSelector('ol.days');
    rec('editor: the day idea shows a plan button', (await planBtn(page, idea.id).count()) === 1);
    await planBtn(page, idea.id).click();
    await page.locator('section.notices.pinned', { hasText: `Added “${title}” to Day 6.` }).waitFor();
    rec('editor: converting moves the idea onto the day as a plan', (await cardInDay(page, DAY6, title)) && (await ideaCount(page, title)) === 0);
    await undoBtn(page).click();
    rec('editor: Undo says it restored the idea', await hasNotice(page, `Restored “${title}”.`));
    await page.waitForFunction((t) => [...document.querySelectorAll('.idea')].some((i) => i.textContent.includes(t)), title);
    rec('editor: Undo puts the idea back on its day and removes the plan', (await ideaInDay(page, DAY6, title)) && !(await cardInDay(page, DAY6, title)));

    // Convert again, change the new item elsewhere, then Undo is refused.
    await planBtn(page, idea.id).click();
    await page.locator('section.notices.pinned', { hasText: `Added “${title}” to Day 6.` }).waitFor();
    const v = await tripView();
    const item = v.items.find((i) => i.title === title);
    if (!item) throw new Error('converted item not in the view');
    const put = await api(second, 'PUT', `/api/trips/${TRIP}/items/${item.id}`, {
      type: item.type,
      custom_type_id: item.custom_type_id,
      title: item.title,
      start_date: item.start_date,
      start_time: item.start_time,
      slot: item.slot,
      time_zone: item.time_zone,
      end_date: item.end_date,
      end_time: item.end_time,
      end_time_zone: item.end_time_zone,
      confirmation_number: item.confirmation_number,
      address: item.address,
      link: item.link,
      cost: item.cost,
      notes: 'edited elsewhere',
      version: item.version,
    });
    rec('editor: the second session edits the new item', put.status === 200, `status ${put.status}`);
    await undoBtn(page).click();
    rec('editor: Undo after the item was edited is refused with the stated message', await hasNotice(page, `“${title}” was changed since, so it stays in the plan.`));
    rec('editor: the edited item stays in the plan', await cardInDay(page, DAY6, title));
  } finally {
    await done('editor convert', ctx);
    await purge();
  }
});

// 5. An editor, pointer: the Anytime picker.
await step('editor picker', async () => {
  const title = `Spec picker ${engine}`;
  const { ctx, page } = await openAs('editor@x.y', 1280, 900);
  try {
    const idea = await createIdea(title);
    await page.reload();
    await page.waitForSelector('ol.days');
    await planBtn(page, idea.id).click();
    await page.waitForSelector('.dialog');
    rec('picker: the dialog names the idea', (await page.locator('.dialog h2').textContent()).includes(title));
    await page.selectOption('#plan-day', DAY6);
    // The pick must have landed before the click, or the convert can be sent for another day and the dialog stays open.
    await page.waitForFunction((d) => document.querySelector('#plan-day')?.value === d, DAY6);
    await dialogBtn(page, 'Add to plan').click();
    await waitClosed(page);
    await page.locator('section.notices.pinned', { hasText: `Added “${title}” to Day 6.` }).waitFor();
    rec('picker: the idea left Anytime and is a plan on the chosen day', !(await ideaInAnytime(page, title)) && (await cardInDay(page, DAY6, title)));
    await page.waitForTimeout(300);
    rec('picker: a pointer conversion does not move focus to Undo', (await active(page)) !== 'undo', await active(page));
    await undoBtn(page).click();
    rec('picker: Undo says it restored the idea', await hasNotice(page, `Restored “${title}”.`));
    await page.waitForFunction((t) => [...document.querySelectorAll('section.anytime .idea')].some((i) => i.textContent.includes(t)), title);
    rec('picker: Undo puts the idea back in Anytime', (await ideaInAnytime(page, title)) && !(await cardInDay(page, DAY6, title)));
  } finally {
    await done('editor picker', ctx);
    await purge();
  }
});

// 6. Keyboard only.
await step('keyboard', async () => {
  const addTitle = `Spec kb add ${engine}`;
  const pickTitle = `Spec kb pick ${engine}`;
  const editTitle = `Spec kb edit ${engine}`;
  const { ctx, page } = await openAs('editor@x.y', 1280, 900);
  try {
    const pickIdea = await createIdea(pickTitle);
    const editIdea = await createIdea(editTitle);
    await page.reload();
    await page.waitForSelector('ol.days');

    // Add idea on Day 6, then convert it, then Undo.
    await page.evaluate((d) => document.querySelector(`h3[data-day="${d}"]`).focus(), DAY6);
    await page.keyboard.press('Tab');
    rec('keyboard: Tab from the day heading reaches Add idea', (await active(page)) === 'Add idea to Day 6', await active(page));
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: the dialog opens on the title field', await activeIs(page, 'idea-title'));
    await page.keyboard.type(addTitle);
    await page.keyboard.press('Enter');
    await waitClosed(page);
    rec('keyboard: Enter in the title field adds the idea', await hasNotice(page, `Added ${addTitle}.`));
    let reached = false;
    for (let i = 0; i < 8 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = (await active(page)) === `Add to plan: ${addTitle}`;
    }
    rec('keyboard: Tab reaches the new idea\'s Add to plan button', reached, await active(page));
    await page.keyboard.press('Space');
    rec('keyboard: after converting focus is on the message\'s Undo button', await activeIs(page, 'undo'), await active(page));
    await page.keyboard.press('Enter');
    rec('keyboard: Undo by keyboard restores the idea', await hasNotice(page, `Restored “${addTitle}”.`));
    rec('keyboard: after Undo focus is on the day heading', await activeIs(page, `h3:${DAY6}`), await active(page));

    // The Anytime picker, submitted with Enter.
    await page.evaluate((id) => document.querySelector(`button[data-plan-idea="${id}"]`).focus(), pickIdea.id);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: the picker opens on the Day field', await activeIs(page, 'plan-day'), await active(page));
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await waitClosed(page);
    rec('keyboard: Enter in the picker converts the idea', await hasNotice(page, `Added “${pickTitle}” to Day 2.`));
    rec('keyboard: after the picker focus is on the message\'s Undo button', await activeIs(page, 'undo'), await active(page));
    await page.keyboard.press('Enter');
    rec('keyboard: Undo after the picker restores the idea', await hasNotice(page, `Restored “${pickTitle}”.`));
    rec('keyboard: after Undo of an Anytime idea focus is on the Anytime heading', await activeIs(page, 'anytime-h'), await active(page));

    // Edit and save without moving the idea: focus comes back to its Edit button.
    await page.evaluate((id) => document.querySelector(`button[data-edit-idea="${id}"]`).focus(), editIdea.id);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
    rec('keyboard: Edit opens on the title field', await activeIs(page, 'idea-title'));
    await page.keyboard.press('Enter');
    await waitClosed(page);
    rec('keyboard: saving without moving returns focus to that idea\'s Edit button', await activeIs(page, `Edit idea ${editTitle}`), await active(page));
  } finally {
    await done('keyboard', ctx);
    await purge();
  }
});

await step('cleanup', purgeStrict);
await second.close();
await finish();
