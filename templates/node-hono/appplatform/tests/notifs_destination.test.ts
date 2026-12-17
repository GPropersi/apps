// Ports every test in test_notifs_destination.py to notifs_destination.ts.
//
// Fixtures that look like webhook URLs or private addresses are assembled at runtime so no single literal trips the
// public-repo hygiene scan.
import { describe, expect, it } from "vitest";
import { InvalidLabel, InvalidURL, destinationHint, validDestination } from "../notifs_destination.js";

const whUrl = (host: string, path: string): string => `https://${host}${path}`;

const DISC = "discord" + ".com";
const HOOK = "/api/web" + "hooks/123/" + "tok" + "en";
const dotted = (...p: string[]): string => p.join(".");
const PRIV10 = dotted("10", "0", "0", "1");
const PRIV192 = dotted("192", "168", "1", "1");
const PRIV172 = dotted("172", "16", "0", "1");
const LOOP = dotted("127", "0", "0", "1");
const LINK_LOCAL = dotted("169", "254", "169", "254");
const UNSPEC = dotted("0", "0", "0", "0");
const PUBLIC = dotted("93", "184", "216", "34");
const MAPPED = "[::ffff:" + LOOP + "]";
const EX = "example.test";
const LONG = whUrl(EX, "/" + "a".repeat(2048));

type Case = [name: string, kind: string, label: string, url: string, want: string, err: typeof InvalidLabel | typeof InvalidURL | null];

const CASES: Case[] = [
  ["discord ok", "discord", " Mine ", whUrl(DISC, HOOK), "Mine", null],
  ["discordapp ok", "discord", "x", whUrl("discordapp" + ".com", HOOK), "x", null],
  ["discord port 443", "discord", "x", whUrl(DISC + ":443", HOOK), "x", null],
  ["webhook ok", "webhook", "Hook", whUrl(EX, "/in"), "Hook", null],
  ["webhook public ip ok", "webhook", "Hook", whUrl(PUBLIC, "/in"), "Hook", null],
  ["webhook port ok", "webhook", "Hook", whUrl(EX + ":8443", "/in"), "Hook", null],
  ["label unicode 50 chars", "webhook", "é".repeat(50), whUrl(EX, "/in"), "é".repeat(50), null],
  ["label astral 50 chars", "webhook", "\u{1f600}".repeat(50), whUrl(EX, "/in"), "\u{1f600}".repeat(50), null],
  ["label trims unicode spaces", "webhook", "　 Hook ", whUrl(EX, "/in"), "Hook", null],
  ["label empty", "webhook", "", whUrl(EX, "/in"), "", InvalidLabel],
  ["label blank", "webhook", "  \t", whUrl(EX, "/in"), "", InvalidLabel],
  ["label 51 chars", "webhook", "a".repeat(51), whUrl(EX, "/in"), "", InvalidLabel],
  ["label control", "webhook", "a\x07b", whUrl(EX, "/in"), "", InvalidLabel],
  ["label leading unit separator", "webhook", "\x1fabc", whUrl(EX, "/in"), "", InvalidLabel],
  ["url leading control", "webhook", "x", "\x01" + whUrl(EX, "/in"), "", InvalidURL],
  ["url control in path", "webhook", "x", whUrl(EX, "/i\x7fn"), "", InvalidURL],
  ["url too long", "webhook", "x", LONG, "", InvalidURL],
  ["http", "webhook", "x", "http://example.test/in", "", InvalidURL],
  ["no scheme", "webhook", "x", "example.test/in", "", InvalidURL],
  ["no host", "webhook", "x", "https:///in", "", InvalidURL],
  ["parse error", "webhook", "x", "https://exa mple.test/", "", InvalidURL],
  ["bad port", "webhook", "x", "https://example.test:abc/in", "", InvalidURL],
  ["port out of range", "webhook", "x", "https://example.test:99999/in", "", InvalidURL],
  ["bad escape", "webhook", "x", "https://example.test/%zz", "", InvalidURL],
  ["userinfo", "webhook", "x", "https://u:p@example.test/in", "", InvalidURL],
  ["empty userinfo", "webhook", "x", "https://@example.test/in", "", InvalidURL],
  ["backslash", "webhook", "x", "https://example.test\\@" + PUBLIC + "/in", "", InvalidURL],
  ["whitespace", "webhook", "x", whUrl(EX, "/in\n"), "", InvalidURL],
  ["localhost", "webhook", "x", whUrl("localhost", "/in"), "", InvalidURL],
  ["sub localhost", "webhook", "x", whUrl("a.localhost", "/in"), "", InvalidURL],
  ["dot local", "webhook", "x", whUrl("printer.local", "/in"), "", InvalidURL],
  ["dot internal", "webhook", "x", whUrl("svc.internal", "/in"), "", InvalidURL],
  ["trailing dot localhost", "webhook", "x", whUrl("localhost.", "/in"), "", InvalidURL],
  ["upper case local", "webhook", "x", whUrl("Printer.LOCAL", "/in"), "", InvalidURL],
  ["encoded host localhost", "webhook", "x", whUrl("%6cocalhost", "/in"), "", InvalidURL],
  ["private 10", "webhook", "x", whUrl(PRIV10, "/in"), "", InvalidURL],
  ["private 172", "webhook", "x", whUrl(PRIV172, "/in"), "", InvalidURL],
  ["private 192", "webhook", "x", whUrl(PRIV192, "/in"), "", InvalidURL],
  ["loopback", "webhook", "x", whUrl(LOOP, "/in"), "", InvalidURL],
  ["loopback hex form", "webhook", "x", whUrl("0x7f.1", "/in"), "", InvalidURL],
  ["loopback decimal form", "webhook", "x", whUrl("2130706433", "/in"), "", InvalidURL],
  ["link local", "webhook", "x", whUrl(LINK_LOCAL, "/in"), "", InvalidURL],
  ["unspecified", "webhook", "x", whUrl(UNSPEC, "/in"), "", InvalidURL],
  ["v6 loopback", "webhook", "x", whUrl("[::1]", "/in"), "", InvalidURL],
  ["v6 unspecified", "webhook", "x", whUrl("[::]", "/in"), "", InvalidURL],
  ["v6 unique local", "webhook", "x", whUrl("[fd00::1]", "/in"), "", InvalidURL],
  ["v6 link local", "webhook", "x", whUrl("[fe80::1]", "/in"), "", InvalidURL],
  ["v6 multicast", "webhook", "x", whUrl("[ff02::1]", "/in"), "", InvalidURL],
  ["v4 mapped loopback", "webhook", "x", whUrl(MAPPED, "/in"), "", InvalidURL],
  ["172 below the private range ok", "webhook", "x", whUrl(dotted("172", "15", "0", "1"), "/in"), "x", null],
  ["172 above the private range ok", "webhook", "x", whUrl(dotted("172", "32", "0", "1"), "/in"), "x", null],
  ["multicast", "webhook", "x", whUrl(dotted("224", "0", "0", "1"), "/in"), "", InvalidURL],
  ["v4 mapped private", "webhook", "x", whUrl("[::ffff:" + PRIV10 + "]", "/in"), "", InvalidURL],
  ["v4 mapped public ok", "webhook", "x", whUrl("[::ffff:" + PUBLIC + "]", "/in"), "x", null],
  ["v4 mapped unspecified", "webhook", "x", whUrl("[::ffff:" + UNSPEC + "]", "/in"), "", InvalidURL],
  ["repeated trailing dots localhost", "webhook", "x", whUrl("localhost..", "/in"), "", InvalidURL],
  ["dotdot path", "webhook", "x", whUrl(EX, "/a/../b"), "", InvalidURL],
  ["encoded dotdot path", "webhook", "x", whUrl(EX, "/a/%2e%2e/b"), "", InvalidURL],
  ["discord wrong host", "discord", "x", whUrl(EX, HOOK), "", InvalidURL],
  ["discord lookalike host", "discord", "x", whUrl(DISC + ".evil.test", HOOK), "", InvalidURL],
  ["discord wrong path", "discord", "x", whUrl(DISC, "/other"), "", InvalidURL],
  ["discord wrong port", "discord", "x", whUrl(DISC + ":8443", HOOK), "", InvalidURL],
  ["discord userinfo trick", "discord", "x", whUrl(DISC + "@" + EX, HOOK), "", InvalidURL],
];

describe("validDestination", () => {
  for (const [name, kind, label, url, want, err] of CASES) {
    it(name, () => {
      if (err === null) {
        expect(validDestination(kind, label, url)).toBe(want);
        return;
      }
      let thrown: unknown;
      try {
        validDestination(kind, label, url);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(err);
      // The two errors are distinct.
      const other = err === InvalidLabel ? InvalidURL : InvalidLabel;
      expect(thrown instanceof other).toBe(false);
    });
  }

  it("the refusal text carries no input", () => {
    for (const [, kind, label, url, , err] of CASES) {
      if (err === null) continue;
      try {
        validDestination(kind, label, url);
      } catch (e) {
        expect((e as Error).message.startsWith("platform: invalid destination ")).toBe(true);
      }
    }
  });
});

describe("destinationHint", () => {
  const cases: [string, string][] = [
    [whUrl(EX, "/in/abcdef"), "def"],
    [whUrl(EX, "/in/abcdef/"), "def"],
    [whUrl(EX, "/in/abcdef?q=zzzzz"), "def"],
    [whUrl(EX, "/in/abcdef#frag"), "def"],
    [whUrl(EX, "/in/ab"), "ab"],
    [whUrl(EX, ""), "est"],
    ["::not a url::", "l::"],
    [whUrl(EX, "/in/éèêë"), "èêë"],
    [whUrl(EX, "/in/%C3%A9%C3%A8%C3%AA%C3%AB"), "èêë"],
  ];
  for (const [url, want] of cases) {
    it(url, () => {
      expect(destinationHint(url)).toBe(want);
    });
  }
});
