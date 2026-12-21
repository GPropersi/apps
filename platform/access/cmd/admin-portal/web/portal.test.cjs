'use strict';
// Tests of static/portal.js against a hand-written fake DOM. Assertions compare short strings, lengths and `===` only:
// a failing deepEqual on DOM nodes would print the whole cyclic graph.
const test = require('node:test');
const assert = require('node:assert');
const { create } = require('../static/portal.js');

class El {
  constructor(tag, attrs) {
    this.tag = tag;
    this.attrs = Object.assign({}, attrs || {});
    this.childNodes = [];
    this.focused = false;
    this.listeners = {};
    this.queries = {};
  }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  focus() { this.focused = true; }
  replaceChildren() { this.childNodes = Array.prototype.slice.call(arguments); }
  addEventListener(n, f) { (this.listeners[n] = this.listeners[n] || []).push(f); }
  querySelector(sel) { return this.queries[sel] || null; }
  fire(n, ev) {
    const e = ev || { prevented: false, preventDefault() { this.prevented = true; } };
    (this.listeners[n] || []).forEach((f) => f(e));
    return e;
  }
}

// page builds a fake document. opts: result (El), alerts, focus (El with data-focus), h1, forms, buttons, readyState.
function page(opts) {
  const o = opts || {};
  const doc = new El('document');
  doc.readyState = o.readyState || 'complete';
  doc.getElementById = (id) => (id === 'result' ? o.result || null : null);
  const forms = o.forms || [];
  const buttons = o.buttons || [];
  doc.querySelector = (sel) => {
    if (sel === '[data-focus]') { return o.focus || null; }
    if (sel === 'h1[tabindex="-1"]') { return o.h1 || null; }
    return null;
  };
  doc.querySelectorAll = (sel) => {
    if (sel === '[role=alert]') { return o.alerts || []; }
    if (sel === 'form') { return forms; }
    if (sel === 'button[aria-disabled]') { return buttons.filter((b) => b.getAttribute('aria-disabled') !== null); }
    return [];
  };
  return doc;
}

function envFor(doc, extra) {
  const ticks = [];
  const calls = [];
  const win = new El('window');
  const env = Object.assign({
    document: doc,
    window: win,
    setTimeout: (f) => { ticks.push(f); },
    location: { pathname: '/', search: '', hash: '' },
    history: { replaceState: (a, b, url) => { calls.push(url); } }
  }, extra || {});
  return { env, ticks, calls, win, flush: () => { while (ticks.length) { ticks.shift()(); } } };
}

function text(s) { return { nodeType: 3, data: s }; }

test('result page: focus goes to the h1 and the result text is re-inserted on the next tick', () => {
  const h1 = new El('h1');
  const kid = text('Added.');
  const result = new El('div', { id: 'result', 'data-clear-r': 'false' });
  result.childNodes = [kid];
  const doc = page({ h1, result });
  const t = envFor(doc);
  create(t.env).start();
  assert.strictEqual(h1.focused, true);
  assert.strictEqual(result.childNodes.length, 0);
  t.flush();
  assert.strictEqual(result.childNodes.length, 1);
  assert.strictEqual(result.childNodes[0] === kid, true);
});

test('alert variant: a role=alert block is emptied then restored', () => {
  const result = new El('div', { id: 'result' });
  const alert = new El('div', { role: 'alert' });
  const a = text('Careful.');
  const b = text('Really.');
  alert.childNodes = [a, b];
  const t = envFor(page({ h1: new El('h1'), result, alerts: [alert] }));
  create(t.env).start();
  assert.strictEqual(alert.childNodes.length, 0);
  t.flush();
  assert.strictEqual(alert.childNodes.length, 2);
  assert.strictEqual(alert.childNodes[0] === a && alert.childNodes[1] === b, true);
});

test('data-focus wins over the h1', () => {
  const h1 = new El('h1');
  const input = new El('input');
  const t = envFor(page({ h1, focus: input, result: new El('div') }));
  create(t.env).start();
  assert.strictEqual(input.focused, true);
  assert.strictEqual(h1.focused, false);
});

test('confirm page: the h1 carrying data-focus gets focus', () => {
  const h1 = new El('h1', { 'data-focus': '' });
  const t = envFor(page({ h1, focus: h1, result: new El('div') }));
  create(t.env).start();
  assert.strictEqual(h1.focused, true);
});

test('no focus target and no result does not throw', () => {
  const t = envFor(page({}));
  assert.doesNotThrow(() => { create(t.env).start(); t.flush(); });
});

test('waits for DOMContentLoaded while the document is loading', () => {
  const h1 = new El('h1');
  const doc = page({ h1, readyState: 'loading', result: new El('div') });
  const t = envFor(doc);
  create(t.env).start();
  assert.strictEqual(h1.focused, false);
  doc.fire('DOMContentLoaded');
  assert.strictEqual(h1.focused, true);
});

test('double submit: the second submit is blocked', () => {
  const btn = new El('button');
  const form = new El('form');
  form.queries.button = btn;
  const t = envFor(page({ forms: [form], buttons: [btn], result: new El('div') }));
  create(t.env).start();
  const first = form.fire('submit');
  assert.strictEqual(first.prevented, false);
  assert.strictEqual(btn.getAttribute('aria-disabled'), 'true');
  const second = form.fire('submit');
  assert.strictEqual(second.prevented, true);
});

test('pageshow with persisted clears the lock and refocuses; a fresh pageshow does nothing', () => {
  const h1 = new El('h1');
  const btn = new El('button');
  const form = new El('form');
  form.queries.button = btn;
  const t = envFor(page({ h1, forms: [form], buttons: [btn], result: new El('div') }));
  create(t.env).start();
  form.fire('submit');
  h1.focused = false;
  t.win.fire('pageshow', { persisted: false });
  assert.strictEqual(btn.getAttribute('aria-disabled'), 'true');
  assert.strictEqual(h1.focused, false);
  t.win.fire('pageshow', { persisted: true });
  assert.strictEqual(btn.getAttribute('aria-disabled'), null);
  assert.strictEqual(h1.focused, true);
  assert.strictEqual(form.fire('submit').prevented, false);
});

test('pagehide, and becoming visible again, clear the lock; a hidden visibilitychange does not', () => {
  const btn = new El('button');
  const form = new El('form');
  form.queries.button = btn;
  const doc = page({ h1: new El('h1'), forms: [form], buttons: [btn], result: new El('div') });
  const t = envFor(doc);
  create(t.env).start();
  form.fire('submit');
  doc.visibilityState = 'hidden';
  doc.fire('visibilitychange');
  assert.strictEqual(btn.getAttribute('aria-disabled'), 'true');
  doc.visibilityState = 'visible';
  doc.fire('visibilitychange');
  assert.strictEqual(btn.getAttribute('aria-disabled'), null);
  form.fire('submit');
  assert.strictEqual(btn.getAttribute('aria-disabled'), 'true');
  t.win.fire('pagehide', {});
  assert.strictEqual(btn.getAttribute('aria-disabled'), null);
});

function withR(attr, search, extra) {
  const result = new El('div', { id: 'result' });
  if (attr !== undefined) { result.setAttribute('data-clear-r', attr); }
  const t = envFor(page({ h1: new El('h1'), result }), Object.assign({ location: { pathname: '/', search, hash: '' } }, extra || {}));
  create(t.env).start();
  t.flush();
  return t;
}

test('replaceState: called once with r dropped and other params kept', () => {
  const t = withR('true', '?a=1&r=abc.def&b=2');
  assert.strictEqual(t.calls.length, 1);
  assert.strictEqual(t.calls[0], '/?a=1&b=2');
});

test('replaceState: only r leaves the bare path; the hash is kept', () => {
  const t = withR('true', '?r=abc.def', { location: { pathname: '/', search: '?r=abc.def', hash: '#x' } });
  assert.strictEqual(t.calls.length, 1);
  assert.strictEqual(t.calls[0], '/#x');
});

test('replaceState: not called without r', () => {
  assert.strictEqual(withR('true', '').calls.length, 0);
  assert.strictEqual(withR('true', '?a=1').calls.length, 0);
});

test('replaceState: not called when the attribute is absent', () => {
  assert.strictEqual(withR(undefined, '?r=abc').calls.length, 0);
});

test('replaceState: not called for "false" or "TRUE" (strictly the string true)', () => {
  assert.strictEqual(withR('false', '?r=abc').calls.length, 0);
  assert.strictEqual(withR('TRUE', '?r=abc').calls.length, 0);
  assert.strictEqual(withR('', '?r=abc').calls.length, 0);
});

test('replaceState: no throw without history, or with a history lacking replaceState', () => {
  assert.doesNotThrow(() => withR('true', '?r=abc', { history: undefined }));
  assert.doesNotThrow(() => withR('true', '?r=abc', { history: {} }));
});

test('replaceState: an encoded name that decodes to r is dropped', () => {
  const t = withR('true', '?%72=abc');
  assert.strictEqual(t.calls.length, 1);
  assert.strictEqual(t.calls[0], '/');
});

test('replaceState: repeated r parameters are all dropped', () => {
  const t = withR('true', '?r=a&r=b');
  assert.strictEqual(t.calls.length, 1);
  assert.strictEqual(t.calls[0], '/');
});

test('replaceState: an undecodable name is kept and does not throw; with no r nothing is replaced', () => {
  let t;
  assert.doesNotThrow(() => { t = withR('true', '?r%zz=1&a=1'); });
  assert.strictEqual(t.calls.length, 0);
});

test('replaceState: a valueless r is dropped and the rest kept', () => {
  assert.strictEqual(withR('true', '?r').calls[0], '/');
  assert.strictEqual(withR('true', '?r&a=1').calls[0], '/?a=1');
});

test('alert-only page: no #result element, the alert is still emptied then restored', () => {
  const alert = new El('div', { role: 'alert' });
  const kid = text('Careful.');
  alert.childNodes = [kid];
  const t = envFor(page({ h1: new El('h1'), alerts: [alert] }));
  assert.doesNotThrow(() => create(t.env).start());
  assert.strictEqual(alert.childNodes.length, 0);
  t.flush();
  assert.strictEqual(alert.childNodes.length, 1);
  assert.strictEqual(alert.childNodes[0] === kid, true);
  assert.strictEqual(t.calls.length, 0);
});

test('an env whose window has no addEventListener still starts', () => {
  const h1 = new El('h1');
  const t = envFor(page({ h1, result: new El('div') }), { window: {} });
  assert.doesNotThrow(() => create(t.env).start());
  assert.strictEqual(h1.focused, true);
});
