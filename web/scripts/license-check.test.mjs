import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), "license-check.mjs");

function createFixture({ manifest, lockPackages, licenceFiles = {}, thirdPartyDoc = "" }) {
  const root = mkdtempSync(join(tmpdir(), "mfm-license-check-"));
  mkdirSync(join(root, "web", "scripts"), { recursive: true });
  cpSync(SCRIPT_PATH, join(root, "web", "scripts", "license-check.mjs"));
  writeFileSync(join(root, "web", "package.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(root, "web", "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: lockPackages }, null, 2),
  );
  if (thirdPartyDoc) {
    writeFileSync(join(root, "THIRD_PARTY_LICENSES.md"), thirdPartyDoc);
  }
  for (const [relPath, content] of Object.entries(licenceFiles)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function runCheck(root, args = []) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [join(root, "web", "scripts", "license-check.mjs"), ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? "",
    };
  }
}

describe("license-check.mjs", () => {
  it("resolves nested node_modules children and detects nested violations", () => {
    const root = createFixture({
      manifest: { dependencies: { parent: "1.0.0" } },
      lockPackages: {
        "node_modules/parent": {
          version: "1.0.0",
          license: "MIT",
          dependencies: { shared: "2.0.0" },
        },
        "node_modules/shared": {
          version: "1.0.0",
          license: "MIT",
        },
        "node_modules/parent/node_modules/shared": {
          version: "2.0.0",
          license: "GPL-3.0-only",
        },
      },
      thirdPartyDoc: "`parent`",
    });
    try {
      const res = runCheck(root, ["--json"]);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.violations.length, 1);
      assert.equal(report.violations[0].version, "2.0.0");
      assert.equal(
        report.violations[0].lockPath,
        "node_modules/parent/node_modules/shared",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails on unresolved runtime dependency entries in the lockfile", () => {
    const root = createFixture({
      manifest: { dependencies: { parent: "1.0.0" } },
      lockPackages: {
        "node_modules/parent": {
          version: "1.0.0",
          license: "MIT",
          dependencies: { "missing-child": "1.0.0" },
        },
      },
      thirdPartyDoc: "`parent`",
    });
    try {
      const res = runCheck(root, ["--json"]);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.deepEqual(report.missingLockEntries, [
        "node_modules/parent -> missing-child",
      ]);
      assert.match(res.stderr, /unresolved dependency entries/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows missing optional peerDependencies without failing", () => {
    const root = createFixture({
      manifest: { dependencies: { parent: "1.0.0" } },
      lockPackages: {
        "node_modules/parent": {
          version: "1.0.0",
          license: "MIT",
          peerDependencies: { "opt-peer": "1.0.0" },
          peerDependenciesMeta: { "opt-peer": { optional: true } },
        },
      },
      thirdPartyDoc: "`parent`",
    });
    try {
      const res = runCheck(root, ["--json"]);
      assert.equal(res.status, 0);
      const report = JSON.parse(res.stdout);
      assert.deepEqual(report.missingLockEntries, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when an OFL exception package is missing its licence text file", () => {
    const root = createFixture({
      manifest: {
        dependencies: {
          "@fontsource-variable/inter": "5.3.1",
          "@fontsource-variable/jetbrains-mono": "5.3.1",
        },
      },
      lockPackages: {
        "node_modules/@fontsource-variable/inter": {
          version: "5.3.1",
          license: "OFL-1.1",
        },
        "node_modules/@fontsource-variable/jetbrains-mono": {
          version: "5.3.1",
          license: "OFL-1.1",
        },
      },
      licenceFiles: {
        "web/public/licenses/inter-OFL.txt": "SIL OPEN FONT LICENSE Version 1.1\n",
      },
      thirdPartyDoc: "`@fontsource-variable/inter` `@fontsource-variable/jetbrains-mono`",
    });
    try {
      const res = runCheck(root, ["--json"]);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.missingExceptionLicenceFiles.length, 1);
      assert.equal(
        report.missingExceptionLicenceFiles[0].name,
        "@fontsource-variable/jetbrains-mono",
      );
      assert.match(res.stderr, /missing or invalid licence text file/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes when OFL licence text files are present and nested deps are allowlisted", () => {
    const root = createFixture({
      manifest: {
        dependencies: {
          "@fontsource-variable/inter": "5.3.1",
          parent: "1.0.0",
        },
      },
      lockPackages: {
        "node_modules/@fontsource-variable/inter": {
          version: "5.3.1",
          license: "OFL-1.1",
        },
        "node_modules/parent": {
          version: "1.0.0",
          license: "MIT",
          dependencies: { child: "1.0.0" },
        },
        "node_modules/parent/node_modules/child": {
          version: "1.0.0",
          license: "Apache-2.0",
        },
      },
      licenceFiles: {
        "web/public/licenses/inter-OFL.txt": "SIL OPEN FONT LICENSE Version 1.1\n",
      },
      thirdPartyDoc: "`@fontsource-variable/inter` `parent`",
    });
    try {
      const res = runCheck(root, ["--json"]);
      assert.equal(res.status, 0);
      const report = JSON.parse(res.stdout);
      assert.equal(report.checked, 3);
      assert.deepEqual(report.violations, []);
      assert.deepEqual(report.missingLockEntries, []);
      assert.deepEqual(report.missingExceptionLicenceFiles, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
