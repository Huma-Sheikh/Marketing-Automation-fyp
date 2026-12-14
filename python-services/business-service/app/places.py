"""Google Places clients (New + legacy), the shared result builder, and demo rows.

Every source module (this one, ``serper_places``, ``osm``) returns rows built by
``build_business`` so the frontend, NestJS and the outreach script see one shape
regardless of where the data came from. A source that cannot answer at all
(missing key, billing disabled, quota, network) raises ``SourceError`` so the
caller can record *why* and move on to the next source.
"""
import logging
import time
from typing import List, Optional

import requests

from app.classification import analyze_sentiment, classify_business_category
from app.config import (
    GOOGLE_API_KEY,
    MAX_STUB_BUSINESSES,
    PLACES_DETAILS_FIELDS,
    PLACES_DETAILS_URL,
    PLACES_HTTP_TIMEOUT,
    PLACES_MAX_PAGES,
    PLACES_NEARBY_URL,
    PLACES_NEW_FIELD_MASK,
    PLACES_NEW_MAX_RADIUS,
    PLACES_NEW_PAGE_SIZE,
    PLACES_NEW_SEARCH_URL,
    PLACES_PAGE_DELAY_SECONDS,
    PLACES_TEXT_SEARCH_URL,
    SNIPPET_MAX_CHARS,
)
from app.reference_data import DEFAULT_STUB_PHONE_PREFIX, STUB_PHONE_PREFIXES

logger = logging.getLogger(__name__)


class SourceError(Exception):
    """A data source could not answer (bad/missing key, billing, quota, network)."""


def is_open_now(opening_hours: Optional[dict]) -> Optional[bool]:
    """Return Places' ``open_now`` flag, or None when hours are unknown."""
    if not opening_hours:
        return None
    return opening_hours.get("open_now")


def passes_rating(rating: Optional[float], min_rating: Optional[float], max_rating: Optional[float]) -> bool:
    """Rating filter; unrated businesses always pass (nothing to judge them on)."""
    if rating is None:
        return True
    if min_rating and rating < min_rating:
        return False
    if max_rating and rating > max_rating:
        return False
    return True


def build_business(
    *,
    source: str,
    place_id: str,
    name: str,
    address: str = "",
    phone: str = "",
    phone_intl: str = "",
    website: str = "",
    rating: Optional[float] = None,
    review_count: Optional[int] = None,
    status: str = "OPERATIONAL",
    map_url: str = "",
    is_open: Optional[bool] = None,
    opening_hours: Optional[List[str]] = None,
    lat: Optional[float] = None,
    lng: Optional[float] = None,
    reviews: Optional[List[dict]] = None,
    types: Optional[List[str]] = None,
    email: str = "",
) -> dict:
    """One normalised business row, with sentiment + category computed from its reviews."""
    reviews = reviews or []
    types = types or []
    review_text = " ".join(r["text"] for r in reviews[:5] if r.get("text"))
    sentiment, sentiment_score, opportunity = analyze_sentiment(review_text, rating)
    return {
        "name":              name,
        "address":           address,
        "phone":             phone or "",
        "phone_intl":        phone_intl or "",
        "website":           website or "",
        "email":             email or "",
        "rating":            rating,
        "review_count":      review_count,
        "status":            status,
        "google_maps_url":   map_url,  # kept for compatibility; may be an OSM link
        "map_url":           map_url,
        "is_open_now":       is_open,
        "opening_hours":     opening_hours or [],
        "location":          {"lat": lat, "lng": lng},
        "recent_reviews": [
            {**r, "text": (r.get("text") or "")[:SNIPPET_MAX_CHARS]} for r in reviews[:3]
        ],
        "sentiment":         sentiment,
        "sentiment_score":   sentiment_score,
        "opportunity":       opportunity,
        "business_category": classify_business_category(name, types, review_text),
        "types":             types,
        "place_id":          place_id,
        "source":            source,
        "is_demo":           False,
    }


# ── Google Places API (New) ───────────────────────────────────────────────────

def _google_new_error(resp: requests.Response) -> str:
    try:
        err = resp.json().get("error", {})
        return f"{err.get('status', resp.status_code)}: {err.get('message', '')}".strip()
    except ValueError:
        return f"HTTP {resp.status_code}"


def search_google_places_new(
    location_str: str,
    category: str,
    radius: int,
    lat: Optional[float],
    lng: Optional[float],
    max_results: int,
    min_rating: Optional[float],
    max_rating: Optional[float],
) -> List[dict]:
    """
    Places API (New) Text Search: one call returns phone, website, hours and
    reviews for up to 20 places, so no per-place Details round-trips.
    """
    if not GOOGLE_API_KEY:
        raise SourceError("GOOGLE_PLACES_API_KEY is not set")

    body: dict = {"textQuery": f"{category} in {location_str}", "pageSize": PLACES_NEW_PAGE_SIZE}
    if lat is not None and lng is not None:
        body["locationBias"] = {"circle": {
            "center": {"latitude": lat, "longitude": lng},
            "radius": float(min(radius, PLACES_NEW_MAX_RADIUS)),
        }}
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": GOOGLE_API_KEY,
        "X-Goog-FieldMask": PLACES_NEW_FIELD_MASK,
    }

    businesses: List[dict] = []
    for _ in range(PLACES_MAX_PAGES):
        try:
            resp = requests.post(PLACES_NEW_SEARCH_URL, json=body, headers=headers, timeout=PLACES_HTTP_TIMEOUT)
        except requests.RequestException as e:
            raise SourceError(f"network error: {e}") from e
        if resp.status_code != 200:
            raise SourceError(_google_new_error(resp))
        data = resp.json()

        for p in data.get("places", []):
            rating = p.get("rating")
            if not passes_rating(rating, min_rating, max_rating):
                continue
            hours = p.get("currentOpeningHours") or p.get("regularOpeningHours") or {}
            loc = p.get("location") or {}
            businesses.append(build_business(
                source="google",
                place_id=p.get("id", ""),
                name=(p.get("displayName") or {}).get("text", ""),
                address=p.get("formattedAddress", ""),
                phone=p.get("nationalPhoneNumber", ""),
                phone_intl=p.get("internationalPhoneNumber", ""),
                website=p.get("websiteUri", ""),
                rating=rating,
                review_count=p.get("userRatingCount"),
                status=p.get("businessStatus", "OPERATIONAL"),
                map_url=p.get("googleMapsUri", ""),
                is_open=hours.get("openNow"),
                opening_hours=hours.get("weekdayDescriptions", []),
                lat=loc.get("latitude"),
                lng=loc.get("longitude"),
                reviews=[{
                    "author":   (r.get("authorAttribution") or {}).get("displayName"),
                    "rating":   r.get("rating"),
                    "text":     (r.get("text") or r.get("originalText") or {}).get("text", ""),
                    "time_ago": r.get("relativePublishTimeDescription"),
                } for r in p.get("reviews", [])],
                types=p.get("types", []),
            ))

        token = data.get("nextPageToken")
        if not token or len(businesses) >= max_results:
            break
        body = {**body, "pageToken": token}

    return businesses[:max_results]


# ── Google Places API (legacy) ────────────────────────────────────────────────

def search_google_places(
    location_str: str,
    category: str,
    radius: int,
    lat: Optional[float],
    lng: Optional[float],
    max_results: int,
    min_rating: Optional[float],
    max_rating: Optional[float],
) -> List[dict]:
    """
    Legacy Places API in two steps:
      1. Text/Nearby Search → place IDs
      2. Place Details → phone, website, hours per place

    Raises ``SourceError`` when Google refuses the request (REQUEST_DENIED,
    OVER_QUERY_LIMIT, ...); a failed details lookup degrades that entry only.
    """
    if not GOOGLE_API_KEY:
        raise SourceError("GOOGLE_PLACES_API_KEY is not set")

    if lat is not None and lng is not None:
        search_url = PLACES_NEARBY_URL
        search_params = {"location": f"{lat},{lng}", "radius": radius, "keyword": category, "key": GOOGLE_API_KEY}
    else:
        search_url = PLACES_TEXT_SEARCH_URL
        search_params = {"query": f"{category} in {location_str}", "key": GOOGLE_API_KEY}

    all_place_ids = []
    next_page_token = None

    for _ in range(PLACES_MAX_PAGES):
        params = {"pagetoken": next_page_token, "key": GOOGLE_API_KEY} if next_page_token else dict(search_params)
        try:
            data = requests.get(search_url, params=params, timeout=PLACES_HTTP_TIMEOUT).json()
        except (requests.RequestException, ValueError) as e:
            raise SourceError(f"network error: {e}") from e

        status = data.get("status")
        if status not in ("OK", "ZERO_RESULTS"):
            # Before: this only logged and returned [], which silently became demo data.
            if all_place_ids:
                logger.warning("Places pagination stopped: %s", status)
                break
            raise SourceError(f"{status}: {data.get('error_message', '')}".strip())

        for place in data.get("results", []):
            rating = place.get("rating")
            if not passes_rating(rating, min_rating, max_rating):
                continue
            all_place_ids.append({
                "place_id": place.get("place_id"),
                "name": place.get("name"),
                "rating": rating,
                "review_count": place.get("user_ratings_total"),
                "address": place.get("formatted_address") or place.get("vicinity"),
                "types": place.get("types", []),
            })

        next_page_token = data.get("next_page_token")
        if not next_page_token or len(all_place_ids) >= max_results:
            break
        time.sleep(PLACES_PAGE_DELAY_SECONDS)  # Required delay between paginated requests

    logger.info("Found %d places via legacy text search", len(all_place_ids))

    businesses = []
    for stub in all_place_ids[:max_results]:
        try:
            details = requests.get(PLACES_DETAILS_URL, params={
                "place_id": stub["place_id"],
                "fields": PLACES_DETAILS_FIELDS,
                "key": GOOGLE_API_KEY,
            }, timeout=PLACES_HTTP_TIMEOUT).json().get("result", {})
        except Exception as e:
            logger.warning("Place details failed for %s: %s", stub.get("name"), e)
            details = {}

        loc = details.get("geometry", {}).get("location", {})
        businesses.append(build_business(
            source="google",
            place_id=stub["place_id"],
            name=details.get("name") or stub["name"],
            address=details.get("formatted_address") or stub["address"] or "",
            phone=details.get("formatted_phone_number", ""),
            phone_intl=details.get("international_phone_number", ""),
            website=details.get("website", ""),
            rating=details.get("rating") or stub["rating"],
            review_count=details.get("user_ratings_total") or stub["review_count"],
            status=details.get("business_status", "OPERATIONAL"),
            map_url=details.get("url", ""),
            is_open=is_open_now(details.get("opening_hours")),
            opening_hours=details.get("opening_hours", {}).get("weekday_text", []),
            lat=loc.get("lat"),
            lng=loc.get("lng"),
            reviews=[{
                "author":   r.get("author_name"),
                "rating":   r.get("rating"),
                "text":     r.get("text", ""),
                "time_ago": r.get("relative_time_description"),
            } for r in details.get("reviews", [])],
            types=stub["types"],
        ))

    return businesses


# ── Demo rows (opt-in only: BUSINESS_DEMO_FALLBACK=true) ──────────────────────

def generate_stub_businesses(location: str, category: str, count: int) -> List[dict]:
    """Labelled demo rows (``is_demo: True``); their phone numbers are fictitious."""
    stubs = []
    loc = location.lower()
    prefix = DEFAULT_STUB_PHONE_PREFIX
    for keys, ph in STUB_PHONE_PREFIXES:
        if any(k in loc for k in keys):
            prefix = ph
            break

    for i in range(min(count, MAX_STUB_BUSINESSES)):
        rating = round(2.0 + (i * 0.4), 1)
        sentiment, score, opp = analyze_sentiment("", rating)
        stubs.append({
            "name":            f"Demo {category.title()} Business {i+1}",
            "address":         f"{100 + i} Main St, {location}",
            "phone":           f"{prefix} {1000000 + i * 123456:07d}"[:15],
            "phone_intl":      f"{prefix} {1000000 + i * 123456:07d}"[:15],
            "website":         f"https://demo-business-{i+1}.example.com",
            "rating":          rating,
            "review_count":    50 + i * 30,
            "status":          "OPERATIONAL",
            "google_maps_url": "",
            "map_url":         "",
            "is_open_now":     True,
            "opening_hours":   ["Monday–Friday: 9:00 AM – 6:00 PM"],
            "location":        {"lat": 25.2 + i * 0.01, "lng": 55.27 + i * 0.01},
            "recent_reviews":  [],
            "sentiment":         sentiment,
            "sentiment_score":   score,
            "opportunity":       opp,
            "business_category": classify_business_category(f"Demo {category.title()}", [category]),
            "types":             [category.lower().replace(" ", "_")],
            "place_id":          f"stub_{i}",
            "source":            "demo",
            "is_demo":           True,
        })
    return stubs
