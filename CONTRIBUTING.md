# Contributing to MCP for MCP

Thanks for wanting to improve MCP for MCP — a single-endpoint LAN gateway in front of many
upstream MCP servers. This file covers how to set up a development environment, the checks a
change must pass, and what a reviewable pull request looks like.

By taking part you agree to the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Before you start

- Read [`README.md`](./README.md) for what the product does and
  [`docs/REFERENCE.md`](./docs/REFERENCE.md) for how it is put together.
- **Security problems never go in a public issue.** Follow [`SECURITY.md`](./SECURITY.md)
  (GitHub private advisory).
- For a non-trivial change, open an issue first so we can agree on scope. Bug reports and
  feature requests have templates in `.github/ISSUE_TEMPLATE/`.
- Discussion happens in issues and pull requests; GitHub Discussions is not enabled for this
  repository.

## Development setup

Prerequisites:

| Tool | Version | Needed for |
|---|---|---|
| Python | 3.12+ | gateway, tests |
| [`uv`](https://docs.astral.sh/uv/) | current | dependency sync, running tools |
| Node.js | 22+ with npm | building and testing the web UI |
| Docker | current | container smoke test only (optional) |

Backend:

```bash
uv sync --dev                       # runtime + dev dependencies (pytest, ruff, pyright)
uv run mcp-for-mcp serve            # http://127.0.0.1:8765 (UI once the SPA is built)
uv run mcp-for-mcp doctor           # environment, vault, DB and port diagnostics
```

The SPA is served from `mcp_for_mcp/ui_dist/`. Until you build it once, `serve` answers `/` with
a "UI Not Built" page — either build the frontend as below, or run the Vite dev server against a
running gateway.

Frontend:

```bash
cd web
npm ci                              # once
npm run dev                         # Vite on :5173, proxies /api, /healthz, /readyz to :8765
npm run build                       # emits mcp_for_mcp/ui_dist/ (required before `serve` shows the UI)
```

Useful extras: `uv run pytest -q tests/unit` for a fast slice, `MFM_DATA_DIR=/tmp/mfm-dev` to
keep experimental state out of your real data directory, and `MFM_LOG_LEVEL=DEBUG` for
structured debug logs.

## Required checks

Run these before opening a pull request — they are the same gates the project uses, and a PR
that skips them will be sent back.

```bash
# Backend
uv run ruff check .                                        # lint
uv run pyright                                             # typecheck
uv run pytest -q                                           # full suite
uv run python -m mcp_for_mcp.api.export_openapi --check     # OpenAPI snapshot drift

# Frontend
cd web
npm run typecheck
npm run lint
npm test
npm run build
npm run test:e2e          # Playwright; first run needs `npx playwright install chromium`

# npm launcher (when you touch npm/)
(cd npm && npm test)

# Packaging and licences (when you touch dependencies, packaging or the UI bundle)
bash scripts/build_dist.sh            # add --smoke for an isolated uvx serve smoke test
bash tests/smoke/test_installer_smoke.sh
node web/scripts/license-check.mjs
uv run --with pip-licenses pip-licenses --format=markdown --order=license
```

Notes:

- `npm run gen:api` regenerates `web/src/lib/api-types.d.ts`; run it whenever `docs/openapi.json`
  changes, and run the Python `export_openapi` command above (without `--check`) when the API
  itself changes, so the snapshot stays in sync.
- If an API response changes, update `docs/openapi.json` (run the Python `export_openapi` command) and regenerate `web/src/lib/api-types.d.ts` with `npm run gen:api`.
- Some tests need Docker; the container smoke test skips itself when Docker is unavailable. Say
  in your PR which of these you actually ran — do not claim a gate you did not run.

## Tests

- `tests/unit` — pure units, fast.
- `tests/security` — auth, tokens, policy, redaction, bind validation.
- `tests/api` — REST contract and OpenAPI-snapshot tests.
- `tests/integration` — transport matrix, supervisor and CLI lifecycle against real webservers.
- `tests/conformance` — the official MCP Inspector CLI over `/mcp` and `/sse`.
- `tests/soak` — load, breaking and leak checks; slow, run before a release.
- `web/src/**/*.test.tsx` — Vitest + Testing Library; `tests/e2e` — Playwright.

A bug fix should come with a test that fails before it and passes after. A security fix should
come with the regression test that proves the hole is closed.

## Documentation is part of the change

Any change that alters behaviour must update, in the same pull request:

1. [`README.md`](./README.md) — a new or changed feature, supported client or install step. Keep it
   short: details, CLI options and `MFM_*` variables go in
   [`docs/REFERENCE.md`](./docs/REFERENCE.md).
2. [`CHANGELOG.md`](./CHANGELOG.md) — a concise entry under the next release section.
3. Product guides under [`docs/`](./docs/) — e.g. `AGENT_SETUP.md`, `INSTALL_WITH_AGENT.md`,
   `DOCKER_GUIDE.md`, `LAN_HTTPS_GUIDE.md` when the change affects them.
4. [`docs/openapi.json`](./docs/openapi.json) / `web/src/lib/api-types.d.ts` when the API changes
   (see the OpenAPI commands above).
5. [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md) — a new dependency or adapted
   third-party code, with licence and attribution.

Internal maintenance notes are kept separately by the maintainers and are not part of this
repository.

## Commits and pull requests

- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
  `feat:`, `fix:`, `test:`, `docs:`, `chore:`, `refactor:`. Add a scope when it helps
  (`fix(auth): …`).
- Keep commits small and focused; one logical change per commit, one topic per pull request.
- Branch from `main`, and keep your branch rebased rather than merging `main` repeatedly.
- In the pull request, fill in `.github/PULL_REQUEST_TEMPLATE.md`: what changed, why, how you
  verified it, and which docs you updated. Link the issue it closes.
- Never commit secrets, tokens, `.env` files, `state.db`, `master.key` or `secrets.enc`. The
  build and packaging checks reject the obvious cases, but the responsibility is yours.
- Do not include generated build output (`dist/`, `mcp_for_mcp/ui_dist/`) unless the change is
  specifically about packaging.

## Licence and sign-off

MCP for MCP is licensed under [Apache-2.0](./LICENSE). By submitting a pull request you agree
that your contribution is licensed under the same terms. **No DCO sign-off and no CLA are
required** — a normal pull request is enough.

Third-party code: MIT/Apache-2.0 sources may be reused with attribution (NOTICE,
`THIRD_PARTY_LICENSES.md`, and a note in modified files). Do not copy source from the MCP
`inspector` or `typescript-sdk` repositories — their licence metadata is not usable for direct
copying; depend on them or reimplement the behaviour.

## Reporting security issues

Do not open a public issue. Use GitHub's private vulnerability reporting on this repository:
*Security → Advisories → Report a vulnerability*. Details, scope and response expectations are
in [`SECURITY.md`](./SECURITY.md).
