"""Bar loops in Section Duels (brain-0.19.0), the gateway's half.

- duel previews (truncate_tail) keep loops that straddle the tail window,
  split so every bar in the window replays the SAME source bar as the full
  render (a property check over many configurations);
- the explicit `hold` vary chip is accepted, while auto scheduling never
  reaches for it.
"""
import itertools

from app.services.arranger import duel_service
from app.worker import duel_render
from app.worker.compiler import _carved_bars, _loop_range, _loop_window


def _section(length, lanes, treatments=None):
    section = {"block_id": "blk_02", "kind": "section", "scene_id": "sc_a",
               "length_bars": length, "time_signature": "4/4", "lanes": lanes}
    if treatments is not None:
        section["treatments"] = treatments
    return section


def _loop(bar, bars, window, src, **extra):
    return {"stem_ref": "pads", "bar": bar, "type": "loop",
            "params": {"bars": bars, "window_bars": window, "src_bar": src, **extra}}


def _source_bars(section, stem_bars):
    """block bar → source bar for every loop in the section (no overlaps)."""
    out = {}
    for t in section.get("treatments") or []:
        if t.get("type") != "loop":
            continue
        span = _loop_range(t, int(section["length_bars"]))
        if span is None:
            continue
        window, src = _loop_window(t, stem_bars)
        for bar in range(span[0], span[1] + 1):
            assert bar not in out, f"overlapping loop pieces at bar {bar}"
            out[bar] = src + (bar - span[0]) % window
    return out


def test_loop_inside_the_window_just_shifts():
    section = _section(16, [{"stem_ref": "pads", "enter_bar": 1}], [_loop(11, 4, 2, 5)])
    out = duel_render.truncate_tail(section, 8, loop_bars=8)
    assert out["treatments"] == [_loop(3, 4, 2, 5)]


def test_loop_ending_before_the_window_vanishes():
    section = _section(16, [{"stem_ref": "pads", "enter_bar": 1}], [_loop(3, 4, 1, 1)])
    assert duel_render.truncate_tail(section, 8, loop_bars=8)["treatments"] == []


def test_straddling_loop_splits_into_head_and_realigned_pieces():
    # 16-bar section, 4-bar loop, keep 8 → window starts after bar 8. The loop
    # covers bars 6-13 with a 2-bar window from source bar 3: bar 9 is the
    # SECOND bar of a window (source 4), so the preview needs a 1-bar head.
    section = _section(16, [{"stem_ref": "pads", "enter_bar": 1}], [_loop(6, 8, 2, 3, follows="bass")])
    out = duel_render.truncate_tail(section, 8, loop_bars=4)
    assert out["treatments"] == [
        {"stem_ref": "pads", "bar": 1, "type": "loop",
         "params": {"bars": 1, "window_bars": 1, "src_bar": 4, "follows": "bass"}},
        {"stem_ref": "pads", "bar": 2, "type": "loop",
         "params": {"bars": 4, "window_bars": 2, "src_bar": 3, "follows": "bass"}},
    ]
    assert _carved_bars(out) == {"pads": {1, 2, 3, 4, 5}}


def test_truncated_loops_replay_the_full_render_source_bars():
    """Property: for every configuration, each bar inside the preview window
    replays exactly the source bar the full render plays at that bar."""
    checked = 0
    for length, scene_loop, keep in [(16, 8, 8), (16, 4, 4), (24, 8, 8), (12, 4, 8), (32, 8, 16)]:
        for bar, bars, window, src in itertools.product(
            range(1, length + 1, 3), (1, 2, 5, 9), (1, 2, 3), (1, 4, 7)
        ):
            section = _section(length, [{"stem_ref": "pads", "enter_bar": 1}], [_loop(bar, bars, window, src)])
            full = _source_bars(section, scene_loop)
            out = duel_render.truncate_tail(section, keep, loop_bars=scene_loop)
            start0 = length - out["length_bars"]
            preview = _source_bars(out, scene_loop)
            expected = {b - start0: s for b, s in full.items() if b > start0}
            assert preview == expected, (length, scene_loop, keep, bar, bars, window, src)
            checked += 1
    assert checked > 300


def test_hold_is_an_explicit_vary_only():
    assert "hold" in duel_service.VARY_MODES
    assert duel_service.next_vary({"incumbent_wins": 1}, "hold") == "hold"
    assert duel_service.stage_for("hold") == "one_knob"
    # Auto scheduling alternates entry/units — it never picks hold.
    assert {duel_service.next_vary({"incumbent_wins": w}, None) for w in range(0, 12)} == {
        "everything", "entry", "units"
    }
