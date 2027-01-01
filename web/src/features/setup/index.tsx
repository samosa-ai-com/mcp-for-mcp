import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Check, RotateCw, SkipForward } from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import {
  buildBootstrapPrompt,
  mapClientTypeToOnboardClientId,
} from "@/lib/agentPrompts";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { BrandMark } from "@/components/brand/BrandMark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { LoginGate } from "@/features/shell/LoginGate";
import {
  Step1Network,
  type Step1DraftSnapshot,
} from "./components/Step1Network";
import { Step2Servers } from "./components/Step2Servers";
import {
  Step3ClientPulse,
  type Step3DraftSnapshot,
} from "./components/Step3ClientPulse";
import type {
  AuthStatusResponse,
  SettingsResponseDTO,
  UpstreamServerDTO,
  UpstreamServerListResponse,
  WizardStep,
} from "./types";

const STEPS: Array<{ step: WizardStep; title: string }> = [
  { step: 1, title: "Network and security" },
  { step: 2, title: "Servers" },
  { step: 3, title: "Client and connection" },
];

export default function SetupPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [step, setStep] = useState<WizardStep>(1);
  const [completedSteps, setCompletedSteps] = useState<Set<WizardStep>>(
    () => new Set()
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [settings, setSettings] = useState<SettingsResponseDTO | null>(null);
  const [servers, setServers] = useState<UpstreamServerDTO[]>([]);
  const [finishing, setFinishing] = useState(false);

  // Lifted draft snapshots so the header AI prompt stays synced with Step 1-3 choices.
  const [step1Draft, setStep1Draft] = useState<Step1DraftSnapshot | null>(null);
  const [step3Draft, setStep3Draft] = useState<Step3DraftSnapshot | null>(null);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const authRes = await api.get<AuthStatusResponse>("/api/v1/auth/status");
      setAuthStatus(authRes);

      if (!authRes.authenticated || authRes.auth_mode === "unauthenticated") {
        setSettings(null);
        setServers([]);
        return;
      }

      const [settingsRes, serversRes] = await Promise.all([
        api.get<SettingsResponseDTO>("/api/v1/settings"),
        api
          .get<UpstreamServerListResponse>("/api/v1/servers")
          .catch(() => ({ items: [], total: 0 })),
      ]);
      setSettings(settingsRes);
      setServers(serversRes.items ?? []);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to load setup status.";
      setLoadError(msg);
      pushToast(msg, "destructive");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const refreshServers = useCallback(async () => {
    const res = await api.get<UpstreamServerListResponse>("/api/v1/servers");
    setServers(res.items ?? []);
    void queryClient.invalidateQueries();
  }, [queryClient]);

  const completeAndExit = async (skipped: boolean) => {
    setFinishing(true);
    try {
      await api.patch<SettingsResponseDTO>("/api/v1/settings", {
        setup_completed: true,
      });
      void queryClient.invalidateQueries();
      pushToast(
        skipped
          ? "Setup dismissed — re-run anytime from Settings"
          : "Setup completed"
      );
      navigate("/");
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to update setup completion status.";
      pushToast(msg, "destructive");
    } finally {
      setFinishing(false);
    }
  };

  const candidateGatewayUrls = useMemo(
    () => settings?.network_info?.candidate_urls ?? [],
    [settings?.network_info?.candidate_urls]
  );

  const mappedStep3ClientId = mapClientTypeToOnboardClientId(
    step3Draft?.clientType
  );
  const effectiveLanMode =
    step1Draft ? step1Draft.mode === "lan" : Boolean(settings?.lan_mode_enabled);
  const effectiveBindPort = step1Draft?.bindPort ?? settings?.bind_port ?? 8765;
  const effectiveBindHost =
    step1Draft?.bindHost ??
    settings?.bind_host ??
    (effectiveLanMode ? "0.0.0.0" : "127.0.0.1");
  const effectiveAllowedHosts =
    step1Draft?.allowedHosts ?? settings?.allowed_hosts ?? [];
  const passwordSet = Boolean(
    authStatus?.password_set ?? settings?.network_info?.password_set
  );
  const authRequired = passwordSet || effectiveLanMode;
  const restartRequired = Boolean(settings?.network_info?.restart_required);

  // Show LoginGate when password is set and the browser is unauthenticated.
  if (!loading && authStatus && !authStatus.authenticated) {
    return (
      <LoginGate
        lanModeEnabled={authStatus.lan_mode_enabled}
        onSuccess={() => void loadInitial()}
      />
    );
  }

  const isFirstRun =
    authStatus?.setup_completed === false || settings?.setup_completed === false;

  const canNavigateToStep = (target: WizardStep): boolean => {
    if (loading || !settings) return false;
    if (!isFirstRun) return true;
    if (target <= step) return true;
    for (let s = 1; s < target; s += 1) {
      if (!completedSteps.has(s as WizardStep)) return false;
    }
    return true;
  };

  const completeStepAndAdvance = (current: WizardStep, next: WizardStep) => {
    setCompletedSteps((prev) => {
      const updated = new Set(prev);
      updated.add(current);
      return updated;
    });
    setStep(next);
  };

  return (
    <div className="min-h-screen bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary-action focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>
      <div className="mx-auto max-w-4xl space-y-6 px-4 py-8 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <BrandMark className="h-6 w-6" />
              <h1 className="text-2xl font-semibold tracking-tight">
                MCP for MCP setup wizard
              </h1>
              {!loading && (
                <Badge variant={isFirstRun ? "default" : "secondary"}>
                  {isFirstRun ? "First-run setup" : "Re-running wizard"}
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              Set up network access, add servers, and connect your first agent.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!loading && settings && (
              <AgentPromptButton
                label="Ask AI to run setup"
                variant="outline"
                size="sm"
                modalTitle="Install and connect with your AI agent"
                modalDescription="Minimal prompt seeded with your current wizard defaults. Your AI agent will inspect your setup and ask relevant questions before changing anything."
                showBootstrapModes
                showClientTokenField={Boolean(step3Draft?.oneTimeToken)}
                initialClientToken={step3Draft?.oneTimeToken ?? ""}
                candidateGatewayUrls={candidateGatewayUrls}
                authRequired={authRequired}
                initialBootstrapMode="both"
                initialOptions={{
                  lanMode: effectiveLanMode,
                  bindPort: effectiveBindPort,
                  clientIds: mappedStep3ClientId ? [mappedStep3ClientId] : [],
                  machineSlug: step3Draft?.machineSlug ?? "",
                  agentSlug: step3Draft?.agentSlug ?? "",
                  grantAll:
                    (step3Draft?.selectedServerIds.length ?? 0) === 0,
                }}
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
                      ? ["127.0.0.1", "::1", "localhost"].includes(
                          effectiveBindHost.trim().toLowerCase()
                        ) || !effectiveBindHost.trim()
                        ? "0.0.0.0"
                        : effectiveBindHost.trim()
                      : "127.0.0.1",
                    bindPort: ctx.bindPort,
                    tlsEnabled: settings.tls_enabled,
                    allowedHosts: effectiveAllowedHosts,
                    allowedOrigins: settings.allowed_origins,
                    candidateUrls: candidateGatewayUrls.map((c) => c.url),
                    passwordSet,
                    configuredServerSlugs: servers.map((s) => s.slug),
                    clientIds: ctx.clientIds,
                    grantAll: ctx.grantAll,
                    serverName: ctx.serverName || null,
                    machineSlug: ctx.machineSlug || null,
                    agentSlug: ctx.agentSlug || null,
                  })
                }
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={finishing}
              onClick={() => completeAndExit(true)}
            >
              <SkipForward className="h-4 w-4" />
              Skip setup
            </Button>
          </div>
        </header>

        <nav aria-label="Setup steps" className="grid gap-2 sm:grid-cols-3">
          {STEPS.map((item) => {
            const isActive = step === item.step;
            const isDone = isFirstRun
              ? completedSteps.has(item.step)
              : step > item.step;
            const reachable = canNavigateToStep(item.step);
            return (
              <button
                key={item.step}
                type="button"
                aria-current={isActive ? "step" : undefined}
                disabled={!reachable}
                title={
                  !reachable ? "Complete the previous step first" : undefined
                }
                onClick={() => {
                  if (reachable) setStep(item.step);
                }}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60",
                  isActive
                    ? "border-primary bg-accent/60 text-foreground"
                    : isDone
                      ? "border-border bg-card text-foreground hover:bg-muted/50"
                      : reachable
                        ? "border-border bg-card/50 text-muted-foreground hover:bg-muted/40"
                        : "border-border bg-card/50 text-muted-foreground"
                )}
              >
                <span
                  className={cn(
                    "flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-xs font-semibold",
                    isActive
                      ? "bg-primary-action text-primary-foreground"
                      : isDone
                        ? "bg-status-healthy/15 text-status-healthy"
                        : "bg-muted text-muted-foreground"
                  )}
                >
                  {isDone ? <Check className="h-3 w-3" /> : item.step}
                </span>
                <span className="font-medium">{item.title}</span>
              </button>
            );
          })}
        </nav>

        {!loading && settings && restartRequired && step !== 1 && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-4 py-3 text-xs text-foreground"
          >
            <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-degraded" />
            <span>
              <strong>Gateway restart pending:</strong> saved network settings (
              <code className="font-mono">
                {settings.bind_host}:{settings.bind_port}
              </code>
              ) are not active yet. Run{" "}
              <code className="font-mono">
                mcp-for-mcp setup --refresh-service
              </code>{" "}
              or restart <code className="font-mono">mcp-for-mcp serve</code>.
            </span>
          </div>
        )}

        <main
          id="main-content"
          tabIndex={-1}
          className="space-y-6 focus:outline-none"
        >
          {loading ? (
            <Card>
              <CardHeader>
                <Skeleton className="h-5 w-48" />
              </CardHeader>
              <CardContent className="space-y-3">
                <Skeleton className="h-24 w-full" />
                <Skeleton className="h-10 w-36" />
              </CardContent>
            </Card>
          ) : loadError || !settings ? (
            <Card>
              <CardHeader>
                <CardTitle>Unable to load setup</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-status-failed">
                  {loadError ?? "Settings payload was empty."}
                </p>
                <Button type="button" onClick={loadInitial}>
                  Retry
                </Button>
              </CardContent>
            </Card>
          ) : (
            <>
              {step === 1 && (
                <Step1Network
                  settings={settings}
                  authStatus={authStatus}
                  onSettingsUpdated={setSettings}
                  onPasswordSet={() =>
                    setAuthStatus((prev) =>
                      prev ? { ...prev, password_set: true } : prev
                    )
                  }
                  onDraftChange={setStep1Draft}
                  onNext={() => completeStepAndAdvance(1, 2)}
                />
              )}

              {step === 2 && (
                <Step2Servers
                  servers={servers}
                  onServersChanged={refreshServers}
                  onBack={() => setStep(1)}
                  onNext={() => completeStepAndAdvance(2, 3)}
                />
              )}

              {step === 3 && (
                <Step3ClientPulse
                  servers={servers}
                  settings={settings}
                  onDraftChange={setStep3Draft}
                  onBack={() => setStep(2)}
                  onFinish={() => completeAndExit(false)}
                  finishing={finishing}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
