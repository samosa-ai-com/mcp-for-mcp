import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const openDialogStack: HTMLElement[] = [];

function isTopmostDialog(container: HTMLElement): boolean {
  // React runs child effects before parent effects when nested dialogs mount
  // in the same commit, so check DOM containment first and fall back to stack order.
  const idx = openDialogStack.lastIndexOf(container);
  if (idx === -1) return false;
  for (let i = 0; i < openDialogStack.length; i += 1) {
    const other = openDialogStack[i];
    if (other === container) continue;
    if (container.contains(other)) {
      return false;
    }
    if (other.contains(container)) {
      continue;
    }
    if (i > idx) {
      return false;
    }
  }
  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => {
      if (el.hasAttribute("hidden")) return false;
      if (el.getAttribute("aria-hidden") === "true") return false;
      if (el.closest("[hidden], [aria-hidden='true']")) return false;
      return true;
    }
  );
}

export interface UseDialogFocusOptions<T extends HTMLElement = HTMLDivElement> {
  open: boolean;
  onClose?: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  containerRef?: RefObject<T | null>;
  restoreFocus?: boolean;
}

/**
 * Shared accessibility hook for `role="dialog"` modals, drawers, and popovers:
 * - Moves initial focus into the dialog (to `initialFocusRef` or first focusable)
 * - Contains `Tab` / `Shift+Tab` inside the topmost open dialog
 * - Dismisses only the topmost open dialog on `Escape`
 * - Restores focus to the previously focused element on close/unmount
 */
export function useDialogFocus<T extends HTMLElement = HTMLDivElement>({
  open,
  onClose,
  initialFocusRef,
  containerRef: externalRef,
  restoreFocus = true,
}: UseDialogFocusOptions<T>): RefObject<T | null> {
  const internalRef = useRef<T | null>(null);
  const ref = externalRef ?? internalRef;
  const onCloseRef = useRef(onClose);
  const restoreFocusRef = useRef(restoreFocus);
  const initialFocusRefHolder = useRef(initialFocusRef);

  onCloseRef.current = onClose;
  restoreFocusRef.current = restoreFocus;
  initialFocusRefHolder.current = initialFocusRef;

  useEffect(() => {
    if (!open) return;
    const container = ref.current;
    if (!container) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    openDialogStack.push(container);

    // Move initial focus inside the dialog if it isn't already there.
    const preferred = initialFocusRefHolder.current?.current;
    if (preferred && container.contains(preferred)) {
      preferred.focus();
    } else if (!container.contains(document.activeElement)) {
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        if (!container.hasAttribute("tabindex")) {
          container.setAttribute("tabindex", "-1");
        }
        container.focus();
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (!isTopmostDialog(container!)) {
        return;
      }

      if (event.key === "Escape") {
        if (onCloseRef.current) {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }
        return;
      }

      if (event.key === "Tab") {
        const focusables = getFocusableElements(container!);
        if (focusables.length === 0) {
          event.preventDefault();
          container!.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !container!.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !container!.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      const idx = openDialogStack.lastIndexOf(container);
      if (idx !== -1) {
        openDialogStack.splice(idx, 1);
      }
      if (
        restoreFocusRef.current &&
        previouslyFocused &&
        previouslyFocused.isConnected
      ) {
        previouslyFocused.focus();
      }
    };
  }, [open, ref]);

  return ref;
}
