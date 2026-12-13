"""S-266: the desktop master's PUT answered 403 SignatureDoesNotMatch on Tigris.

boto3 1.35.99 (pinned), with no explicit signature_version, presigns SigV2
query-auth URLs — and SigV2 signs the request's Content-Type. The master route
returned content_type "audio/wav" (the app PUTs with exactly that header) but
presigned WITHOUT one, so Tigris's recomputed signature never matched. Stems
work because their PUTs carry no Content-Type (sas-app's blob-uploader.ts).

The rule: a presigned PUT that tells the client a content type must sign it.
The offline check below (fake credentials, no network) recomputes what the
store will verify, for SigV2 AND SigV4, and fails loudly on any other URL
shape — a boto3 or signature-version change can't silently break uploads."""
import base64
import hashlib
import hmac
import uuid
from urllib.parse import parse_qs, urlsplit

import pytest

from app.config import settings
from app.routes.arranger_sync import MASTER_FORMATS
from app.services.arranger.storage import TigrisStorage, get_storage
from tests.test_arranger_sync_api import api, desktop, engine, fake_storage  # noqa: F401

FAKE_SECRET = "fake/secret/for/an/offline/signature/check"


@pytest.fixture
def offline_tigris(monkeypatch, tmp_path):
    """The real TigrisStorage (real boto3 presigning) with fake credentials, the
    prod endpoint and region. Presigning is local computation: nothing is sent."""
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIAFAKEFAKEFAKEFAKE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", FAKE_SECRET)
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "none"))
    monkeypatch.setattr(settings, "bucket_name", "sas-arranger")
    monkeypatch.setattr(settings, "aws_endpoint_url_s3", "https://fly.storage.tigris.dev")
    import boto3
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)  # a session cached by another test keeps its credentials
    storage = TigrisStorage()
    assert storage._client._request_signer._credentials.secret_key == FAKE_SECRET
    return storage


def put_matches(url: str, content_type: str) -> bool:
    """Would the store accept a PUT to `url` carrying this Content-Type ("" = none)?"""
    parts = urlsplit(url)
    q = {k: v[0] for k, v in parse_qs(parts.query).items()}
    if "Signature" in q and "AWSAccessKeyId" in q:  # SigV2 query auth: Content-Type is in the string to sign
        to_sign = f"PUT\n\n{content_type}\n{q['Expires']}\n{parts.path}"
        expected = base64.b64encode(hmac.new(FAKE_SECRET.encode(), to_sign.encode(), hashlib.sha1).digest()).decode()
        return hmac.compare_digest(expected, q["Signature"])
    if "X-Amz-Signature" in q:  # SigV4: unsigned headers are ignored; a signed content-type must match
        signed = q["X-Amz-SignedHeaders"].split(";")
        return ("content-type" in signed) == bool(content_type)
    pytest.fail(f"unknown presigned-URL shape {sorted(q)}: re-check S-266 before shipping")


# -- the route signs what it returns -------------------------------------------

def test_the_master_presign_signs_the_content_type_it_returns(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    for fmt in ("wav", "flac", "m4a"):
        body = api.post(f"/v1/arranger/drafts/{root['draft_id']}/master",
                        json={"size_bytes": 1000, "format": fmt}).json()
        signed = fake_storage.presigned_puts[-1]
        assert signed["key"] == body["key"]
        assert signed["content_type"] == body["content_type"] == MASTER_FORMATS[fmt]


def test_stem_presigns_stay_without_a_content_type(api, fake_storage, db):
    desktop(api, fake_storage, db)
    stems = [p for p in fake_storage.presigned_puts if "/blobs/" in p["key"]]
    assert stems and all(p["content_type"] is None for p in stems)


# -- TigrisStorage puts it in the signature ---------------------------------------

def test_presign_put_signs_a_content_type_only_when_given(offline_tigris, monkeypatch):
    calls = []
    monkeypatch.setattr(offline_tigris._client, "generate_presigned_url",
                        lambda op, Params, ExpiresIn: calls.append((op, Params, ExpiresIn)) or "u")
    offline_tigris.presign_put("k/master.wav", 10, 60, content_type="audio/wav")
    offline_tigris.presign_put("k/blob", 10, 60)
    assert calls[0] == ("put_object", {"Bucket": "sas-arranger", "Key": "k/master.wav", "ContentType": "audio/wav"}, 60)
    assert calls[1] == ("put_object", {"Bucket": "sas-arranger", "Key": "k/blob"}, 60)


# -- offline: what the store will verify -------------------------------------------

def test_the_apps_master_put_matches_the_signature(api, fake_storage, db, offline_tigris):
    """End to end through the route with real boto3 presigning: a PUT carrying
    the returned content_type (what sas-app sends) is accepted."""
    from app.main import app

    _plan, root = desktop(api, fake_storage, db)
    app.dependency_overrides[get_storage] = lambda: offline_tigris
    body = api.post(f"/v1/arranger/drafts/{root['draft_id']}/master",
                    json={"size_bytes": 4_000_000, "format": "wav"}).json()
    assert put_matches(body["upload_url"], body["content_type"])


def test_a_stem_put_without_a_content_type_matches_the_signature(offline_tigris):
    """sas-app's blob uploader sends no Content-Type: the stem presign must keep matching that."""
    url = offline_tigris.presign_put(f"u/{uuid.uuid4()}/p/{uuid.uuid4()}/blobs/{'a' * 64}", 1024, 3600)
    assert put_matches(url, "")
