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
    LanAddress,
    LanPasswordRequiredError,
    SecurityPolicy,
    build_allowed_hosts,
    detect_lan_addresses,
    detect_lan_hosts,
    is_loopback_host,
    parse_ifconfig_output,
    parse_ip_addr_json,
    parse_proc_fib_trie,
    parse_windows_ipconfig,
    parse_windows_net_ip_json,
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


def test_parse_ip_addr_json_filters_and_labels_interfaces(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    sample = json.dumps(
        [
            {
                "ifname": "lo",
                "flags": ["LOOPBACK", "UP", "LOWER_UP"],
                "addr_info": [
                    {"family": "inet", "local": "127.0.0.1", "scope": "host"},
                    {"family": "inet6", "local": "::1", "scope": "host"},
                ],
            },
            {
                "ifname": "eth0",
                "flags": ["BROADCAST", "MULTICAST", "UP", "LOWER_UP"],
                "addr_info": [
                    {"family": "inet", "local": "192.168.1.42", "scope": "global"},
                    {"family": "inet6", "local": "fe80::1", "scope": "link"},
                    {
                        "family": "inet6",
                        "local": "2001:db8::temp",
                        "scope": "global",
                        "temporary": True,
                    },
                    {
                        "family": "inet6",
                        "local": "2001:db8::99",
                        "scope": "global",
                        "deprecated": True,
                    },
                    {
                        "family": "inet6",
                        "local": "2001:db8::55",
                        "scope": "global",
                        "preferred_life_time": 0,
                    },
                    {
                        "family": "inet6",
                        "local": "2001:db8::10",
                        "scope": "global",
                        "preferred_life_time": 3600,
                    },
                ],
            },
            {
                "ifname": "wlan0",
                "flags": ["BROADCAST", "MULTICAST", "UP", "LOWER_UP"],
                "addr_info": [
                    {"family": "inet", "local": "192.168.1.50", "scope": "global"},
                ],
            },
            {
                "ifname": "tailscale0",
                "flags": ["POINTOPOINT", "MULTICAST", "NOARP", "UP", "LOWER_UP"],
                "operstate": "UNKNOWN",
                "addr_info": [
                    {"family": "inet", "local": "100.64.12.34", "scope": "global"},
                    {"family": "inet6", "local": "fd7a:115c:a1e0::34", "scope": "global"},
                    {"family": "inet6", "local": "fe80::ts", "scope": "link"},
                ],
            },
            {
                "ifname": "wg0",
                "flags": ["POINTOPOINT", "NOARP", "UP", "LOWER_UP"],
                "operstate": "UNKNOWN",
                "addr_info": [
                    {"family": "inet", "local": "10.8.0.2", "scope": "global"},
                ],
            },
            {
                "ifname": "eth_down",
                "flags": ["BROADCAST", "MULTICAST"],
                "addr_info": [
                    {"family": "inet", "local": "192.168.99.9", "scope": "global"},
                ],
            },
            *[
                {
                    "ifname": name,
                    "flags": ["BROADCAST", "MULTICAST", "UP"],
                    "addr_info": [{"family": "inet", "local": ip, "scope": "global"}],
                }
                for name, ip in (
                    ("docker0", "172.17.0.1"),
                    ("br-abc123", "172.18.0.1"),
                    ("veth9999", "172.19.0.1"),
                    ("virbr0", "192.168.122.1"),
                    ("podman0", "10.88.0.1"),
                    ("lxcbr0", "10.0.3.1"),
                    ("lxdbr0", "10.10.10.1"),
                    ("cni0", "10.244.0.1"),
                    ("flannel.1", "10.244.1.0"),
                )
            ],
        ]
    )

    # First verify raw parser tags container bridges and drops loopback/link-local/temp/deprecated
    parsed = parse_ip_addr_json(sample)
    raw_ips = {item.address for item in parsed}
    assert "127.0.0.1" not in raw_ips
    assert "::1" not in raw_ips
    assert "fe80::1" not in raw_ips
    assert "2001:db8::temp" not in raw_ips
    assert "2001:db8::99" not in raw_ips
    assert "2001:db8::55" not in raw_ips
    assert "192.168.99.9" not in raw_ips
    assert "172.17.0.1" in raw_ips  # tagged virtual, filtered by detect_lan_addresses

    # Verify detect_lan_addresses excludes virtual bridges and orders deterministically
    monkeypatch.setattr("mcp_for_mcp.http.security.sys.platform", "linux")
    monkeypatch.setattr(
        "mcp_for_mcp.http.security._run_command_stdout",
        lambda *_args, **_kwargs: sample,
    )
    detected = detect_lan_addresses()
    assert [(a.label, a.address, a.family, a.kind) for a in detected] == [
        ("LAN (eth0)", "192.168.1.42", "ipv4", "lan"),
        ("LAN (wlan0)", "192.168.1.50", "ipv4", "lan"),
        ("Tailscale (tailscale0)", "100.64.12.34", "ipv4", "tailscale"),
        ("Interface (wg0)", "10.8.0.2", "ipv4", "interface"),
        ("LAN (eth0)", "2001:db8::10", "ipv6", "lan"),
        ("Tailscale (tailscale0)", "fd7a:115c:a1e0::34", "ipv6", "tailscale"),
    ]

    # When only virtual bridge interfaces exist, fallback keeps them usable
    docker_only = json.dumps(
        [
            {
                "ifname": "docker0",
                "flags": ["BROADCAST", "MULTICAST", "UP"],
                "addr_info": [{"family": "inet", "local": "172.17.0.1", "scope": "global"}],
            }
        ]
    )
    monkeypatch.setattr(
        "mcp_for_mcp.http.security._run_command_stdout",
        lambda *_args, **_kwargs: docker_only,
    )
    fallback = detect_lan_addresses()
    assert [(a.label, a.address, a.is_virtual_bridge) for a in fallback] == [
        ("Interface (docker0)", "172.17.0.1", True)
    ]


def test_parse_ifconfig_output_and_other_parsers() -> None:
    sample_ifconfig = """\
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet6 fe80::aabb%en0 prefixlen 64 scopeid 0x4
\tinet6 2001:db8::temp1 prefixlen 64 autoconf temporary
\tinet6 2001:db8::old1 prefixlen 64 deprecated
\tinet6 2001:db8::42 prefixlen 64 autoconf secured
\tinet 192.168.1.25 netmask 0xffffff00 broadcast 192.168.1.255
en1: flags=8822<BROADCAST,SMART,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.2.99 netmask 0xffffff00
utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280
\tinet 100.100.20.30 --> 100.100.20.30 netmask 0xffffffff
\tinet6 fd7a:115c:a1e0::20 prefixlen 48
docker0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST> mtu 1500
\tinet 172.17.0.1 netmask 0xffff0000
"""
    parsed = parse_ifconfig_output(sample_ifconfig)
    assert [(a.label, a.address, a.kind, a.is_virtual_bridge) for a in parsed] == [
        ("LAN (en0)", "2001:db8::42", "lan", False),
        ("LAN (en0)", "192.168.1.25", "lan", False),
        ("Tailscale (utun4)", "100.100.20.30", "tailscale", False),
        ("Tailscale (utun4)", "fd7a:115c:a1e0::20", "tailscale", False),
        ("Interface (docker0)", "172.17.0.1", "interface", True),
    ]

    # /proc/net/fib_trie fallback
    fib_sample = """\
Local:
  +-- 127.0.0.1/8 2 0 2
     |-- 127.0.0.1
        /32 host LOCAL
  |-- 192.168.1.77
     /32 host LOCAL
  |-- 100.64.5.6
     /32 host LOCAL
  |-- 169.254.1.2
     /32 host LOCAL
Main:
  |-- 10.99.99.99
     /32 host LOCAL
"""
    fib_parsed = parse_proc_fib_trie(fib_sample)
    assert [(a.label, a.address, a.kind) for a in fib_parsed] == [
        ("LAN IP", "192.168.1.77", "lan"),
        ("Tailscale", "100.64.5.6", "tailscale"),
    ]

    # Windows Get-NetIPAddress single-object JSON + Random IPv6 filtered
    win_single = (
        '{"InterfaceAlias":"Tailscale","IPAddress":"100.64.9.9",'
        '"AddressFamily":"IPv4","SuffixOrigin":"Manual","AddressState":"Preferred"}'
    )
    assert [(a.label, a.address, a.kind) for a in parse_windows_net_ip_json(win_single)] == [
        ("Tailscale (Tailscale)", "100.64.9.9", "tailscale")
    ]
    win_list = (
        '[{"InterfaceAlias":"Wi-Fi","IPAddress":"2001:db8::abcd",'
        '"AddressFamily":"IPv6","SuffixOrigin":"Random","AddressState":"Preferred"},'
        '{"InterfaceAlias":"Wi-Fi","IPAddress":"192.168.1.88",'
        '"AddressFamily":"IPv4","SuffixOrigin":"Dhcp","AddressState":"Preferred"}]'
    )
    assert [(a.label, a.address) for a in parse_windows_net_ip_json(win_list)] == [
        ("LAN (Wi-Fi)", "192.168.1.88")
    ]

    # Windows ipconfig parser skips temporary and link-local IPv6
    ipconfig_sample = """\
Wireless LAN adapter Wi-Fi:
   IPv6 Address. . . . . . . . . . . : 2001:db8::1234(Preferred)
   Temporary IPv6 Address. . . . . . : 2001:db8::temp(Preferred)
   Link-local IPv6 Address . . . . . : fe80::1%12(Preferred)
   IPv4 Address. . . . . . . . . . . : 192.168.1.44(Preferred)

Unknown adapter Tailscale:
   IPv4 Address. . . . . . . . . . . : 100.64.4.4(Preferred)
"""
    assert [(a.label, a.address, a.kind) for a in parse_windows_ipconfig(ipconfig_sample)] == [
        ("LAN (Wi-Fi)", "2001:db8::1234", "lan"),
        ("LAN (Wi-Fi)", "192.168.1.44", "lan"),
        ("Tailscale (Tailscale)", "100.64.4.4", "tailscale"),
    ]


def test_allowed_hosts_and_router_candidates_include_tailscale(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from mcp_for_mcp.api.routers.settings import _build_network_info
    from mcp_for_mcp.api.routers.snippets import _discover_candidate_base_urls
    from mcp_for_mcp.db.repositories import AppSettings

    mocked_addrs = (
        LanAddress(
            address="192.168.1.42",
            interface="eno1",
            family="ipv4",
            kind="lan",
            label="LAN (eno1)",
        ),
        LanAddress(
            address="100.64.12.34",
            interface="tailscale0",
            family="ipv4",
            kind="tailscale",
            label="Tailscale (tailscale0)",
        ),
        LanAddress(
            address="10.8.0.2",
            interface="wg0",
            family="ipv4",
            kind="interface",
            label="Interface (wg0)",
        ),
        LanAddress(
            address="fd7a:115c:a1e0::34",
            interface="tailscale0",
            family="ipv6",
            kind="tailscale",
            label="Tailscale (tailscale0)",
        ),
    )

    monkeypatch.setattr(
        "mcp_for_mcp.http.security.detect_lan_addresses",
        lambda **_kw: mocked_addrs,
    )
    monkeypatch.setattr(
        "mcp_for_mcp.api.routers.settings.detect_lan_addresses",
        lambda **_kw: mocked_addrs,
    )
    monkeypatch.setattr(
        "mcp_for_mcp.api.routers.snippets.detect_lan_addresses",
        lambda **_kw: mocked_addrs,
    )
    monkeypatch.setattr("mcp_for_mcp.http.security.socket.gethostname", lambda: "mybox")
    monkeypatch.setattr("mcp_for_mcp.api.routers.settings.socket.gethostname", lambda: "mybox")
    monkeypatch.setattr("mcp_for_mcp.api.routers.snippets.socket.gethostname", lambda: "mybox")

    assert "100.64.12.34" in detect_lan_hosts()
    assert "fd7a:115c:a1e0::34" in detect_lan_hosts()

    allowed = build_allowed_hosts(lan_mode_enabled=True)
    assert validate_host_header("100.64.12.34:8765", allowed).allowed is True
    assert validate_host_header("[fd7a:115c:a1e0::34]:8765", allowed).allowed is True
    assert validate_host_header("192.168.1.42:8765", allowed).allowed is True
    assert validate_host_header("10.8.0.2:8765", allowed).allowed is True

    fake_req = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(
                config=EnvConfig.from_env({"MFM_DATA_DIR": "/tmp/mfm-test"}),
                bind_host="0.0.0.0",
                bind_port=8765,
                effective_scheme="http",
                effective_tls_cert_path=None,
                effective_tls_key_path=None,
            )
        )
    )
    settings = AppSettings(updated_at="2026-12-16T00:00:00Z")
    net_info = _build_network_info(fake_req, settings, password_set=True)  # type: ignore[arg-type]
    assert net_info.detected_lan_ips == [
        "192.168.1.42",
        "100.64.12.34",
        "10.8.0.2",
        "fd7a:115c:a1e0::34",
    ]
    assert [(c.label, c.url, c.kind) for c in net_info.candidate_urls] == [
        ("Localhost (127.0.0.1)", "http://127.0.0.1:8765", "loopback"),
        ("LAN (eno1)", "http://192.168.1.42:8765", "lan_ip"),
        ("Tailscale (tailscale0)", "http://100.64.12.34:8765", "lan_ip"),
        ("Interface (wg0)", "http://10.8.0.2:8765", "lan_ip"),
        ("Tailscale (tailscale0)", "http://[fd7a:115c:a1e0::34]:8765", "lan_ip"),
        ("mDNS (mybox.local)", "http://mybox.local:8765", "mdns"),
    ]

    snippet_candidates = _discover_candidate_base_urls(fake_req)  # type: ignore[arg-type]
    assert [(c.label, c.url, c.kind) for c in snippet_candidates] == [
        ("LAN (eno1)", "http://192.168.1.42:8765", "lan_ip"),
        ("Tailscale (tailscale0)", "http://100.64.12.34:8765", "lan_ip"),
        ("Interface (wg0)", "http://10.8.0.2:8765", "lan_ip"),
        ("Tailscale (tailscale0)", "http://[fd7a:115c:a1e0::34]:8765", "lan_ip"),
        ("mDNS (mybox.local)", "http://mybox.local:8765", "mdns"),
        ("Localhost (127.0.0.1)", "http://127.0.0.1:8765", "loopback"),
    ]

    # HTTPS scheme preserves kind="https" while keeping interface labels
    fake_req.app.state.effective_scheme = "https"
    https_candidates = _discover_candidate_base_urls(fake_req)  # type: ignore[arg-type]
    assert all(c.kind == "https" for c in https_candidates)
    assert any(c.label == "Tailscale (tailscale0)" for c in https_candidates)
