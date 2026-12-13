#!/usr/bin/env python3
"""
Asset Generation Script
Generates themed artwork for each item in items.txt using OpenAI's DALL-E API.
Includes a file-based cache so interrupted runs can be resumed.
"""

import os
import re
import sys
import time
import base64
import urllib.request
import urllib.error
import json

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ITEMS_FILE = os.path.join(SCRIPT_DIR, "items.txt")
OUTPUT_DIR = os.path.join(SCRIPT_DIR, "output")
PROMPT_TEMPLATE_FILE = os.path.join(SCRIPT_DIR, "prompt-template.txt")

API_URL = "https://api.openai.com/v1/images/generations"
MODEL = "dall-e-3"
SIZE = "1024x1024"


def sanitize_filename(name: str) -> str:
    """Convert an item name to a safe filename (lowercase, hyphens, no special chars)."""
    name = name.strip().lower()
    name = re.sub(r"[^a-z0-9\s-]", "", name)
    name = re.sub(r"[\s]+", "-", name)
    return name


def load_prompt_template() -> str:
    with open(PROMPT_TEMPLATE_FILE, "r") as f:
        return f.read().strip()


def load_items() -> list[str]:
    with open(ITEMS_FILE, "r") as f:
        return [line.strip() for line in f if line.strip()]


def generate_image(api_key: str, prompt: str) -> bytes:
    """Call OpenAI DALL-E API and return the image bytes."""
    payload = json.dumps({
        "model": MODEL,
        "prompt": prompt,
        "n": 1,
        "size": SIZE,
        "response_format": "b64_json",
    }).encode("utf-8")

    req = urllib.request.Request(
        API_URL,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )

    with urllib.request.urlopen(req, timeout=120) as resp:
        body = json.loads(resp.read().decode("utf-8"))

    b64_data = body["data"][0]["b64_json"]
    return base64.b64decode(b64_data)


def main() -> None:
    dry_run = "--dry-run" in sys.argv

    api_key = os.environ.get("OPENAI_API_KEY", "")
    if not api_key and not dry_run:
        print("Error: OPENAI_API_KEY environment variable is not set.")
        print("Usage: OPENAI_API_KEY=sk-... python generate.py")
        sys.exit(1)

    os.makedirs(OUTPUT_DIR, exist_ok=True)

    items = load_items()
    template = load_prompt_template()
    total = len(items)

    print(f"Loaded {total} items from {ITEMS_FILE}")
    if dry_run:
        print("=== DRY RUN — no API calls will be made ===\n")

    skipped = 0
    generated = 0
    errors = 0

    for i, item in enumerate(items, start=1):
        filename = sanitize_filename(item) + ".png"
        filepath = os.path.join(OUTPUT_DIR, filename)

        # Cache check: skip if image already exists
        if os.path.exists(filepath):
            print(f"  [{i}/{total}] CACHED (skipping): {item}")
            skipped += 1
            continue

        prompt = template.replace("[ITEM]", item)

        if dry_run:
            print(f"  [{i}/{total}] Would generate: {item}")
            print(f"           Prompt: {prompt[:80]}...")
            print(f"           Output: {filepath}")
            continue

        print(f"  [{i}/{total}] Generating: {item} ...", end="", flush=True)

        try:
            image_bytes = generate_image(api_key, prompt)
            with open(filepath, "wb") as f:
                f.write(image_bytes)
            generated += 1
            print(f" OK ({len(image_bytes)} bytes)")
        except urllib.error.HTTPError as e:
            errors += 1
            error_body = e.read().decode("utf-8", errors="replace")
            print(f" FAILED (HTTP {e.code}): {error_body[:200]}")
        except Exception as e:
            errors += 1
            print(f" FAILED: {e}")

        # Small delay between requests to avoid rate limiting
        time.sleep(1)

    print(f"\nDone. Generated: {generated}, Cached/skipped: {skipped}, Errors: {errors}")


if __name__ == "__main__":
    main()
