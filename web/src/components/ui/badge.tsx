import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * If it has an outline or a filled shape, you can click it. Badges label
 * non-interactive information, so they are plain inline text with no border,
 * background, rounded pill or padding (controls use Button, links or tabs).
 */
const badgeVariants = cva(
  "inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium",
  {
    variants: {
      variant: {
        default: "text-primary",
        // Secondary stays medium-weight high-contrast neutral; outline stays lighter-weight muted text.
        secondary: "text-secondary-foreground",
        outline: "font-normal text-muted-foreground",
        healthy:
          "text-status-healthy before:inline-block before:h-1.5 before:w-1.5 before:shrink-0 before:rounded-full before:bg-status-healthy before:content-[''] has-[svg]:before:hidden",
        degraded:
          "text-status-degraded before:inline-block before:h-1.5 before:w-1.5 before:shrink-0 before:rounded-full before:bg-status-degraded before:content-[''] has-[svg]:before:hidden",
        failed:
          "text-status-failed before:inline-block before:h-1.5 before:w-1.5 before:shrink-0 before:rounded-full before:bg-status-failed before:content-[''] has-[svg]:before:hidden",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}
