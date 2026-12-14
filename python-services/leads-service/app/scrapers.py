"""
Public-profile lead scrapers.

Lives in ``app/scrapers.py``; the top-level ``scrapers.py`` is an alias of this
module so ``import scrapers`` (used by test_scrapers.py) keeps working.

Ported from python-services/ml-training/colab_01_data_collection.py, which had a
working implementation that was never wired into this service — `/scrape` was
returning five hard-coded demo records instead.

Only the dependency-light strategies are ported here (requests + BeautifulSoup +
DuckDuckGo). The Selenium/TikTok path from the notebook is deliberately left out:
it needs a headless Chrome in the image, and a browser download inside a request
handler is not something this service should do.

Scope and etiquette
-------------------
* Public, unauthenticated pages only — no login, no private data.
* SCRAPE_MODE defaults to "demo" so development, tests and CI never touch third
  party sites. Set SCRAPE_MODE=live to enable real scraping.
* Requests are serialised with a randomised delay; see REQUEST_DELAY_RANGE.
* Scraping any platform is subject to that platform's terms of service and to
  local data-protection law. Enabling live mode is a deliberate operator choice.
"""

from __future__ import annotations

import json
import logging
import random
import re
import time
from dataclasses import asdict, dataclass
from typing import List, Optional, Tuple

import requests
from bs4 import BeautifulSoup

from app import config

logger = logging.getLogger(__name__)

# Module-level copies of the config values so tests can monkeypatch them here.
SCRAPE_MODE = config.SCRAPE_MODE
SERPER_API_KEY = config.SERPER_API_KEY
REQUEST_TIMEOUT = config.SCRAPE_TIMEOUT
REQUEST_DELAY_RANGE = config.REQUEST_DELAY_RANGE

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}

# Public Nitter mirrors. They come and go constantly, so we probe for a live one
# and give up gracefully when none respond.
NITTER_INSTANCES = [
    "https://nitter.net",
    "https://nitter.privacydev.net",
    "https://nitter.poast.org",
]


@dataclass
class ScrapedLead:
    """Shape the NestJS LeadsService expects back from /scrape."""
    firstName: str = ""
    lastName: str = ""
    email: str = ""
    phone: str = ""
    company: str = ""
    jobTitle: str = ""
    location: str = ""
    website: str = ""
    bio: str = ""
    profileUrl: str = ""
    followers: int = 0
    engagement: float = 50.0
    sourcePlatform: str = ""

    def to_dict(self) -> dict:
        """Serialise to the camelCase dict returned by ``/scrape``."""
        return {k: v for k, v in asdict(self).items()}


# ── shared helpers ───────────────────────────────────────────────────────────

def parse_count(text: str) -> int:
    """'1.2K' -> 1200, '3.5M' -> 3500000, '10,000' -> 10000."""
    if not text:
        return 0
    cleaned = str(text).strip().upper().replace(",", "").replace(" ", "")
    try:
        if cleaned.endswith("K"):
            return int(float(cleaned[:-1]) * 1_000)
        if cleaned.endswith("M"):
            return int(float(cleaned[:-1]) * 1_000_000)
        return int(float(cleaned))
    except (ValueError, TypeError):
        return 0


def split_name(full_name: str) -> Tuple[str, str]:
    """'Maria del Carmen' -> ('Maria', 'del Carmen'); empty/None -> ('', '')."""
    parts = (full_name or "").strip().split(" ", 1)
    if not parts or not parts[0]:
        return "", ""
    return parts[0], (parts[1] if len(parts) > 1 else "")


EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
# Deliberately conservative: 9-15 digits with optional +, spaces, dashes, parens.
PHONE_RE = re.compile(r"\+?\d[\d\s().-]{7,17}\d")
URL_RE = re.compile(r"(?:https?://)?(?:www\.)?([a-z0-9-]+\.[a-z]{2,}(?:/[^\s]*)?)", re.I)


def extract_contacts(text: str) -> dict:
    """Pull an email / phone / website out of a free-text bio."""
    if not text:
        return {}
    out = {}

    email = EMAIL_RE.search(text)
    if email:
        out["email"] = email.group(0)

    phone = PHONE_RE.search(text)
    if phone:
        digits = re.sub(r"\D", "", phone.group(0))
        if 9 <= len(digits) <= 15:
            out["phone"] = phone.group(0).strip()

    # Skip the social domains themselves — a linkedin.com URL is not a lead's site.
    for match in URL_RE.finditer(text):
        domain = match.group(1)
        if any(s in domain.lower() for s in ("linkedin.com", "twitter.com", "x.com",
                                             "instagram.com", "facebook.com", "t.co")):
            continue
        out["website"] = domain
        break

    return out


def estimate_engagement(followers: int) -> float:
    """
    Map a follower count onto the 0-100 engagement feature the scorer expects.
    Smaller accounts genuinely engage at a higher rate, so this is deliberately
    not linear in followers.
    """
    if followers <= 0:
        return 50.0
    if followers < 1_000:
        return 70.0
    if followers < 10_000:
        return 80.0
    if followers < 100_000:
        return 65.0
    return 45.0


def _polite_sleep() -> None:
    """Sleep a random interval from REQUEST_DELAY_RANGE between requests."""
    time.sleep(random.uniform(*REQUEST_DELAY_RANGE))


_SITE_RE = re.compile(r"site:(\S+)")


def _ddg_search(query: str, max_results: int = 20) -> List[dict]:
    """
    Free metasearch via ``ddgs`` (results: {title, href, body}); [] if all fail.

    Tries the engines in config.DDGS_BACKENDS one at a time and stops at the
    first that returns a result from the ``site:`` in the query: each engine
    bot-blocks (or ignores ``site:`` and serves ads) on different networks, so a
    single engine is unreliable. The legacy ``duckduckgo_search`` package is used
    only if ``ddgs`` isn't installed.
    """
    try:
        from ddgs import DDGS
    except ImportError:
        try:
            from duckduckgo_search import DDGS
        except ImportError:
            logger.warning("ddgs is not installed - free web-search fallback unavailable")
            return []
        try:
            return list(DDGS().text(query, max_results=max_results))
        except Exception as e:
            logger.warning("Free web search (duckduckgo_search) failed: %s", e)
            return []

    site = _SITE_RE.search(query)
    site = site.group(1).rstrip("/") if site else ""
    for backend in config.DDGS_BACKENDS:
        try:
            results = list(DDGS(timeout=REQUEST_TIMEOUT).text(query, max_results=max_results, backend=backend))
        except Exception as e:  # ddgs raises when an engine returns nothing or blocks us
            logger.info("ddgs engine %s: %s", backend, e)
            continue
        if not site or any(site in r.get("href", "") for r in results):
            logger.info("ddgs engine %s returned %d results", backend, len(results))
            return results
    logger.warning("Free web search (ddgs) found nothing on any engine for: %s", query)
    return []


def _serper_search(query: str, max_results: int = 20) -> List[dict]:
    """
    Google results via the Serper.dev API, normalised to the DuckDuckGo shape
    ({title, href, body}). Returns [] when no key is configured or the call fails.
    """
    if not SERPER_API_KEY:
        return []
    try:
        r = requests.post(
            config.SERPER_URL,
            json={"q": query, "num": min(max(max_results, 10), 100)},
            headers={"X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json"},
            timeout=REQUEST_TIMEOUT,
        )
        if r.status_code != 200:
            logger.warning("Serper search failed: HTTP %s %s", r.status_code, r.text[:200])
            return []
        return [
            {"title": o.get("title", ""), "href": o.get("link", ""), "body": o.get("snippet", "")}
            for o in r.json().get("organic", [])
        ]
    except (requests.RequestException, ValueError) as e:
        logger.warning("Serper search failed: %s", e)
        return []


def search_provider() -> str:
    """Which web-search backend live scraping uses: 'serper' or the free 'ddgs' fallback."""
    return "serper" if SERPER_API_KEY else "ddgs"


def _web_search(query: str, max_results: int = 20) -> List[dict]:
    """Serper when a key is set, else the free ddgs metasearch. Results: [{title, href, body}]."""
    if SERPER_API_KEY:
        return _serper_search(query, max_results)
    return _ddg_search(query, max_results)


def _dedupe(leads: List[ScrapedLead]) -> List[ScrapedLead]:
    """Drop repeat profiles (search engines often list one profile twice)."""
    seen, out = set(), []
    for lead in leads:
        key = (lead.profileUrl or f"{lead.firstName} {lead.lastName}").lower().rstrip("/")
        if key not in seen:
            seen.add(key)
            out.append(lead)
    return out


# ── search-result parsers ────────────────────────────────────────────────────
# Profile pages on LinkedIn / Facebook / Instagram / X answer anonymous requests
# with a login wall, but their search-result title + snippet carry the public
# headline (name, role, company, location, follower counts). These pure parsers
# read that, so live scraping never has to fetch the blocked page itself.

_TITLE_SUFFIX_RE = re.compile(
    r"\s*[|\-–—•]\s*(LinkedIn|Facebook|Instagram|X|Twitter)(\s+photos and videos)?\s*$", re.I
)
_TITLE_SPLIT_RE = re.compile(r"\s+[|\-–—]\s+")
# Some engines (seen with ddgs/yahoo) glue the next result's title onto this one:
# 'Ali | SEO ...Omer Sohail' or 'Influx.pk | Lahore - FacebookMJ Digital'. Cut at
# the first platform suffix or truncation mark so the tail never leaks into a field.
_TITLE_BLEED_RE = re.compile(
    r"(\s*[|\-–—•]\s*(?:LinkedIn|Facebook|Instagram|Twitter)(?=\S)|\s*(?:\.\.\.|…)).*$", re.I
)


def _clean_title(title: str) -> str:
    """Strip a glued-on neighbour result and the trailing '| LinkedIn'-style suffix."""
    title = _TITLE_BLEED_RE.sub("", title or "")
    return _TITLE_SUFFIX_RE.sub("", title).strip()


def parse_linkedin_result(result: dict) -> Optional[ScrapedLead]:
    """'Ali Khan - Marketing Manager - Daraz | LinkedIn' + snippet -> lead."""
    url = result.get("href", "")
    if "linkedin.com/in/" not in url:
        return None
    title = _clean_title(result.get("title", ""))
    parts = [p.strip() for p in _TITLE_SPLIT_RE.split(title) if p.strip()]
    if not parts or "linkedin" in parts[0].lower() or len(parts[0]) > 60:
        return None

    first, last = split_name(parts[0])
    job_title = parts[1] if len(parts) > 1 else ""
    company = parts[2] if len(parts) > 2 else ""
    if not company and " at " in job_title:
        job_title, company = (s.strip() for s in job_title.split(" at ", 1))

    body = result.get("body", "") or ""
    location = ""
    loc = re.search(r"Location:\s*([^·\n]+)", body)
    if loc:
        location = loc.group(1).strip(" .")
    if not company:
        exp = re.search(r"Experience:\s*([^·\n]+)", body)
        if exp:
            company = exp.group(1).strip(" .")

    lead = ScrapedLead(
        firstName=first, lastName=last, jobTitle=job_title, company=company,
        location=location, bio=body, profileUrl=url, sourcePlatform="linkedin",
    )
    for key, value in extract_contacts(body).items():
        setattr(lead, key, value)
    return lead


_HANDLE_TITLE_RE = re.compile(r"^(.*?)\s*\(@([\w.]{1,30})\)")
_FOLLOWERS_RE = re.compile(r"([\d.,]+\s?[KM]?)\s+(?:followers|likes)", re.I)


def parse_handle_result(result: dict, platform: str, domains: Tuple[str, ...]) -> Optional[ScrapedLead]:
    """
    X / Instagram / Facebook search result -> lead.
    Titles look like 'Name (@handle) / X', 'Name (@handle) • Instagram photos and
    videos' or 'Name | Lahore - Facebook'; snippets carry follower/like counts.
    """
    url = result.get("href", "")
    if not any(d in url for d in domains):
        return None
    title = (result.get("title", "") or "").strip()
    handle = ""
    m = _HANDLE_TITLE_RE.match(title)
    if m:
        name, handle = m.group(1).strip(), m.group(2)
    else:
        name = _TITLE_SPLIT_RE.split(_clean_title(title))[0].strip()
    if not name or platform in name.lower() or len(name) > 80:
        return None

    body = result.get("body", "") or ""
    followers = 0
    fm = _FOLLOWERS_RE.search(body)
    if fm:
        followers = parse_count(fm.group(1))

    first, last = split_name(name)
    lead = ScrapedLead(
        firstName=first, lastName=last,
        # Facebook / Instagram results are mostly business pages: the page name is the company.
        company=name if platform in ("facebook", "instagram") else "",
        bio=body, profileUrl=url, followers=followers,
        engagement=estimate_engagement(followers), sourcePlatform=platform,
    )
    if handle and platform == "twitter":
        lead.profileUrl = f"https://x.com/{handle}"
    for key, value in extract_contacts(body).items():
        setattr(lead, key, value)
    return lead


def _get(url: str) -> Optional[str]:
    """GET ``url`` with browser headers; returns the body on HTTP 200, else None."""
    try:
        r = requests.get(url, headers=BROWSER_HEADERS, timeout=REQUEST_TIMEOUT)
        return r.text if r.status_code == 200 else None
    except requests.RequestException as e:
        logger.debug("GET failed (%s): %s", url, e)
        return None


# ── LinkedIn ─────────────────────────────────────────────────────────────────
# Public profile pages embed a JSON-LD Person block; og: meta tags are the
# fallback. Both parsers below are pure functions so they can be tested against
# saved fixtures instead of the live site.

def parse_linkedin_profile(html: str, url: str = "") -> Optional[ScrapedLead]:
    """Parse a public LinkedIn profile page (JSON-LD Person block, else og: tags)."""
    if not html:
        return None
    soup = BeautifulSoup(html, "html.parser")

    ld_tag = soup.find("script", {"type": "application/ld+json"})
    if ld_tag and ld_tag.string:
        try:
            data = json.loads(ld_tag.string)
            if isinstance(data, dict) and "@graph" in data:
                data = data["@graph"]
            if isinstance(data, list):
                data = next((d for d in data if d.get("@type") == "Person"), None)
            if isinstance(data, dict) and data.get("@type") == "Person":
                return _linkedin_from_jsonld(data, url)
        except (json.JSONDecodeError, AttributeError, KeyError):
            pass

    og_title = soup.find("meta", property="og:title")
    og_desc = soup.find("meta", property="og:description")
    if og_title and og_title.get("content"):
        parts = re.split(r"\s[|–-]\s", og_title["content"])
        if parts and "linkedin" not in parts[0].lower():
            first, last = split_name(parts[0].strip())
            bio = og_desc["content"] if og_desc and og_desc.get("content") else ""
            lead = ScrapedLead(
                firstName=first, lastName=last,
                jobTitle=parts[1].strip() if len(parts) > 1 else "",
                bio=bio, profileUrl=url, sourcePlatform="linkedin",
            )
            for key, value in extract_contacts(bio).items():
                setattr(lead, key, value)
            return lead
    return None


def _linkedin_from_jsonld(data: dict, url: str) -> ScrapedLead:
    """Build a lead from a schema.org Person JSON-LD object."""
    first, last = split_name(data.get("name", ""))

    works_for = data.get("worksFor") or {}
    if isinstance(works_for, list):
        works_for = works_for[0] if works_for else {}
    company = works_for.get("name", "") if isinstance(works_for, dict) else ""

    address = data.get("address") or {}
    location = address.get("addressLocality", "") if isinstance(address, dict) else ""
    if location and isinstance(address, dict) and address.get("addressCountry"):
        location = f"{location}, {address['addressCountry']}"

    bio = data.get("description", "") or ""
    lead = ScrapedLead(
        firstName=first, lastName=last,
        jobTitle=data.get("jobTitle", "") or "",
        company=company, location=location, bio=bio,
        profileUrl=url or data.get("url", ""), sourcePlatform="linkedin",
    )
    for key, value in extract_contacts(bio).items():
        setattr(lead, key, value)
    return lead


def scrape_linkedin(query: str, max_results: int) -> List[ScrapedLead]:
    """
    Find LinkedIn profiles by web search and read each result's headline.

    Profile pages themselves return LinkedIn's login wall to anonymous requests,
    so only when a result can't be parsed do we try the page (parse_linkedin_profile).
    """
    search_query = f"site:linkedin.com/in {query}"
    logger.info("LinkedIn search (%s): %s", search_provider(), search_query)

    leads = []
    for result in _web_search(search_query, max_results=max_results * 2):
        lead = parse_linkedin_result(result)
        if lead is None and "linkedin.com/in/" in result.get("href", ""):
            lead = parse_linkedin_profile(_get(result["href"]), result["href"])
            _polite_sleep()
        if lead and (lead.firstName or lead.company):
            leads.append(lead)
    return _dedupe(leads)[:max_results]


# ── Twitter / X via Nitter ───────────────────────────────────────────────────

def parse_nitter_users(html: str) -> List[ScrapedLead]:
    """Parse a Nitter user-search results page into leads."""
    if not html:
        return []
    soup = BeautifulSoup(html, "html.parser")
    leads = []

    for card in soup.select(".timeline-item"):
        name_el = card.select_one("a.fullname")
        handle_el = card.select_one("a.username")
        bio_el = card.select_one(".tweet-content, .profile-bio")
        if not name_el:
            continue

        first, last = split_name(name_el.get_text(strip=True))
        bio = bio_el.get_text(" ", strip=True) if bio_el else ""
        handle = handle_el.get_text(strip=True).lstrip("@") if handle_el else ""

        followers = 0
        stat = card.select_one(".profile-stat-num")
        if stat:
            followers = parse_count(stat.get_text(strip=True))

        lead = ScrapedLead(
            firstName=first, lastName=last, bio=bio,
            profileUrl=f"https://twitter.com/{handle}" if handle else "",
            followers=followers, engagement=estimate_engagement(followers),
            sourcePlatform="twitter",
        )
        for key, value in extract_contacts(bio).items():
            setattr(lead, key, value)
        leads.append(lead)

    return leads


def _working_nitter() -> Optional[str]:
    """Return the first reachable Nitter mirror, or None."""
    for base in NITTER_INSTANCES:
        try:
            if requests.get(base, headers=BROWSER_HEADERS, timeout=6).status_code == 200:
                return base
        except requests.RequestException:
            continue
    logger.warning("No Nitter instance reachable - Twitter scraping unavailable")
    return None


def scrape_twitter(query: str, max_results: int) -> List[ScrapedLead]:
    """Find X/Twitter profiles by web search; public Nitter mirrors are the fallback."""
    results = _web_search(f"site:x.com {query}", max_results=max_results * 2)
    leads = [
        lead for lead in (parse_handle_result(r, "twitter", ("x.com/", "twitter.com/")) for r in results)
        if lead
    ]
    if leads:
        return _dedupe(leads)[:max_results]

    base = _working_nitter()
    if not base:
        return []
    html = _get(f"{base}/search?f=users&q={requests.utils.quote(query)}")
    return parse_nitter_users(html)[:max_results]


# ── Facebook / Instagram public pages via web search ─────────────────────────

def parse_social_page(html: str, platform: str, url: str = "") -> Optional[ScrapedLead]:
    """Read the og: meta block that public FB/IG pages expose."""
    if not html:
        return None
    soup = BeautifulSoup(html, "html.parser")

    title = soup.find("meta", property="og:title")
    desc = soup.find("meta", property="og:description")
    if not title or not title.get("content"):
        return None

    name = re.split(r"\s[|–-]\s", title["content"])[0].strip()
    if not name or platform in name.lower():
        return None

    bio = desc["content"] if desc and desc.get("content") else ""
    first, last = split_name(name)

    followers = 0
    follower_match = re.search(r"([\d.,]+[KM]?)\s+(?:followers|likes)", bio, re.I)
    if follower_match:
        followers = parse_count(follower_match.group(1))

    lead = ScrapedLead(
        firstName=first, lastName=last, company=name, bio=bio,
        profileUrl=url, followers=followers,
        engagement=estimate_engagement(followers), sourcePlatform=platform,
    )
    for key, value in extract_contacts(bio).items():
        setattr(lead, key, value)
    return lead


def _scrape_via_search(query: str, platform: str, site: str, max_results: int) -> List[ScrapedLead]:
    """
    Find public pages on ``site`` by web search and read each result's title and
    snippet; the page's og: tags are only fetched when the result can't be parsed.
    """
    leads = []
    for result in _web_search(f"site:{site} {query}", max_results=max_results * 2):
        url = result.get("href", "")
        if site not in url:
            continue
        lead = parse_handle_result(result, platform, (site,))
        if lead is None:
            lead = parse_social_page(_get(url), platform, url)
            _polite_sleep()
        if lead:
            leads.append(lead)
    return _dedupe(leads)[:max_results]


def scrape_facebook(query: str, max_results: int) -> List[ScrapedLead]:
    """Scrape public Facebook pages matching ``query``."""
    return _scrape_via_search(query, "facebook", "facebook.com", max_results)


def scrape_instagram(query: str, max_results: int) -> List[ScrapedLead]:
    """Scrape public Instagram pages matching ``query``."""
    return _scrape_via_search(query, "instagram", "instagram.com", max_results)


# ── dispatcher ───────────────────────────────────────────────────────────────

SCRAPERS = {
    "linkedin": scrape_linkedin,
    "twitter": scrape_twitter,
    "facebook": scrape_facebook,
    "instagram": scrape_instagram,
}

SUPPORTED_PLATFORMS = sorted(SCRAPERS)


def is_live() -> bool:
    """True when SCRAPE_MODE=live, i.e. real third-party scraping is enabled."""
    return SCRAPE_MODE == "live"


def scrape(platform: str, query: str, max_results: int = 20) -> List[ScrapedLead]:
    """
    Run the scraper for one platform. Returns [] (never raises) so a dead mirror
    or a blocked request degrades to "no leads found" rather than a 500.
    """
    scraper = SCRAPERS.get((platform or "").lower())
    if not scraper:
        logger.warning("No scraper for platform '%s'", platform)
        return []
    try:
        return scraper(query, max_results)
    except Exception as e:
        logger.error("%s scrape failed: %s", platform, e)
        return []
