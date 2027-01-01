export type BaseUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Validate a gateway base URL (`http://` or `https://`, no query/fragment)
 * and strip trailing slashes.
 */
export function validateBaseUrlInput(raw: string): BaseUrlValidationResult {
  const cleaned = raw.trim();
  if (!cleaned) {
    return { ok: false, error: "Enter a gateway base URL." };
  }
  if (!cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
    return { ok: false, error: "URL must start with http:// or https://" };
  }
  if (cleaned.includes("?") || cleaned.includes("#")) {
    return {
      ok: false,
      error: "Base URL must not contain query parameters or fragments.",
    };
  }
  try {
    const parsed = new URL(cleaned);
    if (!parsed.host) {
      return { ok: false, error: "URL must include a host." };
    }
    if (parsed.search || parsed.hash) {
      return {
        ok: false,
        error: "Base URL must not contain query parameters or fragments.",
      };
    }
  } catch {
    return { ok: false, error: "Invalid URL format." };
  }
  return { ok: true, url: cleaned.replace(/\/+$/, "") };
}

/**
 * Extract the bindable host/IP from a candidate URL, stripping IPv6 brackets.
 */
export function extractHostFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const hostname = parsed.hostname.trim().replace(/^\[|\]$/g, "");
    return hostname || null;
  } catch {
    return null;
  }
}
