import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, Search, ShieldCheck, X, Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Button } from "@/components/ui/button";
import { pushToast } from "@/components/ui/toast";
import {
  extractApiValidationErrors,
  type SecretListResponseDTO,
  type SecretPutResponse,
} from "./utils";

interface SecretVaultPickerProps {
  onSelectRef: (secretRef: string) => void;
  buttonLabel?: string;
}

export function SecretVaultPicker({
  onSelectRef,
  buttonLabel = "Vault",
}: SecretVaultPickerProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useDialogFocus({
    open,
    onClose: () => setOpen(false),
  });

  const secretsQuery = useQuery({
    queryKey: ["secrets"],
    queryFn: () => api.get<SecretListResponseDTO>("/api/v1/secrets"),
    enabled: open || createOpen,
    staleTime: 15_000,
  });

  useEffect(() => {
    if (!open) return;
    function handleOutsideClick(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [open]);

  const items = secretsQuery.data?.items ?? [];
  const filtered = items.filter((s) =>
    s.name.toLowerCase().includes(filter.trim().toLowerCase())
  );

  return (
    <div ref={containerRef} className="relative inline-block">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-label="Pick secret from vault"
        title="Insert secret reference from Vault"
        className="h-8 gap-1.5 px-2.5 text-xs"
      >
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <span>{buttonLabel}</span>
      </Button>

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Secret Vault Picker"
          className="absolute right-0 z-50 mt-1.5 w-72 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-xl"
        >
          <div className="mb-2 flex items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter secret names..."
              aria-label="Filter secrets"
              className="w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            />
          </div>

          <div className="max-h-48 overflow-y-auto">
            {secretsQuery.isLoading ? (
              <div className="flex items-center justify-center py-4 text-xs text-muted-foreground">
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                Loading vault...
              </div>
            ) : secretsQuery.isError ? (
              <div className="px-2 py-3 text-xs text-status-failed">
                Failed to load secrets.
              </div>
            ) : filtered.length === 0 ? (
              <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                {items.length === 0
                  ? "No secrets stored in vault yet."
                  : "No matching secret names."}
              </div>
            ) : (
              <ul className="space-y-0.5" role="listbox" aria-label="Vault secrets">
                {filtered.map((secret) => (
                  <li key={secret.name}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectRef(`\${secret:${secret.name}}`);
                        setOpen(false);
                      }}
                      className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono font-medium">
                          {secret.name}
                        </div>
                        {secret.description && (
                          <div className="truncate text-[11px] text-muted-foreground">
                            {secret.description}
                          </div>
                        )}
                      </div>
                      <span className="ml-2 shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {secret.backend}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-2 border-t border-border pt-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setOpen(false);
                setCreateOpen(true);
              }}
              className="h-7 w-full justify-start gap-1.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Create Secret...</span>
            </Button>
          </div>
        </div>
      )}

      {createOpen && (
        <CreateSecretModal
          onClose={() => setCreateOpen(false)}
          onCreated={(name) => {
            void queryClient.invalidateQueries({ queryKey: ["secrets"] });
            onSelectRef(`\${secret:${name}}`);
            setCreateOpen(false);
          }}
        />
      )}
    </div>
  );
}

interface CreateSecretModalProps {
  onClose: () => void;
  onCreated: (name: string) => void;
}

function CreateSecretModal({ onClose, onCreated }: CreateSecretModalProps) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const modalRef = useDialogFocus({ open: true, onClose });

  const putMutation = useMutation({
    mutationFn: async (payload: {
      secretName: string;
      secretValue: string;
      secretDescription: string;
    }) => {
      return api.put<SecretPutResponse>(
        `/api/v1/secrets/${encodeURIComponent(payload.secretName)}`,
        {
          value: payload.secretValue,
          description: payload.secretDescription.trim() || null,
        }
      );
    },
    onSuccess: (_data, variables) => {
      setValue("");
      pushToast(`Saved secret ${variables.secretName}`);
      onCreated(variables.secretName);
    },
    onError: (err) => {
      const parsed = extractApiValidationErrors(err);
      setErrorMsg(parsed.general);
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    e.stopPropagation();
    setErrorMsg(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg("Secret name is required.");
      return;
    }
    if (!value) {
      setErrorMsg("Secret value is required.");
      return;
    }
    putMutation.mutate({
      secretName: trimmedName,
      secretValue: value,
      secretDescription: description,
    });
  }

  return createPortal(
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label="Create Secret"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-5 text-card-foreground shadow-2xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold">Create Vault Secret</h3>
              <p className="text-xs text-muted-foreground">
                Write-only: encrypted at rest, never displayed again.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close create secret modal"
            className="h-7 w-7"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label
              htmlFor="vault-secret-name"
              className="mb-1 block text-xs font-medium"
            >
              Secret Name
            </label>
            <input
              id="vault-secret-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="GITHUB_TOKEN"
              autoComplete="off"
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          <div>
            <label
              htmlFor="vault-secret-value"
              className="mb-1 block text-xs font-medium"
            >
              Secret Value
            </label>
            <input
              id="vault-secret-value"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Paste secret value..."
              autoComplete="new-password"
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          <div>
            <label
              htmlFor="vault-secret-desc"
              className="mb-1 block text-xs font-medium"
            >
              Description <span className="text-muted-foreground">(optional)</span>
            </label>
            <input
              id="vault-secret-desc"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Used by GitHub MCP upstream"
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          {errorMsg && (
            <div className="rounded-md border border-status-failed/40 bg-status-failed/10 px-3 py-2 text-xs text-status-failed">
              {errorMsg}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClose}
              disabled={putMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={putMutation.isPending}
            >
              {putMutation.isPending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Saving...
                </>
              ) : (
                "Save & Insert Ref"
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
