import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult, Failure, SendResult } from "./api";
import * as api from "./api";
import { SendDialog, sendResultText } from "./SendDialog";
import type { SendOutcome } from "./SendDialog";

vi.mock("./api", async (orig) => {
  const real = await orig<typeof import("./api")>();
  return { ...real, postSend: vi.fn(), searchRecipients: vi.fn() };
});

const postSend = vi.mocked(api.postSend);
const searchRecipients = vi.mocked(api.searchRecipients);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const created = (n: number, skipped = 0): ApiResult<SendResult> => ({
  kind: "ok",
  data: { batchId: 7, created: n, skipped },
});
const fail = (kind: Failure["kind"], extra: { retryAfter?: number } = {}): ApiResult<SendResult> =>
  ({ kind, ...extra }) as Failure;

type Over = Partial<React.ComponentProps<typeof SendDialog>>;

function setup(over: Over = {}) {
  const cb = {
    onClose: vi.fn(),
    onResult: vi.fn<(r: SendOutcome) => void>(),
    onSessionFailure: vi.fn(),
    onLate: vi.fn<(t: string) => void>(),
    onLateNotFound: vi.fn(),
  };
  const props = { ids: [3, 1, 3, 2], sharedCount: 0, ...cb, ...over };
  const user = userEvent.setup({ delay: null });
  const r = render(<SendDialog {...props} />);
  const input = screen.getByRole("combobox") as HTMLInputElement;
  const sendBtn = () => screen.getAllByRole("button").find((b) => b.getAttribute("type") === "submit") as HTMLElement;
  return { user, input, sendBtn, cb, ...r };
}

const alerts = () => screen.getAllByRole("alert").map((a) => a.textContent ?? "");
const status = () => screen.getByRole("status");

beforeEach(() => {
  postSend.mockReset();
  searchRecipients.mockReset();
  searchRecipients.mockResolvedValue({ kind: "ok", data: [] });
});

describe("SendDialog", () => {
  it("focuses the email input and the in-dialog status receives combobox announcements", async () => {
    searchRecipients.mockResolvedValue({ kind: "ok", data: ["ab@x.test", "ac@x.test"] });
    const { user, input } = setup();
    expect(document.activeElement === input).toBe(true);
    await user.type(input, "ab");
    await waitFor(() => expect(status().textContent).toBe("2 suggestions available"));
  });

  it("in flight: Sending text, aria-disabled, second activation sends nothing, Escape and Cancel are ignored", async () => {
    const d = deferred<ApiResult<SendResult>>();
    postSend.mockReturnValue(d.promise);
    const { user, input, sendBtn, cb } = setup();
    await user.type(input, "pat@x.test");
    await user.click(sendBtn());
    expect(sendBtn().textContent).toBe("Sending…");
    expect(sendBtn().getAttribute("aria-disabled")).toBe("true");
    expect(status().textContent).toBe("Sending 3 dates…");
    await user.click(sendBtn());
    await user.type(input, "{Enter}");
    expect(postSend).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cb.onClose).not.toHaveBeenCalled();
    expect(input.disabled).toBe(false);
    // Editing the email and the link box during flight cannot change what was sent.
    await user.type(input, "zzz");
    await user.click(screen.getByRole("checkbox"));
    expect(postSend).toHaveBeenCalledTimes(1);
    expect(postSend).toHaveBeenCalledWith({ ids: [1, 2, 3], email: "pat@x.test", link: true });
    await act(async () => {
      d.resolve(created(3));
    });
    expect(cb.onResult).toHaveBeenCalledWith({ kind: "sent", email: "pat@x.test", created: 3, skipped: 0 });
  });

  it("a suggestion note from before a failed send is not announced again when sending ends", async () => {
    searchRecipients.mockResolvedValue({ kind: "ok", data: ["ab@x.test", "ac@x.test"] });
    const d = deferred<ApiResult<SendResult>>();
    postSend.mockReturnValue(d.promise);
    const { user, input, sendBtn } = setup();
    await user.type(input, "ab");
    await waitFor(() => expect(status().textContent).toBe("2 suggestions available"));
    await user.click(sendBtn());
    await waitFor(() => expect(postSend).toHaveBeenCalledTimes(1));
    await act(async () => {
      d.resolve(fail("unavailable"));
    });
    await waitFor(() => expect(alerts().some((t) => t !== "")).toBe(true));
    expect(status().textContent).toBe("");
  });

  it("sends sorted unique ids, the trimmed email and the link flag; Enter submits", async () => {
    postSend.mockResolvedValue(created(3));
    const { user, input, cb } = setup();
    await user.type(input, "  pat@x.test  {Enter}");
    expect(postSend).toHaveBeenCalledWith({ ids: [1, 2, 3], email: "pat@x.test", link: true });
    await waitFor(() => expect(cb.onResult).toHaveBeenCalledTimes(1));
  });

  it("the link box value is the link sent and the sync line follows it", async () => {
    postSend.mockResolvedValue(created(3));
    const { user, input, cb } = setup();
    const box = screen.getByRole("checkbox") as HTMLInputElement;
    expect(box).toHaveAccessibleDescription(
      "They get their own copy of each date. Name and date changes don't sync; notes and gift ideas you mark shared stay visible to both of you.",
    );
    await user.click(box);
    expect(box).toHaveAccessibleDescription(
      "They get their own copy of each date. Nothing syncs: not name or date changes, notes or gift ideas.",
    );
    await user.type(input, "pat@x.test{Enter}");
    expect(postSend).toHaveBeenCalledWith({ ids: [1, 2, 3], email: "pat@x.test", link: false });
    await waitFor(() => expect(cb.onResult).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["invalid_email", "Enter a valid email address."],
    ["unknown_recipient", "They need to open Dates once first."],
    ["self_send", "You can't send dates to yourself."],
  ] as [Failure["kind"], string][])("%s shows the field error, stays open and focuses the input", async (kind, text) => {
    postSend.mockResolvedValue(fail(kind));
    const { user, input, sendBtn, cb } = setup();
    await user.type(input, "pat@x.test");
    await user.click(sendBtn());
    await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
    expect(input).toHaveAccessibleDescription(text);
    expect(alerts().filter((t) => t !== "")).toEqual([text]);
    expect(document.activeElement === input).toBe(true);
    expect(cb.onResult).not.toHaveBeenCalled();
  });

  it("a blank email shows the invalid_email text and sends nothing; editing clears the error and aria-invalid", async () => {
    const { user, input, sendBtn } = setup();
    await user.click(sendBtn());
    expect(postSend).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(alerts().filter((t) => t !== "")).toEqual(["Enter a valid email address."]);
    expect(input).toHaveAccessibleDescription("Enter a valid email address.");
    expect(document.activeElement === input).toBe(true);
    await user.type(input, "p");
    expect(input.getAttribute("aria-invalid")).toBe(null);
    expect(input.getAttribute("aria-describedby")).toBe(null);
    expect(alerts().every((t) => t === "")).toBe(true);
  });

  it("a blank email submitted again by Enter remounts the field error so it is announced again", async () => {
    const { user, input } = setup();
    await user.type(input, "{Enter}");
    const fieldErr = () => document.getElementById(input.getAttribute("aria-describedby") ?? "");
    const before = fieldErr();
    expect(before?.textContent).toBe("Enter a valid email address.");
    await user.type(input, "{Enter}");
    const after = fieldErr();
    expect(after?.textContent).toBe("Enter a valid email address.");
    expect(after === before).toBe(false);
    expect(postSend).not.toHaveBeenCalled();
  });

  it("a repeated server field error is cleared while the next send is in flight, then announced again", async () => {
    const { user, input, sendBtn } = setup();
    await user.type(input, "pat@x.test");
    postSend.mockResolvedValueOnce(fail("unknown_recipient"));
    await user.click(sendBtn());
    await waitFor(() => expect(input).toHaveAccessibleDescription("They need to open Dates once first."));
    const d = deferred<ApiResult<SendResult>>();
    postSend.mockReturnValueOnce(d.promise);
    await user.type(input, "{Enter}");
    expect(postSend).toHaveBeenCalledTimes(2);
    expect(input.getAttribute("aria-invalid")).toBe(null);
    expect(alerts().every((t) => t === "")).toBe(true);
    await act(async () => {
      d.resolve(fail("unknown_recipient"));
    });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input).toHaveAccessibleDescription("They need to open Dates once first.");
    expect(alerts().filter((t) => t !== "")).toEqual(["They need to open Dates once first."]);
  });

  it("a 429 shows retryText; both pending caps and not_owned stay open with an alert on Send", async () => {
    const { user, input, sendBtn, cb } = setup();
    await user.type(input, "pat@x.test");
    const cases: [ApiResult<SendResult>, string][] = [
      [fail("rate_limited", { retryAfter: 30 }), "Too many sends. Try again in 30 seconds."],
      [
        fail("too_many_pending_pair"),
        "They already have too many sends waiting from you. Wait for an answer, or cancel one in Sent, waiting.",
      ],
      [fail("too_many_pending"), "You have too many sends waiting. Wait for answers, or cancel some in Sent, waiting."],
      [
        fail("not_owned"),
        "Some of these dates aren't yours to send any more. Close this and check your selection.",
      ],
    ];
    for (const [res, text] of cases) {
      postSend.mockResolvedValueOnce(res);
      await user.click(sendBtn());
      await waitFor(() => expect(alerts()).toContain(text));
      expect(sendBtn()).toHaveAccessibleDescription(text);
      expect(document.activeElement === sendBtn()).toBe(true);
    }
    expect(cb.onResult).not.toHaveBeenCalled();
    expect(cb.onClose).not.toHaveBeenCalled();
  });

  it.each([["unavailable"], ["generic"]] as [Failure["kind"]][])(
    "%s keeps the dialog open with an alert and no focus move, by Enter or click",
    async (kind) => {
      postSend.mockResolvedValue(fail(kind));
      const { user, input, sendBtn } = setup();
      await user.type(input, "pat@x.test{Enter}");
      await waitFor(() => expect(alerts().filter((t) => t !== "")).toHaveLength(1));
      const text = alerts().filter((t) => t !== "")[0] ?? "";
      expect(text).not.toBe("");
      expect(document.activeElement === input).toBe(true);
      expect(input.getAttribute("aria-invalid")).toBe(null);
      expect(sendBtn()).toHaveAccessibleDescription(text);
      await user.click(sendBtn());
      await waitFor(() => expect(sendBtn()).toHaveAccessibleDescription(text));
      expect(document.activeElement === sendBtn()).toBe(true);
      expect(input.getAttribute("aria-invalid")).toBe(null);
    },
  );

  it("a repeated identical alert is cleared between the second submit and its response", async () => {
    const { user, input, sendBtn } = setup();
    await user.type(input, "pat@x.test");
    postSend.mockResolvedValueOnce(fail("too_many_pending"));
    await user.click(sendBtn());
    await waitFor(() => expect(alerts().some((t) => t !== "")).toBe(true));
    const text = alerts().filter((t) => t !== "")[0];
    const d = deferred<ApiResult<SendResult>>();
    postSend.mockReturnValueOnce(d.promise);
    await user.click(sendBtn());
    expect(alerts().every((t) => t === "")).toBe(true);
    await act(async () => {
      d.resolve(fail("too_many_pending"));
    });
    expect(alerts().filter((t) => t !== "")).toEqual([text]);
  });

  it("the left-out line names the shared dates; with none owned Send is aria-disabled with that reason", async () => {
    const { user, input, sendBtn } = setup({ ids: [], sharedCount: 2 });
    const line = "2 shared dates left out: only dates you own can be sent. Select at least one of your own dates.";
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(line);
    expect(sendBtn().getAttribute("aria-disabled")).toBe("true");
    expect(sendBtn()).toHaveAccessibleDescription(line);
    expect(screen.getByRole("heading").textContent).toBe("Send copies");
    expect(sendBtn().textContent).toBe("Send");
    await user.type(input, "pat@x.test{Enter}");
    expect(postSend).not.toHaveBeenCalled();
  });

  it("with some owned, the dialog description is the left-out line and it is absent without shared dates", () => {
    const a = setup({ ids: [1], sharedCount: 1 });
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      "1 shared date left out: only dates you own can be sent.",
    );
    expect(a.sendBtn().textContent).toBe("Send 1 date");
    a.unmount();
    setup({ ids: [1, 2], sharedCount: 0 });
    expect(screen.getByRole("dialog").getAttribute("aria-describedby")).toBe(null);
  });

  it("n = 1 reads it / it's; the title and button name the count", () => {
    setup({ ids: [5] });
    expect(screen.getByRole("heading").textContent).toBe("Send copies of 1 date");
    expect(screen.getByText("They'll review it before it's added.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send 1 date" })).toBeInTheDocument();
  });

  it("single-date mode shows the single strings", () => {
    const { sendBtn } = setup({ ids: [5], name: "Ada" });
    expect(screen.getByRole("heading").textContent).toBe("Send a copy of Ada");
    expect(sendBtn().textContent).toBe("Send copy");
    expect(screen.getByText("They'll review it before it's added.") !== null).toBe(true);
    expect(
      screen.getByText(
        "They get their own copy. Name and date changes don't sync; notes and gift ideas you mark shared stay visible to both of you.",
      ) !== null,
    ).toBe(true);
  });

  it.each([["not_found"], ["empty"], ["too_many_ids"]] as [Failure["kind"]][])(
    "%s closes through onResult as closed_error",
    async (kind) => {
      postSend.mockResolvedValue(fail(kind));
      const { user, input, cb } = setup();
      await user.type(input, "pat@x.test{Enter}");
      await waitFor(() => expect(cb.onResult).toHaveBeenCalledTimes(1));
      const arg = cb.onResult.mock.calls[0]?.[0];
      expect(arg?.kind).toBe("closed_error");
      expect(arg?.kind === "closed_error" ? arg.failure.kind : "").toBe(kind);
    },
  );

  it.each([["session_expired"], ["unauthenticated"]] as [Failure["kind"]][])(
    "%s from the send calls onSessionFailure",
    async (kind) => {
      postSend.mockResolvedValue(fail(kind));
      const { user, input, cb } = setup();
      await user.type(input, "pat@x.test{Enter}");
      await waitFor(() => expect(cb.onSessionFailure).toHaveBeenCalledTimes(1));
      expect(cb.onResult).not.toHaveBeenCalled();
    },
  );

  it("a session failure from the recipient search calls onSessionFailure", async () => {
    searchRecipients.mockResolvedValue({ kind: "session_expired" } as Failure);
    const { user, input, cb } = setup();
    await user.type(input, "pa");
    await waitFor(() => expect(cb.onSessionFailure).toHaveBeenCalledTimes(1));
  });

  it("a 200 all-skipped result is reported as all_skipped", async () => {
    postSend.mockResolvedValue({ kind: "ok", data: { batchId: null, created: 0, skipped: 3 } });
    const { user, input, cb } = setup();
    await user.type(input, "pat@x.test{Enter}");
    await waitFor(() => expect(cb.onResult).toHaveBeenCalledWith({ kind: "all_skipped", email: "pat@x.test", created: 0, skipped: 3 }));
  });

  describe("results after unmount", () => {
    async function unmountedSend(res: ApiResult<SendResult>, over: Over = {}) {
      const d = deferred<ApiResult<SendResult>>();
      postSend.mockReturnValue(d.promise);
      const ctx = setup(over);
      await ctx.user.type(ctx.input, "pat@x.test{Enter}");
      ctx.unmount();
      await act(async () => {
        d.resolve(res);
      });
      return ctx.cb;
    }

    it("a success goes to onLate with the result text", async () => {
      const cb = await unmountedSend(created(2, 1));
      expect(cb.onLate).toHaveBeenCalledWith(
        "Sent 2 dates to pat@x.test. They'll review them in Dates. 1 date already linked with them was not sent again.",
      );
      expect(cb.onResult).not.toHaveBeenCalled();
      expect(cb.onLateNotFound).not.toHaveBeenCalled();
    });

    it("a single all-skipped result uses the single text", async () => {
      const cb = await unmountedSend({ kind: "ok", data: { batchId: null, created: 0, skipped: 1 } }, { ids: [1], name: "Ada" });
      expect(cb.onLate).toHaveBeenCalledWith("Nothing sent: Ada is already linked with pat@x.test.");
    });

    it("a failure goes to onLate with failureText; only not_found also calls onLateNotFound", async () => {
      const cb = await unmountedSend(fail("not_found"));
      expect(cb.onLate).toHaveBeenCalledTimes(1);
      expect(cb.onLateNotFound).toHaveBeenCalledTimes(1);
      postSend.mockReset();
      const cb2 = await unmountedSend(fail("too_many_pending"));
      expect(cb2.onLate).toHaveBeenCalledWith(
        "You have too many sends waiting. Wait for answers, or cancel some in Sent, waiting.",
      );
      expect(cb2.onLateNotFound).not.toHaveBeenCalled();
    });

    it("a session failure still calls onSessionFailure and not onLate", async () => {
      const cb = await unmountedSend(fail("session_expired"));
      expect(cb.onSessionFailure).toHaveBeenCalledTimes(1);
      expect(cb.onLate).not.toHaveBeenCalled();
    });
  });

  it("Escape on the no-match hint leaves the dialog open with the typed address; a second Escape closes it", async () => {
    const { user, input, cb } = setup();
    await user.type(input, "zz");
    const hints = () => screen.queryAllByText(/^No matching members/).filter((el) => el.classList.contains("hint")).length;
    await waitFor(() => expect(hints()).toBe(1));
    await user.keyboard("{Escape}");
    expect(hints()).toBe(0);
    expect(cb.onClose).not.toHaveBeenCalled();
    expect(input.value).toBe("zz");
    await user.keyboard("{Escape}");
    expect(cb.onClose).toHaveBeenCalledTimes(1);
  });

  it("Cancel closes when idle", () => {
    const { cb } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cb.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("sendResultText", () => {
  it("covers the one-date and all-skipped bulk strings", () => {
    expect(sendResultText({ kind: "sent", email: "a@b.c", created: 1, skipped: 0 })).toBe(
      "Sent 1 date to a@b.c. They'll review it in Dates.",
    );
    expect(sendResultText({ kind: "all_skipped", email: "a@b.c", created: 0, skipped: 2 })).toBe(
      "Nothing sent: every date was already linked with a@b.c.",
    );
    expect(sendResultText({ kind: "sent", email: "a@b.c", created: 1, skipped: 0 }, "Ada")).toBe(
      "Sent a copy of Ada to a@b.c. They'll review it in Dates.",
    );
  });
});
