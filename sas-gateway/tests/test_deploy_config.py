"""fly.toml invariants for the arranger deploy (runbook §7, decided 2026-10-03):

- migrations run ONCE in a release machine, before any app/worker machine
  switches to the new image (`[deploy] release_command`); start.sh's own
  upgrade is then a no-op;
- the gateway pins the contract engine it runs (ARRANGER_CONTRACT_VERSION):
  a stale or mismatched bundle answers 503 instead of applying ops
  differently from the desktop. The pin MUST equal the vendored bundle — a
  re-vendor without a pin bump would 503 every sync endpoint in prod.
"""
import json
import shutil
import subprocess
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
FLY = tomllib.loads((ROOT / "fly.toml").read_text())
BUNDLE = ROOT / "vendor" / "contract.mjs"


def test_migrations_run_once_in_a_release_machine():
    assert FLY["deploy"]["release_command"] == "alembic upgrade head"


def test_the_contract_pin_matches_the_vendored_bundle():
    pin = FLY["env"]["ARRANGER_CONTRACT_VERSION"]
    if shutil.which("node") is None or not BUNDLE.exists():
        pytest.skip("vendor/contract.mjs not built — run contract_cli/build.sh")
    out = subprocess.run(["node", str(BUNDLE)], input='{"mode":"version"}', capture_output=True,
                         text=True, check=True)
    assert json.loads(out.stdout)["version"] == pin, (
        "fly.toml pins a different contract than vendor/contract.mjs — bump the pin with every re-vendor")


def test_the_runbook_and_scripts_pin_the_same_contract():
    pin = FLY["env"]["ARRANGER_CONTRACT_VERSION"]
    e2e = (ROOT / "scripts" / "local_e2e_gateway.sh").read_text()
    assert f'EXPECTED_CONTRACT="{pin}"' in e2e
    assert f"ARRANGER_CONTRACT_VERSION={pin}" in (ROOT / "docs" / "deploy-local-arranger-sync.md").read_text()


def test_every_fly_env_key_is_a_real_setting_with_a_valid_value():
    """pydantic-settings IGNORES unknown env vars, so a typo in fly.toml
    (ARRANGER_PREVEIW_MODE) would silently keep the default. Every [env] key
    must name a Settings field, and the values must validate (Literals)."""
    from app.config import Settings
    env = FLY["env"]
    fields = {name.upper() for name in Settings.model_fields}
    unknown = [k for k in env if k.upper() not in fields]
    assert unknown == [], f"fly.toml [env] keys that no setting reads: {unknown}"
    Settings(**{k.lower(): v for k, v in env.items() if k.upper() in fields})


def test_p3_switches_are_on():
    """Web parity P3 (D-083): previews render on demand; compressed stem
    sidecars (Opus-in-WebM, the measured default) are made at seal."""
    env = FLY["env"]
    assert env["ARRANGER_PREVIEW_MODE"] == "on_demand"
    assert env["ARRANGER_STEM_SIDECARS"] in ("true", True)
    assert "ARRANGER_STEM_SIDECAR_FORMAT" not in env  # stays the code default, opus
