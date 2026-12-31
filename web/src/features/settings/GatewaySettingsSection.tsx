import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RotateCw, Server, ShieldAlert, X } from "lucide-react";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  formatErrorMessage,
  type SettingsPatchRequest,
  type SettingsResponseDTO,
} from "./utils";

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
      <label
        htmlFor={id}
        className="text-xs font-medium text-muted-foreground"
      >
        {label}
      </label>
      <div className="flex gap-2">
        <input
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
          className="h-8 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        />
        <Button type="button" variant="outline" size="sm" onClick={addItem}>
          <Plus className="h-3.5 w-3.5" />
          Add
        </Button>
      </div>
      {items.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">None configured.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {items.map((item) => (
            <span
              key={item}
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-input bg-card px-2 font-mono text-[11px]"
            >
              <span>{item}</span>
              <button
                type="button"
                aria-label={`Remove ${item}`}
                onClick={() => onChange(items.filter((x) => x !== item))}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

  const [bindHost, setBindHost] = useState("127.0.0.1");
  const [bindPort, setBindPort] = useState("8765");
  const [lanMode, setLanMode] = useState(false);
  const [allowedHosts, setAllowedHosts] = useState<string[]>([]);
  const [allowedOrigins, setAllowedOrigins] = useState<string[]>([]);
  const [tlsEnabled, setTlsEnabled] = useState(false);
  const [tlsCertPath, setTlsCertPath] = useState("");
  const [tlsKeyPath, setTlsKeyPath] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<SettingsResponseDTO>("/api/v1/settings"),
  });

  useEffect(() => {
    const data = settingsQuery.data;
    if (!data) return;
    setBindHost(data.bind_host);
    setBindPort(String(data.bind_port));
    setLanMode(data.lan_mode_enabled);
    setAllowedHosts(data.allowed_hosts);
    setAllowedOrigins(data.allowed_origins);
    setTlsEnabled(data.tls_enabled);
    setTlsCertPath(data.tls_cert_path ?? "");
    setTlsKeyPath(data.tls_key_path ?? "");
  }, [settingsQuery.data]);

  const patchMutation = useMutation({
    mutationFn: (payload: SettingsPatchRequest) =>
      api.patch<SettingsResponseDTO>("/api/v1/settings", payload),
    onSuccess: (updated) => {
      setSaveError(null);
      setSavedAt(new Date().toLocaleTimeString());
      queryClient.setQueryData(["settings"], updated);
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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPort = Number.parseInt(bindPort, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setSaveError("Bind port must be an integer between 1 and 65535.");
      return;
    }
    setSaveError(null);
    patchMutation.mutate({
      bind_host: bindHost.trim(),
      bind_port: parsedPort,
      lan_mode_enabled: lanMode,
      allowed_hosts: allowedHosts,
      allowed_origins: allowedOrigins,
      tls_enabled: tlsEnabled,
      tls_cert_path: tlsCertPath.trim() || null,
      tls_key_path: tlsKeyPath.trim() || null,
    });
  };

  const restartRequired =
    settingsQuery.data?.network_info.restart_required ?? false;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground">
              <Server className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <CardTitle className="text-base">
                  Network, Hosts &amp; TLS Settings
                </CardTitle>
                {restartRequired && (
                  <Badge variant="degraded" className="gap-1">
                    <RotateCw className="h-3 w-3" />
                    Restart required
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Configure gateway bind address, LAN access, host/origin
                allowlists, and TLS certificates.
              </p>
            </div>
          </div>

          {settingsQuery.data && (
            <span className="font-mono text-[11px] text-muted-foreground">
              Active:{" "}
              {settingsQuery.data.network_info.effective_scheme}://
              {settingsQuery.data.network_info.effective_bind_host}:
              {settingsQuery.data.network_info.effective_bind_port}
            </span>
          )}
        </div>
      </CardHeader>

      <CardContent>
        {settingsQuery.isLoading ? (
          <div className="space-y-2" aria-label="Loading settings">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : settingsQuery.isError ? (
          <div className="flex items-center justify-between rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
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
        ) : (
          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1">
                <label
                  htmlFor="settings-bind-host"
                  className="text-xs font-medium text-muted-foreground"
                >
                  Bind Host
                </label>
                <input
                  id="settings-bind-host"
                  type="text"
                  value={bindHost}
                  onChange={(e) => setBindHost(e.target.value)}
                  className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="settings-bind-port"
                  className="text-xs font-medium text-muted-foreground"
                >
                  Bind Port
                </label>
                <input
                  id="settings-bind-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={bindPort}
                  onChange={(e) => setBindPort(e.target.value)}
                  className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              <div className="flex items-end pb-1">
                <label className="flex items-center gap-2 text-xs font-medium text-foreground">
                  <input
                    type="checkbox"
                    checked={lanMode}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setLanMode(next);
                      if (next && bindHost === "127.0.0.1") {
                        setBindHost("0.0.0.0");
                      }
                    }}
                    className="rounded border-border"
                  />
                  LAN Mode Enabled
                </label>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <StringListEditor
                id="allowed-hosts-input"
                label="Allowed Hosts"
                placeholder="gateway.local or 192.168.1.10"
                items={allowedHosts}
                onChange={setAllowedHosts}
              />
              <StringListEditor
                id="allowed-origins-input"
                label="Allowed Origins"
                placeholder="http://192.168.1.10:8765"
                items={allowedOrigins}
                onChange={setAllowedOrigins}
              />
            </div>

            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
              <label className="flex items-center gap-2 text-xs font-medium text-foreground">
                <input
                  type="checkbox"
                  checked={tlsEnabled}
                  onChange={(e) => setTlsEnabled(e.target.checked)}
                  className="rounded border-border"
                />
                Enable TLS (HTTPS)
              </label>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="settings-tls-cert"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    TLS Certificate Path
                  </label>
                  <input
                    id="settings-tls-cert"
                    type="text"
                    value={tlsCertPath}
                    onChange={(e) => setTlsCertPath(e.target.value)}
                    placeholder="/etc/ssl/certs/mfm.pem"
                    className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="settings-tls-key"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    TLS Private Key Path
                  </label>
                  <input
                    id="settings-tls-key"
                    type="text"
                    value={tlsKeyPath}
                    onChange={(e) => setTlsKeyPath(e.target.value)}
                    placeholder="/etc/ssl/private/mfm.key"
                    className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
              </div>
            </div>

            {saveError && (
              <p role="alert" className="text-xs text-destructive">
                {saveError}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" size="sm" disabled={patchMutation.isPending}>
                {patchMutation.isPending ? "Saving…" : "Save Settings"}
              </Button>
              {savedAt && !patchMutation.isPending && (
                <span className="text-xs text-muted-foreground">
                  Saved at {savedAt}
                </span>
              )}
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
