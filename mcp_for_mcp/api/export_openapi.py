"""Deterministic OpenAPI 3.1 schema exporter and drift-check CLI."""

from __future__ import annotations

import argparse
import difflib
import json
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from mcp_for_mcp import __version__
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig

DEFAULT_OUTPUT_PATH = Path(__file__).resolve().parents[2] / "docs" / "openapi.json"
OPENAPI_TITLE = "MCP for MCP Admin API"


def build_openapi_schema() -> dict[str, Any]:
    """Generate the filtered OpenAPI schema from the wired gateway app."""
    with tempfile.TemporaryDirectory(prefix="mfm-openapi-") as tmp_dir:
        data_dir = Path(tmp_dir) / "data"
        cfg = EnvConfig(
            data_dir=data_dir,
            host="127.0.0.1",
            port=8765,
            master_key_file=data_dir / "master.key",
            env_file=data_dir / ".env",
            vault_backend="encrypted_file",
        )
        app = create_gateway_app(config=cfg)
        raw_schema = app.openapi()

    schema: dict[str, Any] = dict(raw_schema)
    info = dict(schema.get("info", {}))
    info["title"] = OPENAPI_TITLE
    info["version"] = __version__
    schema["info"] = info

    raw_paths = schema.get("paths", {})
    filtered_paths: dict[str, Any] = {}
    for path, spec in raw_paths.items():
        if path in ("/healthz", "/readyz") or path.startswith("/api/v1/"):
            filtered_paths[path] = spec
    schema["paths"] = filtered_paths
    return schema


def render_openapi_json(schema: dict[str, Any] | None = None) -> str:
    """Serialize the OpenAPI schema deterministically with trailing newline."""
    resolved = schema if schema is not None else build_openapi_schema()
    return json.dumps(resolved, indent=2, sort_keys=True) + "\n"


def check_openapi_snapshot(output_path: Path = DEFAULT_OUTPUT_PATH) -> tuple[bool, str]:
    """Compare ``output_path`` against the live generated OpenAPI schema."""
    expected = render_openapi_json()
    if not output_path.exists():
        return False, f"OpenAPI snapshot missing: {output_path}"

    actual = output_path.read_text(encoding="utf-8")
    if actual == expected:
        return True, f"OpenAPI snapshot up to date: {output_path}"

    diff_lines = list(
        difflib.unified_diff(
            actual.splitlines(keepends=True),
            expected.splitlines(keepends=True),
            fromfile=str(output_path),
            tofile="<generated>",
            n=3,
        )
    )
    preview = "".join(diff_lines[:80])
    if len(diff_lines) > 80:
        preview += f"\n... ({len(diff_lines) - 80} more diff lines omitted)\n"
    return False, f"OpenAPI snapshot drift detected in {output_path}:\n{preview}"


def write_openapi_snapshot(output_path: Path = DEFAULT_OUTPUT_PATH) -> Path:
    """Write the deterministic OpenAPI snapshot to ``output_path``."""
    rendered = render_openapi_json()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(rendered, encoding="utf-8")
    return output_path


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint for ``python -m mcp_for_mcp.api.export_openapi``."""
    parser = argparse.ArgumentParser(
        prog="python -m mcp_for_mcp.api.export_openapi",
        description="Export or drift-check docs/openapi.json from create_gateway_app().openapi().",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit non-zero if committed snapshot differs from live schema without writing.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT_PATH,
        help=f"Target OpenAPI JSON path (default: {DEFAULT_OUTPUT_PATH}).",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.check:
        ok, message = check_openapi_snapshot(args.output)
        stream = sys.stdout if ok else sys.stderr
        print(message, file=stream)
        return 0 if ok else 1

    written = write_openapi_snapshot(args.output)
    print(f"Wrote OpenAPI snapshot: {written}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
