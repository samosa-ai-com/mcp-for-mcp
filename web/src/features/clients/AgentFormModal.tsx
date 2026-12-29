import { useEffect, useState } from "react";
import { AlertCircle, Bot, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";
import {
  CLIENT_TYPE_LABELS,
  slugify,
  type AgentDTO,
  type ClientType,
  type DiscoveryMode,
} from "./utils";

interface AgentFormModalProps {
  open: boolean;
  editingAgent: AgentDTO | null;
  machineName: string;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    display_name: string;
    slug: string;
    client_type: ClientType;
    discovery_mode: DiscoveryMode;
    pinned_tools: string[];
    enabled: boolean;
  }) => Promise<void>;
}

export function AgentFormModal({
  open,
  editingAgent,
  machineName,
  isSubmitting,
  onClose,
  onSubmit,
}: AgentFormModalProps) {
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [clientType, setClientType] = useState<ClientType>("cursor");
  const [discoveryMode, setDiscoveryMode] = useState<DiscoveryMode>("direct");
  const [pinnedToolsText, setPinnedToolsText] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDialogFocus({ open, onClose });

  useEffect(() => {
    if (!open) return;
    if (editingAgent) {
      setDisplayName(editingAgent.display_name);
      setSlug(editingAgent.slug);
      setSlugTouched(true);
      setClientType(editingAgent.client_type);
      setDiscoveryMode(editingAgent.discovery_mode);
      setPinnedToolsText(editingAgent.pinned_tools.join(", "));
      setEnabled(editingAgent.enabled);
    } else {
      setDisplayName("");
      setSlug("");
      setSlugTouched(false);
      setClientType("cursor");
      setDiscoveryMode("direct");
      setPinnedToolsText("");
      setEnabled(true);
    }
    setError(null);
  }, [open, editingAgent]);

  if (!open) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmedName = displayName.trim();
    const finalSlug = (slug.trim() || slugify(trimmedName)).toLowerCase();

    if (!trimmedName) {
      setError("Display name is required.");
      return;
    }
    if (!finalSlug || !/^[a-z0-9][a-z0-9_-]*$/.test(finalSlug)) {
      setError(
        "Slug must start with a letter or digit and contain only lowercase letters, digits, '-' or '_'."
      );
      return;
    }

    const pinnedTools = pinnedToolsText
      .split(/[\n,]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    try {
      await onSubmit({
        display_name: trimmedName,
        slug: finalSlug,
        client_type: clientType,
        discovery_mode: discoveryMode,
        pinned_tools: pinnedTools,
        enabled,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save agent");
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-form-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-secondary">
              <Bot className="h-4 w-4 text-primary" />
            </div>
            <div>
              <h3
                id="agent-form-title"
                className="text-base font-semibold tracking-tight"
              >
                {editingAgent ? "Edit Agent" : "Create Agent"}
              </h3>
              <p className="text-xs text-muted-foreground">
                Machine: <span className="font-medium text-foreground">{machineName}</span>
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close agent dialog"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <div className="space-y-1">
            <label
              htmlFor="agent-display-name"
              className="text-xs font-medium text-muted-foreground"
            >
              Display Name
            </label>
            <input
              id="agent-display-name"
              type="text"
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                if (!slugTouched) {
                  setSlug(slugify(e.target.value));
                }
              }}
              placeholder="Cursor IDE"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label
                htmlFor="agent-slug"
                className="text-xs font-medium text-muted-foreground"
              >
                Slug
              </label>
              <input
                id="agent-slug"
                type="text"
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value);
                }}
                placeholder="cursor"
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="agent-client-type"
                className="text-xs font-medium text-muted-foreground"
              >
                Client Type
              </label>
              <select
                id="agent-client-type"
                value={clientType}
                onChange={(e) => setClientType(e.target.value as ClientType)}
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {Object.entries(CLIENT_TYPE_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Discovery Mode
            </span>
            <div className="grid grid-cols-2 gap-2">
              {(["direct", "lazy_bm25"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setDiscoveryMode(mode)}
                  className={cn(
                    "rounded-md border px-3 py-2 text-left text-xs transition-colors",
                    discoveryMode === mode
                      ? "border-primary bg-primary/10 font-medium text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-accent/40"
                  )}
                >
                  <div className="font-semibold">
                    {mode === "direct" ? "Direct" : "Lazy BM25"}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {mode === "direct"
                      ? "Expose all allowed schemas"
                      : "On-demand tool search"}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="agent-pinned-tools"
              className="text-xs font-medium text-muted-foreground"
            >
              Pinned Tools (comma-separated, optional)
            </label>
            <input
              id="agent-pinned-tools"
              type="text"
              value={pinnedToolsText}
              onChange={(e) => setPinnedToolsText(e.target.value)}
              placeholder="github__get_issue, fs__read_file"
              className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          <label className="flex items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-input"
            />
            <span>Agent enabled</span>
          </label>

          {error && (
            <p
              role="alert"
              className="flex items-start gap-1.5 text-xs text-destructive"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting
                ? "Saving..."
                : editingAgent
                  ? "Save Changes"
                  : "Create Agent"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
