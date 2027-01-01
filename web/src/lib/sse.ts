import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type SseTopic =
  | "server.health"
  | "server.stderr"
  | "client.connected"
  | "audit.entry"
  | "policy.changed"
  | "system.resync";

export interface ServerHealthEvent {
  ts: string;
  server_id: string;
  server_slug: string;
  previous_state: string;
  state: string;
  breaker_state: string;
  crashes_in_window: number;
  reason: string;
  last_error: string | null;
}

export interface ServerStderrEvent {
  ts: string;
  server_id: string;
  server_slug: string;
  line: string;
  seq: number;
}

export interface ClientConnectedEvent {
  ts: string;
  machine_id: string;
  machine_slug: string;
  machine_display_name: string;
  agent_id: string;
  agent_slug: string;
  agent_display_name: string;
  token_prefix: string;
  transport: "streamable_http" | "sse";
  client_ip: string;
  client_name: string;
  client_version: string;
  protocol_version: string;
}

export interface PolicyChangedEvent {
  ts: string;
  policy_version: number;
  reason: string;
  scope_type: string;
  scope_id: string;
  affected_agent_ids: string[];
  broadcast?: {
    generation: number;
    subscriptions_listen_notified: boolean;
    handshake_sessions_notified: number;
    handshake_sessions_failed: number;
  };
}

export interface SystemResyncEvent {
  ts: string;
  reason: string;
  current_seq: number;
}

export interface SseTopicPayloadMap {
  "server.health": ServerHealthEvent;
  "server.stderr": ServerStderrEvent;
  "client.connected": ClientConnectedEvent;
  "audit.entry": Record<string, unknown>;
  "policy.changed": PolicyChangedEvent;
  "system.resync": SystemResyncEvent;
}

export type SseConnectionState =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed";

export function getSseStateLabel(state: SseConnectionState): string {
  switch (state) {
    case "open":
      return "Live updates on";
    case "connecting":
    case "reconnecting":
      return "Connecting…";
    case "idle":
    case "closed":
      return "Live updates off";
  }
}

export interface SseConnectOptions {
  topics?: Exclude<SseTopic, "system.resync">[];
  serverSlug?: string;
  agentId?: string;
  includeStderrHistory?: boolean;
}

type TopicListener<K extends SseTopic> = (
  payload: SseTopicPayloadMap[K],
  eventId: string | null
) => void;

type StateListener = (state: SseConnectionState) => void;

const ALL_TOPICS: SseTopic[] = [
  "server.health",
  "server.stderr",
  "client.connected",
  "audit.entry",
  "policy.changed",
  "system.resync",
];

export class SseStore {
  private source: EventSource | null = null;
  private state: SseConnectionState = "idle";
  private lastEventId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private reconnectingAfterClose = false;
  private currentOptions: SseConnectOptions | undefined;

  private readonly topicListeners = new Map<
    SseTopic,
    Set<TopicListener<never>>
  >();
  private readonly stateListeners = new Set<StateListener>();

  getConnectionState(): SseConnectionState {
    return this.state;
  }

  getLastEventId(): string | null {
    return this.lastEventId;
  }

  getOptions(): SseConnectOptions | undefined {
    return this.currentOptions;
  }

  includesTopic(topic: SseTopic): boolean {
    if (topic === "system.resync") return true;
    const topics = this.currentOptions?.topics;
    if (!topics || topics.length === 0) return true;
    return topics.includes(topic);
  }

  private emit<K extends SseTopic>(
    topic: K,
    payload: SseTopicPayloadMap[K],
    eventId: string | null
  ): void {
    const listeners = this.topicListeners.get(topic);
    if (!listeners) return;
    for (const listener of listeners) {
      (listener as TopicListener<K>)(payload, eventId);
    }
  }

  private setState(next: SseConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  subscribeState(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  subscribe<K extends SseTopic>(
    topic: K,
    listener: TopicListener<K>
  ): () => void {
    let set = this.topicListeners.get(topic);
    if (!set) {
      set = new Set();
      this.topicListeners.set(topic, set);
    }
    set.add(listener as TopicListener<never>);
    return () => {
      set.delete(listener as TopicListener<never>);
    };
  }

  connect(options?: SseConnectOptions): void {
    this.reconnectingAfterClose = false;
    this.reconnectAttempt = 0;
    this.openConnection(options);
  }

  private openConnection(options?: SseConnectOptions): void {
    if (typeof EventSource === "undefined") return;
    this.currentOptions = options;
    this.clearReconnectTimer();

    if (this.source) {
      this.source.close();
      this.source = null;
    }

    const params = new URLSearchParams();
    if (options?.topics && options.topics.length > 0) {
      params.set("topics", options.topics.join(","));
    }
    if (options?.serverSlug) {
      params.set("server_slug", options.serverSlug);
    }
    if (options?.agentId) {
      params.set("agent_id", options.agentId);
    }
    if (options?.includeStderrHistory) {
      params.set("include_stderr_history", "true");
    }

    const qs = params.toString();
    const url = `/api/v1/events/sse${qs ? `?${qs}` : ""}`;

    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
    const es = new EventSource(url, { withCredentials: true });
    this.source = es;

    es.onopen = () => {
      const lostReplay =
        this.reconnectingAfterClose && this.lastEventId !== null;
      const lastSeq = this.lastEventId ? Number(this.lastEventId) : 0;
      this.reconnectAttempt = 0;
      this.reconnectingAfterClose = false;
      this.setState("open");

      // EventSource cannot set a Last-Event-ID request header on a brand new
      // instance created after readyState === CLOSED. Surface a synthetic
      // system.resync so views can refetch and warn about any missed gap.
      if (lostReplay) {
        this.emit(
          "system.resync",
          {
            ts: new Date().toISOString(),
            reason:
              "Reconnected after connection closed; events emitted during the gap could not be replayed.",
            current_seq: Number.isFinite(lastSeq) ? lastSeq : 0,
          },
          this.lastEventId
        );
      }
    };

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        this.source = null;
        this.scheduleReconnect();
      } else {
        this.setState("reconnecting");
      }
    };

    for (const topic of ALL_TOPICS) {
      es.addEventListener(topic, (rawEvent) => {
        const event = rawEvent as MessageEvent<string>;
        if (event.lastEventId) {
          this.lastEventId = event.lastEventId;
        }
        try {
          const parsed = JSON.parse(event.data) as SseTopicPayloadMap[typeof topic];
          this.emit(topic, parsed, event.lastEventId || null);
        } catch {
          // Ignore malformed JSON frames
        }
      });
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.setState("reconnecting");
    this.reconnectingAfterClose = true;
    const delayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.openConnection(this.currentOptions);
    }, delayMs);
  }

  disconnect(): void {
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.reconnectingAfterClose = false;
    this.lastEventId = null;
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.setState("closed");
  }
}

export const sseStore = new SseStore();

export function useSseConnectionState(): SseConnectionState {
  const [state, setState] = useState<SseConnectionState>(() =>
    sseStore.getConnectionState()
  );

  useEffect(() => {
    return sseStore.subscribeState(setState);
  }, []);

  return state;
}

export function useSseEvent<K extends SseTopic>(
  topic: K,
  handler: TopicListener<K>
): void {
  const handlerRef = useRef(handler);
  useLayoutEffect(() => {
    handlerRef.current = handler;
  }, [handler]);

  useEffect(() => {
    return sseStore.subscribe(topic, (payload, eventId) => {
      handlerRef.current(payload, eventId);
    });
  }, [topic]);
}
