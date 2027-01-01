#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
INSTALLER="${REPO_ROOT}/install/install.sh"

echo "==> Checking installer exists"
test -f "$INSTALLER"

echo "==> Running sh -n syntax check on install/install.sh"
sh -n "$INSTALLER"

if command -v shellcheck >/dev/null 2>&1; then
    echo "==> Running shellcheck -s sh on install/install.sh"
    shellcheck -s sh "$INSTALLER"
else
    echo "==> shellcheck not found on PATH; skipping shellcheck (CI covers this)"
fi

echo "==> Testing --help (default version parity and MFM_VERSION override)"
EXPECTED_VERSION="$(sed -n 's/^version = "\([^"]*\)"/\1/p' "${REPO_ROOT}/pyproject.toml" | head -n 1)"
test -n "$EXPECTED_VERSION"
HELP_OUT="$(sh "$INSTALLER" --help)"
echo "$HELP_OUT" | grep -q "Usage:"
echo "$HELP_OUT" | grep -q -- "--service"
echo "$HELP_OUT" | grep -q -- "--dry-run"
echo "$HELP_OUT" | grep -Fq "(v${EXPECTED_VERSION})"
echo "$HELP_OUT" | grep -Fq "(default: ${EXPECTED_VERSION};"
echo "$HELP_OUT" | grep -Fq "GitHub Release"
echo "$HELP_OUT" | grep -Fq "MFM_RELEASE_REPO"
echo "$HELP_OUT" | grep -Fq "MFM_RELEASE_BASE_URL"
if echo "$HELP_OUT" | grep -q "M6"; then
    echo "ERROR: --help output still contains stale M6 reference" >&2
    exit 1
fi
HELP_OVERRIDE_OUT="$(MFM_VERSION="9.9.9-test" sh "$INSTALLER" --help)"
echo "$HELP_OVERRIDE_OUT" | grep -Fq "(v9.9.9-test)"
echo "$HELP_OVERRIDE_OUT" | grep -Fq "(default: 9.9.9-test;"

echo "==> Testing --dry-run (uv asset URL + checksum resolution)"
DRY_OUT="$(sh "$INSTALLER" --dry-run)"
echo "$DRY_OUT"
echo "$DRY_OUT" | grep -q "uv asset URL    : https://github.com/astral-sh/uv/releases/download/"
echo "$DRY_OUT" | grep -qE "uv expected sha : [0-9a-f]{64}"
echo "$DRY_OUT" | grep -q "gateway install :"

echo "==> Testing --dry-run --service --no-start"
DRY_SVC_OUT="$(sh "$INSTALLER" --dry-run --service --no-start)"
echo "$DRY_SVC_OUT" | grep -q "service unit    :"
echo "$DRY_SVC_OUT" | grep -q "skipped (--no-start)"

echo "==> Testing unknown option rejection"
if sh "$INSTALLER" --definitely-unknown-flag >/dev/null 2>&1; then
    echo "ERROR: Expected unknown option to fail" >&2
    exit 1
fi

echo "==> Running isolated temp-HOME install.sh --no-start from built wheel"
TMP_HOME="$(mktemp -d "${TMPDIR:-/tmp}/mfm-installer-smoke.XXXXXX")"
cleanup() {
    rm -rf "$TMP_HOME"
}
trap cleanup EXIT

WHEEL_TO_INSTALL="${MFM_WHEEL:-}"
if [ -z "$WHEEL_TO_INSTALL" ]; then
    for candidate in "${REPO_ROOT}"/dist/mcp_for_mcp-*.whl; do
        if [ -f "$candidate" ]; then
            WHEEL_TO_INSTALL="$candidate"
            break
        fi
    done
fi

if [ -z "$WHEEL_TO_INSTALL" ]; then
    if ! command -v uv >/dev/null 2>&1; then
        echo "ERROR: No wheel in dist/ and 'uv' not available to build one." >&2
        exit 1
    fi
    echo "==> Building wheel into temp wheelhouse for isolated install smoke"
    uv build --wheel --out-dir "${TMP_HOME}/wheelhouse" >/dev/null
    for candidate in "${TMP_HOME}"/wheelhouse/mcp_for_mcp-*.whl; do
        if [ -f "$candidate" ]; then
            WHEEL_TO_INSTALL="$candidate"
            break
        fi
    done
fi

if [ -z "$WHEEL_TO_INSTALL" ] || [ ! -f "$WHEEL_TO_INSTALL" ]; then
    echo "ERROR: Failed to locate built wheel for installer smoke." >&2
    exit 1
fi

HOME="$TMP_HOME" \
UV_TOOL_DIR="$TMP_HOME/uv-tools" \
UV_TOOL_BIN_DIR="$TMP_HOME/.local/bin" \
MFM_WHEEL="$WHEEL_TO_INSTALL" \
MFM_DISABLE_UPDATE_CHECK=1 \
    sh "$INSTALLER" --no-start

INSTALLED_BIN="$TMP_HOME/.local/bin/mcp-for-mcp"
if [ ! -x "$INSTALLED_BIN" ]; then
    echo "ERROR: Expected installed binary at $INSTALLED_BIN" >&2
    exit 1
fi

VER_OUT="$("$INSTALLED_BIN" --version)"
echo "Installed CLI version: $VER_OUT"
echo "$VER_OUT" | grep -qE "^mcp-for-mcp [0-9]+\.[0-9]+\.[0-9]+"

echo "==> Testing fail-closed behavior on empty upstream .sha256 sidecar"
STUB_BIN="$TMP_HOME/empty-sha-bin"
mkdir -p "$STUB_BIN"
cat > "$STUB_BIN/uv" <<'EOF'
#!/bin/sh
echo "uv 0.0.1"
EOF
cat > "$STUB_BIN/curl" <<'EOF'
#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then
        shift
        out="$1"
    fi
    shift
done
if [ -n "$out" ]; then
    : > "$out"
fi
EOF
chmod +x "$STUB_BIN/uv" "$STUB_BIN/curl"

EMPTY_SHA_HOME="$TMP_HOME/empty-sha-home"
mkdir -p "$EMPTY_SHA_HOME"
set +e
EMPTY_SHA_ERR="$(HOME="$EMPTY_SHA_HOME" PATH="$STUB_BIN:/usr/bin:/bin" MFM_WHEEL="$WHEEL_TO_INSTALL" sh "$INSTALLER" --no-start 2>&1)"
EMPTY_SHA_RC=$?
set -e
if [ "$EMPTY_SHA_RC" -eq 0 ]; then
    echo "ERROR: Expected install.sh to fail closed when upstream .sha256 is empty" >&2
    exit 1
fi
echo "$EMPTY_SHA_ERR" | grep -q "empty or malformed"

echo "==> Testing offline --dry-run GitHub Release fallback (standalone + piped curl|sh)"
REMOTE_DIR="$TMP_HOME/remote-install"
mkdir -p "$REMOTE_DIR"
cp "$INSTALLER" "$REMOTE_DIR/install.sh"
NO_NET_BIN="$TMP_HOME/no-net-bin"
mkdir -p "$NO_NET_BIN"
CURL_CALLED_MARKER="$TMP_HOME/curl-was-called"
cat > "$NO_NET_BIN/curl" <<EOF
#!/bin/sh
: > "$CURL_CALLED_MARKER"
exit 99
EOF
chmod +x "$NO_NET_BIN/curl"

EXPECTED_RELEASE_URL="https://github.com/samosa-ai-com/mcp-for-mcp/releases/download/v${EXPECTED_VERSION}/mcp_for_mcp-${EXPECTED_VERSION}-py3-none-any.whl"
EXPECTED_SHA256SUMS_URL="https://github.com/samosa-ai-com/mcp-for-mcp/releases/download/v${EXPECTED_VERSION}/SHA256SUMS"
REMOTE_DRY_OUT="$(cd "$REMOTE_DIR" && PATH="$NO_NET_BIN:$PATH" sh "$REMOTE_DIR/install.sh" --dry-run)"
echo "$REMOTE_DRY_OUT" | grep -Fq "release URL     : ${EXPECTED_RELEASE_URL}"
echo "$REMOTE_DRY_OUT" | grep -Fq "release sha256  : ${EXPECTED_SHA256SUMS_URL}"
echo "$REMOTE_DRY_OUT" | grep -Fq "PyPI fallback   : uv tool install --python 3.12 mcp-for-mcp==${EXPECTED_VERSION}"
if [ -e "$CURL_CALLED_MARKER" ]; then
    echo "ERROR: --dry-run must not invoke curl / perform network I/O" >&2
    exit 1
fi

PIPED_DRY_OUT="$(cd "$REMOTE_DIR" && PATH="$NO_NET_BIN:$PATH" MFM_VERSION="9.9.9-test" sh -s -- --dry-run < "$INSTALLER")"
echo "$PIPED_DRY_OUT" | grep -Fq "https://github.com/samosa-ai-com/mcp-for-mcp/releases/download/v9.9.9-test/mcp_for_mcp-9.9.9-test-py3-none-any.whl"
echo "$PIPED_DRY_OUT" | grep -Fq "mcp-for-mcp==9.9.9-test"
if [ -e "$CURL_CALLED_MARKER" ]; then
    echo "ERROR: piped --dry-run must not invoke curl / perform network I/O" >&2
    exit 1
fi

echo "==> Testing GitHub Release wheel download, validation, cleanup, and PyPI fallback"
FAKE_BIN="$TMP_HOME/fake-release-bin"
mkdir -p "$FAKE_BIN"
UV_ARGS_LOG="$TMP_HOME/uv-args.log"
CURL_ARGS_LOG="$TMP_HOME/curl-args.log"
cat > "$FAKE_BIN/uv" <<EOF
#!/bin/sh
if [ "\${1:-}" = "--version" ]; then
    echo "uv 99.0.0"
    exit 0
fi
printf '%s\n' "\$*" > "$UV_ARGS_LOG"
# Verify temp wheel file exists while uv runs when passed a .whl path.
last=""
for arg in "\$@"; do
    last="\$arg"
done
case "\$last" in
    *.whl)
        test -s "\$last" || exit 42
        ;;
esac
mkdir -p "\$UV_TOOL_BIN_DIR"
printf '#!/bin/sh\necho mcp-for-mcp 0.0.0\n' > "\$UV_TOOL_BIN_DIR/mcp-for-mcp"
chmod +x "\$UV_TOOL_BIN_DIR/mcp-for-mcp"
EOF
cat > "$FAKE_BIN/curl" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$CURL_ARGS_LOG"
out=""
url=""
while [ "\$#" -gt 0 ]; do
    if [ "\$1" = "-o" ]; then
        shift
        out="\$1"
    else
        url="\$1"
    fi
    shift
done
case "\$url" in
    */SHA256SUMS)
        case "\${STUB_SUMS_MODE:-ok}" in
            ok)
                if command -v sha256sum >/dev/null 2>&1; then
                    whl_sha="\$(sha256sum "$WHEEL_TO_INSTALL" | awk '{print \$1}')"
                else
                    whl_sha="\$(shasum -a 256 "$WHEEL_TO_INSTALL" | awk '{print \$1}')"
                fi
                printf '%s  mcp_for_mcp-%s-py3-none-any.whl\n' "\$whl_sha" "$EXPECTED_VERSION" > "\$out"
                ;;
            mismatch)
                printf '0000000000000000000000000000000000000000000000000000000000000000  mcp_for_mcp-%s-py3-none-any.whl\n' "$EXPECTED_VERSION" > "\$out"
                ;;
            missing-entry)
                printf '1111111111111111111111111111111111111111111111111111111111111111  other.whl\n' > "\$out"
                ;;
            empty)
                : > "\$out"
                ;;
            fail)
                exit 22
                ;;
        esac
        exit 0
        ;;
esac
case "\${STUB_CURL_MODE:-ok}" in
    ok)
        cp "$WHEEL_TO_INSTALL" "\$out"
        ;;
    fail)
        exit 22
        ;;
    empty)
        : > "\$out"
        ;;
    invalid)
        printf '<html>404 Not Found</html>\n' > "\$out"
        ;;
esac
EOF
chmod +x "$FAKE_BIN/uv" "$FAKE_BIN/curl"

# Case 1: Successful GitHub Release wheel download + SHA256SUMS verification + cleanup after exit
REL_HOME_OK="$TMP_HOME/rel-home-ok"
mkdir -p "$REL_HOME_OK"
rm -f "$UV_ARGS_LOG" "$CURL_ARGS_LOG"
(
    cd "$REMOTE_DIR"
    HOME="$REL_HOME_OK" \
    UV_TOOL_DIR="$REL_HOME_OK/uv-tools" \
    UV_TOOL_BIN_DIR="$REL_HOME_OK/.local/bin" \
    PATH="$FAKE_BIN:$PATH" \
    STUB_CURL_MODE=ok \
        sh -s -- --no-start < "$INSTALLER"
)
grep -Fq -- "-fsSL" "$CURL_ARGS_LOG"
grep -Fq "$EXPECTED_RELEASE_URL" "$CURL_ARGS_LOG"
grep -Fq "$EXPECTED_SHA256SUMS_URL" "$CURL_ARGS_LOG"
UV_CALL_OK="$(cat "$UV_ARGS_LOG")"
echo "$UV_CALL_OK" | grep -Fq "mcp_for_mcp-${EXPECTED_VERSION}-py3-none-any.whl"
TEMP_WHL_USED="${UV_CALL_OK##* }"
if [ -e "$TEMP_WHL_USED" ]; then
    echo "ERROR: Expected temp downloaded wheel '$TEMP_WHL_USED' to be cleaned up" >&2
    exit 1
fi

# Case 1b: SHA256SUMS mismatch / missing entry / empty / fetch failure -> fail closed
for bad_sums_mode in mismatch missing-entry empty fail; do
    BAD_SUMS_HOME="$TMP_HOME/rel-home-sums-${bad_sums_mode}"
    mkdir -p "$BAD_SUMS_HOME"
    rm -f "$UV_ARGS_LOG" "$CURL_ARGS_LOG"
    set +e
    BAD_SUMS_OUT="$(
        cd "$REMOTE_DIR"
        HOME="$BAD_SUMS_HOME" \
        UV_TOOL_DIR="$BAD_SUMS_HOME/uv-tools" \
        UV_TOOL_BIN_DIR="$BAD_SUMS_HOME/.local/bin" \
        PATH="$FAKE_BIN:$PATH" \
        STUB_CURL_MODE=ok \
        STUB_SUMS_MODE="$bad_sums_mode" \
            sh "$REMOTE_DIR/install.sh" --no-start 2>&1
    )"
    BAD_SUMS_RC=$?
    set -e
    if [ "$BAD_SUMS_RC" -eq 0 ]; then
        echo "ERROR: Expected install.sh to fail closed for SHA256SUMS mode '${bad_sums_mode}'" >&2
        exit 1
    fi
    if [ -e "$UV_ARGS_LOG" ]; then
        echo "ERROR: uv tool install must not run when SHA256SUMS mode '${bad_sums_mode}' fails" >&2
        exit 1
    fi
    echo "$BAD_SUMS_OUT" | grep -qiE "sha-?256"
done

# Case 1c: Verification works with shasum fallback when sha256sum is absent
if command -v shasum >/dev/null 2>&1; then
    NO_SHA256SUM_BIN="$TMP_HOME/no-sha256sum-bin"
    mkdir -p "$NO_SHA256SUM_BIN"
    cp "$FAKE_BIN/uv" "$NO_SHA256SUM_BIN/uv"
    cp "$FAKE_BIN/curl" "$NO_SHA256SUM_BIN/curl"
    for tool in sh uname awk sed dirname mktemp rm mkdir chmod cat head tr od unzip shasum cp; do
        tool_path="$(command -v "$tool" 2>/dev/null || true)"
        if [ -n "$tool_path" ]; then
            ln -sf "$tool_path" "$NO_SHA256SUM_BIN/$tool"
        fi
    done
    REL_HOME_SHASUM="$TMP_HOME/rel-home-shasum"
    mkdir -p "$REL_HOME_SHASUM"
    rm -f "$UV_ARGS_LOG" "$CURL_ARGS_LOG"
    (
        cd "$REMOTE_DIR"
        HOME="$REL_HOME_SHASUM" \
        UV_TOOL_DIR="$REL_HOME_SHASUM/uv-tools" \
        UV_TOOL_BIN_DIR="$REL_HOME_SHASUM/.local/bin" \
        PATH="$NO_SHA256SUM_BIN" \
        STUB_CURL_MODE=ok \
            sh "$REMOTE_DIR/install.sh" --no-start
    )
    grep -Fq "mcp_for_mcp-${EXPECTED_VERSION}-py3-none-any.whl" "$UV_ARGS_LOG"
fi

# Case 2: MFM_RELEASE_BASE_URL override (trailing slash trimmed)
REL_HOME_BASE="$TMP_HOME/rel-home-base"
mkdir -p "$REL_HOME_BASE"
rm -f "$UV_ARGS_LOG" "$CURL_ARGS_LOG"
(
    cd "$REMOTE_DIR"
    HOME="$REL_HOME_BASE" \
    UV_TOOL_DIR="$REL_HOME_BASE/uv-tools" \
    UV_TOOL_BIN_DIR="$REL_HOME_BASE/.local/bin" \
    MFM_RELEASE_BASE_URL="https://example.invalid/releases/" \
    PATH="$FAKE_BIN:$PATH" \
    STUB_CURL_MODE=ok \
        sh "$REMOTE_DIR/install.sh" --no-start
)
grep -Fq "https://example.invalid/releases/v${EXPECTED_VERSION}/mcp_for_mcp-${EXPECTED_VERSION}-py3-none-any.whl" "$CURL_ARGS_LOG"
grep -Fq "https://example.invalid/releases/v${EXPECTED_VERSION}/SHA256SUMS" "$CURL_ARGS_LOG"

# Case 3: Download failure -> warning + PyPI fallback
REL_HOME_FAIL="$TMP_HOME/rel-home-fail"
mkdir -p "$REL_HOME_FAIL"
rm -f "$UV_ARGS_LOG" "$CURL_ARGS_LOG"
FALLBACK_OUT="$(
    cd "$REMOTE_DIR"
    HOME="$REL_HOME_FAIL" \
    UV_TOOL_DIR="$REL_HOME_FAIL/uv-tools" \
    UV_TOOL_BIN_DIR="$REL_HOME_FAIL/.local/bin" \
    PATH="$FAKE_BIN:$PATH" \
    STUB_CURL_MODE=fail \
        sh "$REMOTE_DIR/install.sh" --no-start 2>&1
)"
echo "$FALLBACK_OUT" | grep -Fq "WARNING: Failed to download GitHub Release wheel"
echo "$FALLBACK_OUT" | grep -Fq "falling back to PyPI pin (mcp-for-mcp==${EXPECTED_VERSION})"
grep -Fq "tool install --python 3.12 mcp-for-mcp==${EXPECTED_VERSION}" "$UV_ARGS_LOG"

# Case 4: Empty downloaded file -> warning + PyPI fallback
REL_HOME_EMPTY="$TMP_HOME/rel-home-empty"
mkdir -p "$REL_HOME_EMPTY"
rm -f "$UV_ARGS_LOG"
EMPTY_OUT="$(
    cd "$REMOTE_DIR"
    HOME="$REL_HOME_EMPTY" \
    UV_TOOL_DIR="$REL_HOME_EMPTY/uv-tools" \
    UV_TOOL_BIN_DIR="$REL_HOME_EMPTY/.local/bin" \
    PATH="$FAKE_BIN:$PATH" \
    STUB_CURL_MODE=empty \
        sh "$REMOTE_DIR/install.sh" --no-start 2>&1
)"
echo "$EMPTY_OUT" | grep -Fq "was empty; falling back to PyPI pin (mcp-for-mcp==${EXPECTED_VERSION})"
grep -Fq "tool install --python 3.12 mcp-for-mcp==${EXPECTED_VERSION}" "$UV_ARGS_LOG"

# Case 5: Invalid (non-wheel HTML) downloaded file -> warning + PyPI fallback
REL_HOME_BAD="$TMP_HOME/rel-home-bad"
mkdir -p "$REL_HOME_BAD"
rm -f "$UV_ARGS_LOG"
BAD_OUT="$(
    cd "$REMOTE_DIR"
    HOME="$REL_HOME_BAD" \
    UV_TOOL_DIR="$REL_HOME_BAD/uv-tools" \
    UV_TOOL_BIN_DIR="$REL_HOME_BAD/.local/bin" \
    PATH="$FAKE_BIN:$PATH" \
    STUB_CURL_MODE=invalid \
        sh "$REMOTE_DIR/install.sh" --no-start 2>&1
)"
echo "$BAD_OUT" | grep -Fq "is not a valid wheel archive; falling back to PyPI pin (mcp-for-mcp==${EXPECTED_VERSION})"
grep -Fq "tool install --python 3.12 mcp-for-mcp==${EXPECTED_VERSION}" "$UV_ARGS_LOG"

# Case 6: Missing curl -> warning + PyPI fallback
NO_CURL_BIN="$TMP_HOME/no-curl-bin"
mkdir -p "$NO_CURL_BIN"
cp "$FAKE_BIN/uv" "$NO_CURL_BIN/uv"
for tool in sh uname awk sed dirname mktemp rm mkdir chmod cat head tr od unzip; do
    tool_path="$(command -v "$tool" 2>/dev/null || true)"
    if [ -n "$tool_path" ]; then
        ln -sf "$tool_path" "$NO_CURL_BIN/$tool"
    fi
done
REL_HOME_NOCURL="$TMP_HOME/rel-home-nocurl"
mkdir -p "$REL_HOME_NOCURL"
rm -f "$UV_ARGS_LOG"
NOCURL_OUT="$(
    cd "$REMOTE_DIR"
    HOME="$REL_HOME_NOCURL" \
    UV_TOOL_DIR="$REL_HOME_NOCURL/uv-tools" \
    UV_TOOL_BIN_DIR="$REL_HOME_NOCURL/.local/bin" \
    PATH="$NO_CURL_BIN" \
        sh "$REMOTE_DIR/install.sh" --no-start 2>&1
)"
echo "$NOCURL_OUT" | grep -Fq "'curl' is not available"
echo "$NOCURL_OUT" | grep -Fq "falling back to PyPI pin (mcp-for-mcp==${EXPECTED_VERSION})"
grep -Fq "tool install --python 3.12 mcp-for-mcp==${EXPECTED_VERSION}" "$UV_ARGS_LOG"

echo "==> All installer smoke checks passed!"
