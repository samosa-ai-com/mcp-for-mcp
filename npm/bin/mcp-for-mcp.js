#!/usr/bin/env node
"use strict";
// `npx mcp-for-mcp` installs MCP for MCP, a Python app, with the installers in this package and then
// runs its `setup`. Once it is installed, every argument goes to the installed command.

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const IS_WINDOWS = process.platform === "win32";

const NOT_INSTALLED = `MCP for MCP is not installed on this computer yet.

Usage:
  npx mcp-for-mcp                  Install it, move your MCP servers in and connect your agents
  npx mcp-for-mcp setup --yes      The same, without questions
  npx mcp-for-mcp setup --dry-run  Show what would be installed
`;

/** npx puts its own temporary folders on the PATH. The gateway must not keep looking there. */
function withoutNpmFolders(env) {
  const cleaned = { ...env };
  for (const key of Object.keys(cleaned).filter((name) => name.toUpperCase() === "PATH")) {
    cleaned[key] = cleaned[key]
      .split(path.delimiter)
      .filter((dir) => !/[\\/](node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/.test(dir))
      .join(path.delimiter);
  }
  return cleaned;
}

/** PowerShell 7 sets PSModulePath to its own modules, which Windows PowerShell 5.1 cannot load. */
function withoutPowerShellModules(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"),
  );
}

/** Where the installers put the command. Never searches the PATH, which can lead back to this file. */
function installedCommand(env) {
  const defaultDir = path.join(os.homedir(), ".local", "bin");
  const command = IS_WINDOWS
    ? path.join(defaultDir, "mcp-for-mcp.exe")
    : path.join(env.UV_TOOL_BIN_DIR || defaultDir, "mcp-for-mcp");
  return fs.existsSync(command) ? command : null;
}

function installer(dryRun) {
  const script = path.join(__dirname, "..", "install", IS_WINDOWS ? "install.ps1" : "install.sh");
  if (!IS_WINDOWS) {
    return ["sh", [script, dryRun ? "--dry-run" : "--no-setup"]];
  }
  const flags = dryRun ? ["-DryRun"] : ["-NoSetup", "-NoStart"];
  return [
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...flags],
  ];
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    // Ctrl+C reaches the child as well, so only wait for it to finish.
    process.on("SIGINT", () => {});
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main(argv) {
  const args = argv.length > 0 ? argv : ["setup"];
  const env = withoutNpmFolders(process.env);
  let command = installedCommand(env);
  if (!command) {
    if (args[0] !== "setup" || args.includes("-h") || args.includes("--help")) {
      console.error(NOT_INSTALLED);
      return 1;
    }
    const dryRun = args.includes("--dry-run");
    const code = await run(...installer(dryRun), withoutPowerShellModules(env));
    if (code !== 0 || dryRun) {
      return code;
    }
    command = installedCommand(env);
    if (!command) {
      console.error("MCP for MCP was installed, but its command was not found.");
      return 1;
    }
    console.log("\nStarting setup now.\n");
  }
  return run(command, args, env);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`mcp-for-mcp: ${error.message}`);
    process.exitCode = 1;
  },
);
