import { describe, expect, it } from "vitest";
import indexHtml from "../index.html?raw";
import manifestRaw from "../public/manifest.webmanifest?raw";
import { APP_NAME } from "./appName";

describe("dates rebrand", () => {
  it("names the app dates", () => {
    expect(APP_NAME).toBe("dates");
    expect(indexHtml.includes("<title>dates</title>")).toBe(true);
  });

  it("links the manifest with credentials so the Access cookie is sent", () => {
    expect(indexHtml.includes('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">')).toBe(
      true,
    );
  });

  it("ships a minimal manifest pointing at the favicon", () => {
    const m = JSON.parse(manifestRaw) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      icons: { src: string; sizes: string; type: string; purpose?: string }[];
    };
    expect(m.name).toBe("dates");
    expect(m.short_name).toBe("dates");
    expect(m.start_url).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.icons[0]?.src).toBe("/favicon.svg");
    expect(m.icons[0]?.sizes).toBe("any");
    expect(m.icons[0]?.type).toBe("image/svg+xml");
    expect(m.icons[0]?.purpose).toBe(undefined);
  });

  it("lists one manifest entry per icon purpose and keeps the badge out", () => {
    const m = JSON.parse(manifestRaw) as {
      icons: { src: string; sizes: string; type: string; purpose?: string }[];
    };
    const withPurpose = m.icons.filter((i) => i.type !== "image/svg+xml");
    expect(withPurpose.every((i) => typeof i.purpose === "string" && !i.purpose.includes(" "))).toBe(true);
    expect(withPurpose.map((i) => i.purpose).sort().join(",")).toBe("any,any,maskable,monochrome");
    expect(new Set(withPurpose.map((i) => i.purpose)).size).toBe(3);
    const mono = m.icons.find((i) => i.purpose === "monochrome");
    expect(mono?.src).toBe("/icon-monochrome-192.png");
    expect(mono?.sizes).toBe("192x192");
    expect(m.icons.some((i) => i.src.includes("badge-96.png"))).toBe(false);
  });

  it("links the apple-touch icon", () => {
    expect(indexHtml.includes('<link rel="apple-touch-icon" href="/apple-touch-icon.png">')).toBe(true);
  });
});
