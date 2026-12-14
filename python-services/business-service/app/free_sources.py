"""Free business-listing sources beyond OpenStreetMap.

Keyed free tiers (sign-up, no card for TomTom/Geoapify):
  * TomTom Search     - TOMTOM_API_KEY,   2,500 requests/day   https://developer.tomtom.com
  * Geoapify Places   - GEOAPIFY_API_KEY, 3,000 requests/day   https://www.geoapify.com
  * HERE Discover     - HERE_API_KEY,     ~1,000 requests/day  https://platform.here.com
Keyless:
  * DuckDuckGo Maps   - via the duckduckgo-search package (Apple Maps data, includes phones)

Every function returns rows built by ``places.build_business`` and raises
``SourceError`` when the source cannot answer, exactly like the other sources.
"""
import hashlib
import time
import logging
from typing import Dict, List, Optional, Tuple

import requests

from app.config import (
    GEOAPIFY_API_KEY,
    GEOAPIFY_PLACES_URL,
    HERE_API_KEY,
    HERE_DISCOVER_URL,
    PLACES_HTTP_TIMEOUT,
    TOMTOM_API_KEY,
    TOMTOM_SEARCH_URL,
)
from app.places import SourceError, build_business

logger = logging.getLogger(__name__)


def _get_json(url: str, params: dict, name: str, headers: Optional[dict] = None) -> dict:
    try:
        resp = requests.get(url, params=params, headers=headers, timeout=PLACES_HTTP_TIMEOUT)
    except requests.RequestException as e:
        raise SourceError(f"{name} network error: {e}") from e
    if resp.status_code != 200:
        raise SourceError(f"{name} HTTP {resp.status_code}: {resp.text[:160]}")
    try:
        return resp.json()
    except ValueError as e:
        raise SourceError(f"{name} returned a non-JSON body") from e


# ── TomTom ────────────────────────────────────────────────────────────────────

def search_tomtom(category: str, lat: float, lng: float, radius: int, limit: int) -> List[dict]:
    """TomTom POI search around a point (phone + website included on the free tier)."""
    if not TOMTOM_API_KEY:
        raise SourceError("TOMTOM_API_KEY is not set")
    data = _get_json(
        f"{TOMTOM_SEARCH_URL}/{requests.utils.quote(category)}.json",
        {"key": TOMTOM_API_KEY, "lat": lat, "lon": lng, "radius": radius, "limit": min(limit, 100)},
        "TomTom",
    )
    rows = []
    for r in data.get("results", []):
        poi = r.get("poi") or {}
        pos = r.get("position") or {}
        phone = poi.get("phone", "")
        url = poi.get("url", "")
        rows.append(build_business(
            source="tomtom",
            place_id=f"tomtom_{r.get('id', '')}",
            name=poi.get("name", ""),
            address=(r.get("address") or {}).get("freeformAddress", ""),
            phone=phone,
            phone_intl=phone if phone.startswith("+") else "",
            website=url if not url or url.startswith("http") else f"http://{url}",
            lat=pos.get("lat"),
            lng=pos.get("lon"),
            types=[c.lower().replace(" ", "_") for c in poi.get("categories", [])],
        ))
    return [r for r in rows if r["name"]]


# ── Geoapify ──────────────────────────────────────────────────────────────────

# Category keyword -> Geoapify category ids (https://apidocs.geoapify.com/docs/places/).
GEOAPIFY_CATEGORIES: List[Tuple[Tuple[str, ...], str]] = [
    (("dentist", "dental"),                "healthcare.dentist"),
    (("vet",),                             "pet.veterinary"),
    (("pharma", "chemist", "drugstore"),   "healthcare.pharmacy"),
    (("hospital",),                        "healthcare.hospital"),
    (("clinic", "doctor", "medical", "health"), "healthcare.clinic_or_praxis"),
    (("optic", "eyewear"),                 "commercial.health_and_beauty.optician"),
    (("fast food", "burger", "pizza"),     "catering.fast_food"),
    (("restaurant", "dining", "food"),     "catering.restaurant,catering.fast_food"),
    (("cafe", "coffee"),                   "catering.cafe"),
    (("bakery",),                          "commercial.food_and_drink.bakery"),
    (("bar", "pub"),                       "catering.bar,catering.pub"),
    (("gym", "fitness"),                   "sport.fitness.fitness_centre"),
    (("barber", "salon", "hair"),          "service.beauty.hairdresser"),
    (("beauty", "spa", "massage", "nail"), "service.beauty"),
    (("hotel", "lodging", "motel", "hostel"), "accommodation"),
    (("real estate", "realtor", "property"), "office.estate_agent"),
    (("law", "lawyer", "attorney", "legal"), "office.lawyer"),
    (("account", "bookkeep", "tax"),       "office.accountant,office.tax_advisor"),
    (("insurance",),                       "office.insurance"),
    (("bank",),                            "service.financial.bank"),
    (("university", "college"),            "education.university,education.college"),
    (("school", "academy", "tuition", "training"), "education.school,education.language_school,education.driving_school"),
    (("car repair", "mechanic", "garage", "auto repair"), "service.vehicle.repair.car"),
    (("car dealer", "car showroom", "dealership"), "commercial.vehicle"),
    (("car wash",),                        "service.vehicle.car_wash"),
    (("supermarket", "grocery"),           "commercial.supermarket,commercial.convenience"),
    (("clothing", "fashion", "boutique", "apparel"), "commercial.clothing"),
    (("mobile", "phone shop", "electronics"), "commercial.elektronics"),
    (("furniture",),                       "commercial.furniture_and_interior"),
    (("jewel",),                           "commercial.jewelry"),
    (("pet",),                             "commercial.pet"),
    (("marketing", "advertising"),         "office.advertising_agency"),
    (("software", "it company", "it services", "tech"), "office.it"),
    (("retail", "store", "shop"),          "commercial"),
]


def geoapify_categories(category: str) -> Optional[str]:
    text = category.lower()
    for keywords, cats in GEOAPIFY_CATEGORIES:
        if any(k in text for k in keywords):
            return cats
    return None


def search_geoapify(category: str, lat: float, lng: float, radius: int, limit: int) -> List[dict]:
    """Geoapify Places (OSM-based, but on reliable infrastructure) inside a circle."""
    if not GEOAPIFY_API_KEY:
        raise SourceError("GEOAPIFY_API_KEY is not set")
    cats = geoapify_categories(category)
    if not cats:
        raise SourceError(f"no Geoapify category for '{category}'")
    data = _get_json(GEOAPIFY_PLACES_URL, {
        "categories": cats,
        "filter": f"circle:{lng},{lat},{radius}",
        "bias": f"proximity:{lng},{lat}",
        "limit": min(limit, 200),
        "apiKey": GEOAPIFY_API_KEY,
    }, "Geoapify")
    rows = []
    for f in data.get("features", []):
        p = f.get("properties") or {}
        raw = (p.get("datasource") or {}).get("raw") or {}
        contact = p.get("contact") or {}
        phone = (contact.get("phone") or raw.get("phone") or raw.get("contact:phone") or "").split(";")[0].strip()
        if not p.get("name"):
            continue
        rows.append(build_business(
            source="geoapify",
            place_id=f"geoapify_{p.get('place_id', '')[:40]}",
            name=p["name"],
            address=p.get("formatted") or p.get("address_line2", ""),
            phone=phone,
            phone_intl=phone if phone.startswith("+") else "",
            website=p.get("website") or raw.get("website") or "",
            opening_hours=[p["opening_hours"]] if p.get("opening_hours") else [],
            lat=p.get("lat"),
            lng=p.get("lon"),
            types=[c.split(".")[-1] for c in p.get("categories", [])],
        ))
    return rows


# ── HERE ──────────────────────────────────────────────────────────────────────

def search_here(category: str, lat: float, lng: float, limit: int) -> List[dict]:
    """HERE Discover: free-text place search near a point, with phones and websites."""
    if not HERE_API_KEY:
        raise SourceError("HERE_API_KEY is not set")
    data = _get_json(HERE_DISCOVER_URL, {
        "q": category, "at": f"{lat},{lng}", "limit": min(limit, 100), "apiKey": HERE_API_KEY,
    }, "HERE")
    rows = []
    for item in data.get("items", []):
        contacts = (item.get("contacts") or [{}])[0]
        phone = ((contacts.get("phone") or contacts.get("mobile") or [{}])[0]).get("value", "")
        www = ((contacts.get("www") or [{}])[0]).get("value", "")
        pos = item.get("position") or {}
        rows.append(build_business(
            source="here",
            place_id=f"here_{item.get('id', '')}",
            name=item.get("title", ""),
            address=(item.get("address") or {}).get("label", ""),
            phone=phone,
            phone_intl=phone if phone.startswith("+") else "",
            website=www,
            lat=pos.get("lat"),
            lng=pos.get("lng"),
            types=[(c.get("name") or "").lower().replace(" ", "_") for c in item.get("categories", [])],
        ))
    return [r for r in rows if r["name"]]


# ── DuckDuckGo Maps (keyless) ─────────────────────────────────────────────────

DDG_CACHE_TTL_SECONDS = 3600
_ddg_cache: Dict[tuple, Tuple[float, list]] = {}


def search_duckduckgo_maps(category: str, location_str: str, limit: int) -> List[dict]:
    """DuckDuckGo's local results (Apple Maps data) via the duckduckgo-search package."""
    try:
        from duckduckgo_search import DDGS
    except ImportError as e:
        raise SourceError("duckduckgo-search is not installed") from e
    key = (category.lower().strip(), location_str.lower().strip(), limit)
    cached = _ddg_cache.get(key)
    if cached and time.monotonic() - cached[0] < DDG_CACHE_TTL_SECONDS:
        hits = cached[1]
    else:
        hits = None
        for attempt in range(2):  # DDG rate-limits bursts; one polite retry usually clears it
            try:
                hits = DDGS(timeout=PLACES_HTTP_TIMEOUT).maps(category, place=location_str, max_results=limit) or []
                break
            except Exception as e:  # rate limits surface as library-specific exceptions
                if attempt:
                    raise SourceError(f"DuckDuckGo Maps: {type(e).__name__}: {e}") from e
                time.sleep(3)
        if hits:
            _ddg_cache[key] = (time.monotonic(), hits)
    rows = []
    for h in hits:
        phone = (h.get("phone") or "").strip()
        rows.append(build_business(
            source="duckduckgo",
            place_id="ddg_" + hashlib.md5(f"{h.get('title')}|{h.get('address')}".encode()).hexdigest()[:16],
            name=h.get("title") or "",
            address=h.get("address") or "",
            phone=phone,
            phone_intl=phone if phone.startswith("+") else "",
            website=h.get("url") or "",
            lat=h.get("latitude"),
            lng=h.get("longitude"),
            opening_hours=[str(h["hours"])] if h.get("hours") else [],
            types=[(h.get("category") or "").lower().replace(" ", "_")] if h.get("category") else [],
        ))
    return [r for r in rows if r["name"]]
