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
import { Input, Label, Select } from "@/components/ui/field";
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
        className="flex flex-wrap items-end gap-3 border-b border-border pb-4"
      >
        <div className="min-w-[180px] flex-1 space-y-1">
          <Label htmlFor="new-token-label">Token label</Label>
          <Input
            id="new-token-label"
            type="text"
            value={labelInput}
            onChange={(e) => setLabelInput(e.target.value)}
            placeholder="cursor-laptop"
            controlSize="sm"
          />
        </div>

        <div className="w-36 min-w-0 space-y-1">
          <Label htmlFor="new-token-ttl">TTL days (optional)</Label>
          <Input
            id="new-token-ttl"
            type="number"
            min={1}
            value={ttlDaysInput}
            onChange={(e) => setTtlDaysInput(e.target.value)}
            placeholder="Never expires"
            controlSize="sm"
          />
        </div>

        <Button type="submit" size="sm" disabled={createMutation.isPending}>
          <Plus className="h-3.5 w-3.5" />
          {createMutation.isPending ? "Issuing…" : "Create token"}
        </Button>
      </form>

      {rotatingToken && (
        <div
          role="region"
          aria-label="Rotate token options"
          className="space-y-3 rounded-md border border-border bg-muted/30 p-3.5"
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
            <Label htmlFor="rotate-overlap-select">Overlap</Label>
            <Select
              id="rotate-overlap-select"
              aria-label="Overlap minutes"
              value={overlapMinutes}
              onChange={(e) => setOverlapMinutes(Number(e.target.value))}
              controlSize="sm"
              className="w-auto max-w-full"
            >
              {OVERLAP_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
            </Select>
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
              {rotateMutation.isPending ? "Rotating…" : "Confirm rotate"}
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
        <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-status-failed">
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
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {tokens.map((tok) => {
            const isConfirmingRevoke = revokingTokenId === tok.id;
            const statusVariant =
              tok.status === "active"
                ? "healthy"
                : tok.status === "expired"
                  ? "degraded"
                  : "failed";

            return (
              <li
                key={tok.id}
                className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-3.5 py-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <code className="break-all font-mono text-xs text-foreground">
                      {tok.token_prefix}
                    </code>
                    <span className="break-words text-sm font-medium">
                      {tok.label}
                    </span>
                    <Badge variant={statusVariant} className="capitalize">
                      {tok.status}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Last used: {formatRelativeTime(tok.last_used_at)}
                    {tok.last_ip ? (
                      <>
                        {" "}
                        <span className="break-all font-mono">{tok.last_ip}</span>
                      </>
                    ) : null}
                  </p>
                </div>

                {tok.status === "active" ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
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
                      <div className="flex flex-wrap items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={revokeMutation.isPending}
                          onClick={() => revokeMutation.mutate(tok.id)}
                        >
                          Confirm Revoke
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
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
                        className="text-status-failed hover:text-status-failed"
                        onClick={() => setRevokingTokenId(tok.id)}
                      >
                        <Ban className="h-3 w-3" />
                        Revoke
                      </Button>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <TokenOneTimeModal
        payload={oneTimePayload}
        onClose={() => setOneTimePayload(null)}
      />
    </div>
  );
}
