// The SPA catch-all (fastapi-react `spa.py`, go-react `spa.go`): serves the Vite build, and is the router's `notFound`
// for every non-`/api` path no route matched, so a real route (`/healthz`, `/_jobs/*`, `/api/*`) always wins.
//
// A real file is served as is: `assets/*` (hashed names) with a year-long immutable cache, everything else no-cache. A
// missing path under `assets/`, or one with a file extension (so `/favicon.ico` too), is a plain-text 404; any other
// missing path is a client-side route and gets `index.html` with 200. Methods other than GET and HEAD are 405 with
// `Allow: GET, HEAD`.
import { readFile } from "node:fs/promises";
import path from "node:path";

export const CACHE_HASHED = "public, max-age=31536000, immutable";
export const CACHE_NONE = "no-cache";
const ASSETS = "assets";
const INDEX = "index.html";
const ALLOWED_METHODS = ["GET", "HEAD"];

// The types a Vite build and `public/` produce, pinned so they do not depend on the host.
const KNOWN_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/** Reads the file's bytes, or null when `file` is not a readable regular file. */
export type ReadStatic = (file: string) => Promise<Uint8Array | null>;

// Errors that mean "no such file" (missing, a directory, a name no file can have, a symlink loop, a NUL in the name).
// Anything else (permissions, I/O) propagates: present but unreadable is a 500, never a client route.
const NOT_A_FILE = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ENAMETOOLONG", "ELOOP", "ERR_INVALID_ARG_VALUE"]);

export const readStaticFile: ReadStatic = async (file) => {
  try {
    return await readFile(file);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && NOT_A_FILE.has(code)) return null;
    throw err;
  }
};

/** The path relative to the build directory, cleaned like Go's `path.Clean("/"+p)`: no `..` can climb out, repeated
 *  slashes collapse, a trailing slash goes, and the root is `index.html`. */
export function cleanName(requestPath: string): string {
  const name = path.posix.normalize("/" + requestPath).replace(/^\/+/, "").replace(/\/+$/, "");
  return name === "" ? INDEX : name;
}

export function contentType(name: string): string {
  const guessed = KNOWN_TYPES[path.posix.extname(name).toLowerCase()];
  if (guessed === undefined) return "application/octet-stream";
  return guessed.startsWith("text/") ? `${guessed}; charset=utf-8` : guessed;
}

function plain(method: string, status: number, text: string, headers: Record<string, string> = {}): Response {
  return new Response(method === "HEAD" ? null : text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
}

/** The URL pathname percent-decoded once, as Go's `r.URL.Path` and Starlette's `scope["path"]` are. An invalid escape
 *  stays as written (no such file exists, so it is not found). */
export function decodeRequestPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** Serve one request from `root`. `requestPath` is the decoded path exactly as given (it may still hold `..`). */
export async function serveSpa(
  root: string,
  method: string,
  requestPath: string,
  read: ReadStatic = readStaticFile,
): Promise<Response> {
  if (!ALLOWED_METHODS.includes(method)) {
    return plain(method, 405, "method not allowed\n", { Allow: ALLOWED_METHODS.join(", ") });
  }
  let name = cleanName(requestPath);
  // Defence in depth: the cleaned name is relative and has no `..`, but never read outside the root whatever it says.
  const inside = (n: string): string | null => {
    const full = path.resolve(root, n);
    return full.startsWith(path.resolve(root) + path.sep) ? full : null;
  };
  const load = async (n: string): Promise<Uint8Array | null> => {
    const full = inside(n);
    return full === null ? null : read(full);
  };
  let data = await load(name);
  if (data === null) {
    const last = name.slice(name.lastIndexOf("/") + 1);
    if (name === ASSETS || name.startsWith(`${ASSETS}/`) || last.includes(".")) return plain(method, 404, "not found\n");
    name = INDEX;
    data = await load(name);
    if (data === null) return plain(method, 404, "not found\n");
  }
  const headers = new Headers({
    "Cache-Control": name.startsWith(`${ASSETS}/`) ? CACHE_HASHED : CACHE_NONE,
    "Content-Type": contentType(name),
    "Content-Length": String(data.byteLength),
  });
  return new Response(method === "GET" ? new Uint8Array(data) : null, { status: 200, headers });
}
