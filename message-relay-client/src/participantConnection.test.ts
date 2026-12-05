import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelayClient } from "./client";
import { plainCodec } from "./codec";
import {
  IDLE_PARTICIPANT,
  openParticipantConnection,
  RETRY_MS,
  type ParticipantConnection,
  type ParticipantStatus,
} from "./participantConnection";
import { STALE_AFTER_MS, type StateHandlers } from "./streams";

/** Stands in for the browser's document, which Node does not have. */
class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  show(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

interface State {
  phase: string;
  players: string[];
  seq?: number;
}

type Msg = { type: "join"; nickname: string } | { type: "answer"; option: number };

let stream: StateHandlers<State> & { closed: boolean };
let sent: Msg[];
let logged: string[];
let states: State[];
let statuses: ParticipantStatus[];
let unconfirmed: Msg[];
let connection: ParticipantConnection<Msg>;
let failSends: boolean;

const status = () => statuses.at(-1) ?? IDLE_PARTICIPANT;
const kinds = () => sent.map((message) => message.type);

function open() {
  const unused = () => {
    throw new Error("not used by a participant connection");
  };
  const client: RelayClient = {
    log: (event, details) => logged.push(details ? `${event} ${JSON.stringify(details)}` : event),
    createSession: unused,
    joinSession: unused,
    endSession: unused,
    publishState: unused,
    subscribeToMessages: unused,
    subscribeToState: <S>(_pin: string, _codec: unknown, handlers: StateHandlers<S>) => {
      stream = { ...(handlers as unknown as StateHandlers<State>), closed: false };
      return () => (stream.closed = true);
    },
    sendMessage: async (_pin, _player, _codec, message) => {
      sent.push(message as Msg);
      if (failSends) throw new Error("offline");
      return { ok: true };
    },
  };
  connection = openParticipantConnection<State, Msg>({
    client,
    pin: "123456",
    player: { playerId: "ada", playerToken: "token" },
    codec: plainCodec,
    onState: (state) => states.push(state),
    onStatus: (next) => statuses.push(next),
    unconfirmed: () => unconfirmed,
    describeState: (state) => ({ phase: state.phase }),
    describeMessage: (message) => (message.type === "join" ? { type: "join" } : { ...message }),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  logged = [];
  states = [];
  statuses = [];
  unconfirmed = [];
  failSends = false;
});

afterEach(() => {
  connection.stop();
  vi.useRealTimers();
});

describe("sending", () => {
  it("sends what is unconfirmed at once, and again until it is confirmed", async () => {
    unconfirmed = [{ type: "join", nickname: "Ada" }];
    open();
    expect(kinds()).toEqual(["join"]);
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
    expect(kinds()).toEqual(["join"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(kinds()).toEqual(["join", "join"]);
    unconfirmed = [];
    await vi.advanceTimersByTimeAsync(10 * RETRY_MS);
    expect(kinds()).toEqual(["join", "join"]);
  });

  it("goes on re-sending when a send fails", async () => {
    failSends = true;
    unconfirmed = [{ type: "join", nickname: "Ada" }];
    open();
    await vi.advanceTimersByTimeAsync(2 * RETRY_MS);
    expect(kinds()).toEqual(["join", "join", "join"]);
  });

  it("re-sends a message only RETRY_MS after the page itself sent it", async () => {
    open();
    await vi.advanceTimersByTimeAsync(1200);
    const answer: Msg = { type: "answer", option: 2 };
    await connection.send(answer);
    expect(connection.sentAt("answer")).toBe(Date.now());
    unconfirmed = [answer];
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
    expect(kinds()).toEqual(["answer"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(kinds()).toEqual(["answer", "answer"]);
  });

  it("does not hold one kind of message back while another waits", async () => {
    unconfirmed = [{ type: "join", nickname: "Ada" }];
    open();
    await vi.advanceTimersByTimeAsync(500);
    const answer: Msg = { type: "answer", option: 1 };
    void connection.send(answer);
    unconfirmed = [{ type: "join", nickname: "Ada" }, answer];
    await vi.advanceTimersByTimeAsync(RETRY_MS - 500);
    expect(kinds()).toEqual(["join", "answer", "join"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(kinds()).toEqual(["join", "answer", "join", "answer"]);
  });

  it("logs a send and a re-send without what the user typed", async () => {
    unconfirmed = [{ type: "join", nickname: "Ada" }];
    open();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(logged).toEqual(['send {"type":"join"}', 'resend {"type":"join"}']);
  });

  it("sends nothing more once stopped", async () => {
    unconfirmed = [{ type: "join", nickname: "Ada" }];
    open();
    connection.stop();
    await vi.advanceTimersByTimeAsync(10 * RETRY_MS);
    expect(kinds()).toEqual(["join"]);
    expect(stream.closed).toBe(true);
  });
});

describe("receiving", () => {
  it("passes on only states newer than the last one applied", async () => {
    open();
    stream.state({ phase: "question", players: [], seq: 5 });
    stream.state({ phase: "lobby", players: [], seq: 4 });
    stream.state({ phase: "reveal", players: [], seq: 6 });
    expect(states.map((state) => state.phase)).toEqual(["question", "reveal"]);
    expect(logged).toContain('snapshot ignored {"reason":"out of date","phase":"lobby"}');
  });

  it("takes an unnumbered state, as from an older host page", () => {
    open();
    stream.state({ phase: "question", players: [], seq: 5 });
    stream.state({ phase: "lobby", players: [] });
    expect(states).toHaveLength(2);
  });
});

describe("status", () => {
  it("calls the host quiet when pings arrive but no states", async () => {
    open();
    for (let elapsed = 0; elapsed <= STALE_AFTER_MS; elapsed += 5000) {
      stream.ping!();
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(status().overdue).toBe("host");
    stream.state({ phase: "lobby", players: [] });
    expect(status().overdue).toBeNull();
  });

  it("calls the connection dead when nothing arrives at all", async () => {
    open();
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 1000);
    expect(status().overdue).toBe("connection");
    expect(logged.filter((line) => line.startsWith("no snapshot"))).toHaveLength(1);
  });

  it("counts an out-of-date state as a sign of the host", async () => {
    open();
    stream.state({ phase: "question", players: [], seq: 5 });
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 1000);
    stream.state({ phase: "lobby", players: [], seq: 4 });
    expect(status().overdue).toBeNull();
  });

  it("does not count the time a page was suspended", async () => {
    open();
    // Timers do not run while the page is suspended; the clock does.
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(status().overdue).toBeNull();
  });

  it("gives a stream that came back the full time for its first state", async () => {
    open();
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS - 1000);
    stream.status!("reconnecting");
    expect(status().stream).toBe("reconnecting");
    stream.status!("open");
    await vi.advanceTimersByTimeAsync(2000);
    expect(status()).toEqual(IDLE_PARTICIPANT);
  });

  describe("on a page that was away", () => {
    let doc: FakeDocument;

    beforeEach(() => {
      doc = new FakeDocument();
      vi.stubGlobal("document", doc);
    });

    afterEach(() => vi.unstubAllGlobals());

    /** Hides the page for `ms`, during which the stream says `meanwhile`. */
    async function away(ms: number, meanwhile?: () => void) {
      doc.show("hidden");
      meanwhile?.();
      await vi.advanceTimersByTimeAsync(ms);
      doc.show("visible");
    }

    it("reports nothing while the page is hidden", async () => {
      open();
      doc.show("hidden");
      stream.status!("reconnecting");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(statuses).toEqual([]);
    });

    it("gives a page that is back the time to reconnect and hear from the host", async () => {
      open();
      await away(60_000, () => stream.status!("reconnecting"));
      await vi.advanceTimersByTimeAsync(STALE_AFTER_MS - 1000);
      stream.status!("open");
      stream.state({ phase: "lobby", players: [] });
      await vi.advanceTimersByTimeAsync(STALE_AFTER_MS);
      expect(statuses).toEqual([]);
      expect(logged).toContain('page back {"after":"60s","how":"hidden","lastState":"60s ago"}');
    });

    it("reports an outage that outlasts that time", async () => {
      open();
      await away(60_000, () => stream.status!("reconnecting"));
      await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 1000);
      expect(status()).toEqual({ stream: "reconnecting", overdue: "connection", unreadable: false });
    });

    it("takes back an outage reported before the page left, to try again", async () => {
      open();
      await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 1000);
      stream.status!("reconnecting");
      expect(status()).toEqual({ stream: "reconnecting", overdue: "connection", unreadable: false });
      await away(60_000);
      expect(status()).toEqual(IDLE_PARTICIPANT);
    });

    it("reports an outage as usual once a state has arrived after the return", async () => {
      open();
      await away(60_000);
      stream.state({ phase: "lobby", players: [] });
      stream.status!("reconnecting");
      expect(status().stream).toBe("reconnecting");
    });
  });

  it("reports a state it could not read until a readable one arrives", () => {
    open();
    stream.unreadable!();
    expect(status().unreadable).toBe(true);
    stream.state({ phase: "lobby", players: [] });
    expect(status().unreadable).toBe(false);
  });
});
