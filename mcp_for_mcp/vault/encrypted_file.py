"""Tier 2 AES-256-GCM encrypted file vault.

Stores secrets in `<data_dir>/secrets.enc` (mode `0600`) encrypted with a 256-bit
key from `MFM_MASTER_KEY_FILE` or auto-generated `<data_dir>/master.key` (`0600`).
Fail-closed on any tampering, key mismatch, or corruption; never falls back to plaintext.
"""

from __future__ import annotations

import base64
import json
import os
import secrets
import tempfile
import threading
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from mcp_for_mcp.config import FILE_MODE, enforce_private_dir_mode, enforce_private_file_mode
from mcp_for_mcp.vault.base import (
    SecretStore,
    VaultBackend,
    VaultHealth,
    VaultTamperError,
    validate_secret_name,
)

VAULT_ENVELOPE_VERSION = 1
VAULT_ALGORITHM = "AES-256-GCM"
VAULT_AAD = b"mcp-for-mcp:vault:v1"
MASTER_KEY_BYTES = 32
GCM_NONCE_BYTES = 12
GCM_MIN_CT_BYTES = 16


def _atomic_write_private(path: Path, data: bytes) -> None:
    """Write `data` atomically to `path` with POSIX `0600` permissions."""
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(parent)

    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(parent))
    tmp_path = Path(tmp_name)
    try:
        if os.name == "posix":
            os.fchmod(fd, FILE_MODE)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
        enforce_private_file_mode(path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _parse_master_key_bytes(raw: bytes, source: Path) -> bytes:
    """Parse a 256-bit key stored as raw 32 bytes or 64-character hex."""
    if len(raw) == MASTER_KEY_BYTES:
        return raw
    try:
        text = raw.decode("utf-8").strip()
    except UnicodeDecodeError as exc:
        raise VaultTamperError(
            f"Master key at {source} has invalid length ({len(raw)} bytes)."
        ) from exc

    if len(text) == MASTER_KEY_BYTES * 2:
        try:
            decoded = bytes.fromhex(text)
        except ValueError as exc:
            raise VaultTamperError(f"Master key at {source} is not valid hex.") from exc
        if len(decoded) == MASTER_KEY_BYTES:
            return decoded

    raise VaultTamperError(
        f"Master key at {source} must be 32 raw bytes or 64 hex characters."
    )


class EncryptedFileVault(SecretStore):
    """Tier 2 AES-256-GCM encrypted-file vault."""

    def __init__(self, secrets_path: Path, master_key_file: Path) -> None:
        self._secrets_path = secrets_path
        self._master_key_file = master_key_file
        self._lock = threading.RLock()

    @property
    def backend(self) -> VaultBackend:
        return VaultBackend.ENCRYPTED_FILE

    @property
    def secrets_path(self) -> Path:
        return self._secrets_path

    @property
    def master_key_file(self) -> Path:
        return self._master_key_file

    def is_available(self) -> bool:
        return True

    def health(self) -> VaultHealth:
        return VaultHealth(
            backend=self.backend,
            available=True,
            detail=f"AES-256-GCM File ({self._secrets_path})",
        )

    def _load_or_create_master_key(self, *, create_if_missing: bool) -> bytes | None:
        if self._master_key_file.exists():
            raw = self._master_key_file.read_bytes()
            return _parse_master_key_bytes(raw, self._master_key_file)

        if self._secrets_path.exists():
            raise VaultTamperError(
                f"Encrypted vault {self._secrets_path} exists but master key "
                f"{self._master_key_file} is missing; refusing to proceed."
            )

        if not create_if_missing:
            return None

        key = secrets.token_bytes(MASTER_KEY_BYTES)
        _atomic_write_private(self._master_key_file, key)
        return key

    def _read_all(self) -> dict[str, str]:
        if not self._secrets_path.exists():
            # Still validate master key if present, or fail if corrupt.
            if self._master_key_file.exists():
                self._load_or_create_master_key(create_if_missing=False)
            return {}

        key = self._load_or_create_master_key(create_if_missing=False)
        if key is None:
            raise VaultTamperError("Master key is unavailable for existing vault.")

        try:
            raw_text = self._secrets_path.read_text(encoding="utf-8")
            envelope = json.loads(raw_text)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise VaultTamperError(
                f"Encrypted vault {self._secrets_path} is corrupt or unreadable."
            ) from exc

        if not isinstance(envelope, dict):
            raise VaultTamperError("Encrypted vault envelope must be a JSON object.")

        if envelope.get("v") != VAULT_ENVELOPE_VERSION or envelope.get("alg") != VAULT_ALGORITHM:
            raise VaultTamperError("Unsupported or tampered encrypted vault envelope header.")

        nonce_b64 = envelope.get("nonce_b64")
        ct_b64 = envelope.get("ct_b64")
        if not isinstance(nonce_b64, str) or not isinstance(ct_b64, str):
            raise VaultTamperError("Encrypted vault envelope missing nonce_b64 or ct_b64.")

        try:
            nonce = base64.b64decode(nonce_b64, validate=True)
            ct = base64.b64decode(ct_b64, validate=True)
        except ValueError as exc:
            raise VaultTamperError("Encrypted vault envelope contains invalid base64.") from exc

        if len(nonce) != GCM_NONCE_BYTES or len(ct) < GCM_MIN_CT_BYTES:
            raise VaultTamperError("Encrypted vault envelope has invalid nonce or ciphertext size.")

        try:
            plaintext = AESGCM(key).decrypt(nonce, ct, VAULT_AAD)
        except InvalidTag as exc:
            raise VaultTamperError(
                "Encrypted vault authentication failed (tampered file or wrong master key)."
            ) from exc

        try:
            payload = json.loads(plaintext.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise VaultTamperError("Decrypted vault payload is not valid JSON.") from exc

        if not isinstance(payload, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in payload.items()
        ):
            raise VaultTamperError("Decrypted vault payload has invalid structure.")

        return dict(payload)

    def _write_all(self, data: dict[str, str]) -> None:
        key = self._load_or_create_master_key(create_if_missing=True)
        assert key is not None  # create_if_missing=True always returns bytes or raises

        nonce = secrets.token_bytes(GCM_NONCE_BYTES)
        plaintext = json.dumps(data, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ct = AESGCM(key).encrypt(nonce, plaintext, VAULT_AAD)

        envelope = {
            "v": VAULT_ENVELOPE_VERSION,
            "alg": VAULT_ALGORITHM,
            "nonce_b64": base64.b64encode(nonce).decode("ascii"),
            "ct_b64": base64.b64encode(ct).decode("ascii"),
        }
        encoded = json.dumps(envelope, separators=(",", ":"), sort_keys=True).encode("utf-8")
        _atomic_write_private(self._secrets_path, encoded)

    def get(self, name: str) -> str | None:
        validate_secret_name(name)
        with self._lock:
            return self._read_all().get(name)

    def set(self, name: str, value: str) -> None:
        validate_secret_name(name)
        if not isinstance(value, str):
            raise TypeError("Secret value must be a str.")
        with self._lock:
            data = self._read_all()
            data[name] = value
            self._write_all(data)

    def delete(self, name: str) -> bool:
        validate_secret_name(name)
        with self._lock:
            data = self._read_all()
            if name not in data:
                return False
            del data[name]
            self._write_all(data)
            return True

    def list_names(self) -> list[str]:
        with self._lock:
            return sorted(self._read_all().keys())
