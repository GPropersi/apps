import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declaredApp, declaredJobs, verifyJobs } from "../declared.js";

let dir = "";

function write(text: string): string {
  const p = join(dir, "app.yaml");
  writeFileSync(p, text, "utf8");
  return p;
}

const noop = async (): Promise<void> => {};

function messageOf(fn: () => void): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("did not throw");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "decltest-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("declared", () => {
  it("declaredJobsReadsNamesInOrder", () => {
    const p = write("name: x\njobs:\n  - name: add-note\n    timeout: 30s\n  - name: nightly\n    schedule: '0 3 * * *'\n");
    expect(declaredJobs(p).join(",")).toBe("add-note,nightly");
  });

  it("declaredJobsNoJobsAndBadInput", () => {
    expect(declaredJobs(write("name: x\n")).length).toBe(0);
    expect(() => declaredJobs(write("jobs: ["))).toThrow("app.yaml is not valid");
    expect(() => declaredJobs(write("jobs:\n  - name: Bad_Name\n"))).toThrow("jobs[0] has an invalid name");
    expect(() => declaredJobs(write("jobs:\n  - timeout: 5s\n"))).toThrow("jobs[0] has an invalid name");
    expect(() => declaredJobs(write("jobs: nope\n"))).toThrow("jobs is not a list");
    expect(() => declaredJobs(write("- a\n- b\n"))).toThrow("app.yaml is not a mapping");
    expect(() => declaredJobs(join(dir, "absent.yaml"))).toThrow("ENOENT");
  });

  it("declaredJobsRejectsDuplicates", () => {
    expect(() => declaredJobs(write("jobs:\n  - name: a\n  - name: a\n"))).toThrow("jobs[1] repeats the name 'a'");
  });

  it("verifyJobsMatchingSetsPass", () => {
    verifyJobs(["b", "a"], new Map([["a", noop], ["b", noop]]));
    verifyJobs([], new Map());
  });

  it("verifyJobsDeclaredWithoutFuncFails", () => {
    const m = messageOf(() => verifyJobs(["a", "b"], new Map([["a", noop]])));
    expect(m.includes('"b"')).toBe(true);
    expect(m.includes('"a"')).toBe(false);
  });

  it("verifyJobsFuncWithoutDeclarationFails", () => {
    const m = messageOf(() => verifyJobs(["a"], new Map([["a", noop], ["z", noop]])));
    expect(m.includes('"z"')).toBe(true);
    expect(m.includes('"a"')).toBe(false);
  });

  it("verifyJobsUndefinedFuncFails", () => {
    const m = messageOf(() => verifyJobs(["a"], new Map<string, unknown>([["a", undefined]])));
    expect(m.includes('"a"')).toBe(true);
  });

  it("verifyJobsReportsBothDirections", () => {
    const m = messageOf(() => verifyJobs(["a"], new Map([["z", noop]])));
    expect(m.includes('"a"')).toBe(true);
    expect(m.includes('"z"')).toBe(true);
  });

  it("declaredAppReadsFields", () => {
    const app = declaredApp(write("name: my-app\nnotifs: true\nnotifs_id: a0b0c0d0e0\n"));
    expect(app.name).toBe("my-app");
    expect(app.notifs).toBe(true);
    expect(app.notifsId).toBe("a0b0c0d0e0");
  });

  it("declaredAppInvalidUtf8FailsClosed", () => {
    const p = join(dir, "bad.yaml");
    writeFileSync(p, Buffer.concat([Buffer.from("notifs: true\nname: "), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]));
    expect(declaredApp(p).notifs).toBe(false);
    expect(() => declaredJobs(p)).toThrow("app.yaml is not valid");
  });

  it("declaredAppDefaultsAndFailClosed", () => {
    const app = declaredApp(write("name: my-app\n"));
    expect(app.notifs).toBe(false);
    expect(app.notifsId).toBe("");
    // A parse error, a missing file and a non-mapping file all give notifs=false.
    expect(declaredApp(write("notifs: [")).notifs).toBe(false);
    expect(declaredApp(join(dir, "absent.yaml")).notifs).toBe(false);
    expect(declaredApp(write("- notifs\n")).notifs).toBe(false);
    // Only a real boolean true opts in.
    expect(declaredApp(write("notifs: 'yes'\n")).notifs).toBe(false);
    expect(declaredApp(write("notifs: yes\n")).notifs).toBe(false);
  });
});
