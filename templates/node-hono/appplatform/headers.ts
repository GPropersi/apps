// Security headers sent on every response (port of `securityHeaders` in go-react and headers.py).

const CSP = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

export const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  Object.freeze(["Content-Security-Policy", CSP] as const),
  Object.freeze(["X-Content-Type-Options", "nosniff"] as const),
  Object.freeze(["Referrer-Policy", "same-origin"] as const),
]);
