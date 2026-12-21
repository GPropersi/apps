// portal.js: moves focus and re-announces results on the admin portal. Every page works without it: it only adds
// focus placement, a live-region re-announcement, a double-submit lock and the removal of the signed `r` result
// parameter from the URL. It never uses innerHTML; it only moves existing nodes.
(function (root) {
  'use strict';

  function create(env) {
    var doc = env.document;

    // focusTarget: [data-focus] wins, else the page heading.
    function focusTarget() {
      var el = doc.querySelector('[data-focus]') || doc.querySelector('h1[tabindex="-1"]');
      if (el && typeof el.focus === 'function') { el.focus(); }
    }

    // reinsert empties each live region now and puts its children back on the next tick, so assistive tech announces
    // the content as new.
    function reinsert(el) {
      if (!el || !el.childNodes || !el.childNodes.length) { return function () {}; }
      var kids = Array.prototype.slice.call(el.childNodes);
      el.replaceChildren();
      return function () { el.replaceChildren.apply(el, kids); };
    }

    // splitR returns the query string without the `r` parameter (every other parameter kept byte for byte) and
    // whether `r` was present.
    function splitR(search) {
      var had = false;
      var kept = String(search || '').replace(/^\?/, '').split('&').filter(function (kv) {
        if (kv === '') { return false; }
        var name = kv.split('=')[0];
        try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) { /* keep the raw name */ }
        if (name === 'r') { had = true; return false; }
        return true;
      });
      return { had: had, query: kept.length ? '?' + kept.join('&') : '' };
    }

    // clearR strips `r` only when the server marked the result as clearable with exactly data-clear-r="true".
    function clearR(result) {
      var loc = env.location;
      var hist = env.history;
      if (!result || !loc || !hist || typeof hist.replaceState !== 'function') { return; }
      if (result.getAttribute('data-clear-r') !== 'true') { return; }
      var sp = splitR(loc.search);
      if (!sp.had) { return; }
      hist.replaceState(null, '', loc.pathname + sp.query + String(loc.hash || ''));
    }

    function announce() {
      var result = doc.getElementById('result');
      var restores = [reinsert(result)];
      Array.prototype.slice.call(doc.querySelectorAll('[role=alert]')).forEach(function (a) { restores.push(reinsert(a)); });
      env.setTimeout(function () {
        restores.forEach(function (f) { f(); });
        clearR(result);
      }, 0);
    }

    function lockForms() {
      Array.prototype.slice.call(doc.querySelectorAll('form')).forEach(function (form) {
        form.addEventListener('submit', function (ev) {
          var btn = form.querySelector('button');
          if (!btn) { return; }
          if (btn.getAttribute('aria-disabled') === 'true') {
            ev.preventDefault();
            return;
          }
          btn.setAttribute('aria-disabled', 'true');
        });
      });
    }

    function unlock() {
      Array.prototype.slice.call(doc.querySelectorAll('button[aria-disabled]')).forEach(function (b) {
        b.removeAttribute('aria-disabled');
      });
    }

    function init() {
      focusTarget();
      announce();
      lockForms();
      if (env.window && typeof env.window.addEventListener === 'function') {
        env.window.addEventListener('pageshow', function (ev) {
          if (ev && ev.persisted) {
            unlock();
            focusTarget();
          }
        });
        // A submit that never leaves the page (network failure, aborted navigation) must not leave the button locked:
        // clear on pagehide, and when the tab becomes visible again without a navigation.
        env.window.addEventListener('pagehide', unlock);
      }
      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', function () {
          if (doc.visibilityState === 'visible') { unlock(); }
        });
      }
    }

    function start() {
      if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', init);
      } else {
        init();
      }
    }

    return { start: start, init: init, focusTarget: focusTarget, announce: announce, unlock: unlock };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { create: create };
  } else {
    create({
      document: root.document, window: root, history: root.history, location: root.location,
      setTimeout: root.setTimeout.bind(root)
    }).start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
