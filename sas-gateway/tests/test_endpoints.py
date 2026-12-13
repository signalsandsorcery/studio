"""
Tests for API endpoints.
Note: These tests require mocking Clerk JWT verification and Gemini API calls.
"""
import pytest
from unittest.mock import patch, MagicMock, AsyncMock
from datetime import date
import asyncio

from fastapi import HTTPException
from app.services.token_usage_service import get_current_period_start, get_current_day
from app.models.user_token_usage import UserTokenUsage
from app.models.user_audio_usage import UserAudioUsage


def _awaitable(value):
    """py3.13-safe stand-in for the removed asyncio.coroutine idiom."""
    async def _coro():
        return value
    return _coro()


class TestAuthErrorCodes:
    """Tests that auth failures return 401 (not 500)."""

    @patch("app.auth.get_jwks", new_callable=AsyncMock)
    def test_malformed_token_returns_401(self, mock_get_jwks, client, db):
        """Malformed JWT should return 401, not 500.

        This exercises the HTTPException re-raise fix in verify_clerk_token().
        When get_signing_key() raises HTTPException(401) for a bad token header,
        the generic except handler used to catch it and return 500.

        get_jwks() is mocked because it would otherwise make a real network call
        to the configured JWKS URL before the malformed token is even parsed.
        """
        mock_get_jwks.return_value = {"keys": []}
        response = client.get(
            "/v1/me/usage",
            headers={"Authorization": "Bearer not-a-jwt"}
        )
        assert response.status_code == 401, (
            f"Expected 401 for malformed token, got {response.status_code}: {response.text}"
        )

    def test_missing_auth_header_returns_non_500(self, client, db):
        """Missing auth header should return 401, 403, or 422 — never 500."""
        response = client.get("/v1/me/usage")
        assert response.status_code in [401, 403, 422], (
            f"Expected non-500 for missing auth, got {response.status_code}: {response.text}"
        )


class TestUsageEndpoint:
    """Tests for GET /v1/me/usage endpoint."""

    @patch("app.auth.verify_clerk_token")
    def test_get_usage_new_user(self, mock_verify, client, db):
        """Test getting usage for a new user."""
        # Mock Clerk JWT verification
        mock_verify.return_value = {
            "sub": "new_user_789",
            "email": "newuser@example.com"
        }

        response = client.get(
            "/v1/me/usage",
            headers={"Authorization": "Bearer mock_token"}
        )

        assert response.status_code == 200
        data = response.json()
        assert data["tier"] == "free"
        assert data["tokens"]["daily_used"] == 0
        assert data["tokens"]["daily_limit"] == 5000
        assert data["tokens"]["daily_remaining"] == 5000
        assert data["tokens"]["monthly_used"] == 0
        assert data["tokens"]["monthly_limit"] == 150000

    @patch("app.auth.verify_clerk_token")
    def test_get_usage_existing_user_with_usage(self, mock_verify, client, db, test_user):
        """Test getting usage for user with existing usage."""
        # Mock Clerk JWT verification
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Create usage data
        period_start = get_current_period_start()
        today = get_current_day()

        daily_usage = UserTokenUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            tokens_used=1500,
            requests_count=10
        )
        monthly_usage = UserTokenUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            tokens_used=3000,
            requests_count=20
        )
        db.add(daily_usage)
        db.add(monthly_usage)
        db.commit()

        response = client.get(
            "/v1/me/usage",
            headers={"Authorization": "Bearer mock_token"}
        )

        assert response.status_code == 200
        data = response.json()
        assert data["tier"] == "free"
        assert data["tokens"]["daily_used"] == 1500
        assert data["tokens"]["daily_limit"] == 5000
        assert data["tokens"]["daily_remaining"] == 3500
        assert data["tokens"]["monthly_used"] == 3000
        assert data["tokens"]["monthly_limit"] == 150000
        assert data["tokens"]["monthly_remaining"] == 147000
        assert data["tokens"]["daily_requests"] == 10
        assert data["tokens"]["monthly_requests"] == 20


class TestAdminEndpoint:
    """Tests for GET /v1/admin/stats endpoint."""

    def test_admin_stats_unauthorized(self, client):
        """Test admin endpoint without password."""
        response = client.get("/v1/admin/stats")
        assert response.status_code == 422  # Missing header

    def test_admin_stats_invalid_password(self, client):
        """Test admin endpoint with invalid password."""
        response = client.get(
            "/v1/admin/stats",
            headers={"X-Admin-Password": "wrong_password"}
        )
        assert response.status_code == 401

    @patch("app.config.settings.admin_password", "test_admin_pass")
    def test_admin_stats_success(self, client, db, test_user, paid_test_user):
        """Test admin stats endpoint with valid password."""
        # Create some usage data
        period_start = get_current_period_start()
        today = get_current_day()

        # Free user usage
        free_daily = UserTokenUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            tokens_used=1000,
            requests_count=5
        )
        free_monthly = UserTokenUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            tokens_used=2000,
            requests_count=10
        )

        # Paid user usage
        paid_daily = UserTokenUsage(
            user_id=paid_test_user.id,
            period_start=period_start,
            day=today,
            tokens_used=5000,
            requests_count=15
        )
        paid_monthly = UserTokenUsage(
            user_id=paid_test_user.id,
            period_start=period_start,
            day=None,
            tokens_used=10000,
            requests_count=30
        )

        db.add_all([free_daily, free_monthly, paid_daily, paid_monthly])
        db.commit()

        response = client.get(
            "/v1/admin/stats",
            headers={"X-Admin-Password": "test_admin_pass"}
        )

        assert response.status_code == 200
        data = response.json()

        # User counts
        assert data["total_users"] == 2
        assert data["free_users"] == 1
        assert data["paid_users"] == 1

        # Monthly stats
        assert data["total_tokens_used_this_month"] == 12000  # 2000 + 10000
        assert data["total_requests_this_month"] == 40  # 10 + 30

        # Daily stats
        assert data["total_tokens_used_today"] == 6000  # 1000 + 5000
        assert data["total_requests_today"] == 20  # 5 + 15

        # Tier limits
        assert data["tier_limits"]["free"]["daily_limit"] == 5000
        assert data["tier_limits"]["free"]["monthly_limit"] == 150000
        assert data["tier_limits"]["paid"]["daily_limit"] == 20000
        assert data["tier_limits"]["paid"]["monthly_limit"] == 600000


class TestGeminiProxyEndpoint:
    """Tests for POST /v1/gemini/chat/completions endpoint."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_gemini_chat_completion_success(self, mock_get_client, mock_verify, client, db, test_user):
        """Test successful Gemini chat completion request."""
        # Mock Clerk JWT
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Gemini client and response
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client

        # Create mock response
        mock_response = MagicMock()
        mock_response.text = "Hello from Gemini!"
        mock_response.candidates = [
            MagicMock(
                content=MagicMock(
                    parts=[MagicMock(text="Hello from Gemini!", thought=None)]
                )
            )
        ]
        mock_response.usage_metadata = MagicMock(
            prompt_token_count=10,
            candidates_token_count=5
        )

        # Set up async mock
        mock_client.aio.models.generate_content = MagicMock(
            return_value=_awaitable(mock_response)
        )

        # Make request
        response = client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "model": "gemini-2.0-flash",
                "messages": [
                    {"role": "user", "content": "Hello"}
                ]
            }
        )

        assert response.status_code == 200
        data = response.json()

        # Check Gemini response
        assert "gemini" in data["id"]
        assert data["model"] == "gemini-2.0-flash"
        assert data["choices"][0]["message"]["content"] == "Hello from Gemini!"
        assert data["usage"]["total_tokens"] == 15

        # Check usage info
        assert data["usage_info"]["tier"] == "free"
        assert data["usage_info"]["daily_used"] == 15

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_unexpected_error_detail_is_generic(self, mock_get_client, mock_verify, client, db, test_user):
        """W5.2 log hygiene: an unexpected Gemini error must NOT leak its raw str(e)
        into the client response (auth/quota cases keep their specific messages)."""
        mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client
        secret = "INTERNAL_DETAIL /var/secret/path stack-ish leak"
        mock_client.aio.models.generate_content = MagicMock(side_effect=RuntimeError(secret))

        response = client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={"model": "gemini-2.0-flash", "messages": [{"role": "user", "content": "Hello"}]},
        )

        assert response.status_code == 500
        detail = str(response.json().get("detail", ""))
        assert secret not in detail, f"raw exception text leaked to client: {detail!r}"
        assert detail == "Failed to process Gemini request."

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_gemini_daily_limit_exceeded(self, mock_get_client, mock_verify, client, db, test_user):
        """Test Gemini chat completion when daily limit is exceeded."""
        # Mock Clerk JWT
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Gemini client (so we don't get 503 for missing API key)
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client

        # Create usage at limit
        period_start = get_current_period_start()
        today = get_current_day()

        daily_usage = UserTokenUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            tokens_used=5000,  # At daily limit
            requests_count=100
        )
        monthly_usage = UserTokenUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            tokens_used=5000,
            requests_count=100
        )
        db.add_all([daily_usage, monthly_usage])
        db.commit()

        # Make request
        response = client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "model": "gemini-2.0-flash",
                "messages": [
                    {"role": "user", "content": "Hello"}
                ]
            }
        )

        assert response.status_code == 429
        data = response.json()
        assert "daily_limit_exceeded" in str(data["detail"])

    def test_gemini_no_api_key(self, client, db):
        """Test Gemini endpoint returns 503 when API key not configured."""
        # Note: This test relies on GEMINI_API_KEY not being set in test env
        # The actual behavior depends on config state
        pass  # Skip for now - requires environment manipulation


class TestAudioGenerationRateLimiting:
    """Tests for audio generation rate limiting to prevent race conditions."""

    def test_reserve_audio_generation_success(self, db, test_user):
        """Test successful audio generation reservation."""
        from app.services.audio_usage_service import reserve_audio_generation

        success, result = reserve_audio_generation(db, test_user)

        assert success is True
        # result should be the tier on success
        assert result.name == "free"
        assert result.daily_audio_generation_limit == 5

    def test_reserve_audio_generation_increments_usage(self, db, test_user):
        """Test that reserve_audio_generation atomically increments usage."""
        from app.services.audio_usage_service import (
            reserve_audio_generation,
            get_user_audio_usage_info
        )

        # First reservation
        success1, _ = reserve_audio_generation(db, test_user)
        assert success1 is True

        usage1 = get_user_audio_usage_info(db, test_user)
        assert usage1["daily_used"] == 1
        assert usage1["monthly_used"] == 1

        # Second reservation
        success2, _ = reserve_audio_generation(db, test_user)
        assert success2 is True

        usage2 = get_user_audio_usage_info(db, test_user)
        assert usage2["daily_used"] == 2
        assert usage2["monthly_used"] == 2

    def test_reserve_audio_generation_daily_limit_exceeded(self, db, test_user):
        """Test that daily limit is enforced."""
        from app.services.audio_usage_service import reserve_audio_generation
        from app.models.user_audio_usage import UserAudioUsage
        from app.services.audio_usage_service import (
            get_current_period_start,
            get_current_day
        )

        # Pre-set usage to be at the limit
        period_start = get_current_period_start()
        today = get_current_day()

        daily_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            generations_used=5,  # At free tier daily limit
            requests_count=5
        )
        monthly_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            generations_used=5,
            requests_count=5
        )
        db.add_all([daily_usage, monthly_usage])
        db.commit()

        # Try to reserve - should fail
        success, error_detail = reserve_audio_generation(db, test_user)

        assert success is False
        assert error_detail["error"] == "daily_audio_limit_exceeded"

    def test_reserve_audio_generation_monthly_limit_exceeded(self, db, test_user):
        """Test that monthly limit is enforced."""
        from app.services.audio_usage_service import reserve_audio_generation
        from app.models.user_audio_usage import UserAudioUsage
        from app.services.audio_usage_service import (
            get_current_period_start,
            get_current_day
        )

        # Pre-set usage to be at the monthly limit (but under daily)
        period_start = get_current_period_start()
        today = get_current_day()

        daily_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            generations_used=0,  # Under daily limit
            requests_count=0
        )
        monthly_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            generations_used=50,  # At free tier monthly limit
            requests_count=50
        )
        db.add_all([daily_usage, monthly_usage])
        db.commit()

        # Try to reserve - should fail
        success, error_detail = reserve_audio_generation(db, test_user)

        assert success is False
        assert error_detail["error"] == "monthly_audio_limit_exceeded"

    def test_reserve_audio_generation_atomic_prevents_overcount(self, db, test_user):
        """
        Test that atomic reservation prevents overcounting.

        This simulates what happens when multiple reservations happen in sequence.
        The atomic UPDATE ensures each reservation gets a unique slot.
        """
        from app.services.audio_usage_service import (
            reserve_audio_generation,
            get_user_audio_usage_info
        )

        # Make 5 sequential reservations (the daily limit for free tier)
        successes = []
        for i in range(5):
            success, _ = reserve_audio_generation(db, test_user)
            successes.append(success)

        # All 5 should succeed
        assert all(successes)

        # The 6th should fail
        success, error = reserve_audio_generation(db, test_user)
        assert success is False
        assert error["error"] == "daily_audio_limit_exceeded"

        # Verify final usage count
        usage = get_user_audio_usage_info(db, test_user)
        assert usage["daily_used"] == 5
        assert usage["daily_remaining"] == 0

    def test_concurrent_reservations_respect_limit(self, db, test_user):
        """
        Test that concurrent reservations respect the daily limit.

        This test uses threading to simulate concurrent requests.
        With the atomic SQL UPDATE, exactly 5 reservations should succeed
        even if all 10 threads check at the same time.
        """
        import threading
        from app.services.audio_usage_service import reserve_audio_generation
        from sqlalchemy.orm import sessionmaker
        from tests.conftest import engine

        results = []
        errors = []
        lock = threading.Lock()

        def make_reservation(thread_id):
            """Each thread gets its own database session."""
            # Create a new session for this thread
            SessionLocal = sessionmaker(bind=engine)
            thread_db = SessionLocal()
            try:
                # Refresh user in this session
                from app.models.user import User
                user = thread_db.query(User).filter(
                    User.clerk_user_id == test_user.clerk_user_id
                ).first()

                success, result = reserve_audio_generation(thread_db, user)
                # Store only serializable data to avoid detached instance issues
                if success:
                    with lock:
                        results.append((thread_id, True, "success"))
                else:
                    with lock:
                        results.append((thread_id, False, result.get("error", "unknown")))
            except Exception as e:
                with lock:
                    errors.append((thread_id, str(e)))
            finally:
                thread_db.close()

        # Create 10 threads to simulate concurrent requests
        threads = []
        for i in range(10):
            t = threading.Thread(target=make_reservation, args=(i,))
            threads.append(t)

        # Start all threads nearly simultaneously
        for t in threads:
            t.start()

        # Wait for all threads to complete
        for t in threads:
            t.join(timeout=10)

        # Count successes and failures
        successful = [r for r in results if r[1] is True]
        failed = [r for r in results if r[1] is False]

        # With free tier limit of 5, exactly 5 should succeed
        assert len(successful) == 5, (
            f"Expected 5 successes, got {len(successful)}. "
            f"Results: {results}, Errors: {errors}"
        )
        assert len(failed) == 5, (
            f"Expected 5 failures, got {len(failed)}. "
            f"Results: {results}, Errors: {errors}"
        )

        # Verify all failures are due to limit exceeded
        for _, success, error_type in failed:
            assert error_type in [
                "daily_audio_limit_exceeded",
                "monthly_audio_limit_exceeded"
            ]


class TestLyriaProxyEndpoint:
    """Tests for POST /v1/lyria/generate endpoint."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.call_lyria_api")
    def test_lyria_generate_success(self, mock_lyria_api, mock_verify, client, db, test_user):
        """Test successful audio generation request."""
        # Mock Clerk JWT
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Lyria API response (async function)
        mock_lyria_api.return_value = "base64_encoded_audio_content_here"

        # Make request
        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "A happy upbeat melody",
                "chords": ["Cmaj7", "Dm7", "G7"],
                "bar_count": 8,
                "time_sig": "4/4"
            }
        )

        assert response.status_code == 200
        data = response.json()

        # Check response structure
        assert data["audio_content"] == "base64_encoded_audio_content_here"
        assert data["mime_type"] == "audio/wav"
        assert data["duration_seconds"] == 30
        assert data["sample_rate"] == 48000
        assert "prompt_used" in data

        # Check prompt was built correctly
        assert "120 BPM" in data["prompt_used"]
        assert "C major" in data["prompt_used"]
        assert "Cmaj7" in data["prompt_used"]
        assert "8 bars" in data["prompt_used"]

        # Check usage info
        assert data["audio_usage_info"]["tier"] == "free"
        assert data["audio_usage_info"]["daily_used"] == 1
        assert data["audio_usage_info"]["daily_limit"] == 5
        assert data["audio_usage_info"]["daily_remaining"] == 4

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.call_lyria_api")
    def test_lyria_generate_minimal_request(self, mock_lyria_api, mock_verify, client, db, test_user):
        """Test audio generation with minimal required parameters."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }
        mock_lyria_api.return_value = "audio_data"

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 90,
                "key": "A minor",
                "description": "Dark ambient texture"
            }
        )

        assert response.status_code == 200
        data = response.json()
        assert "90 BPM" in data["prompt_used"]
        assert "A minor" in data["prompt_used"]
        assert "Dark ambient texture" in data["prompt_used"]

    def test_lyria_generate_no_auth(self, client, db):
        """Test that authentication is required."""
        response = client.post(
            "/v1/lyria/generate",
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test"
            }
        )

        # Should fail without auth header
        assert response.status_code in [401, 403, 422]

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_daily_limit_exceeded(self, mock_verify, client, db, test_user):
        """Test audio generation when daily limit is exceeded."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Pre-set usage to be at the daily limit
        from app.services.audio_usage_service import get_current_period_start, get_current_day
        period_start = get_current_period_start()
        today = get_current_day()

        daily_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            generations_used=5,  # At free tier daily limit
            requests_count=5
        )
        monthly_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            generations_used=5,
            requests_count=5
        )
        db.add_all([daily_usage, monthly_usage])
        db.commit()

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test"
            }
        )

        assert response.status_code == 429
        data = response.json()
        assert "daily_audio_limit_exceeded" in str(data["detail"])

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_monthly_limit_exceeded(self, mock_verify, client, db, test_user):
        """Test audio generation when monthly limit is exceeded."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Pre-set usage to be at the monthly limit (but under daily)
        from app.services.audio_usage_service import get_current_period_start, get_current_day
        period_start = get_current_period_start()
        today = get_current_day()

        daily_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=today,
            generations_used=0,  # Under daily limit
            requests_count=0
        )
        monthly_usage = UserAudioUsage(
            user_id=test_user.id,
            period_start=period_start,
            day=None,
            generations_used=50,  # At free tier monthly limit
            requests_count=50
        )
        db.add_all([daily_usage, monthly_usage])
        db.commit()

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test"
            }
        )

        assert response.status_code == 429
        data = response.json()
        assert "monthly_audio_limit_exceeded" in str(data["detail"])

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_invalid_bpm_too_low(self, mock_verify, client, db, test_user):
        """Test validation for BPM below minimum."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 50,  # Below minimum of 60
                "key": "C major",
                "description": "Test"
            }
        )

        assert response.status_code == 422
        data = response.json()
        assert "bpm" in str(data["detail"]).lower()

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_invalid_bpm_too_high(self, mock_verify, client, db, test_user):
        """Test validation for BPM above maximum."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 250,  # Above maximum of 200
                "key": "C major",
                "description": "Test"
            }
        )

        assert response.status_code == 422
        data = response.json()
        assert "bpm" in str(data["detail"]).lower()

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_missing_required_fields(self, mock_verify, client, db, test_user):
        """Test validation for missing required fields."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120
                # Missing key and description
            }
        )

        assert response.status_code == 422

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_description_too_long(self, mock_verify, client, db, test_user):
        """Test validation for description exceeding max length."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "x" * 1001  # Max is 1000
            }
        )

        assert response.status_code == 422

    @patch("app.auth.verify_clerk_token")
    def test_lyria_generate_empty_description(self, mock_verify, client, db, test_user):
        """Test validation for empty description."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": ""
            }
        )

        assert response.status_code == 422

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.call_lyria_api")
    def test_lyria_generate_with_negative_prompt(self, mock_lyria_api, mock_verify, client, db, test_user):
        """Test audio generation with negative prompt."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }
        mock_lyria_api.return_value = "audio_data"

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Upbeat electronic",
                "negative_prompt": "No vocals, no drums"
            }
        )

        assert response.status_code == 200
        # Verify the negative prompt was passed to the API
        mock_lyria_api.assert_called_once()
        call_args = mock_lyria_api.call_args
        assert call_args[1].get("negative_prompt") == "No vocals, no drums" or \
               (len(call_args[0]) > 1 and call_args[0][1] == "No vocals, no drums")

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.call_lyria_api")
    def test_lyria_generate_increments_usage(self, mock_lyria_api, mock_verify, client, db, test_user):
        """Test that successful generation increments usage count."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }
        mock_lyria_api.return_value = "audio_data"

        # First request
        response1 = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test 1"
            }
        )
        assert response1.status_code == 200
        assert response1.json()["audio_usage_info"]["daily_used"] == 1

        # Second request
        response2 = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test 2"
            }
        )
        assert response2.status_code == 200
        assert response2.json()["audio_usage_info"]["daily_used"] == 2

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.call_lyria_api")
    def test_lyria_generate_paid_user_higher_limits(self, mock_lyria_api, mock_verify, client, db, paid_test_user):
        """Test that paid users have higher limits."""
        mock_verify.return_value = {
            "sub": paid_test_user.clerk_user_id,
            "email": paid_test_user.email
        }
        mock_lyria_api.return_value = "audio_data"

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test"
            }
        )

        assert response.status_code == 200
        data = response.json()
        assert data["audio_usage_info"]["tier"] == "paid"
        assert data["audio_usage_info"]["daily_limit"] == 20  # Paid tier limit
        assert data["audio_usage_info"]["monthly_limit"] == 200


class TestLyriaPromptBuilder:
    """Tests for the Lyria prompt building function."""

    def test_build_prompt_basic(self):
        """Test basic prompt building."""
        from app.routes.lyria_proxy import build_lyria_prompt

        prompt = build_lyria_prompt(
            bpm=120,
            key="C major",
            chords=[],
            description="A happy melody"
        )

        assert "A happy melody" in prompt
        assert "120 BPM" in prompt
        assert "C major" in prompt
        assert "4/4 time signature" in prompt

    def test_build_prompt_with_chords(self):
        """Test prompt building with chord progression."""
        from app.routes.lyria_proxy import build_lyria_prompt

        prompt = build_lyria_prompt(
            bpm=90,
            key="A minor",
            chords=["Am", "F", "C", "G"],
            description="Sad ballad"
        )

        assert "Chord progression: Am, F, C, G" in prompt

    def test_build_prompt_with_bar_count(self):
        """Test prompt building with bar count."""
        from app.routes.lyria_proxy import build_lyria_prompt

        prompt = build_lyria_prompt(
            bpm=140,
            key="E major",
            chords=[],
            description="Fast dance track",
            bar_count=16
        )

        assert "16 bars" in prompt

    def test_build_prompt_with_custom_time_sig(self):
        """Test prompt building with custom time signature."""
        from app.routes.lyria_proxy import build_lyria_prompt

        prompt = build_lyria_prompt(
            bpm=100,
            key="G major",
            chords=[],
            description="Waltz",
            time_sig="3/4"
        )

        assert "3/4 time signature" in prompt

    def test_build_prompt_full_parameters(self):
        """Test prompt building with all parameters."""
        from app.routes.lyria_proxy import build_lyria_prompt

        prompt = build_lyria_prompt(
            bpm=128,
            key="D minor",
            chords=["Dm", "Bb", "F", "A"],
            description="Dark techno beat",
            bar_count=32,
            time_sig="4/4"
        )

        assert "Dark techno beat" in prompt
        assert "128 BPM" in prompt
        assert "D minor" in prompt
        assert "4/4 time signature" in prompt
        assert "32 bars" in prompt
        assert "Dm, Bb, F, A" in prompt


class TestLyriaAPIErrors:
    """Tests for Lyria API error handling."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.call_lyria_api")
    def test_lyria_api_rate_limit_error(self, mock_lyria_api, mock_verify, client, db, test_user):
        """Test handling of Lyria API rate limit error."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Lyria API raising a rate limit error
        mock_lyria_api.side_effect = HTTPException(status_code=429, detail="Lyria API rate limit exceeded")

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test"
            }
        )

        # Will return 429 from our usage reservation or from the Lyria API mock
        assert response.status_code in [429, 500, 502]

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.get_lyria_client")
    def test_lyria_gemini_api_not_configured(self, mock_get_client, mock_verify, client, db, test_user):
        """Test error when Gemini API key is not configured."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock client creation raising a 503
        mock_get_client.side_effect = HTTPException(
            status_code=503,
            detail="Gemini API key not configured. Set GEMINI_API_KEY environment variable."
        )

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 120,
                "key": "C major",
                "description": "Test"
            }
        )

        # Should fail with 503 for unconfigured Gemini API key
        # (or other error if reservation happens first)
        assert response.status_code in [429, 500, 503]
