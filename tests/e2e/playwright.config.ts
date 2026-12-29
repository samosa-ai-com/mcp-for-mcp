import { execFileSync } from "node:child_process";
import path from "node:path";
import { defineConfig } from "../../web/node_modules/@playwright/test";

function resolveEphemeralPort(): string {
  if (process.env.MFM_E2E_PORT) {
    return process.env.MFM_E2E_PORT;
  }
  const port = execFileSync(
    process.execPath,
    [
      "-e",
      [
        "const net = require('node:net');",
        "const s = net.createServer();",
        "s.listen(0, '127.0.0.1', () => {",
        "  process.stdout.write(String(s.address().port));",
        "  s.close();",
        "});",
      ].join(""),
    ],
    { encoding: "utf8" }
  ).trim();
  process.env.MFM_E2E_PORT = port;
  return port;
}

const E2E_PORT = resolveEphemeralPort();
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
const E2E_DIR = __dirname;
const WEB_DIR = path.resolve(E2E_DIR, "../../web");

export default defineConfig({
  testDir: E2E_DIR,
  testMatch: /.*\.spec\.ts$/,
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: path.join(E2E_DIR, "test-results"),
  use: {
    baseURL: BASE_URL,
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    permissions: ["clipboard-read", "clipboard-write"],
  },
  webServer: {
    command: `npm --prefix "${WEB_DIR}" run build && uv run python e2e_gateway.py`,
    cwd: E2E_DIR,
    url: `${BASE_URL}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      MFM_E2E_PORT: E2E_PORT,
    },
  },
});
