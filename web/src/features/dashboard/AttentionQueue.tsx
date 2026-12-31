import { useState } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, Power, RotateCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { pushToast } from "@/components/ui/toast";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { formatActionHint } from "./attention";

type AttentionItemDTO = ApiSchemas["AttentionItemDTO"];
type OverviewServerDTO = ApiSchemas["OverviewServerDTO"];

export interface AttentionQueueProps {
  items: AttentionItemDTO[];
  servers: OverviewServerDTO[];
}

export function AttentionQueue({ items, servers }: AttentionQueueProps) {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const existingTargets = new Set(items.map((item) => item.target_id));
  const derivedServerAlerts: AttentionItemDTO[] = servers
    .filter(
      (srv) =>
        !existingTargets.has(srv.id) &&
        (!srv.enabled || srv.health_state === "failed" || srv.health_state === "degraded")
    )
    .map((srv) => ({
      kind: !srv.enabled ? "server_disabled" : `server_${srv.health_state}`,
      severity: srv.health_state === "failed" ? "error" : "warning",
      title: srv.enabled ? `${srv.display_name} (${srv.slug})` : srv.display_name,
      message: !srv.enabled
        ? "This server is turned off."
        : `Server health is ${srv.health_state}.`,
      target_type: "server",
      target_id: srv.id,
      action_hint: srv.enabled ? "Restart the server or check its log." : "",
    }));

  const combinedItems = [...items, ...derivedServerAlerts];

  async function handleRestart(serverId: string, title: string) {
    if (busyId) return;
    setBusyId(serverId);
    try {
      await api.post(`/api/v1/servers/${encodeURIComponent(serverId)}/restart`);
      pushToast(`Restart requested for ${title}`);
      await queryClient.invalidateQueries({ queryKey: ["overview"] });
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.message : "Failed to restart server";
      pushToast(msg, "destructive");
    } finally {
      setBusyId(null);
    }
  }

  async function handleTurnOn(serverId: string, title: string) {
    if (busyId) return;
    setBusyId(serverId);
    try {
      await api.patch(`/api/v1/servers/${encodeURIComponent(serverId)}`, {
        enabled: true,
      });
      pushToast(`Turned on ${title}`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
        queryClient.invalidateQueries({ queryKey: ["servers"] }),
      ]);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to turn on server";
      pushToast(msg, "destructive");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Needs attention</CardTitle>
            <CardDescription>Servers and agents to look at</CardDescription>
          </div>
          <Badge variant={combinedItems.length > 0 ? "degraded" : "healthy"} className="tabular-nums">
            {combinedItems.length} {combinedItems.length === 1 ? "item" : "items"}
          </Badge>
        </div>
      </CardHeader>
      <CardContent>
        {combinedItems.length === 0 ? (
          <div className="flex items-center gap-2.5 rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" />
            <span>Nothing needs attention.</span>
          </div>
        ) : (
          <div className="space-y-2.5">
            {combinedItems.map((item, index) => {
              const hint = formatActionHint(item.action_hint);
              const isDisabledServer = item.kind === "server_disabled";
              return (
              <div
                key={`${item.target_type}-${item.target_id}-${index}`}
                className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-background/60 p-3 sm:flex-row sm:items-center"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  {item.severity === "error" ? (
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-failed" />
                  ) : item.severity === "warning" ? (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-degraded" />
                  ) : (
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  )}
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{item.title}</span>
                      <Badge
                        variant={
                          item.severity === "error"
                            ? "failed"
                            : item.severity === "warning"
                              ? "degraded"
                              : "secondary"
                        }
                      >
                        {item.severity}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">{item.message}</p>
                    {hint && (
                      <p className="text-xs text-muted-foreground">
                        Hint: {hint}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {item.target_type === "server" &&
                    (isDisabledServer ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyId === item.target_id}
                        onClick={() => handleTurnOn(item.target_id, item.title)}
                      >
                        <Power className="h-3.5 w-3.5" />
                        <span>
                          {busyId === item.target_id ? "Turning on…" : "Turn on"}
                        </span>
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyId === item.target_id}
                        onClick={() => handleRestart(item.target_id, item.title)}
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                        <span>
                          {busyId === item.target_id ? "Restarting…" : "Restart"}
                        </span>
                      </Button>
                    ))}
                  <Link
                    to={item.target_type === "agent" ? "/clients" : "/servers"}
                    className="inline-flex h-8 items-center rounded-md border border-border px-2.5 text-xs font-medium hover:bg-accent hover:text-accent-foreground"
                  >
                    Inspect
                  </Link>
                </div>
              </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
