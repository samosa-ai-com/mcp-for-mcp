import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Bot, FileCode2, Laptop, RefreshCw } from "lucide-react";
import { api, ApiClientError, type ApiSchemas } from "@/lib/api";
import {
  buildBootstrapPrompt,
  buildClientConnectPrompt,
} from "@/lib/agentPrompts";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SnippetViewer } from "./SnippetViewer";

export {
  SnippetDrawer,
  SnippetModal,
  type SnippetDrawerProps,
} from "./SnippetDrawer";
export { SnippetViewer, type SnippetViewerProps } from "./SnippetViewer";

type AgentListResponse = ApiSchemas["AgentListResponse"];

function getInitialAgentIdFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  return params.get("agent_id");
}

export default function SnippetsPage() {
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    getInitialAgentIdFromUrl
  );

  const agentsQuery = useQuery({
    queryKey: ["agents", "snippets-page"],
    queryFn: () => api.get<AgentListResponse>("/api/v1/agents"),
  });

  const agents = useMemo(
    () => agentsQuery.data?.items ?? [],
    [agentsQuery.data?.items]
  );

  const effectiveAgentId = useMemo(() => {
    if (agents.length === 0) return null;
    if (selectedAgentId && agents.some((a) => a.id === selectedAgentId)) {
      return selectedAgentId;
    }
    return agents[0].id;
  }, [agents, selectedAgentId]);

  const effectiveAgent = useMemo(
    () => agents.find((a) => a.id === effectiveAgentId) ?? null,
    [agents, effectiveAgentId]
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold tracking-tight">
            Client Config Snippets
          </h1>
          <p className="text-sm text-muted-foreground">
            Generate copy-paste configurations for Cursor, Claude Code, Claude
            Desktop, Windsurf, VS Code / Copilot, Cline / Roo Code, Gemini CLI,
            Zed, Codex, OpenCode, and curl verification.
          </p>
        </div>

        <div className="flex flex-col gap-2 sm:shrink-0 sm:flex-row sm:items-center">
          {agents.length > 0 && effectiveAgentId && (
            <div className="flex min-w-0 items-center gap-2">
              <label
                htmlFor="snippets-agent-select"
                className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground"
              >
                <Laptop className="h-3.5 w-3.5" aria-hidden="true" />
                Agent
              </label>
              <select
                id="snippets-agent-select"
                aria-label="Select agent"
                value={effectiveAgentId}
                onChange={(e) => setSelectedAgentId(e.target.value)}
                className="h-10 w-full min-w-0 flex-1 truncate rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:w-[260px] sm:flex-none"
              >
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.machine_display_name} / {agent.display_name} (
                    {agent.client_type})
                  </option>
                ))}
              </select>
            </div>
          )}
          <AgentPromptButton
            label="Bootstrap prompt"
            variant="outline"
            modalTitle="AI agent bootstrap setup"
            modalDescription="Install a local gateway, connect to an existing gateway, or auto-detect both."
            showBootstrapModes
            initialBootstrapMode="both"
            buildPrompt={({ gatewayUrl, adminPat, bootstrapMode }) =>
              buildBootstrapPrompt({
                gatewayUrl,
                adminPat,
                mode: bootstrapMode,
              })
            }
          />
        </div>
      </div>

      {agentsQuery.isLoading && (
        <div className="space-y-4" aria-busy="true">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      )}

      {agentsQuery.isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {agentsQuery.error instanceof ApiClientError
                  ? agentsQuery.error.message
                  : "Failed to load agents."}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void agentsQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {!agentsQuery.isLoading &&
        !agentsQuery.isError &&
        agents.length === 0 && (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <FileCode2 className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm font-medium">No agents configured yet</p>
              <p className="max-w-md text-xs text-muted-foreground">
                Create a machine and agent in Clients or run the Setup Wizard to
                generate client configuration snippets.
              </p>
            </CardContent>
          </Card>
        )}

      {effectiveAgentId && <SnippetViewer agentId={effectiveAgentId} />}

      {/* Placed after SnippetViewer so the Copy button & code remain above the fold at 390px */}
      <Card className="border-primary/25 bg-accent/25">
        <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-card text-primary">
              <Bot className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-0.5">
              <h2 className="text-sm font-semibold text-foreground">
                AI agent setup
              </h2>
              <p className="text-xs text-muted-foreground">
                Hand a deterministic prompt to your coding agent to run{" "}
                <code className="font-mono">mcp-for-mcp onboard</code> across
                every detected CLI without manually editing config files.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {effectiveAgent && (
              <AgentPromptButton
                label="Connect this agent with AI"
                variant="default"
                modalTitle={`Connect ${effectiveAgent.display_name} with AI`}
                modalDescription="Generate a prompt to provision/verify access and connect this specific agent."
                buildPrompt={({ gatewayUrl, adminPat }) =>
                  buildClientConnectPrompt({
                    gatewayUrl,
                    adminPat,
                    machine: {
                      id: effectiveAgent.machine_id,
                      slug: effectiveAgent.machine_slug,
                      display_name: effectiveAgent.machine_display_name,
                    },
                    agent: {
                      id: effectiveAgent.id,
                      slug: effectiveAgent.slug,
                      display_name: effectiveAgent.display_name,
                      client_type: effectiveAgent.client_type,
                      discovery_mode: effectiveAgent.discovery_mode,
                    },
                  })
                }
              />
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
