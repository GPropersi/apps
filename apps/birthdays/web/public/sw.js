// Push service worker: shows every push as a notification, opens the app on
// tap and quietly re-links this device when the browser rotates its address.
// Classic script, no imports; every global is read through `self`.
var ICON = "/icon-192.png";
var BADGE = "/badge-96.png";
var FALLBACK_TITLE = "New notification";

function str(v) {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

// Tap trail: a diagnostic for the iPhone tap investigation (reviewed in the follow-up fix plan). The worker keeps two
// small records on this device only (never sent anywhere): `arrived` (push handler) and `tapped` (notificationclick
// handler); the page writes a third, `opened`. Each record is its own Cache Storage entry with exactly one writer, so
// there is no shared read-modify-write. A record holds a time, a path+hash and the payload kind: no host, title, body
// or endpoint. Every failure (and a cache that never answers) is swallowed and never sits in front of showNotification,
// openWindow or focus.
var TRAIL_CACHE = "dates-taptrail";
var TRAIL_KEY_PREFIX = "/__taptrail/";
var TRAIL_TIMEOUT_MS = 4000;

function linkOf(url) {
  if (!url) return "";
  try {
    var u = new URL(url, self.location.origin);
    return u.pathname + u.hash;
  } catch (e) {
    return "";
  }
}

function trailWrite(name, record) {
  try {
    var store = self.caches;
    if (!store) return Promise.resolve();
    var write = Promise.resolve(store.open(TRAIL_CACHE)).then(function (cache) {
      var body = JSON.stringify(record);
      return cache.put(TRAIL_KEY_PREFIX + name, new Response(body, { headers: { "Content-Type": "application/json" } }));
    });
    var done = write.then(
      function () {},
      function () {},
    );
    if (typeof self.setTimeout !== "function") return done;
    return Promise.race([
      done,
      new Promise(function (resolve) {
        self.setTimeout(resolve, TRAIL_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    return Promise.resolve();
  }
}

function parsePayload(event) {
  try {
    if (!event.data) return { kind: "none" };
    var j = event.data.json();
    if (j === null || typeof j !== "object" || Array.isArray(j)) return { kind: "none" };
    var n = j.notification;
    if (j.web_push === 8030 && n !== null && typeof n === "object" && !Array.isArray(n)) {
      return { kind: "declarative", title: str(n.title), body: str(n.body), url: str(n.navigate), tag: str(n.tag) };
    }
    return { kind: "classic", title: str(j.title), body: str(j.body), url: str(j.url), tag: str(j.tag) };
  } catch (e) {
    return { kind: "none" };
  }
}

self.addEventListener("push", function (event) {
  var p = parsePayload(event);
  var options = { icon: ICON, badge: BADGE, data: { url: p.url || "/" } };
  if (p.body !== undefined) options.body = p.body;
  if (p.tag !== undefined) options.tag = p.tag;
  var shown = self.registration.showNotification(p.title || FALLBACK_TITLE, options);
  var trail = trailWrite("arrived", { at: new Date().toISOString(), kind: p.kind, link: linkOf(p.url) });
  event.waitUntil(Promise.all([shown, trail]));
});

function targetUrl(url) {
  var origin = self.location.origin;
  try {
    var u = new URL(url, origin);
    if (u.origin === origin) return u.href;
  } catch (e) {
    // fall through to the root
  }
  return origin + "/";
}

async function openTarget(target) {
  var wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  var origin = self.location.origin;
  var same = [];
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    try {
      if (new URL(w.url).origin === origin) same.push(w);
    } catch (e) {
      // ignore unparsable window urls
    }
  }
  if (same.length === 0) return self.clients.openWindow(target);
  var chosen = same[0];
  for (var j = 0; j < same.length; j++) {
    if (same[j].focused) {
      chosen = same[j];
      break;
    }
  }
  try {
    if (typeof chosen.navigate !== "function") throw new Error("no navigate");
    await chosen.focus();
    await chosen.navigate(target);
  } catch (e) {
    return self.clients.openWindow(target);
  }
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var data = event.notification.data;
  var url = data && typeof data.url === "string" ? data.url : "/";
  var target = targetUrl(url);
  var opening = openTarget(target);
  var trail = trailWrite("tapped", { at: new Date().toISOString(), link: linkOf(target) });
  event.waitUntil(Promise.all([opening, trail]));
});

async function fingerprint(endpoint) {
  var bytes = new TextEncoder().encode(endpoint);
  var digest = await self.crypto.subtle.digest("SHA-256", bytes);
  var arr = new Uint8Array(digest).slice(0, 16);
  var out = "";
  for (var i = 0; i < arr.length; i++) out += (arr[i] < 16 ? "0" : "") + arr[i].toString(16);
  return out;
}

function b64urlToBytes(s) {
  var b = s.replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  var bin = atob(b);
  var out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function getJSON(path) {
  var res = await self.fetch(path, { credentials: "same-origin", redirect: "manual" });
  if (res.status !== 200) return undefined;
  try {
    return await res.json();
  } catch (e) {
    return undefined;
  }
}

async function resubscribe(event) {
  var old = event.oldSubscription;
  if (!old || typeof old.endpoint !== "string") return;
  var fp = await fingerprint(old.endpoint);
  var list = await getJSON("/api/notify/destinations");
  var rows = list && Array.isArray(list.destinations) ? list.destinations : [];
  var row;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (r && r.kind === "webpush" && r.fingerprint === fp) {
      row = r;
      break;
    }
  }
  if (!row) return;
  var sub = event.newSubscription;
  if (!sub) {
    var key = await getJSON("/api/notify/webpush-key");
    if (!key || key.state !== "enabled" || typeof key.public_key !== "string") return;
    sub = await self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: b64urlToBytes(key.public_key),
    });
  }
  var j = sub.toJSON();
  var keys = j.keys || {};
  var res = await self.fetch("/api/notify/webpush", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    redirect: "manual",
    body: JSON.stringify({
      subscription: { endpoint: j.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
      device: row.label,
      replaces: row.id,
    }),
  });
  if (!res || res.status < 200 || res.status >= 300) {
    console.warn("push resubscribe: re-register failed with status", res && res.status);
  }
}

self.addEventListener("pushsubscriptionchange", function (event) {
  event.waitUntil(resubscribe(event).catch(function () {}));
});
