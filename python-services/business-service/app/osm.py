"""OpenStreetMap source: Overpass POI search, with Nominatim as its fallback.

Free, keyless and real, so business search always has a live fallback. OSM has
no ratings or reviews, and phone coverage varies by city (good in Europe/Gulf,
thinner in South Asia), so rows with a phone number are listed first.

The public Overpass mirrors are often overloaded, so every mirror is raced in
parallel and, if all fail, Nominatim's ``[key=value]`` tag search is used.
Results are cached for an hour. Usage policies: identify with a User-Agent,
at most 1 Nominatim request per second.
"""
import logging
import math
import re
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from functools import lru_cache
from typing import Dict, List, Optional, Tuple

import requests

from app.config import (
    NOMINATIM_MAX_TAG_QUERIES,
    NOMINATIM_URL,
    OSM_CACHE_TTL_SECONDS,
    OSM_HTTP_TIMEOUT,
    OSM_MAX_RADIUS,
    OSM_USER_AGENT,
    OVERPASS_TIMEOUT,
    OVERPASS_URLS,
)
from app.places import SourceError, build_business

logger = logging.getLogger(__name__)

# Category keyword (matched as a substring of the user's text) -> OSM tag filters.
# First match wins, so more specific keywords come first.
CATEGORY_TAGS: List[Tuple[Tuple[str, ...], List[Tuple[str, str]]]] = [
    (("dentist", "dental"),                     [("amenity", "dentist"), ("healthcare", "dentist")]),
    (("vet",),                                  [("amenity", "veterinary")]),
    (("physio",),                               [("healthcare", "physiotherapist")]),
    (("pharma", "chemist", "drugstore"),        [("amenity", "pharmacy"), ("shop", "chemist")]),
    (("hospital",),                             [("amenity", "hospital")]),
    (("clinic", "doctor", "medical", "health"), [("amenity", "clinic|doctors"), ("healthcare", "clinic|doctor|centre")]),
    (("optic", "eyewear"),                      [("shop", "optician")]),
    (("fast food", "burger", "pizza"),          [("amenity", "fast_food")]),
    (("restaurant", "dining", "food"),          [("amenity", "restaurant|fast_food")]),
    (("cafe", "coffee"),                        [("amenity", "cafe")]),
    (("bakery",),                               [("shop", "bakery|pastry")]),
    (("bar", "pub"),                            [("amenity", "bar|pub")]),
    (("gym", "fitness"),                        [("leisure", "fitness_centre|sports_centre")]),
    (("barber",),                               [("shop", "hairdresser")]),
    (("salon", "hair"),                         [("shop", "hairdresser|beauty")]),
    (("beauty", "spa", "massage", "nail"),      [("shop", "beauty|massage"), ("leisure", "spa")]),
    (("hotel", "lodging", "motel", "hostel"),   [("tourism", "hotel|motel|hostel|guest_house")]),
    (("real estate", "realtor", "property"),    [("office", "estate_agent")]),
    (("law", "lawyer", "attorney", "legal"),    [("office", "lawyer")]),
    (("account", "bookkeep", "tax"),            [("office", "accountant|tax_advisor")]),
    (("insurance",),                            [("office", "insurance")]),
    (("bank",),                                 [("amenity", "bank")]),
    (("university", "college"),                 [("amenity", "university|college")]),
    (("school", "academy", "tuition", "training"), [("amenity", "school|language_school|driving_school|training")]),
    (("car repair", "mechanic", "garage", "auto repair"), [("shop", "car_repair|tyres")]),
    (("car dealer", "car showroom", "dealership"), [("shop", "car")]),
    (("car wash",),                             [("amenity", "car_wash")]),
    (("supermarket", "grocery"),                [("shop", "supermarket|convenience|greengrocer")]),
    (("clothing", "fashion", "boutique", "apparel"), [("shop", "clothes|boutique|fashion")]),
    (("mobile", "phone shop", "electronics"),   [("shop", "electronics|mobile_phone|computer")]),
    (("furniture",),                            [("shop", "furniture")]),
    (("jewel",),                                [("shop", "jewelry")]),
    (("pet",),                                  [("shop", "pet")]),
    (("travel",),                               [("shop", "travel_agency"), ("office", "travel_agent")]),
    (("marketing", "advertising"),              [("office", "advertising_agency|marketing")]),
    (("software", "it company", "it services", "tech"), [("office", "it|company|software")]),
    (("plumb",),                                [("craft", "plumber")]),
    (("electrician",),                          [("craft", "electrician")]),
    (("retail", "store", "shop"),               [("shop", ".")]),
]
# Keys a "business" element carries; used for the free-text name fallback.
BUSINESS_KEYS = "shop|amenity|office|craft|healthcare|leisure|tourism"


def tag_filters_for(category: str) -> Optional[List[Tuple[str, str]]]:
    """OSM ``(key, value-regex)`` filters for a free-text category, or None if unknown."""
    text = category.lower()
    for keywords, filters in CATEGORY_TAGS:
        if any(k in text for k in keywords):
            return filters
    return None


# ── Nominatim ─────────────────────────────────────────────────────────────────

_nominatim_lock = threading.Lock()
_nominatim_last_call = 0.0


def _nominatim(params: dict) -> list:
    """GET Nominatim at most once per second process-wide (its usage policy)."""
    global _nominatim_last_call
    with _nominatim_lock:
        wait_s = 1.05 - (time.monotonic() - _nominatim_last_call)
        if wait_s > 0:
            time.sleep(wait_s)
        try:
            resp = requests.get(NOMINATIM_URL, params={"format": "jsonv2", **params},
                                headers={"User-Agent": OSM_USER_AGENT}, timeout=OSM_HTTP_TIMEOUT)
            resp.raise_for_status()
            return resp.json()
        except (requests.RequestException, ValueError) as e:
            raise SourceError(f"Nominatim: {e}") from e
        finally:
            _nominatim_last_call = time.monotonic()


@lru_cache(maxsize=256)
def geocode(location: str) -> Tuple[float, float]:
    """(lat, lng) for a free-text place name via Nominatim; cached per process."""
    hits = _nominatim({"q": location, "limit": 1})
    if not hits:
        raise SourceError(f"could not find a location named '{location}'")
    return float(hits[0]["lat"]), float(hits[0]["lon"])


def bbox(lat: float, lng: float, radius: int) -> Tuple[float, float, float, float]:
    """(south, west, north, east) square around a point; far cheaper for Overpass than around:."""
    dlat = radius / 111_320
    dlng = radius / (111_320 * max(math.cos(math.radians(lat)), 0.01))
    return round(lat - dlat, 5), round(lng - dlng, 5), round(lat + dlat, 5), round(lng + dlng, 5)


def _safe_word(category: str) -> str:
    """User text with regex/QL metacharacters stripped, so it cannot break a query."""
    return re.sub(r"[^\w\s-]", "", category, flags=re.UNICODE).strip() or "business"


def _nominatim_elements(category: str, box: Tuple[float, float, float, float], limit: int) -> List[dict]:
    """Nominatim ``[key=value]`` tag search inside ``box``, as Overpass-shaped elements."""
    south, west, north, east = box
    filters = tag_filters_for(category) or []
    queries = [f"[{k}={v}]" for k, vs in filters for v in vs.split("|") if v != "."]
    if not queries:
        queries = [_safe_word(category)]

    elements, seen = [], set()
    for q in queries[:NOMINATIM_MAX_TAG_QUERIES]:
        hits = _nominatim({"q": q, "limit": 40, "extratags": 1, "addressdetails": 1,
                           "bounded": 1, "viewbox": f"{west},{north},{east},{south}"})
        for hit in hits:
            ref = (hit.get("osm_type"), hit.get("osm_id"))
            if ref in seen:
                continue
            seen.add(ref)
            addr = hit.get("address") or {}
            tags = {**(hit.get("extratags") or {}), "name": hit.get("name") or "",
                    hit.get("category", "shop"): hit.get("type", "")}
            for src, dst in (("road", "addr:street"), ("house_number", "addr:housenumber"),
                             ("suburb", "addr:suburb"), ("city", "addr:city")):
                if addr.get(src):
                    tags.setdefault(dst, addr[src])
            elements.append({"type": hit.get("osm_type"), "id": hit.get("osm_id"),
                             "lat": float(hit["lat"]), "lon": float(hit["lon"]), "tags": tags})
        if len(elements) >= limit:
            break
    return elements


# ── Overpass ──────────────────────────────────────────────────────────────────

def build_query(category: str, box: Tuple[float, float, float, float], limit: int) -> str:
    """Overpass QL for businesses matching ``category`` inside ``box``."""
    area = "({},{},{},{})".format(*box)
    filters = tag_filters_for(category)
    if filters:
        parts = [f'nwr["{k}"~"^({v})$"]{area};' if v != "." else f'nwr["{k}"]{area};'
                 for k, v in filters]
    else:
        parts = [f'nwr["name"~"{_safe_word(category)}",i][~"^({BUSINESS_KEYS})$"~"."]{area};']
    return f'[out:json][timeout:{OVERPASS_TIMEOUT}];({"".join(parts)});out center tags {limit};'


def _post_overpass(url: str, query: str) -> List[dict]:
    resp = requests.post(url, data={"data": query},
                         headers={"User-Agent": OSM_USER_AGENT}, timeout=OVERPASS_TIMEOUT)
    if resp.status_code != 200:
        raise SourceError(f"{url} returned HTTP {resp.status_code}")
    try:
        return resp.json()["elements"]
    except (ValueError, KeyError) as e:
        raise SourceError(f"{url} returned a non-JSON body") from e


def _run_overpass(query: str) -> List[dict]:
    """Race every configured mirror; the first good answer wins."""
    if not OVERPASS_URLS:
        raise SourceError("no Overpass endpoint configured")
    errors: List[str] = []
    pool = ThreadPoolExecutor(max_workers=len(OVERPASS_URLS))
    try:
        pending = {pool.submit(_post_overpass, url, query) for url in OVERPASS_URLS}
        deadline = time.monotonic() + OVERPASS_TIMEOUT + 2
        while pending:
            done, pending = wait(pending, timeout=max(0.0, deadline - time.monotonic()),
                                 return_when=FIRST_COMPLETED)
            if not done:
                errors.append("mirrors timed out")
                break
            for fut in done:
                try:
                    return fut.result()
                except Exception as e:
                    errors.append(str(e))
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    raise SourceError("Overpass: " + "; ".join(errors))


_cache: Dict[tuple, Tuple[float, List[dict]]] = {}


def _fetch_elements(category: str, box: Tuple[float, float, float, float], limit: int) -> List[dict]:
    """Overpass first, Nominatim if it fails or finds nothing; non-empty results cached."""
    key = (category.lower().strip(), box, limit)
    cached = _cache.get(key)
    if cached and time.monotonic() - cached[0] < OSM_CACHE_TTL_SECONDS:
        return cached[1]

    elements: List[dict] = []
    overpass_error: Optional[SourceError] = None
    try:
        elements = _run_overpass(build_query(category, box, limit))
    except SourceError as e:
        overpass_error = e
        logger.warning("Overpass unavailable, trying Nominatim: %s", e)
    if not elements:
        try:
            elements = _nominatim_elements(category, box, limit)
        except SourceError as e:
            raise SourceError(f"{overpass_error or 'Overpass found nothing'}; {e}") from e

    if elements:
        _cache[key] = (time.monotonic(), elements)
    return elements


# ── Result building ───────────────────────────────────────────────────────────

def _first_phone(tags: dict) -> str:
    raw = tags.get("phone") or tags.get("contact:phone") or tags.get("contact:mobile") or tags.get("mobile") or ""
    return raw.split(";")[0].strip()


def _address(tags: dict, fallback: str) -> str:
    if tags.get("addr:full"):
        return tags["addr:full"]
    street = " ".join(p for p in (tags.get("addr:housenumber"), tags.get("addr:street")) if p)
    parts = [street, tags.get("addr:suburb"), tags.get("addr:city")]
    return ", ".join(p for p in parts if p) or fallback


def _contact_rank(row: dict) -> Tuple[bool, bool]:
    return bool(row["phone"]), bool(row["website"])


def search_openstreetmap(
    location_str: str,
    category: str,
    radius: int,
    lat: Optional[float],
    lng: Optional[float],
    max_results: int,
) -> List[dict]:
    """Named OSM businesses for ``category`` near the location, phone-bearing ones first."""
    if lat is None or lng is None:
        lat, lng = geocode(location_str)
    radius = max(1000, min(int(radius or OSM_MAX_RADIUS), OSM_MAX_RADIUS))
    # Over-fetch: many OSM elements have no name and get dropped below.
    elements = _fetch_elements(category, bbox(lat, lng, radius), max(max_results * 4, 60))

    rows: Dict[str, dict] = {}
    for el in elements:
        tags = el.get("tags", {})
        name = (tags.get("name:en") or tags.get("name") or "").strip()
        if not name:
            continue
        center = el.get("center") or {}
        phone = _first_phone(tags)
        kind = next((tags[k] for k in ("healthcare", "amenity", "shop", "office", "craft", "leisure", "tourism")
                     if tags.get(k)), "")
        row = build_business(
            source="openstreetmap",
            place_id=f"osm_{el.get('type')}_{el.get('id')}",
            name=name,
            address=_address(tags, location_str),
            phone=phone,
            phone_intl=phone if phone.startswith("+") else "",
            website=tags.get("website") or tags.get("contact:website") or "",
            map_url=f"https://www.openstreetmap.org/{el.get('type')}/{el.get('id')}",
            opening_hours=[tags["opening_hours"]] if tags.get("opening_hours") else [],
            lat=el.get("lat", center.get("lat")),
            lng=el.get("lon", center.get("lon")),
            types=[kind] if kind else [],
        )
        # The same business is often mapped twice (a point and a building outline):
        # keep one row per name, preferring the one with more contact details.
        key = re.sub(r"\W+", "", name.lower())
        if key not in rows or _contact_rank(row) > _contact_rank(rows[key]):
            rows[key] = row

    # Callable businesses first, then ones with a website, for outreach value.
    ordered = sorted(rows.values(), key=lambda b: (not b["phone"], not b["website"]))
    return ordered[:max_results]
