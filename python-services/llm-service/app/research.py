"""Lead research: turn what we know about a lead into a short brief for the script writer.

Two sources:

1. The lead record itself (name, company, job title, location, notes) - always.
2. The lead's public website - best effort. The homepage title, meta
   description and the first few hundred characters of visible text are
   usually enough to tell the script writer what the business does.

The website URL comes from scraped data, i.e. it is untrusted input that makes
this service issue an HTTP request. ``fetch_website`` therefore only talks to
public IP addresses (re-checked on every redirect), caps size and time, and
never raises: research is an enhancement, a failed fetch just means a
thinner brief.
"""
import ipaddress
import logging
import socket
import urllib.error
import urllib.request
from html.parser import HTMLParser
from typing import Dict, List, Optional
from urllib.parse import urlparse

from app.config import (
    LEAD_RESEARCH_FETCH,
    RESEARCH_MAX_BYTES,
    RESEARCH_MAX_TEXT_CHARS,
    RESEARCH_TIMEOUT_S,
)

logger = logging.getLogger(__name__)

USER_AGENT = "Mozilla/5.0 (compatible; LeadResearchBot/1.0)"
MAX_REDIRECTS = 3


# ── URL safety ────────────────────────────────────────────────────────────────

def _host_is_public(host: str) -> bool:
    """True only if every address ``host`` resolves to is a public unicast IP."""
    try:
        infos = socket.getaddrinfo(host, None)
    except (socket.gaierror, UnicodeError):
        return False
    if not infos:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split("%")[0])
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
                or ip.is_reserved or ip.is_unspecified):
            return False
    return True


def normalise_url(url: Optional[str]) -> Optional[str]:
    """Add a scheme to bare domains; None for anything that is not http(s)."""
    if not url or not isinstance(url, str):
        return None
    url = url.strip()
    if not url:
        return None
    if "://" not in url:
        url = "https://" + url
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None
    return url


def is_safe_url(url: str) -> bool:
    """http(s) URL whose host resolves only to public addresses."""
    parsed = urlparse(url)
    return parsed.scheme in ("http", "https") and bool(parsed.hostname) and _host_is_public(parsed.hostname)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Re-validates every redirect target so a public page cannot bounce us inward."""

    max_redirections = MAX_REDIRECTS

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_safe_url(newurl):
            raise urllib.error.URLError("redirect to a non-public address blocked")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# ── HTML → text ───────────────────────────────────────────────────────────────

class _PageExtractor(HTMLParser):
    """Collects <title>, meta description and visible body text."""

    SKIP = {"script", "style", "noscript", "svg", "head", "nav", "footer", "form"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.description = ""
        self._in_title = False
        self._skip_depth = 0
        self._text: List[str] = []
        self._text_len = 0

    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self._in_title = True
        elif tag == "meta":
            a = {k.lower(): (v or "") for k, v in attrs}
            if a.get("name", "").lower() in ("description", "og:description") or \
                    a.get("property", "").lower() == "og:description":
                self.description = self.description or a.get("content", "").strip()
        if tag in self.SKIP and tag != "head":
            self._skip_depth += 1

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag in self.SKIP and tag != "head" and self._skip_depth:
            self._skip_depth -= 1

    def handle_data(self, data):
        if self._in_title:
            self.title += data
            return
        if self._skip_depth or self._text_len > RESEARCH_MAX_TEXT_CHARS * 3:
            return
        chunk = " ".join(data.split())
        if len(chunk) > 2:
            self._text.append(chunk)
            self._text_len += len(chunk)

    @property
    def text(self) -> str:
        return " ".join(self._text)


def extract_page(html: str) -> Dict[str, str]:
    """Title, meta description and a trimmed slice of visible text."""
    parser = _PageExtractor()
    try:
        parser.feed(html)
    except Exception:  # malformed HTML: keep whatever was parsed
        pass
    return {
        "title": " ".join(parser.title.split())[:150],
        "description": parser.description[:300],
        "text": parser.text[:RESEARCH_MAX_TEXT_CHARS],
    }


def fetch_website(url: Optional[str]) -> Optional[Dict[str, str]]:
    """Best-effort homepage summary for ``url``; None when disabled, unsafe or unreachable."""
    if not LEAD_RESEARCH_FETCH:
        return None
    url = normalise_url(url)
    if not url or not is_safe_url(url):
        return None
    opener = urllib.request.build_opener(_SafeRedirectHandler)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html"})
    try:
        with opener.open(req, timeout=RESEARCH_TIMEOUT_S) as resp:
            if "html" not in (resp.headers.get("Content-Type") or "html").lower():
                return None
            raw = resp.read(RESEARCH_MAX_BYTES)
            charset = resp.headers.get_content_charset() or "utf-8"
        page = extract_page(raw.decode(charset, errors="replace"))
        return page if any(page.values()) else None
    except Exception as e:
        logger.info("Website research skipped for %s: %s", url, e)
        return None


# ── Brief ─────────────────────────────────────────────────────────────────────

def lead_display_name(lead: dict) -> str:
    """'Sara Khan', else the company, else ''."""
    name = " ".join(p for p in [lead.get("first_name"), lead.get("last_name")] if p).strip()
    return name or (lead.get("company") or "").strip()


def build_research(lead: dict, website: Optional[Dict[str, str]]) -> Dict[str, object]:
    """
    Combine the lead record and the website summary into
    ``{"summary": str, "facts": [str], "website_used": bool}``.
    """
    facts: List[str] = []
    name = lead_display_name(lead)
    if lead.get("job_title") and lead.get("company"):
        facts.append(f"{name or 'The lead'} is {lead['job_title']} at {lead['company']}.")
    elif lead.get("company"):
        facts.append(f"Works at {lead['company']}.")
    elif lead.get("job_title"):
        facts.append(f"Job title: {lead['job_title']}.")
    if lead.get("industry"):
        facts.append(f"Industry: {lead['industry']}.")
    if lead.get("location"):
        facts.append(f"Based in {lead['location']}.")
    if lead.get("notes"):
        facts.append(str(lead["notes"])[:300])
    if website:
        if website.get("description"):
            facts.append("Their website says: " + website["description"])
        elif website.get("title"):
            facts.append("Their website is titled: " + website["title"])
        if website.get("text"):
            facts.append("Website excerpt: " + website["text"][:300])

    summary = " ".join(facts[:3]) if facts else "No public information found; keep the opener general."
    return {"summary": summary[:500], "facts": facts, "website_used": bool(website)}
