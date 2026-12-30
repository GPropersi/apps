import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import type { ApiResult, Destination } from "./api";
import { DateTest, dateTestFailureText, joinSentences } from "./DateTest";
import { failureText } from "./messages";
import { fakeWebPush, routingStub, webpushDest } from "./test-helpers";
import type { RoutingInfo } from "./useRouting";
import type { DeviceRecord, SubscriptionSnapshot, WebPush } from "./webpush";
import type { DeviceReader, SubscriptionReader } from "./webpush-dates";
import {
  WP_CHECKING,
  WP_DATE_TEST_CHANGED,
  WP_DATE_TEST_GONE,
  WP_DATE_TEST_HINT,
  WP_DATE_TEST_NOT_CHECKED,
  WP_DATE_TEST_NOW_OFF,
  WP_DATE_TEST_SENT,
  WP_DATE_TEST_UNSUPPORTED,
  WP_EXPIRED_AFTER_TEST,
  WP_NOT_CHECKED,
} from "./webpushCopy";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  postDateTest: vi.fn(),
}));

const FP = "9a1c4e7f0b2d3a5c6e8f1a2b3c4d5e6f";
const RECORD: DeviceRecord = { user: "u", rowId: 101, fingerprint: FP };
const SUBSCRIBED: SubscriptionSnapshot = { s: "subscribed", endpoint: "https://push.example/x", fingerprint: FP };
type Perm = "default" | "granted" | "denied";

const post = vi.mocked(api.postDateTest);
const OK: ApiResult<undefined> = { kind: "ok", data: undefined };

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type Over = {
  webPush?: WebPush | null;
  record?: DeviceRecord | null;
  perm?: Perm;
  routing?: RoutingInfo;
  disabled?: boolean;
  read?: SubscriptionReader["read"];
};

function ui(over: Over, onNotFound: () => void, onSessionFailure: (f: api.Failure) => boolean) {
  const device: DeviceReader = { read: () => (over.record === undefined ? RECORD : over.record) };
  const subscription: SubscriptionReader = {
    read: over.read ?? (() => Promise.resolve(SUBSCRIBED)),
    permission: () => over.perm ?? "granted",
  };
  return (
    <DateTest
      birthdayId={1}
      webPush={over.webPush === undefined ? fakeWebPush() : over.webPush}
      deviceReader={device}
      subscriptionReader={subscription}
      routing={over.routing ?? routingStub([webpushDest()])}
      disabled={over.disabled === true}
      onNotFound={onNotFound}
      onSessionFailure={onSessionFailure}
    />
  );
}

function setup(over: Over = {}) {
  const onNotFound = vi.fn();
  const onSessionFailure = vi.fn((_f: api.Failure) => false);
  const view = render(ui(over, onNotFound, onSessionFailure));
  const again = (next: Over) => view.rerender(ui(next, onNotFound, onSessionFailure));
  return { user: userEvent.setup(), onNotFound, onSessionFailure, view, again };
}

const button = () => screen.getByRole("button", { name: /Send a test|Sending/ });
const statusText = () => screen.getByRole("status").textContent;
const hintText = () => document.getElementById(button().getAttribute("aria-describedby") ?? "")?.textContent;

async function ready() {
  await waitFor(() => expect(button().getAttribute("aria-disabled")).toBe(null));
}

afterEach(() => {
  post.mockReset();
});

describe("DateTest states", () => {
  it("on: one POST per click with the row id, even on a double click, then the success text", async () => {
    const gate = deferred<ApiResult<undefined>>();
    post.mockReturnValue(gate.promise);
    const { user } = setup();
    await ready();
    expect(hintText()).toBe(WP_DATE_TEST_HINT);
    await user.dblClick(button());
    expect(post.mock.calls.length).toBe(1);
    expect(post.mock.calls[0]).toEqual([1, 101]);
    gate.resolve(OK);
    await waitFor(() => expect(statusText()).toBe(WP_DATE_TEST_SENT));
    expect(button().getAttribute("aria-disabled")).toBe(null);
  });

  it("sending: busy label, aria-disabled, aria-busy and an empty status", async () => {
    const gate = deferred<ApiResult<undefined>>();
    post.mockReturnValue(gate.promise);
    const { user } = setup();
    await ready();
    await user.click(button());
    expect(button().textContent).toBe("Sending…");
    expect(button().getAttribute("aria-label")).toBe("Sending…: this device");
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().getAttribute("aria-busy")).toBe("true");
    expect(statusText()).toBe("");
    gate.resolve(OK);
    await waitFor(() => expect(statusText()).toBe(WP_DATE_TEST_SENT));
  });

  it("off, blocked, ios_tab: disabled, reason hint with a Settings link, nothing sent", async () => {
    const off = setup({ record: null });
    await waitFor(() => expect(hintText()).toMatch(/^Turn on notifications for this device in Settings to send a test\.$/));
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelectorAll('a[href="#/settings"]').length).toBe(1);
    await off.user.click(button());
    off.view.unmount();

    const blocked = setup({ record: null, perm: "denied" });
    await waitFor(() => expect(hintText()).toMatch(/^Notifications are blocked for Dates in this browser\./));
    expect(document.querySelectorAll('a[href="#/settings"]').length).toBe(1);
    blocked.view.unmount();

    const ios = setup({ webPush: fakeWebPush({ support: () => "ios_tab" }) });
    expect(hintText()).toMatch(/^Add Dates to your Home Screen and turn on notifications in Settings to send a test\.$/);
    expect(document.querySelectorAll('a[href="#/settings"]').length).toBe(1);
    await ios.user.click(button());
    expect(post.mock.calls.length).toBe(0);
  });

  it("unsupported: disabled with its sentence and no link", async () => {
    const { user } = setup({ webPush: fakeWebPush({ support: () => "unsupported" }) });
    expect(hintText()).toBe(WP_DATE_TEST_UNSUPPORTED);
    expect(document.querySelectorAll("a").length).toBe(0);
    await user.click(button());
    expect(post.mock.calls.length).toBe(0);
  });

  it("checking: disabled and busy with the idle label", () => {
    setup({ routing: routingStub(null) });
    expect(hintText()).toBe(WP_CHECKING);
    expect(button().textContent).toBe("Send a test");
    expect(button().getAttribute("aria-label")).toBe("Send a test of this reminder to this device");
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().getAttribute("aria-busy")).toBe("true");
  });

  it("check_failed: disabled, not busy, its own reload sentence and no link", async () => {
    const { user } = setup({ routing: routingStub(null, { destsStatus: "failed" }) });
    expect(hintText()).toBe(WP_DATE_TEST_NOT_CHECKED);
    expect(hintText()).not.toBe(WP_NOT_CHECKED);
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().getAttribute("aria-busy")).toBe(null);
    expect(document.querySelectorAll("a").length).toBe(0);
    await user.click(button());
    expect(post.mock.calls.length).toBe(0);
  });

  it("aria-describedby names the hint in every state", async () => {
    const { view } = setup();
    await ready();
    const id = button().getAttribute("aria-describedby") ?? "";
    expect(id !== "").toBe(true);
    expect(document.getElementById(id)?.tagName).toBe("P");
    view.unmount();
    setup({ routing: routingStub(null) });
    const id2 = button().getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(id2)?.textContent).toBe(WP_CHECKING);
  });

  it("a click while Detail is disabled sends nothing", async () => {
    const { user } = setup({ disabled: true });
    await waitFor(() => expect(hintText()).toBe(WP_DATE_TEST_HINT));
    expect(button().getAttribute("aria-disabled")).toBe("true");
    await user.click(button());
    expect(post.mock.calls.length).toBe(0);
  });

  it("blocked: disabled and sends nothing", async () => {
    const { user } = setup({ record: null, perm: "denied" });
    await waitFor(() => expect(hintText()).toMatch(/^Notifications are blocked/));
    expect(button().getAttribute("aria-disabled")).toBe("true");
    await user.click(button());
    expect(post.mock.calls.length).toBe(0);
  });
});

describe("DateTest failures", () => {
  it("429 shows the rate-limit text without a Retry-After", async () => {
    post.mockResolvedValue({ kind: "rate_limited" });
    const { user } = setup();
    await ready();
    await user.click(button());
    await waitFor(() => expect(statusText()).toBe("Too many tries. Wait a minute and try again."));
  });

  it("a repeated identical failure is announced again (cleared, then set)", async () => {
    post.mockResolvedValue({ kind: "notify_unavailable" });
    const { user } = setup();
    await ready();
    await user.click(button());
    await waitFor(() => expect(statusText()).toBe(failureText("notify_unavailable")));
    const seen: string[] = [];
    const obs = new MutationObserver(() => seen.push(statusText() ?? ""));
    obs.observe(screen.getByRole("status"), { childList: true, characterData: true, subtree: true });
    await user.click(button());
    await waitFor(() => expect(seen.includes("")).toBe(true));
    await waitFor(() => expect(seen[seen.length - 1]).toBe(failureText("notify_unavailable")));
    obs.disconnect();
  });

  it("not_found calls the gone handler; a session failure calls onSessionFailure and shows nothing", async () => {
    post.mockResolvedValue({ kind: "not_found" });
    const a = setup();
    await ready();
    await a.user.click(button());
    await waitFor(() => expect(a.onNotFound.mock.calls.length).toBe(1));
    expect(statusText()).toBe("");
    a.view.unmount();

    post.mockResolvedValue({ kind: "session_expired" });
    const b = setup();
    b.onSessionFailure.mockReturnValue(true);
    await ready();
    await b.user.click(button());
    await waitFor(() => expect(b.onSessionFailure.mock.calls.length).toBe(1));
    expect(statusText()).toBe("");
    expect(b.onNotFound.mock.calls.length).toBe(0);
  });

  it("a response after unmount sets no state and calls no handler", async () => {
    const gate = deferred<ApiResult<undefined>>();
    post.mockReturnValue(gate.promise);
    const { user, view, onNotFound, onSessionFailure } = setup();
    await ready();
    await user.click(button());
    view.unmount();
    gate.resolve({ kind: "not_found" });
    await gate.promise;
    await Promise.resolve();
    expect(onNotFound.mock.calls.length).toBe(0);
    expect(onSessionFailure.mock.calls.length).toBe(0);
  });

  it("destination_changed with the state staying on shows the full sentence, and refreshes without the gone handler", async () => {
    post.mockResolvedValue({ kind: "destination_changed" });
    const reloadDests = vi.fn(() => Promise.resolve(false));
    const { user, onNotFound } = setup({ routing: routingStub([webpushDest()], { reloadDests }) });
    await ready();
    await user.click(button());
    await waitFor(() => expect(statusText()).toBe(WP_DATE_TEST_CHANGED));
    expect(statusText()).toBe("That device was just replaced. Try the test again.");
    expect(reloadDests.mock.calls.length).toBe(1);
    expect(onNotFound.mock.calls.length).toBe(0);
  });

  it("a reload that resolves false announces the failure with no suffix", async () => {
    post.mockResolvedValue({ kind: "destination_not_found" });
    const reloadDests = vi.fn(() => Promise.resolve(false));
    const { user } = setup({ routing: routingStub([webpushDest()], { reloadDests }) });
    await ready();
    await user.click(button());
    await waitFor(() => expect(statusText()).toBe("That device was removed."));
  });

  it.each(["date_passed", "invalid_destination", "not_webpush", "notify_unavailable"] as const)(
    "%s shows failureText with no suffix and never marks the date gone",
    async (kind) => {
      post.mockResolvedValue({ kind });
      const reloadDests = vi.fn(() => Promise.resolve(true));
      const { user, onNotFound } = setup({ routing: routingStub([webpushDest()], { reloadDests }) });
      await ready();
      await user.click(button());
      await waitFor(() => expect(statusText()).toBe(failureText(kind)));
      expect(statusText()?.includes(WP_DATE_TEST_NOW_OFF)).toBe(false);
      expect(onNotFound.mock.calls.length).toBe(0);
      expect(reloadDests.mock.calls.length).toBe(kind === "not_webpush" ? 1 : 0);
    },
  );

  it("the shared failureText entries stay unchanged", () => {
    expect(failureText("destination_changed")).toBe("That device was just replaced. Reload the page to see the current list.");
    expect(failureText("destination_not_found")).toBe("One of those places was removed. The list has been refreshed.");
    expect(dateTestFailureText("destination_not_found")).toBe(WP_DATE_TEST_GONE);
    expect(dateTestFailureText("rate_limited")).toBe(failureText("rate_limited"));
  });

  it("joinSentences adds a missing final period", () => {
    expect(joinSentences(WP_EXPIRED_AFTER_TEST, "Next.")).toBe("This device expired - not used for reminders. Next.");
    expect(joinSentences("Done.", "Next.")).toBe("Done. Next.");
  });
});

// A failure followed by a dests refresh that flips the device off: the status carries the Settings suffix.
describe("DateTest flip announcement", () => {
  const EXPIRED: Destination[] = [webpushDest({ expired: true })];

  async function flip(kind: "destination_stale" | "destination_not_found" | "destination_changed", nextDests: Destination[]) {
    post.mockResolvedValue({ kind });
    const first = routingStub([webpushDest()]);
    let handle: ReturnType<typeof setup> | null = null;
    const reloadDests = vi.fn(() => {
      handle?.again({ routing: routingStub(nextDests, { reloadDests }) });
      return Promise.resolve(true);
    });
    handle = setup({ routing: { ...first, reloadDests } });
    await ready();
    await handle.user.click(button());
    return { handle, reloadDests };
  }

  it("destination_stale: the sentence plus the Settings suffix, once", async () => {
    const { reloadDests } = await flip("destination_stale", EXPIRED);
    await waitFor(() => expect(statusText()).toBe(`${WP_EXPIRED_AFTER_TEST}. ${WP_DATE_TEST_NOW_OFF}`));
    expect(reloadDests.mock.calls.length).toBe(1);
    expect(button().getAttribute("aria-disabled")).toBe("true");
  });

  it("destination_not_found: removed sentence plus suffix", async () => {
    await flip("destination_not_found", []);
    await waitFor(() => expect(statusText()).toBe(`That device was removed. ${WP_DATE_TEST_NOW_OFF}`));
  });

  it("flip failures reload dests once and never call the gone handler; the status settles to one text", async () => {
    const { handle, reloadDests } = await flip("destination_not_found", []);
    await waitFor(() => expect(statusText()).toBe(`That device was removed. ${WP_DATE_TEST_NOW_OFF}`));
    await act(async () => {
      await Promise.resolve();
    });
    expect(reloadDests.mock.calls.length).toBe(1);
    expect(handle.onNotFound.mock.calls.length).toBe(0);
    expect(statusText()).toBe(`That device was removed. ${WP_DATE_TEST_NOW_OFF}`);
  });

  it("destination_changed: exactly the base sentence plus suffix, never Try the test again", async () => {
    await flip("destination_changed", []);
    await waitFor(() =>
      expect(statusText()).toBe(
        "That device was just replaced. Turn on notifications for this device in Settings to send another test.",
      ),
    );
    expect(statusText()?.includes("Try the test again")).toBe(false);
  });

  it("destination_changed whose refresh leaves the device on has no suffix", async () => {
    await flip("destination_changed", [webpushDest()]);
    await waitFor(() => expect(statusText()).toBe(WP_DATE_TEST_CHANGED));
  });

  it("announces nothing while the device state still lags the new dests, then once it settles", async () => {
    post.mockResolvedValue({ kind: "destination_stale" });
    const slow = deferred<SubscriptionSnapshot>();
    let reads = 0;
    const read = vi.fn(() => (++reads === 1 ? Promise.resolve(SUBSCRIBED) : slow.promise));
    let handle: ReturnType<typeof setup> | null = null;
    const reloadDests = vi.fn(() => {
      handle?.again({ read, routing: routingStub(EXPIRED, { reloadDests }) });
      return Promise.resolve(true);
    });
    handle = setup({ read, routing: routingStub([webpushDest()], { reloadDests }) });
    await ready();
    await handle.user.click(button());
    await waitFor(() => expect(reads).toBe(2));
    expect(statusText()).toBe("");
    slow.resolve(SUBSCRIBED);
    await waitFor(() => expect(statusText()).toBe(`${WP_EXPIRED_AFTER_TEST}. ${WP_DATE_TEST_NOW_OFF}`));
  });
});
