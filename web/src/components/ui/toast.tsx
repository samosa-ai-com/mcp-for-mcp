/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Check, X } from "lucide-react";
import { subscribeCopyEvents } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

export interface ToastMessage {
  id: number;
  title: string;
  variant: "default" | "destructive";
}

const DEFAULT_DURATION_MS = 2600;
const DESTRUCTIVE_DURATION_MS = 6000;
const MAX_VISIBLE_TOASTS = 4;

type PauseReason = "hover" | "focus";

interface ToastTimerEntry {
  timerId: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number | null;
  pausedReasons: Set<PauseReason>;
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
  const timersRef = useRef(new Map<number, ToastTimerEntry>());
  const orderRef = useRef<number[]>([]);

  const clearTimerEntry = useCallback((id: number) => {
    const entry = timersRef.current.get(id);
    if (entry?.timerId !== null && entry?.timerId !== undefined) {
      clearTimeout(entry.timerId);
    }
    timersRef.current.delete(id);
  }, []);

  const dismissToast = useCallback(
    (id: number) => {
      clearTimerEntry(id);
      orderRef.current = orderRef.current.filter((entryId) => entryId !== id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    },
    [clearTimerEntry]
  );

  const scheduleTimer = useCallback(
    (id: number, entry: ToastTimerEntry) => {
      if (entry.timerId !== null) {
        clearTimeout(entry.timerId);
        entry.timerId = null;
      }
      if (entry.pausedReasons.size > 0) {
        entry.startedAt = null;
        return;
      }
      const delay = Math.max(0, entry.remainingMs);
      entry.startedAt = Date.now();
      entry.timerId = setTimeout(() => {
        dismissToast(id);
      }, delay);
    },
    [dismissToast]
  );

  const pauseToast = useCallback((id: number, reason: PauseReason) => {
    const entry = timersRef.current.get(id);
    if (!entry) return;
    entry.pausedReasons.add(reason);
    if (entry.timerId !== null) {
      clearTimeout(entry.timerId);
      entry.timerId = null;
      if (entry.startedAt !== null) {
        const elapsed = Date.now() - entry.startedAt;
        entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
        entry.startedAt = null;
      }
    }
  }, []);

  const resumeToast = useCallback(
    (id: number, reason: PauseReason) => {
      const entry = timersRef.current.get(id);
      if (!entry) return;
      entry.pausedReasons.delete(reason);
      if (entry.pausedReasons.size === 0 && entry.timerId === null) {
        scheduleTimer(id, entry);
      }
    },
    [scheduleTimer]
  );

  useEffect(() => {
    const timers = timersRef.current;

    const addToast = (item: ToastMessage) => {
      const duration =
        item.variant === "destructive"
          ? DESTRUCTIVE_DURATION_MS
          : DEFAULT_DURATION_MS;

      const nextOrder = [...orderRef.current, item.id];
      while (nextOrder.length > MAX_VISIBLE_TOASTS) {
        const evictedId = nextOrder.shift();
        if (evictedId !== undefined) {
          clearTimerEntry(evictedId);
        }
      }
      orderRef.current = nextOrder;

      const entry: ToastTimerEntry = {
        timerId: null,
        remainingMs: duration,
        startedAt: null,
        pausedReasons: new Set(),
      };
      timers.set(item.id, entry);
      scheduleTimer(item.id, entry);

      setToasts((prev) => [...prev.slice(-(MAX_VISIBLE_TOASTS - 1)), item]);
    };
    toastListeners.add(addToast);

    const unsubCopy = subscribeCopyEvents((res) => {
      if (res.ok) {
        pushToast(res.label ? `Copied ${res.label}` : "Copied to clipboard");
      } else {
        pushToast(
          res.error ?? "Copy failed. Copy it manually.",
          "destructive"
        );
      }
    });

    return () => {
      toastListeners.delete(addToast);
      unsubCopy();
      for (const entry of timers.values()) {
        if (entry.timerId !== null) {
          clearTimeout(entry.timerId);
        }
      }
      timers.clear();
      orderRef.current = [];
    };
  }, [clearTimerEntry, scheduleTimer]);

  return (
    <div
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.variant === "destructive" ? "alert" : "status"}
          onMouseEnter={() => pauseToast(t.id, "hover")}
          onMouseLeave={() => resumeToast(t.id, "hover")}
          onFocus={() => pauseToast(t.id, "focus")}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              resumeToast(t.id, "focus");
            }
          }}
          className={cn(
            "pointer-events-auto flex items-center gap-2 rounded-md border px-3.5 py-2.5 text-sm shadow-lg",
            t.variant === "destructive"
              ? "border-destructive/40 bg-destructive text-destructive-foreground"
              : "border-border bg-popover text-popover-foreground"
          )}
        >
          {t.variant === "destructive" ? (
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Check
              className="h-4 w-4 shrink-0 text-status-healthy"
              aria-hidden="true"
            />
          )}
          <span className="flex-1">{t.title}</span>
          <button
            type="button"
            onClick={() => dismissToast(t.id)}
            aria-label="Dismiss notification"
            className={cn(
              "ml-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2",
              t.variant === "destructive"
                ? "text-destructive-foreground/80 opacity-80 focus-visible:ring-destructive-foreground"
                : "text-muted-foreground opacity-70 hover:text-foreground focus-visible:ring-ring"
            )}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
