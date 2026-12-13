"""J14 stem sidecars in the bundle/0 manifest (pinned by S-064 for S-069).

A layer-stem entry may carry, next to its `content_hash` (then the CYCLIC
render), two optional objects in the contract's own StemSidecar shape:

    "cold": {"content_hash": "<sha256 of the COLD wav>", "frames": N}
    "tail": {"content_hash": "<sha256 of the TAIL wav>", "frames": M}

Both files are ordinary manifest `files` entries (kind "stem"). bundle/0 stays
version 0: the fields are additive and old bundles parse unchanged. Contracts
copy them verbatim onto StemRef.cold / .tail.
"""
import copy

import pytest

from app.services.arranger.contract import GENERATOR_VERSION, ManifestError, validate_manifest
from app.services.arranger.desktop_catalog import contract_opts_from_manifest
from app.services.arranger.flat_generator import build_flat_contract
from tests.arranger_fixtures import fake_sha, make_manifest


def with_sidecars(manifest=None, *, tail_frames=211_680):
    manifest = copy.deepcopy(manifest or make_manifest())
    stem = manifest["scenes"][0]["stems"][0]  # sc_a / kick_a
    for edge, frames in (("cold", 768_000), ("tail", tail_frames)):
        sha = fake_sha(f"sc_a/kick_a/{edge}")
        manifest["files"].append({"sha256": sha, "size_bytes": 4 * frames,
                                  "logical_path": f"stems/sc_a/kick_a.{edge}.wav", "kind": "stem"})
        stem[edge] = {"content_hash": sha, "frames": frames}
    return manifest


def test_sidecars_parse():
    validate_manifest(with_sidecars())


def test_old_bundles_still_parse():
    validate_manifest(make_manifest())


@pytest.mark.parametrize("edge, value, needle", [
    ("cold", "abc", "must be an object"),
    ("cold", {"content_hash": fake_sha("nowhere"), "frames": 10}, "reference a manifest file"),
    ("cold", {"content_hash": fake_sha("sc_a/kick_a/cold"), "frames": 0}, "frames"),
    ("cold", {"content_hash": fake_sha("sc_a/kick_a/cold"), "frames": 1.5}, "frames"),
    ("cold", {"content_hash": fake_sha("sc_a/kick_a/cold"), "frames": True}, "frames"),
    ("tail", {"content_hash": fake_sha("sc_a/kick_a/tail"), "frames": 48_000 * 11}, "frames"),
])
def test_bad_sidecars_are_refused(edge, value, needle):
    manifest = with_sidecars()
    manifest["scenes"][0]["stems"][0][edge] = value
    with pytest.raises(ManifestError) as exc:
        validate_manifest(manifest)
    assert needle in str(exc.value) and edge in str(exc.value)


def test_the_flat_fallback_copies_sidecars_onto_stem_refs():
    contract = build_flat_contract(with_sidecars(), "cd" * 32, 0, GENERATOR_VERSION)
    kick = next(r for r in contract["stem_refs"].values() if r["track_id"] == "t_kick_a")
    assert kick["cold"] == {"content_hash": fake_sha("sc_a/kick_a/cold"), "frames": 768_000}
    assert kick["tail"] == {"content_hash": fake_sha("sc_a/kick_a/tail"), "frames": 211_680}
    others = [r for r in contract["stem_refs"].values() if r["track_id"] != "t_kick_a"]
    assert all("cold" not in r and "tail" not in r for r in others)


def test_the_flat_fallback_keeps_fill_tags():
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][1]["layer_kind"] = "fill"
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    tagged = [r for r in contract["stem_refs"].values() if r.get("layer_kind") == "fill"]
    assert [r["track_id"] for r in tagged] == ["t_bass_a"]


def test_the_desktop_contract_carries_sidecars():
    opts = contract_opts_from_manifest(with_sidecars(), "ab" * 32)
    assert opts["stems"]["t_kick_a"]["cold"]["frames"] == 768_000
    assert opts["stems"]["t_kick_a"]["tail"]["frames"] == 211_680
    assert "cold" not in opts["stems"]["t_bass_a"]
