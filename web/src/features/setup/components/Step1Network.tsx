import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Globe,
  Laptop,
  Lock,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import { buildBootstrapPrompt } from "@/lib/agentPrompts";
import { copyToClipboard } from "@/lib/clipboard";
import { extractHostFromUrl } from "@/lib/gatewayUrl";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input, Label } from "@/components/ui/field";
import { pushToast } from "@/components/ui/toast";
import type { AuthStatusResponse, SettingsResponseDTO } from "../types";

export interface Step1DraftSnapshot {
  mode: "local" | "lan";
  bindHost: string;
  bindPort: number;
  allowedHosts: string[];
}

interface Step1NetworkProps {
  settings: SettingsResponseDTO;
  authStatus: AuthStatusResponse | null;
  onSettingsUpdated: (next: SettingsResponseDTO) => void;
  onPasswordSet: () => void;
  onDraftChange?: (draft: Step1DraftSnapshot) => void;
  onNext: () => void;
}

export function Step1Network({
  settings,
  authStatus,
  onSettingsUpdated,
  onPasswordSet,
  onDraftChange,
  onNext,
}: Step1NetworkProps) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<"local" | "lan">(
    settings.lan_mode_enabled ? "lan" : "local"
  );
  const [bindHost, setBindHost] = useState(
    settings.bind_host || (settings.lan_mode_enabled ? "0.0.0.0" : "127.0.0.1")
  );
  const [bindPortText, setBindPortText] = useState(String(settings.bind_port));
  const [allowedHostsText, setAllowedHostsText] = useState(
    (settings.allowed_hosts ?? []).join(", ")
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const passwordAlreadySet = Boolean(
    authStatus?.password_set ?? settings.network_info.password_set
  );
  const [setLocalPassword, setSetLocalPassword] = useState(false);
  const [changePassword, setChangePassword] = useState(!passwordAlreadySet);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const localRadioRef = useRef<HTMLButtonElement | null>(null);
  const lanRadioRef = useRef<HTMLButtonElement | null>(null);

  const selectMode = (next: "local" | "lan") => {
    setMode(next);
    if (next === "local") {
      setBindHost("127.0.0.1");
    } else {
      setBindHost((prev) => (prev === "127.0.0.1" ? "0.0.0.0" : prev));
    }
    setValidationError(null);
  };

  const handleModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    let next: "local" | "lan" | null = null;
    if (
      event.key === "ArrowRight" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowUp"
    ) {
      next = mode === "local" ? "lan" : "local";
    } else if (event.key === "Home") {
      next = "local";
    } else if (event.key === "End") {
      next = "lan";
    }
    if (!next) return;
    event.preventDefault();
    selectMode(next);
    (next === "local" ? localRadioRef : lanRadioRef).current?.focus();
  };

  const trimmedPort = bindPortText.trim();
  const parsedPort = trimmedPort === "" ? Number.NaN : Number(trimmedPort);
  const isValidPort =
    /^\d+$/.test(trimmedPort) &&
    Number.isInteger(parsedPort) &&
    parsedPort >= 1 &&
    parsedPort <= 65535;
  const effectivePort = isValidPort ? parsedPort : settings.bind_port;
  const parsedAllowedHosts = allowedHostsText
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);

  useEffect(() => {
    onDraftChange?.({
      mode,
      bindHost: mode === "lan" ? bindHost.trim() || "0.0.0.0" : "127.0.0.1",
      bindPort: effectivePort,
      allowedHosts: parsedAllowedHosts,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, bindHost, effectivePort, allowedHostsText]);

  const tlsEnabled =
    settings.tls_enabled || settings.network_info.effective_scheme === "https";
  const restartRequired = settings.network_info.restart_required;
  const candidateUrls = settings.network_info.candidate_urls ?? [];
  const lanCandidates = candidateUrls.filter((c) => c.kind !== "loopback");

  const showPasswordEditor =
    mode === "lan"
      ? !passwordAlreadySet || changePassword
      : setLocalPassword && (!passwordAlreadySet || changePassword);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (!isValidPort) {
      setValidationError("Bind port must be a whole number between 1 and 65535.");
      return;
    }

    const isLan = mode === "lan";
    const wantsPasswordUpdate = showPasswordEditor;

    if (wantsPasswordUpdate) {
      if (passwordAlreadySet && !currentPassword) {
        setValidationError(
          "Current admin password is required to change the password."
        );
        return;
      }
      if (newPassword.trim().length < 8) {
        setValidationError(
          isLan
            ? "An admin password of at least 8 characters is required when LAN mode is enabled."
            : "Admin password must be at least 8 characters."
        );
        return;
      }
      if (newPassword !== confirmPassword) {
        setValidationError("Password confirmation does not match.");
        return;
      }
    }

    const nextBindHost = isLan
      ? bindHost.trim() || "0.0.0.0"
      : "127.0.0.1";

    setSubmitting(true);
    try {
      if (wantsPasswordUpdate) {
        await api.post("/api/v1/auth/password", {
          ...(passwordAlreadySet ? { current_password: currentPassword } : {}),
          new_password: newPassword,
          revoke_other_sessions: true,
        });
        setCurrentPassword("");
        setNewPassword("");
        setConfirmPassword("");
        setChangePassword(false);
        setSetLocalPassword(false);
        onPasswordSet();
        pushToast("Admin password saved");
      }

      const updated = await api.patch<SettingsResponseDTO>("/api/v1/settings", {
        lan_mode_enabled: isLan,
        bind_host: nextBindHost,
        bind_port: parsedPort,
        allowed_hosts: parsedAllowedHosts,
      });
      onSettingsUpdated(updated);
      void queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      if (updated.network_info.restart_required) {
        pushToast("Settings saved — restart the gateway to apply network changes");
      }
      onNext();
    } catch (err) {
      const message =
        err instanceof ApiClientError
          ? err.message
          : "Failed to save network settings.";
      setValidationError(message);
      pushToast(message, "destructive");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card>
      <CardHeader className="border-b border-border/60">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Step 1: Network and security</CardTitle>
            <CardDescription className="mt-1">
              Choose whether the gateway listens only on this machine or across your local network.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={tlsEnabled ? "healthy" : "degraded"} data-testid="tls-badge">
              {tlsEnabled ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" />
                  TLS enabled (HTTPS)
                </>
              ) : (
                <>
                  <ShieldAlert className="h-3.5 w-3.5" />
                  Plain HTTP (no TLS)
                </>
              )}
            </Badge>
            <AgentPromptButton
              label="Copy network & install prompt"
              modalTitle="Install and configure network with AI"
              modalDescription="Minimal prompt seeded with your Step 1 settings as starting context. Your AI agent will confirm choices and ask questions before making changes."
              showBootstrapModes
              initialBootstrapMode="install-local"
              candidateGatewayUrls={candidateUrls}
              authRequired={passwordAlreadySet || mode === "lan"}
              initialOptions={{
                lanMode: mode === "lan",
                bindPort: effectivePort,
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
                        bindHost.trim().toLowerCase()
                      ) || !bindHost.trim()
                      ? "0.0.0.0"
                      : bindHost.trim()
                    : "127.0.0.1",
                  bindPort: ctx.bindPort,
                  allowedHosts: parsedAllowedHosts,
                  allowedOrigins: settings.allowed_origins,
                  tlsEnabled,
                  passwordSet: passwordAlreadySet,
                  candidateUrls: candidateUrls.map((c) => c.url),
                  clientIds: ctx.clientIds,
                  grantAll: ctx.grantAll,
                  serverName: ctx.serverName || null,
                  machineSlug: ctx.machineSlug || null,
                  agentSlug: ctx.agentSlug || null,
                })
              }
            />
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-5">
        <form onSubmit={handleSubmit} className="space-y-6" noValidate>
          {restartRequired && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3.5 py-2.5 text-xs text-foreground"
            >
              <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-degraded" />
              <div className="space-y-1">
                <p className="font-semibold">Gateway restart required</p>
                <p className="text-muted-foreground">
                  Saved network settings differ from the running process (
                  <code className="font-mono text-foreground">
                    {settings.network_info.effective_scheme}://
                    {settings.network_info.effective_bind_host}:
                    {settings.network_info.effective_bind_port}
                  </code>
                  ). Run{" "}
                  <code className="font-mono text-foreground">
                    mcp-for-mcp setup --refresh-service
                  </code>{" "}
                  or restart{" "}
                  <code className="font-mono text-foreground">
                    mcp-for-mcp serve
                  </code>
                  .
                </p>
              </div>
            </div>
          )}

          <div
            role="radiogroup"
            aria-label="Network exposure mode"
            className="grid gap-3 sm:grid-cols-2"
          >
            <button
              ref={localRadioRef}
              type="button"
              role="radio"
              aria-checked={mode === "local"}
              tabIndex={mode === "local" ? 0 : -1}
              onClick={() => selectMode("local")}
              onKeyDown={handleModeKeyDown}
              className={cn(
                "flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mode === "local"
                  ? "border-primary bg-accent/50"
                  : "border-border bg-card hover:bg-muted/50"
              )}
            >
              <div className="flex w-full items-center justify-between">
                <span className="flex items-center gap-2 text-sm font-semibold">
                  <Laptop className="h-4 w-4 text-primary" />
                  Local only
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  127.0.0.1:{effectivePort}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Listen only on this computer. Only agents on this computer can connect, and no password is needed.
              </p>
            </button>

            <button
              ref={lanRadioRef}
              type="button"
              role="radio"
              aria-checked={mode === "lan"}
              tabIndex={mode === "lan" ? 0 : -1}
              onClick={() => selectMode("lan")}
              onKeyDown={handleModeKeyDown}
              className={cn(
                "flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mode === "lan"
                  ? "border-primary bg-accent/50"
                  : "border-border bg-card hover:bg-muted/50"
              )}
            >
              <div className="flex w-full items-center justify-between">
                <span className="flex items-center gap-2 text-sm font-semibold">
                  <Globe className="h-4 w-4 text-primary" />
                  LAN (all interfaces)
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {(bindHost === "127.0.0.1" ? "0.0.0.0" : bindHost) || "0.0.0.0"}:{effectivePort}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Let other machines on your network connect. Requires an admin password.
              </p>
            </button>
          </div>

          {!tlsEnabled && (
            <div className="rounded-md border border-status-degraded/30 bg-status-degraded/10 px-3.5 py-2.5 text-xs text-foreground">
              <span className="font-medium">Connection is not encrypted.</span> The gateway is
              serving plain <span className="font-mono">http://</span>. Use a reverse proxy or
              configure TLS certificates in{" "}
              <Link to="/settings/network" className="font-medium underline">
                Settings → Network
              </Link>{" "}
              before exposing it to untrusted networks.
            </div>
          )}

          {mode === "local" && (
            <div className="rounded-lg border border-border bg-muted/20 px-4 py-3">
              <button
                type="button"
                aria-expanded={setLocalPassword}
                onClick={() => setSetLocalPassword((prev) => !prev)}
                className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground"
              >
                <span className="inline-flex items-center gap-2">
                  <Lock className="h-3.5 w-3.5 text-primary" />
                  Set an admin password (recommended if using a reverse proxy like Tailscale Serve or Caddy)
                </span>
                {setLocalPassword ? (
                  <ChevronUp className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                )}
              </button>
              {setLocalPassword && (
                <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                  {passwordAlreadySet && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">
                        Admin password is already configured.
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setChangePassword((prev) => !prev)}
                      >
                        {changePassword ? "Keep existing" : "Change password"}
                      </Button>
                    </div>
                  )}
                  {showPasswordEditor && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      {passwordAlreadySet && (
                        <div className="space-y-1.5 sm:col-span-2">
                          <Label htmlFor="wizard-current-password">
                            Current admin password
                          </Label>
                          <Input
                            id="wizard-current-password"
                            type="password"
                            autoComplete="current-password"
                            value={currentPassword}
                            onChange={(e) => setCurrentPassword(e.target.value)}
                            placeholder="Enter current password"
                            required
                          />
                        </div>
                      )}
                      <div className="space-y-1.5">
                        <Label htmlFor="wizard-admin-password">
                          Admin password (min 8 characters)
                        </Label>
                        <Input
                          id="wizard-admin-password"
                          type="password"
                          autoComplete="new-password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          placeholder="At least 8 characters"
                          required
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="wizard-admin-password-confirm">
                          Confirm admin password
                        </Label>
                        <Input
                          id="wizard-admin-password-confirm"
                          type="password"
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="Re-enter password"
                          required
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {mode === "lan" && (
            <div className="space-y-5 rounded-lg border border-border bg-muted/30 p-4">
              <div className="space-y-2">
                <div className="space-y-0.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Detected LAN addresses
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Includes LAN, Tailscale, VPN, and other detected interfaces. Copy a URL or use an address as your bind host.
                  </p>
                </div>
                {lanCandidates.length > 0 ? (
                  <ul className="space-y-1.5">
                    {lanCandidates.map((candidate) => {
                      const candidateHost = extractHostFromUrl(candidate.url);
                      return (
                        <li
                          key={candidate.url}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <Badge variant="outline" className="font-mono text-xs">
                              {candidate.kind}
                            </Badge>
                            <span className="font-medium">{candidate.label}</span>
                            <code className="break-all font-mono text-xs text-primary">
                              {candidate.url}
                            </code>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Copy ${candidate.label} URL`}
                              onClick={() =>
                                void copyToClipboard(candidate.url, {
                                  label: candidate.label,
                                })
                              }
                            >
                              <Copy className="h-3 w-3" />
                              Copy
                            </Button>
                            {candidateHost && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                aria-label={`Use ${candidate.label} as bind address`}
                                onClick={() => {
                                  setMode("lan");
                                  setBindHost(candidateHost);
                                  setAdvancedOpen(true);
                                  setValidationError(null);
                                  pushToast(`Bind address set to ${candidateHost}`);
                                }}
                              >
                                Use as bind address
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Listening on{" "}
                    <code className="font-mono">
                      {settings.network_info.effective_scheme}://0.0.0.0:
                      {settings.network_info.effective_bind_port}
                    </code>
                    {settings.network_info.detected_mdns_host
                      ? ` (mDNS: ${settings.network_info.detected_mdns_host})`
                      : ""}
                    . You can also set a custom bind host under Advanced network for Tailscale, VPN, or other interfaces.
                  </p>
                )}
              </div>

              <div className="space-y-3 border-t border-border/60 pt-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Lock className="h-4 w-4 text-primary" />
                    <span className="text-sm font-medium">
                      Admin password {passwordAlreadySet ? "(configured)" : "(required for LAN)"}
                    </span>
                  </div>
                  {passwordAlreadySet && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setChangePassword((prev) => !prev)}
                    >
                      {changePassword ? "Keep existing" : "Change password"}
                    </Button>
                  )}
                </div>

                {showPasswordEditor && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {passwordAlreadySet && (
                      <div className="space-y-1.5 sm:col-span-2">
                        <Label htmlFor="wizard-current-password">
                          Current admin password
                        </Label>
                        <Input
                          id="wizard-current-password"
                          type="password"
                          autoComplete="current-password"
                          value={currentPassword}
                          onChange={(e) => setCurrentPassword(e.target.value)}
                          placeholder="Enter current password"
                          required
                        />
                      </div>
                    )}
                    <div className="space-y-1.5">
                      <Label htmlFor="wizard-admin-password">
                        Admin password (min 8 characters)
                      </Label>
                      <Input
                        id="wizard-admin-password"
                        type="password"
                        autoComplete="new-password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="At least 8 characters"
                        required={!passwordAlreadySet}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="wizard-admin-password-confirm">
                        Confirm admin password
                      </Label>
                      <Input
                        id="wizard-admin-password-confirm"
                        type="password"
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Re-enter password"
                        required={!passwordAlreadySet}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="rounded-lg border border-border bg-muted/15">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-foreground"
            >
              <span>Advanced network (port, bind host, allowed hosts, TLS)</span>
              {advancedOpen ? (
                <ChevronUp className="h-4 w-4 text-muted-foreground" />
              ) : (
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              )}
            </button>
            {advancedOpen && (
              <div className="grid gap-3 border-t border-border/60 p-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="wizard-bind-port">Bind port</Label>
                  <Input
                    id="wizard-bind-port"
                    type="number"
                    min={1}
                    max={65535}
                    step={1}
                    mono
                    value={bindPortText}
                    onChange={(e) => setBindPortText(e.target.value)}
                  />
                </div>
                {mode === "lan" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="wizard-bind-host">Bind host</Label>
                    <Input
                      id="wizard-bind-host"
                      mono
                      value={bindHost}
                      onChange={(e) => setBindHost(e.target.value)}
                      placeholder="0.0.0.0"
                    />
                  </div>
                )}
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="wizard-allowed-hosts">
                    Allowed hosts (optional, comma-separated)
                  </Label>
                  <Input
                    id="wizard-allowed-hosts"
                    mono
                    value={allowedHostsText}
                    onChange={(e) => setAllowedHostsText(e.target.value)}
                    placeholder="gateway.local, my-box.ts.net"
                  />
                  <p className="text-xs text-muted-foreground">
                    Add Tailscale/Caddy hostnames here. For TLS cert/key paths, visit{" "}
                    <Link to="/settings/network" className="underline">
                      Settings → Network
                    </Link>
                    .
                  </p>
                </div>
              </div>
            )}
          </div>

          {validationError && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-status-failed"
            >
              {validationError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="submit" disabled={submitting}>
              {submitting ? "Saving…" : "Save and continue"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
