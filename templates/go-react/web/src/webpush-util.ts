// Small pure helpers for browser web push. App-agnostic: imports only ./sha256 and names no app.

import { sha256Hex } from "./sha256";

// The server's identity for a browser's push endpoint: the first 16 bytes of SHA-256(endpoint) as 32 lowercase hex
// characters (the same value the Go side stores as the `fingerprint` of a webpush row).
export function endpointFingerprint(endpoint: string): string {
  return sha256Hex(endpoint).slice(0, 32);
}

function browserName(ua: string): string {
  if (ua.includes("Edg/") || ua.includes("EdgA/") || ua.includes("EdgiOS/")) {
    return "Edge";
  }
  if (ua.includes("SamsungBrowser")) {
    return "Samsung Internet";
  }
  if (ua.includes("OPR/")) {
    return "Opera";
  }
  if (ua.includes("Firefox/") || ua.includes("FxiOS")) {
    return "Firefox";
  }
  if (ua.includes("Chrome/") || ua.includes("CriOS")) {
    return "Chrome";
  }
  if (ua.includes("Safari")) {
    return "Safari";
  }
  return "Browser";
}

function osName(ua: string, maxTouchPoints: number): string {
  if (ua.includes("Android")) {
    return "Android";
  }
  if (ua.includes("iPhone")) {
    return "iPhone";
  }
  if (ua.includes("iPad") || (ua.includes("Macintosh") && maxTouchPoints > 1)) {
    return "iPad";
  }
  if (ua.includes("Windows")) {
    return "Windows";
  }
  if (ua.includes("Macintosh") || ua.includes("Mac OS X")) {
    return "macOS";
  }
  if (ua.includes("CrOS")) {
    return "ChromeOS";
  }
  if (ua.includes("Linux")) {
    return "Linux";
  }
  return "device";
}

// A readable device name from a fixed ASCII table, "<Browser> on <OS>": always 1-32 printable ASCII characters, so the
// server's label rule accepts it as is.
export function deviceLabel(ua: string, maxTouchPoints: number): string {
  return `${browserName(ua)} on ${osName(ua, maxTouchPoints)}`;
}

// Decodes unpadded or padded base64url (the push key format); throws on anything else.
export function base64UrlToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) {
    throw new Error("invalid base64url");
  }
  const bare = s.replace(/=+$/, "");
  if (s.length !== bare.length && s.length % 4 !== 0) {
    throw new Error("invalid base64url padding");
  }
  if (bare.length % 4 === 1) {
    throw new Error("invalid base64url length");
  }
  const bin = atob(bare.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}
