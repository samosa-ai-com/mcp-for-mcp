"""Config importers for external MCP client formats."""

from __future__ import annotations

from mcp_for_mcp.importers.local_scan import (
    LocalConfigSource,
    ScanRootsConfig,
    default_scan_roots,
    find_allowlisted_source,
    scan_local_configs,
)
from mcp_for_mcp.importers.parsers import (
    ConfigParseError,
    ImporterFormat,
    ParseResult,
    ServerSpecDraft,
    normalize_slug,
    parse_config_content,
)
from mcp_for_mcp.importers.secret_detector import (
    DetectedSecretCandidate,
    SecretDetectionResult,
    build_secret_name,
    detect_and_rewrite_secrets,
    mask_secret_preview,
)

__all__ = [
    "ConfigParseError",
    "DetectedSecretCandidate",
    "ImporterFormat",
    "LocalConfigSource",
    "ParseResult",
    "ScanRootsConfig",
    "SecretDetectionResult",
    "ServerSpecDraft",
    "build_secret_name",
    "default_scan_roots",
    "detect_and_rewrite_secrets",
    "find_allowlisted_source",
    "mask_secret_preview",
    "normalize_slug",
    "parse_config_content",
    "scan_local_configs",
]
