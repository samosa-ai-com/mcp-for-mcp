import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  MinusCircle,
  Play,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatDurationMs } from "@/lib/format";
import {
  formatTransportLabel,
  type ServerTestResponseDTO,
  type TestStageDTO,
} from "./utils";

const STAGE_LABELS: Record<TestStageDTO["stage"], string> = {
  resolve: "1. Resolve",
  connect: "2. Connect",
  initialize: "3. Initialize",
  discover: "4. Discover",
};

interface LiveTesterPanelProps {
  result: ServerTestResponseDTO | null;
  isTesting: boolean;
  errorMessage?: string | null;
  onRunTest?: () => void;
  title?: string;
  compact?: boolean;
}

export function LiveTesterPanel({
  result,
  isTesting,
  errorMessage,
  onRunTest,
  title = "Connection test",
  compact = false,
}: LiveTesterPanelProps) {
  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>({});
  const [showCatalog, setShowCatalog] = useState(false);

  const toggleStage = (stage: string) => {
    setExpandedStages((prev) => ({ ...prev, [stage]: !prev[stage] }));
  };

  const maxStageMs = result
    ? Math.max(
        1,
        ...result.stages.map((s) => s.duration_ms ?? 0),
        result.total_duration_ms || 1
      )
    : 1;

  return (
    <div
      className={cn(
        "rounded-lg border border-border bg-muted/30",
        compact ? "p-3" : "p-4"
      )}
      data-testid="live-tester-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">{title}</h3>
          {result && !isTesting && (
            <>
              <Badge variant={result.ok ? "healthy" : "failed"}>
                {result.ok ? "Passed" : "Failed"}
              </Badge>
              <Badge variant="outline" className="text-xs">
                {formatTransportLabel(result.transport_tested)}
              </Badge>
              <span className="font-mono text-xs text-muted-foreground">
                {formatDurationMs(result.total_duration_ms)}
              </span>
            </>
          )}
        </div>

        {onRunTest && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onRunTest}
            disabled={isTesting}
            className="h-8 gap-1.5 text-xs"
          >
            {isTesting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Testing…
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5" />
                Run test
              </>
            )}
          </Button>
        )}
      </div>

      {errorMessage && (
        <div className="mt-3 rounded-md border border-status-failed/40 bg-status-failed/10 px-3 py-2 text-xs text-status-failed">
          {errorMessage}
        </div>
      )}

      {isTesting && (
        <div className="mt-3 space-y-2">
          {(["resolve", "connect", "initialize", "discover"] as const).map(
            (stage) => (
              <div
                key={stage}
                className="flex items-center justify-between rounded-md border border-border/60 bg-card/60 px-3 py-2 text-xs text-muted-foreground"
              >
                <span className="font-medium">{STAGE_LABELS[stage]}</span>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              </div>
            )
          )}
        </div>
      )}

      {!isTesting && !result && !errorMessage && (
        <p className="mt-2 text-xs text-muted-foreground">
          Runs a separate Resolve, Connect, Initialize, and Discover check without
          affecting active connections.
        </p>
      )}

      {!isTesting && result && (
        <div className="mt-3 space-y-2">
          {result.stages.map((stage) => {
            const hasDiagnostics =
              Boolean(stage.error) ||
              Boolean(stage.diagnostics && stage.diagnostics.length > 0) ||
              Boolean(stage.detail && Object.keys(stage.detail).length > 0);
            const isExpanded = Boolean(expandedStages[stage.stage]);
            const barWidthPct =
              stage.status === "skipped"
                ? 0
                : Math.max(4, Math.min(100, Math.round((stage.duration_ms / maxStageMs) * 100)));

            return (
              <div
                key={stage.stage}
                data-testid={`tester-stage-${stage.stage}`}
                className={cn(
                  "rounded-md border px-3 py-2 transition-colors",
                  stage.status === "passed" &&
                    "border-status-healthy/25 bg-card",
                  stage.status === "failed" &&
                    "border-status-failed/40 bg-status-failed/5",
                  stage.status === "skipped" &&
                    "border-border/60 bg-muted/40 opacity-75"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {stage.status === "passed" && (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" />
                    )}
                    {stage.status === "failed" && (
                      <XCircle className="h-4 w-4 shrink-0 text-status-failed" />
                    )}
                    {stage.status === "skipped" && (
                      <MinusCircle className="h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="shrink-0 whitespace-nowrap text-xs font-semibold">
                      {STAGE_LABELS[stage.stage] ?? stage.stage}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {stage.summary}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">
                      {stage.status === "skipped"
                        ? "skipped"
                        : formatDurationMs(stage.duration_ms)}
                    </span>
                    {hasDiagnostics && (
                      <button
                        type="button"
                        onClick={() => toggleStage(stage.stage)}
                        aria-expanded={isExpanded}
                        aria-label={`Toggle diagnostics for ${stage.stage}`}
                        className="inline-flex items-center gap-0.5 rounded-sm px-1.5 py-0.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                        <span>Diagnostics</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Proportional timing bar */}
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      stage.status === "passed" && "bg-status-healthy",
                      stage.status === "failed" && "bg-status-failed",
                      stage.status === "skipped" && "bg-transparent"
                    )}
                    style={{ width: `${barWidthPct}%` }}
                  />
                </div>

                {isExpanded && hasDiagnostics && (
                  <div className="mt-2 space-y-1.5 rounded-sm border border-border/70 bg-background/80 p-2 font-mono text-xs">
                    {stage.error && (
                      <div className="whitespace-pre-wrap break-words text-status-failed">
                        Error: {stage.error}
                      </div>
                    )}
                    {stage.diagnostics && stage.diagnostics.length > 0 && (
                      <div className="space-y-0.5 text-muted-foreground">
                        {stage.diagnostics.map((line, idx) => (
                          <div key={idx} className="whitespace-pre-wrap break-words">
                            {line}
                          </div>
                        ))}
                      </div>
                    )}
                    {stage.detail && Object.keys(stage.detail).length > 0 && (
                      <pre className="overflow-x-auto text-xs text-muted-foreground">
                        {JSON.stringify(stage.detail, null, 2)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {result.discovered && (
            <div className="rounded-md border border-border bg-card px-3 py-2 text-xs">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <span className="font-medium">Found:</span>
                  <span className="font-mono text-muted-foreground">
                    {result.discovered.tools?.length ?? 0} tools
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {result.discovered.resources?.length ?? 0} resources
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {result.discovered.prompts?.length ?? 0} prompts
                  </span>
                </div>
                {(result.discovered.tools?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowCatalog((prev) => !prev)}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    {showCatalog ? "Hide tools" : "Preview tools"}
                  </button>
                )}
              </div>
              {showCatalog && result.discovered.tools && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {result.discovered.tools.map((tool) => (
                    <span
                      key={tool.exposed_name}
                      title={
                        tool.original_name !== tool.exposed_name
                          ? `Original: ${tool.original_name}`
                          : undefined
                      }
                      className="font-mono text-xs"
                    >
                      {tool.exposed_name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
