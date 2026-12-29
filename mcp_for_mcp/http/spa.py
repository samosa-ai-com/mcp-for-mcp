"""Embedded React SPA static file & fallback server."""

from __future__ import annotations

from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, Response
from starlette.routing import Route

DEFAULT_UI_DIST_DIR = Path(__file__).resolve().parent.parent / "ui_dist"

_RESERVED_FIRST_SEGMENTS = frozenset(
    {
        "api",
        "docs",
        "healthz",
        "mcp",
        "messages",
        "openapi.json",
        "p",
        "readyz",
        "redoc",
        "sse",
    }
)

_MISSING_DIST_HTML = """<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>MCP for MCP — UI Not Built</title>
    <style>
      body {
        font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
        background: #0b0d11;
        color: #e5e7eb;
        display: grid;
        place-items: center;
        min-height: 100vh;
        margin: 0;
      }
      main {
        max-width: 34rem;
        padding: 2rem;
        border: 1px solid #1f242d;
        border-radius: 0.75rem;
        background: #11141b;
      }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        background: #1b202b;
        padding: 0.15rem 0.4rem;
        border-radius: 0.25rem;
      }
    </style>
  </head>
  <body>
    <main>
      <h1>MCP for MCP UI Not Built</h1>
      <p>
        The embedded React SPA bundle was not found in <code>mcp_for_mcp/ui_dist/</code>.
        Build it with <code>cd web &amp;&amp; npm ci &amp;&amp; npm run build</code>.
      </p>
    </main>
  </body>
</html>
"""


def _not_found_response(path: str) -> JSONResponse:
    return JSONResponse(
        {
            "error": {
                "code": "NOT_FOUND",
                "message": f"Not found: {path}",
                "details": {},
            }
        },
        status_code=404,
    )


def create_spa_app(dist_dir: Path | None = None) -> Starlette:
    """Create a Starlette ASGI app serving the built SPA with history fallback."""
    dist_root = (dist_dir or DEFAULT_UI_DIST_DIR).resolve()

    async def serve_spa(request: Request) -> Response:
        if request.method not in ("GET", "HEAD"):
            return JSONResponse(
                {
                    "error": {
                        "code": "METHOD_NOT_ALLOWED",
                        "message": f"Method {request.method} not allowed",
                        "details": {},
                    }
                },
                status_code=405,
            )

        raw_path = request.url.path
        rel_path = raw_path.lstrip("/")
        first_seg = rel_path.split("/", 1)[0] if rel_path else ""

        if first_seg in _RESERVED_FIRST_SEGMENTS:
            return _not_found_response(raw_path)

        index_file = dist_root / "index.html"
        has_dist = dist_root.is_dir() and index_file.is_file()

        if not has_dist:
            if rel_path and Path(rel_path).suffix:
                return _not_found_response(raw_path)
            return HTMLResponse(
                _MISSING_DIST_HTML,
                status_code=503,
                headers={"Cache-Control": "no-store"},
            )

        if rel_path:
            try:
                candidate = (dist_root / rel_path).resolve()
            except OSError:
                return _not_found_response(raw_path)

            if not candidate.is_relative_to(dist_root):
                return _not_found_response(raw_path)

            if candidate.is_file():
                if rel_path.startswith("assets/"):
                    cache_control = "public, max-age=31536000, immutable"
                elif rel_path == "index.html":
                    cache_control = "no-cache, no-store, must-revalidate"
                else:
                    cache_control = "public, max-age=3600"
                return FileResponse(candidate, headers={"Cache-Control": cache_control})

            if Path(rel_path).suffix:
                return _not_found_response(raw_path)

        return FileResponse(
            index_file,
            media_type="text/html",
            headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
        )

    return Starlette(
        routes=[
            Route("/", endpoint=serve_spa, methods=["GET", "HEAD"]),
            Route("/{path:path}", endpoint=serve_spa, methods=["GET", "HEAD"]),
        ]
    )


__all__ = ["DEFAULT_UI_DIST_DIR", "create_spa_app"]
