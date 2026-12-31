# Third-Party Licenses & Attributions

**MCP for MCP** is released under the [Apache License 2.0](./LICENSE). This file records every
third-party component that ships with it (Python runtime dependencies, web UI runtime
dependencies, bundled runtimes in the container image) together with the architectural and
pattern references used during design.

It is maintained under a simple rule: depend on libraries rather than vendoring them, reuse
MIT/Apache-2.0 code only with attribution, and never copy source from `inspector` or
`typescript-sdk`.

## Verification method

The inventories below are generated from the *resolved* dependency graph, not hand-written:

| Ecosystem | Source of truth | Command |
|---|---|---|
| Python | `pyproject.toml` + `uv.lock` (resolved environment) | `uv run --with pip-licenses pip-licenses --format=markdown --with-urls --order=license` (scoped with `uv export --no-dev`) |
| Web UI (npm) | `web/package.json` + `web/package-lock.json` | `node web/scripts/license-check.mjs` |

Both checks run in [`.github/workflows/license-check.yml`](./.github/workflows/license-check.yml)
on pushes to `main`, pull requests, and manual `workflow_dispatch`. The npm checker is
stdlib-only and needs no `node_modules`: it walks the `dependencies`/`optionalDependencies`/
`peerDependencies` closure of each `dependencies` entry in `package-lock.json` and fails on any
licence outside the allowlist `MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD,
BlueOak-1.0.0, CC0-1.0, Unlicense`, or on any direct runtime dependency that is not documented
in this file. The two bundled font packages are named exceptions for `OFL-1.1`; the licence is
not on the general allowlist.

**Snapshot used for this file:** `pyproject.toml` / `uv.lock` (last updated 2026-12-17) and
`web/package-lock.json` (last updated 2026-12-28 for dev-dependency upgrades `vitest` 5.x and
`jsdom` 29.x; runtime dependency closure unchanged; both verified 2026-12-28; `mcp-for-mcp 1.0.0`,
`fastmcp==4.2.10`, `mcp==2.3.0`, React `19.3.1`).

### Inventory summary

| Scope | Packages checked | Licences observed |
|---|---|---|
| Python runtime closure (`uv export --no-dev`) | 78 installed (+3 platform-excluded, see §3) | Apache-2.0, MIT, BSD-2/3-Clause, ISC, MPL-2.0, PSF-2.0, Unlicense, MIT-0; dual-licensed variants (`MIT OR Apache-2.0`, `Apache-2.0 OR BSD-2/3-Clause`) |
| Python dev/tooling group (`pytest`, `ruff`, `pyright`, … + editable `mcp-for-mcp`) | 10 installed (+1 Windows-only, see §3) | Apache-2.0, MIT, BSD |
| Web UI runtime closure (`web/package.json` dependencies) | 45 | MIT (40), OFL-1.1 (2, fonts), Apache-2.0 (1), ISC (1), 0BSD (1) |

All observed licences are permissive and compatible with redistributing MCP for MCP under
Apache-2.0. `certifi` is MPL-2.0 (file-level copyleft, unmodified use as a dependency);
`typing_extensions` is PSF-2.0 and `email-validator` is Unlicense — both permissive.

## 1. Python runtime dependencies (direct + transitive)

Closure of `[project].dependencies` in `pyproject.toml` as resolved by `uv.lock`
(`direct` = declared by this project; the rest are transitive).

| Package | Version | Licence (as reported) | Scope | Upstream |
|---|---|---|---|---|
| `aiofile` | `3.14.0` | Apache-2.0 | transitive | [github.com/mosquito/aiofile](https://github.com/mosquito/aiofile) |
| `aiosqlite` | `0.22.1` | MIT License | direct | [aiosqlite.omnilib.dev](https://aiosqlite.omnilib.dev) |
| `annotated-doc` | `0.0.7` | MIT | transitive | [github.com/fastapi/annotated-doc](https://github.com/fastapi/annotated-doc) |
| `annotated-types` | `0.8.0` | MIT | transitive | [github.com/annotated-types/annotated-types](https://github.com/annotated-types/annotated-types) |
| `anyio` | `4.16.0` | MIT | transitive | [anyio.readthedocs.io/en/stable/versionhistory.html](https://anyio.readthedocs.io/en/stable/versionhistory.html) |
| `argon2-cffi` | `25.1.0` | MIT | direct | [github.com/hynek/argon2-cffi/blob/main/CHANGELOG.md](https://github.com/hynek/argon2-cffi/blob/main/CHANGELOG.md) |
| `argon2-cffi-bindings` | `26.2.0` | MIT | transitive | [github.com/hynek/argon2-cffi-bindings/blob/main/CHANGELOG.md](https://github.com/hynek/argon2-cffi-bindings/blob/main/CHANGELOG.md) |
| `attrs` | `26.1.0` | MIT | transitive | [www.attrs.org/en/stable/changelog.html](https://www.attrs.org/en/stable/changelog.html) |
| `beartype` | `0.23.1` | MIT | transitive | — |
| `cachetools` | `8.0.5` | MIT | transitive | [github.com/tkem/cachetools](https://github.com/tkem/cachetools/) |
| `caio` | `1.0.0` | Apache-2.0 | transitive | — |
| `certifi` | `2026.11.20` | MPL-2.0, Mozilla Public License 2.0 (MPL 2.0) | transitive | [github.com/certifi/python-certifi](https://github.com/certifi/python-certifi) |
| `cffi` | `2.1.1` | MIT-0 | transitive | [cffi.readthedocs.io/en/latest/whatsnew.html](https://cffi.readthedocs.io/en/latest/whatsnew.html) |
| `click` | `8.5.1` | BSD-3-Clause | transitive | [github.com/pallets/click](https://github.com/pallets/click/) |
| `cryptography` | `51.0.1` | Apache-2.0 OR BSD-3-Clause | direct | [github.com/pyca/cryptography](https://github.com/pyca/cryptography) |
| `cyclopts` | `5.7.6` | Apache-2.0 | transitive | [github.com/BrianPugh/cyclopts](https://github.com/BrianPugh/cyclopts) |
| `dnspython` | `2.9.2` | ISC | transitive | [www.dnspython.org](https://www.dnspython.org) |
| `docstring_parser` | `0.18.0` | MIT, MIT License | transitive | [github.com/rr-/docstring_parser](https://github.com/rr-/docstring_parser) |
| `email-validator` | `2.4.0` | The Unlicense (Unlicense), Unlicense | transitive | [github.com/JoshData/python-email-validator](https://github.com/JoshData/python-email-validator) |
| `exceptiongroup` | `1.3.2` | MIT License | transitive | [github.com/agronholm/exceptiongroup/blob/main/CHANGES.rst](https://github.com/agronholm/exceptiongroup/blob/main/CHANGES.rst) |
| `fastapi` | `0.168.1` | MIT | direct | [github.com/fastapi/fastapi](https://github.com/fastapi/fastapi) |
| `fastmcp` | `4.2.10` | Apache-2.0 | direct | [gofastmcp.com](https://gofastmcp.com) |
| `fastmcp-slim` | `4.2.10` | Apache-2.0 | transitive | [gofastmcp.com](https://gofastmcp.com) |
| `griffelib` | `2.4.1` | ISC | transitive | [mkdocstrings.github.io/griffe](https://mkdocstrings.github.io/griffe) |
| `h11` | `0.16.0` | MIT, MIT License | transitive | [github.com/python-hyper/h11](https://github.com/python-hyper/h11) |
| `httpcore` | `1.0.9` | BSD-3-Clause | transitive | [www.encode.io/httpcore](https://www.encode.io/httpcore/) |
| `httpcore2` | `2.18.1` | BSD-3-Clause | transitive | [github.com/pydantic/httpx2](https://github.com/pydantic/httpx2) |
| `httptools` | `0.9.0` | MIT | transitive | [github.com/MagicStack/httptools](https://github.com/MagicStack/httptools) |
| `httpx` | `0.29.0` | BSD-3-Clause | direct | [github.com/encode/httpx](https://github.com/encode/httpx) |
| `httpx2` | `2.18.1` | BSD-3-Clause | transitive | [github.com/pydantic/httpx2](https://github.com/pydantic/httpx2) |
| `idna` | `3.22` | BSD-3-Clause | transitive | [github.com/kjd/idna](https://github.com/kjd/idna) |
| `jaraco.classes` | `3.4.0` | MIT License | transitive | [github.com/jaraco/jaraco.classes](https://github.com/jaraco/jaraco.classes) |
| `jaraco.context` | `6.1.2` | MIT | transitive | [github.com/jaraco/jaraco.context](https://github.com/jaraco/jaraco.context) |
| `jaraco.functools` | `4.6.0` | MIT | transitive | [github.com/jaraco/jaraco.functools](https://github.com/jaraco/jaraco.functools) |
| `jeepney` | `0.9.0` | MIT | transitive | [gitlab.com/takluyver/jeepney](https://gitlab.com/takluyver/jeepney) |
| `joserfc` | `1.8.0` | BSD License, BSD-3-Clause | transitive | [github.com/authlib/joserfc](https://github.com/authlib/joserfc) |
| `jsonref` | `1.1.0` | MIT | transitive | [github.com/gazpachoking/jsonref](https://github.com/gazpachoking/jsonref) |
| `jsonschema` | `4.26.0` | MIT | transitive | [github.com/python-jsonschema/jsonschema](https://github.com/python-jsonschema/jsonschema) |
| `jsonschema-path` | `0.5.0` | Apache Software License, Apache-2.0 | transitive | [github.com/p1c2u/jsonschema-path](https://github.com/p1c2u/jsonschema-path) |
| `jsonschema-specifications` | `2025.9.1` | MIT | transitive | [github.com/python-jsonschema/jsonschema-specifications](https://github.com/python-jsonschema/jsonschema-specifications) |
| `keyring` | `25.7.0` | MIT | direct | [github.com/jaraco/keyring](https://github.com/jaraco/keyring) |
| `markdown-it-py` | `4.4.0` | MIT License | transitive | [github.com/executablebooks/markdown-it-py](https://github.com/executablebooks/markdown-it-py) |
| `mcp` | `2.3.0` | MIT, MIT License | direct | [modelcontextprotocol.io](https://modelcontextprotocol.io) |
| `mcp-types` | `2.3.0` | MIT, MIT License | transitive | [modelcontextprotocol.io](https://modelcontextprotocol.io) |
| `mdurl` | `0.1.2` | MIT License | transitive | [github.com/executablebooks/mdurl](https://github.com/executablebooks/mdurl) |
| `more-itertools` | `11.2.1` | MIT | transitive | [github.com/more-itertools/more-itertools](https://github.com/more-itertools/more-itertools) |
| `openapi-pydantic` | `0.6.0` | MIT, MIT License | transitive | [github.com/mike-oakley/openapi-pydantic](https://github.com/mike-oakley/openapi-pydantic) |
| `opentelemetry-api` | `1.46.1` | Apache-2.0 | transitive | [github.com/open-telemetry/opentelemetry-python/tree/main/opentelemetry-api](https://github.com/open-telemetry/opentelemetry-python/tree/main/opentelemetry-api) |
| `packaging` | `26.4` | Apache-2.0 OR BSD-2-Clause | transitive | [github.com/pypa/packaging](https://github.com/pypa/packaging) |
| `pathable` | `0.6.0` | Apache Software License, Apache-2.0 | transitive | [github.com/p1c2u/pathable](https://github.com/p1c2u/pathable) |
| `platformdirs` | `4.15.1` | MIT | transitive | [github.com/tox-dev/platformdirs](https://github.com/tox-dev/platformdirs) |
| `py-key-value-aio` | `0.5.0` | Apache-2.0 | transitive | — |
| `pycparser` | `3.12` | BSD-3-Clause | transitive | [github.com/eliben/pycparser](https://github.com/eliben/pycparser) |
| `pydantic` | `2.14.4` | MIT | direct | [github.com/pydantic/pydantic](https://github.com/pydantic/pydantic) |
| `pydantic-settings` | `2.16.4` | MIT | transitive | [github.com/pydantic/pydantic-settings](https://github.com/pydantic/pydantic-settings) |
| `pydantic_core` | `2.50.5` | MIT | transitive | [github.com/pydantic](https://github.com/pydantic) |
| `Pygments` | `2.21.0` | BSD-2-Clause | transitive | [pygments.org](https://pygments.org) |
| `PyJWT` | `2.15.1` | MIT | transitive | [github.com/jpadilla/pyjwt](https://github.com/jpadilla/pyjwt) |
| `pyperclip` | `1.11.0` | BSD, BSD License | transitive | [github.com/asweigart/pyperclip](https://github.com/asweigart/pyperclip) |
| `python-dotenv` | `1.2.4` | BSD-3-Clause | transitive | [github.com/theskumar/python-dotenv](https://github.com/theskumar/python-dotenv) |
| `python-multipart` | `0.0.34` | Apache-2.0 | transitive | [github.com/Kludex/python-multipart](https://github.com/Kludex/python-multipart) |
| `PyYAML` | `6.0.5` | MIT, MIT License | transitive | [pyyaml.org](https://pyyaml.org/) |
| `referencing` | `0.37.0` | MIT | transitive | [github.com/python-jsonschema/referencing](https://github.com/python-jsonschema/referencing) |
| `rich` | `15.0.0` | MIT, MIT License | transitive | [github.com/Textualize/rich](https://github.com/Textualize/rich) |
| `rich-rst` | `2.2.0` | MIT | transitive | [wasi-master.github.io/rich-rst](https://wasi-master.github.io/rich-rst) |
| `rpds-py` | `2026.9.1` | MIT | transitive | [github.com/crate-py/rpds](https://github.com/crate-py/rpds) |
| `SecretStorage` | `3.5.0` | BSD-3-Clause | transitive | [github.com/mitya57/secretstorage](https://github.com/mitya57/secretstorage) |
| `sse-starlette` | `4.0.1` | BSD-3-Clause | transitive | [github.com/sysid/sse-starlette](https://github.com/sysid/sse-starlette) |
| `starlette` | `1.10.0` | BSD-3-Clause | transitive | [github.com/Kludex/starlette](https://github.com/Kludex/starlette) |
| `structlog` | `26.1.0` | MIT OR Apache-2.0 | direct | [github.com/hynek/structlog/blob/main/CHANGELOG.md](https://github.com/hynek/structlog/blob/main/CHANGELOG.md) |
| `truststore` | `0.10.5` | MIT | transitive | [github.com/sethmlarson/truststore](https://github.com/sethmlarson/truststore) |
| `typing-inspection` | `0.4.5` | MIT | transitive | [github.com/pydantic/typing-inspection](https://github.com/pydantic/typing-inspection) |
| `typing_extensions` | `4.16.0` | PSF-2.0 | transitive | [github.com/python/typing_extensions](https://github.com/python/typing_extensions) |
| `uncalled-for` | `0.7.0` | MIT | transitive | [github.com/chrisguidry/uncalled-for](https://github.com/chrisguidry/uncalled-for) |
| `uvicorn` | `0.58.0` | BSD-3-Clause | direct | [uvicorn.dev](https://uvicorn.dev/) |
| `uvloop` | `0.24.0` | Apache Software License, MIT License | transitive | — |
| `watchfiles` | `1.3.0` | MIT, MIT License | transitive | [github.com/samuelcolvin/watchfiles](https://github.com/samuelcolvin/watchfiles) |
| `websockets` | `17.4` | BSD-3-Clause | transitive | [github.com/python-websockets/websockets](https://github.com/python-websockets/websockets) |

## 2. Python development / tooling dependencies

Installed only through the `dev` dependency group (`uv sync --dev`); never imported by the
gateway at runtime and not present in a released wheel's dependency metadata.

| Package | Version | Licence (as reported) | Scope | Upstream |
|---|---|---|---|---|
| `coverage` | `7.18.0` | Apache-2.0 | transitive | [github.com/coveragepy/coveragepy](https://github.com/coveragepy/coveragepy) |
| `iniconfig` | `2.3.1` | MIT | transitive | [github.com/pytest-dev/iniconfig](https://github.com/pytest-dev/iniconfig) |
| `mcp-for-mcp` | `1.0.0` | Apache-2.0 | project (editable) | [github.com/samosa-ai-com/mcp-for-mcp](https://github.com/samosa-ai-com/mcp-for-mcp) |
| `nodeenv` | `1.12.0` | BSD, BSD License | transitive | [github.com/ekalinin/nodeenv](https://github.com/ekalinin/nodeenv) |
| `pluggy` | `1.7.0` | MIT, MIT License | transitive | [github.com/pytest-dev/pluggy](https://github.com/pytest-dev/pluggy) |
| `pyright` | `1.1.414` | MIT | transitive | [github.com/RobertCraigie/pyright-python](https://github.com/RobertCraigie/pyright-python) |
| `pytest` | `9.2.0` | MIT | transitive | [docs.pytest.org/en/latest](https://docs.pytest.org/en/latest/) |
| `pytest-asyncio` | `1.5.0` | Apache-2.0 | transitive | [github.com/pytest-dev/pytest-asyncio](https://github.com/pytest-dev/pytest-asyncio) |
| `pytest-cov` | `7.1.0` | MIT | transitive | [pytest-cov.readthedocs.io/en/latest/changelog.html](https://pytest-cov.readthedocs.io/en/latest/changelog.html) |
| `ruff` | `0.17.7` | MIT | transitive | [docs.astral.sh/ruff](https://docs.astral.sh/ruff) |

## 3. Platform-excluded Python dependencies

Declared in `uv.lock`, but gated by environment markers so they are absent from the Linux
verification environment (Windows-only or emscripten-only):

| Package | Version | Licence | Marker | Note |
|---|---|---|---|---|
| `pywin32` | `312` | PSF-2.0 | `sys_platform == "win32"` | Transitive runtime dependency of `mcp` on Windows |
| `pywin32-ctypes` | `0.2.3` | BSD-3-Clause | `sys_platform == "win32"` | Transitive runtime dependency of `keyring` on Windows |
| `colorama` | `0.4.6` | BSD License | `sys_platform == "win32"` | Transitive dev dependency of `pytest` on Windows |
| `httpx2-jsfetch` | `1.0` | not declared upstream (consumed only under an emscripten marker) | `sys_platform == "emscripten"` | Never installed on Linux/macOS/Windows; not imported by MCP for MCP |

## 4. Web UI runtime dependencies (npm, bundled into `mcp_for_mcp/ui_dist/`)

The built SPA is bundled into the wheel at `mcp_for_mcp/ui_dist/`; every package below is
bundled by Vite. `direct` = declared in `web/package.json` `dependencies`; the rest are
transitive. Build-time dev dependencies (`vite`, `typescript`, `vitest`, `eslint`,
`@playwright/test`, `tailwindcss`, …) are **not** bundled and are audited on demand with
`node web/scripts/license-check.mjs --include-dev`, which intentionally exits non-zero today:
that closure contains `lightningcss` (MPL-2.0), `argparse` (Python-2.0), `caniuse-lite`
(CC-BY-4.0), and `@csstools/css-syntax-patches-for-csstree` / `@csstools/color-helpers` (MIT-0) —
permissive, build-only, and absent from every shipped artefact, so they are not on the runtime
allowlist and the default (shipped-runtime) check stays strict.

The fonts are the unmodified Inter and JetBrains Mono files. Their licence texts ship with the UI
at `/licenses/inter-OFL.txt` and `/licenses/jetbrains-mono-OFL.txt` (source: `web/public/licenses/`).

| Package | Version | Licence | Scope |
|---|---|---|---|
| `@fontsource-variable/inter` | `5.3.1` | OFL-1.1 | direct |
| `@fontsource-variable/jetbrains-mono` | `5.3.1` | OFL-1.1 | direct |
| `@radix-ui/react-compose-refs` | `1.1.7` | MIT | transitive |
| `@radix-ui/react-context` | `1.3.2` | MIT | transitive |
| `@radix-ui/react-dialog` | `1.3.5` | MIT | transitive |
| `@radix-ui/react-dismissable-layer` | `1.2.4` | MIT | transitive |
| `@radix-ui/react-focus-guards` | `1.2.2` | MIT | transitive |
| `@radix-ui/react-focus-scope` | `1.3.4` | MIT | transitive |
| `@radix-ui/react-id` | `1.1.7` | MIT | transitive |
| `@radix-ui/react-portal` | `1.3.0` | MIT | transitive |
| `@radix-ui/react-presence` | `1.1.14` | MIT | transitive |
| `@radix-ui/react-primitive` | `2.2.3` | MIT | transitive |
| `@radix-ui/react-slot` | `1.5.3` | MIT | transitive |
| `@radix-ui/react-use-callback-ref` | `1.1.7` | MIT | transitive |
| `@radix-ui/react-use-controllable-state` | `1.3.3` | MIT | transitive |
| `@radix-ui/react-use-effect-event` | `0.0.7` | MIT | transitive |
| `@radix-ui/react-use-layout-effect` | `1.1.6` | MIT | transitive |
| `@radix-ui/utils` | `0.0.5` | MIT | transitive |
| `@tanstack/query-core` | `5.108.7` | MIT | transitive |
| `@tanstack/react-query` | `5.108.7` | MIT | direct |
| `@tanstack/react-table` | `8.21.3` | MIT | direct |
| `@tanstack/table-core` | `8.21.3` | MIT | transitive |
| `@types/react` | `19.3.4` | MIT | transitive |
| `@types/react-dom` | `19.3.0` | MIT | transitive |
| `class-variance-authority` | `0.7.1` | Apache-2.0 | direct |
| `clsx` | `2.1.1` | MIT | direct |
| `cmdk` | `1.1.1` | MIT | direct |
| `cookie` | `1.1.1` | MIT | transitive |
| `csstype` | `3.2.4` | MIT | transitive |
| `detect-node-es` | `1.1.0` | MIT | transitive |
| `get-nonce` | `1.0.1` | MIT | transitive |
| `lucide-react` | `0.475.0` | ISC | direct |
| `react` | `19.3.1` | MIT | direct |
| `react-dom` | `19.3.1` | MIT | direct |
| `react-remove-scroll` | `2.7.2` | MIT | transitive |
| `react-remove-scroll-bar` | `2.3.9` | MIT | transitive |
| `react-router` | `7.18.8` | MIT | transitive |
| `react-router-dom` | `7.18.8` | MIT | direct |
| `react-style-singleton` | `2.2.3` | MIT | transitive |
| `scheduler` | `0.28.0` | MIT | transitive |
| `set-cookie-parser` | `2.7.3` | MIT | transitive |
| `tailwind-merge` | `3.7.3` | MIT | direct |
| `tslib` | `2.9.1` | 0BSD | transitive |
| `use-callback-ref` | `1.3.3` | MIT | transitive |
| `use-sidecar` | `1.1.3` | MIT | transitive |

## 5. Runtimes bundled in the container image

`Dockerfile` bundles additional runtimes so that stdio MCP servers written in Python or
Node.js can run inside the container:

| Component | Version | Licence | Role |
|---|---|---|---|
| Python | `3.12` (official `python:3.12-slim` base) | PSF-2.0 | Gateway runtime |
| `uv` / `uvx` | `0.13.5` (from `ghcr.io/astral-sh/uv`) | Apache-2.0 OR MIT | Python dependency management for stdio MCP servers |
| Node.js | `22` (official `node:22-slim` build stage) | MIT | Node stdio MCP server runtime (`node`, `npm`, `npx`) |
| `debian` slim userland | bookworm-slim | mixed DFSG-free (GPL/LGPL for base OS utilities) | Container base, unmodified |

## 6. Conceptual & pattern references (no source copied)

Design patterns were studied in permissively licensed MCP gateways and proxies. Only ideas were
reused — no source code from these projects is present in this repository, and the clones in
`reference/` are read-only, git-ignored research material:

| Reference | Licence | Pattern / concept referenced |
|---|---|---|
| `metamcp` (James Zhang) | MIT | Registry generation counter for stale async swap protection; `__` tool namespace delimiter |
| `tbxark-mcp-proxy` (tbxark) | MIT | Upstream health state lifecycle; `Accept-Encoding: identity` opt-out; loopback Host/Origin DNS-rebinding guard |
| `sparfenyuk-mcp-proxy` (Sergey Parfenyuk) | MIT | HTTP `404` session-loss detection without blind retry; child env sanitization |
| `docker-mcp-gateway` (Docker) | MIT | Tool-name collision handling and BM25 discovery patterns |
| `mcp-context-forge` (IBM) | Apache-2.0 | Staged upstream validation UX (`resolve → connect → initialize → discover`) |
| `fastmcp` (PrefectHQ) | Apache-2.0 | Embedded MCP framework (`fastmcp`), consumed as a dependency only |

## 7. Deliberate exclusions

- **`inspector`** (Model Context Protocol Inspector) — licence is a mixed transition document
  (GitHub classifies it `NOASSERTION`). Reference only; zero source copied. The
  conformance suite drives the *published* `@modelcontextprotocol/inspector` CLI via `npx` at
  test time, which is not redistribution.
- **`typescript-sdk`** — same restriction; consumed only as an npm dependency by third-party
  tooling, never copied.
- **`reference/`** — shallow clones of third-party repositories used for research. Git-ignored,
  never committed, never redistributed, excluded from sdist/wheel builds (verified by
  `scripts/build_dist.sh`).

If you believe a component is missing from this file, please open an issue with the package name
and version; the automated check in §"Verification method" exists precisely to prevent drift.
