/* eslint-disable react-refresh/only-export-components */
import { useEffect, useState } from "react";
import { Check, AlertCircle } from "lucide-react";
import { subscribeCopyEvents } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

export interface ToastMessage {
  id: number;
  title: string;
  variant: "default" | "destructive";
}

type ToastListener = (toast: ToastMessage) => void;
const toastListeners = new Set<ToastListener>();
let nextToastId = 1;

export function pushToast(
  title: string,
  variant: "default" | "destructive" = "default"
): void {
  const item: ToastMessage = { id: nextToastId++, title, variant };
  for (const listener of toastListeners) {
    listener(item);
  }
}

export function ToastViewport() {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  useEffect(() => {
    const addToast = (item: ToastMessage) => {
      setToasts((prev) => [...prev.slice(-3), item]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== item.id));
      }, 2600);
    };
    toastListeners.add(addToast);

    const unsubCopy = subscribeCopyEvents((res) => {
      if (res.ok) {
        pushToast(res.label ? `Copied ${res.label}` : "Copied to clipboard");
      } else {
        pushToast(
          res.error ?? "Copy failed — please copy manually",
          "destructive"
        );
      }
    });

    return () => {
      toastListeners.delete(addToast);
      unsubCopy();
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-4 right-4 z-50 flex flex-col gap-2"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cn(
            "flex items-center gap-2 rounded-md border px-3.5 py-2.5 text-sm shadow-lg",
            t.variant === "destructive"
              ? "border-destructive/40 bg-destructive text-destructive-foreground"
              : "border-border bg-popover text-popover-foreground"
          )}
        >
          {t.variant === "destructive" ? (
            <AlertCircle className="h-4 w-4 shrink-0" />
          ) : (
            <Check className="h-4 w-4 shrink-0 text-status-healthy" />
          )}
          <span>{t.title}</span>
        </div>
      ))}
    </div>
  );
}
