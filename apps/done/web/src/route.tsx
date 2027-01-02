// Hash routes (no router dependency): #/ (Today, also the empty hash), #/settings, #/items/new and #/items/<id>/edit.
// ROUTES is the one table later steps register a route in: each entry carries its own parse, href, tab and the function
// that renders its screen, so App has no per-route switch.
import type { MouseEvent, ReactNode } from "react";
import type { ColorScheme } from "./api";
import { HomeScreen } from "./HomeScreen";
import { ItemScreen } from "./ItemScreens";
import { Settings as SettingsScreen } from "./Settings";
import type { HomeView } from "./homeStore";
import type { SettingsView } from "./settingsStore";
import type { WriteQueue } from "./writeQueue";

export type Route = { name: "today" } | { name: "settings" } | { name: "item-new" } | { name: "item-edit"; id: number };

// Any route a table can hold; a test's extended table may name a route outside Route.
export type AnyRoute = { readonly name: string; readonly id?: number };
export type Tab = "today" | "settings";

// Everything App hands a screen. Later steps and master steps add fields here (no React context, no per-screen signature).
export type ScreenContext = {
  // Pushes the route as an app-made history entry (Back then uses history.back()).
  navigate: (route: AnyRoute) => void;
  // The click handler of a screen's Back link and of a form's Cancel.
  back: (e: MouseEvent<HTMLAnchorElement>) => void;
  // A call() answered `session`: opens the sign-in prompt. `started` is true when the person started that request
  // (a pick, Save, Download, Try again), which also pulls focus to the prompt when it is already up.
  reportSession: (started: boolean) => void;
  // A load succeeded: while no account email was ever confirmed, this asks /api/me again.
  reportLoadOk: () => void;
  // The person started a save or download: empties the "signed in as" notice.
  noteStarted: () => void;
  // Bumps after each sign-in; a load depends on it to run again by itself.
  signInCount: number;
  // Bumps when a different account signs in: a screen discards held data and drafts when it changes.
  resetKey: number;
  // The same as `back`, for a control that handles its own click (a form's Cancel).
  goBack: () => void;
  // Swaps the location for another route with no new history entry, focus move or remount (a create moving to the
  // new item's edit route).
  replaceRoute: (route: AnyRoute) => void;
  // The colour scheme in effect: the held settings', else the cached look's, else confetti.
  scheme: ColorScheme;
  // What the Settings screen shows and does: the held settings, their saves and the export.
  settingsUi: SettingsView;
  // The home grid's data and actions (held by App, so they survive a visit to another screen).
  home: HomeView;
  // The write queue every log write goes through.
  queue: WriteQueue;
  // The confirmed /api/me email, lowercased; null until known.
  viewer: string | null;
  // The first-run time zone offer: shared by Today and Settings.
  zoneOffer: ZoneOfferState;
};

export type ZoneOfferState = {
  // Today shows the offer (and disables log taps): the zone is unconfirmed, the device has one and it was not declined.
  show: boolean;
  // "Not now" was pressed (Today or Settings) since this page loaded.
  declined: boolean;
  zone: string | null;
  saving: boolean;
  failed: boolean;
  accept: () => void;
  decline: () => void;
  retry: () => void;
};

// Method syntax keeps the parameter bivariant, so an entry for a narrow route type is accepted in a RouteTable.
export type RouteEntry<R extends AnyRoute = AnyRoute> = {
  readonly name: R["name"];
  parse(hash: string): R | null;
  href(route: R): string;
  readonly tab: Tab;
  readonly root: boolean;
  render(route: R, ctx: ScreenContext): ReactNode;
};
export type RouteTable = readonly RouteEntry[];

const ID_RE = /^#\/items\/([1-9]\d{0,14})\/edit$/;

const TODAY: RouteEntry<Extract<Route, { name: "today" }>> = {
  name: "today",
  parse: (hash) => (hash === "" || hash === "#" || hash === "#/" ? { name: "today" } : null),
  href: () => "#/",
  tab: "today",
  root: true,
  render: (_route, ctx) => <HomeScreen ctx={ctx} />,
};

const SETTINGS: RouteEntry<Extract<Route, { name: "settings" }>> = {
  name: "settings",
  parse: (hash) => (hash === "#/settings" ? { name: "settings" } : null),
  href: () => "#/settings",
  tab: "settings",
  root: true,
  render: (_route, ctx) => <SettingsScreen ui={ctx.settingsUi} zoneOffer={ctx.zoneOffer} />,
};

const ITEM_NEW: RouteEntry<Extract<Route, { name: "item-new" }>> = {
  name: "item-new",
  parse: (hash) => (hash === "#/items/new" ? { name: "item-new" } : null),
  href: () => "#/items/new",
  tab: "today",
  root: false,
  render: (route, ctx) => <ItemScreen route={route} ctx={ctx} />,
};

const ITEM_EDIT: RouteEntry<Extract<Route, { name: "item-edit" }>> = {
  name: "item-edit",
  parse: (hash) => {
    const m = ID_RE.exec(hash);
    return m === null ? null : { name: "item-edit", id: Number(m[1]) };
  },
  href: (route) => `#/items/${route.id}/edit`,
  tab: "today",
  root: false,
  render: (route, ctx) => <ItemScreen route={route} ctx={ctx} />,
};

export const ROUTES: RouteTable = [TODAY, SETTINGS, ITEM_NEW, ITEM_EDIT];

export function entryFor(route: AnyRoute, table: RouteTable = ROUTES): RouteEntry | null {
  return table.find((e) => e.name === route.name) ?? null;
}

// Null for an unknown hash (the caller replaces it with #/).
export function parseHash<R extends AnyRoute = Route>(hash: string, table: RouteTable = ROUTES): R | null {
  for (const entry of table) {
    const route = entry.parse(hash);
    if (route !== null) {
      return route as R;
    }
  }
  return null;
}

export function hrefFor(route: AnyRoute, table: RouteTable = ROUTES): string {
  return entryFor(route, table)?.href(route) ?? "#/";
}

// The route the current location means; an unknown hash is replaced (not pushed) so Back never loops on it.
export function readRoute<R extends AnyRoute = Route>(table: RouteTable = ROUTES): R {
  const route = parseHash<R>(window.location.hash, table);
  if (route !== null) {
    return route;
  }
  window.history.replaceState(window.history.state, "", "#/");
  return { name: "today" } as unknown as R;
}

export function routeKey(route: AnyRoute): string {
  return route.id === undefined ? route.name : `${route.name}:${route.id}`;
}

// The tab the nav marks as current: item routes belong to Today.
export function currentTab(route: AnyRoute, table: RouteTable = ROUTES): Tab {
  return entryFor(route, table)?.tab ?? "today";
}
