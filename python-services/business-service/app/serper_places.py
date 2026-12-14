"""Serper.dev Places: Google Maps listings (name, phone, website, rating) via a
free-tier key (2,500 queries on sign-up, no card). https://serper.dev

Used when Google Places itself is unavailable, typically because the Cloud
project has no billing account attached.
"""
import logging
from typing import List, Optional

import requests

from app.config import PLACES_HTTP_TIMEOUT, SERPER_API_KEY, SERPER_MAX_PAGES, SERPER_PLACES_URL
from app.places import SourceError, build_business, passes_rating

logger = logging.getLogger(__name__)


def _to_float(value) -> Optional[float]:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _to_int(value) -> Optional[int]:
    try:
        return int(str(value).replace(",", "")) if value is not None else None
    except (TypeError, ValueError):
        return None


def search_serper_places(
    location_str: str,
    category: str,
    max_results: int,
    min_rating: Optional[float],
    max_rating: Optional[float],
) -> List[dict]:
    """Up to ``max_results`` Google Maps listings for "<category> in <location>"."""
    if not SERPER_API_KEY:
        raise SourceError("SERPER_API_KEY is not set")

    headers = {"X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json"}
    businesses: List[dict] = []
    seen = set()

    for page in range(1, SERPER_MAX_PAGES + 1):
        try:
            resp = requests.post(
                SERPER_PLACES_URL,
                json={"q": f"{category} in {location_str}", "page": page},
                headers=headers,
                timeout=PLACES_HTTP_TIMEOUT,
            )
        except requests.RequestException as e:
            if businesses:
                break
            raise SourceError(f"network error: {e}") from e
        if resp.status_code != 200:
            if businesses:
                break
            raise SourceError(f"HTTP {resp.status_code}: {resp.text[:200]}")

        places = resp.json().get("places", [])
        if not places:
            break

        for p in places:
            key = p.get("cid") or p.get("placeId") or (p.get("title"), p.get("address"))
            if key in seen:
                continue
            seen.add(key)
            rating = _to_float(p.get("rating"))
            if not passes_rating(rating, min_rating, max_rating):
                continue
            cid = p.get("cid")
            category_name = p.get("category") or ""
            businesses.append(build_business(
                source="serper",
                place_id=f"serper_{cid or p.get('placeId') or len(seen)}",
                name=p.get("title", ""),
                address=p.get("address", ""),
                phone=p.get("phoneNumber", ""),
                website=p.get("website", ""),
                rating=rating,
                review_count=_to_int(p.get("ratingCount")),
                map_url=f"https://maps.google.com/?cid={cid}" if cid else "",
                lat=_to_float(p.get("latitude")),
                lng=_to_float(p.get("longitude")),
                types=[category_name.lower().replace(" ", "_")] if category_name else [],
            ))

        if len(businesses) >= max_results:
            break

    return businesses[:max_results]
