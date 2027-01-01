import { useCallback, useEffect, useState } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  FileCode2,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ThemeButton } from "@/components/ui/theme-button";
import { pushToast } from "@/components/ui/toast";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { commandShortcutLabel } from "@/lib/format";
import { getServerStatusVisual } from "@/lib/serverStatus";
import { getSseStateLabel, sseStore, useSseConnectionState } from "@/lib/sse";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { cn } from "@/lib/utils";
import { CommandPalette } from "./CommandPalette";
import { LoginGate } from "./LoginGate";

type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];
type ReadyzResponse = ApiSchemas["ReadyzResponse"];
type HealthzResponse = ApiSchemas["HealthzResponse"];
type OverviewResponseDTO = ApiSchemas["OverviewResponseDTO"];

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  matches: (pathname: string) => boolean;
}

const NAV_GROUPS: Array<{ heading?: string; items: NavItem[] }> = [
  {
    items: [
      {
        to: "/",
        label: "Overview",
        icon: LayoutDashboard,
        matches: (pathname) => pathname === "/",
      },
      {
        to: "/servers",
        label: "Servers",
        icon: Server,
        matches: (pathname) =>
          pathname === "/servers" ||
          pathname.startsWith("/servers/") ||
          pathname === "/import" ||
          pathname.startsWith("/import/"),
      },
      {
        to: "/tools",
        label: "Tools",
        icon: Wrench,
        matches: (pathname) =>
          pathname === "/tools" || pathname.startsWith("/tools/"),
      },
    ],
  },
  {
    heading: "Access",
    items: [
      {
        to: "/clients",
        label: "Clients",
        icon: ShieldCheck,
        matches: (pathname) =>
          pathname === "/clients" || pathname.startsWith("/clients/"),
      },
      {
        to: "/snippets",
        label: "Snippets",
        icon: FileCode2,
        matches: (pathname) =>
          pathname === "/snippets" || pathname.startsWith("/snippets/"),
      },
    ],
  },
  {
    heading: "System",
    items: [
      {
        to: "/logs",
        label: "Logs & Audit",
        icon: ScrollText,
        matches: (pathname) =>
          pathname === "/logs" || pathname.startsWith("/logs/"),
      },
      {
        to: "/settings",
        label: "Settings",
        icon: KeyRound,
        matches: (pathname) =>
          pathname === "/settings" ||
          pathname.startsWith("/settings/") ||
          pathname === "/setup" ||
          pathname.startsWith("/setup/"),
      },
    ],
  },
];

interface GatewayHealthSummary {
  status: "ok" | "degraded" | "initializing" | "unavailable";
  label: string;
}

function getAttentionCount(
  readyz: ReadyzResponse | undefined,
  overview: OverviewResponseDTO | undefined
): number | undefined {
  if (readyz?.upstreams) {
    // Not `enabled - healthy`: a server that has not been needed yet is fine.
    const { degraded, failed } = readyz.upstreams;
    if (typeof degraded === "number" && typeof failed === "number") {
      return degraded + failed;
    }
  }
  const kpis = overview?.kpis;
  if (
    kpis &&
    typeof kpis.upstreams_enabled === "number" &&
    typeof kpis.upstreams_healthy === "number"
  ) {
    return Math.max(0, kpis.upstreams_enabled - kpis.upstreams_healthy);
  }
  return undefined;
}

function getGatewayHealthSummary(
  readyz: ReadyzResponse | undefined,
  healthz: HealthzResponse | undefined,
  isError: boolean,
  overview: OverviewResponseDTO | undefined
): GatewayHealthSummary {
  const attentionCount = getAttentionCount(readyz, overview);
  if (attentionCount !== undefined && attentionCount > 0) {
    return {
      status: "degraded",
      label:
        attentionCount === 1
          ? "1 server needs attention"
          : `${attentionCount} servers need attention`,
    };
  }

  if (readyz) {
    switch (readyz.status) {
      case "ok":
        return { status: "ok", label: "Gateway healthy" };
      case "degraded":
        return { status: "degraded", label: "Gateway degraded" };
      case "initializing":
        return { status: "initializing", label: "Initializing" };
      case "unavailable":
        return { status: "unavailable", label: "Unavailable" };
    }
  }
  if (healthz?.status === "ok") {
    return { status: "ok", label: "Gateway healthy" };
  }
  if (isError) {
    return { status: "unavailable", label: "Unreachable" };
  }
  return { status: "initializing", label: "Checking..." };
}

function healthVisualState(
  health: GatewayHealthSummary
): "healthy" | "degraded" | "starting" | "failed" {
  if (health.status === "ok") return "healthy";
  if (health.status === "unavailable") return "failed";
  if (health.status === "initializing") return "starting";
  return "degraded";
}

export function AppShell() {
  const location = useLocation();
  const sseState = useSseConnectionState();
  const queryClient = useQueryClient();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const mobileDrawerRef = useDialogFocus({
    open: mobileNavOpen,
    onClose: () => setMobileNavOpen(false),
  });

  const authQuery = useQuery({
    queryKey: ["auth", "status"],
    queryFn: () => api.get<AuthStatusResponse>("/api/v1/auth/status"),
    retry: false,
    staleTime: 15_000,
  });

  const isAuthenticated = Boolean(
    authQuery.data?.authenticated && authQuery.data.auth_mode !== "unauthenticated"
  );
  const showLogout =
    isAuthenticated && authQuery.data?.auth_mode !== "loopback_unlocked";

  const readyzQuery = useQuery({
    queryKey: ["gateway", "readyz"],
    queryFn: async () => {
      try {
        return { readyz: await api.get<ReadyzResponse>("/readyz"), healthz: undefined };
      } catch {
        const healthz = await api.get<HealthzResponse>("/healthz");
        return { readyz: undefined, healthz };
      }
    },
    enabled: isAuthenticated,
    refetchInterval: 30_000,
    retry: 1,
  });

  useEffect(() => {
    function handleUnauthenticated() {
      void queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
    }
    window.addEventListener("mfm:unauthenticated", handleUnauthenticated);
    return () => {
      window.removeEventListener("mfm:unauthenticated", handleUnauthenticated);
    };
  }, [queryClient]);

  useEffect(() => {
    if (!isAuthenticated) {
      sseStore.disconnect();
      return;
    }
    sseStore.connect({
      topics: [
        "server.health",
        "server.stderr",
        "audit.entry",
        "client.connected",
        "policy.changed",
      ],
    });
    return () => {
      sseStore.disconnect();
    };
  }, [isAuthenticated]);

  const handleLogout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await api.post("/api/v1/auth/logout");
      sseStore.disconnect();
      queryClient.clear();
      await queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
      pushToast("Signed out");
    } catch {
      pushToast("Failed to sign out", "destructive");
    } finally {
      setLoggingOut(false);
    }
  }, [loggingOut, queryClient]);

  if (authQuery.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-sm space-y-3">
          <Skeleton className="h-8 w-44" />
          <Skeleton className="h-28 w-full" />
        </div>
      </div>
    );
  }

  if (authQuery.isError || !authQuery.data) {
    const errMsg =
      authQuery.error instanceof ApiClientError
        ? authQuery.error.message
        : "Could not check gateway authentication status.";
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <Card className="w-full max-w-md border-destructive/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base text-status-failed">
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span>Unable to verify authentication</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-4">
            <p role="alert" className="text-sm text-muted-foreground">
              {errMsg}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={authQuery.isFetching}
              onClick={() => void authQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{authQuery.isFetching ? "Retrying…" : "Retry"}</span>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!authQuery.data.authenticated || authQuery.data.auth_mode === "unauthenticated") {
    return (
      <LoginGate
        lanModeEnabled={authQuery.data.lan_mode_enabled}
        onSuccess={() => {
          void queryClient.invalidateQueries();
        }}
      />
    );
  }

  const overviewCache = queryClient.getQueryData<OverviewResponseDTO>(["overview"]);
  const gatewayHealth = getGatewayHealthSummary(
    readyzQuery.data?.readyz,
    readyzQuery.data?.healthz,
    readyzQuery.isError,
    overviewCache
  );
  const healthVisual = getServerStatusVisual(healthVisualState(gatewayHealth));

  const navContent = (
    <>
      <div className="flex h-14 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2">
          <BrandMark className="h-6 w-6" />
          <span className="font-semibold tracking-tight">MCP for MCP</span>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="md:hidden"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close navigation"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <div className="px-3 pt-3">
        <button
          type="button"
          onClick={() => {
            setMobileNavOpen(false);
            setPaletteOpen(true);
          }}
          aria-label="Open command palette"
          className="flex min-h-10 w-full items-center justify-between gap-2 rounded-md border border-border bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9"
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Jump to…</span>
          </span>
          <kbd className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-xs">
            {commandShortcutLabel()}
          </kbd>
        </button>
      </div>

      <nav
        aria-label="Primary navigation"
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3"
      >
        {NAV_GROUPS.map((group, groupIndex) => (
          <div key={group.heading ?? `group-${groupIndex}`} className="space-y-1">
            {group.heading && (
              <div className="px-3 pb-1 text-xs font-medium text-muted-foreground">
                {group.heading}
              </div>
            )}
            {group.items.map(({ to, label, icon: Icon, matches }) => {
              const active = matches(location.pathname);
              return (
                <Link
                  key={to}
                  to={to}
                  onClick={() => setMobileNavOpen(false)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-10 items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9",
                    active
                      ? "bg-accent text-accent-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{label}</span>
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="space-y-2 border-t border-border p-3 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
        <Link
          to="/"
          className={cn(
            "flex min-h-10 min-w-0 items-center gap-2 rounded-md px-1 py-1.5 text-xs transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
            healthVisual.textClass
          )}
        >
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              healthVisual.dotClass
            )}
            aria-hidden="true"
          />
          <span className="tabular-nums">{gatewayHealth.label}</span>
        </Link>
          <ThemeButton />
        </div>

        {sseState !== "open" && (
          <p className="px-1 text-xs text-muted-foreground">
            {getSseStateLabel(sseState)}
          </p>
        )}

        {showLogout && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleLogout}
            disabled={loggingOut}
            aria-label="Sign out"
            className="gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground sm:px-1"
          >
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign out</span>
          </Button>
        )}
      </div>
    </>
  );

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary-action focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>

      {/* Desktop persistent sidebar */}
      <aside className="sticky top-0 hidden h-dvh w-56 shrink-0 border-r border-border bg-card/60 md:flex md:flex-col">
        {navContent}
      </aside>

      {/* Mobile collapsible drawer */}
      {mobileNavOpen && (
        <div
          ref={mobileDrawerRef}
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          className="fixed inset-0 z-40 flex md:hidden"
        >
          <div
            className="fixed inset-0 bg-black/50"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-50 flex w-64 flex-col border-r border-border bg-card shadow-xl">
            {navContent}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile top bar */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-2 border-b border-border bg-background px-4 md:hidden">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
            >
              <Menu className="h-4 w-4" />
            </Button>
            <BrandMark className="h-6 w-6 shrink-0" />
            <span className="truncate text-sm font-semibold tracking-tight">
              MCP for MCP
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
            >
              <Search className="h-4 w-4" />
            </Button>
            <ThemeButton />
          </div>
        </header>

        <main
          id="main-content"
          tabIndex={-1}
          className="min-w-0 flex-1 focus:outline-none"
        >
          <div className="mx-auto w-full max-w-[1400px] p-4 md:p-8">
            <Outlet />
          </div>
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        enabled={isAuthenticated}
      />
    </div>
  );
}

export default AppShell;
