import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plainCodec, type PayloadCodec } from "./codec";
import { noLog } from "./log";
import { isNewerState } from "./seq";
import {
  reportAfterGrace,
  SILENT_AFTER_MS,
  subscribeToMessages,
  subscribeToState,
  type ConnectionStatus,
  type IncomingMessage,
} from "./streams";

const context = { baseUrl: "/api/v1", log: noLog };

interface State {
  phase: string;
  seq?: number;
}

describe("isNewerState", () => {
  it("takes only a state numbered above the last one applied", () => {
    expect(isNewerState({ seq: 11 }, 10)).toBe(true);
    expect(isNewerState({ seq: 10 }, 10)).toBe(false);
    expect(isNewerState({ seq: 9 }, 10)).toBe(false);
  });

  it("takes an unnumbered state from an older host page", () => {
    expect(isNewerState({}, 10)).toBe(true);
  });
});

/** Stands in for the browser's EventSource, which Node does not have. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((event: { data: string }) => void)[]>();

  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }

  fail(readyState: number) {
    this.readyState = readyState;
    this.onerror?.();
  }
}

/** Stands in for the browser's document, which Node does not have. */
class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  show(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

describe("subscribeToState", () => {
  let states: State[];
  let pings: number;
  let unreadable: number;
  let statuses: ConnectionStatus[];
  let stop: () => void;
  const latest = () => FakeEventSource.instances.at(-1)!;

  function subscribe(codec: PayloadCodec) {
    stop?.();
    stop = subscribeToState<State>(context, "123456", codec, {
      state: (state) => states.push(state),
      status: (status) => statuses.push(status),
      ping: () => pings++,
      unreadable: () => unreadable++,
    });
    latest().open();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    FakeEventSource.instances = [];
    states = [];
    pings = 0;
    unreadable = 0;
    statuses = [];
    subscribe(plainCodec);
  });

  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads the session's state stream", () => {
    expect(latest().url).toBe("/api/v1/session/123456/state_stream");
  });

  it("passes states and pings on", async () => {
    latest().emit("state", { phase: "lobby" });
    latest().emit("ping", {});
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toHaveLength(1);
    expect(pings).toBe(1);
  });

  it("passes states on in the order they arrived, however long each takes to decode", async () => {
    subscribe({
      ...plainCodec,
      decode: async (_channel, data) => {
        await new Promise((resolve) => setTimeout(resolve, (data as State).seq === 1 ? 50 : 0));
        return data;
      },
    });
    latest().emit("state", { phase: "lobby", seq: 1 });
    latest().emit("state", { phase: "lobby", seq: 2 });
    await vi.advanceTimersByTimeAsync(100);
    expect(states.map((state) => state.seq)).toEqual([1, 2]);
  });

  it("goes on passing states on after a handler threw", async () => {
    stop();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    stop = subscribeToState(context, "123456", plainCodec, {
      state: () => {
        if (++calls === 1) throw new Error("handler bug");
      },
    });
    latest().emit("state", { phase: "lobby" });
    latest().emit("state", { phase: "lobby" });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("reports a state it cannot decode instead of passing it on", async () => {
    subscribe({
      ...plainCodec,
      decode: async () => {
        throw new Error("wrong key");
      },
    });
    latest().emit("state", { phase: "lobby" });
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([]);
    expect(unreadable).toBe(1);
  });

  it("leaves a dropped connection to the browser's own reconnect", () => {
    latest().fail(0);
    vi.advanceTimersByTime(3000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("opens a new stream once the browser has given up on one", () => {
    // An HTTP error, say: EventSource never tries again by itself.
    latest().fail(2);
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(2);
    latest().open();
    latest().emit("ping", {});
    expect(statuses.at(-1)).toBe("open");
  });

  it("waits longer after every failure in a row", () => {
    latest().fail(2);
    vi.advanceTimersByTime(1000);
    latest().fail(2);
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("replaces a stream that carries nothing, not even pings", () => {
    vi.advanceTimersByTime(SILENT_AFTER_MS + 1000);
    expect(FakeEventSource.instances[0].closed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("keeps a stream that the relay's pings show to be alive", () => {
    for (let second = 0; second < 30; second += 5) {
      vi.advanceTimersByTime(5000);
      latest().emit("ping", {});
    }
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  describe("on a page that was away", () => {
    let doc: FakeDocument;

    beforeEach(() => {
      doc = new FakeDocument();
      vi.stubGlobal("document", doc);
      FakeEventSource.instances = [];
      subscribe(plainCodec);
    });

    it("opens a stream that has missed its pings anew at once", () => {
      doc.show("hidden");
      vi.advanceTimersByTime(60_000);
      // Silence while hidden is not held against the stream.
      expect(FakeEventSource.instances).toHaveLength(1);
      doc.show("visible");
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances[0].closed).toBe(true);
    });

    it("keeps a stream that carried something just now", () => {
      doc.show("hidden");
      for (let second = 0; second < 60; second += 5) {
        vi.advanceTimersByTime(5000);
        latest().emit("ping", {});
      }
      doc.show("visible");
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    it("cuts short a wait between reopens that grew while the page was away", () => {
      doc.show("hidden");
      for (const wait of [1000, 2000, 4000]) {
        latest().fail(2);
        vi.advanceTimersByTime(wait);
      }
      latest().fail(2);
      expect(FakeEventSource.instances).toHaveLength(4);
      doc.show("visible");
      expect(FakeEventSource.instances).toHaveLength(5);
      // And the next failure waits the shortest time again.
      latest().fail(2);
      vi.advanceTimersByTime(1000);
      expect(FakeEventSource.instances).toHaveLength(6);
    });
  });

  it("stops for good when unsubscribed", () => {
    stop();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });
});

describe("reportAfterGrace", () => {
  let seen: ConnectionStatus[];
  const record = (status: ConnectionStatus) => seen.push(status);

  beforeEach(() => {
    seen = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes open on at once", () => {
    reportAfterGrace(record, 5000)("open");
    expect(seen).toEqual(["open"]);
  });

  it("keeps quiet about an outage that heals within the grace period", () => {
    const report = reportAfterGrace(record, 5000);
    report("reconnecting");
    vi.advanceTimersByTime(4999);
    report("open");
    vi.advanceTimersByTime(10_000);
    expect(seen).toEqual(["open"]);
  });

  it("reports an outage that outlasts the grace period", () => {
    const report = reportAfterGrace(record, 5000);
    report("reconnecting");
    vi.advanceTimersByTime(5000);
    expect(seen).toEqual(["reconnecting"]);
  });

  it("counts the grace period from the first failure, not the latest", () => {
    // A reconnect loop fails again every second; that must not postpone the
    // banner forever.
    const report = reportAfterGrace(record, 5000);
    for (let i = 0; i < 5; i++) {
      report("reconnecting");
      vi.advanceTimersByTime(1000);
    }
    expect(seen).toEqual(["reconnecting"]);
  });

  it("forgets a pending outage when canceled", () => {
    const report = reportAfterGrace(record, 5000);
    report("reconnecting");
    report.cancel();
    vi.advanceTimersByTime(10_000);
    expect(seen).toEqual([]);
  });
});

describe("subscribeToMessages", () => {
  /** An inbox that delivers `frames` and then stays open, as the relay's does. */
  function stubInbox(...messages: object[]) {
    const body = messages.map((message) => `event: message
data: ${JSON.stringify(message)}

`).join("");
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes messages on in the order they arrived, however long each takes to decode", async () => {
    // A host may score answers in the order it receives them.
    stubInbox({ player_id: "ada", payload: { slow: true } }, { player_id: "bo", payload: { slow: false } });
    const slowFirst: PayloadCodec = {
      ...plainCodec,
      decode: async (_channel, data) => {
        if ((data as { slow: boolean }).slow) await new Promise((resolve) => setTimeout(resolve, 50));
        return data;
      },
    };
    const received: IncomingMessage<unknown>[] = [];
    const stop = subscribeToMessages(context, "123456", "token", slowFirst, (message) => received.push(message));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    stop();
    expect(received.map((message) => message.player_id)).toEqual(["ada", "bo"]);
  });

  it("drops a message it cannot decode and goes on with the next", async () => {
    stubInbox({ player_id: "eve", payload: { forged: true } }, { player_id: "bo", payload: { forged: false } });
    const codec: PayloadCodec = {
      ...plainCodec,
      decode: async (_channel, data) => {
        if ((data as { forged: boolean }).forged) throw new Error("wrong key");
        return data;
      },
    };
    const received: IncomingMessage<unknown>[] = [];
    const stop = subscribeToMessages(context, "123456", "token", codec, (message) => received.push(message));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    stop();
    expect(received[0].player_id).toBe("bo");
  });
});
