import { useState, type FormEvent } from "react";
import { Globe, Laptop, Lock, ShieldAlert, ShieldCheck } from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { pushToast } from "@/components/ui/toast";
import type { AuthStatusResponse, SettingsResponseDTO } from "../types";
import { Input, Label } from "@/components/ui/field";

interface Step1NetworkProps {
  settings: SettingsResponseDTO;
  authStatus: AuthStatusResponse | null;
  onSettingsUpdated: (next: SettingsResponseDTO) => void;
  onPasswordSet: () => void;
  onNext: () => void;
}

export function Step1Network({
  settings,
  authStatus,
  onSettingsUpdated,
  onPasswordSet,
  onNext,
}: Step1NetworkProps) {
  const [mode, setMode] = useState<"local" | "lan">(
    settings.lan_mode_enabled ? "lan" : "local"
  );
  const passwordAlreadySet = Boolean(
    authStatus?.password_set ?? settings.network_info.password_set
  );
  const [changePassword, setChangePassword] = useState(!passwordAlreadySet);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const tlsEnabled =
    settings.tls_enabled || settings.network_info.effective_scheme === "https";

  const candidateUrls = settings.network_info.candidate_urls ?? [];
  const lanCandidates = candidateUrls.filter((c) => c.kind !== "loopback");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    const isLan = mode === "lan";
    const needsPassword = isLan && (!passwordAlreadySet || changePassword);

    if (needsPassword) {
      if (newPassword.trim().length < 8) {
        setValidationError(
          "An admin password of at least 8 characters is required when LAN mode is enabled."
        );
        return;
      }
      if (newPassword !== confirmPassword) {
        setValidationError("Password confirmation does not match.");
        return;
      }
    }

    setSubmitting(true);
    try {
      if (needsPassword) {
        await api.post("/api/v1/auth/password", {
          new_password: newPassword,
          revoke_other_sessions: true,
        });
        onPasswordSet();
        pushToast("Admin password saved");
      }

      const updated = await api.patch<SettingsResponseDTO>("/api/v1/settings", {
        lan_mode_enabled: isLan,
        bind_host: isLan ? "0.0.0.0" : "127.0.0.1",
      });
      onSettingsUpdated(updated);
      onNext();
    } catch (err) {
      const message =
        err instanceof ApiClientError
          ? err.message
          : "Failed to save network configuration.";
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
            <CardTitle>Step 1 — Network Exposure &amp; Admin Security</CardTitle>
            <CardDescription className="mt-1">
              Choose whether the gateway listens only on this machine or across your local network.
            </CardDescription>
          </div>
          <Badge variant={tlsEnabled ? "healthy" : "degraded"} data-testid="tls-badge">
            {tlsEnabled ? (
              <>
                <ShieldCheck className="h-3.5 w-3.5" />
                TLS enabled (HTTPS)
              </>
            ) : (
              <>
                <ShieldAlert className="h-3.5 w-3.5" />
                Plain HTTP (No TLS)
              </>
            )}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="pt-5">
        <form onSubmit={handleSubmit} className="space-y-6" noValidate>
          <div
            role="radiogroup"
            aria-label="Network exposure mode"
            className="grid gap-3 sm:grid-cols-2"
          >
            <button
              type="button"
              role="radio"
              aria-checked={mode === "local"}
              onClick={() => {
                setMode("local");
                setValidationError(null);
              }}
              className={cn(
                "flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors",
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
                  127.0.0.1:{settings.bind_port}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Loopback-only binding. Only agents running on this host can connect; admin UI is unlocked locally.
              </p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={mode === "lan"}
              onClick={() => {
                setMode("lan");
                setValidationError(null);
              }}
              className={cn(
                "flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors",
                mode === "lan"
                  ? "border-primary bg-accent/50"
                  : "border-border bg-card hover:bg-muted/50"
              )}
            >
              <div className="flex w-full items-center justify-between">
                <span className="flex items-center gap-2 text-sm font-semibold">
                  <Globe className="h-4 w-4 text-primary" />
                  LAN (All interfaces)
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  0.0.0.0:{settings.bind_port}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Expose gateway to other machines on your LAN. Requires an admin password for the control UI.
              </p>
            </button>
          </div>

          {!tlsEnabled && (
            <div className="rounded-md border border-status-degraded/30 bg-status-degraded/10 px-3.5 py-2.5 text-xs text-foreground">
              <span className="font-medium">Honest TLS status:</span> Gateway is serving plain{" "}
              <span className="font-mono">http://</span>. Use a reverse proxy or configure TLS certificates in{" "}
              <span className="font-medium">Settings</span> before exposing over untrusted networks.
            </div>
          )}

          {mode === "lan" && (
            <div className="space-y-5 rounded-lg border border-border bg-muted/30 p-4">
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Detected LAN Candidate URLs
                </h3>
                {lanCandidates.length > 0 ? (
                  <ul className="space-y-1.5">
                    {lanCandidates.map((candidate) => (
                      <li
                        key={candidate.url}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2">
                          <Badge variant="outline" className="font-mono text-xs">
                            {candidate.kind}
                          </Badge>
                          <span className="font-medium">{candidate.label}</span>
                        </div>
                        <code className="font-mono text-xs text-primary">
                          {candidate.url}
                        </code>
                      </li>
                    ))}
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
                    .
                  </p>
                )}
              </div>

              <div className="space-y-3 border-t border-border/60 pt-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Lock className="h-4 w-4 text-primary" />
                    <span className="text-sm font-medium">
                      Admin Password {passwordAlreadySet ? "(Configured)" : "(Required for LAN)"}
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

                {(!passwordAlreadySet || changePassword) && (
                  <div className="grid gap-3 sm:grid-cols-2">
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

          {validationError && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
            >
              {validationError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="submit" disabled={submitting}>
              {submitting ? "Saving…" : "Save & Continue"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
