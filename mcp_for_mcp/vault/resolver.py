"""Reference resolver (`${secret:NAME}` & `${env:VAR}`) and tiered vault factory."""

from __future__ import annotations

import re
from collections.abc import Mapping

from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.vault.base import (
    InvalidSecretRefError,
    SecretNotFoundError,
    SecretStore,
    VaultBackend,
    VaultHealth,
    VaultUnavailableError,
    validate_env_var_name,
    validate_secret_name,
)
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.keychain import KeychainVault
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor

_TEMPLATE_REF_RE = re.compile(r"\$\{([^}]+)\}")
_BARE_REF_RE = re.compile(r"^(secret|env):(.*)$")


class VaultResolver:
    """Resolves `${secret:NAME}` (Tier 1/2) and `${env:VAR}` (Tier 3) references.

    Resolved secret values are automatically registered in `redactor`.
    Tier 3 (`EnvLoader`) is strictly isolated to `env:VAR` and is never consulted
    for `secret:NAME` references.
    """

    def __init__(
        self,
        store: SecretStore,
        env_loader: EnvLoader,
        *,
        redactor: SecretRedactor | None = None,
    ) -> None:
        self._store = store
        self._env_loader = env_loader
        self._redactor = global_redactor if redactor is None else redactor

    @property
    def store(self) -> SecretStore:
        return self._store

    @property
    def env_loader(self) -> EnvLoader:
        return self._env_loader

    @property
    def redactor(self) -> SecretRedactor:
        return self._redactor

    @property
    def active_backend(self) -> VaultBackend:
        return self._store.backend

    def health(self) -> dict[str, VaultHealth]:
        """Return non-secret health status for the active secret store and env loader."""
        return {
            "secret_store": self._store.health(),
            "env_loader": self._env_loader.health(),
        }

    def resolve_secret(self, name: str) -> str:
        """Resolve a secret by `NAME` from Tier 1/2 store and register with redactor."""
        validate_secret_name(name)
        value = self._store.get(name)
        if value is None:
            raise SecretNotFoundError(
                f"Secret {name!r} not found in vault backend {self._store.backend.value!r}."
            )
        self._redactor.register(value)
        return value

    def resolve_env(self, var_name: str) -> str:
        """Resolve an environment variable by `VAR` strictly from Tier 3 (`EnvLoader`)."""
        validate_env_var_name(var_name)
        value = self._env_loader.get(var_name)
        if value is None:
            raise SecretNotFoundError(
                f"Environment variable {var_name!r} not found in .env or process environment."
            )
        return value

    def resolve_ref(self, ref: str) -> str:
        """Resolve a single reference (`${secret:NAME}`, `${env:VAR}`, `secret:NAME`, `env:VAR`)."""
        if not isinstance(ref, str) or not ref:
            raise InvalidSecretRefError(f"Invalid empty secret reference: {ref!r}.")

        inner = ref[2:-1] if ref.startswith("${") and ref.endswith("}") else ref
        match = _BARE_REF_RE.match(inner)
        if not match:
            raise InvalidSecretRefError(
                f"Invalid reference {ref!r}: expected 'secret:NAME' or 'env:VAR'."
            )

        kind, target = match.group(1), match.group(2)
        if kind == "secret":
            return self.resolve_secret(target)
        return self.resolve_env(target)

    def resolve_string(self, template: str) -> str:
        """Substitute all `${secret:NAME}` and `${env:VAR}` placeholders in `template`."""
        if "${" not in template:
            return template

        def _replace(match: re.Match[str]) -> str:
            inner = match.group(1)
            parsed = _BARE_REF_RE.match(inner)
            if not parsed:
                raise InvalidSecretRefError(
                    f"Invalid placeholder '${{{inner}}}': "
                    "expected '${secret:NAME}' or '${env:VAR}'."
                )
            kind, target = parsed.group(1), parsed.group(2)
            if kind == "secret":
                return self.resolve_secret(target)
            return self.resolve_env(target)

        return _TEMPLATE_REF_RE.sub(_replace, template)

    def resolve_mapping(self, refs: Mapping[str, str]) -> dict[str, str]:
        """Resolve all values in a `{KEY: template}` mapping (e.g. `env_refs_json`)."""
        return {key: self.resolve_string(val) for key, val in refs.items()}


def create_vault(
    config: EnvConfig | None = None,
    *,
    redactor: SecretRedactor | None = None,
    keychain: KeychainVault | None = None,
) -> VaultResolver:
    """Construct a `VaultResolver` (`keychain` -> `encrypted_file` + `env`)."""
    cfg = EnvConfig.from_env() if config is None else config
    env_loader = EnvLoader(cfg.env_file)
    kc = KeychainVault() if keychain is None else keychain

    if cfg.vault_backend == "keychain":
        if not kc.is_available():
            raise VaultUnavailableError(
                "MFM_VAULT_BACKEND='keychain' requested, but OS Keychain is unavailable."
            )
        store: SecretStore = kc
    elif cfg.vault_backend == "encrypted_file":
        store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    else:
        # `auto`: Tier 1 OS Keychain when available, fail soft to Tier 2 EncryptedFileVault.
        if kc.is_available():
            store = kc
        else:
            store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)

    return VaultResolver(store, env_loader, redactor=redactor)
