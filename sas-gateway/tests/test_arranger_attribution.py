"""S-199 (web parity P2, B4): who made each draft, and its versions.

- Every sync request may carry `X-SAS-Client: desktop|web` and
  `X-SAS-Device: <label>` (≤ 32 safe characters). The draft it creates is
  stamped `client_kind` / `device_label` (migration 015). An invalid value is
  IGNORED (stored null), never refused: metadata must not wedge a sync.
  `origin` keeps its meaning (the LINEAGE kind, 'desktop' = a synced doc
  lineage) — attribution lives in the new columns, so web edits are no
  longer indistinguishable from desktop ones.
- GET /arrangements/{id}/versions: the lineage's drafts coalesced by device
  and a quiet gap, newest first, each labelled "Mac · 14:02".
- POST /arrangements/{id}/snapshot: a diverged device posts its local doc as
  a PROPOSAL (proposal_source 'device-snapshot') — the head never moves; it
  reuses the proposals list and the doc import.
"""
import uuid
from datetime import datetime, timedelta

import pytest

from app.models.arranger import Arrangement, Draft
from app.routes.arranger_sync import client_attribution
from tests.fake_contract import seeded_doc
from tests.test_arranger_sync_api import V, api, desktop, engine, fake_storage, push, rename  # noqa: F401

MAC = {"X-SAS-Client": "desktop", "X-SAS-Device": "Mac"}
PHONE = {"X-SAS-Client": "web", "X-SAS-Device": "iPhone"}


# -- the headers ----------------------------------------------------------------

@pytest.mark.parametrize("headers, expected", [
    (MAC, ("desktop", "Mac")),
    (PHONE, ("web", "iPhone")),
    ({"X-SAS-Client": "WEB", "X-SAS-Device": "  Pixel 8  "}, ("web", "Pixel 8")),
    ({"X-SAS-Device": "Stéphane's iPad (2)"}, (None, "Stéphane's iPad (2)")),
    ({"X-SAS-Client": "tablet", "X-SAS-Device": "x" * 33}, (None, None)),
    ({"X-SAS-Device": "<script>alert(1)</script>"}, (None, None)),
    ({"X-SAS-Device": "tab\there"}, (None, None)),
    ({}, (None, None)),
])
def test_client_attribution(headers, expected):
    assert client_attribution({k.lower(): v for k, v in headers.items()}) == expected


# -- stamping -------------------------------------------------------------------

def _first_sync(api, fake_storage, db, headers=None):
    plan = push(api, fake_storage, db)
    resp = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": seeded_doc("arr-1", ["sc_a", "sc_b"]), "contract_version": V},
                    headers=headers or {})
    assert resp.status_code == 201, resp.text
    return plan, resp.json()


def _ops(api, draft_id, name, headers=None):
    resp = api.post(f"/v1/arranger/drafts/{draft_id}/ops",
                    json={"ops": [rename(name)], "contract_version": V}, headers=headers or {})
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_drafts_are_stamped_with_the_requests_client(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    child = _ops(api, root["draft_id"], "from the phone", PHONE)
    bare = _ops(api, child["draft_id"], "no headers")
    rows = {d.id: d for d in db.query(Draft).filter(Draft.origin == "desktop")}
    r, c, b = (rows[uuid.UUID(x["draft_id"])] for x in (root, child, bare))
    assert (r.client_kind, r.device_label) == ("desktop", "Mac")
    assert (c.client_kind, c.device_label) == ("web", "iPhone")
    assert (b.client_kind, b.device_label) == (None, None)
    assert {r.origin, c.origin, b.origin} == {"desktop"}  # the lineage kind, unchanged
    assert child["client_kind"] == "web" and child["device_label"] == "iPhone"


# -- versions -------------------------------------------------------------------

def _age(db, draft_id, at):
    d = db.get(Draft, uuid.UUID(draft_id))
    d.created_at = at
    db.commit()


T0 = datetime(2026, 10, 3, 14, 0, 0)


def test_versions_coalesce_by_device_and_quiet_gap(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    a = _ops(api, root["draft_id"], "a", MAC)
    b = _ops(api, a["draft_id"], "b", MAC)
    p = _ops(api, b["draft_id"], "p", PHONE)
    m = _ops(api, p["draft_id"], "m", MAC)
    for draft, minutes in ((root, 0), (a, 1), (b, 2), (p, 3), (m, 40)):
        _age(db, draft["draft_id"], T0 + timedelta(minutes=minutes))
    arr = root["arrangement_id"]
    body = api.get(f"/v1/arranger/arrangements/{arr}/versions").json()
    versions = body["versions"]
    assert [(v["device_label"], v["count"]) for v in versions] == [("Mac", 1), ("iPhone", 1), ("Mac", 3)]
    newest, phone, burst = versions
    assert newest["draft_id"] == m["draft_id"] and newest["label"] == "Mac · 14:40"
    assert phone["label"] == "iPhone · 14:03" and phone["client_kind"] == "web"
    assert burst["draft_id"] == b["draft_id"] and burst["first_draft_id"] == root["draft_id"]
    assert burst["started_at"].startswith("2026-10-03T14:00") and burst["ended_at"].startswith("2026-10-03T14:02")
    assert body["head_draft_id"] == m["draft_id"] and body["tz"] == "UTC"


def test_a_quiet_gap_splits_one_devices_edits(api, fake_storage, db, monkeypatch):
    from app.config import settings
    monkeypatch.setattr(settings, "arranger_versions_quiet_seconds", 600)
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    a = _ops(api, root["draft_id"], "a", MAC)
    _age(db, root["draft_id"], T0)
    _age(db, a["draft_id"], T0 + timedelta(minutes=11))
    versions = api.get(f"/v1/arranger/arrangements/{root['arrangement_id']}/versions").json()["versions"]
    assert [v["count"] for v in versions] == [1, 1]


def test_labels_follow_the_requested_time_zone(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    _age(db, root["draft_id"], T0)
    url = f"/v1/arranger/arrangements/{root['arrangement_id']}/versions"
    body = api.get(url, params={"tz": "America/Los_Angeles"}).json()
    assert body["versions"][0]["label"] == "Mac · 07:00" and body["tz"] == "America/Los_Angeles"
    bad = api.get(url, params={"tz": "Not/AZone"}).json()
    assert bad["tz"] == "UTC" and bad["versions"][0]["label"] == "Mac · 14:00"


def test_unattributed_drafts_say_so_and_proposals_are_not_versions(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db)  # no headers: a pre-015 style draft
    arr = root["arrangement_id"]
    snap = api.post(f"/v1/arranger/arrangements/{arr}/snapshot",
                    json={"doc": seeded_doc("arr-1", ["sc_a"]), "contract_version": V}, headers=PHONE)
    assert snap.status_code == 201, snap.text
    versions = api.get(f"/v1/arranger/arrangements/{arr}/versions").json()["versions"]
    assert len(versions) == 1 and versions[0]["label"].startswith("Unknown device · ")


def test_versions_are_for_desktop_lineages_of_the_owner(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    cloud = db.query(Arrangement).filter(Arrangement.origin == "cloud").first()
    if cloud is not None:
        resp = api.get(f"/v1/arranger/arrangements/{cloud.id}/versions")
        assert resp.status_code == 409 and resp.json()["detail"]["error"] == "not_desktop_arrangement"
    assert api.get(f"/v1/arranger/arrangements/{uuid.uuid4()}/versions").status_code == 404
    assert plan


# -- device snapshots ---------------------------------------------------------------

def test_a_device_snapshot_is_a_proposal_that_never_moves_the_head(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    arr = root["arrangement_id"]
    resp = api.post(f"/v1/arranger/arrangements/{arr}/snapshot",
                    json={"doc": seeded_doc("arr-local", ["sc_a"]), "contract_version": V}, headers=PHONE)
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["proposal_source"] == "device-snapshot" and body["is_proposal"] is True
    assert body["parent_draft_id"] == root["draft_id"] and body["device_label"] == "iPhone"
    db.expire_all()
    assert str(db.get(Arrangement, uuid.UUID(arr)).head_draft_id) == root["draft_id"]
    head = api.get(f"/v1/arranger/projects/{_plan['project_id']}/head").json()
    [listed] = [a for a in head["arrangements"] if a["arrangement_id"] == arr][0]["proposals"]
    assert listed["proposal_source"] == "device-snapshot" and listed["device_label"] == "iPhone"
    doc = api.get(f"/v1/arranger/drafts/{body['draft_id']}/doc").json()
    assert doc["source"] == "stored" and doc["doc"]["id"] == "arr-local"


def test_a_snapshot_is_validated_like_a_first_sync(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    arr = root["arrangement_id"]
    bad = api.post(f"/v1/arranger/arrangements/{arr}/snapshot",
                   json={"doc": {"schema": "nope"}, "contract_version": V})
    assert bad.status_code == 422 and bad.json()["detail"]["error"] == "invalid_doc"
    old = api.post(f"/v1/arranger/arrangements/{arr}/snapshot",
                   json={"doc": seeded_doc("arr-1", ["sc_a"]), "contract_version": "0.0.1"})
    assert old.status_code == 409 and old.json()["detail"]["error"] == "update_required"


def test_snapshots_are_capped_per_arrangement(api, fake_storage, db, monkeypatch):
    from app.config import settings
    monkeypatch.setattr(settings, "arranger_max_device_snapshots", 2)
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    arr = root["arrangement_id"]
    for _ in range(2):
        assert api.post(f"/v1/arranger/arrangements/{arr}/snapshot",
                        json={"doc": seeded_doc("arr-1", ["sc_a"]), "contract_version": V}).status_code == 201
    third = api.post(f"/v1/arranger/arrangements/{arr}/snapshot",
                     json={"doc": seeded_doc("arr-1", ["sc_a"]), "contract_version": V})
    assert third.status_code == 429 and third.json()["detail"]["error"] == "too_many_snapshots"


def test_ops_since_names_the_device_of_each_batch(api, fake_storage, db):
    """The web and desktop toasts say "2 changes from iPhone": each ops-since
    batch carries who made it (null when unattributed)."""
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    phone = _ops(api, root["draft_id"], "from the phone", PHONE)
    mac = _ops(api, phone["draft_id"], "from the mac", MAC)
    bare = _ops(api, mac["draft_id"], "no headers")
    body = api.get(f"/v1/arranger/drafts/{bare['draft_id']}/ops-since/{root['draft_id']}").json()
    who = [(b["client_kind"], b["device_label"]) for b in body["batches"]]
    assert who == [("web", "iPhone"), ("desktop", "Mac"), (None, None)]
    assert body["ops"] == [op for b in body["batches"] for op in b["ops"]]  # the flat list is unchanged


# -- S-204: who made the batches a stale push missed ---------------------------

def test_a_stale_push_names_the_device_of_each_missed_batch(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db, MAC)
    phone = _ops(api, root["draft_id"], "from the phone", PHONE)
    stale = api.post(f"/v1/arranger/drafts/{root['draft_id']}/ops",
                     json={"ops": [rename("late mac")], "contract_version": V}, headers=MAC)
    assert stale.status_code == 409
    detail = stale.json()["detail"]
    assert [(b["client_kind"], b["device_label"], b["draft_id"]) for b in detail["batches"]] == [
        ("web", "iPhone", phone["draft_id"])]
    assert detail["ops_since"] == [op for b in detail["batches"] for op in b["ops"]]  # flat list unchanged


def test_a_stale_relink_names_the_device_too(api, fake_storage, db):
    plan, root = _first_sync(api, fake_storage, db, MAC)
    _ops(api, root["draft_id"], "from the phone", PHONE)
    resp = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": seeded_doc("arr-2", ["sc_a"]), "contract_version": V, "relink": True,
                          "expected_head": root["draft_id"]}, headers=MAC)
    assert resp.status_code == 409
    [batch] = resp.json()["detail"]["batches"]
    assert (batch["client_kind"], batch["device_label"]) == ("web", "iPhone")


def test_a_diverged_409_has_no_batches(api, fake_storage, db):
    plan, root = _first_sync(api, fake_storage, db, MAC)
    resp = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": seeded_doc("arr-2", ["sc_a"]), "contract_version": V, "relink": True,
                          "expected_head": str(uuid.uuid4())})
    detail = resp.json()["detail"]
    assert resp.status_code == 409 and detail["diverged"] is True
    assert detail["batches"] is None and detail["ops_since"] is None
