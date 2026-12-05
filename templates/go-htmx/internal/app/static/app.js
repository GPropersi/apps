// Behaviour for the go-htmx template's pages: network and session failures, the locked-page state, double-submit
// guards, copy buttons, confirm/secret slots and focus. Same-origin, no eval, no inline handlers, no globals. The
// node test (test/app_js.test.mjs) pins the behaviour. Markup it keys on (Step 6 must emit these exact names): a
// confirm's Cancel button carries data-cancel inside .alert.confirm (data-opener names the opener's id); the secret
// panel's Dismiss button carries data-dismiss inside #secret-slot.
(function () {
  'use strict';

  var MSG_UNREACHABLE = "Can't reach the app right now. Reload the page, or try again in a minute.";
  var MSG_UNCONFIRMED = "We couldn't confirm your sign-in. Reload the page to try again.";
  var MSG_REFUSED = 'That request was refused. Reload the page and try again.';
  var MSG_EXPIRED = 'Your sign-in has expired. Reload the page to sign in again.';
  var MSG_GENERIC = 'Something went wrong on our side. Try again in a minute.';
  var MSG_COPIED = 'Copied.';
  var MSG_COPY_FAILED = "Couldn't copy. Select the text and copy it yourself.";
  var LAST_LOADED = ' (last loaded)';

  // Set by the 401 banner or the expired message; once true no request is sent and the controls look disabled.
  var locked = false;
  // ids of the elements the current response swapped out of band (the detached-element fallback only looks at these).
  var oobIds = [];

  function byId(id) {
    return id ? document.getElementById(id) : null;
  }

  function detailElt(evt) {
    return (evt.detail && evt.detail.elt) || evt.target;
  }

  // The alert region of the element behind an event: its closest [data-alert], else #page-alert.
  function alertRegion(elt) {
    var owner = elt && elt.closest ? elt.closest('[data-alert]') : null;
    return byId(owner && owner.getAttribute('data-alert')) || byId('page-alert');
  }

  function scrollTo(el) {
    if (el && el.scrollIntoView) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  // Writes one message (optionally with a Reload button) into an alert region and scrolls it into view.
  function showAlert(region, msg, reload, focusReload) {
    if (!region) {
      return;
    }
    var box = document.createElement('div');
    box.className = 'alert';
    var p = document.createElement('p');
    p.textContent = msg;
    box.appendChild(p);
    var btn = null;
    if (reload) {
      btn = document.createElement('button');
      btn.className = 'secondary';
      btn.setAttribute('type', 'button');
      btn.setAttribute('data-reload', '');
      btn.textContent = 'Reload';
      box.appendChild(btn);
    }
    region.textContent = '';
    region.appendChild(box);
    scrollTo(region);
    if (btn && focusReload) {
      btn.focus();
    }
  }

  function isIndicator(node) {
    return !!(node && node.classList && node.classList.contains('htmx-indicator'));
  }

  // Empties a status region's text but keeps its hidden .htmx-indicator span.
  function clearStatusText(region) {
    Array.prototype.slice.call(region.childNodes).forEach(function (node) {
      if (!isIndicator(node)) {
        region.removeChild(node);
      }
    });
  }

  function writeStatus(region, msg) {
    if (!region) {
      return;
    }
    clearStatusText(region);
    region.appendChild(document.createTextNode(msg));
    scrollTo(region);
  }

  function lockPage() {
    locked = true;
    Array.prototype.slice.call(document.querySelectorAll('input, select, textarea, button')).forEach(function (el) {
      if (!el.hasAttribute('data-reload')) {
        el.setAttribute('aria-disabled', 'true');
      }
    });
  }

  function formOf(elt) {
    if (!elt) {
      return null;
    }
    return elt.tagName === 'FORM' ? elt : elt.closest('form');
  }

  // The buttons that guard a request: the element itself when it is a button, or its form's submit button.
  function triggerButtons(elt) {
    if (!elt) {
      return [];
    }
    if (elt.tagName === 'FORM') {
      var submit = elt.querySelector('button[type=submit]');
      return submit ? [submit] : [];
    }
    return [elt];
  }

  function blocked(elt) {
    if (locked) {
      return true;
    }
    return triggerButtons(elt).some(function (b) {
      return b.getAttribute('aria-disabled') === 'true';
    }) || (elt && elt.getAttribute && elt.getAttribute('aria-disabled') === 'true');
  }

  function guard(evt) {
    if (blocked(detailElt(evt))) {
      evt.preventDefault();
    }
  }

  function relabelList(target) {
    if (!target || target.id !== 'notes-region') {
      return;
    }
    var list = target.querySelector('ul.items');
    if (!list) {
      return;
    }
    var label = list.getAttribute('aria-label') || '';
    if (label.slice(-LAST_LOADED.length) !== LAST_LOADED) {
      list.setAttribute('aria-label', label + LAST_LOADED);
    }
  }

  function unreachable(evt) {
    var elt = detailElt(evt);
    showAlert(alertRegion(elt), MSG_UNREACHABLE, true, false);
    // Only a refresh (a GET: Refresh notes, Try again) leaves the list stale; a failed Add POST does not.
    var cfg = evt.detail && evt.detail.requestConfig;
    if (cfg && typeof cfg.verb === 'string' && cfg.verb.toLowerCase() === 'get') {
      relabelList(evt.detail.target);
    }
  }

  function sessionLost(region, msg) {
    showAlert(region, msg, true, true);
    lockPage();
  }

  function onResponseError(evt) {
    var status = evt.detail && evt.detail.xhr ? evt.detail.xhr.status : 0;
    var region = alertRegion(detailElt(evt));
    if (status === 401) {
      sessionLost(byId('page-alert'), MSG_UNCONFIRMED);
    } else if (status === 403 || status === 413 || status === 415) {
      showAlert(region, MSG_REFUSED, false, false);
    } else if (status === 0 || status >= 502) {
      unreachable(evt);
    }
  }

  // Any reply without X-App-Fragment: 1 is never swapped (an Access login page, a 4xx text body, a panic 500). The
  // statuses responseError owns (401, 403, 413, 415, >= 502, 0) and 204 are left alone, so each failure writes one message.
  function onBeforeSwap(evt) {
    oobIds = [];
    var xhr = evt.detail && evt.detail.xhr;
    if (!xhr) {
      return;
    }
    var status = xhr.status;
    if (status === 204 || status === 0 || status === 401 || status === 403 || status === 413 || status === 415 || status >= 502) {
      return;
    }
    if (xhr.getResponseHeader('X-App-Fragment') === '1') {
      return;
    }
    evt.detail.shouldSwap = false;
    evt.detail.isError = false;
    var region = alertRegion(detailElt(evt));
    if (status >= 200 && status < 300) {
      sessionLost(region, MSG_EXPIRED);
    } else {
      showAlert(region, MSG_GENERIC, false, false);
    }
  }

  function onBeforeRequest(evt) {
    if (evt.defaultPrevented) {
      return;
    }
    if (blocked(detailElt(evt))) {
      evt.preventDefault();
      return;
    }
    var elt = detailElt(evt);
    var region = alertRegion(elt);
    if (region) {
      region.textContent = '';
    }
    var form = formOf(elt);
    if (form) {
      Array.prototype.slice.call(form.querySelectorAll('.fielderr')).forEach(function (p) {
        p.textContent = '';
      });
      Array.prototype.slice.call(form.querySelectorAll('[aria-invalid]')).forEach(function (input) {
        input.removeAttribute('aria-invalid');
      });
    }
    var buttons = elt && elt.tagName === 'FORM' ? Array.prototype.slice.call(elt.querySelectorAll('[data-busy-lock]')) : [elt];
    buttons.forEach(function (b) {
      if (b && b.hasAttribute && b.hasAttribute('data-busy-lock')) {
        b.setAttribute('aria-disabled', 'true');
      }
    });
    var clear = elt && elt.getAttribute ? elt.getAttribute('data-clear-status') : null;
    var status = byId(clear);
    if (status) {
      clearStatusText(status);
    }
  }

  function onAfterRequest(evt) {
    var elt = detailElt(evt);
    var buttons = elt && elt.tagName === 'FORM' ? Array.prototype.slice.call(elt.querySelectorAll('[data-busy-lock]')) : [elt];
    buttons.forEach(function (b) {
      if (b && b.hasAttribute && b.hasAttribute('data-busy-lock') && !locked) {
        b.removeAttribute('aria-disabled');
      }
    });
  }

  function focusIn(el) {
    if (!el) {
      return false;
    }
    var target = null;
    if (el.hasAttribute('autofocus') || el.hasAttribute('data-focus')) {
      target = el;
    } else {
      target = el.querySelector('[autofocus], [data-focus]');
    }
    if (!target) {
      var marker = el.hasAttribute('data-focus-id') ? el : el.querySelector('[data-focus-id]');
      target = marker ? byId(marker.getAttribute('data-focus-id')) : null;
    }
    if (target) {
      target.focus();
      return true;
    }
    return false;
  }

  function isStatusRegion(el) {
    return !!el && (el.id === 'test-status' || el.id === 'destinations-status');
  }

  // The text a person can see in a region: everything except the hidden .htmx-indicator spans, which always hold text.
  function visibleText(node) {
    var out = '';
    Array.prototype.slice.call(node.childNodes || []).forEach(function (child) {
      if (isIndicator(child)) {
        return;
      }
      out += child.nodeType === 1 ? visibleText(child) : (child.textContent || '');
    });
    return out.trim();
  }

  function scrollIfFilled(el) {
    if (!el) {
      return;
    }
    var isAlert = el.getAttribute && el.getAttribute('role') === 'alert';
    if ((isAlert || isStatusRegion(el)) && visibleText(el) !== '') {
      scrollTo(el);
    }
  }

  function onAfterSwap(evt) {
    var el = evt.target;
    scrollIfFilled(el);
    focusIn(el);
    if (locked) {
      lockPage();
    }
  }

  function onOobBeforeSwap(evt) {
    var t = evt.detail && evt.detail.target;
    if (t && t.id) {
      oobIds.push(t.id);
    }
  }

  // htmx reports the new element for an outerHTML out-of-band swap, but if it reports the detached original instead,
  // look the element up by an id that belongs to this response's out-of-band elements (never a document-wide search).
  function onOobAfterSwap(evt) {
    var el = evt.target;
    if (el && el.isConnected === false) {
      var id = el.id || (evt.detail && evt.detail.target && evt.detail.target.id);
      el = id && oobIds.indexOf(id) !== -1 ? byId(id) : null;
    }
    if (!el) {
      return;
    }
    scrollIfFilled(el);
    focusIn(el);
  }

  function onChange(evt) {
    var t = evt.target;
    if (!t || t.id !== 'dest-kind') {
      return;
    }
    var msg = byId('dest-url-msg');
    if (!msg) {
      return;
    }
    // An error paragraph with text is showing: leave the hints alone. An empty p.fielderr (the valid state) is not an error.
    var showingError = Array.prototype.slice.call(msg.querySelectorAll('.fielderr')).some(function (p) {
      return (p.textContent || '').trim() !== '';
    });
    if (showingError) {
      return;
    }
    var want = t.value === 'discord' ? 'dest-url-hint' : 'dest-url-hint-' + t.value;
    Array.prototype.slice.call(msg.querySelectorAll('p.hint')).forEach(function (p) {
      p.hidden = p.id !== want;
    });
  }

  function closeConfirm(confirm) {
    var slot = byId('confirm-slot');
    var opener = byId(confirm.getAttribute('data-opener')) || byId('phone-h');
    if (slot) {
      slot.textContent = '';
    }
    if (opener) {
      opener.focus();
    }
  }

  function onClick(evt) {
    var t = evt.target;
    if (!t || !t.closest) {
      return;
    }
    if (t.closest('[data-reload]')) {
      window.location.reload();
      return;
    }
    var copy = t.closest('[data-copy]');
    if (copy) {
      var region = byId(copy.getAttribute('data-status'));
      var text = copy.getAttribute('data-copy');
      var done = function (msg) {
        writeStatus(region, msg);
      };
      if (window.navigator && window.navigator.clipboard && window.navigator.clipboard.writeText) {
        window.navigator.clipboard.writeText(text).then(function () { done(MSG_COPIED); }, function () { done(MSG_COPY_FAILED); });
      } else {
        done(MSG_COPY_FAILED);
      }
      return;
    }
    var confirm = t.closest('.alert.confirm');
    if (confirm && t.closest('[data-cancel]')) {
      closeConfirm(confirm);
      return;
    }
    var slot = byId('secret-slot');
    if (slot && t.closest('[data-dismiss]') && t.closest('#secret-slot')) {
      slot.textContent = '';
      var heading = byId('phone-h');
      if (heading) {
        heading.focus();
      }
    }
  }

  function onKeydown(evt) {
    if (evt.key !== 'Escape' || !evt.target || !evt.target.closest) {
      return;
    }
    var confirm = evt.target.closest('.alert.confirm');
    if (confirm) {
      evt.preventDefault();
      closeConfirm(confirm);
    }
  }

  document.addEventListener('htmx:sendError', unreachable);
  document.addEventListener('htmx:responseError', onResponseError);
  document.addEventListener('htmx:beforeSwap', onBeforeSwap);
  document.addEventListener('htmx:confirm', guard);
  document.addEventListener('htmx:beforeRequest', onBeforeRequest);
  document.addEventListener('htmx:afterRequest', onAfterRequest);
  document.addEventListener('htmx:afterSwap', onAfterSwap);
  document.addEventListener('htmx:oobBeforeSwap', onOobBeforeSwap);
  document.addEventListener('htmx:oobAfterSwap', onOobAfterSwap);
  document.addEventListener('change', onChange);
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKeydown);
})();
