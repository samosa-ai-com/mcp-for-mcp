import { afterEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard, subscribeCopyEvents } from "./clipboard";

describe("copyToClipboard", () => {
  const originalClipboard = navigator.clipboard;
  const originalExecCommand = document.execCommand;

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    });
    document.execCommand = originalExecCommand;
    vi.restoreAllMocks();
  });

  it("uses navigator.clipboard.writeText when available and notifies listeners", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const events: Array<{ ok: boolean; method: string }> = [];
    const unsub = subscribeCopyEvents((e) => events.push(e));

    const result = await copyToClipboard("mfm_abc_123", { label: "token" });
    unsub();

    expect(writeText).toHaveBeenCalledWith("mfm_abc_123");
    expect(result).toEqual({ ok: true, method: "clipboard", label: "token" });
    expect(events).toHaveLength(1);
    expect(events[0].ok).toBe(true);
  });

  it("falls back to hidden-textarea execCommand on plain HTTP LAN when clipboard API is absent", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    const execMock = vi.fn().mockReturnValue(true);
    document.execCommand = execMock;

    const result = await copyToClipboard("http://192.168.1.24:8765/mcp");

    expect(execMock).toHaveBeenCalledWith("copy");
    expect(result).toEqual({ ok: true, method: "execCommand", label: undefined });
  });

  it("returns failed result when both clipboard API and execCommand fail", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("NotAllowedError")),
      },
      configurable: true,
    });
    document.execCommand = vi.fn().mockReturnValue(false);

    const result = await copyToClipboard("secret-value");

    expect(result.ok).toBe(false);
    expect(result.method).toBe("failed");
    expect(result.error).toBeDefined();
  });

  it("falls back to hidden-textarea execCommand when navigator.clipboard.writeText rejects on plain HTTP", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const execMock = vi.fn().mockImplementation(() => {
      const textarea = document.body.querySelector("textarea");
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe("http://192.168.1.50:8765/mcp");
      return true;
    });
    document.execCommand = execMock;

    const events: Array<{ ok: boolean; method: string; label?: string }> = [];
    const unsub = subscribeCopyEvents((e) => events.push(e));

    const result = await copyToClipboard("http://192.168.1.50:8765/mcp", {
      label: "LAN URL",
    });
    unsub();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(execMock).toHaveBeenCalledWith("copy");
    expect(document.body.querySelector("textarea")).toBeNull();
    expect(result).toEqual({ ok: true, method: "execCommand", label: "LAN URL" });
    expect(events).toEqual([{ ok: true, method: "execCommand", label: "LAN URL" }]);
  });
});
