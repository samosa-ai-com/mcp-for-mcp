-- =============================================================================
-- MCP for MCP — Migration 0001: Initial M1 Schema
-- Requires: PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;
-- =============================================================================

-- 1. Global Application Settings (Singleton Row: id = 1)
CREATE TABLE app_settings (
    id                      INTEGER PRIMARY KEY CHECK (id = 1),
    setup_completed         INTEGER NOT NULL DEFAULT 0 CHECK (setup_completed IN (0, 1)),
    bind_host               TEXT NOT NULL DEFAULT '127.0.0.1',
    bind_port               INTEGER NOT NULL DEFAULT 8765 CHECK (bind_port BETWEEN 1 AND 65535),
    lan_mode_enabled        INTEGER NOT NULL DEFAULT 0 CHECK (lan_mode_enabled IN (0, 1)),
    allowed_hosts_json      TEXT NOT NULL DEFAULT '["localhost","127.0.0.1","[::1]"]',
    allowed_origins_json    TEXT NOT NULL DEFAULT '[]',
    tls_enabled             INTEGER NOT NULL DEFAULT 0 CHECK (tls_enabled IN (0, 1)),
    tls_cert_path           TEXT,
    tls_key_path            TEXT,
    admin_session_ttl_hours INTEGER NOT NULL DEFAULT 168 CHECK (admin_session_ttl_hours BETWEEN 1 AND 8760),
    global_max_sessions     INTEGER NOT NULL DEFAULT 32 CHECK (global_max_sessions BETWEEN 1 AND 512),
    idle_session_timeout_s  INTEGER NOT NULL DEFAULT 900 CHECK (idle_session_timeout_s BETWEEN 30 AND 86400),
    audit_retention_days    INTEGER NOT NULL DEFAULT 30 CHECK (audit_retention_days BETWEEN 1 AND 3650),
    audit_max_rows          INTEGER NOT NULL DEFAULT 100000 CHECK (audit_max_rows BETWEEN 1000 AND 10000000),
    update_check_enabled    INTEGER NOT NULL DEFAULT 1 CHECK (update_check_enabled IN (0, 1)),
    theme_preference        TEXT NOT NULL DEFAULT 'system' CHECK (theme_preference IN ('system', 'light', 'dark')),
    updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO app_settings (id) VALUES (1);

-- 2. Admin Authentication (Singleton Row: id = 1)
-- password_hash is NULL only during initial loopback-only setup before LAN mode is enabled.
CREATE TABLE admin_auth (
    id                  INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash       TEXT,                        -- Argon2id PHC string (never plaintext)
    password_updated_at TEXT,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO admin_auth (id) VALUES (1);

-- 3. Admin Sessions (Browser HttpOnly Cookies + Admin CLI PATs)
CREATE TABLE admin_sessions (
    id             TEXT PRIMARY KEY,                 -- uuid7
    session_type   TEXT NOT NULL DEFAULT 'cookie' CHECK (session_type IN ('cookie', 'pat')),
    label          TEXT NOT NULL DEFAULT 'browser',  -- e.g. "browser", "cli-laptop"
    token_prefix   TEXT NOT NULL UNIQUE,             -- "mfms_<8>" (cookie) or "mfm_adm_<8>" (PAT)
    token_hash     TEXT NOT NULL,                    -- lowercase SHA-256 hex of full secret token
    expires_at     TEXT,                             -- non-NULL for cookies; optional for PATs
    revoked_at     TEXT,
    last_used_at   TEXT,
    last_ip        TEXT,
    user_agent     TEXT,
    created_at     TEXT NOT NULL
);

CREATE INDEX idx_admin_sessions_active
    ON admin_sessions (session_type, revoked_at, expires_at);

-- 4. Upstream MCP Servers
CREATE TABLE upstream_servers (
    id                       TEXT PRIMARY KEY,       -- uuid7
    slug                     TEXT NOT NULL UNIQUE,   -- ^[a-z0-9][a-z0-9-]{0,31}$
    display_name             TEXT NOT NULL,
    transport                TEXT NOT NULL CHECK (transport IN ('stdio', 'streamable_http', 'sse')),
    enabled                  INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    -- stdio fields (NULL for remote)
    command                  TEXT,                   -- explicit executable, never shell=True
    args_json                TEXT NOT NULL DEFAULT '[]',
    cwd                      TEXT,
    env_refs_json            TEXT NOT NULL DEFAULT '{}', -- {"GITHUB_TOKEN": "${secret:github_pat}"}
    -- remote fields (NULL for stdio)
    url                      TEXT,
    headers_refs_json        TEXT NOT NULL DEFAULT '{}', -- {"Authorization": "Bearer ${secret:linear_key}"}
    accept_encoding_identity INTEGER NOT NULL DEFAULT 0 CHECK (accept_encoding_identity IN (0, 1)),
    oauth_config_json        TEXT,                   -- v1.5 reserved (non-secret metadata only)
    -- runtime behavior
    session_mode             TEXT NOT NULL DEFAULT 'shared_pool' CHECK (session_mode IN ('shared_pool', 'per_session')),
    startup_mode             TEXT NOT NULL DEFAULT 'eager' CHECK (startup_mode IN ('eager', 'on_demand')),
    request_timeout_s        INTEGER NOT NULL DEFAULT 60 CHECK (request_timeout_s BETWEEN 1 AND 3600),
    ping_interval_s          INTEGER NOT NULL DEFAULT 30 CHECK (ping_interval_s BETWEEN 0 AND 3600),
    max_sessions             INTEGER NOT NULL DEFAULT 3 CHECK (max_sessions BETWEEN 1 AND 64),
    restart_policy           TEXT NOT NULL DEFAULT 'on_failure' CHECK (restart_policy IN ('always', 'on_failure', 'never')),
    tags_json                TEXT NOT NULL DEFAULT '[]',
    created_at               TEXT NOT NULL,
    updated_at               TEXT NOT NULL,
    CHECK (
        (transport = 'stdio' AND command IS NOT NULL AND length(trim(command)) > 0)
        OR
        (transport IN ('streamable_http', 'sse') AND url IS NOT NULL AND length(trim(url)) > 0)
    )
);

-- 5. Discovered Tool Catalog Cache
CREATE TABLE discovered_tools (
    server_id          TEXT NOT NULL REFERENCES upstream_servers(id) ON DELETE CASCADE,
    original_name      TEXT NOT NULL,
    exposed_name       TEXT NOT NULL,                -- "{slug}__{original_name}" or <=64-char alias
    is_aliased         INTEGER NOT NULL DEFAULT 0 CHECK (is_aliased IN (0, 1)),
    description        TEXT,
    input_schema_json  TEXT NOT NULL DEFAULT '{}',
    output_schema_json TEXT,
    annotations_json   TEXT,
    last_seen_at       TEXT NOT NULL,
    PRIMARY KEY (server_id, original_name)
);

CREATE INDEX idx_discovered_tools_exposed
    ON discovered_tools (exposed_name);

-- 6. Discovered Resource & Resource Template Catalog Cache
CREATE TABLE discovered_resources (
    server_id        TEXT NOT NULL REFERENCES upstream_servers(id) ON DELETE CASCADE,
    original_uri     TEXT NOT NULL,                  -- concrete URI or uriTemplate
    exposed_uri      TEXT NOT NULL,                  -- "{scheme}://{slug}/{path}"
    is_template      INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1)),
    name             TEXT NOT NULL,
    title            TEXT,
    description      TEXT,
    mime_type        TEXT,
    annotations_json TEXT,
    last_seen_at     TEXT NOT NULL,
    PRIMARY KEY (server_id, original_uri, is_template)
);

CREATE INDEX idx_discovered_resources_exposed
    ON discovered_resources (exposed_uri);

-- 7. Discovered Prompt Catalog Cache
CREATE TABLE discovered_prompts (
    server_id      TEXT NOT NULL REFERENCES upstream_servers(id) ON DELETE CASCADE,
    original_name  TEXT NOT NULL,
    exposed_name   TEXT NOT NULL,                    -- "{slug}__{original_name}"
    title          TEXT,
    description    TEXT,
    arguments_json TEXT NOT NULL DEFAULT '[]',
    last_seen_at   TEXT NOT NULL,
    PRIMARY KEY (server_id, original_name)
);

CREATE INDEX idx_discovered_prompts_exposed
    ON discovered_prompts (exposed_name);

-- 8. Reversible >64-Character Tool Name Aliases
-- Populated whenever len("{slug}__{original_name}") > 64.
CREATE TABLE tool_name_aliases (
    exposed_name         TEXT PRIMARY KEY CHECK (length(exposed_name) <= 64),
    server_id            TEXT NOT NULL REFERENCES upstream_servers(id) ON DELETE CASCADE,
    original_name        TEXT NOT NULL,
    full_namespaced_name TEXT NOT NULL,              -- "{slug}__{original_name}"
    created_at           TEXT NOT NULL,
    UNIQUE (server_id, original_name)
);

CREATE INDEX idx_tool_name_aliases_server
    ON tool_name_aliases (server_id);

-- 9. Machines (LAN Hosts)
CREATE TABLE machines (
    id                 TEXT PRIMARY KEY,             -- uuid7
    slug               TEXT NOT NULL UNIQUE,         -- ^[a-z0-9][a-z0-9-]{0,31}$
    display_name       TEXT NOT NULL,
    os_hint            TEXT CHECK (os_hint IS NULL OR os_hint IN ('macos', 'linux', 'windows', 'other')),
    allowed_cidrs_json TEXT,                         -- NULL or JSON array e.g. ["192.168.1.42/32"]
    enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_seen_at       TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);

-- 10. Agents / Clients (Scoped to a Machine)
CREATE TABLE agents (
    id                TEXT PRIMARY KEY,              -- uuid7
    machine_id        TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
    slug              TEXT NOT NULL,                 -- ^[a-z0-9][a-z0-9-]{0,31}$
    display_name      TEXT NOT NULL,
    client_type       TEXT NOT NULL DEFAULT 'custom'
        CHECK (client_type IN ('claude_desktop', 'cursor', 'codex', 'opencode', 'claude_code', 'vscode', 'windsurf', 'custom')),
    discovery_mode    TEXT NOT NULL DEFAULT 'direct' CHECK (discovery_mode IN ('direct', 'lazy_bm25')),
    pinned_tools_json TEXT NOT NULL DEFAULT '[]',    -- optional always-visible exposed tool names for lazy_bm25
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_seen_at      TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    UNIQUE (machine_id, slug)
);

CREATE INDEX idx_agents_machine
    ON agents (machine_id);

-- 11. Client Access Tokens (Scoped to Exactly One (Machine, Agent))
CREATE TABLE client_tokens (
    id           TEXT PRIMARY KEY,                   -- uuid7
    agent_id     TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    label        TEXT NOT NULL DEFAULT 'default',
    token_prefix TEXT NOT NULL UNIQUE,               -- exact 12 chars: "mfm_<8>"
    token_hash   TEXT NOT NULL,                      -- lowercase SHA-256 hex of full token
    expires_at   TEXT,                               -- NULL = no expiry (LAN default)
    revoked_at   TEXT,
    last_used_at TEXT,
    last_ip      TEXT,
    created_at   TEXT NOT NULL
);

CREATE INDEX idx_client_tokens_agent
    ON client_tokens (agent_id);

-- 12. Strict Deny-by-Default Access Rules (Tools, Resources, Prompts)
-- scope_id references machines.id (scope_type='machine') or agents.id (scope_type='agent').
-- Cleanup on machine/agent delete is guaranteed by triggers below + repository checks.
CREATE TABLE access_rules (
    id              TEXT PRIMARY KEY,                -- uuid7
    scope_type      TEXT NOT NULL CHECK (scope_type IN ('machine', 'agent')),
    scope_id        TEXT NOT NULL,
    server_id       TEXT NOT NULL REFERENCES upstream_servers(id) ON DELETE CASCADE,
    capability_type TEXT NOT NULL DEFAULT '*' CHECK (capability_type IN ('*', 'tool', 'resource', 'prompt')),
    target_pattern  TEXT NOT NULL DEFAULT '*',       -- '*' or exact original tool/prompt name or resource URI/template
    effect          TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
    created_at      TEXT NOT NULL,
    UNIQUE (scope_type, scope_id, server_id, capability_type, target_pattern),
    CHECK (NOT (capability_type = '*' AND target_pattern != '*'))
);

CREATE INDEX idx_access_rules_scope
    ON access_rules (scope_type, scope_id);

CREATE INDEX idx_access_rules_server
    ON access_rules (server_id);

-- Polymorphic referential cleanup triggers (BEFORE DELETE so child agent IDs are still visible
-- before SQLite FK ON DELETE CASCADE removes agents rows)
CREATE TRIGGER trg_machines_before_delete_rules
BEFORE DELETE ON machines
BEGIN
    DELETE FROM access_rules
    WHERE (scope_type = 'machine' AND scope_id = OLD.id)
       OR (scope_type = 'agent' AND scope_id IN (SELECT id FROM agents WHERE machine_id = OLD.id));
END;

CREATE TRIGGER trg_agents_before_delete_rules
BEFORE DELETE ON agents
BEGIN
    DELETE FROM access_rules
    WHERE scope_type = 'agent' AND scope_id = OLD.id;
END;

-- 13. Secret Metadata (Names & Backend Refs ONLY — NEVER Secret Values)
CREATE TABLE secret_metadata (
    name        TEXT PRIMARY KEY,                    -- ^[A-Za-z_][A-Za-z0-9_]{0,63}$
    description TEXT,
    backend     TEXT NOT NULL CHECK (backend IN ('keychain', 'encrypted_file', 'env')),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

-- 14. Structured Audit Log (Bounded Retention, Secret-Redacted)
CREATE TABLE audit_logs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            TEXT NOT NULL,
    machine_id    TEXT,
    agent_id      TEXT,
    actor_type    TEXT NOT NULL DEFAULT 'agent'
        CHECK (actor_type IN ('agent', 'admin_playground', 'anonymous', 'system')),
    token_prefix  TEXT,
    client_ip     TEXT,
    mcp_method    TEXT NOT NULL,                     -- "tools/call", "resources/read", "prompts/get", "auth/denied", etc.
    server_slug   TEXT,
    tool_name     TEXT,                              -- tool/prompt name or resource URI
    status        TEXT NOT NULL CHECK (status IN ('ok', 'error', 'denied', 'timeout')),
    duration_ms   INTEGER NOT NULL CHECK (duration_ms >= 0),
    error_code    TEXT,
    redacted_args TEXT                               -- <=4096-byte JSON with all active secrets scrubbed to ***REDACTED***
);

CREATE INDEX idx_audit_ts
    ON audit_logs (ts DESC);

CREATE INDEX idx_audit_agent
    ON audit_logs (agent_id, ts DESC);

CREATE INDEX idx_audit_server_status
    ON audit_logs (server_slug, status, ts DESC);
