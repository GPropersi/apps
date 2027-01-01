// CSV export by fetch plus blob download: a plain link would show raw JSON on a 429 or an expired sign-in.
import { retryAfterOf } from "./api";

export type ExportOutcome =
  | { kind: "saved"; filename: string }
  | { kind: "rate_limited"; retryAfter: number | null }
  | { kind: "session" }
  | { kind: "failed" };

export const EXPORT_TIMEOUT_MS = 120_000;
const REVOKE_DELAY_MS = 1000;
const FALLBACK_NAME = "done-export.csv";

function contentType(res: Response): string {
  return (res.headers.get("Content-Type") ?? "").toLowerCase();
}

// The name from Content-Disposition, reduced to one safe path-free segment; the fallback when there is none.
export function filenameOf(res: Response): string {
  const header = res.headers.get("Content-Disposition") ?? "";
  const m = /filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(header);
  const raw = (m?.[1] ?? m?.[2] ?? "").replace(/[\\/]/g, "_").replace(/[\u0000-\u001f]/g, "").trim();
  return raw === "" || raw === "." || raw === ".." ? FALLBACK_NAME : raw;
}

async function jsonCode(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && typeof (body as Record<string, unknown>).error === "string") {
      return (body as Record<string, string>).error;
    }
  } catch {
    // not readable: no code
  }
  return null;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Revoked after a delay: some browsers start the download after click() returns.
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }
}

async function run(signal: AbortSignal): Promise<ExportOutcome> {
  const res = await fetch("/api/export.csv", { method: "GET", credentials: "same-origin", redirect: "manual", signal });
  const ct = contentType(res);
  const json = ct.startsWith("application/json");
  if (res.type === "opaqueredirect") {
    return { kind: "session" };
  }
  if (res.status === 200 && ct.startsWith("text/csv")) {
    const blob = await res.blob();
    if (signal.aborted) {
      return { kind: "failed" };
    }
    const filename = filenameOf(res);
    saveBlob(blob, filename);
    return { kind: "saved", filename };
  }
  if (res.status === 429) {
    return { kind: "rate_limited", retryAfter: retryAfterOf(res) };
  }
  if (!json && (res.status === 200 || res.status === 401 || res.status === 403)) {
    return { kind: "session" };
  }
  if (json && res.status === 401 && (await jsonCode(res)) === "unauthenticated") {
    return { kind: "session" };
  }
  return { kind: "failed" };
}

// Never rejects. One GET, no preflight (each GET spends one of the 5 exports). Given up after EXPORT_TIMEOUT_MS, the body
// read included; a body read that rejects is a failure, never a partial save.
export async function downloadExport(): Promise<ExportOutcome> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<ExportOutcome>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve({ kind: "failed" });
    }, EXPORT_TIMEOUT_MS);
  });
  const work = run(ctl.signal).catch((): ExportOutcome => ({ kind: "failed" }));
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}
