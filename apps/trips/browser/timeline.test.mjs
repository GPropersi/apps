// Real-browser test of the Trips timeline, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by apps/trips/test_browser.sh inside the pinned Playwright image against the Go harness (TestBrowserHarness in
// internal/app): the real handler and the real CSP over a fake store. Never the live site.
//
// Env: READY = the harness ready file ({"port":N,"trip":id,"empty":id,"stays":id}), ENGINE, STEP_TIMEOUT_MS (default
// 20000), RUN_TIMEOUT_MS (default 150000, a hard watchdog that names the phase it died in).
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { readFileSync } from 'node:fs';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };
const engine = process.env.ENGINE || 'chromium';
const stepTimeout = Number(process.env.STEP_TIMEOUT_MS || 20000);
const runTimeout = Number(process.env.RUN_TIMEOUT_MS || 150000);
const info = JSON.parse(readFileSync(process.env.READY, 'utf8'));
// The exact origin the harness reports, so a write's Origin matches its Host (a different spelling is a 403 cross_site).
const BASE = `https://127.0.0.1:${info.port}`;
const tripUrl = (id) => `${BASE}/#/trips/${id}`;

// The count of distinct checks of a full run; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 96;
const out = [];
let phase = 'start';
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${engine}: ${msg}`);
const rec = (name, ok, detail = '') => {
  out.push(ok);
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

const watchdog = setTimeout(() => {
  log(`FAIL watchdog: still in phase "${phase}" after ${runTimeout}ms`);
  process.exit(3);
}, runTimeout);

async function step(name, fn) {
  phase = name;
  const s = Date.now();
  log(`phase ${name}: start`);
  try {
    await fn();
    log(`phase ${name}: end in ${Date.now() - s}ms`);
  } catch (e) {
    rec(name, false, 'threw ' + String(e.message).split('\n')[0].slice(0, 200));
  }
}

phase = 'launch';
log(`launching ${engine}`);
const browser = await engines[engine].launch({ timeout: stepTimeout });
const version = browser.version();
log(`version ${version}`);

// The light run's body background, read by the dark run.
let lightBg = '';

const networkBlipRe =/ERR_NETWORK_CHANGED|interrupted by another navigation to "chrome-error:/;

// Records CSP violations the page logs to its console into ctx.cspHits.
function watchPageForCsp(ctx, page) {
  page.on('console', (m) => {
    const t = m.text();
    if (/CSPV|Content Security Policy|Refused to/.test(t)) ctx.cspHits.push(t.slice(0, 160));
  });
}

// Chromium aborts a navigation with ERR_NETWORK_CHANGED when a host interface comes or goes (other Docker tests do
// that); nothing reached the server then, so a GET retry is safe. Any other error still fails the step.
async function retryingGoto(page, goto, args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await goto(...args);
    } catch (e) {
      if (!networkBlipRe.test(String(e.message)) || attempt === 3) throw e;
      log(`retrying goto (attempt ${attempt + 1}) after a network change`);
      await page.waitForURL(/^chrome-error:/, { timeout: 2000 }).catch(() => {});
      await page.waitForLoadState('load').catch(() => {});
    }
  }
}

// A context for one persona. Every page reports CSP violations (the event and the console) into ctx.cspHits.
async function newCtx(email, opts = {}) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'en-US', extraHTTPHeaders: { 'X-Test-Email': email }, ...opts });
  ctx.setDefaultTimeout(stepTimeout);
  ctx.setDefaultNavigationTimeout(stepTimeout);
  ctx.cspHits = [];
  await ctx.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error('CSPV ' + e.violatedDirective + ' ' + e.blockedURI));
  });
  const newPage = ctx.newPage.bind(ctx);
  ctx.newPage = async () => {
    const page = await newPage();
    watchPageForCsp(ctx, page);
    const goto = page.goto.bind(page);
    page.goto = (...args) => retryingGoto(page, goto, args);
    return page;
  };
  return ctx;
}

// Opens a trip and waits for its body (the day list or the empty state); returns the document response.
async function openTrip(page, id) {
  const resp = await page.goto(tripUrl(id));
  await page.waitForSelector('ol.days, .emptystate');
  return resp;
}

async function setWidth(page, w, h = 900) {
  await page.setViewportSize({ width: w, height: h });
  await page.waitForFunction((w) => window.innerWidth === w, w);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

const noHScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const styleAttrs = (page) => page.evaluate(() => document.querySelectorAll('[style]').length);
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
const stop = (page) =>
  page.evaluate(() => {
    const e = document.activeElement;
    if (!e || e === document.body) return 'body';
    return e.tagName.toLowerCase() + '|' + (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  });

await step('keyboard', async () => {
  const ctx = await newCtx('owner@x.y', { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await openTrip(page, info.trip);
  await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'Portugal');
  const stops = [];
  // App bar (3), back link, Add item, Types, Edit trip, then every card's Edit button and Open in maps link.
  const cardStops = (await page.locator('.cardedit').count()) + (await page.locator('a.maps').count());
  for (let i = 0; i < 7 + cardStops; i++) {
    await page.keyboard.press('Tab');
    stops.push(await stop(page));
  }
  const names = stops.slice(0, 7);
  rec('Tab passes the app bar links first (Trips, Settings, Sign out)', names[0] === 'a|Trips' && names[1] === 'a|Settings' && names[2] === 'a|Sign out', names.slice(0, 3).join(' ; '));
  rec(
    'then the back link, Add item, Types and Edit trip',
    names[3].startsWith('a|') && names[3].includes('All trips') && names[4].includes('Add item') && names[5] === 'button|Types' && names[6] === 'button|Edit trip',
    names.slice(3).join(' ; '),
  );
  const maps = stops.slice(7).filter((s) => s.includes('Open in maps'));
  rec(
    'then the Open in maps links in order',
    maps.length === 3 && maps[0].includes('Hotel Alfama') && maps[1].includes('Castle tour') && maps[2].includes('Casa Sintra'),
    maps.join(' ; '),
  );
  rec('every card has an Edit button in the tab order', stops.slice(7).filter((s) => s === 'button|Edit').length === cardStops - 3, stops.slice(7).join(' ; '));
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

phase = 'close';
await browser.close();
clearTimeout(watchdog);
const pass = out.filter(Boolean).length;
const fail = out.length - pass;
console.log(`SUMMARY ${engine} ${version} ${pass} pass, ${fail} fail in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (pass + fail < EXPECTED_MIN_CHECKS) {
  console.log(`FAIL ${engine}: only ${pass + fail} checks ran, expected at least ${EXPECTED_MIN_CHECKS} (a step died early or checks were dropped)`);
  process.exit(1);
}
process.exit(fail === 0 && pass > 0 ? 0 : 1);
