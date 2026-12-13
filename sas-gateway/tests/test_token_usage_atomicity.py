"""
Regression test for the token-budget lost-update race.

`record_token_usage` must increment usage with an atomic DB-side
`UPDATE ... SET tokens_used = tokens_used + :n`. A read-modify-write on the ORM
object (the previous behavior) lets two concurrent requests for the same user
each read the same value, add their tokens, and commit — losing one update,
silently undercounting usage and letting the user exceed their budget.

This test simulates the race deterministically: it advances the DB row
out-of-band (as a concurrent request would) while the in-memory ORM row stays
stale, then records more usage and asserts the DB reflects BOTH increments.
"""

from datetime import date, datetime

from sqlalchemy import text

from app.models.user_token_usage import UserTokenUsage
from app.services import token_usage_service


def test_record_token_usage_increments_atomically(db, test_user):
    period_start = date.today().replace(day=1)
    daily = UserTokenUsage(
        user_id=test_user.id,
        period_start=period_start,
        day=date.today(),
        tokens_used=0,
        requests_count=0,
        created_at=datetime.utcnow(),
        updated_at=datetime.utcnow(),
    )
    monthly = UserTokenUsage(
        user_id=test_user.id,
        period_start=period_start,
        day=None,
        tokens_used=0,
        requests_count=0,
        created_at=datetime.utcnow(),
        updated_at=datetime.utcnow(),
    )
    db.add_all([daily, monthly])
    db.commit()

    # Simulate a concurrent request that already advanced the daily row to 100,
    # while our in-memory `daily` ORM object is still stale (tokens_used == 0).
    db.execute(
        text("UPDATE user_token_usage SET tokens_used = 100 WHERE id = :id"),
        {"id": daily.id},
    )

    # Record 50 more. An atomic increment adds to the DB's current value (-> 150);
    # a read-modify-write on the stale object would clobber it back to 50.
    token_usage_service.record_token_usage(db, daily, monthly, 50)

    fresh_daily = db.execute(
        text("SELECT tokens_used, requests_count FROM user_token_usage WHERE id = :id"),
        {"id": daily.id},
    ).one()
    assert fresh_daily.tokens_used == 150  # 100 (concurrent) + 50 (this) — no lost update
    assert fresh_daily.requests_count == 1

    fresh_monthly = db.execute(
        text("SELECT tokens_used FROM user_token_usage WHERE id = :id"),
        {"id": monthly.id},
    ).one()
    assert fresh_monthly.tokens_used == 50
