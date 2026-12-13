"""
Contract/manifest canonicalization, hashing, and Phase 0 manifest validation.

Canonical JSON: sorted keys, minimal separators, UTF-8 — the same function on
both sides of the wire (the desktop push client mirrors it), so
bundle_hash/contract_hash are reproducible everywhere.

Manifest schema "bundle/0" (Phase 0 — per-layer stems + minimal metadata;
"bundle/1" in Phase 1 adds the full dropped-metadata list):

{
  "manifest_version": "bundle/0",
  "project": {"title": str?, "bpm": float, "canonical_sample_rate": int,
              "time_signature": "N/D"?},
  "files": [{"sha256": hex64, "size_bytes": int>0, "logical_path": str,
             "kind": "stem"|"midi"|"asset"|"scene_mixdown"}],
  "scenes": [{"scene_id": str, "name": str, "position": int, "bars": int,
              "time_signature": "N/D",
              "stems": [{"content_hash": hex64 (must exist in files),
                         "track_id": str, "name": str?, "role": str?,
                         "family": "neutral"|"harmonic"?, "volume": float?,
                         "pan": float?, "lufs_i": float?,
                         "artist_gain_db": float?, "mix_hash": str?,
                         "asset_kind": "hit"|"riser"|"shot"?,
                         "asset": {"sample_name": str?}?,
                         "alt_group_id": str?, "alt_group_order": int>=0?,
                         "layer_kind": "fill"?}]}],
  "performance_stack": [{"position": int, "scene_id": str,
                         "repeat_count": int>=1}]
}
"""
import hashlib
import json
import re
from typing import Any, Dict, List

GENERATOR_VERSION = "flat-0.1.0"
CONTRACT_VERSION_PHASE0 = "arrangement/0"
MANIFEST_VERSION_PHASE0 = "bundle/0"

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_ALLOWED_FILE_KINDS = {"stem", "midi", "asset", "scene_mixdown"}
_ALLOWED_SCENE_BARS = {2, 4, 8, 16}


# S-172 (P1): every id a user controls must be filesystem-safe — the render
# worker's work files are named from them. Every id the desktop or the arranger
# mints (UUIDs, `t_…`/`sc_…`/`blk_NN`/`<id>:i<n>` templates) fits; the longest
# real one is ~45 chars (survey 2026-10-02).
SAFE_ID_MAX = 128
_SAFE_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,%d}$" % SAFE_ID_MAX)
SAFE_ID_RULE = f"1-{SAFE_ID_MAX} of [A-Za-z0-9_.:-], never '..'"


def is_safe_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_SAFE_ID.match(value)) and ".." not in value


# S-385 (contract 0.14.0): a desktop lowering's pickup bars lead the contract
# as a section block with this id (the package's PICKUP_BLOCK_ID). It is never
# a generator block id (blk_NN) nor a desktop instance id (those carry a
# colon). It is derived from the first section, not a section of its own:
# cloud AI flows carry it as-is and never remix or duel it.
PICKUP_BLOCK_ID = "pickup"


def is_pickup_block(block: Any) -> bool:
    return isinstance(block, dict) and block.get("block_id") == PICKUP_BLOCK_ID


COMPOSER_SILENCE_REASONS = ("muted", "solo", "bus")
COMPOSER_SILENCED_MAX = 1024


class ManifestError(ValueError):
    """Raised when a pushed manifest fails structural validation."""


def canonical_json(obj: Any) -> str:
    """Deterministic JSON serialization (JCS-style: sorted keys, no spaces)."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_of(obj: Any) -> str:
    return hashlib.sha256(canonical_json(obj).encode("utf-8")).hexdigest()


def _require(cond: bool, msg: str) -> None:
    if not cond:
        raise ManifestError(msg)


def validate_manifest(manifest: Dict[str, Any]) -> None:
    """Structural validation of a bundle/0 manifest. Raises ManifestError."""
    _require(isinstance(manifest, dict), "manifest must be an object")
    _require(
        manifest.get("manifest_version") == MANIFEST_VERSION_PHASE0,
        f"manifest_version must be '{MANIFEST_VERSION_PHASE0}'",
    )

    project = manifest.get("project")
    _require(isinstance(project, dict), "project must be an object")
    bpm = project.get("bpm")
    _require(isinstance(bpm, (int, float)) and 20 <= float(bpm) <= 400,
             "project.bpm must be a number in [20, 400]")
    sr = project.get("canonical_sample_rate")
    _require(isinstance(sr, int) and 8000 <= sr <= 192000,
             "project.canonical_sample_rate must be an integer in [8000, 192000]")

    files = manifest.get("files")
    _require(isinstance(files, list) and len(files) > 0, "files must be a non-empty array")
    seen_paths: set = set()
    file_hashes: set = set()
    for i, f in enumerate(files):
        _require(isinstance(f, dict), f"files[{i}] must be an object")
        sha = f.get("sha256")
        _require(isinstance(sha, str) and bool(_HEX64.match(sha)),
                 f"files[{i}].sha256 must be 64 lowercase hex chars")
        size = f.get("size_bytes")
        _require(isinstance(size, int) and size > 0,
                 f"files[{i}].size_bytes must be a positive integer")
        path = f.get("logical_path")
        _require(isinstance(path, str) and 0 < len(path) <= 1000,
                 f"files[{i}].logical_path must be a non-empty string")
        _require(path not in seen_paths, f"duplicate logical_path: {path}")
        seen_paths.add(path)
        _require(f.get("kind") in _ALLOWED_FILE_KINDS,
                 f"files[{i}].kind must be one of {sorted(_ALLOWED_FILE_KINDS)}")
        file_hashes.add(sha)

    scenes = manifest.get("scenes")
    _require(isinstance(scenes, list) and len(scenes) > 0, "scenes must be a non-empty array")
    scene_ids: set = set()
    for i, s in enumerate(scenes):
        _require(isinstance(s, dict), f"scenes[{i}] must be an object")
        sid = s.get("scene_id")
        _require(isinstance(sid, str) and sid, f"scenes[{i}].scene_id is required")
        _require(is_safe_id(sid), f"scenes[{i}].scene_id must be {SAFE_ID_RULE}")
        _require(sid not in scene_ids, f"duplicate scene_id: {sid}")
        scene_ids.add(sid)
        _require(s.get("bars") in _ALLOWED_SCENE_BARS,
                 f"scenes[{i}].bars must be one of {sorted(_ALLOWED_SCENE_BARS)}")
        stems = s.get("stems")
        _require(isinstance(stems, list) and len(stems) > 0,
                 f"scenes[{i}].stems must be a non-empty array")
        for j, stem in enumerate(stems):
            _require(isinstance(stem, dict), f"scenes[{i}].stems[{j}] must be an object")
            ch = stem.get("content_hash")
            _require(isinstance(ch, str) and ch in file_hashes,
                     f"scenes[{i}].stems[{j}].content_hash must reference a manifest file")
            _require(isinstance(stem.get("track_id"), str) and stem.get("track_id"),
                     f"scenes[{i}].stems[{j}].track_id is required")
            _require(is_safe_id(stem["track_id"]),
                     f"scenes[{i}].stems[{j}].track_id must be {SAFE_ID_RULE}")
            # Artist mix carryover (additive, bundle/0-compatible): the exact
            # per-stem dB offset reproducing the artist's local mix from the
            # bit-honest stem (-trim + fader dB + bus dB). The brain uses it
            # verbatim as the starting stem_gain_db. Absent on legacy bundles.
            artist_gain_db = stem.get("artist_gain_db")
            if artist_gain_db is not None:
                _require(isinstance(artist_gain_db, (int, float))
                         and not isinstance(artist_gain_db, bool)
                         and -96.0 <= float(artist_gain_db) <= 24.0,
                         f"scenes[{i}].stems[{j}].artist_gain_db must be a float in [-96, 24]")
            # Seal-time mix digest (additive): diffed against the snapshot's
            # per-track mix_hash by the freshness endpoint.
            mix_hash = stem.get("mix_hash")
            if mix_hash is not None:
                _require(isinstance(mix_hash, str) and mix_hash,
                         f"scenes[{i}].stems[{j}].mix_hash must be a non-empty string")
            # Mix-asset tagging (additive, bundle/0-compatible): optional
            # asset_kind + asset metadata on stems pushed by the mix-assets
            # panel. Absent on ordinary layers.
            asset_kind = stem.get("asset_kind")
            if asset_kind is not None:
                _require(asset_kind in ("hit", "riser", "shot"),
                         f"scenes[{i}].stems[{j}].asset_kind must be hit|riser|shot")
            # Alt-track groups (additive, bundle/0-compatible): stems sharing
            # an alt_group_id are interchangeable ALTERNATIVES of one part —
            # the brain plays exactly one per bar and alternates WHICH one
            # across sections. Absent on ordinary layers.
            alt_group_id = stem.get("alt_group_id")
            if alt_group_id is not None:
                _require(isinstance(alt_group_id, str) and alt_group_id,
                         f"scenes[{i}].stems[{j}].alt_group_id must be a non-empty string")
            alt_group_order = stem.get("alt_group_order")
            if alt_group_order is not None:
                _require(isinstance(alt_group_order, int)
                         and not isinstance(alt_group_order, bool)
                         and alt_group_order >= 0,
                         f"scenes[{i}].stems[{j}].alt_group_order must be an int >= 0")
            # Layer-kind tagging (additive, bundle/0-compatible): 'fill'
            # marks a rotating drum fill — audio only in the loop's final
            # bars; the brain places it approaching section boundaries and
            # never reads it as groove foundation. Absent on ordinary layers.
            layer_kind = stem.get("layer_kind")
            if layer_kind is not None:
                _require(layer_kind == "fill",
                         f"scenes[{i}].stems[{j}].layer_kind must be fill")
            # J14 run-edge sidecars (additive, bundle/0-compatible; S-064):
            # when present, content_hash is the CYCLIC render and these are
            # the COLD first pass (same frames) and the TAIL decay (≤ 8 s) —
            # the contract's StemSidecar shape, copied verbatim onto
            # StemRef.cold / .tail. Both blobs are ordinary `files` entries.
            for edge, max_seconds in (("cold", 3600.0), ("tail", 10.0)):
                side = stem.get(edge)
                if side is None:
                    continue
                where = f"scenes[{i}].stems[{j}].{edge}"
                _require(isinstance(side, dict), f"{where} must be an object")
                _require(side.get("content_hash") in file_hashes,
                         f"{where}.content_hash must reference a manifest file")
                frames = side.get("frames")
                _require(isinstance(frames, int) and not isinstance(frames, bool)
                         and 0 < frames <= max_seconds * sr,
                         f"{where}.frames must be an integer in [1, {max_seconds:g} s of audio]")
            asset_meta = stem.get("asset")
            if asset_meta is not None:
                _require(isinstance(asset_meta, dict),
                         f"scenes[{i}].stems[{j}].asset must be an object")
                sample_name = asset_meta.get("sample_name")
                if sample_name is not None:
                    _require(isinstance(sample_name, str),
                             f"scenes[{i}].stems[{j}].asset.sample_name must be a string")

    stack = manifest.get("performance_stack")
    _require(isinstance(stack, list) and len(stack) > 0,
             "performance_stack must be a non-empty array")
    for i, node in enumerate(stack):
        _require(isinstance(node, dict), f"performance_stack[{i}] must be an object")
        _require(node.get("scene_id") in scene_ids,
                 f"performance_stack[{i}].scene_id must reference a scene")
        rc = node.get("repeat_count", 1)
        _require(isinstance(rc, int) and 1 <= rc <= 16,
                 f"performance_stack[{i}].repeat_count must be an integer in [1, 16]")

    # S-198 (D-072): the desktop composer's own silence, additive and
    # bundle/0-compatible. Shape is strict; an id that is not a track of this
    # manifest is IGNORED downstream (desktop_catalog.composer_silenced), never
    # refused — the desktop drops DB-muted layers from the bundle, so refusing
    # its full composerSilence() map would wedge its seal.
    silenced = manifest.get("composer_silenced")
    if silenced is not None:
        _require(isinstance(silenced, dict), "composer_silenced must be an object {track_id: reason}")
        _require(len(silenced) <= COMPOSER_SILENCED_MAX,
                 f"composer_silenced holds at most {COMPOSER_SILENCED_MAX} tracks")
        for track_id, reason in silenced.items():
            _require(is_safe_id(track_id), f"composer_silenced: a track id must be {SAFE_ID_RULE}")
            _require(reason in COMPOSER_SILENCE_REASONS,
                     f"composer_silenced[{track_id}]: the reason must be one of "
                     f"{', '.join(COMPOSER_SILENCE_REASONS)}")


def manifest_total_bytes(manifest: Dict[str, Any]) -> int:
    return sum(int(f["size_bytes"]) for f in manifest["files"])


def manifest_files(manifest: Dict[str, Any]) -> List[Dict[str, Any]]:
    return list(manifest["files"])
