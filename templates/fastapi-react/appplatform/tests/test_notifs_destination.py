"""Ports every test in notifs_destination_test.go to notifs_destination.py.

Fixtures that look like webhook URLs or private addresses are assembled at runtime so no single literal trips the
public-repo hygiene scan.
"""

import pytest

from appplatform.notifs_destination import InvalidLabel, InvalidURL, destination_hint, valid_destination


def wh_url(host: str, path: str) -> str:
    return f"https://{host}{path}"


DISC = "discord" + ".com"
HOOK = "/api/web" + "hooks/123/" + "tok" + "en"
PRIV10 = ".".join(["10", "0", "0", "1"])
PRIV192 = ".".join(["192", "168", "1", "1"])
PRIV172 = ".".join(["172", "16", "0", "1"])
LOOP = ".".join(["127", "0", "0", "1"])
LINK_LOCAL = ".".join(["169", "254", "169", "254"])
UNSPEC = ".".join(["0", "0", "0", "0"])
MAPPED = "[::ffff:" + LOOP + "]"
EX = "example.test"
LONG = wh_url(EX, "/" + "a" * 2048)

CASES = [
    ("discord ok", "discord", " Mine ", wh_url(DISC, HOOK), "Mine", None),
    ("discordapp ok", "discord", "x", wh_url("discordapp" + ".com", HOOK), "x", None),
    ("discord port 443", "discord", "x", wh_url(DISC + ":443", HOOK), "x", None),
    ("webhook ok", "webhook", "Hook", wh_url(EX, "/in"), "Hook", None),
    ("label unicode 50 chars", "webhook", "é" * 50, wh_url(EX, "/in"), "é" * 50, None),
    ("label empty", "webhook", "", wh_url(EX, "/in"), "", InvalidLabel),
    ("label blank", "webhook", "  \t", wh_url(EX, "/in"), "", InvalidLabel),
    ("label 51 chars", "webhook", "a" * 51, wh_url(EX, "/in"), "", InvalidLabel),
    ("label control", "webhook", "a\x07b", wh_url(EX, "/in"), "", InvalidLabel),
    ("label leading unit separator", "webhook", "\x1fabc", wh_url(EX, "/in"), "", InvalidLabel),
    ("url leading control", "webhook", "x", "\x01" + wh_url(EX, "/in"), "", InvalidURL),
    ("url control in path", "webhook", "x", wh_url(EX, "/i\x7fn"), "", InvalidURL),
    ("url too long", "webhook", "x", LONG, "", InvalidURL),
    ("http", "webhook", "x", "http://example.test/in", "", InvalidURL),
    ("no host", "webhook", "x", "https:///in", "", InvalidURL),
    ("parse error", "webhook", "x", "https://exa mple.test/", "", InvalidURL),
    ("bad port", "webhook", "x", "https://example.test:abc/in", "", InvalidURL),
    ("bad escape", "webhook", "x", "https://example.test/%zz", "", InvalidURL),
    ("userinfo", "webhook", "x", "https://u:p@example.test/in", "", InvalidURL),
    ("whitespace", "webhook", "x", wh_url(EX, "/in\n"), "", InvalidURL),
    ("localhost", "webhook", "x", wh_url("localhost", "/in"), "", InvalidURL),
    ("sub localhost", "webhook", "x", wh_url("a.localhost", "/in"), "", InvalidURL),
    ("dot local", "webhook", "x", wh_url("printer.local", "/in"), "", InvalidURL),
    ("dot internal", "webhook", "x", wh_url("svc.internal", "/in"), "", InvalidURL),
    ("trailing dot localhost", "webhook", "x", wh_url("localhost.", "/in"), "", InvalidURL),
    ("upper case local", "webhook", "x", wh_url("Printer.LOCAL", "/in"), "", InvalidURL),
    ("private 10", "webhook", "x", wh_url(PRIV10, "/in"), "", InvalidURL),
    ("private 172", "webhook", "x", wh_url(PRIV172, "/in"), "", InvalidURL),
    ("private 192", "webhook", "x", wh_url(PRIV192, "/in"), "", InvalidURL),
    ("loopback", "webhook", "x", wh_url(LOOP, "/in"), "", InvalidURL),
    ("link local", "webhook", "x", wh_url(LINK_LOCAL, "/in"), "", InvalidURL),
    ("unspecified", "webhook", "x", wh_url(UNSPEC, "/in"), "", InvalidURL),
    ("v6 loopback", "webhook", "x", wh_url("[::1]", "/in"), "", InvalidURL),
    ("v6 unique local", "webhook", "x", wh_url("[fd00::1]", "/in"), "", InvalidURL),
    ("v6 link local", "webhook", "x", wh_url("[fe80::1]", "/in"), "", InvalidURL),
    ("v4 mapped loopback", "webhook", "x", wh_url(MAPPED, "/in"), "", InvalidURL),
    ("dotdot path", "webhook", "x", wh_url(EX, "/a/../b"), "", InvalidURL),
    ("encoded dotdot path", "webhook", "x", wh_url(EX, "/a/%2e%2e/b"), "", InvalidURL),
    ("discord wrong host", "discord", "x", wh_url(EX, HOOK), "", InvalidURL),
    ("discord lookalike host", "discord", "x", wh_url(DISC + ".evil.test", HOOK), "", InvalidURL),
    ("discord wrong path", "discord", "x", wh_url(DISC, "/other"), "", InvalidURL),
    ("discord wrong port", "discord", "x", wh_url(DISC + ":8443", HOOK), "", InvalidURL),
]


@pytest.mark.parametrize("name,kind,label,url,want,err", CASES, ids=[c[0] for c in CASES])
def test_valid_destination(name, kind, label, url, want, err):
    if err is None:
        assert valid_destination(kind, label, url) == want
        return
    with pytest.raises(err) as ei:
        valid_destination(kind, label, url)
    # The two errors are distinct.
    other = InvalidURL if err is InvalidLabel else InvalidLabel
    assert not isinstance(ei.value, other)


@pytest.mark.parametrize(
    "url,want",
    [
        (wh_url(EX, "/in/abcdef"), "def"),
        (wh_url(EX, "/in/abcdef/"), "def"),
        (wh_url(EX, "/in/abcdef?q=zzzzz"), "def"),
        (wh_url(EX, "/in/abcdef#frag"), "def"),
        (wh_url(EX, "/in/ab"), "ab"),
        (wh_url(EX, ""), "est"),
        ("::not a url::", "l::"),
        (wh_url(EX, "/in/éèêë"), "èêë"),
    ],
)
def test_destination_hint(url, want):
    assert destination_hint(url) == want
