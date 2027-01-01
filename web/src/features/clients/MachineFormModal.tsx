import { useEffect, useState } from "react";
import { AlertCircle, X } from "lucide-react";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/field";
import {
  OS_HINT_LABELS,
  type MachineDTO,
  type OsHint,
} from "./utils";

interface MachineFormModalProps {
  open: boolean;
  machine: MachineDTO | null;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    display_name: string;
    slug: string;
    os_hint: OsHint | null;
  }) => Promise<void>;
}

export function MachineFormModal({
  open,
  machine,
  isSubmitting,
  onClose,
  onSubmit,
}: MachineFormModalProps) {
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [osHint, setOsHint] = useState<OsHint | "">("");
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDialogFocus({ open, onClose });

  useEffect(() => {
    if (!open || !machine) return;
    setDisplayName(machine.display_name);
    setSlug(machine.slug);
    setOsHint(machine.os_hint ?? "");
    setError(null);
  }, [open, machine]);

  if (!open || !machine) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmedName = displayName.trim();
    const finalSlug = slug.trim().toLowerCase();
    if (!trimmedName) {
      setError("Display name is required.");
      return;
    }
    if (!finalSlug || !/^[a-z0-9][a-z0-9_-]*$/.test(finalSlug)) {
      setError(
        "Slug must start with a letter or digit and use only lowercase letters, digits, '-' or '_'."
      );
      return;
    }

    try {
      await onSubmit({
        display_name: trimmedName,
        slug: finalSlug,
        os_hint: osHint || null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save machine");
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="machine-form-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <h2
            id="machine-form-title"
            className="text-base font-semibold tracking-tight"
          >
            Edit machine
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close machine dialog"
            onClick={onClose}
            className="h-10 w-10 sm:h-8 sm:w-8"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor="machine-edit-name">Display name</Label>
            <Input
              id="machine-edit-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="min-w-0 space-y-1">
              <Label htmlFor="machine-edit-slug">Slug</Label>
              <Input
                id="machine-edit-slug"
                type="text"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                mono
              />
            </div>

            <div className="min-w-0 space-y-1">
              <Label htmlFor="machine-edit-os">Operating system</Label>
              <Select
                id="machine-edit-os"
                value={osHint}
                onChange={(e) => setOsHint(e.target.value as OsHint | "")}
              >
                {!machine.os_hint && <option value="">Not set</option>}
                {Object.entries(OS_HINT_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {slug.trim().toLowerCase() !== machine.slug && (
            <p className="text-xs text-status-degraded">
              Apps with{" "}
              <code className="break-all font-mono">/p/{machine.slug}/</code> in
              their address stop connecting until you copy their new snippet.
            </p>
          )}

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
              {isSubmitting ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
