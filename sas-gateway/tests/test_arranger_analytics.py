"""Arranger backend GA4 analytics: every new-system flow reports an event.

Patches `app.services.arranger.analytics.track` — the single seam all
arranger surfaces (routes, bundle service, render worker) report through —
and asserts event names + params. The GA4 wire client itself is covered in
test_ga4_client*.py; here we care that the right events fire at the right
moments with content-free params.
"""
from datetime import datetime
from types import SimpleNamespace
from uuid import UUID

import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft, RenderJob
from app.models.user import User
from app.services.arranger import analytics
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest


@pytest.fixture
def events(monkeypatch):
    """Record every analytics.track call as (clerk_user_id, name, params)."""
    calls = []
    monkeypatch.setattr(
        analytics,
        "track",
        lambda clerk_user_id, name, params=None: calls.append(
            (clerk_user_id, name, params)
        ),
    )
    return calls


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


def _sealed_bundle(arranger_client, fake_storage, db):
    """Begin, upload all blobs, finalize. Returns the begin plan."""
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={
            "document_id": "doc-123",
            "title": "Test Project",
            "manifest": make_manifest(),
        },
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        key = blob_key(str(user.id), plan["project_id"], f["sha256"])
        fake_storage.objects[key] = f["size_bytes"]
    resp = arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    assert resp.json()["state"] == "sealed"
    return plan


def _named(events, name):
    return [e for e in events if e[1] == name]


def test_seal_reports_push_sealed_with_blob_counts(
    arranger_client, fake_storage, db, events
):
    _sealed_bundle(arranger_client, fake_storage, db)
    sealed = _named(events, "arranger_push_sealed")
    assert len(sealed) == 1
    clerk_id, _, params = sealed[0]
    assert clerk_id == "test_clerk_user_123"
    assert params == {"blobs": 5, "new_blobs": 5, "new_mb": 5.0}


def test_idempotent_reseal_does_not_double_count(
    arranger_client, fake_storage, db, events
):
    plan = _sealed_bundle(arranger_client, fake_storage, db)
    resp = arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    assert resp.json()["state"] == "sealed"
    assert len(_named(events, "arranger_push_sealed")) == 1


def test_auto_draft_after_seal_reports_kind_auto(
    arranger_client, fake_storage, db, events
):
    _sealed_bundle(arranger_client, fake_storage, db)
    requested = _named(events, "arranger_draft_requested")
    assert [e[2]["kind"] for e in requested] == ["auto"]


def test_create_draft_reports_kind_new_and_styled(
    arranger_client, fake_storage, db, events
):
    plan = _sealed_bundle(arranger_client, fake_storage, db)
    resp = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts",
        json={"style": "dark minimal dub"},
    )
    assert resp.status_code == 202
    requested = _named(events, "arranger_draft_requested")
    assert requested[-1][2] == {"kind": "new", "styled": 1}


def test_remix_reports_kind_remix(arranger_client, fake_storage, db, events):
    plan = _sealed_bundle(arranger_client, fake_storage, db)
    draft_id = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()["draft_id"]
    parent = db.get(Draft, uuid.UUID(draft_id))
    parent.status = "ready"  # remix requires a rendered parent
    db.commit()
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/remix")
    assert resp.status_code == 202
    requested = _named(events, "arranger_draft_requested")
    assert requested[-1][2]["kind"] == "remix"
    assert "rerolled" in requested[-1][2] and "locked" in requested[-1][2]


def test_feedback_reports_verdict_counts(arranger_client, fake_storage, db, events):
    plan = _sealed_bundle(arranger_client, fake_storage, db)
    draft_id = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()["draft_id"]
    draft = db.get(Draft, UUID(draft_id))
    block_id = draft.contract["blocks"][0]["block_id"]
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={
            "events": [
                {"block_id": block_id, "verdict": "good"},
                {"block_id": block_id, "verdict": "lock"},
            ]
        },
    )
    assert resp.status_code == 200
    feedback = _named(events, "arranger_feedback")
    assert len(feedback) == 1
    assert feedback[0][2] == {
        "events": 2,
        "good": 1,
        "bad": 0,
        "lock": 1,
        "unlock": 0,
        "seams": 0,
    }


def test_worker_outcome_rendered(arranger_client, fake_storage, db, events):
    plan = _sealed_bundle(arranger_client, fake_storage, db)
    created = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()
    draft = db.get(Draft, UUID(created["draft_id"]))
    job = db.get(RenderJob, created["job_id"])
    draft.duration_seconds = 42.5
    job.attempts = 1
    job.started_at = datetime(2026, 1, 1, 0, 0, 0)
    job.finished_at = datetime(2026, 1, 1, 0, 0, 30)

    analytics.track_draft_outcome(db, draft, job, ok=True)

    rendered = _named(events, "arranger_draft_rendered")
    assert len(rendered) == 1
    clerk_id, _, params = rendered[0]
    assert clerk_id == "test_clerk_user_123"
    assert params == {
        "brain": "procedural",
        "ai_beds": 0,
        "variant": 0,
        "audio_seconds": 42,
        "render_seconds": 30,
    }


def test_worker_outcome_failed_llm_variant(arranger_client, fake_storage, db, events):
    plan = _sealed_bundle(arranger_client, fake_storage, db)
    created = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()
    real_draft = db.get(Draft, UUID(created["draft_id"]))
    # A stand-in draft is enough — track_draft_outcome only reads attributes
    # and resolves the user through bundle_id.
    draft = SimpleNamespace(
        bundle_id=real_draft.bundle_id,
        parent_draft_id=real_draft.id,
        duration_seconds=None,
        contract={
            **real_draft.contract,
            "generator": {"llm": {"model": "test"}},
            "generated_refs": {"bed:a": {}, "bed:b": {}},
        },
    )
    job = SimpleNamespace(attempts=3, started_at=None, finished_at=None)

    analytics.track_draft_outcome(db, draft, job, ok=False)

    failed = _named(events, "arranger_draft_failed")
    assert len(failed) == 1
    assert failed[0][2] == {
        "brain": "llm",
        "ai_beds": 2,
        "variant": 1,
        "attempts": 3,
    }


def test_track_draft_outcome_never_raises(db, events, monkeypatch):
    # A draft whose bundle doesn't exist resolves no user — quiet no-op.
    orphan = SimpleNamespace(
        bundle_id=UUID("00000000-0000-0000-0000-000000000000"),
        parent_draft_id=None,
        duration_seconds=None,
        contract={},
    )
    job = SimpleNamespace(attempts=1, started_at=None, finished_at=None)
    analytics.track_draft_outcome(db, orphan, job, ok=True)
    assert events == []
