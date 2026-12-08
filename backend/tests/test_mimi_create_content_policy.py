"""Create-content request wiring and materialization; no model compliance claim."""

import asyncio
import copy
import json
from datetime import UTC, datetime
from uuid import uuid4, uuid7

import pytest
from test_mimi_context import _context
from test_mimi_openrouter import _settings
from test_mimi_owner296 import call, payload

from app.agent.context import PreviewCandidate
from app.agent.context_builder import serialize_openrouter_messages
from app.agent.openrouter import build_request, parse_agent_completion, validate_task_candidate
from app.agent.policy import checkpoint_policy_compatible, load_standard_policy
from app.agent.task_collection import (
    COLLECTION_CANDIDATE_TOOL,
    CollectionCandidate,
    TaskCommand,
    freeze_collection,
    proposed_children,
    proposed_fields,
)
from app.agent.tools.registry import CREATE_CANDIDATE_TOOL
from app.agent.voice_v2_protocol import setup_v2


def test_task_followup_advertises_same_sortless_query_and_collection_in_chat_and_voice():
    settings = _settings(mimi_collection_enabled=True)
    chat = {
        tool["function"]["name"]: tool["function"]["parameters"]
        for tool in build_request([], settings, agent_contract=True)["tools"]
    }
    voice = {
        tool["name"]: tool["parametersJsonSchema"]
        for tool in setup_v2(datetime.now(UTC), settings)["setup"]["tools"][0][
            "functionDeclarations"
        ]
    }
    assert chat["task.query.v1"] == voice["task_query_v1"]
    assert "sort" not in chat["task.query.v1"]["properties"]
    assert "sort" not in chat["task.query.v1"]["required"]
    assert chat[COLLECTION_CANDIDATE_TOOL] == voice["task_collection_candidate_v1"]
    assert CREATE_CANDIDATE_TOOL not in chat and "task_create_candidate_v2" not in voice


def test_task_followup_create_uses_command_date_and_keeps_explicit_schedules(monkeypatch):
    async def no_existing_targets(db, ids):
        assert not ids
        return {}

    monkeypatch.setattr("app.agent.task_collection.locked_state", no_existing_targets)
    command_at = datetime(2026, 11, 26, 16, 59, tzinfo=UTC)
    after_midnight = datetime(2026, 11, 26, 17, 0, tzinfo=UTC)
    wire = {
        "entries": [
            {"action": "create", "fields": {"title": "Routine"}},
            {
                "action": "create",
                "fields": {"title": "Already recorded", "status": "completed"},
            },
            {"action": "create", "fields": {"title": "Civil", "due_on": "2026-11-28"}},
            {
                "action": "create",
                "fields": {"title": "Exact", "due_at": "2026-11-28T09:30:00+05:30"},
            },
            {
                "action": "create",
                "fields": {
                    "title": "Old wire",
                    "due_precision": "none",
                    "due_on": None,
                    "due_at": None,
                },
            },
        ]
    }
    terminal = parse_agent_completion(payload([call(COLLECTION_CANDIDATE_TOOL, wire)])).outcome
    candidate = CollectionCandidate.model_validate(terminal.arguments)
    plan = asyncio.run(
        freeze_collection(
            None, candidate, covered_versions={}, command_at=command_at, now=after_midnight
        )
    )
    fields = [entry.after["fields"] for entry in plan.entries]
    assert (fields[0]["due_precision"], fields[0]["due_on"], fields[0]["status"]) == (
        "date",
        "2026-11-26",
        "open",
    )
    assert (fields[1]["due_on"], fields[1]["status"]) == ("2026-11-26", "completed")
    assert fields[2]["due_on"] == "2026-11-28"
    assert fields[3]["due_at"] == "2026-11-28T09:30:00+05:30"
    assert fields[4]["due_precision"] == "date" and fields[4]["due_on"] == "2026-11-26"


@pytest.mark.parametrize("revision", [False, True])
def test_create_content_guidance_reaches_actual_request_without_removing_optional_fields(revision):
    settings = _settings(mimi_collection_enabled=True, mimi_revision_collection=revision)
    envelope, _ = _context(settings=settings)
    envelope = envelope.model_copy(update={"current_user_turn": "Tạo Task mẫu vào ngày mai."})
    request = build_request(
        serialize_openrouter_messages(envelope),
        settings,
        agent_contract=True,
        force_task_tool=revision,
    )
    policy = load_standard_policy(collection_enabled=True)
    assert request["messages"][0] == {"role": "system", "content": policy.text}
    assert envelope.manifest.policy_sha256 == policy.sha256
    system = request["messages"][0]["content"]
    assert "For title/date-only collection creates, omit fields.body_md and children" in system
    assert "fields.title is the only required user fact" in system
    assert "server assigns the Asia/Ho_Chi_Minh command date" in system
    assert "set fields.status=completed in that same create" in system
    assert "explicitly requested for generation" in system
    assert "copied from an eligible STANDARD source" in system
    assert "preserve existing content unless the user requests a change" in system
    assert "Keep body_md and checklist content for every Task" not in system
    tool = next(
        t["function"]
        for t in request["tools"]
        if t["function"]["name"] == COLLECTION_CANDIDATE_TOOL
    )
    assert (
        "For title/date-only collection creates omit fields.body_md and children"
        in (tool["description"])
    )
    fields = tool["parameters"]["properties"]["entries"]["items"]["properties"]["fields"]
    assert "body_md" in fields["properties"] and not fields.get("required")
    assert checkpoint_policy_compatible(
        "56ba4c60d10f95b0c3553a0cb464e907c58fbb1858f107ad647c01f355779924",
        collection_enabled=True,
    )
    assert checkpoint_policy_compatible(
        "08a0f760f5e971d1aadd74a42daa71363039a5f5bc859f816ae5b0819679dd89",
        collection_enabled=True,
    )


@pytest.mark.parametrize("rich", [False, True])
def test_legacy_single_create_revision_keeps_empty_or_requested_rich_content(rich):
    settings = _settings(mimi_collection_enabled=True, mimi_revision_collection=False)
    envelope, _ = _context(settings=settings)
    reserved = uuid7()
    envelope = envelope.model_copy(
        update={
            "authority": envelope.authority.model_copy(update={"reserved_task_id": reserved}),
            "current_user_turn": "Tạo Task mẫu với nội dung đã yêu cầu."
            if rich
            else "Tạo Task mẫu.",
        }
    )
    request = build_request(
        serialize_openrouter_messages(envelope),
        settings,
        agent_contract=True,
        force_task_tool=True,
    )
    tool = next(
        t["function"] for t in request["tools"] if t["function"]["name"] == CREATE_CANDIDATE_TOOL
    )
    body = "## Nội dung yêu cầu\nGiữ nguyên **kế hoạch**.\n" if rich else None
    items = ["Bước được yêu cầu"] if rich else []
    task = {
        "id": str(reserved),
        "title": "Synthetic single content",
        "body_md": body,
        "status": "open",
        "priority": None,
        "due_precision": "date",
        "due_on": "2030-04-01",
        "due_at": None,
        "is_private": False,
        "items": items,
    }
    schema = tool["parameters"]["properties"]["task"]
    assert set(task) == set(schema["required"])
    assert {"body_md", "items"} <= set(schema["required"])
    outcome = parse_agent_completion(payload([call(CREATE_CANDIDATE_TOOL, {"task": task})])).outcome
    assert isinstance(outcome, PreviewCandidate)
    actual = validate_task_candidate(outcome.arguments).model_dump(mode="json")
    assert actual["id"] == str(reserved) and actual["body_md"] == body and actual["items"] == items
    assert actual["due_precision"] == "date" and actual["due_on"] == "2030-04-01"
    assert actual["due_at"] is None and actual["priority"] is None and not actual["is_private"]
    assert "body_md=null and items=[]" in tool["description"]
    assert "reserved_task_id" in tool["description"]
    assert (
        "historical single-create tool to revise its old preview"
        in (request["messages"][0]["content"])
    )


@pytest.mark.parametrize("body", [{}, {"body_md": None}, {"body_md": ""}])
def test_seven_title_date_only_entries_materialize_without_optional_content(body):
    entries = [
        {
            "action": "create",
            "fields": {
                "title": f"Synthetic minimal {day}",
                "due_precision": "date",
                "due_on": f"2030-04-{day:02d}",
                "due_at": None,
                **body,
            },
        }
        for day in range(1, 8)
    ]
    terminal = parse_agent_completion(
        payload([call(COLLECTION_CANDIDATE_TOOL, {"entries": entries})])
    ).outcome
    assert isinstance(terminal, PreviewCandidate)
    candidate = CollectionCandidate.model_validate(terminal.arguments)
    assert candidate.selection_id is None and len(candidate.entries) == 7
    for day, command in enumerate(candidate.entries, 1):
        fields = proposed_fields(command, None)
        assert fields["title"] == f"Synthetic minimal {day}"
        assert fields["due_precision"] == "date" and fields["due_on"] == f"2030-04-{day:02d}"
        assert fields["due_at"] is None and fields["body_md"] == body.get("body_md")
        assert fields["priority"] is None and fields["pinned"] is False
        assert fields["status"] == "open" and command.reminder.action == "keep"
        assert proposed_children(command, None, datetime.now(UTC)) == []


def test_rich_create_and_followup_edit_preserve_requested_content_verbatim():
    body = "## Kế hoạch được yêu cầu\n\nGiữ **nội dung** và `mã`.\n"
    checklist = ["Đọc nội dung nguồn", "Thực hành theo kế hoạch"]
    supplied = {
        "action": "create",
        "fields": {"title": "Synthetic rich plan", "body_md": body, "priority": "p2"},
        "children": [{"action": "append", "fields": {"content": text}} for text in checklist],
    }
    original = json.dumps(supplied, ensure_ascii=False, sort_keys=True)
    terminal = parse_agent_completion(
        payload([call(COLLECTION_CANDIDATE_TOOL, {"entries": [supplied]})])
    ).outcome
    command = CollectionCandidate.model_validate(terminal.arguments).entries[0]
    before = {
        "fields": proposed_fields(command, None),
        "children": proposed_children(command, None, datetime.now(UTC)),
    }
    assert before["fields"]["body_md"] == body
    assert [child["content"] for child in before["children"]] == checklist
    frozen = copy.deepcopy(before)
    edit = TaskCommand(
        action="edit", id=uuid4(), expected_collection_version=1, fields={"title": "Renamed plan"}
    )
    assert proposed_fields(edit, before) == {**before["fields"], "title": "Renamed plan"}
    assert proposed_children(edit, before, datetime.now(UTC)) == before["children"]
    assert before == frozen and json.dumps(supplied, ensure_ascii=False, sort_keys=True) == original
