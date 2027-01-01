import { slugify } from "@/lib/slug";
import type { ApiSchemas } from "@/lib/api";

export { slugify };

export type MachineDTO = ApiSchemas["MachineDTO"];
export type MachineListResponse = ApiSchemas["MachineListResponse"];
export type AgentDTO = ApiSchemas["AgentDTO"];
export type AgentListResponse = ApiSchemas["AgentListResponse"];
export type ClientType = ApiSchemas["ClientType"];
export type DiscoveryMode = ApiSchemas["DiscoveryMode"];
export type OsHint = ApiSchemas["OsHint"];
export type ClientTokenDTO = ApiSchemas["ClientTokenDTO"];
export type ClientTokenListResponse = ApiSchemas["ClientTokenListResponse"];
export type ClientTokenCreateResponse = ApiSchemas["ClientTokenCreateResponse"];
export type ClientTokenRotateResponse = ApiSchemas["ClientTokenRotateResponse"];
export type PermissionMatrixResponseDTO = ApiSchemas["PermissionMatrixResponseDTO"];
export type MatrixServerEntryDTO = ApiSchemas["MatrixServerEntryDTO"];
export type MatrixCapabilityItemDTO = ApiSchemas["MatrixCapabilityItemDTO"];
export type AccessRuleInputDTO = ApiSchemas["AccessRuleInputDTO"];
export type AccessRuleBatchReplaceRequest = ApiSchemas["AccessRuleBatchReplaceRequest"];
export type AccessRuleBatchReplaceResponse = ApiSchemas["AccessRuleBatchReplaceResponse"];

export type ServerPermissionMode = "denied" | "all_tools" | "custom";
export type RuleScopeType = "agent" | "machine";

export function isCapabilityAllowedForScope(
  item: MatrixCapabilityItemDTO,
  scopeType: RuleScopeType
): boolean {
  return scopeType === "machine" ? item.machine_allowed : item.agent_allowed;
}

const IPV4_CIDR_RE =
  /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\/([0-9]|[12]\d|3[0-2])$/;

const IPV6_CIDR_RE = /^[0-9a-fA-F:]+\/([0-9]|[1-9]\d|1[01]\d|12[0-8])$/;

export function isValidCidr(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (IPV4_CIDR_RE.test(trimmed)) return true;
  if (trimmed.includes(":") && IPV6_CIDR_RE.test(trimmed)) {
    const [addr] = trimmed.split("/");
    return addr.length >= 2 && !addr.includes(":::");
  }
  return false;
}

export function parseCidrInput(input: string): {
  cidrs: string[];
  invalid: string[];
} {
  const tokens = input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const cidrs: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    if (!isValidCidr(token)) {
      invalid.push(token);
    } else if (!seen.has(token)) {
      seen.add(token);
      cidrs.push(token);
    }
  }

  return { cidrs, invalid };
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Never";
  const diffMs = Date.now() - date.getTime();
  if (diffMs < 0) return date.toLocaleString();
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 30) return `${days}d ago`;
  return date.toLocaleDateString();
}

export interface DerivedServerMode {
  mode: ServerPermissionMode;
  allowedTools: number;
  totalTools: number;
  allowedResources: number;
  totalResources: number;
  allowedPrompts: number;
  totalPrompts: number;
  allowedAllCaps: number;
  totalAllCaps: number;
}

/**
 * Derive the 3-state switch ("denied" | "all_tools" | "custom") and N/M counts
 * from a MatrixServerEntryDTO. Uses capability items for the active scope
 * (machine_allowed vs agent_allowed) when present so optimistic updates stay
 * consistent, and falls back to server.mode / counts when lists are empty.
 */
export function deriveServerMode(
  server: MatrixServerEntryDTO,
  scopeType: RuleScopeType = "agent"
): DerivedServerMode {
  const isAllowed = (item: MatrixCapabilityItemDTO) =>
    isCapabilityAllowedForScope(item, scopeType);

  const totalTools = server.tools.length || server.total_tool_count;
  const allowedTools =
    server.tools.length > 0
      ? server.tools.filter(isAllowed).length
      : server.allowed_tool_count;

  const totalResources = server.resources.length || server.total_resource_count;
  const allowedResources =
    server.resources.length > 0
      ? server.resources.filter(isAllowed).length
      : server.allowed_resource_count;

  const totalPrompts = server.prompts.length || server.total_prompt_count;
  const allowedPrompts =
    server.prompts.length > 0
      ? server.prompts.filter(isAllowed).length
      : server.allowed_prompt_count;

  const allCaps = [...server.tools, ...server.resources, ...server.prompts];
  const totalAllCaps =
    allCaps.length ||
    server.total_tool_count +
      server.total_resource_count +
      server.total_prompt_count;
  const allowedAllCaps =
    allCaps.length > 0
      ? allCaps.filter(isAllowed).length
      : server.allowed_tool_count +
        server.allowed_resource_count +
        server.allowed_prompt_count;

  let mode: ServerPermissionMode;
  if (allCaps.length === 0) {
    mode = server.mode;
  } else if (allowedAllCaps === 0) {
    mode = "denied";
  } else if (allowedAllCaps === totalAllCaps) {
    mode = "all_tools";
  } else {
    mode = "custom";
  }

  return {
    mode,
    allowedTools,
    totalTools,
    allowedResources,
    totalResources,
    allowedPrompts,
    totalPrompts,
    allowedAllCaps,
    totalAllCaps,
  };
}

export function getCapabilityKey(
  capType: "tool" | "resource" | "prompt",
  item: MatrixCapabilityItemDTO
): string {
  if (capType === "resource") {
    return item.original_uri ?? item.exposed_uri ?? "";
  }
  return item.original_name ?? item.exposed_name ?? "";
}

/**
 * Build an AccessRuleInputDTO[] payload for a single server given either a
 * target 3-state mode or a toggled capability item.
 */
export function buildRulesForMode(
  serverId: string,
  mode: "denied" | "all_tools"
): AccessRuleInputDTO[] {
  if (mode === "denied") {
    return [];
  }
  return [
    {
      server_id: serverId,
      capability_type: "*",
      target_pattern: "*",
      effect: "allow",
    },
  ];
}

export function buildRulesFromServerItems(
  server: MatrixServerEntryDTO,
  scopeType: RuleScopeType = "agent"
): AccessRuleInputDTO[] {
  const rules: AccessRuleInputDTO[] = [];

  for (const tool of server.tools) {
    if (isCapabilityAllowedForScope(tool, scopeType)) {
      const target = getCapabilityKey("tool", tool);
      if (target) {
        rules.push({
          server_id: server.server_id,
          capability_type: "tool",
          target_pattern: target,
          effect: "allow",
        });
      }
    }
  }

  for (const res of server.resources) {
    if (isCapabilityAllowedForScope(res, scopeType)) {
      const target = getCapabilityKey("resource", res);
      if (target) {
        rules.push({
          server_id: server.server_id,
          capability_type: "resource",
          target_pattern: target,
          effect: "allow",
        });
      }
    }
  }

  for (const prompt of server.prompts) {
    if (isCapabilityAllowedForScope(prompt, scopeType)) {
      const target = getCapabilityKey("prompt", prompt);
      if (target) {
        rules.push({
          server_id: server.server_id,
          capability_type: "prompt",
          target_pattern: target,
          effect: "allow",
        });
      }
    }
  }

  return rules;
}

/**
 * Produce an optimistically updated MatrixServerEntryDTO after toggling
 * either the 3-state server switch or a single capability item.
 */
export function applyOptimisticServerMode(
  server: MatrixServerEntryDTO,
  mode: "denied" | "all_tools",
  scopeType: RuleScopeType = "agent"
): MatrixServerEntryDTO {
  const nextAllowed = mode === "all_tools";
  const nextEffect = nextAllowed ? "inherit_wildcard" : "none";

  const updateItem = (item: MatrixCapabilityItemDTO): MatrixCapabilityItemDTO =>
    scopeType === "machine"
      ? {
          ...item,
          machine_allowed: nextAllowed,
          scope_effect: nextEffect,
          effective_allowed: server.server_enabled && nextAllowed,
        }
      : {
          ...item,
          agent_allowed: nextAllowed,
          scope_effect: nextEffect,
          effective_allowed:
            server.server_enabled &&
            !item.locked_by_machine_ceiling &&
            nextAllowed,
        };

  const tools = server.tools.map(updateItem);
  const resources = server.resources.map(updateItem);
  const prompts = server.prompts.map(updateItem);

  return {
    ...server,
    mode,
    tools,
    resources,
    prompts,
    allowed_tool_count: tools.filter((t) => t.effective_allowed).length,
    allowed_resource_count: resources.filter((r) => r.effective_allowed).length,
    allowed_prompt_count: prompts.filter((p) => p.effective_allowed).length,
  };
}

export function applyOptimisticCapabilityToggle(
  server: MatrixServerEntryDTO,
  capType: "tool" | "resource" | "prompt",
  targetKey: string,
  nextAllowed: boolean,
  scopeType: RuleScopeType = "agent"
): MatrixServerEntryDTO {
  const mapList = (
    list: MatrixCapabilityItemDTO[],
    listType: "tool" | "resource" | "prompt"
  ): MatrixCapabilityItemDTO[] =>
    list.map((item) => {
      if (listType !== capType || getCapabilityKey(listType, item) !== targetKey) {
        // Materialize wildcard items to explicit allow/none
        return {
          ...item,
          scope_effect: isCapabilityAllowedForScope(item, scopeType)
            ? "allow"
            : "none",
        };
      }
      return scopeType === "machine"
        ? {
            ...item,
            machine_allowed: nextAllowed,
            scope_effect: nextAllowed ? "allow" : "none",
            effective_allowed: server.server_enabled && nextAllowed,
          }
        : {
            ...item,
            agent_allowed: nextAllowed,
            scope_effect: nextAllowed ? "allow" : "none",
            effective_allowed:
              server.server_enabled &&
              !item.locked_by_machine_ceiling &&
              nextAllowed,
          };
    });

  const tools = mapList(server.tools, "tool");
  const resources = mapList(server.resources, "resource");
  const prompts = mapList(server.prompts, "prompt");

  const nextServer: MatrixServerEntryDTO = {
    ...server,
    tools,
    resources,
    prompts,
    allowed_tool_count: tools.filter((t) => t.effective_allowed).length,
    allowed_resource_count: resources.filter((r) => r.effective_allowed).length,
    allowed_prompt_count: prompts.filter((p) => p.effective_allowed).length,
  };

  const derived = deriveServerMode(nextServer, scopeType);
  nextServer.mode = derived.mode;
  return nextServer;
}

export const CLIENT_TYPE_LABELS: Record<ClientType, string> = {
  claude_desktop: "Claude Desktop",
  cursor: "Cursor",
  claude_code: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  vscode: "VS Code",
  windsurf: "Windsurf",
  custom: "Custom",
};

export const OS_HINT_LABELS: Record<OsHint, string> = {
  macos: "macOS",
  linux: "Linux",
  windows: "Windows",
  other: "Other",
};
