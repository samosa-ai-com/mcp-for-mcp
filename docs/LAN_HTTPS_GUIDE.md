# LAN HTTPS Guide — serving MCP for MCP over TLS

MCP for MCP itself speaks **plain HTTP** on `:8765`. That is fine on loopback, but the moment a
client reaches the gateway over the LAN, everything in the request — client bearer tokens
(`Authorization: Bearer mfm_…`), admin session cookies, tool arguments and results — is on the
wire in clear text. This guide puts a TLS terminator in front, without changing the gateway.

Three recipes, in order of how little they cost you:

| Recipe | Best for | Certificate trust | Effort |
|---|---|---|---|
| [A. Tailscale Serve](#a-tailscale-serve-recommended) | Any tailnet; zero certificate management, works off-LAN | Automatic (public Let's Encrypt cert for `*.ts.net`) | 2 commands |
| [B. mkcert + Caddy](#b-mkcert--caddy-local-ca) | A home/office LAN with no public DNS, when you want a real cert with your own CA | Your own local CA, installed on each client | ~10 min per client machine |
| [C. Caddy alone](#c-caddy-one-liner) | Quick internal TLS, or fronting a hostname you already own | Caddy internal CA (`caddy trust`) or a public cert | 1 command |

> **Scope:** these recipes terminate TLS and forward to the gateway. They do **not** replace the
> gateway's own controls — deny-by-default per-machine × per-agent rules, hashed tokens, the
> vault, and the Host/Origin guard all still apply. Read [`SECURITY.md`](../SECURITY.md) first.

## Step 0 — before you publish the port

Three things decide whether this works, and one of them is a security requirement. Getting any
of them wrong is the cause of almost every "it returns 401/403" report.

### 0.1 Set an admin password first — mandatory before exposure

Traffic arriving through a proxy on the same host reaches the gateway from `127.0.0.1`, so it
looks like a local request. The gateway's loopback-unlocked bootstrap therefore covers
**proxied traffic too**: with no admin password stored and the gateway bound to
loopback, anyone who can reach the proxy gets an unlocked admin UI and `/api/v1/*`. None of the
recipes below adds a login of its own.

Set the password before you publish anything:

- **UI:** Settings → **Admin password** (the badge reads *No password, this computer only* until one is set),
  or the setup wizard's *Network and security* step.
- **CLI (local host):** `mcp-for-mcp auth set-password` (interactive prompt, or `--password-stdin`;
  no plaintext `--password` flag).
- **API:** `POST /api/v1/auth/password` — allowed while the request still comes from loopback.

If you instead bind a non-loopback address (`mcp-for-mcp serve --lan`), the password is
enforced: `serve` refuses to start without one, and unauthenticated non-loopback callers get
`403 LAN_PASSWORD_REQUIRED`.

### 0.2 Keep the gateway on loopback and run the proxy on the same host

The supported topology is:

```text
client  --https-->  proxy (:443, same host)  --http-->  127.0.0.1:8765 gateway
```

The gateway stays bound to `127.0.0.1` and only the proxy is reachable from the LAN. You do not
need `--lan` / `0.0.0.0` at all, which also means the admin API is never directly exposed.

If the proxy must live on a *different* host, the gateway has to bind a LAN address
(`mcp-for-mcp serve --lan`, which refuses to start without an admin password) and that address
becomes reachable for anyone who bypasses the proxy — a materially weaker posture. Prefer
co-locating the proxy.

### 0.3 Add the public hostname to Allowed Hosts

The gateway validates the `Host` header (and `Origin`, when present) on every route except
`/healthz` and `/readyz` to block DNS-rebinding. Defaults are `localhost`, `127.0.0.1`,
`[::1]`; LAN mode automatically discovers non-loopback local interface IPs (LAN, Tailscale
`100.64.0.0/10` and `fd7a:115c:a1e0::/48`, VPN, and other interfaces, filtering container bridges
when other interfaces exist), but **never a hostname**.
(Note: `/api/v1/auth/status` still goes through this `Host`/`Origin` check — it is only exempt
from admin authentication so the UI can render the login screen.)

For any hostname you will put in front (a Tailscale MagicDNS name, `mcp.lan`,
`gateway.home.arpa`, …):

- **UI:** Settings → Network → **Allowed hosts** → add the hostname (no scheme, no port).
- **API:** `PATCH /api/v1/settings` with `{"allowed_hosts": ["localhost","127.0.0.1","mcp.lan"]}`.

Symptom if you skip it: every proxied request whose `Host` is not in Allowed Hosts (as well as
missing, malformed, or duplicate `Host` headers) returns `403` with
`{"error":{"code":"HOST_NOT_ALLOWED"}}`. A mismatched `Origin` header returns `403` with
`{"error":{"code":"ORIGIN_NOT_ALLOWED"}}`.

Also make sure your proxy **preserves** the `Host` header (`header_up Host {host}` in Caddy;
Tailscale Serve already forwards it) and add the public hostname to Allowed Hosts. Because
loopback addresses (`localhost`, `127.0.0.1`, `[::1]`) are allowed by default, a proxy that
rewrites `Host` to `127.0.0.1` is **not** rejected on the `Host` check alone — instead, it
bypasses the DNS-rebinding hostname check and can cause browser requests carrying the public
`Origin` (e.g. `https://mcp.lan`) to fail with `403 ORIGIN_NOT_ALLOWED`.

## A. Tailscale Serve (recommended)

Tailscale Serve terminates TLS with a real certificate for your machine's `*.ts.net` name and
proxies to a loopback port. Nothing is exposed to the public internet; only tailnet members can
reach it. Requires MagicDNS + HTTPS certificates enabled for the tailnet (admin console → DNS).

```bash
# 1. Gateway on loopback (default) — leave it there.
mcp-for-mcp serve &

# 2. Publish it over HTTPS on the tailnet.
tailscale serve --bg --https=443 http://127.0.0.1:8765

# 3. See what you published (and the exact URL).
tailscale serve status

# 4. Undo everything.
tailscale serve reset
```

Older Tailscale builds accept `tailscale serve --bg 8765` (port-only form); check
`tailscale serve --help` if the flag is rejected.

Add the MagicDNS hostname (e.g. `gateway.tailXXXX.ts.net`) to **Allowed Hosts** (§0.3), then
verify from another tailnet machine:

```bash
TS_HOST="$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
curl -fsS "https://${TS_HOST}/healthz"                       # {"status":"ok", ...}
curl -fsS "https://${TS_HOST}/readyz"                        # {"status":"ok", ...}

# Protected admin route: rejected without credentials, accepted with a session cookie or PAT.
curl -sS -o /dev/null -w '%{http_code}\n' "https://${TS_HOST}/api/v1/settings"          # 401 (or 403 LAN_PASSWORD_REQUIRED)
curl -fsS -H "Authorization: Bearer $MFM_ADMIN_PAT" \
  "https://${TS_HOST}/api/v1/settings" >/dev/null                                        # 200, admin JSON
```

`/api/v1/auth/status` is deliberately **public auth metadata** (unauthenticated so the UI can
check setup/auth state before login, though still subject to the Host/Origin guard and still
rejecting client `mfm_*` tokens with `403`), so a `200` there proves nothing about admin auth —
use `/api/v1/settings` (or any other protected admin route) as the auth check.

Then point clients at `https://${TS_HOST}/p/<machine>/<agent>/mcp`. Detected candidate URLs
include all non-loopback local interfaces such as LAN, Tailscale, and VPN interfaces (filtering
container/virtual bridges when other interfaces exist), alongside `.local` mDNS names. However,
the gateway does **not** discover a reverse-proxy hostname: its presets use the gateway's own
bind port and scheme (`http` unless TLS is configured on the gateway itself). In the recommended
loopback-plus-proxy topology it therefore defaults to `http://127.0.0.1:8765`, and you can enter a
custom URL/host in Setup, Settings, or Snippets:

1. **Snippets → Gateway Address → Custom gateway base URL**: paste the scheme and host only —
   `https://${TS_HOST}` (no port unless the proxy uses one, no path, no query) — and press
   **Apply URL**.
2. Every snippet on the page is regenerated against that base; the `Endpoint:` hint becomes
   `https://${TS_HOST}/p/<machine>/<agent>/mcp`.
3. The same override is available over the API:
   `GET /api/v1/agents/<agent_id>/snippets?base_url=https://<host>` (validated to `http(s)` and
   a host, with no query or fragment).

**Notes:** Tailscale Serve listens on the tailnet interface only; there is no certificate to
renew or install, and clients never install a CA. If you use `tailscale funnel` instead of
`serve`, you are publishing to the public internet — don't, unless you have deliberately decided
to expose the gateway.

## B. mkcert + Caddy (local CA)

Use this when clients reach the gateway by a LAN hostname or IP and you want a certificate that
browsers trust without warnings. `mkcert` issues the certificate; Caddy (recipe C) terminates
TLS with it.

```bash
# 1. Install the local CA into this machine's trust stores (gateway host only).
mkcert -install

# 2. Issue a certificate covering every name/IP your clients will use.
mkcert mcp.lan gateway.home.arpa 192.168.1.20 localhost 127.0.0.1

#    → ./mcp.lan+4.pem  ./mcp.lan+4-key.pem   (file names vary with -cert-file/-key-file)

# 3. Give clients the hostname (DNS or hosts file). Example /etc/hosts on each client:
#    192.168.1.20  mcp.lan

# 4. Trust the CA on every client machine (see the notes below).
mkcert -CAROOT            # prints the CA directory: contains rootCA.pem + rootCA-key.pem
```

Copy `rootCA.pem` (never `rootCA-key.pem`) to each client and import it:

| Client OS | Import command |
|---|---|
| Debian/Ubuntu | `sudo cp rootCA.pem /usr/local/share/ca-certificates/mkcert.crt && sudo update-ca-certificates` |
| Fedora/RHEL | `sudo cp rootCA.pem /etc/pki/ca-trust/source/anchors/mkcert.pem && sudo update-ca-trust` |
| macOS | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain rootCA.pem` |
| Windows (admin PowerShell) | `Import-Certificate -FilePath rootCA.pem -CertStoreLocation Cert:\LocalMachine\Root` |

Then point Caddy at the issued files (recipe C, `tls` line) and add `mcp.lan` to **Allowed
Hosts** (§0.3).

**Notes:** the CA key in `-CAROOT` can mint trusted certificates for any name — keep it on the
gateway host only. `mkcert` issues certificates that expire like any other; re-run `mkcert`
(and reload Caddy) when they do. Firefox does **not** use the OS store by default — see
[Browser trust notes](#browser-trust-notes).

## C. Caddy one-liner

Caddy can terminate TLS *and* proxy in one command. Its internal CA is used automatically for
private names, so this is the fastest way to get a working HTTPS URL:

```bash
# Quickest: Caddy's internal CA + automatic redirect from http → https
caddy reverse-proxy --from mcp.lan --to 127.0.0.1:8765

# For the internal CA to be trusted by clients, install it (gateway host + each client):
caddy trust          # or: caddy untrust to remove
```

Equivalent `Caddyfile` (keep it next to your notes — this is the form to run as a service):

```caddyfile
mcp.lan {
	# Public/Let's Encrypt cert: omit the tls line entirely and Caddy does it for you.
	# mkcert-issued cert (recipe B):
	tls /etc/mkcert/mcp.lan+4.pem /etc/mkcert/mcp.lan+4-key.pem

	reverse_proxy 127.0.0.1:8765 {
		# The gateway validates Host/Origin — never rewrite them.
		header_up Host {host}
	}
}
```

```bash
caddy validate --config ./Caddyfile     # syntax + certificate check
caddy run --config ./Caddyfile          # foreground
caddy reload --config ./Caddyfile       # after editing, if already running
```

Add `mcp.lan` to **Allowed Hosts** (§0.3), then verify:

```bash
curl -fsS https://mcp.lan/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://mcp.lan/api/v1/settings     # 401 (protected; 200 with a session/PAT)
curl -sS https://mcp.lan/healthz -o /dev/null -w '%{http_version} %{ssl_verify_result}\n'  # 2 0
```

**Notes:** `caddy reverse-proxy --from` with a *public* hostname requires ports 80/443 reachable
from the internet for the ACME challenge — for a private LAN name that is not what you want, so
either use the internal CA (`caddy trust`) or mkcert certificates. Caddy's admin API defaults to
`localhost:2019`; leave it on loopback.

## Verification (works for any recipe)

```bash
BASE=https://mcp.lan        # or https://gateway.tailXXXX.ts.net

# 1. Liveness/readiness without credentials (exempt from both auth and Host/Origin checks).
curl -fsS "$BASE/healthz"; echo
curl -fsS "$BASE/readyz"; echo

# 2. Public auth metadata (no admin auth required, but still guarded by Host/Origin checks;
#    client mfm_* tokens are rejected with 403). Not evidence of admin-route protection.
curl -fsS "$BASE/api/v1/auth/status"; echo

# 3. Protected admin API (the real auth check): no credentials → 401 (or 403 LAN_PASSWORD_REQUIRED),
#    a session cookie or admin PAT → 200.
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/api/v1/settings"            # 401 / 403
curl -sS -H "Authorization: Bearer $MFM_ADMIN_PAT" \
  -o /dev/null -w '%{http_code}\n' "$BASE/api/v1/settings"                   # 200

# 4. Host guard active: a Host the gateway does not know must be rejected.
curl -sS -H 'Host: evil.example' "$BASE/healthz" -o /dev/null -w '%{http_code}\n'   # 200 — /healthz is exempt
curl -sS -H 'Host: evil.example' "$BASE/api/v1/settings" -w '\n%{http_code}\n'      # 403 HOST_NOT_ALLOWED

# 5. Data plane answers a real MCP handshake over TLS.
curl -sS -X POST "$BASE/p/laptop/claude-code/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $MFM_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl-verify","version":"1.0.0"}}}'

# 6. No client token in URLs, ever (the gateway ignores/rejects them).
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/mcp?token=$MFM_TOKEN"       # 401/403, not 200
```

What a good result looks like: `/healthz` → `200` with `{"status":"ok"...}`,
`/api/v1/auth/status` → `200` with auth metadata, protected `/api/v1/settings` → `401`/`403`
without credentials and `200` with your PAT, an unknown `Host` on an API route →
`403 HOST_NOT_ALLOWED`, the `initialize` call → `result.serverInfo` for the gateway, and any
`?token=` attempt → rejected.

## Browser trust notes

- **Chrome / Edge / Safari** use the OS trust store — the mkcert/Caddy import steps above are
  enough. Restart the browser after importing a CA.
- **Firefox** has its own store: either enable `security.enterprise_roots.enabled` in
  `about:config` (it then honours the OS store) or import `rootCA.pem` under
  *Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import*.
  For the Caddy internal CA the same applies.
- **Chrome on Linux** uses the NSS database: if `update-ca-certificates` is not enough, run
  `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n mkcert -i rootCA.pem`.
- **Self-signed certificates without a trusted CA** (e.g. `openssl req -x509 …`) will warn on
  every browser and break `fetch`-based UI calls from some browsers; prefer mkcert/Caddy/Tailscale.
- **Corporate TLS inspection** proxies can break the connection or re-sign it — if the gateway
  is behind one, add its CA to the gateway host trust store, not the other way round.
- Certificates must cover the **exact hostname** you type. `https://192.168.1.20` needs an IP
  SAN; a browser will not accept a name-only certificate for an IP.
- The gateway sets `HttpOnly` + `SameSite=Strict` cookies. Over HTTPS keep the hostname stable
  (don't alternate between `mcp.lan` and the raw IP) or you will re-login each time.

## Clipboard note (why HTTPS also improves the UI)

The Snippets screen (and the one-time token modal) copy config blocks to the clipboard.
`navigator.clipboard` is only available in a **secure context** — HTTPS, or `localhost`. When you
open the UI over plain HTTP at a LAN IP such as `http://192.168.1.20:8765`, the async Clipboard
API is unavailable and the UI falls back to the legacy hidden-textarea `execCommand` path. That
fallback usually works, but:

- it can be refused by hardened browsers/permissions policies, leaving the copy button as a
  no-op (the paste is then manual selection);
- the browser may show a "not secure" warning and disable other APIs you would expect.

Once you serve the UI over HTTPS (any recipe above), the modern API is used and copying behaves
normally. Loopback users (`http://127.0.0.1:8765`) already have a secure context and are
unaffected.

## Point clients at the HTTPS URL

Set the proxy URL once as the Snippets **Custom gateway base URL** (see the Tailscale recipe
above), then copy the regenerated block for each client — the token is unchanged:

```json
{
  "mcpServers": {
    "mcp-for-mcp": {
      "url": "https://mcp.lan/p/laptop/claude-code/mcp",
      "headers": { "Authorization": "Bearer <YOUR_MFM_TOKEN>" }
    }
  }
}
```

Editing an existing config by hand works too: keep your other `mcpServers` entries and add just
this one — the Snippets page shows the same guidance, so you never replace a file wholesale.

For stdio-only clients: `mcp-for-mcp connect --url https://mcp.lan/p/laptop/claude-desktop/mcp`
with `MFM_TOKEN` in the environment. Languages and CLIs that verify TLS will use the OS trust
store — install the mkcert/Caddy CA there, or use Tailscale Serve where none is needed.

## Related

- [`SECURITY.md`](../SECURITY.md) — threat model, token handling, hardening checklist.
- [`DOCKER_GUIDE.md`](./DOCKER_GUIDE.md) — the same proxy pattern for the container.
- [`AGENT_SETUP.md`](./AGENT_SETUP.md) — onboarding agents against a LAN gateway.
