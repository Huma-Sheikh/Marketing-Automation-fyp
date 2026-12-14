# Business Scraper + Sentiment Service

FastAPI service on port **8003**. Finds businesses through the Google Places API, analyses their
reviews with a fine-tuned RoBERTa sentiment model and classifies them into 10 business
categories with a fine-tuned DistilBERT model.

## Models

Checkpoints from `ml-training/colab_02_sentiment_training.py` live in `model/` (override with
`MODELS_DIR`):
- `model/sentiment_roberta/` — sentiment classifier (NEGATIVE / NEUTRAL / POSITIVE)
- `model/business_category/` — category classifier; its `training_info.json` supplies the labels

Without them, sentiment falls back to the star rating and category to the Google Places `types`
mapping (default `Professional Services`).

## Data sources

1. **Google Places** (Places API (New), then legacy) is used when it answers. It needs
   `GOOGLE_PLACES_API_KEY` *and* billing enabled on that key's Cloud project; otherwise Google
   returns `REQUEST_DENIED` / `PERMISSION_DENIED` and the reason is shown in `message`.
2. Otherwise **every free source runs in parallel** and the results are merged, de-duplicated by
   business name (earlier sources win, later ones fill a missing phone / website / email):

   | Source | Key | Free allowance | Notes |
   |--------|-----|----------------|-------|
   | Serper.dev Places | `SERPER_API_KEY` | 2,500 queries | Google Maps listings, ratings |
   | HERE Discover | `HERE_API_KEY` | ~1,000 / day | phones + websites |
   | TomTom Search | `TOMTOM_API_KEY` | 2,500 / day, no card | phones + websites |
   | Geoapify Places | `GEOAPIFY_API_KEY` | 3,000 / day, no card | OSM data on reliable servers |
   | DuckDuckGo Maps | none | rate-limited | Apple Maps data; most rows have a phone |
   | OpenStreetMap | none | fair use | Overpass mirrors raced, Nominatim fallback, 1 h cache |

3. **Website enrichment**: rows with a website but no phone or email get the business's own
   homepage (and contact page) read for `tel:` / `mailto:` links, international numbers and email
   addresses. robots.txt is honoured; social and directory sites are skipped; 15 s budget.

Rows with a phone number sort first. Each response carries `source`, `sources_used`,
`source_label`, `is_demo`, `message` and `sources_tried`; each row carries `source` and, after a
merge, `sources`. Demo businesses (fictitious phone numbers, never `can_call`) are returned only
when every live source fails **and** `BUSINESS_DEMO_FALLBACK=true`.

## Code layout

```
main.py                entry point: loads models, builds FastAPI(), includes the router (uvicorn main:app)
app/config.py          every env var + constant (model paths, Places URLs/fields, limits)
app/reference_data.py  regions, default category labels, Places-type map, stub phone prefixes, opportunity text
app/schemas.py         Pydantic request models (SearchRequest, AnalyzeRequest)
app/models.py          model state + loading (eager at import)
app/classification.py  sentiment + category classification with fallbacks
app/places.py          Google Places (New + legacy) clients, shared row builder, demo generator
app/serper_places.py   Serper.dev Places client
app/osm.py             OpenStreetMap (Overpass + Nominatim) client
app/free_sources.py    TomTom, Geoapify, HERE and DuckDuckGo Maps clients
app/enrich.py          website contact enrichment + cross-source merge key
app/business.py        search / find-opportunities / analyze use cases (no FastAPI imports)
app/routes.py          thin HTTP handlers
app/errors.py          catch-all JSON 500 handler
```

## Environment variables

See `.env.example`.

| Variable | Default | Purpose |
|----------|---------|---------|
| `MODELS_DIR` | `model` | Directory containing the two checkpoints |
| `GOOGLE_PLACES_API_KEY` | `""` | Google Places key (needs billing on the Cloud project) |
| `SERPER_API_KEY` | `""` | Serper.dev key for Google Maps listings (free tier) |
| `TOMTOM_API_KEY` / `GEOAPIFY_API_KEY` / `HERE_API_KEY` | `""` | Optional free-tier sources |
| `DDG_MAPS_ENABLED` | `true` | Keyless DuckDuckGo Maps source |
| `OSM_ENABLED` | `true` | Keyless OpenStreetMap source |
| `WEBSITE_ENRICH_ENABLED` | `true` | Read missing phones/emails from business websites |
| `BUSINESS_DEMO_FALLBACK` | `false` | Labelled demo rows when every live source fails |
| `CATEGORY_MIN_CONFIDENCE` | `0.75` | Min classifier score before its category is trusted |

## Routes

| Method | Path | Body | Response |
|--------|------|------|----------|
| GET | `/health` | – | `{status, sentiment_loaded, category_model_loaded, google_api, available_regions, business_categories}` |
| GET | `/regions` | – | `{regions: [{code, label}]}` |
| POST | `/search` | `{location, category, region_code?, radius_meters=25000, min_rating?, max_rating?, max_results=20}` | `{businesses, location, category, region_code, total}` |
| POST | `/find-opportunities` | same as `/search` (defaults `max_rating=3.5`, `min_rating=1.0`) | as `/search`, sorted worst-rated first, plus `outreach_script` and `contact_info` per business |
| POST | `/analyze` | `{texts: [str], include_category=true}` (first 200 used) | `{results: [{text, sentiment, score, category, opportunity}], total}` |

Google Places failures are logged and fall back to demo data rather than failing the request.

## Run & test

```bash
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8003
```

There is no test suite yet. `from app import classification, places, business` imports the
logic without the routes; importing `main` loads both checkpoints (~750 MB).
