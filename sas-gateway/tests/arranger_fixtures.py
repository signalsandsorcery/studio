"""Shared helpers for arranger tests: manifest builder + fake storage."""
import hashlib
from typing import Any, Dict, List, Optional


def fake_sha(label: str) -> str:
    return hashlib.sha256(label.encode()).hexdigest()


def make_manifest() -> Dict[str, Any]:
    """Two 8-bar scenes, five stems, stack = [sc_a ×2, sc_b ×1]."""
    stems_a = [
        ("kick_a", "kicks", "neutral", -12.5),
        ("bass_a", "bass", "harmonic", -16.0),
        ("pads_a", "pads", "harmonic", -21.0),
    ]
    stems_b = [
        ("kick_b", "kicks", "neutral", -13.0),
        ("lead_b", "lead", "harmonic", -18.0),
    ]

    files: List[Dict[str, Any]] = []
    scenes: List[Dict[str, Any]] = []
    for scene_id, stems in (("sc_a", stems_a), ("sc_b", stems_b)):
        stem_rows = []
        for name, role, family, lufs in stems:
            sha = fake_sha(f"{scene_id}/{name}")
            files.append(
                {
                    "sha256": sha,
                    "size_bytes": 1_000_000,
                    "logical_path": f"stems/{scene_id}/{name}.wav",
                    "kind": "stem",
                }
            )
            stem_rows.append(
                {
                    "content_hash": sha,
                    "track_id": f"t_{name}",
                    "name": name,
                    "role": role,
                    "family": family,
                    "volume": 0.8,
                    "pan": 0.0,
                    "lufs_i": lufs,
                    "recipe_hash": f"recipe:{scene_id}:{name}",
                }
            )
        scenes.append(
            {
                "scene_id": scene_id,
                "name": scene_id.upper(),
                "position": len(scenes),
                "bars": 8,
                "time_signature": "4/4",
                "stems": stem_rows,
            }
        )

    return {
        "manifest_version": "bundle/0",
        "project": {"title": "Test Project", "bpm": 120.0,
                    "canonical_sample_rate": 48000},
        "files": files,
        "scenes": scenes,
        "performance_stack": [
            {"position": 0, "scene_id": "sc_a", "repeat_count": 2},
            {"position": 1, "scene_id": "sc_b", "repeat_count": 1},
        ],
    }


class FakeStorage:
    """In-memory stand-in matching TigrisStorage's method surface."""

    def __init__(self) -> None:
        self.objects: Dict[str, int] = {}  # key -> size_bytes
        self.deleted_prefixes: List[str] = []
        self.presigned_puts: List[Dict[str, Any]] = []  # S-266: what each PUT was signed with

    def presign_put(self, key: str, size_bytes: int, expires_seconds: int,
                    content_type: Optional[str] = None) -> str:
        self.presigned_puts.append({"key": key, "content_type": content_type})
        return f"https://fake-tigris.test/{key}?sig=put"

    def presign_get(
        self, key: str, expires_seconds: int, download_filename: Optional[str] = None
    ) -> str:
        if download_filename:
            return f"https://fake-tigris.test/{key}?sig=get&dl={download_filename}"
        return f"https://fake-tigris.test/{key}?sig=get"

    def head_size(self, key: str) -> Optional[int]:
        return self.objects.get(key)

    def download_file(self, key: str, dest_path: str) -> None:
        raise NotImplementedError("not used in route tests")

    def upload_file(self, src_path: str, key: str, content_type: Optional[str] = None) -> None:
        self.objects[key] = 1

    def delete_prefix(self, prefix: str) -> int:
        self.deleted_prefixes.append(prefix)
        doomed = [k for k in self.objects if k.startswith(prefix)]
        for k in doomed:
            del self.objects[k]
        return len(doomed)
