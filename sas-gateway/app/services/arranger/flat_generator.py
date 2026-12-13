"""
Phase 0 flat generator: performance-stack order → a Contract v1-SHAPED
document ("arrangement/0") with a naive additive layer build.

Each performance-stack node becomes one `section` block spanning its
repeat_count loops. Layers enter pass-by-pass in role-bucket order (neutral
percussion first, then bass, then harmonic, then color) so the very first
demo already BUILDS layer by layer — the blueprint's layer-as-atomic-unit
rule. A 4-bar `blend` block sits between consecutive different scenes:
outgoing lanes fade out, incoming lanes ride their loop's TAIL bars (so the
next section lands on source bar 1) and fade in.

Fully deterministic — no randomness in Phase 0; the seed is recorded for
contract provenance. The real seeded generator (stages A-G) replaces this in
Phase 3; the renderer/compiler consumes the same block/lane shape either way.

Auto-mix: per-stem gain trims toward role LUFS targets when the manifest
carries freeze-time lufs_i measurements; stems without measurements get 0 dB.
"""
from typing import Any, Dict, List, Optional

BLEND_BARS = 4
FADE_IN_BEATS = 4.0

# Role → additive-build bucket (0 enters first). Neutral groove first, then
# bass, then harmonic bed, then color/lead — mirrors the blueprint's energy
# ladder ordering without the energy model.
_ROLE_BUCKETS = {
    "kicks": 0, "drums": 0, "snares": 0, "hats": 0, "perc": 0, "cymbals": 0,
    "808s": 1, "bass": 1,
    "keys": 2, "chords": 2, "pads": 2, "strings": 2, "plucked": 2,
}
_DEFAULT_BUCKET = 3  # lead/arp/vocals/atmospheres/fx/unknown enter last

# Pre-master role LUFS-I targets (blueprint stage F).
_ROLE_LUFS_TARGETS = {
    "kicks": -13.0, "drums": -14.0, "snares": -15.0, "hats": -19.0,
    "perc": -19.0, "cymbals": -20.0, "808s": -13.0, "bass": -13.0,
    "pads": -19.0, "keys": -17.0, "chords": -18.0, "lead": -15.0,
    "arp": -17.0, "plucked": -17.0, "strings": -18.0, "brass": -16.0,
    "winds": -16.0, "bells": -18.0, "vocals": -14.0, "atmospheres": -22.0,
    "fx": -18.0,
}
_GAIN_TRIM_MIN_DB = -12.0
_GAIN_TRIM_MAX_DB = 6.0


def _bucket_for_role(role: Optional[str]) -> int:
    if not role:
        return _DEFAULT_BUCKET
    return _ROLE_BUCKETS.get(role, _DEFAULT_BUCKET)


def _gain_db_for_stem(stem: Dict[str, Any]) -> float:
    # Artist mix carryover (parity with the brain's computeStemGains): when
    # the desktop shipped an exact starting-mix gain, use it VERBATIM — it
    # replaces the role-LUFS auto-mix and is deliberately unclamped (the
    # artist's proportions are the point; the master chain owns loudness).
    artist_gain = stem.get("artist_gain_db")
    if isinstance(artist_gain, (int, float)) and not isinstance(artist_gain, bool):
        return round(float(artist_gain), 4)
    lufs = stem.get("lufs_i")
    role = stem.get("role")
    if not isinstance(lufs, (int, float)) or role not in _ROLE_LUFS_TARGETS:
        return 0.0
    trim = _ROLE_LUFS_TARGETS[role] - float(lufs)
    return round(max(_GAIN_TRIM_MIN_DB, min(_GAIN_TRIM_MAX_DB, trim)), 4)


def build_flat_contract(
    manifest: Dict[str, Any], bundle_hash: str, seed: int, generator_version: str
) -> Dict[str, Any]:
    """Pure function: validated bundle/0 manifest → arrangement/0 contract."""
    scenes_by_id = {s["scene_id"]: s for s in manifest["scenes"]}
    stack = sorted(manifest["performance_stack"], key=lambda n: n["position"])

    stem_refs: Dict[str, Dict[str, Any]] = {}
    refs_by_scene: Dict[str, List[str]] = {}
    for scene in manifest["scenes"]:
        scene_refs: List[str] = []
        for i, stem in enumerate(scene["stems"]):
            ref = f"s_{scene['scene_id']}_{i}"
            stem_refs[ref] = {
                "content_hash": stem["content_hash"],
                "scene_id": scene["scene_id"],
                "track_id": stem["track_id"],
                "role": stem.get("role"),
                "family": stem.get("family"),
                "bars": scene["bars"],
            }
            # Additive semantic tags ride stem_refs so brain-side remix
            # rerolls of flat drafts keep their meaning (fills stay
            # boundary punctuation, never groove).
            if stem.get("layer_kind") == "fill":
                stem_refs[ref]["layer_kind"] = "fill"
            # J14 run-edge sidecars ride along verbatim: the compiler plays a
            # run's first pass COLD and rings a seam-ending run's TAIL.
            for edge in ("cold", "tail"):
                if isinstance(stem.get(edge), dict):
                    stem_refs[ref][edge] = dict(stem[edge])
            scene_refs.append(ref)
        refs_by_scene[scene["scene_id"]] = scene_refs

    def section_lanes(scene: Dict[str, Any], repeats: int) -> List[Dict[str, Any]]:
        """Additive layer build: bucket b enters at pass floor(b * repeats / 4).
        Fades apply only to MID-section entries — seam fades are the blend
        block's job (double-fading would dip layers the blend just brought in).
        """
        bars = int(scene["bars"])
        lanes = []
        for ref in refs_by_scene[scene["scene_id"]]:
            bucket = _bucket_for_role(stem_refs[ref]["role"])
            enter_pass = (bucket * repeats) // 4 if repeats > 1 else 0
            lanes.append(
                {
                    "stem_ref": ref,
                    "enter_bar": enter_pass * bars + 1,
                    "fade_in_beats": FADE_IN_BEATS if enter_pass > 0 else 0.0,
                }
            )
        return lanes

    blocks: List[Dict[str, Any]] = []
    block_index = 0

    def next_block_id() -> str:
        nonlocal block_index
        block_index += 1
        return f"blk_{block_index:02d}"

    for node_i, node in enumerate(stack):
        scene = scenes_by_id[node["scene_id"]]
        repeats = int(node.get("repeat_count", 1))
        bars = int(scene["bars"])
        lanes = section_lanes(scene, repeats)

        blocks.append(
            {
                "block_id": next_block_id(),
                "kind": "section",
                "scene_id": scene["scene_id"],
                "length_bars": bars * repeats,
                "time_signature": scene.get("time_signature", "4/4"),
                "lanes": lanes,
            }
        )

        # Blend into the next node when the scene changes. Incoming lanes are
        # ONLY the layers playing at the next section's start (enter_bar 1) —
        # blending in a layer that then sits out until a later pass would
        # pop in, vanish, and re-enter.
        if node_i + 1 < len(stack) and stack[node_i + 1]["scene_id"] != node["scene_id"]:
            next_node = stack[node_i + 1]
            to_scene = scenes_by_id[next_node["scene_id"]]
            next_lanes = section_lanes(to_scene, int(next_node.get("repeat_count", 1)))
            incoming = [ln["stem_ref"] for ln in next_lanes if ln["enter_bar"] == 1]
            blend_bars = min(BLEND_BARS, bars, int(to_scene["bars"]))
            blocks.append(
                {
                    "block_id": next_block_id(),
                    "kind": "blend",
                    "from_scene": scene["scene_id"],
                    "to_scene": to_scene["scene_id"],
                    "length_bars": blend_bars,
                    "time_signature": scene.get("time_signature", "4/4"),
                    "lanes": (
                        [{"stem_ref": r, "direction": "out"}
                         for r in refs_by_scene[scene["scene_id"]]]
                        + [{"stem_ref": r, "direction": "in"} for r in incoming]
                    ),
                }
            )

    stem_gain_db = {}
    for scene in manifest["scenes"]:
        for i, stem in enumerate(scene["stems"]):
            stem_gain_db[f"s_{scene['scene_id']}_{i}"] = _gain_db_for_stem(stem)

    return {
        "contract_version": "arrangement/0",
        "bundle_hash": bundle_hash,
        "project_bpm": float(manifest["project"]["bpm"]),
        "sample_rate": int(manifest["project"]["canonical_sample_rate"]),
        "generator": {
            "name": "sas-arranger-flat",
            "version": generator_version,
            "seed": int(seed),
        },
        "stem_refs": stem_refs,
        "blocks": blocks,
        "mix": {
            "stem_gain_db": stem_gain_db,
            "master": {"target_lufs_i": -14.0, "limiter_ceiling_dbfs": -1.0},
        },
    }
