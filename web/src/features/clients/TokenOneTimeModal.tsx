import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, KeyRound, X } from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/field";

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
  const [hasCopied, setHasCopied] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopied(false);
    setHasCopied(false);
    setConfirmDiscard(false);
  }, [payload?.token]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  function handleRequestClose() {
    if (hasCopied) {
      onClose();
      return;
    }
    setConfirmDiscard(true);
  }

  const dialogRef = useDialogFocus({
    open: Boolean(payload),
    onClose: handleRequestClose,
  });

  if (!payload) return null;

  async function handleCopy() {
    if (!payload) return;
    const res = await copyToClipboard(payload.token, { label: "client token" });
    if (res.ok) {
      setCopied(true);
      setHasCopied(true);
      setConfirmDiscard(false);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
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
          handleRequestClose();
        }
      }}
    >
      <div className="w-full max-w-lg rounded-lg border border-border bg-card p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary">
              <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="one-time-token-title"
                className="text-base font-semibold tracking-tight"
              >
                {payload.mode === "rotate"
                  ? "New rotated token issued"
                  : "Client token created"}
              </h2>
              <p className="text-xs text-muted-foreground">
                Label: <span className="font-medium text-foreground">{payload.label}</span>{" "}
                · Prefix:{" "}
                <code className="font-mono text-foreground">{payload.tokenPrefix}</code>
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close token modal"
            onClick={handleRequestClose}
            className="h-10 w-10 shrink-0 sm:h-8 sm:w-8"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-status-degraded/40 bg-status-degraded/10 p-3 text-xs text-status-degraded">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">This token is only shown once.</p>
            <p>{payload.warning}</p>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          <Label htmlFor="one-time-token-value">
            Plaintext bearer token
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="one-time-token-value"
              type="text"
              readOnly
              value={payload.token}
              aria-label="Plaintext bearer token"
              onFocus={(e) => e.currentTarget.select()}
              mono
              className="flex-1"
            />
            <Button
              type="button"
              size="sm"
              onClick={() => void handleCopy()}
              className="shrink-0"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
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

        {confirmDiscard && !hasCopied && (
          <div
            role="alert"
            className="mt-4 space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-status-failed"
          >
            <p className="font-medium">
              You haven&apos;t copied this token yet. Once closed, it cannot be
              shown again.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setConfirmDiscard(false)}
              >
                Keep open
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={onClose}
              >
                Close without copying
              </Button>
            </div>
          </div>
        )}

        <div className="mt-5 flex justify-end">
          <Button type="button" onClick={onClose}>
            Done, I saved this token
          </Button>
        </div>
      </div>
    </div>
  );
}
