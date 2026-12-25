// Real-browser test of the admin portal form flow, one engine per run (ENGINE=chromium|firefox|webkit).
// Run by platform/access/test_browser.sh inside the pinned Playwright image against the Go harness
// (TestBrowserHarness in cmd/admin-portal), which has no Cloudflare Access and no Cloudflare API behind it.
//
// Env: READY = the harness ready file ({"port":N,"audit":"<path>"}), ENGINE, STEP_TIMEOUT_MS (default 20000),
// RUN_TIMEOUT_MS (default 150000, a hard watchdog that names the phase it died in).
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };
const engine = process.env.ENGINE || 'chromium';
const stepTimeout = Number(process.env.STEP_TIMEOUT_MS || 20000);
const runTimeout = Number(process.env.RUN_TIMEOUT_MS || 150000);
const info = JSON.parse(readFileSync(process.env.READY, 'utf8'));
const HOST = 'admin.example.test';
const BASE = `https://${HOST}`;

// The per-engine total of rec() checks today; raise it when checks are added, so a silently dropped one fails the run.
const EXPECTED_MIN_CHECKS = 94;
const out = [];
let phase = 'start';
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${engine}: ${msg}`);
const rec = (name, ok, detail = '') => {
  out.push(ok);
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

// A hung engine must name its phase instead of stalling the suite.
const watchdog = setTimeout(() => {
  log(`FAIL watchdog: still in phase "${phase}" after ${runTimeout}ms`);
  process.exit(3);
}, runTimeout);

const auditLines = () => {
  try {
    return readFileSync(info.audit, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const last = () => {
  const l = auditLines();
  return l.length ? JSON.parse(l[l.length - 1]) : {};
};

// A tiny CONNECT proxy sends HOST:443 to the harness port, so every engine reaches "https://admin.example.test" as-is.
const proxy = createServer();
proxy.on('connect', (req, sock, head) => {
  const up = connect(info.port, '127.0.0.1', () => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
  up.on('error', () => sock.destroy());
  sock.on('error', () => up.destroy());
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));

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

const desc = (page) =>
  page.evaluate(() => {
    const e = document.activeElement;
    if (!e) return 'none';
    const al = e.getAttribute('aria-label');
    return e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (al ? '[' + al + ']' : '') + ':' + (e.textContent || '').trim().slice(0, 30);
  });

// portal.js moves focus to the h1 in its init, which runs after the navigation commits; under CPU contention a read of
// the focus right after goto/waitForURL saw <body> (seen in chromium). Wait (bounded) for it; a focus that never
// arrives still fails the check that reads it next.
const h1Focused = (page) => page.waitForFunction(() => document.activeElement && document.activeElement.tagName === 'H1', null, { timeout: 5000 }).catch(() => {});

async function tabTo(page, pred, max = 15) {
  const seen = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const d = await desc(page);
    seen.push(d);
    if (pred(d)) return { ok: true, seen };
  }
  return { ok: false, seen };
}

phase = 'launch';
log(`launching ${engine}`);
const browser = await engines[engine].launch({ proxy: { server: `http://127.0.0.1:${proxy.address().port}` }, timeout: stepTimeout });
const version = browser.version();
log(`version ${version}`);
const newCtx = async (opts = {}) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...opts });
  ctx.setDefaultTimeout(stepTimeout);
  ctx.setDefaultNavigationTimeout(stepTimeout);
  // Chromium aborts a navigation with net::ERR_NETWORK_CHANGED when a host network interface appears or goes away, which
  // the Docker tests running beside this one do (bridge networks). Nothing reached the server then, so a retry of that
  // exact error is safe; any other navigation error still fails the step. Chromium then loads its own error page
  // (chrome-error://chromewebdata/), and a goto issued at once is "interrupted by another navigation" to it (seen on
  // main after the first retry was added), so each retry waits for the error page to settle and that interruption
  // counts as the same network blip. Up to 3 attempts: interface changes can arrive in a burst. A retry is safe because
  // every goto here is a GET that never reached the server. Each retry first waits (up to 2 s) for the chrome-error page
  // to commit, then for its load, so the next goto does not collide with that pending commit.
  const networkBlipRe = /ERR_NETWORK_CHANGED|interrupted by another navigation to "chrome-error:/;
  const networkBlip = (e) => networkBlipRe.test(String(e.message));
  const newPage = ctx.newPage.bind(ctx);
  ctx.newPage = async () => {
    const page = await newPage();
    const goto = page.goto.bind(page);
    page.goto = async (...args) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await goto(...args);
        } catch (e) {
          if (!networkBlip(e) || attempt === 3) throw e;
          const why = String(e.message).split('\n')[0].slice(0, 120);
          log(`retrying goto (attempt ${attempt + 1}) after a network change: ${args[0]} (${why})`);
          await page.waitForURL(/^chrome-error:/, { timeout: 2000 }).catch(() => {});
          await page.waitForLoadState('load').catch(() => {});
        }
      }
    };
    return page;
  };
  return ctx;
};
const bannerText = async (page) => (await page.locator('#result').innerText()).replace(/\s+/g, ' ').slice(0, 90);

// 1. Real add and remove with the mouse (the original bug): same-origin form POSTs must reach the guard with a real Origin.
await step('add-remove', async () => {
  const ctx = await newCtx();
  const page = await ctx.newPage();
  const n0 = auditLines().length;
  await page.goto(BASE + '/');
  const title = await page.title();
  rec('list loads', title.endsWith('Admin portal'), title);
  // Interact only once portal.js has run its init (it moves focus to the h1 and installs the submit lock): a click
  // during first-page startup under CPU contention never produced the /add POST (seen once in chromium, 20 s timeout).
  await page.waitForFunction(() => document.activeElement && document.activeElement.tagName === 'H1');
  await page.fill('#email', 'newperson@example.test');
  const [review] = await Promise.all([page.waitForResponse((r) => r.url() === BASE + '/add' && r.request().method() === 'POST'), page.click('text=Review add')]);
  rec('first same-origin add POST is accepted (a refusal here is the Origin: null case)', review.status() === 200, `status ${review.status()} origin-sent ${JSON.stringify((await review.request().allHeaders()).origin ?? null)}`);
  rec('review page shows add confirm', (await page.locator('.diff').innerText()).includes('newperson@example.test'));
  await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.click('button:has-text("Add newperson@example.test")')]);
  const banner = await bannerText(page);
  rec('add banner', banner.includes('Added newperson@example.test.'), banner);
  const a = last();
  rec('add audited', auditLines().length === n0 + 1 && a.action === 'add' && a.result === 'ok' && a.actor === 'portal:admin@example.test' && a.after === a.before + 1, `${a.actor} ${a.action} ${a.result} ${a.before}->${a.after}`);
  await Promise.all([page.waitForURL((u) => u.pathname === '/rm'), page.click('button[aria-label="Remove newperson@example.test"]')]);
  await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.click('button:has-text("Remove newperson@example.test")')]);
  const banner2 = await bannerText(page);
  rec('remove banner', banner2.includes('Removed newperson@example.test.'), banner2);
  rec('removed email is gone from the list', !(await page.locator('body').innerText()).includes('Remove newperson@example.test') && (await page.locator('button[aria-label="Remove newperson@example.test"]').count()) === 0);
  const r = last();
  rec('remove audited', r.action === 'rm' && r.result === 'ok' && r.before === r.after + 1, `${r.actor} ${r.action} ${r.result} ${r.before}->${r.after}`);
  await ctx.close();
});

// 2. A cross-site POST from another origin is refused and changes nothing.
await step('cross-origin', async () => {
  const ctx = await newCtx();
  const page = await ctx.newPage();
  await ctx.route('https://evil.example.test/**', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: `<form id="f" method="post" action="${BASE}/add/confirm"><input name="email" value="attacker@example.test"><input name="n" value="3"></form>`,
    }),
  );
  const n0 = auditLines().length;
  // Submit only after the evil page has fully loaded: a form submitted from an inline script during parsing is a
  // navigation that can be superseded by the page's own load under CPU contention, so the POST never left (seen in chromium).
  await page.goto('https://evil.example.test/', { waitUntil: 'load' });
  // Also wait for the refused POST's own navigation to commit: the next goto would otherwise be interrupted by it (seen in firefox).
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.url() === BASE + '/add/confirm' && r.request().method() === 'POST'),
    page.waitForURL((u) => u.pathname === '/add/confirm'),
    page.evaluate(() => document.getElementById('f').submit()),
  ]);
  const body = (await resp.text()).trim().slice(0, 40);
  rec('cross-origin POST refused', resp.status() === 403, `status ${resp.status()} body "${body}"`);
  rec('cross-origin POST changed nothing', auditLines().length === n0);
  await page.goto(BASE + '/');
  const listText = await page.locator('body').innerText();
  rec('group unchanged after the refused POST (list rendered, attacker absent)', listText.includes('bob@example.test') && !listText.includes('attacker@example.test'));
  await ctx.close();
});

// 3. Keyboard-only pass (Tab, Enter, Cancel, invalid-email focus).
await step('keyboard', async () => {
  const ctx = await newCtx();
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await page.waitForLoadState('load');
  await h1Focused(page);
  rec('focus starts on h1 after load', (await desc(page)).startsWith('h1'), await desc(page));
  let t = await tabTo(page, (d) => d.startsWith('input#email'));
  rec('Tab reaches the email input', t.ok, t.seen.join(' > '));
  await page.keyboard.type('kbd@example.test');
  await Promise.all([page.waitForURL((u) => u.pathname === '/add'), page.keyboard.press('Enter')]);
  await h1Focused(page);
  rec('focus on h1 on the confirm page', (await desc(page)).startsWith('h1'), await desc(page));
  t = await tabTo(page, (d) => d.includes('Cancel'));
  rec('Tab reaches Cancel', t.ok, t.seen.join(' > '));
  await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.keyboard.press('Enter')]);
  await h1Focused(page);
  rec('Enter on Cancel returns to the list, focus on h1', (await desc(page)).startsWith('h1'), await desc(page));
  t = await tabTo(page, (d) => d.startsWith('input#email'));
  rec('Tab reaches the email input after Cancel', t.ok, t.seen.join(' > '));
  await page.keyboard.type('kbd@example.test');
  await Promise.all([page.waitForURL((u) => u.pathname === '/add'), page.keyboard.press('Enter')]);
  t = await tabTo(page, (d) => d.startsWith('button') && d.includes('Add kbd@example.test'));
  rec('Tab reaches the Confirm add button', t.ok, t.seen.join(' > '));
  await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.keyboard.press('Enter')]);
  await h1Focused(page);
  rec('Enter on Confirm lands on the list with a banner, focus on h1', (await page.locator('#result').innerText()).includes('Added kbd@example.test.') && (await desc(page)).startsWith('h1'), await desc(page));
  t = await tabTo(page, (d) => d.includes('[Remove kbd@example.test]'));
  rec('Tab reaches Remove for the new person', t.ok, t.seen.join(' > '));
  await Promise.all([page.waitForURL((u) => u.pathname === '/rm'), page.keyboard.press('Enter')]);
  t = await tabTo(page, (d) => d.startsWith('button') && d.includes('Remove kbd@example.test'));
  rec('Tab reaches the Confirm remove button', t.ok, t.seen.join(' > '));
  await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.keyboard.press('Enter')]);
  rec('keyboard remove audited', last().action === 'rm' && last().result === 'ok', `${last().action} ${last().result}`);
  // Invalid email: focus goes to the input and aria-invalid is set.
  t = await tabTo(page, (d) => d.startsWith('input#email'));
  rec('Tab reaches the email input again', t.ok, t.seen.join(' > '));
  await page.keyboard.type('not-an-email');
  await Promise.all([page.waitForResponse((r) => r.url() === BASE + '/add' && r.request().method() === 'POST'), page.keyboard.press('Enter')]);
  await page.waitForLoadState('load');
  await page.waitForSelector('#email-err');
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'email');
  const af = await desc(page);
  const inv = await page.locator('#email').getAttribute('aria-invalid');
  rec('invalid email: focus on the input, aria-invalid=true', af.startsWith('input#email') && inv === 'true', `${af} aria-invalid=${inv}`);
  await ctx.close();
});

// 4. Layout at 390 and 320, light and dark.
// Measure only once the current document has finished loading (its stylesheet included): a selector can appear while the
// stylesheet is still pending, and unstyled controls measure ~17px tall.
const layout = async (page) => {
  await page.waitForFunction(() => document.readyState === 'complete');
  return page.evaluate(() => {
    const ctl = [...document.querySelectorAll('button, a.button, a[href], [role=button], input:not([type=hidden])')];
    const hs = ctl.map((e) => e.getBoundingClientRect().height);
    return {
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      n: ctl.length,
      min: hs.length ? Math.round(Math.min(...hs)) : -1,
      small: hs.filter((h) => h < 44).length,
    };
  });
};
for (const [w, h] of [[390, 844], [320, 640]]) {
  for (const scheme of ['light', 'dark']) {
    await step(`layout ${w} ${scheme}`, async () => {
      const ctx = await newCtx({ viewport: { width: w, height: h }, colorScheme: scheme });
      const page = await ctx.newPage();
      await page.goto(BASE + '/');
      const l1 = await layout(page);
      rec(`list ${w}px ${scheme}: no horizontal scroll`, l1.sw <= l1.iw, `scrollWidth ${l1.sw} <= ${l1.iw}`);
      rec(`list ${w}px ${scheme}: controls >= 44px`, l1.n > 0 && l1.small === 0, `controls ${l1.n}, min ${l1.min}, under44 ${l1.small}`);
      const measure = async (label) => {
        const l = await layout(page);
        rec(`${label} ${w}px ${scheme}: no horizontal scroll`, l.sw <= l.iw, `scrollWidth ${l.sw} <= ${l.iw}`);
        rec(`${label} ${w}px ${scheme}: controls >= 44px`, l.n > 0 && l.small === 0, `controls ${l.n}, min ${l.min}, under44 ${l.small}`);
      };
      const long = 'a'.repeat(58) + '@example.test';
      await page.fill('#email', long);
      await Promise.all([page.waitForURL((u) => u.pathname === '/add'), page.click('text=Review add')]);
      await measure('confirm (long email)');
      await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.click(`button:has-text("Add ${long}")`)]);
      await page.waitForSelector('#result');
      await measure('list with banner');
      await Promise.all([page.waitForURL((u) => u.pathname === '/rm'), page.click(`button[aria-label="Remove ${long}"]`)]);
      await measure('remove confirm (long email)');
      await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.click(`button:has-text("Remove ${long}")`)]);
      await measure('list with remove banner');
      await Promise.all([page.waitForURL((u) => u.pathname === '/rm'), page.click('button[aria-label="Remove bob@example.test"]')]);
      await measure('remove confirm (existing member)');
      await page.goto(BASE + '/');
      await page.fill('#email', 'bad');
      await Promise.all([page.waitForResponse((r) => r.url() === BASE + '/add' && r.request().method() === 'POST'), page.click('text=Review add')]);
      await page.waitForSelector('#email-err');
      await measure('invalid email error');
      const dark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
      rec(`scheme ${scheme} applied (${w}px)`, dark === (scheme === 'dark'), `prefers-dark=${dark}`);
      await ctx.close();
    });
  }
}

// 5. Accessibility wiring (attributes and the accessibility tree), not a screen-reader check.
await step('a11y', async () => {
  const ctx = await newCtx();
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  rec('result region is role=status', (await page.locator('#result').getAttribute('role')) === 'status');
  rec('h1 is focusable (tabindex=-1)', (await page.locator('h1').getAttribute('tabindex')) === '-1');
  rec('email input has a label', (await page.getByLabel('Email address').count()) === 1);
  rec('email input described by the hint', (await page.locator('#email').getAttribute('aria-describedby')) === 'email-hint');
  const nRemove = await page.locator('button.danger').count();
  const nUnlabelled = await page.locator('button.danger').evaluateAll((els) => els.filter((e) => !(e.getAttribute('aria-label') || '').startsWith('Remove ')).length);
  rec('every Remove button has an aria-label', nRemove > 0 && nUnlabelled === 0, `buttons ${nRemove}, unlabelled ${nUnlabelled}`);
  rec('sections are labelled', (await page.locator('section[aria-labelledby]').count()) === 2);
  const tree = await page.locator('body').ariaSnapshot();
  rec('accessibility tree has a level-1 heading and a main landmark', /- heading .*\[level=1\]/.test(tree) && /- main/.test(tree), tree.split('\n').slice(0, 3).join(' | ').slice(0, 120));
  await page.fill('#email', 'bad');
  await Promise.all([page.waitForResponse((r) => r.url() === BASE + '/add' && r.request().method() === 'POST'), page.click('text=Review add')]);
  await page.waitForSelector('#email-err');
  const d = await page.locator('#email').getAttribute('aria-describedby');
  rec('invalid email: aria-describedby names the error', (d || '').includes('email-err'), d || '');
  const ai = await page.locator('#email').getAttribute('aria-invalid');
  const errText = (await page.locator('#email-err').innerText()).trim();
  rec('invalid email: aria-invalid=true and the error text is non-empty', ai === 'true' && errText.length > 0, `aria-invalid=${ai} text "${errText.slice(0, 40)}"`);
  rec('invalid email: result region still role=status', (await page.locator('#result').getAttribute('role')) === 'status');
  await ctx.close();
});

phase = 'close';
await browser.close();
proxy.close();
clearTimeout(watchdog);
const pass = out.filter(Boolean).length;
const fail = out.length - pass;
console.log(`SUMMARY ${engine} ${version} ${pass} pass, ${fail} fail in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (pass + fail < EXPECTED_MIN_CHECKS) {
  console.log(`FAIL ${engine}: only ${pass + fail} checks ran, expected at least ${EXPECTED_MIN_CHECKS} (a step died early or checks were dropped)`);
  process.exit(1);
}
process.exit(fail === 0 && pass > 0 ? 0 : 1);
