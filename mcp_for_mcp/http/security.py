"""HTTP security guards: DNS-rebinding allowlist, rate limiter, and LAN bind validation."""

from __future__ import annotations

import ipaddress
import json
import math
import re
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

from mcp_for_mcp.db.repositories import AdminAuth, AppSettings

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

DEFAULT_ALLOWED_HOSTS: tuple[str, ...] = ("localhost", "127.0.0.1", "[::1]")
DEFAULT_MAX_AUTH_FAILURES = 5
DEFAULT_RATE_LIMIT_WINDOW_S = 60.0
DEFAULT_RATE_LIMIT_BLOCK_S = 60.0
TAILSCALE_IPV4_NETWORK = ipaddress.IPv4Network("100.64.0.0/10")
TAILSCALE_IPV6_NETWORK = ipaddress.IPv6Network("fd7a:115c:a1e0::/48")
_DISCOVERY_TIMEOUT_S = 2.0
_VIRTUAL_BRIDGE_PREFIXES: tuple[str, ...] = (
    "docker",
    "br-",
    "veth",
    "virbr",
    "podman",
    "lxcbr",
    "lxdbr",
    "cni",
    "flannel",
    "cilium",
    "cali",
    "weave",
    "kube-",
    "tunl",
    "nerdctl",
    "vethernet (wsl",
    "vethernet (default switch",
    "vethernet (docker",
)
_LAN_INTERFACE_PREFIXES: tuple[str, ...] = (
    "eth",
    "en",
    "wl",
    "wlan",
    "em",
    "ethernet",
    "wi-fi",
    "wifi",
    "local area connection",
)
_IFCONFIG_HEADER_RE = re.compile(r"^([A-Za-z0-9_.:-]+):?\s+(.*)$")
_IFCONFIG_FLAGS_RE = re.compile(r"<([^>]*)>")
_IFCONFIG_INET6_RE = re.compile(r"^inet6\s+(?:addr:\s*)?(\S+)", re.IGNORECASE)
_IFCONFIG_INET4_RE = re.compile(r"^inet\s+(?:addr:\s*)?(\S+)", re.IGNORECASE)
_IPV6_UNSTABLE_TOKEN_RE = re.compile(r"\b(?:temporary|deprecated)\b", re.IGNORECASE)
_FIB_TRIE_ADDR_RE = re.compile(r"^(?:\|--|\+--)\s+([0-9.]+)$")
_WIN_IPCONFIG_ADDR_RE = re.compile(
    r"(?:IPv4|IPv6)\s+Address[^:]*:\s*([0-9a-fA-F:.%]+)",
    re.IGNORECASE,
)
_WIN_ADAPTER_PREFIXES: tuple[str, ...] = (
    "Ethernet adapter ",
    "Wireless LAN adapter ",
    "Unknown adapter ",
    "PPP adapter ",
    "Tunnel adapter ",
)


# ---------------------------------------------------------------------------
# Loopback-First Bind Validation
# ---------------------------------------------------------------------------


class LanPasswordRequiredError(Exception):
    """Raised when LAN mode or non-loopback bind is requested without an admin password."""

    def __init__(
        self,
        message: str = (
            "An admin password must be set before enabling LAN mode "
            "or binding a non-loopback host"
        ),
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = "LAN_PASSWORD_REQUIRED"
        self.status_code = 403


def _strip_ipv6_brackets(host: str) -> str:
    stripped = host.strip()
    if stripped.startswith("[") and stripped.endswith("]"):
        return stripped[1:-1]
    return stripped


def is_loopback_host(host: str) -> bool:
    """Return True if `host` is a loopback address (`127.0.0.1`, `::1`, `localhost`, etc.)."""
    normalized = _strip_ipv6_brackets(host).lower()
    if not normalized:
        return False
    if normalized == "localhost":
        return True
    try:
        return ipaddress.ip_address(normalized).is_loopback
    except ValueError:
        return False


def validate_bind_config(
    *,
    bind_host: str,
    lan_mode_enabled: bool,
    admin_password_set: bool,
) -> None:
    """Enforce loopback-first bind policy: refuse LAN bind unless admin password is set."""
    if (lan_mode_enabled or not is_loopback_host(bind_host)) and not admin_password_set:
        raise LanPasswordRequiredError()


def validate_bind_for_settings(settings: AppSettings, admin_auth: AdminAuth) -> None:
    """Validate `AppSettings` bind configuration against `AdminAuth` singleton."""
    validate_bind_config(
        bind_host=settings.bind_host,
        lan_mode_enabled=settings.lan_mode_enabled,
        admin_password_set=admin_auth.password_hash is not None,
    )


# ---------------------------------------------------------------------------
# Host & Origin DNS-Rebinding Guard (tbxark pattern)
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class SecurityCheckResult:
    """Outcome of a Host/Origin DNS-rebinding check."""

    allowed: bool
    status_code: int = 200
    code: str | None = None
    message: str | None = None


def parse_json_string_list(raw: str | Sequence[str]) -> tuple[str, ...]:
    """Parse a JSON array of strings (or an existing sequence) into cleaned items."""
    if isinstance(raw, str):
        parsed = json.loads(raw)
        if not isinstance(parsed, list):
            raise ValueError("Expected a JSON array of strings")
        items: Sequence[Any] = parsed
    else:
        items = raw

    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            raise ValueError("Expected string entries in allowlist")
        cleaned = item.strip()
        if cleaned:
            result.append(cleaned)
    return tuple(result)


def extract_host_parts(host_header: str | None) -> tuple[str, str] | None:
    """Parse an HTTP `Host` header into `(hostname, normalized_host_with_optional_port)`.

    Returns `None` when missing or syntactically invalid.
    """
    if host_header is None:
        return None
    raw = host_header.strip()
    if not raw:
        return None
    if any(ch.isspace() or ch in "@/?#\\" for ch in raw) or any(ord(ch) < 32 for ch in raw):
        return None

    lowered = raw.lower()
    if lowered.startswith("["):
        end_bracket = lowered.find("]")
        if end_bracket <= 1:
            return None
        ipv6_part = lowered[1:end_bracket]
        try:
            addr = ipaddress.IPv6Address(ipv6_part)
        except ValueError:
            return None
        canonical_ipv6 = str(addr)
        rest = lowered[end_bracket + 1 :]
        if not rest:
            return canonical_ipv6, f"[{canonical_ipv6}]"
        if not rest.startswith(":"):
            return None
        port_str = rest[1:]
        if not port_str.isdigit():
            return None
        port = int(port_str)
        if port < 1 or port > 65535:
            return None
        return canonical_ipv6, f"[{canonical_ipv6}]:{port}"

    if ":" in lowered:
        host_part, sep, port_str = lowered.partition(":")
        if not sep or ":" in port_str or not host_part or not port_str.isdigit():
            return None
        port = int(port_str)
        if port < 1 or port > 65535:
            return None
        hostname = host_part.rstrip(".")
        if not hostname:
            return None
        return hostname, f"{hostname}:{port}"

    hostname = lowered.rstrip(".")
    if not hostname:
        return None
    return hostname, hostname


def _normalize_allowed_host_entry(entry: str) -> str | None:
    cleaned = entry.strip().lower()
    if not cleaned:
        return None
    if cleaned == "*":
        return "*"
    try:
        return str(ipaddress.IPv6Address(cleaned))
    except ValueError:
        pass
    parts = extract_host_parts(cleaned)
    if parts is None:
        return None
    hostname, full = parts
    # If no port was specified in the allowlist entry, normalize bare IPv6 to its unbracketed form
    # so both `[::1]` and `::1` match `hostname`.
    if ":" not in cleaned or (cleaned.startswith("[") and cleaned.endswith("]")):
        return hostname
    return full


@dataclass(frozen=True, slots=True)
class LanAddress:
    """Structured local non-loopback network interface address."""

    address: str
    interface: str | None = None
    family: Literal["ipv4", "ipv6"] = "ipv4"
    kind: Literal["tailscale", "lan", "interface"] = "interface"
    label: str = "LAN IP"
    is_virtual_bridge: bool = False


def _parse_usable_ip(raw: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    cleaned = raw.strip().split("%", 1)[0].split("/", 1)[0]
    if not cleaned:
        return None
    try:
        addr = ipaddress.ip_address(cleaned)
    except ValueError:
        return None
    if addr.is_loopback or addr.is_unspecified or addr.is_link_local or addr.is_multicast:
        return None
    return addr


def _is_virtual_bridge_interface(interface: str | None) -> bool:
    if not interface:
        return False
    lowered = interface.strip().lower()
    return any(lowered.startswith(prefix) for prefix in _VIRTUAL_BRIDGE_PREFIXES)


def _is_tailscale_address(
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address,
    interface: str | None,
) -> bool:
    if interface and interface.strip().lower().startswith("tailscale"):
        return True
    if isinstance(addr, ipaddress.IPv4Address) and addr in TAILSCALE_IPV4_NETWORK:
        return True
    return isinstance(addr, ipaddress.IPv6Address) and addr in TAILSCALE_IPV6_NETWORK


def _make_lan_address(
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address,
    interface: str | None,
) -> LanAddress:
    iface = interface.strip() if interface and interface.strip() else None
    iface_lower = iface.lower() if iface else ""
    family: Literal["ipv4", "ipv6"] = (
        "ipv6" if isinstance(addr, ipaddress.IPv6Address) else "ipv4"
    )
    is_virtual = _is_virtual_bridge_interface(iface)

    if _is_tailscale_address(addr, iface):
        kind: Literal["tailscale", "lan", "interface"] = "tailscale"
        label = f"Tailscale ({iface})" if iface else "Tailscale"
    elif iface is None:
        kind = "lan"
        label = "LAN IP"
    elif not is_virtual and any(
        iface_lower.startswith(prefix) for prefix in _LAN_INTERFACE_PREFIXES
    ):
        kind = "lan"
        label = f"LAN ({iface})"
    else:
        kind = "interface"
        label = f"Interface ({iface})"

    return LanAddress(
        address=str(addr),
        interface=iface,
        family=family,
        kind=kind,
        label=label,
        is_virtual_bridge=is_virtual,
    )


def parse_ip_addr_json(raw_json: str) -> list[LanAddress]:
    """Parse Linux `ip -j addr show` JSON output into usable interface addresses."""
    parsed = json.loads(raw_json)
    if not isinstance(parsed, list):
        return []

    results: list[LanAddress] = []
    for entry in parsed:
        if not isinstance(entry, Mapping):
            continue
        ifname = entry.get("ifname")
        if not isinstance(ifname, str) or not ifname.strip():
            continue
        if ifname.strip().lower() == "lo":
            continue

        flags = entry.get("flags")
        if isinstance(flags, list) and flags:
            flag_set = {str(flag).upper() for flag in flags}
            if "LOOPBACK" in flag_set or "UP" not in flag_set:
                continue

        addr_info = entry.get("addr_info")
        if not isinstance(addr_info, list):
            continue
        for info in addr_info:
            if not isinstance(info, Mapping):
                continue
            family = str(info.get("family", "")).lower()
            if family not in {"inet", "inet6"}:
                continue
            scope = str(info.get("scope", "")).lower()
            if scope in {"link", "host"}:
                continue
            if info.get("temporary") is True or info.get("deprecated") is True:
                continue
            pref_life = info.get("preferred_life_time")
            if pref_life == 0 or pref_life == "0":
                continue
            local = info.get("local")
            if not isinstance(local, str):
                continue
            addr = _parse_usable_ip(local)
            if addr is None:
                continue
            results.append(_make_lan_address(addr, ifname))

    return results


def parse_ifconfig_output(output: str) -> list[LanAddress]:
    """Parse macOS/BSD (and legacy Linux) `ifconfig -a` output into usable addresses."""
    results: list[LanAddress] = []
    current_iface: str | None = None
    skip_iface = False

    for line in output.splitlines():
        if not line:
            continue
        if not line[0].isspace():
            header_match = _IFCONFIG_HEADER_RE.match(line)
            if header_match is None:
                current_iface = None
                skip_iface = True
                continue
            ifname = header_match.group(1).rstrip(":")
            rest = header_match.group(2)
            flags_match = _IFCONFIG_FLAGS_RE.search(rest)
            if flags_match is not None:
                flags = {
                    tok.strip().upper()
                    for tok in flags_match.group(1).split(",")
                    if tok.strip()
                }
                skip_iface = "LOOPBACK" in flags or "UP" not in flags
            else:
                skip_iface = ifname.lower() in {"lo", "lo0"}
            current_iface = ifname
            continue

        if current_iface is None or skip_iface:
            continue

        stripped = line.strip()
        inet6_match = _IFCONFIG_INET6_RE.match(stripped)
        if inet6_match is not None:
            if _IPV6_UNSTABLE_TOKEN_RE.search(stripped):
                continue
            addr = _parse_usable_ip(inet6_match.group(1))
            if addr is not None:
                results.append(_make_lan_address(addr, current_iface))
            continue

        inet4_match = _IFCONFIG_INET4_RE.match(stripped)
        if inet4_match is not None:
            addr = _parse_usable_ip(inet4_match.group(1))
            if addr is not None:
                results.append(_make_lan_address(addr, current_iface))

    return results


def parse_windows_net_ip_json(raw_json: str) -> list[LanAddress]:
    """Parse PowerShell `Get-NetIPAddress | ConvertTo-Json` output into usable addresses."""
    parsed = json.loads(raw_json)
    entries = [parsed] if isinstance(parsed, Mapping) else parsed
    if not isinstance(entries, list):
        return []

    results: list[LanAddress] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        state = str(entry.get("AddressState") or "").strip().lower()
        if state and state not in {"preferred", "4"}:
            continue
        ip_raw = entry.get("IPAddress")
        if not isinstance(ip_raw, str):
            continue
        addr = _parse_usable_ip(ip_raw)
        if addr is None:
            continue
        family = str(entry.get("AddressFamily") or "").strip().lower()
        suffix_origin = str(entry.get("SuffixOrigin") or "").strip().lower()
        if (isinstance(addr, ipaddress.IPv6Address) or family in {"ipv6", "23"}) and (
            suffix_origin in {"random", "4"}
        ):
            continue
        iface_raw = entry.get("InterfaceAlias")
        iface = iface_raw if isinstance(iface_raw, str) else None
        results.append(_make_lan_address(addr, iface))

    return results


def parse_windows_ipconfig(output: str) -> list[LanAddress]:
    """Parse Windows `ipconfig` text output into usable interface addresses."""
    results: list[LanAddress] = []
    current_iface: str | None = None

    for line in output.splitlines():
        if not line.strip():
            continue
        if not line[0].isspace() and line.rstrip().endswith(":"):
            header = line.rstrip().rstrip(":").strip()
            for prefix in _WIN_ADAPTER_PREFIXES:
                if header.startswith(prefix):
                    header = header[len(prefix) :].strip()
                    break
            current_iface = header or None
            continue

        stripped = line.strip()
        lowered = stripped.lower()
        if "temporary ipv6 address" in lowered or "link-local ipv6 address" in lowered:
            continue
        addr_match = _WIN_IPCONFIG_ADDR_RE.search(stripped)
        if addr_match is None:
            continue
        addr = _parse_usable_ip(addr_match.group(1))
        if addr is not None:
            results.append(_make_lan_address(addr, current_iface))

    return results


def parse_proc_fib_trie(content: str) -> list[LanAddress]:
    """Parse Linux `/proc/net/fib_trie` local IPv4 host entries as a fallback."""
    results: list[LanAddress] = []
    in_local = False
    candidate_ip: str | None = None

    for line in content.splitlines():
        stripped = line.strip()
        if stripped == "Local:":
            in_local = True
            candidate_ip = None
            continue
        if in_local and stripped.startswith(("Main:", "Default:")):
            in_local = False
            candidate_ip = None
            continue
        if not in_local:
            continue

        addr_match = _FIB_TRIE_ADDR_RE.match(stripped)
        if addr_match is not None:
            candidate_ip = addr_match.group(1)
            continue
        if candidate_ip is not None and stripped.startswith("/32 host LOCAL"):
            addr = _parse_usable_ip(candidate_ip)
            if addr is not None:
                results.append(_make_lan_address(addr, None))
            candidate_ip = None

    return results


def _run_command_stdout(
    command_candidates: Sequence[Sequence[str]],
    *,
    timeout_s: float = _DISCOVERY_TIMEOUT_S,
) -> str | None:
    for cmd in command_candidates:
        try:
            proc = subprocess.run(
                list(cmd),
                capture_output=True,
                text=True,
                check=False,
                stdin=subprocess.DEVNULL,
                timeout=timeout_s,
            )
        except FileNotFoundError:
            continue
        except (OSError, subprocess.SubprocessError):
            return None
        if proc.returncode == 0 and proc.stdout:
            return proc.stdout
    return None


def _socket_fallback_addresses() -> list[LanAddress]:
    results: list[LanAddress] = []
    try:
        hostname = socket.gethostname().strip()
    except OSError:
        hostname = ""

    if hostname:
        try:
            for info in socket.getaddrinfo(hostname, None):
                sockaddr = info[4]
                if sockaddr:
                    addr = _parse_usable_ip(str(sockaddr[0]))
                    if addr is not None:
                        results.append(_make_lan_address(addr, None))
        except OSError:
            pass

    # UDP connect probe (no packets transmitted) to discover primary outbound interface IP.
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 80))
            ip_addr = sock.getsockname()[0]
            addr = _parse_usable_ip(ip_addr)
            if addr is not None:
                results.append(_make_lan_address(addr, None))
    except OSError:
        pass

    return results


def _finalize_lan_addresses(
    raw: Sequence[LanAddress],
    *,
    include_virtual: bool = False,
) -> tuple[LanAddress, ...]:
    kind_rank = {"tailscale": 0, "lan": 1, "interface": 2}
    best_by_ip: dict[str, LanAddress] = {}
    for item in raw:
        existing = best_by_ip.get(item.address)
        if existing is None:
            best_by_ip[item.address] = item
            continue
        existing_score = (
            1 if existing.is_virtual_bridge else 0,
            0 if existing.interface else 1,
            kind_rank[existing.kind],
        )
        item_score = (
            1 if item.is_virtual_bridge else 0,
            0 if item.interface else 1,
            kind_rank[item.kind],
        )
        if item_score < existing_score:
            best_by_ip[item.address] = item

    deduped = list(best_by_ip.values())
    if not include_virtual:
        non_virtual = [item for item in deduped if not item.is_virtual_bridge]
        selected = non_virtual if non_virtual else deduped
    else:
        selected = deduped

    order_kind_rank = {"lan": 0, "tailscale": 1, "interface": 2}
    selected.sort(
        key=lambda item: (
            0 if item.family == "ipv4" else 1,
            order_kind_rank[item.kind],
            (item.interface or "").lower(),
            item.address,
        )
    )
    return tuple(selected)


def detect_lan_addresses(*, include_virtual: bool = False) -> tuple[LanAddress, ...]:
    """Discover non-loopback local interface addresses across Linux, macOS/BSD, and Windows.

    Filters out container/virtual bridge interfaces (e.g. `docker0`, `br-*`, `veth*`)
    unless no non-virtual addresses remain, or `include_virtual=True` is passed.
    """
    discovered: list[LanAddress] = []
    platform = sys.platform

    if platform.startswith("linux"):
        stdout = _run_command_stdout(
            (
                ("ip", "-j", "addr", "show"),
                ("/sbin/ip", "-j", "addr", "show"),
                ("/usr/sbin/ip", "-j", "addr", "show"),
            )
        )
        if stdout:
            try:
                discovered = parse_ip_addr_json(stdout)
            except (ValueError, json.JSONDecodeError):
                discovered = []
        if not discovered:
            try:
                fib_trie = Path("/proc/net/fib_trie").read_text(encoding="utf-8", errors="ignore")
                discovered = parse_proc_fib_trie(fib_trie)
            except OSError:
                discovered = []
    elif platform == "darwin" or "bsd" in platform:
        stdout = _run_command_stdout(
            (
                ("ifconfig", "-a"),
                ("/sbin/ifconfig", "-a"),
                ("/usr/sbin/ifconfig", "-a"),
            )
        )
        if stdout:
            discovered = parse_ifconfig_output(stdout)
    elif platform == "win32":
        ps_script = (
            "Get-NetIPAddress | "
            "Where-Object { $_.AddressState -eq 'Preferred' } | "
            "ForEach-Object { [PSCustomObject]@{ "
            "InterfaceAlias = [string]$_.InterfaceAlias; "
            "IPAddress = [string]$_.IPAddress; "
            "AddressFamily = [string]$_.AddressFamily; "
            "SuffixOrigin = [string]$_.SuffixOrigin; "
            "AddressState = [string]$_.AddressState "
            "} } | ConvertTo-Json -Compress"
        )
        stdout = _run_command_stdout(
            (
                ("powershell", "-NoProfile", "-Command", ps_script),
                ("pwsh", "-NoProfile", "-Command", ps_script),
            )
        )
        if stdout:
            try:
                discovered = parse_windows_net_ip_json(stdout)
            except (ValueError, json.JSONDecodeError):
                discovered = []
        if not discovered:
            ipconfig_out = _run_command_stdout((("ipconfig",),))
            if ipconfig_out:
                discovered = parse_windows_ipconfig(ipconfig_out)

    if not discovered:
        discovered = _socket_fallback_addresses()

    return _finalize_lan_addresses(discovered, include_virtual=include_virtual)


def detect_lan_hosts() -> tuple[str, ...]:
    """Best-effort detection of local hostname, `.local` mDNS name, and interface IPs."""
    hosts: list[str] = []
    seen: set[str] = set()

    def _add(value: str) -> None:
        norm = value.strip().lower()
        if norm and norm not in seen:
            seen.add(norm)
            hosts.append(norm)

    try:
        hostname = socket.gethostname().strip().lower()
    except OSError:
        hostname = ""

    if hostname:
        _add(hostname)
        if "." not in hostname:
            _add(f"{hostname}.local")

    for item in detect_lan_addresses():
        _add(item.address)

    return tuple(hosts)


def build_allowed_hosts(
    allowed_hosts: str | Sequence[str] = DEFAULT_ALLOWED_HOSTS,
    *,
    lan_mode_enabled: bool = False,
    extra_lan_hosts: Iterable[str] = (),
) -> frozenset[str]:
    """Build normalized set of allowed `Host` values (plus LAN hosts when `lan_mode_enabled`)."""
    entries = list(parse_json_string_list(allowed_hosts))
    if lan_mode_enabled:
        entries.extend(detect_lan_hosts())
        entries.extend(extra_lan_hosts)

    normalized: set[str] = set()
    for entry in entries:
        norm = _normalize_allowed_host_entry(entry)
        if norm is not None:
            normalized.add(norm)
    return frozenset(normalized)


def validate_host_header(
    host_header: str | None,
    allowed_hosts: Iterable[str],
) -> SecurityCheckResult:
    """Validate the HTTP `Host` header against `allowed_hosts` (tbxark DNS-rebinding guard)."""
    parts = extract_host_parts(host_header)
    if parts is None:
        return SecurityCheckResult(
            allowed=False,
            status_code=403,
            code="HOST_NOT_ALLOWED",
            message="Missing or malformed Host header",
        )

    hostname, full_host = parts
    allowed_set = {
        norm
        for entry in allowed_hosts
        if (norm := _normalize_allowed_host_entry(entry)) is not None
    }
    if "*" in allowed_set or full_host in allowed_set or hostname in allowed_set:
        return SecurityCheckResult(allowed=True)

    return SecurityCheckResult(
        allowed=False,
        status_code=403,
        code="HOST_NOT_ALLOWED",
        message=f"Host {full_host!r} is not in allowed_hosts",
    )


def _normalize_origin(origin: str) -> str | None:
    cleaned = origin.strip()
    if not cleaned or cleaned.lower() == "null":
        return None
    if cleaned == "*":
        return "*"
    parsed = urlsplit(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"}:
        return None
    if not parsed.netloc or parsed.hostname is None:
        return None
    if parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    try:
        port = parsed.port
    except ValueError:
        return None

    host = parsed.hostname.lower().rstrip(".")
    host_fmt = f"[{host}]" if ":" in host else host

    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{host_fmt}"
    return f"{scheme}://{host_fmt}:{port}"


def _host_matches_origin_netloc(
    origin_netloc: str,
    origin_scheme: str,
    req_hostname: str,
    req_full_host: str,
) -> bool:
    req_host_fmt = f"[{req_hostname}]" if ":" in req_hostname else req_hostname
    if origin_netloc == req_full_host:
        return True
    # Match implicit default port on either side (e.g. Host: localhost vs Origin: http://localhost:80)
    default_port = 80 if origin_scheme == "http" else 443
    return origin_netloc == req_host_fmt and req_full_host == f"{req_host_fmt}:{default_port}"


def validate_origin_header(
    origin_header: str | None,
    host_header: str | None,
    allowed_origins: str | Sequence[str] = (),
) -> SecurityCheckResult:
    """Validate `Origin` header (when present) against `allowed_origins` or same-origin `Host`."""
    if origin_header is None:
        return SecurityCheckResult(allowed=True)

    normalized_origin = _normalize_origin(origin_header)
    if normalized_origin is None or normalized_origin == "*":
        return SecurityCheckResult(
            allowed=False,
            status_code=403,
            code="ORIGIN_NOT_ALLOWED",
            message="Invalid Origin header",
        )

    try:
        allowed_list = parse_json_string_list(allowed_origins)
    except (json.JSONDecodeError, ValueError):
        return SecurityCheckResult(
            allowed=False,
            status_code=403,
            code="ORIGIN_NOT_ALLOWED",
            message="Malformed allowed_origins configuration",
        )
    normalized_allowed = {
        norm for entry in allowed_list if (norm := _normalize_origin(entry)) is not None
    }
    if "*" in normalized_allowed or normalized_origin in normalized_allowed:
        return SecurityCheckResult(allowed=True)

    host_parts = extract_host_parts(host_header)
    if host_parts is not None:
        req_hostname, req_full_host = host_parts
        parsed = urlsplit(normalized_origin)
        if _host_matches_origin_netloc(
            parsed.netloc.lower(),
            parsed.scheme.lower(),
            req_hostname,
            req_full_host,
        ):
            return SecurityCheckResult(allowed=True)

    return SecurityCheckResult(
        allowed=False,
        status_code=403,
        code="ORIGIN_NOT_ALLOWED",
        message=f"Origin {origin_header!r} is not allowed",
    )


@dataclass(frozen=True, slots=True)
class SecurityPolicy:
    """Effective Host/Origin allowlist configuration."""

    allowed_hosts: frozenset[str]
    allowed_origins: tuple[str, ...]
    deny_all_origins: bool = False

    @classmethod
    def from_settings(
        cls,
        settings: AppSettings,
        *,
        extra_lan_hosts: Iterable[str] = (),
    ) -> SecurityPolicy:
        try:
            allowed_hosts = build_allowed_hosts(
                settings.allowed_hosts_json,
                lan_mode_enabled=settings.lan_mode_enabled,
                extra_lan_hosts=extra_lan_hosts,
            )
        except (json.JSONDecodeError, ValueError):
            allowed_hosts = frozenset()

        deny_all_origins = False
        try:
            allowed_origins = parse_json_string_list(settings.allowed_origins_json)
        except (json.JSONDecodeError, ValueError):
            allowed_origins = ()
            deny_all_origins = True

        return cls(
            allowed_hosts=allowed_hosts,
            allowed_origins=allowed_origins,
            deny_all_origins=deny_all_origins,
        )


class DnsRebindingGuard:
    """Pure request validator for Host and Origin DNS-rebinding protection."""

    def __init__(
        self,
        policy: SecurityPolicy | Callable[[], SecurityPolicy],
    ) -> None:
        self._policy = policy

    def current_policy(self) -> SecurityPolicy:
        return self._policy() if callable(self._policy) else self._policy

    def check_request(
        self,
        *,
        host_header: str | None,
        origin_header: str | None,
    ) -> SecurityCheckResult:
        policy = self.current_policy()
        host_result = validate_host_header(host_header, policy.allowed_hosts)
        if not host_result.allowed:
            return host_result
        if origin_header is not None and policy.deny_all_origins:
            return SecurityCheckResult(
                allowed=False,
                status_code=403,
                code="ORIGIN_NOT_ALLOWED",
                message="Malformed allowed_origins configuration",
            )
        return validate_origin_header(origin_header, host_header, policy.allowed_origins)

    def check_headers(
        self,
        *,
        host_headers: Sequence[str],
        origin_headers: Sequence[str],
    ) -> SecurityCheckResult:
        """Validate all `Host` and `Origin` headers, rejecting duplicates/conflicts."""
        if len(host_headers) > 1:
            return SecurityCheckResult(
                allowed=False,
                status_code=403,
                code="HOST_NOT_ALLOWED",
                message="Duplicate Host header",
            )
        host_header = host_headers[0] if host_headers else None
        policy = self.current_policy()
        host_result = validate_host_header(host_header, policy.allowed_hosts)
        if not host_result.allowed:
            return host_result

        if not origin_headers:
            return SecurityCheckResult(allowed=True)

        if policy.deny_all_origins:
            return SecurityCheckResult(
                allowed=False,
                status_code=403,
                code="ORIGIN_NOT_ALLOWED",
                message="Malformed allowed_origins configuration",
            )

        normalized_origins: set[str] = set()
        for origin_header in origin_headers:
            origin_result = validate_origin_header(
                origin_header,
                host_header,
                policy.allowed_origins,
            )
            if not origin_result.allowed:
                return origin_result
            norm = _normalize_origin(origin_header)
            if norm is not None:
                normalized_origins.add(norm)

        if len(normalized_origins) > 1:
            return SecurityCheckResult(
                allowed=False,
                status_code=403,
                code="ORIGIN_NOT_ALLOWED",
                message="Conflicting Origin headers",
            )
        return SecurityCheckResult(allowed=True)


class DnsRebindingMiddleware:
    """FastAPI/Starlette-compatible ASGI middleware enforcing Host & Origin allowlists."""

    def __init__(
        self,
        app: Any,
        guard: DnsRebindingGuard,
        *,
        exempt_paths: Iterable[str] = (),
    ) -> None:
        self.app = app
        self.guard = guard
        self.exempt_paths = frozenset(exempt_paths)

    async def __call__(
        self,
        scope: Mapping[str, Any],
        receive: Callable[[], Any],
        send: Callable[[Mapping[str, Any]], Any],
    ) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        if path in self.exempt_paths:
            await self.app(scope, receive, send)
            return

        headers_raw: Iterable[tuple[bytes, bytes]] = scope.get("headers", ())
        host_headers: list[str] = []
        origin_headers: list[str] = []
        for key, value in headers_raw:
            lower_key = key.lower()
            if lower_key == b"host":
                host_headers.append(value.decode("latin-1"))
            elif lower_key == b"origin":
                origin_headers.append(value.decode("latin-1"))

        result = self.guard.check_headers(
            host_headers=host_headers,
            origin_headers=origin_headers,
        )
        if not result.allowed:
            payload = json.dumps(
                {
                    "error": {
                        "code": result.code or "FORBIDDEN",
                        "message": result.message or "Forbidden",
                        "details": {},
                    }
                }
            ).encode("utf-8")
            await send(
                {
                    "type": "http.response.start",
                    "status": result.status_code,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(payload)).encode("ascii")),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": payload})
            return

        await self.app(scope, receive, send)


# ---------------------------------------------------------------------------
# Per-IP Auth-Failure Rate Limiter
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class RateLimitResult:
    """Result of checking or recording an authentication attempt."""

    allowed: bool
    retry_after_s: int = 0
    remaining_attempts: int = DEFAULT_MAX_AUTH_FAILURES
    failures_in_window: int = 0


@dataclass(slots=True)
class _IpRateState:
    failures: deque[float]
    blocked_until: float = 0.0


class AuthRateLimiter:
    """Per-IP sliding-window auth-failure limiter (5 failures -> temporary 429)."""

    def __init__(
        self,
        *,
        max_failures: int = DEFAULT_MAX_AUTH_FAILURES,
        window_seconds: float = DEFAULT_RATE_LIMIT_WINDOW_S,
        block_seconds: float = DEFAULT_RATE_LIMIT_BLOCK_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_failures < 1:
            raise ValueError("max_failures must be >= 1")
        if window_seconds <= 0:
            raise ValueError("window_seconds must be > 0")
        if block_seconds <= 0:
            raise ValueError("block_seconds must be > 0")
        self.max_failures = max_failures
        self.window_seconds = window_seconds
        self.block_seconds = block_seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._states: dict[str, _IpRateState] = {}

    def _prune(self, ip: str, now: float) -> _IpRateState | None:
        state = self._states.get(ip)
        if state is None:
            return None
        cutoff = now - self.window_seconds
        while state.failures and state.failures[0] <= cutoff:
            state.failures.popleft()
        if state.blocked_until <= now:
            state.blocked_until = 0.0
        if not state.failures and state.blocked_until == 0.0:
            del self._states[ip]
            return None
        return state

    def check(self, client_ip: str) -> RateLimitResult:
        """Check whether `client_ip` is currently rate-limited without recording a failure."""
        now = self._clock()
        with self._lock:
            state = self._prune(client_ip, now)
            if state is None:
                return RateLimitResult(
                    allowed=True,
                    retry_after_s=0,
                    remaining_attempts=self.max_failures,
                    failures_in_window=0,
                )
            if state.blocked_until > now:
                retry_after = max(1, math.ceil(state.blocked_until - now))
                return RateLimitResult(
                    allowed=False,
                    retry_after_s=retry_after,
                    remaining_attempts=0,
                    failures_in_window=len(state.failures),
                )
            failures = len(state.failures)
            return RateLimitResult(
                allowed=True,
                retry_after_s=0,
                remaining_attempts=max(0, self.max_failures - failures),
                failures_in_window=failures,
            )

    def record_failure(self, client_ip: str) -> RateLimitResult:
        """Record an authentication failure for `client_ip` and trip 429 block on threshold."""
        now = self._clock()
        with self._lock:
            state = self._prune(client_ip, now)
            if state is None:
                state = _IpRateState(failures=deque())
                self._states[client_ip] = state

            if state.blocked_until > now:
                retry_after = max(1, math.ceil(state.blocked_until - now))
                return RateLimitResult(
                    allowed=False,
                    retry_after_s=retry_after,
                    remaining_attempts=0,
                    failures_in_window=len(state.failures),
                )

            state.failures.append(now)
            failures = len(state.failures)
            if failures >= self.max_failures:
                state.blocked_until = now + self.block_seconds
                state.failures.clear()
                retry_after = max(1, math.ceil(self.block_seconds))
                return RateLimitResult(
                    allowed=False,
                    retry_after_s=retry_after,
                    remaining_attempts=0,
                    failures_in_window=failures,
                )

            return RateLimitResult(
                allowed=True,
                retry_after_s=0,
                remaining_attempts=self.max_failures - failures,
                failures_in_window=failures,
            )

    def record_success(self, client_ip: str) -> None:
        """Clear failure history and any active block after a successful authentication."""
        with self._lock:
            self._states.pop(client_ip, None)

    def reset(self, client_ip: str | None = None) -> None:
        """Reset rate-limit state for a single IP or all IPs."""
        with self._lock:
            if client_ip is None:
                self._states.clear()
            else:
                self._states.pop(client_ip, None)


def rate_limited_error_payload(retry_after_s: int) -> dict[str, Any]:
    """Build canonical `RATE_LIMITED` JSON error envelope."""
    return {
        "error": {
            "code": "RATE_LIMITED",
            "message": "Too many authentication failures; please retry later",
            "details": {"retry_after_s": retry_after_s},
        }
    }


def extract_client_ip(
    headers: Mapping[str, str],
    peer_ip: str | None,
    *,
    trust_proxy_headers: bool = False,
) -> str:
    """Extract client IP for rate limiting, ignoring spoofable proxy headers unless trusted."""
    if trust_proxy_headers:
        for header_name, value in headers.items():
            if header_name.lower() == "x-forwarded-for":
                first = value.split(",", 1)[0].strip()
                if first:
                    return first
    return peer_ip or "unknown"


__all__ = [
    "DEFAULT_ALLOWED_HOSTS",
    "DEFAULT_MAX_AUTH_FAILURES",
    "DEFAULT_RATE_LIMIT_BLOCK_S",
    "DEFAULT_RATE_LIMIT_WINDOW_S",
    "TAILSCALE_IPV4_NETWORK",
    "TAILSCALE_IPV6_NETWORK",
    "AuthRateLimiter",
    "DnsRebindingGuard",
    "DnsRebindingMiddleware",
    "LanAddress",
    "LanPasswordRequiredError",
    "RateLimitResult",
    "SecurityCheckResult",
    "SecurityPolicy",
    "build_allowed_hosts",
    "detect_lan_addresses",
    "detect_lan_hosts",
    "extract_client_ip",
    "extract_host_parts",
    "is_loopback_host",
    "parse_ifconfig_output",
    "parse_ip_addr_json",
    "parse_json_string_list",
    "parse_proc_fib_trie",
    "parse_windows_ipconfig",
    "parse_windows_net_ip_json",
    "rate_limited_error_payload",
    "validate_bind_config",
    "validate_bind_for_settings",
    "validate_host_header",
    "validate_origin_header",
]
