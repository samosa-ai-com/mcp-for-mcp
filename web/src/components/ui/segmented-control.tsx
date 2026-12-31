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
  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        "flex min-h-10 w-fit max-w-full flex-wrap items-center gap-0.5 rounded-md border border-border bg-muted p-0.5 sm:min-h-8",
        className
      )}
    >
      {options.map((option) => {
        const selected = option.value === value;
        const Icon = option.icon;
        const tone = option.tone ?? "default";
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            disabled={disabled || option.disabled}
            onClick={() => onValueChange(option.value)}
            className={cn(
              "inline-flex min-h-[34px] max-w-full shrink-0 items-center justify-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[26px]",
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
