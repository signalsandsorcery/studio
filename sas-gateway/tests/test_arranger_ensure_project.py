"""POST /v1/arranger/projects — the embed's get-or-create (ensure) endpoint.

The desktop-embedded SPA calls this when the app's bound project has no cloud
row yet, so the embed can land on the project (shown as never-pushed) instead
of the all-projects list. Idempotent; existing rows are quota-exempt."""
import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.subscription_tier import SubscriptionTier
from app.services.arranger.storage import get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest


@pytest.fixture
def arranger_client(client):
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "test_clerk_user_123",
        "email": "test@example.com",
    }
    app.dependency_overrides[get_storage] = lambda: FakeStorage()
    return client


def connect_project(arranger_client, document_id: str, title: str) -> str:
    """Connect a project the same way the desktop does — via begin push."""
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": document_id, "title": title, "manifest": make_manifest()},
    ).json()
    return plan["project_id"]


def ensure(arranger_client, document_id: str, title=None):
    body = {"document_id": document_id}
    if title is not None:
        body["title"] = title
    return arranger_client.post("/v1/arranger/projects", json=body)


def listing(arranger_client) -> dict:
    return arranger_client.get("/v1/arranger/projects").json()


def test_ensure_creates_never_pushed_row(arranger_client):
    r = ensure(arranger_client, "doc-funk", "Funk Beats")
    assert r.status_code == 200
    row = r.json()
    assert row["document_id"] == "doc-funk"
    assert row["title"] == "Funk Beats"
    assert row["latest_bundle"] is None
    assert row["project_id"]

    body = listing(arranger_client)
    assert [p["document_id"] for p in body["projects"]] == ["doc-funk"]
    assert body["projects"][0]["project_id"] == row["project_id"]
    assert body["projects"][0]["latest_bundle"] is None


def test_ensure_is_idempotent(arranger_client):
    first = ensure(arranger_client, "doc-funk", "Funk Beats").json()
    second = ensure(arranger_client, "doc-funk", "Funk Beats").json()
    assert second["project_id"] == first["project_id"]
    assert len(listing(arranger_client)["projects"]) == 1


def test_ensure_refreshes_title_on_existing_row(arranger_client):
    first = ensure(arranger_client, "doc-funk", "Funk Beats").json()
    renamed = ensure(arranger_client, "doc-funk", "Funkier Beats").json()
    assert renamed["project_id"] == first["project_id"]
    assert renamed["title"] == "Funkier Beats"
    assert listing(arranger_client)["projects"][0]["title"] == "Funkier Beats"


def test_ensure_joins_push_created_row(arranger_client):
    pushed_id = connect_project(arranger_client, "doc-funk", "Funk Beats")
    ensured = ensure(arranger_client, "doc-funk", "Funk Beats").json()
    assert ensured["project_id"] == pushed_id
    assert len(listing(arranger_client)["projects"]) == 1


def test_ensure_rejects_empty_document_id(arranger_client):
    assert ensure(arranger_client, "").status_code == 422
    assert ensure(arranger_client, "   ").status_code == 422


def test_ensure_requires_auth(client):
    # Plain client — no claims override — must not reach the handler.
    app.dependency_overrides.pop(get_current_user_claims, None)
    r = client.post("/v1/arranger/projects", json={"document_id": "doc-x"})
    assert r.status_code in (401, 403)


def test_ensure_enforces_project_limit_but_existing_rows_are_exempt(
    arranger_client, db
):
    tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
    tier.arranger_max_projects = 1
    db.commit()

    assert ensure(arranger_client, "doc-1", "One").status_code == 200
    over = ensure(arranger_client, "doc-2", "Two")
    assert over.status_code == 429
    assert over.json()["detail"]["error"] == "arranger_project_limit_exceeded"
    # Re-ensuring the existing project at the limit still succeeds.
    assert ensure(arranger_client, "doc-1", "One").status_code == 200
    assert len(listing(arranger_client)["projects"]) == 1
