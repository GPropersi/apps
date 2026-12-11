// Behaviour tests for app.js (the path in APP_JS, relative to the template root; default internal/app/static/app.js)
// against a hand-rolled fake document and htmx event bus.
// Assertions are on strings, numbers and booleans only: never assert.equal/deepEqual on a node (a failing deepEqual
// prints the whole cyclic parent/document graph and can OOM the host); node identity is assert.ok(a === b).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '..', process.env.APP_JS ?? 'internal/app/static/app.js'), 'utf8');

const MSG = {
  unreachable: "Can't reach the app right now. Reload the page, or try again in a minute.",
  unconfirmed: "We couldn't confirm your sign-in. Reload the page to try again.",
  refused: 'That request was refused. Reload the page and try again.',
  expired: 'Your sign-in has expired. Reload the page to sign in again.',
  generic: 'Something went wrong on our side. Try again in a minute.',
  copied: 'Copied.',
  copyFailed: "Couldn't copy. Select the text and copy it yourself.",
};

// ---- the fake DOM: only what app.js uses; anything else throws ----

class Text {
  constructor(data) {
    this.nodeType = 3;
    this.data = data;
    this.parentNode = null;
  }
  get textContent() {
    return this.data;
  }
}

const SIMPLE = /^([a-zA-Z0-9]+)?((?:[#.][\w-]+|\[[\w-]+(?:=[\w-]+)?\])*)$/;

class El {
  constructor(doc, tag) {
    this.doc = doc;
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = {};
    this.childNodes = [];
    this.parentNode = null;
    this.hidden = false;
    this.value = '';
  }
  get id() {
    return this.attrs.id || '';
  }
  set className(v) {
    this.attrs.class = v;
  }
  get classList() {
    return { contains: (c) => (this.attrs.class || '').split(/\s+/).includes(c) };
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    return k in this.attrs;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  appendChild(n) {
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  removeChild(n) {
    this.childNodes = this.childNodes.filter((c) => c !== n);
    n.parentNode = null;
    return n;
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.childNodes.forEach((c) => {
      c.parentNode = null;
    });
    this.childNodes = [];
    if (v !== '') {
      this.appendChild(new Text(String(v)));
    }
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) {
      n = n.parentNode;
    }
    return n === this.doc.root;
  }
  focus() {
    this.doc.focused = this;
  }
  scrollIntoView() {
    this.doc.scrolled.push(this.id || this.tagName);
  }
  matches(selector) {
    return selector.split(',').some((part) => {
      const m = SIMPLE.exec(part.trim());
      if (!m) {
        throw new Error('fake document: unsupported selector ' + part);
      }
      if (m[1] && m[1].toUpperCase() !== this.tagName) {
        return false;
      }
      const rest = m[2] || '';
      const tokens = rest.match(/[#.][\w-]+|\[[\w-]+(?:=[\w-]+)?\]/g) || [];
      return tokens.every((tok) => {
        if (tok[0] === '#') return this.id === tok.slice(1);
        if (tok[0] === '.') return this.classList.contains(tok.slice(1));
        const [k, v] = tok.slice(1, -1).split('=');
        return v === undefined ? this.hasAttribute(k) : this.getAttribute(k) === v;
      });
    });
  }
  closest(selector) {
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) {
      if (n.matches(selector)) return n;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (n) => {
      n.childNodes.forEach((c) => {
        if (c.nodeType === 1) {
          if (c.matches(selector)) out.push(c);
          walk(c);
        }
      });
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class Doc {
  constructor() {
    this.root = new El(this, 'html');
    this.handlers = {};
    this.focused = null;
    this.scrolled = [];
  }
  createElement(tag) {
    return new El(this, tag);
  }
  createTextNode(t) {
    return new Text(t);
  }
  getElementById(id) {
    return this.root.querySelectorAll('#' + id)[0] || null;
  }
  querySelectorAll(sel) {
    return this.root.querySelectorAll(sel);
  }
  addEventListener(type, fn) {
    (this.handlers[type] = this.handlers[type] || []).push(fn);
  }
  // Fires an event at target; returns it (defaultPrevented tells whether a listener cancelled it).
  fire(type, target, detail = {}, extra = {}) {
    const evt = { type, target, detail, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    (this.handlers[type] || []).forEach((fn) => fn(evt));
    return evt;
  }
}

function el(doc, tag, attrs = {}, children = []) {
  const e = doc.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === 'class') e.className = v;
    else e.setAttribute(k, v);
  });
  children.forEach((c) => e.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c));
  return e;
}

// The page: the notes section, the task section and the phone shell, with the ids and attributes the server renders.
function loadPage(opts = {}) {
  const doc = new Doc();
  // Real pages render the hidden indicator with text ("Sending…"), so a region's raw textContent is never empty.
  const indicator = (id) => el(doc, 'span', { class: 'htmx-indicator', id }, ['Sending…']);
  const body = el(doc, 'body', {}, [
    el(doc, 'div', { id: 'page-alert', role: 'alert' }),
    el(doc, 'form', { id: 'addform', 'data-alert': 'add-alert' }, [
      el(doc, 'input', { id: 'newnote', 'aria-invalid': 'true' }),
      el(doc, 'button', { id: 'add', type: 'submit', 'data-busy-lock': '' }, ['Add']),
      el(doc, 'div', { id: 'newnote-msg' }, [el(doc, 'p', { class: 'fielderr', id: 'newnote-err' }, ['bad'])]),
    ]),
    el(doc, 'p', { id: 'add-status' }, [indicator('add-indicator')]),
    el(doc, 'div', { id: 'add-alert', role: 'alert' }),
    el(doc, 'div', { id: 'notes-region' }, [el(doc, 'ul', { class: 'items', 'aria-label': 'Notes' })]),
    el(doc, 'form', { id: 'runform', 'data-alert': 'task-alert' }, [el(doc, 'button', { id: 'run', type: 'submit', autofocus: '' }, ['Run'])]),
    el(doc, 'div', { id: 'task-result' }),
    el(doc, 'p', { id: 'task-status' }, [indicator('task-indicator')]),
    el(doc, 'div', { id: 'task-alert', role: 'alert' }),
    el(doc, 'h2', { id: 'phone-h', tabindex: '-1' }),
    el(doc, 'div', { id: 'phone-alert', role: 'alert' }),
    el(doc, 'div', { id: 'secret-slot' }),
    el(doc, 'div', { id: 'phone-body' }, [
      el(doc, 'button', { id: 'setup', type: 'button', 'data-busy-lock': '', 'data-alert': 'phone-alert' }, ['Set up phone']),
      el(doc, 'button', { id: 'sendtest', type: 'button', 'data-clear-status': 'test-status', 'data-alert': 'phone-alert' }, ['Send test']),
      el(doc, 'button', { id: 'opener', type: 'button', 'data-alert': 'phone-alert' }, ['Remove']),
      el(doc, 'select', { id: 'dest-kind' }),
      el(doc, 'div', { id: 'dest-url-msg' }, [
        el(doc, 'p', { class: 'hint', id: 'dest-url-hint' }, ['discord hint']),
        Object.assign(el(doc, 'p', { class: 'hint', id: 'dest-url-hint-webhook' }, ['webhook hint']), { hidden: true }),
      ]),
    ]),
    el(doc, 'p', { id: 'test-status' }, [indicator('test-indicator'), 'stale']),
    el(doc, 'p', { id: 'destinations-status' }, [indicator('dest-indicator')]),
    el(doc, 'div', { id: 'confirm-slot' }),
  ]);
  doc.root.appendChild(body);
  let reloads = 0;
  const clip = opts.clip || { written: [], writeText(t) { this.written.push(t); return Promise.resolve(); } };
  const win = { location: { reload() { reloads += 1; } }, navigator: opts.noClipboard ? {} : { clipboard: clip } };
  const ctx = vm.createContext({ document: doc, window: win });
  vm.runInContext(source, ctx);
  const get = (id) => doc.getElementById(id);
  return {
    doc, get, clip, reloads: () => reloads,
    text: (id) => get(id).textContent,
    // The text of a status region without its hidden indicator spans.
    msg: (id) => get(id).childNodes.filter((n) => !(n.nodeType === 1 && n.classList.contains('htmx-indicator'))).map((n) => n.textContent).join(''),
    paras: (id) => get(id).querySelectorAll('p').length,
    focusedKey: () => (doc.focused ? doc.focused.id || (doc.focused.hasAttribute('data-reload') ? 'reload' : doc.focused.tagName) : 'none'),
    // Fires beforeSwap for a response and returns whether the swap was cancelled.
    swap: (elt, status, fragment, target = 'notes-region') => {
      const detail = { elt, target: get(target), shouldSwap: true, isError: false, xhr: { status, getResponseHeader: (h) => (fragment && h === 'X-App-Fragment' ? '1' : null) } };
      doc.fire('htmx:beforeSwap', elt, detail);
      return { cancelled: detail.shouldSwap === false, detail };
    },
    error: (elt, status, verb = 'get', target = 'notes-region') => doc.fire('htmx:responseError', elt, { elt, target: get(target), requestConfig: { verb }, xhr: { status } }),
    locked: () => get('add').getAttribute('aria-disabled') === 'true',
  };
}

const tick = () => new Promise((r) => setImmediate(r));

// ---- failures and messages ----

test('sendError shows the unreachable message with Reload in the trigger alert region', () => {
  const p = loadPage();
  p.doc.fire('htmx:sendError', p.get('addform'), { elt: p.get('addform'), target: p.get('notes-region') });
  assert.equal(p.get('add-alert').querySelector('p').textContent, MSG.unreachable);
  assert.ok(p.get('add-alert').querySelector('[data-reload]') !== null);
  assert.ok(p.doc.scrolled.includes('add-alert'));
});

test('only a failed GET relabels the list as last loaded; a failed Add POST and another target do not', () => {
  const label = (p) => p.get('notes-region').querySelector('ul.items').getAttribute('aria-label');
  const post = loadPage();
  post.error(post.get('addform'), 502, 'post');
  assert.equal(label(post), 'Notes');
  post.doc.fire('htmx:sendError', post.get('addform'), { elt: post.get('addform'), target: post.get('notes-region'), requestConfig: { verb: 'post' } });
  assert.equal(label(post), 'Notes');
  const other = loadPage();
  other.error(other.get('opener'), 502, 'get', 'phone-body');
  assert.equal(label(other), 'Notes');
  const refresh = loadPage();
  refresh.doc.fire('htmx:sendError', refresh.get('addform'), { elt: refresh.get('addform'), target: refresh.get('notes-region'), requestConfig: { verb: 'get' } });
  assert.equal(label(refresh), 'Notes (last loaded)');
});

test('status 0 and 5xx statuses at 502 or above show the unreachable message, keeping the list and relabelling once', () => {
  for (const status of [0, 502, 504]) {
    const p = loadPage();
    p.error(p.get('addform'), status);
    assert.equal(p.paras('add-alert'), 1, 'status ' + status);
    assert.equal(p.get('add-alert').querySelector('p').textContent, MSG.unreachable, 'status ' + status);
    p.error(p.get('addform'), status);
    assert.equal(p.paras('add-alert'), 1);
    assert.equal(p.get('notes-region').querySelector('ul.items').getAttribute('aria-label'), 'Notes (last loaded)');
    assert.ok(p.get('notes-region').querySelector('ul.items') !== null);
  }
});

test('a 401 shows the page banner with Reload focused and locks the page', () => {
  const p = loadPage();
  p.error(p.get('addform'), 401);
  assert.equal(p.get('page-alert').querySelector('p').textContent, MSG.unconfirmed);
  assert.equal(p.focusedKey(), 'reload');
  assert.ok(p.locked());
  assert.equal(p.get('add-alert').childNodes.length, 0);
});

test('403, 413 and 415 show the refused message in the trigger region', () => {
  for (const status of [403, 413, 415]) {
    const p = loadPage();
    p.error(p.get('runform'), status);
    assert.equal(p.get('task-alert').querySelector('p').textContent, MSG.refused, 'status ' + status);
    assert.equal(p.get('page-alert').childNodes.length, 0);
  }
});

test('beforeSwap then responseError for 401, 403, 413, 415 and 502 write exactly one message and never cancel', () => {
  const finals = { 401: ['page-alert', MSG.unconfirmed], 403: ['task-alert', MSG.refused], 413: ['task-alert', MSG.refused], 415: ['task-alert', MSG.refused], 502: ['task-alert', MSG.unreachable] };
  for (const [status, [region, msg]] of Object.entries(finals)) {
    const p = loadPage();
    const r = p.swap(p.get('runform'), Number(status), false);
    assert.equal(r.cancelled, false, 'beforeSwap left ' + status + ' alone');
    assert.equal(p.get(region).childNodes.length, 0);
    p.error(p.get('runform'), Number(status));
    assert.equal(p.paras(region), 1, 'one message for ' + status);
    assert.equal(p.get(region).querySelector('p').textContent, msg);
  }
});

test('a 2xx without the fragment header is an expired session: swap cancelled, Reload focused, page locked', () => {
  const p = loadPage();
  const r = p.swap(p.get('runform'), 200, false);
  assert.ok(r.cancelled);
  assert.equal(p.get('task-alert').querySelector('p').textContent, MSG.expired);
  assert.equal(p.paras('task-alert'), 1);
  assert.equal(p.focusedKey(), 'reload');
  assert.ok(p.locked());
});

test('400, 404, 408, 414, 500 and 501 without the header are cancelled with the generic message, once', () => {
  for (const status of [400, 404, 408, 414, 500, 501]) {
    const p = loadPage();
    const r = p.swap(p.get('addform'), status, false);
    assert.ok(r.cancelled, 'status ' + status);
    assert.equal(p.paras('add-alert'), 1);
    assert.equal(p.get('add-alert').querySelector('p').textContent, MSG.generic, 'status ' + status);
    assert.ok(!p.locked());
  }
});

test('a 204 and any response with the header are never cancelled', () => {
  const p = loadPage();
  assert.equal(p.swap(p.get('addform'), 204, false).cancelled, false);
  for (const status of [200, 422, 429, 500]) {
    assert.equal(p.swap(p.get('addform'), status, true).cancelled, false, 'status ' + status);
  }
  assert.equal(p.get('add-alert').childNodes.length, 0);
});

test('data-alert resolution: own region, phone trigger, and the page-alert fallback', () => {
  const p = loadPage();
  p.error(p.get('opener'), 403);
  assert.equal(p.paras('phone-alert'), 1);
  const bare = el(p.doc, 'button', { id: 'bare' });
  p.get('phone-body').appendChild(bare);
  p.swap(bare, 404, false);
  // the bare button sits in #phone-body, which has no data-alert, so the message lands in #page-alert
  assert.equal(p.get('page-alert').querySelector('p').textContent, MSG.generic);
});

// ---- locking and double submit ----

test('while locked a beforeRequest is cancelled: button, form (Enter), and a control that arrived later', () => {
  const p = loadPage();
  p.error(p.get('addform'), 401);
  assert.ok(p.doc.fire('htmx:beforeRequest', p.get('add'), { elt: p.get('add') }).defaultPrevented);
  assert.ok(p.doc.fire('htmx:beforeRequest', p.get('addform'), { elt: p.get('addform') }).defaultPrevented);
  const late = el(p.doc, 'button', { id: 'late' });
  p.get('phone-body').appendChild(late);
  assert.equal(late.hasAttribute('aria-disabled'), false);
  assert.ok(p.doc.fire('htmx:beforeRequest', late, { elt: late }).defaultPrevented);
  assert.ok(p.doc.fire('htmx:confirm', late, { elt: late }).defaultPrevented);
  assert.equal(p.get('run').getAttribute('aria-disabled'), 'true');
  assert.equal(p.get('page-alert').querySelector('[data-reload]').hasAttribute('aria-disabled'), false);
});

test('an aria-disabled trigger is cancelled at beforeRequest and at confirm, and a cancelled request clears nothing', () => {
  const p = loadPage();
  p.get('add').setAttribute('aria-disabled', 'true');
  p.get('add-alert').appendChild(el(p.doc, 'p', {}, ['old']));
  assert.ok(p.doc.fire('htmx:confirm', p.get('addform'), { elt: p.get('addform') }).defaultPrevented);
  assert.ok(p.doc.fire('htmx:beforeRequest', p.get('addform'), { elt: p.get('addform') }).defaultPrevented);
  assert.equal(p.text('add-alert'), 'old');
  assert.equal(p.text('newnote-err'), 'bad');
  assert.equal(p.get('newnote').getAttribute('aria-invalid'), 'true');
});

test('a second Add click while the first is in flight is cancelled at confirm; afterRequest releases it, also after an error', () => {
  const p = loadPage();
  const f = p.get('addform');
  assert.equal(p.doc.fire('htmx:confirm', f, { elt: f }).defaultPrevented, false);
  assert.equal(p.doc.fire('htmx:beforeRequest', f, { elt: f }).defaultPrevented, false);
  assert.equal(p.get('add').getAttribute('aria-disabled'), 'true');
  assert.ok(p.doc.fire('htmx:confirm', f, { elt: f }).defaultPrevented);
  p.error(f, 500);
  p.doc.fire('htmx:afterRequest', f, { elt: f });
  assert.equal(p.get('add').hasAttribute('aria-disabled'), false);
  assert.equal(p.doc.fire('htmx:confirm', f, { elt: f }).defaultPrevented, false);
});

test('a second click on a data-busy-lock phone trigger is cancelled so no second request is issued; Send test is not locked', () => {
  const p = loadPage();
  const s = p.get('setup');
  assert.equal(p.doc.fire('htmx:confirm', s, { elt: s }).defaultPrevented, false);
  assert.equal(p.doc.fire('htmx:beforeRequest', s, { elt: s }).defaultPrevented, false);
  assert.equal(s.getAttribute('aria-disabled'), 'true');
  assert.ok(p.doc.fire('htmx:confirm', s, { elt: s }).defaultPrevented);
  p.doc.fire('htmx:afterRequest', s, { elt: s });
  assert.equal(s.hasAttribute('aria-disabled'), false);
  const t = p.get('sendtest');
  assert.equal(p.doc.fire('htmx:beforeRequest', t, { elt: t }).defaultPrevented, false);
  assert.equal(t.hasAttribute('aria-disabled'), false);
  assert.equal(p.doc.fire('htmx:confirm', t, { elt: t }).defaultPrevented, false);
});

test('beforeRequest clears the alert region, field errors and aria-invalid', () => {
  const p = loadPage();
  p.get('add-alert').appendChild(el(p.doc, 'p', {}, ['old']));
  p.doc.fire('htmx:beforeRequest', p.get('addform'), { elt: p.get('addform') });
  assert.equal(p.text('add-alert'), '');
  assert.equal(p.text('newnote-err'), '');
  assert.equal(p.get('newnote').hasAttribute('aria-invalid'), false);
});

test('data-clear-status empties #test-status text but keeps its indicator; a trigger without it leaves status alone', () => {
  const p = loadPage();
  p.doc.fire('htmx:beforeRequest', p.get('setup'), { elt: p.get('setup') });
  assert.equal(p.msg('test-status'), 'stale');
  p.doc.fire('htmx:beforeRequest', p.get('sendtest'), { elt: p.get('sendtest') });
  assert.equal(p.msg('test-status'), '');
  assert.ok(p.get('test-status').querySelector('.htmx-indicator') !== null);
  assert.equal(p.get('test-status').querySelector('.htmx-indicator').textContent, 'Sending…');
});

// ---- scrolling ----

test('scrollIntoView runs for a filled alert or status region and not for an empty one', () => {
  const p = loadPage();
  p.doc.fire('htmx:afterSwap', p.get('task-alert'), { elt: p.get('runform') });
  assert.equal(p.doc.scrolled.length, 0);
  p.get('task-alert').appendChild(el(p.doc, 'p', {}, ['x']));
  p.doc.fire('htmx:afterSwap', p.get('task-alert'), { elt: p.get('runform') });
  assert.ok(p.doc.scrolled.includes('task-alert'));
  p.doc.scrolled.length = 0;
  p.doc.fire('htmx:oobAfterSwap', p.get('test-status'), { target: p.get('test-status') });
  assert.ok(p.doc.scrolled.includes('test-status'), 'filled #test-status OOB');
  p.get('destinations-status').appendChild(p.doc.createTextNode('Added.'));
  p.doc.fire('htmx:afterSwap', p.get('destinations-status'), {});
  assert.ok(p.doc.scrolled.includes('destinations-status'));
});

test('a status region holding only its hidden indicator text is empty: no scroll on afterSwap or OOB', () => {
  const p = loadPage();
  // #destinations-status holds only the hidden "Sending…" indicator: a realistic empty region (raw textContent is not empty).
  assert.ok(p.text('destinations-status').length > 0);
  p.doc.fire('htmx:afterSwap', p.get('destinations-status'), {});
  p.doc.fire('htmx:oobAfterSwap', p.get('destinations-status'), { target: p.get('destinations-status') });
  assert.equal(p.doc.scrolled.length, 0);
  // Whitespace beside the indicator stays quiet; a real message scrolls.
  p.get('destinations-status').appendChild(p.doc.createTextNode('  '));
  p.doc.fire('htmx:oobAfterSwap', p.get('destinations-status'), { target: p.get('destinations-status') });
  assert.equal(p.doc.scrolled.length, 0);
  p.get('destinations-status').appendChild(p.doc.createTextNode('Queued.'));
  p.doc.fire('htmx:oobAfterSwap', p.get('destinations-status'), { target: p.get('destinations-status') });
  assert.ok(p.doc.scrolled.includes('destinations-status'));
});

test('a message nested in a child of the status region counts as filled', () => {
  const p = loadPage();
  p.get('destinations-status').appendChild(el(p.doc, 'span', {}, [el(p.doc, 'em', {}, ['Done.'])]));
  p.doc.fire('htmx:afterSwap', p.get('destinations-status'), {});
  assert.ok(p.doc.scrolled.includes('destinations-status'));
});

test('afterSwap re-applies the lock to a control that arrived in the swap after the page was locked', () => {
  const p = loadPage();
  p.error(p.get('addform'), 401);
  const late = el(p.doc, 'button', { id: 'late2' });
  p.get('phone-body').appendChild(late);
  assert.equal(late.hasAttribute('aria-disabled'), false);
  p.doc.fire('htmx:afterSwap', p.get('phone-body'), {});
  assert.equal(late.getAttribute('aria-disabled'), 'true');
  // not locked: afterSwap leaves new controls alone
  const q = loadPage();
  const fresh = el(q.doc, 'button', { id: 'fresh' });
  q.get('phone-body').appendChild(fresh);
  q.doc.fire('htmx:afterSwap', q.get('phone-body'), {});
  assert.equal(fresh.hasAttribute('aria-disabled'), false);
});

test('oobAfterSwap focuses the element named by a data-focus-id marker in the swapped element', () => {
  const p = loadPage();
  const box = el(p.doc, 'div', { id: 'oobbox' }, [el(p.doc, 'span', { 'data-focus-id': 'phone-h' })]);
  p.get('phone-body').appendChild(box);
  p.swap(p.get('addform'), 200, true);
  p.doc.fire('htmx:oobBeforeSwap', box, { target: box });
  p.doc.fire('htmx:oobAfterSwap', box, { target: box });
  assert.equal(p.focusedKey(), 'phone-h');
});

// ---- dest-kind hint ----

test('changing #dest-kind swaps the visible hint and does nothing while an error paragraph shows', () => {
  const p = loadPage();
  const kind = p.get('dest-kind');
  kind.value = 'webhook';
  p.doc.fire('change', kind);
  assert.equal(p.get('dest-url-hint-webhook').hidden, false);
  assert.equal(p.get('dest-url-hint').hidden, true);
  kind.value = 'discord';
  p.doc.fire('change', kind);
  assert.equal(p.get('dest-url-hint-webhook').hidden, true);
  assert.equal(p.get('dest-url-hint').hidden, false);
  p.get('dest-url-msg').appendChild(el(p.doc, 'p', { class: 'fielderr' }, ['bad url']));
  kind.value = 'webhook';
  p.doc.fire('change', kind);
  assert.equal(p.get('dest-url-hint-webhook').hidden, true);
});

test('an empty p.fielderr (the valid state) does not stop #dest-kind from toggling the hint', () => {
  const p = loadPage();
  p.get('dest-url-msg').appendChild(el(p.doc, 'p', { class: 'fielderr', id: 'dest-url-err' }));
  const kind = p.get('dest-kind');
  kind.value = 'webhook';
  p.doc.fire('change', kind);
  assert.equal(p.get('dest-url-hint-webhook').hidden, false);
  assert.equal(p.get('dest-url-hint').hidden, true);
});

// ---- confirm and secret slots ----

function openConfirm(p, opener) {
  const cancel = el(p.doc, 'button', { id: 'cancel', type: 'button', 'data-cancel': '', autofocus: '' }, ['Cancel']);
  const box = el(p.doc, 'div', { class: 'alert confirm', 'data-opener': opener }, [el(p.doc, 'p', {}, ['Sure?']), cancel]);
  p.get('confirm-slot').appendChild(box);
  return cancel;
}

test('Escape inside a confirm closes it, focuses the opener and prevents default; elsewhere it does nothing', () => {
  const p = loadPage();
  const cancel = openConfirm(p, 'opener');
  const outside = p.doc.fire('keydown', p.get('add'), {}, { key: 'Escape' });
  assert.equal(outside.defaultPrevented, false);
  assert.equal(p.get('confirm-slot').childNodes.length, 1);
  const other = p.doc.fire('keydown', cancel, {}, { key: 'Enter' });
  assert.equal(other.defaultPrevented, false);
  const esc = p.doc.fire('keydown', cancel, {}, { key: 'Escape' });
  assert.ok(esc.defaultPrevented);
  assert.equal(p.get('confirm-slot').childNodes.length, 0);
  assert.equal(p.focusedKey(), 'opener');
});

test('Cancel empties the slot and focuses the opener; a missing opener falls back to #phone-h (also for Escape)', () => {
  const p = loadPage();
  p.doc.fire('click', openConfirm(p, 'opener'));
  assert.equal(p.get('confirm-slot').childNodes.length, 0);
  assert.equal(p.focusedKey(), 'opener');
  p.doc.fire('click', openConfirm(p, 'gone'));
  assert.equal(p.focusedKey(), 'phone-h');
  p.doc.focused = null;
  p.doc.fire('keydown', openConfirm(p, 'gone'), {}, { key: 'Escape' });
  assert.equal(p.focusedKey(), 'phone-h');
});

test('Dismiss empties #secret-slot and focuses #phone-h', () => {
  const p = loadPage();
  const dismiss = el(p.doc, 'button', { type: 'button', 'data-dismiss': '' }, ['Dismiss']);
  p.get('secret-slot').appendChild(el(p.doc, 'section', { class: 'secret' }, [dismiss]));
  p.doc.fire('click', dismiss);
  assert.equal(p.get('secret-slot').childNodes.length, 0);
  assert.equal(p.focusedKey(), 'phone-h');
});

test('Reload buttons reload the page', () => {
  const p = loadPage();
  p.error(p.get('runform'), 502);
  p.doc.fire('click', p.get('task-alert').querySelector('[data-reload]'));
  assert.equal(p.reloads(), 1);
});

// ---- copy ----

test('copy writes the value, then Copied. into the named status region, keeping its indicator', async () => {
  const p = loadPage();
  const btn = el(p.doc, 'button', { type: 'button', 'data-copy': 'k3v9', 'data-status': 'destinations-status' }, ['Copy']);
  p.get('secret-slot').appendChild(btn);
  p.doc.fire('click', btn);
  await tick();
  assert.equal(p.clip.written.join(','), 'k3v9');
  assert.equal(p.msg('destinations-status'), MSG.copied);
  assert.ok(p.get('destinations-status').querySelector('.htmx-indicator') !== null);
  assert.ok(p.doc.scrolled.includes('destinations-status'));
});

test('copy failure, from a rejected write or no clipboard, shows the fallback message', async () => {
  const rejecting = { writeText: () => Promise.reject(new Error('denied')) };
  for (const opts of [{ clip: rejecting }, { noClipboard: true }]) {
    const p = loadPage(opts);
    const btn = el(p.doc, 'button', { type: 'button', 'data-copy': 'x', 'data-status': 'destinations-status' }, ['Copy']);
    p.get('secret-slot').appendChild(btn);
    p.doc.fire('click', btn);
    await tick();
    assert.equal(p.msg('destinations-status'), MSG.copyFailed);
  }
});

test('copy with no data-status region (or an unknown id) writes nothing and does not throw', async () => {
  const p = loadPage();
  const none = el(p.doc, 'button', { type: 'button', 'data-copy': 'v' }, ['Copy']);
  const unknown = el(p.doc, 'button', { type: 'button', 'data-copy': 'v', 'data-status': 'nope' }, ['Copy']);
  p.get('secret-slot').appendChild(none);
  p.get('secret-slot').appendChild(unknown);
  p.doc.fire('click', none);
  p.doc.fire('click', unknown);
  await tick();
  assert.equal(p.clip.written.join(','), 'v,v');
  assert.equal(p.msg('destinations-status') + p.msg('test-status').replace('stale', ''), '');
  assert.equal(p.doc.scrolled.length, 0);
});

// ---- focus after a swap ----

test('afterSwap focuses the first autofocus or data-focus element in the swapped content', () => {
  const p = loadPage();
  const box = el(p.doc, 'div', {}, [el(p.doc, 'input', { id: 'a' }), el(p.doc, 'input', { id: 'b', 'data-focus': '' })]);
  p.get('phone-body').appendChild(box);
  p.doc.fire('htmx:afterSwap', box, {});
  assert.equal(p.focusedKey(), 'b');
  const box2 = el(p.doc, 'div', {}, [el(p.doc, 'input', { id: 'c', autofocus: '' })]);
  p.get('phone-body').appendChild(box2);
  p.doc.fire('htmx:afterSwap', box2, {});
  assert.equal(p.focusedKey(), 'c');
});

test('afterSwap focuses the element named by a data-focus-id marker', () => {
  const p = loadPage();
  const box = el(p.doc, 'div', {}, [el(p.doc, 'span', { 'data-focus-id': 'newnote' })]);
  p.get('phone-body').appendChild(box);
  p.doc.fire('htmx:afterSwap', box, {});
  assert.equal(p.focusedKey(), 'newnote');
});

test('an unrelated swap does not focus a pre-existing autofocus element elsewhere', () => {
  const p = loadPage();
  p.doc.fire('htmx:afterSwap', p.get('notes-region'), {});
  assert.equal(p.focusedKey(), 'none');
});

test('an out-of-band autofocus element is focused when the event reports it connected', () => {
  const p = loadPage();
  const input = p.get('newnote');
  input.setAttribute('autofocus', '');
  p.swap(p.get('addform'), 200, true);
  p.doc.fire('htmx:oobBeforeSwap', input, { target: input });
  p.doc.fire('htmx:oobAfterSwap', input, { target: input });
  assert.equal(p.focusedKey(), 'newnote');
});

test('detached fallback: a detached reported element whose id is an OOB id focuses the connected element by id', () => {
  const p = loadPage();
  p.get('newnote').setAttribute('data-focus', '');
  const detached = el(p.doc, 'input', { id: 'newnote' });
  assert.equal(detached.isConnected, false);
  p.swap(p.get('addform'), 200, true);
  p.doc.fire('htmx:oobBeforeSwap', detached, { target: detached });
  p.doc.fire('htmx:oobAfterSwap', detached, { target: detached });
  assert.equal(p.focusedKey(), 'newnote');
  assert.ok(p.doc.focused === p.get('newnote'));
});

test('detached fallback: an id that is not an OOB id of the response focuses nothing, and no document-wide search runs', () => {
  const p = loadPage();
  p.get('newnote').setAttribute('data-focus', '');
  const detached = el(p.doc, 'input', { id: 'newnote' });
  p.swap(p.get('addform'), 200, true);
  p.doc.fire('htmx:oobBeforeSwap', detached, { target: el(p.doc, 'input', { id: 'other' }) });
  p.doc.fire('htmx:oobAfterSwap', detached, { target: detached });
  assert.equal(p.focusedKey(), 'none');
});
