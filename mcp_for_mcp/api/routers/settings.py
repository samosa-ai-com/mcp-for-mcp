"""Settings & Network Discovery API router (`/api/v1/settings`)."""

from __future__ import annotations

import ipaddress
import json
import os
import socket
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Request

from mcp_for_mcp import __version__
from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_admin_auth_service,
    get_db_conn,
    get_env_config,
    get_pool,
    get_security_policy_ref,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.schemas import (
    GatewayUrlCandidateDTO,
    NetworkInfoDTO,
    SettingsPatchRequest,
    SettingsResponseDTO,
)
from mcp_for_mcp.db.repositories import AppSettings, AppSettingsRepository
from mcp_for_mcp.http.security import (
    SecurityPolicy,
    _normalize_origin,
    detect_lan_hosts,
    extract_host_parts,
    parse_json_string_list,
    validate_bind_config,
)

router = APIRouter(prefix="/settings", tags=["settings"])


def _safe_parse_str_list(raw_json: str) -> list[str]:
    try:
        return list(parse_json_string_list(raw_json))
    except (json.JSONDecodeError, ValueError):
        return []


def _validate_allowed_host_entry(entry: str) -> str:
    cleaned = entry.strip()
    if not cleaned:
        raise ApiError(400, "VALIDATION_ERROR", "allowed_hosts entries must not be empty")
    if cleaned == "*":
        return cleaned
    try:
        ipaddress.IPv6Address(cleaned)
        return cleaned
    except ValueError:
        pass
    if extract_host_parts(cleaned) is None:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            f"Invalid allowed_hosts entry: {entry!r}",
            details={"field": "allowed_hosts"},
        )
    return cleaned


def _validate_allowed_origin_entry(entry: str) -> str:
    cleaned = entry.strip()
    if not cleaned:
        raise ApiError(400, "VALIDATION_ERROR", "allowed_origins entries must not be empty")
    if cleaned == "*":
        return cleaned
    if _normalize_origin(cleaned) is None:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            f"Invalid allowed_origins entry (expected http:// or https:// origin): {entry!r}",
            details={"field": "allowed_origins"},
        )
    return cleaned


def _build_network_info(
    request: Request,
    settings: AppSettings,
    *,
    password_set: bool,
) -> NetworkInfoDTO:
    env_cfg = get_env_config(request)
    effective_bind_host = str(getattr(request.app.state, "bind_host", "127.0.0.1"))
    effective_bind_port = int(getattr(request.app.state, "bind_port", 8765))
    raw_scheme = str(getattr(request.app.state, "effective_scheme", "http"))
    effective_scheme: Literal["http", "https"] = "https" if raw_scheme == "https" else "http"
    effective_cert = getattr(request.app.state, "effective_tls_cert_path", None)
    effective_key = getattr(request.app.state, "effective_tls_key_path", None)

    try:
        raw_hostname = socket.gethostname().strip()
    except OSError:
        raw_hostname = ""
    detected_hostname = raw_hostname or None

    detected_hosts = detect_lan_hosts()
    detected_lan_ips: list[str] = []
    detected_mdns_host: str | None = None

    for h in detected_hosts:
        if h.endswith(".local") and detected_mdns_host is None:
            detected_mdns_host = h
            continue
        try:
            addr = ipaddress.ip_address(h)
            if not addr.is_loopback:
                detected_lan_ips.append(str(addr))
        except ValueError:
            continue

    if detected_mdns_host is None and detected_hostname and "." not in detected_hostname:
        detected_mdns_host = f"{detected_hostname.lower()}.local"

    candidate_urls: list[GatewayUrlCandidateDTO] = [
        GatewayUrlCandidateDTO(
            label="Localhost (127.0.0.1)",
            url=f"{effective_scheme}://127.0.0.1:{effective_bind_port}",
            kind="https" if effective_scheme == "https" else "loopback",
        )
    ]
    for ip_str in detected_lan_ips:
        host_fmt = f"[{ip_str}]" if ":" in ip_str else ip_str
        candidate_urls.append(
            GatewayUrlCandidateDTO(
                label=f"LAN IP ({ip_str})",
                url=f"{effective_scheme}://{host_fmt}:{effective_bind_port}",
                kind="https" if effective_scheme == "https" else "lan_ip",
            )
        )
    if detected_mdns_host is not None:
        candidate_urls.append(
            GatewayUrlCandidateDTO(
                label=f"mDNS ({detected_mdns_host})",
                url=f"{effective_scheme}://{detected_mdns_host}:{effective_bind_port}",
                kind="https" if effective_scheme == "https" else "mdns",
            )
        )

    restart_required = (
        settings.bind_host != effective_bind_host
        or settings.bind_port != effective_bind_port
        or settings.tls_enabled != (effective_scheme == "https")
        or settings.tls_cert_path != effective_cert
        or settings.tls_key_path != effective_key
    )

    return NetworkInfoDTO(
        effective_bind_host=effective_bind_host,
        effective_bind_port=effective_bind_port,
        effective_scheme=effective_scheme,
        detected_lan_ips=detected_lan_ips,
        detected_hostname=detected_hostname,
        detected_mdns_host=detected_mdns_host,
        candidate_urls=candidate_urls,
        restart_required=restart_required,
        password_set=password_set,
        version=__version__,
        data_dir=str(env_cfg.data_dir),
        in_container=env_cfg.in_container,
    )


def _to_settings_response(
    request: Request,
    settings: AppSettings,
    *,
    password_set: bool,
) -> SettingsResponseDTO:
    return SettingsResponseDTO(
        setup_completed=settings.setup_completed,
        bind_host=settings.bind_host,
        bind_port=settings.bind_port,
        lan_mode_enabled=settings.lan_mode_enabled,
        allowed_hosts=_safe_parse_str_list(settings.allowed_hosts_json),
        allowed_origins=_safe_parse_str_list(settings.allowed_origins_json),
        tls_enabled=settings.tls_enabled,
        tls_cert_path=settings.tls_cert_path,
        tls_key_path=settings.tls_key_path,
        admin_session_ttl_hours=settings.admin_session_ttl_hours,
        global_max_sessions=settings.global_max_sessions,
        idle_session_timeout_s=settings.idle_session_timeout_s,
        audit_retention_days=settings.audit_retention_days,
        audit_max_rows=settings.audit_max_rows,
        update_check_enabled=settings.update_check_enabled,
        theme_preference=settings.theme_preference,
        updated_at=settings.updated_at,
        network_info=_build_network_info(request, settings, password_set=password_set),
    )


@router.get(
    "",
    operation_id="get_settings",
    response_model=SettingsResponseDTO,
)
async def get_settings(
    request: Request,
    _principal: AdminAuthDep,
) -> SettingsResponseDTO:
    conn = get_db_conn(request)
    settings = await AppSettingsRepository(conn).get()
    has_password = await get_admin_auth_service(request).has_password()
    return _to_settings_response(request, settings, password_set=has_password)


@router.patch(
    "",
    operation_id="update_settings",
    response_model=SettingsResponseDTO,
)
async def patch_settings(
    request: Request,
    body: SettingsPatchRequest,
    _principal: AdminAuthDep,
) -> SettingsResponseDTO:
    conn = get_db_conn(request)
    repo = AppSettingsRepository(conn)
    current = await repo.get()
    has_password = await get_admin_auth_service(request).has_password()

    updates: dict[str, Any] = body.model_dump(exclude_unset=True)

    next_lan_mode = updates.get("lan_mode_enabled", current.lan_mode_enabled)
    if "bind_host" in updates and updates["bind_host"] is not None:
        next_bind_host = str(updates["bind_host"]).strip()
        updates["bind_host"] = next_bind_host
    elif "lan_mode_enabled" in updates and updates["lan_mode_enabled"] != current.lan_mode_enabled:
        next_bind_host = "0.0.0.0" if next_lan_mode else "127.0.0.1"
        updates["bind_host"] = next_bind_host
    else:
        next_bind_host = current.bind_host

    validate_bind_config(
        bind_host=next_bind_host,
        lan_mode_enabled=bool(next_lan_mode),
        admin_password_set=has_password,
    )

    next_tls_enabled = (
        bool(updates["tls_enabled"]) if "tls_enabled" in updates else current.tls_enabled
    )
    next_cert_path = updates.get("tls_cert_path", current.tls_cert_path)
    next_key_path = updates.get("tls_key_path", current.tls_key_path)
    if next_tls_enabled:
        for field_name, path_val in (
            ("tls_cert_path", next_cert_path),
            ("tls_key_path", next_key_path),
        ):
            if not path_val or not str(path_val).strip():
                raise ApiError(
                    400,
                    "VALIDATION_ERROR",
                    f"{field_name} is required when tls_enabled is true",
                    details={"field": field_name},
                )
            p = Path(str(path_val))
            if not p.is_file() or not os.access(p, os.R_OK):
                raise ApiError(
                    400,
                    "VALIDATION_ERROR",
                    f"{field_name} must point to an existing readable file",
                    details={"field": field_name},
                )

    if "allowed_hosts" in updates:
        raw_hosts = updates.pop("allowed_hosts")
        if raw_hosts is None:
            raise ApiError(400, "VALIDATION_ERROR", "allowed_hosts must not be null")
        cleaned_hosts = [_validate_allowed_host_entry(h) for h in raw_hosts]
        updates["allowed_hosts_json"] = json.dumps(cleaned_hosts)

    if "allowed_origins" in updates:
        raw_origins = updates.pop("allowed_origins")
        if raw_origins is None:
            raise ApiError(400, "VALIDATION_ERROR", "allowed_origins must not be null")
        cleaned_origins = [_validate_allowed_origin_entry(o) for o in raw_origins]
        updates["allowed_origins_json"] = json.dumps(cleaned_origins)

    updated = await repo.update(**updates) if updates else current

    # Immediate live updates (zero restart).
    sec_ref = get_security_policy_ref(request)
    if sec_ref is not None:
        sec_ref.policy = SecurityPolicy.from_settings(updated)

    pool = get_pool(request)
    if pool is not None:
        if hasattr(pool, "_global_cap"):
            pool._global_cap = updated.global_max_sessions
        if hasattr(pool, "_idle_timeout_s"):
            pool._idle_timeout_s = float(updated.idle_session_timeout_s)

    return _to_settings_response(request, updated, password_set=has_password)
