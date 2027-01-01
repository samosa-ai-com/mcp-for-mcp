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
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox, Input, Label } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  ADMIN_PATS_CHANGED_EVENT,
  AgentPromptButton,
} from "@/components/agent/AgentPromptModal";
import { useSettingsDraftState } from "./draft";
import { formatErrorMessage } from "./utils";

type AdminPatListResponse = ApiSchemas["AdminPatListResponse"];
type AdminPatCreateRequest = ApiSchemas["AdminPatCreateRequest"];
type AdminPatCreateResponse = ApiSchemas["AdminPatCreateResponse"];
type AdminPatRevokeResponse = ApiSchemas["AdminPatRevokeResponse"];
type AdminSessionSummaryDTO = ApiSchemas["AdminSessionSummaryDTO"];

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Unknown";
  return parsed.toLocaleString();
}

export function AdminPatsSection() {
  const queryClient = useQueryClient();

  const [includeRevoked, setIncludeRevoked] = useSettingsDraftState(
    "apiTokens.includeRevoked",
    false
  );
  const [label, setLabel] = useSettingsDraftState("apiTokens.label", "");
  const [ttlHoursInput, setTtlHoursInput] = useSettingsDraftState(
    "apiTokens.ttl",
    "168"
  );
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

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<ApiSchemas["SettingsResponseDTO"]>("/api/v1/settings"),
    retry: false,
  });
  const candidateGatewayUrls = settingsQuery.data?.network_info?.candidate_urls ?? [];
  const authRequired = Boolean(
    settingsQuery.data?.network_info?.password_set ||
      settingsQuery.data?.lan_mode_enabled
  );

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
    <>
      <Card className="min-w-0">
        <div className="space-y-6 p-4 md:p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold tracking-tight">
                API tokens
              </h2>
              <p className="text-xs text-muted-foreground">
                Agent and CLI access tokens for automation and{" "}
                <code className="font-mono">mcp-for-mcp onboard</code>. PATs
                grant Admin API access to configure servers, machines, agents,
                tokens, and rules, and write secrets. Secret values stay
                unreadable.
              </p>
            </div>

            <div className="shrink-0">
              <AgentPromptButton
                label="Agent setup prompt"
                modalTitle="Install and connect with your AI agent"
                modalDescription="Minimal prompt. Your AI agent will inspect your setup and ask relevant questions before changing anything."
                showBootstrapModes
                candidateGatewayUrls={candidateGatewayUrls}
                authRequired={authRequired}
                initialBootstrapMode="both"
                initialOptions={
                  settingsQuery.data
                    ? {
                        lanMode: settingsQuery.data.lan_mode_enabled,
                        bindPort: settingsQuery.data.bind_port,
                      }
                    : undefined
                }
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
                      ? settingsQuery.data?.bind_host || "0.0.0.0"
                      : "127.0.0.1",
                    bindPort: ctx.bindPort,
                    clientIds: ctx.clientIds,
                    grantAll: ctx.grantAll,
                    serverName: ctx.serverName || null,
                    machineSlug: ctx.machineSlug || null,
                    agentSlug: ctx.agentSlug || null,
                    passwordSet: settingsQuery.data?.network_info?.password_set,
                    tlsEnabled: settingsQuery.data?.tls_enabled,
                    allowedHosts: settingsQuery.data?.allowed_hosts,
                    allowedOrigins: settingsQuery.data?.allowed_origins,
                    candidateUrls: candidateGatewayUrls.map((c) => c.url),
                  })
                }
              />
            </div>
          </div>

          <form
            onSubmit={handleCreateSubmit}
            className="max-w-[40rem] space-y-3 border-t border-border pt-6"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-12 sm:items-end">
              <div className="space-y-1 sm:col-span-6">
                <Label htmlFor="admin-pat-label">Token label</Label>
                <Input
                  id="admin-pat-label"
                  type="text"
                  maxLength={64}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. cursor-onboarding or ci-bot"
                />
              </div>

              <div className="space-y-1 sm:col-span-3">
                <Label htmlFor="admin-pat-ttl">TTL hours (optional)</Label>
                <Input
                  id="admin-pat-ttl"
                  type="number"
                  min={1}
                  max={87600}
                  step={1}
                  value={ttlHoursInput}
                  onChange={(e) => setTtlHoursInput(e.target.value)}
                  placeholder="No expiry"
                  mono
                />
              </div>

              <div className="sm:col-span-3">
                <Button
                  type="submit"
                  size="sm"
                  className="w-full"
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
                className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>{formError}</span>
              </div>
            )}
          </form>

          <div className="space-y-3 border-t border-border pt-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium tabular-nums">
                Issued admin tokens ({pats.length})
              </h3>
              <Label className="inline-flex min-h-10 cursor-pointer items-center gap-2 sm:min-h-0">
                <Checkbox
                  checked={includeRevoked}
                  onChange={(e) => setIncludeRevoked(e.target.checked)}
                />
                Show revoked
              </Label>
            </div>

            {patsQuery.isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : patsQuery.isError ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-status-failed">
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
              <p className="text-center text-xs text-muted-foreground">
                No {includeRevoked ? "" : "active "}admin PATs issued yet.
              </p>
            ) : (
              <div className="w-full overflow-x-auto">
                <table className="w-full table-fixed border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th className="w-[28%] px-2 py-2 font-medium xl:w-[22%]">
                        Label
                      </th>
                      <th className="w-[22%] px-2 py-2 font-medium xl:w-[18%]">
                        Prefix
                      </th>
                      <th className="w-[20%] px-2 py-2 font-medium xl:w-[12%]">
                        Status
                      </th>
                      <th className="hidden px-2 py-2 font-medium xl:table-cell xl:w-[14%]">
                        Last used
                      </th>
                      <th className="hidden px-2 py-2 font-medium xl:table-cell xl:w-[14%]">
                        Expires
                      </th>
                      <th className="w-[30%] px-2 py-2 text-right font-medium xl:w-[20%]">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {pats.map((pat) => {
                      const isActive = pat.status === "active";
                      const statusDot = isActive
                        ? "bg-status-healthy"
                        : pat.status === "expired"
                          ? "bg-status-degraded"
                          : "bg-status-failed";
                      const statusText = isActive
                        ? "text-muted-foreground"
                        : pat.status === "expired"
                          ? "text-status-degraded"
                          : "text-status-failed";
                      return (
                        <tr key={pat.id}>
                          <td className="break-words px-2 py-2.5 font-medium text-foreground">
                            {pat.label}
                          </td>
                          <td className="break-all px-2 py-2.5 font-mono text-muted-foreground">
                            {pat.token_prefix}
                          </td>
                          <td className="px-2 py-2.5">
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDot}`}
                                aria-hidden="true"
                              />
                              <span className={statusText}>{pat.status}</span>
                            </span>
                          </td>
                          <td className="hidden px-2 py-2.5 tabular-nums text-muted-foreground xl:table-cell">
                            {formatTimestamp(pat.last_used_at)}
                          </td>
                          <td className="hidden px-2 py-2.5 tabular-nums text-muted-foreground xl:table-cell">
                            {pat.expires_at
                              ? formatTimestamp(pat.expires_at)
                              : "Never"}
                          </td>
                          <td className="px-2 py-2.5 text-right">
                            {isActive ? (
                              confirmRevokeId === pat.id ? (
                                <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="destructive"
                                    aria-label={`Confirm revoke PAT ${pat.label}`}
                                    disabled={revokingId === pat.id}
                                    onClick={() =>
                                      revokeMutation.mutate(pat.id)
                                    }
                                  >
                                    {revokingId === pat.id
                                      ? "Revoking…"
                                      : "Confirm revoke"}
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
                                  <Ban
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                  Revoke
                                </Button>
                              )
                            ) : (
                              <span className="text-muted-foreground">
                                None
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {createdPat && (
          <AdminPatOneTimeModal
            payload={createdPat}
            onClose={() => setCreatedPat(null)}
          />
        )}
      </Card>
    </>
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
                Admin PAT created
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
          <Label htmlFor="admin-pat-once-value">
            Plaintext admin PAT
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="admin-pat-once-value"
              type="text"
              readOnly
              value={payload.token}
              aria-label="Plaintext admin PAT"
              onFocus={(e) => e.currentTarget.select()}
              mono
              className="flex-1"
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
            Done, I saved this PAT
          </Button>
        </div>
      </div>
    </div>
  );
}
