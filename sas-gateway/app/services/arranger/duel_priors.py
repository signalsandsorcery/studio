"""Duel priors — what Steve's A/B picks add up to (Section Duels, P3).

Pure functions over duel rows (see Duel model / duel_service). Recipes are
never scored as wholes: two challengers are almost always unique, so the
Bradley–Terry items are FEATURES (entry mode for a form role, the alt unit
of a group in a scene, a lane's presence, a treatment type …) and a duel
becomes pairwise comparisons only on the features that DIFFER between A
and B. Features are emitted twice — unconditioned and conditioned on the
previous section's form role ("after:build") — so "X after Y" is learned
without a standalone neighbour item (both sides share the lead-in, so a bare
neighbour feature could never differ).

Rules baked in (docs: plan "Section Duels"):
  * a pick is a strong signal — every decided row counts, n=1 included;
  * both_bad rows emit nothing themselves; both recipes lose to the SAME
    session's next decided winner; a session ending on both_bad is silence;
  * skip is never a row;
  * deterministic: sorted items, sorted comparisons, fixed iteration order,
    a strength-1 anchor so one win yields s ≈ +0.5 (never explodes).

Output: one small per-project blob the brain reads (priors.ts), plus the
readback shapes the SPA shows ("settled", "what's winning for drops").
"""
from __future__ import annotations

import hashlib
import json
import math
from collections import defaultdict
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple

SET_FAMILIES: Tuple[str, ...] = ("lane|", "lane_enter|", "treat|")
"""Families whose value is a SET (diffs use complement items `fam=~v`)."""

EXPORTED_FAMILIES: Tuple[str, ...] = ("entry", "unit", "lane", "treat", "len")
"""Families exported to the brain blob (roles/lane_enter stay readback-only)."""

CLIP = 3.0
SETTLE_WINS = 3

Comparison = Tuple[str, str]  # (winner_item, loser_item)
Features = Dict[str, List[str]]


# --------------------------------------------------------------------------- #
# Features
# --------------------------------------------------------------------------- #

def _as_list(value: Any) -> List[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return sorted(str(v) for v in value)
    return [str(value)]


def normalize_features(raw: Optional[Mapping[str, Any]]) -> Features:
    """Coerce a stored a_features/b_features blob into {family: [values]}."""
    out: Features = {}
    for family, value in (raw or {}).items():
        values = _as_list(value)
        if values:
            out[str(family)] = values
    return out


def _is_set_family(family: str) -> bool:
    return family.startswith(SET_FAMILIES)


def comparisons_for(a: Mapping[str, Any], b: Mapping[str, Any], winner: str) -> List[Comparison]:
    """Pairwise feature comparisons implied by one decided duel — only on the
    families that differ between the two recipes."""
    fa, fb = normalize_features(a), normalize_features(b)
    w, l = (fa, fb) if winner == "a" else (fb, fa)
    out: List[Comparison] = []
    for fam in sorted(set(w) | set(l)):
        wv, lv = set(w.get(fam, [])), set(l.get(fam, []))
        if wv == lv:
            continue
        if _is_set_family(fam):
            out += [(f"{fam}={v}", f"{fam}=~{v}") for v in sorted(wv - lv)]
            out += [(f"{fam}=~{v}", f"{fam}={v}") for v in sorted(lv - wv)]
        else:
            out += [(f"{fam}={x}", f"{fam}={y}") for x in sorted(wv) for y in sorted(lv)]
    return out


def comparisons_from_rows(rows: Sequence[Mapping[str, Any]]) -> List[Comparison]:
    """Rows: dicts with keys session_key (draft_id|block_id), id (or created
    order), winner, a_features, b_features. Ordered per session by id."""
    by_session: Dict[str, List[Mapping[str, Any]]] = defaultdict(list)
    for row in rows:
        by_session[str(row.get("session_key"))].append(row)
    out: List[Comparison] = []
    for key in sorted(by_session):
        pending: List[Mapping[str, Any]] = []  # both_bad losers awaiting a winner
        for row in sorted(by_session[key], key=lambda r: int(r.get("id") or 0)):
            winner = row.get("winner")
            if winner == "both_bad":
                pending.append(row.get("a_features") or {})
                pending.append(row.get("b_features") or {})
                continue
            if winner not in ("a", "b"):
                continue
            out += comparisons_for(row.get("a_features") or {}, row.get("b_features") or {}, winner)
            champion = (row.get("a_features") if winner == "a" else row.get("b_features")) or {}
            for loser in pending:
                out += comparisons_for(champion, loser, "a")
            pending = []
    return out


# --------------------------------------------------------------------------- #
# Bradley–Terry (MM iterative scaling, Hunter 2004) with a strength-1 anchor
# --------------------------------------------------------------------------- #

def bradley_terry(comps: Sequence[Comparison], prior: float = 1.0, iters: int = 200,
                  tol: float = 1e-9) -> Dict[str, float]:
    """Log-strengths per item. `prior` pseudo-games against a fixed anchor of
    strength 1 keep n=1 bounded (one win, no loss → s ≈ +0.5)."""
    items = sorted({x for c in comps for x in c})
    if not items:
        return {}
    wins: Dict[str, float] = {i: prior for i in items}
    games: Dict[Tuple[str, str], float] = defaultdict(float)
    for w, l in comps:
        wins[w] += 1.0
        games[(w, l) if w < l else (l, w)] += 1.0
    ordered_games = sorted(games.items())  # order-invariant float accumulation
    p: Dict[str, float] = {i: 1.0 for i in items}
    for _ in range(iters):
        nxt: Dict[str, float] = {}
        for i in items:
            den = 2.0 * prior / (p[i] + 1.0)
            for (x, y), g in ordered_games:
                if i == x:
                    den += g / (p[i] + p[y])
                elif i == y:
                    den += g / (p[i] + p[x])
            nxt[i] = wins[i] / den if den > 0 else p[i]
        delta = max(abs(nxt[i] - p[i]) for i in items)
        p = nxt
        if delta < tol:
            break
    return {i: math.log(p[i]) for i in items}


def games_played(comps: Sequence[Comparison]) -> Dict[str, int]:
    n: Dict[str, int] = defaultdict(int)
    for w, l in comps:
        n[w] += 1
        n[l] += 1
    return dict(n)


# --------------------------------------------------------------------------- #
# The blob
# --------------------------------------------------------------------------- #

def _split_item(item: str) -> Tuple[str, str]:
    fam, _, value = item.partition("=")
    return fam, value


def compute_priors(rows: Sequence[Mapping[str, Any]]) -> Optional[Dict[str, Any]]:
    """{v, hash, n_events, entry, unit, lane, treat, len} or None when no
    decided rows exist (⇒ the brain payload omits priors ⇒ today's bytes)."""
    decided = [r for r in rows if r.get("winner") in ("a", "b")]
    if not decided:
        return None
    comps = comparisons_from_rows(rows)
    if not comps:
        return None
    scores = bradley_terry(comps)
    n_of = games_played(comps)
    tables: Dict[str, Dict[str, Dict[str, Dict[str, Any]]]] = {f: {} for f in EXPORTED_FAMILIES}
    # Fold complement items (fam=~v) into their value: s = (s_v - s_~v) / 2.
    for item, s in scores.items():
        fam, value = _split_item(item)
        kind, _, context = fam.partition("|")
        if kind not in tables or value.startswith("~"):
            continue
        comp = scores.get(f"{fam}=~{value}")
        strength = (s - comp) / 2.0 if comp is not None else s
        strength = max(-CLIP, min(CLIP, strength))
        n = n_of.get(item, 0) + (n_of.get(f"{fam}=~{value}", 0) if comp is not None else 0)
        if n < 1:
            continue
        tables[kind].setdefault(context, {})[value] = {"s": round(strength, 4), "n": n}
    blob: Dict[str, Any] = {"v": 1, "n_events": len(decided)}
    for kind in EXPORTED_FAMILIES:
        if tables[kind]:
            blob[kind] = tables[kind]
    blob["hash"] = hashlib.sha256(
        json.dumps({k: v for k, v in blob.items() if k != "hash"}, sort_keys=True).encode()
    ).hexdigest()[:16]
    return blob


# --------------------------------------------------------------------------- #
# Readback
# --------------------------------------------------------------------------- #

def streak(rows: Sequence[Mapping[str, Any]]) -> int:
    """Trailing count of rows where the incumbent held (winner == incumbent
    side). A both_bad or a challenger win resets; unresolved rows don't count."""
    count = 0
    for row in sorted((r for r in rows if r.get("winner")), key=lambda r: int(r.get("id") or 0), reverse=True):
        if row.get("winner") == "both_bad":
            break
        if row.get("incumbent_side") and row.get("winner") == row.get("incumbent_side"):
            count += 1
            continue
        break
    return count


def _describe(kind: str, context: str, best: str, s: float, n: int) -> str:
    role, _, after = context.partition("|after:")
    where = f'"{role}" sections' + (f' after "{after}"' if after else "")
    if kind == "entry":
        return f"for {where}, {best} entrances win in section duels ({n} games, s={s:+.2f})"
    if kind == "unit":
        scene, _, group = context.partition("/")
        return f"for {where}, alternative #{best} of {group} wins in section duels ({n} games, s={s:+.2f})"
    if kind == "treat":
        return f"for {where}, {best} treatments win in section duels ({n} games, s={s:+.2f})"
    if kind == "len":
        return f"for {where}, {best}-bar lengths win in section duels ({n} games, s={s:+.2f})"
    return f"for {where}, {best} wins in section duels ({n} games, s={s:+.2f})"


def highlights(priors: Optional[Mapping[str, Any]], limit: int = 5) -> List[Dict[str, Any]]:
    """Top items by s·min(n,5): the lines the SPA/LLM prompt show."""
    if not priors:
        return []
    items: List[Dict[str, Any]] = []
    for kind in EXPORTED_FAMILIES:
        for context, cells in (priors.get(kind) or {}).items():
            best = max(cells.items(), key=lambda kv: (kv[1]["s"], kv[1]["n"], kv[0]))
            value, cell = best
            if cell["s"] <= 0:
                continue
            items.append({
                "family": kind, "context": context, "best": value,
                "s": cell["s"], "n": cell["n"],
                "text": _describe(kind, context, value, cell["s"], cell["n"]),
            })
    items.sort(key=lambda h: (-(h["s"] * min(h["n"], 5)), h["family"], h["context"]))
    return items[:limit]


def prior_lines(priors: Optional[Mapping[str, Any]], limit: int = 4) -> List[str]:
    """Prompt lines for the LLM path (appended to FEEDBACK so far)."""
    return [f"In this project, {h['text']}." for h in highlights(priors, limit)]


# --------------------------------------------------------------------------- #
# DB-facing (thin): rows → dicts → blob / readback
# --------------------------------------------------------------------------- #

def row_dicts(duels: Iterable[Any]) -> List[Dict[str, Any]]:
    """ORM Duel rows → the plain dicts the pure functions consume. The
    session key is (draft, block): a draft is immutable, so that pair IS a
    session; `id` ordering is replaced by created_at ordinal (uuid pks)."""
    ordered = sorted(duels, key=lambda d: (d.created_at, str(d.id)))
    out: List[Dict[str, Any]] = []
    for i, d in enumerate(ordered, start=1):
        out.append({
            "id": i,
            "duel_id": str(d.id),
            "session_key": f"{d.draft_id}|{d.block_id}",
            "section_key": d.section_key,
            "winner": d.winner,
            "incumbent_side": d.incumbent_side,
            "a_features": d.a_features or {},
            "b_features": d.b_features or {},
            "a_hash": d.a_hash,
            "b_hash": d.b_hash,
            "created_at": d.created_at,
        })
    return out


def rows_for_project(db: Any, project_id: Any) -> List[Dict[str, Any]]:
    from app.models.arranger import Duel  # local import: keep this module importable without the ORM
    duels = db.query(Duel).filter(Duel.project_id == project_id).all()
    return row_dicts(duels)


def load_priors(db: Any, project_id: Any) -> Optional[Dict[str, Any]]:
    """The blob for the brain payload — None when the project has no decided
    duels, so callers omit the key and the brain stays byte-identical."""
    return compute_priors(rows_for_project(db, project_id))


def sections_readback(rows: Sequence[Mapping[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Per section_key: how far the king-of-the-hill got, latest session."""
    by_section: Dict[str, List[Mapping[str, Any]]] = defaultdict(list)
    for row in rows:
        by_section[str(row.get("section_key"))].append(row)
    out: Dict[str, Dict[str, Any]] = {}
    for key, section_rows in by_section.items():
        decided = [r for r in section_rows if r.get("winner")]
        latest_session = max((str(r.get("session_key")) for r in section_rows), key=lambda k: max(
            int(r.get("id") or 0) for r in section_rows if str(r.get("session_key")) == k))
        session_rows = [r for r in section_rows if str(r.get("session_key")) == latest_session]
        champion: Optional[str] = None
        for r in sorted((x for x in session_rows if x.get("winner") in ("a", "b")), key=lambda x: int(x.get("id") or 0)):
            champion = r.get("a_hash") if r.get("winner") == "a" else r.get("b_hash")
        last = max((r.get("created_at") for r in section_rows if r.get("created_at")), default=None)
        s = streak(session_rows)
        out[key] = {
            "duels": len(decided),
            "streak": s,
            "settled": s >= SETTLE_WINS,
            "champion_hash": champion,
            "last_at": last.isoformat() if hasattr(last, "isoformat") else last,
        }
    return out


def readback(db: Any, project_id: Any) -> Dict[str, Any]:
    rows = rows_for_project(db, project_id)
    priors = compute_priors(rows)
    return {
        "project_id": str(project_id),
        "n_events": sum(1 for r in rows if r.get("winner") in ("a", "b")),
        "priors": priors,
        "sections": sections_readback(rows),
        "highlights": highlights(priors),
    }
