"""Record optional human START purpose without rewriting existing rows."""

import sqlalchemy as sa

from alembic import op

revision = "0024"
down_revision = "0023"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "migarden_command", sa.Column("purpose", sa.String(5), nullable=True), schema="microsched"
    )
    op.create_check_constraint(
        op.f("ck_migarden_command_start_purpose"),
        "migarden_command",
        "purpose IS NULL OR (kind = 'start' AND purpose IN ('free', 'plant'))",
        schema="microsched",
    )


def downgrade() -> None:
    # Local/CI only. Rolling back the app keeps the expanded schema and recorded purposes.
    op.drop_constraint(
        op.f("ck_migarden_command_start_purpose"),
        "migarden_command",
        type_="check",
        schema="microsched",
    )
    op.drop_column("migarden_command", "purpose", schema="microsched")
