"""
Tests for app.services.signup_event_service.

Covers the canonical event types, the fail-quiet contract (commit failures
must not raise to the caller), and the request-context capture (IP, UA).
"""
from unittest.mock import MagicMock

import pytest
from sqlalchemy.exc import OperationalError

from app.models.signup_event import SignupEvent
from app.services import signup_event_service
from app.services.signup_event_service import EventType


def _make_mock_request(ip: str = "203.0.113.7", ua: str = "Mozilla/5.0 test") -> MagicMock:
    """Build a minimal Request stand-in compatible with record_event."""
    request = MagicMock()
    request.client = MagicMock()
    request.client.host = ip
    request.headers = {"user-agent": ua}
    return request


class TestRecordEvent:
    def test_records_user_created_event(self, db, test_user):
        event = signup_event_service.record_event(
            db,
            EventType.USER_CREATED,
            funnel_id="abc-123",
            user_id=test_user.id,
            request=_make_mock_request(),
            metadata={"plan": "free"},
        )

        assert event is not None
        assert event.event_type == EventType.USER_CREATED
        assert event.funnel_id == "abc-123"
        assert event.user_id == test_user.id
        assert event.client_ip == "203.0.113.7"
        assert event.user_agent == "Mozilla/5.0 test"
        assert event.event_metadata == {"plan": "free"}
        assert event.created_at is not None

    def test_records_callback_error_with_error_code(self, db):
        event = signup_event_service.record_event(
            db,
            EventType.AUTH_CALLBACK_ERROR,
            error_code="access_denied",
            request=_make_mock_request(),
        )

        assert event is not None
        assert event.event_type == EventType.AUTH_CALLBACK_ERROR
        assert event.error_code == "access_denied"
        assert event.user_id is None
        assert event.funnel_id is None

    def test_persists_to_database(self, db):
        signup_event_service.record_event(db, EventType.AUTH_CALLBACK_RECEIVED, funnel_id="f1")
        signup_event_service.record_event(db, EventType.AUTH_CALLBACK_RECEIVED, funnel_id="f2")
        signup_event_service.record_event(db, EventType.USER_CREATED, funnel_id="f1")

        rows = db.query(SignupEvent).all()
        assert len(rows) == 3

        callback_count = db.query(SignupEvent).filter(
            SignupEvent.event_type == EventType.AUTH_CALLBACK_RECEIVED
        ).count()
        assert callback_count == 2

    def test_no_request_means_no_ip_or_ua(self, db):
        event = signup_event_service.record_event(db, EventType.USER_RETURNING)
        assert event is not None
        assert event.client_ip is None
        assert event.user_agent is None

    def test_returns_none_on_db_failure_does_not_raise(self, db, monkeypatch):
        """The fail-quiet contract: a write failure must NOT raise to the caller."""
        def boom(*args, **kwargs):
            raise OperationalError("simulated", {}, Exception("disk full"))

        monkeypatch.setattr(db, "commit", boom)

        result = signup_event_service.record_event(db, EventType.USER_CREATED)
        assert result is None  # Failure surfaced as None, not an exception.

    def test_truncates_long_user_agent(self, db):
        long_ua = "A" * 1000
        event = signup_event_service.record_event(
            db,
            EventType.USER_RETURNING,
            request=_make_mock_request(ua=long_ua),
        )
        assert event is not None
        assert len(event.user_agent) == 512


class TestHashClerkId:
    def test_stable(self):
        a = signup_event_service.hash_clerk_id("user_abc123")
        b = signup_event_service.hash_clerk_id("user_abc123")
        assert a == b

    def test_different_inputs_produce_different_hashes(self):
        assert signup_event_service.hash_clerk_id("user_abc") != signup_event_service.hash_clerk_id("user_xyz")

    def test_returns_short_hex_string(self):
        h = signup_event_service.hash_clerk_id("user_abc123")
        assert len(h) == 32
        assert all(c in "0123456789abcdef" for c in h)
