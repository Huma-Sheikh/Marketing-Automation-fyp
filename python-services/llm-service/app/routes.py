"""HTTP routes for the LLM service (thin handlers over ``app.conversation``).

Inference routes are plain ``def`` so FastAPI runs them in its threadpool:
llama.cpp calls block, and on the event loop they would stall every other
request (health checks included). ``models.llm_lock`` serialises the model.

Every POST route always answers 200: when the model is missing or fails they
return a scripted / keyword-based result with ``"mode": "stub"``.
"""
import random

from fastapi import APIRouter

from app import config, models
from app.config import MODEL_FILE
from app.conversation import cloud_reply, generate_reply, keyword_qualify, model_qualify
from app.prompts import SALES_RESPONSES
from app.campaign_script import generate_campaign_script
from app.extraction import extract_call_data
from app.outreach_copy import CHANNELS, draft_email, draft_sms
from app.prompts import model_to_dict
from app.schemas import (
    CampaignContentRequest, CampaignScriptRequest, ChatRequest, ExtractRequest, QualifyRequest, ScriptRequest,
)
from app.script import generate_script

router = APIRouter()


@router.get("/health")
def health():
    """Report whether the GGUF model is loaded."""
    return {"status": "ok", "llm_loaded": models.llm is not None,
            "mode": "production" if models.llm else "stub", "model": MODEL_FILE,
            "cloud_chat": "chat" in config.CLOUD_TASKS}


@router.post("/chat")
def chat(request: ChatRequest):
    """
    Generate the next sales-agent turn from the conversation history: a cloud
    model first when "chat" is in CLOUD_LLM_TASKS, then the local model, then
    a canned line.
    """
    cloud = cloud_reply(request)
    if cloud:
        return {"response": cloud[0], "mode": "cloud", "provider": cloud[1]}
    text = generate_reply(request)
    if text:
        return {"response": text, "mode": "model"}
    return {"response": random.choice(SALES_RESPONSES), "mode": "stub"}


@router.post("/qualify")
def qualify(request: QualifyRequest):
    """Classify a call transcript into the outcome enum the backend expects."""
    fallback = keyword_qualify(request.transcript)
    result = model_qualify(request.transcript, fallback["score"])
    if result is not None:
        return result
    return {**fallback, "notes": "keyword-based qualification", "mode": "stub"}


@router.post("/script")
def script(request: ScriptRequest):
    """
    Research one lead and write the plan for calling them: opener, goal,
    talking points, discovery questions and objection handling.

    Sync (``def``) on purpose: website research is blocking I/O, so FastAPI
    runs it in its threadpool instead of stalling the event loop.
    """
    return generate_script(request)


@router.post("/campaign-script")
def campaign_script(request: CampaignScriptRequest):
    """
    Write the whole campaign's call script from the onboarding profile:
    opener (with {{firstName}}/{{company}}), goal, talking points, questions,
    objection handling, closing, and the collect_fields to record per call.
    """
    return generate_campaign_script(request)


@router.post("/campaign-content")
def campaign_content(request: CampaignContentRequest):
    """
    Drafts for every selected channel, each in its own format:
    ``{"call": <campaign script>, "email": {subject, body, provider}, "sms": {text, provider}}``.
    Only the requested channels are present.
    """
    company = model_to_dict(request.company) or {}
    wanted = [c for c in request.channels if c in CHANNELS]
    out = {}
    if "call" in wanted:
        out["call"] = generate_campaign_script(CampaignScriptRequest(company=request.company))
    if "email" in wanted:
        out["email"] = draft_email(company)
    if "sms" in wanted:
        out["sms"] = draft_sms(company)
    return out


@router.post("/extract")
def extract(request: ExtractRequest):
    """Fill the campaign's collect fields (and a summary) from a finished call's transcript."""
    return extract_call_data(request)
