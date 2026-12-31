import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, ShieldAlert } from "lucide-react";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { pushToast } from "@/components/ui/toast";
import {
  formatErrorMessage,
  type AdminPasswordClearRequest,
  type AdminPasswordClearResponse,
  type AdminPasswordSetRequest,
  type AdminPasswordSetResponse,
  type AuthStatusResponse,
} from "./utils";

export function AdminPasswordSection() {
  const queryClient = useQueryClient();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true);
  const [clearCurrentPassword, setClearCurrentPassword] = useState("");
  const [setError, setSetError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);

  const authStatusQuery = useQuery({
    queryKey: ["auth-status"],
    queryFn: () => api.get<AuthStatusResponse>("/api/v1/auth/status"),
  });

  const setPasswordMutation = useMutation({
    mutationFn: (payload: AdminPasswordSetRequest) =>
      api.post<AdminPasswordSetResponse>("/api/v1/auth/password", payload),
    onSuccess: () => {
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSetError(null);
      void queryClient.invalidateQueries({ queryKey: ["auth-status"] });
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
      void queryClient.invalidateQueries({ queryKey: ["auth-status"] });
      pushToast("Admin password cleared");
    },
    onError: (err) => {
      setClearError(formatErrorMessage(err, "Failed to clear admin password."));
    },
  });

  const passwordSet = authStatusQuery.data?.password_set ?? false;
  const lanModeEnabled = authStatusQuery.data?.lan_mode_enabled ?? false;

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
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground">
              <Lock className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <CardTitle className="text-base">Admin Password</CardTitle>
                <Badge variant={passwordSet ? "healthy" : "outline"}>
                  {passwordSet ? "Password Set" : "Loopback Unlocked"}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                Protect the Control Plane UI &amp; Admin API. Mandatory when LAN
                mode is enabled.
              </p>
            </div>
          </div>
        </div>
      </CardHeader>

      <CardContent className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <form
          onSubmit={handleSetSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
        >
          <h3 className="text-sm font-medium">
            {passwordSet ? "Change Admin Password" : "Set Admin Password"}
          </h3>

          {passwordSet && (
            <div className="space-y-1">
              <label
                htmlFor="admin-current-password"
                className="text-xs font-medium text-muted-foreground"
              >
                Current Password
              </label>
              <input
                id="admin-current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          )}

          <div className="space-y-1">
            <label
              htmlFor="admin-new-password"
              className="text-xs font-medium text-muted-foreground"
            >
              New Password (min 8 characters)
            </label>
            <input
              id="admin-new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="admin-confirm-password"
              className="text-xs font-medium text-muted-foreground"
            >
              Confirm New Password
            </label>
            <input
              id="admin-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={revokeOtherSessions}
              onChange={(e) => setRevokeOtherSessions(e.target.checked)}
              className="rounded-sm border-border"
            />
            Revoke other active admin sessions
          </label>

          {setError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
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
                ? "Update Password"
                : "Set Password"}
          </Button>
        </form>

        <form
          onSubmit={handleClearSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
        >
          <h3 className="text-sm font-medium">Clear Admin Password</h3>
          <p className="text-xs text-muted-foreground">
            {lanModeEnabled
              ? "Clearing the password is blocked while LAN mode is enabled."
              : "Revert to loopback-only unlocked mode on localhost."}
          </p>

          <div className="space-y-1">
            <label
              htmlFor="admin-clear-password"
              className="text-xs font-medium text-muted-foreground"
            >
              Current Password
            </label>
            <input
              id="admin-clear-password"
              type="password"
              autoComplete="current-password"
              disabled={!passwordSet || lanModeEnabled}
              value={clearCurrentPassword}
              onChange={(e) => setClearCurrentPassword(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs text-foreground disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          {clearError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span>{clearError}</span>
            </div>
          )}

          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={
              !passwordSet || lanModeEnabled || clearPasswordMutation.isPending
            }
          >
            {clearPasswordMutation.isPending
              ? "Clearing…"
              : "Clear Password"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
