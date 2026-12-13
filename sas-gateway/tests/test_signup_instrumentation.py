"""
Tests for the Phase B4 instrumentation of /auth/callback and /v1/me.

These verify that every relevant branch writes one (and only one) row to
signup_events. The GA4 client is patched out so we don't depend on the
network.
"""
from unittest.mock import AsyncMock, patch

import pytest

from app.models.signup_event import SignupEvent
from app.models.user import User
from app.services.signup_event_service import EventType


@pytest.fixture(autouse=True)
def mock_ga4():
    """Stub out the GA4 client across this whole module.

    We patch the source module attribute (not the import sites) so it doesn't
    matter how each route imports the client. Both `app.routes.auth_callback`
    and `app.routes.me` look up `send_event` on the same module object.
    """
    with patch("app.services.ga4_client.send_event", new_callable=AsyncMock) as send_mock:
        yield send_mock, send_mock


class TestAuthCallbackInstrumentation:
    def test_success_branch_records_callback_received(self, client, db, mock_ga4):
        response = client.get(
            "/auth/callback?code=auth-code-123&state=opaque&funnel_id=funnel-aaa",
            follow_redirects=False,
        )
        assert response.status_code == 307  # RedirectResponse default

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.AUTH_CALLBACK_RECEIVED
        assert rows[0].funnel_id == "funnel-aaa"
        assert rows[0].error_code is None

        _auth_mock, _ = mock_ga4
        _auth_mock.assert_called_once()
        ga_args = _auth_mock.call_args
        assert ga_args.args[0] == "funnel-aaa"  # client_id == funnel_id
        assert ga_args.args[1] == EventType.AUTH_CALLBACK_RECEIVED

    def test_forwards_funnel_id_in_redirect(self, client, db, mock_ga4):
        response = client.get(
            "/auth/callback?code=auth-code&funnel_id=funnel-bbb",
            follow_redirects=False,
        )
        assert "funnel_id=funnel-bbb" in response.headers["location"]

    def test_funnel_id_recovered_from_cookie(self, client, db, mock_ga4):
        """funnel_id survives the Clerk redirect via cookie set by /auth/electron."""
        # Step 1: Hit /auth/electron with funnel_id — this sets the cookie
        electron_resp = client.get(
            "/auth/electron?funnel_id=funnel-cookie-test",
            follow_redirects=False,
        )
        assert electron_resp.status_code == 200
        assert "sas_funnel_id" in electron_resp.cookies

        # Step 2: Hit /auth/callback WITHOUT funnel_id in query params
        # (simulates Clerk redirect which strips unknown params).
        # The cookie from step 1 is automatically forwarded by TestClient.
        response = client.get(
            "/auth/callback?code=auth-code&state=opaque",
            follow_redirects=False,
        )
        assert response.status_code == 307
        assert "funnel_id=funnel-cookie-test" in response.headers["location"]

        # /auth/electron now records its own auth_page_served row (see
        # TestAuthPageInstrumentation), so filter to the callback event.
        rows = db.query(SignupEvent).filter(
            SignupEvent.event_type == EventType.AUTH_CALLBACK_RECEIVED
        ).all()
        assert len(rows) == 1
        assert rows[0].funnel_id == "funnel-cookie-test"

    def test_no_funnel_id_still_records_event(self, client, db, mock_ga4):
        response = client.get("/auth/callback?code=auth-code", follow_redirects=False)
        assert response.status_code == 307

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].funnel_id is None

    def test_error_branch_records_callback_error(self, client, db, mock_ga4):
        response = client.get(
            "/auth/callback?error=access_denied&funnel_id=funnel-ccc",
            follow_redirects=False,
        )
        assert "error=access_denied" in response.headers["location"]

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.AUTH_CALLBACK_ERROR
        assert rows[0].error_code == "access_denied"
        assert rows[0].funnel_id == "funnel-ccc"

    def test_no_code_branch_records_no_code_error(self, client, db, mock_ga4):
        response = client.get("/auth/callback", follow_redirects=False)
        assert "error=no_code" in response.headers["location"]

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.AUTH_CALLBACK_ERROR
        assert rows[0].error_code == "no_code"


class TestMeEndpointInstrumentation:
    @patch("app.auth.verify_clerk_token")
    def test_first_call_records_user_created(self, mock_verify, client, db, mock_ga4):
        mock_verify.return_value = {
            "sub": "clerk_brand_new_user",
            "email": "newbie@example.com",
        }

        response = client.get(
            "/v1/me",
            headers={"Authorization": "Bearer mock", "X-Funnel-Id": "funnel-xyz"},
        )
        assert response.status_code == 200

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.USER_CREATED
        assert rows[0].funnel_id == "funnel-xyz"
        assert rows[0].user_id is not None
        assert rows[0].event_metadata is not None
        assert rows[0].event_metadata.get("plan") == "free"
        assert "clerk_id_hash" in rows[0].event_metadata

        _, me_mock = mock_ga4
        # First call to GA4 is "signup_completed" (the friendly alias).
        me_mock.assert_called_once()
        assert me_mock.call_args.args[1] == "signup_completed"

    @patch("app.auth.verify_clerk_token")
    def test_second_call_records_user_returning(self, mock_verify, client, db, test_user, mock_ga4):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }

        response = client.get(
            "/v1/me",
            headers={"Authorization": "Bearer mock", "X-Funnel-Id": "funnel-known"},
        )
        assert response.status_code == 200

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.USER_RETURNING
        assert rows[0].user_id == test_user.id
        assert rows[0].funnel_id == "funnel-known"

        _, me_mock = mock_ga4
        me_mock.assert_called_once()
        assert me_mock.call_args.args[1] == EventType.USER_RETURNING

    @patch("app.auth.verify_clerk_token")
    def test_no_funnel_id_header_uses_clerk_hash_for_ga(self, mock_verify, client, db, mock_ga4):
        mock_verify.return_value = {
            "sub": "clerk_anon_user",
            "email": "anon@example.com",
        }

        response = client.get("/v1/me", headers={"Authorization": "Bearer mock"})
        assert response.status_code == 200

        _, me_mock = mock_ga4
        me_mock.assert_called_once()
        client_id_arg = me_mock.call_args.args[0]
        # Falls back to a 32-char hex hash of the Clerk ID.
        assert len(client_id_arg) == 32
        assert all(c in "0123456789abcdef" for c in client_id_arg)

    @patch("app.auth.verify_clerk_token")
    def test_only_one_event_per_call(self, mock_verify, client, db, test_user, mock_ga4):
        """Regression: a /v1/me call must record EXACTLY one signup event."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }

        client.get("/v1/me", headers={"Authorization": "Bearer mock"})
        client.get("/v1/me", headers={"Authorization": "Bearer mock"})
        client.get("/v1/me", headers={"Authorization": "Bearer mock"})

        assert db.query(SignupEvent).count() == 3


class TestAuthPageInstrumentation:
    """/auth/electron records the page-served funnel stage and sanitizes the
    redirect_url cookie (open-redirect guard)."""

    @pytest.fixture(autouse=True)
    def _reset_rate_limit(self):
        # /auth/electron allows 10 req/min per IP and the whole pytest run
        # shares one in-memory budget — reset per test so ordering can't 429.
        from app.routes.auth_page import limiter

        limiter.reset()
        yield

    def test_records_page_served_with_funnel_id(self, client, db, mock_ga4):
        response = client.get(
            "/auth/electron?funnel_id=funnel-page-1", follow_redirects=False
        )
        assert response.status_code == 200

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.AUTH_PAGE_SERVED
        assert rows[0].funnel_id == "funnel-page-1"
        assert rows[0].error_code is None

        send_mock, _ = mock_ga4
        send_mock.assert_called_once()
        assert send_mock.call_args.args[0] == "funnel-page-1"
        assert send_mock.call_args.args[1] == EventType.AUTH_PAGE_SERVED

    def test_records_page_served_without_funnel_id(self, client, db, mock_ga4):
        response = client.get("/auth/electron", follow_redirects=False)
        assert response.status_code == 200

        rows = db.query(SignupEvent).all()
        assert len(rows) == 1
        assert rows[0].event_type == EventType.AUTH_PAGE_SERVED
        assert rows[0].funnel_id is None

        send_mock, _ = mock_ga4
        send_mock.assert_called_once()
        # Anonymous events get a fresh random client_id, never a shared
        # sentinel (the old id(None) bug collapsed them all into one GA4 user).
        assert send_mock.call_args.args[0].startswith("anon-")

    def test_anonymous_ga4_client_ids_are_distinct(self, client, db, mock_ga4):
        client.get("/auth/electron", follow_redirects=False)
        client.get("/auth/electron", follow_redirects=False)

        send_mock, _ = mock_ga4
        ids = [call.args[0] for call in send_mock.call_args_list]
        assert len(ids) == 2
        assert ids[0] != ids[1]

    def test_rejects_non_loopback_redirect_url(self, client, db, mock_ga4):
        response = client.get(
            "/auth/electron?redirect_url=https://evil.example/steal",
            follow_redirects=False,
        )
        assert response.status_code == 200
        set_cookie = ",".join(response.headers.get_list("set-cookie"))
        assert "evil.example" not in set_cookie
        assert "127.0.0.1:43110/callback" in set_cookie

    def test_accepts_loopback_redirect_with_custom_port(self, client, db, mock_ga4):
        response = client.get(
            "/auth/electron?redirect_url=http://localhost:51234/callback",
            follow_redirects=False,
        )
        set_cookie = ",".join(response.headers.get_list("set-cookie"))
        assert "localhost:51234/callback" in set_cookie


class TestCallbackRedirectSanitization:
    """A forged sas_redirect_url cookie must not turn /auth/callback into an
    open redirect carrying the OAuth code."""

    def test_forged_redirect_cookie_collapses_to_default(self, client, db, mock_ga4):
        client.cookies.set("sas_redirect_url", "https://evil.example/steal")
        response = client.get("/auth/callback?code=auth-code", follow_redirects=False)

        location = response.headers["location"]
        assert location.startswith("http://127.0.0.1:43110/callback")
        assert "evil.example" not in location

    def test_legitimate_loopback_cookie_is_honored(self, client, db, mock_ga4):
        client.cookies.set("sas_redirect_url", "http://localhost:51234/callback")
        response = client.get("/auth/callback?code=auth-code", follow_redirects=False)

        assert response.headers["location"].startswith(
            "http://localhost:51234/callback?code=auth-code"
        )


class TestUserReturningDebounce:
    """The GA4 user_returning event is debounced (once per user per TTL); the
    DB signup_events row is still written on every call."""

    @patch("app.auth.verify_clerk_token")
    def test_repeated_me_calls_fire_ga4_once_but_record_every_db_row(
        self, mock_verify, client, db, test_user, mock_ga4
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        me_mock, _ = mock_ga4

        for _i in range(3):
            response = client.get(
                "/v1/me", headers={"Authorization": "Bearer mock"}
            )
            assert response.status_code == 200

        rows = (
            db.query(SignupEvent)
            .filter(SignupEvent.event_type == EventType.USER_RETURNING)
            .all()
        )
        assert len(rows) == 3  # audit trail intact

        returning_calls = [
            c for c in me_mock.call_args_list if c.args[1] == EventType.USER_RETURNING
        ]
        assert len(returning_calls) == 1  # GA4 sees one event per TTL window

    def test_should_fire_user_returning_ttl_window(self):
        from app.routes.me import (
            _RETURNING_EVENT_TTL_SECONDS,
            _returning_last_fired,
            _should_fire_user_returning,
        )

        _returning_last_fired.clear()

        assert _should_fire_user_returning("hash-a", now=1000.0) is True
        assert _should_fire_user_returning("hash-a", now=1001.0) is False
        # A different user is independent.
        assert _should_fire_user_returning("hash-b", now=1001.0) is True
        # After the TTL elapses the same user fires again.
        assert (
            _should_fire_user_returning(
                "hash-a", now=1000.0 + _RETURNING_EVENT_TTL_SECONDS + 1
            )
            is True
        )
