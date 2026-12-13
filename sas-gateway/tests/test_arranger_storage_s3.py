"""The real TigrisStorage against a local S3-compatible server (S-074).

A moto server stands in for Tigris over real HTTP: boto3 signs real
presigned URLs, the bytes travel over a socket, HEAD/list/delete are real S3
calls. Covers the storage primitives and the two S-064 flows that touch
storage end to end — the bundle push the sync depends on, and the desktop
master upload → finalize → the web's playback URL → the over-quota delete.
Skipped without moto[server] (requirements-dev.txt). Real Tigris itself
(virtual-hosted addressing, its auth) stays unverified here.
"""
import socket
import urllib.request
from urllib.parse import parse_qs, urlparse

import pytest

pytest.importorskip("moto.server")

from moto.server import ThreadedMotoServer  # noqa: E402

from app.auth import get_current_user_claims  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.services.arranger import storage as storage_module  # noqa: E402
from app.services.arranger.contract_bridge import get_contract_engine  # noqa: E402
from app.services.arranger.storage import TigrisStorage, get_storage  # noqa: E402
from tests.arranger_fixtures import make_manifest  # noqa: E402
from tests.fake_contract import FakeContractEngine, seeded_doc  # noqa: E402

BUCKET = "sas-arranger-test"


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture(scope="module")
def s3_endpoint():
    port = _free_port()
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=port, verbose=False)
    server.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.stop()


@pytest.fixture
def tigris(s3_endpoint, monkeypatch):
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "test")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test")
    # Tigris itself uses region "auto"; moto's S3 wants a real one to create a bucket.
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    monkeypatch.setattr(settings, "bucket_name", BUCKET)
    monkeypatch.setattr(settings, "aws_endpoint_url_s3", s3_endpoint)
    monkeypatch.setattr(storage_module, "_storage_instance", None)
    storage = TigrisStorage()
    try:
        storage._client.create_bucket(Bucket=BUCKET)
    except storage._client.exceptions.BucketAlreadyOwnedByYou:
        storage.delete_prefix("")
    return storage


def _put(url: str, body: bytes, content_type: str = "application/octet-stream") -> int:
    # An explicit binary type (urllib's default form-urlencoded would be
    # swallowed as form data by moto's server). A desktop master is PUT with
    # the content_type the gateway returned — signed into its URL (S-266).
    req = urllib.request.Request(url, data=body, method="PUT",
                                 headers={"Content-Type": content_type})
    with urllib.request.urlopen(req) as resp:
        return resp.status


def _get(url: str):
    with urllib.request.urlopen(url) as resp:
        return resp.read(), dict(resp.headers)


def _assert_download(url: str, suffix: str) -> bytes:
    """The attachment disposition is SIGNED into the URL (what Tigris/S3
    honour); moto's server doesn't echo response-* overrides, so the header
    is checked only when present."""
    [disposition] = parse_qs(urlparse(url).query)["response-content-disposition"]
    assert disposition.startswith('attachment; filename="') and disposition.endswith(f'{suffix}"')
    body, headers = _get(url)
    assert headers.get("Content-Disposition") in (None, disposition)
    return body


def test_presign_put_head_get_delete(tigris):
    key = "users/u1/projects/p1/blobs/abc"
    assert _put(tigris.presign_put(key, 5, 60), b"hello") == 200
    assert tigris.head_size(key) == 5
    assert tigris.head_size(key + "-missing") is None
    body, _headers = _get(tigris.presign_get(key, 60))
    assert body == b"hello"
    download = tigris.presign_get(key, 60, download_filename="mix.wav")
    _assert_download(download, "mix.wav")
    assert tigris.delete_prefix("users/u1/projects/p1/") == 1
    assert tigris.head_size(key) is None


@pytest.fixture
def s3_api(client, tigris, monkeypatch):
    import app.routes.arranger as arranger_routes
    import app.routes.arranger_sync as sync_routes

    app.dependency_overrides[get_current_user_claims] = lambda: {"sub": "s3_user", "email": "s3@x.test"}
    app.dependency_overrides[get_storage] = lambda: tigris
    app.dependency_overrides[get_contract_engine] = lambda: FakeContractEngine()
    monkeypatch.setattr(arranger_routes, "get_storage", lambda: tigris)
    monkeypatch.setattr(sync_routes, "get_storage", lambda: tigris)
    return client


def test_push_then_desktop_master_round_trip_over_http(s3_api, tigris):
    manifest = make_manifest()
    for f in manifest["files"]:
        f["size_bytes"] = 1024  # small blobs; the hashes are placeholders either way
    plan = s3_api.post("/v1/arranger/bundles",
                       json={"document_id": "doc-s3", "title": "S3", "manifest": manifest}).json()
    assert {u["sha256"] for u in plan["upload"]} == {f["sha256"] for f in manifest["files"]}
    for upload in plan["upload"]:
        assert _put(upload["url"], b"\0" * upload["size_bytes"]) == 200
    sealed = s3_api.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize").json()
    assert sealed["state"] == "sealed"

    root = s3_api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                       json={"doc": seeded_doc("arr-s3", ["sc_a", "sc_b"]),
                             "contract_version": FakeContractEngine.VERSION}).json()
    draft_id = root["draft_id"]
    master = b"RIFF" + b"\x01" * 4092
    presign = s3_api.post(f"/v1/arranger/drafts/{draft_id}/master",
                          json={"size_bytes": len(master), "format": "wav"}).json()
    assert _put(presign["upload_url"], master, presign["content_type"]) == 200
    report = {"sha256": "ab" * 32, "size_bytes": len(master), "format": "wav",
              "lufs_i": -14.0, "true_peak": -1.0, "lra": 5.0}
    done = s3_api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize", json=report)
    assert done.status_code == 200, done.text

    view = s3_api.get(f"/v1/arranger/drafts/{draft_id}").json()
    assert view["playback"] == "desktop_master"
    body, _headers = _get(view["audio_url"])
    assert body == master
    assert _assert_download(view["download_wav_url"], ".wav") == master


def test_an_over_quota_master_is_deleted_from_the_bucket(s3_api, tigris, monkeypatch):
    from app.services.arranger import quota

    manifest = make_manifest()
    for f in manifest["files"]:
        f["size_bytes"] = 1024
    plan = s3_api.post("/v1/arranger/bundles",
                       json={"document_id": "doc-s3q", "title": "Q", "manifest": manifest}).json()
    for upload in plan["upload"]:
        _put(upload["url"], b"\0" * upload["size_bytes"])
    s3_api.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    root = s3_api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                       json={"doc": seeded_doc("arr-q", ["sc_a"]),
                             "contract_version": FakeContractEngine.VERSION}).json()
    presign = s3_api.post(f"/v1/arranger/drafts/{root['draft_id']}/master",
                          json={"size_bytes": 2048, "format": "flac"}).json()
    _put(presign["upload_url"], b"f" * 2048, presign["content_type"])
    assert tigris.head_size(presign["key"]) == 2048
    monkeypatch.setattr(quota, "reserve_storage_bytes",
                        lambda db, user, delta: (False, {"error": "arranger_storage_limit_exceeded"}))
    resp = s3_api.post(f"/v1/arranger/drafts/{root['draft_id']}/master/finalize", json={
        "sha256": "cd" * 32, "size_bytes": 2048, "format": "flac",
        "lufs_i": -9.0, "true_peak": -0.5, "lra": 4.0})
    assert resp.status_code == 429
    assert tigris.head_size(presign["key"]) is None
