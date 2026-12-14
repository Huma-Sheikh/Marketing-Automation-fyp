"""Use-case logic behind the routes (no FastAPI imports): search, opportunities, batch analysis."""
import logging
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FuturesTimeout
from typing import Callable, Dict, List, Optional, Tuple

from app import enrich, free_sources, osm, places, serper_places
from app.classification import analyze_sentiment, category_from_types, classify_business_category
from app.config import (
    ANALYZE_MAX_TEXTS,
    DDG_MAPS_ENABLED,
    DEMO_FALLBACK,
    FREE_SOURCES_TIMEOUT,
    GEOAPIFY_API_KEY,
    GOOGLE_API_KEY,
    HERE_API_KEY,
    OPPORTUNITY_MAX_RATING,
    OPPORTUNITY_MIN_RATING,
    OSM_ENABLED,
    SERPER_API_KEY,
    SNIPPET_MAX_CHARS,
    TOMTOM_API_KEY,
    WEBSITE_ENRICH_ENABLED,
)
from app.places import SourceError, generate_stub_businesses
from app.reference_data import REGIONS
from app.schemas import AnalyzeRequest, SearchRequest

logger = logging.getLogger(__name__)

SOURCE_LABELS = {
    "google": "Google Places",
    "serper": "Google Maps via Serper.dev",
    "here": "HERE",
    "tomtom": "TomTom",
    "geoapify": "Geoapify",
    "duckduckgo": "DuckDuckGo Maps",
    "openstreetmap": "OpenStreetMap",
    "demo": "demo data",
}


def resolve_region(request: SearchRequest) -> Optional[dict]:
    """Return the REGIONS preset named by ``region_code`` (preferred) or ``location``, if any."""
    if request.region_code and request.region_code in REGIONS:
        return REGIONS[request.region_code]
    if request.location in REGIONS:
        return REGIONS[request.location]
    return None


def _google(a: dict) -> List[dict]:
    """Places API (New) first (the only one new projects can enable), then legacy."""
    try:
        return places.search_google_places_new(**a)
    except SourceError as new_err:
        try:
            return places.search_google_places(**a)
        except SourceError as legacy_err:
            raise SourceError(f"Places API (New) {new_err}; legacy Places API {legacy_err}") from legacy_err


def _point(a: dict) -> Tuple[float, float]:
    """Search centre: the region preset, else a (cached) Nominatim geocode."""
    if a["lat"] is not None and a["lng"] is not None:
        return a["lat"], a["lng"]
    return osm.geocode(a["location_str"])


def _radius(a: dict) -> int:
    return max(1000, min(int(a["radius"] or 25000), 50000))


def _want(a: dict) -> int:
    """Over-fetch: rows without a phone are sorted last and trimmed."""
    return a["max_results"] * 2


def _free_sources() -> List[Tuple[str, bool, Callable[[dict], List[dict]]]]:
    """(name, configured, fetch) for every free source, in merge-priority order."""
    return [
        ("serper", bool(SERPER_API_KEY), lambda a: serper_places.search_serper_places(
            a["location_str"], a["category"], _want(a), a["min_rating"], a["max_rating"])),
        ("here", bool(HERE_API_KEY), lambda a: free_sources.search_here(
            a["category"], *_point(a), _want(a))),
        ("tomtom", bool(TOMTOM_API_KEY), lambda a: free_sources.search_tomtom(
            a["category"], *_point(a), _radius(a), _want(a))),
        ("geoapify", bool(GEOAPIFY_API_KEY), lambda a: free_sources.search_geoapify(
            a["category"], *_point(a), _radius(a), _want(a))),
        ("duckduckgo", DDG_MAPS_ENABLED, lambda a: free_sources.search_duckduckgo_maps(
            a["category"], a["location_str"], _want(a))),
        ("openstreetmap", OSM_ENABLED, lambda a: osm.search_openstreetmap(
            a["location_str"], a["category"], a["radius"], a["lat"], a["lng"], _want(a))),
    ]


def _attempt(name: str, fetch: Callable[[dict], List[dict]], args: dict) -> Tuple[List[dict], dict]:
    """Run one source; never raises. Returns (rows, attempt record)."""
    try:
        rows = fetch(args)
        return rows, {"source": name, "ok": True, "count": len(rows)}
    except SourceError as e:
        logger.warning("%s unavailable: %s", SOURCE_LABELS[name], e)
        return [], {"source": name, "ok": False, "count": 0, "error": str(e)}
    except Exception as e:  # never let one source's bug hide the others
        logger.exception("%s failed unexpectedly", SOURCE_LABELS[name])
        return [], {"source": name, "ok": False, "count": 0, "error": f"{type(e).__name__}: {e}"}


def _merge(results: List[Tuple[str, List[dict]]]) -> List[dict]:
    """
    One row per business across sources. Earlier (richer) sources win; later
    ones fill in a missing phone / website / email / rating.
    """
    merged: Dict[str, dict] = {}
    for _name, rows in results:
        for row in rows:
            key = enrich.merge_key(row)
            if not key:
                continue
            if key not in merged:
                merged[key] = {**row, "sources": [row["source"]]}
                continue
            base = merged[key]
            if row["source"] not in base["sources"]:
                base["sources"].append(row["source"])
            for field in ("phone", "phone_intl", "website", "email", "address", "rating", "review_count"):
                if not base.get(field) and row.get(field):
                    base[field] = row[field]
    return list(merged.values())


def _explain(used: List[str], attempts: List[dict]) -> str:
    """Human-readable note on where results came from and why other sources were skipped."""
    failed = [f"{SOURCE_LABELS[a['source']]}: {a['error']}" for a in attempts if a.get("error")]
    notes = []
    if failed:
        notes.append("Unavailable: " + " | ".join(failed) + ".")
    if "demo" in used:
        notes.append("These are DEMO businesses with fictitious phone numbers. Do not call them.")
    elif not used:
        notes.append("No businesses found from any live source for this search.")
    elif "google" not in used:
        missing = [SOURCE_LABELS[n] for n, on, _ in _free_sources() if not on]
        if missing:
            notes.append("More free sources can be switched on with a key: " + ", ".join(missing) + ".")
    return " ".join(notes)


def _run_free_sources(args: dict) -> Tuple[List[dict], List[str], List[dict]]:
    """All configured free sources in parallel -> (merged rows, sources used, attempts)."""
    enabled = [(n, f) for n, on, f in _free_sources() if on]
    if not enabled:
        return [], [], []
    attempts: List[dict] = []
    results: List[Tuple[str, List[dict]]] = []
    pool = ThreadPoolExecutor(max_workers=len(enabled))
    try:
        futures = [(n, pool.submit(_attempt, n, f, args)) for n, f in enabled]
        for name, fut in futures:
            try:
                rows, record = fut.result(timeout=FREE_SOURCES_TIMEOUT)
            except FuturesTimeout:
                rows, record = [], {"source": name, "ok": False, "count": 0, "error": "timed out"}
            attempts.append(record)
            results.append((name, rows))
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return _merge(results), [n for n, rows in results if rows], attempts


async def search_businesses(request: SearchRequest) -> dict:
    """
    Google Places when it works; otherwise every configured free source in
    parallel (Serper, HERE, TomTom, Geoapify, DuckDuckGo Maps, OpenStreetMap),
    merged and de-duplicated, then missing phones/emails filled from each
    business's own website. Demo rows only with ``BUSINESS_DEMO_FALLBACK=true``.
    """
    region_info = resolve_region(request)
    location_str = region_info["location"] if region_info else request.location
    args = dict(
        location_str=location_str,
        category=request.category,
        radius=request.radius_meters,
        lat=region_info["lat"] if region_info else None,
        lng=region_info["lng"] if region_info else None,
        max_results=request.max_results,
        min_rating=request.min_rating,
        max_rating=request.max_rating,
    )

    attempts: List[dict] = []
    businesses: List[dict] = []
    used: List[str] = []

    if GOOGLE_API_KEY:
        rows, record = _attempt("google", _google, args)
        attempts.append(record)
        if rows:
            businesses, used = rows, ["google"]

    if not businesses:
        businesses, used, free_attempts = _run_free_sources(args)
        attempts += free_attempts
        # Free listings often lack usable types; the user's own search term is
        # then a better category signal than the name-only classifier.
        searched_type = request.category.lower().strip().replace(" ", "_")
        for biz in businesses:
            if not category_from_types(biz.get("types", [])):
                biz["business_category"] = classify_business_category(
                    biz["name"], biz.get("types", []) + [searched_type])
        if businesses and WEBSITE_ENRICH_ENABLED:
            try:
                enrich.enrich_from_websites(businesses)
            except Exception:
                logger.exception("website enrichment failed")
        # Callable first, then reachable by email, then by website.
        businesses.sort(key=lambda b: (not (b.get("phone") or b.get("phone_intl")),
                                       not b.get("email"), not b.get("website")))
        businesses = businesses[:request.max_results]

    if not businesses and DEMO_FALLBACK:
        businesses = generate_stub_businesses(location_str, request.category, request.max_results)
        used = ["demo"]

    primary = used[0] if used else "none"
    return {
        "businesses": businesses,
        "location": location_str,
        "category": request.category,
        "region_code": request.region_code,
        "total": len(businesses),
        "source": primary,
        "sources_used": used,
        "source_label": " + ".join(SOURCE_LABELS[u] for u in used) if used else "none",
        "is_demo": primary == "demo",
        "message": _explain(used, attempts),
        "sources_tried": attempts,
    }


async def find_opportunities(request: SearchRequest) -> dict:
    """Search for poorly-rated businesses, worst first, with an outreach script for each."""
    request.max_rating = request.max_rating or OPPORTUNITY_MAX_RATING
    request.min_rating = request.min_rating or OPPORTUNITY_MIN_RATING
    result = await search_businesses(request)

    # Sort by rating ascending (worst first = best opportunities)
    result["businesses"].sort(key=lambda x: (x.get("rating") or 5))

    # Add outreach suggestion for each
    for biz in result["businesses"]:
        phone = biz.get("phone") or biz.get("phone_intl") or "No phone available"
        if biz.get("rating") is not None:
            hook = (f"I noticed your business has {biz.get('review_count') or 'a number of'} reviews "
                    f"with an average of {biz['rating']} stars. I help businesses like yours "
                    f"improve their online reputation and attract more customers.")
        else:
            hook = ("I was looking at businesses in your area online and noticed you have very "
                    "little review presence. I help businesses like yours get found and attract "
                    "more customers.")
        biz["outreach_script"] = (
            f"Hi, I'm calling for {biz['name']}. {hook} Can I take 2 minutes to show you how?"
        )
        biz["contact_info"] = {
            "phone": phone,
            "website": biz.get("website", ""),
            # Demo numbers are fictitious and may belong to real people.
            "can_call": bool(biz.get("phone") or biz.get("phone_intl")) and not biz.get("is_demo"),
        }

    return result


def analyze_texts(request: AnalyzeRequest) -> dict:
    """Sentiment (+ optional category) for up to ANALYZE_MAX_TEXTS text snippets."""
    results = []
    for text in request.texts[:ANALYZE_MAX_TEXTS]:
        sentiment, score, opportunity = analyze_sentiment(text, None)
        category = ""
        if request.include_category:
            category = classify_business_category("", [], text)
        results.append({
            "text":        text[:SNIPPET_MAX_CHARS],
            "sentiment":   sentiment,
            "score":       score,
            "category":    category,
            "opportunity": opportunity,
        })
    return {"results": results, "total": len(results)}
