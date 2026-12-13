"""The post-deploy Tigris CORS probe (S-198 follow-up). The prod bucket has
NO CORS rules and relies on Tigris's permissive defaults (verified
2026-10-03); the web's peaks fetch and P3's Web Audio stem fetches need them.
The probe fails loudly if a cross-origin GET (with Range) or its preflight
stops being allowed for the web origin. It never prints a presigned URL and
never writes to the bucket."""
import httpx
import pytest

from app.services.arranger import cors_probe

ORIGIN = "https://sas-gateway.fly.dev"
GOOD_GET = {"access-control-allow-origin": "*", "access-control-expose-headers": "*"}
GOOD_PRE = {"access-control-allow-origin": "*", "access-control-allow-methods": "*",
            "access-control-allow-headers": "*"}


def test_permissive_defaults_pass():
    assert cors_probe.evaluate(206, GOOD_GET, 200, GOOD_PRE, ORIGIN) == []


def test_an_explicit_rule_for_the_origin_passes():
    get = {"access-control-allow-origin": ORIGIN, "access-control-expose-headers": "Content-Range, Content-Length"}
    pre = {"access-control-allow-origin": ORIGIN, "access-control-allow-methods": "GET, HEAD",
           "access-control-allow-headers": "Range"}
    assert cors_probe.evaluate(200, get, 204, pre, ORIGIN) == []


@pytest.mark.parametrize("get_status, get, pre_status, pre, needle", [
    (206, {}, 200, GOOD_PRE, "Access-Control-Allow-Origin"),
    (206, {**GOOD_GET, "access-control-allow-origin": "https://elsewhere.example"}, 200, GOOD_PRE, "origin"),
    (206, {**GOOD_GET, "access-control-expose-headers": "ETag"}, 200, GOOD_PRE, "Content-Range"),
    (403, GOOD_GET, 200, GOOD_PRE, "GET answered 403"),
    (206, GOOD_GET, 403, GOOD_PRE, "preflight answered 403"),
    (206, GOOD_GET, 200, {**GOOD_PRE, "access-control-allow-methods": "PUT"}, "GET"),
    (206, GOOD_GET, 200, {**GOOD_PRE, "access-control-allow-headers": "Authorization"}, "Range"),
])
def test_a_regression_fails_loudly(get_status, get, pre_status, pre, needle):
    problems = cors_probe.evaluate(get_status, get, pre_status, pre, ORIGIN)
    assert problems and any(needle in p for p in problems), problems


class _Storage:
    def presign_get(self, key, expires_seconds, download_filename=None):
        return f"https://bucket.example/{key}?X-Amz-Signature=SECRET"


def _client(get_headers, pre_headers, get_status=206, pre_status=200):
    def handler(request):
        if request.method == "OPTIONS":
            return httpx.Response(pre_status, headers=pre_headers)
        return httpx.Response(get_status, headers=get_headers, content=b"x")
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_run_reports_ok_and_never_prints_the_url(capsys):
    code = cors_probe.run(_Storage(), "u/1/p/2/drafts/d/peaks.json", ORIGIN, client=_client(GOOD_GET, GOOD_PRE))
    out = capsys.readouterr().out
    assert code == 0 and "RESULT: ok" in out
    assert "SECRET" not in out and "bucket.example" not in out


def test_run_exits_non_zero_on_a_regression(capsys):
    code = cors_probe.run(_Storage(), "k", ORIGIN, client=_client({}, GOOD_PRE))
    out = capsys.readouterr().out
    assert code == 1 and "RESULT: FAIL" in out and "SECRET" not in out


def test_without_an_object_it_still_runs_the_preflight(capsys):
    code = cors_probe.run(_Storage(), None, ORIGIN, client=_client(GOOD_GET, GOOD_PRE))
    out = capsys.readouterr().out
    assert code == 0 and "no object to GET" in out
