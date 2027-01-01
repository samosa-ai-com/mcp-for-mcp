import { useCallback, useMemo, useState } from "react";
import { useInRouterContext, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, FileCode2, Laptop, RefreshCw } from "lucide-react";
import { api, ApiClientError, type ApiSchemas } from "@/lib/api";
import {
  buildBootstrapPrompt,
  buildClientConnectPrompt,
} from "@/lib/agentPrompts";
import { CLIENT_TYPE_LABELS } from "@/features/clients/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label, Select } from "@/components/ui/field";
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

function SnippetsPageWithRouter() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedAgentId = searchParams.get("agent_id");

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("agent_id", agentId);
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  return (
    <SnippetsPageView
      selectedAgentId={selectedAgentId}
      onSelectAgent={handleSelectAgent}
    />
  );
}

function SnippetsPageWithoutRouter() {
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    getInitialAgentIdFromUrl
  );

  return (
    <SnippetsPageView
      selectedAgentId={selectedAgentId}
      onSelectAgent={setSelectedAgentId}
    />
  );
}

export default function SnippetsPage() {
  const inRouter = useInRouterContext();
  return inRouter ? <SnippetsPageWithRouter /> : <SnippetsPageWithoutRouter />;
}

interface SnippetsPageViewProps {
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
}

function SnippetsPageView({
  selectedAgentId,
  onSelectAgent,
}: SnippetsPageViewProps) {

  const agentsQuery = useQuery({
    queryKey: ["agents", "snippets-page"],
    queryFn: () => api.get<AgentListResponse>("/api/v1/agents"),
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<ApiSchemas["SettingsResponseDTO"]>("/api/v1/settings"),
    retry: false,
  });

  const candidateGatewayUrls = useMemo(
    () => settingsQuery.data?.network_info?.candidate_urls ?? [],
    [settingsQuery.data]
  );
  const authRequired = Boolean(
    settingsQuery.data?.network_info?.password_set ||
      settingsQuery.data?.lan_mode_enabled
  );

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
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">
            Connect an app
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Pick your app and paste this into its settings.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AgentPromptButton
            label="Setup prompt"
            variant="outline"
            modalTitle="Set up with your AI agent"
            modalDescription="Minimal prompt for installing or connecting to a gateway. Your AI agent will inspect your setup and ask relevant questions before making changes."
            showBootstrapModes
            candidateGatewayUrls={candidateGatewayUrls}
            authRequired={authRequired}
            initialBootstrapMode="both"
            initialOptions={
              settingsQuery.data
                ? {
                    lanMode: settingsQuery.data.lan_mode_enabled,
                    bindPort: settingsQuery.data.bind_port,
                  }
                : undefined
            }
            buildPrompt={(ctx) =>
              buildBootstrapPrompt({
                gatewayUrl: ctx.gatewayUrl,
                adminPat: ctx.adminPat,
                clientToken: ctx.clientToken,
                mode: ctx.bootstrapMode,
                shell: ctx.shell,
                useSetupCommand: ctx.useSetupCommand,
                installService: ctx.installService,
                importLocalServers: ctx.importLocalServers,
                keepOriginals: ctx.keepOriginals,
                lanMode: ctx.lanMode,
                bindHost: ctx.lanMode
                  ? settingsQuery.data?.bind_host || "0.0.0.0"
                  : "127.0.0.1",
                bindPort: ctx.bindPort,
                clientIds: ctx.clientIds,
                grantAll: ctx.grantAll,
                serverName: ctx.serverName || null,
                machineSlug: ctx.machineSlug || null,
                agentSlug: ctx.agentSlug || null,
                passwordSet: settingsQuery.data?.network_info?.password_set,
                tlsEnabled: settingsQuery.data?.tls_enabled,
                allowedHosts: settingsQuery.data?.allowed_hosts,
                allowedOrigins: settingsQuery.data?.allowed_origins,
                candidateUrls: candidateGatewayUrls.map((c) => c.url),
              })
            }
          />
          {effectiveAgent && (
            <AgentPromptButton
              label="Connect this agent with AI"
              variant="outline"
              modalTitle={`Connect ${effectiveAgent.display_name} with AI`}
              modalDescription="Minimal prompt to connect this already-provisioned agent. Your AI agent will inspect your setup and ask before editing configs."
              candidateGatewayUrls={candidateGatewayUrls}
              showClientTokenField
              authRequired={authRequired}
              buildPrompt={({ gatewayUrl, adminPat, clientToken, shell }) =>
                buildClientConnectPrompt({
                  gatewayUrl,
                  adminPat,
                  clientToken,
                  shell,
                  alreadyProvisioned: true,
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
      </div>

      {settingsQuery.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-degraded/40 bg-status-degraded/10 px-4 py-2.5 text-xs text-foreground"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-status-degraded"
              aria-hidden="true"
            />
            <span>
              Couldn&apos;t load gateway network settings. AI prompts may use
              default URLs and auth assumptions until retried.
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void settingsQuery.refetch()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}

      {agentsQuery.isLoading && (
        <div className="space-y-4" aria-busy="true">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      )}

      {agentsQuery.isError && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div
              role="alert"
              className="flex items-start gap-2.5 text-sm text-status-failed"
            >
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
          </div>
        </div>
      )}

      {!agentsQuery.isLoading &&
        !agentsQuery.isError &&
        agents.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-10 text-center">
            <FileCode2 className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm font-medium">No agents configured yet</p>
            <p className="max-w-md text-xs text-muted-foreground">
              Create a machine and agent in Clients or run the Setup Wizard to
              generate client configuration snippets.
            </p>
          </div>
        )}

      {effectiveAgentId && (
        <Card>
          <div className="space-y-5 p-4 md:p-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
              <Label
                htmlFor="snippets-agent-select"
                className="flex shrink-0 items-center gap-1.5"
              >
                <Laptop className="h-3.5 w-3.5" aria-hidden="true" />
                Agent
              </Label>
              <Select
                id="snippets-agent-select"
                aria-label="Select agent"
                value={effectiveAgentId}
                onChange={(e) => onSelectAgent(e.target.value)}
                className="min-w-0 truncate sm:max-w-md sm:flex-1"
              >
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.machine_display_name} / {agent.display_name} (
                    {CLIENT_TYPE_LABELS[agent.client_type] ?? agent.client_type})
                  </option>
                ))}
              </Select>
            </div>

            <SnippetViewer agentId={effectiveAgentId} />
          </div>
        </Card>
      )}
    </div>
  );
}
