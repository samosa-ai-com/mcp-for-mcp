import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface MenuAction {
  id?: string;
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  disabled?: boolean;
  destructive?: boolean;
}

export interface MenuProps {
  /** Accessible name for the trigger button. */
  label: string;
  items: MenuAction[];
  align?: "start" | "end";
  className?: string;
  triggerClassName?: string;
  triggerIcon?: LucideIcon;
  /** Visible text next to the trigger icon. Omit for an icon-only trigger. */
  triggerLabel?: string;
  /** Trigger style when `triggerLabel` or an icon-only trigger is used. */
  triggerVariant?: "ghost" | "outline";
}

const MENU_GAP = 6;
const VIEWPORT_MARGIN = 8;

export function Menu({
  label,
  items,
  align = "end",
  className,
  triggerClassName,
  triggerIcon: TriggerIcon = MoreHorizontal,
  triggerLabel,
  triggerVariant,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(
    null
  );
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const itemsRef = useRef(items);
  const anchorRef = useRef<{ top: number; left: number } | null>(null);
  const typeaheadRef = useRef<{
    buffer: string;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ buffer: "", timer: null });
  const menuId = useId();

  itemsRef.current = items;

  const focusItem = useCallback((index: number) => {
    const item = itemRefs.current[index];
    if (!item || item.disabled) return;
    item.focus();
    setActiveIndex(index);
  }, []);

  const enabledIndex = useCallback(
    (from: number, direction: 1 | -1): number => {
      const currentItems = itemsRef.current;
      const count = currentItems.length;
      if (count === 0) return -1;
      if (from < 0) {
        const start = direction === 1 ? -1 : count;
        for (let i = 1; i <= count; i += 1) {
          const idx = (((start + direction * i) % count) + count) % count;
          if (!currentItems[idx]?.disabled) return idx;
        }
        return -1;
      }
      for (let i = 1; i <= count; i += 1) {
        const idx = (((from + direction * i) % count) + count) % count;
        if (!currentItems[idx]?.disabled) return idx;
      }
      return -1;
    },
    []
  );

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setPosition(null);
    setActiveIndex(-1);
    if (typeaheadRef.current.timer) {
      clearTimeout(typeaheadRef.current.timer);
      typeaheadRef.current.timer = null;
    }
    typeaheadRef.current.buffer = "";
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const rect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const menuWidth = menuRect.width || 176;
    const menuHeight = menuRect.height || itemsRef.current.length * 36 + 8;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    let left = align === "end" ? rect.right - menuWidth : rect.left;
    left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(
        left,
        Math.max(VIEWPORT_MARGIN, viewportWidth - menuWidth - VIEWPORT_MARGIN)
      )
    );

    let top = rect.bottom + MENU_GAP;
    if (
      top + menuHeight > viewportHeight - VIEWPORT_MARGIN &&
      rect.top - MENU_GAP - menuHeight >= VIEWPORT_MARGIN
    ) {
      top = rect.top - MENU_GAP - menuHeight;
    } else if (top + menuHeight > viewportHeight - VIEWPORT_MARGIN) {
      top = Math.max(
        VIEWPORT_MARGIN,
        viewportHeight - menuHeight - VIEWPORT_MARGIN
      );
    }

    anchorRef.current = { top: rect.top, left: rect.left };
    setPosition({ top, left });
  }, [align]);

  // Move focus into the menu when it opens and position it before paint.
  useLayoutEffect(() => {
    if (!open) {
      itemRefs.current = [];
      return;
    }
    updatePosition();
    const first = enabledIndex(-1, 1);
    if (first >= 0) {
      focusItem(first);
    }
  }, [open, enabledIndex, focusItem, updatePosition]);

  // Close on outside click, Escape, Tab, scroll or resize.
  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      closeMenu(false);
    }

    function handleViewportChange() {
      closeMenu(false);
    }

    // Late scroll events and scrolling elsewhere leave the button in place;
    // only close when the menu would come loose from it.
    function handleScroll() {
      const rect = triggerRef.current?.getBoundingClientRect();
      const anchor = anchorRef.current;
      if (
        rect &&
        anchor &&
        Math.abs(rect.top - anchor.top) < 2 &&
        Math.abs(rect.left - anchor.left) < 2
      ) {
        return;
      }
      closeMenu(false);
    }

    function handleDocumentKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }
      if (event.key === "Tab") {
        // Close and return focus to the trigger; the browser then continues
        // from the trigger in document order.
        closeMenu(true);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [open, closeMenu]);

  useEffect(() => {
    const state = typeaheadRef.current;
    return () => {
      if (state.timer) {
        clearTimeout(state.timer);
      }
    };
  }, []);

  function activateItem(index: number) {
    const item = itemsRef.current[index];
    if (!item || item.disabled) return;
    setOpen(false);
    setPosition(null);
    setActiveIndex(-1);
    triggerRef.current?.focus();
    item.onSelect();
  }

  function handleTypeahead(character: string) {
    const state = typeaheadRef.current;
    if (state.timer) clearTimeout(state.timer);
    state.buffer += character.toLowerCase();
    state.timer = setTimeout(() => {
      state.buffer = "";
      state.timer = null;
    }, 600);

    const currentItems = itemsRef.current;
    const count = currentItems.length;
    if (count === 0) return;
    const start = activeIndex >= 0 ? activeIndex : -1;
    for (let i = 1; i <= count; i += 1) {
      const idx = (((start + i) % count) + count) % count;
      const item = currentItems[idx];
      if (
        item &&
        !item.disabled &&
        item.label.toLowerCase().startsWith(state.buffer)
      ) {
        focusItem(idx);
        return;
      }
    }
  }

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const currentItems = itemsRef.current;
    const count = currentItems.length;
    if (count === 0) return;

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        const next = enabledIndex(activeIndex, 1);
        if (next >= 0) focusItem(next);
        return;
      }
      case "ArrowUp": {
        event.preventDefault();
        const next = enabledIndex(activeIndex, -1);
        if (next >= 0) focusItem(next);
        return;
      }
      case "Home": {
        event.preventDefault();
        const first = enabledIndex(-1, 1);
        if (first >= 0) focusItem(first);
        return;
      }
      case "End": {
        event.preventDefault();
        const last = enabledIndex(-1, -1);
        if (last >= 0) focusItem(last);
        return;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        const target =
          activeIndex >= 0
            ? activeIndex
            : itemRefs.current.findIndex(
                (node) => node === document.activeElement
              );
        if (target >= 0) activateItem(target);
        return;
      }
      case "Escape": {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }
      default: {
        if (
          event.key.length === 1 &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          /\S/.test(event.key)
        ) {
          event.preventDefault();
          handleTypeahead(event.key);
        }
      }
    }
  }

  const panel = open
    ? createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          aria-orientation="vertical"
          tabIndex={-1}
          onKeyDown={handleMenuKeyDown}
          style={{
            position: "fixed",
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            // Not visibility: a hidden element cannot take focus.
            opacity: position ? 1 : 0,
            zIndex: 60,
          }}
          className={cn(
            "z-[60] min-w-44 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg",
            className
          )}
        >
          {items.map((item, index) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id ?? item.label}
                ref={(node) => {
                  itemRefs.current[index] = node;
                }}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled}
                onClick={() => activateItem(index)}
                onMouseEnter={() => {
                  focusItem(index);
                }}
                className={cn(
                  "flex w-full min-h-10 items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9",
                  item.destructive &&
                    "text-status-failed hover:bg-status-failed/10 hover:text-status-failed focus-visible:bg-status-failed/10 focus-visible:text-status-failed"
                )}
              >
                {Icon && (
                  <Icon
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                )}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>,
        document.body
      )
    : null;

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant={triggerVariant ?? (triggerLabel ? "outline" : "ghost")}
        size={triggerLabel ? "default" : "icon"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            setOpen(true);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className={cn("shrink-0", triggerLabel && "gap-2", triggerClassName)}
      >
        <TriggerIcon className="h-4 w-4" aria-hidden="true" />
        {triggerLabel && <span>{triggerLabel}</span>}
      </Button>
      {panel}
    </>
  );
}
