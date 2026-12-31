export interface FormatDurationOptions {
  status?: string;
  neverRan?: boolean;
}

export function formatDurationMs(
  ms: number | null | undefined,
  options: FormatDurationOptions = {}
): string {
  if (
    options.neverRan ||
    (options.status === "denied" && (ms === null || ms === undefined || ms === 0))
  ) {
    return "—";
  }
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) {
    const rounded = Math.round(ms);
    if (rounded < 1000) {
      return `${rounded} ms`;
    }
    return "1.00 s";
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

export function isApplePlatform(
  platform?: string,
  userAgent?: string
): boolean {
  const resolvedPlatform =
    platform ??
    (typeof navigator !== "undefined" ? navigator.platform ?? "" : "");
  const resolvedUserAgent =
    userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent ?? "" : "");
  return (
    /mac|iphone|ipad|ipod/i.test(resolvedPlatform) ||
    /macintosh|iphone|ipad|ipod/i.test(resolvedUserAgent)
  );
}

export function commandShortcutLabel(options?: {
  platform?: string;
  userAgent?: string;
}): string {
  return isApplePlatform(options?.platform, options?.userAgent)
    ? "⌘K"
    : "Ctrl K";
}
