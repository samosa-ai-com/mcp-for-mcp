"""Live Multiplexed SSE Event Stream router (`GET /api/v1/events/sse`)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import suppress
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_pool,
    get_pool_health_adapter,
    get_redactor,
    get_supervisor,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.engine.event_bus import (
    VALID_SSE_TOPICS,
    EventBus,
    EventEnvelope,
    format_sse_frame,
    utc_now_ms_iso,
)

router = APIRouter(prefix="/events", tags=["events"])

SSE_HEARTBEAT_INTERVAL_S = 15.0
SSE_RETRY_MS = 3000
_HEALTH_POLL_INTERVAL_S = 1.0


def get_or_create_event_bus(request: Request) -> EventBus:
    """Return `app.state.event_bus`, lazily creating one if not yet attached."""
    bus = getattr(request.app.state, "event_bus", None)
    if isinstance(bus, EventBus):
        return bus
    bus = EventBus(redactor=get_redactor(request))
    request.app.state.event_bus = bus
    return bus


def _parse_topics(raw_topics: str | None) -> frozenset[str]:
    if raw_topics is None or not raw_topics.strip():
        return VALID_SSE_TOPICS
    parts = [p.strip() for p in raw_topics.split(",") if p.strip()]
    if not parts:
        return VALID_SSE_TOPICS
    unknown = [p for p in parts if p not in VALID_SSE_TOPICS]
    if unknown:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            f"Unknown SSE topic(s): {', '.join(unknown)}",
            details={"unknown_topics": unknown, "valid_topics": sorted(VALID_SSE_TOPICS)},
        )
    return frozenset(parts)


def _parse_last_event_id(request: Request) -> int | None:
    raw = request.headers.get("last-event-id")
    if raw is None or not raw.strip():
        return None
    try:
        return int(raw.strip())
    except ValueError:
        return -1


def _collect_health_snapshots(request: Request) -> dict[str, tuple[str, str, int, str | None]]:
    """Collect `(state, breaker_state, crashes_in_window, last_error)` per server slug."""
    out: dict[str, tuple[str, str, int, str | None]] = {}
    supervisor = get_supervisor(request)
    if supervisor is not None:
        for snap in supervisor.snapshots():
            out[snap.server_slug] = (
                snap.state.value,
                snap.breaker_state.value,
                snap.crashes_in_window,
                snap.last_error,
            )
    adapter = get_pool_health_adapter(request)
    if adapter is not None:
        trackers = getattr(adapter, "_trackers", None)
        if isinstance(trackers, dict):
            for slug, tracker in trackers.items():
                if slug not in out:
                    snap = tracker.snapshot()
                    out[slug] = (
                        snap.state.value,
                        snap.breaker_state.value,
                        snap.crashes_in_window,
                        snap.last_error,
                    )
    return out


def _collect_stderr_buffers(pool: Any) -> dict[str, Any]:
    """Return `{slug: StderrRingBuffer}` from a `StdioProcessPool` or test stub."""
    out: dict[str, Any] = {}
    servers = getattr(pool, "_servers", None)
    if isinstance(servers, dict):
        for slug, reg in list(servers.items()):
            buf = getattr(reg, "stderr_buffer", None)
            if buf is not None:
                out[str(slug)] = buf
    buffers = getattr(pool, "_stderr_buffers", None)
    if isinstance(buffers, dict):
        for slug, buf in list(buffers.items()):
            out.setdefault(str(slug), buf)
    return out


def _resolve_server_id_map(request: Request) -> dict[str, str]:
    registry = getattr(request.app.state, "registry", None)
    if registry is None:
        return {}
    server_ids = getattr(registry, "_server_ids", None)
    if isinstance(server_ids, dict):
        return {str(k): str(v) for k, v in server_ids.items()}
    return {}


@router.get("/sse", operation_id="stream_sse_events")
async def stream_sse_events(
    request: Request,
    _admin: AdminAuthDep,
    topics: str | None = None,
    server_slug: str | None = None,
    agent_id: str | None = None,
    include_stderr_history: bool = False,
) -> StreamingResponse:
    """Stream multiplexed real-time events over Server-Sent Events (SSE)."""
    selected_topics = _parse_topics(topics)
    last_event_id = _parse_last_event_id(request)
    event_bus = get_or_create_event_bus(request)
    pool = get_pool(request)
    redactor = get_redactor(request)

    async def _event_generator() -> AsyncIterator[bytes]:
        # Initial handshake frame
        yield f"retry: {SSE_RETRY_MS}\n\n: connected\n\n".encode()

        local_queue: asyncio.Queue[EventEnvelope] = asyncio.Queue(maxsize=512)
        bg_tasks: list[asyncio.Task[None]] = []

        def _enqueue_local(env: EventEnvelope) -> None:
            if local_queue.full():
                with suppress(asyncio.QueueEmpty):
                    local_queue.get_nowait()
            with suppress(asyncio.QueueFull):
                local_queue.put_nowait(env)

        async def _pump_bus() -> None:
            async for env in event_bus.subscribe(
                topics=selected_topics,
                server_slug=server_slug,
                agent_id=agent_id,
                last_event_id=last_event_id,
            ):
                _enqueue_local(env)

        async def _pump_stderr(slug: str, buf: Any) -> None:
            server_ids = _resolve_server_id_map(request)
            srv_id = server_ids.get(slug, slug)
            seq = 0
            async for line in buf.subscribe(include_history=include_stderr_history):
                seq += 1
                raw_data = {
                    "ts": utc_now_ms_iso(),
                    "server_id": srv_id,
                    "server_slug": slug,
                    "line": line,
                    "seq": seq,
                }
                scrubbed = redactor.scrub_value(raw_data)
                if not isinstance(scrubbed, dict):
                    scrubbed = {"value": scrubbed}
                # Push directly to this connection's local_queue instead of publishing
                # to EventBus so N concurrent SSE clients do not multiply lines N^2 times
                # and ?include_stderr_history=true replays only to the requesting client.
                _enqueue_local(
                    EventEnvelope(
                        id=event_bus.current_seq,
                        event="server.stderr",
                        data=scrubbed,
                    )
                )

        async def _poll_health_diffs() -> None:
            prev = _collect_health_snapshots(request)
            while True:
                await asyncio.sleep(_HEALTH_POLL_INTERVAL_S)
                curr = _collect_health_snapshots(request)
                server_ids = _resolve_server_id_map(request)
                for slug, cur_val in curr.items():
                    if server_slug is not None and slug != server_slug:
                        continue
                    old_val = prev.get(slug)
                    if (
                        old_val is not None
                        and old_val[0] == cur_val[0]
                        and old_val[1] == cur_val[1]
                    ):
                        continue
                    if old_val is None:
                        continue
                    raw_data = {
                        "ts": utc_now_ms_iso(),
                        "server_id": server_ids.get(slug, slug),
                        "server_slug": slug,
                        "previous_state": old_val[0],
                        "state": cur_val[0],
                        "breaker_state": cur_val[1],
                        "crashes_in_window": cur_val[2],
                        "reason": "snapshot_diff",
                        "last_error": cur_val[3],
                    }
                    scrubbed = redactor.scrub_value(raw_data)
                    if not isinstance(scrubbed, dict):
                        scrubbed = {"value": scrubbed}
                    # Push directly to this connection's local_queue instead of publishing
                    # to EventBus so N concurrent SSE clients do not fan out N^2 duplicates.
                    _enqueue_local(
                        EventEnvelope(
                            id=event_bus.current_seq,
                            event="server.health",
                            data=scrubbed,
                        )
                    )
                prev = curr

        bg_tasks.append(asyncio.create_task(_pump_bus(), name="mfm-sse-bus"))

        if "server.stderr" in selected_topics and pool is not None:
            for slug, buf in _collect_stderr_buffers(pool).items():
                if server_slug is not None and slug != server_slug:
                    continue
                bg_tasks.append(
                    asyncio.create_task(
                        _pump_stderr(slug, buf),
                        name=f"mfm-sse-stderr-{slug}",
                    )
                )

        if "server.health" in selected_topics:
            bg_tasks.append(asyncio.create_task(_poll_health_diffs(), name="mfm-sse-health-poll"))

        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    env = await asyncio.wait_for(
                        local_queue.get(),
                        timeout=SSE_HEARTBEAT_INTERVAL_S,
                    )
                    frame = format_sse_frame(
                        event_id=env.id,
                        event=env.event,
                        data=env.data,
                    )
                    yield frame.encode("utf-8")
                except TimeoutError:
                    yield f": ping {utc_now_ms_iso()}\n\n".encode()
        except asyncio.CancelledError:
            raise
        finally:
            for task in bg_tasks:
                task.cancel()
            for task in bg_tasks:
                with suppress(asyncio.CancelledError, Exception):
                    await task

    return StreamingResponse(
        _event_generator(),
        media_type="text/event-stream; charset=utf-8",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
