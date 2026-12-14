"""Email and SMS drafts for a campaign, written from the onboarding profile.

Same chain as the call script: Hugging Face -> Groq -> template. The local
GGUF model is deliberately skipped here: it is the live-call model, and a
~1.5B model writes poor long-form copy anyway.

Each channel has its own personalisation keys, matching what the backend can
fill in when it sends (EmailService / SmsService):
  email: {{firstName}} {{lastName}} {{company}} {{jobTitle}}
  sms:   {{firstName}} {{lastName}} {{company}}
"""
import re
from typing import Dict, List, Optional

from app.campaign_script import _no_invented_claims, parse_json_object
from app.cloud import cloud_complete
from app.prompts import _as_list, build_system_prompt

EMAIL_KEYS = {"{{firstName}}", "{{lastName}}", "{{company}}", "{{jobTitle}}"}
SMS_KEYS = {"{{firstName}}", "{{lastName}}", "{{company}}"}
SMS_MAX_CHARS = 160
# Room left for names: a rendered {{firstName}} is usually longer than nothing.
SMS_TEMPLATE_BUDGET = 150
OPT_OUT = "Reply STOP to opt out."

COPY_SYSTEM_PROMPT = (
    "You write short, honest B2B/B2C outreach copy. Use ONLY the company facts given; never invent "
    "prices, services, clients, results or claims like best/most/guaranteed, and never offer a service "
    "the company does NOT provide. The recipient has never heard from us."
)

EMAIL_INSTRUCTIONS = (
    "Write a cold outreach email. Reply with ONE JSON object and nothing else: "
    '{"subject": "...", "body": "..."}. Subject: max 8 words. Body: 80-140 words, plain text, '
    "greet with {{firstName}}, mention {{company}} once, one clear call to action, sign off with the "
    "agent name and business name. You may only use these placeholders: {{firstName}}, {{lastName}}, "
    "{{company}}, {{jobTitle}}."
)

SMS_INSTRUCTIONS = (
    "Write ONE SMS. Reply with ONE JSON object and nothing else: {\"text\": \"...\"}. Max 110 characters, "
    "start with Hi {{firstName}}, say who we are, one reason, one call to action. Only placeholders allowed: "
    "{{firstName}}, {{company}}. Do not add an opt-out line."
)


def _placeholders_ok(text: str, allowed: set) -> bool:
    return all(p in allowed for p in re.findall(r"\{\{[^}]*\}\}", text or ""))


def _focus(company: dict) -> str:
    services = _as_list(company.get("services"))
    return services[0].rstrip(".").lower() if services else (company.get("offering") or "your business")


# ── Templates ─────────────────────────────────────────────────────────────────

def template_email(company: dict) -> Dict[str, str]:
    agent = company.get("agent_name") or "Alex"
    biz = company.get("name") or "our team"
    services = _as_list(company.get("services"))
    cta = (company.get("cta") or "set up a short call").rstrip(".")
    lines = [
        "Hi {{firstName}},",
        "",
        f"I'm {agent} from {biz}. We help businesses like {{{{company}}}} with "
        + (", ".join(s.rstrip('.').lower() for s in services[:3]) if services else _focus(company)) + ".",
    ]
    extras = _as_list(company.get("value_props"))[:3]
    if extras:
        lines += ["", "Why our customers choose us:"] + [f"- {v.rstrip('.')}" for v in extras]
    if company.get("proof"):
        lines += ["", str(company["proof"]).rstrip(".") + "."]
    lines += [
        "",
        f"Would you like to {cta[0].lower() + cta[1:] if cta else cta}? Just reply to this email and I'll arrange it.",
        "",
        "Best regards,",
        agent,
        biz + (f" | {company['website']}" if company.get("website") else ""),
    ]
    return {"subject": f"Quick question for {{{{company}}}}", "body": "\n".join(lines)}


def fit_sms(text: str) -> Optional[str]:
    """Append the opt-out line; None if the result cannot fit one SMS."""
    text = " ".join((text or "").split())
    if not text:
        return None
    if "stop" not in text.lower():
        text = f"{text} {OPT_OUT}"
    return text if len(text) <= SMS_TEMPLATE_BUDGET else None


def template_sms(company: dict) -> Dict[str, str]:
    agent = company.get("agent_name") or "Alex"
    biz = company.get("name") or "our team"
    cta = (company.get("cta") or "a quick chat").rstrip(".")
    for text in (
        f"Hi {{{{firstName}}}}, it's {agent} from {biz}. We help with {_focus(company)}. Want to {cta[0].lower() + cta[1:]}? Reply YES.",
        f"Hi {{{{firstName}}}}, {agent} from {biz} here. Interested in {_focus(company)}? Reply YES.",
        f"Hi {{{{firstName}}}}, {biz} here. Reply YES to hear more.",
    ):
        fitted = fit_sms(text)
        if fitted:
            return {"text": fitted}
    return {"text": fit_sms(f"Hi {{{{firstName}}}}, reply YES to hear more.") or "Hi, reply YES to hear more. " + OPT_OUT}


# ── Model output parsing ──────────────────────────────────────────────────────

def parse_email(company: dict):
    def parse(raw: str) -> Optional[Dict[str, str]]:
        data = parse_json_object(raw)
        if not data:
            return None
        subject = str(data.get("subject") or "").strip()
        body = str(data.get("body") or "").strip()
        if not subject or not body or len(subject.split()) > 12 or not 20 <= len(body.split()) <= 250:
            return None
        if not (_placeholders_ok(subject, EMAIL_KEYS) and _placeholders_ok(body, EMAIL_KEYS)):
            return None
        if not (_no_invented_claims(subject, company) and _no_invented_claims(body, company)):
            return None
        return {"subject": subject[:150], "body": body[:3000]}
    return parse


def parse_sms(company: dict):
    def parse(raw: str) -> Optional[Dict[str, str]]:
        data = parse_json_object(raw)
        text = str((data or {}).get("text") or "").strip()
        if not text or not _placeholders_ok(text, SMS_KEYS) or not _no_invented_claims(text, company):
            return None
        fitted = fit_sms(text)
        return {"text": fitted} if fitted else None
    return parse


# ── Public ────────────────────────────────────────────────────────────────────

def _draft(company: dict, instructions: str, max_tokens: int, parse, template) -> Dict[str, str]:
    messages = [
        {"role": "system", "content": build_system_prompt(company, COPY_SYSTEM_PROMPT)},
        {"role": "user", "content": instructions},
    ]
    result = cloud_complete("campaign_script", messages, max_tokens, 0.5, parse(company))
    if result:
        draft, provider = result
        return {**draft, "provider": provider}
    return {**template(company), "provider": "template"}


def draft_email(company: dict) -> Dict[str, str]:
    return _draft(company, EMAIL_INSTRUCTIONS, 600, parse_email, template_email)


def draft_sms(company: dict) -> Dict[str, str]:
    return _draft(company, SMS_INSTRUCTIONS, 120, parse_sms, template_sms)


CHANNELS: List[str] = ["call", "email", "sms"]
