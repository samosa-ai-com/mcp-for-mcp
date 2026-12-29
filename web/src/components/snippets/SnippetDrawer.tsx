import { FileCode2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { SnippetViewer } from "./SnippetViewer";

export interface SnippetDrawerProps {
  agentId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialToken?: string;
  title?: string;
}

export function SnippetDrawer({
  agentId,
  open,
  onOpenChange,
  initialToken,
  title = "Client Config Snippets",
}: SnippetDrawerProps) {
  const dialogRef = useDialogFocus({
    open: Boolean(open && agentId),
    onClose: () => onOpenChange(false),
  });

  if (!open || !agentId) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onOpenChange(false);
        }
      }}
    >
      <div className="flex h-full w-full max-w-3xl flex-col border-l border-border bg-background text-foreground shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground">
              <FileCode2 className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">{title}</h2>
              <p className="text-xs text-muted-foreground">
                Copy ready-to-paste client configs or verify connectivity
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close snippets drawer"
            onClick={() => onOpenChange(false)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          <SnippetViewer agentId={agentId} initialToken={initialToken} compact />
        </div>
      </div>
    </div>
  );
}

export function SnippetModal({
  agentId,
  open,
  onOpenChange,
  initialToken,
  title = "Client Config Snippets",
}: SnippetDrawerProps) {
  const dialogRef = useDialogFocus({
    open: Boolean(open && agentId),
    onClose: () => onOpenChange(false),
  });

  if (!open || !agentId) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onOpenChange(false);
        }
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl border border-border bg-background text-foreground shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground">
              <FileCode2 className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">{title}</h2>
              <p className="text-xs text-muted-foreground">
                Copy ready-to-paste client configs or verify connectivity
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close snippets modal"
            onClick={() => onOpenChange(false)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          <SnippetViewer agentId={agentId} initialToken={initialToken} compact />
        </div>
      </div>
    </div>
  );
}
