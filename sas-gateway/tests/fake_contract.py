"""A deterministic Python stand-in for the contract package (S-064 tests).

The real engine is sas-arranger/packages/contract run through node
(app/services/arranger/contract_bridge.py). Its applyOps / lowerLiteral are
still landing (S-053), so the route tests drive the sync API with this fake:
a small, honest subset of the op vocabulary with the same I/O shapes —
{doc, applied, inverse, dropped, problems, lowered}. Only the SHAPES matter
to the gateway; musical semantics are the package's (tested there).
"""
import copy
from typing import Any, Dict, List, Optional

SCHEMA = "sas-arrangement/1"


class FakeContractEngine:
    VERSION = "fake-1.0.0"

    def __init__(self) -> None:
        self.calls: List[str] = []

    # -- ContractEngine surface ----------------------------------------------

    def version(self) -> str:
        return self.VERSION

    def schema(self) -> str:
        return SCHEMA

    def validate_doc(self, doc: Any) -> List[str]:
        self.calls.append("validate_doc")
        return _problems(doc)

    def apply(self, doc: Optional[Dict[str, Any]], ops: List[Dict[str, Any]],
              catalog: Dict[str, Any], contract_opts: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        self.calls.append("apply")
        out = copy.deepcopy(doc)
        applied, dropped = [], []
        for index, op in enumerate(ops):
            reason = _apply_one(out, op, catalog)
            if reason is None:
                applied.append(copy.deepcopy(op))
            else:
                dropped.append({"index": index, "op": op, "reason": reason})
        problems = _problems(out) if out is not None else []
        lowered = _lower(out, catalog) if out is not None and not problems else None
        return {"doc": out, "applied": applied, "inverse": [], "dropped": dropped,
                "problems": problems, "lowered": lowered,
                "contract": _to_contract(lowered, contract_opts)}

    def lower(self, doc: Dict[str, Any], catalog: Dict[str, Any],
              contract_opts: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        self.calls.append("lower")
        problems = _problems(doc)
        lowered = None if problems else _lower(doc, catalog)
        return {"problems": problems, "lowered": lowered,
                "contract": _to_contract(lowered, contract_opts)}

    def contract_to_doc(self, contract: Dict[str, Any], opts: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        self.calls.append("contract_to_doc")
        matrix = ((contract or {}).get("plan") or {}).get("matrix")
        if not matrix:
            return None
        doc = empty_doc(opts["arrangementId"], opts["projectId"], opts["name"])
        for i, block in enumerate(b for b in contract["blocks"] if b["kind"] == "section"):
            vid, iid = f"{opts['arrangementId']}:v{i + 1}", f"{opts['arrangementId']}:i{i + 1}"
            doc["variants"][vid] = {"id": vid, "sceneId": block["scene_id"],
                                    "lengthBars": block["length_bars"], "newLayers": "on",
                                    "layers": {}}
            doc["instances"][iid] = {"id": iid, "orderKey": f"a{i}", "variantId": vid}
        return {"doc": doc, "notes": ["fake conversion"]}


# ---------------------------------------------------------------------------


def empty_doc(arrangement_id: str, project_id: str = "local-project", name: str = "Album mix"):
    return {"schema": SCHEMA, "id": arrangement_id, "projectId": project_id, "name": name,
            "instances": {}, "variants": {}}


def seeded_doc(arrangement_id: str, scenes: List[str], lengths: Optional[Dict[str, int]] = None):
    """One all-on instance per scene, like seedDoc."""
    doc = empty_doc(arrangement_id)
    for i, scene in enumerate(scenes):
        vid, iid = f"{arrangement_id}:v{i + 1}", f"{arrangement_id}:i{i + 1}"
        doc["variants"][vid] = {"id": vid, "sceneId": scene,
                                "lengthBars": (lengths or {}).get(scene, 8),
                                "newLayers": "on", "layers": {}}
        doc["instances"][iid] = {"id": iid, "orderKey": f"a{i}", "variantId": vid}
    return doc


def _problems(doc: Any) -> List[str]:
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA:
        return ["schema: expected sas-arrangement/1"]
    problems = []
    for iid, inst in (doc.get("instances") or {}).items():
        if inst.get("variantId") not in (doc.get("variants") or {}):
            problems.append(f"instance {iid}: unknown variant")
    return problems


def _apply_one(doc: Optional[Dict[str, Any]], op: Dict[str, Any], catalog: Dict[str, Any]) -> Optional[str]:
    if doc is None:
        return "no_arrangement"
    name = op.get("op")
    instances, variants = doc["instances"], doc["variants"]
    tracks = {t["id"] for t in catalog.get("tracks") or []}
    if name == "insert_instance":
        if op["instanceId"] in instances:
            return "instance_exists"
        nv = op.get("newVariant")
        if nv:
            variants[nv["variantId"]] = {"id": nv["variantId"], "sceneId": nv["sceneId"],
                                         "lengthBars": nv.get("lengthBars", 8),
                                         "newLayers": nv.get("newLayers", "on"), "layers": {}}
            vid = nv["variantId"]
        else:
            vid = op.get("variantId")
            if vid not in variants:
                return "unknown_variant"
        instances[op["instanceId"]] = {"id": op["instanceId"], "orderKey": op["orderKey"],
                                       "variantId": vid}
        return None
    if name == "move_instance":
        if op["instanceId"] not in instances:
            return "unknown_instance"
        instances[op["instanceId"]]["orderKey"] = op["orderKey"]
        return None
    if name == "delete_instance":
        if op["instanceId"] not in instances:
            return "unknown_instance"
        del instances[op["instanceId"]]
        return None
    if name == "set_layer_play":
        variant = variants.get(op["variantId"])
        if variant is None:
            return "unknown_variant"
        if op["trackId"] not in tracks:
            return "unknown_track"
        if op["play"] is None:
            variant["layers"].pop(op["trackId"], None)
        else:
            variant["layers"].setdefault(op["trackId"], {})["play"] = op["play"]
        return None
    if name == "rename_arrangement":
        doc["name"] = op["name"]
        return None
    return "invalid"


def _lower(doc: Dict[str, Any], catalog: Dict[str, Any]) -> Dict[str, Any]:
    scenes = {s["id"]: s for s in catalog.get("scenes") or []}
    tracks = catalog.get("tracks") or []
    blocks, stems = [], {}
    ordered = sorted(doc["instances"].values(), key=lambda i: (i["orderKey"], i["id"]))
    for inst in ordered:
        variant = doc["variants"][inst["variantId"]]
        scene = scenes.get(variant["sceneId"])
        lanes = []
        for track in tracks:
            lane = (variant.get("layers") or {}).get(track["id"]) or {}
            home = track["homeSceneId"] == variant["sceneId"]
            play = lane.get("play", variant["newLayers"] if home else "off")
            if play == "off" or scene is None:
                continue
            ref = track.get("stemRef") or track["id"]
            lanes.append({"stem_ref": ref, "enter_bar": 1, "fade_in_beats": 0})
            home_scene = scenes[track["homeSceneId"]]
            stems[ref] = {"trackId": track["id"], "sceneId": track["homeSceneId"],
                          "loopBars": home_scene["loopBars"], "meter": home_scene["meter"]}
        blocks.append({"block_id": inst["id"], "kind": "section",
                       "scene_id": variant["sceneId"], "length_bars": variant["lengthBars"],
                       "time_signature": scene["meter"] if scene else "4/4", "lanes": lanes})
    total = sum(b["length_bars"] for b in blocks)
    return {"blocks": blocks, "markers": [], "stems": stems, "phaseJumps": [], "deferred": [],
            "totalBars": total, "totalBeats": total * 4}


def _to_contract(lowered: Optional[Dict[str, Any]], opts: Optional[Dict[str, Any]]):
    """The shape of the package's toContract."""
    if lowered is None or opts is None:
        return None
    stem_refs = {}
    for ref, stem in lowered["stems"].items():
        info = opts["stems"][ref]
        stem_refs[ref] = {"content_hash": info["content_hash"], "scene_id": stem["sceneId"],
                          "track_id": stem["trackId"], "role": info.get("role"),
                          "family": info.get("family"), "name": info.get("name"),
                          "source_name": info.get("name"), "bars": stem["loopBars"],
                          "time_signature": stem["meter"]}
    mix = {"stem_gain_db": opts.get("stemGainDb") or {}, "master": opts["master"]}
    if opts.get("stemPan"):
        mix["stem_pan"] = opts["stemPan"]
    return {"contract_version": "arrangement/0", "bundle_hash": opts["bundleHash"],
            "project_bpm": opts["bpm"], "sample_rate": opts["sampleRate"],
            "generator": {"name": "sas-local-arranger", "version": "literal-1", "seed": 0},
            "stem_refs": stem_refs, "blocks": lowered["blocks"], "mix": mix}
