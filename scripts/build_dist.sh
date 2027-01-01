#!/usr/bin/env bash
set -euo pipefail

RUN_SMOKE=0
for arg in "$@"; do
  case "$arg" in
    --smoke)
      RUN_SMOKE=1
      ;;
    -h|--help)
      echo "Usage: $0 [--smoke]"
      echo "  --smoke   Also run isolated temp-dir uvx serve smoke test (/healthz, /, SIGTERM)"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

echo "==> Checking version consistency"
EXPECTED_VERSION="$(python3 - <<'PY'
import json, re, tomllib
from pathlib import Path

with open("pyproject.toml", "rb") as f:
    pyproject_ver = tomllib.load(f)["project"]["version"]

web_pkg_ver = json.loads(Path("web/package.json").read_text(encoding="utf-8"))["version"]

init_text = Path("mcp_for_mcp/__init__.py").read_text(encoding="utf-8")
init_matches = re.findall(r'^__version__\s*=\s*"([^"]+)"', init_text, re.MULTILINE)
assert len(init_matches) == 1, f"Expected 1 __version__ in mcp_for_mcp/__init__.py, found {init_matches}"
init_ver = init_matches[0]

install_sh_text = Path("install/install.sh").read_text(encoding="utf-8")
sh_matches = re.findall(r'^VERSION="\$\{MFM_VERSION:-([^"}]+)\}"', install_sh_text, re.MULTILINE)
assert len(sh_matches) == 1, f"Expected 1 MFM_VERSION default in install/install.sh, found {sh_matches}"
sh_ver = sh_matches[0]

install_ps1_text = Path("install/install.ps1").read_text(encoding="utf-8")
ps1_param_matches = re.findall(
    r"""^\s*\[string\]\$Version\s*=\s*(['"])([^'"]+)\1""",
    install_ps1_text,
    re.MULTILINE,
)
assert len(ps1_param_matches) == 1, (
    f"Expected 1 [string]$Version default in install/install.ps1, found {ps1_param_matches}"
)
ps1_param_ver = ps1_param_matches[0][1]

ps1_doc_matches = re.findall(
    r"Target mcp-for-mcp package version when installing from PyPI \(default:\s*([^)]+)\)\.",
    install_ps1_text,
)
assert len(ps1_doc_matches) == 1, (
    f"Expected 1 .PARAMETER Version default doc in install/install.ps1, found {ps1_doc_matches}"
)
ps1_doc_ver = ps1_doc_matches[0]

compose_text = Path("docker-compose.yml").read_text(encoding="utf-8")
compose_matches = re.findall(
    r"image: ghcr\.io/samosa-ai-com/mcp-for-mcp:\$\{MFM_VERSION:-([^}]+)\}", compose_text
)
assert len(compose_matches) == 1, (
    f"Expected 1 image version default in docker-compose.yml, found {compose_matches}"
)
compose_ver = compose_matches[0]

versions = {
    "pyproject.toml": pyproject_ver,
    "mcp_for_mcp/__init__.py": init_ver,
    "web/package.json": web_pkg_ver,
    "install/install.sh": sh_ver,
    "install/install.ps1 (param)": ps1_param_ver,
    "install/install.ps1 (help)": ps1_doc_ver,
    "docker-compose.yml": compose_ver,
}
unique_versions = set(versions.values())
assert len(unique_versions) == 1, f"Version mismatch: {versions}"
print(pyproject_ver)
PY
)"
echo "Version: $EXPECTED_VERSION"

echo "==> Checking OpenAPI snapshot drift"
uv run python -m mcp_for_mcp.api.export_openapi --check

echo "==> Building frontend SPA into mcp_for_mcp/ui_dist"
(
  cd web
  npm ci
  npm run build
)

if [[ ! -f "mcp_for_mcp/ui_dist/index.html" ]]; then
  echo "ERROR: Frontend build did not produce mcp_for_mcp/ui_dist/index.html" >&2
  exit 1
fi

echo "==> Building sdist and wheel with uv build"
rm -rf dist
# Builds the wheel from the sdist, which proves the sdist is complete.
uv build

WHEEL_FILES=(dist/*.whl)
SDIST_FILES=(dist/*.tar.gz)
if [[ ${#WHEEL_FILES[@]} -ne 1 || ! -f "${WHEEL_FILES[0]}" ]]; then
  echo "ERROR: Expected exactly 1 wheel in dist/, found: ${WHEEL_FILES[*]}" >&2
  exit 1
fi
if [[ ${#SDIST_FILES[@]} -ne 1 || ! -f "${SDIST_FILES[0]}" ]]; then
  echo "ERROR: Expected exactly 1 sdist in dist/, found: ${SDIST_FILES[*]}" >&2
  exit 1
fi

WHEEL_PATH="$(cd "$(dirname "${WHEEL_FILES[0]}")" && pwd)/$(basename "${WHEEL_FILES[0]}")"
SDIST_PATH="$(cd "$(dirname "${SDIST_FILES[0]}")" && pwd)/$(basename "${SDIST_FILES[0]}")"
echo "Built wheel: $WHEEL_PATH"
echo "Built sdist: $SDIST_PATH"

echo "==> Verifying wheel contents"
WHEEL_LISTING="$(unzip -Z1 "$WHEEL_PATH")"

for required_pattern in \
  '^mcp_for_mcp/ui_dist/index\.html$' \
  '\.dist-info/licenses/LICENSE$' \
  '\.dist-info/licenses/NOTICE$' \
  '\.dist-info/licenses/THIRD_PARTY_LICENSES\.md$'
do
  if ! grep -Eq "$required_pattern" <<< "$WHEEL_LISTING"; then
    echo "ERROR: Wheel missing required entry matching: $required_pattern" >&2
    exit 1
  fi
done

FORBIDDEN_REGEX='(^|/)(reference|spike)(/|$)|(^|/)(\.env(\..*)?|secrets\.enc|master\.key)$'
if grep -Eq "$FORBIDDEN_REGEX" <<< "$WHEEL_LISTING"; then
  echo "ERROR: Wheel contains forbidden path(s):" >&2
  grep -E "$FORBIDDEN_REGEX" <<< "$WHEEL_LISTING" >&2
  exit 1
fi
echo "Wheel contents verified clean."

echo "==> Verifying sdist contents"
SDIST_LISTING="$(tar -tzf "$SDIST_PATH")"

for required_sdist in \
  '/web/package\.json$' \
  '/mcp_for_mcp/ui_dist/index\.html$' \
  '/scripts/build_dist\.sh$' \
  '/docs/openapi\.json$' \
  '/LICENSE$' \
  '/NOTICE$' \
  '/THIRD_PARTY_LICENSES\.md$'
do
  if ! grep -Eq "$required_sdist" <<< "$SDIST_LISTING"; then
    echo "ERROR: Sdist missing required entry matching: $required_sdist" >&2
    exit 1
  fi
done

if grep -Eq "$FORBIDDEN_REGEX" <<< "$SDIST_LISTING"; then
  echo "ERROR: Sdist contains forbidden path(s):" >&2
  grep -E "$FORBIDDEN_REGEX" <<< "$SDIST_LISTING" >&2
  exit 1
fi
echo "Sdist contents verified clean."

echo "==> Checking that PyPI will accept and render the package metadata"
uvx twine check --strict "$WHEEL_PATH" "$SDIST_PATH"
RELATIVE_LINKS="$(unzip -p "$WHEEL_PATH" '*.dist-info/METADATA' | grep -nE '\]\((\./|\.\./|docs/)|src="docs/' || true)"
if [[ -n "$RELATIVE_LINKS" ]]; then
  echo "ERROR: The PyPI description has relative links, which break on PyPI:" >&2
  echo "$RELATIVE_LINKS" >&2
  exit 1
fi

echo "==> Running uvx --version smoke check"
VERSION_OUT="$(uvx --from "$WHEEL_PATH" mcp-for-mcp --version)"
echo "$VERSION_OUT"
if [[ "$VERSION_OUT" != *"$EXPECTED_VERSION"* ]]; then
  echo "ERROR: Unexpected --version output: $VERSION_OUT (expected $EXPECTED_VERSION)" >&2
  exit 1
fi

if [[ "$RUN_SMOKE" -eq 1 ]]; then
  echo "==> Running isolated temp-dir uvx serve smoke test"
  SMOKE_DIR="$(mktemp -d)"
  SERVER_PID=""
  cleanup_smoke() {
    if [[ -n "${SERVER_PID:-}" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -TERM "$SERVER_PID" 2>/dev/null || true
      wait "$SERVER_PID" 2>/dev/null || true
    fi
    rm -rf "$SMOKE_DIR"
  }
  trap cleanup_smoke EXIT

  PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
  mkdir -p "$SMOKE_DIR/data"
  (
    cd "$SMOKE_DIR"
    exec env MFM_DATA_DIR="$SMOKE_DIR/data" \
      uvx --from "$WHEEL_PATH" mcp-for-mcp serve --host 127.0.0.1 --port "$PORT"
  ) >"$SMOKE_DIR/server.log" 2>&1 &
  SERVER_PID=$!

  READY=0
  for _ in $(seq 1 30); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "ERROR: Server process exited prematurely. Log:" >&2
      cat "$SMOKE_DIR/server.log" >&2 || true
      exit 1
    fi
    if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 0.5
  done

  if [[ "$READY" -ne 1 ]]; then
    echo "ERROR: Timed out waiting for /healthz on 127.0.0.1:$PORT. Log:" >&2
    cat "$SMOKE_DIR/server.log" >&2 || true
    exit 1
  fi

  HEALTH_STATUS="$(curl -sS -o "$SMOKE_DIR/healthz.json" -w "%{http_code}" "http://127.0.0.1:$PORT/healthz")"
  echo "GET /healthz -> HTTP $HEALTH_STATUS: $(cat "$SMOKE_DIR/healthz.json")"
  [[ "$HEALTH_STATUS" == "200" ]]

  SPA_STATUS="$(curl -sS -o "$SMOKE_DIR/index.html" -w "%{http_code}" "http://127.0.0.1:$PORT/")"
  echo "GET / -> HTTP $SPA_STATUS ($(wc -c < "$SMOKE_DIR/index.html") bytes)"
  [[ "$SPA_STATUS" == "200" ]]
  if ! grep -q '<div id="root"' "$SMOKE_DIR/index.html"; then
    echo "ERROR: GET / did not contain <div id=\"root\"" >&2
    exit 1
  fi

  echo "Sending SIGTERM to PID $SERVER_PID..."
  kill -TERM "$SERVER_PID"
  wait "$SERVER_PID" || true
  SERVER_PID=""
  echo "Isolated serve smoke passed cleanly."
fi

echo "==> build_dist.sh completed successfully"
