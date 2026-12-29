import { useCallback, useEffect, useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FileCode2,
  Globe,
  Import,
  KeyRound,
  Laptop,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  ScrollText,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { api, type ApiSchemas } from "@/lib/api";
import { sseStore, useSseConnectionState } from "@/lib/sse";
import { useTheme } from "@/lib/theme";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { cn } from "@/lib/utils";
import { CommandPalette } from "./CommandPalette";
import { LoginGate } from "./LoginGate";

type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];
type ReadyzResponse = ApiSchemas["ReadyzResponse"];
type HealthzResponse = ApiSchemas["HealthzResponse"];

const NAV_ITEMS = [
  { to: "/", label: "Overview", icon: LayoutDashboard, end: true },
  { to: "/servers", label: "Servers", icon: Server },
  { to: "/import", label: "Import", icon: Import },
  { to: "/tools", label: "Tools", icon: Wrench },
  { to: "/clients", label: "Clients", icon: ShieldCheck },
  { to: "/snippets", label: "Snippets", icon: FileCode2 },
  { to: "/logs", label: "Logs & Audit", icon: ScrollText },
  { to: "/settings", label: "Settings", icon: KeyRound },
  { to: "/setup", label: "Setup Wizard", icon: Sparkles },
];

interface GatewayHealthSummary {
  status: "ok" | "degraded" | "initializing" | "unavailable";
  label: string;
}

function getGatewayHealthSummary(
  readyz: ReadyzResponse | undefined,
  healthz: HealthzResponse | undefined,
  isError: boolean
): GatewayHealthSummary {
  if (readyz) {
    switch (readyz.status) {
      case "ok":
        return { status: "ok", label: "Gateway Healthy" };
      case "degraded":
        return { status: "degraded", label: "Gateway Degraded" };
      case "initializing":
        return { status: "initializing", label: "Initializing" };
      case "unavailable":
        return { status: "unavailable", label: "Unavailable" };
    }
  }
  if (healthz?.status === "ok") {
    return { status: "ok", label: "Gateway Healthy" };
  }
  if (isError) {
    return { status: "unavailable", label: "Unreachable" };
  }
  return { status: "initializing", label: "Checking..." };
}

export function AppShell() {
  const { theme, toggleTheme } = useTheme();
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

  const isAuthenticated = Boolean(authQuery.data?.authenticated);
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
      topics: ["server.health", "audit.entry", "client.connected", "policy.changed"],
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

  if (
    authQuery.data &&
    (!authQuery.data.authenticated || authQuery.data.auth_mode === "unauthenticated")
  ) {
    return (
      <LoginGate
        lanModeEnabled={authQuery.data.lan_mode_enabled}
        onSuccess={() => {
          void queryClient.invalidateQueries();
        }}
      />
    );
  }

  const gatewayHealth = getGatewayHealthSummary(
    readyzQuery.data?.readyz,
    readyzQuery.data?.healthz,
    readyzQuery.isError
  );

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
            className="flex min-h-10 w-full items-center justify-between rounded-md border border-border bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:min-h-0"
          >
            <span className="flex items-center gap-2">
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Quick jump...</span>
            </span>
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px]">
              ⌘K
            </kbd>
          </button>
      </div>

      <nav aria-label="Primary navigation" className="flex-1 space-y-1 p-3">
        {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            onClick={() => setMobileNavOpen(false)}
            className={({ isActive }) =>
              cn(
                "flex min-h-10 items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                isActive
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )
            }
          >
            <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{label}</span>
          </NavLink>
        ))}
      </nav>

      <div className="border-t border-border p-3 text-xs text-muted-foreground">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                sseState === "open"
                  ? "bg-status-healthy"
                  : sseState === "reconnecting" || sseState === "connecting"
                    ? "bg-status-degraded"
                    : "bg-status-disabled"
              )}
            />
            <span>SSE: {sseState}</span>
          </span>
          <span className="font-mono text-[10px] uppercase">v1</span>
        </div>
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
      <aside className="hidden w-56 shrink-0 border-r border-border bg-card/60 md:flex md:flex-col">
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
        {/* Top status bar */}
        <header className="flex h-14 items-center justify-between gap-3 border-b border-border bg-card/40 px-4 md:px-6">
          <div className="flex items-center gap-2.5">
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
            >
              <Menu className="h-4 w-4" />
            </Button>

            <Badge
              variant={
                gatewayHealth.status === "ok"
                  ? "healthy"
                  : gatewayHealth.status === "degraded" ||
                      gatewayHealth.status === "initializing"
                    ? "degraded"
                    : "failed"
              }
              className="gap-1.5"
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  gatewayHealth.status === "ok"
                    ? "bg-status-healthy"
                    : gatewayHealth.status === "degraded" ||
                        gatewayHealth.status === "initializing"
                      ? "bg-status-degraded"
                      : "bg-status-failed"
                )}
              />
              <span>{gatewayHealth.label}</span>
            </Badge>

            {authQuery.data && (
              <Badge variant="outline" className="hidden gap-1 sm:inline-flex">
                {authQuery.data.lan_mode_enabled ? (
                  <>
                    <Globe className="h-3 w-3 text-primary" />
                    <span>LAN Bind</span>
                  </>
                ) : (
                  <>
                    <Laptop className="h-3 w-3 text-muted-foreground" />
                    <span>Loopback</span>
                  </>
                )}
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="hidden gap-2 text-xs text-muted-foreground sm:inline-flex"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
            >
              <Search className="h-3.5 w-3.5" />
              <span>Command</span>
              <kbd className="rounded border border-border bg-muted px-1 font-mono text-[10px]">
                ⌘K
              </kbd>
            </Button>

            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              aria-label="Toggle theme"
            >
              {theme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>

            {showLogout && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleLogout}
                disabled={loggingOut}
                aria-label="Sign out"
                className="gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Sign out</span>
              </Button>
            )}
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 p-4 focus:outline-none md:p-6">
          <Outlet />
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
