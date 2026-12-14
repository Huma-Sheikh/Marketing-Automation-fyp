"""Campaign-wide call script, written from the tenant's onboarding profile.

``POST /campaign-script`` returns a complete script the campaign wizard shows
pre-filled: opener (with ``{{firstName}}`` / ``{{company}}`` placeholders),
goal, talking points, discovery questions, objection handling, closing, and
the ``collect_fields`` - the information the agent should find out and that
``POST /extract`` records after every call.

As with ``/script``, the model's output is laid over a deterministic template
built from the same profile, so the result is complete with or without the
model (``mode`` says which).
"""
import json
import logging
import re
from typing import Dict, List, Optional, Tuple

from app import models
from app.config import SCRIPT_LOCK_WAIT_S, SCRIPT_TEMPERATURE
from app.cloud import cloud_complete
from app.prompts import _as_list, build_system_prompt, model_to_dict
from app.schemas import CampaignScriptRequest

logger = logging.getLogger(__name__)

MAX_ITEMS = 6
MAX_ITEM_CHARS = 220
MAX_FIELDS = 10

CAMPAIGN_SYSTEM_PROMPT = (
    "You write outbound cold-call scripts for an AI phone agent. Use ONLY the company facts given; "
    "never invent prices, services, clients or results, and never offer a service the company does NOT "
    "provide. The leads have never spoken to us before."
)

# Deliberately small: a ~1.5B CPU model reliably finishes a short JSON object,
# but runs out of tokens (and patience) on a full seven-part script. Objection
# handling and the collect fields come from the profile template, which is
# exact for those anyway.
CAMPAIGN_INSTRUCTIONS = (
    "For a cold call to a potential customer, reply with ONE short JSON object and nothing else:\n"
    '{"talking_points": [3 short, factual points about OUR services, max 15 words each, '
    'no claims like best/most/guaranteed], '
    '"discovery_questions": [3 short questions to ask the prospect about their needs]}'
)
CAMPAIGN_MAX_TOKENS = 220

# A cloud model (8B+, see app/cloud.py) handles the whole script reliably.
CLOUD_CAMPAIGN_INSTRUCTIONS = (
    "Write the campaign call script. Reply with ONE JSON object and nothing else, with keys:\n"
    '"opening": greeting that uses the placeholders {{firstName}} (the prospect) and {{company}} (the '
    "prospect's business), says who WE are by name, gives one reason for calling, and asks for a minute "
    "(max 2 sentences). Use no other placeholders;\n"
    '"talking_points": 4 short factual points about OUR services (max 15 words each, no claims like '
    "best/most/guaranteed unless stated in the facts);\n"
    '"discovery_questions": 4 short questions about the prospect\'s needs;\n'
    '"objection_handling": 4 items of {"objection": ..., "response": ...} for common objections;\n'
    '"closing": one sentence that ends the call and confirms the next step;\n'
    '"collect_fields": 6 items of {"label": ..., "description": ...} - the facts to record from each call.'
)
# Generous: reasoning models (gpt-oss) think before answering, and a truncated
# JSON reply is thrown away whole.
CLOUD_CAMPAIGN_MAX_TOKENS = 2500


def parse_json_object(raw: str) -> Optional[dict]:
    """
    The first complete JSON object in ``raw``. Scans with the JSON decoder
    instead of a greedy ``{.*}`` regex, which would otherwise end the match at
    the ``}}`` of a ``{{company}}`` placeholder and cut the object in half.
    """
    decoder = json.JSONDecoder()
    for start in [m.start() for m in re.finditer(r"\{", raw or "")]:
        try:
            obj, _ = decoder.raw_decode(raw[start:])
        except ValueError:
            continue
        if isinstance(obj, dict):
            return obj
    return None


def slugify(label: str) -> str:
    """'Best time to call back' -> 'best_time_to_call_back' (stable keys for stored data)."""
    key = re.sub(r"[^a-z0-9]+", "_", (label or "").lower()).strip("_")
    return key[:40] or "field"


def clean_list(value, limit: int = MAX_ITEMS) -> List[str]:
    return [s[:MAX_ITEM_CHARS] for s in _as_list(value)][:limit]


def parse_objections(value, limit: int = MAX_ITEMS) -> List[dict]:
    out = []
    for item in value or []:
        if isinstance(item, dict) and item.get("objection") and item.get("response"):
            out.append({"objection": str(item["objection"])[:MAX_ITEM_CHARS],
                        "response": str(item["response"])[:MAX_ITEM_CHARS]})
    return out[:limit]


_KNOWN_LEAD_FACT = re.compile(
    r"\b(first name|last name|full name|^name$|phone|mobile|e-?mail|company name|address|website)\b", re.I)


def parse_fields(value) -> List[dict]:
    """[{label, description?, key?}] -> cleaned, de-duplicated, keyed fields."""
    out, seen = [], set()
    for item in value or []:
        if isinstance(item, str):
            item = {"label": item}
        if not isinstance(item, dict) or not str(item.get("label") or "").strip():
            continue
        label = str(item["label"]).strip()[:80]
        key = slugify(str(item.get("key") or label))
        if key in seen:
            continue
        seen.add(key)
        field = {"key": key, "label": label}
        if item.get("description"):
            field["description"] = str(item["description"]).strip()[:200]
        out.append(field)
    return out[:MAX_FIELDS]


def default_collect_fields(company: dict) -> List[dict]:
    """What every sales call should record, plus an appointment slot when the goal is a booking."""
    fields = [
        {"label": "Interest level", "description": "hot, warm or cold"},
        {"label": "Service they are interested in",
         "description": "one of: " + ", ".join(_as_list(company.get("services"))[:6]) if company.get("services") else ""},
        {"label": "Decision maker", "description": "are they the person who decides, and if not, who is"},
        {"label": "Budget", "description": "any budget or price expectation they mention"},
        {"label": "Main objection", "description": "the main reason they hesitated, if any"},
        {"label": "Best time for follow-up", "description": "when to call or message them again"},
        {"label": "Agreed next step", "description": "what was agreed at the end of the call"},
    ]
    goal = (company.get("cta") or "").lower()
    if any(w in goal for w in ("book", "appointment", "demo", "meeting", "consult", "visit", "call")):
        fields.insert(1, {"label": "Appointment date and time", "description": "if they agreed to one"})
    return parse_fields([{k: v for k, v in f.items() if v} for f in fields])


def template_campaign_script(company: dict) -> Dict[str, object]:
    """Deterministic campaign script from the profile. Never fails."""
    company = company or {}
    agent = company.get("agent_name") or "Alex"
    biz = company.get("name") or "our company"
    services = _as_list(company.get("services"))
    focus = services[0].rstrip(".").lower() if services else (company.get("offering") or "growing your business")
    goal = company.get("cta") or "Book a short follow-up call"
    who = company.get("target_customers")

    talking = [f"We offer {s.rstrip('.')}." for s in services[:3]]
    talking += [str(v) for v in _as_list(company.get("value_props"))[:2]]
    if company.get("proof"):
        talking.append(str(company["proof"]))
    if not talking:
        talking = [f"Briefly explain what {biz} does and who it helps."]

    questions = [
        "How are you handling this at the moment?",
        "What is the biggest challenge you are facing with it right now?",
        "If you could fix one thing about it, what would it be?",
        "Who else would be involved in deciding on something like this?",
    ]
    if who:
        questions.insert(0, f"Just to check - is your business focused on {who.rstrip('.')}?")

    price = (f"Our pricing: {company['pricing']}. I can send you the full details."
             if company.get("pricing")
             else "It depends on what you need - I can have the exact figures sent over to you.")
    objections = [
        {"objection": "I'm not interested", "response": "That's fine - may I ask what you are using today, so I don't call with the wrong thing?"},
        {"objection": "How much does it cost?", "response": price},
        {"objection": "I'm busy right now", "response": "No problem - when would be a better time for a quick two-minute call back?"},
        {"objection": "Send me an email", "response": "Happy to - what's the best email, and what should I make sure to include?"},
    ]
    for item in _as_list(company.get("not_services"))[:2]:
        objections.append({
            "objection": f"Do you also do {item}?",
            "response": f"Honestly, {item} isn't something we provide - we focus on {focus}.",
        })

    return {
        "opening": f"Hi {{{{firstName}}}}, this is {agent} from {biz}. I'm calling because we help businesses "
                   f"like {{{{company}}}} with {focus}. Do you have a quick minute?",
        "call_goal": goal,
        "talking_points": clean_list(talking),
        "discovery_questions": clean_list(questions),
        "objection_handling": objections[:MAX_ITEMS],
        "closing": f"Thanks for your time, {{{{firstName}}}}. To confirm: {goal.rstrip('.').lower()} - "
                   "I'll send the details right after this call.",
        "collect_fields": default_collect_fields(company),
    }


_CLAIM = re.compile(r"\b(best|most|#1|number one|leading|top[- ]rated|guarantee\w*|cheapest|fastest)\b", re.I)
# Ordinary phrases that contain a claim word but claim nothing.
_NOT_A_CLAIM = re.compile(r"\b(best regards|best wishes|all the best|at most|most of|for the most part)\b", re.I)


def _usable_line(text: str, company: Optional[dict] = None) -> bool:
    """
    A short, self-contained line: no placeholders (the model misuses them),
    no rambling, and no superlative/guarantee the business never stated
    itself - the agent would say it aloud as fact.
    """
    if "{{" in text or not 2 <= len(text.split()) <= 25:
        return False
    return _no_invented_claims(text, company)


def _no_invented_claims(text: str, company: Optional[dict] = None) -> bool:
    """True unless ``text`` makes a superlative/guarantee the business never stated itself."""
    own_words = " ".join(
        [str((company or {}).get(k) or "") for k in ("proof", "description", "extra")]
        + _as_list((company or {}).get("value_props"))
    ).lower()
    text = _NOT_A_CLAIM.sub(" ", text)
    return all(m.group(0).lower() in own_words for m in _CLAIM.finditer(text))


_ALLOWED_PLACEHOLDERS = {"{{firstName}}", "{{company}}"}


def _usable_spoken(text: str, company: dict, max_words: int = 60) -> bool:
    """A spoken line (opening, closing, objection answer): only our two placeholders, not too long, no invented claims."""
    if not text or len(text.split()) > max_words:
        return False
    if any(p not in _ALLOWED_PLACEHOLDERS for p in re.findall(r"\{\{[^}]*\}\}", text)):
        return False
    return _no_invented_claims(text, company)


def parse_points(company: dict):
    """Parser for the local model's reduced reply: talking points + questions only."""
    def parse(raw: str) -> Optional[Dict[str, object]]:
        data = parse_json_object(raw)
        if not data:
            return None
        out: Dict[str, object] = {}
        for key in ("talking_points", "discovery_questions"):
            items = [i for i in clean_list(data.get(key)) if _usable_line(i, company)]
            if len(items) >= 2:
                out[key] = items
        return out or None
    return parse


def parse_full(company: dict):
    """
    Parser for a cloud model's full script. Every field is validated on its
    own, so one bad field falls back to the template instead of losing the
    whole reply. The call goal always stays the tenant's own (their CTA).
    """
    points = parse_points(company)

    def parse(raw: str) -> Optional[Dict[str, object]]:
        data = parse_json_object(raw)
        if not data:
            return None
        out: Dict[str, object] = points(raw) or {}
        for key in ("opening", "closing"):
            value = data.get(key)
            if isinstance(value, str) and _usable_spoken(value.strip(), company):
                out[key] = value.strip()[:400]
        objections = [o for o in parse_objections(data.get("objection_handling"))
                      if "{{" not in o["response"] and _usable_spoken(o["response"], company, 50)]
        if len(objections) >= 2:
            out["objection_handling"] = objections
        # Facts the lead record already has are not worth "recording" again.
        fields = [f for f in parse_fields(data.get("collect_fields")) if not _KNOWN_LEAD_FACT.search(f["label"])]
        if len(fields) >= 3:
            out["collect_fields"] = fields
        return out or None
    return parse


def model_campaign_script(company: dict) -> Optional[Tuple[Dict[str, object], str]]:
    """
    ``(script fields, source)``: a cloud model (Hugging Face → Groq) writes
    the full script; failing that, the local model writes only talking points
    and questions (a small CPU model rambles on long fields and confuses whose
    name/company a placeholder is). None if no model produced anything usable.
    """
    system = {"role": "system", "content": build_system_prompt(company, CAMPAIGN_SYSTEM_PROMPT)}
    cloud = cloud_complete(
        "campaign_script", [system, {"role": "user", "content": CLOUD_CAMPAIGN_INSTRUCTIONS}],
        CLOUD_CAMPAIGN_MAX_TOKENS, SCRIPT_TEMPERATURE, parse_full(company))
    if cloud:
        return cloud

    if models.llm is None:
        return None
    if not models.llm_lock.acquire(timeout=SCRIPT_LOCK_WAIT_S):
        logger.info("Model busy - using the template campaign script")
        return None
    try:
        try:
            result = models.llm.create_chat_completion(
                messages=[system, {"role": "user", "content": CAMPAIGN_INSTRUCTIONS}],
                max_tokens=CAMPAIGN_MAX_TOKENS, temperature=SCRIPT_TEMPERATURE)
        finally:
            models.llm_lock.release()
        raw = result["choices"][0]["message"]["content"]
        out = parse_points(company)(raw)
        if out is None:
            logger.warning("Campaign script: unusable model output: %r", raw[:400])
            return None
        return out, "local"
    except Exception as e:
        logger.warning("Campaign script generation failed: %s", e)
        return None


def generate_campaign_script(request: CampaignScriptRequest) -> Dict[str, object]:
    company = model_to_dict(request.company) or {}
    script = template_campaign_script(company)
    result = model_campaign_script(company)
    generated, source = result if result else (None, None)
    if generated:
        script.update(generated)
    # The tenant's own "never offer" list must always have a prepared answer,
    # whatever the model wrote.
    asked = " ".join(o["objection"].lower() for o in script["objection_handling"])
    for o in template_campaign_script(company)["objection_handling"]:
        if o["objection"].startswith("Do you also do") and o["objection"].lower() not in asked:
            script["objection_handling"].append(o)
    script["mode"] = "model" if generated else "stub"
    # huggingface | groq | local | template - which model actually wrote it.
    script["provider"] = source if generated else "template"
    return script
