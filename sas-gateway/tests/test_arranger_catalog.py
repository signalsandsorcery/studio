"""The SceneCatalog the gateway builds from a bundle manifest (S-064/S-079):
the same shape the desktop builds from its DB, so web and desktop agree."""
from app.services.arranger.desktop_catalog import catalog_from_manifest
from tests.arranger_fixtures import make_manifest


def test_mix_assets_tracks_carry_their_asset_kind():
    """S-079: CatalogTrack.assetKind (hit | riser | shot) from the manifest's
    asset_kind, so the editor offers mix-assets stems as placeable assets."""
    manifest = make_manifest()
    stems = manifest["scenes"][1]["stems"]  # sc_b: kick_b, lead_b
    stems[0]["asset_kind"] = "hit"
    stems[1]["asset_kind"] = "riser"
    tracks = {t["id"]: t for t in catalog_from_manifest(manifest)["tracks"]}
    assert tracks["t_kick_b"]["assetKind"] == "hit"
    assert tracks["t_lead_b"]["assetKind"] == "riser"
    assert "assetKind" not in tracks["t_kick_a"]  # absent on ordinary layers


def test_an_unknown_asset_kind_is_not_passed_through():
    manifest = make_manifest()
    manifest["scenes"][0]["stems"][0]["asset_kind"] = "explosion"
    track = catalog_from_manifest(manifest)["tracks"][0]
    assert "assetKind" not in track


def test_ordinary_catalogs_are_unchanged():
    tracks = catalog_from_manifest(make_manifest())["tracks"]
    assert all(set(t) == {"id", "homeSceneId", "role", "name", "stemRef"} for t in tracks)
