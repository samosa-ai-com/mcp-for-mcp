"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { beforeEach, test } = require("node:test");

const LAUNCHER = path.join(__dirname, "..", "bin", "mcp-for-mcp.js");
// The real installers run on all three systems in the "One command" CI job.
const skip = process.platform === "win32" && "uses a shell script as the installed command";

const COMMAND = `#!/bin/sh
echo "command: $*"
echo "path: $PATH"
exit 7
`;
const INSTALLER = `#!/bin/sh
echo "installer: $*"
[ "$1" = "--dry-run" ] && exit 0
[ -n "$FAIL_INSTALL" ] && exit 3
mkdir -p "$HOME/.local/bin"
cp "$(dirname "$0")/command" "$HOME/.local/bin/mcp-for-mcp"
`;

let home;
let launcher;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mfm-npm-"));
  home = path.join(dir, "home");
  launcher = path.join(dir, "package", "bin", "mcp-for-mcp.js");
  const install = path.join(dir, "package", "install");
  for (const folder of [home, install, path.dirname(launcher)]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  fs.copyFileSync(LAUNCHER, launcher);
  fs.writeFileSync(path.join(install, "install.sh"), INSTALLER);
  fs.writeFileSync(path.join(install, "command"), COMMAND, { mode: 0o755 });
});

function launch(args, extraEnv = {}) {
  const { UV_TOOL_BIN_DIR, ...env } = process.env;
  const result = spawnSync(process.execPath, [launcher, ...args], {
    encoding: "utf8",
    env: { ...env, HOME: home, ...extraEnv },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test("installs once, then runs setup and passes on its exit code", { skip }, () => {
  const first = launch([]);
  assert.match(first.out, /installer: --no-setup/);
  assert.match(first.out, /command: setup\n/);
  assert.equal(first.code, 7);

  const second = launch(["status", "--json"]);
  assert.doesNotMatch(second.out, /installer/);
  assert.match(second.out, /command: status --json\n/);
});

test("changes nothing for a dry run or a command that needs an install", { skip }, () => {
  const dryRun = launch(["setup", "--dry-run"]);
  assert.equal(dryRun.code, 0);
  assert.match(dryRun.out, /installer: --dry-run/);

  for (const args of [["status"], ["--help"], ["setup", "--help"]]) {
    const result = launch(args);
    assert.equal(result.code, 1);
    assert.match(result.err, /not installed on this computer yet/);
    assert.equal(result.out, "");
  }
});

test("does not run setup when the install fails", { skip }, () => {
  const result = launch([], { FAIL_INSTALL: "1" });
  assert.equal(result.code, 3);
  assert.doesNotMatch(result.out, /command:/);
});

test("keeps the temporary folders of npx off the PATH and never runs itself", { skip }, () => {
  const npx = path.join(home, "_npx", "abc", "node_modules", ".bin");
  fs.mkdirSync(npx, { recursive: true });
  fs.symlinkSync(launcher, path.join(npx, "mcp-for-mcp"));
  const result = launch([], { PATH: `${npx}:${process.env.PATH}` });
  assert.match(result.out, /command: setup\n/);
  assert.ok(!result.out.includes(npx));
});
