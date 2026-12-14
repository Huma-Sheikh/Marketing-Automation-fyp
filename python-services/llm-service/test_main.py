"""
Unit + integration tests for the LLM chat service.
Runs in stub mode by default; model paths are exercised with a fake llama.cpp object.
Run: pytest python-services/llm-service/test_main.py -v
"""

import pytest
from fastapi.testclient import TestClient

import main
from app import models
from app.conversation import clamp_sentences, keyword_qualify
from app.prompts import OUTCOMES, SALES_RESPONSES, build_system_prompt

# Force stub mode regardless of whether a GGUF is present locally.
models.llm = None

# Never call real cloud APIs from tests, even if .env holds real keys.
from app import cloud, config  # noqa: E402
config.HF_API_KEY = ""
config.GROQ_API_KEY = ""

client = TestClient(main.app)

HISTORY = {"conversation_history": [{"role": "user", "content": "Hi, who is this?"}]}


class FakeLlm:
    """Stands in for llama_cpp.Llama; records the messages it was given."""

    def __init__(self, reply="", fail=False):
        self.reply, self.fail, self.calls = reply, fail, []

    def create_chat_completion(self, messages, **kwargs):
        self.calls.append({"messages": messages, **kwargs})
        if self.fail:
            raise RuntimeError("inference failed")
        return {"choices": [{"message": {"content": self.reply}}]}


@pytest.fixture
def fake_llm(monkeypatch):
    def install(**kwargs):
        llm = FakeLlm(**kwargs)
        monkeypatch.setattr(models, "llm", llm)
        return llm
    return install


# ─── /health ──────────────────────────────────────────────────────────────────

class TestHealth:
    def test_stub_mode(self):
        body = client.get("/health").json()
        assert body["status"] == "ok"
        assert body["llm_loaded"] is False
        assert body["mode"] == "stub"
        assert body["model"].endswith(".gguf")


# ─── /chat ────────────────────────────────────────────────────────────────────

class TestChat:
    def test_stub_reply_is_scripted(self):
        body = client.post("/chat", json=HISTORY).json()
        assert body["mode"] == "stub"
        assert body["response"] in SALES_RESPONSES

    def test_invalid_body_is_422(self):
        assert client.post("/chat", json={"max_tokens": 10}).status_code == 422

    def test_model_reply_is_clamped(self, fake_llm):
        fake_llm(reply="One. Two! Three? Four.")
        body = client.post("/chat", json=HISTORY).json()
        assert body == {"response": "One. Two!", "mode": "model"}

    def test_company_facts_reach_system_prompt(self, fake_llm):
        llm = fake_llm(reply="Hello there.")
        client.post("/chat", json={**HISTORY, "company": {"name": "Bright Smile Dental"}})
        assert "Bright Smile Dental" in llm.calls[0]["messages"][0]["content"]

    def test_max_tokens_is_capped(self, fake_llm):
        llm = fake_llm(reply="Hi.")
        client.post("/chat", json={**HISTORY, "max_tokens": 10_000})
        assert llm.calls[0]["max_tokens"] <= 80

    def test_history_is_trimmed(self, fake_llm):
        llm = fake_llm(reply="Hi.")
        history = [{"role": "user", "content": f"m{i}"} for i in range(20)]
        client.post("/chat", json={"conversation_history": history})
        assert len(llm.calls[0]["messages"]) == 1 + 6

    def test_model_failure_falls_back_to_stub(self, fake_llm):
        fake_llm(fail=True)
        assert client.post("/chat", json=HISTORY).json()["mode"] == "stub"

    def test_empty_model_reply_falls_back_to_stub(self, fake_llm):
        fake_llm(reply="   ")
        assert client.post("/chat", json=HISTORY).json()["mode"] == "stub"


# ─── /qualify ─────────────────────────────────────────────────────────────────

class TestQualify:
    @pytest.mark.parametrize("transcript,outcome", [
        ("No thanks, not interested", "not-interested"),
        ("Can you call back next week?", "callback"),
        ("Please leave a message after the tone", "voicemail"),
        ("Yes, send me a demo", "qualified"),
        ("Hmm okay", "contacted"),
    ])
    def test_stub_keyword_outcomes(self, transcript, outcome):
        body = client.post("/qualify", json={"transcript": transcript}).json()
        assert body["outcome"] == outcome
        assert body["mode"] == "stub"
        assert 0 <= body["score"] <= 100

    def test_model_json_is_used(self, fake_llm):
        fake_llm(reply='Sure: {"outcome": "callback", "score": 150, "notes": "wants Friday"}')
        body = client.post("/qualify", json={"transcript": "call me Friday"}).json()
        assert body == {"outcome": "callback", "score": 100, "notes": "wants Friday", "mode": "model"}

    def test_unknown_model_outcome_falls_back(self, fake_llm):
        fake_llm(reply='{"outcome": "maybe", "score": 50}')
        assert client.post("/qualify", json={"transcript": "yes"}).json()["mode"] == "stub"

    def test_non_json_model_output_falls_back(self, fake_llm):
        fake_llm(reply="I think they were qualified")
        assert client.post("/qualify", json={"transcript": "yes"}).json()["outcome"] == "qualified"

    def test_missing_transcript_is_422(self):
        assert client.post("/qualify", json={}).status_code == 422


# ─── pure helpers ─────────────────────────────────────────────────────────────

class TestClampSentences:
    def test_keeps_decimals_intact(self):
        assert clamp_sentences("We are rated 4.9 stars. Want a demo? Great.") == "We are rated 4.9 stars. Want a demo?"

    def test_drops_trailing_fragment(self):
        assert clamp_sentences("Hello there. And then", limit=5) == "Hello there."

    def test_no_terminator_returns_text(self):
        assert clamp_sentences("  no punctuation  ") == "no punctuation"

    def test_zero_limit_disables_cap(self):
        assert clamp_sentences("A. B. C.", limit=0) == "A. B. C."


class TestPrompts:
    def test_keyword_outcomes_are_valid(self):
        for t in ["stop calling", "call back", "voicemail", "demo", "hello"]:
            assert keyword_qualify(t)["outcome"] in OUTCOMES

    def test_no_company_returns_base_prompt(self):
        assert build_system_prompt(None, "BASE") == "BASE"


# ─── /script (per-lead call plan) ─────────────────────────────────────────────

from app import research as research_mod  # noqa: E402
from app.research import build_research, extract_page, normalise_url  # noqa: E402
from app.script import template_script  # noqa: E402

COMPANY = {
    "name": "Bright Smile Dental", "agent_name": "Sara", "industry": "dental clinic",
    "services": ["Teeth whitening", "Dental implants for clinics"], "not_services": ["Orthodontics"],
    "pricing": "from $99", "cta": "Book a free consultation",
}
LEAD = {"first_name": "Ali", "company": "Smile Hub", "job_title": "Owner", "website": "smilehub.example"}


@pytest.fixture
def no_web(monkeypatch):
    """Never touch the network from tests."""
    monkeypatch.setattr(research_mod, "fetch_website", lambda url: None)
    import app.script as script_mod
    monkeypatch.setattr(script_mod, "fetch_website", lambda url: None)


class TestScript:
    def test_stub_script_uses_onboarding_facts(self, no_web):
        body = client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()
        assert body["mode"] == "stub"
        assert "Ali" in body["opening"] and "Sara" in body["opening"] and "Bright Smile Dental" in body["opening"]
        assert body["call_goal"] == "Book a free consultation"
        assert len(body["talking_points"]) >= 1
        assert len(body["discovery_questions"]) == 3
        # Services NOT offered get an honest answer prepared.
        assert any("Orthodontics" in o["objection"] for o in body["objection_handling"])
        assert any("$99" in o["response"] for o in body["objection_handling"])

    def test_script_without_company_still_complete(self, no_web):
        body = client.post("/script", json={"lead": {"first_name": "Ali"}}).json()
        for key in ("opening", "call_goal", "talking_points", "discovery_questions", "objection_handling"):
            assert body[key]

    def test_missing_lead_is_422(self):
        assert client.post("/script", json={"company": COMPANY}).status_code == 422

    def test_model_fields_override_template(self, no_web, fake_llm):
        llm = fake_llm(reply='Here: {"opening": "Hi Ali, Sara here. Saw Smile Hub opened a new branch. Got a minute? Extra.", '
                             '"talking_points": ["Whitening for new patients"], "objection_handling": [{"objection": "x"}]}')
        body = client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()
        assert body["mode"] == "model"
        assert body["opening"].startswith("Hi Ali, Sara here.")
        assert not body["opening"].endswith("Extra.")         # clamped to 3 sentences
        assert body["talking_points"] == ["Whitening for new patients"]
        # Invalid objections from the model are ignored -> template ones kept.
        assert all(o["response"] for o in body["objection_handling"])
        # The company facts and the never-offer list reached the model.
        system = llm.calls[0]["messages"][0]["content"]
        assert "Orthodontics" in system and "do NOT provide" in system

    def test_unusable_model_output_falls_back(self, no_web, fake_llm):
        fake_llm(reply="sorry, no json")
        assert client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()["mode"] == "stub"

    def test_ranks_relevant_service_first(self):
        script = template_script(COMPANY, {"company": "Clinic Group", "notes": "runs several dental clinics"},
                                 {"facts": [], "summary": ""})
        assert "implants" in script["opening"].lower()


class TestChatWithPlan:
    def test_call_plan_reaches_system_prompt(self, fake_llm):
        llm = fake_llm(reply="Sure.")
        client.post("/chat", json={**HISTORY, "company": COMPANY, "call_plan": {
            "lead_name": "Ali", "call_goal": "Book a consult",
            "objection_handling": [{"objection": "Too pricey", "response": "From $99"}]}})
        system = llm.calls[0]["messages"][0]["content"]
        assert "speaking with Ali" in system and "Book a consult" in system and "Too pricey" in system

    def test_plan_without_company(self):
        prompt = build_system_prompt(None, "BASE", {"call_goal": "Book"})
        assert prompt.startswith("BASE") and "Book" in prompt


class TestResearch:
    def test_extract_page(self):
        page = extract_page("<html><head><title>Smile Hub</title><meta name='description' content='Family dentist'>"
                            "<script>var x=1</script></head><body><nav>Menu</nav><p>We open late on Fridays.</p></body></html>")
        assert page["title"] == "Smile Hub"
        assert page["description"] == "Family dentist"
        assert "open late" in page["text"] and "var x" not in page["text"] and "Menu" not in page["text"]

    def test_normalise_url(self):
        assert normalise_url("example.com") == "https://example.com"
        assert normalise_url("ftp://example.com") is None
        assert normalise_url("") is None

    @pytest.mark.parametrize("url", ["http://127.0.0.1/", "http://localhost:8004/health",
                                     "http://169.254.169.254/latest/meta-data", "http://10.0.0.5/"])
    def test_private_addresses_blocked(self, url):
        assert research_mod.is_safe_url(url) is False
        assert research_mod.fetch_website(url) is None

    def test_brief_combines_lead_and_website(self):
        brief = build_research({"first_name": "Ali", "company": "Smile Hub", "job_title": "Owner"},
                               {"title": "Smile Hub", "description": "Family dentist in Lahore", "text": ""})
        assert brief["website_used"] is True
        assert "Owner at Smile Hub" in brief["summary"] and "Family dentist" in brief["summary"]


# ─── /campaign-script, base-script tailoring, /extract ────────────────────────

class TestCampaignScript:
    def test_stub_script_is_complete_and_uses_profile(self):
        body = client.post("/campaign-script", json={"company": COMPANY}).json()
        assert body["mode"] == "stub"
        assert "{{firstName}}" in body["opening"] and "Sara" in body["opening"]
        assert body["call_goal"] == "Book a free consultation"
        assert body["talking_points"] and body["discovery_questions"] and body["closing"]
        assert any("Orthodontics" in o["objection"] for o in body["objection_handling"])
        labels = [f["label"] for f in body["collect_fields"]]
        assert "Interest level" in labels and "Appointment date and time" in labels
        assert all(f["key"] and " " not in f["key"] for f in body["collect_fields"])

    def test_model_writes_points_and_questions_only(self, fake_llm):
        fake_llm(reply='Sure {"opening": "Hi {{lastName}} rambling", '
                       '"talking_points": ["Whitening in one visit", "Same-day appointments", "{{company}} bad"], '
                       '"discovery_questions": ["When did you last see a dentist?", "Any sensitivity?"]}')
        body = client.post("/campaign-script", json={"company": COMPANY}).json()
        assert body["mode"] == "model"
        assert body["talking_points"] == ["Whitening in one visit", "Same-day appointments"]
        assert body["discovery_questions"] == ["When did you last see a dentist?", "Any sensitivity?"]
        # Opening, collect fields and never-offer answers stay from the profile template.
        assert "Sara" in body["opening"] and "{{lastName}}" not in body["opening"]
        assert any("Orthodontics" in o["objection"] for o in body["objection_handling"])
        assert len(body["collect_fields"]) >= 5

    def test_invented_claims_are_dropped(self, fake_llm):
        fake_llm(reply='{"talking_points": ["We are the best in town", "Whitening in one visit", "Free first check-up"]}')
        body = client.post("/campaign-script", json={"company": COMPANY}).json()
        assert body["talking_points"] == ["Whitening in one visit", "Free first check-up"]

    def test_claims_the_business_made_itself_are_kept(self, fake_llm):
        fake_llm(reply='{"talking_points": ["Rated best clinic in Lahore", "Whitening in one visit"]}')
        company = {**COMPANY, "proof": "Voted best clinic in Lahore 2024"}
        body = client.post("/campaign-script", json={"company": company}).json()
        assert body["talking_points"] == ["Rated best clinic in Lahore", "Whitening in one visit"]

    def test_rambling_model_output_falls_back(self, fake_llm):
        fake_llm(reply='{"talking_points": ["' + "word " * 40 + '"]}')
        assert client.post("/campaign-script", json={"company": COMPANY}).json()["mode"] == "stub"


class TestBaseScript:
    BASE = {
        "opening": "Hi {{firstName}}, Sara here about {{company}}.",
        "call_goal": "Book a whitening slot",
        "discovery_questions": ["How often does {{company}} get new patients?"],
        "closing": "Thanks {{firstName}}!",
        "collect_fields": [{"key": "budget", "label": "Budget"}],
    }

    def test_base_script_is_followed_and_rendered(self, no_web):
        body = client.post("/script", json={"company": COMPANY, "lead": LEAD, "base_script": self.BASE}).json()
        assert body["opening"] == "Hi Ali, Sara here about Smile Hub."
        assert body["call_goal"] == "Book a whitening slot"
        assert body["discovery_questions"] == ["How often does Smile Hub get new patients?"]
        assert body["closing"] == "Thanks Ali!"
        assert body["collect"] == ["Budget"]

    def test_model_may_only_personalise_opening(self, no_web, fake_llm):
        fake_llm(reply='{"opening": "Hi Ali, congrats on the new branch.", "call_goal": "Sell everything"}')
        body = client.post("/script", json={"company": COMPANY, "lead": LEAD, "base_script": self.BASE}).json()
        assert body["opening"] == "Hi Ali, congrats on the new branch."
        assert body["call_goal"] == "Book a whitening slot"

    def test_missing_name_falls_back(self, no_web):
        body = client.post("/script", json={"lead": {}, "base_script": self.BASE}).json()
        assert body["opening"] == "Hi there, Sara here about your business."

    def test_collect_list_reaches_chat_prompt(self):
        prompt = build_system_prompt(None, "BASE", {"collect": ["Budget"], "closing": "Bye"})
        assert "Find out during the call" in prompt and "Budget" in prompt and "To close: Bye" in prompt


FIELDS = [{"key": "interest_level", "label": "Interest level"},
          {"key": "service_they_are_interested_in", "label": "Service"},
          {"key": "budget", "label": "Budget"}]
TRANSCRIPT = "Agent: Hi Ali.\nLead: Yes, I'm interested in teeth whitening, send me a demo.\nAgent: Great."


class TestExtract:
    def test_stub_extraction_is_conservative(self):
        body = client.post("/extract", json={"transcript": TRANSCRIPT, "fields": FIELDS, "company": COMPANY}).json()
        assert body["mode"] == "stub"
        assert body["values"]["interest_level"] == "hot"
        assert body["values"]["service_they_are_interested_in"] == "Teeth whitening"
        assert body["values"]["budget"] is None          # never guessed
        assert "teeth whitening" in body["summary"]

    def test_model_extraction(self, fake_llm):
        fake_llm(reply='{"values": {"interest_level": "hot", "budget": "null", "extra": "x"}, "summary": "Wants whitening."}')
        body = client.post("/extract", json={"transcript": TRANSCRIPT, "fields": FIELDS}).json()
        assert body == {"values": {"interest_level": "hot", "service_they_are_interested_in": None, "budget": None},
                        "summary": "Wants whitening.", "mode": "model"}

    def test_bad_model_output_falls_back(self, fake_llm):
        fake_llm(reply="no json")
        assert client.post("/extract", json={"transcript": TRANSCRIPT, "fields": FIELDS}).json()["mode"] == "stub"


# ─── cloud chain: Hugging Face -> Groq -> local -> template ────────────────────

import json as _json  # noqa: E402
import urllib.error  # noqa: E402

GOOD_SCRIPT = _json.dumps({"opening": "Hi Ali, Sara from Bright Smile here. Got a minute?",
                           "talking_points": ["Whitening in one visit", "Free first check-up"]})


@pytest.fixture
def cloud_chain(monkeypatch, no_web):
    """Both keys set; each provider's reply (or exception) scripted per test."""
    monkeypatch.setattr(config, "HF_API_KEY", "hf_test")
    monkeypatch.setattr(config, "GROQ_API_KEY", "gsk_test")
    calls = []

    def install(**replies):
        def fake_post(provider, messages, max_tokens, temperature):
            calls.append(provider.name)
            reply = replies.get(provider.name, RuntimeError("down"))
            if isinstance(reply, Exception):
                raise reply
            return reply
        monkeypatch.setattr(cloud, "_post", fake_post)
        return calls
    return install


class TestCloudChain:
    def test_hugging_face_is_tried_first(self, cloud_chain):
        calls = cloud_chain(huggingface=GOOD_SCRIPT, groq=GOOD_SCRIPT)
        body = client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()
        assert calls == ["huggingface"]
        assert body["provider"] == "huggingface" and body["mode"] == "model"
        assert body["opening"].startswith("Hi Ali, Sara")

    def test_falls_back_to_groq_on_quota_error(self, cloud_chain):
        err = urllib.error.HTTPError("u", 429, "Too Many Requests", {}, None)
        calls = cloud_chain(huggingface=err, groq=GOOD_SCRIPT)
        body = client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()
        assert calls == ["huggingface", "groq"] and body["provider"] == "groq"

    def test_unusable_cloud_reply_moves_on(self, cloud_chain):
        calls = cloud_chain(huggingface="sorry, I cannot", groq=GOOD_SCRIPT)
        assert client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()["provider"] == "groq"
        assert calls == ["huggingface", "groq"]

    def test_falls_back_to_local_model_then_template(self, cloud_chain, fake_llm):
        cloud_chain()  # both down
        fake_llm(reply=GOOD_SCRIPT)
        assert client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()["provider"] == "local"
        models.llm = None
        assert client.post("/script", json={"company": COMPANY, "lead": LEAD}).json()["provider"] == "template"

    def test_provider_without_key_is_skipped(self, cloud_chain, monkeypatch):
        monkeypatch.setattr(config, "HF_API_KEY", "")
        calls = cloud_chain(groq=GOOD_SCRIPT)
        client.post("/script", json={"company": COMPANY, "lead": LEAD})
        assert calls == ["groq"]

    def test_live_calls_never_use_the_cloud(self, cloud_chain):
        calls = cloud_chain(huggingface=GOOD_SCRIPT, groq=GOOD_SCRIPT)
        assert client.post("/chat", json=HISTORY).status_code == 200
        assert client.post("/qualify", json={"transcript": "yes"}).status_code == 200
        assert calls == []

    def test_cloud_writes_full_campaign_script_with_checks(self, cloud_chain):
        cloud_chain(huggingface=_json.dumps({
            "opening": "Hi {{firstName}}, this is Sara from Bright Smile Dental. We help clinics like {{company}} brighten smiles. Got a minute?",
            "talking_points": ["Whitening in one visit", "We are the best in Lahore", "Free first check-up"],
            "discovery_questions": ["How do patients book today?", "Any sensitivity concerns?"],
            "objection_handling": [{"objection": "Too expensive", "response": "Whitening starts from $99."},
                                   {"objection": "Busy", "response": "When suits you for a two-minute call?"}],
            "closing": "Thanks {{firstName}}, I'll send the booking link now.",
            "collect_fields": [{"label": "Budget"}, {"label": "Preferred day"}, {"label": "Interest level"}],
        }))
        body = client.post("/campaign-script", json={"company": COMPANY}).json()
        assert body["provider"] == "huggingface"
        assert body["opening"].startswith("Hi {{firstName}}, this is Sara")
        assert body["talking_points"] == ["Whitening in one visit", "Free first check-up"]  # claim dropped
        assert body["closing"] == "Thanks {{firstName}}, I'll send the booking link now."
        assert [f["key"] for f in body["collect_fields"]] == ["budget", "preferred_day", "interest_level"]
        assert body["call_goal"] == "Book a free consultation"  # always the tenant's own CTA
        assert any("Orthodontics" in o["objection"] for o in body["objection_handling"])

    def test_bad_cloud_opening_keeps_template_opening(self, cloud_chain):
        cloud_chain(huggingface=_json.dumps({
            "opening": "Hello {{lastName}} from {{company}}",
            "talking_points": ["Whitening in one visit", "Free first check-up"],
        }))
        body = client.post("/campaign-script", json={"company": COMPANY}).json()
        assert "{{lastName}}" not in body["opening"] and "Sara" in body["opening"]
        assert body["talking_points"] == ["Whitening in one visit", "Free first check-up"]


class TestCloudLiveCalls:
    """Opt-in: "chat" in CLOUD_LLM_TASKS answers live calls in the cloud first."""

    @pytest.fixture
    def chat_cloud(self, monkeypatch):
        monkeypatch.setattr(config, "HF_API_KEY", "hf_test")
        monkeypatch.setattr(config, "GROQ_API_KEY", "gsk_test")
        monkeypatch.setattr(config, "CLOUD_TASKS", {"script", "campaign_script", "chat"})
        calls = []

        def install(**replies):
            def fake_post(provider, messages, max_tokens, temperature, timeout=None):
                calls.append((provider.name, timeout))
                reply = replies.get(provider.name, RuntimeError("down"))
                if isinstance(reply, Exception):
                    raise reply
                return reply
            monkeypatch.setattr(cloud, "_post", fake_post)
            return calls
        return install

    def test_groq_answers_first_with_a_short_timeout(self, chat_cloud):
        calls = chat_cloud(groq="Sara from Acme here. We fix leaky roofs. Want a quote? Bye.", huggingface="unused")
        data = client.post("/chat", json=HISTORY).json()
        assert data == {"response": "Sara from Acme here. We fix leaky roofs.", "mode": "cloud", "provider": "groq"}
        assert calls == [("groq", config.CLOUD_CHAT_TIMEOUT_S)]

    def test_falls_back_to_hugging_face_then_local_model(self, chat_cloud, fake_llm):
        calls = chat_cloud()  # both providers down
        fake_llm(reply="Local model reply.")
        data = client.post("/chat", json=HISTORY).json()
        assert data == {"response": "Local model reply.", "mode": "model"}
        assert [name for name, _ in calls] == ["groq", "huggingface"]

    def test_system_prompt_and_history_go_to_the_cloud(self, chat_cloud, monkeypatch):
        seen = {}

        def fake_post(provider, messages, max_tokens, temperature, timeout=None):
            seen["messages"] = messages
            return "Hello there."
        chat_cloud()
        monkeypatch.setattr(cloud, "_post", fake_post)
        client.post("/chat", json=HISTORY)
        assert seen["messages"][0]["role"] == "system"
        assert seen["messages"][-1] == {"role": "user", "content": "Hi, who is this?"}

    def test_health_reports_cloud_chat(self, chat_cloud):
        assert client.get("/health").json()["cloud_chat"] is True

    def test_local_model_can_be_skipped(self, monkeypatch, tmp_path):
        monkeypatch.setattr(models, "LOAD_LOCAL_MODEL", False)
        monkeypatch.setattr(models, "llm", None)
        models.load_models()
        assert models.llm is None


class TestDotenv:
    def test_env_file_loaded_but_real_env_wins(self, tmp_path, monkeypatch):
        env = tmp_path / ".env"
        env.write_text("# comment\nFOO_TEST_KEY=from-file\nBAR_TEST_KEY='quoted'\n", encoding="utf-8")
        monkeypatch.setenv("FOO_TEST_KEY", "from-env")
        monkeypatch.delenv("BAR_TEST_KEY", raising=False)
        config._load_dotenv(str(env))
        import os
        assert os.environ["FOO_TEST_KEY"] == "from-env"
        assert os.environ["BAR_TEST_KEY"] == "quoted"
        monkeypatch.delenv("BAR_TEST_KEY")


# ─── /campaign-content: per-channel drafts ────────────────────────────────────

import re as _re  # noqa: E402

from app.outreach_copy import template_email, template_sms  # noqa: E402


class TestCampaignContent:
    def test_only_requested_channels(self):
        body = client.post("/campaign-content", json={"company": COMPANY, "channels": ["email", "sms"]}).json()
        assert set(body) == {"email", "sms"}

    def test_all_channels_template(self):
        body = client.post("/campaign-content", json={"company": COMPANY, "channels": ["call", "email", "sms"]}).json()
        assert body["call"]["opening"] and body["call"]["collect_fields"]
        assert body["email"]["provider"] == "template" and "{{company}}" in body["email"]["subject"]
        assert body["email"]["body"].startswith("Hi {{firstName}},") and "Sara" in body["email"]["body"]
        assert body["sms"]["provider"] == "template"

    def test_sms_fits_one_message_with_opt_out(self):
        long = {**COMPANY, "name": "A Very Long Dental Clinic Name Limited", "cta": "Book a free consultation with our team this week"}
        text = template_sms(long)["text"]
        assert len(text) <= 150 and "STOP" in text and text.startswith("Hi {{firstName}}")

    def test_email_uses_only_email_keys(self):
        email = template_email(COMPANY)
        keys = set(_re.findall(r"\{\{[^}]*\}\}", email["subject"] + email["body"]))
        assert keys <= {"{{firstName}}", "{{lastName}}", "{{company}}", "{{jobTitle}}"}

    def test_cloud_drafts_used_when_valid(self, cloud_chain):
        def reply_for(provider, messages, max_tokens, temperature):
            if "SMS" in messages[1]["content"]:
                return '{"text": "Hi {{firstName}}, Sara from Bright Smile. Free whitening check this week? Reply YES"}'
            return ('{"subject": "Brighter smiles at {{company}}", "body": "Hi {{firstName}}, ' + "word " * 40
                    + 'Book a free consultation? Sara, Bright Smile Dental"}')
        cloud_chain()
        cloud._post = reply_for
        body = client.post("/campaign-content", json={"company": COMPANY, "channels": ["email", "sms"]}).json()
        assert body["email"]["provider"] == "huggingface" and body["email"]["subject"] == "Brighter smiles at {{company}}"
        assert body["sms"]["provider"] == "huggingface" and body["sms"]["text"].endswith("Reply STOP to opt out.")

    def test_cloud_draft_with_wrong_keys_falls_back(self, cloud_chain):
        cloud_chain(huggingface='{"text": "Hi {{name}}, best clinic ever!"}',
                    groq='{"text": "Hi {{firstName}}, Sara here. We are the best in town!"}')
        body = client.post("/campaign-content", json={"company": COMPANY, "channels": ["sms"]}).json()
        assert body["sms"]["provider"] == "template"


class TestFilters:
    def test_sign_offs_are_not_claims(self):
        from app.campaign_script import _no_invented_claims
        assert _no_invented_claims("Thanks for your time. Best regards, Sara")
        assert not _no_invented_claims("We are the best clinic in town")

    def test_known_lead_facts_not_recorded(self, cloud_chain):
        cloud_chain(huggingface=_json.dumps({
            "talking_points": ["Whitening in one visit", "Free first check-up"],
            "collect_fields": [{"label": "First Name"}, {"label": "Phone Number"}, {"label": "Email"},
                               {"label": "Budget"}, {"label": "Preferred day"}],
        }))
        body = client.post("/campaign-script", json={"company": COMPANY}).json()
        # Only 2 useful fields remained -> the default list is kept.
        labels = [f["label"] for f in body["collect_fields"]]
        assert "First Name" not in labels and "Interest level" in labels
