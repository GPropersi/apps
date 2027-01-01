// Real-browser test of the Trips timeline, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh inside the pinned Playwright image against the Go harness (TestBrowserHarness in
// internal/app): the real handler and the real CSP over a fake store. Never the live site.
//
// Env: see kit.mjs (RUN_TIMEOUT_MS defaults to 90000 here). The ready file carries {"port":N,"trip":id,"empty":id,
// "stays":id,...}.
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { createKit } from './kit.mjs';

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 113;
const { info, BASE, rec, step, newCtx, openTrip, setWidth, noHScroll, styleAttrs, stop, finish } = await createKit({
  runTimeoutMs: 90000,
  expectedMinChecks: EXPECTED_MIN_CHECKS,
});

// The light run's body background, read by the dark run.
let lightBg = '';

const bodyBg = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

// All pairwise bounding-box intersections between plan cards and rail nodes.
const cardNodeHits = (page) =>
  page.evaluate(() => {
    const cards = [...document.querySelectorAll('.card')].map((e) => e.getBoundingClientRect());
    const nodes = [...document.querySelectorAll('.node')].map((e) => e.getBoundingClientRect());
    let n = 0;
    for (const c of cards) {
      for (const d of nodes) {
        if (c.left < d.right && d.left < c.right && c.top < d.bottom && d.top < c.bottom) n++;
      }
    }
    return n;
  });

// h3.focus() on a heading, then where the day's first row and the heading sit.
const focusCheck = (page, sel, below = false) =>
  page.evaluate(async ([sel, below]) => {
    let h = document.querySelector(sel);
    if (!h) return { found: false };
    // From the top every time: a sticky heading that is already stuck counts as visible, so the browser would not scroll
    // and the result would depend on where the previous check left the page.
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    // A heading already fully on screen is not scrolled by focus(), so with `below` set take the first day heading (from
    // the one named on) that starts below the fold, which forces the browser to scroll to it.
    if (below) {
      for (const cand of document.querySelectorAll('.dayhead h3')) {
        if (cand.dataset.day >= h.dataset.day && cand.dataset.day !== 'outside' && cand.getBoundingClientRect().top >= window.innerHeight) {
          h = cand;
          break;
        }
      }
    }
    h.focus();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const day = h.closest('.day');
    const head = day.querySelector('.dayhead').getBoundingClientRect();
    const row = day.querySelector('.r').getBoundingClientRect();
    const hb = h.getBoundingClientRect();
    return {
      found: true,
      focused: document.activeElement === h,
      hIn: hb.top >= 0 && hb.bottom <= window.innerHeight,
      rowIn: row.top >= 0 && row.bottom <= window.innerHeight,
      below: row.top >= head.bottom - 0.5,
      detail: `h ${Math.round(hb.top)}-${Math.round(hb.bottom)} head-bottom ${Math.round(head.bottom)} row ${Math.round(row.top)}-${Math.round(row.bottom)} vh ${window.innerHeight}`,
    };
  }, [sel, below]);

const dayNumbers = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.dayhead h3')]
      .map((h) => (h.textContent.match(/^Day (\d+)/) || [, h.dataset.day === 'outside' ? 'out' : '?'])[1])
      .join(','),
  );

const overlapPairOk = (page) =>
  page.evaluate(() => {
    const pill = (title) => {
      for (const c of document.querySelectorAll('.card')) {
        if (c.querySelector('h4')?.textContent.includes(title)) return c.querySelector('.overlap')?.textContent ?? '';
      }
      return '';
    };
    return pill('Castle tour').includes('Tram 28 ride') && pill('Tram 28 ride').includes('Castle tour');
  });

const rowGeometry = (page) =>
  page.evaluate(() => {
    const row = document.querySelector('.r.travel') ?? document.querySelector('.r');
    // The first two tracks are fixed rem widths (band, rail); the third is 1fr and changes with the viewport.
    return getComputedStyle(row).gridTemplateColumns.split(' ').slice(0, 2).join(' ');
  });

const bandLeftOfRail = (page) =>
  page.evaluate(() => {
    const r = document.querySelector('.r .band.start')?.closest('.r');
    if (!r) return false;
    const b = r.querySelector('.band').getBoundingClientRect();
    const rl = r.querySelector('.rail').getBoundingClientRect();
    return b.width > 0 && b.height > 0 && b.right <= rl.left + 0.5;
  });

const gapAndClear = (page) =>
  page.evaluate(() => {
    const gap = document.querySelector('.r.gap')?.textContent ?? '';
    const clear = document.querySelector('.r.clear')?.textContent ?? '';
    return gap.includes('No stay for the night of') && clear.includes('Nothing planned.');
  });

// The widths named by the plan; 768 is the desktop grid and 767 the phone grid (the breakpoint is 48rem).
const WIDTHS = [1280, 1024, 768, 767, 420, 320];

// 1. Light layout at every width, as the owner, in one page.
await step('layout', async () => {
  const ctx = await newCtx('owner@x.y');
  const page = await ctx.newPage();
  const resp = await openTrip(page, info.trip);
  const csp = (await resp.allHeaders())['content-security-policy'] ?? '';
  rec('document response CSP includes default-src self', csp.includes("default-src 'self'"), csp.slice(0, 80));
  await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Portugal');
  const grids = {};
  lightBg = await bodyBg(page);
  for (const w of WIDTHS) {
    await setWidth(page, w, w <= 420 ? 800 : 900);
    rec(`${w}: no horizontal scroll`, await noHScroll(page));
    rec(`${w}: day headings in order, outside group last`, (await dayNumbers(page)) === '1,2,3,4,5,6,7,out', await dayNumbers(page));
    rec(`${w}: stay band is visible and left of the rail`, await bandLeftOfRail(page));
    const hits = await cardNodeHits(page);
    rec(`${w}: no card box overlaps a rail node`, hits === 0, `${hits} intersections`);
    rec(`${w}: overlap pills name each other`, await overlapPairOk(page));
    rec(`${w}: gap row and Nothing planned row present`, await gapAndClear(page));
    rec(`${w}: zero [style] elements`, (await styleAttrs(page)) === 0);
    const f = await focusCheck(page, 'h3[data-day="2027-05-03"]', true);
    rec(`${w}: day h3 focus keeps the first row below the sticky head and in view`, f.found && f.focused && f.hIn && f.rowIn && f.below, f.detail);
    const o = await focusCheck(page, 'h3[data-day="outside"]');
    rec(`${w}: outside heading focus keeps its first row below the sticky head and in view`, o.found && o.focused && o.hIn && o.rowIn && o.below, o.detail);
    grids[w] = await rowGeometry(page);
  }
  rec('768 (desktop grid) and 767 (phone grid) differ', grids[768] !== grids[767], `${grids[768]} vs ${grids[767]}`);
  rec('420 uses the phone grid', grids[420] === grids[767], `${grids[420]} vs ${grids[767]}`);
  rec('light run has no CSP violation or console CSP error', ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
});

// 2. Dark mode at desktop and phone width.
await step('dark', async () => {
  const ctx = await newCtx('owner@x.y', { colorScheme: 'dark', viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const resp = await openTrip(page, info.trip);
  const csp = (await resp.allHeaders())['content-security-policy'] ?? '';
  rec('dark: document response CSP includes default-src self', csp.includes("default-src 'self'"));
  await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Portugal');
  const bg = await bodyBg(page);
  rec('dark: body background differs from the light run', lightBg !== '' && bg !== lightBg, `${bg} vs ${lightBg}`);
  for (const w of [1280, 420]) {
    await setWidth(page, w);
    rec(`dark ${w}: no horizontal scroll`, await noHScroll(page));
    rec(`dark ${w}: zero [style] elements`, (await styleAttrs(page)) === 0);
    rec(`dark ${w}: no card box overlaps a rail node`, (await cardNodeHits(page)) === 0);
  }
  rec('dark: no CSP violation or console CSP error', ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
});

// 3. Overlapping stays: bands do not nest; the later stay labels the shared nights.
await step('stays', async () => {
  const ctx = await newCtx('owner@x.y', { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await openTrip(page, info.stays);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Two stays');
  const r = await page.evaluate(() => {
    const labels = [];
    let rows = 0;
    let multi = 0;
    for (const day of document.querySelectorAll('.day')) {
      const d = day.querySelector('h3')?.dataset.day ?? '';
      if (d < '2027-06-02' || d > '2027-06-04') continue;
      for (const row of day.querySelectorAll('.r')) {
        rows++;
        if (row.querySelectorAll(':scope > .band').length !== 1) multi++;
        for (const s of row.querySelectorAll(':scope > .band span')) labels.push(s.textContent);
      }
    }
    return { labels: labels.join('|'), rows, multi };
  });
  rec('shared nights show one band labelled with the later stay', r.labels === 'Hotel B', r.labels);
  rec('each row in the shared range has exactly one band element', r.rows > 0 && r.multi === 0, `${r.rows} rows, ${r.multi} with another count`);
  const pill = await page.evaluate(() => {
    for (const c of document.querySelectorAll('.card')) {
      if (c.querySelector('h4')?.textContent.includes('Hotel B')) return c.querySelector('.overlap')?.textContent ?? '';
    }
    return '';
  });
  rec('overlapping stay pill names the other stay', pill.includes('Hotel A'), pill);
  rec('stays trip: no horizontal scroll', await noHScroll(page));
  await ctx.close();
});

// 4. Empty trip and the viewer role.
await step('empty-and-viewer', async () => {
  const ctx = await newCtx('owner@x.y', { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await openTrip(page, info.empty);
  rec('empty trip shows Nothing planned yet.', (await page.locator('.emptystate').innerText()).includes('Nothing planned yet.'));
  await ctx.close();

  const vctx = await newCtx('viewer@x.y', { viewport: { width: 1280, height: 900 } });
  const vp = await vctx.newPage();
  await openTrip(vp, info.trip);
  await vp.waitForFunction(() => document.querySelector('h2')?.textContent === 'Portugal');
  rec('viewer sees the timeline', (await vp.locator('.day').count()) === 8);
  rec('viewer has no Edit trip button', (await vp.getByRole('button', { name: 'Edit trip' }).count()) === 0);
  rec('viewer has no Add item or card Edit buttons', (await vp.getByRole('button', { name: 'Add item' }).count()) === 0 && (await vp.locator('.cardedit').count()) === 0);
  await vctx.close();
});

// 5. Owner, mouse: moving the start date past items lists the stranded plans.
await step('strand-mouse', async () => {
  const ctx = await newCtx('owner@x.y', { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await openTrip(page, info.trip);
  await page.getByRole('button', { name: 'Edit trip' }).click();
  await page.fill('#trip-start', '2027-05-05');
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PUT' || r.request().method() === 'PATCH'),
    page.getByRole('button', { name: 'Save' }).click(),
  ]);
  rec('strand save is refused with 409, not cross_site 403', res.status() === 409, `status ${res.status()}`);
  await page.waitForSelector('ul.strand');
  const text = await page.locator('ul.strand').innerText();
  rec('stranded plans are listed', text.includes('Flight to Lisbon') && text.includes('Hotel Alfama'), text.replace(/\s+/g, ' ').slice(0, 80));
  rec('strand dialog: zero [style] elements', (await styleAttrs(page)) === 0);
  rec('strand dialog: no CSP violation', ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
});


// 6. Owner, keyboard only, from a direct navigation with no prior focus.
await step('keyboard', async () => {
  const ctx = await newCtx('owner@x.y', { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await openTrip(page, info.trip);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Portugal');
  const stops = [];
  // App bar (3), back link, Add item, Types, Share (owner only), Edit trip, then every card's Edit button and Open in maps link.
  const ideaEdits = await page.locator('.ideaedit').count();
  const ideaAdds = await page.locator('.ideaadd').count();
  // The editor's choice controls (Make a choice, Change, Ungroup) are link buttons: one stop each.
  const linkButtons = await page.locator('button.link').count();
  const cardStops = (await page.locator('.cardedit').count()) + (await page.locator('a.maps').count()) + ideaEdits + ideaAdds + linkButtons;
  for (let i = 0; i < 8 + cardStops; i++) {
    await page.keyboard.press('Tab');
    stops.push(await stop(page));
  }
  const names = stops.slice(0, 8);
  rec('Tab passes the app bar links first (Trips, Settings, Sign out)', names[0] === 'a|Trips' && names[1] === 'a|Settings' && names[2] === 'a|Sign out', names.slice(0, 3).join(' ; '));
  rec(
    'then the back link, Add item, Types, Share and Edit trip',
    names[3].startsWith('a|') && names[3].includes('All trips') && names[4].includes('Add item') && names[5] === 'button|Types' && names[6] === 'button|Share' && names[7] === 'button|Edit trip',
    names.slice(3).join(' ; '),
  );
  const maps = stops.slice(8).filter((s) => s.includes('Open in maps'));
  rec(
    'then the Open in maps links in order',
    maps.length === 3 && maps[0].includes('Hotel Alfama') && maps[1].includes('Castle tour') && maps[2].includes('Casa Sintra'),
    maps.join(' ; '),
  );
  rec('every card has an Edit button in the tab order', stops.slice(8).filter((s) => s === 'button|Edit').length === cardStops - 3 - ideaAdds - linkButtons, stops.slice(8).join(' ; '));
  rec(
    'every Make a choice, Change and Ungroup link button is in the tab order',
    linkButtons > 0 && stops.slice(8).filter((s) => s === 'button|Make a choice' || s === 'button|Change' || s === 'button|Ungroup').length === linkButtons,
    stops.slice(8).join(' ; '),
  );
  rec('every day heading and the Anytime header has an Add idea button in the tab order', ideaAdds > 0 && stops.slice(8).filter((s) => s.includes('Add idea')).length === ideaAdds, stops.slice(8).join(' ; '));
  rec('no day heading is a tab stop', !stops.some((s) => s.startsWith('h3|')));
  rec('day headings carry tabindex -1', await page.evaluate(() => [...document.querySelectorAll('.dayhead h3')].every((h) => h.getAttribute('tabindex') === '-1')));
  for (let i = 0; i < cardStops; i++) await page.keyboard.press('Shift+Tab');
  rec('Shift+Tab returns to Edit trip', (await stop(page)) === 'button|Edit trip');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dialog');
  rec('Enter on Edit trip opens the dialog', (await page.locator('.dialog h2').innerText()) === 'Edit trip');

  let atStart = false;
  for (let i = 0; i < 6 && !atStart; i++) {
    atStart = await page.evaluate(() => document.activeElement?.id === 'trip-start');
    if (!atStart) await page.keyboard.press('Tab');
  }
  rec('Tab reaches the start date field', atStart);
  await page.keyboard.type('05052027');
  const val = await page.inputValue('#trip-start');
  rec('typing the date from the keyboard sets the start date', val === '2027-05-05', val);
  let atSave = false;
  for (let i = 0; i < 12 && !atSave; i++) {
    atSave = (await stop(page)) === 'button|Save';
    if (!atSave) await page.keyboard.press('Tab');
  }
  rec('Tab reaches Save', atSave);
  const [res] = await Promise.all([page.waitForResponse((r) => r.request().method() === 'PUT' || r.request().method() === 'PATCH'), page.keyboard.press('Enter')]);
  rec('keyboard save is refused with 409', res.status() === 409, `status ${res.status()}`);
  await page.waitForSelector('ul.strand');
  rec('keyboard strand refusal lists the plans', (await page.locator('ul.strand').innerText()).includes('Flight to Lisbon'));
  // Back to the start date field, then forward with Tab only: the list is the next stop after the date fields.
  for (let i = 0; i < 12 && (await page.evaluate(() => document.activeElement?.id)) !== 'trip-start'; i++) {
    await page.keyboard.press('Shift+Tab');
  }
  let onList = false;
  for (let i = 0; i < 8 && !onList; i++) {
    await page.keyboard.press('Tab');
    onList = await page.evaluate(() => document.activeElement === document.querySelector('ul.strand'));
  }
  rec('the stranded-plans list is reachable by keyboard and becomes the active element', onList);
  rec('the list is labelled by the alert line', await page.evaluate(() => document.querySelector('ul.strand')?.getAttribute('aria-labelledby') === 'trip-alert'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
  rec('Escape after typing shows the discard prompt with focus on Keep editing', (await stop(page)) === 'button|Keep editing');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dialog [role="group"]', { state: 'detached' });
  rec(
    'Keep editing returns to the form with the typed date and focus on the list that asked to close',
    (await page.inputValue('#trip-start')) === '2027-05-05' && (await page.evaluate(() => document.activeElement === document.querySelector('ul.strand'))),
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dialog [role="group"][aria-label="Discard changes?"]');
  await page.keyboard.press('Tab');
  rec('Tab from Keep editing reaches Discard', (await stop(page)) === 'button|Discard');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dialog', { state: 'detached' });
  rec('Discard closes the dialog', (await page.locator('.dialog').count()) === 0);
  rec('focus returns to Edit trip', (await stop(page)) === 'button|Edit trip');
  rec('keyboard run: zero [style] elements', (await styleAttrs(page)) === 0);
  rec('keyboard run: no CSP violation', ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
});

// 7. Settings, "When reminders are sent": hour and zone by keyboard only, kept over a reload, layout at 420 and 1280.
await step('settings reminder time', async () => {
  const ctx = await newCtx('owner@x.y', { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const settingsUrl = `${BASE}/#/settings`;
  await page.goto(settingsUrl);
  await page.waitForSelector('#send-hour');
  const activeId = () => page.evaluate(() => document.activeElement?.id ?? '');
  const tabTo = async (id) => {
    for (let i = 0; i < 40 && (await activeId()) !== id; i++) await page.keyboard.press('Tab');
    return (await activeId()) === id;
  };
  const statusText = (testid) => page.locator(`[data-testid="${testid}"]`);
  const saved = (testid) =>
    statusText(testid)
      .filter({ hasText: /^Saved/ })
      .waitFor({ timeout: 8000 })
      .then(
        () => true,
        () => false,
      );

  rec('settings: the later-update note is present', (await page.locator('.offnote', { hasText: 'Reminders start working in a later update.' }).count()) === 1);
  rec('settings: Tab reaches the send hour select', await tabTo('send-hour'));
  const hour0 = await page.inputValue('#send-hour');
  await page.keyboard.press('ArrowDown');
  const hour1 = await page.inputValue('#send-hour');
  rec('settings: ArrowDown picks the next hour', hour1 !== hour0, `${hour0} -> ${hour1}`);
  rec('settings: the hour says Saved.', await saved('hour-status'));
  await page.keyboard.press('Tab');
  rec('settings: Tab reaches the time zone select', (await activeId()) === 'time-zone', await activeId());
  const zone0 = await page.inputValue('#time-zone');
  await page.keyboard.press('ArrowDown');
  const zone1 = await page.inputValue('#time-zone');
  rec('settings: ArrowDown picks another zone', zone1 !== zone0, `${zone0} -> ${zone1}`);
  await page.keyboard.press('Tab');
  rec('settings: Tab reaches Save time zone', (await stop(page)) === 'button|Save time zone', await stop(page));
  await page.keyboard.press('Enter');
  rec('settings: the zone says Saved', await saved('zone-status'));

  await page.reload();
  await page.waitForSelector('#send-hour');
  rec('settings: the hour is kept over a reload', (await page.inputValue('#send-hour')) === hour1);
  rec('settings: the zone is kept over a reload', (await page.inputValue('#time-zone')) === zone1);

  for (const w of [420, 1280]) {
    await setWidth(page, w);
    rec(`settings ${w}: no horizontal overflow`, await noHScroll(page));
    const boxes = await page.evaluate(() =>
      [...document.querySelectorAll('.zonebtns button')].map((b) => {
        const r = b.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    rec(`settings ${w}: both zone buttons are at least 44px tall`, boxes.length === 2 && boxes.every((b) => b.h >= 44), JSON.stringify(boxes));
    if (w === 420) {
      const section = await page.evaluate(() => document.querySelector('.zonebtns')?.getBoundingClientRect().width ?? 0);
      rec(
        'settings 420: the buttons are stacked and full width',
        boxes.length === 2 && boxes[1].y > boxes[0].y && boxes.every((b) => Math.abs(b.w - section) <= 1),
        JSON.stringify(boxes),
      );
    }
  }
  rec('settings: no CSP violation', ctx.cspHits.length === 0, ctx.cspHits.join(' | '));
  await ctx.close();
});

await finish();

