"""Pydantic v2 DTOs for the Admin Control Plane API."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from mcp_for_mcp.db.repositories import (
    AdminSessionType,
    CapabilityType,
    ClientType,
    DiscoveryMode,
    OsHint,
    RestartPolicy,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    ThemePreference,
    UpstreamHealthState,
    UpstreamTransport,
    VaultBackend,
)


class ApiModel(BaseModel):
    """Base schema for `/api/v1/*` request and response DTOs."""

    model_config = ConfigDict(from_attributes=True)


# ---------------------------------------------------------------------------
# Auth & Admin Sessions
# ---------------------------------------------------------------------------


class AdminSessionSummaryDTO(ApiModel):
    id: str
    session_type: AdminSessionType
    label: str
    token_prefix: str
    expires_at: str | None
    revoked_at: str | None
    last_used_at: str | None
    last_ip: str | None
    user_agent: str | None
    created_at: str
    status: Literal["active", "expired", "revoked"]
    is_current: bool = False


class AuthStatusResponse(ApiModel):
    setup_completed: bool
    password_set: bool
    password_updated_at: str | None
    authenticated: bool
    auth_mode: Literal["cookie", "pat", "loopback_unlocked", "unauthenticated"]
    lan_mode_enabled: bool
    session: AdminSessionSummaryDTO | None = None


class AdminLoginRequest(ApiModel):
    password: str = Field(min_length=1, max_length=256)
    label: str = Field(default="browser", min_length=1, max_length=64)


class AdminLoginResponse(ApiModel):
    authenticated: bool = True
    session: AdminSessionSummaryDTO


class AdminLogoutResponse(ApiModel):
    ok: bool = True


class AdminPasswordSetRequest(ApiModel):
    current_password: str | None = None
    new_password: str = Field(min_length=8, max_length=256)
    revoke_other_sessions: bool = True


class AdminPasswordSetResponse(ApiModel):
    password_set: bool = True
    password_updated_at: str | None
    session_issued: bool
    session: AdminSessionSummaryDTO | None = None


class AdminPasswordVerifyRequest(ApiModel):
    password: str = Field(min_length=1, max_length=256)


class AdminPasswordVerifyResponse(ApiModel):
    valid: bool = True


class AdminPasswordClearRequest(ApiModel):
    current_password: str = Field(min_length=1, max_length=256)


class AdminPasswordClearResponse(ApiModel):
    password_set: bool = False


class AdminPatCreateRequest(ApiModel):
    label: str = Field(min_length=1, max_length=64)
    ttl_hours: int | None = Field(default=None, ge=1, le=87600)


class AdminPatCreateResponse(ApiModel):
    pat: AdminSessionSummaryDTO
    token: str
    warning: str = "Copy this admin PAT now. It is stored hashed and will never be shown again."


class AdminPatListResponse(ApiModel):
    items: list[AdminSessionSummaryDTO]
    total: int


class AdminPatRevokeResponse(ApiModel):
    id: str
    revoked: bool = True
    revoked_at: str | None


class AdminSessionListResponse(ApiModel):
    items: list[AdminSessionSummaryDTO]
    total: int


class AdminSessionRevokeResponse(ApiModel):
    id: str
    revoked: bool = True
    revoked_at: str | None


# ---------------------------------------------------------------------------
# Settings & Network Discovery
# ---------------------------------------------------------------------------


class GatewayUrlCandidateDTO(ApiModel):
    label: str
    url: str
    kind: Literal["lan_ip", "mdns", "https", "loopback"]


class NetworkInfoDTO(ApiModel):
    effective_bind_host: str
    effective_bind_port: int
    effective_scheme: Literal["http", "https"]
    detected_lan_ips: list[str]
    detected_hostname: str | None
    detected_mdns_host: str | None
    candidate_urls: list[GatewayUrlCandidateDTO]
    restart_required: bool
    password_set: bool
    version: str
    data_dir: str
    in_container: bool


class SettingsResponseDTO(ApiModel):
    setup_completed: bool
    bind_host: str
    bind_port: int = Field(ge=1, le=65535)
    lan_mode_enabled: bool
    allowed_hosts: list[str]
    allowed_origins: list[str]
    tls_enabled: bool
    tls_cert_path: str | None
    tls_key_path: str | None
    admin_session_ttl_hours: int = Field(ge=1, le=8760)
    global_max_sessions: int = Field(ge=1, le=512)
    idle_session_timeout_s: int = Field(ge=30, le=86400)
    audit_retention_days: int = Field(ge=1, le=3650)
    audit_max_rows: int = Field(ge=1000, le=10000000)
    update_check_enabled: bool
    theme_preference: ThemePreference
    updated_at: str
    network_info: NetworkInfoDTO


class SettingsPatchRequest(ApiModel):
    setup_completed: bool | None = None
    bind_host: str | None = Field(default=None, min_length=1, max_length=255)
    bind_port: int | None = Field(default=None, ge=1, le=65535)
    lan_mode_enabled: bool | None = None
    allowed_hosts: list[str] | None = None
    allowed_origins: list[str] | None = None
    tls_enabled: bool | None = None
    tls_cert_path: str | None = None
    tls_key_path: str | None = None
    admin_session_ttl_hours: int | None = Field(default=None, ge=1, le=8760)
    global_max_sessions: int | None = Field(default=None, ge=1, le=512)
    idle_session_timeout_s: int | None = Field(default=None, ge=30, le=86400)
    audit_retention_days: int | None = Field(default=None, ge=1, le=3650)
    audit_max_rows: int | None = Field(default=None, ge=1000, le=10000000)
    update_check_enabled: bool | None = None
    theme_preference: ThemePreference | None = None


# ---------------------------------------------------------------------------
# Upstream Servers
# ---------------------------------------------------------------------------


class UpstreamRuntimeStatusDTO(ApiModel):
    health_state: UpstreamHealthState = UpstreamHealthState.UNKNOWN
    breaker_state: Literal["closed", "open", "half_open"] = "closed"
    crashes_in_window: int = 0
    consecutive_failures: int = 0
    restart_attempts: int = 0
    last_error: str | None = None
    last_transition_at: str | None = None
    last_success_at: str | None = None
    last_failure_at: str | None = None
    has_started: bool = False
    session_dead: bool = False
    active_sessions: int = 0
    in_flight_calls: int = 0
    tool_count: int = 0
    resource_count: int = 0
    prompt_count: int = 0
    aliased_tool_count: int = 0
    p95_latency_ms: int | None = None


class UpstreamServerDTO(ApiModel):
    id: str
    slug: str
    namespace_prefix: str
    display_name: str
    transport: UpstreamTransport
    enabled: bool
    command: str | None
    args: list[str]
    cwd: str | None
    env_refs: dict[str, str]
    url: str | None
    headers_refs: dict[str, str]
    accept_encoding_identity: bool
    oauth_config: dict[str, Any] | None
    session_mode: SessionMode
    startup_mode: StartupMode
    request_timeout_s: int
    ping_interval_s: int
    max_sessions: int
    restart_policy: RestartPolicy
    tags: list[str]
    created_at: str
    updated_at: str
    runtime: UpstreamRuntimeStatusDTO
    stderr_tail: list[str] | None = None


class UpstreamServerListResponse(ApiModel):
    items: list[UpstreamServerDTO]
    total: int


class UpstreamServerCreateRequest(ApiModel):
    slug: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")
    display_name: str = Field(min_length=1, max_length=128)
    transport: UpstreamTransport
    enabled: bool = True
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    cwd: str | None = None
    env_refs: dict[str, str] = Field(default_factory=dict)
    url: str | None = None
    headers_refs: dict[str, str] = Field(default_factory=dict)
    accept_encoding_identity: bool = False
    oauth_config: dict[str, Any] | None = None
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER
    request_timeout_s: int = Field(default=60, ge=1, le=3600)
    ping_interval_s: int = Field(default=30, ge=0, le=3600)
    max_sessions: int = Field(default=8, ge=1, le=64)
    restart_policy: RestartPolicy = RestartPolicy.ON_FAILURE
    tags: list[str] = Field(default_factory=list)


class UpstreamServerUpdateRequest(ApiModel):
    slug: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")
    display_name: str | None = Field(default=None, min_length=1, max_length=128)
    transport: UpstreamTransport | None = None
    enabled: bool | None = None
    command: str | None = None
    args: list[str] | None = None
    cwd: str | None = None
    env_refs: dict[str, str] | None = None
    url: str | None = None
    headers_refs: dict[str, str] | None = None
    accept_encoding_identity: bool | None = None
    oauth_config: dict[str, Any] | None = None
    session_mode: SessionMode | None = None
    startup_mode: StartupMode | None = None
    request_timeout_s: int | None = Field(default=None, ge=1, le=3600)
    ping_interval_s: int | None = Field(default=None, ge=0, le=3600)
    max_sessions: int | None = Field(default=None, ge=1, le=64)
    restart_policy: RestartPolicy | None = None
    tags: list[str] | None = None


class UpstreamServerDeleteResponse(ApiModel):
    id: str
    slug: str
    deleted: bool = True
    draining: bool = True


class UpstreamServerSyncResponse(ApiModel):
    server_id: str
    slug: str
    generation: int
    tools_count: int
    resources_count: int
    prompts_count: int
    aliased_tools_count: int
    errors: list[str]
    stale: bool
    ok: bool


class UpstreamServerStderrResponse(ApiModel):
    server_id: str
    slug: str
    lines: list[str]
    buffer_capacity: int = 1000
    total_buffered: int


class TemplateRequiredSecretDTO(ApiModel):
    name: str
    env_key: str
    description: str
    placeholder: str


class ServerTemplateDTO(ApiModel):
    id: str
    slug_suggestion: str
    display_name: str
    description: str
    transport: UpstreamTransport
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    url: str | None = None
    env_refs: dict[str, str] = Field(default_factory=dict)
    headers_refs: dict[str, str] = Field(default_factory=dict)
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER
    required_secrets: list[TemplateRequiredSecretDTO] = Field(default_factory=list)
    host_locality_notice: str | None = None


class ServerTemplateListResponse(ApiModel):
    items: list[ServerTemplateDTO]
    total: int


# ---------------------------------------------------------------------------
# Clients: Machines, Agents & Client Tokens
# ---------------------------------------------------------------------------


class AgentDTO(ApiModel):
    id: str
    machine_id: str
    machine_slug: str
    machine_display_name: str
    slug: str
    display_name: str
    client_type: ClientType
    discovery_mode: DiscoveryMode
    pinned_tools: list[str]
    enabled: bool
    last_seen_at: str | None
    created_at: str
    updated_at: str
    active_token_count: int = 0
    effective_server_count: int = 0
    effective_tool_count: int = 0


class AgentListResponse(ApiModel):
    items: list[AgentDTO]
    total: int


class AgentCreateRequest(ApiModel):
    slug: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")
    display_name: str = Field(min_length=1, max_length=128)
    client_type: ClientType = ClientType.CUSTOM
    discovery_mode: DiscoveryMode = DiscoveryMode.DIRECT
    pinned_tools: list[str] = Field(default_factory=list)
    enabled: bool = True


class AgentUpdateRequest(ApiModel):
    slug: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")
    display_name: str | None = Field(default=None, min_length=1, max_length=128)
    client_type: ClientType | None = None
    discovery_mode: DiscoveryMode | None = None
    pinned_tools: list[str] | None = None
    enabled: bool | None = None


class AgentDeleteResponse(ApiModel):
    id: str
    slug: str
    deleted: bool = True


class MachineDTO(ApiModel):
    id: str
    slug: str
    display_name: str
    os_hint: OsHint | None
    allowed_cidrs: list[str] | None
    enabled: bool
    last_seen_at: str | None
    created_at: str
    updated_at: str
    agent_count: int = 0
    allowed_server_count: int = 0
    agents: list[AgentDTO] | None = None


class MachineListResponse(ApiModel):
    items: list[MachineDTO]
    total: int


class MachineCreateRequest(ApiModel):
    slug: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")
    display_name: str = Field(min_length=1, max_length=128)
    os_hint: OsHint | None = None
    allowed_cidrs: list[str] | None = None
    enabled: bool = True


class MachineUpdateRequest(ApiModel):
    slug: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")
    display_name: str | None = Field(default=None, min_length=1, max_length=128)
    os_hint: OsHint | None = None
    allowed_cidrs: list[str] | None = None
    enabled: bool | None = None


class MachineDeleteResponse(ApiModel):
    id: str
    slug: str
    deleted: bool = True


class ClientTokenDTO(ApiModel):
    id: str
    agent_id: str
    label: str
    token_prefix: str
    expires_at: str | None
    revoked_at: str | None
    last_used_at: str | None
    last_ip: str | None
    created_at: str
    status: Literal["active", "expired", "revoked"]


class ClientTokenListResponse(ApiModel):
    items: list[ClientTokenDTO]
    total: int


class ClientTokenCreateRequest(ApiModel):
    label: str = Field(default="default", min_length=1, max_length=64)
    expires_at: str | None = None
    ttl_days: int | None = Field(default=None, ge=1, le=3650)


class ClientTokenCreateResponse(ApiModel):
    token_record: ClientTokenDTO
    token: str
    warning: str = (
        "Copy this token now. It is stored as a SHA-256 hash and will never be shown again."
    )


class ClientTokenRotateRequest(ApiModel):
    label: str | None = Field(default=None, min_length=1, max_length=64)
    overlap_minutes: int = Field(default=60, ge=0, le=10080)
    expires_at: str | None = None
    ttl_days: int | None = Field(default=None, ge=1, le=3650)


class ClientTokenRotateResponse(ApiModel):
    new_token_record: ClientTokenDTO
    token: str
    previous_token: ClientTokenDTO
    overlap_minutes: int
    previous_token_valid_until: str | None
    warning: str = (
        "Copy this new token now. It is stored as a SHA-256 hash and will never be shown again."
    )


class ClientTokenDeleteResponse(ApiModel):
    id: str
    deleted: bool = True


# ---------------------------------------------------------------------------
# Access Rules & Visual Permission Matrix
# ---------------------------------------------------------------------------


class AccessRuleDTO(ApiModel):
    id: str
    scope_type: RuleScopeType
    scope_id: str
    server_id: str
    capability_type: CapabilityType
    target_pattern: str
    effect: RuleEffect
    created_at: str


class AccessRuleListResponse(ApiModel):
    items: list[AccessRuleDTO]
    total: int
    policy_version: int


class AccessRuleInputDTO(ApiModel):
    server_id: str | None = None
    capability_type: CapabilityType
    target_pattern: str
    effect: RuleEffect


class AccessRuleBatchReplaceRequest(ApiModel):
    server_id: str | None = None
    expected_policy_version: int | None = None
    rules: list[AccessRuleInputDTO] = Field(default_factory=list)


class BroadcastReportDTO(ApiModel):
    generation: int
    subscriptions_listen_notified: bool
    handshake_sessions_notified: int
    handshake_sessions_failed: int


class AccessRuleBatchReplaceResponse(ApiModel):
    scope_type: RuleScopeType
    scope_id: str
    server_id: str | None
    policy_version: int
    rules: list[AccessRuleDTO]
    broadcast: BroadcastReportDTO


class MatrixCapabilityItemDTO(ApiModel):
    original_name: str | None = None
    exposed_name: str | None = None
    original_uri: str | None = None
    exposed_uri: str | None = None
    is_aliased: bool = False
    is_template: bool = False
    description: str | None = None
    destructive_hint: bool = False
    read_only_hint: bool = False
    scope_effect: Literal["allow", "deny", "inherit_wildcard", "none"]
    machine_allowed: bool
    agent_allowed: bool
    effective_allowed: bool
    locked_by_machine_ceiling: bool
    reason: str


class MatrixServerEntryDTO(ApiModel):
    server_id: str
    server_slug: str
    server_display_name: str
    server_enabled: bool
    health_state: UpstreamHealthState
    mode: Literal["denied", "all_tools", "custom"]
    allowed_tool_count: int
    total_tool_count: int
    allowed_resource_count: int
    total_resource_count: int
    allowed_prompt_count: int
    total_prompt_count: int
    machine_ceiling_blocked: bool
    tools: list[MatrixCapabilityItemDTO]
    resources: list[MatrixCapabilityItemDTO]
    prompts: list[MatrixCapabilityItemDTO]


class PermissionMatrixResponseDTO(ApiModel):
    scope_type: RuleScopeType
    scope_id: str
    machine_id: str
    policy_version: int
    servers: list[MatrixServerEntryDTO]


class OverrideRuleInputDTO(ApiModel):
    scope_type: RuleScopeType
    scope_id: str
    server_id: str
    capability_type: CapabilityType
    target_pattern: str
    effect: RuleEffect


class PolicyPreviewRequest(ApiModel):
    agent_id: str
    server_id: str | None = None
    capability_type: CapabilityType | None = None
    target_name: str | None = None
    override_rules: list[OverrideRuleInputDTO] | None = None


class PolicyPreviewDecisionDTO(ApiModel):
    server_id: str
    server_slug: str
    capability_type: CapabilityType
    target_name: str
    exposed_name: str
    allowed: bool
    machine_allowed: bool
    agent_allowed: bool
    reason: str


class PolicyPreviewSummaryDTO(ApiModel):
    allowed_tools: int
    total_tools: int
    allowed_resources: int
    total_resources: int
    allowed_prompts: int
    total_prompts: int
    estimated_schema_tokens: int
    direct_mode_estimated_tokens: int
    lazy_bm25_recommended: bool


class PolicyPreviewResponseDTO(ApiModel):
    agent_id: str
    machine_id: str
    policy_version: int
    decisions: list[PolicyPreviewDecisionDTO]
    summary: PolicyPreviewSummaryDTO


# ---------------------------------------------------------------------------
# Secrets Vault (Write-Only)
# ---------------------------------------------------------------------------


class VaultHealthDTO(ApiModel):
    active_backend: VaultBackend
    available: bool
    banner_title: str
    detail: str
    env_file_available: bool
    env_file_detail: str


class SecretReferenceDTO(ApiModel):
    server_id: str
    server_slug: str
    server_display_name: str
    field: Literal["env_refs", "headers_refs"]
    key: str


class SecretSummaryDTO(ApiModel):
    name: str
    description: str | None
    backend: VaultBackend
    masked_indicator: str = "••••••••"
    referenced_by: list[SecretReferenceDTO]
    created_at: str
    updated_at: str


class SecretListResponseDTO(ApiModel):
    vault_health: VaultHealthDTO
    items: list[SecretSummaryDTO]
    total: int


class SecretPutRequest(ApiModel):
    value: str = Field(min_length=1)
    description: str | None = None


class SecretPutResponse(ApiModel):
    secret: SecretSummaryDTO
    reloaded_servers: list[str]


class SecretBulkEnvRequest(ApiModel):
    dotenv_text: str
    overwrite_existing: bool = False
    description: str | None = None


class SecretBulkEnvErrorDTO(ApiModel):
    key: str
    message: str


class SecretBulkEnvResponse(ApiModel):
    created: list[str]
    updated: list[str]
    skipped: list[str]
    reloaded_servers: list[str]
    errors: list[SecretBulkEnvErrorDTO]


class SecretDeleteResponse(ApiModel):
    name: str
    deleted: bool = True
