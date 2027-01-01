import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: LucideIcon;
  disabled?: boolean;
  tone?: "default" | "positive" | "negative";
}

export interface SegmentedControlProps<T extends string> {
  label: string;
  value: T;
  onValueChange: (value: T) => void;
  options: SegmentedControlOption<T>[];
  className?: string;
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  label,
  value,
  onValueChange,
  options,
  className,
  disabled = false,
}: SegmentedControlProps<T>) {
  const buttonsRef = React.useRef<Array<HTMLButtonElement | null>>([]);

  const enabledIndices = options
    .map((option, index) => (!disabled && !option.disabled ? index : -1))
    .filter((index) => index >= 0);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const activeTabIndex =
    selectedIndex >= 0 && enabledIndices.includes(selectedIndex)
      ? selectedIndex
      : (enabledIndices[0] ?? -1);

  function handleKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) {
    if (disabled || enabledIndices.length === 0) return;

    const currentPos = enabledIndices.indexOf(index);
    let nextIndex: number | null = null;

    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      const nextPos =
        currentPos === -1 ? 0 : (currentPos + 1) % enabledIndices.length;
      nextIndex = enabledIndices[nextPos];
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      const nextPos =
        currentPos === -1
          ? enabledIndices.length - 1
          : (currentPos - 1 + enabledIndices.length) % enabledIndices.length;
      nextIndex = enabledIndices[nextPos];
    } else if (event.key === "Home") {
      nextIndex = enabledIndices[0];
    } else if (event.key === "End") {
      nextIndex = enabledIndices[enabledIndices.length - 1];
    }

    if (nextIndex === null) return;

    event.preventDefault();
    buttonsRef.current[nextIndex]?.focus();
    onValueChange(options[nextIndex].value);
  }

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={cn(
        "flex min-h-10 w-fit max-w-full flex-wrap items-center gap-0.5 rounded-md border border-border bg-muted p-0.5 sm:min-h-8",
        className
      )}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        const Icon = option.icon;
        const tone = option.tone ?? "default";
        const optionDisabled = disabled || option.disabled;
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttonsRef.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={!optionDisabled && index === activeTabIndex ? 0 : -1}
            disabled={optionDisabled}
            onClick={() => onValueChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "inline-flex min-h-10 max-w-full shrink-0 items-center justify-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[26px]",
              selected
                ? [
                    "shadow-xs ring-1 ring-border",
                    tone === "positive"
                      ? "bg-status-healthy/10 text-status-healthy"
                      : tone === "negative"
                        ? "bg-status-failed/10 text-status-failed"
                        : "bg-card text-foreground",
                  ]
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {Icon && <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
