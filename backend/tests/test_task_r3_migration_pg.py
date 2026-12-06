"""Run the Task expand and its loss guard only on a test-owned database."""

import asyncio

import asyncpg
import pytest
from test_mimi_collection_fallback_pg import isolated_0017  # noqa: F401
from test_mimi_collection_migration_pg import migrate

pytestmark = pytest.mark.pg


def test_task_0025_preserves_0024_rows_and_refuses_loss(request):
    url = request.getfixturevalue("isolated_0017")
    migrate(url, "upgrade", "0024")

    async def seed():
        conn = await asyncpg.connect(url)
        try:
            return dict(
                await conn.fetchrow(
                    "INSERT INTO microsched.task (title, status, due_at, completed_at) "
                    "VALUES ('legacy', 'completed', '2030-01-02 17:00+00', now()) "
                    "RETURNING id, due_precision, due_on, due_at, status, completed_at, "
                    "collection_version"
                )
            )
        finally:
            await conn.close()

    original = asyncio.run(seed())
    identity = original["id"]
    migrate(url, "upgrade", "0025")

    async def assert_expanded_without_rewrite():
        conn = await asyncpg.connect(url)
        try:
            row = await conn.fetchrow("SELECT * FROM microsched.task WHERE id=$1", identity)
            assert {key: row[key] for key in original} == original
            assert all(
                row[column] is None
                for column in (
                    "starts_on",
                    "outcome_at",
                    "terminal_outcome",
                    "last_transition_id",
                    "last_transition_from_version",
                    "last_transition_target",
                )
            )
        finally:
            await conn.close()

    asyncio.run(assert_expanded_without_rewrite())
    migrate(url, "downgrade", "0024")
    migrate(url, "upgrade", "0025")
    asyncio.run(assert_expanded_without_rewrite())

    async def set_range():
        conn = await asyncpg.connect(url)
        try:
            with pytest.raises(asyncpg.CheckViolationError, match="ck_task_range_shape"):
                await conn.execute(
                    "UPDATE microsched.task SET starts_on = '2030-01-04' WHERE id=$1", identity
                )
            # 17:00 UTC is midnight on the next civil day in Vietnam.
            await conn.execute(
                "UPDATE microsched.task SET starts_on = '2030-01-03' WHERE id=$1", identity
            )
            with pytest.raises(asyncpg.CheckViolationError, match="ck_task_terminal_outcome_shape"):
                await conn.execute(
                    "UPDATE microsched.task SET terminal_outcome='skipped' WHERE id=$1", identity
                )
        finally:
            await conn.close()

    asyncio.run(set_range())
    refused = migrate(url, "downgrade", "0024", expected=1)
    assert "Task ranges or transition receipts would be lost" in refused

    async def replace_range_with_receipt():
        conn = await asyncpg.connect(url)
        try:
            assert (
                await conn.fetchval("SELECT version_num FROM microsched.alembic_version") == "0025"
            )
            await conn.execute(
                "UPDATE microsched.task SET starts_on=NULL, "
                "last_transition_id=uuidv7(), last_transition_from_version=collection_version, "
                "last_transition_target=status WHERE id=$1",
                identity,
            )
        finally:
            await conn.close()

    asyncio.run(replace_range_with_receipt())
    refused = migrate(url, "downgrade", "0024", expected=1)
    assert "Task ranges or transition receipts would be lost" in refused
