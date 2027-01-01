import { formatCommandArgs } from "@/lib/commandArgs";
import { slugify } from "@/lib/slug";
import type { ApiSchemas } from "@/lib/api";

export { slugify };

export type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];
export type SettingsResponseDTO = ApiSchemas["SettingsResponseDTO"];
export type SettingsPatchRequest = ApiSchemas["SettingsPatchRequest"];
export type ServerTemplateDTO = ApiSchemas["ServerTemplateDTO"];
export type ServerTemplateListResponse = ApiSchemas["ServerTemplateListResponse"];
export type UpstreamServerDTO = ApiSchemas["UpstreamServerDTO"];
export type UpstreamServerListResponse = ApiSchemas["UpstreamServerListResponse"];
export type UpstreamServerCreateRequest = ApiSchemas["UpstreamServerCreateRequest"];
export type UpstreamTransport = ApiSchemas["UpstreamTransport"];
export type ToolCatalogItemDTO = ApiSchemas["ToolCatalogItemDTO"];
export type ToolCatalogListResponse = ApiSchemas["ToolCatalogListResponse"];
export type LocalScanResponseDTO = ApiSchemas["LocalScanResponseDTO"];
export type LocalScanSourceDTO = ApiSchemas["LocalScanSourceDTO"];
export type ImportParseResponseDTO = ApiSchemas["ImportParseResponseDTO"];
export type ImportCandidateDTO = ApiSchemas["ImportCandidateDTO"];
export type ImportCommitResponseDTO = ApiSchemas["ImportCommitResponseDTO"];
export type MachineDTO = ApiSchemas["MachineDTO"];
export type MachineListResponse = ApiSchemas["MachineListResponse"];
export type AgentDTO = ApiSchemas["AgentDTO"];
export type AgentSnippetsResponseDTO = ApiSchemas["AgentSnippetsResponseDTO"];
export type ClientType = ApiSchemas["ClientType"];
export type DiscoveryMode = ApiSchemas["DiscoveryMode"];
export type ServerTestResponseDTO = ApiSchemas["ServerTestResponseDTO"];

export type WizardStep = 1 | 2 | 3;

export interface ServerDraft {
  templateId: string;
  display_name: string;
  slug: string;
  transport: UpstreamTransport;
  command: string;
  argsText: string;
  url: string;
  envRefs: Array<{ key: string; ref: string }>;
  headersRefs: Array<{ key: string; ref: string }>;
  hostLocalityNotice?: string | null;
}

export const FALLBACK_TEMPLATES: ServerTemplateDTO[] = [
  {
    id: "filesystem",
    display_name: "Filesystem",
    slug_suggestion: "filesystem",
    description: "Read and write files on the computer running the gateway.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed/dir"],
    url: null,
    env_refs: {},
    headers_refs: {},
    required_secrets: [],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice:
      "Filesystem runs on the computer running the gateway and uses its files.",
  },
  {
    id: "git",
    display_name: "Git",
    slug_suggestion: "git",
    description: "Inspect Git repositories, diffs, and commit history.",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git", "--repository", "/path/to/repo"],
    url: null,
    env_refs: {},
    headers_refs: {},
    required_secrets: [],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice:
      "Git reads repositories on the computer running the gateway.",
  },
  {
    id: "fetch",
    display_name: "Fetch",
    slug_suggestion: "fetch",
    description: "Fetch web pages and convert HTML to markdown.",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    url: null,
    env_refs: {},
    headers_refs: {},
    required_secrets: [],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice: null,
  },
  {
    id: "memory",
    display_name: "Memory",
    slug_suggestion: "memory",
    description: "Persistent knowledge-graph memory across sessions.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    url: null,
    env_refs: {},
    headers_refs: {},
    required_secrets: [],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice: null,
  },
  {
    id: "github",
    display_name: "GitHub",
    slug_suggestion: "github",
    description: "Issues, pull requests, and repository operations via GitHub API.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    url: null,
    env_refs: {
      GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:github_personal_access_token}",
    },
    headers_refs: {},
    required_secrets: [
      {
        name: "github_personal_access_token",
        env_key: "GITHUB_PERSONAL_ACCESS_TOKEN",
        description: "GitHub personal access token (stored in Secrets)",
        placeholder: "${secret:github_personal_access_token}",
      },
    ],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice: null,
  },
  {
    id: "playwright",
    display_name: "Playwright",
    slug_suggestion: "playwright",
    description: "Browser automation, screenshots, and DOM inspection.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    url: null,
    env_refs: {},
    headers_refs: {},
    required_secrets: [],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice: null,
  },
  {
    id: "custom",
    display_name: "Custom",
    slug_suggestion: "custom-mcp",
    description: "Configure any stdio, Streamable HTTP, or SSE MCP server.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "your-mcp-package"],
    url: null,
    env_refs: {},
    headers_refs: {},
    required_secrets: [],
    session_mode: "shared_pool",
    startup_mode: "eager",
    host_locality_notice: null,
  },
];

export function templateToDraft(tpl: ServerTemplateDTO): ServerDraft {
  const envRefs = Object.entries(tpl.env_refs ?? {}).map(([key, ref]) => ({
    key,
    ref,
  }));
  const headersRefs = Object.entries(tpl.headers_refs ?? {}).map(([key, ref]) => ({
    key,
    ref,
  }));
  if (envRefs.length === 0 && tpl.required_secrets && tpl.required_secrets.length > 0) {
    for (const sec of tpl.required_secrets) {
      const placeholder = sec.placeholder ?? "";
      const isValidRef =
        placeholder.startsWith("${secret:") || placeholder.startsWith("${env:");
      envRefs.push({
        key: sec.env_key,
        ref: isValidRef ? placeholder : `\${secret:${sec.name}}`,
      });
    }
  }
  return {
    templateId: tpl.id,
    display_name: tpl.display_name,
    slug: tpl.slug_suggestion,
    transport: tpl.transport,
    command: tpl.command ?? "",
    argsText: formatCommandArgs(tpl.args ?? []),
    url: tpl.url ?? "",
    envRefs,
    headersRefs,
    hostLocalityNotice: tpl.host_locality_notice ?? null,
  };
}
