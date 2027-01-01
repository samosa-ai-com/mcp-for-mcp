#!/usr/bin/env node
/**
 * Dependency licence allowlist check for the web UI (`web/package-lock.json`).
 *
 * Parses `web/package.json` + `web/package-lock.json` with the Node.js standard
 * library only (no `node_modules` install required) and fails when any package in
 * the checked closure carries a licence that is not on the allowlist.
 *
 * Scope: the transitive closure of `dependencies` (what actually ships inside
 * `mcp_for_mcp/ui_dist/`). `devDependencies` are build-time only; pass
 * `--include-dev` to audit them as well.
 *
 * Usage:
 *   node web/scripts/license-check.mjs [--include-dev] [--json]
 *
 * Exit codes: 0 = all licences allowlisted, 1 = violation, 2 = usage/config error.
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWLIST = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "Unlicense",
]);

/**
 * Licences accepted for named packages only. OFL-1.1 covers font files, which may be
 * bundled with software of any licence as long as the licence text ships with them
 * (`web/public/licenses/`). It stays off the general allowlist.
 */
const PACKAGE_EXCEPTIONS = new Map([
  [
    "@fontsource-variable/inter",
    {
      licence: "OFL-1.1",
      licenceFile: "web/public/licenses/inter-OFL.txt",
    },
  ],
  [
    "@fontsource-variable/jetbrains-mono",
    {
      licence: "OFL-1.1",
      licenceFile: "web/public/licenses/jetbrains-mono-OFL.txt",
    },
  ],
]);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(WEB_DIR, "..");
const DOC_PATH = join(REPO_ROOT, "THIRD_PARTY_LICENSES.md");

function fail(message) {
  process.stderr.write(`licence-check: ${message}\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let includeDev = false;
let asJson = false;
for (const arg of argv) {
  if (arg === "--include-dev") includeDev = true;
  else if (arg === "--json") asJson = true;
  else if (arg === "-h" || arg === "--help") {
    process.stdout.write(
      "Usage: node web/scripts/license-check.mjs [--include-dev] [--json]\n" +
        "  --include-dev  also audit devDependencies (default: runtime dependencies only)\n" +
        "  --json         emit machine-readable JSON instead of a table\n",
    );
    process.exit(0);
  } else fail(`unknown argument: ${arg}`);
}

const packageJsonPath = join(WEB_DIR, "package.json");
const lockPath = join(WEB_DIR, "package-lock.json");
for (const path of [packageJsonPath, lockPath]) {
  if (!existsSync(path)) fail(`missing required file: ${path}`);
}

let manifest;
let lock;
try {
  manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  lock = JSON.parse(readFileSync(lockPath, "utf8"));
} catch (error) {
  fail(`failed to parse manifest or lockfile: ${error.message}`);
}

const lockPackages = lock.packages;
if (!lockPackages || typeof lockPackages !== "object") {
  fail("package-lock.json has no `packages` map (lockfileVersion < 2 is unsupported)");
}

const runtimeRoots = Object.keys(manifest.dependencies ?? {});
const devRoots = Object.keys(manifest.devDependencies ?? {});
const roots = includeDev ? [...runtimeRoots, ...devRoots] : runtimeRoots;
if (roots.length === 0) fail("package.json declares no dependencies to check");

const lockKey = (name) => `node_modules/${name}`;

/**
 * Resolve a dependency name relative to `parentKey` by walking up nested
 * `node_modules` segments to the top-level `node_modules/<name>` entry.
 */
function resolveChildKey(parentKey, childName, packages) {
  let current = parentKey;
  while (current) {
    const candidate = `${current}/node_modules/${childName}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    const nestedIdx = current.lastIndexOf("/node_modules/");
    if (nestedIdx === -1) break;
    current = current.slice(0, nestedIdx);
  }
  const topLevel = lockKey(childName);
  return Object.hasOwn(packages, topLevel) ? topLevel : null;
}

/** Normalise a licence expression into individual identifiers. */
function licenceIds(raw) {
  if (raw == null) return [];
  const value = Array.isArray(raw) ? raw.join(" OR ") : String(raw);
  return value
    .replace(/[()]/g, " ")
    .split(/\s+OR\s+|\s+AND\s+|\s*\/\s*|,\s*/i)
    .map((part) => part.trim().replace(/\*$/, "").trim())
    .filter((part) => part.length > 0);
}

const visited = new Set();
const queue = roots.map(lockKey);
const missingSet = new Set();
const records = [];

while (queue.length > 0) {
  const key = queue.pop();
  if (visited.has(key)) continue;
  if (!Object.hasOwn(lockPackages, key)) {
    missingSet.add(key.replace(/^node_modules\//, ""));
    continue;
  }
  const entry = lockPackages[key];
  visited.add(key);

  const name = entry.name ?? key.replace(/^.*node_modules\//, "");
  const rawLicence = entry.license ?? entry.licenses ?? null;
  const ids = licenceIds(rawLicence);
  records.push({
    name,
    version: entry.version ?? "unknown",
    versionRange:
      (manifest.dependencies ?? {})[name] ??
      (manifest.devDependencies ?? {})[name] ??
      null,
    licence: rawLicence,
    ids,
    scope: key === lockKey(name) && runtimeRoots.includes(name) ? "runtime" : "transitive",
    lockPath: key,
  });

  const requiredChildren = [
    ...Object.keys(entry.dependencies ?? {}),
    ...Object.keys(entry.optionalDependencies ?? {}),
  ];
  for (const child of requiredChildren) {
    const childKey = resolveChildKey(key, child, lockPackages);
    if (!childKey) {
      missingSet.add(`${key} -> ${child}`);
    } else if (!visited.has(childKey)) {
      queue.push(childKey);
    }
  }

  for (const child of Object.keys(entry.peerDependencies ?? {})) {
    const childKey = resolveChildKey(key, child, lockPackages);
    const isOptionalPeer = entry.peerDependenciesMeta?.[child]?.optional === true;
    if (!childKey) {
      if (!isOptionalPeer) missingSet.add(`${key} -> ${child}`);
    } else if (!visited.has(childKey)) {
      queue.push(childKey);
    }
  }
}

const missing = [...missingSet].sort();

const violations = records.filter(
  (record) =>
    record.ids.length === 0 ||
    record.ids.some((id) => !ALLOWLIST.has(id) && PACKAGE_EXCEPTIONS.get(record.name)?.licence !== id),
);

const missingExceptionLicenceFiles = [];
const checkedExceptions = new Set();
for (const record of records) {
  const exception = PACKAGE_EXCEPTIONS.get(record.name);
  if (!exception || checkedExceptions.has(record.name)) continue;
  checkedExceptions.add(record.name);
  const fullPath = join(REPO_ROOT, exception.licenceFile);
  if (!existsSync(fullPath)) {
    missingExceptionLicenceFiles.push({
      name: record.name,
      licence: exception.licence,
      licenceFile: exception.licenceFile,
      reason: "file not found",
    });
    continue;
  }
  const text = readFileSync(fullPath, "utf8").trim();
  if (!text) {
    missingExceptionLicenceFiles.push({
      name: record.name,
      licence: exception.licence,
      licenceFile: exception.licenceFile,
      reason: "file is empty",
    });
  } else if (exception.licence === "OFL-1.1" && !/SIL OPEN FONT LICENSE/i.test(text)) {
    missingExceptionLicenceFiles.push({
      name: record.name,
      licence: exception.licence,
      licenceFile: exception.licenceFile,
      reason: "missing SIL Open Font License header",
    });
  }
}

const undocumented = [];

if (!includeDev && existsSync(DOC_PATH)) {
  const doc = readFileSync(DOC_PATH, "utf8");
  for (const name of runtimeRoots) {
    if (!doc.includes(`\`${name}\``)) undocumented.push(name);
  }
}

const counts = new Map();
for (const record of records) {
  const key = record.ids.length > 0 ? record.ids.join(" OR ") : "(none declared)";
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
const sortedCounts = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
const sortedRecords = [...records].sort((a, b) => a.name.localeCompare(b.name));

if (asJson) {
  process.stdout.write(
    JSON.stringify(
      {
        scope: includeDev ? "runtime+dev" : "runtime",
        checked: records.length,
        directRuntimeDependencies: runtimeRoots.length,
        licenceCounts: Object.fromEntries(sortedCounts),
        violations,
        undocumentedDirectDependencies: undocumented,
        missingLockEntries: missing,
        missingExceptionLicenceFiles,
      },
      null,
      2,
    ) + "\n",
  );
} else {
  const width = Math.max(...sortedRecords.map((record) => record.name.length), 4);
  process.stdout.write(
    `Dependency licence check — ${records.length} package(s), scope: ${
      includeDev ? "runtime + dev" : "runtime"
    }\n\n`,
  );
  process.stdout.write(`${"package".padEnd(width)}  ${"version".padEnd(12)}  licence\n`);
  process.stdout.write(`${"-".repeat(width)}  ${"-".repeat(12)}  ${"-".repeat(24)}\n`);
  for (const record of sortedRecords) {
    const licence = Array.isArray(record.licence)
      ? record.licence.join(", ")
      : (record.licence ?? "(none declared)");
    process.stdout.write(
      `${record.name.padEnd(width)}  ${String(record.version).padEnd(12)}  ${licence}\n`,
    );
  }
  process.stdout.write("\nLicence summary:\n");
  for (const [licence, count] of sortedCounts) {
    process.stdout.write(`  ${licence}: ${count}\n`);
  }
  if (missing.length > 0) {
    process.stdout.write(`\nUnresolved lockfile entries: ${missing.join(", ")}\n`);
  }
}

if (missing.length > 0) {
  process.stderr.write(
    `\nlicence-check: FAILED — unresolved dependency entries in package-lock.json:\n`,
  );
  for (const entry of missing) {
    process.stderr.write(`  ${entry}\n`);
  }
  process.exit(1);
}

if (missingExceptionLicenceFiles.length > 0) {
  process.stderr.write(
    "\nlicence-check: FAILED — missing or invalid licence text file(s) for exception package(s):\n",
  );
  for (const item of missingExceptionLicenceFiles) {
    process.stderr.write(`  ${item.name} (${item.licence}): ${item.licenceFile} (${item.reason})\n`);
  }
  process.exit(1);
}

if (violations.length > 0) {
  process.stderr.write("\nlicence-check: FAILED — non-allowlisted or undeclared licence(s):\n");
  for (const record of violations) {
    process.stderr.write(
      `  ${record.name}@${record.version}: ${
        Array.isArray(record.licence) ? record.licence.join(", ") : (record.licence ?? "(none declared)")
      }\n`,
    );
  }
  process.stderr.write(`Allowlist: ${[...ALLOWLIST].sort().join(", ")}\n`);
  process.exit(1);
}

if (undocumented.length > 0) {
  process.stderr.write(
    `\nlicence-check: FAILED — runtime dependencies missing from THIRD_PARTY_LICENSES.md: ${undocumented.join(
      ", ",
    )}\n`,
  );
  process.exit(1);
}

if (!asJson) {
  process.stdout.write(
    `\nlicence-check: PASSED — ${records.length} package(s) checked against the allowlist.\n`,
  );
}
