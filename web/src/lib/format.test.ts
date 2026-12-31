import { describe, expect, it } from "vitest";
import {
  commandShortcutLabel,
  formatDurationMs,
  isApplePlatform,
} from "./format";

describe("formatDurationMs", () => {
  it("formats durations under 1000 ms in milliseconds", () => {
    expect(formatDurationMs(142)).toBe("142 ms");
    expect(formatDurationMs(48.5)).toBe("49 ms");
    expect(formatDurationMs(0)).toBe("0 ms");
  });

  it("formats durations from 1000 ms in seconds", () => {
    expect(formatDurationMs(1000)).toBe("1.00 s");
    expect(formatDurationMs(1040)).toBe("1.04 s");
    expect(formatDurationMs(6543)).toBe("6.54 s");
  });

  it("shows a dash for empty values and denied calls that never ran", () => {
    expect(formatDurationMs(null)).toBe("—");
    expect(formatDurationMs(undefined)).toBe("—");
    expect(formatDurationMs(Number.NaN)).toBe("—");
    expect(formatDurationMs(0, { status: "denied" })).toBe("—");
    expect(formatDurationMs(0, { neverRan: true })).toBe("—");
    expect(formatDurationMs(142, { status: "denied" })).toBe("142 ms");
  });
});

describe("commandShortcutLabel", () => {
  it("uses the command symbol on Apple devices", () => {
    expect(isApplePlatform("MacIntel", "")).toBe(true);
    expect(commandShortcutLabel({ platform: "MacIntel", userAgent: "" })).toBe(
      "⌘K"
    );
    expect(
      commandShortcutLabel({
        platform: "Linux x86_64",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      })
    ).toBe("⌘K");
  });

  it("uses Ctrl K elsewhere", () => {
    expect(commandShortcutLabel({ platform: "Win32", userAgent: "" })).toBe(
      "Ctrl K"
    );
    expect(
      commandShortcutLabel({ platform: "Linux x86_64", userAgent: "Firefox" })
    ).toBe("Ctrl K");
  });
});
