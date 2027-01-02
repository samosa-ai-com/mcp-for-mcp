# Releasing MCP for MCP

For maintainers. Pushing a version tag runs [`release.yml`](../.github/workflows/release.yml), which:

1. checks the tag, versions and changelog, then runs lint, type checks and the backend tests;
2. builds the web UI, the wheel, the source package and `SHA256SUMS`;
3. pushes the Docker image to `ghcr.io/samosa-ai-com/mcp-for-mcp` (`1.0.1`, `1.0`, `latest`);
4. publishes to PyPI and checks that the new version installs from there;
5. creates the GitHub Release with the packages, installers and Compose file.

Each step starts only if the ones before it passed.

## Before the first release

Do these once, in this order.

1. **Take the self-hosted runners away from this repository**, if they can run jobs for public
   repositories. In the organisation's settings, open **Actions → Runner groups** and make sure
   **Allow public repositories** is off. Otherwise a pull request from a fork could run code on
   those machines. The workflows switch to GitHub-hosted runners by themselves once the repository
   is public.
2. **Make the repository public.** The one-line installers, `mcp-for-mcp upgrade` and the images on
   the PyPI page all read from it without signing in.
3. **Turn on private vulnerability reporting** under **Settings → Advanced Security**, which
   [`SECURITY.md`](../SECURITY.md) tells people to use.
4. **Create the `pypi` environment** under **Settings → Environments** and add yourself as a
   required reviewer. Every release then waits for your approval before it reaches PyPI.
5. **Register the publisher on PyPI**, at <https://pypi.org/manage/account/publishing/>. This lets
   the workflow publish without a stored password or token. Add a pending GitHub publisher:

   | Field | Value |
   |---|---|
   | PyPI project name | `mcp-for-mcp` |
   | Owner | `samosa-ai-com` |
   | Repository name | `mcp-for-mcp` |
   | Workflow name | `release.yml` |
   | Environment name | `pypi` |

   A pending publisher does not reserve the name. The first release claims it.

After the first release, open the `mcp-for-mcp` package in the organisation's **Packages** tab and
set its visibility to public. New container packages start private, and `docker compose up -d` cannot
download the image until then.

## Every release

1. Set the new version in these files:
   - `pyproject.toml`, `mcp_for_mcp/__init__.py`, `web/package.json` and `npm/package.json`
   - `install/install.sh` and `install/install.ps1` (the parameter and its help text)
   - `docker-compose.yml`
   - the version checks in `tests/test_config.py`, `tests/integration/test_cli_connect.py` and
     `tests/integration/test_validation_regressions.py`
   - the examples in `README.md` and `docs/`
2. Refresh the generated files:

   ```bash
   uv lock
   uv run python -m mcp_for_mcp.api.export_openapi
   (cd web && npm install --package-lock-only && npm run gen:api)
   ```

3. In `CHANGELOG.md`, move everything under `[Unreleased]` into a section for the new version, with
   today's date.
4. Merge to `main`, then run a rehearsal. It builds everything and publishes nothing:

   ```bash
   gh workflow run release.yml --ref main
   gh workflow run cross-os.yml --ref main     # Linux, macOS, Windows and Docker
   ```

5. When both pass, tag the commit and push the tag:

   ```bash
   git switch main && git pull
   git tag -a v1.0.1 -m "v1.0.1"
   git push origin v1.0.1
   ```

6. Approve the `pypi` step when GitHub asks.
7. Try the result as a new user: `uv tool install mcp-for-mcp`, then `mcp-for-mcp setup`.

## The npm package

[`npm/`](../npm/) holds the launcher for `npx mcp-for-mcp`. It contains the installers and no application
code. **It is not published yet**, and `"private": true` in its `package.json` makes `npm publish` refuse.

To publish it:

1. Choose the npm account or organisation that owns `mcp-for-mcp`, and turn on two-factor login.
2. Remove `"private": true`.
3. After the GitHub Release of the same version is out, run `npm publish` in `npm/`. The installers in
   the package download that release.
4. Only then put `npx mcp-for-mcp` in the README and on the website.

## If something goes wrong

- **A step failed.** Fix the cause and choose **Re-run failed jobs**. Files already on PyPI are
  skipped.
- **The fix needs a code change, and nothing is on PyPI yet.** Delete the tag
  (`git push --delete origin v1.0.1` and `git tag -d v1.0.1`), merge the fix and tag again.
- **A broken version is on PyPI.** A version number can never be uploaded twice, so release a new
  patch version. Then yank the broken one on PyPI, which stops new installs from choosing it.
