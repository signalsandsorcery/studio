FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Install dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Semantic-patch-search embedding model (CLAP text tower, ONNX fp32) — fetched at
# BUILD time from the public assets bucket so cold starts stay fast and the
# runtime has no network dependency. Produced by sas-patch-service
# scripts/export_text_onnx.py; uploaded versioned, never overwritten.
# sha pinned so a tampered/truncated download fails the build.
RUN mkdir -p /app/models && \
    python -c "import urllib.request; urllib.request.urlretrieve('https://storage.googleapis.com/docs-assets/sas-embed-clap-text-fp32-v1.onnx', '/app/models/clap-text-fp32.onnx')" && \
    python -c "import urllib.request; urllib.request.urlretrieve('https://storage.googleapis.com/docs-assets/sas-embed-tokenizer-v1.json', '/app/models/tokenizer.json')" && \
    echo '61707db2cb26bea0bb3d5fa72215a9ff89686251ccefb9002e718acccb8b6cff  /app/models/clap-text-fp32.onnx' | sha256sum -c - && \
    echo '4fd1d86b4f5b53f40a609fcd11c1f34024b735f870a07439d70202b98493661a  /app/models/tokenizer.json' | sha256sum -c -

# Arranger render worker dependencies: ffmpeg (AAC encode of draft renders —
# exec'd as a CLI, server-side only) and the linux-x64 sas-audio-tool binary
# staged under vendor/ (CI artifact from .github/workflows/audio-tool-linux.yml
# in the platform repo; see vendor/README.md). The 'app' process group never
# touches either; the worker asserts their presence at startup.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg nodejs && \
    rm -rf /var/lib/apt/lists/*
COPY vendor vendor
RUN if [ -f vendor/sas-audio-tool ]; then chmod +x vendor/sas-audio-tool; fi
# The node bundles are gitignored build artifacts (sas-sync stages them:
# bundle:generator, bundle:gateway-contract). Refuse to build an image
# without them, and prove they run on THIS image's node: the contract engine
# has no fallback (the Local Arranger sync answers 503 without it) and the
# brain would silently degrade to the flat generator.
RUN set -e; \
    test -f vendor/contract.mjs || { echo "vendor/contract.mjs missing: run contract_cli/build.sh" >&2; exit 1; }; \
    test -f vendor/generator.mjs || { echo "vendor/generator.mjs missing: npm run bundle in sas-arranger/packages/generator" >&2; exit 1; }; \
    echo "node $(node --version)"; \
    echo '{"mode":"version"}' | node vendor/contract.mjs | tee /dev/stderr | grep -q '"ok":true'

# Copy application code
COPY app app
COPY alembic alembic
COPY alembic.ini .
COPY start.sh .

# Make start script executable
RUN chmod +x start.sh

ENV PORT=8080
CMD ["./start.sh"]
