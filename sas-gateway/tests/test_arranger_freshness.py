"""Metadata heartbeat (blueprint §7): snapshot route, retention, and the
per-layer freshness diff against the latest sealed bundle."""
import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import ProjectSnapshot
from app.models.user import User
from app.services.arranger.freshness import compute_freshness
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest


def make_snapshot(manifest, mutate=None, extra_track=None, drop_track=None):
    """Snapshot payload matching a manifest's layers (heartbeat mirror)."""
    scenes = []
    for scene in manifest["scenes"]:
        tracks = []
        for stem in scene["stems"]:
            if drop_track and stem["track_id"] == drop_track:
                continue
            recipe = stem["recipe_hash"]
            if mutate and stem["track_id"] == mutate:
                recipe = "recipe:CHANGED"
            tracks.append(
                {
                    "track_id": stem["track_id"],
                    "name": stem["name"],
                    "role": stem["role"],
                    "muted": False,
                    "recipe_hash": recipe,
                }
            )
        if extra_track and scene["scene_id"] == extra_track[0]:
            tracks.append(
                {
                    "track_id": extra_track[1],
                    "name": "New Layer",
                    "role": "lead",
                    "muted": False,
                    "recipe_hash": "recipe:new",
                }
            )
        scenes.append(
            {
                "scene_id": scene["scene_id"],
                "name": scene["name"],
                "bars": scene["bars"],
                "time_signature": scene["time_signature"],
                "tracks": tracks,
            }
        )
    return {"snapshot_version": 1, "document_id": "doc-123", "bpm": 120.0, "scenes": scenes}


# ---------------------------------------------------------------------------
# compute_freshness unit tests
# ---------------------------------------------------------------------------


def test_never_pushed_without_bundle():
    report = compute_freshness(make_snapshot(make_manifest()), None, None)
    assert report["state"] == "never_pushed"


def test_unknown_for_legacy_bundle_without_recipe_hashes():
    manifest = make_manifest()
    for scene in manifest["scenes"]:
        for stem in scene["stems"]:
            del stem["recipe_hash"]
    report = compute_freshness(make_snapshot(make_manifest()), manifest, "t0")
    assert report["state"] == "unknown"


def test_unknown_without_snapshot():
    report = compute_freshness(None, make_manifest(), "t0")
    assert report["state"] == "unknown"
    assert report["last_sealed_at"] == "t0"


def test_in_sync_when_hashes_match():
    manifest = make_manifest()
    report = compute_freshness(make_snapshot(manifest), manifest, "t0")
    assert report["state"] == "in_sync"
    assert report["changed"] == [] and report["added"] == [] and report["removed"] == []


def test_changed_added_removed():
    manifest = make_manifest()
    snap = make_snapshot(
        manifest,
        mutate="t_bass_a",
        extra_track=("sc_b", "t_new"),
        drop_track="t_pads_a",
    )
    report = compute_freshness(snap, manifest, "t0")
    assert report["state"] == "stale"
    assert [c["track_id"] for c in report["changed"]] == ["t_bass_a"]
    assert [a["track_id"] for a in report["added"]] == ["t_new"]
    assert [r["track_id"] for r in report["removed"]] == ["t_pads_a"]


def _with_mix_hashes(manifest, snap):
    """Stamp matching mix hashes on both sides (post-mix-carryover client)."""
    for scene_m, scene_s in zip(manifest["scenes"], snap["scenes"]):
        stems_by_track = {s["track_id"]: s for s in scene_m["stems"]}
        for tr in scene_s["tracks"]:
            stem = stems_by_track.get(tr["track_id"])
            if stem is not None:
                stem["mix_hash"] = f"mix:{tr['track_id']}:v1"
                tr["mix_hash"] = f"mix:{tr['track_id']}:v1"
    return manifest, snap


def test_mix_only_change_is_stale_and_flagged():
    """Mix carryover (2026-08-12): a fader/pan/bus edit flips mix_hash without
    touching recipe_hash — that IS staleness now, flagged mix_only so the UI
    can say the re-push is metadata-only (stems cache-hit)."""
    manifest, snap = _with_mix_hashes(make_manifest(), make_snapshot(make_manifest()))
    moved = snap["scenes"][0]["tracks"][0]
    moved["mix_hash"] = "mix:CHANGED"
    report = compute_freshness(snap, manifest, "t0")
    assert report["state"] == "stale"
    assert [c["track_id"] for c in report["changed"]] == [moved["track_id"]]
    assert report["changed"][0].get("mix_only") is True


def test_recipe_change_is_not_flagged_mix_only():
    manifest, snap = _with_mix_hashes(
        make_manifest(), make_snapshot(make_manifest(), mutate="t_bass_a")
    )
    report = compute_freshness(snap, manifest, "t0")
    assert report["state"] == "stale"
    changed = {c["track_id"]: c for c in report["changed"]}
    assert "t_bass_a" in changed
    assert changed["t_bass_a"].get("mix_only") is None


def test_missing_mix_hash_on_either_side_is_not_staleness():
    """Legacy tolerance: a pre-carryover bundle has no mix_hash — a new
    desktop's snapshot carrying one must NOT read as stale."""
    manifest = make_manifest()  # bundle without mix hashes
    snap = make_snapshot(manifest)
    for scene in snap["scenes"]:
        for tr in scene["tracks"]:
            tr["mix_hash"] = "mix:new-desktop"
    report = compute_freshness(snap, manifest, "t0")
    assert report["state"] == "in_sync"


def test_muted_snapshot_layers_are_ignored():
    manifest = make_manifest()
    snap = make_snapshot(manifest)
    snap["scenes"][0]["tracks"][0]["muted"] = True  # muted → not expected in bundle
    report = compute_freshness(snap, manifest, "t0")
    # The muted layer disappears from the snapshot side → reported as removed
    # (it IS in the bundle); that's the honest reading: re-push would drop it.
    assert report["state"] == "stale"
    assert len(report["removed"]) == 1


# ---------------------------------------------------------------------------
# Route tests
# ---------------------------------------------------------------------------


@pytest.fixture
def fake_storage():
    return FakeStorage()


@pytest.fixture
def arranger_client(client, fake_storage):
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "test_clerk_user_123",
        "email": "test@example.com",
    }
    app.dependency_overrides[get_storage] = lambda: fake_storage
    return client


def sealed_project(arranger_client, fake_storage, db):
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-123", "title": "T", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    return plan


def test_snapshot_route_reports_in_sync_and_stale(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    url = f"/v1/arranger/projects/{plan['project_id']}/snapshot"

    ok = arranger_client.post(url, json=make_snapshot(make_manifest()))
    assert ok.status_code == 200
    body = ok.json()
    assert len(body["snapshot_hash"]) == 64
    assert body["freshness"]["state"] == "in_sync"

    stale = arranger_client.post(
        url, json=make_snapshot(make_manifest(), mutate="t_kick_a")
    ).json()
    assert stale["freshness"]["state"] == "stale"
    assert [c["track_id"] for c in stale["freshness"]["changed"]] == ["t_kick_a"]


def test_snapshot_before_any_seal_is_never_pushed(arranger_client, db):
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-123", "title": "T", "manifest": make_manifest()},
    ).json()  # uploading — never sealed
    resp = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/snapshot",
        json=make_snapshot(make_manifest()),
    )
    assert resp.json()["freshness"]["state"] == "never_pushed"


def test_snapshot_retention_keeps_latest_five(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    url = f"/v1/arranger/projects/{plan['project_id']}/snapshot"
    for i in range(7):
        snap = make_snapshot(make_manifest())
        snap["bpm"] = 100.0 + i
        assert arranger_client.post(url, json=snap).status_code == 200
    assert db.query(ProjectSnapshot).count() == 5


def test_invalid_snapshot_is_422(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    resp = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/snapshot",
        json={"snapshot_version": 2},
    )
    assert resp.status_code == 422


def test_project_detail_includes_freshness(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    url = f"/v1/arranger/projects/{plan['project_id']}"
    # No snapshot yet → unknown (bundle exists with recipe hashes).
    assert arranger_client.get(url).json()["freshness"]["state"] == "unknown"
    arranger_client.post(
        f"{url}/snapshot", json=make_snapshot(make_manifest(), mutate="t_lead_b")
    )
    detail = arranger_client.get(url).json()
    assert detail["freshness"]["state"] == "stale"
    assert [c["track_id"] for c in detail["freshness"]["changed"]] == ["t_lead_b"]