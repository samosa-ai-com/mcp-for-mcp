import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { AlertTriangle, Copy, Plus, RotateCw, ShieldAlert, X } from "lucide-react";
import { api } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { extractHostFromUrl } from "@/lib/gatewayUrl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox, Input, Label } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  areNetworkDraftsEqual,
  formatErrorMessage,
  networkDraftFromSettings,
  type NetworkDraft,
  type SettingsPatchRequest,
  type SettingsResponseDTO,
} from "./utils";
import { useSettingsDraftMeta, useSettingsDraftState } from "./draft";

interface StringListEditorProps {
  id: string;
  label: string;
  placeholder: string;
  items: string[];
  onChange: (next: string[]) => void;
}

function StringListEditor({
  id,
  label,
  placeholder,
  items,
  onChange,
}: StringListEditorProps) {
  const [draft, setDraft] = useState("");

  const addItem = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (!items.includes(trimmed)) {
      onChange([...items, trimmed]);
    }
    setDraft("");
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addItem();
            }
          }}
          placeholder={placeholder}
          controlSize="sm"
          mono
          className="flex-1"
        />
        <Button type="button" variant="outline" size="sm" onClick={addItem}>
          <Plus className="h-3.5 w-3.5" />
          Add
        </Button>
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">None configured.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {items.map((item) => (
            <span
              key={item}
              className="inline-flex min-h-10 items-center gap-1 py-0.5 font-mono text-xs sm:min-h-0"
            >
              <span>{item}</span>
              <button
                type="button"
                aria-label={`Remove ${item}`}
                onClick={() => onChange(items.filter((x) => x !== item))}
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-6 sm:w-6"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function GatewaySettingsSection() {
  const queryClient = useQueryClient();
  const [draft, updateDraft] = useSettingsDraftState<NetworkDraft | null>(
    "network",
    null
  );
  const { setKeyDirty } = useSettingsDraftMeta();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<SettingsResponseDTO>("/api/v1/settings"),
  });

  const patchMutation = useMutation({
    mutationFn: (payload: SettingsPatchRequest) =>
      api.patch<SettingsResponseDTO>("/api/v1/settings", payload),
    onSuccess: (updated) => {
      setSaveError(null);
      setSavedAt(new Date().toLocaleTimeString());
      queryClient.setQueryData(["settings"], updated);
      updateDraft(null);
      setKeyDirty("network", false);
      pushToast(
        updated.network_info.restart_required
          ? "Settings saved (gateway restart required)"
          : "Gateway settings saved"
      );
    },
    onError: (err) => {
      setSaveError(formatErrorMessage(err, "Failed to save settings."));
    },
  });

  const serverDraft = settingsQuery.data
    ? networkDraftFromSettings(settingsQuery.data)
    : null;
  const current = draft ?? serverDraft;
  const isDirty = Boolean(
    draft && serverDraft && !areNetworkDraftsEqual(draft, serverDraft)
  );

  useEffect(() => {
    setKeyDirty("network", isDirty);
  }, [isDirty, setKeyDirty]);

  const handleDiscard = () => {
    updateDraft(null);
    setKeyDirty("network", false);
    setSaveError(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!current) return;
    const parsedPort = Number.parseInt(current.bindPort, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setSaveError("Bind port must be an integer between 1 and 65535.");
      return;
    }
    setSaveError(null);
    patchMutation.mutate({
      bind_host: current.bindHost.trim(),
      bind_port: parsedPort,
      lan_mode_enabled: current.lanMode,
      allowed_hosts: current.allowedHosts,
      allowed_origins: current.allowedOrigins,
      tls_enabled: current.tlsEnabled,
      tls_cert_path: current.tlsCertPath.trim() || null,
      tls_key_path: current.tlsKeyPath.trim() || null,
    });
  };

  const update = (patch: Partial<NetworkDraft>) => {
    if (!current) return;
    const next = { ...current, ...patch };
    if (serverDraft && areNetworkDraftsEqual(next, serverDraft)) {
      updateDraft(null);
    } else {
      updateDraft(next);
    }
  };

  const restartRequired =
    settingsQuery.data?.network_info.restart_required ?? false;
  const passwordSet = settingsQuery.data?.network_info.password_set ?? false;
  const lanCandidateUrls = (
    settingsQuery.data?.network_info.candidate_urls ?? []
  ).filter((c) => c.kind !== "loopback");
  const isHostLoopback = (host: string) => {
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "::1" || h === "localhost";
  };
  const lanHostMismatch =
    current !== null &&
    ((current.lanMode && isHostLoopback(current.bindHost)) ||
      (!current.lanMode && !isHostLoopback(current.bindHost)));

  return (
    <Card className="min-w-0">
      <div className="space-y-6 p-4 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight">
                Network
              </h2>
              {isDirty && (
                <Badge variant="degraded">Unsaved changes</Badge>
              )}
              {restartRequired && (
                <Badge variant="degraded" className="gap-1">
                  <RotateCw className="h-3 w-3" aria-hidden="true" />
                  Restart required
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Choose where the gateway is reachable and configure hosts,
              origins, and HTTPS.
            </p>
          </div>

          {settingsQuery.data && (
            <span className="break-all font-mono text-xs text-muted-foreground">
              Active:{" "}
              {settingsQuery.data.network_info.effective_scheme}://
              {settingsQuery.data.network_info.effective_bind_host}:
              {settingsQuery.data.network_info.effective_bind_port}
            </span>
          )}
        </div>

        {restartRequired && settingsQuery.data && (
          <div
            role="status"
            className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-4 py-3 text-xs text-foreground"
          >
            <div className="flex items-start gap-2">
              <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-degraded" />
              <div className="space-y-1">
                <p className="font-semibold">
                  Saved network settings require a gateway restart
                </p>
                <p className="text-muted-foreground">
                  Active:{" "}
                  <code className="font-mono text-foreground">
                    {settingsQuery.data.network_info.effective_scheme}://
                    {settingsQuery.data.network_info.effective_bind_host}:
                    {settingsQuery.data.network_info.effective_bind_port}
                  </code>{" "}
                  → Saved:{" "}
                  <code className="font-mono text-foreground">
                    {settingsQuery.data.tls_enabled ? "https" : "http"}://
                    {settingsQuery.data.bind_host}:{settingsQuery.data.bind_port}
                  </code>
                </p>
                <p className="text-muted-foreground">
                  Run{" "}
                  <code className="font-mono text-foreground">
                    mcp-for-mcp setup --refresh-service
                  </code>{" "}
                  (macOS/Linux service) or restart{" "}
                  <code className="font-mono text-foreground">
                    mcp-for-mcp serve
                  </code>
                  .
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void copyToClipboard("mcp-for-mcp setup --refresh-service", {
                  label: "restart command",
                })
              }
            >
              <Copy className="h-3.5 w-3.5" />
              Copy restart cmd
            </Button>
          </div>
        )}

        {settingsQuery.isLoading ? (
          <div className="space-y-2" aria-label="Loading settings">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : settingsQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-status-failed">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>
                {formatErrorMessage(
                  settingsQuery.error,
                  "Failed to load settings."
                )}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void settingsQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : current ? (
          <form
            onSubmit={handleSubmit}
            className="max-w-[40rem] space-y-6"
          >
            <div className="space-y-2">
              <SegmentedControl
                label="Where the gateway is reachable"
                value={current.lanMode ? "lan" : "local"}
                onValueChange={(value) => {
                  const nextLan = value === "lan";
                  let nextHost = current.bindHost;
                  if (nextLan && nextHost === "127.0.0.1") {
                    nextHost = "0.0.0.0";
                  } else if (!nextLan && nextHost === "0.0.0.0") {
                    nextHost = "127.0.0.1";
                  }
                  update({ lanMode: nextLan, bindHost: nextHost });
                }}
                options={[
                  { value: "local", label: "This computer only" },
                  { value: "lan", label: "Local network" },
                ]}
              />
              <p className="text-xs text-muted-foreground">
                {current.lanMode
                  ? "Listen on the local network. An admin password is required."
                  : "Listen on this computer only."}
              </p>

              {current.lanMode && !passwordSet && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3 py-2 text-xs text-foreground"
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-status-degraded" />
                    LAN mode requires an admin password before saving.
                  </span>
                  <Link
                    to="/settings/password"
                    className="font-medium text-primary underline"
                  >
                    Set an admin password first
                  </Link>
                </div>
              )}

              {lanHostMismatch && (
                <p className="text-xs text-status-degraded">
                  {current.lanMode
                    ? "LAN mode is on, but bind host is loopback. Change bind host to 0.0.0.0 or a LAN IP for other machines to connect."
                    : "Local-only mode is selected, but bind host is non-loopback. Change bind host to 127.0.0.1 for loopback-only access."}
                </p>
              )}

              {current.lanMode && lanCandidateUrls.length > 0 && (
                <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-3">
                  <div className="text-xs font-medium text-muted-foreground">
                    Detected LAN / mDNS URLs
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Includes LAN, Tailscale, VPN, and other detected interfaces.
                  </p>
                  <ul className="space-y-1.5">
                    {lanCandidateUrls.map((c) => {
                      const candidateHost = extractHostFromUrl(c.url);
                      return (
                        <li
                          key={c.url}
                          className="flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">
                              {c.label}
                            </span>
                            <code className="break-all font-mono text-primary">
                              {c.url}
                            </code>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Copy ${c.label} URL`}
                              onClick={() =>
                                void copyToClipboard(c.url, { label: c.label })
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
                                aria-label={`Use ${c.label} as bind host`}
                                onClick={() => {
                                  update({ bindHost: candidateHost });
                                  pushToast(`Bind host set to ${candidateHost}`);
                                }}
                              >
                                Use as bind host
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>

            <div className="space-y-4 border-t border-border pt-6">
              <h3 className="text-sm font-medium">Host and port</h3>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="settings-bind-host">Bind host</Label>
                  <Input
                    id="settings-bind-host"
                    type="text"
                    value={current.bindHost}
                    onChange={(e) => update({ bindHost: e.target.value })}
                    mono
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="settings-bind-port">Bind port</Label>
                  <Input
                    id="settings-bind-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={current.bindPort}
                    onChange={(e) => update({ bindPort: e.target.value })}
                    mono
                  />
                </div>
              </div>
            </div>

            <div className="space-y-4 border-t border-border pt-6">
              <h3 className="text-sm font-medium">Allowed hosts and origins</h3>
              <StringListEditor
                id="allowed-hosts-input"
                label="Allowed hosts"
                placeholder="gateway.local or 192.168.1.10"
                items={current.allowedHosts}
                onChange={(allowedHosts) => update({ allowedHosts })}
              />
              <StringListEditor
                id="allowed-origins-input"
                label="Allowed origins"
                placeholder="http://192.168.1.10:8765"
                items={current.allowedOrigins}
                onChange={(allowedOrigins) => update({ allowedOrigins })}
              />
            </div>

            <div className="space-y-4 border-t border-border pt-6">
              <h3 className="text-sm font-medium">HTTPS</h3>
              <Label className="flex min-h-10 items-center gap-2 sm:min-h-0">
                <Checkbox
                  checked={current.tlsEnabled}
                  onChange={(e) => update({ tlsEnabled: e.target.checked })}
                />
                Enable TLS (HTTPS)
              </Label>

              <div className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="settings-tls-cert">
                    TLS certificate path
                  </Label>
                  <Input
                    id="settings-tls-cert"
                    type="text"
                    value={current.tlsCertPath}
                    onChange={(e) => update({ tlsCertPath: e.target.value })}
                    placeholder="/etc/ssl/certs/mfm.pem"
                    mono
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="settings-tls-key">
                    TLS private key path
                  </Label>
                  <Input
                    id="settings-tls-key"
                    type="text"
                    value={current.tlsKeyPath}
                    onChange={(e) => update({ tlsKeyPath: e.target.value })}
                    placeholder="/etc/ssl/private/mfm.key"
                    mono
                  />
                </div>
              </div>
            </div>

            {saveError && (
              <p role="alert" className="text-xs text-status-failed">
                {saveError}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" size="sm" disabled={patchMutation.isPending}>
                {patchMutation.isPending ? "Saving…" : "Save settings"}
              </Button>
              {isDirty && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={patchMutation.isPending}
                  onClick={handleDiscard}
                >
                  Discard changes
                </Button>
              )}
              {savedAt && !isDirty && !patchMutation.isPending && (
                <span className="text-xs text-muted-foreground">
                  Saved at {savedAt}
                </span>
              )}
            </div>
          </form>
        ) : null}
      </div>
    </Card>
  );
}
