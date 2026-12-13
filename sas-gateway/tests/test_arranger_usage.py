"""GET /v1/arranger/usage (sas-app's P4 cap guard): the numbers the quota
code ENFORCES, so the desktop can refuse a push before the gateway would.

- storage: bytes used / reserved and the tier's limit; a super-admin's
  storage limit is null (quota.reserve_storage_bytes bypasses them);
- max_bundle_bytes: the per-push cap (413 arranger_bundle_too_large) — it is
  enforced for EVERYONE, super-admins included, so it is never null;
- a GET never writes: no storage row is created for a user who has none.
"""
from app.models.arranger import UserArrangerStorage
from app.models.subscription_tier import SubscriptionTier
from app.models.user import User
from app.services import token_usage_service
from tests.test_arranger_sync_api import USER_A, api, engine, fake_storage, push  # noqa: F401

URL = "/v1/arranger/usage"


def _tier(db, name):
    return db.query(SubscriptionTier).filter(SubscriptionTier.name == name).one()


def test_a_new_user_sees_their_tier_and_nothing_used(api, db):
    body = api.get(URL).json()
    tier = _tier(db, "free")
    assert body == {"storage_used_bytes": 0, "storage_reserved_bytes": 0,
                    "storage_limit_bytes": tier.arranger_storage_bytes_limit,
                    "max_bundle_bytes": tier.arranger_max_bundle_bytes, "tier": "free"}
    assert db.query(UserArrangerStorage).count() == 0  # a GET never writes


def test_usage_follows_the_ledger(api, fake_storage, db):
    push(api, fake_storage, db)
    user = db.query(User).filter(User.clerk_user_id == USER_A["sub"]).one()
    row = db.query(UserArrangerStorage).filter(UserArrangerStorage.user_id == user.id).one()
    body = api.get(URL).json()
    assert body["storage_used_bytes"] == row.bytes_used > 0
    assert body["storage_reserved_bytes"] == row.bytes_reserved


def test_a_paid_user_sees_the_paid_limits(api, db):
    api.get(URL)  # creates the user row
    user = db.query(User).filter(User.clerk_user_id == USER_A["sub"]).one()
    user.plan = "paid"
    db.commit()
    body = api.get(URL).json()
    paid = _tier(db, "paid")
    assert body["tier"] == "paid" and body["storage_limit_bytes"] == paid.arranger_storage_bytes_limit
    assert body["max_bundle_bytes"] == paid.arranger_max_bundle_bytes


def test_a_super_admin_has_no_storage_limit_but_the_push_cap_still_holds(api, db, monkeypatch):
    monkeypatch.setattr(token_usage_service, "SUPER_ADMIN_EMAILS", [USER_A["email"]])
    body = api.get(URL).json()
    assert body["storage_limit_bytes"] is None
    assert body["max_bundle_bytes"] == _tier(db, "free").arranger_max_bundle_bytes


def test_usage_needs_credentials(api):
    from app.auth import get_current_user_claims
    from app.main import app
    saved = app.dependency_overrides.pop(get_current_user_claims, None)
    try:
        assert api.get(URL).status_code in (401, 403)
    finally:
        if saved is not None:
            app.dependency_overrides[get_current_user_claims] = saved
