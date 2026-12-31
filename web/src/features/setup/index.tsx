import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Bot, Check, SkipForward } from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import { buildBootstrapPrompt } from "@/lib/agentPrompts";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { BrandMark } from "@/components/brand/BrandMark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { Step1Network } from "./components/Step1Network";
import { Step2Servers } from "./components/Step2Servers";
import { Step3ClientPulse } from "./components/Step3ClientPulse";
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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [settings, setSettings] = useState<SettingsResponseDTO | null>(null);
  const [servers, setServers] = useState<UpstreamServerDTO[]>([]);
  const [finishing, setFinishing] = useState(false);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [authRes, settingsRes, serversRes] = await Promise.all([
        api.get<AuthStatusResponse>("/api/v1/auth/status"),
        api.get<SettingsResponseDTO>("/api/v1/settings"),
        api
          .get<UpstreamServerListResponse>("/api/v1/servers")
          .catch(() => ({ items: [], total: 0 })),
      ]);
      setAuthStatus(authRes);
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
      pushToast(skipped ? "Setup skipped" : "Setup completed");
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

  const isFirstRun =
    authStatus?.setup_completed === false || settings?.setup_completed === false;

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
            <div className="flex items-center gap-2.5">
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
        </header>

        <nav aria-label="Setup steps" className="grid gap-2 sm:grid-cols-3">
          {STEPS.map((item) => {
            const isActive = step === item.step;
            const isDone = step > item.step;
            return (
              <button
                key={item.step}
                type="button"
                aria-current={isActive ? "step" : undefined}
                onClick={() => {
                  if (!loading && settings) setStep(item.step);
                }}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left text-xs transition-colors",
                  isActive
                    ? "border-primary bg-accent/60 text-foreground"
                    : isDone
                      ? "border-border bg-card text-foreground hover:bg-muted/50"
                      : "border-border bg-card/50 text-muted-foreground hover:bg-muted/40"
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

        <Card className="border-primary/25 bg-accent/25">
          <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-card text-primary">
                <Bot className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0 space-y-0.5">
                <h2 className="text-sm font-semibold text-foreground">
                  Install and connect with your AI agent
                </h2>
                <p className="text-xs text-muted-foreground">
                  Copy a guided prompt for Claude Code, Codex, Cursor, OpenCode,
                  or another agent to install this gateway and/or configure all
                  detected CLIs with <code className="font-mono">mcp-for-mcp onboard</code>.
                </p>
              </div>
            </div>
            <div className="shrink-0">
              <AgentPromptButton
                label="Open AI prompt"
                variant="default"
                modalTitle="Install and connect with your AI agent"
                modalDescription="Choose whether the agent should install a local gateway, connect to an existing gateway, or decide automatically."
                showBootstrapModes
                initialBootstrapMode="both"
                buildPrompt={({ gatewayUrl, adminPat, bootstrapMode }) =>
                  buildBootstrapPrompt({
                    gatewayUrl,
                    adminPat,
                    mode: bootstrapMode,
                  })
                }
              />
            </div>
          </CardContent>
        </Card>

        <main id="main-content" tabIndex={-1} className="space-y-6 focus:outline-none">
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
                onNext={() => setStep(2)}
              />
            )}

            {step === 2 && (
              <Step2Servers
                servers={servers}
                onServersChanged={refreshServers}
                onBack={() => setStep(1)}
                onNext={() => setStep(3)}
              />
            )}

            {step === 3 && (
              <Step3ClientPulse
                servers={servers}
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
