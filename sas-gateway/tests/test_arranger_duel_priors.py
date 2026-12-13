"""Duel priors (P3): feature comparisons, Bradley–Terry, the blob, readback."""
import math

from app.services.arranger import duel_priors as dp


def feats(**kw):
    return {k: (v if isinstance(v, list) else [v]) for k, v in kw.items()}


A = feats(**{"entry|drop": "half_entry", "entry|drop|after:build": "half_entry",
             "unit|sc/grp": "1", "lane|drop": ["aaaa", "bbbb"], "len|drop": "16"})
B = feats(**{"entry|drop": "all_in", "entry|drop|after:build": "all_in",
             "unit|sc/grp": "1", "lane|drop": ["aaaa", "cccc"], "len|drop": "16"})


def test_comparisons_only_on_differing_families():
    comps = dp.comparisons_for(A, B, "a")
    assert ("entry|drop=half_entry", "entry|drop=all_in") in comps
    assert ("entry|drop|after:build=half_entry", "entry|drop|after:build=all_in") in comps
    assert not any(c[0].startswith("unit|") or c[0].startswith("len|") for c in comps)


def test_set_family_diff_uses_complement_items():
    comps = dp.comparisons_for(A, B, "a")
    assert ("lane|drop=bbbb", "lane|drop=~bbbb") in comps       # winner-only lane wins vs its absence
    assert ("lane|drop=~cccc", "lane|drop=cccc") in comps       # loser-only lane loses to its absence
    assert not any("aaaa" in c[0] for c in comps)               # shared lanes never compared


def test_winner_b_flips_direction():
    comps = dp.comparisons_for(A, B, "b")
    assert ("entry|drop=all_in", "entry|drop=half_entry") in comps


def row(i, winner, a, b, session="d1|blk_02", incumbent="a"):
    return dict(id=i, session_key=session, winner=winner, a_features=a, b_features=b, incumbent_side=incumbent)


def test_both_bad_alone_yields_nothing_but_losers_lose_to_next_winner_in_session():
    C = feats(**{"entry|drop": "ladder"})
    only = [row(1, "both_bad", A, B)]
    assert dp.comparisons_from_rows(only) == []
    rows = [row(1, "both_bad", A, B), row(2, "b", A, C, incumbent=None)]
    comps = dp.comparisons_from_rows(rows)
    # decided row: C beat A on entry; pending losers A and B both lose to C
    assert ("entry|drop=ladder", "entry|drop=half_entry") in comps
    assert ("entry|drop=ladder", "entry|drop=all_in") in comps
    # a different session's both_bad never leaks in
    other = rows + [row(3, "both_bad", A, B, session="d9|blk_01")]
    assert dp.comparisons_from_rows(other) == comps


def test_bradley_terry_single_win_is_bounded_and_symmetric():
    s = dp.bradley_terry([("x", "y")])
    assert 0.3 < s["x"] < 0.8 and -0.8 < s["y"] < -0.3
    assert math.isclose(s["x"], -s["y"], abs_tol=1e-6)


def test_bradley_terry_deterministic_and_order_invariant():
    comps = [("x", "y"), ("y", "z"), ("x", "z"), ("x", "y")]
    a = dp.bradley_terry(comps)
    b = dp.bradley_terry(list(reversed(comps)))
    assert a.keys() == b.keys() and all(math.isclose(a[k], b[k], abs_tol=1e-9) for k in a)
    assert a["x"] > a["y"] > a["z"]


def test_compute_priors_none_without_decided_rows_and_hash_stable():
    assert dp.compute_priors([]) is None
    assert dp.compute_priors([row(1, "both_bad", A, B)]) is None
    rows = [row(1, "a", A, B), row(2, "a", A, B)]
    p1, p2 = dp.compute_priors(rows), dp.compute_priors(list(rows))
    assert p1 == p2 and p1["v"] == 1 and p1["n_events"] == 2
    assert p1["entry"]["drop"]["half_entry"]["s"] > 0 > p1["entry"]["drop"]["all_in"]["s"]
    assert p1["entry"]["drop|after:build"]["half_entry"]["n"] == 2
    # complement items folded: lanes appear as plain values with signed s
    assert p1["lane"]["drop"]["bbbb"]["s"] > 0 > p1["lane"]["drop"]["cccc"]["s"]
    assert "~bbbb" not in p1["lane"]["drop"]
    assert "unit" not in p1 and "len" not in p1          # never differed → no opinion
    assert len(p1["hash"]) == 16
    # a different outcome → a different hash
    assert dp.compute_priors([row(1, "b", A, B)])["hash"] != p1["hash"]


def test_strengths_are_clipped():
    rows = [row(i, "a", A, B) for i in range(1, 60)]
    p = dp.compute_priors(rows)
    assert p["entry"]["drop"]["half_entry"]["s"] <= dp.CLIP


def test_streak_counts_incumbent_wins_only():
    rows = [row(1, "a", A, B), row(2, "a", A, B), row(3, "b", A, B), row(4, "a", B, A), row(5, "a", B, A)]
    assert dp.streak(rows) == 2
    assert dp.streak(rows + [row(6, "both_bad", A, B)]) == 0
    assert dp.streak(rows + [row(6, None, A, B)]) == 2               # unresolved doesn't count
    assert dp.streak([row(1, "b", A, B, incumbent=None)]) == 0        # no incumbent → no streak


def test_highlights_and_prior_lines_are_capped_and_readable():
    rows = [row(1, "a", A, B), row(2, "a", A, B)]
    p = dp.compute_priors(rows)
    hs = dp.highlights(p, limit=2)
    assert len(hs) == 2 and all(h["s"] > 0 for h in hs)
    lines = dp.prior_lines(p, limit=1)
    assert len(lines) == 1 and lines[0].startswith("In this project, for ") and "section duels" in lines[0]
