import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SseStore, sseStore, useSseEvent } from "./sse";

class MockEventSource {
  static instances: MockEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly url: string;
  readonly options?: EventSourceInit;
  readyState = MockEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();

  constructor(url: string, options?: EventSourceInit) {
    this.url = url;
    this.options = options;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (ev: MessageEvent<string>) => void);
    this.listeners.set(type, list);
  }

  emit(type: string, data: unknown, lastEventId = "") {
    const list = this.listeners.get(type) ?? [];
    const ev = {
      data: JSON.stringify(data),
      lastEventId,
    } as MessageEvent<string>;
    for (const fn of list) {
      fn(ev);
    }
  }

  triggerOpen() {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.();
  }

  triggerClosedError() {
    this.readyState = MockEventSource.CLOSED;
    this.onerror?.();
  }

  close() {
    this.readyState = MockEventSource.CLOSED;
  }
}

describe("SseStore and useSseEvent", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    vi.useFakeTimers();
  });

  afterEach(() => {
    sseStore.disconnect();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("encodes topics, server_slug, and include_stderr_history query params", () => {
    const store = new SseStore();
    store.connect({
      topics: ["server.stderr"],
      serverSlug: "github",
      includeStderrHistory: true,
    });

    expect(MockEventSource.instances).toHaveLength(1);
    const parsed = new URL(MockEventSource.instances[0].url, "http://localhost");
    expect(parsed.pathname).toBe("/api/v1/events/sse");
    expect(parsed.searchParams.get("topics")).toBe("server.stderr");
    expect(parsed.searchParams.get("server_slug")).toBe("github");
    expect(parsed.searchParams.get("include_stderr_history")).toBe("true");
    expect(store.includesTopic("server.stderr")).toBe(true);
    expect(store.includesTopic("server.health")).toBe(false);
    expect(store.includesTopic("system.resync")).toBe(true);
    store.disconnect();
  });

  it("preserves lastEventId across CLOSED reconnect and emits system.resync on reopen", () => {
    const store = new SseStore();
    const resyncs: Array<{ reason: string; current_seq: number }> = [];
    store.subscribe("system.resync", (payload) => {
      resyncs.push(payload);
    });

    store.connect({ topics: ["audit.entry"] });
    const first = MockEventSource.instances[0];
    first.triggerOpen();
    first.emit("audit.entry", { id: 1 }, "42");
    expect(store.getLastEventId()).toBe("42");

    // Simulate server closing stream
    first.triggerClosedError();
    expect(store.getConnectionState()).toBe("reconnecting");
    expect(store.getLastEventId()).toBe("42");

    vi.advanceTimersByTime(1000);
    expect(MockEventSource.instances).toHaveLength(2);
    const second = MockEventSource.instances[1];
    second.triggerOpen();

    expect(store.getConnectionState()).toBe("open");
    expect(store.getLastEventId()).toBe("42");
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0].current_seq).toBe(42);
    expect(resyncs[0].reason).toMatch(/could not be replayed/i);

    store.disconnect();
    expect(store.getLastEventId()).toBeNull();
  });

  it("does not emit synthetic resync on initial open or reconnect without prior eventId", () => {
    const store = new SseStore();
    const onResync = vi.fn();
    store.subscribe("system.resync", onResync);

    store.connect();
    const first = MockEventSource.instances[0];
    first.triggerOpen();
    expect(onResync).not.toHaveBeenCalled();

    first.triggerClosedError();
    vi.advanceTimersByTime(1000);
    MockEventSource.instances[1].triggerOpen();
    expect(onResync).not.toHaveBeenCalled();
    store.disconnect();
  });

  it("does not resubscribe when useSseEvent receives a new inline handler on rerender", () => {
    const subscribeSpy = vi.spyOn(sseStore, "subscribe");
    const calls: string[] = [];

    function Harness({ tag }: { tag: string }) {
      useSseEvent("server.stderr", (ev) => {
        calls.push(`${tag}:${ev.line}`);
      });
      return null;
    }

    const { rerender } = render(<Harness tag="v1" />);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    rerender(<Harness tag="v2" />);
    rerender(<Harness tag="v3" />);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    sseStore.connect({ topics: ["server.stderr"] });
    act(() => {
      MockEventSource.instances[0].emit("server.stderr", {
        ts: "2026-12-16T00:00:00Z",
        server_id: "srv-1",
        server_slug: "github",
        line: "hello",
        seq: 1,
      });
    });

    expect(calls).toEqual(["v3:hello"]);
  });
});
