"""Fill missing phone numbers / emails from each business's own public website.

Many free listings (OpenStreetMap especially) carry a website but no phone.
For those rows we fetch the homepage, and its contact page if the homepage has
nothing, and read ``tel:`` / ``mailto:`` links plus international-format
numbers and email addresses. robots.txt is honoured and each site gets at most
two short requests.
"""
import logging
import re
from concurrent.futures import ThreadPoolExecutor, wait
from typing import Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse
from urllib.robotparser import RobotFileParser

import requests

from app.config import (
    ENRICH_BUDGET_SECONDS,
    ENRICH_HTTP_TIMEOUT,
    ENRICH_MAX_BYTES,
    ENRICH_MAX_SITES,
    OSM_USER_AGENT,
)

logger = logging.getLogger(__name__)

TEL_LINK = re.compile(r'href=["\']tel:([^"\']+)["\']', re.I)
MAILTO_LINK = re.compile(r'href=["\']mailto:([^"\'?]+)', re.I)
# Only +country-code numbers from free text: local formats are too ambiguous.
INTL_PHONE = re.compile(r"(?<![\w+])\+\d{1,3}[\s.\-]?\(?\d{1,4}\)?(?:[\s.\-]?\d{2,4}){2,4}(?!\d)")
EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
CONTACT_HREF = re.compile(r'href=["\']([^"\']*(?:contact|about)[^"\']*)["\']', re.I)
BAD_EMAIL_SUFFIX = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".css", ".js")
# Social / directory / booking hosts: their pages carry the platform's contact
# details, not the business's own (e.g. a clinic's oladoc profile).
SKIP_HOSTS = ("facebook.com", "instagram.com", "twitter.com", "x.com", "linkedin.com",
              "youtube.com", "tiktok.com", "wa.me", "whatsapp.com", "google.com", "linktr.ee",
              "oladoc.com", "marham.pk", "practo.com", "justdial.com", "yelp.com", "yell.com",
              "yellowpages.com", "tripadvisor.com", "zomato.com", "foodpanda.pk", "talabat.com",
              "booking.com", "fresha.com", "treatwell.co.uk", "zameen.com", "bayut.com",
              "propertyfinder.ae", "rightmove.co.uk", "dubizzle.com", "olx.com.pk")

_cache: Dict[str, Tuple[str, str]] = {}


def _digits(phone: str) -> str:
    return re.sub(r"\D", "", phone)


def _allowed(url: str) -> bool:
    parts = urlparse(url)
    rp = RobotFileParser()
    try:
        resp = requests.get(f"{parts.scheme}://{parts.netloc}/robots.txt",
                            headers={"User-Agent": OSM_USER_AGENT}, timeout=ENRICH_HTTP_TIMEOUT)
        if resp.status_code >= 400:
            return True  # no robots.txt = no restrictions
        rp.parse(resp.text.splitlines())
        return rp.can_fetch(OSM_USER_AGENT, url)
    except requests.RequestException:
        return True


def _fetch(url: str) -> str:
    try:
        resp = requests.get(url, headers={"User-Agent": OSM_USER_AGENT}, timeout=ENRICH_HTTP_TIMEOUT,
                            stream=True, allow_redirects=True)
        if resp.status_code != 200 or "html" not in resp.headers.get("Content-Type", "html"):
            return ""
        body = resp.raw.read(ENRICH_MAX_BYTES, decode_content=True)
        return body.decode(resp.encoding or "utf-8", errors="ignore")
    except Exception:
        return ""


def extract_contacts(html: str) -> Tuple[str, str]:
    """(phone, email) found in a page; empty strings when none."""
    phone = ""
    for raw in TEL_LINK.findall(html):
        cand = requests.utils.unquote(raw).strip()
        if 7 <= len(_digits(cand)) <= 15:
            phone = cand
            break
    if not phone:
        for cand in INTL_PHONE.findall(html):
            if 8 <= len(_digits(cand)) <= 15:
                phone = cand.strip()
                break
    email = ""
    for cand in MAILTO_LINK.findall(html) + EMAIL.findall(html):
        cand = requests.utils.unquote(cand).strip().lower()
        if "@" in cand and not cand.endswith(BAD_EMAIL_SUFFIX) and "example." not in cand:
            email = cand
            break
    return phone, email


def contacts_for(website: str) -> Tuple[str, str]:
    """(phone, email) from a business website's homepage, then its contact page."""
    if website in _cache:
        return _cache[website]
    url = website if website.startswith("http") else f"http://{website}"
    host = urlparse(url).netloc.lower()
    result = ("", "")
    if host and not any(host == h or host.endswith("." + h) for h in SKIP_HOSTS) and _allowed(url):
        html = _fetch(url)
        result = extract_contacts(html)
        if not all(result) and html:
            m = CONTACT_HREF.search(html)
            if m:
                contact_url = urljoin(url, m.group(1))
                if urlparse(contact_url).netloc.lower() == host and _allowed(contact_url):
                    phone, email = extract_contacts(_fetch(contact_url))
                    result = (result[0] or phone, result[1] or email)
    _cache[website] = result
    return result


def enrich_from_websites(businesses: List[dict]) -> int:
    """Fill ``phone`` / ``email`` in place for rows that have a website; returns rows improved."""
    targets = [b for b in businesses if b.get("website") and not (b.get("phone") and b.get("email"))]
    targets = targets[:ENRICH_MAX_SITES]
    if not targets:
        return 0
    # One worker per site and a hard overall budget: slow sites are simply skipped.
    pool = ThreadPoolExecutor(max_workers=len(targets))
    futures = {pool.submit(contacts_for, b["website"]): b for b in targets}
    done, _ = wait(futures, timeout=ENRICH_BUDGET_SECONDS)
    pool.shutdown(wait=False, cancel_futures=True)
    improved = 0
    for fut in done:
        biz = futures[fut]
        try:
            phone, email = fut.result()
        except Exception:
            continue
        changed = False
        if phone and not biz.get("phone"):
            biz["phone"] = phone
            if phone.startswith("+"):
                biz["phone_intl"] = phone
            biz["phone_from_website"] = True
            changed = True
        if email and not biz.get("email"):
            biz["email"] = email
            changed = True
        improved += changed
    return improved


def merge_key(biz: dict) -> Optional[str]:
    """Identity for de-duplicating the same business across sources."""
    name = re.sub(r"[^a-z0-9]+", "", (biz.get("name") or "").lower())
    return name or None
