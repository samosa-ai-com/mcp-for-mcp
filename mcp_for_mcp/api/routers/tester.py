"""4-Stage Live Connection Tester router (`POST /api/v1/servers/test`)."""

from __future__ import annotations

import json
import shutil
import time
from contextlib import suppress
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit, urlunsplit

import anyio
from fastapi import APIRouter, Request
from fastmcp.client import Client
from fastmcp.client.transports import SSETransport, StdioTransport, StreamableHttpTransport
from pydantic import BaseModel, Field

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_redactor,
    get_vault_resolver,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.db.repositories import UpstreamServerRepository, UpstreamTransport
from mcp_for_mcp.engine.audit_middleware import _TOKEN_VALUE_RE
from mcp_for_mcp.engine.namespace import (
    ReservedToolNameError,
    format_namespaced_tool_name,
    validate_server_slug,
)
from mcp_for_mcp.engine.transports import UpstreamSpec, _validate_http_url, build_upstream_transport
from mcp_for_mcp.supervisor.env_sanitizer import sanitize_child_env, validate_argv
from mcp_for_mcp.supervisor.stderr_buffer import StderrPipeCapture, StderrRingBuffer
from mcp_for_mcp.vault.redactor import REDACTED, SecretRedactor

router = APIRouter(prefix="/servers", tags=["servers"])

_MAX_DIAGNOSTIC_LINES = 200
_MAX_DIAGNOSTIC_CHARS = 16_384
_TRUNCATION_SUFFIX = "...[truncated]"

StageName = Literal["resolve", "connect", "initialize", "discover"]
StageStatus = Literal["passed", "failed", "skipped"]


class ServerTestRequestDTO(BaseModel):
    server_id: str | None = None
    slug: str | None = None
    transport: UpstreamTransport | None = None
    command: str | None = None
    args: list[str] | None = None
    cwd: str | None = None
    env_refs: dict[str, str] | None = None
    url: str | None = None
    headers_refs: dict[str, str] | None = None
    accept_encoding_identity: bool | None = None
    timeout_s: int = Field(default=20, ge=1, le=120)
    try_upgrade_streamable_http: bool = False


class TestStageDTO(BaseModel):
    stage: StageName
    status: StageStatus
    duration_ms: int
    summary: str
    detail: dict[str, Any] = Field(default_factory=dict)
    error: str | None = None
    diagnostics: list[str] = Field(default_factory=list)


class DiscoveredToolPreviewDTO(BaseModel):
    original_name: str
    exposed_name: str
    is_aliased: bool
    description: str | None = None
    input_schema: dict[str, Any] = Field(default_factory=dict)
    annotations: dict[str, Any] | None = None


class DiscoveredResourcePreviewDTO(BaseModel):
    original_uri: str
    name: str
    title: str | None = None
    description: str | None = None
    mime_type: str | None = None
    is_template: bool = False


class DiscoveredPromptPreviewDTO(BaseModel):
    original_name: str
    exposed_name: str
    title: str | None = None
    description: str | None = None
    arguments: list[dict[str, Any]] = Field(default_factory=list)


class DiscoveredCatalogPreviewDTO(BaseModel):
    tools: list[DiscoveredToolPreviewDTO] = Field(default_factory=list)
    resources: list[DiscoveredResourcePreviewDTO] = Field(default_factory=list)
    prompts: list[DiscoveredPromptPreviewDTO] = Field(default_factory=list)


class ServerTestResponseDTO(BaseModel):
    ok: bool
    total_duration_ms: int
    transport_tested: Literal["stdio", "streamable_http", "sse"]
    stages: list[TestStageDTO]
    discovered: DiscoveredCatalogPreviewDTO | None = None


def _scrub_text(text: str, redactor: SecretRedactor) -> str:
    return redactor.scrub_str(_TOKEN_VALUE_RE.sub(REDACTED, text))


def _scrub_value(value: Any, redactor: SecretRedactor) -> Any:
    if isinstance(value, str):
        return _scrub_text(value, redactor)
    if isinstance(value, dict):
        return {str(k): _scrub_value(v, redactor) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrub_value(v, redactor) for v in value]
    return value


def _bound_diagnostics(lines: list[str], redactor: SecretRedactor) -> list[str]:
    bounded: list[str] = []
    total_chars = 0
    truncated = False
    for raw in lines[:_MAX_DIAGNOSTIC_LINES]:
        clean = _scrub_text(raw, redactor)
        if total_chars + len(clean) > _MAX_DIAGNOSTIC_CHARS:
            remaining = _MAX_DIAGNOSTIC_CHARS - total_chars
            if remaining > len(_TRUNCATION_SUFFIX):
                bounded.append(clean[: remaining - len(_TRUNCATION_SUFFIX)] + _TRUNCATION_SUFFIX)
            else:
                bounded.append(_TRUNCATION_SUFFIX)
            truncated = True
            break
        bounded.append(clean)
        total_chars += len(clean)
    if not truncated and len(lines) > _MAX_DIAGNOSTIC_LINES:
        bounded.append(_TRUNCATION_SUFFIX)
    return bounded


def _redact_url_for_display(url: str, redactor: SecretRedactor) -> str:
    parts = urlsplit(url)
    clean_netloc = parts.hostname or ""
    if parts.port is not None:
        clean_netloc = f"{clean_netloc}:{parts.port}"
    redacted_url = urlunsplit((parts.scheme, clean_netloc, parts.path, "", ""))
    return _scrub_text(redacted_url, redactor)


def _count_refs(mapping: dict[str, str]) -> tuple[int, int]:
    secrets_count = 0
    env_count = 0
    for val in mapping.values():
        if "${secret:" in val or val.startswith("secret:"):
            secrets_count += 1
        if "${env:" in val or val.startswith("env:"):
            env_count += 1
    return secrets_count, env_count


def _skipped_stage(stage: StageName) -> TestStageDTO:
    return TestStageDTO(
        stage=stage,
        status="skipped",
        duration_ms=0,
        summary="Skipped due to earlier stage failure",
        detail={},
        error=None,
        diagnostics=[],
    )


def _elapsed_ms(start_ns: int) -> int:
    return max(0, int((time.monotonic_ns() - start_ns) / 1_000_000))


def _model_to_dict(obj: Any) -> dict[str, Any] | None:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj
    if hasattr(obj, "model_dump"):
        dumped = obj.model_dump(mode="json", exclude_none=True)
        return dumped if isinstance(dumped, dict) else None
    return None


@router.post(
    "/test",
    operation_id="test_upstream_server",
    response_model=ServerTestResponseDTO,
)
async def test_server_connection(
    request: Request,
    body: ServerTestRequestDTO,
    _admin: AdminAuthDep,
) -> ServerTestResponseDTO:
    """Run an isolated 4-stage live connection test (resolve/connect/initialize/discover)."""
    conn = get_db_conn(request)
    redactor = get_redactor(request)
    vault_resolver = get_vault_resolver(request)

    saved_server = None
    if body.server_id is not None:
        saved_server = await UpstreamServerRepository(conn).get_by_id(body.server_id)
        if saved_server is None:
            raise ApiError(404, "NOT_FOUND", f"Server {body.server_id!r} not found")

    if saved_server is not None:
        slug = body.slug if body.slug is not None else saved_server.slug
        transport_val = (
            body.transport.value if body.transport is not None else saved_server.transport.value
        )
        command = body.command if body.command is not None else saved_server.command
        args = body.args if body.args is not None else json.loads(saved_server.args_json)
        cwd = body.cwd if body.cwd is not None else saved_server.cwd
        env_refs = (
            body.env_refs if body.env_refs is not None else json.loads(saved_server.env_refs_json)
        )
        url = body.url if body.url is not None else saved_server.url
        headers_refs = (
            body.headers_refs
            if body.headers_refs is not None
            else json.loads(saved_server.headers_refs_json)
        )
        accept_encoding_identity = (
            body.accept_encoding_identity
            if body.accept_encoding_identity is not None
            else saved_server.accept_encoding_identity
        )
    else:
        if body.transport is None:
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                "transport is required when server_id is omitted",
                details={"field": "transport"},
            )
        slug = body.slug or "test-preview"
        transport_val = body.transport.value
        command = body.command
        args = body.args if body.args is not None else []
        cwd = body.cwd
        env_refs = body.env_refs if body.env_refs is not None else {}
        url = body.url
        headers_refs = body.headers_refs if body.headers_refs is not None else {}
        accept_encoding_identity = bool(body.accept_encoding_identity or False)

    try:
        slug = validate_server_slug(slug)
    except ValueError as exc:
        raise ApiError(400, "VALIDATION_ERROR", str(exc), details={"field": "slug"}) from exc

    transport_tested: Literal["stdio", "streamable_http", "sse"]
    if transport_val == "stdio":
        transport_tested = "stdio"
    elif transport_val == "streamable_http":
        transport_tested = "streamable_http"
    else:
        transport_tested = "sse"

    if body.try_upgrade_streamable_http and transport_tested == "sse":
        transport_tested = "streamable_http"
        if url and url.rstrip("/").endswith("/sse"):
            stripped = url.rstrip("/")
            url = stripped[:-4] + "/mcp"

    overall_start_ns = time.monotonic_ns()
    stages: list[TestStageDTO] = []

    # --- Stage 1: resolve ---
    s1_start = time.monotonic_ns()
    resolved_binary: str | None = None
    cwd_verified: bool | None = None
    resolved_env: dict[str, str] = {}
    resolved_headers: dict[str, str] = {}
    secrets_resolved_count = 0
    env_vars_resolved_count = 0
    validated_url: str | None = None
    validated_argv: list[str] = []

    try:
        if transport_tested == "stdio":
            validated_argv = validate_argv(command, args)
            resolved_binary = shutil.which(validated_argv[0])
            if resolved_binary is None:
                raise ValueError(f"Executable not found on PATH: {validated_argv[0]!r}")
            if cwd is not None:
                cwd_verified = Path(cwd).is_dir()
                if not cwd_verified:
                    raise ValueError(f"Working directory does not exist: {cwd!r}")
            secrets_resolved_count, env_vars_resolved_count = _count_refs(env_refs)
            resolved_env = sanitize_child_env(
                env_refs,
                resolver=vault_resolver,
                redactor=redactor,
            )
            summary = f"{validated_argv[0]} found at {resolved_binary}"
            if secrets_resolved_count:
                summary += f"; {secrets_resolved_count} secret(s) resolved"
        else:
            validated_url = _validate_http_url(url, transport_tested)
            secrets_resolved_count, env_vars_resolved_count = _count_refs(headers_refs)
            resolved_headers = vault_resolver.resolve_mapping(headers_refs)
            for k, v in headers_refs.items():
                if "${secret:" in v or v.startswith("secret:"):
                    redactor.register(resolved_headers[k])
            summary = f"Resolved {transport_tested} endpoint"
            if secrets_resolved_count:
                summary += f"; {secrets_resolved_count} secret(s) resolved"

        stages.append(
            TestStageDTO(
                stage="resolve",
                status="passed",
                duration_ms=_elapsed_ms(s1_start),
                summary=_scrub_text(summary, redactor),
                detail=_scrub_value(
                    {
                        "resolved_binary": resolved_binary,
                        "secrets_resolved_count": secrets_resolved_count,
                        "env_vars_resolved_count": env_vars_resolved_count,
                        "cwd_verified": cwd_verified,
                    },
                    redactor,
                ),
            )
        )
    except Exception as exc:
        err_msg = _scrub_text(str(exc) or type(exc).__name__, redactor)
        stages.append(
            TestStageDTO(
                stage="resolve",
                status="failed",
                duration_ms=_elapsed_ms(s1_start),
                summary=f"Resolve failed: {err_msg}",
                detail={
                    "resolved_binary": resolved_binary,
                    "secrets_resolved_count": secrets_resolved_count,
                    "env_vars_resolved_count": env_vars_resolved_count,
                    "cwd_verified": cwd_verified,
                },
                error=err_msg,
                diagnostics=[err_msg],
            )
        )
        stages.extend(
            [_skipped_stage("connect"), _skipped_stage("initialize"), _skipped_stage("discover")]
        )
        return ServerTestResponseDTO(
            ok=False,
            total_duration_ms=_elapsed_ms(overall_start_ns),
            transport_tested=transport_tested,
            stages=stages,
            discovered=None,
        )

    # --- Stages 2-4 with guaranteed shielded teardown ---
    stderr_buf = StderrRingBuffer(slug, redactor=redactor)
    stderr_capture: StderrPipeCapture | None = None
    client_transport: StdioTransport | StreamableHttpTransport | SSETransport | None = None
    client: Client[Any] | None = None
    entered_client = False

    try:
        # Stage 2: connect
        s2_start = time.monotonic_ns()
        try:
            if transport_tested == "stdio":
                stderr_capture = StderrPipeCapture(stderr_buf)
                client_transport = StdioTransport(
                    command=validated_argv[0],
                    args=validated_argv[1:],
                    env=resolved_env or None,
                    cwd=cwd,
                    keep_alive=False,
                    log_file=stderr_capture.write_file,
                )
                endpoint_str = " ".join(validated_argv)
                connect_summary = "Spawned stdio subprocess"
            else:
                spec = UpstreamSpec(
                    slug=slug,
                    transport=transport_tested,
                    url=validated_url,
                    headers=resolved_headers,
                    accept_encoding_identity=accept_encoding_identity,
                    request_timeout_s=body.timeout_s,
                    keep_alive=False,
                )
                client_transport = build_upstream_transport(spec)
                endpoint_str = _redact_url_for_display(validated_url or "", redactor)
                connect_summary = f"Connected {transport_tested} transport"

            client = Client(
                client_transport,
                timeout=float(body.timeout_s),
                init_timeout=float(body.timeout_s),
                auto_initialize=False,
                mode="legacy",
                keep_alive=False,
            )
            with anyio.fail_after(float(body.timeout_s)):
                await client.__aenter__()
            entered_client = True

            stages.append(
                TestStageDTO(
                    stage="connect",
                    status="passed",
                    duration_ms=_elapsed_ms(s2_start),
                    summary=_scrub_text(connect_summary, redactor),
                    detail=_scrub_value(
                        {"transport": transport_tested, "endpoint": endpoint_str},
                        redactor,
                    ),
                    diagnostics=_bound_diagnostics(stderr_buf.lines(), redactor),
                )
            )
        except Exception as exc:
            err_msg = _scrub_text(str(exc) or type(exc).__name__, redactor)
            diag_lines = stderr_buf.lines()
            if not diag_lines:
                diag_lines = [err_msg]
            stages.append(
                TestStageDTO(
                    stage="connect",
                    status="failed",
                    duration_ms=_elapsed_ms(s2_start),
                    summary=f"Connect failed: {err_msg}",
                    detail={"transport": transport_tested},
                    error=err_msg,
                    diagnostics=_bound_diagnostics(diag_lines, redactor),
                )
            )
            stages.extend([_skipped_stage("initialize"), _skipped_stage("discover")])
            return ServerTestResponseDTO(
                ok=False,
                total_duration_ms=_elapsed_ms(overall_start_ns),
                transport_tested=transport_tested,
                stages=stages,
                discovered=None,
            )

        # Stage 3: initialize
        s3_start = time.monotonic_ns()
        try:
            with anyio.fail_after(float(body.timeout_s)):
                await client.initialize(timeout=float(body.timeout_s))

            init_res = client.initialize_result
            if init_res is not None:
                protocol_version = getattr(init_res, "protocol_version", None)
                s_info = getattr(init_res, "server_info", None)
                caps = getattr(init_res, "capabilities", None)
            else:
                protocol_version = getattr(client, "protocol_version", None)
                s_info = getattr(client, "server_info", None)
                caps = getattr(client, "server_capabilities", None)

            server_name = getattr(s_info, "name", None) if s_info is not None else None
            server_version = getattr(s_info, "version", None) if s_info is not None else None
            cap_dict = {
                "tools": bool(getattr(caps, "tools", None) is not None)
                if caps is not None
                else False,
                "resources": bool(getattr(caps, "resources", None) is not None)
                if caps is not None
                else False,
                "prompts": bool(getattr(caps, "prompts", None) is not None)
                if caps is not None
                else False,
                "logging": bool(getattr(caps, "logging", None) is not None)
                if caps is not None
                else False,
            }
            init_summary = (
                f"Initialized {server_name or slug}"
                + (f" v{server_version}" if server_version else "")
                + (f" (protocol {protocol_version})" if protocol_version else "")
            )
            stages.append(
                TestStageDTO(
                    stage="initialize",
                    status="passed",
                    duration_ms=_elapsed_ms(s3_start),
                    summary=_scrub_text(init_summary, redactor),
                    detail=_scrub_value(
                        {
                            "protocol_version": protocol_version,
                            "server_info": {
                                "name": server_name,
                                "version": server_version,
                            },
                            "capabilities": cap_dict,
                        },
                        redactor,
                    ),
                    diagnostics=_bound_diagnostics(stderr_buf.lines(), redactor),
                )
            )
        except Exception as exc:
            err_msg = _scrub_text(str(exc) or type(exc).__name__, redactor)
            diag_lines = stderr_buf.lines()
            if not diag_lines:
                diag_lines = [err_msg]
            stages.append(
                TestStageDTO(
                    stage="initialize",
                    status="failed",
                    duration_ms=_elapsed_ms(s3_start),
                    summary=f"Initialize failed: {err_msg}",
                    detail={},
                    error=err_msg,
                    diagnostics=_bound_diagnostics(diag_lines, redactor),
                )
            )
            stages.append(_skipped_stage("discover"))
            return ServerTestResponseDTO(
                ok=False,
                total_duration_ms=_elapsed_ms(overall_start_ns),
                transport_tested=transport_tested,
                stages=stages,
                discovered=None,
            )

        # Stage 4: discover
        s4_start = time.monotonic_ns()
        warnings: list[str] = []
        discovered_tools: list[DiscoveredToolPreviewDTO] = []
        discovered_resources: list[DiscoveredResourcePreviewDTO] = []
        discovered_prompts: list[DiscoveredPromptPreviewDTO] = []
        aliased_tools_count = 0
        reserved_name_conflicts: list[str] = []
        templates_count = 0

        try:
            with anyio.fail_after(float(body.timeout_s)):
                raw_tools = await client.list_tools()

            for tool in raw_tools:
                orig_name = str(getattr(tool, "name", ""))
                try:
                    ns = format_namespaced_tool_name(slug, orig_name)
                    exposed_name = ns.exposed_name
                    is_aliased = ns.is_aliased
                    if is_aliased:
                        aliased_tools_count += 1
                except ReservedToolNameError:
                    reserved_name_conflicts.append(orig_name)
                    exposed_name = f"{slug}__{orig_name}"
                    is_aliased = False

                input_schema = getattr(tool, "input_schema", None)
                if not isinstance(input_schema, dict):
                    input_schema = {}
                annotations = _model_to_dict(getattr(tool, "annotations", None))
                desc = getattr(tool, "description", None)
                discovered_tools.append(
                    DiscoveredToolPreviewDTO(
                        original_name=orig_name,
                        exposed_name=exposed_name,
                        is_aliased=is_aliased,
                        description=_scrub_text(desc, redactor) if isinstance(desc, str) else None,
                        input_schema=_scrub_value(input_schema, redactor),
                        annotations=_scrub_value(annotations, redactor),
                    )
                )

            try:
                with anyio.fail_after(float(body.timeout_s)):
                    raw_resources = await client.list_resources()
                for res in raw_resources:
                    desc = getattr(res, "description", None)
                    discovered_resources.append(
                        DiscoveredResourcePreviewDTO(
                            original_uri=str(getattr(res, "uri", "")),
                            name=_scrub_text(str(getattr(res, "name", "")), redactor),
                            title=getattr(res, "title", None),
                            description=_scrub_text(desc, redactor)
                            if isinstance(desc, str)
                            else None,
                            mime_type=getattr(res, "mime_type", None),
                            is_template=False,
                        )
                    )
            except Exception as res_exc:
                warnings.append(f"resources/list warning: {res_exc}")

            try:
                with anyio.fail_after(float(body.timeout_s)):
                    raw_templates = await client.list_resource_templates()
                templates_count = len(raw_templates)
                for tmpl in raw_templates:
                    desc = getattr(tmpl, "description", None)
                    discovered_resources.append(
                        DiscoveredResourcePreviewDTO(
                            original_uri=str(getattr(tmpl, "uri_template", "")),
                            name=_scrub_text(str(getattr(tmpl, "name", "")), redactor),
                            title=getattr(tmpl, "title", None),
                            description=_scrub_text(desc, redactor)
                            if isinstance(desc, str)
                            else None,
                            mime_type=getattr(tmpl, "mime_type", None),
                            is_template=True,
                        )
                    )
            except Exception as tmpl_exc:
                warnings.append(f"resources/templates/list warning: {tmpl_exc}")

            try:
                with anyio.fail_after(float(body.timeout_s)):
                    raw_prompts = await client.list_prompts()
                for pr in raw_prompts:
                    orig_p = str(getattr(pr, "name", ""))
                    raw_args = getattr(pr, "arguments", None) or []
                    parsed_args = [_model_to_dict(a) or {} for a in raw_args]
                    desc = getattr(pr, "description", None)
                    discovered_prompts.append(
                        DiscoveredPromptPreviewDTO(
                            original_name=orig_p,
                            exposed_name=f"{slug}__{orig_p}",
                            title=getattr(pr, "title", None),
                            description=_scrub_text(desc, redactor)
                            if isinstance(desc, str)
                            else None,
                            arguments=_scrub_value(parsed_args, redactor),
                        )
                    )
            except Exception as pr_exc:
                warnings.append(f"prompts/list warning: {pr_exc}")

            diag_all = stderr_buf.lines() + warnings
            stages.append(
                TestStageDTO(
                    stage="discover",
                    status="passed",
                    duration_ms=_elapsed_ms(s4_start),
                    summary=(
                        f"Discovered {len(discovered_tools)} tools, "
                        f"{len(discovered_resources)} resources, {len(discovered_prompts)} prompts"
                    ),
                    detail={
                        "tools_count": len(discovered_tools),
                        "resources_count": len(discovered_resources) - templates_count,
                        "resource_templates_count": templates_count,
                        "prompts_count": len(discovered_prompts),
                        "aliased_tools_count": aliased_tools_count,
                        "reserved_name_conflicts": reserved_name_conflicts,
                    },
                    diagnostics=_bound_diagnostics(diag_all, redactor),
                )
            )
            return ServerTestResponseDTO(
                ok=True,
                total_duration_ms=_elapsed_ms(overall_start_ns),
                transport_tested=transport_tested,
                stages=stages,
                discovered=DiscoveredCatalogPreviewDTO(
                    tools=discovered_tools,
                    resources=discovered_resources,
                    prompts=discovered_prompts,
                ),
            )
        except Exception as exc:
            err_msg = _scrub_text(str(exc) or type(exc).__name__, redactor)
            diag_lines = stderr_buf.lines() + warnings + [err_msg]
            stages.append(
                TestStageDTO(
                    stage="discover",
                    status="failed",
                    duration_ms=_elapsed_ms(s4_start),
                    summary=f"Discover failed: {err_msg}",
                    detail={},
                    error=err_msg,
                    diagnostics=_bound_diagnostics(diag_lines, redactor),
                )
            )
            return ServerTestResponseDTO(
                ok=False,
                total_duration_ms=_elapsed_ms(overall_start_ns),
                transport_tested=transport_tested,
                stages=stages,
                discovered=None,
            )
    finally:
        with anyio.CancelScope(shield=True):
            if client is not None:
                if entered_client:
                    with suppress(Exception):
                        await client.__aexit__(None, None, None)
                with suppress(Exception):
                    await client._disconnect(force=True)
            if client_transport is not None and hasattr(client_transport, "close"):
                with suppress(Exception):
                    await client_transport.close()
            if stderr_capture is not None:
                with suppress(Exception):
                    stderr_capture.close()
