"""Canonical `/api/v1/*` error envelope and FastAPI exception handlers."""

from __future__ import annotations

from typing import Any

import structlog
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from mcp_for_mcp.auth.admin import AdminAuthError
from mcp_for_mcp.http.security import LanPasswordRequiredError
from mcp_for_mcp.vault.base import (
    InvalidSecretNameError,
    InvalidSecretRefError,
    SecretNotFoundError,
    VaultError,
    VaultTamperError,
    VaultUnavailableError,
)
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor

logger = structlog.get_logger("mcp_for_mcp.api.errors")

_HTTP_STATUS_CODES: dict[int, str] = {
    400: "BAD_REQUEST",
    401: "UNAUTHENTICATED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    409: "CONFLICT",
    415: "UNSUPPORTED_MEDIA_TYPE",
    422: "UNPROCESSABLE_ENTITY",
    429: "RATE_LIMITED",
    500: "INTERNAL_ERROR",
    503: "SERVICE_UNAVAILABLE",
}


class ApiError(Exception):
    """Typed control-plane error serialized into the canonical `{"error": ...}` envelope."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details if details is not None else {}
        self.headers = headers


def _get_redactor(request: Request) -> SecretRedactor:
    redactor = getattr(request.app.state, "redactor", None)
    if isinstance(redactor, SecretRedactor):
        return redactor
    return global_redactor


def error_envelope(
    code: str,
    message: str,
    details: dict[str, Any] | None = None,
    *,
    redactor: SecretRedactor | None = None,
) -> dict[str, Any]:
    """Build a redacted canonical error envelope."""
    active_redactor = redactor or global_redactor
    clean_message = active_redactor.scrub_str(message)
    clean_details = active_redactor.scrub_value(details or {})
    return {
        "error": {
            "code": code,
            "message": clean_message,
            "details": clean_details,
        }
    }


def _json_error_response(
    request: Request,
    *,
    status_code: int,
    code: str,
    message: str,
    details: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    payload = error_envelope(
        code=code,
        message=message,
        details=details,
        redactor=_get_redactor(request),
    )
    return JSONResponse(status_code=status_code, content=payload, headers=headers)


def register_api_exception_handlers(app: FastAPI) -> None:
    """Register canonical `/api/v1/*` exception handlers on the FastAPI app."""

    @app.exception_handler(ApiError)
    async def _handle_api_error(request: Request, exc: ApiError) -> JSONResponse:
        return _json_error_response(
            request,
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
            details=exc.details,
            headers=exc.headers,
        )

    @app.exception_handler(AdminAuthError)
    async def _handle_admin_auth_error(
        request: Request, exc: AdminAuthError
    ) -> JSONResponse:
        return _json_error_response(
            request,
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
        )

    @app.exception_handler(LanPasswordRequiredError)
    async def _handle_lan_password_required(
        request: Request, exc: LanPasswordRequiredError
    ) -> JSONResponse:
        return _json_error_response(
            request,
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
        )

    @app.exception_handler(VaultError)
    async def _handle_vault_error(request: Request, exc: VaultError) -> JSONResponse:
        if isinstance(exc, (InvalidSecretNameError, InvalidSecretRefError)):
            status_code, code = 400, "INVALID_SECRET_REF"
        elif isinstance(exc, SecretNotFoundError):
            status_code, code = 404, "NOT_FOUND"
        elif isinstance(exc, (VaultTamperError, VaultUnavailableError)):
            status_code, code = 503, "VAULT_UNAVAILABLE"
        else:
            status_code, code = 500, "INTERNAL_ERROR"
        return _json_error_response(
            request,
            status_code=status_code,
            code=code,
            message=str(exc),
        )

    @app.exception_handler(RequestValidationError)
    async def _handle_validation_error(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        redactor = _get_redactor(request)
        fields: list[dict[str, Any]] = []
        for err in exc.errors():
            fields.append(
                {
                    "loc": [str(part) for part in err.get("loc", ())],
                    "msg": redactor.scrub_str(str(err.get("msg", "Invalid value"))),
                    "type": str(err.get("type", "value_error")),
                }
            )
        return _json_error_response(
            request,
            status_code=422,
            code="UNPROCESSABLE_ENTITY",
            message="Request validation failed",
            details={"fields": fields},
        )

    @app.exception_handler(StarletteHTTPException)
    async def _handle_http_exception(
        request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        code = _HTTP_STATUS_CODES.get(exc.status_code, "HTTP_ERROR")
        detail = exc.detail if isinstance(exc.detail, str) else code
        return _json_error_response(
            request,
            status_code=exc.status_code,
            code=code,
            message=detail,
            headers=dict(exc.headers) if exc.headers else None,
        )

    @app.exception_handler(Exception)
    async def _handle_unhandled_exception(
        request: Request, exc: Exception
    ) -> JSONResponse:
        redactor = _get_redactor(request)
        logger.exception(
            "api.unhandled_exception",
            path=request.url.path,
            method=request.method,
            error=redactor.scrub_str(repr(exc)),
        )
        return _json_error_response(
            request,
            status_code=500,
            code="INTERNAL_ERROR",
            message="An internal server error occurred",
            details={},
        )


__all__ = [
    "ApiError",
    "error_envelope",
    "register_api_exception_handlers",
]
