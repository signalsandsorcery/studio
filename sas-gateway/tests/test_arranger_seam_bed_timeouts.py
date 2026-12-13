"""Regression (2026-08-13 sweep B, seam-bed-inference-02): the seam-bed
subprocess sites ran with NO timeout — a hung child wedged the render thread
forever while the heartbeat thread kept the job from being reaped. Timeouts
must convert a hang into the designed fail-soft path (BedSkip / unknown key),
never a wedge."""

import subprocess

import pytest

from app.services.arranger import seam_bed


def _raise_timeout(*args, **kwargs):
    raise subprocess.TimeoutExpired(cmd=args[0], timeout=kwargs.get("timeout", 1))


def test_tool_timeout_becomes_bedskip(monkeypatch):
    monkeypatch.setattr(seam_bed.subprocess, "run", _raise_timeout)
    with pytest.raises(seam_bed.BedSkip) as exc:
        seam_bed._tool("mix", "--input", "/tmp/x.wav")
    assert "timed out" in str(exc.value)


def test_detect_key_timeout_returns_none(monkeypatch):
    monkeypatch.setattr(seam_bed.subprocess, "run", _raise_timeout)
    assert seam_bed._detect_key("/tmp/x.wav") is None


def test_subprocess_sites_all_pass_timeouts():
    """Every subprocess.run in seam_bed must carry a timeout= — a new
    untimed call site reintroduces the wedge."""
    import inspect

    source = inspect.getsource(seam_bed)
    lines = source.splitlines()
    for i, line in enumerate(lines):
        if "subprocess.run(" in line and "def " not in line:
            window = "\n".join(lines[i : i + 8])
            assert "timeout=" in window, (
                "subprocess.run without timeout= near line %d:\n%s" % (i + 1, window)
            )
