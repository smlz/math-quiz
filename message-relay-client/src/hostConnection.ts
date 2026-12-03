// The connection between the host page and the relay while this tab hosts a
// session: reading the inbox, broadcasting the state, and telling the page
// how both are doing. It knows nothing about the app itself -- what to
// broadcast comes from a callback, and what arrives goes to one.
//
// Nothing here remembers what was sent: the current state goes out on every
// change and on a heartbeat regardless, which is what lets a participant who
// missed something catch up.

import type { RelayClient } from "./client";
import { RelayError } from "./client";
import type { PayloadCodec } from "./codec";
import { describeError } from "./log";
import type { Numbered } from "./seq";
import { HEARTBEAT_MS, reportAfterGrace, type ConnectionStatus, type IncomingMessage } from "./streams";

// Messages arrive in bursts (a class joining, everyone answering), and each
// state goes out to every participant: one per message would be quadratic.
// All messages within this window are confirmed by a single broadcast.
export const BROADCAST_THROTTLE_MS = 500;
// A failed broadcast is repeated this soon rather than at the next heartbeat,
// so a single lost request heals before it is worth a banner.
export const BROADCAST_RETRY_MS = 1000;
// After the inbox comes back, messages sent while it was down still have to
// arrive: participants re-send every RETRY_MS (participantConnection.ts)
// until they see them land. Until then, whatever depends on them would miss them.
export const SETTLE_AFTER_RECONNECT_MS = 3000;
// A broadcast that takes this long has not failed yet, but the connection
// that carries the messages is in trouble too.
export const SLOW_BROADCAST_MS = 2000;

/** How the connection is doing, as the host page shows it. */
export interface HostStatus {
  /** Worth a banner: the inbox or the broadcasts have been failing for
   * longer than RECONNECT_GRACE_MS. */
  down: boolean;
  /** The relay refused the host token: it has expired, a day after the
   * session was created, or the pin has gone to another session. Retrying
   * cannot change that, so the connection has stopped for good. */
  refused: boolean;
  /** The inbox and the broadcasts as they are right now, without the
   * banner's grace period: the host must not wait five seconds to learn that
   * messages cannot arrive. They fail independently, and a successful
   * broadcast says nothing about whether messages still arrive. */
  inbox: ConnectionStatus;
  broadcast: ConnectionStatus;
  /** A broadcast has been under way for longer than SLOW_BROADCAST_MS. */
  slow: boolean;
  /** When the inbox last came back, for SETTLE_AFTER_RECONNECT_MS after it;
   * null otherwise. Only the inbox's recovery counts: messages come in
   * through it alone, so a broadcast that failed and recovered has lost
   * none. */
  inboxBackAt: number | null;
}

/** Nothing to report: before a connection is opened, and after it was ended. */
export const IDLE_HOST: Readonly<HostStatus> = {
  down: false,
  refused: false,
  inbox: "open",
  broadcast: "open",
  slow: false,
  inboxBackAt: null,
};

/** Whether messages on their way may not reach the host right now: the inbox
 * or the broadcasts are failing or stuck, or the inbox only just came back
 * after `since` -- typically when the host started waiting for them, as they
 * cannot have been sent before that. */
export function messagesAtRisk(status: HostStatus, since: number): boolean {
  return (
    status.inbox !== "open" ||
    status.broadcast !== "open" ||
    status.slow ||
    (status.inboxBackAt !== null && status.inboxBackAt > since)
  );
}

export interface HostConnectionOptions<S extends object, M> {
  client: RelayClient;
  pin: string;
  hostToken: string;
  /** Encodes what is broadcast and decodes what arrives. */
  codec: PayloadCodec;
  /** The number of the latest state sent before a reload of the page (see
   * HostConnection.seq), which the next one must exceed. */
  seq?: number;
  /** What participants are to be told right now. The connection numbers it. */
  snapshot: () => S;
  onMessage: (message: IncomingMessage<M>) => void;
  onStatus: (status: HostStatus) => void;
  /** What the log says about a broadcast: never a name or anything else a
   * user typed. Nothing but the word "broadcast" without it. */
  describe?: (state: S) => Record<string, unknown>;
}

export interface HostConnection<S extends object> {
  /** Broadcasts the current state at once: after the host moved on. */
  broadcastNow(): Promise<void>;
  /** Broadcasts within BROADCAST_THROTTLE_MS, together with whatever else
   * changes until then: after a participant's message. The first message of
   * a burst starts the clock and the later ones ride along, so no sender
   * waits longer than the window. */
  broadcastSoon(): void;
  /** The number of the latest state, for storing with the session. */
  readonly seq: number;
  /** Stops at once and leaves the session to whoever carries on with it:
   * another tab, or this one after a reload. */
  stop(): void;
  /** Ends the session: stops at once, then tells the participants
   * `farewell`, if given, and releases the pin -- in that order, as a state
   * arriving after the release would claim the pin again. Best effort: a
   * participant this does not reach is told that the host has no connection,
   * and a pin the relay never hears about expires by itself. */
  end(farewell?: S): void;
}

/** Starts reading the inbox and broadcasting, the first state at once. */
export function openHostConnection<S extends object, M>(options: HostConnectionOptions<S, M>): HostConnection<S> {
  const { client, pin, hostToken, codec } = options;
  const log = client.log;
  const status: HostStatus = { ...IDLE_HOST };
  let stopped = false;

  function update(change: Partial<HostStatus>) {
    const before = { ...status };
    Object.assign(status, change);
    if ((Object.keys(change) as (keyof HostStatus)[]).some((key) => status[key] !== before[key])) {
      options.onStatus({ ...status });
    }
  }

  // ── The banner ──────────────────────────────────────────────────────────

  const shown: { inbox: ConnectionStatus; broadcast: ConnectionStatus } = { inbox: "open", broadcast: "open" };
  const reportInbox = reportAfterGrace((state) => showState({ inbox: state }));
  const reportBroadcast = reportAfterGrace((state) => showState({ broadcast: state }));

  function showState(change: Partial<typeof shown>) {
    Object.assign(shown, change);
    const down = shown.inbox !== "open" || shown.broadcast !== "open";
    // The banner, not the raw stream events: those are logged by streams.ts.
    if (down !== status.down) log(down ? "banner shown" : "banner hidden", { ...shown });
    update({ down });
  }

  // ── Reading the inbox ───────────────────────────────────────────────────

  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  function setInbox(state: ConnectionStatus) {
    if (state === "open" && status.inbox !== "open") {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => update({ inboxBackAt: null }), SETTLE_AFTER_RECONNECT_MS);
      update({ inbox: state, inboxBackAt: Date.now() });
    } else {
      update({ inbox: state });
    }
    reportInbox(state);
  }

  // Not connected until the stream says so. Its first opening counts as a
  // recovery: after a reload, messages sent meanwhile still have to arrive.
  update({ inbox: "reconnecting" });
  const unsubscribe = client.subscribeToMessages<M>(
    pin,
    hostToken,
    codec,
    (message) => {
      if (!stopped) options.onMessage(message);
    },
    setInbox,
    refused,
  );

  // ── Broadcasting ────────────────────────────────────────────────────────

  // The number of the latest state (seq.ts). Based on the clock, so that it
  // keeps growing across a reload of the page, and on the previous number, so
  // that it does so even if the clock is set back.
  let lastSeq = options.seq ?? 0;
  const nextSeq = () => (lastSeq = Math.max(lastSeq + 1, Date.now()));

  let pendingBroadcast: ReturnType<typeof setTimeout> | null = null;
  // The broadcast under way, if any. There is only ever one: on a stalled
  // connection, more would pile up and then all arrive at once, the oldest
  // last.
  let broadcasting: AbortController | null = null;
  let broadcastAgain = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;

  function setBroadcast(state: ConnectionStatus) {
    update({ broadcast: state });
    reportBroadcast(state);
  }

  async function broadcastNow(): Promise<void> {
    // Whatever a scheduled broadcast was going to confirm is in this one.
    cancelPendingBroadcast();
    if (stopped) return;
    // A change made meanwhile goes out as soon as this broadcast is done, in
    // the state built then.
    if (broadcasting) {
      broadcastAgain = true;
      return;
    }
    const controller = new AbortController();
    broadcasting = controller;
    slowTimer = setTimeout(() => update({ slow: true }), SLOW_BROADCAST_MS);
    const state = options.snapshot();
    const numbered: Numbered<S> = { ...state, seq: nextSeq() };
    try {
      await client.publishState(pin, hostToken, codec, numbered, controller.signal);
      // Repeats collapse into one line, so an unchanged heartbeat costs nothing.
      log("broadcast", options.describe?.(state));
      setBroadcast("open");
    } catch (e) {
      // Canceled because the connection has stopped: nothing to retry.
      if (controller.signal.aborted) return;
      if (e instanceof RelayError && e.status === 403) {
        refused();
        return;
      }
      console.warn("Snapshot broadcast failed", e);
      setBroadcast("reconnecting");
      scheduleBroadcast(BROADCAST_RETRY_MS);
    } finally {
      if (broadcasting === controller) {
        broadcasting = null;
        clearTimeout(slowTimer);
        update({ slow: false });
      }
    }
    if (broadcastAgain) {
      broadcastAgain = false;
      void broadcastNow();
    }
  }

  function scheduleBroadcast(delayMs = BROADCAST_THROTTLE_MS) {
    if (stopped || pendingBroadcast !== null) return;
    pendingBroadcast = setTimeout(() => void broadcastNow(), delayMs);
  }

  function cancelPendingBroadcast() {
    if (pendingBroadcast === null) return;
    clearTimeout(pendingBroadcast);
    pendingBroadcast = null;
  }

  const heartbeat = setInterval(() => void broadcastNow(), HEARTBEAT_MS);

  // ── Stopping ────────────────────────────────────────────────────────────

  function stop() {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    clearInterval(heartbeat);
    cancelPendingBroadcast();
    // Dropped, so that it cannot arrive after whatever comes next -- the end
    // of the session, say.
    broadcasting?.abort();
    broadcasting = null;
    broadcastAgain = false;
    clearTimeout(slowTimer);
    clearTimeout(settleTimer);
    reportInbox.cancel();
    reportBroadcast.cancel();
    showState({ inbox: "open", broadcast: "open" });
    update({ inbox: "open", broadcast: "open", slow: false, inboxBackAt: null });
  }

  function refused() {
    if (stopped) return;
    log("session refused", { pin });
    stop();
    update({ refused: true });
  }

  function end(farewell?: S) {
    // A refused token would be refused again.
    const refusedBefore = status.refused;
    stop();
    if (!refusedBefore) void sayFarewell(farewell && { ...farewell, seq: nextSeq() });
  }

  async function sayFarewell(farewell: Numbered<S> | undefined) {
    if (farewell) {
      try {
        await client.publishState(pin, hostToken, codec, farewell);
      } catch (e) {
        log("farewell failed", { error: describeError(e) });
      }
    }
    await client.endSession(pin, hostToken).catch((e) => console.warn("Releasing the pin failed", e));
  }

  void broadcastNow();

  return {
    broadcastNow,
    broadcastSoon: () => scheduleBroadcast(),
    get seq() {
      return lastSeq;
    },
    stop,
    end,
  };
}
