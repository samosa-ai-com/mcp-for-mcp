import { useId } from "react";
import { cn } from "@/lib/utils";

export interface BrandMarkProps {
  className?: string;
  /**
   * Accessible label when the mark is rendered standalone (no adjacent text).
   * When omitted, the SVG is marked `aria-hidden="true"` as decorative.
   */
  title?: string;
  /**
   * "accent" renders the central gateway hub in primary color and the
   * conduits/nodes in currentColor (subtle hierarchy in light & dark mode).
   * "mono" renders the entire mark purely in currentColor.
   */
  tone?: "accent" | "mono";
}

/**
 * Geometric product mark for MCP for MCP:
 * a single unified client socket routed through a central gateway hub
 * out to three upstream MCP server nodes.
 */
export function BrandMark({
  className,
  title,
  tone = "accent",
}: BrandMarkProps) {
  const titleId = useId();
  const isStandalone = Boolean(title);
  const hubClass = tone === "accent" ? "text-primary" : undefined;

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn("h-5 w-5 shrink-0", className)}
      role={isStandalone ? "img" : undefined}
      aria-labelledby={isStandalone ? titleId : undefined}
      aria-hidden={isStandalone ? undefined : true}
      focusable="false"
    >
      {isStandalone && <title id={titleId}>{title}</title>}

      {/* Unified client endpoint socket */}
      <circle
        cx="4.25"
        cy="12"
        r="2"
        stroke="currentColor"
        strokeWidth="1.8"
      />

      {/* Trunk conduit */}
      <path
        d="M6.25 12H8.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />

      {/* Fan-out conduits to upstream servers */}
      <path
        d="M14.25 9.6C16.1 9.6 16.3 5.5 18.4 5.5"
        stroke="currentColor"
        strokeOpacity="0.9"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <path
        d="M14.25 12H18.4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <path
        d="M14.25 14.4C16.1 14.4 16.3 18.5 18.4 18.5"
        stroke="currentColor"
        strokeOpacity="0.9"
        strokeWidth="1.8"
        strokeLinecap="round"
      />

      {/* Central gateway hub with transparent inner aperture */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M10.75 7H12.25C13.6307 7 14.75 8.11929 14.75 9.5V14.5C14.75 15.8807 13.6307 17 12.25 17H10.75C9.36929 17 8.25 15.8807 8.25 14.5V9.5C8.25 8.11929 9.36929 7 10.75 7ZM11.5 10.35C10.5887 10.35 9.85 11.0887 9.85 12C9.85 12.9113 10.5887 13.65 11.5 13.65C12.4113 13.65 13.15 12.9113 13.15 12C13.15 11.0887 12.4113 10.35 11.5 10.35Z"
        fill="currentColor"
        className={hubClass}
      />

      {/* Upstream MCP server nodes */}
      <circle cx="20" cy="5.5" r="2" fill="currentColor" fillOpacity="0.85" />
      <circle cx="20" cy="12" r="2" fill="currentColor" />
      <circle cx="20" cy="18.5" r="2" fill="currentColor" fillOpacity="0.85" />
    </svg>
  );
}
