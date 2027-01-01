import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { AlertCircle, Plus, RefreshCw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button-variants";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { pushToast } from "@/components/ui/toast";
import { useSseEvent } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { AccessMap } from "./AccessMap";
import { AttentionQueue } from "./AttentionQueue";
import { CallsPanel } from "./CallsPanel";
import { formatMetric } from "./format";

type OverviewResponseDTO = ApiSchemas["OverviewResponseDTO"];
type OverviewKpisDTO = ApiSchemas["OverviewKpisDTO"];
type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];

const EMPTY_CALLS: OverviewResponseDTO["recent_calls"] = [];
const EMPTY_BUCKETS: OverviewResponseDTO["sparkline_24h"] = [];

function healthSummary(
  kpis: OverviewKpisDTO | undefined
): string {
  const healthy = kpis?.upstreams_healthy;
  const enabled = kpis?.upstreams_enabled;
  const total = kpis?.upstreams_total;

  if (total === 0) return "No servers yet";
  if (typeof enabled !== "number" || typeof healthy !== "number") {
    return "Server health is not available";
  }
  if (enabled === 0) return "No servers are turned on";
  if (healthy >= enabled) {
    return enabled === 1
      ? "Your server is healthy"
      : `All ${formatMetric(enabled)} servers are healthy`;
  }
  if (enabled === 1) {
    return "Your server is not healthy";
  }
  return `${formatMetric(healthy)} of ${formatMetric(enabled)} servers ${
    healthy === 1 ? "is" : "are"
  } healthy`;
}

export function DashboardPage() {
  const queryClient = useQueryClient();
  const [setupDismissed, setSetupDismissed] = useState(false);

  const authStatusQuery = useQuery({
    queryKey: ["auth", "status"],
    queryFn: () => api.get<AuthStatusResponse>("/api/v1/auth/status"),
    retry: false,
  });

  const dismissSetupMutation = useMutation({
    mutationFn: () =>
      api.patch("/api/v1/settings", { setup_completed: true }),
    onSuccess: () => {
      setSetupDismissed(true);
      pushToast("Setup banner dismissed — re-run anytime from Settings");
      void queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
  });

  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.get<OverviewResponseDTO>("/api/v1/overview"),
    refetchInterval: 30_000,
    retry: (failureCount, err) => {
      if (err instanceof ApiClientError && err.isUnauthenticated) {
        return false;
      }
      return failureCount < 1;
    },
  });

  useEffect(() => {
    if (
      overviewQuery.error instanceof ApiClientError &&
      overviewQuery.error.isUnauthenticated
    ) {
      window.dispatchEvent(new CustomEvent("mfm:unauthenticated"));
    }
  }, [overviewQuery.error]);

  const invalidateOverview = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
  }, [queryClient]);

  useSseEvent("server.health", invalidateOverview);
  useSseEvent("client.connected", invalidateOverview);
  useSseEvent("policy.changed", invalidateOverview);

  if (overviewQuery.isPending) {
    return (
      <div className="space-y-6" aria-busy="true" aria-label="Loading dashboard">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            <Skeleton className="h-8 w-40" />
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-3 w-44" />
          </div>
          <Skeleton className="h-10 w-28 sm:h-9" />
        </div>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
          <Skeleton className="h-96 w-full" />
          <Skeleton className="h-96 w-full" />
        </div>
      </div>
    );
  }

  if (overviewQuery.isError || !overviewQuery.data) {
    const errMsg =
      overviewQuery.error instanceof ApiClientError
        ? overviewQuery.error.message
        : "Failed to load gateway overview.";
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-status-failed">
              <AlertCircle className="h-5 w-5" aria-hidden="true" />
              <span>Unable to load overview</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-muted-foreground">{errMsg}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void overviewQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Retry</span>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const data = overviewQuery.data;
  const kpis = data.kpis;
  const showSetupBanner =
    !setupDismissed && authStatusQuery.data?.setup_completed === false;

  return (
    <div className="space-y-6">
      {showSetupBanner && (
        <div
          role="region"
          aria-label="First-run setup"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-accent/30 px-4 py-3 text-sm"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Sparkles className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span>
              <strong>Finish setting up MCP for MCP</strong> — run the 3-step
              wizard to configure network access, servers, and your first agent.
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Link
              to="/setup"
              className={buttonVariants({ size: "sm", variant: "default" })}
            >
              Open setup wizard
            </Link>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={dismissSetupMutation.isPending}
              onClick={() => dismissSetupMutation.mutate()}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}

      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
          <p className="text-sm text-foreground">{healthSummary(kpis)}</p>
          <p className="text-xs text-muted-foreground">
            {formatMetric(kpis?.calls_24h)} tool calls in the last 24 hours
          </p>
        </div>
        <Link
          to="/servers?add=1"
          className={cn(buttonVariants({ size: "default" }), "gap-1.5")}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add server
        </Link>
      </header>

      <AttentionQueue
        items={data.attention_queue ?? []}
        servers={data.topology?.servers ?? []}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
        <AccessMap
          topology={data.topology}
          machinesTotal={kpis?.machines_total}
          agentsTotal={kpis?.agents_total}
          activeSessions={kpis?.active_sessions}
        />
        <CallsPanel
          calls24h={kpis?.calls_24h}
          errors24h={kpis?.errors_24h}
          denied24h={kpis?.denied_24h}
          buckets={data.sparkline_24h ?? EMPTY_BUCKETS}
          initialCalls={data.recent_calls ?? EMPTY_CALLS}
        />
      </div>
    </div>
  );
}

export default DashboardPage;
