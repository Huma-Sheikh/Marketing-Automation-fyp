"""Service configuration: every environment variable and tunable constant in one place."""
import os

# ── Environment ───────────────────────────────────────────────────────────────
# The trained checkpoints live in model/ (singular) — see README. Overridable
# so the Docker image and a local checkout can point at different locations.
MODELS_DIR: str = os.getenv("MODELS_DIR", "model")
# Google Places API key. Optional: without it (or when Google rejects it, e.g.
# billing not enabled) search falls through to Serper and then OpenStreetMap.
GOOGLE_API_KEY: str = os.getenv("GOOGLE_PLACES_API_KEY", "").strip()
# Serper.dev key (same one leads-service uses). Its /places endpoint returns
# Google Maps listings with phone numbers; the free tier is 2,500 queries.
SERPER_API_KEY: str = os.getenv("SERPER_API_KEY", "").strip()
# More free tiers (sign up, no card needed for TomTom / Geoapify).
TOMTOM_API_KEY: str = os.getenv("TOMTOM_API_KEY", "").strip()      # 2,500 req/day
GEOAPIFY_API_KEY: str = os.getenv("GEOAPIFY_API_KEY", "").strip()  # 3,000 req/day
HERE_API_KEY: str = os.getenv("HERE_API_KEY", "").strip()          # ~1,000 req/day
# Keyless DuckDuckGo Maps (Apple Maps data). Set false if DDG starts rate-limiting.
DDG_MAPS_ENABLED: bool = os.getenv("DDG_MAPS_ENABLED", "true").lower() not in ("0", "false", "no")
# Visit each result's own website to pick up a missing phone / email.
WEBSITE_ENRICH_ENABLED: bool = os.getenv("WEBSITE_ENRICH_ENABLED", "true").lower() not in ("0", "false", "no")
# OpenStreetMap (Nominatim + Overpass): free, no key.
OSM_ENABLED: bool = os.getenv("OSM_ENABLED", "true").lower() not in ("0", "false", "no")
# Labelled "Demo ..." rows when every live source fails. Off by default: their
# phone numbers are made up and must never reach a calling campaign.
DEMO_FALLBACK: bool = os.getenv("BUSINESS_DEMO_FALLBACK", "false").lower() in ("1", "true", "yes")
# Below this softmax score we prefer the Google Places `types` mapping over the
# classifier — see classification.classify_business_category().
CATEGORY_MIN_CONFIDENCE: float = float(os.getenv("CATEGORY_MIN_CONFIDENCE", "0.75"))

# ── Model paths ───────────────────────────────────────────────────────────────
SENTIMENT_MODEL_DIR: str = os.path.join(MODELS_DIR, "sentiment_roberta")
CATEGORY_MODEL_DIR: str = os.path.join(MODELS_DIR, "business_category")
CATEGORY_INFO_FILE: str = "training_info.json"  # inside CATEGORY_MODEL_DIR

# ── Google Places API (New) — the only version new Cloud projects can enable ──
PLACES_NEW_SEARCH_URL: str = "https://places.googleapis.com/v1/places:searchText"
PLACES_NEW_FIELD_MASK: str = ",".join([
    "places.id", "places.displayName", "places.formattedAddress", "places.types",
    "places.nationalPhoneNumber", "places.internationalPhoneNumber", "places.websiteUri",
    "places.rating", "places.userRatingCount", "places.businessStatus", "places.googleMapsUri",
    "places.currentOpeningHours", "places.regularOpeningHours", "places.location",
    "places.reviews", "nextPageToken",
])
PLACES_NEW_PAGE_SIZE: int = 20
PLACES_NEW_MAX_RADIUS: float = 50000.0  # API limit for a circle location bias

# ── Serper.dev Places ─────────────────────────────────────────────────────────
SERPER_PLACES_URL: str = "https://google.serper.dev/places"
SERPER_MAX_PAGES: int = 3               # ~10 results per page, 1 credit each

# ── Other free sources ────────────────────────────────────────────────────────
TOMTOM_SEARCH_URL: str = "https://api.tomtom.com/search/2/poiSearch"
GEOAPIFY_PLACES_URL: str = "https://api.geoapify.com/v2/places"
HERE_DISCOVER_URL: str = "https://discover.search.hereapi.com/v1/discover"
FREE_SOURCES_TIMEOUT: int = 40          # all free sources run in parallel within this

# ── Website enrichment ────────────────────────────────────────────────────────
ENRICH_MAX_SITES: int = 16              # websites visited per search
ENRICH_HTTP_TIMEOUT: int = 5
ENRICH_BUDGET_SECONDS: int = 15         # whole enrichment step, all sites in parallel
ENRICH_MAX_BYTES: int = 400_000         # stop reading a homepage after this much

# ── OpenStreetMap ─────────────────────────────────────────────────────────────
NOMINATIM_URL: str = os.getenv("NOMINATIM_URL", "https://nominatim.openstreetmap.org/search")
OVERPASS_URLS: list = [u.strip() for u in os.getenv(
    "OVERPASS_URLS",
    "https://overpass-api.de/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter,"
    "https://overpass.private.coffee/api/interpreter,https://overpass.kumi.systems/api/interpreter",
).split(",") if u.strip()]
# Both services require an identifying User-Agent (usage policy).
OSM_USER_AGENT: str = "MarketingAutomation-BusinessSearch/1.0"
OSM_HTTP_TIMEOUT: int = 15             # Nominatim calls
OVERPASS_TIMEOUT: int = 12             # mirrors raced in parallel; a healthy one answers a bbox query in a few s
NOMINATIM_MAX_TAG_QUERIES: int = 3     # 1 req/s policy: keep the fallback to a few calls
OSM_CACHE_TTL_SECONDS: int = 3600      # repeat searches skip the public servers
OSM_MAX_RADIUS: int = 30000             # keep Overpass queries fast and polite

# ── Google Places API (legacy) ────────────────────────────────────────────────
PLACES_NEARBY_URL: str = "https://maps.googleapis.com/maps/api/place/nearbysearch/json"
PLACES_TEXT_SEARCH_URL: str = "https://maps.googleapis.com/maps/api/place/textsearch/json"
PLACES_DETAILS_URL: str = "https://maps.googleapis.com/maps/api/place/details/json"
# Fields to fetch (each costs API credits — only fetch what you need)
PLACES_DETAILS_FIELDS: str = (
    "name,rating,user_ratings_total,formatted_address,formatted_phone_number,"
    "international_phone_number,website,opening_hours,business_status,url,reviews,geometry"
)
PLACES_HTTP_TIMEOUT: int = 10        # seconds per Places request
PLACES_MAX_PAGES: int = 3            # Google returns at most 3 pages (60 results)
PLACES_PAGE_DELAY_SECONDS: int = 2   # required delay before a next_page_token is valid

# ── Inference / response limits ───────────────────────────────────────────────
MODEL_MAX_CHARS: int = 512           # text characters fed to either classifier
DEFAULT_CATEGORY: str = "Professional Services"
ANALYZE_MAX_TEXTS: int = 200         # /analyze cap, to avoid timeouts
SNIPPET_MAX_CHARS: int = 200         # review / echoed-text truncation in responses
MAX_STUB_BUSINESSES: int = 8
OPPORTUNITY_MAX_RATING: float = 3.5  # /find-opportunities default max_rating
OPPORTUNITY_MIN_RATING: float = 1.0  # /find-opportunities default min_rating
