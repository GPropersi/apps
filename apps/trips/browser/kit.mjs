// Shared helpers of the Trips real-browser specs (timeline.test.mjs, editor.test.mjs, sharing.test.mjs). A helper, never run on its own.
// Run by apps/trips/test_browser.sh inside the pinned Playwright image against the Go harness (TestBrowserHarness in
// internal/app): the real handler and the real CSP over a fake store. Never the live site.
//
// Env: READY = the harness ready file, ENGINE (chromium|firefox|webkit), STEP_TIMEOUT_MS (default 20000), RUN_TIMEOUT_MS
// (the spec's own default, a hard watchdog that names the phase it died in).
//
// Never asserts on DOM nodes or node lists: only short strings, counts and booleans leave the page.
import { readFileSync } from 'node:fs';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };
const networkBlipRe = /ERR_NETWORK_CHANGED|interrupted by another navigation to "chrome-error:/;

// Records CSP violations the page logs to its console into ctx.cspHits.
function watchPageForCsp(ctx, page) {
  page.on('console', (m) => {
    const t = m.text();
    if (/CSPV|Content Security Policy|Refused to/.test(t)) ctx.cspHits.push(t.slice(0, 160));
  });
}

// Launches the engine and returns the helpers. `runTimeoutMs` is the spec's watchdog default and `expectedMinChecks` the
// count of distinct checks of a full run (raise it when checks are added, so a silently dropped one fails the run).
export async function createKit({ runTimeoutMs, expectedMinChecks }) {
  const engine = process.env.ENGINE || 'chromium';
  const stepTimeout = Number(process.env.STEP_TIMEOUT_MS || 20000);
  const runTimeout = Number(process.env.RUN_TIMEOUT_MS || runTimeoutMs);
  const info = JSON.parse(readFileSync(process.env.READY, 'utf8'));
  // The exact origin the harness reports, so a write's Origin matches its Host (a different spelling is a 403 cross_site).
  const BASE = `https://127.0.0.1:${info.port}`;
  const tripUrl = (id) => `${BASE}/#/trips/${id}`;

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

  // Chromium aborts a navigation with ERR_NETWORK_CHANGED when a host interface comes or goes (other Docker tests do
  // that); nothing reached the server then, so a GET retry is safe. Any other error still fails the step. Only page.goto
  // and page.reload (a reload re-requests the document, so it is as safe as a goto; `pinned 420` once died on it) are
  // retried, never a write.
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
    ctx.email = email;
    await ctx.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => console.error('CSPV ' + e.violatedDirective + ' ' + e.blockedURI));
    });
    const newPage = ctx.newPage.bind(ctx);
    ctx.newPage = async () => {
      const page = await newPage();
      watchPageForCsp(ctx, page);
      const goto = page.goto.bind(page);
      page.goto = (...args) => retryingGoto(page, goto, args);
      const reload = page.reload.bind(page);
      page.reload = (...args) => retryingGoto(page, reload, args);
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

  // The active element as a short string: "body", or "<tag>|<text>".
  const stop = (page) =>
    page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return 'body';
      return e.tagName.toLowerCase() + '|' + (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    });

  // One API call as a context's identity. Never retried: a write that reached the server must not be sent twice.
  async function api(ctx, method, path, data) {
    const res = await ctx.request.fetch(BASE + path, {
      method,
      headers: { Origin: BASE, 'X-Test-Email': ctx.email, 'Content-Type': 'application/json' },
      data: data === undefined ? undefined : JSON.stringify(data),
    });
    const text = await res.text();
    return { status: res.status(), json: text === '' ? null : JSON.parse(text) };
  }

  // True once the page region holds a message containing `text`.
  async function hasNotice(page, text) {
    try {
      await page.locator('section.notices', { hasText: text }).waitFor({ timeout: 8000 });
      return true;
    } catch {
      return false;
    }
  }

  // Prints the summary line the script reads, closes the browser and exits with the run's result.
  async function finish() {
    phase = 'close';
    await browser.close();
    clearTimeout(watchdog);
    const pass = out.filter(Boolean).length;
    const fail = out.length - pass;
    console.log(`SUMMARY ${engine} ${process.env.SPEC || 'spec'} ${version} ${pass} pass, ${fail} fail in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (pass + fail < expectedMinChecks) {
      console.log(`FAIL ${engine}: only ${pass + fail} checks ran, expected at least ${expectedMinChecks} (a step died early or checks were dropped)`);
      process.exit(1);
    }
    process.exit(fail === 0 && pass > 0 ? 0 : 1);
  }

  return { engine, info, BASE, tripUrl, log, rec, step, newCtx, openTrip, setWidth, noHScroll, styleAttrs, stop, api, hasNotice, finish, browser };
}
