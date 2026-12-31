import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

// A harness for the one prop App passes TripsList (the real TripsList only calls it when a dialog opens) and for a
// session failure raised through the API context. The real-dialog tests cover the real wiring.
vi.mock("./TripsList", async () => {
  const { useApi } = await import("./apiContext");
  return {
    TripsList: ({ onDialogOpenChange }: { onDialogOpenChange: (open: boolean) => void }) => {
      const { run } = useApi();
      return (
        <section>
          <h2 data-screen-h tabIndex={-1}>
            Your trips
          </h2>
          <button type="button" onClick={() => onDialogOpenChange(true)}>
            open dialog
          </button>
          <button type="button" onClick={() => onDialogOpenChange(false)}>
            close dialog
          </button>
          <button type="button" onClick={() => void run(() => Promise.resolve({ kind: "session_expired" as const }))}>
            expire
          </button>
        </section>
      );
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("page down while a dialog is open", () => {
  it("leaves focus alone until the dialog closes, then focuses Reload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ email: "alex@example.com", notifs: false, settings: { color_scheme: "confetti", display_name: "" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Signed in as", { exact: false });
    await user.click(screen.getByRole("button", { name: "open dialog" }));
    const expire = screen.getByRole("button", { name: "expire" });
    await user.click(expire);
    const reload = await screen.findByRole("button", { name: "Reload" });
    // The banner is up, but focus stays where the person was.
    expect(document.activeElement === expire).toBe(true);
    expect(document.activeElement === reload).toBe(false);
    // While a dialog is open the banner says to sign in elsewhere and warns that reloading loses the typed input.
    expect(document.body.textContent?.includes("Sign in again in another tab, then try again; reloading loses what you typed.")).toBe(true);
    expect(document.body.textContent?.includes("Reload the page to sign in again.")).toBe(false);
    await user.click(screen.getByRole("button", { name: "close dialog" }));
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(document.body.textContent?.includes("Reload the page to sign in again.")).toBe(true);
  });

  it("without a dialog open the failure moves focus to Reload at once", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ email: "alex@example.com", notifs: false, settings: { color_scheme: "confetti", display_name: "" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Signed in as", { exact: false });
    await user.click(screen.getByRole("button", { name: "expire" }));
    const reload = await screen.findByRole("button", { name: "Reload" });
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
  });
});
