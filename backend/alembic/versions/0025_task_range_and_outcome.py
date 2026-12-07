"""Expand Task ranges and terminal outcomes without rewriting existing rows."""

from alembic import op

revision = "0025"
down_revision = "0024"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE microsched.task
          ADD COLUMN starts_on date,
          ADD COLUMN terminal_outcome text,
          ADD COLUMN outcome_at timestamptz,
          ADD COLUMN last_transition_id uuid,
          ADD COLUMN last_transition_from_version bigint,
          ADD COLUMN last_transition_target text,
          ADD CONSTRAINT ck_task_range_shape CHECK (
            starts_on IS NULL OR COALESCE((
              due_precision = 'date' AND due_at IS NULL AND due_on >= starts_on
            ) OR (
              COALESCE(due_precision, 'datetime') = 'datetime' AND due_on IS NULL
              AND (due_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= starts_on
            ), false)
          ),
          ADD CONSTRAINT ck_task_transition_receipt_shape CHECK (
            (last_transition_id IS NULL AND last_transition_from_version IS NULL
              AND last_transition_target IS NULL)
            OR (
              last_transition_id IS NOT NULL AND last_transition_from_version IS NOT NULL
              AND last_transition_target IS NOT NULL
              AND last_transition_target IN (
                'open', 'completed', 'skipped', 'partial', 'unsatisfactory'
              )
              AND last_transition_from_version >= 1
              AND last_transition_from_version < collection_version
            )
          ),
          ADD CONSTRAINT ck_task_terminal_outcome_shape CHECK (
            (terminal_outcome IS NULL AND outcome_at IS NULL) OR (
              terminal_outcome IS NOT NULL
              AND terminal_outcome IN ('skipped', 'partial', 'unsatisfactory')
              AND status = 'completed' AND completed_at IS NULL AND outcome_at IS NOT NULL
              AND last_transition_id IS NOT NULL AND terminal_outcome = last_transition_target
            )
          )
        """)


def downgrade() -> None:
    # Local/CI only. Stop writers and retain the expanded schema for app rollback.
    op.execute("LOCK TABLE microsched.task IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM microsched.task
            WHERE starts_on IS NOT NULL OR last_transition_id IS NOT NULL
          ) THEN
            RAISE EXCEPTION
              'cannot downgrade 0025: Task ranges or transition receipts would be lost'
              USING ERRCODE = 'check_violation';
          END IF;
        END;
        $$
        """)
    op.execute("""
        ALTER TABLE microsched.task
          DROP CONSTRAINT ck_task_terminal_outcome_shape,
          DROP CONSTRAINT ck_task_transition_receipt_shape,
          DROP CONSTRAINT ck_task_range_shape,
          DROP COLUMN last_transition_target,
          DROP COLUMN last_transition_from_version,
          DROP COLUMN last_transition_id,
          DROP COLUMN outcome_at,
          DROP COLUMN terminal_outcome,
          DROP COLUMN starts_on
        """)
