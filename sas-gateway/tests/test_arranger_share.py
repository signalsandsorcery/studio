"""Opt-in public share links (S-075, J18 as amended by mgmt) + the catalog.

One active link per DESKTOP arrangement. The owner gets, re-reads, rotates
and revokes it; the token (≥ 128-bit, CSPRNG) is looked up by its SHA-256 and
kept encrypted at rest under ARRANGER_SHARE_KEY (a Fly secret), so a DB read
alone can neither enumerate nor replay links. The public route answers with
exactly what a player needs for the lineage's HEAD at request time, 404s
unknown or revoked tokens, is rate-limited per client IP, and is the only
unauthenticated route the arranger adds.
"""
import hashlib
import uuid

import pytest
from cryptography.fernet import Fernet
from fastapi.routing import APIRoute

from app.auth import get_current_user_claims
from app.config import settings
from app.main import app
from app.models.arranger import ArrangementShare, Draft
from tests.test_arranger_sync_api import (  # noqa: F401 — fixtures + helpers
    USER_A, USER_B, V, _as, _master, api, desktop, engine, fake_storage, post_ops, push,
)

ALWAYS = {"title", "project_title", "playback", "updated_at"}
OPTIONAL = {"audio_url", "peaks_url", "duration_seconds", "master_report"}


@pytest.fixture(autouse=True)
def share_key(monkeypatch, fake_storage):
    from app.routes import arranger_share
    arranger_share.share_limiter.reset()
    monkeypatch.setattr(arranger_share, "get_storage", lambda: fake_storage)
    monkeypatch.setattr(settings, "arranger_share_key", Fernet.generate_key().decode())
    yield
    arranger_share.share_limiter.reset()


def _public(api, path, **kw):
    """A request with NO credentials at all."""
    saved = app.dependency_overrides.pop(get_current_user_claims, None)
    try:
        return api.get(path, **kw)
    finally:
        if saved is not None:
            app.dependency_overrides[get_current_user_claims] = saved


def _arr(db, draft_id):
    return str(db.get(Draft, uuid.UUID(draft_id)).arrangement_id)


def _url(db, root):
    return f"/v1/arranger/arrangements/{_arr(db, root['draft_id'])}/share"


def _mint(api, db, root, **params):
    resp = api.post(_url(db, root), params=params)
    assert resp.status_code == 201, resp.text
    return resp.json()["share"]


def _upload_master(api, fake_storage, draft_id):
    key = api.post(f"/v1/arranger/drafts/{draft_id}/master",
                   json={"size_bytes": 4_000_000, "format": "wav"}).json()["key"]
    fake_storage.objects[key] = 4_000_000
    assert api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
                    json=_master(api, draft_id)).status_code == 200
    return key


# ---------------------------------------------------------------------------
# The owner's link
# ---------------------------------------------------------------------------

def test_one_link_minted_idempotently_and_readable_again(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    assert api.get(_url(db, root)).json() == {"share": None}
    first = _mint(api, db, root)
    token = first["token"]
    assert len(token) >= 32 and set(token) <= set(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
    assert set(first) == {"token", "created_at"}
    assert _mint(api, db, root) == first                   # idempotent
    assert api.get(_url(db, root)).json() == {"share": first}  # the owner can copy it again


def test_the_token_is_hashed_for_lookup_and_encrypted_at_rest(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    [row] = db.query(ArrangementShare).all()
    assert row.token_hash == hashlib.sha256(token.encode()).hexdigest()
    columns = {c.name: getattr(row, c.name) for c in row.__table__.columns}
    assert token not in repr(columns)
    assert Fernet(settings.arranger_share_key.encode()).decrypt(row.token_ciphertext.encode()).decode() == token


def test_a_rotated_key_still_reads_old_links(api, fake_storage, db, monkeypatch):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    monkeypatch.setattr(settings, "arranger_share_key",
                        f"{Fernet.generate_key().decode()},{settings.arranger_share_key}")
    assert api.get(_url(db, root)).json()["share"]["token"] == token


def test_rotate_issues_a_new_token_and_kills_the_old(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    old = _mint(api, db, root)["token"]
    new = _mint(api, db, root, rotate="true")["token"]
    assert new != old
    assert _public(api, f"/v1/arranger/share/{old}").status_code == 404
    assert _public(api, f"/v1/arranger/share/{new}").status_code == 200
    assert api.get(_url(db, root)).json()["share"]["token"] == new


def test_revoke_kills_the_link_at_once(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    assert api.delete(_url(db, root)).status_code == 204
    resp = _public(api, f"/v1/arranger/share/{token}")
    assert resp.status_code == 404 and resp.json()["detail"] == {"error": "share_not_found"}
    assert api.get(_url(db, root)).json() == {"share": None}
    assert api.delete(_url(db, root)).status_code == 204  # idempotent


def test_only_the_owner_reaches_a_link(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    _as(USER_B)
    assert api.get(_url(db, root)).status_code == 404
    assert api.post(_url(db, root)).status_code == 404
    assert api.post(_url(db, root), params={"rotate": "true"}).status_code == 404
    assert api.delete(_url(db, root)).status_code == 404
    _as(USER_A)
    assert _public(api, f"/v1/arranger/share/{token}").status_code == 200  # untouched


def test_owner_routes_need_credentials(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    saved = app.dependency_overrides.pop(get_current_user_claims)
    try:
        for method in ("get", "post", "delete"):
            assert getattr(api, method)(_url(db, root)).status_code in (401, 403)
    finally:
        app.dependency_overrides[get_current_user_claims] = saved


def test_cloud_arrangements_cannot_be_shared(api, fake_storage, db):
    push(api, fake_storage, db)
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    resp = api.post(f"/v1/arranger/arrangements/{cloud.arrangement_id}/share")
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "not_desktop_arrangement"


def test_without_a_share_key_links_cannot_be_minted(api, fake_storage, db, monkeypatch):
    _plan, root = desktop(api, fake_storage, db)
    monkeypatch.setattr(settings, "arranger_share_key", None)
    resp = api.post(_url(db, root))
    assert resp.status_code == 503 and resp.json()["detail"]["error"] == "share_links_unconfigured"


# ---------------------------------------------------------------------------
# The public route
# ---------------------------------------------------------------------------

def test_the_public_route_plays_the_heads_desktop_master(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    key = _upload_master(api, fake_storage, root["draft_id"])
    token = _mint(api, db, root)["token"]
    resp = _public(api, f"/v1/arranger/share/{token}")
    assert resp.status_code == 200 and resp.headers["cache-control"] == "no-store"
    body = resp.json()
    assert set(body) == ALWAYS | {"audio_url", "duration_seconds", "master_report"}
    assert body["title"] == "Album mix" and body["project_title"] == "T"
    assert body["playback"] == "desktop_master"
    assert body["audio_url"].startswith(f"https://fake-tigris.test/{key}")
    assert body["duration_seconds"] == 42.0
    assert body["master_report"] == {"lufs_i": -14.1, "true_peak": -1.02}
    head = db.get(Draft, uuid.UUID(root["draft_id"]))
    assert body["updated_at"] == head.created_at.isoformat()


def test_the_public_route_follows_the_head(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    silent = _public(api, f"/v1/arranger/share/{token}").json()
    assert silent["playback"] is None and set(silent) == ALWAYS  # nothing rendered yet
    child = post_ops(api, root["draft_id"], [
        {"op": "rename_arrangement", "arrangementId": "arr-1", "name": "Radio edit"}]).json()
    draft = db.get(Draft, uuid.UUID(child["draft_id"]))
    draft.audio_key, draft.peaks_key = "u/x/drafts/y/draft.m4a", "u/x/drafts/y/peaks.json"
    draft.duration_seconds = 61.5
    db.commit()
    body = _public(api, f"/v1/arranger/share/{token}").json()
    assert body["title"] == "Radio edit" and body["playback"] == "server_preview"
    assert body["audio_url"].startswith("https://fake-tigris.test/u/x/drafts/y/draft.m4a")
    assert body["peaks_url"].startswith("https://fake-tigris.test/u/x/drafts/y/peaks.json")
    assert set(body) == ALWAYS | {"audio_url", "peaks_url", "duration_seconds"}


def test_the_public_response_leaks_nothing_else(api, fake_storage, db):
    plan, root = desktop(api, fake_storage, db)
    _upload_master(api, fake_storage, root["draft_id"])
    token = _mint(api, db, root)["token"]
    body = _public(api, f"/v1/arranger/share/{token}").json()
    assert set(body) <= ALWAYS | OPTIONAL
    # A presigned URL necessarily carries its object key (opaque storage
    # UUIDs that grant nothing without the owner's credentials); it must be
    # the HEAD's mix and nothing else. Every other field is scanned for ids.
    draft = db.get(Draft, uuid.UUID(root["draft_id"]))
    assert body["audio_url"].startswith(f"https://fake-tigris.test/{draft.master_key}?")
    text = str({k: v for k, v in body.items() if k not in ("audio_url", "peaks_url")})
    for secret in (plan["project_id"], plan["bundle_id"], root["draft_id"], str(draft.arrangement_id),
                   "arr-1", USER_A["email"], "doc-123", "stem_refs", "contract", "sha256",
                   draft.doc_hash, "lra", "size_bytes"):
        assert secret not in text, secret


@pytest.mark.parametrize("token", ["short", "x" * 43, "not-a-token-" * 4, "%00" * 20])
def test_unknown_or_malformed_tokens_are_404(api, fake_storage, db, token):
    desktop(api, fake_storage, db)
    resp = _public(api, f"/v1/arranger/share/{token}")
    assert resp.status_code == 404 and resp.json()["detail"] == {"error": "share_not_found"}


def test_the_public_route_is_rate_limited_per_client_ip(api, fake_storage, db, monkeypatch):
    monkeypatch.setattr(settings, "arranger_share_rate_limit", "3/minute")
    _plan, root = desktop(api, fake_storage, db)
    path = f"/v1/arranger/share/{_mint(api, db, root)['token']}"
    alice = {"Fly-Client-IP": "203.0.113.7"}
    assert [_public(api, path, headers=alice).status_code for _ in range(4)] == [200, 200, 200, 429]
    assert _public(api, path, headers={"Fly-Client-IP": "198.51.100.9"}).status_code == 200
    # Guessing unknown tokens spends the same budget.
    assert _public(api, "/v1/arranger/share/" + "y" * 43, headers=alice).status_code == 429


# ---------------------------------------------------------------------------
# Surface area: the ONLY unauthenticated arranger route is the share route
# ---------------------------------------------------------------------------

UNAUTHENTICATED = {
    ("GET", "/health"),
    ("GET", "/auth/electron"),
    ("GET", "/auth/callback"),
    ("GET", "/v1/admin/stats"),          # its own admin-password guard
    ("POST", "/v1/webhooks/clerk"),      # its own signature check
    ("GET", "/arranger"),                # the static SPA shell
    ("GET", "/arranger/{spa_path:path}"),
    ("GET", "/v1/arranger/share/{token}"),  # S-075: the one public arranger route
}


def _dependency_calls(dependant):
    for sub in dependant.dependencies:
        yield sub.call
        yield from _dependency_calls(sub)


def test_the_unauthenticated_surface_is_exactly_the_allowlist():
    public = {
        (method, route.path)
        for route in app.routes if isinstance(route, APIRoute)
        if get_current_user_claims not in set(_dependency_calls(route.dependant))
        for method in route.methods
    }
    assert public == UNAUTHENTICATED


def test_the_contract_version_now_needs_credentials(api):
    saved = app.dependency_overrides.pop(get_current_user_claims)
    try:
        assert api.get("/v1/arranger/contract").status_code in (401, 403)
    finally:
        app.dependency_overrides[get_current_user_claims] = saved
    assert api.get("/v1/arranger/contract").json()["contract_version"] == V


# ---------------------------------------------------------------------------
# The catalog for the web companion
# ---------------------------------------------------------------------------

def test_desktop_views_carry_the_bundles_catalog(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    view = api.get(f"/v1/arranger/drafts/{root['draft_id']}").json()
    catalog = view["catalog"]
    assert [s["id"] for s in catalog["scenes"]] == ["sc_a", "sc_b"]
    assert catalog["scenes"][0] == {"id": "sc_a", "name": "SC_A", "loopBars": 8, "meter": "4/4"}
    assert {t["id"] for t in catalog["tracks"]} == {"t_kick_a", "t_bass_a", "t_pads_a",
                                                     "t_kick_b", "t_lead_b"}
    doc = api.get(f"/v1/arranger/drafts/{root['draft_id']}/doc").json()
    assert doc["source"] == "stored" and doc["catalog"] == catalog


def test_cloud_draft_view_still_has_no_catalog(api, fake_storage, db):
    push(api, fake_storage, db)
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    assert "catalog" not in api.get(f"/v1/arranger/drafts/{cloud.id}").json()


def test_a_mint_that_loses_the_race_returns_the_winners_link(api, fake_storage, db, monkeypatch):
    """Two first mints at once: the loser's INSERT trips the one-live-link
    index; it must answer with the winner's token, never a 500."""
    from app.routes import arranger_share
    from tests.conftest import TestingSessionLocal

    _plan, root = desktop(api, fake_storage, db)
    arrangement_id = uuid.UUID(_arr(db, root["draft_id"]))
    from app.models.user import User
    user_id = db.query(User).filter(User.clerk_user_id == USER_A["sub"]).one().id
    rival_token = "r" * 43
    real_active = arranger_share._active
    calls = {"n": 0}

    def racing_active(session, arr_id):
        calls["n"] += 1
        if calls["n"] == 1:  # the pre-check sees nothing… then the rival lands
            other = TestingSessionLocal()
            try:
                other.add(ArrangementShare(
                    arrangement_id=arrangement_id, user_id=user_id,
                    token_hash=hashlib.sha256(rival_token.encode()).hexdigest(),
                    token_ciphertext=Fernet(settings.arranger_share_key.encode())
                    .encrypt(rival_token.encode()).decode()))
                other.commit()
            finally:
                other.close()
            return None
        return real_active(session, arr_id)

    monkeypatch.setattr(arranger_share, "_active", racing_active)
    resp = api.post(_url(db, root))
    assert resp.status_code == 201, resp.text
    assert resp.json()["share"]["token"] == rival_token
    assert db.query(ArrangementShare).filter(ArrangementShare.revoked_at.is_(None)).count() == 1


def test_an_unknown_token_is_404_even_while_storage_is_down(api, fake_storage, db, monkeypatch):
    from fastapi import HTTPException

    from app.routes import arranger_share

    def down():
        raise HTTPException(status_code=503, detail={"error": "storage_unavailable"})

    desktop(api, fake_storage, db)
    monkeypatch.setattr(arranger_share, "get_storage", down)
    import secrets
    assert _public(api, f"/v1/arranger/share/{secrets.token_urlsafe(32)}").status_code == 404
