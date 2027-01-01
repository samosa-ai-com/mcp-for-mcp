import { useCallback, useEffect, useRef, useState } from "react";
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
import { SseStore } from "@/lib/sse";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox, Label } from "@/components/ui/field";
import {
  type UpstreamServerDTO,
  type UpstreamServerStderrResponse,
} from "./utils";

interface StderrDrawerProps {
  server: UpstreamServerDTO | null;
  onClose: () => void;
}

const MAX_LIVE_LINES = 1000;

export function StderrDrawer({ server, onClose }: StderrDrawerProps) {
  const [liveLines, setLiveLines] = useState<string[]>([]);
  const [cleared, setCleared] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pausedBufferedCount, setPausedBufferedCount] = useState(0);
  const [pausedDroppedCount, setPausedDroppedCount] = useState(0);
  const [resyncNotice, setResyncNotice] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const dialogRef = useDialogFocus({ open: Boolean(server), onClose });
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pausedRef = useRef(false);
  const pausedBufferRef = useRef<string[]>([]);
  const pausedDroppedRef = useRef(0);

  pausedRef.current = paused;

  const stderrQuery = useQuery({
    queryKey: ["server-stderr", server?.id],
    queryFn: () =>
      api.get<UpstreamServerStderrResponse>(
        `/api/v1/servers/${server!.id}/stderr`
      ),
    enabled: Boolean(server),
    staleTime: 0,
  });

  const refetchStderr = stderrQuery.refetch;

  // Reset local buffers when switching servers
  useEffect(() => {
    setLiveLines([]);
    setCleared(false);
    setPaused(false);
    pausedRef.current = false;
    pausedBufferRef.current = [];
    pausedDroppedRef.current = 0;
    setPausedBufferedCount(0);
    setPausedDroppedCount(0);
    setResyncNotice(null);
  }, [server?.id]);

  // Dedicated server-scoped stderr stream so live lines arrive regardless of
  // global shell SSE topics and without duplicating other servers' traffic.
  useEffect(() => {
    if (!server) return;
    const store = new SseStore();
    const unsubStderr = store.subscribe("server.stderr", (event) => {
      if (
        event.server_id !== server.id &&
        event.server_slug !== server.slug
      ) {
        return;
      }
      if (pausedRef.current) {
        if (pausedBufferRef.current.length >= MAX_LIVE_LINES) {
          pausedBufferRef.current.shift();
          pausedDroppedRef.current += 1;
          setPausedDroppedCount(pausedDroppedRef.current);
        }
        pausedBufferRef.current.push(event.line);
        setPausedBufferedCount(pausedBufferRef.current.length);
        return;
      }
      setLiveLines((prev) => [...prev.slice(-(MAX_LIVE_LINES - 1)), event.line]);
    });
    const unsubResync = store.subscribe("system.resync", (event) => {
      setResyncNotice(event.reason);
      void refetchStderr();
    });

    store.connect({
      topics: ["server.stderr"],
      serverSlug: server.slug,
      includeStderrHistory: false,
    });

    return () => {
      unsubStderr();
      unsubResync();
      store.disconnect();
    };
  }, [server, refetchStderr]);

  const handleTogglePause = useCallback(() => {
    setPaused((prev) => {
      const next = !prev;
      pausedRef.current = next;
      if (!next && pausedBufferRef.current.length > 0) {
        const buffered = pausedBufferRef.current;
        pausedBufferRef.current = [];
        pausedDroppedRef.current = 0;
        setPausedBufferedCount(0);
        setPausedDroppedCount(0);
        setLiveLines((lines) => [...lines, ...buffered].slice(-MAX_LIVE_LINES));
      }
      return next;
    });
  }, []);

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
      aria-label={`Log for ${server.display_name}`}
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
                  Log for {server.display_name}
                </h2>
                <Badge variant="outline" className="font-mono text-xs">
                  {server.slug}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                Buffered and live server output (secrets hidden by the gateway)
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close log drawer"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-5 py-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="font-mono">
              {allLines.length} line{allLines.length === 1 ? "" : "s"}
            </span>
            {stderrQuery.data && (
              <span>
                (buffer {stderrQuery.data.total_buffered}/
                {stderrQuery.data.buffer_capacity})
              </span>
            )}
            {paused && (
              <Badge variant="degraded" className="text-xs">
                Paused
                {pausedBufferedCount > 0
                  ? ` · ${pausedBufferedCount} buffered`
                  : ""}
                {pausedDroppedCount > 0
                  ? ` · ${pausedDroppedCount} dropped`
                  : ""}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Label className="mr-1 inline-flex cursor-pointer items-center gap-1.5">
              <Checkbox
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
              />
              <span>Auto-scroll</span>
            </Label>

            <Button
              type="button"
              variant={paused ? "default" : "outline"}
              size="sm"
              onClick={handleTogglePause}
              title={
                paused
                  ? "Resume stream and append buffered lines"
                  : `Pause display (buffers up to ${MAX_LIVE_LINES} incoming lines)`
              }
              className="h-7 gap-1 px-2 text-xs"
            >
              {paused ? (
                <>
                  <Play className="h-3 w-3" />
                  Resume{pausedBufferedCount > 0 ? ` (${pausedBufferedCount})` : ""}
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
                pausedBufferRef.current = [];
                pausedDroppedRef.current = 0;
                setPausedBufferedCount(0);
                setPausedDroppedCount(0);
                setResyncNotice(null);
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
                pausedBufferRef.current = [];
                pausedDroppedRef.current = 0;
                setPausedBufferedCount(0);
                setPausedDroppedCount(0);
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
                  label: "server logs",
                });
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <Copy className="h-3 w-3" />
              Copy
            </Button>
          </div>
        </div>

        {resyncNotice && (
          <div
            role="status"
            className="border-b border-status-degraded/30 bg-status-degraded/10 px-5 py-1.5 text-xs text-status-degraded"
          >
            Stream reconnected; reloaded server buffer to catch up.
          </div>
        )}

        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto bg-[#0b0d11] p-4 font-mono text-xs leading-relaxed text-[#e2e8f0]"
        >
          {stderrQuery.isLoading ? (
            <div className="text-zinc-400">Loading log…</div>
          ) : stderrQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-3 text-status-failed">
              <span>Failed to load the log for this server.</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void stderrQuery.refetch()}
                className="border-status-failed/40 bg-transparent text-xs text-status-failed hover:bg-status-failed/10"
              >
                Retry
              </Button>
            </div>
          ) : allLines.length === 0 ? (
            <div className="text-zinc-400">
              No log lines captured yet.
            </div>
          ) : (
            allLines.map((line, idx) => (
              <div
                key={`${idx}-${line.slice(0, 24)}`}
                className="whitespace-pre-wrap break-all py-0.5 hover:bg-white/5"
              >
                <span className="mr-3 select-none text-slate-400">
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
