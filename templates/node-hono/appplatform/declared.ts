// What app.yaml declares (port of declared.go and declared_app.go).
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const JOB_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;

export interface DeclaredApp {
  name: string;
  notifs: boolean;
  notifsId: string;
}

function parseDoc(raw: string): unknown {
  return parse(raw, { schema: "core", merge: false });
}

/** Strict UTF-8: invalid bytes are a parse failure, never a replacement character. */
function decode(raw: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(raw);
}

function load(appYamlPath: string): unknown {
  return parseDoc(decode(readFileSync(appYamlPath)));
}

function isMapping(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Job names in app.yaml `jobs[]`, in file order. Invalid or repeated names throw. */
export function declaredJobs(appYamlPath: string): string[] {
  const raw = readFileSync(appYamlPath); // a read error propagates unchanged
  let doc: unknown;
  try {
    doc = parseDoc(decode(raw));
  } catch (err) {
    throw new Error("platform: app.yaml is not valid: " + (err instanceof Error ? err.name : "error"));
  }
  if (doc === null || doc === undefined) return [];
  if (!isMapping(doc)) throw new Error("platform: app.yaml is not a mapping");
  const jobs = doc["jobs"];
  if (jobs === null || jobs === undefined) return [];
  if (!Array.isArray(jobs)) throw new Error("platform: app.yaml jobs is not a list");
  const names: string[] = [];
  const seen = new Set<string>();
  jobs.forEach((job: unknown, i: number) => {
    const name = isMapping(job) ? job["name"] : undefined;
    if (typeof name !== "string" || !JOB_NAME_RE.test(name)) {
      throw new Error(`platform: app.yaml jobs[${i}] has an invalid name`);
    }
    if (seen.has(name)) throw new Error(`platform: app.yaml jobs[${i}] repeats the name '${name}'`);
    seen.add(name);
    names.push(name);
  });
  return names;
}

/**
 * Throw naming the differing jobs unless the declared names and the func keys are the same set. A declared job without
 * a func would answer 404 and dead-letter; a func for an undeclared job could never be called; an undefined func
 * counts as missing.
 */
export function verifyJobs(declared: string[], funcs: Map<string, unknown>): void {
  const declaredSet = new Set(declared);
  const noFunc = [...declaredSet].filter((n) => funcs.get(n) === undefined || funcs.get(n) === null).sort();
  const noDecl = [...funcs.keys()].filter((n) => !declaredSet.has(n)).sort();
  if (noFunc.length === 0 && noDecl.length === 0) return;
  const problems: string[] = [];
  if (noFunc.length > 0) problems.push(`declared in app.yaml but no func: ${JSON.stringify(noFunc)}`);
  if (noDecl.length > 0) problems.push(`func but not declared in app.yaml: ${JSON.stringify(noDecl)}`);
  throw new Error("platform: jobs mismatch: " + problems.join("; "));
}

/**
 * Parse app.yaml. A missing `notifs` is false and a missing `notifs_id` is "". Any read or parse failure, or a
 * non-mapping file, yields notifs=false (fail closed); callers log it.
 */
export function declaredApp(appYamlPath: string): DeclaredApp {
  let doc: unknown;
  try {
    doc = load(appYamlPath);
  } catch {
    return { name: "", notifs: false, notifsId: "" };
  }
  if (!isMapping(doc)) return { name: "", notifs: false, notifsId: "" };
  const name = doc["name"];
  const notifsId = doc["notifs_id"];
  return {
    name: typeof name === "string" ? name : "",
    notifs: doc["notifs"] === true,
    notifsId: typeof notifsId === "string" ? notifsId : "",
  };
}
