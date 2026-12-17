// vitest globalSetup: compiles the test-only child entries listed in test/children.json so tests can spawn them with
// plain `node` (NodeNext `.js` imports resolve against the emitted tree, as in production). The output goes under
// os.tmpdir(), never into the read-only source mount: a module-type package.json (else Node reads the ESM output as
// CommonJS) and a node_modules symlink to the installed dependencies (else `jose`, `hono` and the rest cannot be
// resolved from under /tmp). An entry whose file does not exist is skipped; an empty list does nothing.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** Source path of each child entry (relative to the project root) -> its emitted JS path. */
    childEntries: Record<string, string>;
  }
}

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const listed: unknown = JSON.parse(await fs.readFile(path.join(root, "test", "children.json"), "utf8"));
  if (!Array.isArray(listed) || !listed.every((e) => typeof e === "string")) {
    throw new Error("test/children.json must be a JSON array of paths");
  }
  const entries: string[] = [];
  for (const e of listed as string[]) {
    if (await exists(path.join(root, e))) entries.push(e);
  }
  if (entries.length === 0) {
    project.provide("childEntries", {});
    return async () => undefined;
  }

  const modules = path.dirname(path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "children-"));
  await fs.writeFile(path.join(dir, "package.json"), '{"type":"module"}\n');
  await fs.symlink(await fs.realpath(modules), path.join(dir, "node_modules"));
  try {
    await run(path.join(modules, ".bin", "tsc"), ["-p", "tsconfig.children.json", "--outDir", dir], {
      cwd: root,
      maxBuffer: 1 << 24,
    });
  } catch (e) {
    await fs.rm(dir, { recursive: true, force: true });
    const out = e as { stdout?: string; stderr?: string };
    throw new Error("compiling the test child entries failed:\n" + (out.stdout ?? "") + (out.stderr ?? ""));
  }
  const emitted: Record<string, string> = {};
  for (const e of entries) {
    emitted[e] = path.join(dir, e.replace(/\.ts$/, ".js"));
  }
  project.provide("childEntries", emitted);
  return async () => {
    await fs.rm(dir, { recursive: true, force: true });
  };
}
