"""Cloud chat models for script writing: Hugging Face first, then Groq.

Both providers expose the OpenAI ``/chat/completions`` format, so one small
stdlib client covers them. ``cloud_complete`` walks the chain and returns the
first usable reply together with the provider that produced it; ``None`` means
every configured provider was missing, out of quota or down, and the caller
falls back to the local GGUF model.

Live-call replies only come through here when "chat" is opted into
``CLOUD_TASKS``; by default calls stay on the local trained model.
"""
import json
import logging
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable, List, Optional, Tuple, TypeVar

from app import config

logger = logging.getLogger(__name__)
T = TypeVar("T")


@dataclass(frozen=True)
class Provider:
    name: str
    base: str
    key: str
    model: str


def providers(order: Optional[List[str]] = None) -> List[Provider]:
    """
    Configured providers in priority order (a provider without a key is
    skipped). ``order`` lists provider names to use instead of the default
    Hugging Face → Groq order; unknown names are ignored.
    """
    chain = [
        Provider("huggingface", config.HF_API_BASE, config.HF_API_KEY, config.HF_MODEL),
        Provider("groq", config.GROQ_API_BASE, config.GROQ_API_KEY, config.GROQ_MODEL),
    ]
    if order:
        by_name = {p.name: p for p in chain}
        chain = [by_name[name] for name in order if name in by_name]
    return [p for p in chain if p.key]


def _post(
    provider: Provider, messages: List[dict], max_tokens: int, temperature: float,
    timeout: Optional[float] = None,
) -> str:
    payload = {
        "model": provider.model,
        "messages": messages,
        "max_tokens": max(max_tokens, config.CLOUD_MIN_TOKENS),
        "temperature": temperature,
    }
    if "gpt-oss" in provider.model:
        # Short structured copy needs little thinking; keeps it fast and leaves
        # the token budget for the actual answer.
        payload["reasoning_effort"] = "low"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        provider.base + "/chat/completions",
        data=body,
        headers={
            "Authorization": "Bearer " + provider.key,
            "Content-Type": "application/json",
            "User-Agent": "llm-service/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout or config.CLOUD_TIMEOUT_S) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return str(data["choices"][0]["message"]["content"] or "")


def cloud_complete(
    task: str, messages: List[dict], max_tokens: int, temperature: float,
    parse: Callable[[str], Optional[T]],
    order: Optional[List[str]] = None, timeout: Optional[float] = None,
) -> Optional[Tuple[T, str]]:
    """
    ``(parse(reply), provider_name)`` from the first provider whose reply
    parses, or None.

    Never raises and never logs the key: a quota error (429), bad key (401),
    timeout or unusable reply on one provider just moves on to the next.
    """
    if task not in config.CLOUD_TASKS:
        return None
    extra = {"timeout": timeout} if timeout else {}
    for provider in providers(order):
        try:
            text = _post(provider, messages, max_tokens, temperature, **extra).strip()
            parsed = parse(text) if text else None
            if parsed:
                return parsed, provider.name
            logger.warning("%s gave an unusable reply for %s: %r", provider.name, task, text[:200])
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            logger.warning("%s failed for %s: HTTP %s %s", provider.name, task, e.code, detail)
        except Exception as e:  # timeout, DNS, bad JSON, ...
            logger.warning("%s failed for %s: %s", provider.name, task, e)
    return None
