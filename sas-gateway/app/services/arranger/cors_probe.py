"""Post-deploy Tigris CORS probe (S-198 follow-up). Run INSIDE a gateway
machine (it needs the bucket credentials); scripts/tigris_cors_probe.py does
that over `fly ssh`:

    python -m app.services.arranger.cors_probe [--origin https://sas-gateway.fly.dev]

The prod bucket has no CORS rules and relies on Tigris's permissive defaults
(verified 2026-10-03). The web's peaks fetch and P3's Web Audio stem fetches
are cross-origin `fetch()`es of presigned URLs, so they need a GET with Range,
and its preflight, allowed for the web origin. This fails loudly (exit 1) if
that ever stops. It never prints a presigned URL and never writes to the bucket.
"""
import argparse
import os
import sys
from typing import Dict, List, Optional

import httpx

DEFAULT_ORIGIN = "https://sas-gateway.fly.dev"


def _h(headers: Dict[str, str]) -> Dict[str, str]:
    return {k.lower(): v for k, v in (headers or {}).items()}


def _origin_ok(value: Optional[str], origin: str) -> bool:
    return value is not None and value.strip() in ("*", origin)


def _lists(value: Optional[str], *wanted: str) -> bool:
    items = {v.strip().lower() for v in (value or "").split(",")}
    return "*" in items or all(w.lower() in items for w in wanted)


def evaluate(get_status: Optional[int], get_headers: Dict[str, str],
             pre_status: int, pre_headers: Dict[str, str], origin: str) -> List[str]:
    """Problems with the bucket's CORS answers ([] = the web can fetch)."""
    problems: List[str] = []
    if get_status is not None:
        g = _h(get_headers)
        if get_status not in (200, 206):
            problems.append(f"GET answered {get_status} (expected 200/206)")
        acao = g.get("access-control-allow-origin")
        if not _origin_ok(acao, origin):
            problems.append(f"GET: Access-Control-Allow-Origin is {acao!r}, not '*' or the web origin {origin}")
        if not _lists(g.get("access-control-expose-headers"), "content-range"):
            problems.append("GET: Access-Control-Expose-Headers lacks Content-Range "
                            "(the web can't read a Range response's extent)")
    p = _h(pre_headers)
    if pre_status not in (200, 204):
        problems.append(f"preflight answered {pre_status} (expected 200/204)")
    acao = p.get("access-control-allow-origin")
    if not _origin_ok(acao, origin):
        problems.append(f"preflight: Access-Control-Allow-Origin is {acao!r}, not '*' or the web origin {origin}")
    if not _lists(p.get("access-control-allow-methods"), "get"):
        problems.append("preflight: Access-Control-Allow-Methods lacks GET")
    if not _lists(p.get("access-control-allow-headers"), "range"):
        problems.append("preflight: Access-Control-Allow-Headers lacks Range")
    return problems


def run(storage, key: Optional[str], origin: str, client: Optional[httpx.Client] = None,
        expires: int = 120) -> int:
    client = client or httpx.Client(timeout=20)
    url = storage.presign_get(key or "cors-probe/no-object", expires)
    get_status, get_headers = None, {}
    if key:
        r = client.get(url, headers={"Origin": origin, "Range": "bytes=0-0"})
        get_status, get_headers = r.status_code, dict(r.headers)
        print(f"ok  GET {get_status}  ACAO={_h(get_headers).get('access-control-allow-origin')!r}  "
              f"ACEH={_h(get_headers).get('access-control-expose-headers')!r}")
    else:
        print("--  no object to GET in the bucket yet (preflight only)")
    p = client.request("OPTIONS", url, headers={"Origin": origin, "Access-Control-Request-Method": "GET",
                                                "Access-Control-Request-Headers": "range"})
    ph = _h(dict(p.headers))
    print(f"ok  PREFLIGHT {p.status_code}  ACAO={ph.get('access-control-allow-origin')!r}  "
          f"ACAM={ph.get('access-control-allow-methods')!r}  ACAH={ph.get('access-control-allow-headers')!r}")
    problems = evaluate(get_status, get_headers, p.status_code, dict(p.headers), origin)
    for problem in problems:
        print(f"FAIL {problem}")
    print("RESULT: FAIL" if problems else f"RESULT: ok (the web origin {origin} can fetch presigned objects)")
    return 1 if problems else 0


def _any_key() -> Optional[str]:
    """An existing object to GET: the newest peaks / preview, else any blob."""
    from app.db import SessionLocal
    from app.models.arranger import Blob, Draft
    from app.services.arranger.storage import blob_key
    db = SessionLocal()
    try:
        d = (db.query(Draft).filter(Draft.peaks_key.isnot(None))
             .order_by(Draft.created_at.desc()).first())
        if d is not None:
            return d.peaks_key
        b = db.query(Blob).order_by(Blob.created_at.desc()).first()
        return blob_key(str(b.user_id), str(b.project_id), b.sha256) if b is not None else None
    finally:
        db.close()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--origin", default=os.environ.get("ARRANGER_WEB_ORIGIN", DEFAULT_ORIGIN))
    args = parser.parse_args(argv)
    from app.services.arranger.storage import TigrisStorage
    return run(TigrisStorage(), _any_key(), args.origin)


if __name__ == "__main__":
    sys.exit(main())
