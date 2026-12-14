"""Pydantic request models for the LLM routes."""
from typing import List, Optional

from pydantic import BaseModel


class Message(BaseModel):
    """One conversation turn."""

    role: str
    content: str


class CompanyProfile(BaseModel):
    """
    Per-tenant facts, supplied by the backend on every /chat call.

    This is how one shared model serves every company. Fine-tuning per tenant
    would mean a ~1GB GGUF and hours of GPU each, rebuilt whenever a customer
    edits their own data; injecting their facts into the system prompt costs
    nothing and takes effect the moment they save the form.

    Only FACTS belong here. The behavioural rules (two sentences, never invent
    pricing, respect a no) stay server-side in SALES_SYSTEM_PROMPT so a tenant
    cannot edit away the guardrails that keep calls compliant.
    """

    name: Optional[str] = None           # "Bright Smile Dental"
    industry: Optional[str] = None       # "dental clinic"
    website: Optional[str] = None
    description: Optional[str] = None    # one-paragraph "what we do", from onboarding
    target_customers: Optional[str] = None  # who they sell to
    offering: Optional[str] = None       # what they actually sell
    services: Optional[List[str]] = None       # services they DO provide
    not_services: Optional[List[str]] = None   # services they do NOT provide
    value_props: Optional[List[str]] = None
    pricing: Optional[str] = None        # only what they are happy to say aloud
    proof: Optional[str] = None          # clients, results, guarantees
    agent_name: Optional[str] = None     # the name the agent gives on the call
    cta: Optional[str] = None            # the specific next step to push for
    must_not_say: Optional[List[str]] = None
    tone: Optional[str] = None           # "friendly", "formal", ...
    extra: Optional[str] = None          # anything else, free text


class ObjectionReply(BaseModel):
    """How to answer one likely objection."""

    objection: str
    response: str


class CallPlan(BaseModel):
    """
    The per-lead script produced by ``POST /script`` and sent back on every
    ``/chat`` turn of that call, so the agent stays on the plan written for
    THIS lead rather than improvising a generic pitch.
    """

    lead_name: Optional[str] = None
    research_summary: Optional[str] = None
    call_goal: Optional[str] = None
    opening: Optional[str] = None
    talking_points: Optional[List[str]] = None
    discovery_questions: Optional[List[str]] = None
    objection_handling: Optional[List[ObjectionReply]] = None
    closing: Optional[str] = None
    # Things the agent must find out on the call (labels of the campaign's
    # collect fields), so the post-call extraction has something to extract.
    collect: Optional[List[str]] = None


class CollectField(BaseModel):
    """One piece of information to record from every call (e.g. budget)."""

    key: str
    label: str
    description: Optional[str] = None


class CampaignScript(BaseModel):
    """
    The campaign-wide script, written by ``POST /campaign-script`` from the
    onboarding profile and then edited by the tenant. ``opening`` may use
    ``{{firstName}}`` and ``{{company}}``; ``/script`` tailors the rest to
    each lead before dialling.
    """

    opening: Optional[str] = None
    call_goal: Optional[str] = None
    talking_points: Optional[List[str]] = None
    discovery_questions: Optional[List[str]] = None
    objection_handling: Optional[List[ObjectionReply]] = None
    closing: Optional[str] = None
    collect_fields: Optional[List[CollectField]] = None


class CampaignScriptRequest(BaseModel):
    """Body of ``POST /campaign-script``."""

    company: Optional[CompanyProfile] = None


class CampaignContentRequest(BaseModel):
    """Body of ``POST /campaign-content``: drafts for each selected channel."""

    company: Optional[CompanyProfile] = None
    channels: List[str] = ["call"]


class ExtractRequest(BaseModel):
    """Body of ``POST /extract``: pull the campaign's collect fields out of a finished call."""

    transcript: str
    fields: List[CollectField]
    company: Optional[CompanyProfile] = None


class LeadInfo(BaseModel):
    """What the platform knows about the lead being called."""

    first_name: Optional[str] = None
    last_name: Optional[str] = None
    company: Optional[str] = None
    job_title: Optional[str] = None
    location: Optional[str] = None
    website: Optional[str] = None
    industry: Optional[str] = None
    source: Optional[str] = None
    notes: Optional[str] = None          # anything else known (bio, reviews, ...)


class ScriptRequest(BaseModel):
    """Body of ``POST /script``."""

    company: Optional[CompanyProfile] = None
    lead: LeadInfo
    # The campaign's (tenant-edited) script; the per-lead script is tailored from it.
    base_script: Optional[CampaignScript] = None
    # Off for previews where latency matters more than depth, and in tests.
    research_website: bool = True


class ChatRequest(BaseModel):
    """Body of ``POST /chat``."""

    conversation_history: List[Message]
    max_tokens: int = 150
    company: Optional[CompanyProfile] = None
    call_plan: Optional[CallPlan] = None


class QualifyRequest(BaseModel):
    """Body of ``POST /qualify``."""

    transcript: str
