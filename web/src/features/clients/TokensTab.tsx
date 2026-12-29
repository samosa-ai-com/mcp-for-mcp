import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Ban,
  KeyRound,
  Plus,
  RefreshCw,
} from "lucide-react";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  TokenOneTimeModal,
  type OneTimeTokenPayload,
} from "./TokenOneTimeModal";
import {
  formatRelativeTime,
  type ClientTokenCreateResponse,
  type ClientTokenDTO,
  type ClientTokenListResponse,
  type ClientTokenRotateResponse,
} from "./utils";

interface TokensTabProps {
  agentId: string;
  agentDisplayName: string;
}

const OVERLAP_PRESETS = [
  { value: 0, label: "0 min (immediate revoke)" },
  { value: 15, label: "15 minutes" },
  { value: 60, label: "60 minutes (recommended)" },
  { value: 1440, label: "24 hours (1440 min)" },
];

export function TokensTab({ agentId, agentDisplayName }: TokensTabProps) {
  const queryClient = useQueryClient();

  const [labelInput, setLabelInput] = useState("default");
  const [ttlDaysInput, setTtlDaysInput] = useState("");
  const [oneTimePayload, setOneTimePayload] =
    useState<OneTimeTokenPayload | null>(null);

  const [rotatingToken, setRotatingToken] = useState<ClientTokenDTO | null>(
    null
  );
  const [overlapMinutes, setOverlapMinutes] = useState<number>(60);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);

  const tokensQuery = useQuery({
    queryKey: ["agent-tokens", agentId],
    queryFn: () =>
      api.get<ClientTokenListResponse>(`/api/v1/agents/${agentId}/tokens`),
  });

  const createMutation = useMutation({
    mutationFn: (payload: { label: string; ttl_days?: number | null }) =>
      api.post<ClientTokenCreateResponse>(
        `/api/v1/agents/${agentId}/tokens`,
        payload
      ),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["agent-tokens", agentId] });
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      setOneTimePayload({
        mode: "create",
        token: res.token,
        tokenPrefix: res.token_record.token_prefix,
        label: res.token_record.label,
        warning: res.warning,
      });
      setLabelInput("default");
      setTtlDaysInput("");
    },
    onError: (err) => {
      pushToast(
        err instanceof Error ? err.message : "Failed to create token",
        "destructive"
      );
    },
  });

  const rotateMutation = useMutation({
    mutationFn: ({
      tokenId,
      overlap,
    }: {
      tokenId: string;
      overlap: number;
    }) =>
      api.post<ClientTokenRotateResponse>(
        `/api/v1/tokens/${tokenId}/rotate`,
        { overlap_minutes: overlap }
      ),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["agent-tokens", agentId] });
      setRotatingToken(null);
      setOneTimePayload({
        mode: "rotate",
        token: res.token,
        tokenPrefix: res.new_token_record.token_prefix,
        label: res.new_token_record.label,
        warning: res.warning,
        overlapMinutes: res.overlap_minutes,
        previousTokenValidUntil: res.previous_token_valid_until,
      });
    },
    onError: (err) => {
      pushToast(
        err instanceof Error ? err.message : "Failed to rotate token",
        "destructive"
      );
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (tokenId: string) =>
      api.post<ClientTokenDTO>(`/api/v1/tokens/${tokenId}/revoke`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agent-tokens", agentId] });
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      setRevokingTokenId(null);
      pushToast("Token revoked");
    },
    onError: (err) => {
      pushToast(
        err instanceof Error ? err.message : "Failed to revoke token",
        "destructive"
      );
    },
  });

  function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    const label = labelInput.trim() || "default";
    const parsedTtl = ttlDaysInput.trim() ? Number(ttlDaysInput.trim()) : null;
    if (
      parsedTtl !== null &&
      (!Number.isInteger(parsedTtl) || parsedTtl <= 0)
    ) {
      pushToast("TTL days must be a positive whole number", "destructive");
      return;
    }
    createMutation.mutate({ label, ttl_days: parsedTtl });
  }

  const tokens = tokensQuery.data?.items ?? [];

  return (
    <div className="space-y-4">
      <form
        onSubmit={handleCreateSubmit}
        className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-card p-3.5"
      >
        <div className="min-w-[180px] flex-1 space-y-1">
          <label
            htmlFor="new-token-label"
            className="text-xs font-medium text-muted-foreground"
          >
            Token Label
          </label>
          <input
            id="new-token-label"
            type="text"
            value={labelInput}
            onChange={(e) => setLabelInput(e.target.value)}
            placeholder="cursor-laptop"
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        <div className="w-36 space-y-1">
          <label
            htmlFor="new-token-ttl"
            className="text-xs font-medium text-muted-foreground"
          >
            TTL Days (optional)
          </label>
          <input
            id="new-token-ttl"
            type="number"
            min={1}
            value={ttlDaysInput}
            onChange={(e) => setTtlDaysInput(e.target.value)}
            placeholder="Never expires"
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        <Button
          type="submit"
          size="sm"
          disabled={createMutation.isPending}
          className="h-8"
        >
          <Plus className="h-3.5 w-3.5" />
          {createMutation.isPending ? "Issuing..." : "Create Token"}
        </Button>
      </form>

      {rotatingToken && (
        <div
          role="region"
          aria-label="Rotate token options"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/40 bg-accent/40 p-3.5"
        >
          <div className="space-y-0.5">
            <p className="text-sm font-medium">
              Rotate token{" "}
              <code className="font-mono text-xs">
                {rotatingToken.token_prefix}
              </code>{" "}
              ({rotatingToken.label})
            </p>
            <p className="text-xs text-muted-foreground">
              Choose how long the previous token remains valid during rotation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor="rotate-overlap-select"
              className="text-xs font-medium text-muted-foreground"
            >
              Overlap
            </label>
            <select
              id="rotate-overlap-select"
              aria-label="Overlap minutes"
              value={overlapMinutes}
              onChange={(e) => setOverlapMinutes(Number(e.target.value))}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {OVERLAP_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setRotatingToken(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={rotateMutation.isPending}
              onClick={() =>
                rotateMutation.mutate({
                  tokenId: rotatingToken.id,
                  overlap: overlapMinutes,
                })
              }
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {rotateMutation.isPending ? "Rotating..." : "Confirm Rotate"}
            </Button>
          </div>
        </div>
      )}

      {tokensQuery.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : tokensQuery.isError ? (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>
            {tokensQuery.error instanceof Error
              ? tokensQuery.error.message
              : "Failed to load tokens."}
          </span>
        </div>
      ) : tokens.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
          <KeyRound className="h-6 w-6 text-muted-foreground" />
          <p className="text-sm font-medium">
            No tokens issued for {agentDisplayName}
          </p>
          <p className="text-xs text-muted-foreground">
            Create a bearer token above to connect this agent to the gateway.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3.5 py-2.5 font-medium">Prefix</th>
                <th className="px-3.5 py-2.5 font-medium">Label</th>
                <th className="px-3.5 py-2.5 font-medium">Last Used</th>
                <th className="px-3.5 py-2.5 font-medium">Status</th>
                <th className="px-3.5 py-2.5 text-right font-medium">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {tokens.map((tok) => {
                const isConfirmingRevoke = revokingTokenId === tok.id;
                const statusVariant =
                  tok.status === "active"
                    ? "healthy"
                    : tok.status === "expired"
                      ? "degraded"
                      : "failed";

                return (
                  <tr key={tok.id} className="hover:bg-muted/20">
                    <td className="px-3.5 py-2.5 font-mono text-xs">
                      {tok.token_prefix}
                    </td>
                    <td className="px-3.5 py-2.5 text-xs font-medium">
                      {tok.label}
                    </td>
                    <td className="px-3.5 py-2.5 text-xs text-muted-foreground">
                      <span>{formatRelativeTime(tok.last_used_at)}</span>
                      {tok.last_ip ? (
                        <span className="ml-1.5 font-mono text-[11px]">
                          ({tok.last_ip})
                        </span>
                      ) : null}
                    </td>
                    <td className="px-3.5 py-2.5">
                      <Badge
                        variant={statusVariant}
                        className="px-2 py-0 text-[11px] capitalize"
                      >
                        {tok.status}
                      </Badge>
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      {tok.status === "active" ? (
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            onClick={() => {
                              setRevokingTokenId(null);
                              setOverlapMinutes(60);
                              setRotatingToken(tok);
                            }}
                          >
                            <RefreshCw className="h-3 w-3" />
                            Rotate
                          </Button>
                          {isConfirmingRevoke ? (
                            <div className="inline-flex items-center gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                className="h-7 px-2 text-xs"
                                disabled={revokeMutation.isPending}
                                onClick={() => revokeMutation.mutate(tok.id)}
                              >
                                Confirm Revoke
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-7 px-2 text-xs"
                                onClick={() => setRevokingTokenId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                              onClick={() => setRevokingTokenId(tok.id)}
                            >
                              <Ban className="h-3 w-3" />
                              Revoke
                            </Button>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <TokenOneTimeModal
        payload={oneTimePayload}
        onClose={() => setOneTimePayload(null)}
      />
    </div>
  );
}
