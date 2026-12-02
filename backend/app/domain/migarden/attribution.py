"""Read purpose from authenticated session evidence and immutable app records."""

from sqlalchemy import and_, case, func, or_, select

from app.domain.migarden.models import CommandRecord, ConfigRecord, SessionRecord
from app.domain.migarden.schedule_controls import RECEIPT_KEY
from app.domain.migarden.wire import BINDING


def session_evidence(report):
    # Callers join reports by the session's durable start/end event IDs.
    return and_(
        report.kind.in_(("session_started", "session_ended")),
        report.source == SessionRecord.source,
        report.config_ref == SessionRecord.config_ref,
        or_(
            report.boot_id == SessionRecord.boot_id,
            # A recovery receipt can identify a remote START without proving duration.
            and_(
                SessionRecord.source == "remote",
                report.kind == "session_ended",
                report.result == "unknown",
            ),
        ),
        report.body["session_id"].as_string() == SessionRecord.session_id,
        report.body["request_id"].as_string().is_not_distinct_from(SessionRecord.request_id),
    )


def reservation_evidence(report):
    reservation = report.body["payload"]["reservation"]
    entry = func.jsonb_build_object(
        "reservation_id",
        reservation["reservation_id"],
        "at",
        reservation["scheduled_at"],
    )
    configured = (
        select(ConfigRecord.config_ref)
        .where(
            ConfigRecord.config_ref == SessionRecord.config_ref,
            ConfigRecord.bundle["schedule_controls"]["reservations"].contains(
                func.jsonb_build_array(entry)
            ),
        )
        .correlate(SessionRecord, report)
        .exists()
    )
    return and_(
        session_evidence(report),
        report.body[RECEIPT_KEY]["binding_ref"].as_string() == BINDING,
        configured,
    )


def reported_session_purpose(*reports):
    matching_report = or_(*(session_evidence(report) for report in reports))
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
        (
            and_(
                SessionRecord.source == "reservation",
                or_(*(reservation_evidence(report) for report in reports)),
            ),
            "plant",
        ),
    )
