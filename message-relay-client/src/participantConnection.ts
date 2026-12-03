// The connection between a participant's page and the relay: reading the
// host's state, sending messages until the state shows that they landed, and
// telling the page how the connection is doing. It knows nothing about the
// app itself -- what a state means, and whether it confirms a message, is up
// to the page.
//
// This is the whole of the delivery guarantee: the relay keeps nothing, so a
// message is simply sent again every RETRY_MS until the host's state shows
// its effect. The host deduplicates, so a message that arrives twice does no
// harm.

import type { PlayerCredentials, RelayClient } from "./client";
import type { PayloadCodec } from "./codec";
import { isNewerState, type Numbered } from "./seq";
import { STALE_AFTER_MS, type ConnectionStatus } from "./streams";

/** How long a sent message may stay unconfirmed before it is sent again. */
export const RETRY_MS = 2000;
/** How often the connection checks. Finer than RETRY_MS so that a re-send follows
 * the send it repeats by about RETRY_MS, whenever that happened: the host
 * confirms a burst of messages with one broadcast up to half a second later,
 * and a re-send that fires before then is wasted. */
export const TICK_MS = 500;
/** A gap this long between two ticks means the page was suspended (a locked
 * phone, a backgrounded tab), not that ticks merely ran late. */
const SUSPENDED_AFTER_MS = 4 * TICK_MS;

/** How the connection is doing, as the participant's page shows it. */
export interface ParticipantStatus {
  /** This device's own connection, as the state stream reports it: down only
   * once it has been for RECONNECT_GRACE_MS. */
  stream: ConnectionStatus;
  /** States are overdue: "host" while the relay's pings still arrive -- the
   * connection works, the host has gone quiet -- and "connection" when
   * nothing arrives at all. */
  overdue: "host" | "connection" | null;
  /** The latest state could not be decoded: the key is not this session's,
   * which waiting does not mend. */
  unreadable: boolean;
}

/** Nothing to report: before a connection is opened, and after it was stopped. */
export const IDLE_PARTICIPANT: Readonly<ParticipantStatus> = { stream: "open", overdue: null, unreadable: false };

/** A message names its kind in `type`. At most one message of each kind is
 * waiting for confirmation at a time, and waiting for one kind never holds
 * back another. */
export interface Message {
  type: string;
}

export interface ParticipantConnectionOptions<S extends object, M extends Message> {
  client: RelayClient;
  pin: string;
  player: PlayerCredentials;
  /** Decodes what arrives and encodes what is sent. */
  codec: PayloadCodec;
  /** A state newer than any before it. Every state is complete, so the page
   * applies it from scratch rather than merging it. */
  onState: (state: Numbered<S>) => void;
  onStatus: (status: ParticipantStatus) => void;
  /** The messages the host has not confirmed yet, as of the latest state.
   * Each is sent again once RETRY_MS have passed since the last one of its
   * kind went out. Asked every TICK_MS, so build them fresh each time. */
  unconfirmed: () => M[];
  /** What the log says about a state, for one that is dropped as out of
   * date. */
  describeState?: (state: S) => Record<string, unknown>;
  /** What the log says about a message: never a name or anything else a
   * user typed. Its kind alone without it. */
  describeMessage?: (message: M) => Record<string, unknown>;
}

export interface ParticipantConnection<M extends Message> {
  /** Sends `message` now. Fails if it does not get through, but there is no
   * need to try again: as long as `unconfirmed` lists it, the connection does. */
  send(message: M): Promise<void>;
  /** When a message of `kind` last went out, epoch ms; 0 if none has. */
  sentAt(kind: string): number;
  /** Stops reading and sending, at once and for good. */
  stop(): void;
}

/** Starts reading the state, and sends whatever is unconfirmed at once. */
export function openParticipantConnection<S extends object, M extends Message>(
  options: ParticipantConnectionOptions<S, M>,
): ParticipantConnection<M> {
  const { client, pin, player, codec } = options;
  const log = client.log;
  const describeMessage = options.describeMessage ?? ((message: M) => ({ type: message.type }));
  const status: ParticipantStatus = { ...IDLE_PARTICIPANT };
  const lastSentAt = new Map<string, number>();
  let lastStateAt = Date.now();
  let lastPingAt = Date.now();
  let lastTickAt = 0;
  // The number of the last state applied. A stalled host connection can
  // deliver a backlog of old states all at once, in any order; applying them
  // would flip the page back and forth.
  let lastSeq = 0;
  let stopped = false;

  function update(change: Partial<ParticipantStatus>) {
    const before = { ...status };
    Object.assign(status, change);
    if ((Object.keys(change) as (keyof ParticipantStatus)[]).some((key) => status[key] !== before[key])) {
      options.onStatus({ ...status });
    }
  }

  function receive(state: Numbered<S>) {
    // Even an out-of-date state proves that the host is there.
    lastStateAt = Date.now();
    update({ overdue: null, unreadable: false });
    if (!isNewerState(state, lastSeq)) {
      log("snapshot ignored", { reason: "out of date", ...options.describeState?.(state) });
      return;
    }
    if (typeof state.seq === "number") lastSeq = state.seq;
    options.onState(state);
  }

  function send(message: M, retry = false): Promise<void> {
    log(retry ? "resend" : "send", describeMessage(message));
    lastSentAt.set(message.type, Date.now());
    return client.sendMessage(pin, player, codec, message).then(() => {});
  }

  /** Re-sends whatever the host has not confirmed in time, and notices when
   * states stop arriving. */
  function tick() {
    if (stopped) return;
    const now = Date.now();
    // Nothing arrives while the page is suspended, and the stream needs a
    // moment to come back after it. Counting that time as missed states
    // would put up the banner on every return to the page.
    if (now - lastTickAt > SUSPENDED_AFTER_MS) lastStateAt = now;
    lastTickAt = now;

    for (const message of options.unconfirmed()) {
      const sentAt = lastSentAt.get(message.type) ?? 0;
      if (now - sentAt >= RETRY_MS) void send(message, sentAt > 0).catch(() => {});
    }

    if (now - lastStateAt > STALE_AFTER_MS) {
      // Pings prove that this device's connection works, so it is the host
      // that has gone quiet. Saying so keeps users from reloading in vain.
      const reason = now - lastPingAt <= STALE_AFTER_MS ? "host" : "connection";
      if (status.overdue === null) log("no snapshot", { for: `${now - lastStateAt}ms` });
      update({ overdue: reason });
    }
  }

  const unsubscribe = client.subscribeToState<Numbered<S>>(pin, codec, {
    state: receive,
    unreadable: () => update({ unreadable: true }),
    status: (state) => {
      // A stream that has just come back gets the full STALE_AFTER_MS for
      // its first state; otherwise `tick` puts the banner straight back up.
      if (state === "open" && status.stream !== "open") lastStateAt = Date.now();
      update({ stream: state });
    },
    ping: () => {
      lastPingAt = Date.now();
    },
  });
  const timer = setInterval(tick, TICK_MS);
  // Nothing has been sent from this connection yet, so whatever is unconfirmed
  // goes out now.
  tick();

  return {
    send: (message) => send(message),
    sentAt: (kind) => lastSentAt.get(kind) ?? 0,
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      clearInterval(timer);
    },
  };
}
