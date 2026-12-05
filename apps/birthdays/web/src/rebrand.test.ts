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
      icons: { src: string; sizes: string; type: string }[];
    };
    expect(m.name).toBe("dates");
    expect(m.short_name).toBe("dates");
    expect(m.start_url).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.icons.length).toBe(1);
    expect(m.icons[0]?.src).toBe("/favicon.svg");
    expect(m.icons[0]?.sizes).toBe("any");
    expect(m.icons[0]?.type).toBe("image/svg+xml");
  });
});
