import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";
import type { UpstreamServerDTO } from "./utils";

interface DeleteServerDialogProps {
  server: UpstreamServerDTO | null;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteServerDialog({
  server,
  deleting,
  onCancel,
  onConfirm,
}: DeleteServerDialogProps) {
  const titleId = useId();
  const textId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useDialogFocus({
    open: Boolean(server),
    onClose: onCancel,
    initialFocusRef: cancelRef,
  });

  if (!server) return null;

  const dialog = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={textId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 text-card-foreground shadow-2xl">
        <h2 id={titleId} className="text-base font-semibold tracking-tight">
          Delete {server.display_name}?
        </h2>
        <p id={textId} className="mt-2 text-sm text-muted-foreground">
          This removes the server, its tools, prompts, resources and access
          rules. Connected sessions stop. Secret values it references stay in
          the vault.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          <Button
            ref={cancelRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={deleting}
            onClick={onConfirm}
          >
            Delete server
          </Button>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") {
    return dialog;
  }
  return createPortal(dialog, document.body);
}
