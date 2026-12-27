// Hash routes (no router dependency): #/trips, #/trips/<id>, #/settings. An empty or unknown hash is replaced with
// #/trips. The trip timeline route is added later; until then it renders the list.
export type Route = { name: "trips" } | { name: "settings" } | { name: "trip"; id: number };

const TRIP_RE = /^#\/trips\/(\d{1,15})$/;

// Null for an empty or unknown hash (the caller replaces it with the default route).
export function parseHash(hash: string): Route | null {
  if (hash === "#/trips") {
    return { name: "trips" };
  }
  if (hash === "#/settings") {
    return { name: "settings" };
  }
  const m = TRIP_RE.exec(hash);
  if (m !== null) {
    const id = Number(m[1]);
    return id >= 1 ? { name: "trip", id } : null;
  }
  return null;
}

export function hrefFor(route: Route): string {
  switch (route.name) {
    case "trips":
      return "#/trips";
    case "settings":
      return "#/settings";
    case "trip":
      return `#/trips/${route.id}`;
  }
}

// The route the current location means; an unknown hash is replaced (not pushed) so Back never loops on it.
export function readRoute(): Route {
  const route = parseHash(window.location.hash);
  if (route !== null) {
    return route;
  }
  const fallback: Route = { name: "trips" };
  window.history.replaceState(window.history.state, "", hrefFor(fallback));
  return fallback;
}

// The tab the nav marks as current: a trip belongs to the Trips tab.
export function currentTab(route: Route): "trips" | "settings" {
  return route.name === "settings" ? "settings" : "trips";
}

export function routeKey(route: Route): string {
  return route.name === "trip" ? `trip:${route.id}` : route.name;
}
