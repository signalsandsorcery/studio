"""S-193 (P1): `fly deploy` uploads the build context to Fly's remote
builder. It must never carry local secrets (.env*) or the local venv
(.venv, 383 MB), so .dockerignore is an ALLOWLIST: everything is excluded,
then exactly the Dockerfile's COPY sources are re-included. A new COPY
without its allowlist line fails here (and the build would fail loudly);
a new local file can never leak by default."""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _patterns():
    lines = (ROOT / ".dockerignore").read_text().splitlines()
    return [ln.strip() for ln in lines if ln.strip() and not ln.strip().startswith("#")]


def _copy_sources():
    sources = []
    for line in (ROOT / "Dockerfile").read_text().splitlines():
        m = re.match(r"^\s*COPY\s+(?!--from)(\S+)\s+\S+", line)
        if m:
            sources.append(m.group(1))
    return sources


def test_everything_is_excluded_first():
    assert _patterns()[0] == "*"


def test_every_copy_source_is_allowlisted():
    patterns = _patterns()
    sources = _copy_sources()
    assert sources, "no COPY lines found"
    for src in sources:
        assert f"!{src}" in patterns, f"Dockerfile COPYs {src} but .dockerignore doesn't re-include it"


def test_nothing_local_only_is_re_included():
    for p in _patterns():
        if p.startswith("!"):
            target = p[1:]
            assert not target.startswith(".env") and ".venv" not in target and "test.db" not in target, p
    assert "**/.env*" in _patterns() and "**/__pycache__" in _patterns()


def test_the_real_build_context_with_dockers_own_matcher():
    """Docker's own .dockerignore semantics (the docker SDK's exclude_paths,
    the same rules `docker build` / flyctl apply) over the real tree."""
    build = pytest.importorskip("docker.utils.build")
    context = build.exclude_paths(str(ROOT), _patterns())
    tops = {p.split("/", 1)[0] for p in context}
    assert ".env" not in context and ".venv" not in tops and "tests" not in tops and "test.db" not in context
    assert not any("__pycache__" in p or p.endswith(".pyc") for p in context)
    for src in _copy_sources():
        assert src in tops, src
    for artifact in ("vendor/contract.mjs", "vendor/generator.mjs", "vendor/sas-audio-tool"):
        if (ROOT / artifact).exists():
            assert artifact in context, artifact
