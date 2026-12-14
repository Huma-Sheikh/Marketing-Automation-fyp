"""HTTP routes for the leads service (thin handlers over ``app.leads`` / ``app.scrapers``)."""
import logging

from fastapi import APIRouter

from app import leads as lead_service
from app import models, scrapers
from app.config import MAX_SCRAPE_RESULTS
from app.leads import build_demo_leads, enrich_lead, model_score, stub_score
from app.schemas import ExtractRequest, ScoreRequest, ScrapeRequest

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get("/health")
def health():
    """Report model status, scrape mode and supported platforms."""
    return {
        "status": "ok",
        "ner_loaded": models.ner_model is not None,
        "scorer_loaded": models.scorer_model is not None,
        "scrape_mode": scrapers.SCRAPE_MODE,
        "search_provider": scrapers.search_provider(),
        "supported_platforms": scrapers.SUPPORTED_PLATFORMS,
    }


@router.post("/scrape")
def scrape_leads(request: ScrapeRequest):
    """
    Scrape public profiles for leads.

    SCRAPE_MODE=live searches the web in real time (Serper when SERPER_API_KEY is
    set, else the free ddgs metasearch; see app/scrapers.py) and returns only what it finds -
    possibly nothing, with `message` saying why. Any other mode returns the
    labelled demo dataset so the pipeline stays exercisable offline. `mode` always
    says which happened, so the UI never shows demo rows as if they were real.

    Plain ``def`` (not async): scraping does blocking HTTP, so FastAPI runs it in
    its threadpool instead of stalling the event loop (and /health) meanwhile.
    """
    count = min(request.max_results, MAX_SCRAPE_RESULTS)
    message = ""

    if scrapers.is_live():
        # Live mode never mixes in demo rows: an empty result stays empty, with a
        # message saying why, so only real leads reach the user's lead table.
        mode = "live"
        scraped = scrapers.scrape(request.platform, request.query, count)
        leads = [enrich_lead(lead.to_dict()) for lead in scraped]
        if not leads:
            provider = scrapers.search_provider()
            message = f"No live {request.platform} leads found for '{request.query}'."
            if provider == "ddgs":
                message += " The free search engines blocked or returned nothing; set SERPER_API_KEY for reliable results."
            logger.warning("Live scrape of %s via %s returned nothing", request.platform, provider)
    else:
        mode = "demo"
        leads = build_demo_leads(request.platform, request.query, count)

    logger.info("Scrape (%s): %s | %s | %d leads", mode, request.platform, request.query, len(leads))
    return {
        "leads": leads,
        "platform": request.platform,
        "query": request.query,
        "mode": mode,
        "message": message,
        "supported_platforms": scrapers.SUPPORTED_PLATFORMS,
    }


@router.post("/score")
def score_lead(request: ScoreRequest):
    """Score a lead 0-100 with the XGBoost model, or the weighted stub formula if unavailable."""
    score = model_score(request)
    if score is not None:
        return {"score": score, "mode": "model"}
    return {"score": stub_score(request), "mode": "stub"}


@router.post("/extract")
def extract_entities(request: ExtractRequest):
    """Extract named entities from text using the fine-tuned NER model."""
    if models.ner_model is None:
        return {"entities": [], "mode": "stub"}
    try:
        return {"entities": lead_service.extract_entities(request.text), "mode": "model"}
    except Exception as e:
        logger.error("NER error: %s", e)
        return {"entities": [], "error": str(e)}
