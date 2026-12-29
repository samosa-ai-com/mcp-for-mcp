"""Child-process environment curation and secret reference resolution.

Builds a minimal allowlisted environment for stdio upstream subprocesses,
strips gateway master-key material, admin secrets, and secret-bearing ``MFM_*``
variables, and resolves ``secret:`` / ``env:`` references via an injected
``VaultResolver``-compatible callable while registering resolved secrets with
the redactor so they never appear in logs or errors.
"""

from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable, Mapping
from typing import Protocol, runtime_checkable

from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor

BASE_ENV_ALLOWLIST: frozenset[str] = frozenset(
    {
        # POSIX / general runtime
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "TZ",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SHELL",
        # TLS / CA bundles
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "NODE_EXTRA_CA_CERTS",
        # XDG base directories
        "XDG_RUNTIME_DIR",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        # Windows essentials
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
        "WINDIR",
        "APPDATA",
        "LOCALAPPDATA",
        "USERPROFILE",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
    }
)

FORBIDDEN_GATEWAY_ENV_KEYS: frozenset[str] = frozenset(
    {
        "MFM_TOKEN",
        "MFM_MASTER_KEY",
        "MFM_MASTER_KEY_FILE",
        "MFM_ADMIN_PASSWORD",
        "MFM_ADMIN_PASSWORD_HASH",
        "MFM_ADMIN_TOKEN",
        "MFM_SESSION_SECRET",
        "MFM_SECRETS_ENC_PATH",
        "MFM_ENV_FILE",
        "MFM_VAULT_BACKEND",
        "MFM_DATA_DIR",
    }
)

_SECRET_BEARING_MARKERS: tuple[str, ...] = (
    "SECRET",
    "TOKEN",
    "KEY",
    "PASSWORD",
    "PASS",
    "AUTH",
    "CREDENTIAL",
    "MASTER",
    "ADMIN",
    "SESSION",
)

_TEMPLATE_REF_RE = re.compile(r"\$\{((?:secret|env):[^}]+)\}")
_BARE_REF_RE = re.compile(r"^(secret|env):(.+)$")


class EnvSanitizationError(RuntimeError):
    """Raised when child environment curation or secret reference resolution fails."""


@runtime_checkable
class RedactorLike(Protocol):
    """Minimal redactor interface compatible with ``SecretRedactor``."""

    def register(self, value: str) -> None: ...

    def scrub_str(self, text: str) -> str: ...


@runtime_checkable
class VaultResolverLike(Protocol):
    """Minimal resolver interface compatible with ``VaultResolver``."""

    def resolve_ref(self, ref: str) -> str: ...

    def resolve_string(self, template: str) -> str: ...


EnvRefResolver = Callable[[str], str] | VaultResolverLike


def is_forbidden_gateway_env_key(key: str) -> bool:
    """Return True if ``key`` is gateway master-key, admin, or secret-bearing ``MFM_*``."""
    upper = key.upper()
    if upper in FORBIDDEN_GATEWAY_ENV_KEYS:
        return True
    if upper.startswith("MFM_"):
        suffix = upper[4:]
        return any(marker in suffix for marker in _SECRET_BEARING_MARKERS)
    return False


def _has_secret_ref(value: str) -> bool:
    return bool(_TEMPLATE_REF_RE.search(value) or _BARE_REF_RE.match(value))


def _contains_secret_kind(value: str) -> bool:
    if value.startswith("secret:"):
        return True
    return any(match.group(1).startswith("secret:") for match in _TEMPLATE_REF_RE.finditer(value))


def _resolve_value(
    raw_value: str,
    resolver: EnvRefResolver,
) -> str:
    """Resolve ``secret:`` / ``env:`` references using either a callable or VaultResolver."""
    if isinstance(resolver, VaultResolverLike):
        if _BARE_REF_RE.match(raw_value):
            return resolver.resolve_ref(raw_value)
        return resolver.resolve_string(raw_value)

    # Plain callable: supports both bare refs (`secret:NAME`) and `${...}` templates.
    if _BARE_REF_RE.match(raw_value):
        return resolver(raw_value)
    if _TEMPLATE_REF_RE.search(raw_value):
        # Try passing the full template first; if the callable only handles single
        # `${kind:target}` tokens, substitute each placeholder individually.
        def _replace(match: re.Match[str]) -> str:
            token = match.group(0)
            return resolver(token)

        if raw_value.startswith("${") and raw_value.endswith("}") and raw_value.count("${") == 1:
            return resolver(raw_value)
        return _TEMPLATE_REF_RE.sub(_replace, raw_value)
    return raw_value


def sanitize_child_env(
    upstream_env: Mapping[str, str] | None = None,
    *,
    parent_env: Mapping[str, str] | None = None,
    resolver: EnvRefResolver | None = None,
    redactor: RedactorLike | None = None,
    extra_allowlist: Iterable[str] = (),
) -> dict[str, str]:
    """Curate a minimal, secret-safe environment dict for a stdio child process.

    1. Starts strictly from ``BASE_ENV_ALLOWLIST`` (plus any non-forbidden
       ``extra_allowlist`` keys) copied from ``parent_env`` (defaults to ``os.environ``).
       All gateway ``MFM_*`` variables and secret-bearing keys are excluded.
    2. Merges ``upstream_env``, dropping any forbidden gateway secret keys.
    3. Resolves ``${secret:NAME}``, ``${env:VAR}``, ``secret:NAME``, and ``env:VAR``
       references via ``resolver``, failing closed if refs exist without a resolver
       and scrubbing any exception text via ``redactor``.
    4. Registers resolved ``secret:`` values with ``redactor`` (defaults to
       ``global_redactor``).
    """
    source_parent = os.environ if parent_env is None else parent_env
    active_redactor: RedactorLike = global_redactor if redactor is None else redactor

    allowed_keys = set(BASE_ENV_ALLOWLIST)
    for key in extra_allowlist:
        if not key.upper().startswith("MFM_") and not is_forbidden_gateway_env_key(key):
            allowed_keys.add(key)

    curated: dict[str, str] = {}
    for key, value in source_parent.items():
        if (
            key in allowed_keys
            and not key.upper().startswith("MFM_")
            and not is_forbidden_gateway_env_key(key)
        ):
            curated[key] = value

    if not upstream_env:
        return curated

    for key, raw_value in upstream_env.items():
        if not isinstance(key, str) or not isinstance(raw_value, str):
            raise EnvSanitizationError(
                f"Upstream environment entries must be string pairs, got key={key!r}"
            )
        if is_forbidden_gateway_env_key(key):
            continue

        if _has_secret_ref(raw_value):
            if resolver is None:
                raise EnvSanitizationError(
                    f"Environment variable {key!r} contains a secret/env reference "
                    "but no resolver was provided."
                )
            has_secret = _contains_secret_kind(raw_value)
            try:
                resolved = _resolve_value(raw_value, resolver)
            except Exception as exc:
                scrubbed = active_redactor.scrub_str(f"{type(exc).__name__}: {exc}")
                raise EnvSanitizationError(
                    f"Failed to resolve environment variable {key!r}: {scrubbed}"
                ) from None

            if not isinstance(resolved, str):
                raise EnvSanitizationError(
                    f"Resolver for environment variable {key!r} returned non-string value."
                )
            if has_secret:
                active_redactor.register(resolved)
            curated[key] = resolved
        else:
            curated[key] = raw_value

    return curated


def redact_env_for_display(
    env: Mapping[str, str],
    *,
    redactor: SecretRedactor | RedactorLike | None = None,
) -> dict[str, str]:
    """Return a copy of ``env`` with any registered secrets scrubbed."""
    active_redactor: RedactorLike = global_redactor if redactor is None else redactor
    return {key: active_redactor.scrub_str(val) for key, val in env.items()}


def validate_argv(command: str | None, args: Iterable[str] = ()) -> list[str]:
    """Validate explicit argv execution (never ``shell=True``)."""
    if not isinstance(command, str) or not command.strip():
        raise EnvSanitizationError("Stdio command must be a non-empty executable string.")
    argv: list[str] = [command]
    for arg in args:
        if not isinstance(arg, str):
            raise EnvSanitizationError(
                f"Stdio argv entries must be strings, got {type(arg).__name__}"
            )
        argv.append(arg)
    return argv


__all__ = [
    "BASE_ENV_ALLOWLIST",
    "FORBIDDEN_GATEWAY_ENV_KEYS",
    "EnvRefResolver",
    "EnvSanitizationError",
    "RedactorLike",
    "VaultResolverLike",
    "is_forbidden_gateway_env_key",
    "redact_env_for_display",
    "sanitize_child_env",
    "validate_argv",
]
