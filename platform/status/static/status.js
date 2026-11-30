// status.js: polls /api/status every 30 s and patches the server-rendered page in place. The page works without it;
// "Refresh now" exists only once this script has run. It never uses innerHTML: every string is set as text, and a
// time token (`[[time:<UTC ISO>|<hm|hms|dt>]]`, see view.go) becomes a <time datetime=UTC> element converted to the
// viewer's zone with an explicit zone label (the UTC value stays in the title).
(function (root) {
  'use strict';

  var POLL_MS = 30000;
  var AGE_TICK_MS = 5000;
  var STALE_MS = 90000;
  var TOKEN = /\[\[time:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\|(hm|hms|dt)\]\]/g;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function create(env) {
    var doc = env.document;
    var state = {
      expired: false, inflight: null, checking: false, collectedAt: null, view: null,
      serverBannerKey: null, domBannerKey: null, statusSig: null, ageNode: null,
      pollTimer: null, ageTimer: null
    };
    var els = {};

    // ---- time and text helpers -------------------------------------------------------------------------------

    function zoneLabel(d) {
      try {
        var parts = new env.Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d);
        for (var i = 0; i < parts.length; i++) {
          if (parts[i].type === 'timeZoneName') { return parts[i].value; }
        }
      } catch (e) { /* fall through to UTC */ }
      return 'UTC';
    }

    function utcTitle(d) {
      return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
        pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' UTC';
    }

    function fmtTime(iso, fmt) {
      var d = new Date(iso);
      if (isNaN(d.getTime())) { return iso; }
      var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
      var out = fmt === 'hms' ? hm + ':' + pad(d.getSeconds()) : hm;
      if (fmt === 'dt') { out = MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + hm; }
      return out + ' ' + zoneLabel(d);
    }

    function timeEl(iso, fmt) {
      var t = doc.createElement('time');
      t.setAttribute('datetime', iso);
      var d = new Date(iso);
      if (!isNaN(d.getTime())) { t.setAttribute('title', utcTitle(d)); }
      t.textContent = fmtTime(iso, fmt);
      return t;
    }

    // rich turns a token string into text nodes and <time> elements.
    function rich(str) {
      var out = [];
      var last = 0;
      var m;
      str = String(str == null ? '' : str);
      TOKEN.lastIndex = 0;
      while ((m = TOKEN.exec(str)) !== null) {
        if (m.index > last) { out.push(doc.createTextNode(str.slice(last, m.index))); }
        out.push(timeEl(m[1], m[2]));
        last = m.index + m[0].length;
      }
      if (last < str.length) { out.push(doc.createTextNode(str.slice(last))); }
      return out;
    }

    function h(tag, cls, kids) {
      var e = doc.createElement(tag);
      if (cls) { e.className = cls; }
      (kids || []).forEach(function (k) { if (k != null) { e.appendChild(typeof k === 'string' ? doc.createTextNode(k) : k); } });
      return e;
    }

    function slot(el, sig, build) {
      if (!el || el.__sig === sig) { return; }
      el.__sig = sig;
      el.replaceChildren.apply(el, build());
    }

    function setClass(el, cls) { if (el.className !== cls) { el.className = cls; } }

    function pill(p) {
      var s = h('span', 'pill ' + p.class, [h('span', '', [p.icon]), ' ' + p.text]);
      s.firstChild.setAttribute('aria-hidden', 'true');
      return s;
    }

    function ago(ms) {
      var s = Math.max(0, Math.round(ms / 1000));
      if (s < 100) { return s + ' s'; }
      var m = Math.round(s / 60);
      if (m < 100) { return m + ' min'; }
      return Math.round(m / 60) + ' h';
    }

    // ---- banner ----------------------------------------------------------------------------------------------

    function writeBanner(key, cls, build) {
      if (state.domBannerKey === key) { return; }
      state.domBannerKey = key;
      setClass(els.banner, 'banner ' + cls);
      els.banner.replaceChildren.apply(els.banner, build());
    }

    // patchBanner compares the raw server string (never the converted DOM text), so an unchanged banner is never
    // rewritten or re-announced.
    function patchBanner(b) {
      var key = JSON.stringify(b);
      state.serverBannerKey = key;
      writeBanner(key, b.class, function () { return [h('strong', '', [b.headline]), ' '].concat(b.detail ? rich(b.detail) : []); });
    }

    // failureBanner: "Showing data from <time>. It may be out of date." The next successful poll restores the last
    // server string, because the DOM key then differs from it.
    function failureBanner() {
      if (!state.collectedAt) { return; }
      writeBanner('override:' + state.collectedAt, 'warn',
        function () { return [h('strong', '', rich('Showing data from [[time:' + state.collectedAt + '|hm]]. It may be out of date.'))]; });
    }

    // ---- sections --------------------------------------------------------------------------------------------

    function errCard(e) {
      return h('div', 'alert', [h('strong', '', [e.title]), ' ' + e.detail]);
    }

    function asOf(el, iso) {
      slot(el, 'asof:' + iso, function () { return iso ? rich('As of [[time:' + iso + '|hms]]') : []; });
    }

    function meter(pct, label) {
      var m = h('meter', '', []);
      m.setAttribute('min', '0');
      m.setAttribute('max', '100');
      m.setAttribute('value', String(pct));
      m.setAttribute('aria-label', label);
      return m;
    }

    function nameNode(it) {
      if (it.href && /^https:\/\//.test(it.href)) {
        var a = h('a', 'applink', [it.name]);
        a.setAttribute('href', it.href);
        return a;
      }
      return doc.createTextNode(it.name);
    }

    function runsBody(it) {
      if (it.runs_err) { return [h('p', 'meta', [it.runs_err])]; }
      if (!it.runs || !it.runs.length) { return [h('p', 'meta', ['No runs recorded.'])]; }
      var head = h('tr', '', ['Started', 'Job', 'Result', 'Took'].map(function (c) { return h('th', '', [c]); }));
      var rows = it.runs.map(function (r) {
        return h('tr', '', [h('td', '', rich(r.started)), h('td', '', [r.job]), h('td', 'err', [r.result]), h('td', '', [r.took])]);
      });
      return [h('table', '', [h('thead', '', [head]), h('tbody', '', rows)])];
    }

    function newApp(it) {
      var li = h('li', '', [
        h('div', 'row', [h('strong', 'name', []), h('span', 'pillslot', [])]),
        h('div', 'extras', []),
        h('div', 'meta info', []),
        h('div', 'notes', []),
        h('details', 'runs', [h('summary', '', []), h('div', 'runsbody', [])])
      ]);
      li.setAttribute('data-app', it.key);
      return li;
    }

    function patchApp(li, it) {
      slot(li.querySelector('.name'), 'n:' + it.name + '|' + it.href, function () { return [nameNode(it)]; });
      slot(li.querySelector('.pillslot'), 'p:' + JSON.stringify(it.pill), function () { return [pill(it.pill)]; });
      slot(li.querySelector('.extras'), 'e:' + it.ids + '|' + it.last_seen, function () {
        var out = [];
        if (it.ids) { out.push(h('p', 'meta ids', [it.ids])); }
        if (it.last_seen) { out.push(h('p', 'meta lastseen', rich(it.last_seen))); }
        return out;
      });
      slot(li.querySelector('.info'), 'i:' + it.info + '|' + it.has_meter + '|' + it.mem_pct + '|' + it.mem_label, function () {
        var out = rich(it.info).concat([' · ']);
        if (it.has_meter) {
          out.push(meter(it.mem_pct, it.name + ' memory use'));
          out.push(h('span', 'sr-only', [it.mem_pct + '% used']));
          out.push(' ');
        }
        out.push(it.mem_label);
        return out;
      });
      slot(li.querySelector('.notes'), 'x:' + JSON.stringify(it.notes), function () {
        return (it.notes || []).map(function (n) { return h('p', 'meta note', [n]); });
      });
      slot(li.querySelector('summary'), 'r:' + it.runs_label, function () { return [it.runs_label]; });
      slot(li.querySelector('.runsbody'), 'b:' + JSON.stringify([it.runs_err, it.runs]), function () { return runsBody(it); });
    }

    function contains(a, b) { return !!(a && b && (a === b || a.contains(b))); }

    function interacting(list) {
      if (contains(list, doc.activeElement)) { return true; }
      var ds = list.querySelectorAll('details');
      for (var i = 0; i < ds.length; i++) { if (ds[i].open) { return true; } }
      return false;
    }

    function patchAppsList(list, items) {
      var byKey = {};
      Array.prototype.slice.call(list.children).forEach(function (li) { byKey[li.getAttribute('data-app')] = li; });
      var hold = interacting(list); // no re-sort while focus or an open details is in the list
      var seen = {};
      items.forEach(function (it) {
        var li = byKey[it.key];
        if (!li) { li = newApp(it); list.appendChild(li); byKey[it.key] = li; }
        seen[it.key] = true;
        patchApp(li, it);
      });
      Object.keys(byKey).forEach(function (k) { if (!seen[k]) { list.removeChild(byKey[k]); } });
      if (hold) { return; }
      items.forEach(function (it, i) {
        if (list.children[i] !== byKey[it.key]) { list.insertBefore(byKey[it.key], list.children[i] || null); }
      });
    }

    function patchApps(a) {
      var body = els.appsBody;
      var list = body.querySelector('.items');
      if (a.err) {
        slot(body, 'err:' + JSON.stringify(a.err), function () { return [errCard(a.err)]; });
      } else if (a.empty) {
        slot(body, 'empty', function () { return [h('p', 'empty', ['No apps are registered yet. Apps appear here after their first deploy.'])]; });
      } else {
        if (!list || body.__sig) {
          body.__sig = null;
          list = h('ul', 'items', []);
          list.setAttribute('id', 'apps-list');
          body.replaceChildren(list);
        }
        patchAppsList(list, a.items || []);
      }
      asOf(els.appsAsOf, a.as_of);
    }

    function patchPlatform(p) {
      var list = els.platformList;
      var byKey = {};
      Array.prototype.slice.call(list.children).forEach(function (li) { byKey[li.getAttribute('data-key')] = li; });
      var seen = {};
      p.items.forEach(function (it, i) {
        var li = byKey[it.name];
        if (!li) {
          li = h('li', '', [h('div', 'row', [h('span', 'name', [it.name]), h('span', 'pillslot', [])]), h('div', 'meta detail', [])]);
          li.setAttribute('data-key', it.name);
          list.insertBefore(li, list.children[i] || null);
          byKey[it.name] = li;
        }
        seen[it.name] = true;
        slot(li.querySelector('.pillslot'), 'p:' + JSON.stringify(it.pill), function () { return [pill(it.pill)]; });
        slot(li.querySelector('.detail'), 'd:' + it.detail, function () { return rich(it.detail); });
      });
      Object.keys(byKey).forEach(function (k) { if (!seen[k]) { list.removeChild(byKey[k]); } });
      asOf(els.platformAsOf, p.as_of);
    }

    function patchMemory(m) {
      slot(els.memBody, 'm:' + JSON.stringify(m), function () {
        if (m.err) { return [errCard(m.err)]; }
        if (m.unknown) { return [h('p', 'empty', rich(m.unknown))]; }
        var kids = [meter(m.mem_pct, 'Host memory used'), h('span', 'sr-only', [m.mem_pct + '% used'])];
        var line = [];
        if (m.pill) { line.push(pill(m.pill)); line.push(' '); }
        kids.push(h('p', '', line.concat([m.text])));
        kids.push(h('p', 'meta tight', [m.conns + ' ' + m.pgbouncer]));
        return kids;
      });
      asOf(els.memAsOf, m.as_of);
    }

    function patchBackup(b) {
      slot(els.bkBody, 'b:' + JSON.stringify(b), function () {
        if (b.err) { return [errCard(b.err)]; }
        if (b.neutral) { return [h('p', 'empty', [b.neutral])]; }
        return [h('p', '', (b.pill ? [pill(b.pill), ' '] : []).concat(rich(b.text)))];
      });
      asOf(els.bkAsOf, b.as_of);
    }

    function patchJobs(j) {
      slot(els.jobsBody, 'j:' + JSON.stringify(j), function () {
        if (j.err) { return [errCard(j.err)]; }
        if (j.neutral) { return [h('p', 'empty', [j.neutral])]; }
        return [h('p', 'meta', [j.text])];
      });
      asOf(els.jobsAsOf, j.as_of);
    }

    // ---- status line, alerts and the Refresh button ----------------------------------------------------------

    function renderStatus() {
      var line = els.asof;
      if (state.checking) {
        state.statusSig = 'checking';
        state.ageNode = null;
        if (line.textContent !== 'Checking...') { line.textContent = 'Checking...'; }
        return;
      }
      if (!state.collectedAt) {
        if (state.statusSig !== 'none') { state.statusSig = 'none'; state.ageNode = null; line.textContent = 'No data yet.'; }
        return;
      }
      var age = ', ' + ago(env.now() - new Date(state.collectedAt).getTime()) + ' old.';
      if (state.statusSig !== 'data:' + state.collectedAt || !state.ageNode) {
        state.statusSig = 'data:' + state.collectedAt;
        state.ageNode = doc.createTextNode(age);
        line.replaceChildren.apply(line, [doc.createTextNode('Data from '), timeEl(state.collectedAt, 'hms'), state.ageNode]);
        return;
      }
      if (state.ageNode.data !== age) { state.ageNode.data = age; }
    }

    function reload() { env.location.assign('/'); }

    function button(label, primary, onClick) {
      var b = h('button', primary ? 'primary' : '', [label]);
      b.setAttribute('type', 'button');
      b.addEventListener('click', onClick);
      return b;
    }

    function clearAlerts() {
      if (els.alerts.children.length) { els.alerts.replaceChildren(); }
    }

    function showRetry() {
      var key = 'retry:' + state.collectedAt;
      if (els.alerts.__sig === key) { return; }
      els.alerts.__sig = key;
      var a = h('div', 'alert', [h('strong', '', ["Can't refresh."]), ' '].concat(
        state.collectedAt ? rich('Showing data from [[time:' + state.collectedAt + '|hms]].') : ['No data has loaded yet.'],
        [' ', button('Retry', false, function () { refresh(); })]));
      a.setAttribute('role', 'alert');
      els.alerts.replaceChildren(a);
    }

    function showReload() {
      els.alerts.__sig = 'reload';
      var a = h('div', 'alert', [h('strong', '', ['Your session expired.']), ' Reload to sign in again. ', button('Reload', true, reload)]);
      a.setAttribute('role', 'alert');
      els.alerts.replaceChildren(a);
    }

    // rescueFocus: when a patch removed the focused element, focus moves to Refresh now on any path.
    function rescueFocus(prev) {
      if (prev && prev !== doc.body && !prev.isConnected && els.refresh) { els.refresh.focus(); }
    }

    // ---- fetching --------------------------------------------------------------------------------------------

    function stopPolling() {
      if (state.pollTimer != null) { env.clearInterval(state.pollTimer); state.pollTimer = null; }
    }

    function expire() {
      var prev = doc.activeElement;
      state.expired = true;
      state.checking = false;
      stopPolling();
      showReload();
      failureBanner();
      if (els.refresh.textContent !== 'Reload') { els.refresh.textContent = 'Reload'; }
      renderStatus();
      rescueFocus(prev);
    }

    function fail() {
      state.checking = false;
      showRetry();
      if (state.collectedAt && env.now() - new Date(state.collectedAt).getTime() > STALE_MS) { failureBanner(); }
      renderStatus();
    }

    function valid(d) {
      return d && typeof d === 'object' && d.banner && d.apps && d.platform && d.memory && d.backup && d.jobs;
    }

    function apply(d) {
      var prev = doc.activeElement;
      state.view = d;
      state.collectedAt = d.collected_at || null;
      state.checking = false;
      patchBanner(d.banner);
      patchApps(d.apps);
      patchPlatform(d.platform);
      patchMemory(d.memory);
      patchBackup(d.backup);
      patchJobs(d.jobs);
      clearAlerts();
      els.alerts.__sig = null;
      renderStatus();
      rescueFocus(prev);
    }

    function doFetch() {
      state.checking = true;
      renderStatus();
      var p;
      try {
        p = env.fetch('/api/status', { redirect: 'manual', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      } catch (e) {
        fail();
        return Promise.resolve();
      }
      return Promise.resolve(p).then(function (res) {
        if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) { expire(); return null; }
        if (!res.ok) { fail(); return null; }
        return res.json().then(function (d) {
          if (!valid(d)) { fail(); return; }
          apply(d);
        }, function () { fail(); });
      }, function () { fail(); });
    }

    // refresh: at most one request in flight; Refresh now and the timer share it.
    function refresh() {
      if (state.expired) { return Promise.resolve(); }
      if (state.inflight) { return state.inflight; }
      var p = doFetch().then(function () { state.inflight = null; }, function () { state.inflight = null; });
      state.inflight = p;
      return p;
    }

    function onVisibility() {
      if (!doc.hidden && !state.expired) { refresh(); }
    }

    function start() {
      els.banner = doc.getElementById('banner');
      var seeded = els.banner.getAttribute('data-banner');
      if (seeded) { state.serverBannerKey = seeded; state.domBannerKey = seeded; }
      els.alerts = doc.getElementById('alerts');
      els.asof = doc.getElementById('asof');
      els.appsBody = doc.getElementById('apps-body');
      els.appsAsOf = doc.getElementById('apps-asof');
      els.platformList = doc.getElementById('platform-list');
      els.platformAsOf = doc.getElementById('platform-asof');
      els.memBody = doc.getElementById('mem-body');
      els.memAsOf = doc.getElementById('mem-asof');
      els.bkBody = doc.getElementById('bk-body');
      els.bkAsOf = doc.getElementById('bk-asof');
      els.jobsBody = doc.getElementById('jobs-body');
      els.jobsAsOf = doc.getElementById('jobs-asof');
      var slotEl = doc.getElementById('refresh-slot');
      els.refresh = button('Refresh now', false, function () { if (state.expired) { reload(); } else { refresh(); } });
      els.refresh.setAttribute('id', 'refresh');
      slotEl.replaceChildren(els.refresh);

      state.collectedAt = els.asof.getAttribute('data-collected') || null;
      // Convert the server-rendered UTC times once at load.
      doc.querySelectorAll('time').forEach(function (t) {
        var iso = t.getAttribute('datetime');
        var f = t.getAttribute('data-fmt');
        if (iso && f) { t.textContent = fmtTime(iso, f); }
      });
      renderStatus();
      state.pollTimer = env.setInterval(function () { if (!doc.hidden) { refresh(); } }, POLL_MS);
      state.ageTimer = env.setInterval(function () { if (!state.checking) { renderStatus(); } }, AGE_TICK_MS);
      doc.addEventListener('visibilitychange', onVisibility);
      return refresh();
    }

    return { start: start, refresh: refresh, state: state, rich: rich, fmtTime: fmtTime, onVisibility: onVisibility, tickAge: renderStatus };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { create: create };
  } else {
    var c = create({
      document: root.document, fetch: root.fetch.bind(root), Intl: root.Intl, location: root.location,
      now: function () { return Date.now(); },
      setInterval: root.setInterval.bind(root), clearInterval: root.clearInterval.bind(root)
    });
    c.start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
