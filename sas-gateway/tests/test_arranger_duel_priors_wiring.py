"""Section Duels P3 wiring: priors reach the brain payloads only when the
project has decided duels; the readback route reports progress; a pick can
carry the vary override for the next pair."""
import uuid

from app.models.arranger import Arrangement, Draft
from app.services.arranger import duel_priors, generator_bridge
from tests.arranger_fixtures import make_manifest
from tests.test_arranger_duels import (  # noqa: F401 — fixtures imported on purpose
    _no_brain,
    _pick,
    _ready_draft,
    _section_ids,
    _start,
    arranger_client,
    fake_storage,
)


def _project_id(db, draft_id: str) -> uuid.UUID:
    draft = db.get(Draft, uuid.UUID(draft_id))
    return db.get(Arrangement, draft.arrangement_id).project_id


def test_bridge_payloads_carry_priors_only_when_given(monkeypatch):
    seen = []
    monkeypatch.setattr(generator_bridge, "_run_brain", lambda payload: seen.append(payload) or None)
    generator_bridge.generate_contract(make_manifest(), "cd" * 32, 1, "flat-0.1.0")
    generator_bridge.generate_contract(make_manifest(), "cd" * 32, 1, "flat-0.1.0",
                                       priors={"v": 1, "hash": "abc"})
    assert "priors" not in seen[0]
    assert seen[1]["priors"] == {"v": 1, "hash": "abc"}
    from app.services.arranger.flat_generator import build_flat_contract
    parent = build_flat_contract(make_manifest(), "cd" * 32, 1, "flat-0.1.0")
    generator_bridge.remix_contract(parent, "p", {}, "flat-0.1.0")
    generator_bridge.remix_contract(parent, "p", {}, "flat-0.1.0", priors={"v": 1, "hash": "abc"})
    assert "priors" not in seen[2] and seen[3]["priors"]["hash"] == "abc"


def test_readback_empty_then_accumulates(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    project_id = _project_id(db, draft_id)
    empty = arranger_client.get(f"/v1/arranger/projects/{project_id}/duel-priors").json()
    assert empty == {"project_id": str(project_id), "n_events": 0, "priors": None,
                     "sections": {}, "highlights": []}
    assert duel_priors.load_priors(db, project_id) is None

    block = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block)
    r1 = _pick(arranger_client, db, draft_id, first["duel_id"], "a")
    r2 = _pick(arranger_client, db, draft_id, r1["next"]["duel_id"], "a")
    assert r2["session"]["incumbent_wins"] == 2

    back = arranger_client.get(f"/v1/arranger/projects/{project_id}/duel-priors").json()
    assert back["n_events"] == 2
    (section_key, progress), = back["sections"].items()
    assert section_key.startswith("A1|")
    assert progress["duels"] == 2 and progress["streak"] == 2 and progress["settled"] is False
    assert progress["champion_hash"] == first["a_hash"] if "a_hash" in first else progress["champion_hash"]
    # The fallback challengers differ by entry mode → an entry family exists,
    # and the incumbent's mode is the one that won twice.
    assert back["priors"] is not None and "entry" in back["priors"]
    assert duel_priors.load_priors(db, project_id)["hash"] == back["priors"]["hash"]
    assert any(h["family"] == "entry" for h in back["highlights"])


def test_pick_carries_vary_for_the_next_pair(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block)
    from tests.test_arranger_duels import _make_ready
    _make_ready(db, first["duel_id"])
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/duels/{first['duel_id']}/pick",
        json={"winner": "a", "vary": "entry"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["next"]["vary"] == "entry"


def test_other_projects_duels_never_leak_into_priors(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    block = _section_ids(db, draft_id)[0]
    first = _start(arranger_client, draft_id, block)
    _pick(arranger_client, db, draft_id, first["duel_id"], "b")
    assert duel_priors.load_priors(db, uuid.uuid4()) is None
