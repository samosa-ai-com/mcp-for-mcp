"""Tier 1 OS Keychain secret store via `keyring`.

Fails soft to Tier 2 (`EncryptedFileVault`) when running headless or when no
encrypted OS keychain backend is available; never falls back to plaintext.
"""

from __future__ import annotations

import json
import threading
from typing import Any, Protocol

import keyring
import keyring.errors

from mcp_for_mcp.vault.base import (
    InvalidSecretNameError,
    SecretStore,
    VaultBackend,
    VaultHealth,
    VaultUnavailableError,
    validate_secret_name,
)

DEFAULT_SERVICE_NAME = "mcp-for-mcp"
_INDEX_KEY = "__mfm_secret_index__"
_PROBE_KEY = "__mfm_probe__"


class KeyringLike(Protocol):
    """Minimal subset of `keyring` module/backend API used by `KeychainVault`."""

    def get_keyring(self) -> Any: ...
    def get_password(self, service_name: str, username: str) -> str | None: ...
    def set_password(self, service_name: str, username: str, password: str) -> None: ...
    def delete_password(self, service_name: str, username: str) -> None: ...


def _is_usable_backend(backend: Any) -> bool:
    """Reject fail, null, and plaintext keyring backends."""
    if backend is None:
        return False
    cls_name = type(backend).__name__.lower()
    mod_name = type(backend).__module__.lower()
    if (
        "fail" in mod_name
        or "null" in mod_name
        or "plaintext" in cls_name
        or "plaintext" in mod_name
    ):
        return False
    priority = getattr(backend, "priority", 0)
    return isinstance(priority, (int, float)) and priority > 0


class KeychainVault(SecretStore):
    """Tier 1 OS Keychain backend using `keyring` (service `mcp-for-mcp`)."""

    def __init__(
        self,
        *,
        service_name: str = DEFAULT_SERVICE_NAME,
        keyring_api: KeyringLike | None = None,
    ) -> None:
        self._service_name = service_name
        self._kr: Any = keyring if keyring_api is None else keyring_api
        self._lock = threading.RLock()

    @property
    def backend(self) -> VaultBackend:
        return VaultBackend.KEYCHAIN

    @property
    def service_name(self) -> str:
        return self._service_name

    def is_available(self) -> bool:
        """Probe OS keychain safely; return False on headless/unusable environments."""
        try:
            active_backend = self._kr.get_keyring()
            if not _is_usable_backend(active_backend):
                return False
            # Probe read to verify D-Bus / Keychain / Credential Manager is reachable.
            self._kr.get_password(self._service_name, _PROBE_KEY)
            return True
        except Exception:
            return False

    def health(self) -> VaultHealth:
        try:
            active_backend = self._kr.get_keyring()
            backend_name = f"{type(active_backend).__module__}.{type(active_backend).__name__}"
        except Exception as exc:
            return VaultHealth(
                backend=self.backend,
                available=False,
                detail=f"keyring probe failed: {type(exc).__name__}",
            )

        if self.is_available():
            return VaultHealth(
                backend=self.backend,
                available=True,
                detail=f"OS Keychain ({backend_name})",
            )
        return VaultHealth(
            backend=self.backend,
            available=False,
            detail=f"OS Keychain unavailable ({backend_name})",
        )

    def _read_index(self) -> list[str]:
        raw = self._kr.get_password(self._service_name, _INDEX_KEY)
        if not raw:
            return []
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return []
        if not isinstance(parsed, list):
            return []
        return sorted({str(item) for item in parsed if isinstance(item, str)})

    def _write_index(self, names: list[str]) -> None:
        payload = json.dumps(sorted(set(names)), separators=(",", ":"))
        self._kr.set_password(self._service_name, _INDEX_KEY, payload)

    def _ensure_usable(self) -> None:
        if not self.is_available():
            raise VaultUnavailableError(
                "OS Keychain backend is unavailable in this environment."
            )

    def _check_name(self, name: str) -> str:
        validate_secret_name(name)
        if name in {_INDEX_KEY, _PROBE_KEY}:
            raise InvalidSecretNameError(f"Secret name {name!r} is reserved.")
        return name

    def get(self, name: str) -> str | None:
        self._check_name(name)
        with self._lock:
            self._ensure_usable()
            try:
                return self._kr.get_password(self._service_name, name)
            except keyring.errors.KeyringError as exc:
                raise VaultUnavailableError(f"Failed to read from OS Keychain: {exc}") from exc

    def set(self, name: str, value: str) -> None:
        self._check_name(name)
        if not isinstance(value, str):
            raise TypeError("Secret value must be a str.")
        with self._lock:
            self._ensure_usable()
            try:
                self._kr.set_password(self._service_name, name, value)
                names = self._read_index()
                if name not in names:
                    names.append(name)
                    self._write_index(names)
            except keyring.errors.KeyringError as exc:
                raise VaultUnavailableError(f"Failed to write to OS Keychain: {exc}") from exc

    def delete(self, name: str) -> bool:
        self._check_name(name)
        with self._lock:
            self._ensure_usable()
            existed = False
            try:
                self._kr.delete_password(self._service_name, name)
                existed = True
            except keyring.errors.PasswordDeleteError:
                existed = False
            except keyring.errors.KeyringError as exc:
                raise VaultUnavailableError(f"Failed to delete from OS Keychain: {exc}") from exc

            names = self._read_index()
            if name in names:
                names = [n for n in names if n != name]
                self._write_index(names)
                existed = True
            return existed

    def list_names(self) -> list[str]:
        with self._lock:
            self._ensure_usable()
            return self._read_index()
