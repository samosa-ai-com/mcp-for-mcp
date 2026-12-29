"""Base types, validation, and exceptions for the Tiered Secrets Vault."""

from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass
from enum import StrEnum

SECRET_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
ENV_VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class VaultBackend(StrEnum):
    """Canonical vault backend identifiers."""

    KEYCHAIN = "keychain"
    ENCRYPTED_FILE = "encrypted_file"
    ENV = "env"


class VaultError(Exception):
    """Base exception for all vault and secret-resolution errors."""


class InvalidSecretNameError(VaultError, ValueError):
    """Raised when a secret name violates `^[A-Za-z_][A-Za-z0-9_]{0,63}$`."""


class InvalidSecretRefError(VaultError, ValueError):
    """Raised when a `${secret:...}` or `${env:...}` reference is malformed."""


class SecretNotFoundError(VaultError, KeyError):
    """Raised when a referenced secret or env variable does not exist."""


class VaultTamperError(VaultError):
    """Raised when encrypted vault integrity/authentication fails (fail closed)."""


class VaultUnavailableError(VaultError):
    """Raised when an explicitly requested vault backend is unavailable."""


@dataclass(frozen=True, slots=True)
class VaultHealth:
    """Non-secret health summary for a vault backend."""

    backend: VaultBackend
    available: bool
    detail: str


def validate_secret_name(name: str) -> str:
    """Validate that `name` matches `^[A-Za-z_][A-Za-z0-9_]{0,63}$`."""
    if not isinstance(name, str) or not SECRET_NAME_RE.match(name):
        raise InvalidSecretNameError(
            f"Invalid secret name {name!r}: must match ^[A-Za-z_][A-Za-z0-9_]{{0,63}}$."
        )
    return name


def validate_env_var_name(name: str) -> str:
    """Validate that `name` is a valid POSIX/dotenv variable identifier."""
    if not isinstance(name, str) or not ENV_VAR_NAME_RE.match(name):
        raise InvalidSecretRefError(
            f"Invalid environment variable name {name!r}: must match ^[A-Za-z_][A-Za-z0-9_]*$."
        )
    return name


class SecretStore(ABC):
    """Abstract interface for Tier 1 (Keychain) and Tier 2 (Encrypted File) secret stores."""

    @property
    @abstractmethod
    def backend(self) -> VaultBackend:
        """Canonical backend identifier."""

    @abstractmethod
    def is_available(self) -> bool:
        """Return True if this backend is usable in the current environment."""

    @abstractmethod
    def get(self, name: str) -> str | None:
        """Return the secret value for `name`, or None if not stored."""

    @abstractmethod
    def set(self, name: str, value: str) -> None:
        """Store or overwrite the secret value for `name`."""

    @abstractmethod
    def delete(self, name: str) -> bool:
        """Delete `name` if present; return True if deleted, False if absent."""

    @abstractmethod
    def list_names(self) -> list[str]:
        """Return sorted secret names stored in this backend (never values)."""

    def health(self) -> VaultHealth:
        """Return non-secret health status for diagnostics and UI banners."""
        available = self.is_available()
        return VaultHealth(
            backend=self.backend,
            available=available,
            detail="ready" if available else "unavailable",
        )
