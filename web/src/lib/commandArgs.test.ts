import { describe, expect, it } from "vitest";
import {
  formatCommandArgs,
  splitCommandLine,
  tokenizeCommandLine,
} from "./commandArgs";

describe("commandArgs", () => {
  it("returns an empty array for empty or whitespace-only input", () => {
    expect(tokenizeCommandLine("")).toEqual([]);
    expect(tokenizeCommandLine("   \t\n  ")).toEqual([]);
    expect(splitCommandLine("   ")).toEqual({ command: "", args: [] });
  });

  it("handles double quotes, single quotes, and backslash escapes", () => {
    expect(
      tokenizeCommandLine(
        `-y @modelcontextprotocol/server-filesystem "/Users/dev/My Docs" --tag 'alpha beta' path\\ with\\ space`
      )
    ).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "/Users/dev/My Docs",
      "--tag",
      "alpha beta",
      "path with space",
    ]);
  });

  it("preserves backslashes inside single quotes and handles trailing backslash", () => {
    expect(tokenizeCommandLine(`'a\\b' foo\\`)).toEqual(["a\\b", "foo\\"]);
  });

  it("preserves literal Windows path backslashes inside double quotes", () => {
    expect(
      tokenizeCommandLine(
        `--config "C:\\Program Files\\Tool\\config.json" --dir "C:\\Program Files\\Tool\\\\"`
      )
    ).toEqual([
      "--config",
      "C:\\Program Files\\Tool\\config.json",
      "--dir",
      "C:\\Program Files\\Tool\\",
    ]);
  });

  it("handles escaped quotes, escaped backslashes, and line continuation inside double quotes", () => {
    expect(
      tokenizeCommandLine(`"say \\"hi\\" \\\\ end" "line1\\\nline2" "trail\\"`)
    ).toEqual(['say "hi" \\ end', "line1line2", 'trail"']);
    expect(tokenizeCommandLine(`"unclosed\\`)).toEqual(["unclosed\\"]);
  });

  it("keeps POSIX double-quoted paths, single quotes, and unquoted escaped spaces working", () => {
    expect(
      tokenizeCommandLine(
        `"/Users/dev/My Docs" 'C:\\Users\\My Docs\\cfg.json' path\\ with\\ space`
      )
    ).toEqual([
      "/Users/dev/My Docs",
      "C:\\Users\\My Docs\\cfg.json",
      "path with space",
    ]);
  });

  it("round-trips args containing spaces, quotes, backslashes, or empty values", () => {
    const original = [
      "-y",
      "/path/with spaces/dir",
      "C:\\Program Files\\Tool\\config.json",
      'say "hi"',
      "a\\b",
      "",
    ];
    expect(tokenizeCommandLine(formatCommandArgs(original))).toEqual(original);
  });

  it("splits command and args cleanly", () => {
    expect(splitCommandLine('uvx mcp-server-git --repository "/tmp/my repo"')).toEqual({
      command: "uvx",
      args: ["mcp-server-git", "--repository", "/tmp/my repo"],
    });
  });
});
