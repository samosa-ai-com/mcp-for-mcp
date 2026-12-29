# syntax=docker/dockerfile:1.7

# ---- Stage 1: Build React SPA into mcp_for_mcp/ui_dist ----
FROM node:22-slim AS frontend

WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY web/ ./
RUN npm run build \
    && test -f /app/mcp_for_mcp/ui_dist/index.html

# ---- Stage 2: Build Python wheel with bundled ui_dist ----
FROM python:3.15-slim AS builder

COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /uvx /usr/local/bin/

WORKDIR /app
COPY pyproject.toml README.md LICENSE NOTICE THIRD_PARTY_LICENSES.md ./
COPY mcp_for_mcp ./mcp_for_mcp
COPY --from=frontend /app/mcp_for_mcp/ui_dist ./mcp_for_mcp/ui_dist

RUN uv build --wheel --out-dir /wheels

# ---- Stage 3: Minimal non-root multi-runtime image (Python 3.12 + uv + Node 22) ----
FROM python:3.15-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Bundle pinned uv/uvx for Python stdio MCP servers
COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /uvx /usr/local/bin/

# Bundle Node.js 22 runtime (node, npm, npx) for Node stdio MCP servers
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
COPY --from=frontend /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Install built mcp-for-mcp wheel into system Python
COPY --from=builder /wheels/*.whl /tmp/wheels/
RUN uv pip install --system --no-cache /tmp/wheels/*.whl \
    && rm -rf /tmp/wheels

# Non-root runtime user (UID/GID 10001) and persistent /data volume
RUN groupadd --gid 10001 mfm \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/mfm --shell /bin/sh mfm \
    && mkdir -p /data \
    && chown -R 10001:10001 /data /home/mfm

COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/mfm-entrypoint.sh

ENV MFM_DATA_DIR=/data \
    MFM_IN_CONTAINER=1 \
    MFM_HOST=0.0.0.0 \
    MFM_PORT=8765 \
    PYTHONUNBUFFERED=1 \
    HOME=/home/mfm

VOLUME ["/data"]
EXPOSE 8765

USER 10001:10001
WORKDIR /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["python3", "-c", "import urllib.request, sys; r = urllib.request.urlopen('http://127.0.0.1:8765/healthz', timeout=4); sys.exit(0 if r.status == 200 else 1)"]

ENTRYPOINT ["/usr/local/bin/mfm-entrypoint.sh"]
CMD ["mcp-for-mcp", "serve", "--host", "0.0.0.0", "--port", "8765"]
