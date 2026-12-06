import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Birthday, KindsInfo, ListView } from "./api";
import { BirthdaysTab } from "./BirthdaysTab";
import { useCalendar } from "./useCalendar";

const TODAY = "2026-11-16";
const KINDS: KindsInfo = { kinds: [], status: "ok", refetch: () => undefined };

function bd(id: number, name: string, day: number): Birthday {
  return {
    id,
    name,
    month: 11,
    day,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: "alex@example.com",
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
  };
}

const ADA = bd(2, "Ada Lovelace", 17);
const BOB = bd(5, "Bob Stone", 18);
const CAL = bd(7, "Cal Reed", 19);

type Props = { list: Birthday[]; view: ListView; filter: ReadonlySet<number> };

// Drives BirthdaysTab directly so a test can change the list, the resolved view and the filter Set identity by rerender.
function Harness({ list, view, filter }: Props) {
  const cal = useCalendar(TODAY, "year", () => undefined);
  return (
    <>
      <button type="button">outside</button>
      <BirthdaysTab
        list={list}
        loading={false}
        alert={null}
        retry={() => undefined}
        view={view}
        viewDisabled={false}
        onView={() => undefined}
        today={TODAY}
        open={() => undefined}
        settings={null}
        saveStatus=""
        goAdd={() => undefined}
        cal={cal}
        kinds={KINDS}
        filter={filter}
        setFilter={() => undefined}
        pastOpen={false}
        setPastOpen={() => undefined}
        onBulkKind={() => Promise.resolve({ kind: "ok" as const, data: undefined })}
        onNotice={() => undefined}
      />
    </>
  );
}

function setup(props: Props) {
  const user = userEvent.setup();
  const r = render(<Harness {...props} />);
  return { user, rerender: (next: Props) => r.rerender(<Harness {...next} />) };
}

const status = () => screen.getByTestId("select-status");
const box = (name: string) => screen.getByRole("checkbox", { name });
const hasBar = () => screen.queryByRole("region", { name: "Change kind for selected dates" }) !== null;

describe("select mode driven by props", () => {
  it("a list refetch that drops selected ids drops exactly those ids, silently", async () => {
    const { user, rerender } = setup({ list: [ADA, BOB, CAL], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    await user.click(box("Bob Stone"));
    rerender({ list: [ADA, CAL], view: "name", filter: new Set() });
    expect(box("Ada Lovelace")).toBeChecked();
    expect(box("Cal Reed")).not.toBeChecked();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(status().textContent).toBe("");
  });

  it("a filter Set with a new identity but the same contents keeps the selection and announces nothing", async () => {
    const { user, rerender } = setup({ list: [ADA, BOB], view: "name", filter: new Set([1]) });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    rerender({ list: [ADA, BOB], view: "name", filter: new Set([1]) });
    expect(box("Ada Lovelace")).toBeChecked();
    expect(status().textContent).toBe("");
  });

  it("a resolved view change (a settings rollback) clears the selection, announces it, and exits for Calendar", async () => {
    const { user, rerender } = setup({ list: [ADA, BOB], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    rerender({ list: [ADA, BOB], view: "month", filter: new Set() });
    expect(box("Ada Lovelace")).not.toBeChecked();
    expect(status().textContent).toBe("Selection cleared.");
    expect(hasBar()).toBe(true);
    await user.click(box("Ada Lovelace"));
    rerender({ list: [ADA, BOB], view: "calendar", filter: new Set() });
    expect(hasBar()).toBe(false);
    expect(status().textContent).toBe("Selection cleared.");
    expect(screen.getByRole("button", { name: "Select" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("an emptied list ends select mode and moves focus from the toggle to the heading", async () => {
    const { user, rerender } = setup({ list: [ADA], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    screen.getByRole("button", { name: "Done" }).focus();
    rerender({ list: [], view: "name", filter: new Set() });
    expect(hasBar()).toBe(false);
    expect(document.activeElement === screen.getByRole("heading", { level: 2, name: "Dates" })).toBe(true);
  });

  it("an emptied list leaves focus alone when it was outside the select controls", async () => {
    const { user, rerender } = setup({ list: [ADA], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    screen.getByRole("button", { name: "outside" }).focus();
    rerender({ list: [], view: "name", filter: new Set() });
    expect(document.activeElement === screen.getByRole("button", { name: "outside" })).toBe(true);
    expect(hasBar()).toBe(false);
  });

  it("an emptied list moves focus from a button inside the bar to the heading", async () => {
    const { user, rerender } = setup({ list: [ADA], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    screen.getByRole("button", { name: "Select all shown" }).focus();
    rerender({ list: [], view: "name", filter: new Set() });
    expect(hasBar()).toBe(false);
    expect(document.activeElement === screen.getByRole("heading", { level: 2, name: "Dates" })).toBe(true);
  });
});
