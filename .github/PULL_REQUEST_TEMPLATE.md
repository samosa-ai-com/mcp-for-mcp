# Summary

<!-- What changes, and why. Link the issue this closes: "Closes #123". -->

## Area

<!-- Delete what does not apply. -->

- [ ] Backend (`mcp_for_mcp/`)
- [ ] Web UI (`web/`)
- [ ] Tests (`tests/`, `web/src/**/*.test.tsx`)
- [ ] Installers / Docker / packaging (`install/`, `Dockerfile`, `docker/`, `scripts/`)
- [ ] Documentation (`README.md`, `docs/`, `SECURITY.md`, `CHANGELOG.md`)
- [ ] CI (`.github/workflows/`)

## Type of change

- [ ] Bug fix (behaviour change that fixes a defect)
- [ ] Feature (new capability)
- [ ] Security fix (describe the impact in the summary; do not include a working exploit)
- [ ] Refactor / internal (no behaviour change)
- [ ] Documentation only

## How this was verified

<!-- Paste the real commands you ran and their real results. Do not tick a box you did not run. -->

- [ ] `uv run ruff check .`
- [ ] `uv run pyright`
- [ ] `uv run pytest -q`
- [ ] `uv run python -m mcp_for_mcp.api.export_openapi --check`
- [ ] `cd web && npm run typecheck && npm run lint && npm test && npm run build`
- [ ] `cd web && npm run test:e2e`
- [ ] `bash scripts/build_dist.sh` (or `--smoke`)
- [ ] Licence checks (`node web/scripts/license-check.mjs`, `pip-licenses`)
- [ ] Not run — explain why:

```text
<actual output of the relevant checks>
```

## Documentation updated

- [ ] `README.md` — features, supported clients or install steps
- [ ] `docs/REFERENCE.md` — behaviour, CLI options or `MFM_*` variables
- [ ] `CHANGELOG.md` — release note for the change
- [ ] Product guides under `docs/` — when the change affects them
- [ ] `docs/openapi.json` / `web/src/lib/api-types.d.ts` — when the API changes
- [ ] `THIRD_PARTY_LICENSES.md` — new dependency or adapted third-party code
- [ ] No documentation change needed (explain why in the summary)

## Checklist

- [ ] The diff is limited to the stated change; no unrelated reformatting or drive-by edits.
- [ ] No secrets, tokens, `.env` files, `state.db`, `master.key`, `secrets.enc` or generated
      build output are included.
- [ ] New or changed behaviour has a test that fails before the change and passes after it.
- [ ] Security posture is preserved: deny-by-default policy, loopback-first binding, redacted
      logs and audit rows.
