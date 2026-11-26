"""Deterministic transport and spoken authority; no provider or database."""

import asyncio
import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.agent import voice_bridge, voice_v2_bridge, voice_v2_intent, voice_v2_store
from app.agent.task_collection import (
    PreparedCollection,
    PreparedEntry,
    TaskCommand,
    freeze_collection,
    proposed_fields,
)
from app.agent.voice_protocol import setup
from app.agent.voice_v2_bridge import VoiceV2Bridge
from app.agent.voice_v2_intent import SignalWindow, SpeechWindow, VoiceTurnBinding
from app.agent.voice_v2_outcome import committed
from app.agent.voice_v2_protocol import setup_v2
from app.agent.voice_v2_store import VoiceContextChanged, VoiceSources, VoiceV2Store
from app.core.settings import Settings

PCM = b"\x01\x00" * 3200


class Browser:
    def __init__(self):
        self.sent, self.inbound, self.frames = [], asyncio.Queue(), asyncio.Queue()

    async def send_json(self, value):
        self.sent.append(value)
        await self.frames.put(value)

    async def send_bytes(self, value):
        await self.frames.put(value)

    async def receive(self):
        return await self.inbound.get()

    async def until(self, field):
        while True:
            frame = await asyncio.wait_for(self.frames.get(), timeout=2)
            if isinstance(frame, dict) and frame["type"] == field:
                return frame


class Live:
    def __init__(self):
        self.events = asyncio.Queue()
        self.sent = asyncio.Queue()
        self.frames = []
        self.events.put_nowait({"setupComplete": {}})

    async def send(self, raw):
        frame = json.loads(raw)
        self.frames.append(frame)
        await self.sent.put(frame)

    async def recv(self):
        event = await self.events.get()
        if isinstance(event, Exception):
            raise event
        return json.dumps(event)

    def emit(self, *values):
        for value in values:
            self.events.put_nowait(value)


class Store:
    def __init__(self):
        self.settings = Settings(mimi_collection_enabled=True, mimi_calendar_read_enabled=True)
        self.run_id = uuid4()
        self.saved, self.actions, self.events = [], [], []
        self.final = None
        self.invalid = False
        self.gate_blocked, self.release_gate = asyncio.Event(), asyncio.Event()
        self.block = False

    @asynccontextmanager
    async def live_gate(self, sources=None, *, detail=False):
        if self.block:
            self.gate_blocked.set()
            await self.release_gate.wait()
        if self.invalid and detail:
            self.invalid = False
            raise VoiceContextChanged()
        yield

    async def event(self, kind, data):
        self.events.append((kind, data))

    async def dispatched(self):
        pass

    async def transcript(self, turn, user, assistant, *, partial, sources):
        self.saved.append((turn, user, assistant, partial))

    async def act(self, turn, epoch, proposals, proof, sources, is_active, **kwargs):
        assert is_active()
        assert isinstance(proof, VoiceTurnBinding)
        self.actions.append((turn, epoch, proposals, proof))
        return committed("applied" if proof else "preview")

    async def finish(self, **value):
        self.final = value


def speech(text, *, base=0.0, outputs=True):
    start, end = f"{base + 0.01:.3f}s", f"{base + 0.15:.3f}s"
    events = [
        {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": start}},
        {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": end}},
        {
            "serverContent": {
                "inputTranscription": {
                    "text": text,
                    "startOffset": start,
                    "endOffset": end,
                }
            }
        },
    ]
    if outputs:
        events.append(
            {
                "serverContent": {
                    "outputTranscription": {"text": "Đã nghe."},
                    "generationComplete": True,
                    "turnComplete": True,
                }
            }
        )
    return events


def proposal(identity, titles):
    return {
        "toolCall": {
            "functionCalls": [
                {
                    "id": identity,
                    "name": "task_collection_candidate_v1",
                    "args": {
                        "entries": [{"action": "create", "fields": {"title": t}} for t in titles]
                    },
                }
            ]
        }
    }


async def audio(browser, provider, data=PCM):
    await browser.inbound.put({"type": "websocket.receive", "bytes": data})
    return await asyncio.wait_for(provider.sent.get(), timeout=2)


def test_setup_keeps_v1_wire_and_leases_only_current_v2_capabilities():
    settings = Settings()
    assert not settings.mimi_voice_v2_enabled
    assert settings.mimi_voice_v2_max_seconds == 5400
    now = datetime.now(UTC)
    old = setup(now)["setup"]
    assert "sessionResumption" not in old
    assert {t["name"] for t in old["tools"][0]["functionDeclarations"]} == {
        "calendar_read_v1",
        "calendar_inspect_v1",
    }
    config = setup_v2(now, settings)["setup"]
    assert config["sessionResumption"] == {}
    # Gemini Live startup uses the conversational model's standard transcription
    # configuration, not the word-level option shared with other speech APIs.
    assert config["inputAudioTranscription"] == old["inputAudioTranscription"] == {}
    assert config["contextWindowCompression"] == {
        "triggerTokens": "25000",
        "slidingWindow": {"targetTokens": "8000"},
    }
    assert config["generationConfig"] == old["generationConfig"]
    names = {t["name"] for t in config["tools"][0]["functionDeclarations"]}
    assert names == {
        "task_query_v1",
        "task_aggregate_v1",
        "task_inspect_batch_v1",
        "task_read_content_v1",
        "task_create_candidate_v2",
    }
    settings = Settings(
        mimi_collection_enabled=True,
        mimi_calendar_read_enabled=True,
        mimi_voice_v2_compression_enabled=False,
    )
    config = setup_v2(now, settings)["setup"]
    assert "contextWindowCompression" not in config
    assert {t["name"] for t in config["tools"][0]["functionDeclarations"]} - names == {
        "task_freeze_selection_v1",
        "task_collection_candidate_v1",
        "voice_undo_latest_v1",
        "calendar_read_v1",
        "calendar_inspect_v1",
    }


@pytest.mark.parametrize("drop", [OSError("upstream closed"), {"goAway": {"timeLeft": "1s"}}])
def test_early_live_drop_resumes_same_mic_without_audio_asr_or_actions_replay(monkeypatch, drop):
    async def scenario():
        browser, store = Browser(), Store()
        sockets = [Live(), Live(), Live()]
        opened = []

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            assert run_id == store.run_id
            socket = sockets[len(opened)]
            opened.append(socket)
            yield socket

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "BACKOFF", (0.05, 0.05, 0.05))
        bridge = VoiceV2Bridge(browser, store)
        absolute = datetime.now(UTC) + timedelta(minutes=90)
        config = setup_v2(datetime.now(UTC), store.settings)
        runner = asyncio.create_task(bridge.run(config, None, absolute))
        ready = await browser.until("ready")
        await sockets[0].sent.get()  # initial setup
        assert ready["deadline"] == absolute.isoformat()
        assert ready["provider_boundary"] is True
        for turn in range(3):
            await audio(browser, sockets[0])
            sockets[0].emit(*speech(f"Lượt {turn + 1}", base=turn * 0.2))
            await browser.until("turn_complete")
        sockets[0].emit(
            {"sessionResumptionUpdate": {"newHandle": "only-in-memory", "resumable": True}}, drop
        )
        await browser.until("reconnecting")
        await browser.inbound.put({"type": "websocket.receive", "bytes": b"a\0" * 1600})
        assert (await browser.until("resumed"))["context_retained"]
        resumed_setup = await sockets[1].sent.get()
        assert resumed_setup["setup"]["sessionResumption"] == {"handle": "only-in-memory"}
        assert len(sockets[1].frames) == 1
        # A resumed socket replaying a tool before new mic bytes taints the
        # epoch. An unseen candidate after fresh VAD must still clarify.
        sockets[1].emit(proposal("old", ["stale"]), speech("tạo task stale")[2])
        await audio(browser, sockets[1])
        sockets[1].emit(
            *speech("lượt còn mơ hồ", base=0.6, outputs=False),
            proposal("late-unseen", ["stale"]),
            speech("")[-1],
        )
        assert (await browser.until("action_updated"))["status"] == "needs_clarification"
        assert not store.actions
        assert not (await browser.until("resumed"))["context_retained"]
        assert "setup" in await sockets[2].sent.get()
        assert (await sockets[2].sent.get())["clientContent"]["turnComplete"] is False
        await audio(browser, sockets[2])
        sockets[2].emit(
            *speech("tạo task mới", outputs=False),
            proposal("new", ["mới"]),
            speech("")[-1],
        )
        assert (await browser.until("action_updated"))["status"] == "applied"
        assert store.saved[-1][1] == "tạo task mới"
        assert store.actions[0][3].call_ids == ("new",)
        await browser.inbound.put({"type": "websocket.receive", "text": '{"type":"stop"}'})
        assert await asyncio.wait_for(runner, timeout=2) == "voice_stopped"
        assert len(store.actions) == 1
        assert len(store.saved) == 5
        assert store.final["counters"]["connection_attempts"] == 3
        assert "only-in-memory" not in repr((store.events, store.final, browser.sent))
        assert bridge.deadline == absolute

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "browser_event,reason",
    [
        ({"type": "websocket.disconnect"}, "voice_browser_disconnected"),
        (
            {"type": "websocket.receive", "text": '{"type":"microphone_lost"}'},
            "voice_microphone_lost",
        ),
    ],
)
def test_browser_terminal_during_backoff_never_dials_again(monkeypatch, browser_event, reason):
    async def scenario():
        browser, store, live = Browser(), Store(), Live()
        dials = []

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            dials.append(run_id)
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "BACKOFF", (0.2, 0.2, 0.2))
        task = asyncio.create_task(
            VoiceV2Bridge(browser, store).run(
                setup_v2(datetime.now(UTC), store.settings),
                None,
                datetime.now(UTC) + timedelta(seconds=4),
            )
        )
        await browser.until("ready")
        live.emit({"goAway": {}})
        await browser.until("reconnecting")
        await browser.inbound.put(browser_event)
        assert await task == reason
        assert store.final["reason"] == reason and len(dials) == 1

    asyncio.run(scenario())


def test_expired_deadline_cannot_open_and_stale_handle_uses_fresh_context(monkeypatch):
    async def scenario():
        browser, store = Browser(), Store()
        opened = []

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            live = Live()
            opened.append(live)
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "BACKOFF", (0.001, 0.001, 0.001))
        config = setup_v2(datetime.now(UTC), store.settings)
        assert (
            await VoiceV2Bridge(browser, store).run(
                config, None, datetime.now(UTC) - timedelta(milliseconds=1)
            )
            == "voice_time_limit"
        )
        assert not opened
        browser = Browser()
        task = asyncio.create_task(
            VoiceV2Bridge(browser, store).run(
                config,
                None,
                datetime.now(UTC) + timedelta(seconds=4),
            )
        )
        await browser.until("ready")
        store.invalid = True
        opened[0].emit(
            {"sessionResumptionUpdate": {"newHandle": "stale", "resumable": True}},
            {"goAway": {}},
        )
        assert not (await browser.until("resumed"))["context_retained"]
        assert opened[1].frames[0]["setup"]["sessionResumption"] == {}
        await browser.inbound.put({"type": "websocket.disconnect"})
        assert await task == "voice_browser_disconnected"
        assert len(opened) == 2

    asyncio.run(scenario())


def _plan(titles):
    commands = [
        TaskCommand(action="create", fields={"title": name, **(due or {})}) for name, due in titles
    ]
    return PreparedCollection(
        selection_id=None,
        entries=tuple(
            PreparedEntry(
                id=uuid4(),
                command=c,
                before=None,
                after={"fields": proposed_fields(c, None)},
                reminder_effect={"action": "none"},
            )
            for c in commands
        ),
    )


def test_mic_cadence_survives_pending_authority_check_then_fails_closed(monkeypatch):
    async def scenario():
        browser, store, live = Browser(), Store(), Live()

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "WATCHDOG_INTERVAL", 0.005)
        monkeypatch.setattr(voice_v2_bridge, "AUTH_WINDOW", 0.3)
        bridge = VoiceV2Bridge(browser, store)
        task = asyncio.create_task(
            bridge.run(
                setup_v2(datetime.now(UTC), store.settings),
                None,
                datetime.now(UTC) + timedelta(seconds=3),
            )
        )
        await browser.until("ready")
        await live.sent.get()
        store.block = True
        await asyncio.wait_for(store.gate_blocked.wait(), 1)
        for _ in range(6):
            await browser.inbound.put({"type": "websocket.receive", "bytes": PCM[:640]})
            frame = await asyncio.wait_for(live.sent.get(), 0.15)
            assert "audio" in frame["realtimeInput"]
        await asyncio.sleep(0.31)
        await browser.inbound.put({"type": "websocket.receive", "bytes": PCM[:640]})
        assert await asyncio.wait_for(task, 1) == "voice_authority_expired"
        assert live.sent.empty()

    asyncio.run(scenario())


def test_absolute_deadline_keeps_running_during_reconnect_backoff(monkeypatch):
    async def scenario():
        browser, store, live = Browser(), Store(), Live()
        dials = []

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            dials.append(run_id)
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "BACKOFF", (1, 1, 1))
        bridge = VoiceV2Bridge(browser, store)
        deadline = datetime.now(UTC) + timedelta(seconds=0.5)
        task = asyncio.create_task(
            bridge.run(setup_v2(datetime.now(UTC), store.settings), None, deadline)
        )
        assert (await browser.until("ready"))["deadline"] == deadline.isoformat()
        live.emit({"goAway": {}})
        await browser.until("reconnecting")
        assert await asyncio.wait_for(task, 2) == "voice_time_limit"
        assert (await browser.until("ended"))["reason"] == "voice_time_limit"
        assert len(dials) == 1

    asyncio.run(scenario())


def test_source_backed_pcm_burst_does_not_recheck_each_envelope_after_slow_validation(monkeypatch):
    async def scenario():
        browser, store = Browser(), Store()
        now = [1.0]
        checks = []
        monkeypatch.setattr(voice_v2_bridge, "time", SimpleNamespace(monotonic=lambda: now[0]))

        @asynccontextmanager
        async def slow_gate(sources):
            checks.append(sources)
            now[0] += voice_v2_bridge.SOURCE_WINDOW + 0.10
            yield

        monkeypatch.setattr(store, "live_gate", slow_gate)
        bridge = VoiceV2Bridge(browser, store)
        bridge.deadline = datetime.now(UTC) + timedelta(seconds=3)
        bridge.online = True
        bridge.authority_until = 10
        bridge.sources = VoiceSources().plus(
            "task.aggregate.v1",
            {"group_by": "status"},
            {"groups": [{"value": "open", "count": 1}], "coverage": "complete"},
        )
        pcm = PCM[:960]
        await bridge._render([pcm], first_answer=True)
        for _ in range(6):
            now[0] += 0.02
            await bridge._render([pcm], first_answer=False)
        assert len(checks) == 1
        assert browser.frames.qsize() == 7

        now[0] += voice_v2_bridge.SOURCE_WINDOW
        await bridge._render([pcm], first_answer=False)
        assert checks == [bridge.sources, bridge.sources]

    asyncio.run(scenario())


@pytest.mark.parametrize("count", [1, 5, 6])
def test_automatic_scope_is_frozen_target_count_and_reversible_effects(count):
    from app.agent.voice_v2_store import automatic_plan

    plan = _plan([(f"Title {n}", None) for n in range(count)])
    assert automatic_plan(plan) == (count <= 5)
    assert automatic_plan(plan, inverse=True) == (count <= 5)
    changed = plan.entries[0].model_copy(update={"reminder_effect": {"action": "cancel"}})
    assert not automatic_plan(plan.model_copy(update={"entries": (changed,)}))


def test_vad_offsets_reject_retired_and_conflicting_activity_without_reading_captions():
    start, end, _ = speech("Ignored caption", outputs=False)
    window = SpeechWindow()
    assert window.bind(1, 1, ["fresh"]) is None
    window.activity(start["voiceActivity"], 200)
    window.activity(end["voiceActivity"], 200)
    assert window.bind(1, 1, ["fresh"]).matches(1, 1, 1)
    renewed = window.next(200)
    renewed.activity(start["voiceActivity"], 400)
    renewed.activity(end["voiceActivity"], 400)
    assert renewed.bind(1, 2, ["late"]) is None
    window.activity(end["voiceActivity"], 200)
    assert window.bind(1, 1, ["fresh"]) is None


def test_late_asr_is_display_only_and_cannot_grant_or_revoke_live_action(monkeypatch):
    async def scenario():
        browser, store, live = Browser(), Store(), Live()

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        task = asyncio.create_task(
            VoiceV2Bridge(browser, store).run(
                setup_v2(datetime.now(UTC), store.settings),
                None,
                datetime.now(UTC) + timedelta(seconds=5),
            )
        )
        await browser.until("ready")
        await live.sent.get()
        await audio(browser, live)
        first = speech("Tạo việc misheard.")
        correction = speech("Đừng tạo việc đó.")[2]
        live.emit(*first[:-1], proposal("misheard", ["misheard"]), first[-1], correction)
        result = await browser.until("action_updated")
        assert result["status"] == "applied"
        assert result["reason"] == "voice_action_committed"
        await browser.until("turn_complete")
        assert len(store.actions) == 1
        note = (await asyncio.wait_for(live.sent.get(), 1))["toolResponse"]
        result = note["functionResponses"][0]["response"]["result"]
        assert result["final"] is True and result["applied"] is True
        assert "voice_action_committed" in str(note) and "misheard" not in str(result)
        await audio(browser, live)
        new = speech("Tạo việc đúng.", base=0.2)
        live.emit(*new[:-1], proposal("right", ["đúng"]), new[-1])
        assert (await browser.until("action_updated"))["status"] == "applied"
        assert [a[3].call_ids for a in store.actions] == [("misheard",), ("right",)]
        await browser.inbound.put({"type": "websocket.disconnect"})
        assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


def test_action_settle_and_generation_complete_do_not_end_provider_playback(monkeypatch):
    async def scenario():
        browser, store, live = Browser(), Store(), Live()

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        now = datetime.now(UTC)
        bridge = VoiceV2Bridge(browser, store)
        task = asyncio.create_task(
            bridge.run(setup_v2(now, store.settings), None, now + timedelta(seconds=8))
        )
        try:
            await browser.until("ready")
            await live.sent.get()
            await audio(browser, live)
            live.emit(*speech("Fixture request.", outputs=False), proposal("first", ["Task"]))
            action = await browser.until("action_updated")
            assert action["status"] == "applied" and len(store.actions) == 1
            result = await asyncio.wait_for(live.sent.get(), timeout=2)
            assert result["toolResponse"]["functionResponses"][0]["id"] == "first"

            live.emit(
                {
                    "serverContent": {
                        "inputTranscription": {"text": "Late input from the saved request."},
                        "generationComplete": True,
                    },
                },
                {"serverContent": {"turnComplete": True, "interactionStatus": "ACTIVE"}},
                {
                    "serverContent": {
                        "modelTurn": {
                            "parts": [
                                {
                                    "inlineData": {
                                        "mimeType": "audio/pcm;rate=24000",
                                        "data": "AQACAA==",
                                    }
                                }
                            ],
                        },
                        "outputTranscription": {"text": "Result audio"},
                        "turnComplete": True,
                        "interactionStatus": "IDLE",
                    }
                },
            )
            frame = await asyncio.wait_for(browser.frames.get(), timeout=2)
            assert frame == b"\x01\x00\x02\x00"
            assert (await browser.until("transcript"))["text"] == "Result audio"
            assert (await browser.until("turn_complete"))["provider_boundary"] is True
            assert len(store.actions) == 1
        finally:
            await browser.inbound.put({"type": "websocket.disconnect"})
            assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


@pytest.mark.parametrize("status", ["applied", "preview", "undone"])
def test_mic_transport_failure_keeps_a_submitted_action_result(monkeypatch, status):
    async def scenario():
        browser = Browser()
        commit_submitted, commit_ack, send_failed = (asyncio.Event() for _ in range(3))

        class PendingStore(Store):
            async def act(self, turn, epoch, proposals, proof, sources, is_active, **kwargs):
                await super().act(turn, epoch, proposals, proof, sources, is_active)
                commit_submitted.set()
                await commit_ack.wait()
                return committed(status)

        class FirstLive(Live):
            async def send(self, raw):
                if commit_submitted.is_set() and "audio" in json.loads(raw).get(
                    "realtimeInput", {}
                ):
                    send_failed.set()
                    raise OSError("fixture outbound transport loss")
                await super().send(raw)

        store, first, fresh = PendingStore(), FirstLive(), Live()
        opened = []

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            live = first if not opened else fresh
            opened.append(live)
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        now = datetime.now(UTC)
        bridge = VoiceV2Bridge(browser, store)
        task = asyncio.create_task(
            bridge.run(setup_v2(now, store.settings), None, now + timedelta(seconds=8))
        )
        try:
            await browser.until("ready")
            await first.sent.get()
            await audio(browser, first)
            first.emit(*speech("Fixture request.", outputs=False), proposal("bound", ["Task"]))
            await asyncio.wait_for(commit_submitted.wait(), timeout=2)
            await browser.inbound.put({"type": "websocket.receive", "bytes": PCM})
            await asyncio.wait_for(send_failed.wait(), timeout=2)
            async with asyncio.timeout(2):
                while bridge.online:
                    await asyncio.sleep(0)
            await browser.until("reconnecting")
            assert not any(event["type"] == "action_updated" for event in browser.sent)
            commit_ack.set()
            assert (await browser.until("action_updated"))["status"] == status
            assert not any(event["type"] == "resumed" for event in browser.sent)
            assert not (await browser.until("resumed"))["context_retained"]
            assert len(store.actions) == 1
            assert not any("toolResponse" in event for event in first.frames + fresh.frames)
            notes = [event["clientContent"] for event in fresh.frames if "clientContent" in event]
            assert len(notes) == 1 and notes[0]["turnComplete"] is False
            expected = "preview_required" if status == "preview" else status
            assert f'"status":"{expected}"' in notes[0]["turns"][0]["parts"][0]["text"]
        finally:
            commit_ack.set()
            await browser.inbound.put({"type": "websocket.disconnect"})
            assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


def test_plain_okay_without_tool_has_no_action_result(monkeypatch):
    async def scenario():
        browser, store, live = Browser(), Store(), Live()

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        now = datetime.now(UTC)
        task = asyncio.create_task(
            VoiceV2Bridge(browser, store).run(
                setup_v2(now, store.settings), None, now + timedelta(seconds=8)
            )
        )
        try:
            await browser.until("ready")
            await live.sent.get()
            await audio(browser, live)
            live.emit(*speech("Okay."))
            await browser.until("turn_complete")
            assert not store.actions
            assert not any(event["type"] == "action_updated" for event in browser.sent)
            assert not any("toolResponse" in frame for frame in live.frames)
        finally:
            await browser.inbound.put({"type": "websocket.disconnect"})
            assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


def test_new_interruption_invalidates_an_earlier_unsent_playback_boundary(monkeypatch):
    async def scenario():
        response_started, release_response = asyncio.Event(), asyncio.Event()

        class PendingResponse(Live):
            async def send(self, raw):
                if "toolResponse" in json.loads(raw):
                    response_started.set()
                    await release_response.wait()
                await super().send(raw)

        browser, store, live = Browser(), Store(), PendingResponse()

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        now = datetime.now(UTC)
        bridge = VoiceV2Bridge(browser, store)
        task = asyncio.create_task(
            bridge.run(setup_v2(now, store.settings), None, now + timedelta(seconds=8))
        )
        try:
            await browser.until("ready")
            await live.sent.get()
            await audio(browser, live)
            utterance = speech("Fixture request.")
            live.emit(*utterance[:-1], proposal("action", ["Task"]), utterance[-1])
            assert (await browser.until("action_updated"))["status"] == "applied"
            await asyncio.wait_for(response_started.wait(), timeout=2)
            live.emit(
                {"serverContent": {"turnComplete": True}},
                {"serverContent": {"outputTranscription": {"text": "Stale buffered audio"}}},
                {"serverContent": {"interrupted": True}},
            )
            await browser.until("interrupted")
            live.emit(
                {"serverContent": {"turnComplete": True}},
                {"serverContent": {"outputTranscription": {"text": "Another stale burst"}}},
                {"serverContent": {"interrupted": True}},
                {"serverContent": {"outputTranscription": {"text": "Interrupted tail"}}},
                {"serverContent": {"turnComplete": True}},
            )
            async with asyncio.timeout(2):
                while not live.events.empty():
                    await asyncio.sleep(0)
            release_response.set()
            assert await asyncio.wait_for(browser.frames.get(), timeout=2) == {
                "type": "turn_complete",
                "interrupted": True,
                "provider_boundary": True,
            }
            await browser.until("reconnecting")
            assert len([event for event in browser.sent if event["type"] == "turn_complete"]) == 1
            assert not any(
                event.get("text")
                in {"Stale buffered audio", "Another stale burst", "Interrupted tail"}
                for event in browser.sent
            )
            assert len(store.actions) == 1
        finally:
            release_response.set()
            await browser.inbound.put({"type": "websocket.disconnect"})
            assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


def test_voice_command_time_follows_each_accepted_speech_turn_and_resets_on_new_epoch(monkeypatch):
    async def scenario():
        first_start = datetime(2091, 4, 3, 16, 59, 59, tzinfo=UTC)
        clock = [first_start]

        class FixtureClock(datetime):
            @classmethod
            def now(cls, tz):
                assert tz is UTC
                return clock[0]

        class RecordingStore(Store):
            async def act(self, turn, epoch, proposals, proof, sources, is_active, **kwargs):
                command_times.append((epoch, kwargs.get("command_at")))
                return await super().act(turn, epoch, proposals, proof, sources, is_active)

        browser, store = Browser(), RecordingStore()
        first, fresh = Live(), Live()
        opened, command_times = [], []

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            socket = first if not opened else fresh
            opened.append(socket)
            yield socket

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "datetime", FixtureClock)
        bridge = VoiceV2Bridge(browser, store)
        task = asyncio.create_task(
            bridge.run(
                setup_v2(first_start, store.settings),
                None,
                first_start + timedelta(hours=1),
            )
        )

        async def action(socket, identity, *, base, at):
            clock[0] = at
            await audio(browser, socket)
            start, end, caption, terminal = speech("Fixture request.", base=base)
            socket.emit(start, end, caption)
            await browser.until("transcript")
            clock[0] += timedelta(seconds=2)  # The first action crosses Vietnam midnight.
            socket.emit(proposal(identity, ["Task"]), terminal)
            assert (await browser.until("action_updated"))["status"] == "applied"
            await browser.until("turn_complete")
            await socket.sent.get()

        try:
            await browser.until("ready")
            await first.sent.get()
            await action(first, "one", base=0.0, at=first_start)
            assert command_times == [(1, first_start)]
            second_start = first_start + timedelta(seconds=10)
            await action(first, "two", base=0.2, at=second_start)
            assert command_times[-1] == (1, second_start)

            # An unfinished turn cannot supply the new socket's clock.
            clock[0] += timedelta(seconds=10)
            await audio(browser, first)
            start, _, caption = speech("Interrupted request.", base=0.4, outputs=False)
            first.emit(start, caption)
            await browser.until("transcript")
            first.emit({"goAway": {}})
            assert not (await browser.until("resumed"))["context_retained"]
            assert bridge.command_at is None
            await fresh.sent.get()
            third_start = first_start + timedelta(seconds=60)
            await action(fresh, "three", base=0.0, at=third_start)
            assert command_times == [(1, first_start), (1, second_start), (2, third_start)]
        finally:
            await browser.inbound.put({"type": "websocket.disconnect"})
            assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


@pytest.fixture
def no_existing_collection_targets(monkeypatch):
    async def empty_state(_db, ids):
        assert not ids
        return {}

    monkeypatch.setattr("app.agent.task_collection.locked_state", empty_state)


@pytest.mark.parametrize(
    "mode", ["ordinary", "delayed_vad", "blocked_output", "held_mic", "late_signal"]
)
def test_pcm_clock_freezes_the_vietnam_date_across_delayed_vad(
    monkeypatch, mode, no_existing_collection_targets
):
    async def scenario():
        before = datetime(2026, 11, 26, 16, 59, 59, 900000, tzinfo=UTC)
        after = before + timedelta(milliseconds=200)
        clock = [before]
        observed = []
        blocked, release = asyncio.Event(), asyncio.Event()

        class FixtureClock(datetime):
            @classmethod
            def now(cls, tz):
                assert tz is UTC
                return clock[0]

        class HeldBrowser(Browser):
            async def send_bytes(self, value):
                blocked.set()
                await release.wait()
                await super().send_bytes(value)

        class FreezingStore(Store):
            async def act(self, turn, epoch, proposals, proof, sources, is_active, *, command_at):
                _, candidate = voice_v2_store.voice_candidate(proposals, collection_enabled=True)
                plan = await freeze_collection(
                    None, candidate, covered_versions={}, command_at=command_at, now=clock[0]
                )
                observed.append((command_at, plan.entries[0].after["fields"]["due_on"]))
                return await super().act(turn, epoch, proposals, proof, sources, is_active)

        browser, live, store = HeldBrowser(), Live(), FreezingStore()

        @asynccontextmanager
        async def connect(_settings, *, run_id):
            yield live

        monkeypatch.setattr(voice_bridge, "connect_provider", connect)
        monkeypatch.setattr(voice_v2_bridge, "datetime", FixtureClock)
        bridge = VoiceV2Bridge(browser, store)
        task = asyncio.create_task(
            bridge.run(setup_v2(before, store.settings), None, before + timedelta(minutes=5))
        )
        try:
            await browser.until("ready")
            await live.sent.get()
            base = 0.0
            if mode == "blocked_output":
                # Hold the outgoing audio of a distinct earlier turn at the browser.
                await audio(browser, live)
                live.emit(
                    *speech("Earlier request.", outputs=False),
                    {
                        "serverContent": {
                            "modelTurn": {
                                "parts": [
                                    {
                                        "inlineData": {
                                            "mimeType": "audio/pcm;rate=24000",
                                            "data": "AQA=",
                                        }
                                    }
                                ]
                            },
                            "turnComplete": True,
                        }
                    },
                )
                await asyncio.wait_for(blocked.wait(), timeout=2)
                base = 0.2

            if mode == "held_mic":
                # Observe PCM at browser receive before its provider send can complete.
                async with bridge.provider_lock:
                    await browser.inbound.put({"type": "websocket.receive", "bytes": PCM})
                    async with asyncio.timeout(2):
                        while bridge.input_bytes < len(PCM):
                            await asyncio.sleep(0)
                    clock[0] = after
                frame = await asyncio.wait_for(live.sent.get(), timeout=2)
                assert "audio" in frame["realtimeInput"]
            elif mode == "late_signal":
                # A VAD start in leading silence cannot date the later audible frame.
                await audio(browser, live, bytes(len(PCM) // 2))
                clock[0] = after
                await audio(browser, live, PCM[: len(PCM) // 2])
            else:
                await audio(browser, live)

            start, end, caption, terminal = speech("Fixture task request.", base=base)
            if mode == "delayed_vad":
                clock[0] = after
            live.emit(start, end, caption, proposal("clock-test", ["Fixture task"]), terminal)
            if mode == "blocked_output":
                clock[0] = after
                release.set()
            assert (await browser.until("action_updated"))["status"] == "applied"
            expected = (after, "2026-11-27") if mode == "late_signal" else (before, "2026-11-26")
            assert observed == [expected]
            assert len(store.actions) == 1
        finally:
            release.set()
            await browser.inbound.put({"type": "websocket.disconnect"})
            assert await task == "voice_browser_disconnected"

    asyncio.run(scenario())


@pytest.mark.parametrize("explicit_schedule", [False, True], ids=["default-date", "absolute-date"])
def test_store_does_not_infer_a_command_date_from_the_settle_clock(
    monkeypatch, explicit_schedule, no_existing_collection_targets
):
    async def scenario():
        settled = datetime(2026, 11, 26, 17, 0, 0, 100000, tzinfo=UTC)
        frozen_dates = []

        class StoreSession:
            async def execute(self, _query):
                pass

            async def scalar(self, _query):
                return None

            async def scalars(self, _query):
                return SimpleNamespace(all=lambda: [settled])

        @asynccontextmanager
        async def factory():
            yield StoreSession()

        store = VoiceV2Store(
            factory, Settings(mimi_collection_enabled=True), None, uuid4(), uuid4()
        )
        prepare = store._prepare

        async def boundary(_db):
            return (
                SimpleNamespace(id=store.conversation_id, dek_wrapped=b"fixture"),
                SimpleNamespace(id=store.run_id, execution_lease={"last_turn": 1}),
            )

        async def freeze_then_stop(*args, **kwargs):
            _, plan = await prepare(*args, **kwargs)
            frozen_dates.append(plan.entries[0].after["fields"]["due_on"])
            raise HTTPException(409, "fixture_stop_before_commit")

        monkeypatch.setattr(store, "boundary", boundary)
        monkeypatch.setattr(store, "_prepare", freeze_then_stop)
        monkeypatch.setattr(voice_v2_store.crypto, "unwrap_dek", lambda _: b"fixture")
        fields = {"title": "Fixture task"}
        if explicit_schedule:
            fields.update(due_precision="date", due_on="2026-11-29", due_at=None)
        calls = (
            ("task.collection_candidate.v1", {"entries": [{"action": "create", "fields": fields}]}),
        )
        binding = VoiceTurnBinding(1, 1, ("fixture-tool",), 10, 150)
        outcome = await store.act(1, 1, calls, binding, VoiceSources(), lambda: True)
        if explicit_schedule:
            assert frozen_dates == ["2026-11-29"] and outcome.reason == "voice_plan_rejected"
        else:
            assert not frozen_dates
            assert (
                outcome.status == "needs_clarification" and outcome.subreason == "activity_timing"
            )

    asyncio.run(scenario())


@pytest.mark.parametrize("limit", ["samples", "frames"])
def test_speech_timestamp_window_does_not_guess_from_a_retained_suffix(monkeypatch, limit):
    monkeypatch.setattr(voice_v2_intent, "SIGNAL_WINDOW_SAMPLES", 4 if limit == "samples" else 8)
    monkeypatch.setattr(voice_v2_intent, "MAX_OBSERVED_FRAMES", 4 if limit == "samples" else 2)
    before = datetime(2026, 11, 26, 16, 59, 59, tzinfo=UTC)
    after = before + timedelta(seconds=10)
    window = SignalWindow(16_000)  # An offset timeline carried across a native resume.
    assert window.first_signal_observed_at(15_999, 16_000) is None
    window.record(b"\x01\x00" * 2, before)
    window.record(b"\x00\x00" * 2, before)
    window.record(b"\x00\x00\x01\x00", after)
    assert window.contains(16_000, 16_006)
    assert window.first_signal_observed_at(16_000, 16_006) is None
    assert window.first_signal_observed_at(16_002, 16_006) == after
    assert window.first_signal_observed_at(16_002, 16_005) is None
