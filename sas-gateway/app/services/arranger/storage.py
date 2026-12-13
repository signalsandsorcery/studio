"""
Tigris (S3-compatible) object storage for arranger bundles and draft renders.

Key layout (blueprint §11 — prefix-scoped for one-call tenant deletion):
    u/<user_id>/p/<project_id>/blobs/<sha256>          immutable content blobs
    u/<user_id>/p/<project_id>/drafts/<draft_id>/...   render artifacts

Tigris injects AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION /
AWS_ENDPOINT_URL_S3 / BUCKET_NAME into the Fly machine environment on
`fly storage create`; boto3 picks up the credential env vars natively and we
pass endpoint + bucket explicitly from Settings.

The class is deliberately thin so tests can substitute a fake with the same
five methods (see tests/test_arranger_bundles.py) — no boto3 needed in tests.
"""
import logging
from typing import Optional

from app.config import settings

logger = logging.getLogger(__name__)


def blob_key(user_id: str, project_id: str, sha256: str) -> str:
    return f"u/{user_id}/p/{project_id}/blobs/{sha256}"


# S-198: a blob's compressed web copy, next to it (deleted with the project).
# Opus rides in WebM: the container with exact pre-skip/end trimming in
# Chrome, Android Chrome and Safari (S-198 measurement).
SIDECAR_EXT = {"flac": "flac", "opus": "webm"}
SIDECAR_CONTENT_TYPE = {"flac": "audio/flac", "opus": "audio/webm"}


def sidecar_key(user_id: str, project_id: str, sha256: str, fmt: str) -> str:
    return f"{blob_key(user_id, project_id, sha256)}.{SIDECAR_EXT[fmt]}"


def draft_key(user_id: str, project_id: str, draft_id: str, filename: str) -> str:
    return f"u/{user_id}/p/{project_id}/drafts/{draft_id}/{filename}"


def project_prefix(user_id: str, project_id: str) -> str:
    return f"u/{user_id}/p/{project_id}/"


def user_prefix(user_id: str) -> str:
    return f"u/{user_id}/"


class StorageNotConfigured(RuntimeError):
    """Raised when Tigris env vars are absent (e.g. local dev without storage)."""


class TigrisStorage:
    """boto3-backed S3 client against the Tigris endpoint."""

    def __init__(self) -> None:
        if not settings.bucket_name:
            raise StorageNotConfigured(
                "BUCKET_NAME is not set — run `fly storage create` and attach the "
                "bucket, or set BUCKET_NAME/AWS_ENDPOINT_URL_S3 for local dev."
            )
        import boto3  # deferred so tests never need it installed as a hard path

        client_kwargs = {}
        if settings.aws_endpoint_url_s3:
            client_kwargs["endpoint_url"] = settings.aws_endpoint_url_s3
        self._bucket = settings.bucket_name
        self._client = boto3.client("s3", **client_kwargs)

    def presign_put(self, key: str, size_bytes: int, expires_seconds: int,
                    content_type: Optional[str] = None) -> str:
        """Presigned PUT URL for a single upload. S-266: when the client is told
        a content type to send, it must be SIGNED — our presigned URLs are SigV2
        (boto3 1.35.99, no explicit signature_version), whose signature covers
        Content-Type; an unsigned one fails with 403 SignatureDoesNotMatch.
        Stems pass none: their PUTs carry no Content-Type."""
        params = {"Bucket": self._bucket, "Key": key}
        if content_type:
            params["ContentType"] = content_type
        return self._client.generate_presigned_url(
            "put_object",
            Params=params,
            ExpiresIn=expires_seconds,
        )

    def presign_get(
        self, key: str, expires_seconds: int, download_filename: Optional[str] = None
    ) -> str:
        """Presigned GET; with download_filename the response carries an
        attachment Content-Disposition so browsers SAVE it under that name
        instead of navigating to a naked media view."""
        params: dict = {"Bucket": self._bucket, "Key": key}
        if download_filename:
            params["ResponseContentDisposition"] = (
                f'attachment; filename="{download_filename}"'
            )
        return self._client.generate_presigned_url(
            "get_object",
            Params=params,
            ExpiresIn=expires_seconds,
        )

    def head_size(self, key: str) -> Optional[int]:
        """Object size in bytes, or None if the object does not exist."""
        try:
            resp = self._client.head_object(Bucket=self._bucket, Key=key)
            return int(resp["ContentLength"])
        except self._client.exceptions.ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey", "NotFound"):
                return None
            raise

    def download_file(self, key: str, dest_path: str) -> None:
        self._client.download_file(self._bucket, key, dest_path)

    def upload_file(self, src_path: str, key: str, content_type: Optional[str] = None) -> None:
        extra = {"ContentType": content_type} if content_type else None
        if extra:
            self._client.upload_file(src_path, self._bucket, key, ExtraArgs=extra)
        else:
            self._client.upload_file(src_path, self._bucket, key)

    def delete_prefix(self, prefix: str) -> int:
        """Delete every object under prefix. Returns the number deleted."""
        deleted = 0
        paginator = self._client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self._bucket, Prefix=prefix):
            contents = page.get("Contents", [])
            if not contents:
                continue
            batch = [{"Key": obj["Key"]} for obj in contents]
            self._client.delete_objects(
                Bucket=self._bucket, Delete={"Objects": batch, "Quiet": True}
            )
            deleted += len(batch)
        logger.info("storage.delete_prefix prefix=%s deleted=%d", prefix, deleted)
        return deleted


_storage_instance: Optional[TigrisStorage] = None


def get_storage() -> TigrisStorage:
    """FastAPI dependency — one client per process, 503 if unconfigured."""
    from fastapi import HTTPException

    global _storage_instance
    if _storage_instance is None:
        try:
            _storage_instance = TigrisStorage()
        except StorageNotConfigured as e:
            raise HTTPException(status_code=503, detail=str(e))
    return _storage_instance
