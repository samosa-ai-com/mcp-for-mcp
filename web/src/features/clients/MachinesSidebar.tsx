import { useState } from "react";
import { AlertCircle, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/field";
import {
  OS_HINT_LABELS,
  parseCidrInput,
  slugify,
  type MachineDTO,
  type OsHint,
} from "./utils";

interface MachinesSidebarProps {
  machines: MachineDTO[];
  selectedMachineId: string | null;
  onSelectMachine: (machineId: string) => void;
  onCreateMachine: (payload: {
    display_name: string;
    slug: string;
    os_hint: OsHint;
    allowed_cidrs: string[] | null;
    enabled: boolean;
  }) => Promise<void>;
  isCreatingMachine?: boolean;
}

export function MachinesSidebar({
  machines,
  selectedMachineId,
  onSelectMachine,
  onCreateMachine,
  isCreatingMachine = false,
}: MachinesSidebarProps) {
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [newOsHint, setNewOsHint] = useState<OsHint>("linux");
  const [newCidrs, setNewCidrs] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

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
      className="flex w-full min-w-0 flex-col gap-3 lg:w-72 lg:shrink-0 xl:w-80"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold tracking-tight">Machines</h2>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setCreateError(null);
            setCreateOpen((v) => !v);
          }}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add machine
        </Button>
      </div>

      {createOpen && (
        <form
          onSubmit={handleCreateSubmit}
          className="space-y-3 rounded-lg border border-border bg-card p-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">New machine</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close new machine form"
              onClick={() => setCreateOpen(false)}
              className="h-10 w-10 sm:h-8 sm:w-8"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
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
            <div className="min-w-0 space-y-1">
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

            <div className="min-w-0 space-y-1">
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
              className="flex items-start gap-1.5 text-xs text-status-failed"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{createError}</span>
            </p>
          )}

          <div className="flex flex-wrap justify-end gap-2">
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
          No machines yet. Add a machine to register a client.
        </div>
      ) : (
        <div
          role="listbox"
          aria-label="Machine list"
          className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
        >
          {machines.map((machine) => {
            const isSelected = machine.id === selectedMachineId;
            return (
              <button
                key={machine.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => onSelectMachine(machine.id)}
                className={cn(
                  "flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-0",
                  isSelected
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-muted/40"
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {!machine.enabled && (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-status-failed"
                        aria-hidden="true"
                      />
                      <span className="sr-only">Off. </span>
                    </>
                  )}
                  <span className="break-words text-sm font-medium">
                    {machine.display_name}
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {machine.agent_count}{" "}
                  {machine.agent_count === 1 ? "agent" : "agents"}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </aside>
  );
}
