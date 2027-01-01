import type { DetectedFormat, ImportFormat } from "./types";

export interface FormatHint {
  format: ImportFormat;
  label: string;
}

/**
 * Lightweight client-side format hint for pasted or dropped config text.
 * The backend remains the authoritative parser when `format: "auto"` is sent.
 */
export function detectFormatHint(raw: string): FormatHint {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { format: "auto", label: "Auto-detect (JSON / TOML)" };
  }

  if (trimmed.startsWith("{")) {
    // Skip full JSON.parse for very large configs to keep typing responsive.
    if (trimmed.length <= 64_000) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          if ("mcp" in parsed && typeof parsed.mcp === "object") {
            return { format: "opencode_json", label: "Detected: OpenCode JSON" };
          }
          if ("mcpServers" in parsed || "servers" in parsed) {
            return {
              format: "mcp_servers_json",
              label: "Detected: MCP Servers JSON (Claude / Cursor / VS Code)",
            };
          }
        }
      } catch {
        // Partial or JSON5/commented JSON; fall back to substring heuristics
      }
    }
    if (trimmed.includes('"mcp"') && !trimmed.includes('"mcpServers"')) {
      return { format: "opencode_json", label: "Likely: OpenCode JSON" };
    }
    if (trimmed.includes('"mcpServers"') || trimmed.includes('"servers"')) {
      return {
        format: "mcp_servers_json",
        label: "Likely: MCP Servers JSON (Claude / Cursor / VS Code)",
      };
    }
    return { format: "mcp_servers_json", label: "JSON config" };
  }

  if (
    trimmed.includes("[mcp_servers") ||
    /^\s*[a-zA-Z0-9_-]+\s*=\s*/m.test(trimmed)
  ) {
    return { format: "codex_toml", label: "Detected: Codex TOML" };
  }

  return { format: "auto", label: "Auto-detect (JSON / TOML)" };
}

export function formatLabel(format: DetectedFormat | ImportFormat): string {
  switch (format) {
    case "mcp_servers_json":
      return "MCP Servers JSON";
    case "opencode_json":
      return "OpenCode JSON";
    case "codex_toml":
      return "Codex TOML";
    case "auto":
      return "Auto-detect";
  }
}

export function transportLabel(transport: string): string {
  switch (transport) {
    case "stdio":
      return "stdio";
    case "streamable_http":
      return "Streamable HTTP";
    case "sse":
      return "Legacy SSE";
    default:
      return transport;
  }
}

const BEARER_PREFIX_RE = /^\s*bearer\s+/i;

function normalizeExtractedSecret(
  extracted: string | null,
  candidateRef?: string
): string | null {
  if (extracted === null) return null;
  if (
    candidateRef &&
    BEARER_PREFIX_RE.test(candidateRef) &&
    BEARER_PREFIX_RE.test(extracted)
  ) {
    return extracted.replace(BEARER_PREFIX_RE, "");
  }
  return extracted;
}

/**
 * Extracts a raw secret value from in-memory pasted/dropped config text so it
 * can be sent in `create_secrets` during commit without ever rendering it in the DOM.
 * When `candidateRef` already includes a `Bearer ` prefix, any leading `Bearer `
 * prefix (case-insensitive) is stripped from the extracted value to avoid doubling it.
 */
export function extractSecretValueFromContent(
  rawContent: string,
  format: DetectedFormat,
  sourceKey: string,
  field: "env_refs" | "headers_refs",
  key: string,
  candidateRef?: string
): string | null {
  if (!rawContent.trim()) return null;

  if (format === "mcp_servers_json" || format === "opencode_json") {
    try {
      const parsed = JSON.parse(rawContent) as Record<string, unknown>;
      const serversMap =
        (parsed.mcpServers as Record<string, unknown> | undefined) ??
        (parsed.servers as Record<string, unknown> | undefined) ??
        (parsed.mcp as Record<string, unknown> | undefined);
      if (!serversMap || typeof serversMap !== "object") return null;

      const serverObj = serversMap[sourceKey] as Record<string, unknown> | undefined;
      if (!serverObj || typeof serverObj !== "object") return null;

      const containerKey =
        field === "env_refs"
          ? serverObj.env
            ? "env"
            : "environment"
          : "headers";
      const mapping = serverObj[containerKey] as Record<string, unknown> | undefined;
      if (!mapping || typeof mapping !== "object") return null;

      const val = mapping[key];
      return normalizeExtractedSecret(
        typeof val === "string" ? val : null,
        candidateRef
      );
    } catch {
      return null;
    }
  }

  if (format === "codex_toml") {
    const sectionSub = field === "env_refs" ? "env" : "headers";
    const targetHeader = `[mcp_servers.${sourceKey}.${sectionSub}]`;
    const quotedHeader = `[mcp_servers."${sourceKey}".${sectionSub}]`;
    const lines = rawContent.split(/\r?\n/);
    let inSection = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        inSection = trimmed === targetHeader || trimmed === quotedHeader;
        continue;
      }
      if (!inSection || !trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const k = trimmed.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
      if (k !== key) continue;
      const rawVal = trimmed.slice(eqIdx + 1).trim();
      const unquoted =
        (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal.slice(1, -1)
          : rawVal;
      return normalizeExtractedSecret(unquoted, candidateRef);
    }
  }

  return null;
}

export function rewriteSecretRef(
  refs: Record<string, string> | undefined,
  key: string,
  newSecretName: string
): Record<string, string> {
  const next = { ...(refs ?? {}) };
  if (key in next) {
    const existing = next[key];
    const replaced = existing.replace(
      /\$\{secret:[^}]+\}/gi,
      `\${secret:${newSecretName}}`
    );
    next[key] =
      replaced !== existing ? replaced : `\${secret:${newSecretName}}`;
  }
  return next;
}
