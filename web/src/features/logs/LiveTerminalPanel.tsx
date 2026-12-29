import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Pause,
  Play,
  Search,
  Terminal,
  Trash2,
} from "lucide-react";
import { sseStore, useSseEvent, type SseConnectionState } from "@/lib/sse";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  formatTimeOnly,
  normalizeClientEvent,
  normalizeHealthEvent,
  normalizePolicyEvent,
  normalizeResyncEvent,
  normalizeStderrEvent,
  type TerminalEventKind,
  type TerminalLogEntry,
  type UpstreamServerDTO,
} from "./utils";

interface LiveTerminalPanelProps {
  servers: UpstreamServerDTO[];
}

const MAX_ENTRIES = 500;

function kindBadgeLabel(kind: TerminalEventKind): string {
  switch (kind) {
    case "stderr":
      return "STDERR";
    case "health":
      return "HEALTH";
    case "client":
      return "CLIENT";
    case "policy":
      return "POLICY";
    case "resync":
      return "RESYNC";
  }
}

function kindTextClass(kind: TerminalEventKind): string {
  switch (kind) {
    case "stderr":
      return "text-zinc-300";
    case "health":
      return "text-amber-300";
    case "client":
      return "text-emerald-300";
    case "policy":
      return "text-sky-300";
    case "resync":
      return "text-rose-300";
  }
}

export function LiveTerminalPanel({ servers }: LiveTerminalPanelProps) {
  const [entries, setEntries] = useState<TerminalLogEntry[]>([]);
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [searchText, setSearchText] = useState("");
  const [serverFilter, setServerFilter] = useState("");
  const [sseState, setSseState] = useState<SseConnectionState>(() =>
    sseStore.getConnectionState()
  );

  const nextIdRef = useRef(1);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return sseStore.subscribeState(setSseState);
  }, []);

  const appendEntry = (entry: TerminalLogEntry) => {
    setEntries((prev) => [...prev.slice(-(MAX_ENTRIES - 1)), entry]);
  };

  useSseEvent("server.stderr", (event, eventId) => {
    if (paused) return;
    const id = eventId ?? `stderr-${nextIdRef.current++}`;
    appendEntry(normalizeStderrEvent(event, id));
  });

  useSseEvent("server.health", (event, eventId) => {
    if (paused) return;
    const id = eventId ?? `health-${nextIdRef.current++}`;
    appendEntry(normalizeHealthEvent(event, id));
  });

  useSseEvent("client.connected", (event, eventId) => {
    if (paused) return;
    const id = eventId ?? `client-${nextIdRef.current++}`;
    appendEntry(normalizeClientEvent(event, id));
  });

  useSseEvent("policy.changed", (event, eventId) => {
    if (paused) return;
    const id = eventId ?? `policy-${nextIdRef.current++}`;
    appendEntry(normalizePolicyEvent(event, id));
  });

  useSseEvent("system.resync", (event, eventId) => {
    if (paused) return;
    const id = eventId ?? `resync-${nextIdRef.current++}`;
    appendEntry(normalizeResyncEvent(event, id));
  });

  const serverOptions = useMemo(() => {
    const slugs = new Set<string>(servers.map((s) => s.slug));
    for (const entry of entries) {
      if (entry.serverSlug) slugs.add(entry.serverSlug);
    }
    return Array.from(slugs).sort();
  }, [servers, entries]);

  const filteredEntries = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    return entries.filter((entry) => {
      if (serverFilter && entry.serverSlug !== serverFilter) {
        return false;
      }
      if (!needle) return true;
      return (
        entry.message.toLowerCase().includes(needle) ||
        (entry.serverSlug?.toLowerCase().includes(needle) ?? false) ||
        entry.kind.toLowerCase().includes(needle)
      );
    });
  }, [entries, searchText, serverFilter]);

  useEffect(() => {
    if (!autoScroll || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [filteredEntries.length, autoScroll]);

  const sseBadgeVariant =
    sseState === "open"
      ? "healthy"
      : sseState === "connecting" || sseState === "reconnecting"
        ? "degraded"
        : "outline";

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
              <Terminal className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base">
                  Live SSE Stream (Stderr &amp; Lifecycle)
                </CardTitle>
                <Badge
                  variant={sseBadgeVariant}
                  className="shrink-0 whitespace-nowrap font-mono text-[11px]"
                >
                  SSE: {sseState}
                </Badge>
                {paused && (
                  <Badge
                    variant="degraded"
                    className="shrink-0 whitespace-nowrap text-[11px]"
                  >
                    Paused
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Real-time merged stream of upstream stderr, health transitions,
                client handshakes, and policy updates.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant={paused ? "default" : "outline"}
              size="sm"
              onClick={() => setPaused((p) => !p)}
              aria-label={paused ? "Resume stream" : "Pause stream"}
            >
              {paused ? (
                <>
                  <Play className="h-3.5 w-3.5" />
                  Resume
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5" />
                  Pause
                </>
              )}
            </Button>

            <Button
              type="button"
              variant={autoScroll ? "secondary" : "outline"}
              size="sm"
              aria-pressed={autoScroll}
              onClick={() => setAutoScroll((a) => !a)}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              Auto-scroll: {autoScroll ? "On" : "Off"}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEntries([])}
              disabled={entries.length === 0}
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear view
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <input
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Filter live stream output..."
              aria-label="Filter live stream output"
              className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>

          <select
            value={serverFilter}
            onChange={(e) => setServerFilter(e.target.value)}
            aria-label="Filter live stream by server"
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">All servers</option>
            {serverOptions.map((slug) => (
              <option key={slug} value={slug}>
                {slug}
              </option>
            ))}
          </select>

          <span className="font-mono text-xs text-muted-foreground">
            {filteredEntries.length} / {entries.length} events
          </span>
        </div>

        <div
          ref={scrollRef}
          data-testid="live-sse-terminal"
          className="h-64 overflow-y-auto rounded-lg border border-border bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-200"
        >
          {filteredEntries.length === 0 ? (
            <div className="flex h-full items-center justify-center text-zinc-500">
              {entries.length === 0
                ? "Waiting for live SSE stderr or lifecycle events…"
                : "No live events match the current stream filters."}
            </div>
          ) : (
            <ul className="space-y-1">
              {filteredEntries.map((entry) => (
                <li key={entry.id} className="flex items-start gap-2">
                  <span className="shrink-0 text-zinc-500">
                    {formatTimeOnly(entry.ts)}
                  </span>
                  <span className="w-14 shrink-0 font-semibold text-zinc-400">
                    [{kindBadgeLabel(entry.kind)}]
                  </span>
                  {entry.serverSlug && (
                    <span className="shrink-0 text-sky-400">
                      {entry.serverSlug}
                    </span>
                  )}
                  <span className={`min-w-0 break-all ${kindTextClass(entry.kind)}`}>
                    {entry.message}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
