import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Pause,
  Play,
  Search,
  Trash2,
} from "lucide-react";
import { getSseStateLabel, sseStore, useSseEvent, type SseConnectionState } from "@/lib/sse";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/field";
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
  /** False while another tab is open; hidden elements cannot be scrolled. */
  visible?: boolean;
}

const MAX_ENTRIES = 500;

function kindBadgeLabel(kind: TerminalEventKind): string {
  switch (kind) {
    case "stderr":
      return "log";
    case "health":
      return "health";
    case "client":
      return "client";
    case "policy":
      return "policy";
    case "resync":
      return "resync";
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

export function LiveTerminalPanel({
  servers,
  visible = true,
}: LiveTerminalPanelProps) {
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
    if (!visible || !autoScroll || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [filteredEntries.length, autoScroll, visible]);

  const sseBadgeVariant =
    sseState === "open"
      ? "healthy"
      : sseState === "connecting" || sseState === "reconnecting"
        ? "degraded"
        : "outline";

  return (
    <section className="space-y-3" aria-label="Live output">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight">
              Live events
            </h2>
            <Badge
              variant={sseBadgeVariant}
              className={`shrink-0 whitespace-nowrap text-xs${
                sseState === "open" ? " text-muted-foreground" : ""
              }`}
            >
              {getSseStateLabel(sseState)}
            </Badge>
            {paused && (
              <Badge
                variant="degraded"
                className="shrink-0 whitespace-nowrap text-xs"
              >
                Paused
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Live stream of server output, health changes, client connections,
            and permission updates.
          </p>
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
            Auto-scroll: {autoScroll ? "on" : "off"}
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

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="relative min-w-0 flex-1 sm:min-w-[220px]">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Filter live stream output..."
            aria-label="Filter live stream output"
            controlSize="sm"
            className="pl-8 pr-3"
          />
        </div>

        <Select
          value={serverFilter}
          onChange={(e) => setServerFilter(e.target.value)}
          aria-label="Filter live stream by server"
          controlSize="sm"
          className="w-auto min-w-0 max-w-full"
        >
          <option value="">All servers</option>
          {serverOptions.map((slug) => (
            <option key={slug} value={slug}>
              {slug}
            </option>
          ))}
        </Select>

        <span className="tabular-nums text-xs text-muted-foreground">
          {filteredEntries.length} / {entries.length} events
        </span>
      </div>

      <div
        ref={scrollRef}
        data-testid="live-sse-terminal"
        className="h-[calc(100dvh-36rem)] min-h-64 overflow-y-auto rounded-lg border border-border bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-200 sm:h-[calc(100dvh-26rem)] md:h-[calc(100dvh-24rem)]"
      >
        {filteredEntries.length === 0 ? (
          <div className="flex h-full items-center justify-center text-zinc-400">
            {entries.length === 0
              ? "Waiting for live log events…"
              : "No live events match the current stream filters."}
          </div>
        ) : (
          <ul className="space-y-1">
            {filteredEntries.map((entry) => (
              <li key={entry.id} className="flex items-start gap-2">
                <span className="shrink-0 text-zinc-400">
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
    </section>
  );
}
