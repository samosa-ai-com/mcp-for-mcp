import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Copy,
  Pause,
  Play,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { useSseEvent } from "@/lib/sse";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  type UpstreamServerDTO,
  type UpstreamServerStderrResponse,
} from "./utils";

interface StderrDrawerProps {
  server: UpstreamServerDTO | null;
  onClose: () => void;
}

export function StderrDrawer({ server, onClose }: StderrDrawerProps) {
  const [liveLines, setLiveLines] = useState<string[]>([]);
  const [cleared, setCleared] = useState(false);
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const dialogRef = useDialogFocus({ open: Boolean(server), onClose });
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const stderrQuery = useQuery({
    queryKey: ["server-stderr", server?.id],
    queryFn: () =>
      api.get<UpstreamServerStderrResponse>(
        `/api/v1/servers/${server!.id}/stderr`
      ),
    enabled: Boolean(server),
    staleTime: 0,
  });

  // Reset local buffer when switching servers
  useEffect(() => {
    setLiveLines([]);
    setCleared(false);
    setPaused(false);
  }, [server?.id]);

  useSseEvent("server.stderr", (event) => {
    if (!server || paused) return;
    if (
      event.server_id !== server.id &&
      event.server_slug !== server.slug
    ) {
      return;
    }
    setLiveLines((prev) => [...prev.slice(-999), event.line]);
  });

  const baseLines = cleared ? [] : stderrQuery.data?.lines ?? [];
  const allLines = [...baseLines, ...liveLines];

  useEffect(() => {
    if (!autoScroll || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [allLines.length, autoScroll]);

  if (!server) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Stderr logs for ${server.display_name}`}
      className="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card text-card-foreground shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
              <Terminal className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold">
                  Stderr Tail — {server.display_name}
                </h2>
                <Badge variant="outline" className="font-mono text-[11px]">
                  {server.slug}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                Buffered &amp; live SSE stderr output (redacted by gateway)
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close stderr drawer"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-5 py-2.5">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-mono">
              {allLines.length} line{allLines.length === 1 ? "" : "s"}
            </span>
            {stderrQuery.data && (
              <span>
                (buffer {stderrQuery.data.total_buffered}/
                {stderrQuery.data.buffer_capacity})
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <label className="mr-1 inline-flex cursor-pointer items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
                className="rounded border-input"
              />
              <span>Auto-scroll</span>
            </label>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPaused((p) => !p)}
              className="h-7 gap-1 px-2 text-xs"
            >
              {paused ? (
                <>
                  <Play className="h-3 w-3" />
                  Resume
                </>
              ) : (
                <>
                  <Pause className="h-3 w-3" />
                  Pause
                </>
              )}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setCleared(false);
                setLiveLines([]);
                void stderrQuery.refetch();
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <RefreshCw className="h-3 w-3" />
              Reload
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setCleared(true);
                setLiveLines([]);
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <Trash2 className="h-3 w-3" />
              Clear
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={allLines.length === 0}
              onClick={() => {
                void copyToClipboard(allLines.join("\n"), {
                  label: "stderr logs",
                });
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <Copy className="h-3 w-3" />
              Copy
            </Button>
          </div>
        </div>

        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto bg-[#0b0d11] p-4 font-mono text-xs leading-relaxed text-[#e2e8f0]"
        >
          {stderrQuery.isLoading ? (
            <div className="text-muted-foreground">Loading stderr buffer...</div>
          ) : stderrQuery.isError ? (
            <div className="text-status-failed">
              Failed to load stderr buffer for this server.
            </div>
          ) : allLines.length === 0 ? (
            <div className="text-muted-foreground">
              No stderr lines captured yet.
            </div>
          ) : (
            allLines.map((line, idx) => (
              <div
                key={`${idx}-${line.slice(0, 24)}`}
                className="whitespace-pre-wrap break-all py-0.5 hover:bg-white/5"
              >
                <span className="mr-3 select-none text-slate-500">
                  {String(idx + 1).padStart(3, " ")}
                </span>
                <span>{line}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
