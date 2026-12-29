import { useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertCircle,
  HardDrive,
  RefreshCw,
  Server,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { useSseEvent } from "@/lib/sse";
import { AttentionQueue } from "./AttentionQueue";
import { RecentCallsFeed } from "./RecentCallsFeed";
import { Sparkline } from "./Sparkline";
import { TopologyRibbon } from "./TopologyRibbon";

type OverviewResponseDTO = ApiSchemas["OverviewResponseDTO"];

const DEFAULT_HOST_LOCALITY_NOTICE =
  "Filesystem-type MCP servers operate on the gateway host's local files — not each connected client's machine. Remote HTTP/API upstreams are unaffected.";

function formatMetric(value: number | undefined | null): string {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString()
    : "—";
}

export function DashboardPage() {
  const queryClient = useQueryClient();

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
        <div className="flex items-center justify-between">
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-9 w-24" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
        <Skeleton className="h-56 w-full" />
        <div className="grid gap-6 lg:grid-cols-2">
          <Skeleton className="h-52 w-full" />
          <Skeleton className="h-52 w-full" />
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
            <CardTitle className="flex items-center gap-2 text-destructive">
              <AlertCircle className="h-5 w-5" />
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
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Retry</span>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const data = overviewQuery.data;
  const kpis = data.kpis;
  const errorRatePct =
    typeof kpis?.error_rate_24h === "number" && Number.isFinite(kpis.error_rate_24h)
      ? `${(kpis.error_rate_24h * 100).toFixed(1)}%`
      : "—";

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
          <p className="text-sm text-muted-foreground">
            Live upstream health, agent topology, and recent gateway activity
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void overviewQuery.refetch()}
          disabled={overviewQuery.isFetching}
        >
          <RefreshCw
            className={overviewQuery.isFetching ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
          />
          <span>Refresh</span>
        </Button>
      </div>

      {/* Prominent Always-On-Host Filesystem Locality Notice */}
      <div
        role="note"
        aria-label="Gateway host filesystem locality notice"
        className="flex items-start gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm"
      >
        <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div className="space-y-0.5">
          <div className="font-medium text-foreground">
            Always-on gateway host locality
          </div>
          <p className="text-xs text-muted-foreground">
            {data.host_locality_notice?.trim() || DEFAULT_HOST_LOCALITY_NOTICE}
          </p>
        </div>
      </div>

      {/* KPI Strip */}
      <section aria-label="Key metrics" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Healthy Upstreams
            </CardTitle>
            <Server className="h-4 w-4 text-status-healthy" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold tabular-nums">
              {formatMetric(kpis?.upstreams_healthy)}
              <span className="text-base font-normal text-muted-foreground">
                {" / "}
                {formatMetric(kpis?.upstreams_total)}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {formatMetric(kpis?.upstreams_enabled)} enabled
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Active Sessions
            </CardTitle>
            <Zap className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold tabular-nums">
              {formatMetric(kpis?.active_sessions)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Live upstream proxy sessions
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Machines & Agents
            </CardTitle>
            <ShieldCheck className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold tabular-nums">
              {formatMetric(kpis?.machines_total)}
              <span className="text-base font-normal text-muted-foreground">
                {" / "}
                {formatMetric(kpis?.agents_total)}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Registered machines / agents
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              24h Calls & Errors
            </CardTitle>
            <Activity className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-2xl font-semibold tabular-nums">
                {formatMetric(kpis?.calls_24h)}
              </div>
              <div className="text-xs text-muted-foreground tabular-nums">
                {formatMetric(kpis?.errors_24h)} err ({errorRatePct})
              </div>
            </div>
            <Sparkline buckets={data.sparkline_24h ?? []} />
          </CardContent>
        </Card>
      </section>

      {/* Interactive Topology Ribbon */}
      <TopologyRibbon topology={data.topology ?? { machines: [], servers: [], edges: [] }} />

      {/* Attention Queue + Live Recent Tool Calls */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <AttentionQueue
          items={data.attention_queue ?? []}
          servers={data.topology?.servers ?? []}
        />
        <RecentCallsFeed initialCalls={data.recent_calls ?? []} />
      </div>
    </div>
  );
}

export default DashboardPage;
