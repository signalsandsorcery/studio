"""S-198 (web parity P3, D-072): the desktop composer's own silence — a
layer muted in Compose, or silent because another layer of its scene is
soloed or its bus is muted — rides each seal as the manifest's optional
`composer_silenced: {track_id: "muted"|"solo"|"bus"}`.

- validated strictly for shape (an object ≤ 1024; safe ids; a known reason),
  but an id that is not a track of this manifest is IGNORED, not refused: the
  desktop drops DB-muted layers from the bundle, so refusing its full
  composerSilence() map would wedge its seal; a stemless track has nothing to
  silence anyway;
- the catalog flags the track (`composerSilenced`) so the web plays it as
  externallyMuted;
- every desktop lowering unions those stems into contract.mix.stem_muted, so a
  cloud preview sounds like the desktop (the compiler plays them at gain 0);
- absent: the catalog and the contract are byte-identical to before.
"""
import copy
import uuid

import pytest

from app.models.arranger import Draft
from app.services.arranger import contract as manifest_contract
from app.services.arranger import desktop_catalog
from tests.arranger_fixtures import make_manifest
from tests.fake_contract import seeded_doc
from tests.test_arranger_sync_api import api, create, engine, fake_storage, post_ops, push  # noqa: F401


def _manifest(silenced):
    manifest = make_manifest()
    if silenced is not None:
        manifest["composer_silenced"] = silenced
    return manifest


def test_a_valid_map_passes():
    manifest_contract.validate_manifest(_manifest({"t_kick_a": "solo", "t_pads_a": "bus", "t_lead_b": "muted"}))
    manifest_contract.validate_manifest(_manifest({}))
    manifest_contract.validate_manifest(_manifest(None))


@pytest.mark.parametrize("silenced, needle", [
    (["t_kick_a"], "object"),
    ("t_kick_a", "object"),
    ({"t_kick_a": "loud"}, "reason"),
    ({"t_kick_a": 1}, "reason"),
    ({"t_kick_a": None}, "reason"),
    ({"a/../b": "solo"}, "track id"),
    ({f"t{n}": "solo" for n in range(1025)}, "at most 1024"),
])
def test_a_malformed_map_is_refused(silenced, needle):
    with pytest.raises(manifest_contract.ManifestError) as err:
        manifest_contract.validate_manifest(_manifest(silenced))
    assert "composer_silenced" in str(err.value) and needle in str(err.value)


def test_ids_that_are_not_tracks_of_this_manifest_are_ignored():
    manifest = _manifest({"t_kick_a": "solo", "t_dropped_muted": "muted"})
    manifest_contract.validate_manifest(manifest)  # not refused: the desktop drops muted layers
    assert desktop_catalog.composer_silenced(manifest) == {"t_kick_a": "solo"}


def test_the_catalog_flags_silenced_tracks_only():
    catalog = desktop_catalog.catalog_from_manifest(_manifest({"t_kick_a": "solo", "t_bass_a": "bus"}))
    flags = {t["id"]: t.get("composerSilenced") for t in catalog["tracks"]}
    assert flags == {"t_kick_a": "solo", "t_bass_a": "bus", "t_pads_a": None, "t_kick_b": None, "t_lead_b": None}
    assert "composerSilenced" not in next(t for t in catalog["tracks"] if t["id"] == "t_pads_a")


def test_without_the_field_nothing_changes():
    plain = desktop_catalog.catalog_from_manifest(make_manifest())
    assert desktop_catalog.catalog_from_manifest(_manifest({})) == plain
    contract = {"mix": {"stem_gain_db": {}}, "stem_refs": {"t_kick_a": {}}}
    out = desktop_catalog.finish_contract(copy.deepcopy(contract), {}, "arr-1", "0.8.0", composer_silenced={})
    assert out["mix"] == contract["mix"]


def test_the_contract_unions_composer_silence_into_stem_muted():
    contract = {"mix": {"stem_gain_db": {}, "stem_muted": ["t_lead_b"]},
                "stem_refs": {"t_kick_a": {}, "t_bass_a": {}, "t_lead_b": {}}}
    out = desktop_catalog.finish_contract(contract, {}, "arr-1", "0.8.0",
                                          composer_silenced={"t_kick_a": "solo", "t_lead_b": "muted",
                                                             "t_not_in_contract": "bus"})
    assert out["mix"]["stem_muted"] == ["t_kick_a", "t_lead_b"]  # sorted, no duplicates, only its stems


def test_end_to_end_a_seal_with_composer_silence(api, fake_storage, db):
    plan = push(api, fake_storage, db, manifest=_manifest({"t_bass_a": "solo"}))
    root = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a", "sc_b"])).json()
    contract = db.get(Draft, uuid.UUID(root["draft_id"])).contract
    assert "t_bass_a" in contract["mix"]["stem_muted"]
    body = api.get(f"/v1/arranger/drafts/{root['draft_id']}/doc").json()
    assert next(t for t in body["catalog"]["tracks"] if t["id"] == "t_bass_a")["composerSilenced"] == "solo"
    child = post_ops(api, root["draft_id"], [{"op": "rename_arrangement", "arrangementId": "arr-1",
                                              "name": "v2"}]).json()
    assert "t_bass_a" in db.get(Draft, uuid.UUID(child["draft_id"])).contract["mix"]["stem_muted"]
