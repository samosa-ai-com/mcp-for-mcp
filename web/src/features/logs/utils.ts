import { ApiClientError, type ApiSchemas } from "@/lib/api";
import type {
  ClientConnectedEvent,
  PolicyChangedEvent,
  ServerHealthEvent,
  ServerStderrEvent,
  SystemResyncEvent,
} from "@/lib/sse";

export type AuditLogDTO = ApiSchemas["AuditLogDTO"];
export type AuditLogListResponse = ApiSchemas["AuditLogListResponse"];
export type AuditStatus = ApiSchemas["AuditStatus"];
export type UpstreamServerDTO = ApiSchemas["UpstreamServerDTO"];
export type UpstreamServerListResponse = ApiSchemas["UpstreamServerListResponse"];

export type TerminalEventKind =
  | "stderr"
  | "health"
  | "client"
  | "policy"
  | "resync";

export interface TerminalLogEntry {
  id: string;
  ts: string;
  kind: TerminalEventKind;
  serverSlug: string | null;
  message: string;
}

export function formatTimestamp(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatTimeOnly(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function statusBadgeVariant(
  status: AuditStatus
): "secondary" | "degraded" | "failed" {
  switch (status) {
    case "ok":
      return "secondary";
    case "denied":
      return "degraded";
    case "error":
    case "timeout":
      return "failed";
  }
}

export function prettyFormatRedactedArgs(raw: string | null | undefined): {
  text: string;
  isJson: boolean;
} {
  if (!raw || raw.trim().length === 0) {
    return { text: "", isJson: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return {
      text: JSON.stringify(parsed, null, 2),
      isJson: true,
    };
  } catch {
    return { text: raw, isJson: false };
  }
}

export function normalizeStderrEvent(
  event: ServerStderrEvent,
  seqId: string
): TerminalLogEntry {
  return {
    id: seqId,
    ts: event.ts,
    kind: "stderr",
    serverSlug: event.server_slug || null,
    message: event.line,
  };
}

export function normalizeHealthEvent(
  event: ServerHealthEvent,
  seqId: string
): TerminalLogEntry {
  const errSuffix = event.last_error ? `: ${event.last_error}` : "";
  return {
    id: seqId,
    ts: event.ts,
    kind: "health",
    serverSlug: event.server_slug || null,
    message: `${event.previous_state} → ${event.state} (breaker: ${event.breaker_state}, reason: ${event.reason})${errSuffix}`,
  };
}

export function normalizeClientEvent(
  event: ClientConnectedEvent,
  seqId: string
): TerminalLogEntry {
  return {
    id: seqId,
    ts: event.ts,
    kind: "client",
    serverSlug: null,
    message: `Client connected: ${event.machine_slug}/${event.agent_slug} via ${event.transport} (${event.client_name} ${event.client_version}, ${event.client_ip})`,
  };
}

export function normalizePolicyEvent(
  event: PolicyChangedEvent,
  seqId: string
): TerminalLogEntry {
  return {
    id: seqId,
    ts: event.ts,
    kind: "policy",
    serverSlug: null,
    message: `Access rules v${event.policy_version} updated (${event.scope_type}:${event.scope_id}): ${event.reason}`,
  };
}

export function normalizeResyncEvent(
  event: SystemResyncEvent,
  seqId: string
): TerminalLogEntry {
  return {
    id: seqId,
    ts: event.ts,
    kind: "resync",
    serverSlug: null,
    message: `Live stream resynced: ${event.reason} (seq ${event.current_seq})`,
  };
}

export async function downloadFileFromApi(
  url: string,
  fallbackFilename: string
): Promise<void> {
  const response = await fetch(url, {
    method: "GET",
    credentials: "include",
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new ApiClientError(
      response.status,
      `HTTP_${response.status}`,
      text || `Download failed with status ${response.status}`
    );
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  const filename = match?.[1] ?? fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
