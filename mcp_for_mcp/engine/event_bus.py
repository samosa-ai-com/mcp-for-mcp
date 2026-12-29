"""In-memory multiplexed SSE EventBus with bounded queues."""

from __future__ import annotations

import asyncio
import json
import threading
from collections import deque
from collections.abc import AsyncIterator, Mapping
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor

VALID_SSE_TOPICS: frozenset[str] = frozenset(
    {
        "server.health",
        "server.stderr",
        "client.connected",
        "audit.entry",
        "policy.changed",
    }
)

DEFAULT_REPLAY_BUFFER_SIZE = 500
DEFAULT_SUBSCRIBER_QUEUE_SIZE = 256


def utc_now_ms_iso() -> str:
    """Return current UTC timestamp in ISO-8601 millisecond Z format."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def format_sse_frame(
    *,
    event: str,
    data: Mapping[str, Any],
    event_id: int | None = None,
) -> str:
    """Format a single SSE frame with compact single-line JSON data."""
    lines: list[str] = []
    if event_id is not None:
        lines.append(f"id: {event_id}")
    lines.append(f"event: {event}")
    serialized = json.dumps(data, separators=(",", ":"), ensure_ascii=False, default=str)
    lines.append(f"data: {serialized}")
    return "\n".join(lines) + "\n\n"


@dataclass(frozen=True, slots=True)
class EventEnvelope:
    """Sequenced, redacted event envelope emitted on the EventBus."""

    id: int
    event: str
    data: dict[str, Any]


@dataclass(slots=True)
class _Subscriber:
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue[EventEnvelope]
    topics: frozenset[str]
    server_slug: str | None
    agent_id: str | None
    overflow_resync: bool = False

    def matches(self, envelope: EventEnvelope) -> bool:
        if envelope.event == "system.resync":
            return True
        if envelope.event not in self.topics:
            return False
        if (
            self.server_slug is not None
            and envelope.event in ("server.health", "server.stderr")
            and envelope.data.get("server_slug") != self.server_slug
        ):
            return False
        return not (
            self.agent_id is not None
            and envelope.event in ("client.connected", "audit.entry")
            and envelope.data.get("agent_id") != self.agent_id
        )


def _enqueue_subscriber(sub: _Subscriber, envelope: EventEnvelope) -> None:
    """Push envelope to subscriber queue without blocking; drop oldest on overflow."""
    if sub.queue.full():
        with suppress(asyncio.QueueEmpty):
            dropped = sub.queue.get_nowait()
            if dropped.event != "server.stderr":
                sub.overflow_resync = True
    with suppress(asyncio.QueueFull):
        sub.queue.put_nowait(envelope)


class EventBus:
    """Thread-safe, non-blocking pub/sub event bus with 500-event non-stderr replay ring."""

    def __init__(
        self,
        *,
        replay_buffer_size: int = DEFAULT_REPLAY_BUFFER_SIZE,
        subscriber_queue_size: int = DEFAULT_SUBSCRIBER_QUEUE_SIZE,
        redactor: SecretRedactor | None = None,
    ) -> None:
        if replay_buffer_size < 1:
            raise ValueError(f"replay_buffer_size must be >= 1, got {replay_buffer_size}")
        if subscriber_queue_size < 1:
            raise ValueError(f"subscriber_queue_size must be >= 1, got {subscriber_queue_size}")
        self._replay_buffer: deque[EventEnvelope] = deque(maxlen=replay_buffer_size)
        self._subscriber_queue_size = subscriber_queue_size
        self._redactor = redactor or global_redactor
        self._seq = 0
        self._lock = threading.RLock()
        self._subscribers: list[_Subscriber] = []

    @property
    def current_seq(self) -> int:
        with self._lock:
            return self._seq

    @property
    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subscribers)

    def publish(
        self,
        event_type: str,
        payload: Mapping[str, Any],
    ) -> EventEnvelope:
        """Publish an event synchronously without ever blocking on slow consumers."""
        raw_data = dict(payload)
        if "ts" not in raw_data or not raw_data["ts"]:
            raw_data["ts"] = utc_now_ms_iso()
        scrubbed_data = self._redactor.scrub_value(raw_data)
        if not isinstance(scrubbed_data, dict):
            scrubbed_data = {"value": scrubbed_data}

        with self._lock:
            self._seq += 1
            envelope = EventEnvelope(
                id=self._seq,
                event=event_type,
                data=scrubbed_data,
            )
            if event_type not in ("server.stderr", "system.resync"):
                self._replay_buffer.append(envelope)
            subscribers = list(self._subscribers)

        if subscribers:
            try:
                running_loop = asyncio.get_running_loop()
            except RuntimeError:
                running_loop = None

            for sub in subscribers:
                if not sub.matches(envelope):
                    continue
                if sub.loop.is_closed():
                    continue
                if running_loop is sub.loop:
                    _enqueue_subscriber(sub, envelope)
                else:
                    with suppress(RuntimeError):
                        sub.loop.call_soon_threadsafe(_enqueue_subscriber, sub, envelope)

        return envelope

    async def subscribe(
        self,
        *,
        topics: frozenset[str] | None = None,
        server_slug: str | None = None,
        agent_id: str | None = None,
        last_event_id: int | None = None,
        max_queue_size: int | None = None,
    ) -> AsyncIterator[EventEnvelope]:
        """Yield matching events (after optional Last-Event-ID replay) until cancelled."""
        effective_topics = topics if topics is not None else VALID_SSE_TOPICS
        q_size = max_queue_size if max_queue_size is not None else self._subscriber_queue_size
        loop = asyncio.get_running_loop()
        sub = _Subscriber(
            loop=loop,
            queue=asyncio.Queue(maxsize=q_size),
            topics=effective_topics,
            server_slug=server_slug,
            agent_id=agent_id,
        )

        replay_items: list[EventEnvelope] = []
        resync_envelope: EventEnvelope | None = None

        with self._lock:
            current_seq = self._seq
            if last_event_id is not None:
                oldest_id = (
                    self._replay_buffer[0].id if self._replay_buffer else current_seq + 1
                )

                if (oldest_id - 1) <= last_event_id <= current_seq:
                    for item in self._replay_buffer:
                        if item.id > last_event_id and sub.matches(item):
                            replay_items.append(item)
                else:
                    resync_envelope = EventEnvelope(
                        id=current_seq,
                        event="system.resync",
                        data={
                            "ts": utc_now_ms_iso(),
                            "reason": "replay_window_exceeded",
                            "current_seq": current_seq,
                        },
                    )
            self._subscribers.append(sub)

        try:
            if resync_envelope is not None:
                yield resync_envelope
            for item in replay_items:
                yield item
            while True:
                item = await sub.queue.get()
                if sub.overflow_resync:
                    sub.overflow_resync = False
                    yield EventEnvelope(
                        id=self.current_seq,
                        event="system.resync",
                        data={
                            "ts": utc_now_ms_iso(),
                            "reason": "subscriber_queue_overflow",
                            "current_seq": self.current_seq,
                        },
                    )
                yield item
        finally:
            with self._lock, suppress(ValueError):
                self._subscribers.remove(sub)


__all__ = [
    "DEFAULT_REPLAY_BUFFER_SIZE",
    "DEFAULT_SUBSCRIBER_QUEUE_SIZE",
    "EventBus",
    "EventEnvelope",
    "VALID_SSE_TOPICS",
    "format_sse_frame",
    "utc_now_ms_iso",
]
