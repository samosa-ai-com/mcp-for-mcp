"""Global thread-safe secret redactor.

Scrubs all registered secret values (length >= 4) to `***REDACTED***` across
strings, nested dicts/lists/tuples, exceptions, and `structlog` event dicts.
"""

from __future__ import annotations

import re
import threading
import traceback
from collections.abc import Iterable, Mapping, MutableMapping
from typing import Any

REDACTED = "***REDACTED***"
MIN_SECRET_LENGTH = 4


class SecretRedactor:
    """Thread-safe registry of active secret values for log and error scrubbing."""

    def __init__(self, *, min_length: int = MIN_SECRET_LENGTH) -> None:
        self._min_length = min_length
        self._lock = threading.RLock()
        self._secrets: set[str] = set()
        self._pattern: re.Pattern[str] | None = None
        self._byte_secrets: tuple[bytes, ...] = ()

    def _invalidate_cache(self) -> None:
        self._pattern = None
        self._byte_secrets = ()

    def _get_pattern(self) -> re.Pattern[str] | None:
        with self._lock:
            if not self._secrets:
                return None
            if self._pattern is None:
                # Sort longest-first so compound secrets are redacted in full.
                ordered = sorted(self._secrets, key=len, reverse=True)
                self._pattern = re.compile("|".join(re.escape(s) for s in ordered))
                self._byte_secrets = tuple(s.encode("utf-8") for s in ordered)
            return self._pattern

    def register(self, value: str) -> None:
        """Register a secret value for redaction (ignores values shorter than min_length)."""
        if not isinstance(value, str) or len(value) < self._min_length:
            return
        with self._lock:
            if value not in self._secrets:
                self._secrets.add(value)
                self._invalidate_cache()

    def register_many(self, values: Iterable[str]) -> None:
        """Register multiple secret values at once."""
        added = False
        with self._lock:
            for value in values:
                if (
                    isinstance(value, str)
                    and len(value) >= self._min_length
                    and value not in self._secrets
                ):
                    self._secrets.add(value)
                    added = True
            if added:
                self._invalidate_cache()

    def unregister(self, value: str) -> None:
        """Remove a secret value from the redaction registry."""
        with self._lock:
            if value in self._secrets:
                self._secrets.discard(value)
                self._invalidate_cache()

    def clear(self) -> None:
        """Clear all registered secrets (primarily for test isolation)."""
        with self._lock:
            self._secrets.clear()
            self._invalidate_cache()

    def scrub_str(self, text: str) -> str:
        """Replace all registered secret substrings in `text` with `***REDACTED***`."""
        if not text:
            return text
        with self._lock:
            pattern = self._get_pattern()
            if pattern is None:
                return text
            return pattern.sub(REDACTED, text)

    def scrub_bytes(self, data: bytes) -> bytes:
        """Replace UTF-8 representations of registered secrets in `data`."""
        if not data:
            return data
        with self._lock:
            if self._get_pattern() is None:
                return data
            redacted_bytes = REDACTED.encode("utf-8")
            result = data
            for secret_bytes in self._byte_secrets:
                if secret_bytes in result:
                    result = result.replace(secret_bytes, redacted_bytes)
            return result

    def scrub_exception(self, exc: BaseException, *, include_traceback: bool = True) -> str:
        """Format and scrub an exception message (and optional traceback)."""
        if include_traceback and exc.__traceback__ is not None:
            formatted = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
        else:
            formatted = f"{type(exc).__name__}: {exc}"
        return self.scrub_str(formatted)

    def scrub_value(self, value: Any, *, _seen: set[int] | None = None) -> Any:
        """Recursively scrub strings, nested mappings/sequences/sets, bytes, and exceptions."""
        if isinstance(value, str):
            return self.scrub_str(value)
        if isinstance(value, bytes):
            return self.scrub_bytes(value)
        if isinstance(value, bytearray):
            return bytearray(self.scrub_bytes(bytes(value)))
        if isinstance(value, BaseException):
            return self.scrub_exception(value, include_traceback=False)

        if not isinstance(value, (Mapping, list, tuple, set, frozenset)):
            return value

        seen = set() if _seen is None else _seen
        obj_id = id(value)
        if obj_id in seen:
            return value
        seen.add(obj_id)
        try:
            if isinstance(value, Mapping):
                return {
                    self.scrub_value(k, _seen=seen): self.scrub_value(v, _seen=seen)
                    for k, v in value.items()
                }
            if isinstance(value, list):
                return [self.scrub_value(item, _seen=seen) for item in value]
            if isinstance(value, tuple):
                return tuple(self.scrub_value(item, _seen=seen) for item in value)
            if isinstance(value, frozenset):
                return frozenset(self.scrub_value(item, _seen=seen) for item in value)
            return {self.scrub_value(item, _seen=seen) for item in value}
        finally:
            seen.discard(obj_id)

    def make_structlog_processor(self) -> Any:
        """Return a `structlog` processor that scrubs all event fields and `exc_info`."""

        def _processor(
            _logger: Any,
            _method_name: str,
            event_dict: MutableMapping[str, Any],
        ) -> MutableMapping[str, Any]:
            if "exc_info" in event_dict:
                exc_info = event_dict.pop("exc_info")
                if exc_info is True:
                    formatted = traceback.format_exc()
                    event_dict["exception"] = self.scrub_str(formatted)
                elif isinstance(exc_info, BaseException):
                    event_dict["exception"] = self.scrub_exception(exc_info)
                elif isinstance(exc_info, tuple) and len(exc_info) == 3:
                    formatted = "".join(traceback.format_exception(*exc_info))
                    event_dict["exception"] = self.scrub_str(formatted)
                elif exc_info:
                    event_dict["exc_info"] = self.scrub_value(exc_info)

            for key in list(event_dict.keys()):
                event_dict[key] = self.scrub_value(event_dict[key])
            return event_dict

        return _processor


global_redactor = SecretRedactor()


def get_global_redactor() -> SecretRedactor:
    """Return the process-wide `SecretRedactor` singleton."""
    return global_redactor


def structlog_redactor_processor(
    logger: Any,
    method_name: str,
    event_dict: MutableMapping[str, Any],
) -> MutableMapping[str, Any]:
    """`structlog` processor bound to `global_redactor`."""
    return global_redactor.make_structlog_processor()(logger, method_name, event_dict)
