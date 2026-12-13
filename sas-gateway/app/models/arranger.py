"""
Arranger domain models (Phase 0 of the Arranger program).

Frozen-project bundles pushed from the desktop app, arrangement drafts
rendered by the worker process group, and the feedback/quota tables later
phases build on. Schema rationale lives in alembic/versions/008_arranger_core.py
and sas-app/docs/arranger-blueprint.md §11-§12.

Tenancy rule: user identity comes ONLY from the verified Clerk JWT — every
lookup joins through Project.user_id. All FKs cascade from users so user
deletion is one DELETE (plus the object-store prefix delete).
"""
from datetime import date, datetime
from typing import Optional
from uuid import UUID, uuid4

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    JSON,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    false,
    text,
)
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

# JSONB on Postgres, plain JSON on SQLite (tests).
JsonColumn = JSON().with_variant(postgresql.JSONB(), "postgresql")

# BIGSERIAL on Postgres; SQLite only autoincrements INTEGER primary keys.
BigIntPk = BigInteger().with_variant(Integer(), "sqlite")


class Folder(Base):
    """A user-scoped organizational folder for arranger projects (flat, no
    nesting — mirrors the desktop app's one-level panel groupings). Deleting
    a folder NEVER deletes projects: folder_id is ON DELETE SET NULL, so its
    projects fall back to the root list."""
    __tablename__ = "folders"

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )

    def __repr__(self) -> str:
        return f"<Folder(id={self.id}, name={self.name})>"


class Project(Base):
    """An arranger-connected desktop project, identified by its document_id."""
    __tablename__ = "projects"
    __table_args__ = (
        UniqueConstraint("user_id", "document_id", name="uq_projects_user_document"),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    document_id: Mapped[str] = mapped_column(String(255), nullable=False)
    title: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    # Organization (folders + manual ordering). folder_id NULL = root list;
    # sort_order is the position WITHIN its container (folder or root).
    folder_id: Mapped[Optional[UUID]] = mapped_column(
        Uuid, ForeignKey("folders.id", ondelete="SET NULL"), nullable=True, index=True
    )
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Theme brief (migration 011, brain-0.18.0): the artist's intent for the
    # scenes — {"themes": [{"scene_id", "priority": lead|support|accent,
    # "placement": open|close?, "note"?}], "updated_at"} in first-appearance
    # order. Per PROJECT (not per bundle): it survives pushes, is edited from
    # the remix view, and reaches the brain on every prompt/lowering.
    brief: Mapped[Optional[dict]] = mapped_column(JsonColumn, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )

    def __repr__(self) -> str:
        return f"<Project(id={self.id}, document_id={self.document_id})>"


class ProjectSnapshot(Base):
    """Metadata heartbeat: the cloud's live view of a project (Phase 1)."""
    __tablename__ = "project_snapshots"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    project_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    snapshot_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    payload: Mapped[dict] = mapped_column(JsonColumn, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )


class Bundle(Base):
    """An immutable, content-addressed frozen-project snapshot."""
    __tablename__ = "bundles"
    __table_args__ = (
        UniqueConstraint("project_id", "bundle_hash", name="uq_bundles_project_hash"),
        CheckConstraint(
            "state IN ('uploading','sealed','expired','failed')", name="ck_bundles_state"
        ),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    project_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    bundle_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    manifest: Mapped[dict] = mapped_column(JsonColumn, nullable=False)
    state: Mapped[str] = mapped_column(String(20), default="uploading", nullable=False)
    bytes_total: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    bytes_reserved: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    file_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    sample_rate: Mapped[int] = mapped_column(Integer, default=48000, nullable=False)
    manifest_version: Mapped[str] = mapped_column(String(20), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    sealed_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    def __repr__(self) -> str:
        return f"<Bundle(id={self.id}, state={self.state}, hash={self.bundle_hash[:12]})>"


class Blob(Base):
    """Per-project content-dedup ledger (blueprint §11: prefix-delete tenancy)."""
    __tablename__ = "blobs"

    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    project_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    sha256: Mapped[str] = mapped_column(String(64), primary_key=True)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )


class StemSidecar(Base):
    """S-198: a compressed copy of one WAV blob for the web (migration 014).
    One row per (project, blob, format); a small job queue the worker claims
    with SKIP LOCKED. Stored at blob_key(...) + '.<ext>', under the project
    prefix (deleted with it); exempt from the storage quota."""
    __tablename__ = "stem_sidecars"
    __table_args__ = (
        UniqueConstraint("project_id", "sha256", "format", name="uq_stem_sidecars_blob_format"),
        CheckConstraint("format IN ('flac','opus')", name="ck_stem_sidecars_format"),
        CheckConstraint("state IN ('pending','running','done','failed','skipped')", name="ck_stem_sidecars_state"),
    )

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    project_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False
    )
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    format: Mapped[str] = mapped_column(String(8), nullable=False)
    state: Mapped[str] = mapped_column(String(16), default="pending", nullable=False, index=True)
    bytes: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    # The source's exact frame count / rate: the web checks a decoded
    # buffer.length against them and falls back to the WAV on a mismatch.
    frames: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    sample_rate: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    claimed_by: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    heartbeat_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


class BundleFile(Base):
    """Which blobs a bundle uses, under which logical path."""
    __tablename__ = "bundle_files"

    bundle_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("bundles.id", ondelete="CASCADE"), primary_key=True
    )
    logical_path: Mapped[str] = mapped_column(String(1000), primary_key=True)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(String(20), nullable=False)  # stem|midi|asset
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)


class Arrangement(Base):
    """Lineage root: a thread of drafts over one bundle-backed project.

    origin 'desktop' (migration 012, the Local Arranger): the lineage is the
    synced replica of one desktop ArrangementDoc (doc_id = its id); the
    desktop is the truth and moves head_draft_id by compare-and-swap ops.
    origin 'cloud': the web/AI lineage; its head is simply its newest draft.
    head_draft_id carries no FK on purpose — drafts ↔ arrangements would be
    a cycle, and drafts only ever disappear with their arrangement."""
    __tablename__ = "arrangements"
    __table_args__ = (
        UniqueConstraint("project_id", "doc_id", name="uq_arrangements_project_doc"),
        CheckConstraint("origin IN ('cloud','desktop')", name="ck_arrangements_origin"),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    project_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    head_draft_id: Mapped[Optional[UUID]] = mapped_column(Uuid, nullable=True)
    origin: Mapped[str] = mapped_column(
        String(16), default="cloud", server_default="cloud", nullable=False
    )
    doc_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)


class ArrangementShare(Base):
    """An opt-in public share link to ONE desktop arrangement (migration 013,
    S-075). The link follows the lineage HEAD at request time. The token is
    looked up by its SHA-256 (token_hash) and kept only encrypted at rest
    (token_ciphertext, Fernet under ARRANGER_SHARE_KEY) so the owner can copy
    it again. revoked_at set = dead at once; at most one live link per
    arrangement (a partial unique index)."""
    __tablename__ = "arrangement_shares"
    __table_args__ = (
        UniqueConstraint("token_hash", name="uq_arrangement_shares_token_hash"),
        Index(
            "uq_arrangement_shares_active", "arrangement_id", unique=True,
            postgresql_where=text("revoked_at IS NULL"), sqlite_where=text("revoked_at IS NULL"),
        ),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    arrangement_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("arrangements.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    token_ciphertext: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    revoked_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


class Draft(Base):
    """One generated arrangement: contract + render artifacts. Never mutated
    after render — the contract is the deterministic record."""
    __tablename__ = "drafts"
    __table_args__ = (
        CheckConstraint(
            "status IN ('queued','rendering','ready','failed')", name="ck_drafts_status"
        ),
        CheckConstraint("origin IN ('cloud','desktop')", name="ck_drafts_origin"),
        CheckConstraint(
            "preview_status IS NULL OR preview_status IN "
            "('pending','queued','rendering','ready','failed','skipped')",
            name="ck_drafts_preview_status",
        ),
        CheckConstraint(
            "master_source IS NULL OR master_source IN ('server','desktop')",
            name="ck_drafts_master_source",
        ),
        CheckConstraint(
            "proposal_source IS NULL OR proposal_source IN "
            "('generate','refresh','remix','edit','restyle','duel','device-snapshot')",
            name="ck_drafts_proposal_source",
        ),
        CheckConstraint("client_kind IS NULL OR client_kind IN ('desktop','web')",
                        name="ck_drafts_client_kind"),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    arrangement_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("arrangements.id", ondelete="CASCADE"), nullable=False, index=True
    )
    bundle_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("bundles.id", ondelete="CASCADE"), nullable=False, index=True
    )
    parent_draft_id: Mapped[Optional[UUID]] = mapped_column(
        Uuid, ForeignKey("drafts.id", ondelete="SET NULL"), nullable=True
    )
    contract: Mapped[dict] = mapped_column(JsonColumn, nullable=False)
    contract_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    seed: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    generator_version: Mapped[str] = mapped_column(String(50), nullable=False)
    orchestrator_version: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    renderer_version: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    status: Mapped[str] = mapped_column(String(20), default="queued", nullable=False)
    master_wav_hash: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    audio_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    peaks_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    master_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    duration_seconds: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    lufs: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    rendered_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    # Local Arranger sync (migration 012). A 'desktop' draft is one synced
    # checkpoint of a desktop ArrangementDoc: `doc` is the document, `ops`
    # the applied batch that produced it from its parent (NULL on the root),
    # `contract` its literal lowering. It is 'ready' at birth — the desktop's
    # own mix is the truth — and preview_status tracks the throttled server
    # preview separately. `is_proposal`: a cloud-AI result branched off a
    # desktop head; it never moves Arrangement.head_draft_id.
    origin: Mapped[str] = mapped_column(
        String(16), default="cloud", server_default="cloud", nullable=False
    )
    doc: Mapped[Optional[dict]] = mapped_column(JsonColumn, nullable=True)
    doc_hash: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    contract_version: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    ops: Mapped[Optional[list]] = mapped_column(JsonColumn, nullable=True)
    is_proposal: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    proposal_source: Mapped[Optional[str]] = mapped_column(String(16), nullable=True)
    # S-199 (migration 015): which client / device made this draft, from the
    # X-SAS-Client / X-SAS-Device headers. NULL = unattributed (older drafts,
    # or a client that sent none). origin stays the LINEAGE kind.
    client_kind: Mapped[Optional[str]] = mapped_column(String(16), nullable=True)
    device_label: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    preview_status: Mapped[Optional[str]] = mapped_column(String(16), nullable=True)
    # 'server' = the worker's render; 'desktop' = the desktop's offline master
    # (preferred for playback). master_report = {sha256, size_bytes, format,
    # lufs_i, true_peak, lra, duration_seconds} as the desktop measured it.
    master_source: Mapped[Optional[str]] = mapped_column(String(16), nullable=True)
    master_report: Mapped[Optional[dict]] = mapped_column(JsonColumn, nullable=True)

    def __repr__(self) -> str:
        return f"<Draft(id={self.id}, status={self.status})>"


class RenderJob(Base):
    """Worker queue row — claimed via SELECT ... FOR UPDATE SKIP LOCKED."""
    __tablename__ = "render_jobs"
    __table_args__ = (
        CheckConstraint(
            "state IN ('queued','running','done','failed','dead')",
            name="ck_render_jobs_state",
        ),
    )

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    draft_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("drafts.id", ondelete="CASCADE"), nullable=False, unique=True
    )
    state: Mapped[str] = mapped_column(String(20), default="queued", nullable=False)
    priority: Mapped[int] = mapped_column(Integer, default=100, nullable=False)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    max_attempts: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    claimed_by: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    heartbeat_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    queued_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


class FeedbackEvent(Base):
    """Append-only GOOD/BAD/LOCK signals per (draft, block) — Phase 4."""
    __tablename__ = "feedback_events"
    __table_args__ = (
        CheckConstraint(
            "verdict IN ('good','bad','lock','unlock')", name="ck_feedback_verdict"
        ),
    )

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    draft_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("drafts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    block_id: Mapped[str] = mapped_column(String(64), nullable=False)
    verdict: Mapped[str] = mapped_column(String(10), nullable=False)
    tap_time_seconds: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    payload: Mapped[Optional[dict]] = mapped_column(JsonColumn, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )


class Duel(Base):
    """Section Duels (pairwise king-of-the-hill search over one section of a
    draft): ONE row is both the render-queue job for a clip pair and, once
    picked, an immutable outcome in the duel log. A session is the ordered
    rows sharing (draft_id, block_id); the standing incumbent is folded from
    winners (duel_service.fold_session), never stored.

    Recipes are the raw render/apply payload (section block + adjacent blends
    + neighbour identity + provenance); features are content-hash-keyed
    families derived at write time, so the log keeps teaching after the
    draft is deleted (draft_id is SET NULL, never CASCADE)."""
    __tablename__ = "duels"
    __table_args__ = (
        CheckConstraint(
            "state IN ('queued','rendering','ready','failed')", name="ck_duels_state"
        ),
        CheckConstraint(
            "winner IS NULL OR winner IN ('a','b','both_bad')", name="ck_duels_winner"
        ),
        Index("ix_duels_draft_block_id", "draft_id", "block_id", "id"),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    project_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    draft_id: Mapped[Optional[UUID]] = mapped_column(
        Uuid, ForeignKey("drafts.id", ondelete="SET NULL"), nullable=True, index=True
    )
    block_id: Mapped[str] = mapped_column(String(64), nullable=False)
    # "B2|<scene_id>|drop" — identity of the section ACROSS drafts (block_id
    # is positional and renumbers).
    section_key: Mapped[str] = mapped_column(String(160), nullable=False, index=True)
    round: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    # 'a' when side a is the standing incumbent; NULL after a both_bad reroll
    # (two fresh challengers).
    incumbent_side: Mapped[Optional[str]] = mapped_column(String(1), nullable=True)
    vary: Mapped[str] = mapped_column(String(16), nullable=False)  # requested knob
    stage: Mapped[str] = mapped_column(String(16), nullable=False)  # reroll|one_knob
    a_recipe: Mapped[dict] = mapped_column(JsonColumn, nullable=False)
    b_recipe: Mapped[dict] = mapped_column(JsonColumn, nullable=False)
    a_features: Mapped[Optional[dict]] = mapped_column(JsonColumn, nullable=True)
    b_features: Mapped[Optional[dict]] = mapped_column(JsonColumn, nullable=True)
    a_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    b_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    a_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    b_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    state: Mapped[str] = mapped_column(String(20), default="queued", nullable=False)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    claimed_by: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # 'a' | 'b' | 'both_bad'; NULL until picked. Skip is never posted.
    winner: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    rendered_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    picked_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    def __repr__(self) -> str:
        return f"<Duel(id={self.id}, block={self.block_id}, round={self.round}, state={self.state})>"


class UserArrangerStorage(Base):
    """One row per user: storage accounting with atomic reserve/commit.

    Single-row-per-user PK means the conditional-UPDATE reserve pattern
    (audio_usage_service precedent) needs no sentinel rows.
    """
    __tablename__ = "user_arranger_storage"

    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    bytes_used: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    bytes_reserved: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )


class UserArrangerUsage(Base):
    """Daily render counts (UTC day), atomic-reserve enforced."""
    __tablename__ = "user_arranger_usage"
    __table_args__ = (
        UniqueConstraint("user_id", "day", name="uq_user_arranger_usage_day"),
    )

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    day: Mapped[date] = mapped_column(Date, nullable=False)
    renders_used: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )
