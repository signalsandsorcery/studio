"""Alt-track groups (brain-0.12.0) — the gateway's half.

Grouped stems are interchangeable ALTERNATIVES of one part: the brain plays
exactly one member per bar and alternates which one across sections. The
gateway's jobs are (1) validate the two additive manifest fields as the
enforcing end of the bundle/0 contract, and (2) thread the kill switch to the
brain so `ARRANGER_ALT_TRACKS=0` restores byte-identical prior output.
"""
import pytest

from app.config import settings
from app.services.arranger.contract import validate_manifest
from tests.arranger_fixtures import make_manifest


def _grouped_manifest():
    manifest = make_manifest()
    stems = manifest["scenes"][0]["stems"]
    assert len(stems) >= 2, "fixture must have two stems to group"
    stems[0]["alt_group_id"] = "grp-lead"
    stems[0]["alt_group_order"] = 0
    stems[1]["alt_group_id"] = "grp-lead"
    stems[1]["alt_group_order"] = 1
    return manifest


def test_validate_manifest_accepts_alt_group_tagging():
    validate_manifest(_grouped_manifest())


def test_validate_manifest_accepts_manifests_without_alt_fields():
    # The fields are additive: every pre-0.12.0 manifest stays valid.
    validate_manifest(make_manifest())


@pytest.mark.parametrize("bad_value", ["", 5, {}])
def test_validate_manifest_rejects_bad_alt_group_id(bad_value):
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["alt_group_id"] = bad_value
    with pytest.raises(Exception, match="alt_group_id"):
        validate_manifest(manifest)


@pytest.mark.parametrize("bad_value", [-1, "0", 1.5, True])
def test_validate_manifest_rejects_bad_alt_group_order(bad_value):
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["alt_group_id"] = "grp-lead"
    manifest["scenes"][0]["stems"][0]["alt_group_order"] = bad_value
    with pytest.raises(Exception, match="alt_group_order"):
        validate_manifest(manifest)


def test_alt_group_order_zero_is_valid():
    # 0 is the FIRST member (and the one the desktop bakes) — a falsy-value
    # check would wrongly reject it.
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["alt_group_id"] = "grp-lead"
    manifest["scenes"][0]["stems"][0]["alt_group_order"] = 0
    validate_manifest(manifest)


def test_kill_switch_defaults_on_and_threads_to_the_brain(monkeypatch):
    assert settings.arranger_alt_tracks is True

    captured = {}

    def fake_run_brain_raw(payload, *args, **kwargs):
        captured.update(payload)
        return None

    import app.services.arranger.generator_bridge as bridge

    monkeypatch.setattr(bridge, "_run_brain", fake_run_brain_raw)
    monkeypatch.setattr(settings, "arranger_alt_tracks", False)
    manifest = _grouped_manifest()
    bridge.generate_contract(manifest, "ab" * 32, 7, "flat-0.1.0")
    assert captured["alt_tracks"] is False

    monkeypatch.setattr(settings, "arranger_alt_tracks", True)
    bridge.generate_contract(manifest, "ab" * 32, 7, "flat-0.1.0")
    assert captured["alt_tracks"] is True
