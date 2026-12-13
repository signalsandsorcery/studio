"""The model registry (app/llm_models.py) is the ONLY place a Google model id may be named."""
import re
from pathlib import Path

from app import constants, llm_models
from app.config import Settings
from app.routes import gemini_proxy, lyria_proxy

APP_DIR = Path(__file__).resolve().parent.parent / "app"
MODEL_LITERAL = re.compile(r"""['"](gemini|lyria)-[0-9a-z.\-]+['"]""")


def test_registry_ids_are_well_formed():
    for model_id in llm_models.GATEWAY_MODEL_IDS + llm_models.APP_MODEL_IDS:
        assert re.fullmatch(r"(gemini|lyria)-[0-9a-z.\-]+", model_id), model_id
    assert set(llm_models.MODEL_ROLES) == {"arranger_matrix", "arranger_edit", "lyria_clip"}


def test_no_model_literals_outside_registry():
    offenders = []
    for path in APP_DIR.rglob("*.py"):
        if path.name == "llm_models.py":
            continue
        for lineno, line in enumerate(path.read_text().splitlines(), 1):
            if MODEL_LITERAL.search(line):
                offenders.append(f"{path.relative_to(APP_DIR.parent)}:{lineno}: {line.strip()}")
    assert not offenders, "model ids belong in app/llm_models.py only:\n" + "\n".join(offenders)


def test_constants_no_longer_carries_model_ids():
    assert not hasattr(constants, "GEMINI_MODELS")


def test_config_defaults_come_from_registry():
    fields = Settings.model_fields
    assert fields["arranger_llm_model"].default == llm_models.MODEL_ROLES["arranger_matrix"]
    assert fields["arranger_edit_model"].default == llm_models.MODEL_ROLES["arranger_edit"]
    assert lyria_proxy.LYRIA_MODEL == llm_models.MODEL_ROLES["lyria_clip"]


def test_supports_thinking_families():
    yes = ["gemini-3.1-pro-preview", "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-flash-preview"]
    no = ["gemini-2.0-flash", "gemini-1.5-pro", "lyria-3-clip-preview", "gemini-3.1-flash-image", "gemini-3.8-live", "gemini-embedding-001", "gpt-4o"]
    for m in yes:
        assert llm_models.supports_thinking(m), m
    for m in no:
        assert not llm_models.supports_thinking(m), m
    # every text model the platform sends is thinking-capable
    for m in llm_models.APP_MODEL_IDS + (llm_models.GEMINI_PRO, llm_models.GEMINI_FLASH_LITE):
        assert llm_models.supports_thinking(m)
    assert gemini_proxy.supports_thinking is llm_models.supports_thinking
