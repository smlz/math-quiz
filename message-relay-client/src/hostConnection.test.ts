import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayError, type RelayClient } from "./client";
import { plainCodec } from "./codec";
import { IDLE_HOST, messagesAtRisk, openHostConnection, type HostConnection, type HostStatus } from "./hostConnection";
import { noLog } from "./log";
import type { ConnectionStatus, IncomingMessage } from "./streams";

interface Snapshot {
  phase: string;
  question_index: number | null;
  players: string[];
  seq?: number;
}

type Join = { type: "join"; nickname: string };

/** The inbox HostConnection reads, standing in for the relay's message stream. */
interface FakeInbox {
  message: (message: IncomingMessage<Join>) => void;
  status: (status: ConnectionStatus) => void;
  refuse: () => void;
  closed: boolean;
}

/** A publish that has not been answered yet. */
interface PendingPublish {
  snapshot: Snapshot;
  succeed: () => void;
  fail: (error: Error) => void;
}

let inbox: FakeInbox;
let pending: PendingPublish[];
let sent: Snapshot[];
let released: number;
let statuses: HostStatus[];
let messages: IncomingMessage<Join>[];
let phase: string;
let connection: HostConnection<Snapshot>;
let client: RelayClient;

const status = () => statuses.at(-1) ?? IDLE_HOST;
/** Answers every publish under way, and lets the connection react. */
async function answerAll() {
  while (pending.length) pending.shift()!.succeed();
  await vi.advanceTimersByTimeAsync(0);
}

function open(seq?: number) {
  connection = openHostConnection<Snapshot, Join>({
    client,
    pin: "123456",
    hostToken: "secret",
    codec: plainCodec,
    seq,
    snapshot: () => ({ phase, question_index: null, players: [] }),
    onMessage: (message) => messages.push(message),
    onStatus: (next) => statuses.push(next),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  pending = [];
  sent = [];
  released = 0;
  statuses = [];
  messages = [];
  phase = "lobby";
  const unused = () => {
    throw new Error("not used by a host connection");
  };
  client = {
    log: noLog,
    createSession: unused,
    joinSession: unused,
    subscribeToState: unused,
    sendMessage: unused,
    publishState: (_pin, _token, _codec, snapshot, signal) => {
      sent.push(snapshot as Snapshot);
      return new Promise((resolve, reject) => {
        pending.push({ snapshot: snapshot as Snapshot, succeed: () => resolve({ ok: true }), fail: reject });
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    },
    subscribeToMessages: <M>(
      _pin: string,
      _token: string,
      _codec: unknown,
      onMessage: (message: IncomingMessage<M>) => void,
      onStatus?: (status: ConnectionStatus) => void,
      onRefused?: () => void,
    ) => {
      inbox = {
        message: onMessage as unknown as FakeInbox["message"],
        status: onStatus!,
        refuse: onRefused!,
        closed: false,
      };
      return () => (inbox.closed = true);
    },
    endSession: async () => {
      released++;
    },
  };
});

afterEach(() => {
  connection.stop();
  vi.useRealTimers();
});

describe("broadcasting", () => {
  it("starts at once, numbering snapshots past the ones sent before a reload", async () => {
    const before = Date.now() + 60_000;
    open(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].seq).toBe(before + 1);
    await answerAll();
    phase = "question";
    void connection.broadcastNow();
    expect(sent[1]).toMatchObject({ phase: "question", seq: before + 2 });
    expect(connection.seq).toBe(before + 2);
  });

  it("confirms a burst of messages with one snapshot", async () => {
    open();
    await answerAll();
    for (let i = 0; i < 5; i++) {
      connection.broadcastSoon();
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(sent).toHaveLength(1);
    // Within the window of the first message, not of the last.
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(2);
    await answerAll();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(2);
  });

  it("keeps one broadcast under way and sends a change made meanwhile right after it", async () => {
    open();
    phase = "question";
    void connection.broadcastNow();
    void connection.broadcastNow();
    expect(sent).toHaveLength(1);
    await answerAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].phase).toBe("question");
    await answerAll();
    expect(sent).toHaveLength(2);
  });

  it("repeats the snapshot on a heartbeat", async () => {
    open();
    await answerAll();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(2);
  });

  it("retries a failed broadcast soon, and shows the banner only if it lasts", async () => {
    open();
    inbox.status("open");
    pending.shift()!.fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toMatchObject({ broadcast: "reconnecting", down: false });
    expect(messagesAtRisk(status(), Infinity)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(2);
    pending.shift()!.fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(4000);
    expect(status().down).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await answerAll();
    expect(status()).toMatchObject({ broadcast: "open", down: false });
  });

  it("calls a broadcast that hangs slow before it fails", async () => {
    open();
    await vi.advanceTimersByTimeAsync(1999);
    expect(status().slow).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(status().slow).toBe(true);
    await answerAll();
    expect(status().slow).toBe(false);
  });
});

describe("the inbox", () => {
  it("passes messages on", () => {
    open();
    const message: IncomingMessage<Join> = { player_id: "ada", payload: { type: "join", nickname: "Ada" } };
    inbox.message(message);
    expect(messages).toEqual([message]);
  });

  it("counts its first opening as a recovery, for a while", async () => {
    open();
    await answerAll();
    expect(status().inbox).toBe("reconnecting");
    const openedAt = Date.now();
    inbox.status("open");
    expect(status()).toMatchObject({ inbox: "open", inboxBackAt: openedAt });
    expect(messagesAtRisk(status(), openedAt - 1)).toBe(true);
    // A question started after it has lost nothing to the outage.
    expect(messagesAtRisk(status(), openedAt + 1)).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(status().inboxBackAt).toBeNull();
    expect(messagesAtRisk(status(), 0)).toBe(false);
  });
});

describe("stopping", () => {
  it("stops for good once the relay refuses the token", async () => {
    open();
    pending.shift()!.fail(new RelayError("refused", 403));
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toMatchObject({ refused: true, down: false, inbox: "open" });
    expect(inbox.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
    connection.end({ phase: "finished", question_index: null, players: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(released).toBe(0);
  });

  it("stops when the inbox is refused", async () => {
    open();
    inbox.refuse();
    expect(status().refused).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
  });

  it("leaves the session to another tab without releasing the pin", async () => {
    open();
    connection.stop();
    inbox.message({ player_id: "ada", payload: { type: "join", nickname: "Ada" } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
    expect(messages).toEqual([]);
    expect(released).toBe(0);
  });

  it("says farewell, then releases the pin, and nothing after", async () => {
    open();
    await answerAll();
    connection.end({ phase: "finished", question_index: null, players: [] });
    expect(sent.at(-1)).toMatchObject({ phase: "finished", players: [] });
    expect(sent.at(-1)!.seq).toBeGreaterThan(sent[0].seq!);
    expect(released).toBe(0);
    await answerAll();
    expect(released).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(2);
  });

  it("releases the pin even when the farewell fails", async () => {
    open();
    await answerAll();
    connection.end({ phase: "finished", question_index: null, players: [] });
    pending.shift()!.fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(1);
  });

  it("drops the broadcast under way and the banner", async () => {
    open();
    pending.shift()!.fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(status().down).toBe(true);
    connection.end();
    expect(status()).toMatchObject(IDLE_HOST);
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(1);
  });
});
