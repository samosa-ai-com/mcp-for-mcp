"""Per-server bounded stderr ring buffer with secret redaction and async streaming.

Captures child-process stderr into a 1,000-line bounded ring buffer, scrubs all
registered secrets on ingest, and provides a non-blocking async subscriber
stream for live log tailing.
"""

from __future__ import annotations

import asyncio
import os
import threading
from collections import deque
from collections.abc import AsyncIterator
from contextlib import suppress
from typing import TextIO

from mcp_for_mcp.supervisor.env_sanitizer import RedactorLike
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor

DEFAULT_MAX_LINES = 1000


def _enqueue_nonblocking(queue: asyncio.Queue[str], line: str) -> None:
    """Push ``line`` onto ``queue`` without blocking; drop oldest if full."""
    if queue.full():
        with suppress(asyncio.QueueEmpty):
            queue.get_nowait()
    with suppress(asyncio.QueueFull):
        queue.put_nowait(line)


class StderrRingBuffer:
    """Thread-safe 1,000-line bounded stderr buffer with on-ingest secret redaction."""

    def __init__(
        self,
        server_slug: str = "",
        *,
        max_lines: int = DEFAULT_MAX_LINES,
        redactor: SecretRedactor | RedactorLike | None = None,
    ) -> None:
        if max_lines < 1:
            raise ValueError(f"max_lines must be >= 1, got {max_lines}")
        self.server_slug = server_slug
        self.max_lines = max_lines
        self._redactor: RedactorLike = global_redactor if redactor is None else redactor
        self._lines: deque[str] = deque(maxlen=max_lines)
        self._lock = threading.RLock()
        self._subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[str]]] = []

    def register_secret(self, value: str) -> None:
        """Register a secret value with the buffer's redactor."""
        self._redactor.register(value)

    def append(self, line: str) -> str:
        """Scrub ``line`` on ingest, store in the ring buffer, and notify subscribers."""
        cleaned = line.rstrip("\r\n")
        scrubbed = self._redactor.scrub_str(cleaned)

        with self._lock:
            self._lines.append(scrubbed)
            subscribers = list(self._subscribers)

        if subscribers:
            try:
                running_loop = asyncio.get_running_loop()
            except RuntimeError:
                running_loop = None

            for loop, queue in subscribers:
                if loop.is_closed():
                    continue
                if running_loop is loop:
                    _enqueue_nonblocking(queue, scrubbed)
                else:
                    with suppress(RuntimeError):
                        loop.call_soon_threadsafe(_enqueue_nonblocking, queue, scrubbed)

        return scrubbed

    def append_chunk(self, chunk: str | bytes) -> list[str]:
        """Split a multi-line text or bytes chunk into lines and append each."""
        text = chunk.decode("utf-8", errors="replace") if isinstance(chunk, bytes) else chunk
        if not text:
            return []
        return [self.append(part) for part in text.splitlines()]

    def lines(self, limit: int | None = None) -> list[str]:
        """Return buffered redacted lines oldest-to-newest (optionally last ``limit``)."""
        with self._lock:
            if limit is None:
                return list(self._lines)
            if limit <= 0:
                return []
            if limit >= len(self._lines):
                return list(self._lines)
            return list(self._lines)[-limit:]

    def clear(self) -> None:
        """Remove all buffered lines."""
        with self._lock:
            self._lines.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._lines)

    async def subscribe(
        self,
        *,
        include_history: bool = False,
        max_queue_size: int = 256,
    ) -> AsyncIterator[str]:
        """Yield newly appended redacted stderr lines without blocking producers."""
        if max_queue_size < 1:
            raise ValueError(f"max_queue_size must be >= 1, got {max_queue_size}")

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[str] = asyncio.Queue(maxsize=max_queue_size)
        entry = (loop, queue)

        with self._lock:
            history = list(self._lines) if include_history else []
            self._subscribers.append(entry)

        try:
            for item in history:
                yield item
            while True:
                yield await queue.get()
        finally:
            with self._lock, suppress(ValueError):
                self._subscribers.remove(entry)


class StderrPipeCapture:
    """OS pipe bridging a child process's stderr fd into a ``StderrRingBuffer``."""

    def __init__(self, buffer: StderrRingBuffer) -> None:
        self._buffer = buffer
        read_fd, write_fd = os.pipe()
        self._read_file: TextIO = os.fdopen(
            read_fd, "r", encoding="utf-8", errors="replace"
        )
        self._write_file: TextIO = os.fdopen(
            write_fd, "w", encoding="utf-8", errors="replace", buffering=1
        )
        self._closed = False
        self._lock = threading.Lock()
        self._thread = threading.Thread(
            target=self._drain_loop,
            name=f"mfm-stderr-{buffer.server_slug or 'stdio'}",
            daemon=True,
        )
        self._thread.start()

    @property
    def write_file(self) -> TextIO:
        """Writable ``TextIO`` with a real file descriptor for ``StdioTransport(log_file=...)``."""
        return self._write_file

    def _drain_loop(self) -> None:
        try:
            for raw_line in self._read_file:
                self._buffer.append(raw_line)
        except (OSError, ValueError):
            pass
        finally:
            with suppress(OSError, ValueError):
                self._read_file.close()

    def close(self, *, join_timeout: float = 1.0) -> None:
        """Close the pipe write-end and wait briefly for the reader thread to drain."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
        with suppress(OSError, ValueError):
            self._write_file.flush()
        with suppress(OSError, ValueError):
            self._write_file.close()
        if self._thread.is_alive():
            self._thread.join(timeout=join_timeout)


__all__ = [
    "DEFAULT_MAX_LINES",
    "StderrPipeCapture",
    "StderrRingBuffer",
]
