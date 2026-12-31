import { describe, expect, it } from "vitest";
import { base64UrlToBytes, deviceLabel, endpointFingerprint } from "./webpush-util";

// Fixture literals copied from internal/platform/testdata/webpush-contract.json (the web-test image has no internal/).
const FIXTURE_ENDPOINT = "https://fcm.googleapis.com/fcm/send/fixture-token-0001";
const FIXTURE_FINGERPRINT = "3d2f8d29d0444eebbae1ab6eabf476fa";
const FIXTURE_KEY = "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q";

const UA = {
  edgeWin:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0",
  samsung:
    "Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36",
  opera:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0",
  fxiosIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/121.0 Mobile/15E148 Safari/605.1.15",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
  crios:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1",
  chromeMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  chromeOS:
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  safariMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  edgeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 EdgA/120.0.0.0",
  edgeIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/120.0 Mobile/15E148 Safari/605.1.15",
  nonAscii:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8 é中) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
  safariIpad:
    "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
};

describe("endpointFingerprint", () => {
  it("matches the Go helper's vector", () => {
    expect(endpointFingerprint(FIXTURE_ENDPOINT)).toBe(FIXTURE_FINGERPRINT);
  });
});

describe("deviceLabel", () => {
  const rows: [string, string, number, string][] = [
    ["Edge before Chrome", UA.edgeWin, 0, "Edge on Windows"],
    ["Samsung Internet", UA.samsung, 5, "Samsung Internet on Android"],
    ["Opera", UA.opera, 0, "Opera on Windows"],
    ["Firefox on Linux", UA.firefoxLinux, 0, "Firefox on Linux"],
    ["FxiOS", UA.fxiosIphone, 5, "Firefox on iPhone"],
    ["Chrome on Android", UA.chromeAndroid, 5, "Chrome on Android"],
    ["CriOS", UA.crios, 5, "Chrome on iPhone"],
    ["Chrome on macOS", UA.chromeMac, 0, "Chrome on macOS"],
    ["Chrome on ChromeOS", UA.chromeOS, 0, "Chrome on ChromeOS"],
    ["Safari on macOS", UA.safariMac, 0, "Safari on macOS"],
    ["Safari on iPad", UA.safariIpad, 5, "Safari on iPad"],
    ["iPadOS as Macintosh", UA.safariMac, 5, "Safari on iPad"],
    ["empty UA", "", 0, "Browser on device"],
    ["Edge on Android", UA.edgeAndroid, 5, "Edge on Android"],
    ["Edge on iOS", UA.edgeIos, 5, "Edge on iPhone"],
    ["unknown non-empty UA", "curl/8.0", 0, "Browser on device"],
    ["non-ASCII UA", UA.nonAscii, 5, "Chrome on Android"],
  ];

  it.each(rows)("%s", (_name, ua, touch, want) => {
    expect(deviceLabel(ua, touch)).toBe(want);
  });

  it("always yields 1-32 printable ASCII characters", () => {
    for (const [, ua, touch] of rows) {
      const label = deviceLabel(ua, touch);
      expect(label.length).toBeGreaterThanOrEqual(1);
      expect(label.length).toBeLessThanOrEqual(32);
      expect(label).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});

describe("base64UrlToBytes", () => {
  it("decodes the fixture public key to a 65-byte uncompressed point", () => {
    const b = base64UrlToBytes(FIXTURE_KEY);
    expect(b.length).toBe(65);
    expect(b[0]).toBe(0x04);
  });

  it("accepts padded input and throws on invalid input", () => {
    expect(Array.from(base64UrlToBytes("AQI="))).toEqual([1, 2]);
    expect(Array.from(base64UrlToBytes("AQI"))).toEqual([1, 2]);
    expect(() => base64UrlToBytes("%%")).toThrow();
    expect(() => base64UrlToBytes("A")).toThrow();
    expect(() => base64UrlToBytes("AQ=")).toThrow();
  });
});
