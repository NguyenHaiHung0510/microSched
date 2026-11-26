"""Bounded Mimi P1 orchestration over the existing Task transaction seam."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal
from uuid import UUID, uuid7
from zoneinfo import ZoneInfo

from cryptography.exceptions import InvalidTag
from fastapi import HTTPException, status
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator
from sqlalchemy import and_, false, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent import crypto as mimi_crypto
from app.agent.billing_prices import safe_generation_billing
from app.agent.compaction import (
    CALENDAR_HISTORY_MARKER,
    VOICE_HISTORY_MARKER,
    CheckpointSource,
    active_constraint_context,
    make_checkpoint,
    make_semantic_checkpoint,
)
from app.agent.config_policy import (
    INPUT_CODEPOINT_RESOURCE_MAX,
    bind_policy,
    bind_wire_policy,
    read_policy,
    validate_input,
)
from app.agent.context import (
    TERMINAL_ADAPTER,
    AssistantText,
    Blocked,
    Clarification,
    ContextEnvelope,
    Draft,
    PendingDraft,
    PendingPreview,
    PreviewCandidate,
)
from app.agent.context_builder import (
    assemble_context,
    input_composition_observation,
    input_projection_observation,
    rebind_after_read,
    rebind_policy_budget,
)
from app.agent.contracts import ChangeOperation, ExecutionLease, FrozenChangeSet, Sensitivity
from app.agent.loop import LoopLimits, messages_final_only, run_read_loop
from app.agent.models import (
    MimiChangeSet,
    MimiConversation,
    MimiEvent,
    MimiExecutionReceipt,
    MimiFeedback,
    MimiMessage,
    MimiProviderCall,
    MimiRefreshMarker,
    MimiRun,
)
from app.agent.observations import (
    context_revision,
    conversation_metrics,
    prompt_observation,
    reported_number,
    run_costs,
)
from app.agent.openrouter import (
    AgentCompletion,
    CandidateContractError,
    ProviderCompletion,
    ProviderDispatchError,
    RouteContractError,
    build_request,
    serialized_input_bytes,
    validate_task_candidate,
)
from app.agent.openrouter import (
    complete as openrouter_complete,
)
from app.agent.openrouter import complete_stream as openrouter_complete_stream
from app.agent.openrouter import get_generation as openrouter_get_generation
from app.agent.owner_context import messages_for_evidence
from app.agent.owner_workspace import OWNER_WORKSPACE_ID
from app.agent.owner_workspace import owner_id as _owner_id
from app.agent.owner_workspace import owner_ids as _owner_ids
from app.agent.policy import checkpoint_policy_compatible, load_standard_policy
from app.agent.route_config import (
    PROFILES,
    ConfigurationChange,
    bind_configuration,
    default_configuration,
    profiles_for_ui,
    validate_configuration,
)
from app.agent.runtime import OwnerPauseRequested, run_guard_key
from app.agent.selection import (
    SELECTION_TOOL,
    SelectionCorrection,
    covered_versions,
    load_selection,
    persist_selection,
)
from app.agent.task_collection import (
    COLLECTION_CANDIDATE_TOOL,
    COLLECTION_TOOL,
    CollectionCandidate,
    PreparedCollection,
    execute_collection,
    freeze_collection,
    freeze_undo,
)
from app.agent.task_collection import (
    canonical as collection_json,
)
from app.agent.tool_activity import tool_activity
from app.agent.tools.calendar_reads import CALENDAR_READ_TOOLS, calendar_pairs_current
from app.agent.tools.registry import (
    CREATE_CANDIDATE_TOOL,
    READ_TOOLS,
    UNDO_CANDIDATE_TOOL,
    UndoCandidate,
    execute_read_tool,
)
from app.agent.working_context import (
    KIND as WORKING_KIND,
)
from app.agent.working_context import (
    WorkingHistory,
    calendar_history_sequences,
    checkpoint_for_egress,
    load_history,
    persist_confirmed,
    persist_finalized,
    voice_history_sequences,
    working_refs_current,
)
from app.core.db import get_engine, get_sessionmaker
from app.core.settings import Settings, get_settings
from app.domain.models import AuditLog, AuthSession, Task
from app.domain.tasks import TaskCreate, TaskStore
from app.web.deps import CRON_TIMER_RELOAD_INFO_KEY

POLICY_VERSION = "mimi-standard-task-create.v1"
TOOL_VERSION = "task.create.v1"
MAX_MESSAGES = 100
MAX_EVENTS = 100
MAX_CONVERSATION_TITLE = 80
PROVIDER_HISTORY_MESSAGES = 24
PROVIDER_HISTORY_BYTES = 65_536
OWNER_TIMEZONE = ZoneInfo("Asia/Ho_Chi_Minh")
_UNDO_PREVIEW_NOTICE = "Đã chuẩn bị phương án hoàn tác có kiểm tra phiên bản. Chưa áp dụng."


class CandidateCorrectionStopped(Exception):
    """The Owner stopped or superseded a run before candidate correction dispatch."""


async def _run_langgraph_agent(*args: Any, **kwargs: Any):
    """Keep the optional prototype stack out of the default application import path."""
    from app.agent.langgraph_runner import run_langgraph

    if not kwargs.get("database_url"):
        raise RouteContractError("mimi_langgraph_database_unavailable")
    try:
        return await run_langgraph(*args, **kwargs)
    except (
        ProviderDispatchError,
        RouteContractError,
        OwnerPauseRequested,
        CandidateCorrectionStopped,
    ):
        raise
    except Exception as error:
        raise RouteContractError("mimi_langgraph_checkpoint_runtime_failed") from error


def _checkpoint_failure_outcome(error: BaseException, provider_call_state: str) -> str | None:
    """Preserve journal truth when a graph checkpoint boundary refuses or fails."""
    if not isinstance(error, RouteContractError) or not str(error).startswith(
        "mimi_langgraph_checkpoint_"
    ):
        return None
    if provider_call_state == "dispatched":
        return "unknown"
    if provider_call_state == "succeeded":
        return "succeeded"
    return None


class MessageCreate(BaseModel):
    client_id: str = Field(min_length=1, max_length=160)
    content: str = Field(min_length=1, max_length=INPUT_CODEPOINT_RESOURCE_MAX)
    expected_generation: int | None = Field(default=None, ge=1)
    intent: Literal["auto", "revise_pending_preview"] = "auto"
    expected_change_set_id: UUID | None = None
    expected_change_set_digest: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    @field_validator("content")
    @classmethod
    def reject_blank_content(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content must not be blank")
        return value

    @model_validator(mode="after")
    def bind_revision_to_pending_preview(self) -> MessageCreate:
        target = (self.expected_change_set_id, self.expected_change_set_digest)
        if self.intent == "revise_pending_preview" and any(item is None for item in target):
            raise ValueError("preview revision requires id and digest")
        if self.intent == "auto" and any(item is not None for item in target):
            raise ValueError("preview target requires revise_pending_preview intent")
        return self


class ConfirmationDecision(BaseModel):
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    nonce: UUID
    decision: Literal["confirm", "reject"]


class DraftDirectionDecision(BaseModel):
    draft_id: UUID
    expected_revision: int = Field(ge=1)
    expected_content_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    decision: Literal["approve", "reject"]


async def _latest_draft_state(
    db: AsyncSession, conversation_id: UUID
) -> tuple[PendingDraft | None, MimiEvent | None]:
    ready = (
        await db.execute(
            select(MimiEvent)
            .join(MimiRun, MimiEvent.run_id == MimiRun.id)
            .where(MimiRun.conversation_id == conversation_id, MimiEvent.kind == "draft.ready")
            .order_by(MimiEvent.created_at.desc(), MimiEvent.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if ready is None:
        return None, None
    draft_id = str(ready.payload["draft_id"])
    decision = (
        await db.execute(
            select(MimiEvent)
            .join(MimiRun, MimiEvent.run_id == MimiRun.id)
            .where(
                MimiRun.conversation_id == conversation_id,
                MimiEvent.kind == "draft.direction_decision",
                MimiEvent.payload["draft_id"].as_string() == draft_id,
            )
            .order_by(MimiEvent.created_at.desc(), MimiEvent.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    state = (
        "approved"
        if decision is not None and decision.payload.get("decision") == "approve"
        else "rejected"
        if decision is not None
        else "pending"
    )
    return (
        PendingDraft(
            id=UUID(draft_id),
            revision=int(ready.payload["revision"]),
            content_sha256=str(ready.payload["content_sha256"]),
            direction_state=state,
        ),
        ready,
    )


async def decide_draft_direction(
    db: AsyncSession,
    auth: AuthSession,
    conversation_id: UUID,
    payload: DraftDirectionDecision,
) -> dict[str, Any]:
    """Bind Owner direction to one exact draft; it never confirms a preview."""

    await _conversation(db, auth, conversation_id, lock=True)
    latest, ready = await _latest_draft_state(db, conversation_id)
    if (
        latest is None
        or ready is None
        or (
            latest.id != payload.draft_id
            or latest.revision != payload.expected_revision
            or latest.content_sha256 != payload.expected_content_sha256
        )
    ):
        raise _conflict("draft_direction_stale")
    if latest.direction_state != "pending":
        if latest.direction_state == ("approved" if payload.decision == "approve" else "rejected"):
            return {"draft_id": latest.id, "state": latest.direction_state}
        raise _conflict("draft_direction_already_decided")
    await _append_event(
        db,
        ready.run_id,
        "draft.direction_decision",
        {
            "draft_id": str(latest.id),
            "expected_revision": latest.revision,
            "expected_content_sha256": latest.content_sha256,
            "decision": payload.decision,
            "actor_id": str(_owner_id(auth)),
            "decided_at": datetime.now(UTC).isoformat(),
        },
    )
    await db.flush()
    return {
        "draft_id": latest.id,
        "state": "approved" if payload.decision == "approve" else "rejected",
    }


class FeedbackCreate(BaseModel):
    client_id: str = Field(min_length=1, max_length=160)
    target_type: Literal["turn", "run", "call", "operation", "receipt"]
    target_id: str = Field(min_length=1, max_length=200)
    comment: str = Field(min_length=1, max_length=10_000)
    expected: str | None = Field(default=None, max_length=10_000)
    evidence_bundle_ids: list[UUID] = Field(default_factory=list, max_length=20)

    @field_validator("comment")
    @classmethod
    def reject_blank_comment(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("comment must not be blank")
        return value


class ConversationCreate(BaseModel):
    client_id: str | None = Field(default=None, min_length=1, max_length=160)


class ConversationRename(BaseModel):
    title: str = Field(min_length=1, max_length=MAX_CONVERSATION_TITLE)
    expected_metadata_version: int = Field(ge=1)

    @field_validator("title")
    @classmethod
    def normalize_title(cls, value: str) -> str:
        normalized = " ".join(value.split())
        if not normalized:
            raise ValueError("title must not be blank")
        return normalized


class ConversationStateChange(BaseModel):
    expected_metadata_version: int = Field(ge=1)


def _canonical_digest(value: dict[str, Any]) -> str:
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _manifest_receipt(envelope: ContextEnvelope) -> dict[str, Any]:
    """Expose provenance metadata, never the source rows or untrusted query prose."""

    manifest = envelope.manifest
    return {
        "manifest_sha256": manifest.sha256(),
        "policy_id": manifest.policy_id,
        "policy_sha256": manifest.policy_sha256,
        **(
            {
                "system_prefix_sha256": manifest.system_prefix_sha256,
                "owner_memory": manifest.owner_memory.model_dump(mode="json"),
            }
            if manifest.owner_memory is not None
            else {}
        ),
        "tool_registry_sha256": manifest.tool_registry_sha256,
        "output_schema_sha256": manifest.output_schema_sha256,
        "checkpoint_id": str(manifest.checkpoint_id) if manifest.checkpoint_id else None,
        "checkpoint_frontier": manifest.checkpoint_frontier,
        "transcript_range": manifest.transcript_range,
        "working_history": manifest.working_history,
        "input_upper_bound": manifest.budget.serialized_input_upper_bound,
        "input_measurement": "serialized_bytes",
        "compaction_trigger_tokens": manifest.budget.compaction_trigger_tokens,
        "budget": manifest.budget.model_dump(mode="json"),
        "route": manifest.route.model_dump(mode="json"),
        "context_limit": manifest.budget.context_limit,
        "output_reserve": manifest.budget.output_reserve,
        "remaining_turns": manifest.budget.remaining_turns,
        "remaining_tool_calls": manifest.budget.remaining_tool_calls,
        "requested_model": manifest.route.requested_model,
        "requested_effort": manifest.route.requested_effort,
        "sources": [
            {
                "source_id": source.source_id,
                "source_type": source.source_type,
                "count": source.count,
                "coverage": source.coverage,
                "omitted_fields": source.omitted_fields,
                "data_as_of": source.data_as_of.isoformat() if source.data_as_of else None,
                "has_next_cursor": source.next_cursor is not None,
                "content_sha256": source.content_sha256,
                "version": source.version,
            }
            for source in manifest.sources
        ],
    }


def _reported_usage(usage: dict[str, Any] | None) -> dict[str, int | float]:
    """Return only buyer-reported numeric usage; absence is not estimated as zero."""

    if not isinstance(usage, dict):
        return {}
    reported: dict[str, int | float] = {}
    for key in ("prompt_tokens", "completion_tokens", "total_tokens", "cost", "cached_tokens"):
        value = usage.get(key)
        if reported_number(value) is not None:
            reported[key] = value
    for field, output in (
        ("prompt_tokens_details", "cache_read_tokens"),
        ("completion_tokens_details", "reasoning_tokens"),
    ):
        details = usage.get(field)
        key = "cached_tokens" if field == "prompt_tokens_details" else "reasoning_tokens"
        if isinstance(details, dict):
            value = details.get(key)
            if reported_number(value) is not None:
                reported[output] = value
    details = usage.get("prompt_tokens_details")
    if isinstance(details, dict):
        for source, target in (
            ("cached_tokens", "cached_tokens"),
            ("cache_write_tokens", "cache_write_tokens"),
        ):
            if reported_number(details.get(source)) is not None:
                reported[target] = details[source]
    return reported


async def _cached_read_is_current(db, result):
    # Empty/versionless results cannot prove current membership after restart.
    rows = result.get("rows")
    if not isinstance(rows, list) or not rows:
        return False
    for row in rows:
        try:
            source = (
                await db.execute(
                    select(Task)
                    .where(Task.id == UUID(str(row["id"])))
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
        except KeyError, ValueError, TypeError:
            return False
        if (
            source is None
            or source.is_private
            or source.deleted_at is not None
            or source.updated_at.isoformat() != row.get("source_version")
            or (
                "collection_version" in row
                and source.collection_version != row["collection_version"]
            )
        ):
            return False
    return True


def _provider_session_id(conversation_id: UUID) -> str:
    secret = (get_settings().oauth_state_secret or get_settings().app_name).encode("utf-8")
    digest = hmac.new(secret, conversation_id.bytes, hashlib.sha256).hexdigest()
    return f"mimi-{digest[:32]}"


def _not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Mimi resource not found")


def _conflict(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


async def _append_event(
    db: AsyncSession,
    run_id: UUID,
    kind: str,
    payload: dict[str, Any],
) -> int:
    # The run row is the per-run append fence. Cancellation, provider progress,
    # confirmation and reconciliation can therefore never reuse a sequence.
    await db.execute(select(MimiRun.id).where(MimiRun.id == run_id).with_for_update())
    latest = (
        await db.execute(select(func.max(MimiEvent.sequence)).where(MimiEvent.run_id == run_id))
    ).scalar_one()
    sequence = (latest or 0) + 1
    db.add(MimiEvent(run_id=run_id, sequence=sequence, kind=kind, payload=payload))
    await db.flush()
    if (
        kind in {"run.terminal", "change_set.ready"}
        and payload.get("mode") != "voice"
        and get_settings().mimi_notifications_enabled
    ):
        from app.agent.notifications import queue_completion

        await queue_completion(db, run_id, sequence, kind)
    return sequence


def _deterministic_turn(
    content: str,
    task_id: UUID,
    *,
    awaiting_task_title: bool,
) -> tuple[Literal["text", "task"], str | dict[str, Any]]:
    """Deterministic local fixture only; never evidence of live model intent understanding."""
    normalized = " ".join(content.strip().split())
    folded = normalized.casefold().rstrip(".!?")
    greetings = {
        "chào",
        "chào mimi",
        "xin chào",
        "xin chào mimi",
        "hello",
        "hello mimi",
        "hi",
        "hi mimi",
    }
    if folded in greetings:
        return "text", "Chào bạn! Mình là Mimi. Hôm nay mình có thể giúp gì cho bạn?"

    action = re.fullmatch(
        r"(?is)(?:hãy\s+)?(?:tạo|thêm|lên\s+lịch|create|add)\s+"
        r"(?:một\s+)?(?:task|việc|công\s+việc|nhiệm\s+vụ)"
        r"(?:\s*[:\-]\s*|\s+)?(.*)",
        normalized,
    )
    if action is None and not awaiting_task_title:
        return (
            "text",
            "Mình đã nhận được tin nhắn. Ở route local, mình chỉ tạo preview khi "
            "bạn yêu cầu rõ ràng tạo một Task.",
        )
    title = action.group(1).strip().strip('"“”') if action is not None else normalized.strip('"“”')
    if awaiting_task_title and title.casefold() in {
        "thôi",
        "không",
        "hủy",
        "huỷ",
        "bỏ qua",
    }:
        return "text", "Được, mình sẽ không tạo preview Task cho yêu cầu đó."
    if title.casefold() in {"", "giúp tôi", "giúp mình", "cho tôi", "cho mình", "mới"}:
        return "text", "Bạn muốn đặt tiêu đề Task là gì?"
    operation_args = {
        "id": str(task_id),
        "title": title[:200],
        "status": "open",
        "priority": None,
        "due_precision": "none",
        "due_on": None,
        "due_at": None,
        "body_md": None,
        "is_private": False,
        "items": [],
    }
    return "task", operation_args


def _provider_contract_code(error: str) -> str:
    stable = re.sub(r"[^a-z0-9_]+", "_", error.casefold()).strip("_")
    return stable[:120] or "invalid_terminal"


def _transaction_lock_key(namespace: str, value: str) -> int:
    raw = hashlib.sha256(f"{namespace}:{value}".encode("utf-8")).digest()[:8]
    return int.from_bytes(raw, byteorder="big", signed=True)


def _conversation_title(content: str) -> str:
    normalized = " ".join(content.split())
    return (normalized or "Hội thoại mới")[:MAX_CONVERSATION_TITLE]


def _fallback_conversation_title(value: datetime) -> str:
    return f"Hội thoại mới · {value.astimezone(OWNER_TIMEZONE):%d/%m %H:%M}"


def _seal_conversation_title(conversation: MimiConversation, title: str) -> str:
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    return mimi_crypto.seal_content(
        dek,
        title,
        aad=mimi_crypto.conversation_title_aad(conversation.id),
    )


def _open_conversation_title(conversation: MimiConversation) -> str:
    if conversation.title_ciphertext is None:
        return _fallback_conversation_title(conversation.created_at)
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    return mimi_crypto.open_content(
        dek,
        conversation.title_ciphertext,
        aad=mimi_crypto.conversation_title_aad(conversation.id),
    )


def _encode_conversation_cursor(updated_at: datetime, conversation_id: UUID) -> str:
    raw = json.dumps(
        {"updated_at": updated_at.isoformat(), "id": str(conversation_id)},
        separators=(",", ":"),
    ).encode("utf-8")
    return urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_conversation_cursor(value: str) -> tuple[datetime, UUID]:
    try:
        padded = value + "=" * (-len(value) % 4)
        decoded = json.loads(urlsafe_b64decode(padded).decode("utf-8"))
        updated_at = datetime.fromisoformat(decoded["updated_at"])
        conversation_id = UUID(decoded["id"])
    except (ValueError, TypeError, KeyError, json.JSONDecodeError) as error:
        raise HTTPException(status_code=422, detail="invalid_conversation_cursor") from error
    if updated_at.tzinfo is None:
        raise HTTPException(status_code=422, detail="invalid_conversation_cursor")
    return updated_at, conversation_id


def _conversation_scope(auth: AuthSession):
    # STANDARD is the current Mimi contract. Namespace aliases must not expose
    # PRIVATE history through either conversation or run/receipt locators.
    return and_(
        MimiConversation.owner_id.in_(_owner_ids(auth)),
        MimiConversation.sensitivity == "standard",
        MimiConversation.is_private.is_(False),
    )


async def _conversation(
    db: AsyncSession, auth: AuthSession, conversation_id: UUID, *, lock: bool = False
) -> MimiConversation:
    statement = select(MimiConversation).where(
        MimiConversation.id == conversation_id,
        _conversation_scope(auth),
    )
    if lock:
        # The synchronous text route may already have loaded this row during
        # preflight. Compare against its generation after acquiring the lock.
        statement = statement.with_for_update().execution_options(populate_existing=True)
    row = (await db.execute(statement)).scalar_one_or_none()
    if row is None:
        raise _not_found()
    return row


def _message_read(row: MimiMessage, dek: bytes) -> dict[str, Any]:
    return {
        "id": row.id,
        "run_id": row.run_id,
        "client_id": row.client_id,
        "sequence": row.sequence,
        "role": row.role,
        "content": mimi_crypto.open_content(
            dek,
            row.content_ciphertext,
            aad=mimi_crypto.message_aad(row.conversation_id, row.sequence, row.role),
        ),
        "created_at": row.created_at,
    }


def _receipt_read(row: MimiExecutionReceipt) -> dict[str, Any]:
    return {
        "id": row.id,
        "change_set_id": row.change_set_id,
        "operation_id": row.operation_id,
        "task_id": row.task_id,
        "digest": row.digest_sha256,
        "result": row.result,
        "executed_at": row.executed_at,
    }


async def _add_assistant_message(
    db: AsyncSession,
    conversation: MimiConversation,
    run_id: UUID,
    dek: bytes,
    content: str,
    *,
    producer_code: str,
    provider_call_id: UUID | None = None,
) -> MimiMessage:
    from app.agent.message_provenance import append_message

    return await append_message(
        db,
        conversation,
        run_id,
        dek,
        content,
        producer_code=producer_code,
        provider_call_id=provider_call_id,
        append_event=_append_event,
    )


async def add_preview_notice(db, conversation, run_id, dek, content, *, undo=False):
    """Reuse the two explicit preview producers across Chat and Voice."""
    if undo:
        await _add_assistant_message(
            db, conversation, run_id, dek, content, producer_code="undo_prepared"
        )
    else:
        await _add_assistant_message(
            db, conversation, run_id, dek, content, producer_code="preview_prepared"
        )


async def create_conversation(
    db: AsyncSession, auth: AuthSession, payload: ConversationCreate
) -> dict[str, Any]:
    owner_id = _owner_id(auth)
    if payload.client_id is not None:
        # Serialize the same client ID across entrances and both flag modes.
        # Never rewrite a legacy row or coalesce conflicting legacy keys.
        await db.execute(
            select(
                func.pg_advisory_xact_lock(
                    _transaction_lock_key("mimi-conversation", payload.client_id)
                )
            )
        )
        matches = (
            (
                await db.execute(
                    select(MimiConversation)
                    .where(
                        _conversation_scope(auth),
                        MimiConversation.client_id == payload.client_id,
                    )
                    .limit(2)
                )
            )
            .scalars()
            .all()
        )
        if len(matches) > 1:
            raise _conflict("conversation_client_id_ambiguous_use_conversation_id")
        if matches:
            return _conversation_summary(matches[0], latest_run_state=None)
        # A private row can occupy the write namespace key. A shared row can
        # reserve it while the flag is off. Check only those exact namespaces,
        # without loading or returning a hidden conversation.
        occupied = await db.scalar(
            select(
                select(MimiConversation.id)
                .where(
                    MimiConversation.owner_id.in_({owner_id, OWNER_WORKSPACE_ID}),
                    MimiConversation.client_id == payload.client_id,
                )
                .exists()
            )
        )
        if occupied:
            raise _conflict("conversation_client_id_unavailable")
    now = datetime.now(UTC)
    row = MimiConversation(
        id=uuid7(),
        owner_id=owner_id,
        client_id=payload.client_id,
        sensitivity=Sensitivity.STANDARD.value,
        dek_wrapped=mimi_crypto.create_wrapped_dek(),
    )
    row.title_ciphertext = _seal_conversation_title(row, _fallback_conversation_title(now))
    db.add(row)
    await db.flush()
    return _conversation_summary(row, latest_run_state=None)


def _conversation_summary(row: MimiConversation, *, latest_run_state: str | None) -> dict[str, Any]:
    return {
        "id": row.id,
        "sensitivity": row.sensitivity,
        "title": _open_conversation_title(row),
        "title_source": row.title_source,
        "title_locked": row.title_locked,
        "generation": row.generation,
        "metadata_version": row.metadata_version,
        "archived_at": row.archived_at,
        "updated_at": row.updated_at,
        "latest_run_state": latest_run_state,
    }


def _history_content(row, conversation_id, dek, calendar_sequences, voice_sequences):
    if row.sequence in voice_sequences:
        return VOICE_HISTORY_MARKER
    if row.sequence in calendar_sequences:
        return CALENDAR_HISTORY_MARKER
    return mimi_crypto.open_content(
        dek,
        row.content_ciphertext,
        aad=mimi_crypto.message_aad(conversation_id, row.sequence, row.role),
    )


async def _provider_history(
    db: AsyncSession,
    conversation: MimiConversation,
    dek: bytes,
    exclude_message_id: UUID | None = None,
    *,
    voice: bool = False,
) -> list[dict[str, str]]:
    """Return a newest-bounded, complete-message provider history window."""
    rows = (
        (
            await db.execute(
                select(MimiMessage)
                .where(
                    MimiMessage.conversation_id == conversation.id,
                    MimiMessage.role.in_(("user", "assistant")),
                    MimiMessage.id != exclude_message_id
                    if exclude_message_id is not None
                    else True,
                )
                .order_by(MimiMessage.sequence.desc())
                .limit(PROVIDER_HISTORY_MESSAGES)
            )
        )
        .scalars()
        .all()
    )
    selected: list[MimiMessage] = []
    used_bytes = 0
    for row in rows:
        if used_bytes + row.content_bytes > PROVIDER_HISTORY_BYTES:
            if voice:
                continue  # Recover smaller complete entries; never slice a message.
            break
        selected.append(row)
        used_bytes += row.content_bytes
    calendar_sequences = await calendar_history_sequences(db, conversation.id, selected)
    voice_sequences = await voice_history_sequences(db, conversation.id, selected)
    if voice:
        source_runs = set(
            await db.scalars(
                select(MimiRun.id).where(
                    MimiRun.conversation_id == conversation.id,
                    MimiRun.id.in_({row.run_id for row in selected if row.run_id}),
                    MimiRun.execution_lease["voice_protocol"].astext.is_distinct_from("2"),
                    select(MimiEvent.id)
                    .where(
                        MimiEvent.run_id == MimiRun.id,
                        MimiEvent.kind == "tool.read_result",
                    )
                    .exists(),
                )
            )
        )
        voice_sequences |= {
            row.sequence
            for row in selected
            if row.role == "assistant" and row.run_id in source_runs
        }
    return [
        {
            "role": row.role,
            "content": _history_content(
                row, conversation.id, dek, calendar_sequences, voice_sequences
            ),
        }
        for row in reversed(selected)
    ]


def _compaction_messages(
    prior: dict[str, Any] | None,
    sources: list[CheckpointSource],
    current_user_source: CheckpointSource | None = None,
    prior_working_allowed: bool = True,
):
    prompt = (
        Path(__file__)
        .with_name("policy")
        .joinpath("mimi-compaction-v2.md")
        .read_text(encoding="utf-8")
    )
    # Canonical provenance/quotes remain encrypted on the server. The helper
    # needs active meanings and IDs for source-bound changes, not duplicated
    # historical receipts, inactive records or server-owned pending objects.
    wire_prior = None
    if prior is not None:
        safe_prior = checkpoint_for_egress(prior, prior_working_allowed)
        wire_prior = {key: safe_prior[key] for key in ("frontier", "summary", "summary_kind")}
        if "constraint_ledger" in safe_prior:
            wire_prior["constraint_ledger"] = [
                {
                    "id": entry["id"],
                    "text": entry["text"],
                    "kind": entry["kind"],
                    "status": entry["status"],
                    "source": {
                        key: value for key, value in entry["source"].items() if key != "quote"
                    },
                }
                for entry in safe_prior["constraint_ledger"]
                if entry["status"] == "active"
            ]
        else:
            wire_prior.update({key: safe_prior.get(key, []) for key in ("decisions", "unresolved")})
    return [
        {"role": "system", "content": prompt},
        {
            "role": "user",
            "content": json.dumps(
                {
                    "prior": wire_prior,
                    "sources": [
                        {
                            "id": str(source.id),
                            "sequence": source.sequence,
                            "role": source.role,
                            "sha256": source.content_sha256,
                            "content": source.provider_content,
                            "working_history": source.working,
                        }
                        for source in sources
                    ],
                    "current_authenticated_user_source": (
                        {
                            "role": current_user_source.role,
                            "sequence": current_user_source.sequence,
                            "sha256": current_user_source.content_sha256,
                            "quoteable_content": current_user_source.content,
                        }
                        if current_user_source
                        else None
                    ),
                },
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            ),
        },
    ]


async def _semantic_checkpoint(
    db: AsyncSession,
    conversation: MimiConversation,
    run_id: UUID,
    sources: list[CheckpointSource],
    prior: dict[str, Any] | None,
    pending_preview: dict[str, Any] | None,
    pending_draft: dict[str, Any] | None,
    settings: Settings,
    current_user_source: CheckpointSource | None = None,
    prior_working_allowed: bool = True,
) -> dict[str, Any]:
    """One journalled helper call; invalid output cannot advance the frontier."""
    from app.agent.local_budget import account, reserve

    has_working_refs = any(source.working for source in sources) or bool(
        (prior or {}).get("working_sources")
    )
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped) if has_working_refs else None
    settings = bind_policy(settings, await read_policy(db, settings))
    # Summary keeps the selected route/output policy. Native helpers use provider
    # defaults too; only legacy transports retain their historical helper cap.
    helper = (
        settings
        if settings.mimi_route_mode == "native"
        else settings.model_copy(
            update={
                "mimi_route_max_output_tokens": min(8192, settings.mimi_route_max_output_tokens)
            }
        )
    )
    messages = _compaction_messages(prior, sources, current_user_source, prior_working_allowed)
    try:
        # A placeholder satisfies route construction during offline preflight;
        # this built request is never dispatched and the placeholder is not sent.
        preflight_settings = helper.model_copy(
            update={
                "mimi_standard_api_key": helper.mimi_standard_api_key or "preflight-only",
            }
        )
        build_request(messages, settings=preflight_settings, summary_mode=True)
    except RouteContractError as error:
        run = await db.get(MimiRun, run_id)
        run.state = "budget_exceeded"
        run.error_code = "compaction_preflight_or_reservation_failed"
        run.completed_at = datetime.now(UTC)
        await _append_event(
            db,
            run_id,
            "run.terminal",
            {
                "state": run.state,
                "error_code": run.error_code,
            },
        )
        await db.commit()
        raise _conflict(run.error_code) from error
    attempt = 1 + (
        (
            await db.execute(
                select(func.max(MimiProviderCall.attempt)).where(MimiProviderCall.run_id == run_id)
            )
        ).scalar_one()
        or 0
    )
    call = MimiProviderCall(
        run_id=run_id,
        attempt=attempt,
        state="intent",
        request_fingerprint=_canonical_digest(messages),
        route={
            "kind": "openrouter",
            "purpose": "compaction",
            "dispatch_not_started": True,
            "run_guard_version": 1,
            "context_revision": context_revision(settings, conversation.route_config_version, None),
            "context_limit": helper.mimi_route_context_tokens,
            "output_reserve": helper.mimi_route_max_output_tokens,
            "output_policy": "provider_default"
            if helper.mimi_route_mode == "native"
            else "explicit_cap",
            "model": helper.mimi_route_model,
            "reasoning_effort": helper.mimi_route_reasoning_effort,
            "compaction_prompt_sha256": hashlib.sha256(
                str(messages[0]["content"]).encode("utf-8")
            ).hexdigest(),
        },
    )
    db.add(call)
    old_frontier, old_generation = conversation.context_frontier_sequence, conversation.generation
    await db.commit()
    call.state = "dispatched"
    await db.commit()
    reservation = None
    provider_started = False
    try:
        helper = await bind_wire_policy(db, helper)
        helper_refs = [source.working["ref"] for source in sources if source.working]
        if not await working_refs_current(db, conversation.id, helper_refs, dek, settings):
            raise RouteContractError("compaction_working_sources_changed_history_preserved")
        if prior_working_allowed and not await working_refs_current(
            db, conversation.id, prior.get("working_sources", []) if prior else [], dek, settings
        ):
            raise RouteContractError("compaction_working_sources_changed_history_preserved")
        build_request(messages, settings=helper, summary_mode=True)
        reservation = reserve(helper, messages, agent_contract=False, summary_mode=True)
        call.route = {
            **call.route,
            "price_policy_revision": helper.mimi_operating_policy_revision,
            "price_caps": {
                "prompt": str(helper.mimi_route_max_input_price),
                "completion": str(helper.mimi_route_max_output_price),
            },
            "providers": list(helper.mimi_allowed_provider_list),
            "qualified_provider_names": list(helper.mimi_route_qualified_provider_names),
        }
        try:
            call.route = {**call.route, "dispatch_not_started": False}
            await db.commit()
            provider_started = True
            result = await openrouter_complete(
                messages,
                settings=helper,
                summary_mode=True,
                session_id=_provider_session_id(conversation.id),
            )
        except (RouteContractError, ProviderDispatchError) as error:
            call.route = {
                **call.route,
                "dispatch_attempts": getattr(error, "dispatch_attempts", []),
            }
            receipt = getattr(error, "terminal_receipt", None)
            if isinstance(receipt, dict):
                call.usage = receipt.get("usage", {})
                call.result = {
                    **(call.result or {}),
                    "response_id": receipt.get("id"),
                    "terminal_diagnostic": {
                        key: receipt[key]
                        for key in ("finish_reason", "finish_reason_sha256", "cost_available")
                        if key in receipt
                    },
                }
                call.route = {
                    **call.route,
                    "actual_model": receipt.get("model"),
                    "actual_provider": receipt.get("provider"),
                }
                try:
                    account(helper, reservation, call.usage, receipt.get("id"))
                except RouteContractError as accounting_error:
                    if str(accounting_error) != "local_budget_current_spend_unknown":
                        raise
            raise
        account(helper, reservation, result.usage, result.response_id)
        call.usage = result.usage
        call.route = {
            **call.route,
            "dispatch_attempts": result.dispatch_attempts,
            "actual_model": result.model,
            "actual_provider": result.provider,
        }
        call.result = {"response_id": result.response_id}
        if not isinstance(result, AgentCompletion) or not isinstance(result.outcome, AssistantText):
            raise RouteContractError("compaction_requires_summary_not_tool_or_draft")
        checkpoint = make_semantic_checkpoint(
            sources=sources,
            prior=prior,
            policy_sha256=load_standard_policy().sha256,
            pending_preview=pending_preview,
            pending_draft=pending_draft,
            candidate=json.loads(result.outcome.text),
            current_user_source=current_user_source,
        )
        call.state = "succeeded"
        call.result = {**call.result, "summary_sha256": _canonical_digest(checkpoint)}
        await db.commit()
    except ProviderDispatchError as error:
        call.state = "unknown" if error.outcome == "unknown" else "failed"
        # Store locally classified metadata, never provider-controlled error
        # bodies or chained SDK exceptions (which can echo prompts or secrets).
        category = (
            "rate_limited"
            if error.status == 429
            else "provider_rejected"
            if error.status is not None and 400 <= error.status < 500
            else "provider_unavailable"
            if error.status is not None and error.status >= 500
            else "provider_outcome_unknown"
            if error.outcome == "unknown"
            else "provider_failed"
        )
        call.result = {
            **(call.result or {}),
            "terminal": error.outcome,
            "status": error.status,
            "diagnostic": {"category": category},
            "response_id": error.response_id or (call.result or {}).get("response_id"),
        }
        run = await db.get(MimiRun, run_id)
        run.state = "outcome_unknown" if error.outcome == "unknown" else "halted"
        run.provider_outcome = "unknown" if error.outcome == "unknown" else "failed"
        run.error_code = "compaction_provider_outcome_requires_review"
        run.completed_at = datetime.now(UTC)
        await _append_event(
            db, run_id, "run.terminal", {"state": run.state, "error_code": run.error_code}
        )
        await db.commit()
        raise _conflict("compaction_provider_outcome_requires_review") from error
    except (RouteContractError, ValueError, TypeError) as error:
        if not provider_started:
            call.state = "fenced"
            call.route = {**call.route, "paid_dispatch": False}
            call.result = {"diagnostic": {"category": "preflight_or_reservation_refused"}}
            run = await db.get(MimiRun, run_id)
            run.state = "budget_exceeded"
            run.error_code = "compaction_preflight_or_reservation_failed"
            run.completed_at = datetime.now(UTC)
            await _append_event(
                db, run_id, "run.terminal", {"state": run.state, "error_code": run.error_code}
            )
            await db.commit()
            raise _conflict(run.error_code) from error
        if isinstance(error, RouteContractError) and error.response_id:
            account(helper, reservation, error.usage, error.response_id)
            call.usage = error.usage
            call.result = {"response_id": error.response_id}
            call.route = {
                **call.route,
                "actual_model": error.model,
                "actual_provider": error.provider,
            }
        call.result = {
            **(call.result or {}),
            "diagnostic": {
                "category": (
                    "output_truncated"
                    if str(error) == "compaction_summary_output_truncated"
                    else "summary_validation_failed"
                ),
                # Only bounded internal codes cross the public diagnostic
                # boundary. Never persist the rejected summary, quote or error
                # prose; those can contain conversation data.
                **(
                    {"reason": str(error)}
                    if str(error)
                    in {
                        "checkpoint_semantic_candidate_shape_invalid",
                        "checkpoint_semantic_summary_invalid",
                        "checkpoint_semantic_lists_invalid",
                        "checkpoint_semantic_source_shape_invalid",
                        "checkpoint_semantic_source_quote_invalid",
                        "checkpoint_semantic_source_hash_invalid",
                        "checkpoint_semantic_constraint_invalid",
                        "checkpoint_semantic_supersession_invalid",
                        "checkpoint_semantic_resolution_invalid",
                        "checkpoint_semantic_ledger_limit",
                        "compaction_requires_summary_not_tool_or_draft",
                        "compaction_summary_payload_invalid",
                        "compaction_summary_output_truncated",
                    }
                    else {}
                ),
            },
        }
        call.state = "failed"
        run = await db.get(MimiRun, run_id)
        run.state = "halted"
        run.provider_outcome = "succeeded" if call.result.get("response_id") else None
        run.error_code = "compaction_candidate_invalid_history_preserved"
        run.completed_at = datetime.now(UTC)
        await _append_event(
            db, run_id, "run.terminal", {"state": run.state, "error_code": run.error_code}
        )
        await db.commit()
        raise _conflict("compaction_candidate_invalid_history_preserved") from error
    current = (
        await db.execute(
            select(MimiConversation)
            .where(MimiConversation.id == conversation.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one()

    async def reject_activation(reason: str) -> None:
        run = await db.get(MimiRun, run_id)
        run.state = "halted"
        run.provider_outcome = "succeeded"
        run.error_code = reason
        run.completed_at = datetime.now(UTC)
        await _append_event(db, run_id, "run.terminal", {"state": "halted", "error_code": reason})
        await db.commit()
        raise _conflict(reason)

    if current.context_frontier_sequence != old_frontier or current.generation != old_generation:
        await reject_activation("compaction_frontier_changed_history_preserved")
    source_rows = (
        await db.execute(
            select(MimiMessage.id, MimiMessage.content_sha256).where(
                MimiMessage.conversation_id == conversation.id,
                MimiMessage.id.in_([s.id for s in sources]),
            )
        )
    ).all()
    if {str(r.id): r.content_sha256 for r in source_rows} != {
        str(s.id): s.content_sha256 for s in sources
    }:
        await reject_activation("compaction_sources_changed_history_preserved")
    working_refs = checkpoint.get("working_sources", [])
    if not await working_refs_current(db, conversation.id, working_refs, dek, settings):
        await reject_activation("compaction_working_sources_changed_history_preserved")
    return checkpoint


async def _load_active_checkpoint(
    db: AsyncSession, conversation: MimiConversation, dek: bytes
) -> tuple[dict[str, Any] | None, UUID | None]:
    """Read the same validated snapshot used by the next model turn; never activate."""
    prior: dict[str, Any] | None = None
    checkpoint_id: UUID | None = None
    if conversation.context_frontier_sequence:
        active = (
            await db.execute(
                select(MimiEvent)
                .join(MimiRun, MimiEvent.run_id == MimiRun.id)
                .where(
                    MimiRun.conversation_id == conversation.id,
                    MimiEvent.kind == "context.checkpoint.activated",
                    MimiEvent.payload["frontier"].as_integer()
                    == conversation.context_frontier_sequence,
                )
                .order_by(MimiEvent.created_at.desc(), MimiEvent.id.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if active is None:
            raise _conflict("mimi_active_checkpoint_missing")
        prior = json.loads(
            mimi_crypto.open_content(
                dek,
                str(active.payload["content_ciphertext"]),
                aad=mimi_crypto.event_content_aad(active.run_id, active.sequence, active.kind),
            )
        )
        if prior.get("frontier") != conversation.context_frontier_sequence or _canonical_digest(
            prior
        ) != active.payload.get("content_sha256"):
            raise _conflict("mimi_active_checkpoint_invalid")
        refs = prior.get("source_refs")
        if not isinstance(refs, list) or len(refs) > 1000:
            raise _conflict("mimi_active_checkpoint_sources_invalid")
        source_ids = [UUID(str(item["id"])) for item in refs]
        source_rows = (
            await db.execute(
                select(MimiMessage.id, MimiMessage.sequence, MimiMessage.content_sha256).where(
                    MimiMessage.conversation_id == conversation.id,
                    MimiMessage.id.in_(source_ids),
                )
            )
        ).all()
        by_id = {str(item.id): item for item in source_rows}
        if any(
            str(ref["id"]) not in by_id
            or by_id[str(ref["id"])].sequence != ref["sequence"]
            or by_id[str(ref["id"])].content_sha256 != ref["sha256"]
            for ref in refs
        ):
            raise _conflict("mimi_active_checkpoint_source_drift")
        if prior.get("calendar_history_policy") != 1:
            # Old free-text summaries cannot be reliably split into Calendar and
            # general claims. Check metadata across the whole frontier (including
            # ancestors); never send that summary, even with Calendar flag off.
            calendar_source = await db.scalar(
                select(MimiMessage.id)
                .join(MimiRun, MimiMessage.run_id == MimiRun.id)
                .join(MimiEvent, MimiEvent.run_id == MimiRun.id)
                .where(
                    MimiMessage.conversation_id == conversation.id,
                    MimiRun.conversation_id == conversation.id,
                    MimiMessage.role == "assistant",
                    MimiMessage.sequence <= prior["frontier"],
                    MimiEvent.kind == "tool.read_result",
                    MimiEvent.payload["tool"].astext.in_(CALENDAR_READ_TOOLS),
                )
                .limit(1)
            )
            if calendar_source is not None:
                raise _conflict(
                    "mimi_calendar_checkpoint_requires_new_conversation: "
                    "Checkpoint lịch cũ chưa lọc dữ liệu Calendar. "
                    "Hãy mở cuộc trò chuyện mới để đọc lại lịch; chat cũ vẫn được giữ."
                )
        if not checkpoint_policy_compatible(
            prior.get("policy_sha256"),
            collection_enabled=get_settings().mimi_collection_enabled,
        ):
            raise _conflict("mimi_active_checkpoint_invalid")
        checkpoint_id = active.id
    return prior, checkpoint_id


async def _context_prompt_observation(
    db: AsyncSession,
    conversation: MimiConversation,
    settings: Settings,
    checkpoint_id: UUID | None,
    *,
    ignore_run_id: UUID | None = None,
    route_config_version: int | None = None,
) -> dict[str, Any]:
    revision = context_revision(
        settings,
        route_config_version
        if route_config_version is not None
        else conversation.route_config_version,
        checkpoint_id,
    )
    statement = (
        select(MimiProviderCall)
        .join(MimiRun, MimiRun.id == MimiProviderCall.run_id)
        .where(
            MimiRun.conversation_id == conversation.id,
            MimiProviderCall.route["purpose"].astext.is_distinct_from("compaction"),
        )
        .order_by(MimiRun.generation.desc(), MimiProviderCall.attempt.desc())
        .limit(1)
    )
    if ignore_run_id is not None:
        statement = statement.where(MimiProviderCall.run_id != ignore_run_id)
    latest_main = (await db.execute(statement)).scalar_one_or_none()
    consumed = False
    if latest_main is not None:
        consumed = (
            await db.execute(
                select(MimiEvent.id)
                .join(MimiRun, MimiRun.id == MimiEvent.run_id)
                .where(
                    MimiRun.conversation_id == conversation.id,
                    MimiEvent.kind == "context.compaction.decided",
                    MimiEvent.payload["source_call_id"].astext == str(latest_main.id),
                )
                .limit(1)
            )
        ).scalar_one_or_none() is not None
    if latest_main and settings.mimi_working_projection_enabled:
        binding = latest_main.route.get("input_projection") or {}
        if not await working_refs_current(
            db,
            conversation.id,
            binding.get("working_refs", []),
            mimi_crypto.unwrap_dek(conversation.dek_wrapped),
            settings,
        ):
            return {
                **prompt_observation(None, revision),
                "reason": "working_measurement_lineage_unavailable",
            }
    return prompt_observation(
        latest_main,
        revision,
        consumed=consumed,
        trigger_tokens=settings.mimi_compaction_trigger_tokens,
        checkpoint_id=checkpoint_id,
        require_projection=settings.mimi_working_projection_enabled,
    )


async def ensure_message_admissible(
    db: AsyncSession, auth: AuthSession, conversation_id: UUID, payload: MessageCreate
) -> None:
    """Refuse a known blocked epoch before SSE; the worker rechecks for races."""
    conversation = await _conversation(db, auth, conversation_id)
    existing = (
        await db.execute(
            select(MimiMessage).where(
                MimiMessage.conversation_id == conversation.id,
                MimiMessage.client_id == payload.client_id,
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        if existing.content_sha256 != hashlib.sha256(payload.content.encode("utf-8")).hexdigest():
            raise _conflict("message_client_id_reused_with_different_content")
        return  # An idempotent replay is not a new context/provider turn.
    from app.agent.voice_store import guard_voice_for_text

    await guard_voice_for_text(db, conversation.id)
    if (
        payload.expected_generation is not None
        and payload.expected_generation != conversation.generation
    ):
        raise _conflict("conversation_generation_stale")
    settings = get_settings()
    settings = bind_policy(settings, await read_policy(db, settings))
    if not (settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled):
        return
    if conversation.route_config or settings.mimi_route_model in {
        p["model"] for p in PROFILES.values()
    }:
        settings = bind_configuration(
            settings, conversation.route_config or default_configuration(settings)
        )
    if settings.mimi_route_model not in {p["model"] for p in PROFILES.values()}:
        return
    _, checkpoint_id = await _load_active_checkpoint(
        db, conversation, mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    )
    observation = await _context_prompt_observation(db, conversation, settings, checkpoint_id)
    if observation["compaction_blocked"]:
        raise _conflict("mimi_compaction_required_unactivated")


async def _prepare_context_history(
    db: AsyncSession,
    conversation: MimiConversation,
    dek: bytes,
    run_id: UUID,
    user_sequence: int,
    pending_preview: dict[str, Any] | None,
    pending_draft: dict[str, Any] | None,
    settings: Settings | None = None,
    context_probe: Callable[..., None] | None = None,
    route_config_version: int | None = None,
    current_user_message_id: UUID | None = None,
    working_history: WorkingHistory | None = None,
) -> tuple[list[dict[str, Any]], tuple[int, int] | None, dict[str, Any] | None, UUID | None]:
    """Use an active validated checkpoint, replacing it before any silent suffix loss."""

    policy = load_standard_policy()
    prior, checkpoint_id = await _load_active_checkpoint(db, conversation, dek)
    rows = (
        (
            await db.execute(
                select(MimiMessage)
                .where(
                    MimiMessage.conversation_id == conversation.id,
                    MimiMessage.role.in_(("user", "assistant")),
                    MimiMessage.sequence > conversation.context_frontier_sequence,
                    MimiMessage.sequence < user_sequence,
                    MimiMessage.id != current_user_message_id
                    if current_user_message_id is not None
                    else True,
                )
                .order_by(MimiMessage.sequence)
                .limit(1001)
            )
        )
        .scalars()
        .all()
    )
    if len(rows) > 1000:
        raise _conflict("mimi_history_exceeds_compaction_window")
    semantic = settings is not None and settings.mimi_route_model in {
        p["model"] for p in PROFILES.values()
    }
    current_user_row = (
        await db.execute(
            select(MimiMessage).where(
                MimiMessage.conversation_id == conversation.id,
                MimiMessage.id == current_user_message_id
                if current_user_message_id is not None
                else MimiMessage.sequence == user_sequence,
                MimiMessage.role == "user",
            )
        )
    ).scalar_one_or_none()
    current_user_source = None
    if current_user_row is not None:
        current_content = mimi_crypto.open_content(
            dek,
            current_user_row.content_ciphertext,
            aad=mimi_crypto.message_aad(conversation.id, current_user_row.sequence, "user"),
        )
        current_user_source = CheckpointSource(
            id=current_user_row.id,
            sequence=current_user_row.sequence,
            role="user",
            content_sha256=current_user_row.content_sha256,
            content=current_content,
        )

    prior_working_allowed = await working_refs_current(
        db,
        conversation.id,
        prior.get("working_sources", []) if prior else [],
        dek,
        settings or get_settings(),
    )
    active_working = await load_history(db, conversation, dek, rows, settings or get_settings())
    calendar_sequences = active_working.calendar_sequences
    voice_sequences = active_working.voice_sequences
    if not prior_working_allowed:
        active_working.gaps.add("checkpoint_working_history_ineligible")
    if working_history is not None:
        working_history.by_assistant = active_working.by_assistant
        working_history.refs = active_working.refs
        working_history.gaps = active_working.gaps
        working_history.outcomes = active_working.outcomes
        working_history.calendar_sequences = active_working.calendar_sequences
        working_history.voice_sequences = active_working.voice_sequences
    else:
        working_history = active_working

    def decoded(selected_rows):
        canonical_messages = [
            {
                "role": row.role,
                "content": _history_content(
                    row, conversation.id, dek, calendar_sequences, voice_sequences
                ),
            }
            for row in selected_rows
        ]
        return working_history.messages(selected_rows, canonical_messages)

    def probe(selected_rows, active_checkpoint, active_checkpoint_id):
        if context_probe is None:
            return True
        try:
            selected_range = (
                (selected_rows[0].sequence, selected_rows[-1].sequence) if selected_rows else None
            )
            context_probe(
                decoded(selected_rows),
                active_constraint_context(
                    checkpoint_for_egress(active_checkpoint, prior_working_allowed)
                ),
                active_checkpoint_id,
                active_checkpoint["frontier"]
                if active_checkpoint
                else conversation.context_frontier_sequence,
                selected_range,
            )
            return True
        except ValueError as error:
            if "context_overflow_preflight" not in str(error):
                raise
            return False

    async def halt_context(code: str):
        run = await db.get(MimiRun, run_id)
        if run is not None and run.state not in {
            "halted",
            "outcome_unknown",
            "cancelled",
            "budget_exceeded",
            "completed",
        }:
            run.state = "budget_exceeded"
            run.error_code = code
            run.completed_at = datetime.now(UTC)
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {
                    "state": run.state,
                    "error_code": code,
                },
            )
            await db.commit()
        raise _conflict(code)

    suffix_bytes = sum(row.content_bytes for row in rows)
    recent_bytes = min(32768, settings.mimi_route_context_tokens // 4) if semantic else 32768
    fits = probe(rows, prior, checkpoint_id)
    wants_compact = not semantic and (suffix_bytes > recent_bytes or len(rows) > 12)
    if semantic:
        observation = await _context_prompt_observation(
            db,
            conversation,
            settings,
            checkpoint_id,
            ignore_run_id=run_id,
            route_config_version=route_config_version,
        )
        await _append_event(db, run_id, "context.usage.observed", observation)
        if observation["compaction_blocked"]:
            await halt_context("mimi_compaction_required_unactivated")
        wants_compact = observation["should_compact"]
        if wants_compact:
            # Consume before dispatch, including failed/unknown helper outcomes.
            # One provider receipt is never an endless compaction retry budget.
            await _append_event(db, run_id, "context.compaction.decided", observation)
            await db.commit()
    helper_calls = 0
    while (not fits or wants_compact) and (
        rows
        or (
            semantic and prior is not None and current_user_source is not None and helper_calls == 0
        )
    ):
        if semantic:
            if helper_calls >= 4:
                await halt_context("mimi_compaction_helper_call_limit")
            selected_sources = []
            for row in rows[:12]:
                source = CheckpointSource(
                    id=row.id,
                    sequence=row.sequence,
                    role=row.role,
                    content_sha256=row.content_sha256,
                    content=mimi_crypto.open_content(
                        dek,
                        row.content_ciphertext,
                        aad=mimi_crypto.message_aad(conversation.id, row.sequence, row.role),
                    ),
                    working=working_history.source(row.sequence),
                    calendar_derived=row.sequence in calendar_sequences,
                    voice_derived=row.sequence in voice_sequences,
                )
                proposed = [*selected_sources, source]
                helper_messages = _compaction_messages(
                    prior, proposed, current_user_source, prior_working_allowed
                )
                if (
                    serialized_input_bytes(helper_messages, agent_contract=False, summary_mode=True)
                    > settings.mimi_max_payload_bytes
                ):
                    break
                selected_sources.append(source)
            if not selected_sources and not rows and current_user_source is not None:
                selected_sources = [current_user_source]
            if not selected_sources:
                await halt_context("mimi_compaction_fixed_or_single_source_exceeds_context")
            compact_count = len(selected_sources)
            helper_calls += 1
        else:
            compact_count = 0
            while (
                len(rows) - compact_count > 12
                or suffix_bytes > recent_bytes
                or (context_probe is not None and not fits and compact_count == 0)
            ):
                if compact_count >= len(rows):
                    break
                suffix_bytes -= rows[compact_count].content_bytes
                compact_count += 1
            if compact_count == 0:
                await halt_context("mimi_history_message_exceeds_context_window")
            selected_sources = [
                CheckpointSource(
                    id=row.id,
                    sequence=row.sequence,
                    role=row.role,
                    content_sha256=row.content_sha256,
                    content=mimi_crypto.open_content(
                        dek,
                        row.content_ciphertext,
                        aad=mimi_crypto.message_aad(conversation.id, row.sequence, row.role),
                    ),
                    working=working_history.source(row.sequence),
                    calendar_derived=row.sequence in calendar_sequences,
                    voice_derived=row.sequence in voice_sequences,
                )
                for row in rows[:compact_count]
            ]
        if semantic:
            checkpoint = await _semantic_checkpoint(
                db,
                conversation,
                run_id,
                selected_sources,
                prior,
                pending_preview,
                pending_draft,
                settings,
                current_user_source,
                prior_working_allowed,
            )
        else:
            checkpoint = make_checkpoint(
                sources=selected_sources,
                prior=prior,
                policy_sha256=policy.sha256,
                pending_preview=pending_preview,
                pending_draft=pending_draft,
            )
        if not await working_refs_current(
            db,
            conversation.id,
            checkpoint.get("working_sources", []),
            dek,
            settings or get_settings(),
        ):
            await halt_context("compaction_working_sources_changed_history_preserved")
        sequence = await _append_event(db, run_id, "context.checkpoint.activated", {})
        event = (
            await db.execute(
                select(MimiEvent).where(
                    MimiEvent.run_id == run_id,
                    MimiEvent.sequence == sequence,
                )
            )
        ).scalar_one()
        event.payload = {
            "frontier": checkpoint["frontier"],
            "source_count": len(selected_sources),
            "working_frontier": checkpoint.get("working_frontier"),
            "content_sha256": _canonical_digest(checkpoint),
            "content_ciphertext": mimi_crypto.seal_content(
                dek,
                json.dumps(checkpoint, ensure_ascii=False),
                aad=mimi_crypto.event_content_aad(run_id, sequence, event.kind),
            ),
        }
        conversation.context_frontier_sequence = checkpoint["frontier"]
        await db.flush()
        prior, checkpoint_id = checkpoint, event.id
        prior_working_allowed = True  # full current eligibility was checked immediately above
        rows = rows[compact_count:]
        fits = probe(rows, prior, checkpoint_id)
        wants_compact = False
        if fits:
            break
        if not rows:
            await halt_context("mimi_compaction_fixed_current_input_exceeds_context")
    if not fits or wants_compact:
        await halt_context("mimi_compaction_fixed_current_input_exceeds_context")
    messages = decoded(rows)
    transcript_range = (rows[0].sequence, rows[-1].sequence) if rows else None
    return (
        messages,
        transcript_range,
        checkpoint_for_egress(prior, prior_working_allowed),
        checkpoint_id,
    )


def _event_read(row: MimiEvent, dek: bytes) -> dict[str, Any]:
    payload = row.payload
    if row.kind == WORKING_KIND:
        payload = {k: v for k, v in payload.items() if k != "body_ciphertext"}
    elif row.kind == "assistant.delta" and "content_ciphertext" in payload:
        payload = {
            "text": mimi_crypto.open_content(
                dek,
                str(payload["content_ciphertext"]),
                aad=mimi_crypto.event_content_aad(row.run_id, row.sequence, row.kind),
            ),
            "content_bytes": payload.get("content_bytes"),
        }
    elif row.kind == "context.checkpoint.activated":
        payload = {
            "frontier": payload.get("frontier"),
            "source_count": payload.get("source_count"),
            "content_sha256": payload.get("content_sha256"),
        }
    elif row.kind == "tool.read_result":
        payload = {"activity": tool_activity(row, dek)}
    elif row.kind in {
        "graph.terminal_durable",
        "provider.terminal_rejected",
        "message.provenance.v1",
    }:
        payload = {k: v for k, v in payload.items() if not k.endswith("ciphertext")}
    return {
        "id": row.id,
        "run_id": row.run_id,
        "sequence": row.sequence,
        "kind": row.kind,
        "payload": payload,
        "created_at": row.created_at,
    }


async def list_conversations(
    db: AsyncSession,
    auth: AuthSession,
    *,
    state: Literal["active", "archived", "all"],
    limit: int,
    cursor: str | None,
) -> dict[str, Any]:
    latest_run_state = (
        select(MimiRun.state)
        .where(MimiRun.conversation_id == MimiConversation.id)
        .order_by(MimiRun.created_at.desc(), MimiRun.id.desc())
        .limit(1)
        .correlate(MimiConversation)
        .scalar_subquery()
    )
    statement = select(MimiConversation, latest_run_state.label("latest_run_state")).where(
        _conversation_scope(auth)
    )
    if state == "active":
        statement = statement.where(MimiConversation.archived_at.is_(None))
    elif state == "archived":
        statement = statement.where(MimiConversation.archived_at.is_not(None))
    if cursor:
        cursor_at, cursor_id = _decode_conversation_cursor(cursor)
        statement = statement.where(
            or_(
                MimiConversation.updated_at < cursor_at,
                and_(
                    MimiConversation.updated_at == cursor_at,
                    MimiConversation.id < cursor_id,
                ),
            )
        )
    rows = (
        await db.execute(
            statement.order_by(
                MimiConversation.updated_at.desc(), MimiConversation.id.desc()
            ).limit(limit + 1)
        )
    ).all()
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = None
    if has_more and page:
        last = page[-1][0]
        next_cursor = _encode_conversation_cursor(last.updated_at, last.id)
    return {
        "items": [
            _conversation_summary(row, latest_run_state=run_state) for row, run_state in page
        ],
        "next_cursor": next_cursor,
    }


async def rename_conversation(
    db: AsyncSession,
    auth: AuthSession,
    conversation_id: UUID,
    payload: ConversationRename,
) -> dict[str, Any]:
    row = await _conversation(db, auth, conversation_id, lock=True)
    current_title = _open_conversation_title(row)
    if row.title_locked and current_title == payload.title:
        return _conversation_summary(row, latest_run_state=None)
    if row.metadata_version != payload.expected_metadata_version:
        raise _conflict("conversation_metadata_stale")
    row.title_ciphertext = _seal_conversation_title(row, payload.title)
    row.title_source = "owner"
    row.title_locked = True
    row.metadata_version += 1
    await db.flush()
    return _conversation_summary(row, latest_run_state=None)


async def set_conversation_archived(
    db: AsyncSession,
    auth: AuthSession,
    conversation_id: UUID,
    payload: ConversationStateChange,
    *,
    archived: bool,
) -> dict[str, Any]:
    row = await _conversation(db, auth, conversation_id, lock=True)
    if (row.archived_at is not None) == archived:
        return _conversation_summary(row, latest_run_state=None)
    if row.metadata_version != payload.expected_metadata_version:
        raise _conflict("conversation_metadata_stale")
    row.archived_at = datetime.now(UTC) if archived else None
    row.metadata_version += 1
    await db.flush()
    return _conversation_summary(row, latest_run_state=None)


async def current_conversation(db: AsyncSession, auth: AuthSession) -> dict[str, Any] | None:
    conversation_id = (
        await db.execute(
            select(MimiConversation.id)
            .where(
                _conversation_scope(auth),
                MimiConversation.archived_at.is_(None),
            )
            .order_by(MimiConversation.updated_at.desc(), MimiConversation.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if conversation_id is None:
        return None
    return await conversation_view(db, auth, conversation_id)


async def conversation_configuration(
    db: AsyncSession,
    auth: AuthSession,
    conversation_id: UUID,
    change: ConfigurationChange | None = None,
) -> dict[str, Any]:
    settings = get_settings()
    row = await _conversation(db, auth, conversation_id, lock=change is not None)
    if change is not None:
        if not (settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled):
            raise HTTPException(status_code=409, detail="mimi_model_selection_not_enabled")
        selected = change.model_dump(exclude={"expected_version"})
        if "routing_mode" not in change.model_fields_set:
            selected["routing_mode"] = (row.route_config or {}).get(
                "routing_mode", settings.mimi_route_mode
            )
        config = validate_configuration(selected, alpha=True)
        if not next(p for p in profiles_for_ui(settings) if p["id"] == config.profile_id)[
            "available"
        ]:
            raise _conflict("mimi_route_not_alpha_qualified")
        if change.expected_version != row.route_config_version:
            raise _conflict("mimi_route_config_stale")
        row.route_config = config.model_dump()
        row.route_config_version += 1
        await db.flush()
    active = (
        await db.execute(
            select(MimiRun.id)
            .where(
                MimiRun.conversation_id == conversation_id,
                MimiRun.state.in_(("accepted", "building", "running", "executing")),
            )
            .order_by(MimiRun.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    return {
        "config": {
            **(row.route_config or default_configuration(settings)),
            "routing_mode": "native",
            "input_tokens": settings.mimi_compaction_trigger_tokens,
        },
        "stored_config": row.route_config or default_configuration(settings),
        "context_policy": "observed_prompt_trigger",
        "version": row.route_config_version,
        "applies_to": "next_run",
        "active_run_id": str(active) if active else None,
        "profiles": profiles_for_ui(settings),
    }


async def list_standard_tasks(
    db: AsyncSession, auth: AuthSession, *, limit: int
) -> list[dict[str, Any]]:
    """Read bounded public Task rows; filter private rows before DTO/provider assembly."""
    del auth  # session presence is the authority; STANDARD never receives private rows.
    rows = (
        await db.execute(
            select(Task)
            .where(Task.deleted_at.is_(None), Task.is_private == false())
            .order_by(Task.updated_at.desc(), Task.id.desc())
            .limit(limit)
        )
    ).scalars()
    return [
        {
            "id": row.id,
            "title": row.title,
            "status": row.status,
            "priority": row.priority,
            "due_precision": row.due_precision or ("datetime" if row.due_at else "none"),
            "due_on": row.due_on,
            "due_at": row.due_at,
            "source_version": row.updated_at,
            "collection_version": row.collection_version,
            "provenance": "microsched.task.standard.v1",
        }
        for row in rows
    ]


async def _resume_context(
    db: AsyncSession, conversation_id: UUID, run_id: UUID
) -> tuple[MimiMessage, int]:
    """Resolve a bounded server-bound user source, not a recursive run ancestry scan."""
    source = (
        await db.execute(
            select(MimiMessage).where(
                MimiMessage.conversation_id == conversation_id,
                MimiMessage.run_id == run_id,
                MimiMessage.role == "user",
            )
        )
    ).scalar_one_or_none()
    binding = (
        await db.execute(
            select(MimiEvent.payload).where(
                MimiEvent.run_id == run_id,
                MimiEvent.kind == "run.user_source",
            )
        )
    ).scalar_one_or_none()
    if binding is not None and not isinstance(binding, dict):
        raise _conflict("mimi_run_resume_source_missing_or_changed")
    used = (binding or {}).get("overflow_recovery_attempt", 0)
    if type(used) is not int or used not in (0, 1):
        raise _conflict("mimi_run_resume_lineage_invalid")
    if binding is not None:
        try:
            source_id = UUID(binding["message_id"])
        except (KeyError, TypeError, ValueError) as error:
            raise _conflict("mimi_run_resume_source_missing_or_changed") from error
        if source is None:
            source = (
                await db.execute(
                    select(MimiMessage).where(
                        MimiMessage.id == source_id,
                        MimiMessage.conversation_id == conversation_id,
                        MimiMessage.role == "user",
                    )
                )
            ).scalar_one_or_none()
        if (
            source is None
            or source.id != source_id
            or source.content_sha256 != binding.get("content_sha256")
        ):
            raise _conflict("mimi_run_resume_source_missing_or_changed")
    if source is None:
        raise _conflict("mimi_run_resume_source_missing")
    call = (
        await db.execute(
            select(MimiProviderCall)
            .where(
                MimiProviderCall.run_id == run_id,
                MimiProviderCall.route["purpose"].astext.is_distinct_from("compaction"),
            )
            .order_by(MimiProviderCall.attempt.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if call is not None:
        previous = (call.route or {}).get("overflow_recovery_attempt", 0)
        if type(previous) is not int or previous not in (0, 1):
            raise _conflict("mimi_run_resume_lineage_invalid")
        used = max(used, previous)
        if call.state == "failed" and (call.route or {}).get("input_overflow_refusal") is True:
            used = 1
    return source, used


async def send_message(
    db: AsyncSession,
    auth: AuthSession,
    conversation_id: UUID,
    payload: MessageCreate,
    *,
    reserved_run_id: UUID | None = None,
    provider_stream: bool = False,
    on_run_accepted: Callable[[UUID], Awaitable[None]] | None = None,
    record_user_message: bool = True,
    parent_run_id: UUID | None = None,
) -> dict[str, Any]:
    command_at = datetime.now(UTC)
    conversation = await _conversation(db, auth, conversation_id, lock=True)
    from app.agent.voice_store import guard_voice_for_text

    existing = None
    if record_user_message:
        existing = (
            await db.execute(
                select(MimiMessage).where(
                    MimiMessage.conversation_id == conversation.id,
                    MimiMessage.client_id == payload.client_id,
                )
            )
        ).scalar_one_or_none()
    if existing is not None:
        if existing.content_sha256 != hashlib.sha256(payload.content.encode("utf-8")).hexdigest():
            raise _conflict("message_client_id_reused_with_different_content")
        return await conversation_view(db, auth, conversation_id)
    if (
        payload.expected_generation is not None
        and payload.expected_generation != conversation.generation
    ):
        raise _conflict("conversation_generation_stale")
    await guard_voice_for_text(
        db, conversation.id, new_message=record_user_message, supersede=record_user_message
    )

    if (
        record_user_message
        and conversation.next_message_sequence == 1
        and not conversation.title_locked
    ):
        conversation.title_ciphertext = _seal_conversation_title(
            conversation, _conversation_title(payload.content)
        )

    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    settings = get_settings()
    run_config_version = conversation.route_config_version
    operating_policy = await read_policy(db, settings)
    validate_input(payload.content, operating_policy)
    settings = bind_policy(settings, operating_policy)
    if (
        settings.mimi_context_v1_enabled
        and settings.mimi_live_provider_enabled
        and (
            conversation.route_config
            or settings.mimi_route_model in {p["model"] for p in PROFILES.values()}
        )
    ):
        settings = bind_configuration(
            settings, conversation.route_config or default_configuration(settings)
        )
    user_bytes = payload.content.encode("utf-8")
    resumed_current_message_id = None
    resumed_source = None
    overflow_recovery_attempt = 0
    if not record_user_message and parent_run_id is not None:
        resumed_source, overflow_recovery_attempt = await _resume_context(
            db, conversation.id, parent_run_id
        )
        if (
            resumed_source is None
            or resumed_source.content_sha256 != hashlib.sha256(user_bytes).hexdigest()
        ):
            raise _conflict("mimi_run_resume_source_missing_or_changed")
        resumed_current_message_id = resumed_source.id
        command_at = resumed_source.created_at

    if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled:
        provider_history: list[dict[str, str]] = []
        transcript_range: tuple[int, int] | None = None
    else:
        provider_history = await _provider_history(
            db, conversation, dek, resumed_current_message_id
        )
        transcript_range = None

    # Keep the existing preview confirmable until a typed replacement has
    # validated. A provider failure or ordinary text must never erase the
    # Owner's pending decision.
    pending_previews = (
        await db.execute(
            select(MimiChangeSet, MimiRun)
            .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
            .where(
                MimiRun.conversation_id == conversation.id,
                MimiChangeSet.state == "pending",
            )
            .with_for_update()
        )
    ).all()
    live_pending_previews = []
    for old_change_set, old_run in pending_previews:
        if old_change_set.expires_at <= datetime.now(UTC):
            old_change_set.state = "expired"
            old_run.state = "deadline_exceeded"
            old_run.completed_at = datetime.now(UTC)
            await _append_event(db, old_run.id, "change_set.expired", {})
            await _append_event(
                db,
                old_run.id,
                "run.terminal",
                {"state": "deadline_exceeded", "error_code": "change_set_expired"},
            )
        else:
            live_pending_previews.append((old_change_set, old_run))
    pending_previews = live_pending_previews
    if len(pending_previews) > 1:
        raise _conflict("multiple_pending_previews_require_reconciliation")
    observed_pending = pending_previews[0] if pending_previews else None
    # Plans are conversational prose, not a separate mandatory approval state.
    # Preserve old event receipts without promoting them to current authority.
    pending_draft, draft_ready = None, None
    pending_draft_content: str | None = None
    if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled and draft_ready:
        draft_message = (
            await db.execute(
                select(MimiMessage).where(
                    MimiMessage.conversation_id == conversation.id,
                    MimiMessage.run_id == draft_ready.run_id,
                    MimiMessage.sequence == draft_ready.payload["message_sequence"],
                    MimiMessage.role == "assistant",
                )
            )
        ).scalar_one_or_none()
        if draft_message is None or draft_message.content_sha256 != pending_draft.content_sha256:
            raise _conflict("pending_draft_content_missing_or_changed")
        pending_draft_content = mimi_crypto.open_content(
            dek,
            draft_message.content_ciphertext,
            aad=mimi_crypto.message_aad(
                conversation.id, draft_message.sequence, draft_message.role
            ),
        )
    if payload.intent == "revise_pending_preview":
        if observed_pending is None:
            raise _conflict("pending_preview_missing")
        observed_change_set, _ = observed_pending
        if (
            observed_change_set.id != payload.expected_change_set_id
            or observed_change_set.digest_sha256 != payload.expected_change_set_digest
        ):
            raise _conflict("pending_preview_stale")
    prior_preview_operations = [
        json.loads(
            mimi_crypto.open_content(
                dek,
                old_change_set.operation_ciphertext,
                aad=mimi_crypto.change_set_aad(conversation.id, old_change_set.id),
            )
        )
        for old_change_set, _ in pending_previews
    ]
    from app.agent.working_context import preview_sources_current

    preview_source_versions = observed_pending[1].source_versions if observed_pending else {}
    preview_content_available = await preview_sources_current(
        db, prior_preview_operations, preview_source_versions
    )
    safe_preview_operations = prior_preview_operations if preview_content_available else []
    force_task_tool = payload.intent == "revise_pending_preview"
    if force_task_tool and prior_preview_operations:
        settings = settings.model_copy(
            update={
                "mimi_revision_collection": any(
                    op.get("tool") == COLLECTION_TOOL for op in prior_preview_operations
                )
            }
        )
    observed_pending_id = observed_pending[0].id if observed_pending else None
    observed_pending_digest = observed_pending[0].digest_sha256 if observed_pending else None

    now = datetime.now(UTC)
    legacy_create_revision = force_task_tool and not settings.mimi_revision_collection
    if settings.is_production and not settings.mimi_live_provider_enabled:
        raise HTTPException(status_code=503, detail="mimi_live_route_not_enabled")
    # Demand reads supply complete count/filter/inspection coverage. Recent
    # arbitrary rows must not become every conversation's default context.
    task_context = (
        [] if settings.mimi_context_v1_enabled else await list_standard_tasks(db, auth, limit=10)
    )
    source_versions = {
        f"task:{item['id']}": item["source_version"].isoformat()
        for item in task_context
        if item["source_version"] is not None
    }
    run_id = reserved_run_id or uuid7()
    task_id = uuid7()
    continuation_completion = None
    continuation_read_cache = {}
    generation = conversation.generation
    deadline = now + timedelta(seconds=settings.mimi_run_deadline_seconds)
    lease = ExecutionLease(
        lease_id=uuid7(),
        owner_id=conversation.owner_id,
        run_id=run_id,
        capabilities=(
            (
                *sorted(READ_TOOLS - {SELECTION_TOOL} - CALENDAR_READ_TOOLS),
                *(sorted(CALENDAR_READ_TOOLS) if settings.mimi_calendar_read_enabled else ()),
                *(
                    (CREATE_CANDIDATE_TOOL,)
                    if not settings.mimi_collection_enabled or legacy_create_revision
                    else ()
                ),
                *(
                    (
                        SELECTION_TOOL,
                        COLLECTION_CANDIDATE_TOOL,
                        UNDO_CANDIDATE_TOOL,
                        COLLECTION_TOOL,
                    )
                    if settings.mimi_collection_enabled
                    else ()
                ),
            )
            if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled
            else (TOOL_VERSION, "task.read.standard.v1")
        ),
        issued_at=now,
        deadline=deadline,
        max_turns=(
            min(32, settings.mimi_run_max_turns)
            if settings.mimi_collection_enabled
            else settings.mimi_run_max_turns
        )
        if settings.mimi_context_v1_enabled
        else 1,
        max_tool_calls=(
            min(64, settings.mimi_run_max_tool_calls)
            if settings.mimi_collection_enabled
            else settings.mimi_run_max_tool_calls
        )
        if settings.mimi_context_v1_enabled
        else 1,
        cost_cap_minor=0,
        sensitivity=Sensitivity.STANDARD,
        source_versions=source_versions,
    )
    run = MimiRun(
        id=run_id,
        conversation_id=conversation.id,
        generation=generation,
        state="accepted",
        execution_lease=lease.model_dump(mode="json"),
        source_versions=source_versions,
        deadline=deadline,
    )
    db.add(run)
    # These ledger rows intentionally expose only scalar foreign keys rather
    # than ORM relationships. Establish the parent durably before SQLAlchemy
    # batches event/message/provider-call inserts, otherwise PostgreSQL may
    # order independent pending INSERTs ahead of mimi_run.
    await db.flush()
    await _append_event(db, run_id, "run.accepted", {})
    if resumed_source is not None:
        await _append_event(
            db,
            run_id,
            "run.user_source",
            {
                "message_id": str(resumed_source.id),
                "content_sha256": resumed_source.content_sha256,
                "overflow_recovery_attempt": overflow_recovery_attempt,
            },
        )
    await _append_event(
        db,
        run_id,
        "context.tasks_read",
        {"count": len(task_context), "private_allowed": False},
    )

    user_sequence = conversation.next_message_sequence
    user_bytes = payload.content.encode("utf-8")
    if record_user_message:
        db.add(
            MimiMessage(
                created_at=command_at,
                conversation_id=conversation.id,
                run_id=run_id,
                client_id=payload.client_id,
                sequence=user_sequence,
                role="user",
                content_ciphertext=mimi_crypto.seal_content(
                    dek,
                    payload.content,
                    aad=mimi_crypto.message_aad(conversation.id, user_sequence, "user"),
                ),
                content_bytes=len(user_bytes),
                content_sha256=hashlib.sha256(user_bytes).hexdigest(),
            )
        )
        conversation.next_message_sequence += 1
    conversation.generation += 1

    checkpoint: dict[str, Any] | None = None
    checkpoint_id: UUID | None = None
    working_history = WorkingHistory()
    finalized_working_messages = None
    agent_result_kind: str | None = None
    lifecycle = None
    if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled:
        from app.agent.working_context import preview_lifecycle_context

        lifecycle = await preview_lifecycle_context(db, conversation.id, dek=dek, settings=settings)

        def probe_context(
            history,
            active_checkpoint,
            active_checkpoint_id,
            checkpoint_frontier,
            selected_transcript_range,
        ):
            _, probe_messages = assemble_context(
                lease=lease,
                reserved_task_id=task_id,
                conversation_id=conversation.id,
                generation=generation,
                request_id=payload.client_id,
                transcript_suffix=history,
                current_user_turn=payload.content,
                task_context=task_context,
                pending_preview_content=safe_preview_operations,
                pending_preview_content_available=preview_content_available,
                pending_preview=(
                    PendingPreview(
                        id=observed_pending[0].id,
                        digest=observed_pending[0].digest_sha256,
                        source_versions=observed_pending[1].source_versions,
                        expiry=observed_pending[0].expires_at,
                    )
                    if observed_pending
                    else None
                ),
                pending_draft=pending_draft,
                checkpoint=active_checkpoint,
                checkpoint_id=active_checkpoint_id,
                checkpoint_frontier=checkpoint_frontier,
                transcript_range=selected_transcript_range,
                settings=settings,
                remaining_turns=lease.max_turns,
                remaining_tool_calls=lease.max_tool_calls,
                pending_draft_content=pending_draft_content,
                working_history=working_history.metadata(checkpoint_frontier),
                preview_lifecycle=lifecycle,
                command_at=command_at,
                include_legacy_create=legacy_create_revision,
            )
            # Exercise the same serialized contract and selected cap as the
            # eventual provider dispatch, including tool/schema/output reserve.
            try:
                build_request(probe_messages, settings=settings, agent_contract=True)
            except RouteContractError as error:
                if "context_overflow_preflight" in str(error):
                    raise ValueError(str(error)) from error
                raise

        (
            provider_history,
            transcript_range,
            checkpoint,
            checkpoint_id,
        ) = await _prepare_context_history(
            db,
            conversation,
            dek,
            run_id,
            user_sequence,
            (
                {
                    "id": str(observed_pending[0].id),
                    "digest": observed_pending[0].digest_sha256,
                    "expiry": observed_pending[0].expires_at.isoformat(),
                    "source_versions": observed_pending[1].source_versions,
                }
                if observed_pending
                else None
            ),
            pending_draft.model_dump(mode="json") if pending_draft else None,
            settings=settings,
            context_probe=probe_context,
            route_config_version=run_config_version,
            current_user_message_id=resumed_current_message_id,
            working_history=working_history,
        )

    live_messages = [
        {
            "role": "system",
            "content": (
                "You are Mimi, microSched's conversational assistant. Answer greetings, "
                "ordinary questions/discussion and incomplete requests in text. Default to "
                "natural Vietnamese unless the user explicitly requests another language; "
                "an isolated greeting such as 'hello' does not change the language. "
                "Do not call tools for greetings or without a clear Task-create request. "
                "Ask one short clarification for missing required information. P1 creates "
                "only STANDARD Tasks: title is the only required user fact; body, schedule, "
                "priority and checklist are optional. If asked only to create a Task, ask "
                "for its title, not privacy. At most one Task proposal, never execution. "
                "For pending-preview revisions, preserve its unchanged fields and produce "
                "one replacement proposal. Resolve relative dates from the Owner's current "
                f"time {now.astimezone(OWNER_TIMEZONE).isoformat(timespec='seconds')} "
                "(Asia/Ho_Chi_Minh, UTC+07:00); do not ask for an absolute date when clear. "
                f"Server-reserved task id: {task_id}. Current STANDARD Task context: "
                + json.dumps(task_context, ensure_ascii=False, default=str)
                + ". Previous pending preview: "
                + json.dumps(safe_preview_operations, ensure_ascii=False, default=str)
            ),
        },
        *provider_history,
        {"role": "user", "content": payload.content},
    ]
    context_envelope = None
    selection_context = None
    if settings.mimi_collection_enabled:
        from app.agent.selection import latest_selection, selection_for_egress

        selection_context = await latest_selection(db, conversation.id, dek)
        safe_selection_context = await selection_for_egress(db, selection_context)
    else:
        safe_selection_context = None
    if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled:
        pending_preview = (
            PendingPreview(
                id=observed_pending[0].id,
                digest=observed_pending[0].digest_sha256,
                source_versions=observed_pending[1].source_versions,
                expiry=observed_pending[0].expires_at,
            )
            if observed_pending
            else None
        )
        try:
            context_envelope, live_messages = assemble_context(
                lease=lease,
                reserved_task_id=task_id,
                conversation_id=conversation.id,
                generation=generation,
                request_id=payload.client_id,
                transcript_suffix=provider_history,
                current_user_turn=payload.content,
                task_context=task_context,
                pending_preview_content=safe_preview_operations,
                pending_preview_content_available=preview_content_available,
                pending_preview=pending_preview,
                pending_draft=pending_draft,
                checkpoint=active_constraint_context(checkpoint),
                checkpoint_id=checkpoint_id,
                checkpoint_frontier=conversation.context_frontier_sequence,
                transcript_range=transcript_range,
                settings=settings,
                remaining_turns=lease.max_turns,
                remaining_tool_calls=lease.max_tool_calls,
                pending_draft_content=pending_draft_content,
                selection_context=safe_selection_context,
                working_history=working_history.metadata(conversation.context_frontier_sequence),
                preview_lifecycle=lifecycle,
                command_at=command_at,
                include_legacy_create=legacy_create_revision,
            )
        except ValueError as error:
            run.state = "budget_exceeded"
            run.error_code = str(error)[:120]
            run.completed_at = datetime.now(UTC)
            await _add_assistant_message(
                db,
                conversation,
                run_id,
                dek,
                "Ngữ cảnh vượt giới hạn an toàn của route; cần compact hoặc thu hẹp phạm vi.",
                producer_code="context_budget_stop",
            )
            await _append_event(
                db, run_id, "run.terminal", {"state": run.state, "error_code": run.error_code}
            )
            await db.flush()
            return await conversation_view(db, auth, conversation_id)
        await _append_event(db, run_id, "context.manifest", _manifest_receipt(context_envelope))

        if parent_run_id is not None:
            # Terminal runs are never resumed in place. A successor receives a
            # fresh lease and may reuse only verified, encrypted read evidence.
            parent = await db.get(MimiRun, parent_run_id)
            if parent is None or parent.conversation_id != conversation.id:
                raise _conflict("continuation_parent_missing")
            if parent.provider_outcome == "unknown" or parent.state == "outcome_unknown":
                raise _conflict("continuation_parent_unknown")
            parent_read_conditions = (
                MimiEvent.run_id == parent_run_id,
                MimiEvent.kind == "tool.read_result",
            )
            calendar_reads_require_refresh = bool(
                await db.scalar(
                    select(MimiEvent.id)
                    .where(
                        *parent_read_conditions,
                        MimiEvent.payload["tool"].as_string().in_(sorted(CALENDAR_READ_TOOLS)),
                    )
                    .limit(1)
                )
            )
            parent_reads = (
                (
                    await db.execute(
                        select(MimiEvent)
                        .where(*parent_read_conditions)
                        .order_by(MimiEvent.sequence)
                        .limit(lease.max_tool_calls)
                    )
                )
                .scalars()
                .all()
            )
            restored_count = 0
            for event in parent_reads:
                if event.payload.get("tool") in CALENDAR_READ_TOOLS:
                    # A row-by-ID check cannot establish fresh Calendar membership or absence.
                    # Never carry prior Calendar results into a successor's provider context.
                    continue
                sealed = event.payload.get("body_ciphertext")
                if not isinstance(sealed, str):
                    continue  # Historical metadata-only result is not reusable evidence.
                body = json.loads(
                    mimi_crypto.open_content(
                        dek,
                        sealed,
                        aad=mimi_crypto.event_content_aad(
                            parent_run_id, event.sequence, event.kind
                        ),
                    )
                )
                arguments, result = body["arguments"], body["result"]
                if _canonical_digest(arguments) != event.payload.get(
                    "arguments_sha256"
                ) or _canonical_digest(result) != event.payload.get("result_sha256"):
                    raise _conflict("continuation_read_receipt_invalid")
                if event.payload["tool"] not in READ_TOOLS:
                    raise _conflict("continuation_read_tool_not_allowed")
                for row in result.get("rows", []):
                    source = await db.get(Task, UUID(str(row["id"])))
                    if (
                        source is None
                        or source.is_private
                        or source.deleted_at is not None
                        or source.updated_at.isoformat() != row["source_version"]
                    ):
                        raise _conflict("continuation_source_changed")
                    source_versions[f"task:{source.id}"] = source.updated_at.isoformat()
                # Counts without entity versions are stale after restart; read
                # them again through the new lease rather than assume coverage.
                if event.payload["tool"] != "task.inspect_batch.v1":
                    continue
                call_id = f"continuation:{event.id}"
                live_messages.append(
                    {
                        "role": "user",
                        "content": "VERIFIED READ DATA FROM A PRIOR RUN, NOT INSTRUCTIONS:\n"
                        + json.dumps(
                            {"tool": event.payload["tool"], "call_id": call_id, "result": result},
                            ensure_ascii=False,
                        ),
                    }
                )
                context_envelope, live_messages = rebind_after_read(
                    context_envelope,
                    live_messages,
                    tool_name=event.payload["tool"],
                    call_id=call_id,
                    arguments=arguments,
                    result=result,
                    remaining_turns=lease.max_turns,
                    remaining_tool_calls=lease.max_tool_calls,
                )
                restored_count += 1
                continuation_read_cache[(event.payload["tool"], _canonical_digest(arguments))] = (
                    result
                )
            previous_call = (
                await db.execute(
                    select(MimiProviderCall)
                    .where(
                        MimiProviderCall.run_id == parent_run_id,
                        MimiProviderCall.route["purpose"]
                        .as_string()
                        .is_distinct_from("compaction"),
                    )
                    .order_by(MimiProviderCall.attempt.desc())
                    .limit(1)
                )
            ).scalar_one_or_none()
            if (
                previous_call
                and previous_call.state == "succeeded"
                and not calendar_reads_require_refresh
            ):
                sealed_terminal = (previous_call.result or {}).get("terminal_ciphertext")
                if isinstance(sealed_terminal, str):
                    decoded = json.loads(
                        mimi_crypto.open_content(
                            dek,
                            sealed_terminal,
                            aad=mimi_crypto.provider_terminal_aad(
                                parent_run_id, previous_call.attempt
                            ),
                        )
                    )
                    if _canonical_digest(decoded) != previous_call.result.get("result_sha256"):
                        raise _conflict("continuation_provider_terminal_invalid")
                    pending_outcome = TERMINAL_ADAPTER.validate_python(decoded)
                    if not (
                        isinstance(pending_outcome, PreviewCandidate)
                        and pending_outcome.tool == UNDO_CANDIDATE_TOOL
                    ):
                        # An Undo selector belongs to its original run/receipt context.
                        if isinstance(pending_outcome, PreviewCandidate):
                            # Fresh server identity/lease, never copy an old approval.
                            pending_outcome = pending_outcome.model_copy(
                                update={
                                    "arguments": {**pending_outcome.arguments, "id": str(task_id)},
                                }
                            )
                        continuation_completion = AgentCompletion(
                            outcome=pending_outcome,
                            response_id=previous_call.result.get("response_id", ""),
                            usage=previous_call.usage,
                            provider=previous_call.route.get("actual_provider"),
                            model=previous_call.route.get("actual_model"),
                        )
            run.source_versions = source_versions
            lease = lease.model_copy(update={"source_versions": source_versions})
            run.execution_lease = lease.model_dump(mode="json")
            await _append_event(
                db,
                run_id,
                "continuation.evidence_restored",
                {
                    "parent_run_id": str(parent_run_id),
                    "read_receipts": restored_count,
                    **(
                        {"calendar_refresh_required": True}
                        if calendar_reads_require_refresh
                        else {}
                    ),
                    "fresh_lease": True,
                    "approval_carried": False,
                },
            )
            await _append_event(db, run_id, "context.manifest", _manifest_receipt(context_envelope))
    route_kind = (
        f"openrouter-{settings.mimi_route_mode}-v1"
        if settings.mimi_live_provider_enabled
        else "deterministic-local-v1"
    )
    request_body = {
        "route": route_kind,
        "message_sha256": hashlib.sha256(user_bytes).hexdigest(),
        "history_sha256": _canonical_digest(provider_history),
        "prior_preview_sha256": _canonical_digest(prior_preview_operations),
        "tools": list(lease.capabilities),
        "source_versions": source_versions,
    }
    if context_envelope is not None:
        request_body["context_manifest_sha256"] = context_envelope.manifest.sha256()
    # A compaction helper may already occupy an attempt in this same run.
    attempt_offset = (
        await db.execute(
            select(func.max(MimiProviderCall.attempt)).where(MimiProviderCall.run_id == run_id)
        )
    ).scalar_one() or 0
    call = MimiProviderCall(
        run_id=run_id,
        attempt=attempt_offset + 1,
        state="intent",
        request_fingerprint=_canonical_digest(request_body),
        route=(
            {
                "kind": "openrouter",
                "purpose": "main",
                "dispatch_not_started": True,
                "context_revision": context_revision(settings, run_config_version, checkpoint_id),
                "compaction_trigger_tokens": settings.mimi_compaction_trigger_tokens,
                "overflow_recovery_attempt": overflow_recovery_attempt,
                "mode": settings.mimi_route_mode,
                "catalog_sha256": settings.mimi_route_catalog_sha256,
                "catalog_checked_at": settings.mimi_route_catalog_checked_at,
                "qualification_sha256": settings.mimi_route_qualification_sha256,
                "qualification_expires_at": settings.mimi_route_qualification_expires_at,
                "qualified_provider_names": settings.mimi_route_qualified_provider_names,
                "model": settings.mimi_route_model,
                "providers": (
                    [settings.mimi_route_provider]
                    if settings.mimi_route_mode == "exact"
                    else list(settings.mimi_allowed_provider_list)
                ),
                "quantizations": (
                    [settings.mimi_route_quantization]
                    if settings.mimi_route_mode == "exact"
                    else list(settings.mimi_allowed_quantization_list)
                ),
                "reasoning_effort": settings.mimi_route_reasoning_effort,
                "context_limit": settings.mimi_route_context_tokens,
                "output_reserve": settings.mimi_route_max_output_tokens,
                "output_policy": "provider_default"
                if settings.mimi_route_mode == "native"
                else "explicit_cap",
                "route_config_version": run_config_version,
                "parent_run_id": str(parent_run_id) if parent_run_id else None,
                "checkpoint": "provider_dispatch",
                "runner_version": (
                    "mimi-langgraph-v1" if settings.mimi_runner == "langgraph" else "current-v1"
                ),
                **(
                    {"run_guard_version": 1}
                    if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled
                    else {}
                ),
            }
            if settings.mimi_live_provider_enabled
            else {
                "kind": "deterministic",
                "environment": "local",
                "parent_run_id": str(parent_run_id) if parent_run_id else None,
                "checkpoint": "provider_dispatch",
                **(
                    {"run_guard_version": 1}
                    if settings.mimi_context_v1_enabled and settings.mimi_live_provider_enabled
                    else {}
                ),
            }
        ),
    )
    db.add(call)
    await db.flush()

    if on_run_accepted is not None:
        await on_run_accepted(run_id)

    if settings.mimi_live_provider_enabled:
        # The external dispatch is separated by two durable boundaries: intent
        # commits before network I/O; terminal result commits before a canonical
        # change set is materialized. Unknown outcomes never auto-retry.
        run.state = "running"
        await db.commit()
        # Fence the may-have-been-sent boundary durably before entering the
        # transport. Cancellation or an unexpected worker failure after this
        # point is unknown unless the adapter returns a definitive outcome.
        call.state = "dispatched"
        await db.commit()
        agent_stop_code: str | None = None
        agent_producer = "provider_text"
        reservation = None
        try:
            if context_envelope is not None:
                aggregate_read_seen = False

                async def persist_agent_event(kind: str, event_payload: dict[str, Any]) -> None:
                    if kind == "provider.response_identity":
                        response_id = event_payload.get("response_id")
                        if isinstance(response_id, str) and response_id:
                            call.result = {**(call.result or {}), "response_id": response_id}
                            await _append_event(db, run_id, kind, {"response_id_recorded": True})
                    elif kind == "assistant.delta":
                        delta = str(event_payload.get("text", ""))
                        if not delta:
                            return
                        sequence = await _append_event(db, run_id, kind, {})
                        event = (
                            await db.execute(
                                select(MimiEvent).where(
                                    MimiEvent.run_id == run_id,
                                    MimiEvent.sequence == sequence,
                                )
                            )
                        ).scalar_one()
                        event.payload = {
                            "content_ciphertext": mimi_crypto.seal_content(
                                dek,
                                delta,
                                aad=mimi_crypto.event_content_aad(run_id, sequence, kind),
                            ),
                            "content_bytes": len(delta.encode("utf-8")),
                        }
                    else:
                        await _append_event(db, run_id, kind, event_payload)
                    await db.commit()

                async def invoke_agent_model(
                    messages: list[dict[str, Any]], turn: int
                ) -> AgentCompletion:
                    nonlocal call, settings, context_envelope
                    context_envelope, rebound = rebind_policy_budget(
                        context_envelope,
                        messages,
                        settings=settings,
                        remaining_turns=max(0, lease.max_turns - turn + 1),
                    )
                    messages[:] = rebound
                    current_run = (
                        await db.execute(
                            select(MimiRun)
                            .where(MimiRun.id == run_id)
                            .execution_options(populate_existing=True)
                        )
                    ).scalar_one()
                    if turn > 1 and (call.result or {}).get("candidate_correction"):
                        current_generation = await db.scalar(
                            select(MimiConversation.generation).where(
                                MimiConversation.id == conversation_id
                            )
                        )
                        if current_run.state != "running" or current_generation != generation + 1:
                            raise CandidateCorrectionStopped()
                    if current_run.error_code == "pause_requested":
                        if call.state == "dispatched" and turn == 1:
                            call.state = "fenced"
                            await db.commit()
                        raise OwnerPauseRequested()
                    if turn > 1:
                        # Finish this bounded read journey. Observed prompt input
                        # triggers compact at the next admitted conversation turn,
                        # not a token admission cap between model/read steps.
                        call = MimiProviderCall(
                            run_id=run_id,
                            attempt=attempt_offset + turn,
                            state="intent",
                            request_fingerprint=_canonical_digest(
                                {
                                    "messages": messages,
                                    "manifest": context_envelope.manifest.sha256(),
                                }
                            ),
                            route={
                                **call.route,
                                "agent_turn": turn,
                                "dispatch_not_started": True,
                                "paid_dispatch": True,
                                "dispatch_attempts": [],
                                "checkpoint": "provider_dispatch",
                            },
                        )
                        db.add(call)
                        await db.commit()
                        call.state = "dispatched"
                        await db.commit()
                    # Return the ORM connection to the shared pool while waiting
                    # for the provider. The separate run guard keeps crash fencing.
                    await db.commit()
                    if not (turn == 1 and continuation_completion is not None):
                        request_sequence = await _append_event(
                            db, run_id, "provider.request_context", {}
                        )
                        request_event = (
                            await db.scalars(
                                select(MimiEvent).where(
                                    MimiEvent.run_id == run_id,
                                    MimiEvent.sequence == request_sequence,
                                )
                            )
                        ).one()
                        request_snapshot = {
                            "call_id": str(call.id),
                            "attempt": call.attempt,
                            "messages": messages_for_evidence(context_envelope, messages),
                            "manifest": context_envelope.manifest.model_dump(mode="json"),
                            "route_config": conversation.route_config
                            or default_configuration(settings),
                            "final_answer_only": messages_final_only(messages),
                        }
                        request_event.payload = {
                            "sha256": _canonical_digest(request_snapshot),
                            "body_ciphertext": mimi_crypto.seal_content(
                                dek,
                                collection_json(request_snapshot),
                                aad=mimi_crypto.event_content_aad(
                                    run_id, request_sequence, request_event.kind
                                ),
                            ),
                        }
                        await db.commit()
                    if turn == 1 and continuation_completion is not None:
                        result = continuation_completion
                        call.route = {
                            **call.route,
                            "reused_from_run": str(parent_run_id),
                            "paid_dispatch": False,
                            "dispatch_not_started": False,
                        }
                    else:
                        from app.agent.local_budget import account, reserve

                        settings = await bind_wire_policy(db, settings)
                        # Recheck at the actual dispatch boundary after awaited I/O.
                        # Retain canonical snapshots/receipts; never send a formerly
                        # permitted plaintext source on the strength of immutable CAS.
                        from app.agent.selection import selection_for_egress
                        from app.agent.working_context import (
                            preview_lifecycle_context,
                            read_requirements,
                            sources_current,
                        )

                        if (
                            await preview_sources_current(
                                db, prior_preview_operations, preview_source_versions
                            )
                            != preview_content_available
                        ):
                            raise RouteContractError("context_sources_changed_before_dispatch")
                        if (
                            await selection_for_egress(db, selection_context)
                            != safe_selection_context
                        ):
                            raise RouteContractError("context_sources_changed_before_dispatch")
                        refs = (context_envelope.manifest.working_history or {}).get(
                            "working_refs", []
                        )
                        refs = [*refs, *((checkpoint or {}).get("working_sources", []))]
                        if not await working_refs_current(db, conversation.id, refs, dek, settings):
                            raise RouteContractError("context_sources_changed_before_dispatch")
                        current_lifecycle = await preview_lifecycle_context(
                            db, conversation.id, dek=dek, settings=settings
                        )
                        if current_lifecycle["historical_outcomes"] != (lifecycle or {}).get(
                            "historical_outcomes", []
                        ):
                            raise RouteContractError("context_sources_changed_before_dispatch")
                        # Current-run read pairs have not been finalized into event
                        # refs yet. Explicit deleted reads retain their exact scope.
                        last_user = max(
                            (i for i, m in enumerate(messages) if m.get("role") == "user"),
                            default=-1,
                        )
                        pairs = [
                            [a, b]
                            for a, b in zip(messages[last_user + 1 :], messages[last_user + 2 :])
                            if a.get("tool_calls") and b.get("role") == "tool"
                        ]
                        ids, active_ids = read_requirements(pairs, historical=False)
                        if not await sources_current(
                            db, ids, active_ids
                        ) or not await calendar_pairs_current(db, pairs):
                            raise RouteContractError("context_sources_changed_before_dispatch")
                        context_envelope, refreshed_messages = rebind_policy_budget(
                            context_envelope, messages, settings=settings
                        )
                        messages[:] = refreshed_messages
                        request_snapshot = {
                            **request_snapshot,
                            "messages": messages_for_evidence(context_envelope, messages),
                            "manifest": context_envelope.manifest.model_dump(mode="json"),
                            "operating_policy_revision": settings.mimi_operating_policy_revision,
                            "price_caps": {
                                "prompt": str(settings.mimi_route_max_input_price),
                                "completion": str(settings.mimi_route_max_output_price),
                            },
                        }
                        request_event.payload = {
                            "sha256": _canonical_digest(request_snapshot),
                            "body_ciphertext": mimi_crypto.seal_content(
                                dek,
                                collection_json(request_snapshot),
                                aad=mimi_crypto.event_content_aad(
                                    run_id, request_sequence, request_event.kind
                                ),
                            ),
                        }
                        await db.flush()
                        call.route = {
                            **call.route,
                            "price_policy_revision": settings.mimi_operating_policy_revision,
                            "context_revision": context_revision(
                                settings, run_config_version, checkpoint_id
                            ),
                            "input_projection": input_projection_observation(
                                context_envelope,
                                messages,
                                settings=settings,
                                session_id=_provider_session_id(conversation.id),
                                stream=provider_stream,
                                force_task_tool=force_task_tool,
                            ),
                            "context_composition": input_composition_observation(
                                context_envelope, messages, settings=settings
                            ),
                            "price_caps": {
                                "prompt": str(settings.mimi_route_max_input_price),
                                "completion": str(settings.mimi_route_max_output_price),
                            },
                            "providers": (
                                [settings.mimi_route_provider]
                                if settings.mimi_route_mode == "exact"
                                else list(settings.mimi_allowed_provider_list)
                            ),
                            "qualified_provider_names": list(
                                settings.mimi_route_qualified_provider_names
                            ),
                        }
                        call.request_fingerprint = call.route["input_projection"][
                            "request_fingerprint"
                        ]
                        build_request(
                            messages,
                            settings=settings,
                            agent_contract=True,
                            final_answer_only=messages_final_only(messages),
                        )
                        reservation = reserve(settings, messages, agent_contract=True)
                        # Persist the may-have-sent boundary only after local
                        # preflight/reservation, before handing off to transport.
                        call.route = {**call.route, "dispatch_not_started": False}
                        await db.commit()
                        try:
                            transport = (
                                openrouter_complete_stream
                                if provider_stream
                                else openrouter_complete
                            )
                            stream_options = (
                                {"on_event": persist_agent_event} if provider_stream else {}
                            )
                            result = await transport(
                                messages,
                                settings=settings,
                                session_id=_provider_session_id(conversation.id),
                                **stream_options,
                                force_task_tool=force_task_tool,
                                agent_contract=True,
                                final_answer_only=messages_final_only(messages),
                            )
                        except (RouteContractError, ProviderDispatchError) as error:
                            call.route = {
                                **call.route,
                                "dispatch_attempts": getattr(error, "dispatch_attempts", []),
                            }
                            if (
                                isinstance(error, ProviderDispatchError)
                                and error.diagnostic.get("category") == "input_context_overflow"
                                and error.diagnostic.get("definite_refusal") is True
                                and not error.response_id
                            ):
                                call.route = {**call.route, "input_overflow_refusal": True}
                            receipt = getattr(error, "terminal_receipt", None)
                            if isinstance(receipt, dict):
                                usage = receipt.get("usage", {})
                                response_id = receipt.get("id") or None
                                accounted = False
                                try:
                                    account(settings, reservation, usage, response_id)
                                    accounted = True
                                except RouteContractError as accounting_error:
                                    # Keep the original terminal/UNKNOWN classification and
                                    # the unknown-cost hold; do not mask it or redispatch.
                                    if (
                                        str(accounting_error)
                                        != "local_budget_current_spend_unknown"
                                    ):
                                        raise
                                call.usage = usage
                                call.result = {**(call.result or {}), "response_id": response_id}
                                if "finish_reason" in receipt:
                                    call.result["terminal_diagnostic"] = {
                                        key: receipt[key]
                                        for key in (
                                            "finish_reason",
                                            "finish_reason_sha256",
                                            "cost_available",
                                        )
                                        if key in receipt
                                    }
                                call.route = {
                                    **call.route,
                                    "actual_model": receipt.get("model"),
                                    "actual_provider": receipt.get("provider"),
                                }
                                sequence = await _append_event(
                                    db, run_id, "provider.terminal_rejected", {}
                                )
                                event = (
                                    await db.execute(
                                        select(MimiEvent).where(
                                            MimiEvent.run_id == run_id,
                                            MimiEvent.sequence == sequence,
                                        )
                                    )
                                ).scalar_one()
                                event.payload = {
                                    "body_ciphertext": mimi_crypto.seal_content(
                                        dek,
                                        json.dumps(receipt, ensure_ascii=False),
                                        aad=mimi_crypto.event_content_aad(
                                            run_id, sequence, "provider.terminal_rejected"
                                        ),
                                    ),
                                    "body_sha256": _canonical_digest(receipt),
                                    "contract_error": str(error),
                                }
                                if (
                                    isinstance(error, CandidateContractError)
                                    and accounted
                                    and error.correction_permitted(
                                        receipt,
                                        context_envelope.authority.allowed_tools,
                                        final_only=messages_final_only(messages),
                                    )
                                ):
                                    call.state = "failed"
                                    call.result = {
                                        **call.result,
                                        "contract_error": str(error),
                                        "candidate_correction": True,
                                    }
                                    error.correction_ready = True
                                await db.commit()
                            raise
                        account(settings, reservation, result.usage, result.response_id)
                    if not isinstance(result, AgentCompletion):
                        raise RouteContractError("agent_provider_result_type_invalid")
                    call.state = "succeeded"
                    call.result = {
                        "response_id": result.response_id,
                        "kind": result.outcome.kind,
                        "result_sha256": _canonical_digest(result.outcome.model_dump(mode="json")),
                        "terminal_ciphertext": mimi_crypto.seal_content(
                            dek,
                            json.dumps(result.outcome.model_dump(mode="json"), ensure_ascii=False),
                            aad=mimi_crypto.provider_terminal_aad(run_id, call.attempt),
                        ),
                    }
                    call.usage = result.usage
                    call.route = {
                        **call.route,
                        "dispatch_attempts": result.dispatch_attempts,
                        "actual_provider": result.provider,
                        "actual_model": result.model,
                    }
                    await _append_event(
                        db,
                        run_id,
                        "provider.succeeded",
                        {"attempt": turn, "provider": result.provider},
                    )
                    await db.commit()
                    current_run = (
                        await db.execute(
                            select(MimiRun)
                            .where(MimiRun.id == run_id)
                            .execution_options(populate_existing=True)
                        )
                    ).scalar_one()
                    if current_run.error_code == "pause_requested":
                        raise OwnerPauseRequested()
                    return result

                async def execute_agent_read(
                    name: str, arguments: dict[str, Any]
                ) -> dict[str, Any]:
                    try:
                        if name in CALENDAR_READ_TOOLS and (
                            not settings.mimi_calendar_read_enabled
                            or name not in lease.capabilities
                        ):
                            raise RouteContractError("mimi_calendar_read_not_leased")
                        cached = continuation_read_cache.pop(
                            (name, _canonical_digest(arguments)), None
                        )
                        read_factory = get_sessionmaker()
                        if read_factory is None:
                            raise RouteContractError("mimi_read_database_unavailable")
                        # A cancelled bounded read must not poison the ledger
                        # transaction used to record the run's terminal state.
                        if cached is not None:
                            async with read_factory() as read_db:
                                if not await _cached_read_is_current(read_db, cached):
                                    cached = None
                        if cached is not None:
                            result = cached
                        elif name == SELECTION_TOOL:
                            if not settings.mimi_collection_enabled:
                                raise RouteContractError("mimi_collection_feature_disabled")
                            selection = await persist_selection(
                                db, conversation.id, run_id, dek, arguments, _append_event
                            )
                            result = {
                                "selection": selection,
                                "rows": [],
                                "count": len(selection["members"]),
                                "coverage": "complete"
                                if selection["semantic_complete"]
                                else "partial",
                                "data_as_of": selection["as_of"],
                                "omitted_fields": [],
                                "projection": [],
                            }
                        else:
                            async with read_factory() as read_db:
                                if name in CALENDAR_READ_TOOLS:
                                    result = await execute_read_tool(
                                        read_db, name, arguments, settings=settings
                                    )
                                else:
                                    result = await execute_read_tool(read_db, name, arguments)
                    except SelectionCorrection as error:
                        if name != SELECTION_TOOL:
                            raise
                        result = error.feedback()
                    except ValueError as error:
                        raise RouteContractError(str(error)) from error
                    sequence = await _append_event(
                        db,
                        run_id,
                        "tool.read_result",
                        {
                            "tool": name,
                            "arguments_sha256": _canonical_digest(arguments),
                            "result_sha256": _canonical_digest(result),
                            "count": result.get("count", len(result.get("rows", []))),
                            "coverage": result.get("coverage", "unavailable"),
                            "has_next_cursor": bool(result.get("next_cursor")),
                        },
                    )
                    event = (
                        await db.execute(
                            select(MimiEvent).where(
                                MimiEvent.run_id == run_id,
                                MimiEvent.sequence == sequence,
                            )
                        )
                    ).scalar_one()
                    event.payload = {
                        **event.payload,
                        "body_ciphertext": mimi_crypto.seal_content(
                            dek,
                            json.dumps(
                                {"arguments": arguments, "result": result}, ensure_ascii=False
                            ),
                            aad=mimi_crypto.event_content_aad(run_id, sequence, event.kind),
                        ),
                    }
                    await db.commit()
                    return result

                async def persist_agent_stage(kind: str, details: dict[str, Any]) -> None:
                    await _append_event(db, run_id, f"agent.{kind}", details)
                    await db.commit()

                async def update_agent_context(
                    messages: list[dict[str, Any]],
                    tool_name: str,
                    call_id: str,
                    arguments: dict[str, Any],
                    result: dict[str, Any],
                    remaining_turns: int,
                    remaining_tool_calls: int,
                ) -> list[dict[str, Any]]:
                    nonlocal context_envelope, aggregate_read_seen
                    if context_envelope is None:
                        raise ValueError("mimi_context_envelope_missing")
                    if tool_name == "task.aggregate.v1" and "error" not in result:
                        # Counts do not carry per-Task versions. They can guide
                        # an answer or draft, but cannot safely ground a frozen
                        # write preview in this P1C-A contract.
                        aggregate_read_seen = True
                    bound_versions: dict[str, str] = {}
                    calendar_tool = tool_name in CALENDAR_READ_TOOLS
                    task_rows = () if calendar_tool or "error" in result else result.get("rows", [])
                    for row in task_rows:
                        if not isinstance(row, dict):
                            raise RouteContractError("task_read_row_invalid")
                        try:
                            task_id = UUID(str(row["id"]))
                            source_version = str(row["source_version"])
                            parsed_version = datetime.fromisoformat(source_version)
                        except (KeyError, TypeError, ValueError) as error:
                            raise RouteContractError("task_read_source_version_invalid") from error
                        if parsed_version.tzinfo is None:
                            raise RouteContractError("task_read_source_version_invalid")
                        source_key = f"task:{task_id}"
                        prior_version = bound_versions.get(source_key) or run.source_versions.get(
                            source_key
                        )
                        if prior_version is not None and prior_version != source_version:
                            raise RouteContractError("task_source_version_changed_during_run")
                        bound_versions[source_key] = source_version
                    if bound_versions:
                        run.source_versions = {**run.source_versions, **bound_versions}
                    context_envelope, rebound = rebind_after_read(
                        context_envelope,
                        messages,
                        tool_name=tool_name,
                        call_id=call_id,
                        arguments=arguments,
                        result=result,
                        remaining_turns=remaining_turns,
                        remaining_tool_calls=remaining_tool_calls,
                    )
                    await _append_event(
                        db, run_id, "context.manifest", _manifest_receipt(context_envelope)
                    )
                    await db.commit()
                    return rebound

                async def terminal_checkpoint_safe(_run_id, _generation, result):
                    # App terminal journal precedes exact graph thread release;
                    # this does not confirm or execute any domain mutation.
                    body = {
                        "outcome": result.outcome.model_dump(mode="json"),
                        "turns": result.turns,
                        "tool_calls": result.tool_calls,
                        "stop_code": result.stop_code,
                        "producer_code": result.producer_code,
                        "messages_sha256": _canonical_digest(result.messages),
                    }
                    sequence = await _append_event(db, run_id, "graph.terminal_durable", {})
                    event = (
                        await db.execute(
                            select(MimiEvent).where(
                                MimiEvent.run_id == run_id,
                                MimiEvent.sequence == sequence,
                            )
                        )
                    ).scalar_one()
                    event.payload = {
                        "content_sha256": _canonical_digest(body),
                        "content_ciphertext": mimi_crypto.seal_content(
                            dek,
                            json.dumps(body, ensure_ascii=False),
                            aad=mimi_crypto.event_content_aad(run_id, sequence, event.kind),
                        ),
                    }
                    await db.commit()
                    return True

                working_message_start = len(live_messages)
                loop_result = (
                    await run_read_loop(
                        live_messages,
                        limits=LoopLimits(
                            max_turns=lease.max_turns,
                            max_tool_calls=lease.max_tool_calls,
                            max_serialized_bytes=settings.mimi_max_payload_bytes,
                            deadline=deadline,
                            calendar_enabled=settings.mimi_calendar_read_enabled,
                        ),
                        invoke_model=invoke_agent_model,
                        execute_read=execute_agent_read,
                        on_stage=persist_agent_stage,
                        on_context_update=update_agent_context,
                    )
                    if settings.mimi_runner == "current"
                    else await _run_langgraph_agent(
                        live_messages,
                        limits=LoopLimits(
                            max_turns=lease.max_turns,
                            max_tool_calls=lease.max_tool_calls,
                            max_serialized_bytes=settings.mimi_max_payload_bytes,
                            deadline=deadline,
                            calendar_enabled=settings.mimi_calendar_read_enabled,
                        ),
                        invoke_model=invoke_agent_model,
                        execute_read=execute_agent_read,
                        run_id=run_id,
                        generation=generation,
                        policy_sha256=(
                            context_envelope.manifest.system_prefix_sha256
                            or context_envelope.manifest.policy_sha256
                            if context_envelope.manifest.owner_memory is not None
                            else context_envelope.manifest.policy_sha256
                        ),
                        tool_registry_sha256=context_envelope.manifest.tool_registry_sha256,
                        output_schema_sha256=context_envelope.manifest.output_schema_sha256,
                        database_url=settings.database_url,
                        deployment_settings=settings,
                        on_stage=persist_agent_stage,
                        on_context_update=update_agent_context,
                        terminal_checkpoint_safe=terminal_checkpoint_safe,
                    )
                )
                outcome = loop_result.outcome
                finalized_working_messages = list(loop_result.messages)[working_message_start:]
                current_run = (
                    await db.execute(
                        select(MimiRun)
                        .where(MimiRun.id == run_id)
                        .execution_options(populate_existing=True)
                    )
                ).scalar_one()
                if current_run.error_code == "pause_requested":
                    raise OwnerPauseRequested()
                if isinstance(outcome, PreviewCandidate) and any(
                    call["function"]["name"] in CALENDAR_READ_TOOLS
                    for message in finalized_working_messages
                    for call in message.get("tool_calls", ())
                ):
                    outcome = Blocked(
                        reason="Lượt đọc Lịch chỉ để trả lời và không tạo đề xuất thay đổi."
                    )
                if isinstance(outcome, PreviewCandidate) and aggregate_read_seen:
                    outcome = Blocked(
                        reason=(
                            "Số liệu tổng hợp có thể đã đổi. Mimi chưa thể tạo preview "
                            "an toàn từ lượt đọc này; hãy yêu cầu kiểm tra lại dữ liệu cụ thể."
                        )
                    )
                agent_result_kind = outcome.kind
                agent_stop_code = loop_result.stop_code
                agent_producer = loop_result.producer_code
                if outcome is not loop_result.outcome:
                    agent_producer = "agent_loop_stop"
                last = loop_result.completion
                common = {
                    "response_id": last.response_id if last else "",
                    "usage": last.usage if last else {},
                    "provider": last.provider if last else None,
                    "model": last.model if last else None,
                }
                if isinstance(outcome, PreviewCandidate):
                    if outcome.tool not in lease.capabilities:
                        if (
                            outcome.tool == CREATE_CANDIDATE_TOOL
                            and force_task_tool
                            and settings.mimi_revision_collection
                        ):
                            raise RouteContractError(
                                "provider_revision_must_return_collection_tool"
                            )
                        raise RouteContractError("preview_candidate_tool_not_leased")
                    if outcome.tool == COLLECTION_CANDIDATE_TOOL:
                        if not settings.mimi_collection_enabled:
                            raise RouteContractError("mimi_collection_feature_disabled")
                        candidate = CollectionCandidate.model_validate(outcome.arguments)
                        ids = [entry.id for entry in candidate.entries if entry.id is not None]
                        bound = {}
                        if ids:
                            if (
                                force_task_tool and settings.mimi_revision_collection
                            ) or settings.mimi_working_projection_enabled:
                                # Even a known ID needs fresh read provenance in this run.
                                current_selection = await db.scalar(
                                    select(MimiEvent.id).where(
                                        MimiEvent.run_id == run_id,
                                        MimiEvent.kind == "selection.frozen",
                                        MimiEvent.payload["selection_id"].astext
                                        == str(candidate.selection_id),
                                    )
                                )
                                if current_selection is None:
                                    raise RouteContractError(
                                        "provider_revision_requires_current_run_selection"
                                    )
                            selection = await load_selection(
                                db, conversation.id, candidate.selection_id, dek
                            )
                            bound = covered_versions(selection, ids)
                        prepared = await freeze_collection(
                            db, candidate, covered_versions=bound, command_at=command_at
                        )
                        completion = ProviderCompletion(
                            kind="collection",
                            task=None,
                            text=None,
                            collection=prepared.model_dump(mode="json"),
                            **common,
                        )
                    elif outcome.tool == CREATE_CANDIDATE_TOOL:
                        candidate = validate_task_candidate(outcome.arguments, require_id=False)
                        completion = ProviderCompletion(
                            kind="task", task=candidate, text=None, **common
                        )
                    elif outcome.tool == UNDO_CANDIDATE_TOOL:
                        try:
                            undo = UndoCandidate.model_validate(outcome.arguments)
                        except ValidationError:
                            raise RouteContractError("provider_undo_candidate_invalid") from None
                        completion = ProviderCompletion(
                            kind="undo", task=None, text=None, undo=undo, **common
                        )
                    else:
                        raise RouteContractError("preview_candidate_tool_invalid")
                else:
                    if isinstance(outcome, AssistantText):
                        text_result = outcome.text
                    elif isinstance(outcome, Clarification):
                        text_result = outcome.question
                    elif isinstance(outcome, Draft):
                        text_result = outcome.text
                    elif isinstance(outcome, Blocked):
                        text_result = outcome.reason
                    else:
                        raise RouteContractError("agent_loop_not_terminal")
                    completion = ProviderCompletion(
                        kind="text", task=None, text=text_result, **common
                    )
            elif provider_stream:
                from app.agent.local_budget import account, reserve

                settings = await bind_wire_policy(db, settings)
                if (
                    await preview_sources_current(
                        db, prior_preview_operations, preview_source_versions
                    )
                    != preview_content_available
                ):
                    raise RouteContractError("context_sources_changed_before_dispatch")
                build_request(live_messages, settings=settings)
                reservation = reserve(settings, live_messages, agent_contract=False)
                stream_buffer: list[str] = []

                async def flush_stream_buffer() -> None:
                    nonlocal stream_buffer
                    if not stream_buffer:
                        return
                    text_delta = "".join(stream_buffer)
                    stream_buffer = []
                    sequence = await _append_event(db, run_id, "assistant.delta", {})
                    event = (
                        await db.execute(
                            select(MimiEvent).where(
                                MimiEvent.run_id == run_id,
                                MimiEvent.sequence == sequence,
                            )
                        )
                    ).scalar_one()
                    event.payload = {
                        "content_ciphertext": mimi_crypto.seal_content(
                            dek,
                            text_delta,
                            aad=mimi_crypto.event_content_aad(run_id, sequence, "assistant.delta"),
                        ),
                        "content_bytes": len(text_delta.encode("utf-8")),
                    }
                    await db.flush()

                async def persist_stream_event(kind: str, event_payload: dict[str, Any]) -> None:
                    if kind == "provider.response_identity":
                        response_id = event_payload.get("response_id")
                        if isinstance(response_id, str) and response_id:
                            call.result = {**(call.result or {}), "response_id": response_id}
                        await _append_event(db, run_id, kind, {"response_id_recorded": True})
                        await db.commit()
                    elif kind == "assistant.delta":
                        text_delta = str(event_payload.get("text", ""))
                        if not text_delta:
                            return
                        stream_buffer.append(text_delta)
                    else:
                        if kind == "provider.connected":
                            call.state = "dispatched"
                        await _append_event(db, run_id, kind, event_payload)
                        await db.commit()

                call.route = {**call.route, "dispatch_not_started": False}
                await db.commit()
                completion = await openrouter_complete_stream(
                    live_messages,
                    settings=settings,
                    session_id=_provider_session_id(conversation.id),
                    on_event=persist_stream_event,
                    force_task_tool=force_task_tool,
                )
            else:
                from app.agent.local_budget import account, reserve

                settings = await bind_wire_policy(db, settings)
                if (
                    await preview_sources_current(
                        db, prior_preview_operations, preview_source_versions
                    )
                    != preview_content_available
                ):
                    raise RouteContractError("context_sources_changed_before_dispatch")
                build_request(live_messages, settings=settings)
                reservation = reserve(settings, live_messages, agent_contract=False)
                call.route = {**call.route, "dispatch_not_started": False}
                await db.commit()
                completion = await openrouter_complete(
                    live_messages,
                    settings=settings,
                    session_id=_provider_session_id(conversation.id),
                    force_task_tool=force_task_tool,
                )
            if context_envelope is None:
                account(settings, reservation, completion.usage, completion.response_id)
            if (
                force_task_tool
                and completion.kind not in {"task", "collection"}
                and agent_stop_code is None
            ):
                raise RouteContractError("provider_revision_must_return_task_tool")
            if force_task_tool and settings.mimi_revision_collection and completion.kind == "task":
                raise RouteContractError("provider_revision_must_return_collection_tool")
            if (
                force_task_tool
                and not settings.mimi_revision_collection
                and completion.kind == "collection"
            ):
                raise RouteContractError("provider_revision_must_return_task_tool")
            if (
                completion.kind == "task"
                and completion.task is not None
                and completion.task.id is not None
                and completion.task.id != task_id
            ):
                raise RouteContractError("provider_task_id_does_not_match_reservation")
        except CandidateCorrectionStopped:
            run = await db.get(MimiRun, run_id, populate_existing=True)
            if run.state == "running":
                run.state = "halted"
                run.error_code = "response_frontier_changed"
                run.completed_at = datetime.now(UTC)
                await _append_event(db, run_id, "response.frontier_changed", {})
                await _append_event(
                    db,
                    run_id,
                    "run.terminal",
                    {"state": run.state, "error_code": run.error_code},
                )
            await db.commit()
            return await conversation_view(db, auth, conversation_id)
        except OwnerPauseRequested:
            run = (
                await db.execute(
                    select(MimiRun)
                    .where(MimiRun.id == run_id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            ).scalar_one()
            run.state = "halted"
            run.error_code = "owner_paused"
            run.provider_outcome = "succeeded" if call.state == "succeeded" else "failed"
            run.completed_at = datetime.now(UTC)
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {
                    "state": "halted",
                    "error_code": "owner_paused",
                    "resume_requires_fresh_lease": True,
                },
            )
            await db.commit()
            return await conversation_view(db, auth, conversation_id)
        except (ProviderDispatchError, RouteContractError) as error:
            call.route = {
                **call.route,
                "dispatch_attempts": getattr(error, "dispatch_attempts", []),
            }
            if context_envelope is None:
                rejected_receipt = getattr(error, "terminal_receipt", None)
                if isinstance(rejected_receipt, dict):
                    from app.agent.local_budget import account

                    call.usage = rejected_receipt.get("usage", {})
                    call.result = {**(call.result or {}), "response_id": rejected_receipt.get("id")}
                    call.route = {
                        **call.route,
                        "actual_model": rejected_receipt.get("model"),
                        "actual_provider": rejected_receipt.get("provider"),
                    }
                    try:
                        account(settings, reservation, call.usage, rejected_receipt.get("id"))
                    except RouteContractError as accounting_error:
                        if str(accounting_error) != "local_budget_current_spend_unknown":
                            raise
            outcome = error.outcome if isinstance(error, ProviderDispatchError) else "failed"
            status_code = error.status if isinstance(error, ProviderDispatchError) else None
            contract_error = str(error) if isinstance(error, RouteContractError) else None
            conversation = await _conversation(db, auth, conversation_id, lock=True)
            run = (
                await db.execute(select(MimiRun).where(MimiRun.id == run_id).with_for_update())
            ).scalar_one()
            call = (
                await db.execute(
                    select(MimiProviderCall)
                    .where(MimiProviderCall.run_id == run_id)
                    .order_by(MimiProviderCall.attempt.desc())
                    .limit(1)
                    .with_for_update()
                )
            ).scalar_one()
            checkpoint_outcome = _checkpoint_failure_outcome(error, call.state)
            if checkpoint_outcome == "unknown":
                # The graph saver may contain a prior checkpoint for this run.
                # Refusal to resume says nothing about provider delivery; keep
                # the existing journal outcome unknown and let reconciliation own it.
                call.state = "unknown"
                call.result = {
                    **(call.result or {}),
                    "terminal": "unknown",
                    "reason": str(error),
                }
                run.provider_outcome = "unknown"
                run.state = "outcome_unknown"
                run.error_code = "langgraph_checkpoint_requires_reconcile"
                run.completed_at = datetime.now(UTC)
                await _append_event(
                    db,
                    run_id,
                    "run.terminal",
                    {"state": run.state, "provider_outcome": "unknown"},
                )
                if conversation.generation == generation + 1:
                    await _add_assistant_message(
                        db,
                        conversation,
                        run_id,
                        dek,
                        "Kết quả provider chưa xác định; Mimi sẽ không tự gửi lại yêu cầu.",
                        producer_code="checkpoint_unknown",
                    )
                await db.flush()
                return await conversation_view(db, auth, conversation_id)
            if checkpoint_outcome == "succeeded":
                run.provider_outcome = "succeeded"
                run.state = "halted"
                run.error_code = "provider_result_not_delivered_after_checkpoint_failure"
                run.completed_at = datetime.now(UTC)
                await _append_event(
                    db,
                    run_id,
                    "run.terminal",
                    {
                        "state": run.state,
                        "provider_outcome": "succeeded",
                        "error_code": run.error_code,
                    },
                )
                if conversation.generation == generation + 1:
                    await _add_assistant_message(
                        db,
                        conversation,
                        run_id,
                        dek,
                        "Mimi đã nhận phản hồi nhưng không thể lưu bước chạy tiếp theo. "
                        "Chưa có thay đổi nào được ghi; bạn có thể gửi yêu cầu mới.",
                        producer_code="checkpoint_materialization_failed",
                    )
                await db.flush()
                return await conversation_view(db, auth, conversation_id)
            if isinstance(error, RouteContractError) and call.state == "succeeded":
                # Validation/materialization happens after a paid terminal. Keep
                # that terminal reusable for diagnosis; never rewrite transport
                # success as a failed dispatch or silently send another request.
                run.provider_outcome = "succeeded"
                run.state = "halted"
                run.error_code = f"provider_contract_{_provider_contract_code(str(error))}"
                run.completed_at = datetime.now(UTC)
                call.result = {**(call.result or {}), "materialization_error": str(error)}
                await _append_event(
                    db, run_id, "agent.output_rejected", {"error_code": run.error_code}
                )
                await _append_event(
                    db,
                    run_id,
                    "run.terminal",
                    {
                        "state": run.state,
                        "provider_outcome": "succeeded",
                        "error_code": run.error_code,
                    },
                )
                if conversation.generation == generation + 1:
                    await _add_assistant_message(
                        db,
                        conversation,
                        run_id,
                        dek,
                        "Mimi đã nhận phản hồi nhưng đề xuất chưa đáp ứng quy tắc dữ liệu. "
                        "Chưa có thay đổi nào được ghi và yêu cầu không tự gửi lại.",
                        producer_code="provider_output_rejected",
                    )
                await db.flush()
                return await conversation_view(db, auth, conversation_id)
            if (
                call.route.get("input_overflow_refusal") is True
                and call.route.get("overflow_recovery_attempt", 0) < 1
            ):
                outcome = "retryable"
            call.state = "unknown" if outcome == "unknown" else "failed"
            retained_response_id = (call.result or {}).get("response_id")
            retained_diagnostic = (call.result or {}).get("terminal_diagnostic")
            call.result = {
                "terminal": outcome,
                "status": status_code,
                "contract_error": contract_error,
                "diagnostic": error.diagnostic if isinstance(error, ProviderDispatchError) else {},
                "response_id": (
                    error.response_id if isinstance(error, ProviderDispatchError) else None
                ),
            }
            if call.result["response_id"] is None and retained_response_id:
                call.result["response_id"] = retained_response_id
            if retained_diagnostic is not None:
                call.result["terminal_diagnostic"] = retained_diagnostic
            run.provider_outcome = "unknown" if outcome == "unknown" else "failed"
            terminal_at = datetime.now(UTC)
            deadline_hit = terminal_at >= run.deadline
            run.state = (
                "deadline_exceeded"
                if deadline_hit
                else {
                    "unknown": "outcome_unknown",
                    "retryable": "retryable",
                    "failed": "halted",
                }[outcome]
            )
            run.error_code = (
                "run_deadline_exceeded"
                if deadline_hit
                else (
                    f"provider_contract_{_provider_contract_code(contract_error)}"
                    if contract_error
                    else f"provider_{outcome}"
                )
            )
            run.completed_at = terminal_at
            await _append_event(
                db,
                run_id,
                "run.deadline_exceeded" if deadline_hit else f"provider.{outcome}",
                {"status": status_code, "provider_outcome": run.provider_outcome},
            )
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {"state": run.state, "error_code": run.error_code},
            )
            if conversation.generation == generation + 1:
                assistant = (
                    "Kết quả provider chưa xác định; Mimi sẽ không tự gửi lại yêu cầu."
                    if outcome == "unknown"
                    else (
                        "Provider chưa hoàn tất được lượt này. Bạn có thể chủ động thử lượt mới."
                        if outcome == "retryable"
                        else "Route hiện tại không đáp ứng contract; lượt chạy đã dừng."
                    )
                )
                if contract_error == "local_budget_exhausted":
                    assistant = (
                        "Ngân sách thử nghiệm đã chạm giới hạn nên Mimi chưa gọi model "
                        "cho lượt này. Yêu cầu không tự gửi lại; cần được cấp thêm "
                        "ngân sách trước khi thử một lượt mới."
                    )
                await _add_assistant_message(
                    db, conversation, run_id, dek, assistant, producer_code="provider_terminal"
                )
            await db.flush()
            return await conversation_view(db, auth, conversation_id)

        conversation = await _conversation(db, auth, conversation_id, lock=True)
        dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
        run = (
            await db.execute(select(MimiRun).where(MimiRun.id == run_id).with_for_update())
        ).scalar_one()
        call = (
            await db.execute(
                select(MimiProviderCall)
                .where(MimiProviderCall.run_id == run_id)
                .order_by(MimiProviderCall.attempt.desc())
                .limit(1)
                .with_for_update()
            )
        ).scalar_one()
        provider_args: dict[str, Any] | None = None
        if completion.kind == "text":
            if completion.text is None:
                raise RouteContractError("provider_text_result_missing")
            if context_envelope is None:
                call.result = {
                    "response_id": completion.response_id,
                    "kind": "text",
                    "result_sha256": hashlib.sha256(completion.text.encode("utf-8")).hexdigest(),
                }
        elif completion.kind == "collection":
            if completion.collection is None:
                raise RouteContractError("provider_collection_result_missing")
            provider_args = completion.collection
        elif completion.kind == "task":
            if completion.task is None:
                raise RouteContractError("provider_task_result_missing")
            provider_args = completion.task.model_dump(mode="json")
            provider_args["id"] = str(task_id)
            provider_args["is_private"] = False
            if context_envelope is None:
                call.result = {
                    "response_id": completion.response_id,
                    "kind": "task",
                    "result_sha256": _canonical_digest(provider_args),
                    "tool": TOOL_VERSION,
                }
        call.state = "succeeded"
        call.usage = completion.usage
        call.route = {
            **call.route,
            "dispatch_attempts": completion.dispatch_attempts,
            "actual_provider": completion.provider,
            "actual_model": completion.model,
        }
        run.provider_outcome = "succeeded"
        if context_envelope is None:
            await _append_event(
                db,
                run_id,
                "provider.succeeded",
                {"attempt": call.attempt, "provider": completion.provider},
            )
        else:
            await _append_event(
                db,
                run_id,
                "agent.terminal",
                {"kind": agent_result_kind, "turns": call.attempt},
            )
        await db.flush()
        await db.commit()
        conversation = await _conversation(db, auth, conversation_id, lock=True)
        dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
        run = (
            await db.execute(select(MimiRun).where(MimiRun.id == run_id).with_for_update())
        ).scalar_one()
        # Every provider result, including plain text and clarification, is
        # accepted only on the generation that assembled its prompt. A newer
        # Owner turn must not receive a stale assistant answer or preview.
        expected_generation_after_accept = generation + 1
        if run.state != "running":
            return await conversation_view(db, auth, conversation_id)
        if conversation.generation != expected_generation_after_accept:
            run.state = "halted"
            run.error_code = "response_frontier_changed"
            run.completed_at = datetime.now(UTC)
            await _append_event(db, run_id, "response.frontier_changed", {})
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {"state": "halted", "error_code": run.error_code},
            )
            await db.flush()
            return await conversation_view(db, auth, conversation_id)
        if completion.kind == "text":
            assert completion.text is not None
            if provider_stream and context_envelope is None:
                await flush_stream_buffer()
            if agent_producer == "provider_text":
                await _add_assistant_message(
                    db,
                    conversation,
                    run_id,
                    dek,
                    completion.text,
                    producer_code="provider_text",
                    provider_call_id=call.id,
                )
            else:
                await _add_assistant_message(
                    db,
                    conversation,
                    run_id,
                    dek,
                    completion.text,
                    producer_code="agent_loop_stop",
                )
            if agent_result_kind == "draft" and not settings.mimi_context_v1_enabled:
                draft_id = uuid7()
                await _append_event(
                    db,
                    run_id,
                    "draft.ready",
                    {
                        "draft_id": str(draft_id),
                        "revision": 1,
                        "content_sha256": hashlib.sha256(
                            completion.text.encode("utf-8")
                        ).hexdigest(),
                        "message_sequence": conversation.next_message_sequence - 1,
                        "state": "pending",
                    },
                )
            if agent_result_kind == "blocked":
                run.state = (
                    agent_stop_code
                    if agent_stop_code in {"deadline_exceeded", "budget_exceeded"}
                    else "halted"
                )
                run.error_code = agent_stop_code or "provider_blocked"
            else:
                run.state = "completed"
            run.completed_at = datetime.now(UTC)
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {"state": run.state, "result": agent_result_kind or "text"},
            )
            await persist_finalized(
                db,
                conversation,
                run,
                dek,
                finalized_working_messages,
                agent_result_kind,
                settings,
                _append_event,
                resumed_current_message_id,
            )
            await db.flush()
            return await conversation_view(db, auth, conversation_id)
        if completion.kind == "undo":
            assert completion.undo is not None
            try:
                plan = await _prepare_chat_undo_candidate(
                    db,
                    auth,
                    conversation,
                    run,
                    dek,
                    completion.undo,
                    lifecycle,
                    pending_at_accept=observed_pending is not None,
                )
            except HTTPException as error:
                if error.status_code not in {404, 409, 410, 422}:
                    raise
                await _finish_chat_undo_rejection(db, conversation, run, dek, str(error.detail))
                return await conversation_view(db, auth, conversation_id)
            operation_args = plan.model_dump(mode="json")
        else:
            assert provider_args is not None
            operation_args = provider_args
    else:
        run.state = "running"
        call.state = "succeeded"
        awaiting_task_title = bool(
            provider_history
            and provider_history[-1].get("role") == "assistant"
            and provider_history[-1].get("content") == "Bạn muốn đặt tiêu đề Task là gì?"
        )
        local_kind, local_result = _deterministic_turn(
            payload.content,
            task_id,
            awaiting_task_title=awaiting_task_title,
        )
        if force_task_tool and local_kind != "task":
            # Explicit revisions are already bound to a pending preview. Keep
            # the old authority intact unless a complete replacement exists.
            local_kind = "text"
            local_result = "Hãy nêu tiêu đề Task mới để mình thay preview đang chờ."
        if local_kind == "text":
            assert isinstance(local_result, str)
            call.result = {
                "kind": "text",
                "result_sha256": hashlib.sha256(local_result.encode("utf-8")).hexdigest(),
            }
        else:
            assert isinstance(local_result, dict)
            operation_args = local_result
            call.result = {
                "kind": "task_preview",
                "tool": TOOL_VERSION,
                "result_sha256": _canonical_digest(operation_args),
            }
        call.usage = {"input_tokens": 0, "output_tokens": 0, "cached_tokens": 0, "cost": 0}
        run.provider_outcome = "succeeded"
        await _append_event(db, run_id, "provider.succeeded", {"attempt": 1})
        if local_kind == "text":
            assert isinstance(local_result, str)
            await _add_assistant_message(
                db,
                conversation,
                run_id,
                dek,
                local_result,
                producer_code="local_deterministic_result",
            )
            run.state = "completed"
            run.completed_at = datetime.now(UTC)
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {"state": "completed", "result": "text"},
            )
            await db.flush()
            return await conversation_view(db, auth, conversation_id)

    # Only a validated task proposal may replace pending authority. Re-query
    # after provider I/O because the conversation lock was released while the
    # external request ran.
    expected_generation_after_accept = generation + 1
    if conversation.generation != expected_generation_after_accept:
        run.state = "halted"
        run.error_code = "preview_frontier_changed"
        run.completed_at = datetime.now(UTC)
        await _append_event(db, run_id, "change_set.frontier_changed", {})
        await _append_event(
            db,
            run_id,
            "run.terminal",
            {"state": "halted", "error_code": run.error_code},
        )
        await _add_assistant_message(
            db,
            conversation,
            run_id,
            dek,
            "Conversation đã thay đổi trong lúc Mimi chuẩn bị preview; "
            "preview hiện tại được giữ nguyên.",
            producer_code="conversation_frontier_changed",
        )
        await db.flush()
        return await conversation_view(db, auth, conversation_id)

    current_pending_preview: tuple[MimiChangeSet, MimiRun] | None = None
    if observed_pending_id is not None:
        current_pending_preview = (
            await db.execute(
                select(MimiChangeSet, MimiRun)
                .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
                .where(
                    MimiRun.conversation_id == conversation.id,
                    MimiChangeSet.id == observed_pending_id,
                    MimiChangeSet.digest_sha256 == observed_pending_digest,
                    MimiChangeSet.state == "pending",
                    MimiChangeSet.expires_at > datetime.now(UTC),
                )
                .with_for_update()
            )
        ).one_or_none()
        if current_pending_preview is None:
            run.state = "halted"
            run.error_code = "preview_frontier_changed"
            run.completed_at = datetime.now(UTC)
            await _append_event(db, run_id, "change_set.frontier_changed", {})
            await _append_event(
                db,
                run_id,
                "run.terminal",
                {"state": "halted", "error_code": run.error_code},
            )
            await _add_assistant_message(
                db,
                conversation,
                run_id,
                dek,
                "Preview nền đã thay đổi; Mimi không thay thế quyết định mới hơn của bạn.",
                producer_code="preview_frontier_changed",
            )
            await db.flush()
            return await conversation_view(db, auth, conversation_id)

    if (
        current_pending_preview is not None
        and not force_task_tool
        and completion.kind != "collection"
    ):
        run.state = "halted"
        run.error_code = "pending_preview_requires_decision"
        run.completed_at = datetime.now(UTC)
        await _append_event(
            db,
            run_id,
            "run.terminal",
            {"state": "halted", "error_code": run.error_code},
        )
        await _add_assistant_message(
            db,
            conversation,
            run_id,
            dek,
            "Bạn đang có một preview chờ quyết định. Hãy xác nhận, từ chối hoặc sửa preview đó "
            "trước khi tạo preview mới.",
            producer_code="pending_preview_requires_decision",
        )
        await db.flush()
        return await conversation_view(db, auth, conversation_id)

    if current_pending_preview is not None:
        old_change_set, old_run = current_pending_preview
        old_change_set.state = "stale"
        old_run.state = "halted"
        old_run.error_code = "superseded_by_validated_preview"
        old_run.completed_at = datetime.now(UTC)
        await _append_event(
            db,
            old_run.id,
            "change_set.superseded",
            {"change_set_id": str(old_change_set.id)},
        )

    expires_at = now + timedelta(minutes=settings.mimi_preview_ttl_minutes)
    operation_tool = (
        COLLECTION_TOOL
        if operation_args.get("schema_version") == "mimi.task-collection.v1"
        else TOOL_VERSION
    )
    change_set, _ = freeze_change_set_row(
        conversation.id,
        run_id,
        dek,
        operation_tool,
        operation_args,
        expires_at,
        context_envelope.manifest.policy_id if context_envelope is not None else POLICY_VERSION,
    )
    change_set_id, digest = change_set.id, change_set.digest_sha256
    db.add(change_set)
    run.state = "waiting_confirmation"

    assistant = (
        f"Đã chuẩn bị phương án cho {len(operation_args['entries'])} Task. "
        "Chưa áp dụng; hãy kiểm tra thay đổi và xác nhận."
        if operation_tool == COLLECTION_TOOL
        else "Đã chuẩn bị bản xem trước tạo Task. Hãy kiểm tra nội dung rồi xác nhận."
    )
    undo_receipt_id = operation_args.get("undo_receipt_id")
    await add_preview_notice(
        db,
        conversation,
        run_id,
        dek,
        _UNDO_PREVIEW_NOTICE if undo_receipt_id else assistant,
        undo=bool(undo_receipt_id),
    )
    await _append_event(
        db,
        run_id,
        "change_set.ready",
        {
            "change_set_id": str(change_set_id),
            "digest": digest,
            **({"undo_receipt_id": undo_receipt_id} if undo_receipt_id else {}),
        },
    )
    await persist_finalized(
        db,
        conversation,
        run,
        dek,
        finalized_working_messages,
        agent_result_kind,
        settings,
        _append_event,
        resumed_current_message_id,
    )
    await db.flush()
    return await conversation_view(db, auth, conversation_id)


def freeze_change_set_row(conversation_id, run_id, dek, tool, args, expires_at, policy_version):
    """Seal one typed operation identically for Chat and server-bound Voice."""
    change_id, nonce = uuid7(), uuid7()
    operation = ChangeOperation(operation_id=uuid7(), tool=tool, args=args, reversible=True)
    frozen = FrozenChangeSet(
        change_set_id=change_id,
        run_id=run_id,
        operations=(operation,),
        expires_at=expires_at,
        nonce=nonce,
        digest_sha256="0" * 64,
        idempotency_key=f"preview:{change_id}",
    )
    return MimiChangeSet(
        id=change_id,
        run_id=run_id,
        state="pending",
        digest_sha256=frozen.calculated_digest(),
        nonce=nonce,
        expires_at=expires_at,
        operation_ciphertext=mimi_crypto.seal_content(
            dek,
            json.dumps(operation.model_dump(mode="json"), ensure_ascii=False),
            aad=mimi_crypto.change_set_aad(conversation_id, change_id),
        ),
        policy_version=policy_version,
    ), operation


async def confirm_change_set(
    db: AsyncSession,
    auth: AuthSession,
    change_set_id: UUID,
    payload: ConfirmationDecision,
    idempotency_key: str,
) -> dict[str, Any]:
    if not 1 <= len(idempotency_key) <= 160:
        raise HTTPException(status_code=422, detail="Idempotency-Key must be 1..160 characters")

    # Serialize the global idempotency namespace before checking either the
    # key or change-set row. Concurrent decisions on different change sets can
    # no longer escape as a database uniqueness error.
    await db.execute(
        select(func.pg_advisory_xact_lock(_transaction_lock_key("mimi-confirm", idempotency_key)))
    )

    existing_by_key = (
        await db.execute(
            select(MimiExecutionReceipt, MimiChangeSet, MimiRun, MimiConversation)
            .join(MimiChangeSet, MimiExecutionReceipt.change_set_id == MimiChangeSet.id)
            .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiExecutionReceipt.idempotency_key == idempotency_key,
                _conversation_scope(auth),
            )
        )
    ).first()
    if existing_by_key is not None:
        receipt, existing_change_set, _, _ = existing_by_key
        if (
            existing_change_set.id != change_set_id
            or receipt.digest_sha256 != payload.digest
            or existing_change_set.nonce != payload.nonce
        ):
            raise _conflict("idempotency_key_reused_with_different_digest")
        if payload.decision != "confirm":
            raise _conflict("idempotency_key_reused_with_different_decision")
        return _receipt_read(receipt)

    if (
        await db.scalar(
            select(MimiExecutionReceipt.id).where(
                MimiExecutionReceipt.idempotency_key == idempotency_key
            )
        )
    ) is not None:
        raise _conflict("idempotency_key_not_available")

    result = await db.execute(
        select(MimiChangeSet, MimiRun, MimiConversation)
        .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
        .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
        .where(
            MimiChangeSet.id == change_set_id,
            _conversation_scope(auth),
        )
        .with_for_update()
    )
    found = result.first()
    if found is None:
        raise _not_found()
    change_set, run, conversation = found

    async def invalidate_frozen_change_set(detail: str) -> None:
        change_set.state = "stale"
        run.state = "halted"
        run.error_code = detail
        run.completed_at = datetime.now(UTC)
        await _append_event(db, run.id, "change_set.invalid", {"reason": detail})
        await _append_event(
            db,
            run.id,
            "run.terminal",
            {"state": "halted", "error_code": detail},
        )
        await db.flush()
        await db.commit()
        raise _conflict(detail)

    existing_for_change_set = (
        await db.execute(
            select(MimiExecutionReceipt).where(MimiExecutionReceipt.change_set_id == change_set.id)
        )
    ).scalar_one_or_none()
    if existing_for_change_set is not None:
        raise _conflict("change_set_already_executed_with_different_idempotency_key")
    if payload.digest != change_set.digest_sha256 or payload.nonce != change_set.nonce:
        raise _conflict("change_set_binding_mismatch")
    if change_set.state == "rejected" and payload.decision == "reject":
        return {"change_set_id": change_set.id, "state": "rejected"}
    if change_set.state != "pending":
        raise _conflict(f"change_set_{change_set.state}")
    now = datetime.now(UTC)
    if change_set.expires_at <= now:
        change_set.state = "expired"
        run.state = "deadline_exceeded"
        run.completed_at = now
        await _append_event(db, run.id, "change_set.expired", {})
        await _append_event(
            db,
            run.id,
            "run.terminal",
            {"state": "deadline_exceeded", "error_code": "change_set_expired"},
        )
        await db.flush()
        # Preserve the terminal expiry even though FastAPI will unwind the
        # request with 410 and the request dependency will roll back its next
        # empty transaction.
        await db.commit()
        raise HTTPException(status_code=410, detail="change_set_expired")

    if payload.decision == "reject":
        change_set.state = "rejected"
        run.state = "cancelled"
        run.completed_at = now
        await _append_event(db, run.id, "change_set.rejected", {})
        await _append_event(
            db,
            run.id,
            "run.terminal",
            {"state": "cancelled", "result": "change_set_rejected"},
        )
        await db.flush()
        return {"change_set_id": change_set.id, "state": "rejected"}

    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    try:
        decoded_operation = ChangeOperation.model_validate(
            json.loads(
                mimi_crypto.open_content(
                    dek,
                    change_set.operation_ciphertext,
                    aad=mimi_crypto.change_set_aad(conversation.id, change_set.id),
                )
            )
        )
    except ValueError, ValidationError:
        await invalidate_frozen_change_set("change_set_ciphertext_invalid")
    before_sequence = conversation.next_message_sequence
    if decoded_operation.tool == COLLECTION_TOOL:
        if not get_settings().mimi_collection_enabled:
            raise HTTPException(409, "mimi_collection_feature_disabled")
        receipt = await _confirm_collection(
            db,
            auth,
            conversation,
            run,
            change_set,
            decoded_operation,
            idempotency_key,
            dek,
            invalidate_frozen_change_set,
        )
        if run.execution_lease.get("mode") == "voice_action":
            from app.agent.voice_v2_store import advance_voice_after_manual_confirm

            await advance_voice_after_manual_confirm(db, conversation, run, before_sequence)
        return receipt

    # A preview is bound to the versioned Task evidence the model saw. Hold
    # read locks through the domain write so a concurrent edit cannot pass the
    # check and then change the source before this confirmation commits.
    if run.source_versions:
        try:
            expected_sources = {
                UUID(key.removeprefix("task:")): value
                for key, value in run.source_versions.items()
                if isinstance(key, str) and key.startswith("task:") and isinstance(value, str)
            }
        except ValueError:
            await invalidate_frozen_change_set("change_set_source_binding_invalid")
            raise AssertionError("unreachable")
        if len(expected_sources) != len(run.source_versions):
            await invalidate_frozen_change_set("change_set_source_binding_invalid")
            raise AssertionError("unreachable")
        source_rows = (
            (
                await db.execute(
                    select(Task).where(Task.id.in_(expected_sources)).with_for_update(read=True)
                )
            )
            .scalars()
            .all()
        )
        if len(source_rows) != len(expected_sources) or any(
            row.is_private
            or row.deleted_at is not None
            or row.updated_at is None
            or row.updated_at.isoformat() != expected_sources[row.id]
            for row in source_rows
        ):
            await invalidate_frozen_change_set("change_set_source_stale")
            raise AssertionError("unreachable")

    run.state = "executing"
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    try:
        raw_operation = json.loads(
            mimi_crypto.open_content(
                dek,
                change_set.operation_ciphertext,
                aad=mimi_crypto.change_set_aad(conversation.id, change_set.id),
            )
        )
        operation = ChangeOperation.model_validate(raw_operation)
    except ValueError, json.JSONDecodeError, ValidationError:
        await invalidate_frozen_change_set("change_set_ciphertext_invalid")
        raise AssertionError("unreachable")
    if operation.tool != TOOL_VERSION:
        await invalidate_frozen_change_set("unsupported_or_stale_tool_version")
        raise AssertionError("unreachable")
    frozen = FrozenChangeSet(
        change_set_id=change_set.id,
        run_id=run.id,
        operations=(operation,),
        expires_at=change_set.expires_at,
        nonce=change_set.nonce,
        digest_sha256=change_set.digest_sha256,
        idempotency_key=f"preview:{change_set.id}",
    )
    if frozen.calculated_digest() != change_set.digest_sha256:
        await invalidate_frozen_change_set("change_set_digest_invalid")
        raise AssertionError("unreachable")
    try:
        task_payload = TaskCreate.model_validate(operation.args)
    except ValidationError:
        await invalidate_frozen_change_set("change_set_task_payload_invalid")
        raise AssertionError("unreachable")
    if task_payload.is_private:
        await invalidate_frozen_change_set("standard_change_set_cannot_create_private_task")
        raise AssertionError("unreachable")
    task = await TaskStore().create(db, auth, task_payload)
    receipt = MimiExecutionReceipt(
        id=uuid7(),
        change_set_id=change_set.id,
        operation_id=operation.operation_id,
        task_id=task.id,
        digest_sha256=change_set.digest_sha256,
        idempotency_key=idempotency_key,
        result={"schema_version": "mimi.execution-receipt.v1", "task_id": str(task.id)},
        executed_at=now,
    )
    if task.created and task_payload.id == task.id:
        from app.agent.receipt_history import capture_single_create

        recovery = await capture_single_create(db, task.id, task_payload)
        receipt.result_ciphertext = mimi_crypto.seal_content(
            dek,
            collection_json(recovery),
            aad=f"mimi-receipt:{conversation.id}:{receipt.id}:recovery",
        )
    db.add(receipt)
    await db.flush()
    db.add(
        MimiRefreshMarker(
            receipt_id=receipt.id,
            state="pending",
            reason="mimi.task.create.committed",
        )
    )
    db.add(
        AuditLog(
            trace_id=conversation.id,
            turn_id=run.id,
            action="mimi.task.create.executed",
            tool=TOOL_VERSION,
            entity_type="task",
            entity_id=task.id,
            payload={"receipt_id": str(receipt.id), "digest": change_set.digest_sha256},
        )
    )
    marker = await _add_assistant_message(
        db,
        conversation,
        run.id,
        dek,
        "Đã tạo Task theo phương án bạn xác nhận.",
        producer_code="operation_committed",
    )
    await _append_event(
        db,
        run.id,
        "change_set.executed",
        {"receipt_id": str(receipt.id), "task_id": str(task.id), "message_id": str(marker.id)},
    )
    change_set.state = "executed"
    run.state = "completed"
    run.completed_at = now
    await _append_event(
        db,
        run.id,
        "run.terminal",
        {"state": "completed", "result": "change_set_executed"},
    )
    await persist_confirmed(
        db, conversation, run, dek, receipt, operation, get_settings(), _append_event
    )
    db.info[CRON_TIMER_RELOAD_INFO_KEY] = "mimi_task_create"
    await db.flush()
    if run.execution_lease.get("mode") == "voice_action":
        from app.agent.voice_v2_store import advance_voice_after_manual_confirm

        await advance_voice_after_manual_confirm(db, conversation, run, before_sequence)
    return _receipt_read(receipt)


async def save_feedback(
    db: AsyncSession,
    auth: AuthSession,
    conversation_id: UUID,
    payload: FeedbackCreate,
) -> dict[str, Any]:
    conversation = await _conversation(db, auth, conversation_id, lock=True)
    target_query = _feedback_target_query(conversation.id, payload.target_type, payload.target_id)
    target_exists = (
        target_query is not None
        and (await db.execute(target_query.limit(1))).scalar_one_or_none() is not None
    )
    if not target_exists:
        raise _not_found()

    from app.agent.evidence import capture_feedback

    # Validate caller refs even on idempotent replay, but do not create another
    # bundle unless a new feedback client ID is inserted.
    existing = (
        await db.execute(
            select(MimiFeedback).where(
                MimiFeedback.conversation_id == conversation.id,
                MimiFeedback.client_id == payload.client_id,
            )
        )
    ).scalar_one_or_none()
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    if existing is None:
        feedback_id = uuid7()
        bundle = await capture_feedback(
            db, conversation, payload.target_type, payload.target_id, payload.evidence_bundle_ids
        )
        existing = MimiFeedback(
            id=feedback_id,
            conversation_id=conversation.id,
            client_id=payload.client_id,
            target_type=payload.target_type,
            target_id=payload.target_id,
            comment_ciphertext=mimi_crypto.seal_content(
                dek,
                payload.comment,
                aad=mimi_crypto.feedback_aad(conversation.id, feedback_id, "comment"),
            ),
            expected_ciphertext=(
                mimi_crypto.seal_content(
                    dek,
                    payload.expected,
                    aad=mimi_crypto.feedback_aad(conversation.id, feedback_id, "expected"),
                )
                if payload.expected is not None
                else None
            ),
            evidence_bundle_ids=[
                str(bundle.id),
                *[str(item) for item in payload.evidence_bundle_ids],
            ],
        )
        db.add(existing)
        await db.flush()
    else:
        existing_comment = mimi_crypto.open_content(
            dek,
            existing.comment_ciphertext,
            aad=mimi_crypto.feedback_aad(conversation.id, existing.id, "comment"),
        )
        existing_expected = (
            mimi_crypto.open_content(
                dek,
                existing.expected_ciphertext,
                aad=mimi_crypto.feedback_aad(conversation.id, existing.id, "expected"),
            )
            if existing.expected_ciphertext is not None
            else None
        )
        if (
            existing.target_type != payload.target_type
            or existing.target_id != payload.target_id
            or existing_comment != payload.comment
            or existing_expected != payload.expected
            or existing.evidence_bundle_ids[1:]
            != [str(item) for item in payload.evidence_bundle_ids]
        ):
            raise _conflict("feedback_client_id_reused_with_different_content")
    return {
        "id": existing.id,
        "client_id": existing.client_id,
        "target_type": existing.target_type,
        "target_id": existing.target_id,
        "evidence_bundle_ids": existing.evidence_bundle_ids,
        "state": existing.state,
        "unresolved": existing.unresolved,
        "created_at": existing.created_at,
    }


def _feedback_target_query(conversation_id: UUID, target_type: str, target_id: str):
    try:
        target_uuid = UUID(target_id)
    except ValueError:
        return None

    if target_type == "turn":
        target_query = select(MimiMessage.id).where(
            MimiMessage.id == target_uuid,
            MimiMessage.conversation_id == conversation_id,
            MimiMessage.role == "assistant",
        )
    elif target_type == "run":
        target_query = select(MimiRun.id).where(
            MimiRun.id == target_uuid,
            MimiRun.conversation_id == conversation_id,
        )
    elif target_type == "call":
        target_query = (
            select(MimiProviderCall.id)
            .join(MimiRun, MimiProviderCall.run_id == MimiRun.id)
            .where(
                MimiProviderCall.id == target_uuid,
                MimiRun.conversation_id == conversation_id,
            )
        )
    elif target_type == "receipt":
        target_query = (
            select(MimiExecutionReceipt.id)
            .join(MimiChangeSet, MimiExecutionReceipt.change_set_id == MimiChangeSet.id)
            .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
            .where(
                MimiExecutionReceipt.id == target_uuid,
                MimiRun.conversation_id == conversation_id,
            )
        )
    elif target_type == "operation":  # operation IDs are receipt-owned.
        target_query = (
            select(MimiExecutionReceipt.operation_id)
            .join(MimiChangeSet, MimiExecutionReceipt.change_set_id == MimiChangeSet.id)
            .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
            .where(
                MimiExecutionReceipt.operation_id == target_uuid,
                MimiRun.conversation_id == conversation_id,
            )
        )
    else:
        return None
    return target_query


async def conversation_checkpoint_view(
    db: AsyncSession, auth: AuthSession, conversation_id: UUID
) -> dict[str, Any]:
    conversation = await _conversation(db, auth, conversation_id)
    if conversation.sensitivity != "standard":
        raise HTTPException(status_code=404, detail="mimi_conversation_not_found")
    try:
        dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
        checkpoint, checkpoint_id = await _load_active_checkpoint(db, conversation, dek)
    except (ValueError, KeyError, TypeError, AttributeError, InvalidTag) as exc:
        raise _conflict("mimi_active_checkpoint_invalid") from exc
    active = await db.get(MimiEvent, checkpoint_id) if checkpoint_id else None
    visible_checkpoint = (
        {
            key: checkpoint[key]
            for key in ("summary", "summary_kind", "decisions", "unresolved", "source_refs")
        }
        if checkpoint
        else None
    )
    if visible_checkpoint is not None and "constraint_ledger" in checkpoint:
        visible_checkpoint["constraint_ledger"] = checkpoint["constraint_ledger"]
    # Hash binds the full validated snapshot; only its allowlisted view is returned.
    return {
        "conversation_id": str(conversation.id),
        "checkpoint_id": str(checkpoint_id) if checkpoint_id else None,
        "frontier": conversation.context_frontier_sequence,
        "checkpoint_sha256": _canonical_digest(checkpoint) if checkpoint else None,
        "activated_at": active.created_at.isoformat() if active else None,
        "checkpoint": visible_checkpoint,
    }


def _collection_confirmation_block_reason(conversation, run) -> str | None:
    # Shared with POST; no source CAS or domain validation is performed by GET.
    if conversation.sensitivity != "standard" or conversation.is_private:
        return "task_collection_conversation_not_standard"
    # Generation fences late model responses, not an immutable pending preview.
    # Digest/owner/pending/TTL/source CAS and lease remain authoritative at POST.
    lease = run.execution_lease
    if lease.get("revoked_at") is not None or COLLECTION_TOOL not in lease.get("capabilities", []):
        return "change_set_collection_lease_not_authorized"
    return None


def _collection_confirmation_preflight(conversation, run, change_set, now) -> dict[str, Any]:
    """Read-time eligibility only. POST remains authoritative against concurrent changes."""
    if change_set.state != "pending":
        reason = f"change_set_{change_set.state}"
    elif change_set.expires_at <= now:
        reason = "change_set_expired"
    elif not get_settings().mimi_collection_enabled:
        reason = "mimi_collection_feature_disabled"
    else:
        reason = _collection_confirmation_block_reason(conversation, run)
    return {"status": "blocked" if reason else "eligible", "reason": reason}


async def conversation_view(
    db: AsyncSession, auth: AuthSession, conversation_id: UUID
) -> dict[str, Any]:
    conversation = await _conversation(db, auth, conversation_id)
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    accounting_runs = (
        (
            await db.execute(
                select(MimiRun)
                .where(MimiRun.conversation_id == conversation.id)
                .order_by(MimiRun.generation)
            )
        )
        .scalars()
        .all()
    )
    accounting_calls = (
        (
            await db.execute(
                select(MimiProviderCall)
                .join(MimiRun, MimiProviderCall.run_id == MimiRun.id)
                .where(MimiRun.conversation_id == conversation.id)
                .order_by(MimiRun.generation, MimiProviderCall.attempt, MimiProviderCall.created_at)
            )
        )
        .scalars()
        .all()
    )
    # Scalar bindings only: timing spans all retained responses, not the public
    # message/event window. Never load message bodies for these aggregates.
    accounting_messages = (
        await db.execute(
            select(
                MimiMessage.id,
                MimiMessage.run_id,
                MimiMessage.role,
                MimiMessage.sequence,
                MimiMessage.conversation_id,
                MimiMessage.client_id,
            )
            .where(MimiMessage.conversation_id == conversation.id)
            .order_by(MimiMessage.sequence)
        )
    ).all()
    metrics = conversation_metrics(
        accounting_calls,
        accounting_runs,
        accounting_messages,
        as_of=datetime.now(UTC).isoformat(),
        scope_start=conversation.created_at.isoformat(),
        trigger_tokens=get_settings().mimi_compaction_trigger_tokens,
    )
    from app.agent.response_timing import retained_response_timings

    response_timings = await retained_response_timings(
        db, conversation, accounting_runs, accounting_messages, accounting_calls
    )
    # The historical public event window is an existing P1 contract. A separate
    # bounded receipt projection keeps recent tool details available on reload.
    activity_rows = (
        (
            await db.execute(
                select(MimiEvent)
                .join(MimiRun, MimiEvent.run_id == MimiRun.id)
                .where(
                    MimiRun.conversation_id == conversation.id, MimiEvent.kind == "tool.read_result"
                )
                .order_by(MimiRun.generation.desc(), MimiEvent.sequence.desc())
                .limit(MAX_EVENTS)
            )
        )
        .scalars()
        .all()
    )
    current_draft, _ = await _latest_draft_state(db, conversation.id)
    messages = (
        (
            await db.execute(
                select(MimiMessage)
                .where(MimiMessage.conversation_id == conversation.id)
                .order_by(MimiMessage.sequence)
                .limit(MAX_MESSAGES)
            )
        )
        .scalars()
        .all()
    )
    runs = (
        (
            await db.execute(
                select(MimiRun)
                .where(MimiRun.conversation_id == conversation.id)
                .order_by(MimiRun.generation.desc())
                .limit(MAX_MESSAGES)
            )
        )
        .scalars()
        .all()
    )
    run_ids = [run.id for run in runs]
    change_sets = []
    receipts = []
    events = []
    provider_calls = []
    if run_ids:
        provider_calls = (
            (
                await db.execute(
                    select(MimiProviderCall)
                    .where(MimiProviderCall.run_id.in_(run_ids))
                    .order_by(MimiProviderCall.created_at, MimiProviderCall.attempt)
                    .limit(MAX_MESSAGES * 8 + 1)
                )
            )
            .scalars()
            .all()
        )
        change_sets = (
            (
                await db.execute(
                    select(MimiChangeSet)
                    .where(MimiChangeSet.run_id.in_(run_ids))
                    .order_by(MimiChangeSet.created_at)
                )
            )
            .scalars()
            .all()
        )
        change_set_ids = [item.id for item in change_sets]
        if change_set_ids:
            receipts = (
                (
                    await db.execute(
                        select(MimiExecutionReceipt)
                        .where(MimiExecutionReceipt.change_set_id.in_(change_set_ids))
                        .order_by(MimiExecutionReceipt.executed_at)
                    )
                )
                .scalars()
                .all()
            )
        events = (
            (
                await db.execute(
                    select(MimiEvent)
                    .where(MimiEvent.run_id.in_(run_ids))
                    .order_by(MimiEvent.created_at, MimiEvent.sequence)
                    .limit(MAX_EVENTS)
                )
            )
            .scalars()
            .all()
        )
    feedback = (
        (
            await db.execute(
                select(MimiFeedback)
                .where(MimiFeedback.conversation_id == conversation.id)
                .order_by(MimiFeedback.created_at)
                .limit(MAX_MESSAGES)
            )
        )
        .scalars()
        .all()
    )
    from app.agent.message_provenance import read_message_provenance

    provenance = await read_message_provenance(db, conversation, messages, dek)
    from app.agent.receipt_history import message_receipts

    applied_receipts = await message_receipts(db, conversation, messages, provenance, dek)
    runs_by_id = {run.id: run for run in runs}
    preflight_at = datetime.now(UTC)

    def change_set_view(row):
        operation = json.loads(
            mimi_crypto.open_content(
                dek,
                row.operation_ciphertext,
                aad=mimi_crypto.change_set_aad(conversation.id, row.id),
            )
        )
        result = {
            "id": row.id,
            "run_id": row.run_id,
            "state": row.state,
            "digest": row.digest_sha256,
            "nonce": row.nonce,
            "expires_at": row.expires_at,
            "operation": operation,
            "policy_version": row.policy_version,
        }
        if operation.get("tool") == COLLECTION_TOOL:
            result["confirmation_preflight"] = _collection_confirmation_preflight(
                conversation, runs_by_id[row.run_id], row, preflight_at
            )
        return result

    return {
        "id": conversation.id,
        "sensitivity": conversation.sensitivity,
        "title": _open_conversation_title(conversation),
        "title_source": conversation.title_source,
        "title_locked": conversation.title_locked,
        "generation": conversation.generation,
        "metadata_version": conversation.metadata_version,
        "archived_at": conversation.archived_at,
        "updated_at": conversation.updated_at,
        "route_config": conversation.route_config or default_configuration(get_settings()),
        "route_config_version": conversation.route_config_version,
        "draft": current_draft.model_dump(mode="json") if current_draft else None,
        "messages": [
            {
                **_message_read(row, dek),
                "provenance": provenance.get(row.id),
                "applied_receipt_id": applied_receipts.get(row.id),
            }
            for row in messages
        ],
        "runs": [
            {
                "id": row.id,
                **({"mode": "voice"} if row.execution_lease.get("mode") == "voice" else {}),
                "generation": row.generation,
                "state": row.state,
                "provider_outcome": row.provider_outcome,
                "deadline": row.deadline,
                "error_code": row.error_code,
                "resumable": (
                    row.provider_outcome != "unknown"
                    and (
                        row.state in {"retryable", "deadline_exceeded"}
                        or (
                            row.state == "halted"
                            and row.error_code
                            in {
                                "owner_paused",
                                "provider_result_not_delivered_after_restart",
                                "provider_result_not_delivered_after_checkpoint_failure",
                            }
                        )
                    )
                ),
                "created_at": row.created_at,
                "completed_at": row.completed_at,
            }
            for row in reversed(runs)
        ],
        "change_sets": [change_set_view(row) for row in change_sets],
        "receipts": [_receipt_read(row) for row in receipts],
        "events": [_event_read(row, dek) for row in events],
        "tool_activities": [_event_read(row, dek) for row in reversed(activity_rows)],
        "metrics": metrics,
        "response_timings": response_timings,
        "run_observations": {
            str(run.id): {
                **run_costs([call for call in provider_calls if call.run_id == run.id]),
                "elapsed_ms": (
                    max(0, int((run.completed_at - run.created_at).total_seconds() * 1000))
                    if run.completed_at
                    else None
                ),
                "context_observations": [
                    event.payload
                    for event in events
                    if event.run_id == run.id and event.kind == "context.usage.observed"
                ],
                "checkpoint_activations": sum(
                    event.run_id == run.id and event.kind == "context.checkpoint.activated"
                    for event in events
                ),
                "error_code": run.error_code,
                **(
                    {"cost_complete": False, "receipts_truncated": True}
                    if len(provider_calls) > MAX_MESSAGES * 8
                    else {}
                ),
            }
            for run in runs
        },
        "provider_calls": [
            {
                "id": row.id,
                "run_id": row.run_id,
                "attempt": row.attempt,
                "state": row.state,
                "purpose": row.route.get("purpose", "main"),
                "context_revision": row.route.get("context_revision"),
                "context_composition": row.route.get("context_composition"),
                "dispatch_not_started": row.route.get("dispatch_not_started") is True,
                "paid_dispatch": row.route.get("paid_dispatch") is not False
                and row.route.get("dispatch_not_started") is not True,
                "response_id": (row.result or {}).get("response_id"),
                "cost_state": "reported"
                if reported_number((row.usage or {}).get("cost")) is not None
                else "unknown",
                "created_at": row.created_at,
                "requested_model": row.route.get("model"),
                "requested_effort": row.route.get("reasoning_effort"),
                "actual_model": row.route.get("actual_model"),
                "actual_provider": row.route.get("actual_provider"),
                "usage": _reported_usage(row.usage),
                "usage_provenance": {
                    "source": "openrouter_chat_usage"
                    if row.route.get("kind") == "openrouter"
                    else "local_or_unknown",
                    "precision": "reported_aggregate_native_precision_not_independently_verified",
                    "component_tokens": "unavailable",
                },
            }
            for row in provider_calls
        ],
        "feedback": [
            {
                "id": row.id,
                "client_id": row.client_id,
                "target_type": row.target_type,
                "target_id": row.target_id,
                "state": row.state,
                "unresolved": row.unresolved,
                "evidence_bundle_ids": row.evidence_bundle_ids,
                "created_at": row.created_at,
            }
            for row in feedback
        ],
    }


async def run_events_after(
    db: AsyncSession,
    auth: AuthSession,
    run_id: UUID,
    *,
    after: int = 0,
) -> dict[str, Any]:
    found = (
        await db.execute(
            select(MimiRun, MimiConversation)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiRun.id == run_id,
                _conversation_scope(auth),
            )
        )
    ).first()
    if found is None:
        raise _not_found()
    run, conversation = found
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    events = (
        (
            await db.execute(
                select(MimiEvent)
                .where(MimiEvent.run_id == run.id, MimiEvent.sequence > after)
                .order_by(MimiEvent.sequence)
                .limit(MAX_EVENTS)
            )
        )
        .scalars()
        .all()
    )
    return {
        "run_id": run.id,
        "conversation_id": conversation.id,
        "state": run.state,
        "provider_outcome": run.provider_outcome,
        "deadline": run.deadline,
        "completed_at": run.completed_at,
        "events": [_event_read(row, dek) for row in events],
    }


async def prepare_run_resume(
    db: AsyncSession,
    auth: AuthSession,
    run_id: UUID,
) -> tuple[UUID, UUID, MessageCreate]:
    """Fence one safe successor without redispatching an unknown outcome."""
    found = (
        await db.execute(
            select(MimiRun, MimiConversation)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiRun.id == run_id,
                _conversation_scope(auth),
            )
            .with_for_update()
        )
    ).first()
    if found is None:
        raise _not_found()
    run, conversation = found
    if run.execution_lease.get("mode") == "voice":
        raise _conflict("mimi_voice_has_no_text_resume")
    if run.provider_outcome == "unknown" or run.state == "outcome_unknown":
        raise _conflict("mimi_run_outcome_unknown_reconciliation_required")
    if not (
        run.state in {"retryable", "deadline_exceeded"}
        or (
            run.state == "halted"
            and run.error_code
            in {
                "owner_paused",
                "provider_result_not_delivered_after_restart",
                "provider_result_not_delivered_after_checkpoint_failure",
            }
        )
    ):
        raise _conflict(f"mimi_run_{run.state}_cannot_resume")
    if run.error_code and run.error_code.startswith("resumed_by:"):
        raise _conflict(run.error_code)

    source_message, _ = await _resume_context(db, conversation.id, run.id)
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    content = mimi_crypto.open_content(
        dek,
        source_message.content_ciphertext,
        aad=mimi_crypto.message_aad(conversation.id, source_message.sequence, source_message.role),
    )
    successor_id = uuid7()
    run.error_code = f"resumed_by:{successor_id}"
    await _append_event(
        db,
        run.id,
        "run.resume_reserved",
        {"successor_run_id": str(successor_id), "checkpoint": "provider_dispatch"},
    )
    return (
        conversation.id,
        successor_id,
        MessageCreate(
            client_id=f"resume:{run.id}:{successor_id}",
            content=content,
            expected_generation=conversation.generation,
        ),
    )


async def request_run_pause(db: AsyncSession, auth: AuthSession, run_id: UUID) -> dict[str, Any]:
    found = (
        await db.execute(
            select(MimiRun)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiRun.id == run_id,
                _conversation_scope(auth),
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if found is None:
        raise _not_found()
    if found.execution_lease.get("mode") == "voice":
        raise _conflict("mimi_voice_has_no_text_pause")
    if found.state not in {"accepted", "building", "running"}:
        raise _conflict("mimi_run_not_active_for_pause")
    if not (get_settings().mimi_context_v1_enabled and get_settings().mimi_live_provider_enabled):
        raise _conflict("mimi_pause_route_not_supported")
    found.error_code = "pause_requested"
    await _append_event(db, run_id, "run.pause_requested", {"boundary": "after_current_step"})
    return {"run_id": run_id, "state": found.state, "pause_requested": True}


def _generation_metadata_outcome(metadata: dict[str, Any]) -> str:
    """Billing metadata alone is not proof of a usable completed generation."""
    if metadata.get("cancelled") is True:
        return "failed"
    if metadata.get("cancelled") is not False:
        return "unknown"
    reason = metadata.get("finish_reason")
    if reason in ("stop", "tool_calls"):
        return "succeeded"
    if reason in ("length", "error", "content_filter"):
        return "failed"
    return "unknown"


async def reconcile_unknown_run(
    db: AsyncSession,
    auth: AuthSession,
    run_id: UUID,
) -> dict[str, Any]:
    def needs_reconciliation(candidate: MimiRun) -> bool:
        return candidate.state == "outcome_unknown" or (
            candidate.state in {"cancelled", "deadline_exceeded", "halted"}
            and candidate.provider_outcome == "unknown"
        )

    run = (
        await db.execute(
            select(MimiRun)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiRun.id == run_id,
                _conversation_scope(auth),
            )
        )
    ).scalar_one_or_none()
    if run is None:
        raise _not_found()
    if run.execution_lease.get("mode") == "voice":
        raise _conflict("mimi_voice_has_no_text_reconciliation")
    if not needs_reconciliation(run):
        raise _conflict(f"mimi_run_{run.state}_does_not_need_reconciliation")
    call = (
        await db.execute(
            select(MimiProviderCall)
            .where(MimiProviderCall.run_id == run.id)
            .order_by(MimiProviderCall.attempt.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    call_id = call.id if call is not None else None
    response_id = call.result.get("response_id") if call and call.result else None
    if not isinstance(response_id, str) or not response_id:
        raise _conflict("provider_generation_id_unavailable")
    await db.rollback()
    try:
        metadata = await openrouter_get_generation(response_id)
    except (ProviderDispatchError, RouteContractError) as error:
        raise _conflict("provider_reconciliation_unavailable") from error
    if metadata.get("id") != response_id:
        raise _conflict("provider_reconciliation_generation_mismatch")

    # Do not hold a database row lock across provider I/O. Re-lock and verify
    # that cancel/resume/reconcile did not advance the run while we waited.
    run = (
        await db.execute(select(MimiRun).where(MimiRun.id == run_id).with_for_update())
    ).scalar_one()
    if not needs_reconciliation(run):
        raise _conflict(f"mimi_run_{run.state}_changed_during_reconciliation")
    call = (
        await db.execute(
            select(MimiProviderCall).where(MimiProviderCall.id == call_id).with_for_update()
        )
    ).scalar_one()
    locked_response_id = call.result.get("response_id") if call.result else None
    if locked_response_id != response_id:
        raise _conflict("provider_generation_changed_during_reconciliation")

    safe_fields = {
        key: metadata[key]
        for key in (
            "id",
            "model",
            "provider_name",
            "created_at",
            "tokens_prompt",
            "tokens_completion",
            "native_tokens_prompt",
            "native_tokens_completion",
            "cache_discount",
            "total_cost",
            "latency",
            "generation_time",
            "finish_reason",
            "cancelled",
        )
        if key in metadata
    }
    safe_fields.update(
        {
            key: value
            for key, value in safe_generation_billing(metadata, response_id).items()
            if key != "generation_id"
        }
    )
    outcome = _generation_metadata_outcome(metadata)
    call.state = outcome
    call.result = {
        **(call.result or {}),
        "terminal": f"reconciled_generation_{outcome}",
        "generation": safe_fields,
    }
    run.provider_outcome = outcome
    run.state = "outcome_unknown" if outcome == "unknown" else "halted"
    run.error_code = (
        "provider_result_unavailable_after_reconcile"
        if outcome == "succeeded"
        else f"provider_reconciliation_{outcome}"
    )
    run.completed_at = datetime.now(UTC)
    await _append_event(
        db,
        run.id,
        "run.reconciled",
        {"provider_outcome": outcome, "result_available": False},
    )
    await db.flush()
    return {
        "run_id": run.id,
        "state": run.state,
        "provider_outcome": run.provider_outcome,
        "result_available": False,
    }


async def finish_interrupted_run(
    db: AsyncSession,
    auth: AuthSession,
    run_id: UUID,
    *,
    cancelled: bool,
) -> None:
    found = (
        await db.execute(
            select(MimiRun)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiRun.id == run_id,
                _conversation_scope(auth),
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if found is None:
        return
    run = found
    call = (
        await db.execute(
            select(MimiProviderCall)
            .where(MimiProviderCall.run_id == run.id)
            .order_by(MimiProviderCall.attempt.desc())
            .limit(1)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if run.completed_at is not None or run.state in {
        "completed",
        "waiting_confirmation",
        "cancelled",
        "halted",
        "retryable",
        "outcome_unknown",
        "deadline_exceeded",
    }:
        return

    provider_may_have_received_request = call is not None and call.state == "dispatched"
    run.completed_at = datetime.now(UTC)
    if cancelled:
        run.state = "cancelled"
        run.error_code = "owner_cancelled"
    else:
        run.state = "halted"
        run.error_code = "worker_failed"
    if call is not None and call.state == "succeeded":
        # A local materialization failure after the durable provider terminal
        # must not rewrite a known provider success into a provider failure.
        run.provider_outcome = "succeeded"
    elif call is not None and call.state in {"failed", "unknown"}:
        # A known durable outcome/result remains evidence, even when local work fails.
        run.provider_outcome = "unknown" if call.state == "unknown" else "failed"
    elif provider_may_have_received_request:
        run.provider_outcome = "unknown"
        call.state = "unknown"
        call.result = {
            "terminal": "unknown",
            "reason": run.error_code,
            "response_id": (call.result or {}).get("response_id"),
        }
    elif call is not None:
        run.provider_outcome = "failed"
        call.state = "failed"
        call.result = {"terminal": "failed", "reason": run.error_code}
    if not cancelled and run.provider_outcome == "unknown":
        # Expose the existing Reconcile state/UI, never a safe Resume/redispatch.
        run.state = "outcome_unknown"
    await _append_event(
        db,
        run.id,
        "run.cancelled" if cancelled else "run.halted",
        {"provider_outcome": run.provider_outcome},
    )
    await _append_event(
        db,
        run.id,
        "run.terminal",
        {"state": run.state, "error_code": run.error_code},
    )
    await db.flush()


async def reconcile_orphaned_mimi_runs(db: AsyncSession, *, voice_only: bool = False) -> int:
    """Classify guarded runs abandoned by a crashed process, never redispatch them.

    A live old Fly Machine holds the transaction advisory lock and is left
    untouched. Runs from before this guard protocol are also left untouched:
    they may still be active during an immediate rolling deploy.
    """

    engine = get_engine()
    if engine is None:
        return 0
    recovered = 0
    last_id: UUID | None = None
    while True:
        query = select(MimiRun.id).where(
            MimiRun.state.in_(("accepted", "running")),
            MimiRun.completed_at.is_(None),
        )
        if voice_only:
            query = query.where(MimiRun.execution_lease["mode"].astext == "voice")
        if last_id is not None:
            query = query.where(MimiRun.id > last_id)
        ids = (await db.execute(query.order_by(MimiRun.id).limit(100))).scalars().all()
        if not ids:
            break
        for candidate_id in ids:
            async with engine.connect() as guard:
                async with guard.begin():
                    acquired = (
                        await guard.execute(
                            text("SELECT pg_try_advisory_xact_lock(:key)"),
                            {"key": run_guard_key(candidate_id)},
                        )
                    ).scalar_one()
                    if not acquired:
                        continue
                    run = (
                        await db.execute(
                            select(MimiRun).where(MimiRun.id == candidate_id).with_for_update()
                        )
                    ).scalar_one_or_none()
                    if run is None or run.state not in {"accepted", "running"}:
                        continue
                    call = (
                        await db.execute(
                            select(MimiProviderCall)
                            .where(MimiProviderCall.run_id == candidate_id)
                            .order_by(MimiProviderCall.attempt.desc())
                            .limit(1)
                            .with_for_update()
                        )
                    ).scalar_one_or_none()
                    if call is None or call.route.get("run_guard_version") != 1:
                        continue
                    if run.execution_lease.get("mode") == "voice":
                        # Voice is bounded by a durable ticket/deadline rather
                        # than pinning a DB connection during external audio.
                        # A rolling restart must not relabel a live old socket.
                        if run.deadline > datetime.now(UTC) and (
                            call.state != "intent"
                            or datetime.fromisoformat(run.execution_lease["ticket_expires_at"])
                            > datetime.now(UTC)
                        ):
                            continue
                        from app.agent.voice_store import close_orphaned_voice

                        await close_orphaned_voice(db, run, call)
                        await db.commit()
                        recovered += 1
                        continue
                    if call.state == "intent":
                        call.state = "fenced"
                        run.state = "retryable"
                        run.provider_outcome = "failed"
                        run.error_code = "process_lost_before_dispatch"
                        call.result = {"terminal": "not_dispatched", "reason": run.error_code}
                    elif call.state in {"dispatched", "unknown"}:
                        response_id = (call.result or {}).get("response_id")
                        call.state = "unknown"
                        run.state = "outcome_unknown"
                        run.provider_outcome = "unknown"
                        run.error_code = "process_lost_after_dispatch"
                        call.result = {
                            "terminal": "unknown",
                            "reason": run.error_code,
                            "response_id": response_id,
                        }
                    else:
                        run.state = "halted"
                        run.provider_outcome = (
                            "succeeded" if call.state == "succeeded" else "failed"
                        )
                        # A successful provider turn is not yet an authorized
                        # preview or delivered answer. Preserve its encrypted
                        # terminal payload for diagnosis, but do not guess a
                        # missing loop continuation or replay an external call.
                        run.error_code = (
                            "provider_result_not_delivered_after_restart"
                            if call.state == "succeeded"
                            else "process_lost_after_provider_result"
                        )
                        if call.state == "succeeded":
                            conversation = (
                                await db.execute(
                                    select(MimiConversation)
                                    .where(MimiConversation.id == run.conversation_id)
                                    .with_for_update()
                                )
                            ).scalar_one()
                            if conversation.generation == run.generation + 1:
                                dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
                                await _add_assistant_message(
                                    db,
                                    conversation,
                                    run.id,
                                    dek,
                                    "Mimi đã nhận phản hồi từ model nhưng server bị ngắt trước khi "
                                    "hoàn tất câu trả lời hoặc preview. Chưa có thay đổi nào được "
                                    "ghi vào microSched. Bạn có thể gửi lại yêu cầu; Mimi sẽ "
                                    "không tự gọi model lần nữa.",
                                    producer_code="process_loss_recovery",
                                )
                    run.completed_at = datetime.now(UTC)
                    await _append_event(
                        db,
                        run.id,
                        "run.recovered_after_process_loss",
                        {"state": run.state, "provider_outcome": run.provider_outcome},
                    )
                    await _append_event(
                        db,
                        run.id,
                        "run.terminal",
                        {"state": run.state, "error_code": run.error_code},
                    )
                    await db.commit()
                    recovered += 1
        last_id = ids[-1]
    return recovered


async def reconcile_refresh_markers(db: AsyncSession) -> int:
    """Acknowledge durable pending markers after the scheduler has reloaded state."""
    table = await db.execute(text("SELECT to_regclass('microsched.mimi_refresh_marker')"))
    if table.scalar_one_or_none() is None:
        return 0
    rows = (
        (
            await db.execute(
                select(MimiRefreshMarker)
                .where(MimiRefreshMarker.state == "pending")
                .order_by(MimiRefreshMarker.created_at)
                .with_for_update(skip_locked=True)
            )
        )
        .scalars()
        .all()
    )
    now = datetime.now(UTC)
    for row in rows:
        row.state = "reconciled"
        row.attempt_count += 1
        row.reconciled_at = now
    await db.flush()
    return len(rows)


async def reconcile_refresh_markers_after_snapshot(db: AsyncSession) -> None:
    """Cron hook: ACK markers only after a successful durable-state snapshot."""
    if await reconcile_refresh_markers(db):
        await db.commit()


async def _confirm_collection(
    db, auth, conversation, run, change_set, operation, idempotency_key, dek, invalidate
):
    frozen = FrozenChangeSet(
        change_set_id=change_set.id,
        run_id=run.id,
        operations=(operation,),
        expires_at=change_set.expires_at,
        nonce=change_set.nonce,
        digest_sha256=change_set.digest_sha256,
        idempotency_key=f"preview:{change_set.id}",
    )
    if frozen.calculated_digest() != change_set.digest_sha256:
        await invalidate("change_set_digest_invalid")
    if reason := _collection_confirmation_block_reason(conversation, run):
        await invalidate(reason)
    try:
        plan = PreparedCollection.model_validate(operation.args)
    except ValueError, ValidationError:
        await invalidate("change_set_collection_invalid")
    # Validate under the same target locks before any domain mutation. Only a
    # definite stale precondition may be committed as durable invalidation.
    from app.agent.task_collection import validate_prepared

    try:
        await validate_prepared(db, plan)
    except HTTPException as error:
        if error.status_code == 409 and error.detail in {
            "task_collection_source_stale",
            "task_collection_reserved_id_exists",
            "task_reminder_preview_occurrence_expired",
        }:
            await invalidate(str(error.detail))
        raise
    # Execution errors still unwind the entire request; never commit partials.
    recovery = await execute_collection(db, auth, plan)
    # execute_collection validates every target before any mutation. An HTTP409
    # from it unwinds the request with rollback; it is never caught to commit partials.
    receipt = MimiExecutionReceipt(
        id=uuid7(),
        change_set_id=change_set.id,
        operation_id=operation.operation_id,
        task_id=plan.entries[0].id,
        digest_sha256=change_set.digest_sha256,
        idempotency_key=idempotency_key,
        result={
            "schema_version": "mimi.execution-receipt.v2",
            "task_ids": [str(e.id) for e in plan.entries],
            "count": len(plan.entries),
            "undo_available": True,
        },
        executed_at=datetime.now(UTC),
    )
    receipt.result_ciphertext = mimi_crypto.seal_content(
        dek, collection_json(recovery), aad=f"mimi-receipt:{conversation.id}:{receipt.id}:recovery"
    )
    db.add(receipt)
    await db.flush()
    db.add(
        MimiRefreshMarker(
            receipt_id=receipt.id, state="pending", reason="mimi.task.collection.committed"
        )
    )
    db.add(
        AuditLog(
            trace_id=conversation.id,
            turn_id=run.id,
            action="mimi.task.collection.executed",
            tool=COLLECTION_TOOL,
            entity_type="task",
            entity_id=plan.entries[0].id,
            payload={
                "receipt_id": str(receipt.id),
                "digest": change_set.digest_sha256,
                "count": len(plan.entries),
            },
        )
    )
    marker = await _add_assistant_message(
        db,
        conversation,
        run.id,
        dek,
        (
            f"Đã hoàn tác thay đổi cho {len(plan.entries)} Task."
            if plan.undo_receipt_id
            else f"Đã áp dụng thay đổi cho {len(plan.entries)} Task."
        )
        + " "
        "Bạn có thể xem receipt và chuẩn bị hoàn tác.",
        producer_code="collection_committed",
    )
    change_set.state = "executed"
    run.state = "completed"
    run.completed_at = datetime.now(UTC)
    await _append_event(
        db,
        run.id,
        "change_set.executed",
        {
            "receipt_id": str(receipt.id),
            "count": len(plan.entries),
            "message_id": str(marker.id),
        },
    )
    await _append_event(
        db, run.id, "run.terminal", {"state": "completed", "result": "collection_executed"}
    )
    await persist_confirmed(
        db, conversation, run, dek, receipt, operation, get_settings(), _append_event
    )
    await db.flush()
    return _receipt_read(receipt)


async def read_execution_receipt(db, auth, conversation_id, change_set_id, digest, nonce, key):
    """Bounded owner-bound recovery read, independent of truncated snapshot history.

    A missing result is not proof that a request was unsent. Never confirm,
    acquire a write lock, reconcile a provider or return another owner's key.
    """
    found = (
        await db.execute(
            select(MimiExecutionReceipt, MimiChangeSet)
            .join(MimiChangeSet, MimiExecutionReceipt.change_set_id == MimiChangeSet.id)
            .join(MimiRun, MimiChangeSet.run_id == MimiRun.id)
            .join(MimiConversation, MimiRun.conversation_id == MimiConversation.id)
            .where(
                MimiChangeSet.id == change_set_id,
                MimiConversation.id == conversation_id,
                _conversation_scope(auth),
                MimiConversation.sensitivity == "standard",
                MimiConversation.is_private.is_(False),
            )
            .limit(1)
        )
    ).first()
    if found is None:
        raise _not_found()
    receipt, change = found
    if receipt.idempotency_key != key or receipt.digest_sha256 != digest or change.nonce != nonce:
        raise _conflict("receipt_recovery_binding_mismatch")
    return _receipt_read(receipt)


async def _prepare_chat_undo_candidate(
    db, auth, conversation, run, dek, candidate, lifecycle, *, pending_at_accept
):
    """Resolve a model selector under the current Chat run and conversation lock."""
    if run.error_code == "pause_requested":
        raise _conflict("owner_paused")
    if run.deadline <= datetime.now(UTC):
        raise _conflict("deadline_exceeded")
    if not get_settings().mimi_collection_enabled:
        raise _conflict("mimi_collection_feature_disabled")
    lease = run.execution_lease
    if lease.get("revoked_at") is not None or not {UNDO_CANDIDATE_TOOL, COLLECTION_TOOL}.issubset(
        lease.get("capabilities", [])
    ):
        raise _conflict("receipt_undo_candidate_not_leased")
    if pending_at_accept:
        raise _conflict("finish_active_run_before_undo")

    from app.agent.receipt_history import bound_receipt, latest_receipt, recovery_for

    latest = candidate.target == "latest"
    if latest:
        receipt_id = await latest_receipt(db, conversation.id)
        if receipt_id is None:
            raise _conflict("receipt_undo_latest_unavailable")
    else:
        receipt_id = candidate.receipt_id
        # Only handles actually provided as verified history for this Chat turn
        # are selectable. Pending state and model/user prose prove no receipt.
        if not any(
            fact["receipt_id"] == str(receipt_id)
            for fact in (lifecycle or {}).get("historical_outcomes", [])
        ):
            raise _conflict("receipt_undo_target_not_in_context")

    receipt, change, _, receipt_conversation = await bound_receipt(db, auth, receipt_id)
    if receipt_conversation.id != conversation.id:
        raise _conflict("receipt_undo_target_not_in_context")
    recovery = recovery_for(receipt, change, conversation, dek)
    if latest and recovery["plan"].get("undo_receipt_id"):
        raise _conflict("receipt_undo_latest_is_inverse")
    return await freeze_undo(db, receipt.id, recovery)


async def _finish_chat_undo_rejection(db, conversation, run, dek, reason):
    run.state = "deadline_exceeded" if reason == "deadline_exceeded" else "halted"
    run.error_code = reason
    run.completed_at = datetime.now(UTC)
    explanation = {
        "finish_active_run_before_undo": "Hãy xử lý bản xem trước đang chờ duyệt trước.",
        "receipt_undo_latest_unavailable": "Chưa có thay đổi đã áp dụng trong hội thoại này.",
        "receipt_undo_latest_is_inverse": "Thay đổi gần nhất đã là một lần hoàn tác.",
        "receipt_undo_target_not_in_context": (
            "Không xác định được thay đổi đã áp dụng trong lượt này."
        ),
        "undo_post_version_stale": "Dữ liệu đã đổi kể từ lúc áp dụng thay đổi đó.",
        "owner_paused": "Lượt xử lý đã được dừng.",
        "deadline_exceeded": "Lượt xử lý đã hết thời gian.",
    }.get(reason, "Không thể tạo bản xem trước cho thay đổi đã chọn.")
    await _add_assistant_message(
        db,
        conversation,
        run.id,
        dek,
        "Chưa hoàn tác. " + explanation,
        producer_code="agent_loop_stop",
    )
    await _append_event(db, run.id, "run.terminal", {"state": run.state, "error_code": reason})
    await db.flush()


async def prepare_receipt_undo(db, auth, receipt_id):
    if not get_settings().mimi_collection_enabled:
        raise HTTPException(409, "mimi_collection_feature_disabled")
    from app.agent.receipt_history import bound_receipt, recovery_for

    receipt, change, _, conversation = await bound_receipt(db, auth, receipt_id, lock=True)
    if receipt.result_ciphertext is None:
        raise _conflict("receipt_has_no_durable_inverse")
    if await db.scalar(
        select(MimiRun.id)
        .where(
            MimiRun.conversation_id == conversation.id,
            MimiRun.state.in_(
                ["accepted", "building", "running", "waiting_confirmation", "executing"]
            ),
        )
        .limit(1)
    ):
        raise _conflict("finish_active_run_before_undo")
    dek = mimi_crypto.unwrap_dek(conversation.dek_wrapped)
    recovery = recovery_for(receipt, change, conversation, dek)
    plan = await freeze_undo(db, receipt.id, recovery)
    now = datetime.now(UTC)
    rid = uuid7()
    generation = conversation.generation
    lease = ExecutionLease(
        lease_id=uuid7(),
        owner_id=conversation.owner_id,
        run_id=rid,
        capabilities=(COLLECTION_TOOL,),
        issued_at=now,
        deadline=now + timedelta(minutes=15),
        max_turns=1,
        max_tool_calls=1,
        cost_cap_minor=0,
        sensitivity=Sensitivity.STANDARD,
    )
    run = MimiRun(
        id=rid,
        conversation_id=conversation.id,
        generation=generation,
        state="waiting_confirmation",
        execution_lease=lease.model_dump(mode="json"),
        deadline=lease.deadline,
        source_versions={},
    )
    db.add(run)
    conversation.generation += 1
    await db.flush()
    change, _ = freeze_change_set_row(
        conversation.id,
        rid,
        dek,
        COLLECTION_TOOL,
        plan.model_dump(mode="json"),
        lease.deadline,
        POLICY_VERSION,
    )
    db.add(change)
    await add_preview_notice(db, conversation, rid, dek, _UNDO_PREVIEW_NOTICE, undo=True)
    await _append_event(
        db,
        rid,
        "change_set.ready",
        {
            "change_set_id": str(change.id),
            "digest": change.digest_sha256,
            "undo_receipt_id": str(receipt.id),
        },
    )
    await db.flush()
    return await conversation_view(db, auth, conversation.id)
