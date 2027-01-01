import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  Laptop,
  Radio,
  RotateCw,
  Server,
} from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import {
  buildClientConnectPrompt,
  mapClientTypeToOnboardClientId,
} from "@/lib/agentPrompts";
import { formatDurationMs } from "@/lib/format";
import { copyToClipboard } from "@/lib/clipboard";
import { validateBaseUrlInput } from "@/lib/gatewayUrl";
import { sseStore, type ClientConnectedEvent } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox, Input, Label, Select } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { pushToast } from "@/components/ui/toast";
import {
  slugify,
  type AgentDTO,
  type AgentSnippetsResponseDTO,
  type ClientType,
  type DiscoveryMode,
  type MachineDTO,
  type MachineListResponse,
  type ServerTestResponseDTO,
  type SettingsResponseDTO,
  type ToolCatalogListResponse,
  type UpstreamServerDTO,
} from "../types";

export interface Step3DraftSnapshot {
  machineSlug: string;
  agentSlug: string;
  clientType: ClientType;
  selectedServerIds: string[];
  hasCreatedIdentity: boolean;
  oneTimeToken: string;
}

interface Step3ClientPulseProps {
  servers: UpstreamServerDTO[];
  settings?: SettingsResponseDTO | null;
  onDraftChange?: (draft: Step3DraftSnapshot) => void;
  onBack: () => void;
  onFinish: () => Promise<void>;
  finishing: boolean;
}

const CUSTOM_GATEWAY_URL_VALUE = "__custom__";

const CLIENT_TYPE_OPTIONS: Array<{ value: ClientType; label: string }> = [
  { value: "claude_desktop", label: "Claude Desktop" },
  { value: "cursor", label: "Cursor" },
  { value: "claude_code", label: "Claude Code" },
  { value: "vscode", label: "VS Code" },
  { value: "codex", label: "Codex" },
  { value: "opencode", label: "OpenCode" },
  { value: "windsurf", label: "Windsurf" },
  { value: "custom", label: "Custom client" },
];

function matchSnippetIndexForClient(
  snippets: AgentSnippetsResponseDTO["snippets"],
  clientType: ClientType
): number {
  if (!snippets.length) return 0;
  const normalizedTarget = clientType.toLowerCase().replace(/_/g, "-");
  const idx = snippets.findIndex((snip) => {
    const idNorm = snip.id.toLowerCase().replace(/_/g, "-");
    const titleNorm = snip.title.toLowerCase().replace(/[\s_]+/g, "-");
    return (
      idNorm === normalizedTarget ||
      idNorm.includes(normalizedTarget) ||
      titleNorm.includes(normalizedTarget)
    );
  });
  return idx >= 0 ? idx : 0;
}

export function Step3ClientPulse({
  servers,
  settings,
  onDraftChange,
  onBack,
  onFinish,
  finishing,
}: Step3ClientPulseProps) {
  const [existingMachines, setExistingMachines] = useState<MachineDTO[]>([]);
  const [machineMode, setMachineMode] = useState<"new" | "existing">("new");
  const [selectedExistingMachineId, setSelectedExistingMachineId] = useState("");

  const [machineName, setMachineName] = useState("My Workstation");
  const [machineSlug, setMachineSlug] = useState("my-workstation");
  const [machineSlugTouched, setMachineSlugTouched] = useState(false);
  const [allowedCidrs, setAllowedCidrs] = useState("");

  const [agentName, setAgentName] = useState("Claude Desktop");
  const [agentSlug, setAgentSlug] = useState("claude-desktop");
  const [agentSlugTouched, setAgentSlugTouched] = useState(false);
  const [clientType, setClientType] = useState<ClientType>("claude_desktop");
  const [discoveryMode, setDiscoveryMode] = useState<DiscoveryMode>("direct");

  const [selectedServerIds, setSelectedServerIds] = useState<
    Record<string, boolean>
  >(() => {
    const init: Record<string, boolean> = {};
    for (const s of servers) init[s.id] = true;
    return init;
  });

  useEffect(() => {
    setSelectedServerIds((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const s of servers) {
        if (!(s.id in next)) {
          next[s.id] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [servers]);

  const [toolCountsByServer, setToolCountsByServer] = useState<
    Record<string, number>
  >({});
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; detail: string }>
  >({});
  const [testingServerId, setTestingServerId] = useState<string | null>(null);

  const [createdMachine, setCreatedMachine] = useState<MachineDTO | null>(null);
  const [createdAgent, setCreatedAgent] = useState<AgentDTO | null>(null);
  const [rulesApplied, setRulesApplied] = useState(false);
  const [usedExistingMachine, setUsedExistingMachine] = useState(false);
  const [snippetsRes, setSnippetsRes] =
    useState<AgentSnippetsResponseDTO | null>(null);
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string>("");
  const [customUrlMode, setCustomUrlMode] = useState(false);
  const [customBaseUrlInput, setCustomBaseUrlInput] = useState("");
  const [customBaseUrlError, setCustomBaseUrlError] = useState<string | null>(
    null
  );
  const [appliedCustomBaseUrl, setAppliedCustomBaseUrl] = useState<
    string | null
  >(null);
  const [routeStyle, setRouteStyle] = useState<"unified" | "explicit">(
    "unified"
  );
  const [activeSnippetIdx, setActiveSnippetIdx] = useState(0);
  // In-memory only: never persisted to storage or sent to /snippets.
  const [oneTimeToken, setOneTimeToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [issuingToken, setIssuingToken] = useState(false);

  const [creating, setCreating] = useState(false);
  const [savingRules, setSavingRules] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [connectedEvent, setConnectedEvent] =
    useState<ClientConnectedEvent | null>(null);
  const createdAgentIdRef = useRef<string | null>(null);

  useEffect(() => {
    createdAgentIdRef.current = createdAgent?.id ?? null;
  }, [createdAgent?.id]);

  // Load existing machines so re-running the wizard can reuse one cleanly.
  useEffect(() => {
    let active = true;
    api
      .get<MachineListResponse>("/api/v1/machines")
      .then((res) => {
        if (!active) return;
        const items = res.items ?? [];
        setExistingMachines(items);
        if (items.length > 0 && !selectedExistingMachineId) {
          setSelectedExistingMachineId(items[0].id);
        }
      })
      .catch(() => {
        // Non-fatal: wizard still works in create-new mode
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let active = true;
    api
      .get<ToolCatalogListResponse>("/api/v1/tools", {
        query: { limit: 500, offset: 0 },
      })
      .then((res) => {
        if (!active) return;
        const counts: Record<string, number> = {};
        for (const item of res.items ?? []) {
          counts[item.server_id] = (counts[item.server_id] ?? 0) + 1;
        }
        setToolCountsByServer(counts);
      })
      .catch(() => {
        // Non-fatal: tool counts fall back to 0
      });
    return () => {
      active = false;
    };
  }, [servers]);

  // Filter SSE client.connected strictly to the agent created in this step.
  useEffect(() => {
    const connState = sseStore.getConnectionState();
    const shouldOpen = connState === "idle" || connState === "closed";
    if (shouldOpen) {
      sseStore.connect({ topics: ["client.connected"] });
    }
    const openedHere =
      shouldOpen &&
      sseStore.getConnectionState() !== "idle" &&
      sseStore.getConnectionState() !== "closed";
    const unsub = sseStore.subscribe("client.connected", (payload) => {
      const targetId = createdAgentIdRef.current;
      if (!targetId || payload.agent_id !== targetId) return;
      setConnectedEvent(payload);
    });
    return () => {
      unsub();
      if (openedHere) {
        sseStore.disconnect();
      }
    };
  }, []);

  const checkedServerIds = useMemo(
    () => servers.filter((s) => selectedServerIds[s.id]).map((s) => s.id),
    [servers, selectedServerIds]
  );

  const checkedServers = useMemo(
    () =>
      servers
        .filter((s) => selectedServerIds[s.id])
        .map((s) => ({
          id: s.id,
          slug: s.slug,
          display_name: s.display_name,
        })),
    [servers, selectedServerIds]
  );

  const effectiveMachine = useMemo(() => {
    if (createdMachine) return createdMachine;
    if (machineMode === "existing" && selectedExistingMachineId) {
      return (
        existingMachines.find((m) => m.id === selectedExistingMachineId) ?? null
      );
    }
    return null;
  }, [
    createdMachine,
    machineMode,
    selectedExistingMachineId,
    existingMachines,
  ]);

  useEffect(() => {
    onDraftChange?.({
      machineSlug:
        effectiveMachine?.slug ?? (slugify(machineSlug || machineName) || ""),
      agentSlug:
        createdAgent?.slug ?? (slugify(agentSlug || agentName) || ""),
      clientType: createdAgent?.client_type ?? clientType,
      selectedServerIds: checkedServerIds,
      hasCreatedIdentity: Boolean(createdMachine && createdAgent),
      oneTimeToken,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    effectiveMachine?.slug,
    machineSlug,
    machineName,
    createdAgent?.slug,
    createdAgent?.client_type,
    agentSlug,
    agentName,
    clientType,
    checkedServerIds,
    createdMachine,
    oneTimeToken,
  ]);

  // Scoped per-server PUT so unrelated servers on an existing machine are never wiped.
  const applyScopedServerRule = async (
    machineId: string,
    agentId: string,
    serverId: string,
    allowed: boolean
  ) => {
    const rules = allowed
      ? [
          {
            capability_type: "*" as const,
            effect: "allow" as const,
            server_id: serverId,
            target_pattern: "*",
          },
        ]
      : [];
    await api.put(`/api/v1/rules/machine/${machineId}`, {
      server_id: serverId,
      rules,
    });
    await api.put(`/api/v1/rules/agent/${agentId}`, {
      server_id: serverId,
      rules,
    });
  };

  const applyServerPermissions = async (
    machineId: string,
    agentId: string,
    serverIds: string[],
    isExistingMachine: boolean
  ) => {
    if (isExistingMachine) {
      for (const srvId of serverIds) {
        await applyScopedServerRule(machineId, agentId, srvId, true);
      }
      return;
    }
    const rules = serverIds.map((server_id) => ({
      capability_type: "*" as const,
      effect: "allow" as const,
      server_id,
      target_pattern: "*",
    }));
    await api.put(`/api/v1/rules/machine/${machineId}`, { rules });
    await api.put(`/api/v1/rules/agent/${agentId}`, { rules });
  };

  const handleToggleServer = async (serverId: string, checked: boolean) => {
    const nextMap = { ...selectedServerIds, [serverId]: checked };
    setSelectedServerIds(nextMap);

    if (createdMachine && createdAgent) {
      setSavingRules(true);
      try {
        if (usedExistingMachine) {
          await applyScopedServerRule(
            createdMachine.id,
            createdAgent.id,
            serverId,
            checked
          );
        } else {
          const nextIds = servers.filter((s) => nextMap[s.id]).map((s) => s.id);
          await applyServerPermissions(
            createdMachine.id,
            createdAgent.id,
            nextIds,
            false
          );
        }
        pushToast("Updated server permissions");
      } catch (err) {
        const msg =
          err instanceof ApiClientError
            ? err.message
            : "Failed to update permissions.";
        pushToast(msg, "destructive");
      } finally {
        setSavingRules(false);
      }
    }
  };

  const handleTestServer = async (serverId: string) => {
    setTestingServerId(serverId);
    try {
      const res = await api.post<ServerTestResponseDTO>("/api/v1/servers/test", {
        server_id: serverId,
        timeout_s: 20,
        try_upgrade_streamable_http: false,
      });
      const count = res.discovered?.tools?.length ?? 0;
      setTestResults((prev) => ({
        ...prev,
        [serverId]: {
          ok: res.ok,
          detail: res.ok
            ? `Passed (${count} tools, ${formatDurationMs(res.total_duration_ms)})`
            : "Test failed",
        },
      }));
      if (res.ok && typeof count === "number") {
        setToolCountsByServer((prev) => ({ ...prev, [serverId]: count }));
      }
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.message : "Server test failed.";
      setTestResults((prev) => ({
        ...prev,
        [serverId]: { ok: false, detail: msg },
      }));
      pushToast(msg, "destructive");
    } finally {
      setTestingServerId(null);
    }
  };

  const fetchSnippets = async (
    agent: AgentDTO,
    baseUrl?: string,
    style: "unified" | "explicit" = routeStyle
  ) => {
    const query: Record<string, string> = { route_style: style };
    if (baseUrl) query.base_url = baseUrl;
    const snippets = await api.get<AgentSnippetsResponseDTO>(
      `/api/v1/agents/${agent.id}/snippets`,
      baseUrl || style !== "unified" ? { query } : undefined
    );
    setSnippetsRes(snippets);
    setActiveSnippetIdx(
      matchSnippetIndexForClient(snippets.snippets ?? [], agent.client_type)
    );
    if (!baseUrl && snippets.base_url) {
      setSelectedBaseUrl(snippets.base_url);
    }
  };

  const parsedDraftCidrs = useMemo(
    () =>
      allowedCidrs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    [allowedCidrs]
  );

  const finalizeAgentSetup = async (
    machine: MachineDTO,
    agent: AgentDTO,
    isExistingMachine: boolean,
    skipRules: boolean
  ) => {
    if (!skipRules && checkedServerIds.length > 0) {
      try {
        await applyServerPermissions(
          machine.id,
          agent.id,
          checkedServerIds,
          isExistingMachine
        );
        setRulesApplied(true);
      } catch (err) {
        const detail =
          err instanceof ApiClientError
            ? err.message
            : "Failed to save permissions.";
        const msg = `Agent created, but saving permissions failed: ${detail}`;
        setErrorMsg(msg);
        pushToast(msg, "destructive");
        return;
      }
    } else if (!skipRules) {
      setRulesApplied(true);
    }

    try {
      await fetchSnippets(agent);
      pushToast(`Created ${machine.display_name} / ${agent.display_name}`);
    } catch (err) {
      const detail =
        err instanceof ApiClientError
          ? err.message
          : "Failed to load client snippet.";
      const msg = `Agent created, but loading snippets failed: ${detail}`;
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    }
  };

  const handleRetrySetup = async () => {
    if (!createdMachine || !createdAgent) return;
    setErrorMsg(null);
    setCreating(true);
    try {
      await finalizeAgentSetup(
        createdMachine,
        createdAgent,
        usedExistingMachine,
        rulesApplied
      );
    } finally {
      setCreating(false);
    }
  };

  const handleCreateClient = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const aSlug = slugify(agentSlug || agentName);
    if (!agentName.trim() || !aSlug) {
      setErrorMsg("Agent name and slug are required.");
      return;
    }

    let reusing = false;
    let machineToUse: MachineDTO | null = createdMachine;

    if (!machineToUse) {
      if (machineMode === "existing" && selectedExistingMachineId) {
        machineToUse =
          existingMachines.find((m) => m.id === selectedExistingMachineId) ??
          null;
        reusing = Boolean(machineToUse);
      } else {
        const mSlug = slugify(machineSlug || machineName);
        if (!machineName.trim() || !mSlug) {
          setErrorMsg("Machine name and slug are required.");
          return;
        }
      }
    }

    setCreating(true);
    try {
      const machine =
        machineToUse ??
        (await api.post<MachineDTO>("/api/v1/machines", {
          display_name: machineName.trim(),
          slug: slugify(machineSlug || machineName),
          allowed_cidrs: parsedDraftCidrs.length > 0 ? parsedDraftCidrs : null,
          enabled: true,
        }));
      setCreatedMachine(machine);
      const effectiveReusing = reusing || usedExistingMachine;
      setUsedExistingMachine(effectiveReusing);

      const agent =
        createdAgent ??
        (await api.post<AgentDTO>(`/api/v1/machines/${machine.id}/agents`, {
          display_name: agentName.trim(),
          slug: aSlug,
          client_type: clientType,
          discovery_mode: discoveryMode,
          enabled: true,
          pinned_tools: [],
        }));
      setCreatedAgent(agent);

      await finalizeAgentSetup(machine, agent, effectiveReusing, false);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to create machine or agent.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setCreating(false);
    }
  };

  const handleIssueToken = async () => {
    if (!createdAgent) return;
    setErrorMsg(null);
    setIssuingToken(true);
    try {
      const issued = await api.post<{ token: string }>(
        `/api/v1/agents/${createdAgent.id}/tokens`,
        { label: "setup-wizard" }
      );
      setOneTimeToken(issued.token);
      pushToast("One-time token issued and filled in-memory");
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to issue client token.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setIssuingToken(false);
    }
  };

  const activeSnippet = snippetsRes?.snippets?.[activeSnippetIdx] ?? null;
  const renderedSnippetContent = useMemo(() => {
    if (!activeSnippet) return "";
    const placeholder = snippetsRes?.token_placeholder || "<YOUR_MFM_TOKEN>";
    const trimmed = oneTimeToken.trim();
    if (!trimmed) return activeSnippet.content;
    return activeSnippet.content.split(placeholder).join(trimmed);
  }, [activeSnippet, snippetsRes?.token_placeholder, oneTimeToken]);

  const isConnected = Boolean(connectedEvent || createdAgent?.last_seen_at);
  const restartRequired = Boolean(settings?.network_info?.restart_required);
  const handleApplyCustomUrl = async () => {
    if (!createdAgent) return;
    const result = validateBaseUrlInput(customBaseUrlInput);
    if (!result.ok) {
      setCustomBaseUrlError(result.error);
      return;
    }
    setCustomBaseUrlError(null);
    setCustomBaseUrlInput(result.url);
    try {
      await fetchSnippets(createdAgent, result.url, routeStyle);
      setAppliedCustomBaseUrl(result.url);
      setSelectedBaseUrl(result.url);
      pushToast(`Gateway URL updated to ${result.url}`);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to load snippets for custom gateway URL.";
      setCustomBaseUrlError(msg);
      pushToast(msg, "destructive");
    }
  };

  const candidateUrls = useMemo(
    () =>
      snippetsRes?.candidate_base_urls ??
      settings?.network_info?.candidate_urls ??
      [],
    [snippetsRes?.candidate_base_urls, settings?.network_info?.candidate_urls]
  );

  const promptCandidateUrls = useMemo(() => {
    const customUrl = appliedCustomBaseUrl?.trim();
    if (!customUrl) return candidateUrls;
    if (candidateUrls.some((c) => c.url === customUrl)) return candidateUrls;
    return [
      ...candidateUrls,
      { label: "Custom", url: customUrl, kind: "custom" },
    ];
  }, [candidateUrls, appliedCustomBaseUrl]);

  const activeSelectValue =
    customUrlMode ||
    candidateUrls.length === 0 ||
    (selectedBaseUrl !== "" &&
      !candidateUrls.some((c) => c.url === selectedBaseUrl))
      ? CUSTOM_GATEWAY_URL_VALUE
      : selectedBaseUrl ||
        (snippetsRes?.base_url &&
        candidateUrls.some((c) => c.url === snippetsRes.base_url)
          ? snippetsRes.base_url
          : candidateUrls[0]?.url ?? CUSTOM_GATEWAY_URL_VALUE);

  const showCustomUrlInput =
    customUrlMode ||
    candidateUrls.length === 0 ||
    activeSelectValue === CUSTOM_GATEWAY_URL_VALUE;

  const mappedClientId = mapClientTypeToOnboardClientId(
    createdAgent?.client_type ?? clientType
  );

  return (
    <Card>
      <CardHeader className="border-b border-border/60">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>Step 3: First machine, agent, and connection</CardTitle>
            <CardDescription className="mt-1">
              Create your first machine and agent, allow servers, copy the config, and check that it connects.
            </CardDescription>
          </div>
          <div
            data-testid="connection-pulse"
            className={cn(
              "inline-flex items-center gap-2 text-xs font-medium",
              isConnected ? "text-status-healthy" : "text-status-degraded"
            )}
          >
            {isConnected ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>Connected ✓</span>
              </>
            ) : (
              <>
                <span className="relative flex h-2.5 w-2.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-degraded opacity-75" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-status-degraded" />
                </span>
                <span>Waiting to connect…</span>
              </>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6 pt-5">
        {restartRequired && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3.5 py-2.5 text-xs text-foreground"
          >
            <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-degraded" />
            <span>
              <strong>Gateway restart required:</strong> snippets targeting your
              new LAN address/port won&apos;t respond until you run{" "}
              <code className="font-mono">
                mcp-for-mcp setup --refresh-service
              </code>{" "}
              or restart <code className="font-mono">mcp-for-mcp serve</code>.
            </span>
          </div>
        )}

        <form onSubmit={handleCreateClient} className="space-y-5">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <Laptop className="h-4 w-4 text-primary" />
                  Machine
                </div>
                {!createdMachine && existingMachines.length > 0 && (
                  <SegmentedControl
                    label="Machine selection mode"
                    value={machineMode}
                    onValueChange={setMachineMode}
                    options={[
                      { value: "new", label: "Create new" },
                      { value: "existing", label: "Use existing" },
                    ]}
                  />
                )}
              </div>

              {!createdMachine &&
              machineMode === "existing" &&
              existingMachines.length > 0 ? (
                <div className="space-y-1.5">
                  <Label htmlFor="existing-machine-select">
                    Existing machine
                  </Label>
                  <Select
                    id="existing-machine-select"
                    value={selectedExistingMachineId}
                    onChange={(e) =>
                      setSelectedExistingMachineId(e.target.value)
                    }
                  >
                    {existingMachines.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.display_name} ({m.slug})
                      </option>
                    ))}
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    Adding an agent here keeps existing permissions on unrelated
                    servers untouched.
                  </p>
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="machine-display-name">Machine name</Label>
                    <Input
                      id="machine-display-name"
                      value={machineName}
                      disabled={Boolean(createdMachine)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setMachineName(val);
                        if (!machineSlugTouched) setMachineSlug(slugify(val));
                      }}
                      placeholder="My Workstation"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="machine-slug">Machine slug</Label>
                    <Input
                      id="machine-slug"
                      mono
                      maxLength={32}
                      value={machineSlug}
                      disabled={Boolean(createdMachine)}
                      onChange={(e) => {
                        setMachineSlugTouched(true);
                        setMachineSlug(e.target.value);
                      }}
                      placeholder="my-workstation"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="machine-cidrs">
                      Allowed IP addresses (optional, comma-separated)
                    </Label>
                    <Input
                      id="machine-cidrs"
                      mono
                      value={allowedCidrs}
                      disabled={Boolean(createdMachine)}
                      onChange={(e) => setAllowedCidrs(e.target.value)}
                      placeholder="192.168.1.0/24"
                    />
                  </div>
                </>
              )}
            </div>

            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Radio className="h-4 w-4 text-primary" />
                First agent
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="agent-display-name">Agent name</Label>
                  <Input
                    id="agent-display-name"
                    value={agentName}
                    disabled={Boolean(createdAgent)}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAgentName(val);
                      if (!agentSlugTouched) setAgentSlug(slugify(val));
                    }}
                    placeholder="Claude Desktop"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="agent-slug">Agent slug</Label>
                  <Input
                    id="agent-slug"
                    mono
                    maxLength={32}
                    value={agentSlug}
                    disabled={Boolean(createdAgent)}
                    onChange={(e) => {
                      setAgentSlugTouched(true);
                      setAgentSlug(e.target.value);
                    }}
                    placeholder="claude-desktop"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="agent-client-type">Client type</Label>
                <Select
                  id="agent-client-type"
                  value={clientType}
                  disabled={Boolean(createdAgent)}
                  onChange={(e) => setClientType(e.target.value as ClientType)}
                >
                  {CLIENT_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium leading-none text-foreground">
                  Discovery mode
                </span>
                <SegmentedControl
                  label="Discovery mode"
                  value={discoveryMode}
                  disabled={Boolean(createdAgent)}
                  onValueChange={setDiscoveryMode}
                  options={[
                    { value: "direct", label: "All tools up front" },
                    { value: "lazy_bm25", label: "Search on demand" },
                  ]}
                />
                <p className="text-xs text-muted-foreground">
                  {discoveryMode === "direct"
                    ? "All allowed tools are sent to the model up front."
                    : "Search on demand sends fewer tool descriptions to the model."}
                </p>
              </div>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Allowed servers
                </h3>
                <p className="text-xs text-muted-foreground">
                  Blocked unless you allow it.
                </p>
              </div>
              {savingRules && (
                <span className="text-xs text-muted-foreground">
                  Saving rules…
                </span>
              )}
            </div>

            {servers.length === 0 ? (
              <div className="rounded-md border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                No servers set up yet. You can add servers later on the{" "}
                <Link to="/servers" className="underline">
                  Servers
                </Link>{" "}
                page.
              </div>
            ) : (
              <div className="space-y-2">
                {servers.map((srv) => {
                  const toolCount = toolCountsByServer[srv.id] ?? 0;
                  const testRes = testResults[srv.id];
                  return (
                    <div
                      key={srv.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-card px-3.5 py-2.5"
                    >
                      <Label className="flex cursor-pointer items-center gap-3">
                        <Checkbox
                          checked={Boolean(selectedServerIds[srv.id])}
                          onChange={(e) =>
                            handleToggleServer(srv.id, e.target.checked)
                          }
                        />
                        <Server className="h-4 w-4 text-muted-foreground" />
                        <span className="font-medium">{srv.display_name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {srv.slug}
                        </span>
                        <Badge
                          variant="outline"
                          className="text-xs tabular-nums"
                        >
                          {toolCount} {toolCount === 1 ? "tool" : "tools"}
                        </Badge>
                      </Label>

                      <div className="flex items-center gap-2">
                        {testRes && (
                          <Badge variant={testRes.ok ? "healthy" : "failed"}>
                            {testRes.detail}
                          </Badge>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={testingServerId === srv.id}
                          onClick={() => handleTestServer(srv.id)}
                        >
                          <FlaskConical className="h-3.5 w-3.5" />
                          {testingServerId === srv.id ? "Testing…" : "Test"}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {!createdAgent ? (
            <div className="flex justify-end">
              <Button type="submit" disabled={creating}>
                {creating
                  ? "Creating machine and agent…"
                  : "Create machine, agent, and snippet"}
              </Button>
            </div>
          ) : !snippetsRes ? (
            <div className="flex justify-end">
              <Button
                type="button"
                disabled={creating}
                onClick={() => void handleRetrySetup()}
              >
                {creating ? "Retrying…" : "Retry permissions & snippet"}
              </Button>
            </div>
          ) : null}
        </form>

        {errorMsg && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-status-failed"
          >
            {errorMsg}
          </div>
        )}

        {snippetsRes && (
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold">Client config snippet</h3>
                <p className="text-xs text-muted-foreground">
                  {oneTimeToken.trim() ? (
                    <>
                      Your one-time token is substituted{" "}
                      <strong className="text-foreground">in memory only</strong>{" "}
                      (never persisted or sent to <code>/snippets</code>).
                    </>
                  ) : (
                    <>
                      Uses placeholder token{" "}
                      <code className="font-mono text-foreground">
                        {snippetsRes.token_placeholder}
                      </code>
                      . Issue a one-time token here or on the{" "}
                      <Link
                        to="/snippets"
                        className="inline-flex items-center gap-1 font-medium text-primary underline"
                      >
                        Snippets screen
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                      .
                    </>
                  )}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {createdAgent && (
                  <AgentPromptButton
                    label="Copy prompt for AI"
                    modalTitle={`Connect ${createdAgent.display_name} with AI`}
                    modalDescription="Minimal prompt seeded with this machine, agent, selected servers, and optional in-memory token. Your AI agent confirms before editing configs."
                    candidateGatewayUrls={promptCandidateUrls}
                    showClientTokenField
                    initialClientToken={oneTimeToken}
                    defaultGatewayUrl={
                      selectedBaseUrl || snippetsRes.base_url
                    }
                    buildPrompt={({
                      gatewayUrl,
                      adminPat,
                      clientToken,
                      shell,
                    }) =>
                      buildClientConnectPrompt({
                        gatewayUrl,
                        adminPat,
                        clientToken,
                        shell,
                        alreadyProvisioned: true,
                        selectedServers: checkedServers,
                        allowedCidrs:
                          createdMachine?.allowed_cidrs ??
                          (parsedDraftCidrs.length > 0
                            ? parsedDraftCidrs
                            : null),
                        clientIds: mappedClientId ? [mappedClientId] : undefined,
                        machine: createdMachine
                          ? {
                              id: createdMachine.id,
                              slug: createdMachine.slug,
                              display_name: createdMachine.display_name,
                            }
                          : null,
                        agent: {
                          id: createdAgent.id,
                          slug: createdAgent.slug,
                          display_name: createdAgent.display_name,
                          client_type: createdAgent.client_type,
                          discovery_mode: createdAgent.discovery_mode,
                        },
                      })
                    }
                  />
                )}
                {createdAgent && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={issuingToken}
                    onClick={() => void handleIssueToken()}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    {issuingToken
                      ? "Issuing…"
                      : oneTimeToken
                        ? "Issue another token"
                        : "Issue one-time token"}
                  </Button>
                )}
                {activeSnippet && (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    onClick={() =>
                      copyToClipboard(renderedSnippetContent, {
                        label: activeSnippet.title,
                      })
                    }
                  >
                    <Copy className="h-3.5 w-3.5" />
                    Copy config for {activeSnippet.title}
                  </Button>
                )}
              </div>
            </div>

            {createdAgent && (
              <div className="space-y-2.5 border-t border-border/60 pt-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <Label htmlFor="step3-base-url" className="shrink-0">
                      Gateway URL
                    </Label>
                    <Select
                      id="step3-base-url"
                      controlSize="sm"
                      value={activeSelectValue}
                      onChange={(e) => {
                        const nextUrl = e.target.value;
                        if (nextUrl === CUSTOM_GATEWAY_URL_VALUE) {
                          setCustomUrlMode(true);
                          setCustomBaseUrlInput(
                            (prev) =>
                              prev || selectedBaseUrl || snippetsRes.base_url
                          );
                          setCustomBaseUrlError(null);
                          return;
                        }
                        setCustomUrlMode(false);
                        setCustomBaseUrlError(null);
                        setAppliedCustomBaseUrl(null);
                        setSelectedBaseUrl(nextUrl);
                        void fetchSnippets(createdAgent, nextUrl, routeStyle);
                      }}
                    >
                      {candidateUrls.map((c) => (
                        <option key={c.url} value={c.url}>
                          {c.label}: {c.url}
                        </option>
                      ))}
                      <option value={CUSTOM_GATEWAY_URL_VALUE}>
                        Custom URL…
                      </option>
                    </Select>
                  </div>
                  <SegmentedControl
                    label="Snippet route style"
                    value={routeStyle}
                    onValueChange={(nextStyle) => {
                      setRouteStyle(nextStyle);
                      void fetchSnippets(
                        createdAgent,
                        selectedBaseUrl || snippetsRes.base_url,
                        nextStyle
                      );
                    }}
                    options={[
                      { value: "unified", label: "Unified (/mcp)" },
                      { value: "explicit", label: "Explicit (/p/m/a/mcp)" },
                    ]}
                  />
                </div>
                {showCustomUrlInput && (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id="step3-custom-base-url"
                        type="url"
                        aria-label="Custom gateway URL"
                        controlSize="sm"
                        mono
                        value={customBaseUrlInput}
                        onChange={(e) => {
                          setCustomBaseUrlInput(e.target.value);
                          if (customBaseUrlError) setCustomBaseUrlError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleApplyCustomUrl();
                          }
                        }}
                        placeholder="https://my-host.ts.net"
                        aria-invalid={customBaseUrlError ? true : undefined}
                        className="min-w-[220px] flex-1"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void handleApplyCustomUrl()}
                      >
                        Apply URL
                      </Button>
                    </div>
                    {customBaseUrlError && (
                      <p role="alert" className="text-xs text-status-failed">
                        {customBaseUrlError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {createdAgent && (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type={showToken ? "text" : "password"}
                  aria-label="In-memory client token"
                  value={oneTimeToken}
                  onChange={(e) => setOneTimeToken(e.target.value)}
                  placeholder="Optional: paste or issue token (memory only)"
                  autoComplete="off"
                  spellCheck={false}
                  controlSize="sm"
                  mono
                  className="min-w-[200px] flex-1"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={showToken ? "Hide token" : "Show token"}
                  onClick={() => setShowToken((v) => !v)}
                >
                  {showToken ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </Button>
                {oneTimeToken && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setOneTimeToken("")}
                  >
                    Clear
                  </Button>
                )}
              </div>
            )}

            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <strong className="text-foreground">Merge carefully:</strong> paste
              this entry into your existing config (inside{" "}
              <code className="font-mono text-foreground">mcpServers</code>,{" "}
              <code className="font-mono text-foreground">servers</code>,{" "}
              <code className="font-mono text-foreground">context_servers</code>, or{" "}
              <code className="font-mono text-foreground">[mcp_servers.*]</code>
              ); don&apos;t overwrite other entries.
            </div>

            {snippetsRes.snippets.length > 1 && (
              <div className="flex flex-wrap gap-1.5">
                {snippetsRes.snippets.map((snip, idx) => (
                  <Button
                    key={snip.id}
                    type="button"
                    size="sm"
                    variant={idx === activeSnippetIdx ? "default" : "outline"}
                    onClick={() => setActiveSnippetIdx(idx)}
                  >
                    {snip.title}
                  </Button>
                ))}
              </div>
            )}

            {activeSnippet && (
              <div className="space-y-1.5">
                <div className="font-mono text-xs text-muted-foreground">
                  {activeSnippet.file_path_hint}
                </div>
                <pre className="overflow-x-auto rounded-md border border-border bg-card p-3 font-mono text-xs leading-relaxed">
                  <code>{renderedSnippetContent}</code>
                </pre>
              </div>
            )}
          </div>
        )}

        {connectedEvent && (
          <div className="rounded-md border border-status-healthy/30 bg-status-healthy/10 px-4 py-3 text-xs text-status-healthy">
            Live client connected:{" "}
            <span className="font-semibold">{connectedEvent.client_name}</span>{" "}
            <span className="font-mono">({connectedEvent.client_version})</span> via{" "}
            <span className="font-mono">{connectedEvent.transport}</span> from{" "}
            <span className="font-mono">{connectedEvent.client_ip}</span>.
          </div>
        )}

        <div className="flex items-center justify-between border-t border-border/60 pt-4">
          <Button type="button" variant="outline" onClick={onBack}>
            Back
          </Button>
          <Button type="button" onClick={onFinish} disabled={finishing}>
            {finishing ? "Finishing…" : "Finish setup"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
