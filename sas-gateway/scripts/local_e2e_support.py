"""Helpers for scripts/local_e2e_gateway.sh (S-091): a LOCAL gateway for
sas-app's desktop → cloud sync end-to-end tests. LOCAL ONLY — nothing here
touches prod, real Tigris or real Clerk: the RSA key, JWKS, token, share key
and S3 credentials are generated per run, under the e2e cache dir, and are
test-only by construction.

    python scripts/local_e2e_support.py keys     DIR
    python scripts/local_e2e_support.py token    DIR SUB EMAIL ISSUER AUDIENCE DAYS
    python scripts/local_e2e_support.py fernet
    python scripts/local_e2e_support.py database ADMIN_URL NAME
    python scripts/local_e2e_support.py user     DB_URL SUB EMAIL PLAN        → prints the users.id
    python scripts/local_e2e_support.py bucket   ENDPOINT BUCKET
    python scripts/local_e2e_support.py contract PLATFORM_ROOT OUT_FILE      → prints CONTRACT_VERSION
"""
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from pathlib import Path

KID = "sas-e2e-1"


def keys(directory: str) -> None:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from jose import jwk

    out = Path(directory)
    out.mkdir(parents=True, exist_ok=True)
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption())
    (out / "e2e-signing-key.pem").write_bytes(pem)
    os.chmod(out / "e2e-signing-key.pem", 0o600)
    public_pem = private.public_key().public_bytes(serialization.Encoding.PEM,
                                                   serialization.PublicFormat.SubjectPublicKeyInfo)
    key = jwk.construct(public_pem.decode(), "RS256").to_dict()
    key.update({"kid": KID, "use": "sig", "alg": "RS256"})
    key = {k: (v.decode() if isinstance(v, bytes) else v) for k, v in key.items()}
    (out / "jwks.json").write_text(json.dumps({"keys": [key]}))


def token(directory: str, sub: str, email: str, issuer: str, audience: str, days: str) -> None:
    from jose import jwt

    pem = (Path(directory) / "e2e-signing-key.pem").read_text()
    now = int(time.time())
    claims = {"sub": sub, "email": email, "iss": issuer, "aud": audience,
              "iat": now, "nbf": now - 60, "exp": now + int(days) * 86400}
    print(jwt.encode(claims, pem, algorithm="RS256", headers={"kid": KID}))


def fernet() -> None:
    from cryptography.fernet import Fernet

    print(Fernet.generate_key().decode())


def database(admin_url: str, name: str) -> None:
    import sqlalchemy as sa

    engine = sa.create_engine(admin_url, isolation_level="AUTOCOMMIT")
    with engine.connect() as conn:
        conn.exec_driver_sql(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        conn.exec_driver_sql(f'CREATE DATABASE "{name}"')
    engine.dispose()


def user(db_url: str, sub: str, email: str, plan: str) -> None:
    import sqlalchemy as sa

    engine = sa.create_engine(db_url)
    with engine.begin() as conn:
        found = conn.exec_driver_sql("SELECT id FROM users WHERE clerk_user_id = %s", (sub,)).scalar()
        if found is None:
            found = uuid.uuid4()
            conn.exec_driver_sql(
                "INSERT INTO users (id, clerk_user_id, email, plan, status, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, 'active', now(), now())", (found, sub, email, plan))
    engine.dispose()
    print(found)


def bucket(endpoint: str, name: str) -> None:
    import boto3

    client = boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1",
                          aws_access_key_id="sas-e2e", aws_secret_access_key="sas-e2e")
    try:
        client.create_bucket(Bucket=name)
    except client.exceptions.BucketAlreadyOwnedByYou:
        pass


def contract(root: str, out_file: str) -> None:
    """Bundle contract_cli against the COMMITTED contract package (git HEAD),
    not the working tree: later sas-sync rebuilds of vendor/contract.mjs from
    in-flight edits can't change the engine under a running e2e gateway."""
    root_path = Path(root)
    esbuild = root_path / "sas-arranger" / "node_modules" / ".bin" / "esbuild"
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp) / "head.tar"
        subprocess.run(["git", "-C", str(root_path), "archive", "--format=tar", "-o", str(archive),
                        "HEAD", "sas-arranger/packages/contract/src",
                        "sas-arranger/packages/contract/package.json", "sas-gateway/contract_cli"],
                       check=True)
        with tarfile.open(archive) as tar:
            tar.extractall(tmp, filter="data")
        subprocess.run([str(esbuild), str(Path(tmp) / "sas-gateway" / "contract_cli" / "cli.ts"),
                        "--bundle", "--platform=node", "--format=esm", "--target=node18",
                        "--log-level=warning", f"--outfile={out_file}"], check=True)
    reply = subprocess.run(["node", out_file], input=b'{"mode":"version"}', capture_output=True,
                           check=True)
    print(json.loads(reply.stdout)["version"])


if __name__ == "__main__":
    command, args = sys.argv[1], sys.argv[2:]
    {"keys": keys, "token": token, "fernet": fernet, "database": database, "user": user,
     "bucket": bucket, "contract": contract}[command](*args)
