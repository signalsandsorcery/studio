"""
Freshness: diff a project snapshot (metadata heartbeat, blueprint §7) against
the latest sealed bundle, per layer.

The snapshot carries per-track render-recipe hashes computed DB-side on the
desktop (no rendering); bundles pushed by Phase 1 clients carry the same
recipe_hash per stem. Matching key is (scene_id, track_id) — recipe hashes are
the content version, ids are the identity (blueprint §10).

States:
  never_pushed — no sealed bundle exists
  unknown      — a bundle exists but carries no recipe hashes (legacy push),
                 or no snapshot has been posted yet
  in_sync      — every unmuted snapshot layer matches the bundle
  stale        — at least one layer changed/added/removed since the push
"""
from typing import Any, Dict, List, Optional, Tuple

LayerKey = Tuple[str, str]


def _snapshot_layers(payload: Dict[str, Any]) -> Dict[LayerKey, Dict[str, Any]]:
    layers: Dict[LayerKey, Dict[str, Any]] = {}
    for scene in payload.get("scenes", []) or []:
        scene_id = scene.get("scene_id")
        if not isinstance(scene_id, str):
            continue
        for track in scene.get("tracks", []) or []:
            if not isinstance(track, dict) or track.get("muted"):
                continue  # muted layers don't ship in bundles — not staleness
            track_id = track.get("track_id")
            recipe = track.get("recipe_hash")
            if isinstance(track_id, str) and isinstance(recipe, str):
                layers[(scene_id, track_id)] = {
                    "recipe_hash": recipe,
                    "name": track.get("name"),
                    # Mix carryover (2026-08-12): fader/pan/bus digest — the
                    # sound half is recipe_hash, the level half is this.
                    "mix_hash": track.get("mix_hash"),
                }
    return layers


def _bundle_layers(manifest: Dict[str, Any]) -> Dict[LayerKey, Dict[str, Any]]:
    layers: Dict[LayerKey, Dict[str, Any]] = {}
    for scene in manifest.get("scenes", []) or []:
        scene_id = scene.get("scene_id")
        if not isinstance(scene_id, str):
            continue
        for stem in scene.get("stems", []) or []:
            if not isinstance(stem, dict):
                continue
            track_id = stem.get("track_id")
            if isinstance(track_id, str):
                layers[(scene_id, track_id)] = {
                    "recipe_hash": stem.get("recipe_hash"),
                    "name": stem.get("name"),
                    "mix_hash": stem.get("mix_hash"),
                }
    return layers


def _layer(key: LayerKey, info: Dict[str, Any]) -> Dict[str, Any]:
    return {"scene_id": key[0], "track_id": key[1], "name": info.get("name")}


def compute_freshness(
    snapshot_payload: Optional[Dict[str, Any]],
    bundle_manifest: Optional[Dict[str, Any]],
    last_sealed_at: Optional[str],
) -> Dict[str, Any]:
    empty: List[Dict[str, Any]] = []
    if bundle_manifest is None:
        return {"state": "never_pushed", "changed": empty, "added": empty,
                "removed": empty, "last_sealed_at": None}

    bundle = _bundle_layers(bundle_manifest)
    if not any(v["recipe_hash"] for v in bundle.values()):
        # Legacy bundle (pushed before recipe hashes existed) — honest unknown.
        return {"state": "unknown", "changed": empty, "added": empty,
                "removed": empty, "last_sealed_at": last_sealed_at}
    if snapshot_payload is None:
        return {"state": "unknown", "changed": empty, "added": empty,
                "removed": empty, "last_sealed_at": last_sealed_at}

    snapshot = _snapshot_layers(snapshot_payload)
    changed: List[Dict[str, Any]] = []
    for k in sorted(snapshot.keys() & bundle.keys()):
        recipe_changed = (
            bundle[k]["recipe_hash"] is not None
            and snapshot[k]["recipe_hash"] != bundle[k]["recipe_hash"]
        )
        # Mix carryover (2026-08-12): a fader/pan/bus edit flips the mix
        # digest without touching the recipe. Compared only when BOTH sides
        # carry it (legacy bundles/snapshots omit it — no false staleness).
        mix_changed = (
            isinstance(snapshot[k].get("mix_hash"), str)
            and isinstance(bundle[k].get("mix_hash"), str)
            and snapshot[k]["mix_hash"] != bundle[k]["mix_hash"]
        )
        if recipe_changed or mix_changed:
            entry = _layer(k, snapshot[k])
            if mix_changed and not recipe_changed:
                # Level-only: the re-push is metadata-only (stems cache-hit).
                entry["mix_only"] = True
            changed.append(entry)
    added = [_layer(k, snapshot[k]) for k in sorted(snapshot.keys() - bundle.keys())]
    removed = [_layer(k, bundle[k]) for k in sorted(bundle.keys() - snapshot.keys())]

    state = "in_sync" if not (changed or added or removed) else "stale"
    return {"state": state, "changed": changed, "added": added,
            "removed": removed, "last_sealed_at": last_sealed_at}
