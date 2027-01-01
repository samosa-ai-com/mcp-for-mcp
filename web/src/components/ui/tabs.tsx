import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface TabItem<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: LucideIcon;
  id?: string;
  panelId?: string;
}

export interface TabsProps<T extends string> {
  label: string;
  value: T;
  onValueChange: (value: T) => void;
  items: TabItem<T>[];
  idPrefix?: string;
  className?: string;
}

export interface TabPanelProps extends React.HTMLAttributes<HTMLDivElement> {
  id: string;
  labelledBy: string;
}

export function TabPanel({
  id,
  labelledBy,
  className,
  ...props
}: TabPanelProps) {
  return (
    <div
      id={id}
      role="tabpanel"
      aria-labelledby={labelledBy}
      className={className}
      {...props}
    />
  );
}

const EDGE_FADE_PX = 24;

export function Tabs<T extends string>({
  label,
  value,
  onValueChange,
  items,
  idPrefix,
  className,
}: TabsProps<T>) {
  const generatedPrefix = React.useId();
  const resolvedPrefix = idPrefix ?? generatedPrefix;
  const buttonsRef = React.useRef<Array<HTMLButtonElement | null>>([]);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = React.useState({ left: false, right: false });

  const updateOverflow = React.useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    const left = maxScroll > 0 && el.scrollLeft > 1;
    const right = maxScroll > 0 && el.scrollLeft < maxScroll - 1;
    setOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right }
    );
  }, []);

  React.useEffect(() => {
    updateOverflow();
    const el = listRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateOverflow, { passive: true });
    window.addEventListener("resize", updateOverflow);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateOverflow);
      observer.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", updateOverflow);
      window.removeEventListener("resize", updateOverflow);
      observer?.disconnect();
    };
  }, [items.length, updateOverflow]);

  // Keep the selected tab inside the visible part of the scrolling row.
  React.useEffect(() => {
    const index = items.findIndex((item) => item.value === value);
    const el = listRef.current;
    const button = index >= 0 ? buttonsRef.current[index] : null;
    if (!el || !button) return;
    const left = button.offsetLeft;
    const right = left + button.offsetWidth;
    if (left < el.scrollLeft) {
      el.scrollLeft = left;
    } else if (right > el.scrollLeft + el.clientWidth) {
      el.scrollLeft = Math.max(0, right - el.clientWidth);
    }
    updateOverflow();
  }, [items, updateOverflow, value]);

  function handleKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % items.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) return;

    event.preventDefault();
    const next = items[nextIndex];
    buttonsRef.current[nextIndex]?.focus();
    onValueChange(next.value);
  }

  let maskImage: string | undefined;
  if (overflow.left && overflow.right) {
    maskImage = `linear-gradient(to right, transparent, black ${EDGE_FADE_PX}px, black calc(100% - ${EDGE_FADE_PX}px), transparent)`;
  } else if (overflow.right) {
    maskImage = `linear-gradient(to right, black calc(100% - ${EDGE_FADE_PX}px), transparent)`;
  } else if (overflow.left) {
    maskImage = `linear-gradient(to right, transparent, black ${EDGE_FADE_PX}px)`;
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      data-edge-fade={
        overflow.left && overflow.right
          ? "both"
          : overflow.right
            ? "right"
            : overflow.left
              ? "left"
              : undefined
      }
      style={
        maskImage
          ? { maskImage, WebkitMaskImage: maskImage }
          : undefined
      }
      className={cn(
        "relative flex min-w-0 gap-2 overflow-x-auto shadow-[inset_0_-1px_0_var(--border)]",
        className
      )}
    >
      {items.map((item, index) => {
        const selected = item.value === value;
        const Icon = item.icon;
        const tabId = item.id ?? `${resolvedPrefix}-tab-${item.value}`;
        return (
          <button
            key={item.value}
            id={tabId}
            ref={(node) => {
              buttonsRef.current[index] = node;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={item.panelId}
            tabIndex={selected ? 0 : -1}
            onClick={() => onValueChange(item.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-3 pb-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-9",
              selected
                ? "border-primary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}
