#!/bin/sh
# POSIX sh installer for MCP for MCP (Linux & macOS).
# Installs pinned `uv` (with SHA-256 verification) if missing, installs `mcp-for-mcp`
# via `uv tool install --python 3.12`, and optionally configures a user service
# (`systemd --user` on Linux, `launchd` LaunchAgent on macOS).
#
# Never uses sudo and never writes outside $HOME (unless overridden via
# MFM_DATA_DIR / UV_TOOL_DIR / UV_TOOL_BIN_DIR).

set -eu

# ---------------------------------------------------------------------------
# Pinned versions & checksums
# ---------------------------------------------------------------------------
# Source resolution order: MFM_WHEEL -> ./dist/*.whl (or ../dist/*.whl) ->
# GitHub Release wheel (v<VERSION>) -> PyPI pin (mcp-for-mcp==<VERSION>).
VERSION="${MFM_VERSION:-1.0.0}"
DEFAULT_RELEASE_REPO="samosa-ai-com/mcp-for-mcp"
RELEASE_REPO="${MFM_RELEASE_REPO:-$DEFAULT_RELEASE_REPO}"
RELEASE_WHEEL_NAME="mcp_for_mcp-${VERSION}-py3-none-any.whl"
RELEASE_BASE_URL="${MFM_RELEASE_BASE_URL:-https://github.com/${RELEASE_REPO}/releases/download}"
RELEASE_BASE_URL="${RELEASE_BASE_URL%/}"
RELEASE_WHEEL_URL="${RELEASE_BASE_URL}/v${VERSION}/${RELEASE_WHEEL_NAME}"
PYPI_FALLBACK_SPEC="mcp-for-mcp==${VERSION}"
UV_VERSION="0.13.5"

# Official SHA-256 checksums from astral-sh/uv GitHub Releases (v0.13.5)
UV_SHA256_LINUX_X86_64="f68d291c75783122dad58ab77def0e13f3233f358731db5d6d7e8715603b928f"
UV_SHA256_LINUX_AARCH64="4bb69cf95ed13f23713bb7bc09f241896ea0c75b7c557e615a20604b82f9c403"
UV_SHA256_DARWIN_X86_64="b0f52b0e3945b4107d89024ea38e625683011fbfc05a0d98f9fa2d6dcee28c66"
UV_SHA256_DARWIN_AARCH64="743f85035a1996ecb350659e01cd9faea9709829be09b1b4b03c73eaf3c9cd73"

# ---------------------------------------------------------------------------
# Logging & error helpers
# ---------------------------------------------------------------------------
log_info() {
    printf '%s\n' "==> $*"
}

log_warn() {
    printf '%s\n' "WARNING: $*" >&2
}

die() {
    printf '%s\n' "ERROR: $*" >&2
    exit 1
}

usage() {
    cat <<EOF
MCP for MCP Installer (v${VERSION})

Usage:
  install.sh [OPTIONS]

Options:
  --service     Install and enable user service (systemd --user on Linux, launchd on macOS)
  --no-start    Do not start the user service after installing (implies no healthz wait)
  --upgrade     Pass --force to 'uv tool install' to upgrade/reinstall an existing tool
  --dry-run     Print planned actions (OS/arch, uv URL + checksum, install source, service) and exit
  -h, --help    Show this help message and exit

Environment overrides:
  MFM_WHEEL             Path to a local mcp_for_mcp-*.whl file (takes precedence over ./dist/*.whl, GitHub Release, and PyPI)
  MFM_VERSION           Package version pin for GitHub Release wheel and PyPI fallback (default: ${VERSION}; falls back to PyPI if release download fails)
  MFM_RELEASE_REPO      GitHub owner/repo for release wheel fallback (default: ${DEFAULT_RELEASE_REPO})
  MFM_RELEASE_BASE_URL  Override release download base URL (default: https://github.com/<repo>/releases/download)
  MFM_DATA_DIR          Override persistent data directory
EOF
}

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
OPT_SERVICE=0
OPT_NO_START=0
OPT_UPGRADE=0
OPT_DRY_RUN=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --service)
            OPT_SERVICE=1
            ;;
        --no-start)
            OPT_NO_START=1
            ;;
        --upgrade)
            OPT_UPGRADE=1
            ;;
        --dry-run)
            OPT_DRY_RUN=1
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            printf '%s\n' "ERROR: Unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
    shift
done

if [ -z "${HOME:-}" ]; then
    die "HOME environment variable is not set."
fi

# Resolve script directory (best effort; works even when piped via `sh -s`)
SCRIPT_DIR=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
    SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
fi

# ---------------------------------------------------------------------------
# OS & architecture detection
# ---------------------------------------------------------------------------
UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"

case "$UNAME_S" in
    Linux)
        OS_NAME="linux"
        ;;
    Darwin)
        OS_NAME="darwin"
        ;;
    *)
        die "Unsupported OS: ${UNAME_S}. This installer supports Linux and macOS."
        ;;
esac

case "$UNAME_M" in
    x86_64|amd64)
        ARCH_NAME="x86_64"
        ;;
    aarch64|arm64)
        ARCH_NAME="aarch64"
        ;;
    *)
        die "Unsupported architecture: ${UNAME_M}. Supported: x86_64/amd64, aarch64/arm64."
        ;;
esac

case "${OS_NAME}:${ARCH_NAME}" in
    linux:x86_64)
        UV_TARGET="x86_64-unknown-linux-gnu"
        UV_EXPECTED_SHA256="$UV_SHA256_LINUX_X86_64"
        ;;
    linux:aarch64)
        UV_TARGET="aarch64-unknown-linux-gnu"
        UV_EXPECTED_SHA256="$UV_SHA256_LINUX_AARCH64"
        ;;
    darwin:x86_64)
        UV_TARGET="x86_64-apple-darwin"
        UV_EXPECTED_SHA256="$UV_SHA256_DARWIN_X86_64"
        ;;
    darwin:aarch64)
        UV_TARGET="aarch64-apple-darwin"
        UV_EXPECTED_SHA256="$UV_SHA256_DARWIN_AARCH64"
        ;;
    *)
        die "Unsupported platform combination: ${OS_NAME}/${ARCH_NAME}"
        ;;
esac

UV_ASSET="uv-${UV_TARGET}.tar.gz"
UV_URL="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${UV_ASSET}"
UV_SHA256_URL="${UV_URL}.sha256"

# ---------------------------------------------------------------------------
# Helpers: download, sha256, semver compare
# ---------------------------------------------------------------------------
download_file() {
    df_url="$1"
    df_dest="$2"
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL -o "$df_dest" "$df_url"
    elif command -v wget >/dev/null 2>&1; then
        wget -qO "$df_dest" "$df_url"
    else
        die "Neither 'curl' nor 'wget' is available to download ${df_url}."
    fi
}

compute_sha256() {
    cs_file="$1"
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$cs_file" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$cs_file" | awk '{print $1}'
    else
        die "Neither 'sha256sum' nor 'shasum' is available for checksum verification."
    fi
}

# Returns 0 if $1 >= $2 (major.minor.patch), 1 otherwise.
version_ge() {
    vg_have="$1"
    vg_need="$2"
    awk -v have="$vg_have" -v need="$vg_need" '
        BEGIN {
            split(have, h, ".")
            split(need, n, ".")
            for (i = 1; i <= 3; i++) {
                hv = (h[i] + 0)
                nv = (n[i] + 0)
                if (hv > nv) exit 0
                if (hv < nv) exit 1
            }
            exit 0
        }
    '
}

find_existing_uv() {
    if command -v uv >/dev/null 2>&1; then
        command -v uv
        return 0
    fi
    if [ -x "$HOME/.local/bin/uv" ]; then
        printf '%s\n' "$HOME/.local/bin/uv"
        return 0
    fi
    return 1
}

get_uv_version() {
    guv_bin="$1"
    "$guv_bin" --version 2>/dev/null | awk '{print $2}' | sed 's/[^0-9.].*$//'
}

is_valid_wheel_file() {
    ivw_path="$1"
    [ -s "$ivw_path" ] || return 1
    if command -v unzip >/dev/null 2>&1; then
        unzip -tq "$ivw_path" >/dev/null 2>&1 || return 1
    elif command -v od >/dev/null 2>&1; then
        ivw_magic="$(LC_ALL=C od -An -tx1 -N4 "$ivw_path" 2>/dev/null | tr -d ' \t\r\n')"
        [ "$ivw_magic" = "504b0304" ] || return 1
    fi
    return 0
}

download_release_wheel() {
    drw_url="$1"
    drw_dest="$2"
    if ! command -v curl >/dev/null 2>&1; then
        log_warn "'curl' is not available to download GitHub Release wheel (${drw_url}); falling back to PyPI pin (${PYPI_FALLBACK_SPEC})."
        return 1
    fi
    log_info "Downloading GitHub Release wheel from ${drw_url}"
    if ! curl -fsSL -o "$drw_dest" "$drw_url"; then
        rm -f "$drw_dest"
        log_warn "Failed to download GitHub Release wheel from ${drw_url}; falling back to PyPI pin (${PYPI_FALLBACK_SPEC})."
        return 1
    fi
    if [ ! -s "$drw_dest" ]; then
        rm -f "$drw_dest"
        log_warn "Downloaded GitHub Release wheel from ${drw_url} was empty; falling back to PyPI pin (${PYPI_FALLBACK_SPEC})."
        return 1
    fi
    if ! is_valid_wheel_file "$drw_dest"; then
        rm -f "$drw_dest"
        log_warn "Downloaded file from ${drw_url} is not a valid wheel archive; falling back to PyPI pin (${PYPI_FALLBACK_SPEC})."
        return 1
    fi
    return 0
}

# ---------------------------------------------------------------------------
# Resolve gateway package source:
#   MFM_WHEEL -> ./dist/*.whl -> ../dist/*.whl -> GitHub Release wheel -> PyPI pin
# ---------------------------------------------------------------------------
INSTALL_SOURCE=""
INSTALL_SOURCE_KIND=""
NEED_RELEASE_DOWNLOAD=0

resolve_install_source() {
    if [ -n "${MFM_WHEEL:-}" ]; then
        if [ ! -f "$MFM_WHEEL" ]; then
            die "MFM_WHEEL is set to '${MFM_WHEEL}', but the file does not exist."
        fi
        INSTALL_SOURCE="$MFM_WHEEL"
        INSTALL_SOURCE_KIND="MFM_WHEEL"
        return 0
    fi

    # Check ./dist/*.whl in CWD
    for whl in ./dist/mcp_for_mcp-*.whl; do
        if [ -f "$whl" ]; then
            INSTALL_SOURCE="$whl"
            INSTALL_SOURCE_KIND="local ./dist wheel"
            return 0
        fi
    done

    # Check ../dist/*.whl relative to install.sh
    if [ -n "$SCRIPT_DIR" ]; then
        for whl in "$SCRIPT_DIR"/../dist/mcp_for_mcp-*.whl; do
            if [ -f "$whl" ]; then
                INSTALL_SOURCE="$whl"
                INSTALL_SOURCE_KIND="repo dist wheel"
                return 0
            fi
        done
    fi

    # No local wheel found: try GitHub Release artifact first, then fall back to PyPI pin.
    INSTALL_SOURCE="$RELEASE_WHEEL_URL"
    INSTALL_SOURCE_KIND="GitHub Release wheel (fallback: PyPI ${PYPI_FALLBACK_SPEC})"
    NEED_RELEASE_DOWNLOAD=1
}

resolve_install_source

LOCAL_BIN_DIR="${UV_TOOL_BIN_DIR:-$HOME/.local/bin}"
if [ "$OS_NAME" = "linux" ]; then
    DEFAULT_DATA_DIR="${MFM_DATA_DIR:-$HOME/.local/share/mcp-for-mcp}"
    SERVICE_PATH="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/mcp-for-mcp.service"
else
    DEFAULT_DATA_DIR="${MFM_DATA_DIR:-$HOME/Library/Application Support/mcp-for-mcp}"
    SERVICE_PATH="$HOME/Library/LaunchAgents/dev.mcp-for-mcp.plist"
fi

# Check existing uv status
EXISTING_UV=""
EXISTING_UV_VER=""
NEED_UV_INSTALL=1
if EXISTING_UV="$(find_existing_uv)"; then
    EXISTING_UV_VER="$(get_uv_version "$EXISTING_UV" || true)"
    if [ -n "$EXISTING_UV_VER" ] && version_ge "$EXISTING_UV_VER" "$UV_VERSION"; then
        NEED_UV_INSTALL=0
    fi
fi

# ---------------------------------------------------------------------------
# Dry-run output
# ---------------------------------------------------------------------------
if [ "$OPT_DRY_RUN" -eq 1 ]; then
    log_info "Dry-run plan (no changes will be made):"
    printf '  OS / Arch       : %s / %s\n' "$OS_NAME" "$ARCH_NAME"
    printf '  uv target       : %s\n' "$UV_TARGET"
    printf '  uv asset URL    : %s\n' "$UV_URL"
    printf '  uv sha256 URL   : %s\n' "$UV_SHA256_URL"
    printf '  uv expected sha : %s\n' "$UV_EXPECTED_SHA256"
    if [ "$NEED_UV_INSTALL" -eq 0 ]; then
        printf '  uv action       : skip (found %s at %s >= %s)\n' "$EXISTING_UV" "$EXISTING_UV_VER" "$UV_VERSION"
    else
        printf '  uv action       : download, verify SHA-256, install to %s/uv\n' "$HOME/.local/bin"
    fi
    if [ "$OPT_UPGRADE" -eq 1 ]; then
        UV_INSTALL_CMD="uv tool install --python 3.12 --force"
    else
        UV_INSTALL_CMD="uv tool install --python 3.12"
    fi
    if [ "$NEED_RELEASE_DOWNLOAD" -eq 1 ]; then
        printf '  gateway install : %s <temp>/%s (GitHub Release wheel)\n' "$UV_INSTALL_CMD" "$RELEASE_WHEEL_NAME"
        printf '  release URL     : %s\n' "$RELEASE_WHEEL_URL"
        printf '  PyPI fallback   : %s %s (if GitHub Release download fails)\n' "$UV_INSTALL_CMD" "$PYPI_FALLBACK_SPEC"
    else
        printf '  gateway install : %s %s (%s)\n' "$UV_INSTALL_CMD" "$INSTALL_SOURCE" "$INSTALL_SOURCE_KIND"
    fi
    printf '  tool bin dir    : %s\n' "$LOCAL_BIN_DIR"
    printf '  data dir        : %s\n' "$DEFAULT_DATA_DIR"
    if [ "$OPT_SERVICE" -eq 1 ]; then
        printf '  service unit    : %s\n' "$SERVICE_PATH"
        if [ "$OPT_NO_START" -eq 1 ]; then
            printf '  service start   : skipped (--no-start)\n'
        else
            printf '  service start   : enable + start + wait for http://127.0.0.1:8765/healthz\n'
        fi
    else
        printf '  service unit    : none (run without --service)\n'
    fi
    exit 0
fi

# ---------------------------------------------------------------------------
# Install pinned uv if missing or older than UV_VERSION
# ---------------------------------------------------------------------------
TMP_DIR=""
cleanup() {
    if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
        rm -rf "$TMP_DIR"
    fi
}
trap cleanup EXIT INT TERM

if [ "$NEED_UV_INSTALL" -eq 0 ]; then
    UV_BIN="$EXISTING_UV"
    log_info "Using existing uv (${EXISTING_UV_VER} >= ${UV_VERSION}) at ${UV_BIN}"
else
    log_info "Installing uv ${UV_VERSION} (${UV_TARGET}) into ${HOME}/.local/bin"
    TMP_DIR="$(mktemp -d)"
    UV_TAR_PATH="${TMP_DIR}/${UV_ASSET}"
    UV_SHA_PATH="${TMP_DIR}/${UV_ASSET}.sha256"

    download_file "$UV_URL" "$UV_TAR_PATH"
    download_file "$UV_SHA256_URL" "$UV_SHA_PATH"

    ACTUAL_SHA256="$(compute_sha256 "$UV_TAR_PATH")"
    REMOTE_SHA256="$(awk 'NF {print $1; exit}' "$UV_SHA_PATH")"

    if [ -z "$REMOTE_SHA256" ]; then
        die "Upstream .sha256 file for ${UV_ASSET} (${UV_SHA256_URL}) was empty or malformed."
    fi
    if [ "$ACTUAL_SHA256" != "$UV_EXPECTED_SHA256" ]; then
        die "SHA-256 mismatch for ${UV_ASSET}! Expected ${UV_EXPECTED_SHA256}, got ${ACTUAL_SHA256}."
    fi
    if [ "$ACTUAL_SHA256" != "$REMOTE_SHA256" ]; then
        die "SHA-256 mismatch against upstream .sha256 file! Expected ${REMOTE_SHA256}, got ${ACTUAL_SHA256}."
    fi
    log_info "Verified uv ${UV_VERSION} SHA-256: ${ACTUAL_SHA256}"

    mkdir -p "$HOME/.local/bin"
    tar -xzf "$UV_TAR_PATH" -C "$TMP_DIR"

    UV_EXTRACTED="$(find "$TMP_DIR" -type f -name 'uv' | head -n 1 || true)"
    if [ -z "$UV_EXTRACTED" ] || [ ! -f "$UV_EXTRACTED" ]; then
        die "Failed to locate extracted 'uv' binary in ${UV_ASSET}."
    fi
    cp "$UV_EXTRACTED" "$HOME/.local/bin/uv"
    chmod 0755 "$HOME/.local/bin/uv"

    UVX_EXTRACTED="$(find "$TMP_DIR" -type f -name 'uvx' | head -n 1 || true)"
    if [ -n "$UVX_EXTRACTED" ] && [ -f "$UVX_EXTRACTED" ]; then
        cp "$UVX_EXTRACTED" "$HOME/.local/bin/uvx"
        chmod 0755 "$HOME/.local/bin/uvx"
    fi

    UV_BIN="$HOME/.local/bin/uv"
fi

# ---------------------------------------------------------------------------
# Install mcp-for-mcp via uv tool install --python 3.12
# ---------------------------------------------------------------------------
if [ "$NEED_RELEASE_DOWNLOAD" -eq 1 ]; then
    if [ -z "$TMP_DIR" ]; then
        TMP_DIR="$(mktemp -d)"
    fi
    RELEASE_WHEEL_PATH="${TMP_DIR}/${RELEASE_WHEEL_NAME}"
    if download_release_wheel "$RELEASE_WHEEL_URL" "$RELEASE_WHEEL_PATH"; then
        INSTALL_SOURCE="$RELEASE_WHEEL_PATH"
        INSTALL_SOURCE_KIND="GitHub Release wheel"
    else
        INSTALL_SOURCE="$PYPI_FALLBACK_SPEC"
        INSTALL_SOURCE_KIND="PyPI pin"
    fi
fi

log_info "Installing mcp-for-mcp from ${INSTALL_SOURCE_KIND}: ${INSTALL_SOURCE}"
if [ "$OPT_UPGRADE" -eq 1 ]; then
    if ! "$UV_BIN" tool install --python 3.12 --force "$INSTALL_SOURCE"; then
        if [ "$INSTALL_SOURCE_KIND" = "PyPI pin" ]; then
            die "Failed to install '${INSTALL_SOURCE}' from PyPI after GitHub Release wheel fallback. Verify release availability on GitHub Releases or PyPI, build a local wheel with 'bash scripts/build_dist.sh', or set MFM_WHEEL=/path/to/mcp_for_mcp.whl."
        fi
        die "uv tool install failed for '${INSTALL_SOURCE}'."
    fi
else
    if ! "$UV_BIN" tool install --python 3.12 "$INSTALL_SOURCE"; then
        if [ "$INSTALL_SOURCE_KIND" = "PyPI pin" ]; then
            die "Failed to install '${INSTALL_SOURCE}' from PyPI after GitHub Release wheel fallback. Verify release availability on GitHub Releases or PyPI, build a local wheel with 'bash scripts/build_dist.sh', or set MFM_WHEEL=/path/to/mcp_for_mcp.whl."
        fi
        die "uv tool install failed for '${INSTALL_SOURCE}'. For upgrades or reinstalls, re-run with --upgrade."
    fi
fi

MFM_BIN="${LOCAL_BIN_DIR}/mcp-for-mcp"
if [ ! -x "$MFM_BIN" ]; then
    die "Expected installed binary at ${MFM_BIN}, but it was not found."
fi

# ---------------------------------------------------------------------------
# Service unit installation (--service)
# ---------------------------------------------------------------------------
install_systemd_service() {
    if ! command -v systemctl >/dev/null 2>&1; then
        die "'systemctl' is required for --service on Linux."
    fi
    mkdir -p "$(dirname -- "$SERVICE_PATH")"
    mkdir -p "$DEFAULT_DATA_DIR"
    chmod 0700 "$DEFAULT_DATA_DIR"

    TEMPLATE_UNIT=""
    if [ -n "$SCRIPT_DIR" ] && [ -f "${SCRIPT_DIR}/systemd/mcp-for-mcp.service" ]; then
        TEMPLATE_UNIT="${SCRIPT_DIR}/systemd/mcp-for-mcp.service"
    fi

    if [ -n "$TEMPLATE_UNIT" ]; then
        sed \
            -e "s|%h/\.local/bin/mcp-for-mcp|${MFM_BIN}|g" \
            -e "s|%h/\.local/share/mcp-for-mcp|${DEFAULT_DATA_DIR}|g" \
            "$TEMPLATE_UNIT" > "$SERVICE_PATH"
    else
        cat > "$SERVICE_PATH" <<EOF
[Unit]
Description=MCP for MCP Gateway
Documentation=https://github.com/samosa-ai-com/mcp-for-mcp
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${DEFAULT_DATA_DIR}
Environment=MFM_DATA_DIR=${DEFAULT_DATA_DIR}
# Loopback-only by default (127.0.0.1:8765).
# To expose on LAN, configure an admin password first, then override ExecStart
# via \`systemctl --user edit mcp-for-mcp.service\` with --lan.
ExecStart=${MFM_BIN} serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
    fi

    log_info "Reloading systemd user daemon and enabling mcp-for-mcp.service"
    systemctl --user daemon-reload
    systemctl --user enable mcp-for-mcp.service

    if [ "$OPT_NO_START" -eq 0 ]; then
        log_info "Starting mcp-for-mcp.service"
        systemctl --user restart mcp-for-mcp.service
    fi
}

install_launchd_service() {
    if ! command -v launchctl >/dev/null 2>&1; then
        die "'launchctl' is required for --service on macOS."
    fi
    mkdir -p "$(dirname -- "$SERVICE_PATH")"
    mkdir -p "${DEFAULT_DATA_DIR}/logs"
    chmod 0700 "$DEFAULT_DATA_DIR" "${DEFAULT_DATA_DIR}/logs"

    TEMPLATE_PLIST=""
    if [ -n "$SCRIPT_DIR" ] && [ -f "${SCRIPT_DIR}/launchd/dev.mcp-for-mcp.plist" ]; then
        TEMPLATE_PLIST="${SCRIPT_DIR}/launchd/dev.mcp-for-mcp.plist"
    fi

    if [ -n "$TEMPLATE_PLIST" ]; then
        sed \
            -e "s|__HOME__/\.local/bin/mcp-for-mcp|${MFM_BIN}|g" \
            -e "s|__HOME__/Library/Application Support/mcp-for-mcp|${DEFAULT_DATA_DIR}|g" \
            -e "s|__HOME__|${HOME}|g" \
            "$TEMPLATE_PLIST" > "$SERVICE_PATH"
    else
        cat > "$SERVICE_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>dev.mcp-for-mcp</string>
    <key>ProgramArguments</key>
    <array>
        <string>${MFM_BIN}</string>
        <string>serve</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${DEFAULT_DATA_DIR}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>MFM_DATA_DIR</key>
        <string>${DEFAULT_DATA_DIR}</string>
        <key>PATH</key>
        <string>${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>StandardOutPath</key>
    <string>${DEFAULT_DATA_DIR}/logs/mcp-for-mcp.out.log</string>
    <key>StandardErrorPath</key>
    <string>${DEFAULT_DATA_DIR}/logs/mcp-for-mcp.err.log</string>
</dict>
</plist>
EOF
    fi

    if [ "$OPT_NO_START" -eq 0 ]; then
        GUI_DOMAIN="gui/$(id -u)"
        log_info "Loading launchd agent dev.mcp-for-mcp into ${GUI_DOMAIN}"
        launchctl bootout "${GUI_DOMAIN}/dev.mcp-for-mcp" >/dev/null 2>&1 || true
        launchctl bootstrap "$GUI_DOMAIN" "$SERVICE_PATH"
    else
        log_info "Installed launchd plist at ${SERVICE_PATH} (--no-start)"
    fi
}

check_healthz() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsS "http://127.0.0.1:8765/healthz" >/dev/null 2>&1
    elif command -v wget >/dev/null 2>&1; then
        wget -qO- "http://127.0.0.1:8765/healthz" >/dev/null 2>&1
    else
        return 1
    fi
}

wait_for_healthz() {
    log_info "Waiting for gateway /healthz on http://127.0.0.1:8765/healthz..."
    wfh_i=0
    while [ "$wfh_i" -lt 40 ]; do
        if check_healthz; then
            log_info "Gateway is healthy."
            return 0
        fi
        sleep 0.5
        wfh_i=$((wfh_i + 1))
    done
    die "Timed out waiting for http://127.0.0.1:8765/healthz to respond."
}

print_lan_candidates() {
    if [ "$OS_NAME" = "linux" ]; then
        if command -v hostname >/dev/null 2>&1; then
            LAN_IPS="$(hostname -I 2>/dev/null || true)"
            for ip in $LAN_IPS; do
                case "$ip" in
                    127.*|::1)
                        ;;
                    *:*)
                        ;;
                    *)
                        printf '  LAN candidate: http://%s:8765 (requires --lan + admin password)\n' "$ip"
                        ;;
                esac
            done
        fi
    elif [ "$OS_NAME" = "darwin" ]; then
        if command -v ipconfig >/dev/null 2>&1; then
            for iface in en0 en1; do
                ip="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
                if [ -n "$ip" ]; then
                    printf '  LAN candidate (%s): http://%s:8765 (requires --lan + admin password)\n' "$iface" "$ip"
                fi
            done
        fi
    fi
}

if [ "$OPT_SERVICE" -eq 1 ]; then
    if [ "$OS_NAME" = "linux" ]; then
        install_systemd_service
    else
        install_launchd_service
    fi
fi

# ---------------------------------------------------------------------------
# Final summary
# ---------------------------------------------------------------------------
printf '\n'
log_info "MCP for MCP installed successfully!"

case ":${PATH:-}:" in
    *":${LOCAL_BIN_DIR}:"*)
        RUN_CMD="mcp-for-mcp serve"
        ;;
    *)
        RUN_CMD="${MFM_BIN} serve"
        printf 'Note: %s is not in your PATH. Add it with:\n' "$LOCAL_BIN_DIR"
        # shellcheck disable=SC2016
        printf '  export PATH="%s:$PATH"\n\n' "$LOCAL_BIN_DIR"
        ;;
esac

if [ "$OPT_SERVICE" -eq 1 ] && [ "$OPT_NO_START" -eq 0 ]; then
    wait_for_healthz
    printf '  Local : http://127.0.0.1:8765\n'
    print_lan_candidates
elif [ "$OPT_SERVICE" -eq 1 ]; then
    printf 'Service installed at: %s\n' "$SERVICE_PATH"
    printf 'To start manually: %s\n' "$RUN_CMD"
else
    printf 'Run the gateway with:\n  %s\n' "$RUN_CMD"
fi
