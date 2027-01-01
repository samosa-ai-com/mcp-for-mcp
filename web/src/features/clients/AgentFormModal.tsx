import { useEffect, useState } from "react";
import { AlertCircle, Bot, X } from "lucide-react";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";
import { Checkbox, Input, Label, Select } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SLUG_ERROR_MESSAGE, isValidSlug } from "@/lib/slug";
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
    if (!finalSlug || !isValidSlug(finalSlug)) {
      setError(SLUG_ERROR_MESSAGE);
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
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary">
              <Bot className="h-4 w-4 text-primary" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="agent-form-title"
                className="text-base font-semibold tracking-tight"
              >
                {editingAgent ? "Edit agent" : "Create agent"}
              </h2>
              <p className="text-xs text-muted-foreground">
                Machine: <span className="font-medium text-foreground">{machineName}</span>
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close agent dialog"
            onClick={onClose}
            className="h-10 w-10 shrink-0 sm:h-8 sm:w-8"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor="agent-display-name">Display name</Label>
            <Input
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
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="agent-slug">Slug</Label>
              <Input
                id="agent-slug"
                type="text"
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value);
                }}
                placeholder="cursor"
                mono
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="agent-client-type">Client type</Label>
              <Select
                id="agent-client-type"
                value={clientType}
                onChange={(e) => setClientType(e.target.value as ClientType)}
              >
                {Object.entries(CLIENT_TYPE_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {editingAgent && slug.trim().toLowerCase() !== editingAgent.slug && (
            <p className="text-xs text-status-degraded">
              Apps with{" "}
              <code className="break-all font-mono">
                /p/{editingAgent.machine_slug}/{editingAgent.slug}/
              </code>{" "}
              in their address stop connecting until you copy their new snippet.
            </p>
          )}

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Discovery mode
            </span>
            <SegmentedControl
              label="Discovery mode"
              value={discoveryMode}
              onValueChange={setDiscoveryMode}
              options={[
                { value: "direct", label: "All tools up front" },
                { value: "lazy_bm25", label: "Search on demand" },
              ]}
            />
            <p className="mt-1.5 text-xs text-muted-foreground">
              {discoveryMode === "direct"
                ? "All allowed tools are sent to the model up front."
                : "Search on demand sends fewer tool descriptions to the model."}
            </p>
          </div>

          <div className="space-y-1">
            <Label htmlFor="agent-pinned-tools">
              Pinned tools (comma-separated, optional)
            </Label>
            <Input
              id="agent-pinned-tools"
              type="text"
              value={pinnedToolsText}
              onChange={(e) => setPinnedToolsText(e.target.value)}
              placeholder="github__get_issue, fs__read_file"
              mono
            />
          </div>

          <Label className="flex items-center gap-2">
            <Checkbox
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>Agent enabled</span>
          </Label>

          {error && (
            <p
              role="alert"
              className="flex items-start gap-1.5 text-xs text-status-failed"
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
                ? "Saving…"
                : editingAgent
                  ? "Save changes"
                  : "Create agent"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
