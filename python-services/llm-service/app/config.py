"""Service configuration: every environment variable and tunable constant in one place."""
import os


def _load_dotenv(path: str) -> None:
    """
    Minimal .env loader (KEY=value lines, # comments) so API keys can live in
    python-services/llm-service/.env when the service is started directly
    (start-demo.ps1, uvicorn). Real environment variables always win, so
    docker-compose / a host's settings are never overridden by the file.
    """
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key, value = key.strip(), value.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = value
    except FileNotFoundError:
        pass


_load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))

# ── Model ─────────────────────────────────────────────────────────────────────
MODELS_DIR: str = "models"
MODEL_FILE: str = os.path.join(MODELS_DIR, "model-q4_K_M.gguf")
N_CTX: int = 2048

# ── Environment ───────────────────────────────────────────────────────────────
# CPU threads llama.cpp uses for inference.
N_THREADS: int = int(os.getenv("LLM_THREADS", "4"))
# Hard cap on sentences in a spoken /chat reply (<= 0 disables the cap).
MAX_REPLY_SENTENCES: int = int(os.getenv("LLM_MAX_SENTENCES", "2"))
# Generation is the expensive half of a turn, and clamp_sentences throws away
# anything past two sentences anyway — so generating the backend's default 150
# tokens just buys latency we then discard. Two sentences is ~40-60 tokens.
MAX_CHAT_TOKENS: int = int(os.getenv("LLM_MAX_CHAT_TOKENS", "80"))

# ── Prompt / generation limits ────────────────────────────────────────────────
MAX_PROFILE_CHARS: int = 1400        # cap on the injected company-facts block
MAX_PLAN_CHARS: int = 1000           # cap on the injected per-lead call plan
CHAT_HISTORY_TURNS: int = 6          # most recent messages sent to the model
CHAT_TEMPERATURE: float = 0.7
CHAT_TOP_P: float = 0.9
QUALIFY_MAX_TOKENS: int = 120
QUALIFY_TEMPERATURE: float = 0.1
QUALIFY_MAX_TRANSCRIPT_CHARS: int = 1500
QUALIFY_MAX_NOTES_CHARS: int = 200

# ── Per-lead script generation (/script) ─────────────────────────────────────
# Runs before the call is dialled, not inside a live turn, so it can afford a
# longer generation than /chat.
SCRIPT_MAX_TOKENS: int = int(os.getenv("LLM_SCRIPT_MAX_TOKENS", "380"))
SCRIPT_TEMPERATURE: float = 0.4
# How long /script waits for the model while live calls are using it before
# falling back to the template script.
SCRIPT_LOCK_WAIT_S: float = float(os.getenv("LLM_SCRIPT_LOCK_WAIT_S", "15"))
# Fetch the lead's website as part of researching them. Set to 0 in
# environments with no outbound internet.
LEAD_RESEARCH_FETCH: bool = os.getenv("LEAD_RESEARCH_FETCH", "1") not in ("0", "false", "False", "")
RESEARCH_TIMEOUT_S: float = float(os.getenv("LEAD_RESEARCH_TIMEOUT_S", "5"))
RESEARCH_MAX_BYTES: int = 300_000    # stop reading a page after this much HTML
RESEARCH_MAX_TEXT_CHARS: int = 700   # website text handed to the model

# ── Cloud models for script writing ──────────────────────────────────────────
# Script writing (/campaign-script and the per-lead /script) tries these in
# order: Hugging Face → Groq → the local GGUF model → the template. Live calls
# (/chat) stay on the local trained model unless "chat" is added to
# CLOUD_LLM_TASKS (below); /qualify always stays local.
# A provider without a key is simply skipped. Both speak the OpenAI
# chat-completions format.
HF_API_KEY: str = os.getenv("HF_API_KEY", "").strip()
HF_API_BASE: str = os.getenv("HF_API_BASE", "https://router.huggingface.co/v1").rstrip("/")
HF_MODEL: str = os.getenv("HF_MODEL", "meta-llama/Llama-3.1-8B-Instruct")

GROQ_API_KEY: str = os.getenv("GROQ_API_KEY", "").strip()
GROQ_API_BASE: str = os.getenv("GROQ_API_BASE", "https://api.groq.com/openai/v1").rstrip("/")
# Must be a model your Groq key can use: list them at https://console.groq.com/docs/models
GROQ_MODEL: str = os.getenv("GROQ_MODEL", "openai/gpt-oss-20b")
# Reasoning models (gpt-oss, qwen3) spend tokens thinking before they answer,
# so a small budget can come back empty. Cloud requests get at least this many.
CLOUD_MIN_TOKENS: int = int(os.getenv("CLOUD_LLM_MIN_TOKENS", "1500"))

# Per-provider request budget. Two cloud attempts plus the local fallback must
# still fit inside the backend's AI_TIMEOUT_SCRIPT_MS (60s by default).
CLOUD_TIMEOUT_S: float = float(os.getenv("CLOUD_LLM_TIMEOUT_S", "20"))
# Which tasks may use the cloud chain. Add "extract" to also run post-call
# data extraction in the cloud, and "chat" (opt-in) to answer live calls with a
# cloud model first — much faster on a small machine, but the call is then no
# longer voiced by the local trained model.
CLOUD_TASKS: set = {t.strip() for t in os.getenv("CLOUD_LLM_TASKS", "script,campaign_script").split(",") if t.strip()}

# ── Live calls in the cloud (only when "chat" is in CLOUD_LLM_TASKS) ──────────
# A caller is waiting in silence, so each provider gets a short budget before
# the next one (then the local model) is tried.
CLOUD_CHAT_TIMEOUT_S: float = float(os.getenv("CLOUD_CHAT_TIMEOUT_S", "6"))
# Provider order for live replies; Groq first because it answers fastest.
CLOUD_CHAT_PROVIDERS: list = [
    p.strip() for p in os.getenv("CLOUD_CHAT_PROVIDERS", "groq,huggingface").split(",") if p.strip()
]

# Set LLM_LOAD_LOCAL=0 to skip loading the ~1 GB local GGUF model at all, e.g.
# on a low-memory laptop with live calls in the cloud. Without it /qualify uses
# its keyword fallback and script writing falls back to the template.
LOAD_LOCAL_MODEL: bool = os.getenv("LLM_LOAD_LOCAL", "1") not in ("0", "false", "False", "")
