"""
Tests for structured output / response_format passthrough in the Gemini proxy.
"""
import pytest
from unittest.mock import patch, MagicMock, AsyncMock


def _awaitable(value):
    """py3.13-safe stand-in for the removed asyncio.coroutine idiom."""
    async def _coro():
        return value
    return _coro()




class TestGeminiResponseFormat:
    """Tests for response_format passthrough in Gemini proxy."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_response_format_json_object_sets_mime_type(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        """Test that response_format json_object sets response_mime_type."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Gemini client
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client

        mock_response = MagicMock()
        mock_response.text = '{"result": "success"}'
        mock_response.candidates = [
            MagicMock(
                content=MagicMock(
                    parts=[MagicMock(text='{"result": "success"}', thought=None)]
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

        response = client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "model": "gemini-2.0-flash",
                "messages": [{"role": "user", "content": "Return JSON"}],
                "response_format": {"type": "json_object"}
            }
        )

        assert response.status_code == 200

        # Verify generate_content was called with correct config
        call_kwargs = mock_client.aio.models.generate_content.call_args.kwargs
        config = call_kwargs.get("config")
        assert config is not None
        assert config.response_mime_type == "application/json"

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_response_format_json_schema_sets_response_schema(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        """Test that response_format json_schema sets response_schema."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Gemini client
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client

        mock_response = MagicMock()
        mock_response.text = '{"name": "test", "count": 5}'
        mock_response.candidates = [
            MagicMock(
                content=MagicMock(
                    parts=[MagicMock(text='{"name": "test", "count": 5}', thought=None)]
                )
            )
        ]
        mock_response.usage_metadata = MagicMock(
            prompt_token_count=15,
            candidates_token_count=8
        )

        mock_client.aio.models.generate_content = MagicMock(
            return_value=_awaitable(mock_response)
        )

        json_schema = {
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "count": {"type": "integer"}
            }
        }

        response = client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "model": "gemini-2.0-flash",
                "messages": [{"role": "user", "content": "Extract data"}],
                "response_format": {
                    "type": "json_schema",
                    "json_schema": {
                        "name": "extraction_schema",
                        "schema": json_schema
                    }
                }
            }
        )

        assert response.status_code == 200

        # Verify generate_content was called with response_schema
        call_kwargs = mock_client.aio.models.generate_content.call_args.kwargs
        config = call_kwargs.get("config")
        assert config is not None
        assert config.response_mime_type == "application/json"
        assert config.response_schema == json_schema

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_request_without_response_format_no_schema(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        """Test that requests without response_format don't set schema config."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email
        }

        # Mock Gemini client
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client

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
            prompt_token_count=5,
            candidates_token_count=4
        )

        mock_client.aio.models.generate_content = MagicMock(
            return_value=_awaitable(mock_response)
        )

        response = client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "model": "gemini-2.0-flash",
                "messages": [{"role": "user", "content": "Hello"}]
            }
        )

        assert response.status_code == 200

        # Verify response_mime_type and response_schema are None
        call_kwargs = mock_client.aio.models.generate_content.call_args.kwargs
        config = call_kwargs.get("config")
        assert config is not None
        assert config.response_mime_type is None
        assert config.response_schema is None
