import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  Laptop,
  Network,
  Plus,
  Power,
  ShieldAlert,
  X,
} from "lucide-react";
import { ApiClientError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/field";
import {
  OS_HINT_LABELS,
  formatRelativeTime,
  parseCidrInput,
  slugify,
  type MachineDTO,
  type OsHint,
} from "./utils";

interface MachinesSidebarProps {
  machines: MachineDTO[];
  selectedMachineId: string | null;
  onSelectMachine: (machineId: string) => void;
  onToggleKillSwitch: (machine: MachineDTO) => Promise<void>;
  onSaveCidrs: (machineId: string, cidrs: string[] | null) => Promise<void>;
  onCreateMachine: (payload: {
    display_name: string;
    slug: string;
    os_hint: OsHint;
    allowed_cidrs: string[] | null;
    enabled: boolean;
  }) => Promise<void>;
  isSavingKillSwitch?: boolean;
  isSavingCidrs?: boolean;
  isCreatingMachine?: boolean;
}

export function MachinesSidebar({
  machines,
  selectedMachineId,
  onSelectMachine,
  onToggleKillSwitch,
  onSaveCidrs,
  onCreateMachine,
  isSavingKillSwitch = false,
  isSavingCidrs = false,
  isCreatingMachine = false,
}: MachinesSidebarProps) {
  const selectedMachine =
    machines.find((m) => m.id === selectedMachineId) ?? null;

  const [cidrInput, setCidrInput] = useState("");
  const [cidrError, setCidrError] = useState<string | null>(null);
  const [cidrDirty, setCidrDirty] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [newOsHint, setNewOsHint] = useState<OsHint>("linux");
  const [newCidrs, setNewCidrs] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    setCidrInput(selectedMachine?.allowed_cidrs?.join(", ") ?? "");
    setCidrError(null);
    setCidrDirty(false);
  }, [selectedMachine?.id, selectedMachine?.allowed_cidrs]);

  async function handleSaveCidrs(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedMachine) return;
    setCidrError(null);

    const { cidrs, invalid } = parseCidrInput(cidrInput);
    if (invalid.length > 0) {
      setCidrError(
        `Invalid IP address range: ${invalid.join(", ")}. Use a CIDR like 192.168.1.0/24 or 10.0.0.5/32.`
      );
      return;
    }

    try {
      await onSaveCidrs(selectedMachine.id, cidrs.length > 0 ? cidrs : null);
      setCidrDirty(false);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setCidrError(err.message);
      } else if (err instanceof Error) {
        setCidrError(err.message);
      } else {
        setCidrError("Failed to update allowed IP addresses");
      }
    }
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setCreateError(null);

    const displayName = newName.trim();
    const slug = (newSlug.trim() || slugify(displayName)).toLowerCase();
    if (!displayName) {
      setCreateError("Display name is required.");
      return;
    }
    if (!slug || !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
      setCreateError(
        "Slug must start with a letter or digit and use only lowercase letters, digits, '-' or '_'."
      );
      return;
    }

    const { cidrs, invalid } = parseCidrInput(newCidrs);
    if (invalid.length > 0) {
      setCreateError(`Invalid IP address range: ${invalid.join(", ")}`);
      return;
    }

    try {
      await onCreateMachine({
        display_name: displayName,
        slug,
        os_hint: newOsHint,
        allowed_cidrs: cidrs.length > 0 ? cidrs : null,
        enabled: true,
      });
      setCreateOpen(false);
      setNewName("");
      setNewSlug("");
      setSlugTouched(false);
      setNewCidrs("");
    } catch (err) {
      setCreateError(
        err instanceof Error ? err.message : "Failed to create machine"
      );
    }
  }

  return (
    <aside
      aria-label="Machines sidebar"
      className="flex w-full flex-col gap-3 lg:w-80 lg:shrink-0"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Laptop className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold tracking-tight">Machines</h2>
          <Badge variant="secondary" className="tabular-nums">
            {machines.length}
          </Badge>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setCreateError(null);
            setCreateOpen((v) => !v);
          }}
        >
          <Plus className="h-3.5 w-3.5" />
          Add
        </Button>
      </div>

      {createOpen && (
        <form
          onSubmit={handleCreateSubmit}
          className="space-y-3 rounded-lg border border-border bg-card p-3 shadow-sm"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              New Machine
            </span>
            <button
              type="button"
              aria-label="Close new machine form"
              onClick={() => setCreateOpen(false)}
              className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-1">
            <Label htmlFor="new-machine-name">Display name</Label>
            <Input
              id="new-machine-name"
              type="text"
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                if (!slugTouched) {
                  setNewSlug(slugify(e.target.value));
                }
              }}
              placeholder="MacBook Pro"
              controlSize="sm"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="new-machine-slug">Slug</Label>
              <Input
                id="new-machine-slug"
                type="text"
                value={newSlug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setNewSlug(e.target.value);
                }}
                placeholder="macbook-pro"
                controlSize="sm"
                mono
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="new-machine-os">OS hint</Label>
              <Select
                id="new-machine-os"
                value={newOsHint}
                onChange={(e) => setNewOsHint(e.target.value as OsHint)}
                controlSize="sm"
              >
                {Object.entries(OS_HINT_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="new-machine-cidrs">
              Allowed IP addresses (optional)
            </Label>
            <Input
              id="new-machine-cidrs"
              type="text"
              value={newCidrs}
              onChange={(e) => setNewCidrs(e.target.value)}
              placeholder="192.168.1.0/24, 10.0.0.5/32"
              controlSize="sm"
              mono
            />
          </div>

          {createError && (
            <p
              role="alert"
              className="flex items-start gap-1.5 text-xs text-destructive"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{createError}</span>
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setCreateOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={isCreatingMachine}>
              {isCreatingMachine ? "Creating…" : "Create machine"}
            </Button>
          </div>
        </form>
      )}

      {machines.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
          No machines registered yet. Click <strong>Add</strong> to register a
          client machine.
        </div>
      ) : (
        <div className="space-y-1.5" role="listbox" aria-label="Machine list">
          {machines.map((machine) => {
            const isSelected = machine.id === selectedMachine?.id;
            return (
              <button
                key={machine.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => onSelectMachine(machine.id)}
                className={cn(
                  "flex w-full flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors",
                  isSelected
                    ? "border-primary/60 bg-accent/60 shadow-sm"
                    : "border-border bg-card hover:bg-accent/30"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        "h-2 w-2 shrink-0 rounded-full",
                        machine.enabled
                          ? "bg-status-healthy"
                          : "bg-status-failed"
                      )}
                      aria-hidden="true"
                    />
                    <span className="truncate text-sm font-medium">
                      {machine.display_name}
                    </span>
                  </div>
                  {!machine.enabled ? (
                    <Badge variant="failed" className="text-xs">
                      Off
                    </Badge>
                  ) : machine.os_hint ? (
                    <Badge variant="outline" className="text-xs">
                      {OS_HINT_LABELS[machine.os_hint]}
                    </Badge>
                  ) : null}
                </div>

                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="truncate font-mono">{machine.slug}</span>
                  <span>
                    {machine.agent_count}{" "}
                    {machine.agent_count === 1 ? "agent" : "agents"} ·{" "}
                    {machine.allowed_server_count} srv
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selectedMachine && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-3.5">
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <Power className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Allow this machine to connect</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {selectedMachine.enabled
                  ? "This machine is allowed to connect."
                  : "This machine is not allowed to connect. All agents on it are blocked."}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={selectedMachine.enabled}
              aria-label={`Allow this machine to connect: ${selectedMachine.display_name}`}
              disabled={isSavingKillSwitch}
              onClick={() => void onToggleKillSwitch(selectedMachine)}
              className={cn(
                "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors before:absolute before:-inset-3 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:before:hidden",
                selectedMachine.enabled
                  ? "border-status-healthy/40 bg-status-healthy"
                  : "border-status-failed/40 bg-status-failed/80"
              )}
            >
              <span
                className={cn(
                  "pointer-events-none block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform",
                  selectedMachine.enabled ? "translate-x-4" : "translate-x-0.5"
                )}
              />
            </button>
          </div>

          {!selectedMachine.enabled && (
            <div className="flex items-start gap-2 rounded-md border border-status-failed/30 bg-status-failed/10 px-2.5 py-2 text-xs text-status-failed">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                This machine is off. All requests from{" "}
                <strong className="font-mono">{selectedMachine.slug}</strong>{" "}
                are blocked.
              </span>
            </div>
          )}

          <form onSubmit={handleSaveCidrs} className="space-y-2">
            <div className="flex items-center justify-between">
              <Label
                htmlFor="machine-cidr-input"
                className="flex items-center gap-1.5"
              >
                <Network className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Allowed IP addresses</span>
              </Label>
              <span className="text-xs text-muted-foreground">
                Last seen: {formatRelativeTime(selectedMachine.last_seen_at)}
              </span>
            </div>

            <Input
              id="machine-cidr-input"
              aria-label="Allowed IP addresses"
              type="text"
              value={cidrInput}
              onChange={(e) => {
                setCidrInput(e.target.value);
                setCidrDirty(true);
                if (cidrError) setCidrError(null);
              }}
              placeholder="Any IP (e.g. 192.168.1.0/24)"
              controlSize="sm"
              mono
              aria-invalid={cidrError ? true : undefined}
            />

            {cidrError && (
              <p
                role="alert"
                className="flex items-start gap-1.5 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{cidrError}</span>
              </p>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                Comma-separated IPv4 or IPv6 ranges (CIDR)
              </span>
              <Button
                type="submit"
                size="sm"
                variant={cidrDirty ? "default" : "outline"}
                disabled={isSavingCidrs || !cidrDirty}
                className="h-10 px-3 text-xs sm:h-7 sm:px-2.5"
              >
                <Check className="h-3 w-3" />
                {isSavingCidrs ? "Saving…" : "Save"}
              </Button>
            </div>
          </form>
        </div>
      )}
    </aside>
  );
}
