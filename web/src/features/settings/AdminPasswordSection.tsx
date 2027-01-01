import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox, Input, Label } from "@/components/ui/field";
import { pushToast } from "@/components/ui/toast";
import { useSettingsDraftState } from "./draft";
import {
  formatErrorMessage,
  type AdminPasswordClearRequest,
  type AdminPasswordClearResponse,
  type AdminPasswordSetRequest,
  type AdminPasswordSetResponse,
  type AuthStatusResponse,
  type SettingsResponseDTO,
} from "./utils";

function isLoopbackHost(host?: string | null): boolean {
  if (!host) return true;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

export function AdminPasswordSection() {
  const queryClient = useQueryClient();

  // Keep plaintext passwords strictly in local component state so they clear on tab switch.
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOtherSessions, setRevokeOtherSessions] = useSettingsDraftState(
    "password.revokeOthers",
    true
  );
  const [clearCurrentPassword, setClearCurrentPassword] = useState("");
  const [setError, setSetError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);

  const authStatusQuery = useQuery({
    queryKey: ["auth", "status"],
    queryFn: () => api.get<AuthStatusResponse>("/api/v1/auth/status"),
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<SettingsResponseDTO>("/api/v1/settings"),
    retry: false,
  });

  const setPasswordMutation = useMutation({
    mutationFn: (payload: AdminPasswordSetRequest) =>
      api.post<AdminPasswordSetResponse>("/api/v1/auth/password", payload),
    onSuccess: () => {
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSetError(null);
      void queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      pushToast("Admin password updated");
    },
    onError: (err) => {
      setSetError(formatErrorMessage(err, "Failed to update admin password."));
    },
  });

  const clearPasswordMutation = useMutation({
    mutationFn: (payload: AdminPasswordClearRequest) =>
      api.post<AdminPasswordClearResponse>(
        "/api/v1/auth/password/clear",
        payload
      ),
    onSuccess: () => {
      setClearCurrentPassword("");
      setClearError(null);
      void queryClient.invalidateQueries({ queryKey: ["auth", "status"] });
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      pushToast("Admin password cleared");
    },
    onError: (err) => {
      setClearError(formatErrorMessage(err, "Failed to clear admin password."));
    },
  });

  const passwordSet = authStatusQuery.data?.password_set ?? false;
  const lanModeEnabled = authStatusQuery.data?.lan_mode_enabled ?? false;
  const effectiveBindHost =
    settingsQuery.data?.network_info?.effective_bind_host;
  const settingsUnavailable =
    settingsQuery.isPending || settingsQuery.isError || !settingsQuery.data;
  const boundNonLoopback =
    !settingsUnavailable && !isLoopbackHost(effectiveBindHost);
  const removePasswordBlocked =
    lanModeEnabled || settingsUnavailable || boundNonLoopback;

  const handleSetSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setSetError("New password must be at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setSetError("New password and confirmation do not match.");
      return;
    }
    if (passwordSet && !currentPassword) {
      setSetError("Current password is required to change the password.");
      return;
    }
    setSetError(null);
    setPasswordMutation.mutate({
      current_password: passwordSet ? currentPassword : null,
      new_password: newPassword,
      revoke_other_sessions: revokeOtherSessions,
    });
  };

  const handleClearSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clearCurrentPassword) {
      setClearError("Current password is required to clear admin password.");
      return;
    }
    setClearError(null);
    clearPasswordMutation.mutate({
      current_password: clearCurrentPassword,
    });
  };

  return (
    <Card className="min-w-0">
      <div className="space-y-6 p-4 md:p-6">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight">
              Admin password
            </h2>
            {passwordSet ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-healthy"
                  aria-hidden="true"
                />
                <span>Password set</span>
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                No password, this computer only
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Protect the gateway UI and Admin API. Required when LAN mode is
            enabled.
          </p>
        </div>

        <form
          onSubmit={handleSetSubmit}
          className="max-w-[40rem] space-y-3"
        >
          <h3 className="text-sm font-medium">
            {passwordSet ? "Change admin password" : "Set admin password"}
          </h3>

          {passwordSet && (
            <div className="space-y-1">
              <Label htmlFor="admin-current-password">Current password</Label>
              <Input
                id="admin-current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="admin-new-password">
              New password (min 8 characters)
            </Label>
            <Input
              id="admin-new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="admin-confirm-password">
              Confirm new password
            </Label>
            <Input
              id="admin-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </div>

          <Label className="flex min-h-10 items-center gap-2 sm:min-h-0">
            <Checkbox
              checked={revokeOtherSessions}
              onChange={(e) => setRevokeOtherSessions(e.target.checked)}
            />
            Revoke other active admin sessions
          </Label>

          {setError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
            >
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span>{setError}</span>
            </div>
          )}

          <Button
            type="submit"
            size="sm"
            disabled={setPasswordMutation.isPending}
          >
            {setPasswordMutation.isPending
              ? "Updating…"
              : passwordSet
                ? "Update password"
                : "Set password"}
          </Button>
        </form>

        {passwordSet && (
          <form
            onSubmit={handleClearSubmit}
            className="max-w-[40rem] space-y-3 border-t border-border pt-6"
          >
            <h3 className="text-sm font-medium">Remove admin password</h3>
            <p className="text-xs text-muted-foreground">
              {lanModeEnabled
                ? "Removing the password is blocked while LAN mode is enabled."
                : settingsQuery.isError
                  ? "Unable to verify active bind host; retry loading settings before removing the admin password."
                  : settingsQuery.isPending || !settingsQuery.data
                    ? "Checking active bind host…"
                    : boundNonLoopback
                      ? `Removing the password is blocked while the gateway is bound to non-loopback host ${effectiveBindHost}. Switch to 127.0.0.1 and restart first.`
                      : "Remove the password and allow only this computer."}
            </p>

            <div className="space-y-1">
              <Label htmlFor="admin-clear-password">Current password</Label>
              <Input
                id="admin-clear-password"
                type="password"
                autoComplete="current-password"
                disabled={removePasswordBlocked}
                value={clearCurrentPassword}
                onChange={(e) => setClearCurrentPassword(e.target.value)}
              />
            </div>

            {clearError && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>{clearError}</span>
              </div>
            )}

            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={removePasswordBlocked || clearPasswordMutation.isPending}
            >
              {clearPasswordMutation.isPending
                ? "Removing…"
                : "Remove password"}
            </Button>
          </form>
        )}
      </div>
    </Card>
  );
}
