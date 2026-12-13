"""Generator bridge: runs the ACTUAL bundled TS brain when node + the bundle
are present (dev machines / CI with node), falls back to the Python flat
generator otherwise — and both paths yield renderable contracts."""
import os
import shutil

import pytest

from app.config import settings
from app.services.arranger.contract import GENERATOR_VERSION, validate_manifest
from app.services.arranger.generator_bridge import generate_contract, remix_contract
from tests.arranger_fixtures import make_manifest

BUNDLE_JS = os.path.join(os.path.dirname(__file__), "..", "vendor", "generator.mjs")
HAS_BRAIN = shutil.which("node") is not None and os.path.isfile(BUNDLE_JS)


def test_fallback_to_flat_generator_when_brain_absent(monkeypatch):
    monkeypatch.setattr(settings, "arranger_generator_js_path", "/nope/generator.mjs")
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = generate_contract(manifest, "ab" * 32, 7, GENERATOR_VERSION)
    assert contract["generator"]["name"] == "sas-arranger-flat"


@pytest.mark.skipif(not HAS_BRAIN, reason="node or generator.mjs unavailable")
def test_brain_generates_a_formed_contract(monkeypatch):
    monkeypatch.setattr(
        settings, "arranger_generator_js_path", os.path.abspath(BUNDLE_JS)
    )
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = generate_contract(manifest, "ab" * 32, 7, GENERATOR_VERSION)
    assert contract["generator"]["name"] == "sas-arranger-brain"
    assert contract["plan"]["template_id"]
    form_roles = [b.get("form_role") for b in contract["blocks"] if b["kind"] == "section"]
    assert "intro" in form_roles or "verse" in form_roles
    # Deterministic across invocations.
    again = generate_contract(manifest, "ab" * 32, 7, GENERATOR_VERSION)
    assert again == contract


@pytest.mark.skipif(not HAS_BRAIN, reason="node or generator.mjs unavailable")
def test_brain_remix_rerolls_audibly_at_repeats_one(monkeypatch):
    monkeypatch.setattr(
        settings, "arranger_generator_js_path", os.path.abspath(BUNDLE_JS)
    )
    # A flat-shaped single-pass parent — the degenerate case the Python
    # variation couldn't move; the brain must change entries or roster.
    parent = {
        "contract_version": "arrangement/0",
        "bundle_hash": "cd" * 32,
        "project_bpm": 94,
        "sample_rate": 48000,
        "generator": {"name": "sas-arranger-flat", "version": "flat-0.1.0", "seed": 7},
        "stem_refs": {
            "r_kick": {"content_hash": "h1", "scene_id": "sc", "track_id": "t1",
                        "role": "kicks", "family": "neutral", "bars": 8},
            "r_bass": {"content_hash": "h2", "scene_id": "sc", "track_id": "t2",
                        "role": "bass", "family": "harmonic", "bars": 8},
            "r_pads": {"content_hash": "h3", "scene_id": "sc", "track_id": "t3",
                        "role": "pads", "family": "harmonic", "bars": 8},
        },
        "blocks": [{
            "block_id": "blk_01", "kind": "section", "scene_id": "sc",
            "length_bars": 8, "time_signature": "4/4",
            "lanes": [{"stem_ref": r, "enter_bar": 1, "fade_in_beats": 0}
                       for r in ("r_kick", "r_bass", "r_pads")],
        }],
        "mix": {"stem_gain_db": {}, "master": {"target_lufs_i": -14,
                                                 "limiter_ceiling_dbfs": -1}},
    }
    child = remix_contract(parent, "p", {"blk_01": "reroll"}, GENERATOR_VERSION)
    assert child["generator"]["name"] == "sas-arranger-brain"
    assert child["blocks"][0]["lanes"] != parent["blocks"][0]["lanes"] or len(
        child["blocks"][0]["lanes"]
    ) != len(parent["blocks"][0]["lanes"])
