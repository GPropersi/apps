'use strict';
// Node tests of static/status.js with stubbed fetch, timers and a tiny fake DOM (no dependencies, so the digest-pinned
// node image needs no install step). Run by platform/status/test_web.sh: node --test web/status.test.cjs
process.env.TZ = 'America/Los_Angeles';

const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../static/status.js');

// ---- fake DOM ---------------------------------------------------------------------------------------------------

class Text {
  constructor(doc, data) { this.doc = doc; this.parent = null; this.nodeType = 3; this._data = String(data); }
  get data() { return this._data; }
  set data(v) { this._data = String(v); this.doc.log.push(this); }
  get textContent() { return this._data; }
  get isConnected() { return connected(this); }
}

class El {
  constructor(doc, tag) {
    this.doc = doc; this.parent = null; this.nodeType = 1; this.tagName = tag.toUpperCase();
    this.childNodes = []; this.attrs = {}; this._class = ''; this.listeners = {}; this.open = false; this.hidden = false; this.disabled = false;
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get className() { return this._class; }
  set className(v) { this._class = String(v); this.doc.log.push(this); }
  get isConnected() { return connected(this); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this._detachAll(); this._add(new Text(this.doc, v)); this.doc.log.push(this); }
  _detachAll() { this.childNodes.forEach((n) => { n.parent = null; }); this.childNodes = []; }
  _add(n) { if (n.parent) { n.parent._drop(n); } n.parent = this; this.childNodes.push(n); }
  _drop(n) { this.childNodes = this.childNodes.filter((c) => c !== n); n.parent = null; }
  _coerce(n) { return typeof n === 'string' ? new Text(this.doc, n) : n; }
  appendChild(n) { this._add(n); this.doc.log.push(this); return n; }
  removeChild(n) { this._drop(n); this.doc.log.push(this); return n; }
  insertBefore(n, ref) {
    if (n.parent) { n.parent._drop(n); }
    n.parent = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) { this.childNodes.push(n); } else { this.childNodes.splice(i, 0, n); }
    this.doc.log.push(this);
    return n;
  }
  replaceChildren(...nodes) { this._detachAll(); nodes.forEach((n) => this._add(this._coerce(n))); this.doc.log.push(this); }
  contains(n) { for (let c = n; c; c = c.parent) { if (c === this) { return true; } } return false; }
  setAttribute(k, v) { if (k === 'class') { this._class = String(v); } else { this.attrs[k] = String(v); } this.doc.log.push(this); }
  getAttribute(k) { return k === 'class' ? this._class : (k in this.attrs ? this.attrs[k] : null); }
  hasAttribute(k) { return k in this.attrs; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  click() { (this.listeners.click || []).forEach((fn) => fn({})); }
  focus() { this.doc.activeElement = this; }
  _match(sel) {
    if (sel.startsWith('.')) { return this._class.split(/\s+/).includes(sel.slice(1)); }
    return this.tagName === sel.toUpperCase();
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => n.children.forEach((c) => { if (c._match(sel)) { out.push(c); } walk(c); });
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function connected(n) { for (let c = n; c; c = c.parent) { if (c.isRoot) { return true; } } return false; }

class Doc {
  constructor() {
    this.log = [];
    this.body = new El(this, 'body');
    this.body.isRoot = true;
    this.activeElement = this.body;
    this.hidden = false;
    this.listeners = {};
  }
  createElement(t) { return new El(this, t); }
  createTextNode(d) { return new Text(this, d); }
  getElementById(id) {
    const walk = (n) => { for (const c of n.children) { if (c.attrs.id === id) { return c; } const r = walk(c); if (r) { return r; } } return null; };
    return walk(this.body);
  }
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  fire(t) { (this.listeners[t] || []).forEach((fn) => fn({})); }
}

function el(doc, tag, attrs = {}, cls = '') {
  const e = doc.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => { e.attrs[k] = v; });
  e._class = cls;
  return e;
}

// ---- page, view and environment fixtures -----------------------------------------------------------------------

const COLLECTED = '2026-11-28T22:02:10Z'; // 14:02:10 PST
const collectedMs = Date.parse(COLLECTED);

function buildPage(doc) {
  const add = (parent, e) => { parent.childNodes.push(e); e.parent = parent; return e; };
  const main = add(doc.body, el(doc, 'main'));
  const banner = add(main, el(doc, 'div', { id: 'banner', role: 'status' }, 'banner ok'));
  add(banner, el(doc, 'strong')).childNodes.push(new Text(doc, 'All systems healthy.'));
  add(main, el(doc, 'div', { id: 'alerts' }));
  add(add(main, el(doc, 'section')), el(doc, 'div', { id: 'apps-body' })).childNodes.push(Object.assign(el(doc, 'ul', { id: 'apps-list' }, 'items')));
  doc.getElementById('apps-body').children[0].parent = doc.getElementById('apps-body');
  add(main, el(doc, 'p', { id: 'apps-asof' }));
  add(add(main, el(doc, 'section')), el(doc, 'ul', { id: 'platform-list' }, 'items'));
  add(main, el(doc, 'p', { id: 'platform-asof' }));
  ['mem', 'bk', 'jobs'].forEach((k) => { add(main, el(doc, 'div', { id: k + '-body' })); add(main, el(doc, 'p', { id: k + '-asof' })); });
  const status = add(main, el(doc, 'span', { id: 'asof', 'data-collected': COLLECTED }, 'status'));
  status.childNodes.push(new Text(doc, 'Data from server'));
  add(main, el(doc, 'span', { id: 'refresh-slot' }));
}

const pill = (cls, text) => ({ class: cls, icon: '●', text });
function app(name, health, href) {
  return {
    key: name, name, href: href || '', pill: pill(health.toLowerCase(), health), ids: '', last_seen: '', info: 'Deployed [[time:2026-11-27T22:05:00Z|dt]] · v1',
    has_meter: true, mem_pct: 40, mem_label: '40% of memory cap', notes: [], runs_label: 'Recent runs (1)', runs_err: '',
    runs: [{ started: '[[time:2026-11-28T15:00:04Z|dt]]', job: 'scan', result: 'ok', took: '1.2 s' }]
  };
}
function view(o = {}) {
  return Object.assign({
    collected_at: COLLECTED, generated_at: COLLECTED, stale: false,
    banner: { class: 'ok', headline: 'All systems healthy.', detail: 'Checked [[time:2026-11-28T22:02:10Z|hm]].' },
    apps: { err: null, empty: false, as_of: COLLECTED, items: [app('birthdays', 'Healthy', 'https://birthdays.example.test'), app('chores', 'Down')] },
    platform: { as_of: COLLECTED, items: [{ name: 'Postgres', pill: pill('healthy', 'Up'), detail: '' }] },
    memory: { err: null, as_of: COLLECTED, unknown: '', has_meter: true, mem_pct: 46, pill: null, text: '1.9 GiB used.', conns: 'Postgres connections: 7 of 60.', pgbouncer: 'PgBouncer: not needed yet.' },
    backup: { err: null, as_of: COLLECTED, neutral: '', pill: pill('healthy', 'OK'), text: 'Finished [[time:2026-11-28T11:41:00Z|dt]].' },
    jobs: { err: null, as_of: COLLECTED, neutral: '', text: 'Runner heartbeat 8 s ago.' }
  }, o);
}

const ok = (v) => ({ ok: true, status: 200, type: 'basic', json: async () => v });

function makeEnv() {
  const doc = new Doc();
  buildPage(doc);
  const clock = { t: collectedMs + 30000 };
  const timers = [];
  const calls = [];
  const assigned = [];
  const env = {
    document: doc, Intl, now: () => clock.t,
    location: { assign: (u) => assigned.push(u) },
    setInterval: (fn, ms) => { const t = { fn, ms, on: true }; timers.push(t); return t; },
    clearInterval: (t) => { if (t) { t.on = false; } },
    fetch: (url, opts) => { calls.push({ url, opts }); return env.next(); },
    next: () => Promise.resolve(ok(view()))
  };
  return { env, doc, clock, timers, calls, assigned, page: create(env) };
}

// Never hand a DOM node to assert.equal/deepEqual: nodes link to parent and document, and a failure diff of them
// explodes in memory. Compare identity with same() and describe nodes with short strings.
const same = (a, b, msg) => assert.ok(a === b, msg + ' (got ' + desc(a) + ', want ' + desc(b) + ')');
function desc(n) {
  if (!n) { return String(n); }
  if (n.nodeType === 3) { return 'text:' + n.data.slice(0, 40); }
  return n.tagName + '#' + (n.attrs.id || '') + '.' + n._class + ':' + n.textContent.slice(0, 40);
}
const id = (doc, i) => doc.getElementById(i);
const pollTimer = (h) => h.timers.find((t) => t.ms === 30000);
const outsideStatus = (h, entries) => entries.filter((n) => !id(h.doc, 'asof').contains(n));

// ---- tests ------------------------------------------------------------------------------------------------------

test('no Refresh now button exists before the script runs, and start adds it', async () => {
  const h = makeEnv();
  assert.equal(h.doc.querySelectorAll('button').length, 0);
  await h.page.start();
  assert.equal(id(h.doc, 'refresh').textContent, 'Refresh now');
});

test('time tokens convert to the viewer zone with a zone label and a UTC title', async () => {
  const h = makeEnv();
  await h.page.start();
  const t = id(h.doc, 'banner').querySelector('time');
  assert.equal(t.textContent, '14:02 PST');
  assert.equal(t.getAttribute('datetime'), COLLECTED);
  assert.equal(t.getAttribute('title'), '2026-11-28 22:02:10 UTC');
  const dep = id(h.doc, 'apps-list').querySelector('.info').querySelector('time');
  assert.equal(dep.textContent, 'Nov 27, 14:05 PST');
});

test('server-rendered UTC times are converted once at load', async () => {
  const h = makeEnv();
  const t = el(h.doc, 'time', { datetime: COLLECTED, 'data-fmt': 'hms', title: 'x' });
  t.childNodes.push(new Text(h.doc, '22:02:10 UTC'));
  t.parent = id(h.doc, 'jobs-body');
  id(h.doc, 'jobs-body').childNodes.push(t);
  h.env.next = () => new Promise(() => {});
  h.page.start();
  assert.equal(t.textContent, '14:02:10 PST');
});

test('the data-age line is computed from collected_at and recomputed between polls', async () => {
  const h = makeEnv();
  await h.page.start();
  const line = id(h.doc, 'asof');
  assert.equal(line.textContent, 'Data from 14:02:10 PST, 30 s old.');
  assert.equal(line.getAttribute('role'), null, 'the status line is plain text, not a live region');
  h.clock.t += 12000;
  const calls = h.calls.length;
  h.page.tickAge();
  assert.equal(line.textContent, 'Data from 14:02:10 PST, 42 s old.');
  assert.equal(h.calls.length, calls, 'the age tick does not fetch');
});

test('app names are links for Healthy and Degraded rows and plain text otherwise', async () => {
  const h = makeEnv();
  const items = [app('a-ok', 'Healthy', 'https://a-ok.example.test'), app('b-deg', 'Degraded', 'https://b-deg.example.test'),
    app('c-down', 'Down'), app('d-unk', 'Unknown'), app('e-stale', 'Stale')];
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: false, as_of: '', items } })));
  await h.page.start();
  const lis = id(h.doc, 'apps-list').children;
  const linked = lis.map((li) => li.querySelector('.name').querySelector('a') !== null);
  assert.deepEqual(linked, [true, true, false, false, false]);
  assert.equal(lis[0].querySelector('a').getAttribute('href'), 'https://a-ok.example.test');
});

test('only https links are made; a javascript: href renders as plain text', async () => {
  const h = makeEnv();
  const items = [app('a-ok', 'Healthy', 'javascript:alert(1)')];
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: false, as_of: '', items } })));
  await h.page.start();
  const li = id(h.doc, 'apps-list').children[0];
  assert.equal(li.querySelector('a'), null);
});

test('a banner the server already rendered (data-banner) is not rewritten by the first poll', async () => {
  const h = makeEnv();
  const banner = id(h.doc, 'banner');
  banner.attrs['data-banner'] = JSON.stringify(view().banner);
  h.doc.log.length = 0;
  await h.page.start();
  const inBanner = h.doc.log.filter((n) => n === banner || banner.contains(n)).length;
  assert.equal(inBanner, 0, 'the live region must not be rewritten on load');
});

test('status.js never uses an HTML-parsing or code-evaluating API', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../static/status.js'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function/.test(src), false);
});

test('a poll with an unchanged view writes nothing outside the status line', async () => {
  const h = makeEnv();
  await h.page.start();
  h.doc.log.length = 0;
  await h.page.refresh();
  const writes = outsideStatus(h, h.doc.log).map(desc);
  assert.equal(writes.length, 0, 'unexpected writes: ' + writes.join(' | '));
});

test('an unchanged server banner is not rewritten even though its converted time text differs', async () => {
  const h = makeEnv();
  await h.page.start();
  const banner = id(h.doc, 'banner');
  const before = banner.querySelector('time');
  assert.notEqual(before.textContent, '22:02:10Z');
  h.doc.log.length = 0;
  await h.page.refresh();
  assert.equal(h.doc.log.filter((n) => n === banner || banner.contains(n)).length, 0);
  same(banner.querySelector('time'), before, 'the same <time> node, untouched');
});

test('a failed refresh under 90 s of data age leaves the banner; past 90 s it is rewritten and then restored', async () => {
  const h = makeEnv();
  await h.page.start();
  const banner = id(h.doc, 'banner');
  const original = banner.textContent;
  h.env.next = () => Promise.resolve({ ok: false, status: 503, type: 'basic', json: async () => ({}) });
  h.clock.t = collectedMs + 60000;
  await h.page.refresh();
  assert.equal(banner.textContent, original, 'under 90 s the banner is unchanged');
  h.clock.t = collectedMs + 120000;
  await h.page.refresh();
  assert.match(banner.textContent, /^Showing data from 14:02 PST\. It may be out of date\.$/);
  assert.equal(banner.className, 'banner warn');
  assert.ok(banner.querySelector('time'), 'the time stays a time element');
  h.env.next = () => Promise.resolve(ok(view()));
  await h.page.refresh();
  assert.equal(banner.textContent, original, 'the last server banner is restored on the next success');
  assert.equal(banner.className, 'banner ok');
  assert.equal(banner.querySelector('time').textContent, '14:02 PST');
});

test('a 5xx, a rejection and a 200 that is not JSON all show Can\'t refresh with Retry', async () => {
  const bad = [
    () => Promise.resolve({ ok: false, status: 502, type: 'basic', json: async () => ({}) }),
    () => Promise.reject(new Error('offline')),
    () => Promise.resolve({ ok: true, status: 200, type: 'basic', json: async () => { throw new SyntaxError('not json'); } })
  ];
  for (const next of bad) {
    const h = makeEnv();
    await h.page.start();
    h.env.next = next;
    await h.page.refresh();
    const alert = id(h.doc, 'alerts').children[0];
    assert.ok(alert, 'an alert is shown');
    assert.equal(alert.getAttribute('role'), 'alert');
    assert.match(alert.textContent, /Can't refresh\. Showing data from 14:02:10 PST\./);
    assert.equal(alert.querySelector('button').textContent, 'Retry');
    assert.equal(h.page.state.expired, false);
  }
});

test('an opaque redirect, 401 and 403 show the session-expired message with Reload', async () => {
  const cases = [{ ok: false, status: 0, type: 'opaqueredirect' }, { ok: false, status: 401, type: 'basic' }, { ok: false, status: 403, type: 'basic' }];
  for (const res of cases) {
    const h = makeEnv();
    await h.page.start();
    h.env.next = () => Promise.resolve(res);
    await h.page.refresh();
    const alert = id(h.doc, 'alerts').children[0];
    assert.match(alert.textContent, /Your session expired\. Reload to sign in again\./);
    assert.equal(alert.getAttribute('role'), 'alert');
    assert.equal(alert.querySelector('button').textContent, 'Reload');
    assert.equal(h.calls[h.calls.length - 1].opts.redirect, 'manual');
  }
});

test('after expiry the banner is rewritten, the timer stops, and Refresh now becomes Reload without fetching', async () => {
  const h = makeEnv();
  await h.page.start();
  const refresh = id(h.doc, 'refresh');
  refresh.focus();
  h.env.next = () => Promise.resolve({ ok: false, status: 401, type: 'basic' });
  await h.page.refresh();
  assert.equal(pollTimer(h).on, false, 'the poll timer stopped');
  assert.match(id(h.doc, 'banner').textContent, /^Showing data from 14:02 PST\. It may be out of date\.$/);
  assert.equal(refresh.textContent, 'Reload');
  assert.equal(refresh.disabled, false);
  same(h.doc.activeElement, refresh, 'focus stays on the button');
  const calls = h.calls.length;
  refresh.click();
  assert.deepEqual(h.assigned, ['/']);
  h.doc.fire('visibilitychange');
  await h.page.refresh();
  assert.equal(h.calls.length, calls, 'no further requests after expiry');
});

test('the Reload alert button does the same as Refresh now after expiry', async () => {
  const h = makeEnv();
  await h.page.start();
  h.env.next = () => Promise.resolve({ ok: false, status: 0, type: 'opaqueredirect' });
  await h.page.refresh();
  id(h.doc, 'alerts').children[0].querySelector('button').click();
  assert.deepEqual(h.assigned, ['/']);
});

test('focus moves to Refresh now when a successful poll removes the focused Retry button', async () => {
  const h = makeEnv();
  await h.page.start();
  h.env.next = () => Promise.reject(new Error('offline'));
  await h.page.refresh();
  const retry = id(h.doc, 'alerts').children[0].querySelector('button');
  retry.focus();
  h.env.next = () => Promise.resolve(ok(view()));
  retry.click();
  await h.page.refresh();
  assert.equal(id(h.doc, 'alerts').children.length, 0);
  same(h.doc.activeElement, id(h.doc, 'refresh'), 'focus on Refresh now');
});

test('focus moves to Refresh now when a link is replaced by text', async () => {
  const h = makeEnv();
  await h.page.start();
  const link = id(h.doc, 'apps-list').children[0].querySelector('a');
  link.focus();
  const down = view({ apps: { err: null, empty: false, as_of: '', items: [app('birthdays', 'Down'), app('chores', 'Down')] } });
  h.env.next = () => Promise.resolve(ok(down));
  await h.page.refresh();
  same(h.doc.activeElement, id(h.doc, 'refresh'), 'focus on Refresh now');
});

test('rows are patched by app key, not by position, and re-sorted only when nothing in the list is in use', async () => {
  const h = makeEnv();
  await h.page.start();
  const list = id(h.doc, 'apps-list');
  const [first, second] = list.children;
  assert.deepEqual(list.children.map((li) => li.getAttribute('data-app')), ['birthdays', 'chores']);
  const reordered = view({ apps: { err: null, empty: false, as_of: '', items: [app('chores', 'Down'), app('birthdays', 'Healthy', 'https://birthdays.example.test')] } });
  h.env.next = () => Promise.resolve(ok(reordered));

  second.querySelector('details').open = true; // an open details inside the list
  await h.page.refresh();
  assert.deepEqual(list.children.map((li) => li.getAttribute('data-app')), ['birthdays', 'chores'], 'no re-sort while a details is open');
  same(list.children[0], first, 'the same node, patched in place');

  second.querySelector('details').open = false;
  await h.page.refresh();
  assert.deepEqual(list.children.map((li) => li.getAttribute('data-app')), ['chores', 'birthdays']);
  same(list.children[0], second, 'the moved node');
});

test('no re-sort while focus is inside the apps list', async () => {
  const h = makeEnv();
  await h.page.start();
  const list = id(h.doc, 'apps-list');
  list.children[0].querySelector('a').focus();
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: false, as_of: '', items: [app('chores', 'Down'), app('birthdays', 'Healthy', 'https://birthdays.example.test')] } })));
  await h.page.refresh();
  assert.deepEqual(list.children.map((li) => li.getAttribute('data-app')), ['birthdays', 'chores']);
});

test('Checking... shows while a fetch is in flight, at most one request runs, and the button keeps focus', async () => {
  const h = makeEnv();
  await h.page.start();
  const refresh = id(h.doc, 'refresh');
  refresh.focus();
  let release;
  h.env.next = () => new Promise((r) => { release = r; });
  const calls = h.calls.length;
  const a = h.page.refresh();
  const b = h.page.refresh();
  assert.equal(h.calls.length, calls + 1, 'one request shared by the button and the timer');
  assert.equal(id(h.doc, 'asof').textContent, 'Checking...');
  assert.equal(id(h.doc, 'asof').getAttribute('role'), null);
  assert.equal(refresh.disabled, false);
  same(h.doc.activeElement, refresh, 'focus stays on the button');
  release(ok(view()));
  await Promise.all([a, b]);
  assert.match(id(h.doc, 'asof').textContent, /^Data from 14:02:10 PST, /);
});

test('polling pauses while the tab is hidden and refetches when it becomes visible', async () => {
  const h = makeEnv();
  await h.page.start();
  const calls = h.calls.length;
  h.doc.hidden = true;
  pollTimer(h).fn();
  assert.equal(h.calls.length, calls, 'a hidden tab does not poll');
  h.doc.hidden = false;
  h.doc.fire('visibilitychange');
  assert.equal(h.calls.length, calls + 1);
});

test('a source-error card has no role, and an empty registry shows its own text', async () => {
  const h = makeEnv();
  const err = view({ apps: { err: { title: "Couldn't read the apps list.", detail: 'apps.tsv: missing' }, empty: false, as_of: '', items: [] } });
  h.env.next = () => Promise.resolve(ok(err));
  await h.page.start();
  const card = id(h.doc, 'apps-body').children[0];
  assert.equal(card.className, 'alert');
  assert.equal(card.getAttribute('role'), null);
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: true, as_of: '', items: [] } })));
  await h.page.refresh();
  assert.match(id(h.doc, 'apps-body').textContent, /No apps are registered yet/);
  h.env.next = () => Promise.resolve(ok(view()));
  await h.page.refresh();
  assert.equal(id(h.doc, 'apps-list').children.length, 2, 'the list comes back after an error');
});

test('server text is set as text, never parsed as markup', async () => {
  const h = makeEnv();
  const evil = app('web', 'Healthy');
  evil.runs = [{ started: '', job: '<img src=x onerror=1>', result: '<script>1</script>', took: '1 s' }];
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: false, as_of: '', items: [evil] } })));
  await h.page.start();
  const cell = id(h.doc, 'apps-list').querySelector('.runsbody').querySelector('table');
  assert.match(cell.textContent, /<script>1<\/script>/);
  assert.equal(h.doc.querySelectorAll('script').length, 0);
  assert.equal(h.doc.querySelectorAll('img').length, 0);
});

test('app ids patch: a markup display name is literal text, a notifs app shows its app_id, and an empty ids removes the line', async () => {
  const h = makeEnv();
  const evil = app('web', 'Healthy');
  evil.ids = '<b>x</b> & y (app_id apps_a0b0c0d0e0)';
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: false, as_of: '', items: [evil] } })));
  await h.page.start();
  const line = id(h.doc, 'apps-list').querySelector('.ids');
  assert.equal(line.textContent, '<b>x</b> & y (app_id apps_a0b0c0d0e0)');
  assert.equal(h.doc.querySelectorAll('b').length, 0, 'no element is created from the display name');
  const plain = app('web', 'Healthy');
  h.env.next = () => Promise.resolve(ok(view({ apps: { err: null, empty: false, as_of: '', items: [plain] } })));
  await h.page.refresh();
  assert.equal(id(h.doc, 'apps-list').querySelector('.ids'), null, 'a row with no ids shows neither');
});
