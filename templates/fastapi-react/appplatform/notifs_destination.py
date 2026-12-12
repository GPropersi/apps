"""Label and URL rules for a personal notification destination (port of notifs_destination.go).

delivery-api's public-address check is the real SSRF control; the host rules here only refuse the obvious.
"""

import ipaddress
import re
import unicodedata
import urllib.parse

MAX_LABEL_CHARS = 50
MAX_URL_LEN = 2048
HINT_LEN = 3

_PRIVATE_NETS = tuple(
    ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")
)
_LINK_LOCAL_V4 = ipaddress.ip_network("169.254.0.0/16")
_LINK_LOCAL_V6 = ipaddress.ip_network("fe80::/10")
_GO_SPACE = "\t\n\v\f\r \x85\xa0                　"
_BAD_ESCAPE =re.compile(r"%(?![0-9A-Fa-f]{2})")


class InvalidLabel(ValueError):
    """The label is empty, too long or has a control character."""


class InvalidURL(ValueError):
    """Every other destination rule (kind, scheme, host, path, length)."""


def _refused_address(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_loopback or ip.is_multicast or ip.is_unspecified:
        return True
    if any(ip in net for net in _PRIVATE_NETS if net.version == ip.version):
        return True
    return ip in (_LINK_LOCAL_V4 if ip.version == 4 else _LINK_LOCAL_V6)


def valid_destination(kind: str, label: str, raw_url: str) -> str:
    """Check the label and URL of a personal destination and return the trimmed label. The discord kind accepts only
    Discord's own webhook host and path; every kind needs https. Raises InvalidLabel or InvalidURL (distinct)."""
    # Go's TrimSpace leaves \x1c-\x1f (control characters, refused below); Python's strip() would trim them.
    label = label.strip(_GO_SPACE)
    if not 1 <= len(label) <= MAX_LABEL_CHARS or any(unicodedata.category(c) == "Cc" for c in label):
        raise InvalidLabel("platform: invalid destination label")
    if len(raw_url.encode("utf-8", errors="surrogatepass")) > MAX_URL_LEN:
        raise InvalidURL("platform: invalid destination url")
    # Go's url.Parse refuses every control character; urlsplit would silently strip or pass them.
    if any(ord(c) < 0x20 or ord(c) == 0x7F or c == " " for c in raw_url) or _BAD_ESCAPE.search(raw_url):
        raise InvalidURL("platform: invalid destination url")
    try:
        u = urllib.parse.urlsplit(raw_url)
        host = u.hostname
        port = u.port
    except ValueError:
        raise InvalidURL("platform: invalid destination url") from None
    if u.scheme != "https" or not host or "@" in u.netloc:
        raise InvalidURL("platform: invalid destination url")
    host = host.removesuffix(".")
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise InvalidURL("platform: invalid destination url")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and _refused_address(ip):
        raise InvalidURL("platform: invalid destination url")
    path = urllib.parse.unquote(u.path)
    if ".." in path.split("/"):
        raise InvalidURL("platform: invalid destination url")
    if kind == "discord" and (
        host not in ("discord.com", "discordapp.com")
        or not path.startswith("/api/webhooks/")
        or port not in (None, 443)
    ):
        raise InvalidURL("platform: invalid destination url")
    return label


def _last_n(s: str, n: int) -> str:
    return s[-n:] if len(s) > n else s


def destination_hint(raw_url: str) -> str:
    """The 3-char display hint: the end of the URL path's last segment (query and fragment never count), or of the whole
    URL when the path has no segment."""
    try:
        seg = urllib.parse.unquote(urllib.parse.urlsplit(raw_url).path).rstrip("/")
    except ValueError:
        return _last_n(raw_url, HINT_LEN)
    seg = seg.rsplit("/", 1)[-1]
    if seg:
        return _last_n(seg, HINT_LEN)
    return _last_n(raw_url, HINT_LEN)
