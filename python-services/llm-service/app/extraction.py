"""Post-call extraction: fill the campaign's collect fields from a call transcript.

``POST /extract`` returns ``{"values": {key: str | None}, "summary": str, "mode"}``.
Values are only what the lead actually said; anything not discussed is
``None`` rather than guessed, because these are stored as CRM data.
"""
import json
import logging
import re
from typing import Dict, List, Optional

from app import models
from app.config import QUALIFY_MAX_TRANSCRIPT_CHARS
from app.conversation import keyword_qualify
from app.prompts import _as_list, model_to_dict
from app.schemas import ExtractRequest

logger = logging.getLogger(__name__)

EXTRACT_SYSTEM_PROMPT = (
    "You extract CRM data from sales call transcripts. Use ONLY what the lead actually said. "
    "If something was not discussed, use null - never guess. Reply with ONE JSON object and nothing else."
)
MAX_VALUE_CHARS = 200
MAX_SUMMARY_CHARS = 500
EXTRACT_MAX_TOKENS = 320
INTEREST = {"qualified": "hot", "callback": "warm", "contacted": "warm", "not-interested": "cold", "voicemail": None}

_LEAD_LINE = re.compile(r"^\s*(lead|user|customer)\s*:\s*(.+)$", re.I | re.M)


def _lead_lines(transcript: str) -> List[str]:
    return [m.group(2).strip() for m in _LEAD_LINE.finditer(transcript or "")]


def fallback_extract(transcript: str, fields: List[dict], company: dict) -> Dict[str, object]:
    """Keyword-level extraction used without the model: conservative, mostly None."""
    lead_text = " ".join(_lead_lines(transcript)) or transcript or ""
    low = lead_text.lower()
    outcome = keyword_qualify(lead_text)["outcome"]
    values: Dict[str, Optional[str]] = {f["key"]: None for f in fields}
    for f in fields:
        key = f["key"]
        if "interest" in key and "service" not in key:
            values[key] = INTEREST.get(outcome)
        elif "service" in key:
            hits = [s for s in _as_list(company.get("services")) if s.lower() in low]
            values[key] = ", ".join(hits) or None
        elif "next_step" in key or "agreed" in key:
            values[key] = {"qualified": "Follow up as agreed", "callback": "Call back later",
                           "not-interested": "No follow-up"}.get(outcome)
    lines = _lead_lines(transcript)
    summary = ("Lead said: " + " / ".join(lines[:3])) if lines else "No lead speech captured."
    return {"values": values, "summary": summary[:MAX_SUMMARY_CHARS], "mode": "stub"}


def model_extract(transcript: str, fields: List[dict]) -> Optional[Dict[str, object]]:
    if models.llm is None:
        return None
    wanted = "\n".join(f'- "{f["key"]}": {f["label"]}' + (f' ({f["description"]})' if f.get("description") else "")
                       for f in fields)
    user = (
        "Transcript:\n" + transcript[:QUALIFY_MAX_TRANSCRIPT_CHARS * 2]
        + "\n\nReturn {\"values\": {...}, \"summary\": \"2-3 sentence summary of the call\"} where values has "
        + "exactly these keys:\n" + wanted
    )
    try:
        with models.llm_lock:
            result = models.llm.create_chat_completion(
                messages=[{"role": "system", "content": EXTRACT_SYSTEM_PROMPT}, {"role": "user", "content": user}],
                max_tokens=EXTRACT_MAX_TOKENS, temperature=0.1)
        match = re.search(r"\{.*\}", result["choices"][0]["message"]["content"], re.S)
        if match is None:
            return None
        data = json.loads(match.group(0))
        raw = data.get("values") if isinstance(data, dict) else None
        if not isinstance(raw, dict):
            return None
        values: Dict[str, Optional[str]] = {}
        for f in fields:
            v = raw.get(f["key"])
            if v is None or (isinstance(v, str) and v.strip().lower() in ("", "null", "none", "n/a", "unknown")):
                values[f["key"]] = None
            else:
                values[f["key"]] = (", ".join(map(str, v)) if isinstance(v, list) else str(v)).strip()[:MAX_VALUE_CHARS]
        summary = str(data.get("summary") or "").strip()[:MAX_SUMMARY_CHARS]
        return {"values": values, "summary": summary, "mode": "model"}
    except Exception as e:
        logger.warning("Extraction failed: %s", e)
        return None


def extract_call_data(request: ExtractRequest) -> Dict[str, object]:
    fields = [model_to_dict(f) for f in request.fields]
    company = model_to_dict(request.company) or {}
    fallback = fallback_extract(request.transcript, fields, company)
    result = model_extract(request.transcript, fields)
    if result is None:
        return fallback
    if not result["summary"]:
        result["summary"] = fallback["summary"]
    return result
