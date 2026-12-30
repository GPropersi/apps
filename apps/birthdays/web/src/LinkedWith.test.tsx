import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Failure, LinkedMember } from "./api";
import type { Track } from "./DetailSections";
import { applyMemberCut, LinkedWith } from "./LinkedWith";

type Handler = (init?: RequestInit) => Response | Promise<Response>;

const JSON_CT = { "Content-Type": "application/json" };
const AL = "al@example.test";
const BO = "bo@example.test";
const PUT = "PUT /api/birthdays/7/linked-with";

function noContent(): Response {
  return new Response(null, { status: 204 });
}
function errJson(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_CT });
}
function deferred<T = Response>() {
  let resolve!: (r: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let calls: string[] = [];
let bodies: string[] = [];
function stub(routes: Record<string, Handler>) {
  calls = [];
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      bodies.push(typeof init?.body === "string" ? init.body : "");
      const h = routes[key];
      return Promise.resolve(h ? h(init) : errJson("not_found", 404));
    }),
  );
}
const putCount = () => calls.filter((c) => c === PUT).length;

function member(email: string, over: Partial<LinkedMember> = {}): LinkedMember {
  return { email, i_cut: false, sharing: true, ...over };
}
function many(n: number): LinkedMember[] {
  return Array.from({ length: n }, (_, i) => member(`p${i}@example.test`));
}

const track: Track = (send) => send();

type Spies = {
  say: ReturnType<typeof vi.fn<(m: string) => void>>;
  refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
  fail: ReturnType<typeof vi.fn<(f: Failure) => string | null>>;
};
let spies: Spies;
let swap: (list: LinkedMember[]) => void;

function Harness({ initial, disabled = false }: { initial: LinkedMember[]; disabled?: boolean }) {
  const [members, setMembers] = useState(initial);
  swap = setMembers;
  return (
    <div>
      <button type="button">elsewhere</button>
      <LinkedWith
        id={7}
        members={members}
        disabled={disabled}
        say={spies.say}
        track={track}
        refresh={spies.refresh}
        fail={spies.fail}
        patchMember={(email, iCut) => setMembers((l) => applyMemberCut(l, email, iCut))}
        confirmKey={null}
        onAskUnlink={() => undefined}
        onCancelUnlink={() => undefined}
        onUnlinked={() => undefined}
        busy={false}
      />
    </div>
  );
}

function sw(email: string): HTMLElement {
  return screen.getByRole("switch", { name: `Sharing with ${email}` });
}

beforeEach(() => {
  spies = {
    say: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
    fail: vi.fn(() => "Try again."),
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LinkedWith rows", () => {
  it("shows the switch from i_cut only and never names who turned it off", () => {
    stub({});
    render(
      <Harness
        initial={[member(AL, { sharing: false }), member(BO, { i_cut: true, sharing: false }), member("cy@example.test")]}
      />,
    );
    expect(sw(AL).getAttribute("aria-checked")).toBe("true");
    expect(sw(BO).getAttribute("aria-checked")).toBe("false");
    expect(sw("cy@example.test").getAttribute("aria-describedby")).toBe(null);
    const theirs = "Sharing off. It resumes when both of you have it on.";
    expect(screen.getByText(theirs).id).toBe("lw-d-0");
    expect(sw(AL).getAttribute("aria-describedby")).toBe("lw-d-0");
    expect(screen.getByText("You turned sharing off.").id).toBe("lw-d-1");
    expect(sw(BO).getAttribute("aria-describedby")).toBe("lw-d-1");
    expect(document.body.textContent?.includes("turned it off") ?? true).toBe(false);
  });

  it("shows the empty line and no switch with no members", () => {
    stub({});
    render(<Harness initial={[]} />);
    expect(screen.getByText("Not linked with anyone.").tagName).toBe("P");
    expect(screen.queryAllByRole("switch").length).toBe(0);
    expect(screen.queryByText(/You see each other/) === null).toBe(true);
  });

  it("shows five rows and folds the rest behind a count", () => {
    stub({});
    render(<Harness initial={many(8)} />);
    expect(screen.getByText("3 more people").tagName).toBe("SUMMARY");
    expect(screen.getAllByRole("list", { hidden: true }).length).toBe(2);
    expect(screen.getAllByRole("switch", { hidden: true }).length).toBe(8);
  });

  it("says one more person for a single folded row", () => {
    stub({});
    render(<Harness initial={many(6)} />);
    expect(screen.getByText("1 more person").tagName).toBe("SUMMARY");
  });

  it("disables every switch with the disabled prop", () => {
    stub({});
    render(<Harness initial={many(2)} disabled />);
    for (const s of screen.getAllByRole("switch")) {
      expect((s as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("uses the index in the full list for meta ids in the folded list", () => {
    stub({});
    const list = many(7);
    list[6] = member("p6@example.test", { i_cut: true, sharing: false });
    render(<Harness initial={list} />);
    expect(screen.getByText("You turned sharing off.", { exact: true }).id).toBe("lw-d-6");
  });
});

describe("LinkedWith toggle", () => {
  it("turns sharing off: optimistic, busy until the refresh settles, then announces and keeps focus", async () => {
    const put = deferred();
    stub({ [PUT]: () => put.promise });
    const gate = deferred<void>();
    spies.refresh.mockImplementation(() => gate.promise);
    const user = userEvent.setup();
    render(<Harness initial={[member(AL), member(BO)]} />);
    await user.click(sw(AL));
    expect(sw(AL).getAttribute("aria-checked")).toBe("false");
    expect(sw(AL).getAttribute("aria-disabled")).toBe("true");
    expect(sw(AL).getAttribute("aria-busy")).toBe("true");
    await user.click(sw(AL));
    expect(putCount()).toBe(1);
    expect(bodies[0]).toBe(JSON.stringify({ email: AL, sharing: false }));
    put.resolve(noContent());
    await waitFor(() => expect(spies.refresh).toHaveBeenCalledTimes(1));
    // The patch holds while the refresh is pending, the switch stays inert and nothing is announced yet.
    expect(sw(AL).getAttribute("aria-checked")).toBe("false");
    expect(sw(AL).getAttribute("aria-disabled")).toBe("true");
    expect(spies.say).not.toHaveBeenCalled();
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    expect(sw(AL).getAttribute("aria-disabled")).toBe(null);
    expect(spies.say).toHaveBeenCalledWith(
      `Sharing with ${AL} is off. You won't see each other's shared notes and gift ideas.`,
    );
    expect(document.activeElement === sw(AL)).toBe(true);
    expect(screen.getByText("You turned sharing off.").tagName).toBe("SPAN");
  });

  it("turns sharing on with the plain announcement and a sharing guess of true", async () => {
    stub({ [PUT]: () => noContent() });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL, { i_cut: true, sharing: false })]} />);
    await user.click(sw(AL));
    await waitFor(() => expect(spies.say).toHaveBeenCalledWith(`Sharing with ${AL} is on.`));
    expect(bodies[0]).toBe(JSON.stringify({ email: AL, sharing: true }));
    expect(sw(AL).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText(/Sharing off/) === null).toBe(true);
    expect(screen.queryByText(/You turned/) === null).toBe(true);
  });

  it("guesses sharing false on a cut", async () => {
    stub({ [PUT]: () => noContent() });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL)]} />);
    await user.click(sw(AL));
    await waitFor(() => expect(spies.say).toHaveBeenCalled());
    expect(applyMemberCut([member(AL)], AL, null).length).toBe(0);
    expect(applyMemberCut([member(AL)], AL, true)[0]?.sharing).toBe(false);
    expect(applyMemberCut([member(AL, { i_cut: true, sharing: false })], AL, false)[0]?.sharing).toBe(true);
  });

  it("lets another person's switch work while one is in flight", async () => {
    const put = deferred();
    stub({ [PUT]: (init) => (String(init?.body).includes(AL) ? put.promise : noContent()) });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL), member(BO)]} />);
    await user.click(sw(AL));
    await user.click(sw(BO));
    await waitFor(() => expect(sw(BO).getAttribute("aria-disabled")).toBe(null));
    expect(putCount()).toBe(2);
    expect(sw(BO).getAttribute("aria-checked")).toBe("false");
    expect(sw(AL).getAttribute("aria-busy")).toBe("true");
    put.resolve(noContent());
    await waitFor(() => expect(sw(AL).getAttribute("aria-disabled")).toBe(null));
  });

  it("keeps both values when two overlapping toggles refresh without applying", async () => {
    stub({ [PUT]: () => noContent() });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL), member(BO)]} />);
    await user.click(sw(AL));
    await user.click(sw(BO));
    await waitFor(() => expect(spies.say).toHaveBeenCalledTimes(2));
    expect(sw(AL).getAttribute("aria-checked")).toBe("false");
    expect(sw(BO).getAttribute("aria-checked")).toBe("false");
  });

  it("keeps the new value when the follow-up refresh settles without applying", async () => {
    stub({ [PUT]: () => noContent() });
    spies.refresh.mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    render(<Harness initial={[member(AL)]} />);
    await user.click(sw(AL));
    await waitFor(() => expect(spies.say).toHaveBeenCalled());
    expect(sw(AL).getAttribute("aria-checked")).toBe("false");
  });

  it("rolls back, shows the failure in the alert and clears it on the next toggle", async () => {
    let fail = true;
    stub({ [PUT]: () => (fail ? errJson("boom", 500) : noContent()) });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL)]} />);
    await user.click(sw(AL));
    await screen.findByText(`Couldn't change sharing with ${AL}. Try again.`);
    expect(screen.getByRole("alert").textContent).toBe(`Couldn't change sharing with ${AL}. Try again.`);
    expect(sw(AL).getAttribute("aria-checked")).toBe("true");
    expect(sw(AL).getAttribute("aria-disabled")).toBe(null);
    expect(spies.refresh).not.toHaveBeenCalled();
    fail = false;
    await user.click(sw(AL));
    await waitFor(() => expect(spies.say).toHaveBeenCalled());
    expect(screen.getByRole("alert").textContent).toBe("");
  });

  it("shows nothing extra when the failure handler already spoke", async () => {
    stub({ [PUT]: () => errJson("session_expired", 401) });
    spies.fail.mockReturnValue(null);
    const user = userEvent.setup();
    render(<Harness initial={[member(AL)]} />);
    await user.click(sw(AL));
    await waitFor(() => expect(spies.fail).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert").textContent).toBe("");
    expect(sw(AL).getAttribute("aria-checked")).toBe("true");
  });

  it("treats a 400 empty as a generic failure", async () => {
    stub({ [PUT]: () => errJson("empty", 400) });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL)]} />);
    await user.click(sw(AL));
    await waitFor(() => expect(spies.fail).toHaveBeenCalledTimes(1));
    expect(spies.fail.mock.calls[0]?.[0].kind).toBe("generic");
    expect(screen.getByRole("alert").textContent?.includes("Nothing to save") ?? true).toBe(false);
  });

  it("removes the row on not_found, refreshes, announces and focuses the heading", async () => {
    stub({ [PUT]: () => errJson("not_found", 404) });
    const user = userEvent.setup();
    render(<Harness initial={[member(AL), member(BO)]} />);
    await user.click(sw(AL));
    await waitFor(() => expect(spies.say).toHaveBeenCalledWith(`${AL} is no longer linked with this date.`));
    expect(spies.fail).not.toHaveBeenCalled();
    expect(spies.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("switch", { name: `Sharing with ${AL}` }) === null).toBe(true);
    expect(document.activeElement?.id).toBe("lw-h");
  });
});

describe("LinkedWith focus when rows move", () => {
  it("refocuses the heading when a focused switch moves into the disclosure", async () => {
    stub({});
    render(<Harness initial={many(5)} />);
    act(() => {
      sw("p4@example.test").focus();
    });
    expect(document.activeElement === sw("p4@example.test")).toBe(true);
    act(() => {
      swap([member("new@example.test"), ...many(5)]);
    });
    expect(document.activeElement?.id).toBe("lw-h");
  });

  it("leaves focus alone when the person moved it elsewhere", async () => {
    stub({});
    render(<Harness initial={many(5)} />);
    act(() => {
      sw("p4@example.test").focus();
    });
    const other = screen.getByRole("button", { name: "elsewhere" });
    act(() => {
      other.focus();
    });
    act(() => {
      swap([member("new@example.test"), ...many(5)]);
    });
    expect(document.activeElement === other).toBe(true);
  });
});
