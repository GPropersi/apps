// Assert on strings, booleans and lengths, never on DOM nodes: a failing comparison prints the whole node graph.
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Item } from "./api";
import { focusName } from "./doneTestKit";
import { ItemForm } from "./ItemForm";
import { MSG_DAYS, MSG_EMOJI, MSG_EMOJI_LONG, MSG_EMOJI_MANY, MSG_GENERIC, MSG_GOAL, MSG_NAME, MSG_NAME_LONG, MSG_TOTAL } from "./itemRules";

type Props = ComponentProps<typeof ItemForm>;

const RUN = "\u{1F3C3}";
const ITEM: Item = { id: 7, name: "Gym", emoji: "\u{1F3CB}\u{FE0F}", color: 2, mode: "once", target_kind: "days", target_value: 4, daily_goal: null, sharing_mode: "private", archived: false, has_logs: true };

function baseProps(): Props {
  return {
    initial: null,
    resetKey: 1,
    scheme: "confetti",
    modeLocked: false,
    lockedMode: null,
    lockReason: "",
    serverError: null,
    saving: false,
    status: "",
    statusError: false,
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onDraftChange: vi.fn(),
    onWeeklyTotalReset: vi.fn(),
  };
}

function setup(over: Partial<Props> = {}) {
  const props = { ...baseProps(), ...over };
  const view = render(
    <div>
      <a className="back" href="#/">
        Back
      </a>
      <ItemForm {...props} />
    </div>,
  );
  const again = (next: Partial<Props>) => {
    Object.assign(props, next);
    view.rerender(
      <div>
        <a className="back" href="#/">
          Back
        </a>
        <ItemForm {...props} />
      </div>,
    );
  };
  return { props, again, user: userEvent.setup() };
}

const nameInput = () => screen.getByLabelText("Name") as HTMLInputElement;
const typedInput = () => screen.getByLabelText("Or type your own") as HTMLInputElement;
const save = () => screen.getByRole("button", { name: "Save" });
const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;
const group = (name: string) => screen.getByRole("radiogroup", { name });
const errCount = () => document.querySelectorAll(".fielderr").length;
const put = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const inGroup = (name: string) => group(name).contains(document.activeElement);

// A valid name and a picked emoji, so a test can vary one more thing.
async function fillValid(user: ReturnType<typeof userEvent.setup>) {
  put(nameInput(), "Gym");
  await user.click(radio("Running"));
}

describe("ItemForm fields", () => {
  it("has one Emoji radio group of 30 named options, arrow keys move the selection and the checked one is .on", async () => {
    const { user } = setup();
    expect(group("Emoji").querySelectorAll("input[type=radio]").length).toBe(30);
    await user.click(radio("Weightlifting"));
    expect(radio("Weightlifting").closest("label")?.className).toBe("on");
    await user.keyboard("{ArrowRight}");
    expect(radio("Running").checked).toBe(true);
    expect(radio("Running").closest("label")?.className).toBe("on");
    expect(group("Emoji").querySelectorAll("label.on").length).toBe(1);
  });

  it("keeps TintPicker's colour names and marker, and the names follow the scheme prop", () => {
    const { again } = setup({ initial: ITEM });
    expect(group("Colour").querySelectorAll("input[type=radio]").length).toBe(6);
    expect(radio("Mint").checked).toBe(true);
    expect(radio("Mint").closest("label")?.textContent).toBe("\u2713Mint");
    again({ scheme: "candle" });
    expect(screen.queryByRole("radio", { name: "Mint" }) === null).toBe(true);
    expect(radio("Mist") === null).toBe(false);
  });

  it("does not truncate a long name and sets no maxLength", () => {
    setup();
    put(nameInput(), "x".repeat(300));
    expect(nameInput().value.length).toBe(300);
    expect(nameInput().hasAttribute("maxlength")).toBe(false);
  });

  it("keeps one emoji source: typing unchecks the grid, picking clears the field", async () => {
    const { user } = setup();
    await user.click(radio("Running"));
    expect(radio("Running").checked).toBe(true);
    put(typedInput(), "x");
    expect(radio("Running").checked).toBe(false);
    expect(group("Emoji").querySelectorAll("label.on").length).toBe(0);
    await user.click(radio("Walking"));
    expect(typedInput().value).toBe("");
    expect(radio("Walking").checked).toBe(true);
  });

  it("typing a curated emoji still leaves only the typed field active", () => {
    setup();
    put(typedInput(), RUN);
    expect(typedInput().value).toBe(RUN);
    expect(radio("Running").checked).toBe(false);
  });

  it("puts an emoji that is not curated into the typed field when editing", () => {
    setup({ initial: { ...ITEM, emoji: "\u{1F600}" } });
    expect(typedInput().value).toBe("\u{1F600}");
    expect(group("Emoji").querySelectorAll("label.on").length).toBe(0);
  });

  it("checks the curated emoji of the edited item and leaves the typed field empty", () => {
    setup({ initial: ITEM });
    expect(radio("Weightlifting").checked).toBe(true);
    expect(typedInput().value).toBe("");
  });

  it("offers Weekly total only for a counting item, and switching to once resets it to No target", async () => {
    const { user } = setup();
    expect(screen.queryByRole("radio", { name: "Weekly total" }) === null).toBe(true);
    expect(screen.queryByRole("radio", { name: "Days reaching a daily goal" }) === null).toBe(true);
    await user.click(radio("Counts per day"));
    await user.click(radio("Weekly total"));
    expect(screen.getByRole("spinbutton", { name: "Weekly total" }) === null).toBe(false);
    await user.click(radio("Once a day"));
    expect(screen.queryByRole("radio", { name: "Weekly total" }) === null).toBe(true);
    expect(radio("No target").checked).toBe(true);
    expect(screen.queryByRole("spinbutton") === null).toBe(true);
  });

  it("shows the number field and its range hint only for the chosen kind", async () => {
    const { user } = setup();
    expect(screen.queryByRole("spinbutton") === null).toBe(true);
    await user.click(radio("Days a week"));
    const n = screen.getByRole("spinbutton", { name: "Days a week" });
    expect(n.getAttribute("type")).toBe("number");
    expect(n.getAttribute("inputmode")).toBe("numeric");
    expect(n).toHaveAccessibleDescription("1 to 7.");
    expect(screen.queryByRole("spinbutton", { name: "Daily goal" }) === null).toBe(true);
    await user.click(radio("Counts per day"));
    await user.click(radio("Days reaching a daily goal"));
    expect(screen.getByRole("spinbutton", { name: "Daily goal" }) === null).toBe(false);
    expect(screen.getByRole("spinbutton", { name: "Daily goal" })).toHaveAccessibleDescription("1 to 999.");
  });

  it("calls onCancel from Cancel and does not follow the link", async () => {
    const { props, user } = setup();
    await user.click(screen.getByRole("link", { name: "Cancel" }));
    expect((props.onCancel as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("renders the status beside Save, with .err when it is an error", () => {
    const { again } = setup({ status: "Saved." });
    expect(screen.getByRole("status").textContent).toBe("Saved.");
    expect(screen.getByRole("status").className).toBe("status");
    again({ status: "Not saved.", statusError: true });
    expect(screen.getByRole("status").className).toBe("status err");
  });

  it("marks Save aria-disabled while saving and does not submit", async () => {
    const { props, user } = setup({ saving: true });
    await fillValid(user);
    await user.click(save());
    expect(save().getAttribute("aria-disabled")).toBe("true");
    expect((props.onSubmit as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe("ItemForm validation on Save", () => {
  it("refuses a whitespace-only name beside the field and focuses it", async () => {
    const { props, user } = setup();
    await fillValid(user);
    put(nameInput(), "   ");
    await user.click(save());
    expect(screen.getByText(MSG_NAME) === null).toBe(false);
    expect(nameInput().getAttribute("aria-invalid")).toBe("true");
    expect(nameInput().getAttribute("aria-describedby")).toBe("item-name-h item-name-e");
    expect(focusName()).toBe("item-name");
    expect((props.onSubmit as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it("refuses a 61-code-point name and accepts 60", async () => {
    const { props, user } = setup();
    await fillValid(user);
    put(nameInput(), "a".repeat(61));
    await user.click(save());
    expect(screen.getByText(MSG_NAME_LONG) === null).toBe(false);
    expect(focusName()).toBe("item-name");
    put(nameInput(), "a".repeat(60));
    expect(screen.queryByText(MSG_NAME_LONG) === null).toBe(true);
    await user.click(save());
    const submit = props.onSubmit as ReturnType<typeof vi.fn>;
    expect(submit.mock.calls.length).toBe(1);
    expect((submit.mock.calls[0]?.[0] as { name: string }).name.length).toBe(60);
  });

  it("refuses a two-emoji fallback beside the typed field and a too-long emoji with its message", async () => {
    const { user } = setup();
    put(nameInput(), "Gym");
    put(typedInput(), "\u{1F600}\u{1F600}");
    await user.click(save());
    expect(document.getElementById("item-emoji-e")?.textContent).toBe(MSG_EMOJI_MANY);
    expect(typedInput().getAttribute("aria-invalid")).toBe("true");
    expect(typedInput().getAttribute("aria-describedby")).toBe("item-emoji-h item-emoji-e");
    expect(focusName()).toBe("item-emoji-own");
    put(typedInput(), `a${"\u0301".repeat(20)}`);
    expect(errCount()).toBe(0);
    await user.click(save());
    expect(document.getElementById("item-emoji-e")?.textContent).toBe(MSG_EMOJI_LONG);
  });

  it("marks the Emoji radiogroup and focuses its first radio when no emoji is picked", async () => {
    const { user } = setup();
    put(nameInput(), "Gym");
    await user.click(save());
    expect(group("Emoji").getAttribute("aria-invalid")).toBe("true");
    expect(group("Emoji").getAttribute("aria-describedby")).toBe("item-emoji-e");
    expect(screen.getByText(MSG_EMOJI) === null).toBe(false);
    expect(focusName()).toBe("Weightlifting");
    expect(radio("Weightlifting").getAttribute("aria-invalid")).toBe(null);
  });

  it("shows each tuple failure beside its number field", async () => {
    const { user } = setup();
    await fillValid(user);
    await user.click(radio("Counts per day"));
    await user.click(radio("Weekly total"));
    await user.click(save());
    expect(screen.getByText(MSG_TOTAL) === null).toBe(false);
    expect(screen.getByRole("spinbutton", { name: "Weekly total" }).getAttribute("aria-describedby")).toBe("item-target-h item-target-e");
    expect(focusName()).toBe("item-target");
    await user.click(radio("Days reaching a daily goal"));
    put(screen.getByRole("spinbutton", { name: "Days a week" }), "8");
    await user.click(save());
    expect(screen.getByText(MSG_DAYS) === null).toBe(false);
    put(screen.getByRole("spinbutton", { name: "Days a week" }), "3");
    put(screen.getByRole("spinbutton", { name: "Daily goal" }), "0");
    await user.click(save());
    expect(screen.getByText(MSG_GOAL) === null).toBe(false);
    expect(screen.getByRole("spinbutton", { name: "Daily goal" }).getAttribute("aria-invalid")).toBe("true");
    expect(focusName()).toBe("item-goal");
  });

  it("submits the parsed input for a valid draft", async () => {
    const { props, user } = setup();
    await fillValid(user);
    await user.click(radio("Days a week"));
    put(screen.getByRole("spinbutton", { name: "Days a week" }), "4");
    await user.click(save());
    const submit = props.onSubmit as ReturnType<typeof vi.fn>;
    expect(JSON.stringify(submit.mock.calls[0]?.[0])).toBe(JSON.stringify({ name: "Gym", emoji: RUN, color: 0, mode: "once", target_kind: "days", target_value: 4, daily_goal: null }));
  });
});

describe("ItemForm server errors", () => {
  it.each([
    ["name", "item-name", "item-name-h item-name-e", MSG_NAME],
  ])("places a %s error inline with aria-invalid, aria-describedby and focus", (field, focus, describedBy, text) => {
    const { again } = setup();
    again({ serverError: { field, message: "server says no" } });
    expect(nameInput().getAttribute("aria-invalid")).toBe("true");
    expect(nameInput().getAttribute("aria-describedby")).toBe(describedBy);
    expect(screen.getByText(text) === null).toBe(false);
    expect(focusName()).toBe(focus);
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  it("places an emoji error on the grid when the typed field is empty", () => {
    const { again } = setup();
    again({ serverError: { field: "emoji", message: "x" } });
    expect(group("Emoji").getAttribute("aria-invalid")).toBe("true");
    expect(focusName()).toBe("Weightlifting");
  });

  it("places an emoji error on the typed field when it has text", () => {
    const { again } = setup();
    put(typedInput(), "\u{1F600}");
    again({ serverError: { field: "emoji", message: "x" } });
    expect(typedInput().getAttribute("aria-invalid")).toBe("true");
    expect(typedInput().getAttribute("aria-describedby")).toBe("item-emoji-h item-emoji-e");
  });

  it("puts target_value and daily_goal on the visible number fields with their range messages", async () => {
    const { again, user } = setup();
    await user.click(radio("Counts per day"));
    await user.click(radio("Days reaching a daily goal"));
    again({ serverError: { field: "target_value", message: "x" } });
    expect(screen.getByText(MSG_DAYS) === null).toBe(false);
    expect(focusName()).toBe("item-target");
    again({ serverError: { field: "daily_goal", message: "y" } });
    expect(screen.getByText(MSG_GOAL) === null).toBe(false);
    expect(focusName()).toBe("item-goal");
  });

  it.each([
    ["color", "Colour"],
    ["mode", "How it counts"],
    ["target_kind", "Weekly target"],
  ])("shows the generic sentence on the %s radio group and focuses it", (field, groupName) => {
    const { again } = setup({ initial: ITEM });
    again({ serverError: { field, message: "x" } });
    expect(group(groupName).getAttribute("aria-invalid")).toBe("true");
    expect(group(groupName).getAttribute("aria-describedby") ?? "").toMatch(/^item-(color|mode|kind)-e$/);
    expect(screen.getByText(MSG_GENERIC) === null).toBe(false);
    expect(inGroup(groupName)).toBe(true);
    expect((document.activeElement as HTMLInputElement).checked).toBe(true);
    expect(group(groupName).querySelector("input")?.getAttribute("aria-invalid") ?? null).toBe(null);
  });

  it.each([
    ["no field", null],
    ["an unmapped field", "sharing_mode"],
    ["a number field that is not shown", "target_value"],
  ])("shows the form alert for %s", (_l, field) => {
    const { again } = setup();
    again({ serverError: { field, message: "Done couldn't save that. Check the fields and try again." } });
    expect(screen.getByRole("alert").textContent).toBe("Done couldn't save that. Check the fields and try again.");
    expect(errCount()).toBe(0);
  });

  it("shows the form alert for a mode error while the mode is locked, and removes it when cleared", () => {
    const { again } = setup({ initial: ITEM, modeLocked: true, lockedMode: "once", lockReason: "Logged." });
    again({ serverError: { field: "mode", message: "Locked." } });
    expect(screen.getByRole("alert").textContent).toBe("Locked.");
    again({ serverError: null });
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  it("keeps a server colour error through a blur and clears it when the colour changes", async () => {
    const { again, user } = setup({ initial: ITEM });
    again({ serverError: { field: "color", message: "x" } });
    await user.tab();
    expect(group("Colour").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(MSG_GENERIC) === null).toBe(false);
    await user.click(radio("Sky"));
    expect(group("Colour").getAttribute("aria-invalid")).toBe(null);
  });

  it("clears a field error when its control changes", () => {
    const { again } = setup();
    again({ serverError: { field: "name", message: "x" } });
    expect(errCount()).toBe(1);
    put(nameInput(), "a");
    expect(errCount()).toBe(0);
    expect(nameInput().getAttribute("aria-invalid")).toBe(null);
  });
});

describe("ItemForm locked mode", () => {
  it("shows the locked group named How it counts, described by the reason, and submits lockedMode", async () => {
    const { props, user } = setup({ initial: { ...ITEM, mode: "counts", target_kind: "none", target_value: null }, modeLocked: true, lockedMode: "once", lockReason: "Can't change after something is logged." });
    const locked = screen.getByRole("group", { name: "How it counts" });
    expect(locked).toHaveAccessibleDescription("Can't change after something is logged.");
    expect(locked.textContent).toContain("Once a day");
    expect(screen.queryByRole("radio", { name: "Counts per day" }) === null).toBe(true);
    await user.click(save());
    const submit = props.onSubmit as ReturnType<typeof vi.fn>;
    expect((submit.mock.calls[0]?.[0] as { mode: string }).mode).toBe("once");
  });

  it("turning it on resets a Weekly total draft to No target, keeps a changed name, and reports the reset once", async () => {
    const { props, again, user } = setup();
    await user.click(radio("Counts per day"));
    await user.click(radio("Weekly total"));
    put(screen.getByRole("spinbutton", { name: "Weekly total" }), "50");
    put(nameInput(), "Changed");
    again({ modeLocked: true, lockedMode: "once", lockReason: "Logged." });
    expect(radio("No target").checked).toBe(true);
    expect(nameInput().value).toBe("Changed");
    expect((props.onWeeklyTotalReset as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    again({ lockReason: "Logged again." });
    expect((props.onWeeklyTotalReset as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("re-applies the lock to a draft rebuilt by a new resetKey while still locked", () => {
    const total: Item = { ...ITEM, mode: "counts", target_kind: "total", target_value: 20 };
    const { props, again } = setup({ initial: { ...ITEM, mode: "counts", target_kind: "none", target_value: null }, modeLocked: true, lockedMode: "once", lockReason: "Logged." });
    expect((props.onWeeklyTotalReset as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    again({ initial: total, resetKey: 2 });
    expect(radio("No target").checked).toBe(true);
    expect((props.onWeeklyTotalReset as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("does not report a reset for any other draft, and runs validation itself", () => {
    const { props, again } = setup({ initial: { ...ITEM, name: "" } });
    again({ modeLocked: true, lockedMode: "once", lockReason: "Logged." });
    expect((props.onWeeklyTotalReset as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect(screen.getByText(MSG_NAME) === null).toBe(false);
    expect((props.onDraftChange as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe("ItemForm draft lifetime", () => {
  it("keeps the draft when a new initial arrives without a new resetKey, and rebuilds on a new key", () => {
    const { again } = setup({ initial: ITEM });
    put(nameInput(), "Mine");
    again({ initial: { ...ITEM, name: "Server name" } });
    expect(nameInput().value).toBe("Mine");
    again({ initial: { ...ITEM, name: "Server name" }, resetKey: 2 });
    expect(nameInput().value).toBe("Server name");
  });

  it("fires onDraftChange for every change the person makes and not for a reset", async () => {
    const { props, again, user } = setup();
    const changed = props.onDraftChange as ReturnType<typeof vi.fn>;
    put(nameInput(), "a");
    await user.click(radio("Running"));
    await user.click(radio("Counts per day"));
    expect(changed.mock.calls.length).toBe(3);
    again({ resetKey: 5 });
    expect(changed.mock.calls.length).toBe(3);
  });
});

describe("ItemForm blur validation", () => {
  it("shows only the blurred field's own error and never moves focus while tabbing through an empty form", async () => {
    const { user } = setup();
    await user.click(nameInput());
    await user.tab();
    expect(screen.getByText(MSG_NAME) === null).toBe(false);
    expect(errCount()).toBe(1);
    expect(focusName()).toBe("Weightlifting");
    await user.tab();
    expect(focusName()).toBe("item-emoji-own");
    expect(errCount()).toBe(1);
    await user.tab();
    expect(inGroup("Colour")).toBe(true);
    expect(screen.getByText(MSG_EMOJI) === null).toBe(false);
    expect(errCount()).toBe(2);
  });

  it("clears a blur error when the control changes", async () => {
    const { user } = setup();
    await user.click(nameInput());
    await user.tab();
    expect(errCount()).toBe(1);
    put(nameInput(), "x");
    expect(errCount()).toBe(0);
  });

  it("validates nothing while an IME composition is active", () => {
    setup();
    fireEvent.compositionStart(nameInput());
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(0);
    fireEvent.compositionEnd(nameInput());
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(1);
  });

  it("does not validate a group until focus leaves all of it", async () => {
    const { user } = setup();
    await user.click(radio("Running"));
    await user.keyboard("{ArrowRight}");
    expect(errCount()).toBe(0);
  });
});

describe("ItemForm press guard", () => {
  it("a userEvent press on Cancel or the outside Back link from an empty Name shows no blur error and reaches its handler", async () => {
    const { props, user } = setup();
    nameInput().focus();
    await user.click(screen.getByRole("link", { name: "Cancel" }));
    expect((props.onCancel as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect(errCount()).toBe(0);
    nameInput().focus();
    const back = vi.fn((e: Event) => e.preventDefault());
    const link = screen.getByRole("link", { name: "Back" });
    link.addEventListener("click", back);
    await user.click(link);
    expect(back.mock.calls.length).toBe(1);
    expect(errCount()).toBe(0);
  });

  it("a press on Save reaches the submit handler and shows the name error once", async () => {
    const { props, user } = setup();
    nameInput().focus();
    await user.click(save());
    expect(screen.getAllByText(MSG_NAME).length).toBe(1);
    expect((props.onSubmit as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it.each(["Cancel", "Back", "Save"])("without userEvent, a pointerdown on %s suppresses the blur error", (which) => {
    setup();
    nameInput().focus();
    const target = which === "Save" ? save() : screen.getByRole("link", { name: which });
    fireEvent.pointerDown(target);
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(0);
  });

  it("clears the guard on click, on pointercancel and on the next focus of a field, not on pointerup", () => {
    setup();
    const cancel = screen.getByRole("link", { name: "Cancel" });
    fireEvent.pointerDown(cancel);
    fireEvent.pointerUp(cancel);
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(0);

    fireEvent.click(cancel);
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(1);
    put(nameInput(), "x");
    put(nameInput(), "");

    fireEvent.pointerDown(cancel);
    fireEvent.pointerCancel(cancel);
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(1);
    put(nameInput(), "x");
    expect(errCount()).toBe(0);

    put(nameInput(), "");
    fireEvent.pointerDown(cancel);
    typedInput().focus();
    fireEvent.blur(nameInput());
    expect(errCount()).toBe(1);
  });
});
