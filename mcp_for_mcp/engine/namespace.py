"""Double-underscore Namespace transform, slug validation, reserved-name guard, and 64-char alias.

Namespacing rules:
- Tools & prompts expose ``{server_slug}__{name}``
- Resources, resource templates, and ``ResourceLink`` URIs expose ``{scheme}://{server_slug}/{path}``
  without FastMCP ``Namespace``'s default trailing underscore on URI prefixes.
- Deterministic ``>64``-char shortening ``{slug[:18]}__{tool[:37]}_{sha6}`` with
  exact bidirectional lookup helpers for catalog/alias persistence.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

from fastmcp.server.transforms import GetToolNext
from fastmcp.server.transforms.namespace import Namespace
from fastmcp.utilities.versions import VersionSpec

if TYPE_CHECKING:
    from fastmcp.tools.base import Tool

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
_URI_PATTERN = re.compile(r"^([^:]+://)(.*?)$")

MAX_EXPOSED_TOOL_NAME_LENGTH = 64
ALIAS_SLUG_PREFIX_LEN = 18
ALIAS_TOOL_PREFIX_LEN = 37
_ALIASED_TOOL_SUFFIX_RE = re.compile(rf"^(.{{1,{ALIAS_TOOL_PREFIX_LEN}}})_([0-9a-f]{{6}})$")

# Reserved meta-tool names:
# - `search_tools`, `call_tool`, `get_tool_schema`: synthesized by FastMCP
#   `BM25SearchTransform` when an agent uses `discovery_mode == 'lazy_bm25'`.
# - `mfm__*`: reserved for gateway-owned built-in/meta tools.
# Rejecting these prevents upstream servers from shadowing or hijacking
# gateway meta-tool dispatch.
RESERVED_META_TOOL_NAMES: frozenset[str] = frozenset(
    {
        "search_tools",
        "call_tool",
        "get_tool_schema",
    }
)
RESERVED_META_TOOL_PREFIX = "mfm__"


class InvalidSlugError(ValueError):
    """Raised when an upstream server slug violates `^[a-z0-9][a-z0-9-]{0,31}$`."""


class ReservedToolNameError(ValueError):
    """Raised when a tool name collides with a reserved gateway meta-tool."""


def validate_server_slug(slug: str) -> str:
    """Validate `slug` against `^[a-z0-9][a-z0-9-]{0,31}$` and return it."""
    if not isinstance(slug, str) or not SLUG_RE.match(slug):
        raise InvalidSlugError(
            f"Invalid server_slug {slug!r}; expected ^[a-z0-9][a-z0-9-]{{0,31}}$"
        )
    return slug


def is_reserved_meta_tool_name(name: str) -> bool:
    """Return True if `name` is a reserved gateway meta-tool or `mfm__*` identifier."""
    return name in RESERVED_META_TOOL_NAMES or name.startswith(RESERVED_META_TOOL_PREFIX)


def validate_exposed_tool_name(name: str) -> str:
    """Reject empty or reserved meta-tool names (`search_tools`, `call_tool`, `mfm__*`, etc.)."""
    if not isinstance(name, str) or not name:
        raise ReservedToolNameError("Tool name must be a non-empty string")
    if is_reserved_meta_tool_name(name):
        raise ReservedToolNameError(
            f"Tool name {name!r} is reserved for gateway meta-tools "
            f"({sorted(RESERVED_META_TOOL_NAMES)} or '{RESERVED_META_TOOL_PREFIX}*')"
        )
    return name


@dataclass(frozen=True, slots=True)
class NamespacedToolName:
    """Deterministic mapping between an upstream tool name and its exposed gateway name."""

    slug: str
    original_name: str
    full_name: str
    exposed_name: str
    is_aliased: bool


def format_namespaced_tool_name(slug: str, original_name: str) -> NamespacedToolName:
    """Compute the deterministic exposed tool name for `(slug, original_name)`.

    Applies `{slug}__{original_name}` when length <= 64, or
    `{slug[:18]}__{original_name[:37]}_{sha6}` when length > 64.
    """
    validate_server_slug(slug)
    validate_exposed_tool_name(original_name)

    full_name = f"{slug}__{original_name}"
    if len(full_name) <= MAX_EXPOSED_TOOL_NAME_LENGTH:
        exposed_name = full_name
        is_aliased = False
    else:
        sha6 = hashlib.sha256(full_name.encode("utf-8")).hexdigest()[:6]
        exposed_name = (
            f"{slug[:ALIAS_SLUG_PREFIX_LEN]}__{original_name[:ALIAS_TOOL_PREFIX_LEN]}_{sha6}"
        )
        is_aliased = True

    validate_exposed_tool_name(exposed_name)
    return NamespacedToolName(
        slug=slug,
        original_name=original_name,
        full_name=full_name,
        exposed_name=exposed_name,
        is_aliased=is_aliased,
    )


def matches_server_tool_name(slug: str, exposed_name: str) -> bool:
    """Return True if ``exposed_name`` matches ``slug``'s direct or ``>64``-char aliased format."""
    if exposed_name.startswith(f"{slug}__"):
        return True
    if len(slug) <= ALIAS_SLUG_PREFIX_LEN or len(exposed_name) > MAX_EXPOSED_TOOL_NAME_LENGTH:
        return False
    alias_prefix = f"{slug[:ALIAS_SLUG_PREFIX_LEN]}__"
    if not exposed_name.startswith(alias_prefix):
        return False
    match = _ALIASED_TOOL_SUFFIX_RE.match(exposed_name[len(alias_prefix) :])
    if match is None:
        return False
    part = match.group(1)
    return (
        len(part) == ALIAS_TOOL_PREFIX_LEN
        or len(slug) + 2 + len(part) > MAX_EXPOSED_TOOL_NAME_LENGTH
    )


class ToolNameAliasTable:
    """In-memory bidirectional lookup table for namespaced and `>64`-char aliased tool names."""

    def __init__(self) -> None:
        self._exposed_to_entry: dict[str, NamespacedToolName] = {}
        self._pair_to_entry: dict[tuple[str, str], NamespacedToolName] = {}

    def register(self, slug: str, original_name: str) -> NamespacedToolName:
        """Compute and record the bidirectional mapping for `(slug, original_name)`."""
        entry = format_namespaced_tool_name(slug, original_name)
        existing = self._exposed_to_entry.get(entry.exposed_name)
        if existing is not None and (existing.slug, existing.original_name) != (
            slug,
            original_name,
        ):
            raise ValueError(
                f"Exposed tool name collision on {entry.exposed_name!r}: "
                f"{(existing.slug, existing.original_name)!r} vs {(slug, original_name)!r}"
            )
        self._exposed_to_entry[entry.exposed_name] = entry
        self._pair_to_entry[(slug, original_name)] = entry
        return entry

    def resolve_to_original(self, exposed_name: str) -> tuple[str, str] | None:
        """Resolve an exposed tool name to `(server_slug, original_name)` if registered."""
        entry = self._exposed_to_entry.get(exposed_name)
        if entry is None:
            return None
        return (entry.slug, entry.original_name)

    def resolve_to_exposed(self, slug: str, original_name: str) -> str | None:
        """Resolve `(server_slug, original_name)` to its exposed tool name if registered."""
        entry = self._pair_to_entry.get((slug, original_name))
        if entry is None:
            return None
        return entry.exposed_name

    def get_entry(self, exposed_name: str) -> NamespacedToolName | None:
        """Return full mapping metadata for an exposed tool name, if registered."""
        return self._exposed_to_entry.get(exposed_name)

    def remove_server(self, slug: str) -> int:
        """Remove all registered mappings belonging to `slug`; return count removed."""
        pairs = [pair for pair in self._pair_to_entry if pair[0] == slug]
        for pair in pairs:
            entry = self._pair_to_entry.pop(pair)
            self._exposed_to_entry.pop(entry.exposed_name, None)
        return len(pairs)

    def entries(self) -> tuple[NamespacedToolName, ...]:
        """Return all currently registered tool mappings."""
        return tuple(self._exposed_to_entry.values())

    def load_entries(self, rows: Iterable[tuple[str, str, str]]) -> None:
        """Hydrate lookup mappings from persisted `(slug, original_name, exposed_name)` tuples."""
        for slug, original_name, expected_exposed in rows:
            entry = self.register(slug, original_name)
            if entry.exposed_name != expected_exposed:
                raise ValueError(
                    f"Persisted alias mismatch for {(slug, original_name)!r}: "
                    f"expected {entry.exposed_name!r}, got {expected_exposed!r}"
                )


def parse_namespaced_name(
    exposed_name: str,
    alias_table: ToolNameAliasTable | None = None,
) -> tuple[str, str] | None:
    """Resolve an exposed tool or prompt name back to `(server_slug, original_name)`."""
    if alias_table is not None:
        resolved = alias_table.resolve_to_original(exposed_name)
        if resolved is not None:
            return resolved
    if "__" not in exposed_name:
        return None
    slug, original = exposed_name.split("__", 1)
    if not original or not SLUG_RE.match(slug):
        return None
    return (slug, original)


def parse_namespaced_uri(uri: str) -> tuple[str, str] | None:
    """Resolve a namespaced URI `{scheme}://{slug}/{path}` back to `(server_slug, original_uri)`."""
    match = _URI_PATTERN.match(uri)
    if not match:
        return None
    protocol, rest = match.groups()
    if "/" not in rest:
        return None
    slug, path = rest.split("/", 1)
    if not SLUG_RE.match(slug):
        return None
    return (slug, f"{protocol}{path}")


class GatewayNamespaceTransform(Namespace):
    """FastMCP `Namespace` subclass enforcing `__` delimiters, clean URIs, and `>64`-char aliases.

    FastMCP's base `Namespace(prefix)` sets `_prefix = prefix` and `_name_prefix = f"{prefix}_"`.
    Passing `f"{slug}_"` to `AggregateProvider.add_provider` would leak a trailing underscore into
    resource URIs (`scheme://slug_/path`). Keeping `_prefix = slug` and setting
    `_name_prefix = f"{slug}__"` yields `{slug}__{name}` for tools/prompts and clean
    `{scheme}://{slug}/{path}` for resources, templates, and `ResourceLink`s.
    """

    def __init__(
        self,
        server_slug: str,
        alias_table: ToolNameAliasTable | None = None,
    ) -> None:
        validate_server_slug(server_slug)
        super().__init__(server_slug)
        self._name_prefix = f"{server_slug}__"
        self._alias_table = alias_table if alias_table is not None else ToolNameAliasTable()

    @property
    def server_slug(self) -> str:
        return self._prefix

    @property
    def alias_table(self) -> ToolNameAliasTable:
        return self._alias_table

    def __repr__(self) -> str:
        return f"GatewayNamespaceTransform({self._prefix!r})"

    async def list_tools(self, tools: Sequence[Tool]) -> Sequence[Tool]:
        """Prefix tool names with `{slug}__`, guard reserved names, and shorten `>64`-char names."""
        transformed: list[Tool] = []
        for tool in tools:
            entry = self._alias_table.register(self._prefix, tool.name)
            transformed.append(
                tool.model_copy(update={"name": entry.exposed_name})._with_result_transform(
                    self._transform_tool_result
                )
            )
        return transformed

    async def get_tool(
        self,
        name: str,
        call_next: GetToolNext,
        *,
        version: VersionSpec | None = None,
    ) -> Tool | None:
        """Resolve an exposed (possibly shortened) tool name back to the upstream tool."""
        resolved = self._alias_table.resolve_to_original(name)
        if resolved is not None:
            slug, original = resolved
            if slug != self._prefix:
                return None
        else:
            original = self._reverse_name(name)
            if original is None:
                return None
            validate_exposed_tool_name(original)
            validate_exposed_tool_name(name)

        tool = await call_next(original, version=version)
        if tool:
            return tool.model_copy(update={"name": name})._with_result_transform(
                self._transform_tool_result
            )
        return None
