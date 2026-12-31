import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  Ban,
  Check,
  Copy,
  KeyRound,
  Plus,
  ShieldAlert,
  X,
} from "lucide-react";
import { api, type ApiSchemas } from "@/lib/api";
import { buildBootstrapPrompt } from "@/lib/agentPrompts";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  ADMIN_PATS_CHANGED_EVENT,
  AgentPromptButton,
} from "@/components/agent/AgentPromptModal";
import { formatErrorMessage } from "./utils";

type AdminPatListResponse = ApiSchemas["AdminPatListResponse"];
type AdminPatCreateRequest = ApiSchemas["AdminPatCreateRequest"];
type AdminPatCreateResponse = ApiSchemas["AdminPatCreateResponse"];
type AdminPatRevokeResponse = ApiSchemas["AdminPatRevokeResponse"];
type AdminSessionSummaryDTO = ApiSchemas["AdminSessionSummaryDTO"];

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toLocaleString();
}

export function AdminPatsSection() {
  const queryClient = useQueryClient();

  const [includeRevoked, setIncludeRevoked] = useState(false);
  const [label, setLabel] = useState("");
  const [ttlHoursInput, setTtlHoursInput] = useState("168");
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  // Strictly in-memory only — cleared when modal closes or unmounts.
  const [createdPat, setCreatedPat] = useState<AdminPatCreateResponse | null>(
    null
  );

  useEffect(() => {
    return () => {
      setCreatedPat(null);
    };
  }, []);

  useEffect(() => {
    function handleExternalChange() {
      void queryClient.invalidateQueries({ queryKey: ["admin-pats"] });
    }
    window.addEventListener(ADMIN_PATS_CHANGED_EVENT, handleExternalChange);
    return () => {
      window.removeEventListener(
        ADMIN_PATS_CHANGED_EVENT,
        handleExternalChange
      );
    };
  }, [queryClient]);

  const patsQuery = useQuery({
    queryKey: ["admin-pats", includeRevoked],
    queryFn: () =>
      api.get<AdminPatListResponse>("/api/v1/auth/pats", {
        query: { include_revoked: includeRevoked },
      }),
  });

  const createMutation = useMutation({
    mutationFn: (payload: AdminPatCreateRequest) =>
      api.post<AdminPatCreateResponse>("/api/v1/auth/pats", payload),
    onSuccess: (res) => {
      setLabel("");
      setFormError(null);
      setCreatedPat(res);
      void queryClient.invalidateQueries({ queryKey: ["admin-pats"] });
      pushToast(`Admin PAT "${res.pat.label}" created`);
    },
    onError: (err) => {
      setFormError(formatErrorMessage(err, "Failed to create admin PAT."));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (patId: string) =>
      api.delete<AdminPatRevokeResponse>(`/api/v1/auth/pats/${patId}`),
    onMutate: (patId) => {
      setRevokingId(patId);
    },
    onSuccess: () => {
      setConfirmRevokeId(null);
      void queryClient.invalidateQueries({ queryKey: ["admin-pats"] });
      pushToast("Admin PAT revoked");
    },
    onError: (err) => {
      pushToast(
        formatErrorMessage(err, "Failed to revoke admin PAT."),
        "destructive"
      );
    },
    onSettled: () => {
      setRevokingId(null);
    },
  });

  function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setFormError("Enter a label for this admin PAT.");
      return;
    }
    let ttlHours: number | null = null;
    const trimmedTtl = ttlHoursInput.trim();
    if (trimmedTtl) {
      const parsed = Number(trimmedTtl);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 87600) {
        setFormError("TTL hours must be a whole number between 1 and 87600.");
        return;
      }
      ttlHours = parsed;
    }
    setFormError(null);
    createMutation.mutate({
      label: trimmedLabel,
      ttl_hours: ttlHours,
    });
  }

  const pats: AdminSessionSummaryDTO[] = patsQuery.data?.items ?? [];

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-primary">
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <CardTitle className="text-base">
                Admin API Tokens (PATs)
              </CardTitle>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Agent &amp; CLI access tokens for automation and{" "}
                <code className="font-mono">mcp-for-mcp onboard</code>. PATs
                grant Admin API access to configure servers, machines, agents,
                tokens, and rules, and write secrets — secret values remain
                strictly unreadable.
              </p>
            </div>
          </div>

          <div className="shrink-0">
            <AgentPromptButton
              label="Agent setup prompt"
              modalTitle="Install & connect with your AI agent"
              modalDescription="Choose how your coding agent should install or connect to this gateway."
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
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        <form
          onSubmit={handleCreateSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12 sm:items-end">
            <div className="space-y-1 sm:col-span-6">
              <label
                htmlFor="admin-pat-label"
                className="text-xs font-medium text-muted-foreground"
              >
                Token Label
              </label>
              <input
                id="admin-pat-label"
                type="text"
                maxLength={64}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. cursor-onboarding or ci-bot"
                className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            <div className="space-y-1 sm:col-span-3">
              <label
                htmlFor="admin-pat-ttl"
                className="text-xs font-medium text-muted-foreground"
              >
                TTL Hours (optional)
              </label>
              <input
                id="admin-pat-ttl"
                type="number"
                min={1}
                max={87600}
                step={1}
                value={ttlHoursInput}
                onChange={(e) => setTtlHoursInput(e.target.value)}
                placeholder="No expiry"
                className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            <div className="sm:col-span-3">
              <Button
                type="submit"
                size="sm"
                className="h-9 w-full"
                disabled={createMutation.isPending}
              >
                <Plus className="h-3.5 w-3.5" />
                {createMutation.isPending ? "Creating…" : "Create PAT"}
              </Button>
            </div>
          </div>

          {formError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span>{formError}</span>
            </div>
          )}
        </form>

        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Issued Admin PATs ({pats.length})
          </h3>
          <label className="inline-flex min-h-10 cursor-pointer items-center gap-2 text-xs text-muted-foreground sm:min-h-0">
            <input
              type="checkbox"
              checked={includeRevoked}
              onChange={(e) => setIncludeRevoked(e.target.checked)}
              className="rounded-sm border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            Show revoked
          </label>
        </div>

        {patsQuery.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : patsQuery.isError ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>
                {formatErrorMessage(
                  patsQuery.error,
                  "Failed to load admin PATs."
                )}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void patsQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : pats.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
            No {includeRevoked ? "" : "active "}admin PATs issued yet.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Label</th>
                  <th className="px-3 py-2 font-medium">Prefix</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Last Used</th>
                  <th className="px-3 py-2 font-medium">Expires</th>
                  <th className="px-3 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {pats.map((pat) => {
                  const isActive = pat.status === "active";
                  return (
                    <tr key={pat.id}>
                      <td className="px-3 py-2.5 font-medium text-foreground">
                        {pat.label}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-muted-foreground">
                        {pat.token_prefix}
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge
                          variant={
                            pat.status === "active"
                              ? "healthy"
                              : pat.status === "expired"
                                ? "degraded"
                                : "failed"
                          }
                        >
                          {pat.status}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-muted-foreground">
                        {formatTimestamp(pat.last_used_at)}
                      </td>
                      <td className="px-3 py-2.5 text-muted-foreground">
                        {pat.expires_at ? formatTimestamp(pat.expires_at) : "Never"}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {isActive ? (
                          confirmRevokeId === pat.id ? (
                            <div className="inline-flex items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                aria-label={`Confirm revoke PAT ${pat.label}`}
                                disabled={revokingId === pat.id}
                                onClick={() => revokeMutation.mutate(pat.id)}
                              >
                                {revokingId === pat.id ? "Revoking…" : "Confirm Revoke"}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={revokingId === pat.id}
                                onClick={() => setConfirmRevokeId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              aria-label={`Revoke PAT ${pat.label}`}
                              disabled={revokingId === pat.id}
                              onClick={() => setConfirmRevokeId(pat.id)}
                            >
                              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                              Revoke
                            </Button>
                          )
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>

      {createdPat && (
        <AdminPatOneTimeModal
          payload={createdPat}
          onClose={() => setCreatedPat(null)}
        />
      )}
    </Card>
  );
}

interface AdminPatOneTimeModalProps {
  payload: AdminPatCreateResponse;
  onClose: () => void;
}

function AdminPatOneTimeModal({ payload, onClose }: AdminPatOneTimeModalProps) {
  const [copied, setCopied] = useState(false);
  const dialogRef = useDialogFocus({ open: true, onClose });

  async function handleCopy() {
    const res = await copyToClipboard(payload.token, { label: "admin PAT" });
    if (res.ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-pat-once-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-lg rounded-lg border border-border bg-card p-5 text-card-foreground shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-secondary">
              <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="admin-pat-once-title"
                className="text-base font-semibold tracking-tight"
              >
                Admin PAT Created
              </h2>
              <p className="text-xs text-muted-foreground">
                Label:{" "}
                <span className="font-medium text-foreground">
                  {payload.pat.label}
                </span>{" "}
                · Prefix:{" "}
                <code className="font-mono text-foreground">
                  {payload.pat.token_prefix}
                </code>
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close admin PAT modal"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:w-8"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-status-degraded/40 bg-status-degraded/10 p-3 text-xs text-status-degraded">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">This admin PAT is only shown once.</p>
            <p>{payload.warning}</p>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          <label
            htmlFor="admin-pat-once-value"
            className="text-xs font-medium text-muted-foreground"
          >
            Plaintext Admin PAT
          </label>
          <div className="flex items-center gap-2">
            <input
              id="admin-pat-once-value"
              type="text"
              readOnly
              value={payload.token}
              aria-label="Plaintext admin PAT"
              onFocus={(e) => e.currentTarget.select()}
              className="h-9 flex-1 rounded-md border border-input bg-muted/60 px-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
            <Button
              type="button"
              size="sm"
              onClick={() => void handleCopy()}
              className="shrink-0"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copy
                </>
              )}
            </Button>
          </div>
        </div>

        <div className="mt-5 flex justify-end">
          <Button type="button" onClick={onClose}>
            Done — I saved this PAT
          </Button>
        </div>
      </div>
    </div>
  );
}
