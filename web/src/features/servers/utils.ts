import { ApiClientError, type ApiSchemas } from "@/lib/api";
import { formatDurationMs } from "@/lib/format";

export type UpstreamServerDTO = ApiSchemas["UpstreamServerDTO"];
export type UpstreamServerCreateRequest = ApiSchemas["UpstreamServerCreateRequest"];
export type UpstreamServerUpdateRequest = ApiSchemas["UpstreamServerUpdateRequest"];
export type UpstreamTransport = ApiSchemas["UpstreamTransport"];
export type UpstreamHealthState = ApiSchemas["UpstreamHealthState"];
export type SessionMode = ApiSchemas["SessionMode"];
export type StartupMode = ApiSchemas["StartupMode"];
export type RestartPolicy = ApiSchemas["RestartPolicy"];
export type ServerTestRequestDTO = ApiSchemas["ServerTestRequestDTO"];
export type ServerTestResponseDTO = ApiSchemas["ServerTestResponseDTO"];
export type TestStageDTO = ApiSchemas["TestStageDTO"];
export type SecretListResponseDTO = ApiSchemas["SecretListResponseDTO"];
export type SecretSummaryDTO = ApiSchemas["SecretSummaryDTO"];
export type SecretPutResponse = ApiSchemas["SecretPutResponse"];
export type UpstreamServerStderrResponse = ApiSchemas["UpstreamServerStderrResponse"];

export { splitCommandLine, tokenizeCommandLine } from "@/lib/commandArgs";

export const DEFAULT_HOST_LOCALITY_NOTICE =
  "Servers that read files use the files on the computer running the gateway, not on each connected machine. Remote servers are unaffected.";

export function suggestSlug(displayName: string): string {
  return displayName
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function formatLatencyMs(ms: number | null | undefined): string {
  return formatDurationMs(ms);
}

export interface HealthVisualMeta {
  label: string;
  dotClass: string;
  textClass: string;
  pulse: boolean;
}

const HEALTH_META: Record<UpstreamHealthState, HealthVisualMeta> = {
  healthy: {
    label: "Healthy",
    dotClass: "bg-status-healthy",
    textClass: "text-status-healthy",
    pulse: false,
  },
  degraded: {
    label: "Degraded",
    dotClass: "bg-status-degraded",
    textClass: "text-status-degraded",
    pulse: false,
  },
  restarting: {
    label: "Restarting",
    dotClass: "bg-status-restarting",
    textClass: "text-status-restarting",
    pulse: true,
  },
  starting: {
    label: "Starting",
    dotClass: "bg-status-starting",
    textClass: "text-status-starting",
    pulse: true,
  },
  failed: {
    label: "Failed",
    dotClass: "bg-status-failed",
    textClass: "text-status-failed",
    pulse: false,
  },
  disabled: {
    label: "Off",
    dotClass: "bg-status-disabled",
    textClass: "text-muted-foreground",
    pulse: false,
  },
  unknown: {
    label: "Unknown",
    dotClass: "bg-status-unknown",
    textClass: "text-muted-foreground",
    pulse: false,
  },
};

export function getHealthVisualMeta(state: UpstreamHealthState): HealthVisualMeta {
  return HEALTH_META[state] ?? HEALTH_META.unknown;
}

export function formatTransportLabel(transport: UpstreamTransport): string {
  switch (transport) {
    case "stdio":
      return "stdio";
    case "streamable_http":
      return "Streamable HTTP";
    case "sse":
      return "SSE";
  }
}

export function formatSessionModeLabel(mode: SessionMode): string {
  return mode === "per_session" ? "Per session" : "Shared pool";
}

export interface ParsedValidationErrors {
  general: string;
  fields: Record<string, string>;
}

export function extractApiValidationErrors(err: unknown): ParsedValidationErrors {
  if (!(err instanceof ApiClientError)) {
    return {
      general: err instanceof Error ? err.message : "An unexpected error occurred",
      fields: {},
    };
  }

  const fields: Record<string, string> = {};
  const details = err.details ?? {};

  // Handle details.fields map if provided
  if (details.fields && typeof details.fields === "object" && !Array.isArray(details.fields)) {
    for (const [k, v] of Object.entries(details.fields as Record<string, unknown>)) {
      if (typeof v === "string") {
        fields[k] = v;
      }
    }
  }

  // Handle FastAPI / Pydantic validation errors array in details.errors
  if (Array.isArray(details.errors)) {
    for (const item of details.errors) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const loc = Array.isArray(rec.loc) ? rec.loc : [];
        const msg = typeof rec.msg === "string" ? rec.msg : undefined;
        const fieldName = loc.length > 0 ? String(loc[loc.length - 1]) : undefined;
        if (fieldName && msg && !fields[fieldName]) {
          fields[fieldName] = msg;
        }
      }
    }
  }

  // Handle single field hint in details.field
  if (typeof details.field === "string" && !fields[details.field]) {
    fields[details.field] = err.message;
  }

  return {
    general: err.message,
    fields,
  };
}
