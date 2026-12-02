"""Read purpose from authenticated session evidence and immutable app records."""

from sqlalchemy import and_, case, or_, select

from app.domain.migarden.models import CommandRecord, ConfigRecord, SessionRecord


def reported_session_purpose(*reports):
    # Callers join reports by the session's durable start/end event IDs.
    matching_report = or_(
        *(
            and_(
                report.kind.in_(("session_started", "session_ended")),
                report.source == SessionRecord.source,
                report.config_ref == SessionRecord.config_ref,
                or_(
                    report.boot_id == SessionRecord.boot_id,
                    # Cross-boot interruption evidence can identify the START
                    # without proving any time on output.
                    and_(
                        SessionRecord.source == "remote",
                        report.kind == "session_ended",
                        report.result == "unknown",
                    ),
                ),
                report.body["session_id"].as_string() == SessionRecord.session_id,
                report.body["request_id"]
                .as_string()
                .is_not_distinct_from(SessionRecord.request_id),
            )
            for report in reports
        )
    )
    remote_purpose = (
        select(CommandRecord.purpose)
        .where(
            CommandRecord.request_id == SessionRecord.request_id,
            CommandRecord.kind == "start",
            CommandRecord.grant_id.is_not(None),
            CommandRecord.boot_id == SessionRecord.boot_id,
            CommandRecord.config_ref == SessionRecord.config_ref,
        )
        .correlate(SessionRecord)
        .scalar_subquery()
    )
    # In wire v1 the enabled schedule in this exact bundle is for plant watering.
    # A forecast, skipped occurrence or missing configuration cannot prove it ran.
    enabled_schedule = (
        select(ConfigRecord.config_ref)
        .where(
            ConfigRecord.config_ref == SessionRecord.config_ref,
            ConfigRecord.bundle["schedule"]["enabled"].as_boolean().is_(True),
        )
        .correlate(SessionRecord)
        .exists()
    )
    return case(
        (and_(matching_report, SessionRecord.source == "remote"), remote_purpose),
        (
            and_(
                matching_report,
                SessionRecord.source == "schedule",
                SessionRecord.request_id.is_(None),
                enabled_schedule,
            ),
            "plant",
        ),
    )
