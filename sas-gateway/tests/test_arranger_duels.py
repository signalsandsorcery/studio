"""Section Duels — the gateway half: the pure session fold + knob schedule,
the five routes (start / get / list / pick / apply), the brain-absent
fallbacks, the per-draft cap, and the invariant that duel rows never touch
feedback dispositions. The TS brain is never shelled out to here:
`generator_bridge.run_brain_raw` is monkeypatched to None (fallback) or a
canned document."""
import uuid
from copy import deepcopy

import pytest

from app.auth import get_current_user_claims
from app.config import settings
from app.main import app
from app.models.arranger import Draft, Duel, RenderJob
from app.models.user import User
from app.services.arranger import duel_service, generator_bridge
from app.services.arranger.storage import blob_key, get_storage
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
    """Never shell out to node from these tests (fallback path by default)."""
    monkeypatch.setattr(generator_bridge, "run_brain_raw", lambda payload, errors=None: None)


def _ready_draft(arranger_client, fake_storage, db, with_matrix=True) -> str:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-duel", "title": "T", "manifest": make_manifest()},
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
    contract = deepcopy(draft.contract)
    # Brain-shaped identity on the flat fixture's sections (A1 → blend → B1).
    handles = iter([("A1", "intro"), ("B1", "drop"), ("A2", "outro")])
    for block in contract["blocks"]:
        if block["kind"] == "section":
            handle, role = next(handles)
            block["section_handle"] = handle
            block["form_role"] = role
    if with_matrix:
        contract["plan"] = dict(contract.get("plan") or {})
        contract["plan"]["matrix"] = {
            "sections": [{"label": "groove", "scene": "sc_1", "bars": 8}],
            "grid": {"L01": "11111111"},
        }
    draft.contract = contract
    db.commit()
    return created["draft_id"]


def _section_ids(db, draft_id):
    draft = db.get(Draft, uuid.UUID(draft_id))
    return [b["block_id"] for b in draft.contract["blocks"] if b["kind"] == "section"]


def _blend_ids(db, draft_id):
    draft = db.get(Draft, uuid.UUID(draft_id))
    return [b["block_id"] for b in draft.contract["blocks"] if b["kind"] == "blend"]


def _start(arranger_client, draft_id, block_id, vary=None):
    body = {"block_id": block_id}
    if vary:
        body["vary"] = vary
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels", json=body)
    assert resp.status_code == 202, resp.text
    return resp.json()


def _make_ready(db, duel_id: str) -> None:
    duel = db.get(Duel, uuid.UUID(duel_id))
    duel.state = "ready"
    duel.a_key = f"k/{duel_id}/a.m4a"
    duel.b_key = f"k/{duel_id}/b.m4a"
    db.commit()


def _pick(arranger_client, db, draft_id, duel_id, winner):
    _make_ready(db, duel_id)
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/duels/{duel_id}/pick", json={"winner": winner}
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


def _row(round_, winner, a=None, b=None, incumbent_side="a", rid=None):
    return {
        "id": rid or f"d{round_}",
        "round": round_,
        "winner": winner,
        "incumbent_side": incumbent_side,
        "a_recipe": a or {"section": {"variation": f"a{round_}"}, "provenance": {}},
        "b_recipe": b or {"section": {"variation": f"b{round_}"},
                          "provenance": {"vary_applied": "entry", "force_mode": f"m{round_}"}},
        "a_hash": f"ha{round_}",
        "b_hash": f"hb{round_}",
    }


def test_fold_session_streaks_and_resets():
    empty = duel_service.fold_session([])
    assert empty["incumbent"] is None and empty["round_next"] == 1
    assert empty["settled"] is False and empty["reroll_both"] is False

    three_a = duel_service.fold_session([_row(1, "a"), _row(2, "a"), _row(3, "a")])
    assert three_a["incumbent_wins"] == 3 and three_a["settled"] is True
    assert three_a["champion_side"] == "a"
    assert three_a["tried_modes"] == ["m1", "m2", "m3"]
    assert three_a["incumbent_duel_id"] == "d1" and three_a["incumbent_round"] == 1

    b_wins = duel_service.fold_session([_row(1, "a"), _row(2, "b")])
    assert b_wins["incumbent_wins"] == 0 and b_wins["champion_side"] == "b"
    assert b_wins["incumbent_hash"] == "hb2" and b_wins["tried_modes"] == []
    assert b_wins["incumbent_duel_id"] == "d2"

    both_bad = duel_service.fold_session([_row(1, "b"), _row(2, "both_bad")])
    assert both_bad["incumbent"] is None and both_bad["reroll_both"] is True
    assert both_bad["champion_side"] is None and both_bad["round_next"] == 3

    # Unresolved rows are ignored for the fold but still advance the round.
    pending = duel_service.fold_session([_row(1, "a"), _row(2, None)])
    assert pending["incumbent_wins"] == 1 and pending["rounds"] == 1
    assert pending["round_next"] == 3


def test_next_vary_is_coarse_to_fine_with_hint_override():
    assert duel_service.next_vary({"incumbent_wins": 0}, None) == "everything"
    assert duel_service.next_vary({"incumbent_wins": 1}, None) == "entry"
    assert duel_service.next_vary({"incumbent_wins": 2}, None) == "units"
    assert duel_service.next_vary({"incumbent_wins": 3}, None) == "entry"
    assert duel_service.next_vary({"incumbent_wins": 0}, "units") == "units"
    assert duel_service.next_vary({"incumbent_wins": 2}, "auto") == "units"
    assert duel_service.stage_for("everything") == "reroll"
    assert duel_service.stage_for("entry") == "one_knob"


def test_recipe_hash_ignores_handles_and_neighbours(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    block_id = _section_ids(db, draft_id)[1]
    recipe = duel_service.section_recipe(draft.contract, block_id)
    assert recipe["v"] == 1 and recipe["section"]["block_id"] == block_id
    assert recipe["prev_blend"]["kind"] == "blend" and recipe["next_blend"] is None
    assert recipe["neighbours"]["prev"]["section_handle"] == "A1"
    assert recipe["neighbours"]["next"] is None
    base = duel_service.recipe_hash(recipe)

    renamed = deepcopy(recipe)
    renamed["section"]["block_id"] = "blk_99"
    renamed["section"]["section_handle"] = "Z9"
    renamed["neighbours"] = {"prev": None, "next": None}
    assert duel_service.recipe_hash(renamed) == base

    changed = deepcopy(recipe)
    changed["section"]["lanes"][0]["enter_bar"] = 5
    assert duel_service.recipe_hash(changed) != base

    with pytest.raises(duel_service.NotASection):
        duel_service.section_recipe(draft.contract, _blend_ids(db, draft_id)[0])


# ---------------------------------------------------------------------------
# POST /duels
# ---------------------------------------------------------------------------


def test_start_duel_queues_pair_with_recipes_and_features(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    block_id = _section_ids(db, draft_id)[1]
    detail = _start(arranger_client, draft_id, block_id)

    assert detail["state"] == "queued" and detail["round"] == 1
    assert detail["stage"] == "reroll" and detail["vary"] == "everything"
    assert detail["incumbent_side"] == "a"
    assert detail["section_handle"] == "B1"
    assert detail["section_key"] == f"B1|{draft.contract['blocks'][2]['scene_id']}|drop"
    assert detail["winner"] is None and detail["a_url"] is None
    assert detail["draft_id"] == draft_id

    duel = db.get(Duel, uuid.UUID(detail["duel_id"]))
    parent_block = next(b for b in draft.contract["blocks"] if b["block_id"] == block_id)
    assert duel.a_recipe["section"] == parent_block  # the draft's own version
    assert duel.b_recipe["section"]["block_id"] == block_id
    assert duel.b_recipe["provenance"]["side"] == "b"
    # The flat fallback's only knob is the entry pattern — it says so.
    assert duel.b_recipe["provenance"]["vary_requested"] == "everything"
    assert duel.b_recipe["provenance"]["vary_applied"] == "entry"
    assert duel.b_recipe["provenance"]["force_mode"] == duel.b_recipe["section"]["variation"]
    assert duel.b_recipe["section"]["variation"] != parent_block.get("variation", "ladder")
    assert duel.a_hash != duel.b_hash
    # Blends ride verbatim on the fallback challenger.
    assert duel.b_recipe["prev_blend"] == duel.a_recipe["prev_blend"]

    # Features: one FLAT {family: value|[values]} dict (what duel_priors
    # folds), content-hash keyed and block/ref-id free, conditioned twice.
    fam = duel.b_features
    assert all(isinstance(v, (str, list)) for v in fam.values())
    assert fam["entry|drop"] == duel.b_recipe["section"]["variation"]
    assert fam["entry|drop|after:intro"] == fam["entry|drop"]
    assert fam["len|drop"] == str(parent_block["length_bars"])
    assert fam["roles|drop"] == "kicks+lead"
    assert len(fam["lane|drop"]) == 2 and all(len(x) == 12 for x in fam["lane|drop"])
    assert all("@" in x for x in fam["lane_enter|drop"])
    flat = str(duel.b_features)
    assert block_id not in flat and "s_sc_b_0" not in flat


def test_start_duel_uses_brain_recipe_when_present(arranger_client, fake_storage, db, monkeypatch):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    block_id = _section_ids(db, draft_id)[0]
    parent = duel_service.section_recipe(draft.contract, block_id)
    canned = deepcopy(parent)
    canned["section"]["variation"] = "half_entry"
    canned["provenance"] = {"vary_requested": "everything", "vary_applied": "everything",
                            "force_mode": None, "unit_salt": None, "escalations": 0, "side": "b"}
    captured = {}

    def fake_brain(payload, errors=None):
        captured.update(payload)
        return canned

    monkeypatch.setattr(generator_bridge, "run_brain_raw", fake_brain)
    detail = _start(arranger_client, draft_id, block_id, vary="entry")
    assert captured["mode"] == "duel" and captured["block_id"] == block_id
    assert captured["round"] == 1 and captured["vary"] == "entry" and captured["side"] == "b"
    assert "incumbent" not in captured  # brain defaults to the parent's own block
    assert set(captured) >= {"ai_seams", "assets", "alt_tracks", "parent_contract"}
    duel = db.get(Duel, uuid.UUID(detail["duel_id"]))
    assert duel.b_recipe == canned
    assert detail["vary"] == "entry" and detail["stage"] == "one_knob"


def test_start_duel_errors(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    blend = _blend_ids(db, draft_id)[0]
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels", json={"block_id": blend})
    assert resp.status_code == 400 and resp.json()["detail"]["error"] == "not_a_section"
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels", json={"block_id": "blk_77"})
    assert resp.status_code == 400 and resp.json()["detail"]["error"] == "not_a_section"

    draft = db.get(Draft, uuid.UUID(draft_id))
    draft.status = "rendering"
    db.commit()
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/duels", json={"block_id": _section_ids(db, draft_id)[0]}
    )
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "draft_not_ready"

    resp = arranger_client.post(f"/v1/arranger/drafts/{uuid.uuid4()}/duels", json={"block_id": "blk_01"})
    assert resp.status_code == 404


def test_per_draft_cap(arranger_client, fake_storage, db, monkeypatch):
    monkeypatch.setattr(settings, "arranger_duels_per_draft", 1)
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    _start(arranger_client, draft_id, block_id)
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels", json={"block_id": block_id})
    assert resp.status_code == 429
    assert resp.json()["detail"]["error"] == "arranger_duel_limit_exceeded"
    listed = arranger_client.get(
        f"/v1/arranger/drafts/{draft_id}/duels", params={"block_id": block_id}
    ).json()
    assert listed["session"]["cap"] == {"used": 1, "limit": 1}


# ---------------------------------------------------------------------------
# GET detail / list
# ---------------------------------------------------------------------------


def test_get_duel_presigns_when_ready(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    detail = _start(arranger_client, draft_id, block_id)
    url = f"/v1/arranger/drafts/{draft_id}/duels/{detail['duel_id']}"
    queued = arranger_client.get(url).json()
    assert queued["state"] == "queued" and queued["a_url"] is None and queued["b_url"] is None

    _make_ready(db, detail["duel_id"])
    ready = arranger_client.get(url).json()
    assert ready["state"] == "ready"
    assert ready["a_url"] == f"https://fake-tigris.test/k/{detail['duel_id']}/a.m4a?sig=get"
    assert ready["b_url"].endswith("/b.m4a?sig=get")
    assert set(ready) == {
        "duel_id", "draft_id", "block_id", "section_handle", "section_key", "round", "stage",
        "vary", "incumbent_side", "state", "error", "winner", "a_url", "b_url",
        "created_at", "rendered_at",
    }
    assert arranger_client.get(f"/v1/arranger/drafts/{draft_id}/duels/{uuid.uuid4()}").status_code == 404


def test_list_duels_returns_session_and_rows(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)
    body = arranger_client.get(
        f"/v1/arranger/drafts/{draft_id}/duels", params={"block_id": block_id}
    ).json()
    assert [d["duel_id"] for d in body["duels"]] == [first["duel_id"]]
    assert body["session"] == {
        "block_id": block_id,
        "section_handle": "A1",
        "rounds": 0,
        "incumbent_wins": 0,
        "settled": False,
        "champion_side": None,
        "champion_differs": False,
        "tried_modes": [],
        "reroll_both": False,
        "cap": {"used": 1, "limit": settings.arranger_duels_per_draft},
    }


# ---------------------------------------------------------------------------
# POST pick
# ---------------------------------------------------------------------------


def test_pick_a_three_times_settles_and_queues_no_next(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)

    r1 = _pick(arranger_client, db, draft_id, first["duel_id"], "a")
    assert r1["duel"]["winner"] == "a" and r1["session"]["incumbent_wins"] == 1
    assert r1["session"]["champion_side"] == "a" and r1["session"]["champion_differs"] is False
    assert r1["next"]["round"] == 2 and r1["next"]["vary"] == "entry"
    assert r1["next"]["stage"] == "one_knob" and r1["next"]["state"] == "queued"
    # The incumbent carries forward as side a.
    n1 = db.get(Duel, uuid.UUID(r1["next"]["duel_id"]))
    d1 = db.get(Duel, uuid.UUID(first["duel_id"]))
    assert n1.a_hash == d1.a_hash and n1.incumbent_side == "a"

    r2 = _pick(arranger_client, db, draft_id, r1["next"]["duel_id"], "a")
    assert r2["session"]["incumbent_wins"] == 2 and r2["next"]["vary"] == "units"

    r3 = _pick(arranger_client, db, draft_id, r2["next"]["duel_id"], "a")
    assert r3["session"]["incumbent_wins"] == 3 and r3["session"]["settled"] is True
    assert r3["next"] is None
    # Beaten challengers are recorded and never re-offered (3 distinct
    # variations across the three rounds, none the incumbent's own).
    rows = db.query(Duel).filter(Duel.draft_id == uuid.UUID(draft_id)).order_by(Duel.created_at).all()
    offered = [row.b_recipe["section"]["variation"] for row in rows]
    assert len(set(offered)) == 3
    assert rows[0].a_recipe["section"].get("variation", "ladder") not in offered
    assert r3["session"]["tried_modes"] == offered
    assert r3["session"]["rounds"] == 3
    assert db.query(Duel).filter(Duel.draft_id == uuid.UUID(draft_id)).count() == 3

    # Idempotent on the same verdict (next = the row that followed it).
    again = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/duels/{first['duel_id']}/pick", json={"winner": "a"}
    )
    assert again.status_code == 200
    assert again.json()["next"]["duel_id"] == r1["next"]["duel_id"]
    assert db.query(Duel).filter(Duel.draft_id == uuid.UUID(draft_id)).count() == 3


def test_pick_b_makes_challenger_the_incumbent(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[1]
    first = _start(arranger_client, draft_id, block_id)
    _pick(arranger_client, db, draft_id, first["duel_id"], "a")
    listed = arranger_client.get(
        f"/v1/arranger/drafts/{draft_id}/duels", params={"block_id": block_id}
    ).json()
    second = listed["duels"][1]
    r = _pick(arranger_client, db, draft_id, second["duel_id"], "b")
    assert r["session"]["incumbent_wins"] == 0
    assert r["session"]["champion_side"] == "b"
    assert r["session"]["champion_differs"] is True
    assert r["next"]["vary"] == "everything" and r["next"]["round"] == 3
    d2 = db.get(Duel, uuid.UUID(second["duel_id"]))
    n = db.get(Duel, uuid.UUID(r["next"]["duel_id"]))
    assert n.a_recipe == d2.b_recipe and n.a_hash == d2.b_hash
    assert n.incumbent_side == "a"


def test_both_bad_queues_two_fresh_recipes(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    draft = db.get(Draft, uuid.UUID(draft_id))
    own = duel_service.recipe_hash(duel_service.section_recipe(draft.contract, block_id))
    first = _start(arranger_client, draft_id, block_id)
    r = _pick(arranger_client, db, draft_id, first["duel_id"], "both_bad")
    assert r["session"]["reroll_both"] is True and r["session"]["champion_side"] is None
    assert r["next"]["incumbent_side"] is None
    n = db.get(Duel, uuid.UUID(r["next"]["duel_id"]))
    assert n.a_hash != own and n.b_hash != own
    assert n.a_hash != n.b_hash
    assert n.a_recipe["provenance"]["side"] == "a"
    assert n.b_recipe["provenance"]["side"] == "b"


def test_pick_errors(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)
    url = f"/v1/arranger/drafts/{draft_id}/duels/{first['duel_id']}/pick"
    resp = arranger_client.post(url, json={"winner": "a"})
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "duel_not_ready"
    _pick(arranger_client, db, draft_id, first["duel_id"], "a")
    resp = arranger_client.post(url, json={"winner": "b"})
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "duel_already_picked"
    resp = arranger_client.post(url, json={"winner": "skip"})
    assert resp.status_code == 422


def test_pick_reports_analytics_content_free(arranger_client, fake_storage, db, monkeypatch):
    from app.services.arranger import analytics

    calls = []
    monkeypatch.setattr(
        analytics, "track", lambda cid, name, params=None: calls.append((name, params))
    )
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)
    _pick(arranger_client, db, draft_id, first["duel_id"], "b")
    picks = [p for n, p in calls if n == "arranger_duel_pick"]
    assert picks == [{"winner": "b", "round": 1, "stage": "reroll", "vary": "everything",
                      "streak": 0, "settled": 0}]


def test_duels_never_change_feedback_dispositions(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    before = arranger_client.get(f"/v1/arranger/drafts/{draft_id}/feedback").json()
    first = _start(arranger_client, draft_id, block_id)
    r = _pick(arranger_client, db, draft_id, first["duel_id"], "b")
    _pick(arranger_client, db, draft_id, r["next"]["duel_id"], "both_bad")
    after = arranger_client.get(f"/v1/arranger/drafts/{draft_id}/feedback").json()
    assert after == before
    assert after["event_count"] == 0


# ---------------------------------------------------------------------------
# POST apply
# ---------------------------------------------------------------------------


def test_apply_without_winners_is_409(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels/apply", json={})
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "no_duel_winners"
    # An incumbent that IS the draft's own block is not a winner either.
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)
    _pick(arranger_client, db, draft_id, first["duel_id"], "a")
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels/apply", json={})
    assert resp.status_code == 409


def test_apply_fallback_splices_blocks_and_flags_matrix(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    parent = db.get(Draft, uuid.UUID(draft_id))
    parent_blocks = deepcopy(parent.contract["blocks"])
    block_id = _section_ids(db, draft_id)[1]
    first = _start(arranger_client, draft_id, block_id)
    r = _pick(arranger_client, db, draft_id, first["duel_id"], "b")
    winner = db.get(Duel, uuid.UUID(first["duel_id"]))

    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels/apply", json={})
    assert resp.status_code == 202, resp.text
    body = resp.json()
    assert body == {
        "draft_id": body["draft_id"],
        "parent_draft_id": draft_id,
        "status": "queued",
        "applied": [{"block_id": block_id, "section_handle": "B1"}],
    }
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert str(child.parent_draft_id) == draft_id and child.status == "queued"
    assert db.query(RenderJob).filter(RenderJob.draft_id == child.id).count() == 1
    blocks = child.contract["blocks"]
    spliced = next(b for b in blocks if b["block_id"] == block_id)
    assert spliced == winner.b_recipe["section"]
    assert spliced["section_handle"] == "B1"
    # Non-target blocks stay verbatim; the matrix is untouched and flagged.
    for before, after in zip(parent_blocks, blocks):
        if before["block_id"] != block_id and before["kind"] == "section":
            assert before == after
    assert child.contract["plan"]["matrix"] == parent.contract["plan"]["matrix"]
    assert child.contract["plan"]["duel"] == {
        "applied": [{
            "block_id": block_id, "section_handle": "B1",
            "duel_id": first["duel_id"], "round": 1, "matrix_patched": False,
        }]
    }
    assert "pending_edit" not in child.contract["plan"]
    assert child.contract["remix"]["parent_draft_id"] == draft_id
    assert child.contract["remix"]["epoch"] == 1
    assert child.contract["remix"]["dispositions"][block_id] == "reroll"
    assert all(v == "keep" for k, v in child.contract["remix"]["dispositions"].items()
               if k != block_id)
    # The queued next pair on the parent is untouched by apply.
    assert db.get(Duel, uuid.UUID(r["next"]["duel_id"])).state == "queued"


def test_apply_uses_brain_duel_apply_with_manifest(arranger_client, fake_storage, db, monkeypatch):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)
    _pick(arranger_client, db, draft_id, first["duel_id"], "b")
    winner = db.get(Duel, uuid.UUID(first["duel_id"]))
    parent = db.get(Draft, uuid.UUID(draft_id))

    captured = {}

    def fake_brain(payload, errors=None):
        captured.update(payload)
        if payload.get("mode") != "duel-apply":
            return None
        out = deepcopy(payload["parent_contract"])
        out["plan"]["matrix"] = {"grid": {"L01": "00001111"}, "sections": []}
        out["plan"]["duel"] = {"applied": [{
            "block_id": block_id, "section_handle": "A1", "duel_id": first["duel_id"],
            "round": 1, "matrix_patched": True,
        }]}
        return out

    monkeypatch.setattr(generator_bridge, "run_brain_raw", fake_brain)
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels/apply", json={})
    assert resp.status_code == 202, resp.text
    assert captured["mode"] == "duel-apply"
    assert captured["parent_draft_id"] == draft_id
    assert captured["manifest"]["manifest_version"] == "bundle/0"
    assert captured["winners"] == [{
        "block_id": block_id, "duel_id": first["duel_id"], "round": 1,
        "recipe": winner.b_recipe,
    }]
    assert captured["parent_contract"] == parent.contract
    child = db.get(Draft, uuid.UUID(resp.json()["draft_id"]))
    assert child.contract["plan"]["matrix"]["grid"] == {"L01": "00001111"}
    assert child.contract["plan"]["duel"]["applied"][0]["matrix_patched"] is True
    assert resp.json()["applied"] == [{"block_id": block_id, "section_handle": "A1"}]


def test_apply_refuses_unready_parent_and_quota(arranger_client, fake_storage, db, monkeypatch):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block_id = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block_id)
    _pick(arranger_client, db, draft_id, first["duel_id"], "b")

    from app.services.arranger import quota

    monkeypatch.setattr(
        quota, "reserve_render",
        lambda db_, user: (False, {"error": "arranger_render_limit_exceeded"}),
    )
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels/apply", json={})
    assert resp.status_code == 429
    assert resp.json()["detail"]["error"] == "arranger_render_limit_exceeded"

    draft = db.get(Draft, uuid.UUID(draft_id))
    draft.status = "rendering"
    db.commit()
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/duels/apply", json={})
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "draft_not_ready"


def test_splice_fallback_replaces_adjacent_blends_by_position():
    contract = {
        "blocks": [
            {"block_id": "blk_01", "kind": "section", "section_handle": "A1", "lanes": []},
            {"block_id": "blk_02", "kind": "blend", "lanes": [], "variation": "wide"},
            {"block_id": "blk_03", "kind": "section", "section_handle": "B1", "lanes": []},
            {"block_id": "blk_04", "kind": "blend", "lanes": [], "variation": "wide"},
            {"block_id": "blk_05", "kind": "section", "section_handle": "A2", "lanes": []},
        ],
        "generator": {"name": "x", "version": "old", "seed": 3},
        "remix": {"epoch": 4},
    }
    recipe = {
        "v": 1,
        "section": {"block_id": "blk_99", "kind": "section", "lanes": [{"stem_ref": "r"}]},
        "prev_blend": {"block_id": "blk_02", "kind": "blend", "lanes": [], "variation": "tight"},
        "next_blend": {"block_id": "blk_04", "kind": "blend", "lanes": [], "variation": "tight"},
    }
    child = duel_service.splice_recipe_fallback(
        contract, [{"block_id": "blk_03", "duel_id": "d", "round": 2, "recipe": recipe}],
        "parent", "gen-1",
    )
    ids = [b["block_id"] for b in child["blocks"]]
    assert ids == ["blk_01", "blk_02", "blk_03", "blk_04", "blk_05"]
    assert child["blocks"][1]["variation"] == "tight"
    assert child["blocks"][3]["variation"] == "tight"
    assert child["blocks"][2]["lanes"] == [{"stem_ref": "r"}]
    assert child["blocks"][2]["section_handle"] == "B1"
    assert child["remix"] == {
        "parent_draft_id": "parent", "epoch": 5,
        "dispositions": {"blk_01": "keep", "blk_02": "keep", "blk_03": "reroll",
                         "blk_04": "keep", "blk_05": "keep"},
    }
    assert child["generator"]["version"] == "gen-1"
    assert contract["blocks"][1]["variation"] == "wide"  # parent untouched
