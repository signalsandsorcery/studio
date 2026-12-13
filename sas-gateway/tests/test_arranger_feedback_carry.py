"""Feedback carry-forward (2026-08-30): what a parent draft's ratings still
mean on a child draft, and the rows that materialise them.

Before this, feedback rows were keyed (draft_id, positional block_id) and
nothing else — a re-push stranded every verdict on the old draft, and a LOCK
lapsed after one remix because the child started with an empty log. The
product rule now pinned here:

  * a verdict carries ONLY while the block's layer roster is byte-identical
    (same scene_id + track_id + content_hash for every stem it uses);
  * LOCK / GOOD are sticky across generations until an explicit UNLOCK;
  * BAD is consumed once something was done about the block (its recipe
    changed) or, for a seam, once that seam was rerolled.

Two layers: the pure classifier (hand-built contracts, no DB) and the
routes (two sealed bundles → auto refresh child → carry → GET /feedback).
Route tests look blocks up by kind/scene, never by fixed id, so they hold on
the flat fallback and on the real brain alike.
"""
import copy
import json
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft, FeedbackEvent
from app.models.user import User
from app.services.arranger.contract import GENERATOR_VERSION, sha256_of, validate_manifest
from app.services.arranger.feedback_carry import (
    REASON_AUDIO_CHANGED,
    REASON_BLOCK_GONE,
    REASON_CONSUMED,
    block_keys,
    block_recipe_hash,
    carry_feedback_to_child,
    carry_report,
    classify,
    effective_state,
    feedback_event_rows,
    layer_roster,
    roster_diff,
    seam_keys,
)
from app.services.arranger.flat_generator import build_flat_contract
from app.services.arranger.matrix_llm import _feedback_lines
from app.services.arranger.remix_service import build_remix_contract, effective_dispositions
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, fake_sha, make_manifest

BUNDLE_HASH = "ab" * 32
USER = uuid.uuid4()


# ---------------------------------------------------------------------------
# Manifest + contract builders
# ---------------------------------------------------------------------------


def _contract(manifest, seed=7, bundle_hash=BUNDLE_HASH):
    validate_manifest(manifest)
    return build_flat_contract(manifest, bundle_hash, seed, GENERATOR_VERSION)


def _rerendered(manifest, changed=("bass_a",), rev="v2"):
    """Same scenes / track ids / order, new audio behind `changed`."""
    out = copy.deepcopy(manifest)
    remap = {}
    for scene in out["scenes"]:
        for stem in scene["stems"]:
            if stem["name"] not in changed:
                continue
            new = fake_sha(f"{scene['scene_id']}/{stem['name']}/{rev}")
            remap[stem["content_hash"]] = new
            stem["content_hash"] = new
            stem["recipe_hash"] = f"recipe:{scene['scene_id']}:{stem['name']}:{rev}"
    for f in out["files"]:
        if f["sha256"] in remap:
            f["sha256"] = remap[f["sha256"]]
    return out


def _retitled(manifest, title="Carry v2"):
    """A push that changes NOTHING audible — new bundle hash, same stems."""
    out = copy.deepcopy(manifest)
    out["project"]["title"] = title
    return out


def _without_stem(manifest, name):
    out = copy.deepcopy(manifest)
    gone = set()
    for scene in out["scenes"]:
        keep = []
        for stem in scene["stems"]:
            if stem["name"] == name:
                gone.add(stem["content_hash"])
            else:
                keep.append(stem)
        scene["stems"] = keep
    out["files"] = [f for f in out["files"] if f["sha256"] not in gone]
    return out


def _with_extra_stem(manifest, scene_id, name, role="perc"):
    out = copy.deepcopy(manifest)
    sha = fake_sha(f"{scene_id}/{name}")
    for scene in out["scenes"]:
        if scene["scene_id"] == scene_id:
            scene["stems"].append(
                {
                    "content_hash": sha,
                    "track_id": f"t_{name}",
                    "name": name,
                    "role": role,
                    "family": "neutral",
                    "volume": 0.8,
                    "pan": 0.0,
                    "lufs_i": -18.0,
                    "recipe_hash": f"recipe:{scene_id}:{name}",
                }
            )
    out["files"].append(
        {"sha256": sha, "size_bytes": 1_000_000,
         "logical_path": f"stems/{scene_id}/{name}.wav", "kind": "stem"}
    )
    return out


def _without_scene(manifest, scene_id):
    out = copy.deepcopy(manifest)
    gone = {s["content_hash"] for sc in out["scenes"] if sc["scene_id"] == scene_id for s in sc["stems"]}
    out["scenes"] = [sc for sc in out["scenes"] if sc["scene_id"] != scene_id]
    for i, sc in enumerate(out["scenes"]):
        sc["position"] = i
    out["files"] = [f for f in out["files"] if f["sha256"] not in gone]
    out["performance_stack"] = [
        {**node, "position": i}
        for i, node in enumerate(n for n in out["performance_stack"] if n["scene_id"] != scene_id)
    ]
    return out


def _stack(manifest, scene_ids):
    out = copy.deepcopy(manifest)
    out["performance_stack"] = [
        {"position": i, "scene_id": sid, "repeat_count": 1} for i, sid in enumerate(scene_ids)
    ]
    return out


def _name(contract, scene_id, track_id):
    """The layer label the report will use: the contract's own stem_ref name
    (the brain stamps friendly handles; the flat fallback has none and shows
    the track id) — an oracle on the data, so the tests hold on both paths."""
    for ref in contract["stem_refs"].values():
        if ref.get("scene_id") == scene_id and ref.get("track_id") == track_id:
            return ref.get("name") or ref.get("source_name") or track_id
    return track_id


def _rows(*pairs, hops=0, user=USER):
    return [
        {"block_id": bid, "verdict": v, "user_id": user, "payload": {"hops": hops} if hops else None}
        for bid, v in pairs
    ]


def _section(contract, scene_id, nth=1):
    hits = [b for b in contract["blocks"] if b.get("kind") == "section" and b.get("scene_id") == scene_id]
    return hits[nth - 1]


def _blend(contract):
    return next(b for b in contract["blocks"] if b.get("kind") == "blend")


def _verdicts(result, target):
    return sorted(r["verdict"] for r in result["rows"] if r["block_id"] == target)


def _dropped(result, target):
    return next((d for d in result["report"]["dropped"] if d["target"] == target), None)


# ---------------------------------------------------------------------------
# Identity
# ---------------------------------------------------------------------------


def test_block_keys_by_scene_ordinal_and_blend_pairs():
    c = _contract(_stack(make_manifest(), ["sc_a", "sc_b", "sc_a"]))
    keys = block_keys(c)
    a1, a2 = _section(c, "sc_a", 1), _section(c, "sc_a", 2)
    b1 = _section(c, "sc_b", 1)
    assert keys[a1["block_id"]] == "sec:sc_a#1"
    assert keys[a2["block_id"]] == "sec:sc_a#2"
    assert keys[b1["block_id"]] == "sec:sc_b#1"
    blends = [b for b in c["blocks"] if b["kind"] == "blend"]
    assert keys[blends[0]["block_id"]] == "blend:sec:sc_a#1>>>sec:sc_b#1"
    assert keys[blends[1]["block_id"]] == "blend:sec:sc_b#1>>>sec:sc_a#2"
    assert seam_keys(c) == {
        "seam_01": "seam:sec:sc_a#1>>>sec:sc_b#1",
        "seam_01:tail": "seam:sec:sc_a#1>>>sec:sc_b#1:tail",
        "seam_01:head": "seam:sec:sc_a#1>>>sec:sc_b#1:head",
        "seam_02": "seam:sec:sc_b#1>>>sec:sc_a#2",
        "seam_02:tail": "seam:sec:sc_b#1>>>sec:sc_a#2:tail",
        "seam_02:head": "seam:sec:sc_b#1>>>sec:sc_a#2:head",
    }


def test_block_keys_do_not_need_section_handle():
    """Flat contracts carry no section_handle — and a handle, when present,
    must not change the key (handles renumber when scenes are reordered)."""
    c = _contract(make_manifest())
    assert all("section_handle" not in b for b in c["blocks"])
    plain = block_keys(c)
    handled = copy.deepcopy(c)
    for b in handled["blocks"]:
        if b["kind"] == "section":
            b["section_handle"] = "Z9"
    assert block_keys(handled) == plain
    assert len(plain) == len(c["blocks"])


# ---------------------------------------------------------------------------
# Applicability helpers
# ---------------------------------------------------------------------------


def test_layer_roster_and_recipe_hash_helpers():
    parent = _contract(make_manifest())
    sec_a = _section(parent, "sc_a")
    roster = layer_roster(sec_a, parent["stem_refs"])
    assert set(roster) == {("sc_a", "t_kick_a"), ("sc_a", "t_bass_a"), ("sc_a", "t_pads_a")}
    assert roster[("sc_a", "t_bass_a")] == fake_sha("sc_a/bass_a")

    child = _contract(_rerendered(make_manifest(), ("bass_a",)))
    diff = roster_diff(
        roster, layer_roster(_section(child, "sc_a"), child["stem_refs"]),
        parent["stem_refs"], child["stem_refs"],
    )
    assert diff == {"changed": [_name(child, "sc_a", "t_bass_a")], "added": [], "removed": []}

    # Identity/labels are not recipe; positional ids are rewritten to identity.
    relabelled = copy.deepcopy(sec_a)
    relabelled["block_id"] = "blk_99"
    relabelled["section_handle"] = "A7"
    assert block_recipe_hash(relabelled, parent["stem_refs"]) == block_recipe_hash(sec_a, parent["stem_refs"])
    varied = copy.deepcopy(sec_a)
    varied["lanes"][0]["enter_bar"] = varied["lanes"][0]["enter_bar"] + 1
    assert block_recipe_hash(varied, parent["stem_refs"]) != block_recipe_hash(sec_a, parent["stem_refs"])


def test_effective_state_keeps_good_and_bad_distinct():
    state = effective_state(_rows(("x", "bad"), ("x", "lock"), ("y", "good"), ("z", "lock"), ("z", "unlock")))
    assert state["x"] == {"locked": True, "last_gb": "bad", "hops": 0, "user_id": USER}
    assert state["y"]["last_gb"] == "good" and not state["y"]["locked"]
    assert state["z"] == {"locked": False, "last_gb": None, "hops": 0, "user_id": USER}


# ---------------------------------------------------------------------------
# The classifier
# ---------------------------------------------------------------------------


def test_identical_roster_carries_lock_good_bad():
    parent = _contract(make_manifest())
    child = _contract(_retitled(make_manifest()), bundle_hash="cd" * 32)
    a, b, blend = _section(parent, "sc_a"), _section(parent, "sc_b"), _blend(parent)
    result = classify(
        parent, child,
        _rows((a["block_id"], "lock"), (b["block_id"], "good"), (blend["block_id"], "bad"), ("seam_01", "good")),
        parent_draft_id="p1",
    )
    assert _verdicts(result, _section(child, "sc_a")["block_id"]) == ["lock"]
    assert _verdicts(result, _section(child, "sc_b")["block_id"]) == ["good"]
    assert _verdicts(result, _blend(child)["block_id"]) == ["bad"]
    assert _verdicts(result, "seam_01") == ["good"]
    assert result["report"]["carried"] == 4
    assert result["report"]["dropped"] == []


def test_one_layer_hash_changed_drops_that_block_and_names_the_layer():
    parent = _contract(make_manifest())
    child = _contract(_rerendered(make_manifest(), ("bass_a",)))
    a, b = _section(parent, "sc_a"), _section(parent, "sc_b")
    result = classify(
        parent, child, _rows((a["block_id"], "lock"), (b["block_id"], "good"), ("seam_01", "good")),
        parent_draft_id="p1",
    )
    bass = _name(child, "sc_a", "t_bass_a")
    gone = _dropped(result, a["block_id"])
    assert gone["reason"] == REASON_AUDIO_CHANGED
    assert gone["changed_layers"] == [bass]
    # The seam touches sc_a on one side → dropped too, same layer named.
    assert _dropped(result, "seam_01")["reason"] == REASON_AUDIO_CHANGED
    assert _dropped(result, "seam_01")["changed_layers"] == [bass]
    # sc_b is untouched → its GOOD carries.
    assert _verdicts(result, _section(child, "sc_b")["block_id"]) == ["good"]
    assert result["report"]["carried"] == 1


def test_layer_added_or_removed_drops_with_names():
    parent = _contract(make_manifest())
    b = _section(parent, "sc_b")
    added = _contract(_with_extra_stem(make_manifest(), "sc_b", "shaker_b"))
    result = classify(parent, added, _rows((b["block_id"], "lock")), parent_draft_id="p1")
    assert _dropped(result, b["block_id"])["reason"] == REASON_AUDIO_CHANGED
    assert _dropped(result, b["block_id"])["changed_layers"] == [_name(added, "sc_b", "t_shaker_b")]

    removed = _contract(_without_stem(make_manifest(), "lead_b"))
    result = classify(parent, removed, _rows((b["block_id"], "lock")), parent_draft_id="p1")
    assert _dropped(result, b["block_id"])["reason"] == REASON_AUDIO_CHANGED
    assert _dropped(result, b["block_id"])["changed_layers"] == [_name(parent, "sc_b", "t_lead_b")]
    assert result["rows"] == []


def test_block_gone_when_scene_dropped():
    parent = _contract(make_manifest())
    child = _contract(_without_scene(make_manifest(), "sc_b"))
    a, b, blend = _section(parent, "sc_a"), _section(parent, "sc_b"), _blend(parent)
    result = classify(
        parent, child,
        _rows((a["block_id"], "lock"), (b["block_id"], "lock"), (blend["block_id"], "good"), ("seam_01", "bad")),
        parent_draft_id="p1",
    )
    assert _dropped(result, b["block_id"])["reason"] == REASON_BLOCK_GONE
    assert _dropped(result, blend["block_id"])["reason"] == REASON_BLOCK_GONE
    assert _dropped(result, "seam_01")["reason"] == REASON_BLOCK_GONE
    assert _verdicts(result, _section(child, "sc_a")["block_id"]) == ["lock"]


def test_duplicated_scene_instances_map_by_ordinal():
    """A1 and A2 are the same scene twice: rated independently, carried
    independently — and the ordinal is PER SCENE, so dropping sc_b between
    them does not shift A2 onto some other block."""
    parent = _contract(_stack(make_manifest(), ["sc_a", "sc_b", "sc_a"]))
    a1, a2 = _section(parent, "sc_a", 1), _section(parent, "sc_a", 2)
    same = _contract(_stack(_retitled(make_manifest()), ["sc_a", "sc_b", "sc_a"]))
    result = classify(parent, same, _rows((a1["block_id"], "good"), (a2["block_id"], "lock")), parent_draft_id="p1")
    assert _verdicts(result, _section(same, "sc_a", 1)["block_id"]) == ["good"]
    assert _verdicts(result, _section(same, "sc_a", 2)["block_id"]) == ["lock"]

    squeezed = _contract(_stack(_without_scene(make_manifest(), "sc_b"), ["sc_a", "sc_a"]))
    result = classify(parent, squeezed, _rows((a2["block_id"], "lock")), parent_draft_id="p1")
    target = _section(squeezed, "sc_a", 2)["block_id"]
    assert _verdicts(result, target) == ["lock"]
    assert result["rows"][0]["payload"]["applicability"]["block_key"] == "sec:sc_a#2"


def test_bad_consumed_when_recipe_changed_but_roster_same():
    parent = _contract(make_manifest())
    a, b = _section(parent, "sc_a"), _section(parent, "sc_b")
    child = build_remix_contract(parent, "p1", {a["block_id"]: "reroll"}, GENERATOR_VERSION)
    result = classify(
        parent, child,
        _rows((a["block_id"], "bad"), (b["block_id"], "bad"), (b["block_id"], "lock")),
        parent_draft_id="p1", child_remix=child.get("remix"),
    )
    # Rerolled → something was done about it → the BAD is spent.
    assert _dropped(result, a["block_id"])["reason"] == REASON_CONSUMED
    assert _verdicts(result, a["block_id"]) == []
    # Untouched block: BAD still stands, and the lock rides with it.
    assert _verdicts(result, b["block_id"]) == ["bad", "lock"]
    assert result["rows"][0]["payload"]["applicability"]["recipe"] == "same"


def test_bad_survives_when_only_positional_ids_changed():
    """stem_ref ids are positional (s_<scene>_<idx>) and shift when a stem
    is deleted elsewhere; the recipe hash must see through the renumbering."""
    parent = _contract(make_manifest())
    b = _section(parent, "sc_b")
    child = copy.deepcopy(parent)
    old_ref = b["lanes"][0]["stem_ref"]
    new_ref = "s_sc_b_7"
    child["stem_refs"][new_ref] = child["stem_refs"].pop(old_ref)
    for block in child["blocks"]:
        for lane in block.get("lanes", []):
            if lane["stem_ref"] == old_ref:
                lane["stem_ref"] = new_ref
    child["blocks"] = [dict(blk, block_id=f"blk_{i + 10}") for i, blk in enumerate(child["blocks"])]
    assert block_recipe_hash(b, parent["stem_refs"]) == block_recipe_hash(
        _section(child, "sc_b"), child["stem_refs"]
    )
    result = classify(parent, child, _rows((b["block_id"], "bad")), parent_draft_id="p1")
    assert _verdicts(result, _section(child, "sc_b")["block_id"]) == ["bad"]


def test_lock_unlock_compaction():
    parent = _contract(make_manifest())
    child = _contract(make_manifest())
    a = _section(parent, "sc_a")["block_id"]
    ca = _section(child, "sc_a")["block_id"]
    # lock → unlock → good ⇒ exactly one good row, no lock, never an unlock.
    result = classify(parent, child, _rows((a, "lock"), (a, "unlock"), (a, "good")), parent_draft_id="p1")
    assert _verdicts(result, ca) == ["good"]
    # lock → unlock → lock ⇒ one lock row.
    result = classify(parent, child, _rows((a, "lock"), (a, "unlock"), (a, "lock")), parent_draft_id="p1")
    assert _verdicts(result, ca) == ["lock"]
    # bad → good ⇒ last wins.
    result = classify(parent, child, _rows((a, "bad"), (a, "good")), parent_draft_id="p1")
    assert _verdicts(result, ca) == ["good"]
    # lock alone after unlock ⇒ nothing at all.
    result = classify(parent, child, _rows((a, "lock"), (a, "unlock")), parent_draft_id="p1")
    assert result["rows"] == [] and result["report"]["dropped"] == []
    assert all(r["verdict"] != "unlock" for r in result["rows"])


def test_seam_and_zone_mapping_and_consumption():
    parent = _contract(make_manifest())
    identical = _contract(make_manifest())
    rows = _rows(("seam_01", "good"), ("seam_01:tail", "bad"), ("seam_01:head", "good"))
    result = classify(parent, identical, rows, parent_draft_id="p1")
    assert _verdicts(result, "seam_01") == ["good"]
    assert _verdicts(result, "seam_01:tail") == ["bad"]
    assert _verdicts(result, "seam_01:head") == ["good"]

    rerolled = build_remix_contract(parent, "p1", {"seam_01": "reroll"}, GENERATOR_VERSION)
    result = classify(parent, rerolled, rows, parent_draft_id="p1", child_remix=rerolled["remix"])
    # The seam was rerolled: its BAD (whole or zone) is spent, GOODs stand.
    assert _dropped(result, "seam_01:tail")["reason"] == REASON_CONSUMED
    assert _verdicts(result, "seam_01") == ["good"]
    assert _verdicts(result, "seam_01:head") == ["good"]

    # Zone verdicts follow their sections' rosters like the seam does.
    changed = _contract(_rerendered(make_manifest(), ("lead_b",)))
    result = classify(parent, changed, rows, parent_draft_id="p1")
    assert {d["target"] for d in result["report"]["dropped"]} == {"seam_01", "seam_01:tail", "seam_01:head"}
    assert all(d["changed_layers"] == [_name(changed, "sc_b", "t_lead_b")] for d in result["report"]["dropped"])


def test_hops_increment_and_payload_shape():
    parent = _contract(make_manifest())
    child = _contract(make_manifest())
    a = _section(parent, "sc_a")["block_id"]
    result = classify(parent, child, _rows((a, "lock"), hops=2), parent_draft_id="parent-uuid")
    (row,) = result["rows"]
    assert row["user_id"] == USER
    assert row["payload"] == {
        "carried_from": "parent-uuid",
        "hops": 3,
        "applicability": {
            "block_key": "sec:sc_a#1",
            "parent_block_id": a,
            "roster": "identical",
            "recipe": "same",
        },
    }
    assert result["report"]["carried_targets"] == [
        {"target": _section(child, "sc_a")["block_id"], "label": "sc_a #1"}
    ]


def test_classify_is_deterministic():
    parent = _contract(_stack(make_manifest(), ["sc_a", "sc_b", "sc_a"]))
    child = _contract(_stack(_rerendered(make_manifest(), ("kick_b",)), ["sc_a", "sc_b", "sc_a"]))
    rows = _rows(
        *[(b["block_id"], v) for b, v in zip(parent["blocks"], ["lock", "good", "bad", "good", "lock"])],
        ("seam_01", "bad"), ("seam_02:head", "good"),
    )
    a = classify(parent, child, rows, parent_draft_id="p1")
    b = classify(parent, child, rows, parent_draft_id="p1")
    assert json.dumps(a, sort_keys=True, default=str) == json.dumps(b, sort_keys=True, default=str)


# ---------------------------------------------------------------------------
# Routes: two bundles, a refresh child, carried rows, the GET report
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


def _seal(arranger_client, fake_storage, db, manifest, document_id="doc-carry") -> dict:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": document_id, "title": "CARRY", "manifest": manifest},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in manifest["files"]:
        fake_storage.objects[blob_key(str(user.id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    return plan


def _draft_row(db, bundle_id: str) -> Draft:
    return db.query(Draft).filter(Draft.bundle_id == uuid.UUID(bundle_id)).one()


def _ready(db, draft: Draft) -> None:
    draft.status = "ready"
    db.commit()


def _post(arranger_client, draft_id, events) -> dict:
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/feedback", json={"events": events})
    assert resp.status_code == 200, resp.text
    return resp.json()


def _get(arranger_client, draft_id) -> dict:
    return arranger_client.get(f"/v1/arranger/drafts/{draft_id}/feedback").json()


def _carry(db, child: Draft):
    report = carry_feedback_to_child(db, child, child.contract)
    db.commit()
    return report


def _rated_parent_and_child(arranger_client, fake_storage, db, v2_manifest, verdicts):
    """Seal v1, rate its auto draft per `verdicts` ({scene_id|seam: verdict}),
    seal v2 → the auto refresh child. Returns (parent, child)."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    _ready(db, parent)
    events = []
    for target, verdict in verdicts.items():
        block_id = target if target.startswith("seam_") else _section(parent.contract, target)["block_id"]
        events.append({"block_id": block_id, "verdict": verdict})
    _post(arranger_client, parent.id, events)
    plan2 = _seal(arranger_client, fake_storage, db, v2_manifest)
    assert plan2["bundle_id"] != plan1["bundle_id"]
    child = _draft_row(db, plan2["bundle_id"])
    assert child.parent_draft_id == parent.id
    return parent, child


def test_repush_identical_audio_carries_everything(arranger_client, fake_storage, db):
    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _retitled(make_manifest()),
        {"sc_a": "lock", "sc_b": "bad", "seam_01": "good"},
    )
    assert _get(arranger_client, child.id)["event_count"] == 0  # nothing yet: worker not run
    report = _carry(db, child)
    assert report["carried"] == 3 and report["dropped"] == []

    body = _get(arranger_client, child.id)
    ca, cb = _section(child.contract, "sc_a")["block_id"], _section(child.contract, "sc_b")["block_id"]
    assert body["dispositions"][ca] == "lock"
    assert body["dispositions"][cb] == "reroll"     # BAD carried: nothing was done about it yet
    assert body["dispositions"]["seam_01"] == "keep"
    assert body["carry"] == {
        "parent_draft_id": str(parent.id), "carried": 3, "pending": False, "dropped": [],
    }
    # Carried rows are tagged and never touch the contract.
    rows = feedback_event_rows(db, child.id)
    assert all(r["payload"]["carried_from"] == str(parent.id) for r in rows)
    assert child.contract_hash == sha256_of(child.contract)
    # The parent's own log is untouched.
    assert _get(arranger_client, parent.id)["event_count"] == 3


def test_repush_one_stem_rerendered_drops_that_scene_only(arranger_client, fake_storage, db):
    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _rerendered(make_manifest(), ("bass_a",)),
        {"sc_a": "lock", "sc_b": "good", "seam_01": "good"},
    )
    report = _carry(db, child)
    _ready(db, child)
    body = _get(arranger_client, child.id)
    ca, cb = _section(child.contract, "sc_a")["block_id"], _section(child.contract, "sc_b")["block_id"]
    assert body["dispositions"][ca] == "keep"       # lock dropped: bass_a re-rendered
    assert body["dispositions"][cb] == "keep"       # good carried (keep is what good folds to)
    assert body["carry"]["carried"] == 1 == report["carried"]
    reasons = {d["target"]: d for d in body["carry"]["dropped"]}
    pa = _section(parent.contract, "sc_a")["block_id"]
    bass = _name(child.contract, "sc_a", "t_bass_a")
    assert reasons[pa]["reason"] == REASON_AUDIO_CHANGED
    assert reasons[pa]["changed_layers"] == [bass]
    assert reasons["seam_01"]["reason"] == REASON_AUDIO_CHANGED
    assert reasons["seam_01"]["changed_layers"] == [bass]
    assert set(reasons) == {pa, "seam_01"}


def test_repush_stem_deleted_drops_its_section(arranger_client, fake_storage, db):
    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _without_stem(make_manifest(), "lead_b"),
        {"sc_a": "good", "sc_b": "lock"},
    )
    _carry(db, child)
    _ready(db, child)
    body = _get(arranger_client, child.id)
    pb = _section(parent.contract, "sc_b")["block_id"]
    (drop,) = body["carry"]["dropped"]
    assert drop["target"] == pb
    assert drop["reason"] == REASON_AUDIO_CHANGED
    assert drop["changed_layers"] == [_name(parent.contract, "sc_b", "t_lead_b")]
    assert body["carry"]["carried"] == 1
    assert body["dispositions"][_section(child.contract, "sc_b")["block_id"]] == "keep"


def test_repush_scene_deleted_reports_block_gone(arranger_client, fake_storage, db):
    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _without_scene(make_manifest(), "sc_b"),
        {"sc_a": "lock", "sc_b": "lock", "seam_01": "good"},
    )
    _carry(db, child)
    _ready(db, child)
    body = _get(arranger_client, child.id)
    pb = _section(parent.contract, "sc_b")["block_id"]
    reasons = {d["target"]: d["reason"] for d in body["carry"]["dropped"]}
    assert reasons[pb] == REASON_BLOCK_GONE
    assert reasons["seam_01"] == REASON_BLOCK_GONE
    assert body["dispositions"][_section(child.contract, "sc_a")["block_id"]] == "lock"
    assert body["carry"]["carried"] == 1


def test_repush_every_stem_rerendered_carries_nothing(arranger_client, fake_storage, db):
    all_names = [s["name"] for sc in make_manifest()["scenes"] for s in sc["stems"]]
    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _rerendered(make_manifest(), tuple(all_names)),
        {"sc_a": "lock", "sc_b": "bad", "seam_01": "bad"},
    )
    report = _carry(db, child)
    assert report["carried"] == 0 and len(report["dropped"]) == 3
    assert _get(arranger_client, child.id)["event_count"] == 0
    # Not rendered and nothing carried: the report is honest about being pending.
    assert _get(arranger_client, child.id)["carry"]["pending"] is True
    _ready(db, child)
    body = _get(arranger_client, child.id)
    assert body["carry"]["pending"] is False and body["carry"]["carried"] == 0
    assert {d["reason"] for d in body["carry"]["dropped"]} == {REASON_AUDIO_CHANGED}
    assert all(d["changed_layers"] for d in body["carry"]["dropped"])


def test_root_draft_reports_no_carry(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    root = _draft_row(db, plan["bundle_id"])
    assert _get(arranger_client, root.id)["carry"] is None
    assert carry_report(db, root) is None


def test_worker_hook_is_idempotent(arranger_client, fake_storage, db):
    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _retitled(make_manifest()), {"sc_a": "lock", "sc_b": "good"},
    )
    first = _carry(db, child)
    assert first["carried"] == 2
    count = db.query(FeedbackEvent).filter(FeedbackEvent.draft_id == child.id).count()
    assert _carry(db, child) is None  # already carried → left alone
    assert db.query(FeedbackEvent).filter(FeedbackEvent.draft_id == child.id).count() == count


def test_carry_ignores_parent_taps_after_the_child_rendered(arranger_client, fake_storage, db):
    """The report is about what the child inherited AS OF its render; a
    verdict added to the parent afterwards never carried and is not listed
    as dropped either."""
    from datetime import datetime, timedelta

    parent, child = _rated_parent_and_child(
        arranger_client, fake_storage, db, _retitled(make_manifest()), {"sc_a": "lock"},
    )
    _carry(db, child)
    child.status = "ready"
    child.rendered_at = datetime.utcnow()
    db.commit()
    late = FeedbackEvent(
        draft_id=parent.id, user_id=parent_user(db).id,
        block_id=_section(parent.contract, "sc_b")["block_id"], verdict="bad",
        created_at=datetime.utcnow() + timedelta(seconds=5),
    )
    db.add(late)
    db.commit()
    body = _get(arranger_client, child.id)
    assert body["carry"]["carried"] == 1 and body["carry"]["dropped"] == []


def parent_user(db) -> User:
    return db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()


# ---------------------------------------------------------------------------
# Sticky lock + consumed bad across remix generations
# ---------------------------------------------------------------------------


def _remix(arranger_client, draft_id, db=None) -> Draft:
    if db is not None:  # remix requires a RENDERED parent
        parent = db.get(Draft, uuid.UUID(str(draft_id)))
        if parent is not None and parent.status != "ready":
            parent.status = "ready"
            db.commit()
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/remix")
    assert resp.status_code == 202, resp.text
    return resp.json()["draft_id"]


def test_sticky_lock_across_three_generations(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    d1 = _draft_row(db, plan["bundle_id"])
    _ready(db, d1)
    a1 = _section(d1.contract, "sc_a")["block_id"]
    _post(arranger_client, d1.id, [{"block_id": a1, "verdict": "lock"}])

    d2 = db.get(Draft, uuid.UUID(_remix(arranger_client, d1.id, db)))
    _carry(db, d2)
    a2 = _section(d2.contract, "sc_a")["block_id"]
    assert _get(arranger_client, d2.id)["dispositions"][a2] == "lock"   # generation 2: still locked
    assert d2.contract["blocks"][0] == d1.contract["blocks"][0]           # …and byte-identical

    # Generation 3 without touching anything: still locked, block still verbatim.
    _ready(db, d2)
    d3 = db.get(Draft, uuid.UUID(_remix(arranger_client, d2.id, db)))
    _carry(db, d3)
    a3 = _section(d3.contract, "sc_a")["block_id"]
    assert _get(arranger_client, d3.id)["dispositions"][a3] == "lock"
    assert d3.contract["blocks"][0] == d1.contract["blocks"][0]
    assert _get(arranger_client, d3.id)["carry"]["carried"] == 1
    assert feedback_event_rows(db, d3.id)[0]["payload"]["hops"] == 2

    # An explicit unlock on d3 ends it for generation 4 — and never rewrites d1.
    _ready(db, d3)
    _post(arranger_client, d3.id, [{"block_id": a3, "verdict": "unlock"}])
    d4 = db.get(Draft, uuid.UUID(_remix(arranger_client, d3.id, db)))
    _carry(db, d4)
    a4 = _section(d4.contract, "sc_a")["block_id"]
    assert _get(arranger_client, d4.id)["dispositions"][a4] == "keep"
    assert _get(arranger_client, d4.id)["event_count"] == 0
    assert _get(arranger_client, d1.id)["dispositions"][a1] == "lock"


def test_bad_consumed_by_remix_but_untouched_bad_stands(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    d1 = _draft_row(db, plan["bundle_id"])
    _ready(db, d1)
    a1, b1 = _section(d1.contract, "sc_a")["block_id"], _section(d1.contract, "sc_b")["block_id"]
    _post(arranger_client, d1.id, [{"block_id": a1, "verdict": "bad"}, {"block_id": b1, "verdict": "good"}])

    d2 = db.get(Draft, uuid.UUID(_remix(arranger_client, d1.id, db)))
    report = _carry(db, d2)
    a2, b2 = _section(d2.contract, "sc_a")["block_id"], _section(d2.contract, "sc_b")["block_id"]
    body = _get(arranger_client, d2.id)
    assert body["dispositions"][a2] == "keep"     # the BAD was spent by the reroll
    assert body["dispositions"][b2] == "keep"     # the GOOD carried
    (drop,) = report["dropped"]
    assert drop["target"] == a1 and drop["reason"] == REASON_CONSUMED
    assert [r["verdict"] for r in feedback_event_rows(db, d2.id)] == ["good"]
    # A second remix of d2 with no new feedback therefore rerolls nothing.
    _ready(db, d2)
    d3 = db.get(Draft, uuid.UUID(_remix(arranger_client, d2.id, db)))
    assert d3.contract["blocks"] == d2.contract["blocks"]


# ---------------------------------------------------------------------------
# Gap closers: append semantics across requests, batch atomicity, ancestor cap
# ---------------------------------------------------------------------------


def test_two_posts_accumulate_and_last_verdict_wins(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    d1 = _draft_row(db, plan["bundle_id"])
    a, b = _section(d1.contract, "sc_a")["block_id"], _section(d1.contract, "sc_b")["block_id"]
    _post(arranger_client, d1.id, [{"block_id": a, "verdict": "bad"}, {"block_id": b, "verdict": "good"}])
    _post(arranger_client, d1.id, [{"block_id": a, "verdict": "good"}, {"block_id": b, "verdict": "lock"}])
    body = _get(arranger_client, d1.id)
    assert body["event_count"] == 4
    assert body["dispositions"][a] == "keep"   # later good beats the earlier bad
    assert body["dispositions"][b] == "lock"


def test_mixed_batch_with_unknown_block_inserts_nothing(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    d1 = _draft_row(db, plan["bundle_id"])
    a = _section(d1.contract, "sc_a")["block_id"]
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{d1.id}/feedback",
        json={"events": [{"block_id": a, "verdict": "good"}, {"block_id": "blk_99", "verdict": "good"}]},
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["error"] == "unknown_block"
    assert _get(arranger_client, d1.id)["event_count"] == 0


def test_feedback_lines_walk_at_most_three_ancestor_instructions(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    d1 = _draft_row(db, plan["bundle_id"])
    chain = [d1]
    for n in range(2, 7):
        prev = chain[-1]
        contract = copy.deepcopy(prev.contract)
        contract.setdefault("plan", {})["edit"] = {"instruction": f"ask {n}"}
        row = Draft(
            arrangement_id=prev.arrangement_id, bundle_id=prev.bundle_id, parent_draft_id=prev.id,
            contract=contract, contract_hash=sha256_of(contract), seed=prev.seed,
            generator_version=GENERATOR_VERSION, status="ready",
        )
        db.add(row)
        db.flush()
        chain.append(row)
    db.commit()
    top = chain[-1]  # d6: instructions on d2..d6
    lines = [l for l in _feedback_lines(db, top.contract, str(top.id)) if "previously asked" in l]
    assert lines == ['user previously asked: "ask 6"', 'user previously asked: "ask 5"', 'user previously asked: "ask 4"']
