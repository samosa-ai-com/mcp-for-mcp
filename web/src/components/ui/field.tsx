import * as React from "react";
import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils";

type ControlSize = "default" | "sm";

const fieldBase =
  "w-full rounded-md border border-input bg-card text-foreground shadow-xs transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-status-failed";

const controlVariants = cva(fieldBase, {
  variants: {
    controlSize: {
      default: "h-10 px-3 text-sm sm:h-9",
      sm: "h-10 px-2.5 text-xs sm:h-8",
    },
  },
  defaultVariants: {
    controlSize: "default",
  },
});

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  controlSize?: ControlSize;
  mono?: boolean;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, controlSize, mono, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        "flex",
        controlVariants({ controlSize }),
        mono && "font-mono text-xs",
        className
      )}
      {...props}
    />
  )
);
Input.displayName = "Input";

export interface TextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, mono, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        "flex min-h-[120px] resize-y px-3 py-2 text-sm",
        fieldBase,
        mono && "font-mono text-xs",
        className
      )}
      {...props}
    />
  )
);
Textarea.displayName = "Textarea";

export interface SelectProps
  extends React.SelectHTMLAttributes<HTMLSelectElement> {
  controlSize?: ControlSize;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, controlSize, ...props }, ref) => (
    <select
      ref={ref}
      className={cn("flex", controlVariants({ controlSize }), className)}
      {...props}
    />
  )
);
Select.displayName = "Select";

export const Label = React.forwardRef<
  HTMLLabelElement,
  React.LabelHTMLAttributes<HTMLLabelElement>
>(({ className, ...props }, ref) => (
  <label
    ref={ref}
    className={cn(
      "text-xs font-medium text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
      className
    )}
    {...props}
  />
));
Label.displayName = "Label";

export const Checkbox = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    type="checkbox"
    className={cn(
      "h-4 w-4 shrink-0 rounded-sm accent-primary-action focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
      className
    )}
    {...props}
  />
));
Checkbox.displayName = "Checkbox";
