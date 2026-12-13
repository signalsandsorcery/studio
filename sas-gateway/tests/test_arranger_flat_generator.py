"""Flat generator (Phase 0): additive layer build, blends, auto-mix, determinism."""
import pytest

from app.services.arranger.contract import (
    GENERATOR_VERSION,
    ManifestError,
    sha256_of,
    validate_manifest,
)
from app.services.arranger.flat_generator import build_flat_contract
from tests.arranger_fixtures import make_manifest

BUNDLE_HASH = "ab" * 32


def build() -> dict:
    manifest = make_manifest()
    validate_manifest(manifest)
    return build_flat_contract(manifest, BUNDLE_HASH, seed=7, generator_version=GENERATOR_VERSION)


def test_contract_shape_and_provenance():
    c = build()
    assert c["contract_version"] == "arrangement/0"
    assert c["bundle_hash"] == BUNDLE_HASH
    assert c["project_bpm"] == 120.0
    assert c["sample_rate"] == 48000
    assert c["generator"] == {
        "name": "sas-arranger-flat",
        "version": GENERATOR_VERSION,
        "seed": 7,
    }
    # 5 stems → 5 refs, each carrying content hash + role + bars
    assert len(c["stem_refs"]) == 5
    for ref in c["stem_refs"].values():
        assert len(ref["content_hash"]) == 64
        assert ref["bars"] == 8


def test_blocks_are_sections_with_one_blend_between_scenes():
    c = build()
    kinds = [b["kind"] for b in c["blocks"]]
    # sc_a section, blend a→b, sc_b section
    assert kinds == ["section", "blend", "section"]
    section_a, blend, section_b = c["blocks"]
    assert section_a["length_bars"] == 16  # 8 bars × repeat_count 2
    assert section_b["length_bars"] == 8
    assert blend["length_bars"] == 4
    assert blend["from_scene"] == "sc_a"
    assert blend["to_scene"] == "sc_b"


def test_additive_layer_build_orders_buckets():
    c = build()
    section_a = c["blocks"][0]
    by_ref = {ln["stem_ref"]: ln for ln in section_a["lanes"]}
    refs = c["stem_refs"]
    enters = {
        refs[r]["role"]: ln["enter_bar"] for r, ln in by_ref.items()
    }
    # repeats=2: bucket0 (kicks) pass 0 → bar 1; bucket1 (bass) floor(2/4)=0 →
    # bar 1; bucket2 (pads) floor(4/4)=1 → bar 9 (second pass).
    assert enters["kicks"] == 1
    assert enters["bass"] == 1
    assert enters["pads"] == 9
    # Mid-section entries fade in; pass-0 entries don't (seams are the blend's job).
    assert by_ref[next(r for r in by_ref if refs[r]["role"] == "pads")]["fade_in_beats"] > 0
    assert by_ref[next(r for r in by_ref if refs[r]["role"] == "kicks")]["fade_in_beats"] == 0.0


def test_blend_incoming_lanes_only_include_bar1_layers():
    c = build()
    blend = c["blocks"][1]
    refs = c["stem_refs"]
    incoming = [ln["stem_ref"] for ln in blend["lanes"] if ln["direction"] == "in"]
    outgoing = [ln["stem_ref"] for ln in blend["lanes"] if ln["direction"] == "out"]
    # sc_b has repeat_count 1 → every layer enters at bar 1 → all 2 stems blend in.
    assert {refs[r]["scene_id"] for r in incoming} == {"sc_b"}
    assert len(incoming) == 2
    # All sc_a layers fade out.
    assert {refs[r]["scene_id"] for r in outgoing} == {"sc_a"}
    assert len(outgoing) == 3


def test_auto_mix_trims_toward_role_targets():
    c = build()
    gains = c["mix"]["stem_gain_db"]
    refs = c["stem_refs"]
    kick_ref = next(r for r, v in refs.items() if v["role"] == "kicks" and v["scene_id"] == "sc_a")
    # kicks target -13, measured -12.5 → trim -0.5 dB
    assert gains[kick_ref] == -0.5
    bass_ref = next(r for r, v in refs.items() if v["role"] == "bass")
    # bass target -13, measured -16 → +3 dB
    assert gains[bass_ref] == 3.0
    assert c["mix"]["master"]["target_lufs_i"] == -14.0


def test_artist_gain_replaces_role_lufs_auto_mix():
    """Mix carryover (2026-08-12): artist_gain_db is the starting mix VERBATIM —
    it replaces the role-LUFS trim and is deliberately unclamped (the artist's
    proportions are the point; the master chain owns absolute loudness)."""
    manifest = make_manifest()
    # First stem of scene A: the artist parked it far below the auto-mix window.
    manifest["scenes"][0]["stems"][0]["artist_gain_db"] = -18.5
    validate_manifest(manifest)
    c = build_flat_contract(manifest, BUNDLE_HASH, seed=7, generator_version=GENERATOR_VERSION)
    gains = c["mix"]["stem_gain_db"]
    refs = c["stem_refs"]
    # Refs are index-based per scene: the mutated stem is s_sc_a_0.
    assert gains["s_sc_a_0"] == -18.5
    # Stems WITHOUT the field keep the legacy role-LUFS behavior (mixed
    # bundles degrade per stem, not wholesale).
    bass_ref = next(r for r, v in refs.items() if v["role"] == "bass")
    assert gains[bass_ref] == 3.0


def test_contract_accepts_artist_gain_and_mix_hash():
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["artist_gain_db"] = -8.25
    manifest["scenes"][0]["stems"][0]["mix_hash"] = "mix:abc123"
    validate_manifest(manifest)  # additive fields — must not raise


def test_contract_rejects_malformed_artist_gain_and_mix_hash():
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["artist_gain_db"] = 99.0  # out of range
    with pytest.raises(ManifestError):
        validate_manifest(manifest)

    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["artist_gain_db"] = "loud"  # wrong type
    with pytest.raises(ManifestError):
        validate_manifest(manifest)

    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["mix_hash"] = ""  # empty string
    with pytest.raises(ManifestError):
        validate_manifest(manifest)


def test_generator_is_deterministic():
    assert sha256_of(build()) == sha256_of(build())
