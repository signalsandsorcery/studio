"""Section Duel clip rendering: phase-safe tail truncation, the clip
contract's block order, the exact audio-tool/ffmpeg argv the runner emits
(render._run patched — nothing shells out), FakeStorage keys, and clip
reuse when the incumbent's hash is unchanged."""
import os
import uuid
from copy import deepcopy
from unittest.mock import patch

import pytest

from app.auth import get_current_user_claims
from app.config import settings
from app.main import app
from app.models.arranger import Draft, Duel
from app.models.user import User
from app.services.arranger import duel_service, generator_bridge
from app.services.arranger.storage import blob_key, get_storage
from app.worker import duel_render, render
from tests.arranger_fixtures import FakeStorage, make_manifest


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


@pytest.fixture(autouse=True)
def _no_brain(monkeypatch):
    monkeypatch.setattr(generator_bridge, "run_brain_raw", lambda payload, errors=None: None)


# ---------------------------------------------------------------------------
# truncate_tail
# ---------------------------------------------------------------------------


def _section(length, lanes, treatments=None):
    block = {"block_id": "blk_01", "kind": "section", "length_bars": length,
             "time_signature": "4/4", "lanes": lanes}
    if treatments is not None:
        block["treatments"] = treatments
    return block


def test_truncate_tail_window_starts_on_a_loop_multiple():
    section = _section(16, [
        {"stem_ref": "kick", "enter_bar": 1, "fade_in_beats": 0},
        {"stem_ref": "pads", "enter_bar": 9, "fade_in_beats": 4},
        {"stem_ref": "lead", "enter_bar": 12, "fade_in_beats": 4},
        {"stem_ref": "gone", "enter_bar": 1, "fade_in_beats": 0, "exit_bar": 9},
        {"stem_ref": "late_exit", "enter_bar": 1, "fade_in_beats": 0, "exit_bar": 13},
    ], treatments=[
        {"stem_ref": "kick", "bar": 16, "type": "fill_roll8", "params": {}},
        {"stem_ref": "kick", "bar": 4, "type": "gap", "params": {}},
    ])
    out = duel_render.truncate_tail(section, 8, loop_bars=8)
    assert out["length_bars"] == 8
    by_ref = {lane["stem_ref"]: lane for lane in out["lanes"]}
    assert "gone" not in by_ref  # exited before the window
    assert by_ref["kick"] == {"stem_ref": "kick", "enter_bar": 1, "fade_in_beats": 0.0}
    assert by_ref["pads"] == {"stem_ref": "pads", "enter_bar": 1, "fade_in_beats": 4}
    assert by_ref["lead"] == {"stem_ref": "lead", "enter_bar": 4, "fade_in_beats": 4}
    assert by_ref["late_exit"]["exit_bar"] == 5 and by_ref["late_exit"]["enter_bar"] == 1
    assert out["treatments"] == [{"stem_ref": "kick", "bar": 8, "type": "fill_roll8", "params": {}}]
    # The source is untouched.
    assert section["lanes"][1]["enter_bar"] == 9 and len(section["treatments"]) == 2


def test_truncate_tail_phase_math():
    # length − keep not on a loop boundary → the window widens rather than
    # starting mid-loop (12 bars @ 8-bar loop keeps all 12).
    out = duel_render.truncate_tail(_section(12, [{"stem_ref": "k", "enter_bar": 1}]), 8, 8)
    assert out["length_bars"] == 12
    out = duel_render.truncate_tail(_section(24, [{"stem_ref": "k", "enter_bar": 17}]), 8, 8)
    assert out["length_bars"] == 8 and out["lanes"][0]["enter_bar"] == 1
    # 4-bar loop inside a 16-bar section, keep 4 → start at bar 12.
    out = duel_render.truncate_tail(_section(16, [{"stem_ref": "k", "enter_bar": 15}]), 4, 4)
    assert out["length_bars"] == 4 and out["lanes"][0]["enter_bar"] == 3
    # keep ≥ length → whole section, nothing shifts.
    out = duel_render.truncate_tail(_section(8, [{"stem_ref": "k", "enter_bar": 3}]), 8, 8)
    assert out["length_bars"] == 8 and out["lanes"][0]["enter_bar"] == 3


# ---------------------------------------------------------------------------
# clip_contract
# ---------------------------------------------------------------------------


def _ready_draft(arranger_client, fake_storage, db) -> str:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-duel-render", "title": "T", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    created = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 1}
    ).json()
    draft = db.get(Draft, uuid.UUID(created["draft_id"]))
    draft.status = "ready"
    db.commit()
    return created["draft_id"]


def test_clip_contract_block_order_and_passthrough(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    contract = db.get(Draft, uuid.UUID(draft_id)).contract
    sections = [b for b in contract["blocks"] if b["kind"] == "section"]
    # Second section: [truncated first section, the blend, the section].
    recipe = duel_service.section_recipe(contract, sections[1]["block_id"])
    clip = duel_render.clip_contract(contract, recipe)
    kinds = [(b["kind"], b["block_id"]) for b in clip["blocks"]]
    assert kinds == [
        ("section", sections[0]["block_id"]),
        ("blend", recipe["prev_blend"]["block_id"]),
        ("section", sections[1]["block_id"]),
    ]
    # One loop of the 16-bar (2×8) first section, phase-aligned.
    assert clip["blocks"][0]["length_bars"] == 8
    assert clip["blocks"][2] == recipe["section"]
    for key in ("stem_refs", "mix", "project_bpm", "sample_rate", "generator"):
        assert clip[key] == contract[key]
    assert contract["blocks"][0]["length_bars"] == 16  # never mutated

    # First section: no lead-in exists → the section alone.
    first = duel_service.section_recipe(contract, sections[0]["block_id"])
    alone = duel_render.clip_contract(contract, first)
    assert [b["block_id"] for b in alone["blocks"]] == [sections[0]["block_id"]]


# ---------------------------------------------------------------------------
# render_duel (argv + storage keys + reuse)
# ---------------------------------------------------------------------------


def _queue(arranger_client, draft_id, block_id):
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/duels", json={"block_id": block_id}
    )
    assert resp.status_code == 202, resp.text
    return resp.json()["duel_id"]


def _fake_blobs(storage, user_id, project_id, hashes, cache_dir):
    return {sha: f"/blobs/{sha}" for sha in hashes}


def test_render_duel_emits_the_full_pipeline_and_uploads(
    arranger_client, fake_storage, db, tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "arranger_data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "arranger_audio_tool_path", "/tool/sas-audio-tool")
    monkeypatch.setattr(settings, "arranger_ffmpeg_path", "ffmpeg")
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    block_id = [b for b in draft.contract["blocks"] if b["kind"] == "section"][1]["block_id"]
    duel_id = _queue(arranger_client, draft_id, block_id)
    duel = db.get(Duel, uuid.UUID(duel_id))

    calls = []
    with patch.object(render, "_run", side_effect=lambda cmd, label: calls.append(cmd)), \
            patch.object(render, "ensure_blobs", side_effect=_fake_blobs):
        duel_render.render_duel(db, fake_storage, duel)

    db.refresh(duel)
    assert duel.state == "ready" and duel.error is None and duel.rendered_at is not None
    user_id, project_id = str(duel.user_id), str(duel.project_id)
    prefix = f"u/{user_id}/p/{project_id}/drafts/{draft_id}/duel/{duel_id}/"
    assert duel.a_key == prefix + "a.m4a" and duel.b_key == prefix + "b.m4a"
    assert set(fake_storage.objects) >= {duel.a_key, duel.b_key}

    # Both sides run the SAME pipeline as a draft: mix per block → concat →
    # normalize → limit → ffmpeg AAC — exact encode argv from render.py.
    ops = [c[1] for c in calls if c[0] == "/tool/sas-audio-tool"]
    assert ops.count("concat") == 2 and ops.count("normalize") == 2 and ops.count("limit") == 2
    assert ops.count("mix") == 6  # 3 blocks per clip × 2 sides
    encodes = [c for c in calls if c[0] == "ffmpeg"]
    assert len(encodes) == 2
    for side, cmd in zip(("a", "b"), encodes):
        side_dir = os.path.join(str(tmp_path), "duels", duel_id, side)
        assert cmd == ["ffmpeg", "-y", "-loglevel", "error",
                       "-i", f"{side_dir}/master.wav", "-c:a", "aac", "-b:a", "192k",
                       "-movflags", "+faststart", os.path.join(side_dir, f"{side}.m4a")]
    # Work dir is gone afterwards.
    assert not os.path.exists(os.path.join(str(tmp_path), "duels", duel_id))


def test_render_duel_reuses_the_incumbent_clip(
    arranger_client, fake_storage, db, tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "arranger_data_dir", str(tmp_path))
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    block_id = [b for b in draft.contract["blocks"] if b["kind"] == "section"][0]["block_id"]
    first_id = _queue(arranger_client, draft_id, block_id)
    first = db.get(Duel, uuid.UUID(first_id))
    with patch.object(render, "_run", side_effect=lambda cmd, label: None), \
            patch.object(render, "ensure_blobs", side_effect=_fake_blobs):
        duel_render.render_duel(db, fake_storage, first)
    # Pick a → round 2 keeps the same incumbent on side a.
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/duels/{first_id}/pick", json={"winner": "a"}
    )
    assert resp.status_code == 200, resp.text
    second = db.get(Duel, uuid.UUID(resp.json()["next"]["duel_id"]))
    assert second.a_hash == first.a_hash

    calls = []
    with patch.object(render, "_run", side_effect=lambda cmd, label: calls.append(cmd)), \
            patch.object(render, "ensure_blobs", side_effect=_fake_blobs):
        duel_render.render_duel(db, fake_storage, second)
    db.refresh(second)
    assert second.state == "ready"
    assert second.a_key == first.a_key  # reused, not re-rendered
    assert second.b_key.endswith(f"/duel/{second.id}/b.m4a")
    encodes = [c for c in calls if c[0] == settings.arranger_ffmpeg_path]
    assert len(encodes) == 1 and encodes[0][-1].endswith("/b/b.m4a")


def test_render_duel_fails_loudly_without_a_draft(db, fake_storage):
    orphan = Duel(
        project_id=uuid.uuid4(), user_id=uuid.uuid4(), draft_id=None, block_id="blk_01",
        section_key="A1||", round=1, vary="everything", stage="reroll",
        a_recipe={}, b_recipe={}, a_hash="x", b_hash="y",
    )
    with pytest.raises(render.RenderError, match="draft vanished"):
        duel_render.render_duel(db, fake_storage, orphan)


def test_worker_duel_state_machine(monkeypatch, db, fake_storage, arranger_client, tmp_path):
    """claim → rendering; a failing render requeues once, then fails."""
    from app.worker import poller

    monkeypatch.setattr(settings, "arranger_data_dir", str(tmp_path))
    from tests.conftest import TestingSessionLocal

    monkeypatch.setattr(poller, "SessionLocal", TestingSessionLocal)
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    block_id = [b for b in draft.contract["blocks"] if b["kind"] == "section"][0]["block_id"]
    duel_id = uuid.UUID(_queue(arranger_client, draft_id, block_id))

    worker = poller.Worker("m1", fake_storage)
    assert worker.claim_duel() == duel_id
    assert worker.claim_duel() is None  # nothing else queued
    db.expire_all()
    claimed = db.get(Duel, duel_id)
    assert claimed.state == "rendering" and claimed.attempts == 1 and claimed.claimed_by == "m1"

    def boom(db_, storage, duel):
        raise render.RenderError("tool exploded")

    monkeypatch.setattr(poller, "render_duel", boom)
    worker.run_one_duel(duel_id)
    db.expire_all()
    assert db.get(Duel, duel_id).state == "queued"
    assert "tool exploded" in db.get(Duel, duel_id).error

    assert worker.claim_duel() == duel_id
    worker.run_one_duel(duel_id)
    db.expire_all()
    failed = db.get(Duel, duel_id)
    assert failed.state == "failed" and failed.attempts == 2
    assert worker.claim_duel() is None
