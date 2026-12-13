"""`thinking_level` passthrough on /v1/gemini/chat/completions (2026-09-16).

The app's registry policy sends `low` for single-part MIDI so Pro stops
spending minutes in dynamic thinking; the proxy must forward it as a
ThinkingConfig for thinking-capable models and drop it for the rest.
"""
from unittest.mock import MagicMock, patch


def _awaitable(value):
    async def _coro():
        return value
    return _coro()


def _mock_client():
    client = MagicMock()
    response = MagicMock()
    response.text = "ok"
    response.candidates = [MagicMock(content=MagicMock(parts=[MagicMock(text="ok", thought=None)]))]
    response.usage_metadata = MagicMock(prompt_token_count=3, candidates_token_count=1)
    client.aio.models.generate_content = MagicMock(return_value=_awaitable(response))
    return client


def _post(client, body):
    return client.post(
        "/v1/gemini/chat/completions",
        headers={"Authorization": "Bearer mock_token"},
        json={"messages": [{"role": "user", "content": "hi"}], **body},
    )


def _config(mock_client):
    return mock_client.aio.models.generate_content.call_args.kwargs["config"]


@patch("app.auth.verify_clerk_token")
@patch("app.routes.gemini_proxy.get_gemini_client")
def test_thinking_level_forwarded_for_pro(mock_get_client, mock_verify, client, db, test_user):
    mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
    gem = _mock_client(); mock_get_client.return_value = gem
    r = _post(client, {"model": "gemini-3.1-pro-preview", "thinking_level": "low"})
    assert r.status_code == 200, r.text
    cfg = _config(gem)
    assert cfg.thinking_config is not None
    assert str(cfg.thinking_config.thinking_level).lower().endswith("low")
    assert not cfg.thinking_config.include_thoughts


@patch("app.auth.verify_clerk_token")
@patch("app.routes.gemini_proxy.get_gemini_client")
def test_no_thinking_config_by_default(mock_get_client, mock_verify, client, db, test_user):
    mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
    gem = _mock_client(); mock_get_client.return_value = gem
    r = _post(client, {"model": "gemini-3.1-pro-preview"})
    assert r.status_code == 200, r.text
    assert _config(gem).thinking_config is None


@patch("app.auth.verify_clerk_token")
@patch("app.routes.gemini_proxy.get_gemini_client")
def test_thinking_level_dropped_for_non_thinking_model(mock_get_client, mock_verify, client, db, test_user):
    mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
    gem = _mock_client(); mock_get_client.return_value = gem
    r = _post(client, {"model": "gemini-2.0-flash", "thinking_level": "low"})
    assert r.status_code == 200, r.text
    assert _config(gem).thinking_config is None


@patch("app.auth.verify_clerk_token")
@patch("app.routes.gemini_proxy.get_gemini_client")
def test_invalid_thinking_level_rejected(mock_get_client, mock_verify, client, db, test_user):
    mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
    mock_get_client.return_value = _mock_client()
    r = _post(client, {"model": "gemini-3.1-pro-preview", "thinking_level": "turbo"})
    assert r.status_code == 422
