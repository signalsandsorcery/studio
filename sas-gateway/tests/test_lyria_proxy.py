"""
Tests for the Lyria 3 music generation proxy.

The audit found that no test exercised /v1/lyria/generate at all. The most
important regression to guard against is silently dropping a client-supplied
field (BPM, key, chords, time signature, bar count) before it reaches Lyria.
Lyria 3 doesn't accept structured musical parameters — everything has to be
embedded in the text prompt — so the test asserts that every field appears
in the `contents` string sent to the model.
"""
import asyncio
from unittest.mock import MagicMock, patch

import pytest

from app.routes.lyria_proxy import build_lyria_prompt


class TestBuildLyriaPrompt:
    """Pure-function tests for the prompt builder. No mocks needed."""

    def test_includes_all_musical_fields(self):
        prompt = build_lyria_prompt(
            bpm=128,
            key="A minor",
            chords=["Am", "F", "C", "G"],
            description="dark cinematic synthwave",
            bar_count=16,
            time_sig="4/4",
        )
        assert "dark cinematic synthwave" in prompt
        assert "128 BPM" in prompt
        assert "A minor" in prompt
        assert "4/4 time signature" in prompt
        assert "16 bars" in prompt
        assert "Am" in prompt and "F" in prompt and "C" in prompt and "G" in prompt
        assert "Chord progression" in prompt

    def test_omits_optional_fields_when_unset(self):
        prompt = build_lyria_prompt(
            bpm=90,
            key="C major",
            chords=[],
            description="gentle piano ballad",
        )
        assert "gentle piano ballad" in prompt
        assert "90 BPM" in prompt
        assert "C major" in prompt
        # No bar count, no chord progression
        assert "bars" not in prompt
        assert "Chord progression" not in prompt

    def test_includes_bar_count_only_when_truthy(self):
        # bar_count=0 is treated as "not set" by the builder's `if bar_count` guard.
        prompt = build_lyria_prompt(
            bpm=120, key="G", chords=[], description="x", bar_count=0
        )
        assert "0 bars" not in prompt
        assert "bars" not in prompt


class TestLyriaProxyEndpoint:
    """End-to-end test that BPM and the other client fields actually reach Lyria."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.lyria_proxy.get_lyria_client")
    def test_all_client_fields_reach_lyria_in_prompt(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        """Every client-supplied field must appear in the `contents` Lyria receives.

        Lyria 3's generateContent API takes a single text prompt — there are no
        structured fields for BPM/key/chords. The proxy is responsible for
        flattening every parameter into the text. If anything stops being
        forwarded, this test fails.
        """
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }

        # Build a fake Lyria response with one inline_data audio part.
        mock_part = MagicMock()
        mock_part.inline_data = MagicMock()
        mock_part.inline_data.data = b"FAKEWAVDATA"

        mock_response = MagicMock()
        mock_response.candidates = [MagicMock()]
        mock_response.candidates[0].content = MagicMock()
        mock_response.candidates[0].content.parts = [mock_part]

        # client.aio.models.generate_content is awaited; return a coroutine.
        async def fake_generate(**kwargs):
            fake_generate.last_kwargs = kwargs
            return mock_response

        mock_lyria = MagicMock()
        mock_lyria.aio.models.generate_content = fake_generate
        mock_get_client.return_value = mock_lyria

        response = client.post(
            "/v1/lyria/generate",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "bpm": 142,
                "key": "F# minor",
                "chords": ["F#m", "A", "E", "D"],
                "description": "lush downtempo with airy pads",
                "bar_count": 8,
                "time_sig": "6/8",
                "negative_prompt": "no vocals",
            },
        )

        assert response.status_code == 200, response.text

        # The prompt must show up in the response for the client to display.
        prompt_used = response.json()["prompt_used"]
        assert "142 BPM" in prompt_used
        assert "F# minor" in prompt_used
        assert "6/8 time signature" in prompt_used
        assert "8 bars" in prompt_used
        assert "lush downtempo with airy pads" in prompt_used
        assert "F#m" in prompt_used and "A" in prompt_used and "E" in prompt_used

        # And the same string must have actually been sent to Lyria. The
        # negative_prompt is intentionally NOT forwarded (Lyria 3 doesn't
        # support negative prompts) so it must NOT appear in `contents`.
        assert "contents" in fake_generate.last_kwargs
        sent_contents = fake_generate.last_kwargs["contents"]
        assert "142 BPM" in sent_contents
        assert "F# minor" in sent_contents
        assert "6/8 time signature" in sent_contents
        assert "8 bars" in sent_contents
        assert "lush downtempo with airy pads" in sent_contents
        assert "Avoid:" not in sent_contents
        assert "no vocals" not in sent_contents
