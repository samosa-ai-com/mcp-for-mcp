export type CopyMethod = "clipboard" | "execCommand" | "failed";

export interface CopyResult {
  ok: boolean;
  method: CopyMethod;
  label?: string;
  error?: string;
}

type CopyListener = (result: CopyResult) => void;

const listeners = new Set<CopyListener>();

export function subscribeCopyEvents(listener: CopyListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyCopyListeners(result: CopyResult): void {
  for (const listener of listeners) {
    listener(result);
  }
}

function execCommandFallback(text: string): boolean {
  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";

  const previousActive = document.activeElement as HTMLElement | null;
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, text.length);

  let ok = false;
  try {
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
    if (previousActive && typeof previousActive.focus === "function") {
      previousActive.focus();
    }
  }
  return ok;
}

/**
 * Copy text to clipboard with automatic hidden-textarea execCommand fallback
 * for non-secure plain-HTTP LAN origins (`http://192.168.x.x:8765`).
 */
export async function copyToClipboard(
  text: string,
  options?: { label?: string; silent?: boolean }
): Promise<CopyResult> {
  let result: CopyResult;

  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      result = { ok: true, method: "clipboard", label: options?.label };
      if (!options?.silent) notifyCopyListeners(result);
      return result;
    } catch {
      // Fall through to execCommand fallback on HTTP LAN / permission denial
    }
  }

  if (execCommandFallback(text)) {
    result = { ok: true, method: "execCommand", label: options?.label };
  } else {
    result = {
      ok: false,
      method: "failed",
      label: options?.label,
      error: "Clipboard API unavailable in this browser context",
    };
  }

  if (!options?.silent) notifyCopyListeners(result);
  return result;
}
