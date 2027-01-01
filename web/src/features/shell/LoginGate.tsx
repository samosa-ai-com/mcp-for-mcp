import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Eye, EyeOff, Lock, ShieldAlert } from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/field";
import { ThemeButton } from "@/components/ui/theme-button";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { useMediaQuery } from "@/lib/useMediaQuery";

type AdminLoginRequest = ApiSchemas["AdminLoginRequest"];
type AdminLoginResponse = ApiSchemas["AdminLoginResponse"];

export interface LoginGateProps {
  lanModeEnabled: boolean;
  onSuccess: () => void;
}

export function LoginGate({ lanModeEnabled, onSuccess }: LoginGateProps) {
  const hasFinePointer = useMediaQuery("(pointer: fine)", false);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isRateLimited, setIsRateLimited] = useState(false);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null);

  useEffect(() => {
    if (!isRateLimited || retryAfterSeconds === null) return;
    if (retryAfterSeconds <= 0) {
      setIsRateLimited(false);
      setRetryAfterSeconds(null);
      setErrorMessage(null);
      return;
    }
    const timer = window.setInterval(() => {
      setRetryAfterSeconds((prev) => {
        if (prev === null || prev <= 1) {
          setIsRateLimited(false);
          setErrorMessage(null);
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRateLimited, retryAfterSeconds]);

  const displayedError =
    isRateLimited && retryAfterSeconds !== null
      ? `Too many failed attempts. Try again in ${retryAfterSeconds}s.`
      : errorMessage;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password.trim() || submitting || isRateLimited) return;

    setSubmitting(true);
    setErrorMessage(null);
    setIsRateLimited(false);
    setRetryAfterSeconds(null);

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
          if (
            typeof retryAfter === "number" &&
            Number.isFinite(retryAfter) &&
            retryAfter > 0
          ) {
            const seconds = Math.ceil(retryAfter);
            setRetryAfterSeconds(seconds);
            setErrorMessage(
              `Too many failed attempts. Try again in ${seconds}s.`
            );
          } else {
            setRetryAfterSeconds(null);
            setErrorMessage(
              err.message ||
                "Too many failed login attempts. Please wait before retrying."
            );
          }
        } else if (err.isUnauthenticated || err.status === 401) {
          setErrorMessage("Incorrect admin password. Try again.");
        } else {
          setErrorMessage(err.message || "Could not sign in.");
        }
      } else {
        setErrorMessage("Could not reach the gateway.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-12 text-foreground">
      <div className="fixed right-4 top-4">
        <ThemeButton />
      </div>

      <main className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-border bg-card shadow-xs">
            <BrandMark className="h-6 w-6" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">MCP for MCP</h1>
          <p className="text-sm text-muted-foreground">
            Sign in to manage your gateway
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Lock className="h-4 w-4 text-primary" aria-hidden="true" />
              <span>Sign in</span>
            </CardTitle>
            <CardDescription>
              {lanModeEnabled
                ? "LAN mode is active. Enter the gateway admin password to manage servers, tokens, and access rules."
                : "Enter your gateway admin password to continue."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="admin-password" className="block">
                  Admin password
                </Label>
                <div className="relative">
                  <Input
                    id="admin-password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    autoFocus={hasFinePointer}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter admin password"
                    disabled={submitting}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    disabled={submitting}
                    className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              {displayedError && (
                <div
                  role="alert"
                  className={
                    isRateLimited
                      ? "flex items-start gap-2 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3 py-2 text-xs text-status-degraded"
                      : "flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
                  }
                >
                  {isRateLimited ? (
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{displayedError}</span>
                </div>
              )}

              <Button
                type="submit"
                className="w-full"
                disabled={submitting || isRateLimited || !password.trim()}
              >
                {submitting
                  ? "Signing in…"
                  : isRateLimited
                    ? retryAfterSeconds !== null
                      ? `Try again in ${retryAfterSeconds}s`
                      : "Rate limited"
                    : "Sign in"}
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
