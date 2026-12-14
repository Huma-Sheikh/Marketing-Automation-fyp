"""
Unit + integration tests for the business scraper + sentiment service.
Runs entirely in stub mode (no Google API key, no trained models required).
Run: pytest python-services/business-service/test_main.py -v
"""

import pytest
from fastapi.testclient import TestClient

import main  # noqa: F401  (builds the app and runs load_models)
from app import business, classification, enrich, free_sources, models, osm, places, serper_places
from app.reference_data import REGIONS

# Force stub mode regardless of what is installed or present in model/.
models.sentiment_model = None
models.category_model = None

client = TestClient(main.app)


@pytest.fixture(autouse=True)
def offline_sources(monkeypatch):
    """Never reach any real source from tests; demo rows on unless a test turns them off."""
    for key in ("GOOGLE_API_KEY", "SERPER_API_KEY", "HERE_API_KEY", "TOMTOM_API_KEY", "GEOAPIFY_API_KEY"):
        monkeypatch.setattr(business, key, "")
    monkeypatch.setattr(business, "OSM_ENABLED", False)
    monkeypatch.setattr(business, "DDG_MAPS_ENABLED", False)
    monkeypatch.setattr(business, "WEBSITE_ENRICH_ENABLED", False)
    monkeypatch.setattr(business, "DEMO_FALLBACK", True)


class FakePipeline:
    """Stands in for a transformers text-classification pipeline."""

    def __init__(self, label, score=0.99, fail=False):
        self.label, self.score, self.fail = label, score, fail

    def __call__(self, text):
        if self.fail:
            raise RuntimeError("boom")
        return [{"label": self.label, "score": self.score}]


# ─── /health and /regions ─────────────────────────────────────────────────────

class TestHealth:
    def test_returns_200(self):
        assert client.get("/health").status_code == 200

    def test_reports_stub_state(self):
        body = client.get("/health").json()
        assert body["status"] == "ok"
        assert body["sentiment_loaded"] is False
        assert body["category_model_loaded"] is False
        assert body["google_api"] in (True, False)

    def test_lists_regions_and_categories(self):
        body = client.get("/health").json()
        assert "ae-dubai" in body["available_regions"]
        assert len(body["business_categories"]) == 10


class TestRegions:
    def test_every_region_has_code_and_label(self):
        regions = client.get("/regions").json()["regions"]
        assert len(regions) == len(REGIONS)
        for r in regions:
            assert r["code"] in REGIONS
            assert r["label"] == REGIONS[r["code"]]["label"]


# ─── /search ──────────────────────────────────────────────────────────────────

class TestSearch:
    def test_stub_results_for_free_text_location(self):
        resp = client.post("/search", json={"location": "Dubai", "category": "restaurant", "max_results": 3})
        assert resp.status_code == 200
        body = resp.json()
        assert body["total"] == 3
        assert body["location"] == "Dubai"
        assert body["businesses"][0]["phone"].startswith("+971")

    def test_region_code_resolves_location(self):
        body = client.post("/search", json={"location": "x", "category": "dentist", "region_code": "ae-dubai"}).json()
        assert body["location"] == REGIONS["ae-dubai"]["location"]
        assert body["region_code"] == "ae-dubai"

    def test_location_may_itself_be_a_region_code(self):
        body = client.post("/search", json={"location": "qa-doha", "category": "cafe"}).json()
        assert body["location"] == REGIONS["qa-doha"]["location"]

    def test_stub_count_is_capped(self):
        body = client.post("/search", json={"location": "London", "category": "gym", "max_results": 100}).json()
        assert body["total"] == 8

    def test_stub_business_shape(self):
        biz = client.post("/search", json={"location": "Dubai", "category": "restaurant", "max_results": 1}).json()["businesses"][0]
        for key in ("name", "phone", "rating", "review_count", "sentiment", "sentiment_score",
                    "opportunity", "business_category", "place_id"):
            assert key in biz
        assert biz["business_category"] == "Food & Beverage"

    def test_missing_required_field_is_422(self):
        assert client.post("/search", json={"location": "Dubai"}).status_code == 422

    def test_places_failure_falls_back_to_stub(self, monkeypatch):
        def explode(**kwargs):
            raise places.SourceError("REQUEST_DENIED: billing")
        monkeypatch.setattr(business, "GOOGLE_API_KEY", "fake-key")
        monkeypatch.setattr(places, "search_google_places_new", explode)
        monkeypatch.setattr(places, "search_google_places", explode)
        body = client.post("/search", json={"location": "Dubai", "category": "bank", "max_results": 2}).json()
        assert body["total"] == 2
        assert body["businesses"][0]["place_id"].startswith("stub_")
        assert body["source"] == "demo" and body["is_demo"] is True
        assert "REQUEST_DENIED" in body["message"]

    def test_demo_rows_are_labelled(self):
        body = client.post("/search", json={"location": "Dubai", "category": "gym", "max_results": 1}).json()
        assert body["businesses"][0]["is_demo"] is True
        assert "DEMO" in body["message"]


# ─── Live source chain ────────────────────────────────────────────────────────

def _row(name, source, phone="+971 4 000 0000"):
    return places.build_business(source=source, place_id=f"{source}_1", name=name, phone=phone)


class TestSourceChain:
    def test_no_demo_by_default_when_everything_fails(self, monkeypatch):
        monkeypatch.setattr(business, "DEMO_FALLBACK", False)
        body = client.post("/search", json={"location": "Dubai", "category": "gym"}).json()
        assert body["total"] == 0
        assert body["source"] == "none" and body["is_demo"] is False

    def test_google_failure_falls_through_to_osm(self, monkeypatch):
        def denied(**kwargs):
            raise places.SourceError("REQUEST_DENIED: You must enable Billing")
        monkeypatch.setattr(business, "GOOGLE_API_KEY", "fake-key")
        monkeypatch.setattr(business, "OSM_ENABLED", True)
        monkeypatch.setattr(places, "search_google_places_new", denied)
        monkeypatch.setattr(places, "search_google_places", denied)
        monkeypatch.setattr(osm, "search_openstreetmap", lambda *a: [_row("Real Gym", "openstreetmap")])
        body = client.post("/search", json={"location": "Dubai", "category": "gym"}).json()
        assert body["source"] == "openstreetmap"
        assert body["businesses"][0]["name"] == "Real Gym"
        assert "Billing" in body["message"]
        tried = {a["source"]: a for a in body["sources_tried"]}
        assert tried["google"]["ok"] is False and tried["openstreetmap"]["count"] == 1

    def test_google_new_tried_before_legacy(self, monkeypatch):
        monkeypatch.setattr(business, "GOOGLE_API_KEY", "fake-key")
        monkeypatch.setattr(places, "search_google_places_new", lambda **k: [_row("From New", "google")])
        monkeypatch.setattr(places, "search_google_places", lambda **k: pytest.fail("legacy should not run"))
        body = client.post("/search", json={"location": "Dubai", "category": "gym"}).json()
        assert body["source"] == "google" and body["businesses"][0]["name"] == "From New"

    def test_free_sources_are_merged(self, monkeypatch):
        monkeypatch.setattr(business, "SERPER_API_KEY", "k")
        monkeypatch.setattr(business, "OSM_ENABLED", True)
        monkeypatch.setattr(serper_places, "search_serper_places",
                            lambda *a: [_row("Maps Gym", "serper", phone="")])
        osm_rows = [
            {**_row("Maps  GYM", "openstreetmap", phone="+971 4 555"), "website": "https://mapsgym.ae"},
            _row("Other Gym", "openstreetmap"),
        ]
        monkeypatch.setattr(osm, "search_openstreetmap", lambda *a: osm_rows)
        body = client.post("/search", json={"location": "Dubai", "category": "gym"}).json()
        assert body["source"] == "serper"
        assert body["sources_used"] == ["serper", "openstreetmap"]
        assert body["total"] == 2  # "Maps Gym" de-duplicated across sources
        maps = next(b for b in body["businesses"] if b["name"] == "Maps Gym")
        assert maps["phone"] == "+971 4 555" and maps["website"] == "https://mapsgym.ae"
        assert maps["sources"] == ["serper", "openstreetmap"]

    def test_all_free_sources_run(self, monkeypatch):
        for key in ("HERE_API_KEY", "TOMTOM_API_KEY", "GEOAPIFY_API_KEY"):
            monkeypatch.setattr(business, key, "k")
        monkeypatch.setattr(business, "DDG_MAPS_ENABLED", True)
        monkeypatch.setattr(free_sources, "search_here", lambda *a: [_row("H", "here")])
        monkeypatch.setattr(free_sources, "search_tomtom", lambda *a: [_row("T", "tomtom")])
        monkeypatch.setattr(free_sources, "search_geoapify", lambda *a: [_row("G", "geoapify")])
        monkeypatch.setattr(free_sources, "search_duckduckgo_maps", lambda *a: [_row("D", "duckduckgo")])
        body = client.post("/search", json={"location": "qa-doha", "category": "gym"}).json()
        assert set(body["sources_used"]) == {"here", "tomtom", "geoapify", "duckduckgo"}
        assert body["total"] == 4

    def test_one_free_source_failing_does_not_hide_others(self, monkeypatch):
        monkeypatch.setattr(business, "TOMTOM_API_KEY", "k")
        monkeypatch.setattr(business, "OSM_ENABLED", True)
        def boom(*a):
            raise places.SourceError("TomTom HTTP 403")
        monkeypatch.setattr(free_sources, "search_tomtom", boom)
        monkeypatch.setattr(osm, "search_openstreetmap", lambda *a: [_row("OSM Gym", "openstreetmap")])
        body = client.post("/search", json={"location": "qa-doha", "category": "gym"}).json()
        assert body["source"] == "openstreetmap" and "TomTom HTTP 403" in body["message"]

    def test_rows_with_phone_sorted_first(self, monkeypatch):
        monkeypatch.setattr(business, "OSM_ENABLED", True)
        monkeypatch.setattr(osm, "search_openstreetmap",
                            lambda *a: [_row("No Phone", "openstreetmap", phone=""), _row("Phone", "openstreetmap")])
        names = [b["name"] for b in client.post("/search", json={"location": "x", "category": "gym"}).json()["businesses"]]
        assert names == ["Phone", "No Phone"]

    def test_empty_source_moves_on(self, monkeypatch):
        monkeypatch.setattr(business, "SERPER_API_KEY", "k")
        monkeypatch.setattr(business, "OSM_ENABLED", True)
        monkeypatch.setattr(serper_places, "search_serper_places", lambda *a: [])
        monkeypatch.setattr(osm, "search_openstreetmap", lambda *a: [_row("OSM Gym", "openstreetmap")])
        assert client.post("/search", json={"location": "Dubai", "category": "gym"}).json()["source"] == "openstreetmap"

    def test_unrated_business_gets_sensible_script(self, monkeypatch):
        monkeypatch.setattr(business, "OSM_ENABLED", True)
        monkeypatch.setattr(osm, "search_openstreetmap", lambda *a: [_row("OSM Gym", "openstreetmap")])
        b = client.post("/find-opportunities", json={"location": "Dubai", "category": "gym"}).json()["businesses"][0]
        assert "None" not in b["outreach_script"]
        assert b["contact_info"]["can_call"] is True

    def test_demo_rows_are_never_callable(self):
        body = client.post("/find-opportunities", json={"location": "Dubai", "category": "gym", "max_results": 2}).json()
        assert all(b["contact_info"]["can_call"] is False for b in body["businesses"])


class FakeResponse:
    def __init__(self, payload, status=200):
        self._payload, self.status_code, self.text = payload, status, str(payload)

    def json(self):
        return self._payload

    def raise_for_status(self):
        pass


class TestGooglePlacesNew:
    def test_parses_places(self, monkeypatch):
        monkeypatch.setattr(places, "GOOGLE_API_KEY", "k")
        payload = {"places": [{
            "id": "abc", "displayName": {"text": "Smile Dental"}, "formattedAddress": "1 Road",
            "nationalPhoneNumber": "042 111", "internationalPhoneNumber": "+92 42 111",
            "websiteUri": "https://smile.pk", "rating": 2.5, "userRatingCount": 40,
            "types": ["dentist"], "location": {"latitude": 31.5, "longitude": 74.3},
            "currentOpeningHours": {"openNow": True, "weekdayDescriptions": ["Mon: 9-5"]},
            "reviews": [{"rating": 1, "text": {"text": "Bad"}, "authorAttribution": {"displayName": "A"}}],
        }]}
        monkeypatch.setattr(places.requests, "post", lambda *a, **k: FakeResponse(payload))
        [b] = places.search_google_places_new("Lahore", "dentist", 30000, 31.5, 74.3, 5, None, None)
        assert b["name"] == "Smile Dental" and b["phone_intl"] == "+92 42 111"
        assert b["is_open_now"] is True and b["recent_reviews"][0]["text"] == "Bad"
        assert b["business_category"] == "Healthcare & Wellness" and b["source"] == "google"

    def test_permission_denied_raises(self, monkeypatch):
        monkeypatch.setattr(places, "GOOGLE_API_KEY", "k")
        err = {"error": {"status": "PERMISSION_DENIED", "message": "nope"}}
        monkeypatch.setattr(places.requests, "post", lambda *a, **k: FakeResponse(err, 403))
        with pytest.raises(places.SourceError, match="PERMISSION_DENIED"):
            places.search_google_places_new("Lahore", "dentist", 30000, None, None, 5, None, None)

    def test_legacy_request_denied_raises(self, monkeypatch):
        monkeypatch.setattr(places, "GOOGLE_API_KEY", "k")
        denied = {"status": "REQUEST_DENIED", "error_message": "enable Billing"}
        monkeypatch.setattr(places.requests, "get", lambda *a, **k: FakeResponse(denied))
        with pytest.raises(places.SourceError, match="Billing"):
            places.search_google_places("Lahore", "dentist", 30000, None, None, 5, None, None)


class TestSerperPlaces:
    def test_parses_and_filters(self, monkeypatch):
        monkeypatch.setattr(serper_places, "SERPER_API_KEY", "k")
        page = {"places": [
            {"title": "Low", "address": "A", "rating": 2.1, "ratingCount": "1,204", "phoneNumber": "0300",
             "category": "Gym", "cid": "1"},
            {"title": "High", "rating": 4.9, "cid": "2"},
        ]}
        calls = []
        monkeypatch.setattr(serper_places.requests, "post",
                            lambda *a, **k: calls.append(k) or FakeResponse(page if len(calls) == 1 else {"places": []}))
        rows = serper_places.search_serper_places("Dubai", "gym", 10, None, 3.5)
        assert [r["name"] for r in rows] == ["Low"]
        assert rows[0]["review_count"] == 1204 and rows[0]["business_category"] == "Healthcare & Wellness"
        assert calls[0]["json"]["q"] == "gym in Dubai"


class TestOpenStreetMap:
    def test_query_uses_category_tags(self):
        q = osm.build_query("Dentist", (1, 2, 3, 4), 50)
        assert '"amenity"~"^(dentist)$"' in q and "(1,2,3,4)" in q

    def test_unknown_category_cannot_inject(self):
        q = osm.build_query('drones"];out;', (1, 2, 3, 4), 50)
        assert '"name"~"dronesout",i' in q

    def test_rows_dedupe_and_phone_first(self, monkeypatch):
        elements = [
            {"type": "node", "id": 1, "lat": 1, "lon": 2, "tags": {"name": "No Phone Gym", "leisure": "fitness_centre"}},
            {"type": "node", "id": 2, "lat": 1, "lon": 2, "tags": {"name": "Iron Gym", "leisure": "fitness_centre"}},
            {"type": "way", "id": 3, "center": {"lat": 1, "lon": 2},
             "tags": {"name": "Iron Gym", "phone": "+971 4 123; +971 4 456", "leisure": "fitness_centre"}},
            {"type": "node", "id": 4, "lat": 1, "lon": 2, "tags": {"amenity": "gym"}},  # unnamed: dropped
        ]
        monkeypatch.setattr(osm, "_fetch_elements", lambda *a: elements)
        rows = osm.search_openstreetmap("Dubai", "gym", 30000, 25.2, 55.3, 10)
        assert [r["name"] for r in rows] == ["Iron Gym", "No Phone Gym"]
        assert rows[0]["phone"] == "+971 4 123" and rows[0]["phone_intl"] == "+971 4 123"
        assert rows[0]["business_category"] == "Healthcare & Wellness"
        assert rows[0]["map_url"] == "https://www.openstreetmap.org/way/3"

    def test_overpass_failure_uses_nominatim(self, monkeypatch):
        osm._cache.clear()
        def down(query):
            raise places.SourceError("Overpass: timed out")
        monkeypatch.setattr(osm, "_run_overpass", down)
        monkeypatch.setattr(osm, "_nominatim", lambda params: [{
            "osm_type": "node", "osm_id": 9, "lat": "25.1", "lon": "55.2", "name": "Fit Club",
            "category": "leisure", "type": "fitness_centre", "extratags": {"phone": "+971 50 1"},
            "address": {"road": "Beach Rd"},
        }])
        [row] = osm.search_openstreetmap("Dubai", "gym", 30000, 25.2, 55.3, 5)
        assert row["name"] == "Fit Club" and row["address"] == "Beach Rd"


# ─── /find-opportunities ──────────────────────────────────────────────────────

class TestFindOpportunities:
    def test_sorted_worst_first_with_outreach(self):
        body = client.post("/find-opportunities", json={"location": "Dubai", "category": "restaurant", "max_results": 5}).json()
        ratings = [b["rating"] for b in body["businesses"]]
        assert ratings == sorted(ratings)
        for b in body["businesses"]:
            assert b["name"] in b["outreach_script"]
            assert b["contact_info"]["can_call"] is False  # demo numbers are fictitious


# ─── /analyze ─────────────────────────────────────────────────────────────────

class TestAnalyze:
    def test_returns_one_result_per_text(self):
        body = client.post("/analyze", json={"texts": ["Great!", "Awful."]}).json()
        assert body["total"] == 2
        assert {r["text"] for r in body["results"]} == {"Great!", "Awful."}

    def test_without_models_sentiment_is_neutral(self):
        r = client.post("/analyze", json={"texts": ["anything"]}).json()["results"][0]
        assert r["sentiment"] == "NEUTRAL"
        assert r["category"] == "Professional Services"

    def test_category_can_be_skipped(self):
        r = client.post("/analyze", json={"texts": ["x"], "include_category": False}).json()["results"][0]
        assert r["category"] == ""

    def test_long_text_is_truncated(self):
        r = client.post("/analyze", json={"texts": ["a" * 1000]}).json()["results"][0]
        assert len(r["text"]) == 200

    def test_text_count_is_capped(self):
        assert client.post("/analyze", json={"texts": ["t"] * 250}).json()["total"] == 200


# ─── classification (pure functions) ─────────────────────────────────────────

class TestRatingToSentiment:
    @pytest.mark.parametrize("rating,label", [(None, "NEUTRAL"), (1.0, "NEGATIVE"), (3.5, "NEUTRAL"), (4.5, "POSITIVE")])
    def test_bands(self, rating, label):
        assert classification.rating_to_sentiment(rating)[0] == label


class TestAnalyzeSentimentWithModel:
    @pytest.mark.parametrize("raw,expected", [("LABEL_0", "NEGATIVE"), ("LABEL_2", "POSITIVE"),
                                              ("positive", "POSITIVE"), ("LABEL_1", "NEUTRAL")])
    def test_label_normalisation(self, monkeypatch, raw, expected):
        monkeypatch.setattr(models, "sentiment_model", FakePipeline(raw))
        assert classification.analyze_sentiment("some review", None)[0] == expected

    def test_model_failure_uses_rating(self, monkeypatch):
        monkeypatch.setattr(models, "sentiment_model", FakePipeline("x", fail=True))
        assert classification.analyze_sentiment("text", 1.0)[0] == "NEGATIVE"


class TestCategory:
    def test_types_win_over_model(self, monkeypatch):
        monkeypatch.setattr(models, "category_model", FakePipeline("LABEL_0"))
        assert classification.classify_business_category("Smile", ["dentist"]) == "Healthcare & Wellness"

    def test_generic_types_have_no_signal(self):
        assert classification.category_from_types(["point_of_interest", "establishment"]) is None

    def test_confident_model_used_when_no_types(self, monkeypatch):
        monkeypatch.setattr(models, "category_model", FakePipeline("LABEL_3", score=0.9))
        assert classification.classify_business_category("Acme", []) == models.business_categories[3]

    def test_unconfident_model_falls_back(self, monkeypatch):
        monkeypatch.setattr(models, "category_model", FakePipeline("LABEL_3", score=0.1))
        assert classification.classify_business_category("Acme", []) == "Professional Services"


# ─── Other free sources ───────────────────────────────────────────────────────

class TestFreeSourceParsers:
    def test_tomtom(self, monkeypatch):
        monkeypatch.setattr(free_sources, "TOMTOM_API_KEY", "k")
        payload = {"results": [{"id": "t1", "poi": {"name": "Iron Gym", "phone": "+971 4 111",
                                                    "url": "irongym.ae", "categories": ["fitness club"]},
                                "address": {"freeformAddress": "Marina, Dubai"},
                                "position": {"lat": 25.1, "lon": 55.1}}]}
        seen = {}
        def fake_get(url, params=None, **k):
            seen.update(url=url, params=params)
            return FakeResponse(payload)
        monkeypatch.setattr(free_sources.requests, "get", fake_get)
        [r] = free_sources.search_tomtom("gym", 25.2, 55.3, 30000, 10)
        assert r["name"] == "Iron Gym" and r["phone_intl"] == "+971 4 111"
        assert r["website"] == "http://irongym.ae" and r["source"] == "tomtom"
        assert seen["url"].endswith("/gym.json") and seen["params"]["lat"] == 25.2

    def test_geoapify(self, monkeypatch):
        monkeypatch.setattr(free_sources, "GEOAPIFY_API_KEY", "k")
        payload = {"features": [
            {"properties": {"name": "Smile Dental", "formatted": "1 Road, Lahore", "lat": 31.5, "lon": 74.3,
                            "place_id": "p1", "website": "https://smile.pk", "categories": ["healthcare.dentist"],
                            "datasource": {"raw": {"phone": "+92 42 111; +92 42 222"}}}},
            {"properties": {"lat": 1, "lon": 2}},  # unnamed: dropped
        ]}
        seen = {}
        monkeypatch.setattr(free_sources.requests, "get",
                            lambda url, params=None, **k: seen.update(params) or FakeResponse(payload))
        [r] = free_sources.search_geoapify("dentist", 31.5, 74.3, 30000, 10)
        assert r["phone"] == "+92 42 111" and r["business_category"] == "Healthcare & Wellness"
        assert seen["categories"] == "healthcare.dentist" and seen["filter"] == "circle:74.3,31.5,30000"

    def test_geoapify_unknown_category(self, monkeypatch):
        monkeypatch.setattr(free_sources, "GEOAPIFY_API_KEY", "k")
        with pytest.raises(places.SourceError):
            free_sources.search_geoapify("drone racing", 1, 2, 1000, 5)

    def test_here(self, monkeypatch):
        monkeypatch.setattr(free_sources, "HERE_API_KEY", "k")
        payload = {"items": [{"id": "h1", "title": "Doha Fit", "address": {"label": "West Bay"},
                              "position": {"lat": 25.3, "lng": 51.5},
                              "contacts": [{"phone": [{"value": "+974 4000 0000"}], "www": [{"value": "https://dohafit.qa"}]}],
                              "categories": [{"name": "Fitness Center"}]}]}
        monkeypatch.setattr(free_sources.requests, "get", lambda *a, **k: FakeResponse(payload))
        [r] = free_sources.search_here("gym", 25.3, 51.5, 10)
        assert r["phone"] == "+974 4000 0000" and r["website"] == "https://dohafit.qa"

    def test_keyed_sources_need_keys(self):
        for fn, args in ((free_sources.search_tomtom, ("gym", 1, 2, 1000, 5)),
                         (free_sources.search_geoapify, ("gym", 1, 2, 1000, 5)),
                         (free_sources.search_here, ("gym", 1, 2, 5))):
            with pytest.raises(places.SourceError, match="not set"):
                fn(*args)

    def test_http_error_becomes_source_error(self, monkeypatch):
        monkeypatch.setattr(free_sources, "TOMTOM_API_KEY", "k")
        monkeypatch.setattr(free_sources.requests, "get", lambda *a, **k: FakeResponse({"x": 1}, 403))
        with pytest.raises(places.SourceError, match="403"):
            free_sources.search_tomtom("gym", 1, 2, 1000, 5)


class TestWebsiteEnrichment:
    def test_extracts_tel_and_mailto(self):
        html = '<a href="tel:+92%2042%201234567">Call</a> <a href="mailto:info@smile.pk?subject=hi">Mail</a>'
        assert enrich.extract_contacts(html) == ("+92 42 1234567", "info@smile.pk")

    def test_extracts_international_number_from_text(self):
        phone, email = enrich.extract_contacts("<p>Call us: +971 4 123 4567 or write hello@gym.ae</p>")
        assert phone == "+971 4 123 4567" and email == "hello@gym.ae"

    def test_ignores_image_names_and_local_numbers(self):
        assert enrich.extract_contacts('<img src="logo@2x.png"> since 2014-05-06 042 1234') == ("", "")

    def test_fills_missing_phone_only(self, monkeypatch):
        enrich._cache.clear()
        monkeypatch.setattr(enrich, "contacts_for", lambda url: ("+44 20 7946 0000", "a@b.co.uk"))
        rows = [
            {"name": "A", "website": "https://a.co.uk", "phone": "", "email": ""},
            {"name": "B", "website": "https://b.co.uk", "phone": "+44 1", "email": "keep@b.co.uk"},
            {"name": "C", "website": "", "phone": "", "email": ""},
        ]
        assert enrich.enrich_from_websites(rows) == 1
        assert rows[0]["phone_intl"] == "+44 20 7946 0000" and rows[0]["phone_from_website"] is True
        assert rows[1]["phone"] == "+44 1" and rows[1]["email"] == "keep@b.co.uk"
        assert rows[2]["phone"] == ""

    def test_social_hosts_are_skipped(self, monkeypatch):
        enrich._cache.clear()
        monkeypatch.setattr(enrich, "_fetch", lambda url: pytest.fail("should not fetch"))
        assert enrich.contacts_for("https://www.facebook.com/somegym") == ("", "")
