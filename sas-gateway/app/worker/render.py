"""
Render pipeline execution: materialize blobs, run the compiled plan through
sas-audio-tool, master → encode (ffmpeg AAC) → peaks → upload artifacts.

Determinism boundary (blueprint §5): everything through master.wav is the
guarantee (master_wav_hash recorded); the AAC encode and peaks JSON are
derived artifacts outside it.
"""
import hashlib
import json
import logging
import os
import shutil
import subprocess
from datetime import datetime
from typing import Any, Dict, Iterable, List, Optional

from sqlalchemy.orm import Session

from app.config import settings
from app.models.arranger import Bundle, Draft, Project, RenderJob
from app.services.arranger.storage import TigrisStorage, blob_key, draft_key
from app.worker import disk
from app.worker.compiler import compile_render_plan, contract_blob_hashes
from app.services.arranger.duel_priors import load_priors, prior_lines

logger = logging.getLogger(__name__)


class RenderError(RuntimeError):
    """A render failed. `retryable=False` marks a deterministic failure (a
    verbal edit the model cannot apply, a draft with no matrix) that the
    poller must fail terminally instead of burning the job's remaining
    attempts — and the user's tokens — on identical re-runs."""

    def __init__(self, message: str, *, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def renderer_version(audio_tool_path: str) -> str:
    """Identity of the DSP kernel: content hash of the binary itself."""
    try:
        return "tool-" + sha256_file(audio_tool_path)[:12]
    except OSError:
        return "tool-unknown"


def _run(cmd: List[str], label: str) -> str:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-2000:]
        raise RenderError(f"{label} failed (exit {proc.returncode}): {tail}")
    return proc.stdout


def ensure_blobs(
    storage: TigrisStorage,
    user_id: str,
    project_id: str,
    hashes: List[str],
    cache_dir: str,
) -> Dict[str, str]:
    """Download (and sha-verify) each blob into the content-addressed cache.
    S-384: the blobs are leased to the calling job (disk.job_scope) before
    the cache is looked at, a hit refreshes the LRU clock, and a download
    first evicts when the disk is low."""
    os.makedirs(cache_dir, exist_ok=True)
    disk.lease_blobs(hashes)
    paths: Dict[str, str] = {}
    for sha in hashes:
        dest = os.path.join(cache_dir, sha)
        if os.path.exists(dest):
            disk.touch(dest)
        else:
            disk.ensure_free_space(cache_dir)
            tmp = dest + ".part"
            storage.download_file(blob_key(user_id, project_id, sha), tmp)
            actual = sha256_file(tmp)
            if actual != sha:
                os.remove(tmp)
                raise RenderError(f"blob {sha[:12]} hash mismatch after download")
            os.replace(tmp, dest)
        paths[sha] = dest
    return paths


def wav_fmt(path: str) -> str:
    """RIFF fmt-chunk probe: 'pcm16' / 'pcm24' / 'float32' / 'ext<bits>' /
    'not-wav'. Freeze pushes integer PCM; anything else means a stem entered
    the bundle through a side door and will break python-side readers
    (seam_bed conditioning) even though dr_wav copes — worth one loud line
    BEFORE a seam dies mid-render."""
    try:
        with open(path, "rb") as f:
            head = f.read(12)
            if len(head) < 12 or head[:4] != b"RIFF" or head[8:12] != b"WAVE":
                return "not-wav"
            while True:
                hdr = f.read(8)
                if len(hdr) < 8:
                    return "not-wav"
                cid, size = hdr[:4], int.from_bytes(hdr[4:8], "little")
                if cid == b"fmt ":
                    body = f.read(min(size, 16))
                    code = int.from_bytes(body[0:2], "little")
                    bits = int.from_bytes(body[14:16], "little") if len(body) >= 16 else 0
                    if code == 1:
                        return "pcm%d" % bits
                    if code == 3:
                        return "float%d" % bits
                    return "ext%d" % bits  # 65534 EXTENSIBLE et al.
                f.seek(size + (size & 1), os.SEEK_CUR)
    except OSError:
        return "not-wav"


def probe_blob_formats(blob_paths: Dict[str, str]) -> Dict[str, int]:
    """Format histogram over the ensured blobs; warns per non-integer-PCM."""
    counts: Dict[str, int] = {}
    for sha, path in sorted(blob_paths.items()):
        fmt = wav_fmt(path)
        counts[fmt] = counts.get(fmt, 0) + 1
        if not fmt.startswith("pcm"):
            logger.warning("arranger.blob_fmt %s: %s — python wave readers "
                           "cannot ingest this stem", sha[:12], fmt)
    return counts


def acceptance_counts(contract: dict) -> Dict[str, int]:
    """What this contract actually asks of the renderer — logged at
    render_done so a draft that quietly lost its beds or treatments is
    visible in one line, without pulling the contract from the DB."""
    blocks = contract.get("blocks") or []
    sections = [b for b in blocks if b.get("kind") == "section"]
    blends = [b for b in blocks if b.get("kind") == "blend"]
    return {
        "sections": len(sections),
        "blends": len(blends),
        "beds_requested": sum(1 for b in blends if b.get("bed_request")),
        "beds_fulfilled": sum(1 for b in blends if b.get("bed")),
        "lanes": sum(len(b.get("lanes") or []) for b in blocks),
        "treatments": sum(len(b.get("treatments") or []) for b in blocks),
        "panned_stems": sum(
            1 for v in ((contract.get("mix") or {}).get("stem_pan") or {}).values() if v
        ),
    }


def _under(path: str, root: str) -> bool:
    real = os.path.realpath(path)
    return os.path.commonpath([real, root]) == root and real != root


def confine_plan(plan: dict, work_dir: str, blob_paths: Optional[Iterable[str]] = None) -> None:
    """S-172: refuse a plan (before ANY step runs) that would write outside
    its work dir or read anything but a declared blob or one of its own work
    files. Paths are compared after realpath, so '..' and symlinks count.
    The compiler already names files only from safe ids; this is the
    independent second guard."""
    root = os.path.realpath(work_dir)
    blobs = {os.path.realpath(p) for p in (blob_paths or ())}
    for i, step in enumerate(plan["steps"]):
        outputs = [step["output"]] if "output" in step else []
        inputs = ([step["input"]] if "input" in step else []) + list(step.get("inputs") or [])
        inputs += [inp["path"] for inp in (step.get("spec") or {}).get("inputs") or []]
        for path in outputs:
            if not isinstance(path, str) or not _under(path, root):
                raise RenderError(f"plan step[{i}] writes outside its work dir: {str(path)[:200]}",
                                  retryable=False)
        for path in inputs:
            if not isinstance(path, str) or not (
                    os.path.realpath(path) in blobs or _under(path, root)):
                raise RenderError(f"plan step[{i}] reads an input that is neither a blob nor a "
                                  f"work file: {str(path)[:200]}", retryable=False)


def execute_plan(plan: dict, work_dir: str, *, blob_paths: Any = None) -> None:
    """Run a compiled plan. `blob_paths` ({sha: path} or paths) are the only
    files outside `work_dir` it may read; confine_plan checks first."""
    if isinstance(blob_paths, dict):
        blob_paths = blob_paths.values()
    confine_plan(plan, work_dir, blob_paths)
    tool = settings.arranger_audio_tool_path
    for i, step in enumerate(plan["steps"]):
        op = step["op"]
        if op == "trim-range":
            cmd = [tool, "trim-range",
                   "--input", step["input"], "--output", step["output"],
                   "--bpm", str(step["bpm"]),
                   "--start-beat", str(step["start_beat"]),
                   "--duration-beats", str(step["duration_beats"])]
            if step.get("reverse"):
                cmd.append("--reverse")
            _run(cmd, f"step[{i}] trim-range")
        elif op == "filter-sweep":
            _run(
                [tool, "filter-sweep",
                 "--input", step["input"], "--output", step["output"],
                 "--type", step["type"],
                 "--start-hz", str(step["start_hz"]),
                 "--end-hz", str(step["end_hz"]),
                 "--curve", "linear" if step.get("curve") == "linear" else "exp"],
                f"step[{i}] filter-sweep",
            )
        elif op == "tape-stop":
            _run(
                [tool, "tape-stop",
                 "--input", step["input"], "--output", step["output"],
                 "--direction", "stop",
                 "--span-seconds", str(step["span_seconds"]),
                 "--curve", "exp"],
                f"step[{i}] tape-stop",
            )
        elif op == "reverb":
            _run(
                [tool, "reverb",
                 "--input", step["input"], "--output", step["output"],
                 "--room-size", str(step["room_size"]),
                 "--damping", str(step["damping"]),
                 "--wet-level", str(step["wet_level"])],
                f"step[{i}] reverb",
            )
        elif op == "mix":
            spec_path = os.path.join(work_dir, f"mix_spec_{i}.json")
            with open(spec_path, "w") as f:
                json.dump(step["spec"], f)
            _run([tool, "mix", "--spec", spec_path, "--output", step["output"]],
                 f"step[{i}] mix")
        elif op == "concat":
            cmd = [tool, "concat"]
            for path in step["inputs"]:
                cmd += ["--input", path]
            cmd += ["--output", step["output"]]
            _run(cmd, f"step[{i}] concat")
        elif op == "normalize":
            _run(
                [tool, "normalize", "--input", step["input"], "--output", step["output"],
                 "--mode", "lufs", "--target-lufs", str(step["target_lufs"])],
                f"step[{i}] normalize",
            )
        elif op == "limit":
            _run(
                [tool, "limit", "--input", step["input"], "--output", step["output"],
                 "--threshold", str(step["threshold_db"])],
                f"step[{i}] limit",
            )
        else:
            raise RenderError(f"unknown plan op: {op}")


def _measure_lufs(master_wav: str) -> Optional[float]:
    try:
        out = _run([settings.arranger_audio_tool_path, "loudness", "--input", master_wav],
                   "loudness")
        doc = json.loads(out.strip().splitlines()[-1])
        for field in ("integrated_lufs", "lufs_i", "integrated", "lufs"):
            if isinstance(doc.get(field), (int, float)):
                return float(doc[field])
    except (RenderError, ValueError, IndexError):
        logger.warning("loudness measurement failed for %s", master_wav, exc_info=True)
    return None


def render_draft(db: Session, storage: TigrisStorage, job: RenderJob, draft: Draft) -> None:
    """Run the full pipeline for one draft. Raises RenderError on failure."""
    bundle = db.get(Bundle, draft.bundle_id)
    arrangement = draft.arrangement_id  # noqa: F841 — draft is pre-validated
    project = (
        db.query(Project)
        .join(Bundle, Bundle.project_id == Project.id)
        .filter(Bundle.id == draft.bundle_id)
        .first()
    )
    if bundle is None or project is None:
        raise RenderError("draft's bundle/project vanished")

    user_id = str(project.user_id)
    project_id = str(project.id)
    contract = draft.contract

    if draft.origin == "desktop":
        # A PREVIEW of a desktop checkpoint (S-064): its contract is the
        # literal lowering the desktop's own ops produced — render exactly
        # that. No verbal edits, no LLM upgrade, no AI seam beds, no feedback
        # carry; and the draft stays 'ready' (the desktop's mix is the truth),
        # so progress lives in preview_status.
        draft.preview_status = "rendering"
        draft.renderer_version = renderer_version(settings.arranger_audio_tool_path)
        db.commit()
        _render_contract(db, storage, job, draft, contract, user_id, project_id)
        return

    # Verbal edit: the route parked {plan.pending_edit.instruction} on a COPY
    # of the parent's contract; resolve it now (LLM maps the words onto
    # structured ops, the TS brain applies them surgically over the parent's
    # matrix). Edits fail LOUDLY — a silent no-op would gaslight the user.
    # Belt to the route-level wake: jobs can also arrive requeued or via
    # direct API paths — make sure the GPU service is booting before the
    # long LLM phase begins.
    from app.services.arranger.seam_bed import warm_inference

    warm_inference()

    pending_edit = (contract.get("plan") or {}).get("pending_edit")
    if pending_edit:
        from app.services.arranger.contract import sha256_of
        from app.services.arranger.matrix_llm import (
            ArrangerEditError,
            _feedback_lines,
            _locked_and_reroll_sections,
            apply_edit,
            redesign_contract,
        )
        from app.services.arranger.remix_service import (
            effective_dispositions,
            feedback_event_dicts,
            seam_ids_for,
            seam_subtarget_ids_for,
        )

        matrix = (contract.get("plan") or {}).get("matrix")
        if not matrix:
            raise RenderError(
                "this mix has no editable matrix (it predates matrix arranging) — "
                "create a new draft first",
                retryable=False,
            )
        # Theme brief (brain-0.18.0): read at WORKER time like the locks —
        # the brief the artist has when the remix runs is the one that counts.
        brief = project.brief if isinstance(project.brief, dict) else None
        parent_id = str(draft.parent_draft_id) if draft.parent_draft_id else None
        kind = str(pending_edit.get("kind") or "instruction")
        # LOCK context comes from the PARENT's feedback at worker time —
        # taps that landed after the route call still count.
        locked, reroll = [], []
        feedback_ctx = []
        dispositions = {}
        if parent_id:
            events = feedback_event_dicts(db, draft.parent_draft_id)
            block_ids = [b.get("block_id") for b in contract.get("blocks") or []]
            # Seam ids — zone sub-targets included — ride along so seam
            # verdicts survive into the child contract's remix node
            # (seam_bed's re-roll salt exact-matches plain seam_NN there, so
            # tail/head verdicts are provenance, never a bed re-roll);
            # _locked_and_reroll_sections never queries any of them.
            dispositions = effective_dispositions(
                events,
                block_ids + seam_ids_for(contract) + seam_subtarget_ids_for(contract),
            )
            locked, reroll = _locked_and_reroll_sections(contract, dispositions)
            feedback_ctx = _feedback_lines(db, contract, parent_id)
        # Section Duels P3: the project's priors reach the LLM as plain
        # sentences next to the feedback, and the lowering as the blob.
        duel_priors_blob = load_priors(db, project.id)
        if duel_priors_blob:
            feedback_ctx = list(feedback_ctx or []) + prior_lines(duel_priors_blob)
        style = (contract.get("plan") or {}).get("style")
        try:
            if kind == "instruction":
                upgraded = apply_edit(
                    bundle.manifest,
                    bundle.bundle_hash,
                    int(draft.seed or 0),
                    matrix,
                    str(pending_edit.get("instruction") or ""),
                    parent_id,
                    db,
                    project.user_id,
                    locked_sections=locked or None,
                    style=style,
                    brief=brief,
                )
            else:  # 'remix' | 'redesign'
                upgraded = redesign_contract(
                    bundle.manifest,
                    bundle.bundle_hash,
                    int(draft.seed or 0),
                    matrix,
                    kind=kind,
                    style=str(pending_edit.get("style") or style or "") or None,
                    feedback=feedback_ctx or None,
                    locked_sections=locked or None,
                    reroll_sections=reroll or None,
                    instruction=(
                        str(pending_edit.get("instruction"))
                        if pending_edit.get("instruction")
                        else None
                    ),
                    parent_draft_id=parent_id,
                    db=db,
                    user_id=project.user_id,
                    priors=duel_priors_blob,
                    brief=brief,
                )
        except ArrangerEditError as exc:
            # Deterministic: the same instruction fails the same way on every
            # attempt. Fail the draft now instead of 3× the LLM bill.
            raise RenderError(str(exc), retryable=False)
        # Stamp lineage + seam verdicts into the contract BEFORE it becomes
        # the immutable record: seam_bed's re-roll salt must read feedback
        # from the contract, never the DB, or render(contract, bundle) stops
        # being deterministic.
        # Only a remix/redesign HEARD the seam verdicts (they ride the redesign
        # prompt as feedback lines); a verbal edit never saw them, so stamping
        # them here would make feedback_carry count a BAD seam as "consumed"
        # by an edit that changed nothing about the handoff.
        seam_verdicts = (
            {k: v for k, v in dispositions.items() if k.startswith("seam_")}
            if kind in ("remix", "redesign")
            else {}
        )
        remix_node = dict(upgraded.get("remix") or {})
        remix_node["parent_draft_id"] = parent_id
        remix_node["epoch"] = int((contract.get("remix") or {}).get("epoch", 0)) + 1
        if seam_verdicts:
            merged = dict(remix_node.get("dispositions") or {})
            merged.update(seam_verdicts)
            remix_node["dispositions"] = merged
        upgraded["remix"] = remix_node
        draft.contract = upgraded
        draft.contract_hash = sha256_of(upgraded)
        contract = upgraded

    # LLM matrix upgrade (NEW arrangements only — a remix must preserve its
    # parent's blocks verbatim, and an llm-authored contract is never
    # re-asked). The route stored a fast procedural contract; here, with the
    # worker's time budget, one Gemini call designs the arrangement as a
    # layers×bars grid and the TS brain lowers it. Any failure → the
    # procedural contract renders exactly as stored. Mutation happens BEFORE
    # rendering — the contract that renders is the immutable record.
    generator_info = contract.get("generator") or {}
    if (
        settings.arranger_llm_enabled
        and draft.parent_draft_id is None
        and "llm" not in generator_info
    ):
        from app.services.arranger.contract import sha256_of
        from app.services.arranger.matrix_llm import try_llm_matrix_contract

        upgraded = try_llm_matrix_contract(
            bundle.manifest, bundle.bundle_hash, int(draft.seed or 0), db,
            project.user_id,
            style=(contract.get("plan") or {}).get("style"),
            brief=project.brief if isinstance(project.brief, dict) else None,
            priors=load_priors(db, project.id),
        )
        if upgraded is not None:
            draft.contract = upgraded
            draft.contract_hash = sha256_of(upgraded)
            contract = upgraded

    # Hybrid AI seams (H2): fulfill bed_requests pre-render — the contract
    # that renders pins every bed by hash, so renders stay bit-stable.
    # Inert unless ARRANGER_AI_SEAMS=1 AND sas_inference_url is set; every
    # failure leaves seams un-bedded (they render exactly as today).
    if settings.arranger_ai_seams and settings.sas_inference_url:
        from app.services.arranger.contract import sha256_of as _sha_of
        from app.services.arranger.seam_bed import fulfill_beds

        bed_work = os.path.join(settings.arranger_data_dir, "jobs", f"{job.id}_beds")
        disk.hold_dir(bed_work)  # S-384: the cleanup sweep leaves it alone
        try:
            contract = fulfill_beds(
                contract,
                storage=storage,
                user_id=user_id,
                project_id=project_id,
                blob_cache_dir=os.path.join(settings.arranger_data_dir, "blobs"),
                work_dir=bed_work,
                ensure=ensure_blobs,
            )
        finally:
            # Fulfilled beds are pinned into blob storage by hash — the
            # scratch dir was never cleaned (the later finally only rmtrees
            # jobs/{id}), leaking tens of MB per bedded render onto the
            # fixed-size Fly volume until renders failed disk-full.
            shutil.rmtree(bed_work, ignore_errors=True)
            disk.release_dir(bed_work)
        new_hash = _sha_of(contract)
        if new_hash != draft.contract_hash:
            draft.contract = contract
            draft.contract_hash = new_hash

    # Feedback carry-forward: the contract above is final, so the parent's
    # still-applicable verdicts (identical layer rosters; BAD only while the
    # block is untouched) become rows on THIS draft. Same transaction as the
    # rendering transition; idempotent on retry. Never touches the contract.
    if draft.parent_draft_id is not None:
        from app.services.arranger.feedback_carry import carry_feedback_to_child

        carry_feedback_to_child(db, draft, contract)

    draft.status = "rendering"
    draft.renderer_version = renderer_version(settings.arranger_audio_tool_path)
    db.commit()
    _render_contract(db, storage, job, draft, contract, user_id, project_id)


def _render_contract(
    db: Session,
    storage: TigrisStorage,
    job: RenderJob,
    draft: Draft,
    contract: dict,
    user_id: str,
    project_id: str,
) -> None:
    """Compile + execute + encode + upload one contract onto `draft`."""
    work_dir = os.path.join(settings.arranger_data_dir, "jobs", str(job.id))
    cache_dir = os.path.join(settings.arranger_data_dir, "blobs")
    disk.hold_dir(work_dir)  # S-384: the cleanup sweep leaves it alone
    try:
        os.makedirs(work_dir, exist_ok=True)
        hashes = contract_blob_hashes(contract)  # stems + J14 sidecars + beds
        blob_paths = ensure_blobs(storage, user_id, project_id, hashes, cache_dir)
        fmt_counts = probe_blob_formats(blob_paths)

        plan = compile_render_plan(contract, blob_paths, work_dir)
        if plan.get("silent_blocks"):
            # A lane-less blend whose bed was refused renders as silence
            # rather than failing the draft — but it is a musical hole
            # the brain should have floored; keep it visible.
            logger.warning("render: silent block(s) %s — no lanes and no bed",
                           ",".join(plan["silent_blocks"]))
        execute_plan(plan, work_dir, blob_paths=blob_paths)

        master = plan["master_wav"]
        master_hash = sha256_file(master)
        duration = plan["total_frames"] / float(plan["sample_rate"])
        lufs = _measure_lufs(master)

        peaks_path = os.path.join(work_dir, "peaks.json")
        _run([settings.arranger_audio_tool_path, "peaks",
              "--input", master, "--output", peaks_path], "peaks")

        m4a_path = os.path.join(work_dir, "draft.m4a")
        _run([settings.arranger_ffmpeg_path, "-y", "-loglevel", "error",
              "-i", master, "-c:a", "aac", "-b:a", "192k",
              "-movflags", "+faststart", m4a_path], "encode")

        audio_key = draft_key(user_id, project_id, str(draft.id), "draft.m4a")
        peaks_key = draft_key(user_id, project_id, str(draft.id), "peaks.json")
        master_key = draft_key(user_id, project_id, str(draft.id), "master.wav")
        storage.upload_file(m4a_path, audio_key, content_type="audio/mp4")
        storage.upload_file(peaks_path, peaks_key, content_type="application/json")
        # A desktop master (the real mix, S-064) is never replaced by the
        # server's preview render: the preview only supplies the m4a + peaks.
        keep_desktop_master = draft.master_source == "desktop"
        if not keep_desktop_master:
            storage.upload_file(master, master_key, content_type="audio/wav")

        draft.status = "ready"
        draft.audio_key = audio_key
        draft.peaks_key = peaks_key
        if not keep_desktop_master:
            draft.master_wav_hash = master_hash
            draft.master_key = master_key
            draft.master_source = "server"
            draft.duration_seconds = round(duration, 3)
            draft.lufs = lufs
        elif draft.duration_seconds is None:
            draft.duration_seconds = round(duration, 3)
        if draft.origin == "desktop":
            draft.preview_status = "ready"
        draft.rendered_at = datetime.utcnow()
        draft.error = None
        db.commit()
        accept = acceptance_counts(contract)
        logger.info(
            "arranger.render_done draft=%s master=%s duration=%.1fs lufs=%s "
            "sections=%d blends=%d beds=%d/%d lanes=%d treatments=%d "
            "panned=%d fmts=%s",
            draft.id, master_hash[:12], duration,
            ("%.1f" % lufs) if lufs is not None else "n/a",
            accept["sections"], accept["blends"],
            accept["beds_fulfilled"], accept["beds_requested"],
            accept["lanes"], accept["treatments"], accept["panned_stems"],
            ",".join("%s:%d" % kv for kv in sorted(fmt_counts.items())),
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        disk.release_dir(work_dir)
