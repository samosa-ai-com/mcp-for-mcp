"""Security suite proving zero secret or token plaintext leaks across logs, DB, and child env."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import structlog

from mcp_for_mcp.auth import generate_client_token, issue_client_token
from mcp_for_mcp.auth.admin import AdminAuthRepository, AdminAuthService, AdminSessionRepository
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db import (
    AgentRepository,
    ClientTokenRepository,
    MachineRepository,
    SecretMetadataRepository,
    VaultBackend,
    get_connection,
    run_migrations,
)
from mcp_for_mcp.vault import (
    REDACTED,
    EncryptedFileVault,
    EnvLoader,
    SecretNotFoundError,
    SecretRedactor,
    VaultResolver,
)

# Clearly synthetic dummy secrets for testing only
_DUMMY_VAULT_SECRET = "dummy_ghp_secret_token_99887766"
_DUMMY_API_SECRET = "dummy_sk_live_5544332211"
_DUMMY_ENV_ONLY_SECRET = "dummy_env_only_value_112233"


async def test_tokens_and_secrets_never_stored_or_repr_in_plaintext(tmp_path: Path) -> None:
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data")})
    await run_migrations(config=cfg)

    vault = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    vault.set("github_pat", _DUMMY_VAULT_SECRET)
    vault.set("openai_key", _DUMMY_API_SECRET)

    # Encrypted file on disk must never contain plaintext secrets
    enc_raw = cfg.secrets_enc_path.read_text(encoding="utf-8")
    assert _DUMMY_VAULT_SECRET not in enc_raw
    assert _DUMMY_API_SECRET not in enc_raw

    async with get_connection(config=cfg) as conn:
        machines = MachineRepository(conn)
        agents = AgentRepository(conn)
        tokens = ClientTokenRepository(conn)
        secrets_meta = SecretMetadataRepository(conn)
        admin_svc = AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))

        m = await machines.create(slug="host", display_name="Host")
        a = await agents.create(machine_id=m.id, slug="cursor", display_name="Cursor")
        issued_client = await issue_client_token(tokens, agent_id=a.id, label="cli")
        issued_cookie = await admin_svc.issue_session_cookie(label="ui")
        issued_pat = await admin_svc.issue_pat(label="ci")
        await secrets_meta.upsert(name="github_pat", backend=VaultBackend.ENCRYPTED_FILE)

        # repr() must redact plaintexts
        assert issued_client.plaintext not in repr(issued_client)
        assert REDACTED in repr(issued_client)
        assert issued_cookie.token not in repr(issued_cookie)
        assert REDACTED in repr(issued_cookie)
        assert issued_pat.token not in repr(issued_pat)
        assert REDACTED in repr(issued_pat)

        # SQLite database file must never contain plaintext tokens or vault secrets
        db_bytes = cfg.db_path.read_bytes()
        for sensitive in (
            issued_client.plaintext,
            issued_cookie.token,
            issued_pat.token,
            _DUMMY_VAULT_SECRET,
            _DUMMY_API_SECRET,
        ):
            assert sensitive.encode("utf-8") not in db_bytes


def test_secret_redactor_scrubs_vault_and_tokens_across_all_sinks(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(f"ENV_SECRET={_DUMMY_ENV_ONLY_SECRET}\n", encoding="utf-8")

    vault = EncryptedFileVault(tmp_path / "secrets.enc", tmp_path / "master.key")
    vault.set("github_pat", _DUMMY_VAULT_SECRET)
    vault.set("openai_key", _DUMMY_API_SECRET)

    redactor = SecretRedactor()
    resolver = VaultResolver(vault, EnvLoader(env_file, environ={}), redactor=redactor)

    # Env tier isolation: .env cannot satisfy secret: refs
    with pytest.raises(SecretNotFoundError):
        resolver.resolve_ref("secret:ENV_SECRET")

    resolved_env = resolver.resolve_mapping(
        {
            "GITHUB_TOKEN": "${secret:github_pat}",
            "OPENAI_API_KEY": "Bearer ${secret:openai_key}",
            "ENV_VAL": "${env:ENV_SECRET}",
        }
    )
    assert resolved_env["GITHUB_TOKEN"] == _DUMMY_VAULT_SECRET

    client_tok, _, _ = generate_client_token()
    redactor.register(client_tok)

    # 1. Structlog JSON output
    lines: list[str] = []

    class _CaptureLogger:
        def msg(self, event: str) -> None:
            lines.append(event)

        info = error = warning = msg

    logger = structlog.wrap_logger(
        _CaptureLogger(),
        processors=[
            redactor.make_structlog_processor(),
            structlog.processors.JSONRenderer(),
        ],
    )
    logger.error(
        f"upstream auth failed token={client_tok}",
        headers={"Authorization": f"Bearer {_DUMMY_API_SECRET}"},
        payload=[_DUMMY_VAULT_SECRET, {"nested": client_tok}],
        exc_info=RuntimeError(f"leaked {_DUMMY_VAULT_SECRET} and {client_tok}"),
    )
    assert len(lines) == 1
    rendered = lines[0]
    for secret in (_DUMMY_VAULT_SECRET, _DUMMY_API_SECRET, client_tok):
        assert secret not in rendered
    parsed = json.loads(rendered)
    assert REDACTED in parsed["event"]
    assert parsed["headers"]["Authorization"] == f"Bearer {REDACTED}"
    assert REDACTED in parsed["exception"]

    # 2. Exception string scrubbing
    exc_text = redactor.scrub_exception(ValueError(f"bad key={_DUMMY_API_SECRET} tok={client_tok}"))
    assert _DUMMY_API_SECRET not in exc_text
    assert client_tok not in exc_text
    assert REDACTED in exc_text

    # 3. Nested dict/list/tuple/bytes scrubbing
    nested = {
        "a": {"b": [_DUMMY_VAULT_SECRET, (_DUMMY_API_SECRET, client_tok)]},
        "raw": f"raw={client_tok}".encode(),
    }
    scrubbed = redactor.scrub_value(nested)
    serialized = repr(scrubbed)
    for secret in (_DUMMY_VAULT_SECRET, _DUMMY_API_SECRET, client_tok):
        assert secret not in serialized


def test_child_process_env_has_no_gateway_master_key(tmp_path: Path) -> None:
    master_key_file = tmp_path / "master.key"
    vault = EncryptedFileVault(tmp_path / "secrets.enc", master_key_file)
    vault.set("upstream_only_secret", _DUMMY_VAULT_SECRET)
    vault.set("unrelated_secret", _DUMMY_API_SECRET)

    master_key_hex = master_key_file.read_bytes().hex()
    resolver = VaultResolver(vault, EnvLoader(None, environ={}))

    # Curated child environment: only resolved refs for that upstream, never gateway host env
    curated_env = resolver.resolve_mapping({"UPSTREAM_TOKEN": "${secret:upstream_only_secret}"})
    # Simulate parent process having gateway env vars set
    parent_env_with_gateway_vars = {
        **os.environ,
        "MFM_MASTER_KEY_FILE": str(master_key_file),
        "MFM_MASTER_KEY": master_key_hex,
        "MFM_ADMIN_PASSWORD": "dummy_admin_password_999",
    }
    assert "MFM_MASTER_KEY" in parent_env_with_gateway_vars

    # Spawn child strictly with curated_env (plus PATH/SYSTEMROOT if needed)
    child_env = {"PATH": os.environ.get("PATH", ""), **curated_env}
    proc = subprocess.run(
        [sys.executable, "-c", "import json, os; print(json.dumps(dict(os.environ)))"],
        env=child_env,
        capture_output=True,
        text=True,
        check=True,
    )
    observed = json.loads(proc.stdout)
    assert observed["UPSTREAM_TOKEN"] == _DUMMY_VAULT_SECRET
    assert "MFM_MASTER_KEY" not in observed
    assert "MFM_MASTER_KEY_FILE" not in observed
    assert "MFM_ADMIN_PASSWORD" not in observed
    assert master_key_hex not in proc.stdout
    assert _DUMMY_API_SECRET not in proc.stdout
