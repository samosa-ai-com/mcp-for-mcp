import { useState, type FormEvent } from "react";
import { AlertTriangle, Lock, Moon, ShieldAlert, Sun } from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { useTheme } from "@/lib/theme";

type AdminLoginRequest = ApiSchemas["AdminLoginRequest"];
type AdminLoginResponse = ApiSchemas["AdminLoginResponse"];

export interface LoginGateProps {
  lanModeEnabled: boolean;
  onSuccess: () => void;
}

export function LoginGate({ lanModeEnabled, onSuccess }: LoginGateProps) {
  const { theme, toggleTheme } = useTheme();
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isRateLimited, setIsRateLimited] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password.trim() || submitting) return;

    setSubmitting(true);
    setErrorMessage(null);
    setIsRateLimited(false);

    try {
      const payload: AdminLoginRequest = {
        password,
        label: "browser",
      };
      await api.post<AdminLoginResponse>("/api/v1/auth/login", payload);
      setPassword("");
      onSuccess();
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.status === 429 || err.code === "RATE_LIMITED") {
          setIsRateLimited(true);
          const retryAfter = err.details?.retry_after_s;
          setErrorMessage(
            typeof retryAfter === "number"
              ? `Too many failed attempts. Try again in ${retryAfter}s.`
              : err.message || "Too many failed login attempts. Please wait before retrying."
          );
        } else if (err.isUnauthenticated || err.status === 401) {
          setErrorMessage("Invalid admin password. Please try again.");
        } else {
          setErrorMessage(err.message || "Authentication failed.");
        }
      } else {
        setErrorMessage("Unable to reach gateway authentication endpoint.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-12 text-foreground">
      <div className="fixed right-4 top-4">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={toggleTheme}
          aria-label="Toggle theme"
        >
          {theme === "dark" ? (
            <Sun className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Moon className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </div>

      <main className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-card shadow-xs">
            <BrandMark className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">MCP for MCP</h1>
          <p className="text-sm text-muted-foreground">
            Control plane authentication required
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Lock className="h-4 w-4 text-primary" aria-hidden="true" />
              <span>Admin Sign In</span>
            </CardTitle>
            <CardDescription>
              {lanModeEnabled
                ? "LAN mode is active. Enter the gateway admin password to manage upstreams, tokens, and policies."
                : "Enter your gateway admin password to unlock the control plane."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="admin-password"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  Admin Password
                </label>
                <input
                  id="admin-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter admin password"
                  disabled={submitting}
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                />
              </div>

              {errorMessage && (
                <div
                  role="alert"
                  className={
                    isRateLimited
                      ? "flex items-start gap-2 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3 py-2 text-xs text-status-degraded"
                      : "flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  }
                >
                  {isRateLimited ? (
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{errorMessage}</span>
                </div>
              )}

              <Button
                type="submit"
                className="w-full"
                disabled={submitting || !password.trim()}
              >
                {submitting ? "Signing in..." : "Sign In"}
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
