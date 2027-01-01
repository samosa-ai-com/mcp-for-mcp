import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Edit3, Network, ShieldAlert, Trash2 } from "lucide-react";
import { ApiClientError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/field";
import {
  OS_HINT_LABELS,
  formatRelativeTime,
  parseCidrInput,
  type MachineDTO,
} from "./utils";

interface MachineSettingsProps {
  machine: MachineDTO;
  onToggleKillSwitch: (machine: MachineDTO) => void;
  onSaveCidrs: (machineId: string, cidrs: string[] | null) => Promise<void>;
  onEdit: (machine: MachineDTO) => void;
  onDelete: (machine: MachineDTO) => void;
  isSavingKillSwitch?: boolean;
  isSavingCidrs?: boolean;
}

export function MachineSettings({
  machine,
  onToggleKillSwitch,
  onSaveCidrs,
  onEdit,
  onDelete,
  isSavingKillSwitch = false,
  isSavingCidrs = false,
}: MachineSettingsProps) {
  const serializedCidrs = machine.allowed_cidrs?.join(", ") ?? "";
  const [cidrInput, setCidrInput] = useState(serializedCidrs);
  const [cidrError, setCidrError] = useState<string | null>(null);
  const [cidrDirty, setCidrDirty] = useState(false);

  const prevMachineIdRef = useRef(machine.id);
  const prevSerializedCidrsRef = useRef(serializedCidrs);
  const cidrDirtyRef = useRef(cidrDirty);
  cidrDirtyRef.current = cidrDirty;

  useEffect(() => {
    const machineChanged = prevMachineIdRef.current !== machine.id;
    const cidrsChanged = prevSerializedCidrsRef.current !== serializedCidrs;
    prevMachineIdRef.current = machine.id;
    prevSerializedCidrsRef.current = serializedCidrs;

    if (machineChanged) {
      setCidrInput(serializedCidrs);
      setCidrError(null);
      setCidrDirty(false);
    } else if (cidrsChanged && !cidrDirtyRef.current) {
      setCidrInput(serializedCidrs);
      setCidrError(null);
    }
  }, [machine.id, serializedCidrs]);

  async function handleSaveCidrs(e: React.FormEvent) {
    e.preventDefault();
    setCidrError(null);

    const { cidrs, invalid } = parseCidrInput(cidrInput);
    if (invalid.length > 0) {
      setCidrError(
        `Invalid IP address range: ${invalid.join(", ")}. Use a CIDR like 192.168.1.0/24 or 10.0.0.5/32.`
      );
      return;
    }

    try {
      await onSaveCidrs(machine.id, cidrs.length > 0 ? cidrs : null);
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

  return (
    <div className="divide-y divide-border">
      <section className="flex flex-wrap items-start justify-between gap-3 pb-4">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium">Name and system</h3>
          <p className="break-words text-xs text-muted-foreground">
            {machine.display_name} ·{" "}
            <span className="font-mono">{machine.slug}</span> ·{" "}
            {machine.os_hint
              ? OS_HINT_LABELS[machine.os_hint]
              : "System not set"}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onEdit(machine)}
        >
          <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
          Edit machine
        </Button>
      </section>

      <section className="py-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-medium">Allow this machine to connect</h3>
            <p className="text-xs text-muted-foreground">
              {machine.enabled
                ? "This machine is allowed to connect."
                : "This machine is not allowed to connect. All agents on it are blocked."}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={machine.enabled}
            aria-label={`Allow this machine to connect: ${machine.display_name}`}
            disabled={isSavingKillSwitch}
            onClick={() => onToggleKillSwitch(machine)}
            className="inline-flex min-h-10 min-w-10 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0 sm:min-w-0"
          >
            <span
              className={cn(
                "relative inline-flex h-5 w-9 items-center rounded-full border-2 border-transparent transition-colors",
                machine.enabled ? "bg-status-healthy" : "bg-input"
              )}
            >
              <span
                className={cn(
                  "pointer-events-none block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
                  machine.enabled ? "translate-x-4" : "translate-x-0"
                )}
              />
            </span>
          </button>
        </div>

        {!machine.enabled && (
          <div className="mt-3 flex items-start gap-2 rounded-md border border-status-failed/30 bg-status-failed/10 px-2.5 py-2 text-xs text-status-failed">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              This machine is off. All requests from{" "}
              <strong className="font-mono">{machine.slug}</strong> are blocked.
            </span>
          </div>
        )}
      </section>

      <section className="py-4">
        <form onSubmit={handleSaveCidrs} className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label
              htmlFor="machine-cidr-input"
              className="flex items-center gap-1.5"
            >
              <Network className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Allowed IP addresses</span>
            </Label>
            <span className="text-xs text-muted-foreground">
              {machine.last_seen_at
                ? `Last seen ${formatRelativeTime(machine.last_seen_at)}`
                : "Never connected"}
            </span>
          </div>

          <Input
            id="machine-cidr-input"
            aria-label="Allowed IP addresses"
            type="text"
            value={cidrInput}
            onChange={(e) => {
              const nextValue = e.target.value;
              setCidrInput(nextValue);
              setCidrDirty(nextValue !== serializedCidrs);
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
              className="flex items-start gap-1.5 text-xs text-status-failed"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{cidrError}</span>
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              Comma-separated IPv4 or IPv6 ranges (CIDR)
            </span>
            <Button
              type="submit"
              size="sm"
              variant={cidrDirty ? "default" : "outline"}
              disabled={isSavingCidrs || !cidrDirty}
            >
              <Check className="h-3 w-3" />
              {isSavingCidrs ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </section>

      <section className="flex flex-wrap items-start justify-between gap-3 pt-4">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium">Delete this machine</h3>
          <p className="text-xs text-muted-foreground">
            To block it for a while instead, turn it off above.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="text-status-failed"
          onClick={() => onDelete(machine)}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          Delete machine
        </Button>
      </section>
    </div>
  );
}
