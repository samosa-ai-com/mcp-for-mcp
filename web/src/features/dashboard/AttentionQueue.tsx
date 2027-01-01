import { useState } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Power, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button-variants";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { pushToast } from "@/components/ui/toast";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { cn } from "@/lib/utils";
import { formatFreeTextHint } from "./attention";

type AttentionItemDTO = ApiSchemas["AttentionItemDTO"];
type OverviewServerDTO = ApiSchemas["OverviewServerDTO"];

export interface AttentionQueueProps {
  items: AttentionItemDTO[];
  servers: OverviewServerDTO[];
}

export function AttentionQueue({ items, servers }: AttentionQueueProps) {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const disabledServerIds = new Set(
    servers.filter((server) => !server.enabled).map((server) => server.id)
  );
  const isDisabledItem = (item: AttentionItemDTO) =>
    item.kind === "server_disabled" ||
    (item.target_type === "server" && disabledServerIds.has(item.target_id));

  const apiProblemItems = items.filter((item) => !isDisabledItem(item));
  const apiDisabledItems = items.filter(isDisabledItem);
  const handledDisabledIds = new Set(
    apiDisabledItems.map((item) => item.target_id)
  );

  const existingTargets = new Set(items.map((item) => item.target_id));
  const derivedProblemItems: AttentionItemDTO[] = servers
    .filter(
      (server) =>
        server.enabled &&
        !existingTargets.has(server.id) &&
        (server.health_state === "failed" ||
          server.health_state === "degraded")
    )
    .map((server) => ({
      kind: `server_${server.health_state}`,
      severity: server.health_state === "failed" ? "error" : "warning",
      title: `${server.display_name} (${server.slug})`,
      message: `Server health is ${server.health_state}.`,
      target_type: "server",
      target_id: server.id,
      action_hint: "",
    }));

  const derivedDisabledItems: AttentionItemDTO[] = servers
    .filter(
      (server) => !server.enabled && !handledDisabledIds.has(server.id)
    )
    .map((server) => ({
      kind: "server_disabled",
      severity: "info",
      title: server.display_name,
      message: "This server is turned off.",
      target_type: "server",
      target_id: server.id,
      action_hint: "",
    }));

  const problemItems = [...apiProblemItems, ...derivedProblemItems];
  const disabledItems = [...apiDisabledItems, ...derivedDisabledItems];
  const combinedItems = [...problemItems, ...disabledItems];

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

  if (combinedItems.length === 0) {
    return null;
  }

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <CardTitle>Needs attention</CardTitle>
      </CardHeader>
      <ul className="divide-y divide-border border-t border-border">
        {combinedItems.map((item, index) => {
          const hint = formatFreeTextHint(item.action_hint);
          const isDisabledServer = isDisabledItem(item);
          const dotClass = isDisabledServer
            ? "bg-status-disabled"
            : item.severity === "error"
              ? "bg-status-failed"
              : item.severity === "warning"
                ? "bg-status-degraded"
                : "bg-primary";

          return (
            <li
              key={`${item.target_type}-${item.target_id}-${index}`}
              className="flex flex-col gap-3 px-5 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <span
                  className={cn(
                    "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                    dotClass
                  )}
                  aria-hidden="true"
                />
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{item.title}</span>
                    {isDisabledServer && (
                      <span className="text-xs text-muted-foreground">Off</span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {item.message}
                  </p>
                  {hint && (
                    <p className="text-xs text-muted-foreground">{hint}</p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
                {item.target_type === "server" &&
                  (isDisabledServer ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyId === item.target_id}
                      onClick={() => handleTurnOn(item.target_id, item.title)}
                    >
                      <Power className="h-3.5 w-3.5" aria-hidden="true" />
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
                      <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {busyId === item.target_id ? "Restarting…" : "Restart"}
                      </span>
                    </Button>
                  ))}
                <Link
                  to={item.target_type === "agent" ? "/clients" : "/servers"}
                  className={cn(
                    buttonVariants({ variant: "outline", size: "sm" })
                  )}
                >
                  Inspect
                </Link>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
