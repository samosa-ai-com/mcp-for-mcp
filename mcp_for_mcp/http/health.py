"""Health and readiness HTTP endpoints."""

from __future__ import annotations

import inspect
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from mcp_for_mcp import __version__
from mcp_for_mcp.db.repositories import ReadinessStatus, UpstreamHealthState

_DEGRADED_UPSTREAM_STATES = frozenset(
    {
        UpstreamHealthState.STARTING,
        UpstreamHealthState.DEGRADED,
        UpstreamHealthState.RESTARTING,
        UpstreamHealthState.FAILED,
    }
)


class UpstreamSummary(BaseModel):
    """Aggregate upstream counts for `/readyz`."""

    total: int = 0
    enabled: int = 0
    healthy: int = 0
    degraded: int = 0
    failed: int = 0


class HealthzResponse(BaseModel):
    """Liveness probe response (`GET /healthz`)."""

    status: str = "ok"
    version: str = __version__
    uptime_s: int = 0


class ReadyzResponse(BaseModel):
    """Readiness probe response (`GET /readyz`)."""

    status: ReadinessStatus
    db: str
    vault: str
    upstreams: UpstreamSummary


class ReadinessProvider(Protocol):
    """Callable or object providing readiness snapshots."""

    def __call__(self) -> ReadyzResponse | Awaitable[ReadyzResponse]: ...


def readiness_http_status(status: ReadinessStatus) -> int:
    """Map canonical `ReadinessStatus` to HTTP status code."""
    if status in (ReadinessStatus.INITIALIZING, ReadinessStatus.UNAVAILABLE):
        return 503
    return 200


def _extract_snapshot_fields(
    item: Any,
) -> tuple[bool, str, UpstreamHealthState]:
    if isinstance(item, Mapping):
        enabled = bool(item.get("enabled", True))
        startup_mode = str(item.get("startup_mode", "eager"))
        raw_state = item.get("state", UpstreamHealthState.UNKNOWN)
    else:
        enabled = bool(getattr(item, "enabled", True))
        startup_mode = str(getattr(item, "startup_mode", "eager"))
        raw_state = getattr(item, "state", UpstreamHealthState.UNKNOWN)

    if isinstance(raw_state, UpstreamHealthState):
        state = raw_state
    else:
        state = UpstreamHealthState(str(raw_state))
    return enabled, startup_mode, state


def compute_readiness(
    *,
    initializing: bool = False,
    shutting_down: bool = False,
    db_ok: bool = True,
    vault_ok: bool = True,
    upstream_snapshots: Sequence[Any] = (),
) -> ReadyzResponse:
    """Compute canonical `/readyz` payload from subsystem & upstream health."""
    total = len(upstream_snapshots)
    enabled_count = 0
    healthy_count = 0
    degraded_count = 0
    failed_count = 0
    any_eager_unhealthy = False

    for item in upstream_snapshots:
        enabled, startup_mode, state = _extract_snapshot_fields(item)
        if not enabled or state == UpstreamHealthState.DISABLED:
            continue
        enabled_count += 1
        if state == UpstreamHealthState.HEALTHY:
            healthy_count += 1
        elif state == UpstreamHealthState.FAILED:
            failed_count += 1
            if startup_mode == "eager":
                any_eager_unhealthy = True
        elif state in _DEGRADED_UPSTREAM_STATES:
            degraded_count += 1
            if startup_mode == "eager":
                any_eager_unhealthy = True
        elif state == UpstreamHealthState.UNKNOWN and startup_mode == "eager":
            # An enabled eager upstream still in UNKNOWN after init counts as degraded.
            degraded_count += 1
            any_eager_unhealthy = True

    summary = UpstreamSummary(
        total=total,
        enabled=enabled_count,
        healthy=healthy_count,
        degraded=degraded_count,
        failed=failed_count,
    )

    if shutting_down:
        status = ReadinessStatus.UNAVAILABLE
    elif initializing:
        status = ReadinessStatus.INITIALIZING
    elif not db_ok or not vault_ok:
        status = ReadinessStatus.UNAVAILABLE
    elif any_eager_unhealthy:
        status = ReadinessStatus.DEGRADED
    else:
        status = ReadinessStatus.OK

    db_label = (
        "initializing"
        if initializing and not shutting_down
        else ("ok" if db_ok else "error")
    )
    vault_label = (
        "initializing"
        if initializing and not shutting_down
        else ("ok" if vault_ok else "error")
    )

    return ReadyzResponse(
        status=status,
        db=db_label,
        vault=vault_label,
        upstreams=summary,
    )


@dataclass(slots=True)
class GatewayHealthState:
    """Mutable gateway lifecycle & health state queried by `/healthz` and `/readyz`."""

    initializing: bool = True
    shutting_down: bool = False
    vault_ok: bool = True
    started_at: float = field(default_factory=time.monotonic)
    clock: Callable[[], float] = time.monotonic
    db_check: Callable[[], Awaitable[bool]] | None = None
    vault_check: Callable[[], Awaitable[bool] | bool] | None = None
    snapshots_provider: Callable[[], Sequence[Any] | Awaitable[Sequence[Any]]] | None = None
    readiness_override: Callable[[], ReadyzResponse | Awaitable[ReadyzResponse]] | None = None

    def uptime_s(self) -> int:
        return max(0, int(self.clock() - self.started_at))

    async def check_readiness(self) -> ReadyzResponse:
        if self.readiness_override is not None:
            res = self.readiness_override()
            if inspect.isawaitable(res):
                return await res
            return res

        db_ok = True
        if self.db_check is not None and not self.shutting_down and not self.initializing:
            try:
                db_ok = await self.db_check()
            except Exception:
                db_ok = False

        vault_ok = self.vault_ok
        if self.vault_check is not None and not self.shutting_down and not self.initializing:
            try:
                raw_vault = self.vault_check()
                vault_ok = bool(await raw_vault if inspect.isawaitable(raw_vault) else raw_vault)
            except Exception:
                vault_ok = False

        snapshots: Sequence[Any] = ()
        if self.snapshots_provider is not None:
            raw_snaps = self.snapshots_provider()
            snapshots = (
                await raw_snaps if inspect.isawaitable(raw_snaps) else raw_snaps
            )

        return compute_readiness(
            initializing=self.initializing,
            shutting_down=self.shutting_down,
            db_ok=db_ok,
            vault_ok=vault_ok,
            upstream_snapshots=snapshots,
        )


def create_health_router(
    health_state: GatewayHealthState | None = None,
    *,
    readiness_provider: Callable[[], ReadyzResponse | Awaitable[ReadyzResponse]] | None = None,
    version: str = __version__,
) -> APIRouter:
    """Create the unauthenticated `/healthz` and `/readyz` FastAPI router."""
    state = health_state or GatewayHealthState(initializing=False)
    router = APIRouter(tags=["health"])

    @router.get("/healthz", response_model=HealthzResponse)
    async def healthz() -> HealthzResponse:
        return HealthzResponse(
            status="ok",
            version=version,
            uptime_s=state.uptime_s(),
        )

    @router.get("/readyz", response_model=ReadyzResponse)
    async def readyz() -> JSONResponse:
        if readiness_provider is not None:
            raw = readiness_provider()
            report = await raw if inspect.isawaitable(raw) else raw
        else:
            report = await state.check_readiness()
        return JSONResponse(
            status_code=readiness_http_status(report.status),
            content=report.model_dump(mode="json"),
        )

    return router


__all__ = [
    "GatewayHealthState",
    "HealthzResponse",
    "ReadinessProvider",
    "ReadyzResponse",
    "UpstreamSummary",
    "compute_readiness",
    "create_health_router",
    "readiness_http_status",
]
