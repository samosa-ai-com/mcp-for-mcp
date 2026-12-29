"""Tiered Secrets Vault and global log redactor.

Storage tiers:
  1. Tier 1 (`keychain`): OS Keychain via `keyring` (fails soft to Tier 2 on headless hosts).
  2. Tier 2 (`encrypted_file`): AES-256-GCM `<data_dir>/secrets.enc` (`0600`) keyed by
     256-bit `master.key` (`0600`) or `MFM_MASTER_KEY_FILE`. Fail-closed on tamper.
  3. Tier 3 (`env`): Read-only `.env` + host env strictly for `${env:VAR}` references.
"""

from __future__ import annotations

from mcp_for_mcp.vault.base import (
    ENV_VAR_NAME_RE,
    SECRET_NAME_RE,
    InvalidSecretNameError,
    InvalidSecretRefError,
    SecretNotFoundError,
    SecretStore,
    VaultBackend,
    VaultError,
    VaultHealth,
    VaultTamperError,
    VaultUnavailableError,
    validate_env_var_name,
    validate_secret_name,
)
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader, parse_dotenv
from mcp_for_mcp.vault.keychain import KeychainVault
from mcp_for_mcp.vault.redactor import (
    MIN_SECRET_LENGTH,
    REDACTED,
    SecretRedactor,
    get_global_redactor,
    global_redactor,
    structlog_redactor_processor,
)
from mcp_for_mcp.vault.resolver import VaultResolver, create_vault

__all__ = [
    "ENV_VAR_NAME_RE",
    "MIN_SECRET_LENGTH",
    "REDACTED",
    "SECRET_NAME_RE",
    "EncryptedFileVault",
    "EnvLoader",
    "InvalidSecretNameError",
    "InvalidSecretRefError",
    "KeychainVault",
    "SecretNotFoundError",
    "SecretRedactor",
    "SecretStore",
    "VaultBackend",
    "VaultError",
    "VaultHealth",
    "VaultResolver",
    "VaultTamperError",
    "VaultUnavailableError",
    "create_vault",
    "get_global_redactor",
    "global_redactor",
    "parse_dotenv",
    "structlog_redactor_processor",
    "validate_env_var_name",
    "validate_secret_name",
]
