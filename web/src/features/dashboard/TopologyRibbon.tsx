import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Bot, Laptop, Server } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ApiSchemas } from "@/lib/api";
import { cn } from "@/lib/utils";

type OverviewTopologyDTO = ApiSchemas["OverviewTopologyDTO"];

export interface TopologyRibbonProps {
  topology: OverviewTopologyDTO;
}

function healthDotClass(state: string, enabled: boolean): string {
  if (!enabled) return "bg-status-disabled";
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

export function TopologyRibbon({ topology }: TopologyRibbonProps) {
  const [hoveredAgentId, setHoveredAgentId] = useState<string | null>(null);
  const [hoveredServerId, setHoveredServerId] = useState<string | null>(null);

  const machines = topology.machines ?? [];
  const servers = topology.servers ?? [];
  const edges = useMemo(() => topology.edges ?? [], [topology.edges]);

  const highlightedServersByAgent = useMemo(() => {
    const map = new Map<string, number>();
    if (!hoveredAgentId) return map;
    for (const edge of edges) {
      if (edge.agent_id === hoveredAgentId) {
        map.set(edge.server_id, edge.allowed_tool_count);
      }
    }
    return map;
  }, [edges, hoveredAgentId]);

  const highlightedAgentsByServer = useMemo(() => {
    const map = new Map<string, number>();
    if (!hoveredServerId) return map;
    for (const edge of edges) {
      if (edge.server_id === hoveredServerId) {
        map.set(edge.agent_id, edge.allowed_tool_count);
      }
    }
    return map;
  }, [edges, hoveredServerId]);

  const hasHover = hoveredAgentId !== null || hoveredServerId !== null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Topology Ribbon</CardTitle>
            <CardDescription>
              Hover an agent or server to inspect allowed upstream routes
            </CardDescription>
          </div>
          <Badge variant="outline" className="font-mono text-xs">
            {edges.length} active {edges.length === 1 ? "route" : "routes"}
          </Badge>
        </div>
      </CardHeader>
      <CardContent>
        {machines.length === 0 && servers.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            No machines or upstream servers configured yet.
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[1fr_auto_1fr] lg:items-start">
            {/* Left: Machines & Agents */}
            <div className="space-y-2.5">
              <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Machines & Agents
              </div>
              {machines.length === 0 ? (
                <div className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
                  No machines registered
                </div>
              ) : (
                machines.map((machine) => (
                  <div
                    key={machine.id}
                    className={cn(
                      "rounded-lg border border-border bg-background/60 p-3",
                      !machine.enabled && "opacity-60"
                    )}
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <Link
                        to="/clients"
                        className="flex min-h-10 items-center gap-2 text-sm font-medium hover:text-primary sm:min-h-0"
                      >
                        <Laptop className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>{machine.display_name}</span>
                      </Link>
                      <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {machine.slug}
                      </code>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {(machine.agents ?? []).length === 0 ? (
                        <span className="text-xs text-muted-foreground">No agents</span>
                      ) : (
                        (machine.agents ?? []).map((agent) => {
                          const isDirectlyHovered = hoveredAgentId === agent.id;
                          const serverMatchCount = highlightedAgentsByServer.get(agent.id);
                          const isHighlighted =
                            isDirectlyHovered || serverMatchCount !== undefined;

                          return (
                            <Link
                              key={agent.id}
                              to="/clients"
                              onMouseEnter={() => setHoveredAgentId(agent.id)}
                              onMouseLeave={() => setHoveredAgentId(null)}
                              onFocus={() => setHoveredAgentId(agent.id)}
                              onBlur={() => setHoveredAgentId(null)}
                              className={cn(
                                "inline-flex min-h-10 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-all sm:min-h-0",
                                isHighlighted
                                  ? "border-primary bg-primary/10 text-foreground shadow-xs"
                                  : hasHover
                                    ? "border-border/60 bg-muted/30 text-muted-foreground opacity-50"
                                    : "border-border bg-card text-foreground hover:border-primary/50"
                              )}
                            >
                              <Bot className="h-3 w-3 shrink-0 text-primary" />
                              <span className="font-medium">{agent.display_name}</span>
                              <code className="text-[10px] text-muted-foreground">
                                {agent.client_type}
                              </code>
                              {serverMatchCount !== undefined && (
                                <Badge variant="secondary" className="ml-0.5 px-1.5 py-0 text-[10px]">
                                  {serverMatchCount} tools
                                </Badge>
                              )}
                            </Link>
                          );
                        })
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Center connector indicator */}
            <div className="hidden h-full items-center justify-center pt-8 lg:flex">
              <div className="flex flex-col items-center gap-1 text-muted-foreground">
                <ArrowRight
                  className={cn(
                    "h-5 w-5 transition-colors",
                    hasHover ? "text-primary" : "text-muted-foreground/50"
                  )}
                />
                <span className="font-mono text-[10px] uppercase tracking-wider">
                  ACL
                </span>
              </div>
            </div>

            {/* Right: Upstream Servers */}
            <div className="space-y-2.5">
              <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Upstream Servers
              </div>
              {servers.length === 0 ? (
                <div className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
                  No upstream servers configured
                </div>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
                  {servers.map((server) => {
                    const isDirectlyHovered = hoveredServerId === server.id;
                    const agentMatchCount = highlightedServersByAgent.get(server.id);
                    const isHighlighted =
                      isDirectlyHovered || agentMatchCount !== undefined;

                    return (
                      <Link
                        key={server.id}
                        to="/servers"
                        onMouseEnter={() => setHoveredServerId(server.id)}
                        onMouseLeave={() => setHoveredServerId(null)}
                        onFocus={() => setHoveredServerId(server.id)}
                        onBlur={() => setHoveredServerId(null)}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-lg border p-2.5 transition-all",
                          isHighlighted
                            ? "border-primary bg-primary/10 shadow-xs"
                            : hasHover
                              ? "border-border/60 bg-muted/30 opacity-50"
                              : "border-border bg-background/60 hover:border-primary/50"
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "h-2 w-2 shrink-0 rounded-full",
                              healthDotClass(server.health_state, server.enabled)
                            )}
                          />
                          <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium">
                              {server.display_name}
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                              <code className="truncate">{server.slug}</code>
                              <span>·</span>
                              <span>{server.transport}</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {agentMatchCount !== undefined ? (
                            <Badge variant="default" className="font-mono text-[10px]">
                              {agentMatchCount} allowed
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {server.tool_count} tools
                            </Badge>
                          )}
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
