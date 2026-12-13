"""S-103 (D-050, the wave edit view): fade curve types and per-lane gain
envelopes in the render compiler — the cloud half of contract 0.6.0.

- A lane's fade_in_curve / fade_out_curve pick the fade's shape: equalPower
  (the default, today's), linear, exponential, sCurve — always 17 breakpoints
  at k/16, gains rounded to 6 dp (the compiler's `_env`).
- A lane's gain_points [{beat, db}] (block-relative beats) are an envelope in
  dB: linear in dB between points, the first/last held beyond, on top of the
  lane's gain_db. With it, every read of a span carries ONE product envelope:
  breakpoints at the span's start and end, every fade breakpoint and every
  gain point inside the span; the value at each is fade(frame) (as cmd_mix
  evaluates it) × 10^(dB(frame)/20).
- Absent fields: the plan is byte-identical (tests/fixtures/compiler_golden).
"""
import math

import pytest

from app.worker import compiler
from app.worker.compiler import compile_render_plan
from tests.arranger_fixtures import fake_sha

FPQ = 24000  # 120 bpm @ 48 kHz
WORK = "/tmp/wave-work"


def _ref(name, bars, **extra):
    return {"content_hash": fake_sha(name), "scene_id": "sc_a", "track_id": f"t_{name}",
            "role": None, "family": None, "bars": bars, **extra}


def _plan(lanes, refs, bars=4, ts="4/4"):
    contract = {"contract_version": "arrangement/0", "project_bpm": 120.0, "sample_rate": 48000,
                "stem_refs": refs,
                "blocks": [{"block_id": "S", "kind": "section", "scene_id": "sc_a", "length_bars": bars,
                            "time_signature": ts, "lanes": lanes}],
                "mix": {"stem_gain_db": {}}}
    paths = {h: f"/blobs/{h}" for h in compiler.contract_blob_hashes(contract)}
    return compile_render_plan(contract, paths, WORK)


def _inputs(plan):
    return next(s for s in plan["steps"] if s["op"] == "mix")["spec"]["inputs"]


def _lane(ref="pad", **extra):
    return {"stem_ref": ref, "enter_bar": 1, "fade_in_beats": 0, **extra}


@pytest.mark.parametrize("curve, shape, fn", [
    ("linear", "in", lambda t: t),
    ("linear", "out", lambda t: 1 - t),
    ("exponential", "in", lambda t: t ** 3),
    ("exponential", "out", lambda t: (1 - t) ** 3),
    ("sCurve", "in", lambda t: (1 - math.cos(t * math.pi)) / 2),
    ("sCurve", "out", lambda t: (1 + math.cos(t * math.pi)) / 2),
    ("equalPower", "in", lambda t: math.sin(t * math.pi / 2)),
    ("equalPower", "out", lambda t: math.cos(t * math.pi / 2)),
])
def test_fade_curve_shapes(curve, shape, fn):
    pts = compiler._env(0, 16 * 1000, shape, curve)
    assert len(pts) == 17
    assert [p["frame"] for p in pts] == [k * 1000 for k in range(17)]
    assert [p["gain"] for p in pts] == [round(fn(k / 16), 6) for k in range(17)]


def test_the_default_curve_is_todays_equal_power():
    assert compiler._env(10, 170, "in") == compiler._env(10, 170, "in", "equalPower")
    assert compiler._env(10, 170, "out") == compiler._env(10, 170, "out", "equalPower")


def test_a_lane_fade_uses_its_curves():
    refs = {"pad": _ref("pad", 4)}
    plan = _plan([_lane(fade_in_beats=4.0, fade_in_curve="linear",
                        fade_out_beats=2.0, fade_out_curve="sCurve")], refs)
    [inp] = _inputs(plan)
    fade_in = compiler._env(0, 4 * FPQ, "in", "linear")
    fade_out = compiler._env(14 * FPQ, 16 * FPQ, "out", "sCurve")
    assert inp["envelope"] == [p for p in fade_in if p["frame"] < fade_out[0]["frame"]] + fade_out


def test_a_gain_envelope_spans_every_read_of_the_run():
    """A 2-bar loop over 4 bars (two reads), dB 0 → −6 over the first 8 beats,
    held after."""
    refs = {"pad": _ref("pad", 2)}
    plan = _plan([_lane(gain_points=[{"beat": 0, "db": 0}, {"beat": 8, "db": -6}])], refs)
    first, second = _inputs(plan)
    ramp = [{"frame": k * FPQ // 2, "gain": round(10 ** (-6 * k / 16 / 20), 6)} for k in range(17)]
    held = round(10 ** (-6 / 20), 6)
    # Each read carries the run's envelope CLIPPED to its own extent (so a
    # long run of a short loop never multiplies the envelope by its reads).
    assert first["envelope"] == ramp
    assert second["envelope"] == [{"frame": 8 * FPQ, "gain": held}, {"frame": 16 * FPQ, "gain": held}]


def test_a_gain_envelope_multiplies_the_fade():
    refs = {"pad": _ref("pad", 4)}
    plan = _plan([_lane(fade_in_beats=4.0, fade_in_curve="linear",
                        gain_points=[{"beat": 2, "db": -12}, {"beat": 6, "db": 0}])], refs)
    [inp] = _inputs(plan)
    env = {p["frame"]: p["gain"] for p in inp["envelope"]}
    # Breakpoints: span start/end, the 17 fade points, k/16 of the −12 → 0 dB ramp.
    assert sorted(env) == sorted({0, 16 * FPQ} | {2 * FPQ + k * FPQ // 4 for k in range(17)}
                                 | {p["frame"] for p in compiler._env(0, 4 * FPQ, "in", "linear")})
    assert env[0] == 0.0                                   # fade at 0, whatever the gain
    assert env[2 * FPQ] == round(0.5 * 10 ** (-12 / 20), 6)  # linear fade at half × −12 dB
    assert env[4 * FPQ] == round(1.0 * 10 ** (-6 / 20), 6)   # fade done; dB halfway −12 → 0
    assert env[6 * FPQ] == 1.0 and env[16 * FPQ] == 1.0


def test_gain_db_still_rides_on_top_of_the_envelope():
    refs = {"pad": _ref("pad", 4)}
    plan = _plan([_lane(gain_db=-3.0, gain_points=[{"beat": 0, "db": -6}])], refs)
    [inp] = _inputs(plan)
    assert inp["gain"] == compiler._lin_gain(-3.0)
    assert {p["gain"] for p in inp["envelope"]} == {round(10 ** (-6 / 20), 6)}


def test_a_tail_keeps_the_envelopes_last_level():
    """J14: the tail rings on at the run's final gain (the last point, held)."""
    refs = {"kick": _ref("kick", 4, tail={"content_hash": fake_sha("kick/tail"), "frames": 2 * FPQ})}
    contract_lanes = [_lane("kick", exit_bar=5, gain_points=[{"beat": 0, "db": 0}, {"beat": 16, "db": -6}])]
    contract = {"contract_version": "arrangement/0", "project_bpm": 120.0, "sample_rate": 48000,
                "stem_refs": refs,
                "blocks": [{"block_id": "S", "kind": "section", "scene_id": "sc_a", "length_bars": 4,
                            "time_signature": "4/4", "lanes": contract_lanes},
                           {"block_id": "T", "kind": "section", "scene_id": "sc_a", "length_bars": 1,
                            "time_signature": "4/4", "lanes": []}],
                "mix": {"stem_gain_db": {}}}
    paths = {h: f"/blobs/{h}" for h in compiler.contract_blob_hashes(contract)}
    plan = compile_render_plan(contract, paths, WORK)
    mix_t = [s for s in plan["steps"] if s["op"] == "mix"][1]["spec"]["inputs"]
    [tail] = [i for i in mix_t if i["path"].endswith(fake_sha("kick/tail"))]
    assert tail["gain"] == round(10 ** (-6 / 20), 6)


def test_no_new_fields_no_change():
    refs = {"pad": _ref("pad", 2)}
    plan = _plan([_lane(fade_in_beats=4.0)], refs)
    first, second = _inputs(plan)
    assert first["envelope"] == compiler._env(0, 4 * FPQ, "in") and "envelope" not in second


def test_the_envelope_plays_linear_in_db_not_in_gain():
    """The mix interpolates GAIN linearly between breakpoints, so a dB ramp is
    sampled at k/16 of each changing segment (like a fade): anywhere on a
    0 → −24 dB ramp it plays within 0.2 dB of dB-linear."""
    refs = {"pad": _ref("pad", 4)}
    plan = _plan([_lane(gain_points=[{"beat": 0, "db": 0}, {"beat": 8, "db": -24}])], refs)
    [inp] = _inputs(plan)
    env = inp["envelope"]
    for frame in range(0, 8 * FPQ + 1, FPQ // 7):
        want_db = -24 * frame / (8 * FPQ)
        got_db = 20 * math.log10(compiler._eval_env(env, frame))
        assert abs(got_db - want_db) < 0.2, (frame, got_db, want_db)
    assert compiler._eval_env(env, 4 * FPQ) == round(10 ** (-12 / 20), 6)  # a breakpoint at k = 8


def _block_plan(lanes, treatments, refs, bars=4):
    contract = {"contract_version": "arrangement/0", "project_bpm": 120.0, "sample_rate": 48000,
                "stem_refs": refs,
                "blocks": [{"block_id": "S", "kind": "section", "scene_id": "sc_a", "length_bars": bars,
                            "time_signature": "4/4", "lanes": lanes, "treatments": treatments}],
                "mix": {"stem_gain_db": {}}}
    paths = {h: f"/blobs/{h}" for h in compiler.contract_blob_hashes(contract)}
    return compile_render_plan(contract, paths, WORK)


def _treated(plan):
    return [i for i in _inputs(plan) if "_t" in i["path"].rsplit("/", 1)[-1]]


def test_a_treatment_inside_the_run_follows_its_envelope():
    """D-050/(c): a treatment plays at the lane's level — its own envelope
    (the de-click) × the run's envelope over the treatment's bars."""
    refs = {"pad": _ref("pad", 4)}
    plain = _block_plan([_lane()], [{"stem_ref": "pad", "bar": 2, "type": "reverse_bar"}], refs)
    shaped = _block_plan([_lane(gain_points=[{"beat": 4, "db": 0}, {"beat": 8, "db": -12}])],
                         [{"stem_ref": "pad", "bar": 2, "type": "reverse_bar"}], refs)
    [before] = _treated(plain)
    [after] = _treated(shaped)
    assert before["gain"] == after["gain"]
    for frame in (4 * FPQ + 240, 6 * FPQ, 8 * FPQ - 240):
        want = compiler._eval_env(before["envelope"], frame) * 10 ** (-12 * (frame - 4 * FPQ) / (4 * FPQ) / 20)
        assert abs(compiler._eval_env(after["envelope"], frame) - want) < 0.003, frame
    assert compiler._eval_env(after["envelope"], 4 * FPQ) == 0.0  # the de-click still opens it
    frames = [p["frame"] for p in after["envelope"]]
    assert frames == sorted(frames) and min(frames) >= 4 * FPQ and max(frames) <= 8 * FPQ


def test_a_treatment_outside_every_run_is_untouched():
    refs = {"pad": _ref("pad", 4)}
    lanes = [_lane(exit_bar=3, gain_points=[{"beat": 0, "db": -12}])]
    shaped = _block_plan(lanes, [{"stem_ref": "pad", "bar": 4, "type": "reverse_bar"}], refs)
    plain = _block_plan([_lane(exit_bar=3)], [{"stem_ref": "pad", "bar": 4, "type": "reverse_bar"}], refs)
    assert _treated(shaped) == _treated(plain)


def test_the_run_fade_carries_over_a_carved_bar():
    """With gain_points the fade belongs to the RUN: a treatment on bar 1
    plays the fade's start and the plain audio from bar 2 continues it
    (without, the legacy path restarts nothing and fades nothing)."""
    refs = {"pad": _ref("pad", 4)}
    plan = _block_plan([_lane(fade_in_beats=8.0, fade_in_curve="linear",
                              gain_points=[{"beat": 0, "db": 0}])],
                       [{"stem_ref": "pad", "bar": 1, "type": "reverse_bar"}], refs)
    plain = [i for i in _inputs(plan) if i not in _treated(plan)]
    assert compiler._eval_env(plain[0]["envelope"], 4 * FPQ) == 0.5   # linear fade half way
    assert compiler._eval_env(plain[0]["envelope"], 8 * FPQ) == 1.0
    [treated] = _treated(plan)
    assert compiler._eval_env(treated["envelope"], 2 * FPQ) == 0.25   # de-click 1.0 × fade 0.25


def test_the_envelope_stays_bounded_over_a_long_run():
    """256 gain points over a 64-bar run of a 1-bar loop: every read carries
    only its own slice, so the plan grows with the envelope PLUS the reads,
    not their product."""
    refs = {"pad": _ref("pad", 1)}
    points = [{"beat": b, "db": -24.0 if b % 2 else 0.0} for b in range(256)]
    plan = _plan([_lane(gain_points=points)], refs, bars=64)
    inputs = _inputs(plan)
    assert len(inputs) == 64
    total = sum(len(i["envelope"]) for i in inputs)
    assert total <= 255 * 17 + 2 * 64, total


def test_a_treatment_follows_a_fade_only_run():
    """mgmt (c), D-045: treatments follow the run's fades ALWAYS — gain
    points or not. The treated lane's plain reads take the run model too, so
    the fade continues across the carved bar instead of restarting."""
    refs = {"pad": _ref("pad", 4)}
    plan = _block_plan([_lane(fade_in_beats=8.0, fade_in_curve="linear")],
                       [{"stem_ref": "pad", "bar": 1, "type": "reverse_bar"}], refs)
    [treated] = _treated(plan)
    assert compiler._eval_env(treated["envelope"], 2 * FPQ) == 0.25   # de-click 1.0 × fade 0.25
    plain = [i for i in _inputs(plan) if i not in _treated(plan)]
    assert compiler._eval_env(plain[0]["envelope"], 4 * FPQ) == 0.5   # the same fade, half way
    assert compiler._eval_env(plain[0]["envelope"], 8 * FPQ) == 1.0


def test_an_equal_power_fade_out_reaches_an_additive_treatment():
    refs = {"pad": _ref("pad", 4)}
    lanes = [_lane(fade_out_beats=4.0)]
    plan = _block_plan(lanes, [{"stem_ref": "pad", "bar": 4, "type": "asset_hit",
                                "params": {"content_hash": fake_sha("hit")}}], refs)
    hits = [i for i in _inputs(plan) if "asset_hit" in i["path"] or fake_sha("hit") in i["path"]]
    assert hits and all("envelope" in h for h in hits)
    frame = 14 * FPQ  # half way through the fade-out
    assert abs(compiler._eval_env(hits[0]["envelope"], frame) - math.cos(math.pi / 4)) < 1e-6


def test_a_run_without_fades_or_gain_leaves_treatments_alone():
    refs = {"pad": _ref("pad", 4)}
    plan = _block_plan([_lane()], [{"stem_ref": "pad", "bar": 2, "type": "reverse_bar"}], refs)
    [treated] = _treated(plan)
    assert treated["envelope"] == compiler._declick_env(4 * FPQ, 4 * FPQ, 240)
