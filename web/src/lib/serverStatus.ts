export interface ServerStatusVisual {
  label: string;
  dotClass: string;
  textClass: string;
  pulse: boolean;
}

/**
 * Shared status labels and dot colours for servers on the Overview and Servers
 * pages. Healthy stays quiet; only problem states carry coloured text.
 */
export function getServerStatusVisual(
  state: string | null | undefined,
  enabled = true
): ServerStatusVisual {
  if (!enabled || state === "disabled") {
    return {
      label: "Off",
      dotClass: "bg-status-disabled",
      textClass: "text-muted-foreground",
      pulse: false,
    };
  }
  switch (state) {
    case "healthy":
      return {
        label: "Healthy",
        dotClass: "bg-status-healthy",
        textClass: "text-muted-foreground",
        pulse: false,
      };
    case "degraded":
      return {
        label: "Degraded",
        dotClass: "bg-status-degraded",
        textClass: "text-status-degraded",
        pulse: false,
      };
    case "restarting":
      return {
        label: "Restarting",
        dotClass: "bg-status-degraded",
        textClass: "text-status-degraded",
        pulse: true,
      };
    case "starting":
      return {
        label: "Starting",
        dotClass: "bg-status-starting",
        textClass: "text-status-starting",
        pulse: true,
      };
    case "failed":
      return {
        label: "Failed",
        dotClass: "bg-status-failed",
        textClass: "text-status-failed",
        pulse: false,
      };
    default:
      return {
        label: "Unknown",
        dotClass: "bg-status-unknown",
        textClass: "text-muted-foreground",
        pulse: false,
      };
  }
}
