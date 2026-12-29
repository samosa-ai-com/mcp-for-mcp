"""Smoke tests for `mcp_for_mcp.auth.admin` and `mcp_for_mcp.http.security`."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI, Response

from mcp_for_mcp.auth.admin import (
    ADMIN_COOKIE_TOKEN_RE,
    ADMIN_PAT_TOKEN_RE,
    ADMIN_SESSION_COOKIE_NAME,
    AdminAuthRepository,
    AdminAuthService,
    AdminSessionRepository,
    AdminSessionType,
    ClientTokenForbiddenError,
    InvalidCredentialsError,
    SessionExpiredError,
    clear_admin_session_cookie,
    hash_admin_password,
    hash_admin_token,
    set_admin_session_cookie,
    verify_admin_password,
)
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db import AppSettingsRepository, get_connection, run_migrations
from mcp_for_mcp.http.security import (
    AuthRateLimiter,
    DnsRebindingGuard,
    DnsRebindingMiddleware,
    LanPasswordRequiredError,
    SecurityPolicy,
    build_allowed_hosts,
    is_loopback_host,
    validate_bind_config,
    validate_bind_for_settings,
    validate_host_header,
    validate_origin_header,
)


@pytest.fixture
async def admin_service(
    tmp_path: Path,
) -> AsyncIterator[tuple[AdminAuthService, AppSettingsRepository, AdminSessionRepository]]:
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data")})
    await run_migrations(config=cfg)
    async with get_connection(config=cfg) as conn:
        auth_repo = AdminAuthRepository(conn)
        session_repo = AdminSessionRepository(conn)
        settings_repo = AppSettingsRepository(conn)
        yield AdminAuthService(auth_repo, session_repo), settings_repo, session_repo


def test_argon2id_password_hash_verify_roundtrip() -> None:
    secret = "correct-horse-battery-staple"
    hashed = hash_admin_password(secret)
    assert hashed.startswith("$argon2id$")
    assert secret not in hashed
    assert verify_admin_password(secret, hashed) is True
    assert verify_admin_password("wrong-password", hashed) is False
    assert verify_admin_password(secret, None) is False


async def test_admin_pat_and_session_issue_verify_revoke(
    admin_service: tuple[AdminAuthService, AppSettingsRepository, AdminSessionRepository],
) -> None:
    svc, _settings_repo, session_repo = admin_service

    # Set and verify password via singleton repository
    assert await svc.has_password() is False
    await svc.set_password("super-secret-lan-pass")
    assert await svc.has_password() is True
    assert await svc.verify_password("super-secret-lan-pass") is True
    assert await svc.verify_password("nope") is False

    # Issue cookie session (`mfms_`) and verify
    issued_cookie = await svc.issue_session_cookie(label="browser-test", ttl_hours=24)
    assert ADMIN_COOKIE_TOKEN_RE.match(issued_cookie.token)
    assert issued_cookie.session.session_type == AdminSessionType.COOKIE
    assert issued_cookie.session.token_hash == hash_admin_token(issued_cookie.token)
    assert issued_cookie.token not in issued_cookie.session.token_hash

    verified_cookie = await svc.verify_token(
        issued_cookie.token,
        expected_type=AdminSessionType.COOKIE,
        last_ip="127.0.0.1",
    )
    assert verified_cookie.id == issued_cookie.session.id
    assert verified_cookie.last_ip == "127.0.0.1"

    # Issue PAT (`mfm_adm_`) and verify
    issued_pat = await svc.issue_pat(label="cli-laptop")
    assert ADMIN_PAT_TOKEN_RE.match(issued_pat.token)
    assert issued_pat.session.session_type == AdminSessionType.PAT
    assert issued_pat.session.token_hash == hash_admin_token(issued_pat.token)

    verified_pat = await svc.verify_token(issued_pat.token, expected_type=AdminSessionType.PAT)
    assert verified_pat.id == issued_pat.session.id

    # Client token (`mfm_<8>_<43>`) must be rejected on admin plane with 403 error
    fake_client_token = f"mfm_abcd1234_{'A' * 43}"
    with pytest.raises(ClientTokenForbiddenError) as exc_info:
        await svc.verify_token(fake_client_token)
    assert exc_info.value.status_code == 403
    assert exc_info.value.code == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API"

    # Wrong secret with valid prefix fails
    tampered_pat = f"{issued_pat.token[:-1]}{'B' if issued_pat.token[-1] != 'B' else 'C'}"
    with pytest.raises(InvalidCredentialsError):
        await svc.verify_token(tampered_pat)

    # Revoke cookie session and confirm subsequent verification fails
    assert await svc.revoke_by_token(issued_cookie.token) is True
    with pytest.raises(SessionExpiredError):
        await svc.verify_token(issued_cookie.token)

    # Expired session fails
    expired = await svc.issue_session_cookie(label="expired", ttl_hours=1)
    assert expired.session.expires_at is not None
    with pytest.raises(SessionExpiredError):
        await svc.verify_token(expired.token, now_iso="2099-01-01T00:00:00.000Z")

    # Revoke PAT by ID
    assert await svc.revoke_session(issued_pat.session.id) is True
    assert await session_repo.list_active() != []  # `expired` session is still unrevoked until now
    with pytest.raises(SessionExpiredError):
        await svc.verify_token(issued_pat.token)


def test_admin_cookie_flags_helper() -> None:
    resp = Response()
    set_admin_session_cookie(resp, "mfms_abcd1234_" + "x" * 43, max_age_s=3600, tls_enabled=False)
    set_cookie_header = resp.headers["set-cookie"]
    assert f"{ADMIN_SESSION_COOKIE_NAME}=" in set_cookie_header
    assert "HttpOnly" in set_cookie_header
    assert "SameSite=strict" in set_cookie_header
    assert "Secure" not in set_cookie_header

    tls_resp = Response()
    set_admin_session_cookie(tls_resp, "mfms_abcd1234_" + "x" * 43, tls_enabled=True)
    assert "Secure" in tls_resp.headers["set-cookie"]

    clear_admin_session_cookie(tls_resp, tls_enabled=True)
    assert "Max-Age=0" in tls_resp.headers.getlist("set-cookie")[-1]


async def test_lan_bind_guard_requires_admin_password(
    admin_service: tuple[AdminAuthService, AppSettingsRepository, AdminSessionRepository],
) -> None:
    svc, settings_repo, _ = admin_service

    assert is_loopback_host("127.0.0.1") is True
    assert is_loopback_host("localhost") is True
    assert is_loopback_host("[::1]") is True
    assert is_loopback_host("0.0.0.0") is False

    # Loopback allowed without password
    validate_bind_config(bind_host="127.0.0.1", lan_mode_enabled=False, admin_password_set=False)

    # 0.0.0.0 or lan_mode_enabled rejected without password
    with pytest.raises(LanPasswordRequiredError) as exc_info:
        validate_bind_config(bind_host="0.0.0.0", lan_mode_enabled=False, admin_password_set=False)
    assert exc_info.value.status_code == 403
    assert exc_info.value.code == "LAN_PASSWORD_REQUIRED"

    with pytest.raises(LanPasswordRequiredError):
        validate_bind_config(bind_host="127.0.0.1", lan_mode_enabled=True, admin_password_set=False)

    # Repository-backed validation: fails before password set, succeeds after
    await settings_repo.update(bind_host="0.0.0.0", lan_mode_enabled=True)
    settings = await settings_repo.get()
    with pytest.raises(LanPasswordRequiredError):
        validate_bind_for_settings(settings, await svc.get_admin_auth())

    await svc.set_password("lan-unlock-password")
    validate_bind_for_settings(settings, await svc.get_admin_auth())


async def test_host_and_origin_dns_rebinding_guard() -> None:
    allowed_hosts = build_allowed_hosts(
        '["localhost","127.0.0.1","[::1]"]',
        lan_mode_enabled=True,
        extra_lan_hosts=["192.168.1.50"],
    )
    assert validate_host_header("localhost:8765", allowed_hosts).allowed is True
    assert validate_host_header("[::1]:8765", allowed_hosts).allowed is True
    assert validate_host_header("192.168.1.50:8765", allowed_hosts).allowed is True

    spoof_host = validate_host_header("evil.attacker.example:8765", allowed_hosts)
    assert spoof_host.allowed is False
    assert spoof_host.code == "HOST_NOT_ALLOWED"
    assert spoof_host.status_code == 403

    assert validate_origin_header(None, "localhost:8765", "[]").allowed is True
    assert validate_origin_header("http://localhost:8765", "localhost:8765", "[]").allowed is True
    assert (
        validate_origin_header(
            "http://localhost:5173",
            "localhost:8765",
            '["http://localhost:5173"]',
        ).allowed
        is True
    )

    spoof_origin = validate_origin_header("https://evil.attacker.example", "localhost:8765", "[]")
    assert spoof_origin.allowed is False
    assert spoof_origin.code == "ORIGIN_NOT_ALLOWED"
    assert spoof_origin.status_code == 403

    # End-to-end ASGI middleware check with FastAPI
    app = FastAPI()

    @app.get("/ping")
    async def ping() -> dict[str, bool]:
        return {"ok": True}

    guard = DnsRebindingGuard(
        SecurityPolicy(
            allowed_hosts=frozenset({"localhost", "127.0.0.1"}),
            allowed_origins=("http://localhost:5173",),
        )
    )
    app.add_middleware(DnsRebindingMiddleware, guard=guard)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8765") as client:
        ok_resp = await client.get("/ping")
        assert ok_resp.status_code == 200

        bad_host = await client.get("/ping", headers={"Host": "rebind.evil.test:8765"})
        assert bad_host.status_code == 403
        assert bad_host.json()["error"]["code"] == "HOST_NOT_ALLOWED"

        bad_origin = await client.get("/ping", headers={"Origin": "https://evil.test"})
        assert bad_origin.status_code == 403
        assert bad_origin.json()["error"]["code"] == "ORIGIN_NOT_ALLOWED"


async def test_dns_rebinding_duplicate_headers_and_malformed_origins() -> None:
    # F-07: malformed allowed_origins JSON fails closed (403) instead of raising
    for bad_cfg in ("{not-json", "123", "[123]"):
        res = validate_origin_header("http://localhost:8765", "localhost:8765", bad_cfg)
        assert res.allowed is False
        assert res.status_code == 403
        assert res.code == "ORIGIN_NOT_ALLOWED"

    # F-06: DnsRebindingMiddleware rejects duplicate Host and validates every Origin
    import json
    from typing import Any

    async def ok_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-length", b"2")],
            }
        )
        await send({"type": "http.response.body", "body": b"ok"})

    guard = DnsRebindingGuard(
        SecurityPolicy(
            allowed_hosts=frozenset({"localhost", "127.0.0.1"}),
            allowed_origins=("http://localhost:5173",),
        )
    )
    middleware = DnsRebindingMiddleware(ok_app, guard=guard)

    async def _call_asgi(headers: list[tuple[bytes, bytes]]) -> tuple[int, dict[str, Any] | None]:
        messages: list[dict[str, Any]] = []

        async def _receive() -> dict[str, Any]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(msg: dict[str, Any]) -> None:
            messages.append(msg)

        await middleware(
            {"type": "http", "path": "/ping", "headers": headers},
            _receive,
            _send,
        )
        status = int(messages[0]["status"])
        body = messages[1]["body"]
        if status == 200:
            return status, None
        return status, json.loads(body.decode("utf-8"))

    # Duplicate Host headers (even if both are valid) -> 403 HOST_NOT_ALLOWED
    dup_host_status, dup_host_body = await _call_asgi(
        [(b"host", b"localhost:8765"), (b"host", b"127.0.0.1:8765")]
    )
    assert dup_host_status == 403
    assert dup_host_body is not None
    assert dup_host_body["error"]["code"] == "HOST_NOT_ALLOWED"

    # First Origin valid, second Origin invalid -> 403 ORIGIN_NOT_ALLOWED
    bad_second_status, bad_second_body = await _call_asgi(
        [
            (b"host", b"localhost:8765"),
            (b"origin", b"http://localhost:5173"),
            (b"origin", b"https://evil.test"),
        ]
    )
    assert bad_second_status == 403
    assert bad_second_body is not None
    assert bad_second_body["error"]["code"] == "ORIGIN_NOT_ALLOWED"

    # Two individually allowed Origins that disagree -> 403 ORIGIN_NOT_ALLOWED
    conflict_status, conflict_body = await _call_asgi(
        [
            (b"host", b"localhost:8765"),
            (b"origin", b"http://localhost:5173"),
            (b"origin", b"http://localhost:8765"),
        ]
    )
    assert conflict_status == 403
    assert conflict_body is not None
    assert conflict_body["error"]["code"] == "ORIGIN_NOT_ALLOWED"

    # Identical valid Origins -> 200
    same_origin_status, _ = await _call_asgi(
        [
            (b"host", b"localhost:8765"),
            (b"origin", b"http://localhost:5173"),
            (b"origin", b"http://localhost:5173"),
        ]
    )
    assert same_origin_status == 200


def test_rate_limiter_trips_after_five_failures() -> None:
    now = 100.0

    def fake_clock() -> float:
        return now

    limiter = AuthRateLimiter(
        max_failures=5,
        window_seconds=60.0,
        block_seconds=30.0,
        clock=fake_clock,
    )
    ip = "192.168.1.99"

    for attempt in range(1, 5):
        res = limiter.record_failure(ip)
        assert res.allowed is True
        assert res.remaining_attempts == 5 - attempt

    tripped = limiter.record_failure(ip)
    assert tripped.allowed is False
    assert tripped.retry_after_s == 30

    blocked = limiter.check(ip)
    assert blocked.allowed is False
    assert blocked.retry_after_s == 30

    # Still blocked 10s later, then recovers after 30s block window
    now += 10.0
    still_blocked = limiter.check(ip)
    assert still_blocked.allowed is False
    assert still_blocked.retry_after_s == 20

    now += 20.0
    recovered = limiter.check(ip)
    assert recovered.allowed is True
    assert recovered.remaining_attempts == 5

    # Success clears failure streak
    limiter.record_failure(ip)
    limiter.record_failure(ip)
    limiter.record_success(ip)
    assert limiter.check(ip).remaining_attempts == 5


async def test_admin_auth_edge_cases(
    admin_service: tuple[AdminAuthService, AppSettingsRepository, AdminSessionRepository],
) -> None:
    svc, _settings_repo, _session_repo = admin_service

    # Password change & clear
    await svc.set_password("first-password-123")
    with pytest.raises(InvalidCredentialsError):
        await svc.change_password("wrong-current", "new-password-123")
    await svc.change_password("first-password-123", "second-password-123")
    assert await svc.verify_password("second-password-123") is True
    await svc.clear_password()
    assert await svc.has_password() is False

    # Validation errors on issue_session_cookie / issue_pat
    with pytest.raises(ValueError, match="ttl_hours"):
        await svc.issue_session_cookie(ttl_hours=0)
    with pytest.raises(ValueError, match="label"):
        await svc.issue_pat(label="   ")
    with pytest.raises(ValueError, match="ttl_hours"):
        await svc.issue_pat(label="ci", ttl_hours=0)

    # Malformed, wrong-type, unknown prefix, touch=False, revoke_by_token edge cases
    with pytest.raises(InvalidCredentialsError, match="Malformed"):
        await svc.verify_token("not-an-admin-token")

    cookie = await svc.issue_session_cookie(label="c1")
    with pytest.raises(InvalidCredentialsError, match="does not match"):
        await svc.verify_token(cookie.token, expected_type=AdminSessionType.PAT)

    unknown_pat = f"mfm_adm_00000000_{'Z' * 43}"
    with pytest.raises(InvalidCredentialsError, match="Unknown admin token"):
        await svc.verify_token(unknown_pat)

    no_touch = await svc.verify_token(cookie.token, touch=False)
    assert no_touch.id == cookie.session.id
    assert len(await svc.list_active_sessions(session_type=AdminSessionType.COOKIE)) == 1

    assert await svc.revoke_by_token("bad-format") is False
    assert await svc.revoke_by_token(unknown_pat) is False
    wrong_secret = f"{cookie.token[:-1]}{'Q' if cookie.token[-1] != 'Q' else 'R'}"
    assert await svc.revoke_by_token(wrong_secret) is False


def test_security_policy_from_settings_malformed_json_fails_closed() -> None:
    from mcp_for_mcp.db.repositories import AppSettings

    for bad_origins in ("{not-json", "123", "[123]"):
        settings = AppSettings(
            allowed_hosts_json='["127.0.0.1", "localhost"]',
            allowed_origins_json=bad_origins,
            lan_mode_enabled=False,
            updated_at="2026-12-16T00:00:00Z",
        )
        policy = SecurityPolicy.from_settings(settings)
        assert policy.allowed_origins == ()
        assert policy.deny_all_origins is True

        guard = DnsRebindingGuard(policy)
        # Even same-origin must fail closed when allowed_origins_json is malformed
        res_req = guard.check_request(
            host_header="localhost:8765",
            origin_header="http://localhost:8765",
        )
        assert res_req.allowed is False
        assert res_req.status_code == 403
        assert res_req.code == "ORIGIN_NOT_ALLOWED"

        res_hdrs = guard.check_headers(
            host_headers=["localhost:8765"],
            origin_headers=["http://localhost:8765"],
        )
        assert res_hdrs.allowed is False
        assert res_hdrs.status_code == 403
        assert res_hdrs.code == "ORIGIN_NOT_ALLOWED"

    # Malformed allowed_hosts_json also fails closed without raising
    bad_hosts_settings = AppSettings(
        allowed_hosts_json="{bad-hosts",
        allowed_origins_json="[]",
        lan_mode_enabled=False,
        updated_at="2026-12-16T00:00:00Z",
    )
    bad_hosts_policy = SecurityPolicy.from_settings(bad_hosts_settings)
    assert bad_hosts_policy.allowed_hosts == frozenset()
    assert (
        DnsRebindingGuard(bad_hosts_policy)
        .check_request(host_header="localhost:8765", origin_header=None)
        .allowed
        is False
    )
