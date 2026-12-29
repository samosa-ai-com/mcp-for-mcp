"""Tests for embedded React SPA mount, fallback, cache headers, and F-08 wiring."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver


def _make_config(tmp_path: Path) -> EnvConfig:
    data_dir = tmp_path / "data"
    return EnvConfig(
        data_dir=data_dir,
        host="127.0.0.1",
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
        vault_backend="encrypted_file",
    )


def _make_vault(cfg: EnvConfig, redactor: SecretRedactor) -> VaultResolver:
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    return VaultResolver(store, EnvLoader(cfg.env_file), redactor=redactor)


@asynccontextmanager
async def _gateway_client(
    tmp_path: Path,
    *,
    ui_dist_dir: Path,
) -> AsyncIterator[tuple[Any, httpx.AsyncClient]]:
    cfg = _make_config(tmp_path)
    redactor = SecretRedactor()
    vault = _make_vault(cfg, redactor)
    app = create_gateway_app(
        config=cfg,
        vault_resolver=vault,
        redactor=redactor,
        ui_dist_dir=ui_dist_dir,
    )
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            yield app, client


async def test_spa_missing_dist_returns_503_placeholder(tmp_path: Path) -> None:
    missing_dir = tmp_path / "missing_ui_dist"
    async with _gateway_client(tmp_path, ui_dist_dir=missing_dir) as (_app, client):
        res = await client.get("/")
        assert res.status_code == 503
        assert "text/html" in res.headers["content-type"]
        assert "UI Not Built" in res.text

        # Client-side route also returns 503 placeholder when dist is missing
        route_res = await client.get("/servers")
        assert route_res.status_code == 503
        assert "UI Not Built" in route_res.text

        # API unknown still returns JSON 404
        api_res = await client.get("/api/v1/does-not-exist")
        assert api_res.status_code == 404
        assert api_res.json()["error"]["code"] == "NOT_FOUND"


async def test_spa_serves_index_assets_and_preserves_api_mcp_routes(tmp_path: Path) -> None:
    dist_dir = tmp_path / "ui_dist"
    assets_dir = dist_dir / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / "index.html").write_text(
        "<!doctype html><html><body><div id='root'>SPA</div></body></html>",
        encoding="utf-8",
    )
    (assets_dir / "app-abc123.js").write_text(
        "console.log('mfm');",
        encoding="utf-8",
    )

    async with _gateway_client(tmp_path, ui_dist_dir=dist_dir) as (app, client):
        # Root serves index.html with no-cache
        root_res = await client.get("/")
        assert root_res.status_code == 200
        assert "SPA" in root_res.text
        assert "no-cache" in root_res.headers.get("cache-control", "")

        # Client-side SPA route falls back to index.html
        client_route_res = await client.get("/clients/agent-123")
        assert client_route_res.status_code == 200
        assert "SPA" in client_route_res.text

        # Hashed asset served with immutable cache header
        asset_res = await client.get("/assets/app-abc123.js")
        assert asset_res.status_code == 200
        assert "console.log('mfm');" in asset_res.text
        assert asset_res.headers.get("cache-control") == "public, max-age=31536000, immutable"

        # Missing file extension returns 404, not index.html
        missing_asset = await client.get("/assets/missing-xyz.js")
        assert missing_asset.status_code == 404

        # Path traversal attempt returns 404
        traversal = await client.get("/../secret.txt")
        assert traversal.status_code == 404

        # Unknown /api/v1/* still returns JSON 404
        api_404 = await client.get("/api/v1/unknown-endpoint")
        assert api_404.status_code == 404
        assert api_404.json()["error"]["code"] == "NOT_FOUND"

        # /docs and /openapi.json remain 404
        assert (await client.get("/docs")).status_code == 404
        assert (await client.get("/openapi.json")).status_code == 404

        # /mcp is NOT shadowed by SPA (unauthenticated request gets 401 from FastMCP auth)
        mcp_res = await client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        )
        assert mcp_res.status_code == 401

        # F-08: PrincipalMcpEndpoint rate_limiter is wired to active_rate_limiter
        principal_routes = [
            r
            for r in app.router.routes
            if getattr(r, "path", None) == "/p/{machine_slug}/{agent_slug}/mcp"
        ]
        assert len(principal_routes) == 1
        assert principal_routes[0].endpoint._rate_limiter is app.state.rate_limiter
