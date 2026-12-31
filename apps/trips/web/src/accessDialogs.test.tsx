// Dialog-level access tests: an access_changed outcome from onSubmit keeps the dialog open with its input, clears busy,
// shows its message in the alert slot and never reaches takeFailure; open/close are reported to the provider.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomType, Item, Trip } from "./api";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import { ItemDialog } from "./ItemDialog";
import type { ItemOutcome } from "./ItemDialog";
import { MSG_ROLE_UNCHANGED, MSG_VIEW_ONLY_REASON } from "./messages";
import { MessageProvider } from "./messageStore";
import { AccessContext } from "./tripAccess";
import type { AccessChanged, TripAccess } from "./tripAccess";
import { TripDialog } from "./TripDialog";
import type { SubmitResult } from "./TripDialog";
import { customTypeFx, dlgBtn, fillItem, fillTrip, planItem, trip } from "./tripsTestKit";
import { TypesDialog } from "./TypesDialog";
import type { TypeOutcome } from "./TypesDialog";

afterEach(() => {
  vi.unstubAllGlobals();
});

const api: Api = { run: (call) => call(), pageDown: false, signInExpired: false, setNotice: () => undefined, email: null };
const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const CHANGED: AccessChanged = { kind: "access_changed", state: "view_only", message: MSG_VIEW_ONLY_REASON };
const UNCHANGED: AccessChanged = { kind: "access_changed", state: "ok", message: MSG_ROLE_UNCHANGED };

function stubAccess(calls: string[], roles: Record<number, "owner" | "editor" | "viewer"> = {}): TripAccess {
  return {
    seed: () => undefined,
    seedList: () => undefined,
    markLost: () => undefined,
    dialogOpened: (id) => void calls.push(`open ${id}`),
    dialogClosed: (id) => void calls.push(`close ${id}`),
    isLost: () => false,
    roleFor: (id, fallback) => roles[id] ?? fallback,
    access: (_id, _a, fallback) => ({ state: "ok", role: fallback ?? "viewer" }),
    handle: () => Promise.resolve({ kind: "unhandled" }),
  };
}

function Shell({ children, access }: { children: React.ReactNode; access?: TripAccess }) {
  const inner = (
    <ApiContext.Provider value={api}>
      <MessageProvider setNotice={() => undefined} routeKey="r">
        {children}
      </MessageProvider>
    </ApiContext.Provider>
  );
  return access === undefined ? inner : <AccessContext.Provider value={access}>{inner}</AccessContext.Provider>;
}

const LISBON: Trip = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3, role: "owner" });
const NEWER: Trip = { ...LISBON, name: "Lisbon (newer)", version: 4 };
const WALK: Item = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const PHOTO: CustomType = customTypeFx({ id: 4, name: "Photo walk", version: 1 });

describe("TripDialog", () => {
  it("access_changed keeps the dialog, the input and an enabled Save, and shows the message; the role-unchanged text too", async () => {
    const user = userEvent.setup();
    const outcomes: SubmitResult[] = [CHANGED, UNCHANGED];
    const onSubmit = vi.fn().mockImplementation(() => Promise.resolve(outcomes.shift()));
    render(
      <Shell>
        <TripDialog trip={LISBON} onSubmit={onSubmit} onClose={() => undefined} />
      </Shell>,
    );
    fillTrip({ name: "Lisbon 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon 2");
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe(null);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_ROLE_UNCHANGED));
    expect(onSubmit.mock.calls.length).toBe(2);
  });

  it("access_changed from Keep mine leaves the conflict view and the input intact", async () => {
    const user = userEvent.setup();
    const outcomes: SubmitResult[] = [{ kind: "version_conflict", current: NEWER }, CHANGED];
    render(
      <Shell>
        <TripDialog trip={LISBON} onSubmit={() => Promise.resolve(outcomes.shift() ?? null)} onClose={() => undefined} />
      </Shell>,
    );
    fillTrip({ name: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(screen.queryByRole("button", { name: "Keep mine" }) !== null).toBe(true);
    expect(screen.queryByRole("button", { name: "Use theirs" }) !== null).toBe(true);
  });

  it("reports open on mount and close on unmount for its trip; a create dialog reports nothing", () => {
    const calls: string[] = [];
    const edit = render(
      <Shell access={stubAccess(calls)}>
        <TripDialog trip={LISBON} onSubmit={() => Promise.resolve(null)} onClose={() => undefined} />
      </Shell>,
    );
    expect(calls.join("|")).toBe("open 1");
    edit.unmount();
    expect(calls.join("|")).toBe("open 1|close 1");
    const created: string[] = [];
    render(
      <Shell access={stubAccess(created)}>
        <TripDialog onSubmit={() => Promise.resolve(null)} onClose={() => undefined} />
      </Shell>,
    ).unmount();
    expect(created.length).toBe(0);
  });

  it("the delete button follows the provider's role, not the held trip's", () => {
    const owner = render(
      <Shell access={stubAccess([], { 1: "owner" })}>
        <TripDialog trip={{ ...LISBON, role: "editor" }} onSubmit={() => Promise.resolve(null)} onClose={() => undefined} />
      </Shell>,
    );
    expect(screen.queryByRole("button", { name: "Delete trip…" }) !== null).toBe(true);
    owner.unmount();
    render(
      <Shell access={stubAccess([], { 1: "editor" })}>
        <TripDialog trip={{ ...LISBON, role: "owner" }} onSubmit={() => Promise.resolve(null)} onClose={() => undefined} />
      </Shell>,
    );
    expect(screen.queryByRole("button", { name: "Delete trip…" })).toBe(null);
  });
});

describe("ItemDialog", () => {
  const mount = (onSubmit: () => Promise<ItemOutcome>, access?: TripAccess) =>
    render(
      <Shell access={access}>
        <ItemDialog trip={LISBON} types={[]} item={WALK} onSubmit={onSubmit} onClose={() => undefined} />
      </Shell>,
    );

  it("access_changed keeps the dialog, the input and an enabled Save, and shows the message", async () => {
    const user = userEvent.setup();
    const outcomes: ItemOutcome[] = [CHANGED, UNCHANGED];
    mount(() => Promise.resolve(outcomes.shift() as ItemOutcome));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe(null);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_ROLE_UNCHANGED));
  });

  it("access_changed from Keep mine leaves the conflict view intact", async () => {
    const user = userEvent.setup();
    const outcomes: ItemOutcome[] = [{ kind: "version_conflict", current: { ...WALK, title: "Theirs", version: 5 } }, CHANGED];
    mount(() => Promise.resolve(outcomes.shift() as ItemOutcome));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(screen.queryByRole("button", { name: "Keep mine" }) !== null).toBe(true);
  });

  it("reports open and close for its trip", () => {
    const calls: string[] = [];
    mount(() => Promise.resolve({ kind: "gone" }), stubAccess(calls)).unmount();
    expect(calls.join("|")).toBe("open 1|close 1");
  });
});

describe("TypesDialog", () => {
  const mount = (onSubmit: () => Promise<TypeOutcome>, access?: TripAccess) =>
    render(
      <Shell access={access}>
        <TypesDialog tripId={1} types={[PHOTO]} items={[]} ideas={[]} note={null} onSubmit={onSubmit} onChanged={() => undefined} onClose={() => undefined} />
      </Shell>,
    );

  it("access_changed keeps the dialog and the typed name and shows the message", async () => {
    const user = userEvent.setup();
    const outcomes: TypeOutcome[] = [CHANGED, UNCHANGED];
    mount(() => Promise.resolve(outcomes.shift() as TypeOutcome));
    await user.click(dlgBtn("Edit Photo walk"));
    fillTrip({ name: "Camera" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Camera");
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe(null);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_ROLE_UNCHANGED));
  });

  it("access_changed from Keep mine leaves the conflict view intact", async () => {
    const user = userEvent.setup();
    const outcomes: TypeOutcome[] = [{ kind: "version_conflict", current: { ...PHOTO, name: "Theirs", version: 5 } }, CHANGED];
    mount(() => Promise.resolve(outcomes.shift() as TypeOutcome));
    await user.click(dlgBtn("Edit Photo walk"));
    fillTrip({ name: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(screen.queryByRole("button", { name: "Keep mine" }) !== null).toBe(true);
  });

  it("reports open and close for its trip", () => {
    const calls: string[] = [];
    mount(() => Promise.resolve({ kind: "gone" }), stubAccess(calls)).unmount();
    expect(calls.join("|")).toBe("open 1|close 1");
  });
});
