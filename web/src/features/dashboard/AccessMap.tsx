import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router-dom";
import { Laptop } from "lucide-react";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import type { ApiSchemas } from "@/lib/api";
import { cn } from "@/lib/utils";
import { countLabel, formatMetric } from "./format";

type OverviewTopologyDTO = ApiSchemas["OverviewTopologyDTO"];
type OverviewAgentDTO = ApiSchemas["OverviewAgentDTO"];
type OverviewServerDTO = ApiSchemas["OverviewServerDTO"];
type OverviewEdgeDTO = ApiSchemas["OverviewEdgeDTO"];

const EMPTY_MACHINES: NonNullable<OverviewTopologyDTO["machines"]> = [];
const EMPTY_SERVERS: NonNullable<OverviewTopologyDTO["servers"]> = [];
const EMPTY_EDGES: NonNullable<OverviewTopologyDTO["edges"]> = [];

export interface AccessMapProps {
  topology?: OverviewTopologyDTO;
  machinesTotal?: number;
  agentsTotal?: number;
  activeSessions?: number;
}

interface MeasuredEdge {
  edge: OverviewEdgeDTO;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function healthDotClass(state: string, enabled: boolean): string {
  if (!enabled || state === "disabled") return "bg-status-disabled";
  switch (state) {
    case "healthy":
      return "bg-status-healthy";
    case "degraded":
    case "restarting":
      return "bg-status-degraded";
    case "starting":
      return "bg-status-starting";
    case "failed":
      return "bg-status-failed";
    default:
      return "bg-status-unknown";
  }
}

function serverStateLabel(state: string, enabled: boolean): string {
  if (!enabled || state === "disabled") return "Off";
  switch (state) {
    case "healthy":
      return "Healthy";
    case "degraded":
      return "Degraded";
    case "restarting":
      return "Restarting";
    case "starting":
      return "Starting";
    case "failed":
      return "Failed";
    default:
      return "Unknown";
  }
}

function toolCountLabel(count: number | undefined | null): string {
  const formatted = formatMetric(count);
  return `${formatted} ${count === 1 ? "tool" : "tools"}`;
}

function toolRatioLabel(allowed: number, total: number | undefined | null): string {
  return `${formatMetric(allowed)} of ${formatMetric(total)} tools`;
}

export function AccessMap({
  topology,
  machinesTotal,
  agentsTotal,
  activeSessions,
}: AccessMapProps) {
  const machines = topology?.machines ?? EMPTY_MACHINES;
  const servers = topology?.servers ?? EMPTY_SERVERS;
  const edges = useMemo(() => topology?.edges ?? EMPTY_EDGES, [topology?.edges]);

  const [active, setActive] = useState<{
    kind: "agent" | "server";
    id: string;
  } | null>(null);
  const [measuredEdges, setMeasuredEdges] = useState<MeasuredEdge[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const agentRefs = useRef(new Map<string, HTMLElement>());
  const serverRefs = useRef(new Map<string, HTMLElement>());
  const idPrefix = useId();

  const agents = useMemo(
    () => machines.flatMap((machine) => machine.agents ?? []),
    [machines]
  );
  const agentsById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents]
  );
  const serversById = useMemo(
    () => new Map(servers.map((server) => [server.id, server])),
    [servers]
  );

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();

    const next: MeasuredEdge[] = [];
    for (const edge of edges) {
      const agentNode = agentRefs.current.get(edge.agent_id);
      const serverNode = serverRefs.current.get(edge.server_id);
      if (!agentNode || !serverNode) continue;
      const agentRect = agentNode.getBoundingClientRect();
      const serverRect = serverNode.getBoundingClientRect();
      next.push({
        edge,
        x1: agentRect.right - containerRect.left - 2,
        y1: agentRect.top + agentRect.height / 2 - containerRect.top,
        x2: serverRect.left - containerRect.left + 2,
        y2: serverRect.top + serverRect.height / 2 - containerRect.top,
      });
    }

    setMeasuredEdges(next);
  }, [edges]);

  useLayoutEffect(() => {
    measure();
    const container = containerRef.current;
    if (!container) return;

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        measure();
      });
      observer.observe(container);
      for (const node of agentRefs.current.values()) {
        observer.observe(node);
      }
      for (const node of serverRefs.current.values()) {
        observer.observe(node);
      }
      return () => observer.disconnect();
    }

    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure, machines, servers]);

  const activeAgentId = active?.kind === "agent" ? active.id : null;
  const activeServerId = active?.kind === "server" ? active.id : null;

  const activeAgentServerIds = useMemo(() => {
    if (!activeAgentId) return new Set<string>();
    return new Set(
      edges
        .filter((edge) => edge.agent_id === activeAgentId)
        .map((edge) => edge.server_id)
    );
  }, [activeAgentId, edges]);

  const activeServerAgentIds = useMemo(() => {
    if (!activeServerId) return new Set<string>();
    return new Set(
      edges
        .filter((edge) => edge.server_id === activeServerId)
        .map((edge) => edge.agent_id)
    );
  }, [activeServerId, edges]);

  const edgeByAgentServer = useMemo(() => {
    const map = new Map<string, OverviewEdgeDTO>();
    for (const edge of edges) {
      map.set(`${edge.agent_id}:${edge.server_id}`, edge);
    }
    return map;
  }, [edges]);

  const serversByAgent = useMemo(() => {
    const map = new Map<string, OverviewEdgeDTO[]>();
    for (const edge of edges) {
      const list = map.get(edge.agent_id) ?? [];
      list.push(edge);
      map.set(edge.agent_id, list);
    }
    return map;
  }, [edges]);

  const agentsByServer = useMemo(() => {
    const map = new Map<string, OverviewEdgeDTO[]>();
    for (const edge of edges) {
      const list = map.get(edge.server_id) ?? [];
      list.push(edge);
      map.set(edge.server_id, list);
    }
    return map;
  }, [edges]);

  function describeAgent(agent: OverviewAgentDTO): string {
    const links = serversByAgent.get(agent.id) ?? [];
    const described = links
      .map((edge) => {
        const server = serversById.get(edge.server_id);
        if (!server) return null;
        return `${server.display_name} (${toolRatioLabel(
          edge.allowed_tool_count,
          server.tool_count
        )})`;
      })
      .filter(Boolean);
    if (described.length === 0) return "No access to any server.";
    return `Can reach ${described.join(", ")}.`;
  }

  function describeServer(server: OverviewServerDTO): string {
    const links = agentsByServer.get(server.id) ?? [];
    const described = links
      .map((edge) => {
        const agent = agentsById.get(edge.agent_id);
        if (!agent) return null;
        return `${agent.display_name} (${toolRatioLabel(
          edge.allowed_tool_count,
          server.tool_count
        )})`;
      })
      .filter(Boolean);
    const status = `${
      serverStateLabel(server.health_state, server.enabled)
    }.`;
    if (described.length === 0) {
      return `${status} No agent can reach this server.`;
    }
    return `${status} Can be reached by ${described.join(", ")}.`;
  }

  function agentRowState(agentId: string): {
    highlighted: boolean;
    faded: boolean;
  } {
    if (!active) return { highlighted: false, faded: false };
    if (active.kind === "agent") {
      return active.id === agentId
        ? { highlighted: true, faded: false }
        : { highlighted: false, faded: true };
    }
    return activeServerAgentIds.has(agentId)
      ? { highlighted: true, faded: false }
      : { highlighted: false, faded: true };
  }

  function serverRowState(serverId: string): {
    highlighted: boolean;
    faded: boolean;
  } {
    if (!active) return { highlighted: false, faded: false };
    if (active.kind === "server") {
      return active.id === serverId
        ? { highlighted: true, faded: false }
        : { highlighted: false, faded: true };
    }
    return activeAgentServerIds.has(serverId)
      ? { highlighted: true, faded: false }
      : { highlighted: false, faded: true };
  }

  const totalAgents = agents.length;
  const manyItems = totalAgents > 12 || servers.length > 12;

  const footer = `${countLabel(machinesTotal, "machine", "machines")}, ${countLabel(
    agentsTotal,
    "agent",
    "agents"
  )}, ${countLabel(
    activeSessions,
    "open connection to servers",
    "open connections to servers"
  )}`;

  const applyAgentRef = useCallback((id: string, node: HTMLElement | null) => {
    if (node) {
      agentRefs.current.set(id, node);
    } else {
      agentRefs.current.delete(id);
    }
  }, []);

  const applyServerRef = useCallback((id: string, node: HTMLElement | null) => {
    if (node) {
      serverRefs.current.set(id, node);
    } else {
      serverRefs.current.delete(id);
    }
  }, []);

  return (
    <Card className="min-w-0 self-start">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Who can reach what</CardTitle>
          <Link
            to="/clients"
            className="inline-flex min-h-10 items-center rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
          >
            Edit access
          </Link>
        </div>
      </CardHeader>
      <div className="px-5 pb-5">
        {machines.length === 0 && servers.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">
            No machines or servers configured yet.
          </p>
        ) : (
          <>
            <div
              className={cn(
                manyItems && "max-h-[32rem] overflow-y-auto overscroll-contain pr-1"
              )}
            >
              <div
                ref={containerRef}
                className="relative grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-6 sm:gap-x-10"
              >
                <svg
                  aria-hidden="true"
                  data-testid="access-map-lines"
                  className="pointer-events-none absolute inset-0 z-0 h-full w-full overflow-visible"
                >
                  {measuredEdges.map(({ edge, x1, y1, x2, y2 }) => {
                    const isFocused = Boolean(
                      active &&
                        ((active.kind === "agent" &&
                          edge.agent_id === active.id) ||
                          (active.kind === "server" &&
                            edge.server_id === active.id))
                    );
                    const isFaded = Boolean(active && !isFocused);
                    const curve = Math.max(20, Math.abs(x2 - x1) * 0.5);
                    const d = `M ${x1} ${y1} C ${x1 + curve} ${y1}, ${
                      x2 - curve
                    } ${y2}, ${x2} ${y2}`;
                    return (
                      <path
                        key={`${edge.agent_id}-${edge.server_id}`}
                        d={d}
                        fill="none"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                        data-state={
                          isFocused ? "highlighted" : isFaded ? "faded" : "idle"
                        }
                        className={cn(
                          "transition-opacity",
                          isFocused
                            ? "stroke-primary"
                            : isFaded
                              ? "stroke-muted-foreground/50 opacity-25"
                              : "stroke-muted-foreground/50"
                        )}
                      />
                    );
                  })}
                </svg>

                <div className="relative z-10 min-w-0 space-y-3">
                  {machines.length === 0 ? (
                    <p className="px-2 text-xs text-muted-foreground">
                      No machines registered
                    </p>
                  ) : (
                    machines.map((machine) => (
                      <div key={machine.id} className="min-w-0 space-y-0.5">
                        <div className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground">
                          <Laptop
                            className="h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="truncate">{machine.display_name}</span>
                        </div>
                        {(machine.agents ?? []).length === 0 ? (
                          <p className="px-2 py-1 text-xs text-muted-foreground">
                            No agents
                          </p>
                        ) : (
                          (machine.agents ?? []).map((agent) => {
                            const { highlighted, faded } = agentRowState(agent.id);
                            const descriptionId = `${idPrefix}-agent-${agent.id}`;
                            const activeServerEdge = activeServerId
                              ? edgeByAgentServer.get(
                                  `${agent.id}:${activeServerId}`
                                )
                              : undefined;
                            const activeServer = activeServerId
                              ? serversById.get(activeServerId)
                              : undefined;
                            const reachableCount = (
                              serversByAgent.get(agent.id) ?? []
                            ).length;
                            const rightLabel = activeServerEdge
                              ? toolRatioLabel(
                                  activeServerEdge.allowed_tool_count,
                                  activeServer?.tool_count
                                )
                              : reachableCount === 0
                                ? "No access"
                                : `${reachableCount} ${
                                    reachableCount === 1 ? "server" : "servers"
                                  }`;

                            return (
                              <div key={agent.id} className="min-w-0">
                                <Link
                                  to="/clients"
                                  ref={(node) => applyAgentRef(agent.id, node)}
                                  onMouseEnter={() =>
                                    setActive({ kind: "agent", id: agent.id })
                                  }
                                  onMouseLeave={() => setActive(null)}
                                  onFocus={() =>
                                    setActive({ kind: "agent", id: agent.id })
                                  }
                                  onBlur={() => setActive(null)}
                                  aria-describedby={descriptionId}
                                  data-state={
                                    highlighted
                                      ? "highlighted"
                                      : faded
                                        ? "faded"
                                        : "idle"
                                  }
                                  className={cn(
                                    "flex min-h-10 min-w-0 flex-col justify-center rounded-sm px-2 py-1.5 text-sm transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:flex-row sm:items-center sm:justify-between sm:gap-2",
                                    highlighted
                                      ? "bg-accent text-accent-foreground"
                                      : faded
                                        ? "opacity-40"
                                        : "hover:bg-muted"
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    <span className="truncate font-medium">
                                      {agent.display_name}
                                    </span>
                                  </span>
                                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                    {rightLabel}
                                  </span>
                                </Link>
                                <span
                                  id={descriptionId}
                                  className="sr-only"
                                >
                                  {describeAgent(agent)}
                                </span>
                              </div>
                            );
                          })
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div className="relative z-10 min-w-0 space-y-0.5">
                  {servers.length === 0 ? (
                    <p className="px-2 text-xs text-muted-foreground">
                      No servers configured
                    </p>
                  ) : (
                    servers.map((server) => {
                      const { highlighted, faded } = serverRowState(server.id);
                      const descriptionId = `${idPrefix}-server-${server.id}`;
                      const activeAgentEdge = activeAgentId
                        ? edgeByAgentServer.get(
                            `${activeAgentId}:${server.id}`
                          )
                        : undefined;
                      const isHealthy =
                        server.enabled && server.health_state === "healthy";
                      const rightLabel = activeAgentEdge
                        ? toolRatioLabel(
                            activeAgentEdge.allowed_tool_count,
                            server.tool_count
                          )
                        : isHealthy
                          ? toolCountLabel(server.tool_count)
                          : serverStateLabel(
                              server.health_state,
                              server.enabled
                            );

                      return (
                        <div key={server.id} className="min-w-0">
                          <Link
                            to="/servers"
                            ref={(node) => applyServerRef(server.id, node)}
                            onMouseEnter={() =>
                              setActive({ kind: "server", id: server.id })
                            }
                            onMouseLeave={() => setActive(null)}
                            onFocus={() =>
                              setActive({ kind: "server", id: server.id })
                            }
                            onBlur={() => setActive(null)}
                            aria-describedby={descriptionId}
                            data-state={
                              highlighted
                                ? "highlighted"
                                : faded
                                  ? "faded"
                                  : "idle"
                            }
                            className={cn(
                              "flex min-h-10 min-w-0 flex-col justify-center rounded-sm px-2 py-1.5 text-sm transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:flex-row sm:items-center sm:justify-between sm:gap-2",
                              highlighted
                                ? "bg-accent text-accent-foreground"
                                : faded
                                  ? "opacity-40"
                                  : "hover:bg-muted"
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={cn(
                                  "h-2 w-2 shrink-0 rounded-full",
                                  healthDotClass(
                                    server.health_state,
                                    server.enabled
                                  )
                                )}
                                aria-hidden="true"
                              />
                              <span className="truncate font-medium">
                                {server.display_name}
                              </span>
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {rightLabel}
                            </span>
                          </Link>
                          <span id={descriptionId} className="sr-only">
                            {describeServer(server)}
                          </span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

          </>
        )}
        <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground tabular-nums">
          {footer}
        </p>
      </div>
    </Card>
  );
}
