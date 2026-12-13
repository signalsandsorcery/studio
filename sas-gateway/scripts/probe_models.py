#!/usr/bin/env python3
"""Live check that every model id in the registry still resolves at Google.

    GEMINI_API_KEY=… .venv/bin/python scripts/probe_models.py [--generate]

Without --generate it only calls GET models/{id} (free, no tokens). With
--generate it also sends a one-word prompt to each TEXT model at the lowest
thinking level the model allows (a few hundred tokens each), which is the
closest thing to an end-to-end check the gateway's proxies can get without
a running app. Lyria is never generated (billed per clip).
"""
import os
import sys

import httpx

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app import llm_models  # noqa: E402

BASE = "https://generativelanguage.googleapis.com/v1beta"


def main() -> int:
    key = os.environ.get("GEMINI_API_KEY")
    if not key:
        print("GEMINI_API_KEY is not set", file=sys.stderr)
        return 2
    generate = "--generate" in sys.argv
    ids = tuple(dict.fromkeys(llm_models.GATEWAY_MODEL_IDS + llm_models.APP_MODEL_IDS))
    failures = 0
    with httpx.Client(timeout=120, headers={"x-goog-api-key": key}) as client:
        for model_id in ids:
            r = client.get(f"{BASE}/models/{model_id}")
            ok = r.status_code == 200
            failures += not ok
            note = ""
            if ok:
                body = r.json()
                note = f"in={body.get('inputTokenLimit')} out={body.get('outputTokenLimit')}"
            else:
                note = r.text[:160].replace("\n", " ")
            print(f"{'OK ' if ok else 'BAD'} {model_id:<26} GET {r.status_code} {note}")
            if generate and ok and llm_models.supports_thinking(model_id):
                level = "minimal" if "flash-lite" in model_id else "low"
                payload = {
                    "contents": [{"role": "user", "parts": [{"text": "Reply with the single word OK."}]}],
                    "generationConfig": {"maxOutputTokens": 64, "thinkingConfig": {"thinkingLevel": level}},
                }
                g = client.post(f"{BASE}/models/{model_id}:generateContent", json=payload)
                gok = g.status_code == 200
                failures += not gok
                if gok:
                    data = g.json()
                    text = "".join(p.get("text", "") for p in data["candidates"][0]["content"]["parts"]).strip()
                    usage = data.get("usageMetadata", {})
                    print(f"    generate({level}) -> {text!r} tokens={usage.get('totalTokenCount')} thoughts={usage.get('thoughtsTokenCount', 0)}")
                else:
                    print(f"    generate({level}) FAILED {g.status_code} {g.text[:200]}")
    print("all good" if not failures else f"{failures} failure(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
