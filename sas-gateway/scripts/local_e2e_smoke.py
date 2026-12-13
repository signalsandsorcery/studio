"""End-to-end smoke against the LOCAL e2e gateway (scripts/local_e2e_gateway.sh):
exactly what sas-app's sync does, over real HTTP — a reference client too.

    .venv/bin/python scripts/local_e2e_smoke.py

Push a bundle (presigned PUTs to the local S3) → seal → first sync a doc built
by the real contract engine → CAS ops → head poll (ETag/304) → ops-since →
desktop master upload + finalize → a share link → its public playback URL.
"""
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

E2E = Path(os.environ.get("SAS_E2E_DIR", Path.home() / ".cache" / "sas-gateway-e2e"))
ENV = dict(line.split("=", 1) for line in (E2E / "e2e.env").read_text().splitlines() if "=" in line)
BASE, TOKEN = ENV["SAS_GATEWAY_URL"], ENV["CLERK_AUTH_TOKEN"]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def call(method, path, body=None, headers=None, auth=True):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={
        **({"Authorization": f"Bearer {TOKEN}"} if auth else {}),
        **({"Content-Type": "application/json"} if data else {}), **(headers or {})})
    try:
        with urllib.request.urlopen(req) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw else None), dict(resp.headers)
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        return exc.code, (json.loads(raw) if raw else None), dict(exc.headers)


def put(url, payload):
    req = urllib.request.Request(url, data=payload, method="PUT",
                                 headers={"Content-Type": "application/octet-stream"})
    with urllib.request.urlopen(req) as resp:
        return resp.status


def engine(payload):
    out = subprocess.run(["node", str(E2E / "contract.mjs")], input=json.dumps(payload).encode(),
                         capture_output=True, check=True)
    reply = json.loads(out.stdout)
    assert reply["ok"], reply
    return reply["result"]


def check(label, ok, detail=""):
    print(("ok  " if ok else "FAIL ") + label + (f"  {detail}" if detail else ""))
    if not ok:
        sys.exit(1)


def main():
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    from tests.arranger_fixtures import make_manifest

    manifest = make_manifest()
    blobs = {}
    for f in manifest["files"]:
        payload = os.urandom(2048)
        f["sha256"], f["size_bytes"] = hashlib.sha256(payload).hexdigest(), len(payload)
        blobs[f["sha256"]] = payload
    old_to_new = dict(zip([s["content_hash"] for sc in make_manifest()["scenes"] for s in sc["stems"]],
                          [f["sha256"] for f in manifest["files"]]))
    for scene in manifest["scenes"]:
        for stem in scene["stems"]:
            stem["content_hash"] = old_to_new[stem["content_hash"]]

    document_id = f"e2e-doc-{uuid.uuid4().hex[:8]}"
    code, plan, _ = call("POST", "/v1/arranger/bundles",
                         {"document_id": document_id, "title": "E2E smoke", "manifest": manifest})
    check("POST /bundles creates the project", code == 200 and plan["project_id"], str(code))
    for upload in plan["upload"]:
        check(f"PUT blob {upload['sha256'][:8]} to S3", put(upload["url"], blobs[upload["sha256"]]) == 200)
    code, sealed, _ = call("POST", f"/v1/arranger/bundles/{plan['bundle_id']}/finalize", {"sync": True})
    check("finalize (sync) seals the bundle, no auto cloud draft",
          sealed.get("state") == "sealed" and "auto_draft_id" not in sealed, str(sealed)[:120])

    version = call("GET", "/v1/arranger/contract")[1]["contract_version"]
    catalog = catalog_from_manifest(manifest)
    doc = engine({"mode": "apply", "doc": None, "catalog": catalog, "ops": [
        {"op": "create_arrangement", "arrangementId": f"arr-{document_id}", "projectId": document_id,
         "name": "E2E mix"},
        {"op": "insert_instance", "instanceId": "i1", "orderKey": "a0",
         "newVariant": {"variantId": "v1", "sceneId": "sc_a"}},
        {"op": "insert_instance", "instanceId": "i2", "orderKey": "a1",
         "newVariant": {"variantId": "v2", "sceneId": "sc_b"}}]})["doc"]
    code, root, _ = call("POST", f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                         {"doc": doc, "contract_version": version})
    check("first sync → a desktop lineage", code == 201, str(root)[:160])

    code, child, _ = call("POST", f"/v1/arranger/drafts/{root['draft_id']}/ops", {
        "contract_version": version,
        "ops": [{"op": "set_layer_play", "variantId": "v2", "trackId": "t_kick_a", "play": "on"}]})
    check("CAS ops on the head", code == 200 and child["changed"], str(child)[:160])
    code, stale, _ = call("POST", f"/v1/arranger/drafts/{root['draft_id']}/ops", {
        "contract_version": version, "ops": [{"op": "rename_arrangement",
                                              "arrangementId": f"arr-{document_id}", "name": "x"}]})
    check("a stale push → 409 + ops_since", code == 409 and stale["detail"]["ops_since"] == child["applied"])

    code, head, headers = call("GET", f"/v1/arranger/projects/{plan['project_id']}/head")
    etag = headers.get("etag") or headers.get("ETag")
    check("head poll", code == 200 and any(a["head_draft_id"] == child["draft_id"] for a in head["arrangements"]))
    code, _body, _h = call("GET", f"/v1/arranger/projects/{plan['project_id']}/head",
                           headers={"If-None-Match": etag})
    check("head poll with the ETag → 304", code == 304)
    code, since, _ = call("GET", f"/v1/arranger/drafts/{child['draft_id']}/ops-since/{root['draft_id']}")
    check("ops-since", since["ops"] == child["applied"])

    master = os.urandom(8192)
    code, presign, _ = call("POST", f"/v1/arranger/drafts/{child['draft_id']}/master",
                            {"size_bytes": len(master), "format": "wav"})
    check("master presign", code == 200)
    check("PUT the desktop master to S3", put(presign["upload_url"], master) == 200)
    code, fin, _ = call("POST", f"/v1/arranger/drafts/{child['draft_id']}/master/finalize", {
        "sha256": hashlib.sha256(master).hexdigest(), "size_bytes": len(master), "format": "wav",
        "lufs_i": -14.0, "true_peak": -1.0, "lra": 5.5, "duration_seconds": 30.0})
    check("master finalize", code == 200 and fin["master_source"] == "desktop", str(fin)[:120])

    code, share, _ = call("POST", f"/v1/arranger/arrangements/{child['arrangement_id']}/share")
    check("mint a share link", code == 201)
    code, public, headers = call("GET", f"/v1/arranger/share/{share['share']['token']}", auth=False)
    check("public playback (no auth)", code == 200 and public["playback"] == "desktop_master")
    with urllib.request.urlopen(public["audio_url"]) as resp:
        check("the shared audio URL serves the master", resp.read() == master)
    print(f"\nall good — project {plan['project_id']}, arrangement {child['arrangement_id']}")


if __name__ == "__main__":
    main()
