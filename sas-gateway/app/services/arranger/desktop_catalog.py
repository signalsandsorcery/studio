"""
The Local Arranger's cloud half (S-064): what the gateway knows about a
desktop composition comes from its pushed bundle manifest.

- catalog_from_manifest: the contract package's SceneCatalog — scenes
  {id, name, loopBars, meter} in scene-list order, and every pushed stem as a
  track {id, homeSceneId, role, name, stemRef[, assetKind]}. A track is in the catalog iff
  its stem is in a sealed bundle, which is exactly "stems before ops".
- contract_opts_from_manifest: the per-stem facts the package's toContract
  needs to turn a lowering into a renderable arrangement/0 contract (content
  hashes, labels, the J14 cold/tail sidecars when pushed, and the preview's
  mix: the push's artist_gain_db + pan). The contract itself is built by the
  PACKAGE (contract_cli), never re-implemented here.
- finish_contract: stamps the gateway-side provenance (`plan`) on it.
"""
from typing import Any, Dict, List, Optional

MASTER_DEFAULTS = {"target_lufs_i": -14.0, "limiter_ceiling_dbfs": -1.0}


def _scenes_in_order(manifest: Dict[str, Any]) -> List[Dict[str, Any]]:
    scenes = list(manifest.get("scenes") or [])
    return sorted(scenes, key=lambda s: (s.get("position", 0), s.get("scene_id", "")))


def composer_silenced(manifest: Dict[str, Any]) -> Dict[str, str]:
    """S-198: {track_id: reason} the desktop composer silences — only ids
    that are tracks of this manifest (a stemless id has nothing to silence)."""
    raw = manifest.get("composer_silenced")
    if not isinstance(raw, dict) or not raw:
        return {}
    tracks = {stem.get("track_id") for scene in manifest.get("scenes") or []
              for stem in scene.get("stems") or []}
    return {t: r for t, r in raw.items() if t in tracks}


def catalog_from_manifest(manifest: Dict[str, Any]) -> Dict[str, Any]:
    silenced = composer_silenced(manifest)
    scenes, tracks, seen = [], [], set()
    for scene in _scenes_in_order(manifest):
        scenes.append({
            "id": scene["scene_id"],
            "name": scene.get("name") or scene["scene_id"],
            "loopBars": int(scene["bars"]),
            "meter": scene.get("time_signature") or "4/4",
        })
        for stem in scene.get("stems") or []:
            track_id = stem["track_id"]
            if track_id in seen:
                continue  # a track has ONE home scene; a duplicate row is ignored
            seen.add(track_id)
            track = {
                "id": track_id,
                "homeSceneId": scene["scene_id"],
                "role": stem.get("role"),
                "name": stem.get("name"),
                "stemRef": track_id,
            }
            # S-079: a mix-assets palette stem (the editor places it as an
            # asset hit / riser / shot). Absent on ordinary layers.
            if stem.get("asset_kind") in ("hit", "riser", "shot"):
                track["assetKind"] = stem["asset_kind"]
            # S-198: silenced in the desktop composer; the web plays it as
            # externallyMuted. Absent on audible layers.
            if track_id in silenced:
                track["composerSilenced"] = silenced[track_id]
            # S-319 (contract 0.11.0): a take-rotation group — tracks sharing
            # altGroupId are alternatives of one part, and tracks sharing an
            # altOrder are one unit that plays together. Without these the
            # engine sounds every take at once. Absent on ordinary layers.
            if stem.get("alt_group_id") is not None:
                track["altGroupId"] = stem["alt_group_id"]
            if stem.get("alt_group_order") is not None:
                track["altOrder"] = stem["alt_group_order"]
            tracks.append(track)
    return {"scenes": scenes, "tracks": tracks}


def _sidecar(value: Any, file_hashes: set) -> Optional[Dict[str, Any]]:
    """A pushed J14 sidecar {content_hash, frames} whose blob the bundle holds."""
    if not isinstance(value, dict):
        return None
    sha, frames = value.get("content_hash"), value.get("frames")
    if isinstance(sha, str) and sha in file_hashes and isinstance(frames, int) and frames > 0:
        return {"content_hash": sha, "frames": frames}
    return None


def contract_opts_from_manifest(manifest: Dict[str, Any], bundle_hash: str) -> Dict[str, Any]:
    project = manifest.get("project") or {}
    file_hashes = {f.get("sha256") for f in manifest.get("files") or []}
    stems: Dict[str, Dict[str, Any]] = {}
    gain_db: Dict[str, float] = {}
    pan: Dict[str, float] = {}
    for scene in _scenes_in_order(manifest):
        for stem in scene.get("stems") or []:
            ref = stem["track_id"]
            if ref in stems:
                continue
            info: Dict[str, Any] = {
                "content_hash": stem["content_hash"],
                "role": stem.get("role"),
                "family": stem.get("family"),
                "name": stem.get("name"),
            }
            for edge in ("cold", "tail"):
                sidecar = _sidecar(stem.get(edge), file_hashes)
                if sidecar is not None:
                    info[edge] = sidecar
            stems[ref] = info
            # The preview approximates the artist's local mix: the push's own
            # per-stem offset (fader + bus − trim) and balance-law pan. No bus
            # FX — the desktop master is the real mix.
            if isinstance(stem.get("artist_gain_db"), (int, float)):
                gain_db[ref] = float(stem["artist_gain_db"])
            if isinstance(stem.get("pan"), (int, float)) and float(stem["pan"]) != 0.0:
                pan[ref] = float(stem["pan"])
    return {
        "bpm": float(project["bpm"]),
        "sampleRate": int(project["canonical_sample_rate"]),
        "bundleHash": bundle_hash,
        "stems": stems,
        "stemGainDb": gain_db,
        "stemPan": pan,
        "master": dict(MASTER_DEFAULTS),
    }


def finish_contract(contract: Dict[str, Any], lowered: Dict[str, Any], doc_id: str,
                    contract_version: str,
                    composer_silenced: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """The package's contract + where it came from (markers for the web).
    S-198 (D-072: engine-muted = composer ∪ arranger): the composer's silenced
    stems join mix.stem_muted, so a cloud preview sounds like the desktop."""
    out = dict(contract)
    stems = set((out.get("stem_refs") or {}).keys())
    extra = {t for t in (composer_silenced or {}) if t in stems}
    if extra:
        mix = dict(out.get("mix") or {})
        mix["stem_muted"] = sorted(set(mix.get("stem_muted") or []) | extra)
        out["mix"] = mix
    out["plan"] = {
        "source": "desktop",
        "doc_id": doc_id,
        "contract_package": contract_version,
        "markers": lowered.get("markers") or [],
        "phase_jumps": lowered.get("phaseJumps") or [],
        "total_bars": lowered.get("totalBars"),
    }
    return out


def default_title(doc: Dict[str, Any]) -> Optional[str]:
    name = doc.get("name")
    return name[:500] if isinstance(name, str) and name else None
