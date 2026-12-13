"""
Bridge to the shared contract package (sas-arranger/packages/contract, the
Local Arranger's ops engine), bundled to vendor/contract.mjs by
contract_cli/build.sh and run under node — the generator_bridge pattern.

Unlike the brain bridge there is NO fallback. Applying a client's ops
differently from the desktop would fork the arrangement silently (plan §5.2
rule 7), so an engine the gateway can't run is ContractUnavailable (→ 503)
and an engine that refuses is ContractEngineError (→ 502). The engine's
version is the sync protocol's contract_version: a client on another version
gets 409 "update required", never an apply.
"""
import json
import logging
import os
import shutil
import subprocess
from typing import Any, Dict, List, Optional, Tuple

from app.config import settings

logger = logging.getLogger(__name__)


class ContractUnavailable(RuntimeError):
    """node or the bundle is missing, or the bundle isn't the pinned version."""


class ContractEngineError(RuntimeError):
    """The engine ran and failed (refusal, crash, timeout, garbage output)."""


# (js_path, mtime) → (version, schema): one probe per bundle file, re-probed
# when a rebuild changes the file.
_VERSION_CACHE: Dict[Tuple[str, float], Tuple[str, str]] = {}


class NodeContractEngine:
    def __init__(
        self,
        js_path: Optional[str] = None,
        node: Optional[str] = None,
        timeout: Optional[float] = None,
    ) -> None:
        self.js_path = js_path or settings.arranger_contract_js_path
        self.node = node or settings.arranger_node_path
        self.timeout = timeout or settings.arranger_contract_timeout_seconds

    # -- plumbing -------------------------------------------------------------

    def _invocation(self) -> List[str]:
        node = shutil.which(self.node)
        if node is None:
            raise ContractUnavailable(f"node not found ({self.node})")
        if not self.js_path or not os.path.isfile(self.js_path):
            raise ContractUnavailable(f"contract bundle missing ({self.js_path})")
        return [node, self.js_path]

    def _call(self, payload: Dict[str, Any]) -> Any:
        """Run one mode; its `result`, or ContractEngineError."""
        cmd = self._invocation()
        mode = payload.get("mode")
        try:
            proc = subprocess.run(
                cmd,
                input=json.dumps(payload, allow_nan=False).encode("utf-8"),
                capture_output=True,
                timeout=self.timeout,
            )
        except subprocess.TimeoutExpired as exc:
            raise ContractEngineError(f"contract engine timed out after {self.timeout}s ({mode})") from exc
        except OSError as exc:
            raise ContractUnavailable(f"contract engine could not start: {exc}") from exc
        if proc.returncode != 0:
            detail = proc.stderr.decode("utf-8", "replace").strip()[-500:]
            raise ContractEngineError(f"contract engine exited {proc.returncode} ({mode}): {detail}")
        try:
            reply = json.loads(proc.stdout.decode("utf-8"))
        except ValueError as exc:
            raise ContractEngineError(f"contract engine returned invalid JSON ({mode})") from exc
        if not isinstance(reply, dict):
            raise ContractEngineError(f"contract engine returned invalid JSON ({mode})")
        if not reply.get("ok"):
            raise ContractEngineError(str(reply.get("error") or "contract engine refused")[:500])
        return reply.get("result")

    # -- the engine surface ---------------------------------------------------

    def version(self) -> str:
        return self._probe()[0]

    def schema(self) -> str:
        return self._probe()[1]

    def _probe(self) -> Tuple[str, str]:
        self._invocation()
        key = (self.js_path, os.path.getmtime(self.js_path))
        cached = _VERSION_CACHE.get(key)
        if cached is None:
            result = self._call({"mode": "version"}) or {}
            cached = (str(result.get("version") or ""), str(result.get("schema") or ""))
            if not cached[0]:
                raise ContractEngineError("contract engine reported no version")
            _VERSION_CACHE[key] = cached
        pinned = settings.arranger_contract_version
        if pinned and cached[0] != pinned:
            raise ContractUnavailable(
                f"contract bundle is {cached[0]} but the gateway pins {pinned} — rebuild vendor/contract.mjs"
            )
        return cached

    def validate_doc(self, doc: Any) -> List[str]:
        return list((self._call({"mode": "validate_doc", "doc": doc}) or {}).get("problems") or [])

    def apply(self, doc: Optional[Dict[str, Any]], ops: List[Dict[str, Any]],
              catalog: Dict[str, Any],
              contract_opts: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """applyOps + validateDoc + lowerLiteral (+ toContract when
        contract_opts are given) in one node run:
        {doc, applied, inverse, dropped, problems, lowered|null, contract|null}."""
        self._probe()
        payload = {"mode": "apply", "doc": doc, "ops": ops, "catalog": catalog}
        if contract_opts is not None:
            payload["contract_opts"] = contract_opts
        return self._call(payload)

    def lower(self, doc: Dict[str, Any], catalog: Dict[str, Any],
              contract_opts: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """{problems, lowered|null, contract|null}."""
        self._probe()
        payload = {"mode": "lower", "doc": doc, "catalog": catalog}
        if contract_opts is not None:
            payload["contract_opts"] = contract_opts
        return self._call(payload)

    def contract_to_doc(self, contract: Dict[str, Any],
                        opts: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """A cloud draft's plan.matrix as a new document ({doc, notes}), or None."""
        self._probe()
        return self._call({"mode": "contract_to_doc", "contract": contract, "opts": opts})


def get_contract_engine() -> NodeContractEngine:
    """FastAPI dependency (tests override it with a fake)."""
    return NodeContractEngine()
