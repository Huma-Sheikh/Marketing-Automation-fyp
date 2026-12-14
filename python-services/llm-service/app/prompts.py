"""Prompt text, scripted fallback replies and the tenant-aware system-prompt builder."""
from typing import List, Optional

from app.config import MAX_PLAN_CHARS, MAX_PROFILE_CHARS
from app.schemas import CompanyProfile

SALES_SYSTEM_PROMPT = "You are a professional AI sales agent for an AI marketing automation platform. Be warm, natural and concise. Reply in at most 2 short sentences, then ask one qualifying question. Never be pushy, never invent pricing, and always respect a clear no."

QUALIFY_SYSTEM_PROMPT = "You analyse sales call transcripts. Reply with ONE line of strict JSON and nothing else: {\"outcome\": \"qualified|not-interested|callback|voicemail|contacted\", \"score\": 0-100, \"notes\": \"brief reason\"}"

# Outcome enum the backend expects from /qualify.
OUTCOMES: List[str] = ["qualified", "not-interested", "callback", "voicemail", "contacted"]

# Scripted replies used in stub mode or when generation fails.
SALES_RESPONSES: List[str] = [
    "That is great to hear! We help businesses like yours generate more leads through AI-powered outreach. Would you be open to a quick demo this week?",
    "I completely understand. What if we could show you results within the first 30 days?",
    "Absolutely. What is your biggest challenge with lead generation right now?",
    "That makes sense. Our platform automates outreach so your team can focus on closing. Can I send you some case studies?",
    "Perfect timing. Would Thursday or Friday work better for a 15-minute call?",
]


def _as_list(value) -> List[str]:
    """Clean a list-ish profile field: drop blanks, coerce to str."""
    if not value:
        return []
    if isinstance(value, str):
        value = [value]
    return [str(v).strip() for v in value if str(v).strip()]


def build_system_prompt(company: Optional[dict], base_prompt: str, plan: Optional[dict] = None) -> str:
    """
    Append the tenant's facts (if any) and this call's plan (if any) to
    ``base_prompt``.

    Guardrails first, then the tenant's facts, then the per-lead plan. Order
    matters: the behavioural rules read as the standing instruction, and the
    company block is framed as the ONLY admissible source of facts, which is
    what has to stop the agent inventing a price or a service when pushed.
    """
    prompt = base_prompt
    company = company or {}

    facts = []
    if company.get("name"):
        facts.append("You work for " + str(company["name"]) + ".")
    if company.get("agent_name"):
        facts.append("Your name is " + str(company["agent_name"]) + ".")
    if company.get("industry"):
        facts.append("They are a " + str(company["industry"]) + ".")
    if company.get("description"):
        facts.append("About them: " + str(company["description"]))
    if company.get("target_customers"):
        facts.append("Who they serve: " + str(company["target_customers"]))
    if company.get("offering"):
        facts.append("What they sell: " + str(company["offering"]))
    if _as_list(company.get("services")):
        facts.append("Services they DO provide: " + "; ".join(_as_list(company["services"])))
    if _as_list(company.get("not_services")):
        facts.append("Services they do NOT provide (say so honestly if asked, never promise them): "
                     + "; ".join(_as_list(company["not_services"])))
    if _as_list(company.get("value_props")):
        facts.append("Why customers choose them: " + "; ".join(_as_list(company["value_props"])))
    if company.get("pricing"):
        facts.append("Pricing you MAY quote: " + str(company["pricing"]))
    if company.get("proof"):
        facts.append("Proof you may cite: " + str(company["proof"]))
    if company.get("cta"):
        facts.append("The outcome you are asking for: " + str(company["cta"]))
    if company.get("tone"):
        facts.append("Speak in a " + str(company["tone"]) + " tone.")
    if company.get("extra"):
        facts.append(str(company["extra"]))

    if facts:
        block = "\n".join("- " + f for f in facts)[:MAX_PROFILE_CHARS]
        prompt += (
            "\n\n"
            + "THE COMPANY YOU REPRESENT. These are the ONLY facts you may state. "
            + "If you are asked anything not covered here - a price, a service, a "
            + "guarantee - do NOT guess: say you will check and follow up.\n"
            + block
        )
        if _as_list(company.get("must_not_say")):
            prompt += "\n- Never mention: " + "; ".join(_as_list(company["must_not_say"]))

    plan_block = build_plan_block(plan)
    if plan_block:
        prompt += "\n\n" + plan_block
    return prompt


def build_plan_block(plan: Optional[dict]) -> str:
    """The per-lead call plan as a prompt section ('' when there is none)."""
    if not plan:
        return ""
    lines = []
    if plan.get("lead_name"):
        lines.append("You are speaking with " + str(plan["lead_name"]) + ".")
    if plan.get("research_summary"):
        lines.append("What we know about them: " + str(plan["research_summary"]))
    if plan.get("call_goal"):
        lines.append("Goal of this call: " + str(plan["call_goal"]))
    points = _as_list(plan.get("talking_points"))
    if points:
        lines.append("Points to work in, one at a time: " + " | ".join(points))
    questions = _as_list(plan.get("discovery_questions"))
    if questions:
        lines.append("Questions to ask: " + " | ".join(questions))
    collect = _as_list(plan.get("collect"))
    if collect:
        lines.append("Find out during the call (ask naturally, never as a form): " + "; ".join(collect))
    for item in plan.get("objection_handling") or []:
        if isinstance(item, dict) and item.get("objection") and item.get("response"):
            lines.append('If they say "' + str(item["objection"]) + '": ' + str(item["response"]))
    if plan.get("closing"):
        lines.append("To close: " + str(plan["closing"]))
    if not lines:
        return ""
    body = "\n".join("- " + line for line in lines)[:MAX_PLAN_CHARS]
    return "YOUR PLAN FOR THIS CALL (follow it, but react naturally to what they say):\n" + body


def model_to_dict(value) -> Optional[dict]:
    """Pydantic model -> plain dict without None fields, across pydantic v1 and v2."""
    if value is None:
        return None
    if hasattr(value, "model_dump"):
        return value.model_dump(exclude_none=True)
    return value.dict(exclude_none=True)


def company_to_dict(company: Optional[CompanyProfile]) -> Optional[dict]:
    """CompanyProfile -> plain dict, across pydantic v1 and v2."""
    return model_to_dict(company)
