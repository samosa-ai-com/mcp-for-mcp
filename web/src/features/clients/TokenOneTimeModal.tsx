import { useState } from "react";
import { AlertTriangle, Check, Copy, KeyRound, X } from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";

export interface OneTimeTokenPayload {
  mode: "create" | "rotate";
  token: string;
  tokenPrefix: string;
  label: string;
  warning: string;
  overlapMinutes?: number;
  previousTokenValidUntil?: string | null;
}

interface TokenOneTimeModalProps {
  payload: OneTimeTokenPayload | null;
  onClose: () => void;
}

export function TokenOneTimeModal({
  payload,
  onClose,
}: TokenOneTimeModalProps) {
  const [copied, setCopied] = useState(false);
  const dialogRef = useDialogFocus({ open: Boolean(payload), onClose });

  if (!payload) return null;

  async function handleCopy() {
    if (!payload) return;
    const res = await copyToClipboard(payload.token, { label: "client token" });
    if (res.ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="one-time-token-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-secondary">
              <KeyRound className="h-4 w-4 text-primary" />
            </div>
            <div>
              <h3
                id="one-time-token-title"
                className="text-base font-semibold tracking-tight"
              >
                {payload.mode === "rotate"
                  ? "New Rotated Token Issued"
                  : "Client Token Created"}
              </h3>
              <p className="text-xs text-muted-foreground">
                Label: <span className="font-medium text-foreground">{payload.label}</span>{" "}
                · Prefix:{" "}
                <code className="font-mono text-foreground">{payload.tokenPrefix}</code>
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close token modal"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-semibold">This token is only shown once.</p>
            <p>{payload.warning}</p>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          <label
            htmlFor="one-time-token-value"
            className="text-xs font-medium text-muted-foreground"
          >
            Plaintext Bearer Token
          </label>
          <div className="flex items-center gap-2">
            <input
              id="one-time-token-value"
              type="text"
              readOnly
              value={payload.token}
              aria-label="Plaintext bearer token"
              onFocus={(e) => e.currentTarget.select()}
              className="h-9 flex-1 rounded-md border border-input bg-muted/60 px-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
            <Button
              type="button"
              size="sm"
              onClick={() => void handleCopy()}
              className="shrink-0"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copy
                </>
              )}
            </Button>
          </div>
        </div>

        {payload.mode === "rotate" && (
          <div className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {payload.overlapMinutes && payload.overlapMinutes > 0 ? (
              <span>
                Overlap window:{" "}
                <strong className="text-foreground">
                  {payload.overlapMinutes} minutes
                </strong>
                {payload.previousTokenValidUntil
                  ? ` (previous token valid until ${new Date(
                      payload.previousTokenValidUntil
                    ).toLocaleString()})`
                  : ""}
                .
              </span>
            ) : (
              <span>Previous token was revoked immediately (0m overlap).</span>
            )}
          </div>
        )}

        <div className="mt-5 flex justify-end">
          <Button type="button" onClick={onClose}>
            Done — I saved this token
          </Button>
        </div>
      </div>
    </div>
  );
}
