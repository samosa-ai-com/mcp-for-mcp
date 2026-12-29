"""Heuristic secret detection and `${secret:...}` promotion."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Literal

from mcp_for_mcp.importers.parsers import ServerSpecDraft
from mcp_for_mcp.vault.base import SECRET_NAME_RE, validate_secret_name

SecretFieldKind = Literal["env_refs", "headers_refs"]

_EXISTING_REF_RE = re.compile(r"\$\{(?:secret|env):[A-Za-z_][A-Za-z0-9_]*\}")
_NON_SECRET_CHARS_RE = re.compile(r"[^A-Za-z0-9_]+")
_MULTI_UNDERSCORE_RE = re.compile(r"_{2,}")

# Key-name heuristics (case-insensitive)
_SECRET_KEY_SUFFIXES = (
    "_KEY",
    "_TOKEN",
    "_SECRET",
    "_PASSWORD",
    "_PASSWD",
    "_PAT",
    "_AUTH",
    "_CREDENTIAL",
    "_CREDENTIALS",
    "_PRIVATE_KEY",
)
_SECRET_KEY_EXACT = frozenset(
    {
        "AUTHORIZATION",
        "X-API-KEY",
        "API-KEY",
        "API_KEY",
        "X-AUTH-TOKEN",
        "AUTH_TOKEN",
        "ACCESS_TOKEN",
        "REFRESH_TOKEN",
        "BEARER_TOKEN",
        "PASSWORD",
        "SECRET",
        "TOKEN",
        "COOKIE",
    }
)

# Value shape heuristics
_BEARER_VALUE_RE = re.compile(r"^Bearer\s+(\S+)$", re.IGNORECASE)
_PROVIDER_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("github_token", re.compile(r"^(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$")),
    ("openai_or_anthropic_key", re.compile(r"^sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}$")),
    ("slack_token", re.compile(r"^xox[baprs]-[A-Za-z0-9-]{10,}$")),
    ("aws_access_key", re.compile(r"^AKIA[0-9A-Z]{16}$")),
    ("google_api_key", re.compile(r"^AIza[0-9A-Za-z_-]{35}$")),
    ("stripe_key", re.compile(r"^[rs]k_(?:live|test)_[0-9A-Za-z]{20,}$")),
    ("huggingface_token", re.compile(r"^hf_[A-Za-z0-9]{20,}$")),
    ("npm_token", re.compile(r"^npm_[A-Za-z0-9]{20,}$")),
    ("jwt_token", re.compile(r"^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$")),
)

# Documented false-positive guard: placeholder / example / non-secret values
# that commonly appear in sample configs and README snippets and MUST NOT be
# promoted to Vault secrets.
_PLACEHOLDER_EXACT = frozenset(
    {
        "your_api_key",
        "your-api-key",
        "your_token",
        "your-token",
        "your_secret",
        "your_password",
        "replace_me",
        "replace-me",
        "changeme",
        "change_me",
        "todo",
        "example",
        "dummy",
        "test",
        "placeholder",
        "none",
        "null",
        "true",
        "false",
        "redacted",
    }
)
_PLACEHOLDER_PREFIXES = ("your_", "your-", "<your", "<insert", "example_", "dummy_", "test_")
_REPEATED_MASK_RE = re.compile(r"^[x*•.\-]{4,}$", re.IGNORECASE)


def is_placeholder_value(value: str) -> bool:
    """Return True if `value` looks like a documentation placeholder or non-secret."""
    stripped = value.strip()
    if not stripped:
        return True
    lower = stripped.lower()
    if lower in _PLACEHOLDER_EXACT:
        return True
    if any(lower.startswith(prefix) for prefix in _PLACEHOLDER_PREFIXES):
        return True
    if stripped.startswith("<") and stripped.endswith(">"):
        return True
    if "..." in stripped or "…" in stripped:
        return True
    if _REPEATED_MASK_RE.match(stripped):
        return True
    return bool(lower.startswith(("http://", "https://")))


def mask_secret_preview(value: str) -> str:
    """Return a redacted preview that never exposes the full secret value."""
    stripped = value.strip()
    if len(stripped) >= 12:
        return f"{stripped[:4]}••••{stripped[-4:]}"
    return "••••••••"


def build_secret_name(slug: str, key: str, *, used_names: set[str] | None = None) -> str:
    """Generate a deterministic, valid Vault secret name from `slug` and `key`."""
    raw = f"{slug}_{key}".lower()
    cleaned = _NON_SECRET_CHARS_RE.sub("_", raw)
    cleaned = _MULTI_UNDERSCORE_RE.sub("_", cleaned).strip("_")
    if not cleaned:
        cleaned = "imported_secret"
    if cleaned[0].isdigit():
        cleaned = f"s_{cleaned}"
    base = cleaned[:64]
    if not SECRET_NAME_RE.match(base):
        base = "imported_secret"
    validate_secret_name(base)

    if used_names is None or base not in used_names:
        if used_names is not None:
            used_names.add(base)
        return base

    idx = 2
    while True:
        suffix = f"_{idx}"
        candidate = f"{base[: 64 - len(suffix)]}{suffix}"
        if candidate not in used_names:
            used_names.add(candidate)
            return candidate
        idx += 1


@dataclass(frozen=True, slots=True)
class DetectedSecretCandidate:
    """Public metadata for a detected secret (never stores the raw secret value)."""

    secret_name: str
    field: SecretFieldKind
    key: str
    masked_preview: str
    reason: str


@dataclass(slots=True)
class SecretDetectionResult:
    """Rewritten draft plus detected secret metadata and internal raw-value map."""

    draft: ServerSpecDraft
    detected: list[DetectedSecretCandidate] = field(default_factory=list)
    # Internal-only map: (field, key) -> (secret_name, raw_secret_value).
    # Never serialize directly into HTTP responses.
    extracted_values: dict[tuple[SecretFieldKind, str], tuple[str, str]] = field(
        default_factory=dict
    )


def _classify_secret(key: str, value: str) -> tuple[str | None, str, bool]:
    """Return `(reason, secret_value_to_store, is_bearer)` or `(None, ..., False)`."""
    if _EXISTING_REF_RE.search(value):
        return None, value, False

    bearer_match = _BEARER_VALUE_RE.match(value.strip())
    if bearer_match:
        token_part = bearer_match.group(1)
        if _EXISTING_REF_RE.search(token_part) or is_placeholder_value(token_part):
            return None, value, False
        return "Bearer token header/value", token_part, True

    if is_placeholder_value(value):
        return None, value, False

    for pattern_name, pattern in _PROVIDER_PATTERNS:
        if pattern.match(value.strip()):
            return f"Matched provider key pattern ({pattern_name})", value.strip(), False

    upper_key = key.strip().upper()
    if (
        upper_key in _SECRET_KEY_EXACT
        or any(upper_key.endswith(suffix) for suffix in _SECRET_KEY_SUFFIXES)
    ) and len(value.strip()) >= 6:
        return f"Sensitive key name ({key})", value, False

    return None, value, False


def detect_and_rewrite_secrets(
    draft: ServerSpecDraft,
    *,
    used_names: set[str] | None = None,
) -> SecretDetectionResult:
    """Scan `env_refs`/`headers_refs` on `draft` and rewrite secrets to `${secret:NAME}`."""
    names = used_names if used_names is not None else set()
    detected: list[DetectedSecretCandidate] = []
    extracted_values: dict[tuple[SecretFieldKind, str], tuple[str, str]] = {}

    new_env: dict[str, str] = {}
    for key, val in draft.env_refs.items():
        reason, raw_secret, is_bearer = _classify_secret(key, val)
        if reason is None:
            new_env[key] = val
            continue
        secret_name = build_secret_name(draft.slug, key, used_names=names)
        new_env[key] = (
            f"Bearer ${{secret:{secret_name}}}" if is_bearer else f"${{secret:{secret_name}}}"
        )
        detected.append(
            DetectedSecretCandidate(
                secret_name=secret_name,
                field="env_refs",
                key=key,
                masked_preview=mask_secret_preview(raw_secret),
                reason=reason,
            )
        )
        extracted_values[("env_refs", key)] = (secret_name, raw_secret)

    new_headers: dict[str, str] = {}
    for key, val in draft.headers_refs.items():
        reason, raw_secret, is_bearer = _classify_secret(key, val)
        if reason is None:
            new_headers[key] = val
            continue
        secret_name = build_secret_name(draft.slug, key, used_names=names)
        new_headers[key] = (
            f"Bearer ${{secret:{secret_name}}}" if is_bearer else f"${{secret:{secret_name}}}"
        )
        detected.append(
            DetectedSecretCandidate(
                secret_name=secret_name,
                field="headers_refs",
                key=key,
                masked_preview=mask_secret_preview(raw_secret),
                reason=reason,
            )
        )
        extracted_values[("headers_refs", key)] = (secret_name, raw_secret)

    rewritten_draft = ServerSpecDraft(
        source_key=draft.source_key,
        slug=draft.slug,
        display_name=draft.display_name,
        transport=draft.transport,
        command=draft.command,
        args=list(draft.args),
        cwd=draft.cwd,
        env_refs=new_env,
        url=draft.url,
        headers_refs=new_headers,
        session_mode=draft.session_mode,
        startup_mode=draft.startup_mode,
        enabled=draft.enabled,
    )
    return SecretDetectionResult(
        draft=rewritten_draft,
        detected=detected,
        extracted_values=extracted_values,
    )
