"""S-215: no route handler may be `async def` yet await nothing while doing
blocking work — the sync DB session, Tigris/boto storage, file or subprocess
I/O. Such a handler runs ON the event loop, so every other request on that
worker waits for it (POST /bundles HEADed every file in Tigris that way).

Blocking work belongs in a plain `def` handler (FastAPI runs it in the
threadpool), or behind `await asyncio.to_thread(...)` in a handler that does
real async I/O (the LLM proxies, auth, webhooks do exactly that)."""
import ast
import inspect
import textwrap

from fastapi.params import Depends
from fastapi.routing import APIRoute

from app.db import get_db
from app.main import app
from app.services.arranger.storage import get_storage

BLOCKING_DEPENDENCIES = {get_db, get_storage}
BLOCKING_SOURCE = ("open(", "os.path.", "_os.path.", "shutil.", "subprocess.", "time.sleep(", "requests.")


def _outer_awaits(fn_node) -> int:
    """Awaits in the handler itself — not in functions nested inside it."""
    count = 0

    def visit(node):
        nonlocal count
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                continue
            if isinstance(child, (ast.Await, ast.AsyncFor, ast.AsyncWith)):
                count += 1
            visit(child)

    visit(fn_node)
    return count


def _blocking_reasons(endpoint, source: str):
    reasons = []
    for param in inspect.signature(endpoint).parameters.values():
        if isinstance(param.default, Depends) and param.default.dependency in BLOCKING_DEPENDENCIES:
            reasons.append(f"Depends({param.default.dependency.__name__})")
    reasons += [marker.rstrip("(.") for marker in BLOCKING_SOURCE if marker in source]
    return reasons


def _offenders():
    found = []
    for route in app.routes:
        if not isinstance(route, APIRoute):
            continue
        endpoint = inspect.unwrap(route.endpoint)
        if not inspect.iscoroutinefunction(endpoint):
            continue
        source = textwrap.dedent(inspect.getsource(endpoint))
        fn = next(n for n in ast.walk(ast.parse(source)) if isinstance(n, ast.AsyncFunctionDef))
        if _outer_awaits(fn):
            continue
        reasons = _blocking_reasons(endpoint, source)
        if reasons:
            found.append(f"{sorted(route.methods)} {route.path} ({endpoint.__module__}.{endpoint.__name__}): "
                         f"{', '.join(reasons)}")
    return found


def test_no_async_route_handler_blocks_the_event_loop():
    offenders = _offenders()
    assert offenders == [], "async handlers that await nothing but block:\n  " + "\n  ".join(offenders)


def test_the_guard_sees_a_blocking_async_handler(monkeypatch):
    """The guard itself works: a planted `async def` handler with a DB session is caught."""
    from fastapi import APIRouter
    from sqlalchemy.orm import Session

    router = APIRouter()

    @router.get("/__s215_canary")
    async def canary(db: Session = Depends(get_db)):  # noqa: B008
        return {"n": db.execute("select 1")}

    monkeypatch.setattr(app.router, "routes", list(app.router.routes) + list(router.routes))
    assert any("__s215_canary" in o for o in _offenders())
