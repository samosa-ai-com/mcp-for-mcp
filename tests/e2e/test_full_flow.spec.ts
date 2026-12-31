import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "../../web/node_modules/@playwright/test";

const REPO_ROOT = path.resolve(__dirname, "../..");
const ECHO_STDIO_SCRIPT = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "servers",
  "echo_stdio.py"
);
const MCP_CLIENT_CHECK_SCRIPT = path.join(__dirname, "mcp_client_check.py");
const DUMMY_API_KEY = "sk-dummy-e2e-secret-9876543210";

test("full E2E flow: setup -> import with secret extraction -> 4-stage test -> permission matrix -> snippets -> fastmcp.Client -> redacted audit log", async ({
  page,
  baseURL,
}) => {
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  // 1. Fresh DB: open /setup wizard from Settings, verify First-run setup badge, and complete/skip via UI
  await page.goto("/");
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(/\/settings\/secrets$/);
  await page.getByRole("link", { name: "Open the setup wizard" }).click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(
    page.getByRole("heading", { name: /MCP for MCP setup wizard/i })
  ).toBeVisible();
  await expect(page.getByText("First-run setup")).toBeVisible();
  await page.getByRole("button", { name: /Skip setup/i }).click();
  await expect(page).toHaveURL(/\/$/);

  // 2. Config Importer: reach Import from Servers (whose empty list must refresh after the import)
  //    and paste Claude JSON with hardcoded dummy API key
  await page.getByRole("link", { name: "Servers" }).click();
  await expect(page.getByText("No servers yet")).toBeVisible();
  await page.getByRole("link", { name: "Import" }).click();
  await expect(page).toHaveURL(/\/import$/);
  const claudeConfig = JSON.stringify(
    {
      mcpServers: {
        "echo-imported": {
          command: "uv",
          args: ["run", "python", ECHO_STDIO_SCRIPT],
          env: {
            DEMO_API_KEY: DUMMY_API_KEY,
          },
        },
      },
    },
    null,
    2
  );

  await page.getByLabel("Config content").fill(claudeConfig);
  await page.getByRole("button", { name: "Parse config" }).click();

  const importerRow = page.getByTestId("importer-row-echo-imported");
  await expect(importerRow).toBeVisible();

  // Verify secret extracted & masked, and raw dummy key is NEVER in DOM after parse
  const secretCallout = page.getByTestId("secrets-callout-echo-imported");
  await expect(secretCallout).toBeVisible();
  await expect(secretCallout).toContainText("••••");
  const bodyTextAfterParse = await page.locator("body").innerText();
  expect(bodyTextAfterParse).not.toContain(DUMMY_API_KEY);

  // Import and run 4-stage test during commit
  await page.getByRole("button", { name: /Test all and import \(1\)/i }).click();
  await expect(page.getByTestId("importer-commit-summary")).toBeVisible({
    timeout: 30_000,
  });
  await expect(importerRow).toContainText("Imported");

  // 3. Servers screen: verify server appears, reaches Healthy, and 4-stage tester passes in UI
  await page.getByRole("link", { name: /Go to servers/i }).click();
  await expect(page).toHaveURL(/\/servers$/);
  await expect(page.getByText("echo-imported").first()).toBeVisible();
  await expect(page.getByText("Healthy").first()).toBeVisible({
    timeout: 30_000,
  });

  await page.getByRole("button", { name: /Test echo-imported/i }).click();
  const testerPanel = page.getByTestId("live-tester-panel");
  await expect(testerPanel).toBeVisible();
  await expect(testerPanel).toContainText("Passed", { timeout: 30_000 });
  await expect(testerPanel).toContainText("1. Resolve");
  await expect(testerPanel).toContainText("2. Connect");
  await expect(testerPanel).toContainText("3. Initialize");
  await expect(testerPanel).toContainText("4. Discover");

  // 4. Clients screen: allow server on Machine Ceiling, then allow 1 of 3 tools ('echo') for Cursor
  await page.goto("/clients");
  await page.getByRole("tab", { name: "Machine limits" }).click();
  const machineMatrixRow = page.getByTestId("matrix-server-echo-imported");
  await expect(machineMatrixRow).toBeVisible();
  await machineMatrixRow.getByRole("button", { name: "All tools" }).click();
  await expect(
    machineMatrixRow.getByRole("button", { name: "All tools" })
  ).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("tab", { name: /Agents/i }).click();
  const matrixRow = page.getByTestId("matrix-server-echo-imported");
  await expect(matrixRow).toBeVisible();

  await matrixRow.getByRole("button", { expanded: false }).click();
  const echoCheckbox = matrixRow.getByRole("checkbox", {
    name: "Allow tool echo",
  });
  await expect(echoCheckbox).toBeVisible();
  await echoCheckbox.click();

  await expect(matrixRow.getByText("1 of 3 tools")).toBeVisible();
  await expect(
    matrixRow.getByRole("button", { name: "Custom" })
  ).toHaveAttribute("aria-pressed", "true");

  // Issue a client token via Tokens tab and capture from one-time modal
  await page.getByRole("tab", { name: /Tokens/i }).click();
  await page.getByLabel("Token Label").fill("e2e-cursor");
  await page.getByRole("button", { name: "Create token" }).click();

  const tokenDialog = page.getByRole("dialog");
  await expect(tokenDialog).toBeVisible();
  const issuedToken = await tokenDialog
    .getByLabel("Plaintext bearer token")
    .inputValue();
  expect(issuedToken).toMatch(/^mfm_/);

  await tokenDialog
    .getByRole("button", { name: /Done, I saved this token/i })
    .click();
  await expect(tokenDialog).toBeHidden();

  // 5. Snippets screen: token placeholder flow + clipboard copy UI feedback
  await page.goto("/snippets");
  const cursorSnippet = page.getByLabel("Cursor config snippet");
  await expect(cursorSnippet).toContainText("<YOUR_MFM_TOKEN>");

  await page.getByLabel("Client bearer token").fill(issuedToken);
  await expect(cursorSnippet).toContainText(issuedToken);
  await expect(cursorSnippet).not.toContainText("<YOUR_MFM_TOKEN>");

  await page.getByRole("button", { name: "Copy" }).click();
  await expect(page.getByText(/Copied/i).first()).toBeVisible();

  // 6. Real Python fastmcp.Client connects with issued token -> sees only 1 tool -> calls it
  const clientOutput = execFileSync(
    "uv",
    [
      "run",
      "python",
      MCP_CLIENT_CHECK_SCRIPT,
      `${baseURL}/mcp`,
      issuedToken,
      "echo-imported__echo",
      DUMMY_API_KEY,
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
    }
  );
  const parsedClientResult = JSON.parse(clientOutput) as {
    tools: string[];
    echo_ok: boolean;
    denied_rejected: boolean;
  };
  expect(parsedClientResult.tools).toEqual(["echo-imported__echo"]);
  expect(parsedClientResult.echo_ok).toBe(true);
  expect(parsedClientResult.denied_rejected).toBe(true);

  // 7. Logs / Audit screen: shows the live call with redacted secret
  await page.goto("/logs");
  const echoRow = page.getByRole("row", {
    name: /\bok\b.*echo-imported.*\becho\b/i,
  });
  await expect(echoRow).toBeVisible({ timeout: 15_000 });
  await echoRow.click();

  await expect(page.getByText("***REDACTED***").first()).toBeVisible();
  const logsBodyText = await page.locator("body").innerText();
  expect(logsBodyText).not.toContain(DUMMY_API_KEY);

  expect(consoleErrors).toEqual([]);
});
