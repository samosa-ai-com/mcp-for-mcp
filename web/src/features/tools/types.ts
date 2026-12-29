import type { ApiSchemas } from "@/lib/api";

export type ToolCatalogItemDTO = ApiSchemas["ToolCatalogItemDTO"];
export type ToolCatalogListResponse = ApiSchemas["ToolCatalogListResponse"];
export type ResourceCatalogItemDTO = ApiSchemas["ResourceCatalogItemDTO"];
export type ResourceCatalogListResponse =
  ApiSchemas["ResourceCatalogListResponse"];
export type PromptCatalogItemDTO = ApiSchemas["PromptCatalogItemDTO"];
export type PromptCatalogListResponse = ApiSchemas["PromptCatalogListResponse"];
export type PreviewSummaryDTO = ApiSchemas["PreviewSummaryDTO"];
export type AgentVisibilityDTO = ApiSchemas["AgentVisibilityDTO"];
export type ToolInvokeRequestDTO = ApiSchemas["ToolInvokeRequestDTO"];
export type ToolInvokeResponseDTO = ApiSchemas["ToolInvokeResponseDTO"];

export type AgentDTO = ApiSchemas["AgentDTO"];
export type AgentListResponse = ApiSchemas["AgentListResponse"];
export type UpstreamServerDTO = ApiSchemas["UpstreamServerDTO"];
export type UpstreamServerListResponse =
  ApiSchemas["UpstreamServerListResponse"];

export type AccessRuleDTO = ApiSchemas["AccessRuleDTO"];
export type AccessRuleInputDTO = ApiSchemas["AccessRuleInputDTO"];
export type AccessRuleListResponse = ApiSchemas["AccessRuleListResponse"];
export type AccessRuleBatchReplaceRequest =
  ApiSchemas["AccessRuleBatchReplaceRequest"];
export type AccessRuleBatchReplaceResponse =
  ApiSchemas["AccessRuleBatchReplaceResponse"];
export type CapabilityType = ApiSchemas["CapabilityType"];

export type CatalogTab = "tools" | "resources" | "prompts";
export type VisibilityFilter = "all" | "visible" | "hidden";

export type SelectedCatalogItem =
  | { kind: "tool"; item: ToolCatalogItemDTO }
  | { kind: "resource"; item: ResourceCatalogItemDTO }
  | { kind: "prompt"; item: PromptCatalogItemDTO };

export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  format?: string;
  items?: unknown;
  properties?: Record<string, unknown>;
}
