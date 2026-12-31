const ACTION_HINT_LABELS: Record<string, string> = {
  restart_server: "Restart the server.",
  inspect_server: "Check the server log.",
  enable_lazy_bm25: "Turn on search on demand for this agent.",
};

export function formatActionHint(hint: string | null | undefined): string | null {
  const trimmed = hint?.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(ACTION_HINT_LABELS, trimmed)) {
    return ACTION_HINT_LABELS[trimmed];
  }
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function formatFreeTextHint(
  hint: string | null | undefined
): string | null {
  const trimmed = hint?.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(ACTION_HINT_LABELS, trimmed)) {
    return null;
  }
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}
