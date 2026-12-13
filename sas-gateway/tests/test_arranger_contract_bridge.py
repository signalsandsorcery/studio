"""The contract engine bridge (S-064): the shared contract package
(sas-arranger/packages/contract) run under node as vendor/contract.mjs, the
way the brain runs as vendor/generator.mjs — but with NO fallback: an apply
the gateway can't run is a 503, never a silent guess.

Plumbing is tested against a stand-in node script; the real bundle (when
built: contract_cli/build.sh) is exercised for its version, and for
apply/lower once S-053's implementations land (skipped while they throw).
"""
import re
import shutil
import textwrap
from pathlib import Path

import pytest

from app.services.arranger import contract_bridge as cb

NODE = shutil.which("node")
BUNDLE = Path(__file__).resolve().parents[1] / "vendor" / "contract.mjs"
PACKAGE = Path(__file__).resolve().parents[2] / "sas-arranger" / "packages" / "contract" / "package.json"

needs_node = pytest.mark.skipif(NODE is None, reason="node not on PATH")

STANDIN = textwrap.dedent("""
    let raw = '';
    process.stdin.on('data', (c) => (raw += c));
    process.stdin.on('end', () => {
      const input = JSON.parse(raw);
      const say = (o) => process.stdout.write(JSON.stringify(o));
      const version = process.env.STANDIN_VERSION || '9.9.9';
      switch (input.mode) {
        case 'version': return say({ ok: true, version, result: { version, schema: 'sas-arrangement/1' } });
        case 'validate_doc': return say({ ok: true, version, result: { problems: input.doc ? [] : ['empty'] } });
        case 'apply': return say({ ok: true, version, result: { doc: input.doc, applied: input.ops,
                                  inverse: [], dropped: [], problems: [], lowered: { blocks: [] } } });
        case 'refuse': return say({ ok: false, version, error: 'Error: not implemented' });
        case 'garbage': return process.stdout.write('this is not json');
        case 'crash': process.stderr.write('kaboom'); return process.exit(3);
        case 'hang': return setTimeout(() => {}, 60000);
      }
    });
""")


@pytest.fixture
def standin(tmp_path):
    path = tmp_path / "standin.mjs"
    path.write_text(STANDIN)
    return path


def _engine(path, **kw):
    return cb.NodeContractEngine(js_path=str(path), node=NODE, **kw)


def test_missing_bundle_is_unavailable(tmp_path):
    engine = cb.NodeContractEngine(js_path=str(tmp_path / "nope.mjs"), node=NODE or "node")
    with pytest.raises(cb.ContractUnavailable):
        engine.version()


def test_missing_node_is_unavailable(standin):
    engine = cb.NodeContractEngine(js_path=str(standin), node="definitely-not-node-xyz")
    with pytest.raises(cb.ContractUnavailable):
        engine.version()


@needs_node
def test_round_trip_and_version(standin):
    engine = _engine(standin)
    assert engine.version() == "9.9.9"
    assert engine.validate_doc({"x": 1}) == []
    out = engine.apply({"id": "d"}, [{"op": "rename_arrangement"}], {"scenes": [], "tracks": []})
    assert out["applied"] == [{"op": "rename_arrangement"}] and out["lowered"] == {"blocks": []}


@needs_node
def test_version_is_cached_per_bundle_file(standin):
    engine = _engine(standin)
    assert engine.version() == "9.9.9"
    standin.write_text("process.exit(1)")  # same mtime second is possible; force a new one
    import os
    import time
    os.utime(standin, (time.time() + 5, time.time() + 5))
    with pytest.raises(cb.ContractEngineError):
        engine.version()


@needs_node
@pytest.mark.parametrize("mode, needle", [
    ("refuse", "not implemented"),
    ("garbage", "invalid JSON"),
    ("crash", "kaboom"),
])
def test_engine_failures_are_loud(standin, mode, needle):
    with pytest.raises(cb.ContractEngineError) as exc:
        _engine(standin)._call({"mode": mode})
    assert needle in str(exc.value)


@needs_node
def test_a_hung_engine_times_out(standin):
    with pytest.raises(cb.ContractEngineError) as exc:
        _engine(standin, timeout=0.5)._call({"mode": "hang"})
    assert "timed out" in str(exc.value)


@needs_node
def test_a_pinned_version_guards_a_stale_bundle(standin, monkeypatch):
    monkeypatch.setattr(cb.settings, "arranger_contract_version", "1.2.3")
    with pytest.raises(cb.ContractUnavailable) as exc:
        _engine(standin).version()
    assert "1.2.3" in str(exc.value) and "9.9.9" in str(exc.value)


# ---------------------------------------------------------------------------
# The real bundle
# ---------------------------------------------------------------------------

needs_bundle = pytest.mark.skipif(
    NODE is None or not BUNDLE.exists(),
    reason="vendor/contract.mjs not built — run contract_cli/build.sh",
)


def _package_contract_version() -> str:
    """The package's exported CONTRACT_VERSION (src/version.ts)."""
    source = (PACKAGE.parent / "src" / "version.ts").read_text()
    return re.search(r"CONTRACT_VERSION\s*=\s*'([^']+)'", source).group(1)


@needs_bundle
def test_real_bundle_reports_the_packages_contract_version():
    engine = cb.NodeContractEngine(js_path=str(BUNDLE), node=NODE)
    expected = _package_contract_version()
    if engine.version() != expected:
        pytest.skip(f"vendor/contract.mjs is stale ({engine.version()} ≠ {expected}) "
                    "— run contract_cli/build.sh")
    assert engine._call({"mode": "version"})["schema"] == "sas-arrangement/1"


CATALOG = {
    "scenes": [{"id": "sc_a", "name": "A", "loopBars": 4, "meter": "4/4"},
               {"id": "sc_b", "name": "B", "loopBars": 8, "meter": "4/4"}],
    "tracks": [{"id": "t_kick", "homeSceneId": "sc_a", "stemRef": "t_kick"},
               {"id": "t_lead", "homeSceneId": "sc_b", "stemRef": "t_lead"}],
}


def _live_engine():
    engine = cb.NodeContractEngine(js_path=str(BUNDLE), node=NODE)
    try:
        engine.apply(None, [{"op": "create_arrangement", "arrangementId": "a", "projectId": "p",
                             "name": "n"}], CATALOG)
    except cb.ContractEngineError as exc:
        if "not implemented" in str(exc):
            pytest.skip("contract package applyOps not implemented yet (S-053)")
        raise
    return engine


@needs_bundle
def test_real_apply_and_lower_round_trip():
    engine = _live_engine()
    ops = [
        {"op": "create_arrangement", "arrangementId": "arr-1", "projectId": "p", "name": "Mix"},
        {"op": "insert_instance", "instanceId": "i1", "orderKey": "a0",
         "newVariant": {"variantId": "v1", "sceneId": "sc_a"}},
        {"op": "insert_instance", "instanceId": "i2", "orderKey": "a1",
         "newVariant": {"variantId": "v2", "sceneId": "sc_b"}},
        {"op": "set_layer_play", "variantId": "v2", "trackId": "t_kick", "play": "on"},
    ]
    out = engine.apply(None, ops, CATALOG)
    assert out["dropped"] == [] and out["problems"] == []
    assert engine.validate_doc(out["doc"]) == []
    blocks = out["lowered"]["blocks"]
    assert [b["block_id"] for b in blocks] == ["i1", "i2"]
    assert {lane["stem_ref"] for lane in blocks[1]["lanes"]} == {"t_kick", "t_lead"}
    assert set(out["lowered"]["stems"]) == {"t_kick", "t_lead"}
    # Replaying `applied` on the same input reproduces the doc exactly.
    again = engine.apply(None, out["applied"], CATALOG)
    assert again["doc"] == out["doc"]
