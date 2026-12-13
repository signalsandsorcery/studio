"""Rollback helper for migration 012 (docs/deploy-local-arranger-sync.md §5).

Deletes every DESKTOP lineage (arrangements.origin = 'desktop'; their drafts,
render jobs and feedback cascade) so `alembic downgrade 011` leaves no
desktop rows posing as cloud drafts. The desktop is the truth: after the fix
it re-syncs them. Cloud lineages are never touched.

    python -m app.services.arranger.rollback_012          # dry run: counts only
    python -m app.services.arranger.rollback_012 --yes    # delete

It lives in the app package (not scripts/) because the image only ships
app/: the runbook runs it with `fly ssh console`.
"""
import sys

from sqlalchemy import text


def drop_desktop_lineages(session, apply: bool) -> dict:
    counts = {
        "arrangements": session.execute(text(
            "SELECT count(*) FROM arrangements WHERE origin = 'desktop'")).scalar(),
        "drafts": session.execute(text(
            "SELECT count(*) FROM drafts d JOIN arrangements a ON a.id = d.arrangement_id "
            "WHERE a.origin = 'desktop'")).scalar(),
    }
    if apply:
        session.execute(text("DELETE FROM arrangements WHERE origin = 'desktop'"))
        session.commit()
    return counts


def main(argv) -> int:
    from app.db import SessionLocal

    apply = "--yes" in argv
    with SessionLocal() as session:
        counts = drop_desktop_lineages(session, apply)
    verb = "deleted" if apply else "would delete (dry run; pass --yes)"
    print(f"{verb}: {counts['arrangements']} desktop arrangements, {counts['drafts']} drafts")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
