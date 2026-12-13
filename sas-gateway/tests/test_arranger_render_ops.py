"""Runner argv for the treatment ops — the compiler's step dicts must become
exactly the C++ CLI flags (unknown flags are hard errors tool-side)."""
from unittest.mock import patch

from app.worker import render


def _run_plan(steps):
    calls = []
    # argv only: confinement (S-172) has its own tests (test_arranger_path_confinement.py)
    with patch.object(render, "_run", side_effect=lambda cmd, label: calls.append(cmd)), \
            patch.object(render, "confine_plan"):
        render.execute_plan({"steps": steps}, "/tmp/w")
    return calls


def test_reverse_trim_argv():
    calls = _run_plan([
        {"op": "trim-range", "input": "a.wav", "output": "b.wav", "bpm": 112,
         "start_beat": 4.0, "duration_beats": 4.0, "reverse": True},
        {"op": "trim-range", "input": "a.wav", "output": "c.wav", "bpm": 112,
         "start_beat": 0.0, "duration_beats": 4.0},
    ])
    assert calls[0][-1] == "--reverse"
    assert "--reverse" not in calls[1]


def test_filter_sweep_argv():
    calls = _run_plan([
        {"op": "filter-sweep", "input": "a.wav", "output": "b.wav",
         "type": "highpass", "start_hz": 20.0, "end_hz": 1200.0, "curve": "exp"},
        {"op": "filter-sweep", "input": "a.wav", "output": "c.wav",
         "type": "lowpass", "start_hz": 16000.0, "end_hz": 500.0, "curve": "linear"},
    ])
    assert calls[0][1] == "filter-sweep"
    assert calls[0][calls[0].index("--type") + 1] == "highpass"
    assert calls[0][calls[0].index("--start-hz") + 1] == "20.0"
    assert calls[0][calls[0].index("--curve") + 1] == "exp"
    # curve vocabulary difference: filter-sweep takes 'linear' (not 'lin')
    assert calls[1][calls[1].index("--curve") + 1] == "linear"


def test_tape_stop_argv():
    calls = _run_plan([
        {"op": "tape-stop", "input": "a.wav", "output": "b.wav",
         "span_seconds": 1.071429, "curve": "exp"},
    ])
    cmd = calls[0]
    assert cmd[1] == "tape-stop"
    assert cmd[cmd.index("--direction") + 1] == "stop"
    assert cmd[cmd.index("--span-seconds") + 1] == "1.071429"
    assert cmd[cmd.index("--curve") + 1] == "exp"


def test_unknown_op_still_raises():
    try:
        _run_plan([{"op": "nonsense"}])
    except render.RenderError as exc:
        assert "unknown plan op" in str(exc)
    else:
        raise AssertionError("expected RenderError")
