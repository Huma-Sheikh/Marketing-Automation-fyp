"""Per-lead call script: research the lead, then write the plan for calling them.

``generate_script`` always returns a complete script. With the model loaded it
asks the LLM for a tailored script and fills any field the model left out or
got wrong from a deterministic template; without the model the template alone
is used (``mode == "stub"``). The template is built from the same onboarding
facts, so even stub-mode scripts mention the tenant's real services.
"""
import json
import logging
import re
from typing import Dict, List, Optional, Tuple

from app import models
from app.campaign_script import parse_json_object
from app.cloud import cloud_complete
from app.config import SCRIPT_LOCK_WAIT_S, SCRIPT_MAX_TOKENS, SCRIPT_TEMPERATURE
from app.conversation import clamp_sentences
from app.prompts import _as_list, build_system_prompt, model_to_dict
from app.research import build_research, fetch_website, lead_display_name
from app.schemas import ScriptRequest

logger = logging.getLogger(__name__)

SCRIPT_SYSTEM_PROMPT = (
    "You write short, natural phone scripts for an AI sales agent making an outbound call. "
    "Use ONLY the company facts and lead research you are given; never invent prices, services, "
    "clients or results. Never offer a service the company does NOT provide. "
    "This is a COLD call: the lead has never spoken to us. Never claim a previous "
    "conversation, meeting or that you saw them somewhere."
)

SCRIPT_INSTRUCTIONS = (
    "Write the plan for calling this lead. Reply with ONE JSON object and nothing else, with keys:\n"
    '"opening": the first thing the agent says - greet them by name, say who you are, give ONE reason '
    "for the call tied to the research, ask if they have a minute (max 2 sentences);\n"
    '"call_goal": one sentence;\n'
    '"talking_points": 3 short points linking OUR services to THEIR situation;\n'
    '"discovery_questions": 3 short questions;\n'
    '"objection_handling": 3 items of {"objection": ..., "response": ...}.'
)

MAX_ITEMS = 4
MAX_ITEM_CHARS = 220

_WORD = re.compile(r"[a-z]{4,}")


def _words(text: str) -> set:
    return set(_WORD.findall((text or "").lower()))


def _clean_list(value, limit: int = MAX_ITEMS) -> List[str]:
    return [s[:MAX_ITEM_CHARS] for s in _as_list(value)][:limit]


def _rank_services(company: dict, lead: dict, research: dict) -> List[str]:
    """Company services ordered by word overlap with what we know about the lead."""
    services = _as_list(company.get("services")) or _as_list(company.get("offering"))
    lead_words = _words(" ".join([
        lead.get("company") or "", lead.get("job_title") or "", lead.get("industry") or "",
        lead.get("notes") or "", " ".join(str(f) for f in research.get("facts", [])),
    ]))
    scored = sorted(enumerate(services), key=lambda iv: (-len(_words(iv[1]) & lead_words), iv[0]))
    return [s for _, s in scored]


def template_script(company: dict, lead: dict, research: dict) -> Dict[str, object]:
    """Deterministic script from the onboarding profile + research. Never fails."""
    company = company or {}
    first = (lead.get("first_name") or "").strip()
    agent = company.get("agent_name") or "Alex"
    biz = company.get("name") or "our team"
    lead_company = (lead.get("company") or "").strip()
    services = _rank_services(company, lead, research)
    top = services[0] if services else (company.get("offering") or "")
    goal = company.get("cta") or "Book a short follow-up call to explore if we can help."

    greet = f"Hi {first}, this is {agent} from {biz}." if first else f"Hi, this is {agent} from {biz}."
    if top and lead_company:
        reason = f"I'm calling because we help businesses like {lead_company} with {top.rstrip('.').lower()}."
    elif top:
        reason = f"I'm calling because we help businesses with {top.rstrip('.').lower()}."
    else:
        reason = "I'm calling with a quick idea for your business."
    opening = f"{greet} {reason} Do you have a quick minute?"

    points = [f"We offer {s.rstrip('.')}." for s in services[:2]]
    points += [str(v) for v in _as_list(company.get("value_props"))[:2]]
    if company.get("proof"):
        points.append(str(company["proof"]))
    if not points:
        points = ["Explain briefly what we do and why it matters to them."]

    target = lead_company or "your business"
    questions = [
        f"How is {target} handling this at the moment?",
        "What is the biggest challenge you are facing there right now?",
        "Who else would be involved in a decision like this?",
    ]

    price_reply = (f"Our pricing is {company['pricing']}, and it usually pays for itself quickly."
                   if company.get("pricing")
                   else "It depends on what you need - I can have someone send you exact figures.")
    objections = [
        {"objection": "Not interested", "response": "No problem at all - may I ask what you are using today, just so I don't call again with the wrong thing?"},
        {"objection": "How much does it cost?", "response": price_reply},
        {"objection": "I'm busy right now", "response": "Totally understand - when would be a better time for a two-minute call back?"},
    ]
    not_offered = _as_list(company.get("not_services"))
    if not_offered:
        objections.append({
            "objection": f"Do you also do {not_offered[0]}?",
            "response": f"Honestly, {not_offered[0]} is not something we provide - our focus is {top or 'our core service'}.",
        })

    return {
        "lead_name": lead_display_name(lead) or None,
        "research_summary": research.get("summary"),
        "call_goal": goal,
        "opening": opening,
        "talking_points": _clean_list(points),
        "discovery_questions": _clean_list(questions),
        "objection_handling": objections[:MAX_ITEMS],
    }


def render_placeholders(text: str, lead: dict) -> str:
    """Fill {{firstName}} / {{lastName}} / {{company}} from the lead, with spoken-safe fallbacks."""
    values = {
        "firstName": (lead.get("first_name") or "").strip() or "there",
        "lastName": (lead.get("last_name") or "").strip(),
        "company": (lead.get("company") or "").strip() or "your business",
        "jobTitle": (lead.get("job_title") or "").strip(),
    }
    out = text or ""
    for key, value in values.items():
        out = out.replace("{{" + key + "}}", value)
    return re.sub(r"\s{2,}", " ", out).strip()


def apply_base_script(script: Dict[str, object], base: dict, lead: dict) -> None:
    """
    Lay the tenant-approved campaign script over the per-lead template: their
    goal, questions, objection answers, closing and collect list are kept
    as written; placeholders are filled for this lead.
    """
    if base.get("opening"):
        script["opening"] = render_placeholders(str(base["opening"]), lead)
    if base.get("call_goal"):
        script["call_goal"] = str(base["call_goal"])[:MAX_ITEM_CHARS]
    if _as_list(base.get("talking_points")):
        script["talking_points"] = _clean_list(base["talking_points"], 6)
    if _as_list(base.get("discovery_questions")):
        script["discovery_questions"] = [render_placeholders(q, lead) for q in _clean_list(base["discovery_questions"], 6)]
    objections = _parse_objections(base.get("objection_handling"))
    if objections:
        script["objection_handling"] = objections
    if base.get("closing"):
        script["closing"] = render_placeholders(str(base["closing"]), lead)
    labels = [str(f.get("label")) for f in base.get("collect_fields") or [] if isinstance(f, dict) and f.get("label")]
    if labels:
        script["collect"] = labels[:10]


def _model_prompt(company: dict, lead: dict, research: dict, base: Optional[dict] = None) -> List[dict]:
    lead_lines = [f"{k}: {v}" for k, v in lead.items() if v and k != "notes"]
    base_block = ""
    if base:
        base_block = (
            "\n\nTHE CAMPAIGN SCRIPT (approved by the business - keep its goal and meaning, "
            "personalise the opening and talking points for this lead):\n"
            + json.dumps({k: base.get(k) for k in ("opening", "call_goal", "talking_points")}, ensure_ascii=False)[:900]
        )
    user = (
        "LEAD RESEARCH:\n" + "\n".join("- " + str(f) for f in research.get("facts", [])[:6])
        + ("\n" + "\n".join(lead_lines) if lead_lines else "")
        + base_block
        + "\n\n" + SCRIPT_INSTRUCTIONS
    )
    return [
        {"role": "system", "content": build_system_prompt(company, SCRIPT_SYSTEM_PROMPT)},
        {"role": "user", "content": user[:2000]},
    ]


def _parse_objections(value) -> List[dict]:
    if value and not isinstance(value, list):
        return []
    value = [model_to_dict(v) if hasattr(v, "dict") else v for v in (value or [])]
    out = []
    for item in value or []:
        if isinstance(item, dict) and item.get("objection") and item.get("response"):
            out.append({"objection": str(item["objection"])[:MAX_ITEM_CHARS],
                        "response": str(item["response"])[:MAX_ITEM_CHARS]})
    return out[:MAX_ITEMS]


def parse_script_reply(raw: str) -> Optional[Dict[str, object]]:
    """The valid script fields in a model reply, or None."""
    data = parse_json_object(raw)
    if not data:
        return None
    fields: Dict[str, object] = {}
    if isinstance(data.get("opening"), str) and data["opening"].strip():
        fields["opening"] = clamp_sentences(data["opening"].strip(), 3)[:400]
    if isinstance(data.get("call_goal"), str) and data["call_goal"].strip():
        fields["call_goal"] = data["call_goal"].strip()[:MAX_ITEM_CHARS]
    for key in ("talking_points", "discovery_questions"):
        items = _clean_list(data.get(key))
        if items:
            fields[key] = items
    objections = _parse_objections(data.get("objection_handling"))
    if objections:
        fields["objection_handling"] = objections
    return fields or None


def model_script(
    company: dict, lead: dict, research: dict, base: Optional[dict] = None,
) -> Optional[Tuple[Dict[str, object], str]]:
    """
    ``(script fields, source)`` from the first model that writes a usable
    script: Hugging Face → Groq → the local GGUF model. None if none did.
    """
    messages = _model_prompt(company, lead, research, base)
    cloud = cloud_complete("script", messages, SCRIPT_MAX_TOKENS, SCRIPT_TEMPERATURE, parse_script_reply)
    if cloud:
        return cloud

    if models.llm is None:
        return None
    # Live calls come first: if the model is busy for too long, settle for the
    # template script rather than queueing behind (and delaying) /chat turns.
    if not models.llm_lock.acquire(timeout=SCRIPT_LOCK_WAIT_S):
        logger.info("Model busy - using the template script")
        return None
    try:
        try:
            result = models.llm.create_chat_completion(
                messages=messages, max_tokens=SCRIPT_MAX_TOKENS, temperature=SCRIPT_TEMPERATURE)
        finally:
            models.llm_lock.release()
        fields = parse_script_reply(result["choices"][0]["message"]["content"])
        if fields is None:
            logger.warning("Script generation: no usable JSON in local model output")
            return None
        return fields, "local"
    except Exception as e:
        logger.warning("Script generation failed: %s", e)
        return None


def generate_script(request: ScriptRequest) -> Dict[str, object]:
    """Research the lead, then return the full call script (model output over template)."""
    company = model_to_dict(request.company) or {}
    lead = model_to_dict(request.lead) or {}
    website = fetch_website(lead.get("website")) if request.research_website else None
    research = build_research(lead, website)

    base = model_to_dict(request.base_script) or {}

    script = template_script(company, lead, research)
    if base:
        apply_base_script(script, base, lead)
    result = model_script(company, lead, research, base or None)
    generated, source = result if result else (None, None)
    if generated:
        if base:
            # The business approved the campaign script: the model may only
            # personalise the opener and talking points for this lead.
            generated = {k: v for k, v in generated.items() if k in ("opening", "talking_points")}
        script.update(generated)
    script["mode"] = "model" if generated else "stub"
    # huggingface | groq | local | template - which model actually wrote it.
    script["provider"] = source if generated else "template"
    script["website_researched"] = research["website_used"]
    return script
