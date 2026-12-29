"""Admin Control Plane REST/SSE API package."""

from __future__ import annotations

from fastapi import APIRouter

from mcp_for_mcp.api.routers import (
    audit,
    auth,
    backup,
    clients,
    events,
    importers,
    rules,
    secrets,
    servers,
    settings,
    snippets,
    tester,
    tools,
)


def create_api_v1_router() -> APIRouter:
    """Build the `/api/v1` router mounting all core admin CRUD routers."""
    router = APIRouter()
    router.include_router(auth.router)
    router.include_router(settings.router)
    router.include_router(tester.router)
    router.include_router(servers.router)
    router.include_router(snippets.router)
    router.include_router(clients.router)
    router.include_router(rules.router)
    router.include_router(secrets.router)
    router.include_router(importers.router)
    router.include_router(backup.router)
    router.include_router(tools.router)
    router.include_router(audit.router)
    router.include_router(events.router)
    return router


__all__ = ["create_api_v1_router"]
