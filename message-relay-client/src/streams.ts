// The two streams a session has at the relay, as the browser reads them:
//
//   state stream    host -> all participants. Public, read with EventSource.
//   message stream  participants -> host. Host only, read with fetch, which
//                   can send the host token in a header.
//
// The relay ends every stream after a few minutes, before the hosting
// platform's ingress would cut it, and sends a `ping` while a stream is quiet.
// Both readers here reconnect on their own, and replace a connection that has
// stopped carrying anything -- pings included -- without saying so.

import { MESSAGE_CHANNEL, STATE_CHANNEL, type PayloadCodec } from "./codec";
import { describeError, type RelayLog } from "./log";
import { watchPageResume } from "./pageResume";

/** How often the host re-sends its state even when nothing changed. */
export const HEARTBEAT_MS = 5000;
/** No state for this long means something is wrong worth showing. */
export const STALE_AFTER_MS = 3 * HEARTBEAT_MS;
/** A connection may be down this long before anyone is told. The relay ends
 * every stream after a few minutes and a failed publish is retried at once,
 * so short outages are routine and heal before this runs out. */
export const RECONNECT_GRACE_MS = 5000;
/** A stream that has carried nothing for this long gets a `ping` from the
 * relay. */
export const KEEP_ALIVE_MS = 5000;
/** A stream that has carried nothing at all -- no state, no message, no
 * ping -- for this long is presumed dead and opened anew. */
export const SILENT_AFTER_MS = 3 * KEEP_ALIVE_MS;

export const HOST_TOKEN_HEADER = "X-Host-Token";
export const PLAYER_TOKEN_HEADER = "X-Player-Token";

/** Where the streams are and where their log lines go. */
export interface StreamContext {
  baseUrl: string;
  log: RelayLog;
}

export type ConnectionStatus = "open" | "reconnecting";

export interface StatusReporter {
  (status: ConnectionStatus): void;
  /** Drops a "reconnecting" that has not been passed on yet. */
  cancel(): void;
}

/** Passes "open" on at once, but "reconnecting" only once it has lasted
 * `graceMs` without an "open" in between. */
export function reportAfterGrace(
  onStatus: (status: ConnectionStatus) => void,
  graceMs = RECONNECT_GRACE_MS,
): StatusReporter {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const report = (status: ConnectionStatus) => {
    if (status === "open") {
      cancel();
      onStatus("open");
    } else if (timer === null) {
      timer = setTimeout(() => onStatus("reconnecting"), graceMs);
    }
  };
  return Object.assign(report, { cancel });
}

/** Runs tasks one after another, in the order they were queued. Decoding a
 * payload takes a promise, and one that arrived later must not overtake an
 * earlier one: the host may care about the order messages reach it in. */
function inOrder(): (task: () => Promise<void>) => void {
  let tail = Promise.resolve();
  return (task) => {
    // A handler that throws must not stop everything after it.
    tail = tail.then(task).catch((e) => console.error("Handling a payload failed", e));
  };
}

// The state stream

// EventSource.readyState, spelled out so tests can stand in a fake.
const CONNECTING = 0;
const CLOSED = 2;
/** How soon a state stream is opened anew once the browser has given up on
 * it, at first; the wait doubles with every failure in a row, up to the
 * maximum. */
const REOPEN_MIN_MS = 1000;
const REOPEN_MAX_MS = 10_000;
/** How often the state stream checks that it still carries anything. */
const WATCHDOG_MS = 1000;
/** A stream that has carried nothing for this long has missed a ping, with a
 * second's slack for the network. */
const MISSED_PING_MS = KEEP_ALIVE_MS + 1000;

export interface StateHandlers<S> {
  state: (state: S) => void;
  /** The connection itself, reported once it has been down for
   * RECONNECT_GRACE_MS. It says nothing about whether the host is there. */
  status?: (status: ConnectionStatus) => void;
  /** A keep-alive from the relay: the connection works, even while the host
   * sends nothing. */
  ping?: () => void;
  /** A state that the codec could not decode: one sealed with another key,
   * as from a later session that drew the same pin, or a damaged link's. */
  unreadable?: () => void;
}

/** Participants read the public state stream with the native EventSource.
 * It reconnects on its own after a network error -- also every time the
 * relay ends the stream, which is why an error is only reported once it
 * outlasts RECONNECT_GRACE_MS. Two cases it does not heal are handled here:
 * an HTTP error ends it for good, and a connection that died silently never
 * errors at all, it just stops carrying anything, not even the relay's pings.
 *
 * A page that was away (pageResume.ts) is likely to find its stream dead: a
 * locked phone cuts its connections. Unless the stream carried something
 * just now, it is opened anew at once on the page's return, rather than once
 * it has been silent for SILENT_AFTER_MS, and a wait between reopens that
 * grew while the page was away is cut short. While the page is hidden, its
 * silence is not held against the stream.
 *
 * What arrives is decoded and passed on as an `S`, unchecked: whatever the
 * host sent is all there is to go by. */
export function subscribeToState<S>(
  context: StreamContext,
  pin: string,
  codec: PayloadCodec,
  handlers: StateHandlers<S>,
): () => void {
  const { baseUrl, log } = context;
  const report = reportAfterGrace(handlers.status ?? (() => {}));
  const deliver = inOrder();
  let source: EventSource | null = null;
  let lastFrameAt = Date.now();
  let reopenDelay = REOPEN_MIN_MS;
  let reopenTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const alive = () => {
    lastFrameAt = Date.now();
    reopenDelay = REOPEN_MIN_MS;
    report("open");
  };

  function open() {
    reopenTimer = null;
    lastFrameAt = Date.now();
    const current = new EventSource(`${baseUrl}/session/${pin}/state_stream`);
    source = current;
    current.addEventListener("state", (event) => {
      alive();
      const data: string = (event as MessageEvent).data;
      deliver(async () => {
        let state: S;
        try {
          state = (await codec.decode(STATE_CHANNEL, JSON.parse(data))) as S;
        } catch (e) {
          log("snapshot unreadable", { error: describeError(e) });
          if (!stopped) handlers.unreadable?.();
          return;
        }
        if (!stopped) handlers.state(state);
      });
    });
    current.addEventListener("ping", () => {
      alive();
      handlers.ping?.();
    });
    current.onopen = () => {
      log("state stream open");
      // The first frame gets its full time from here on.
      lastFrameAt = Date.now();
      report("open");
    };
    // The relay ends every stream after a few minutes, so one error per
    // rotation is routine; CONNECTING means the browser is already retrying.
    current.onerror = () => {
      log("state stream error", { readyState: ["connecting", "open", "closed"][current.readyState] });
      report("reconnecting");
      if (current.readyState === CLOSED) reopenLater();
    };
  }

  /** Replaces the stream now, without waiting for the browser or a timer. */
  function reopenNow() {
    if (reopenTimer !== null) clearTimeout(reopenTimer);
    source?.close();
    reopenDelay = REOPEN_MIN_MS;
    open();
  }

  function reopenLater() {
    if (stopped || reopenTimer !== null) return;
    source?.close();
    source = null;
    log("state stream reopens", { in: `${reopenDelay}ms` });
    reopenTimer = setTimeout(open, reopenDelay);
    reopenDelay = Math.min(reopenDelay * 2, REOPEN_MAX_MS);
  }

  const page = watchPageResume((awayMs) => {
    if (stopped) return;
    const silentFor = Date.now() - lastFrameAt;
    if (reopenTimer === null && silentFor <= MISSED_PING_MS) return;
    log("state stream reopens", { after: "page back", away: `${Math.round(awayMs / 1000)}s`, silent: `${silentFor}ms` });
    reopenNow();
  });

  const watchdog = setInterval(() => {
    page.check();
    const now = Date.now();
    if (page.away || !source || now - lastFrameAt <= SILENT_AFTER_MS) return;
    // Open but silent, or stuck connecting: either way nothing gets through.
    log("state stream silent", {
      for: `${now - lastFrameAt}ms`,
      readyState: source.readyState === CONNECTING ? "connecting" : "open",
    });
    report("reconnecting");
    reopenLater();
  }, WATCHDOG_MS);

  open();

  return () => {
    stopped = true;
    page.stop();
    clearInterval(watchdog);
    if (reopenTimer !== null) clearTimeout(reopenTimer);
    report.cancel();
    source?.close();
    source = null;
  };
}

// The message stream

/** A message as the relay delivers it, decoded: the sender is attributed by
 * the relay from the token, never taken from the body. */
export interface IncomingMessage<M> {
  player_id: string;
  payload: M;
}

/** A stream the relay ended sooner than this is treated as a failure. */
const STREAM_MIN_LIFETIME_MS = 10_000;

/**
 * The host reads its inbox with `fetch` instead of EventSource, because the
 * stream is host-only and EventSource cannot send an auth header. That costs
 * the automatic reconnect, hence the loop below. A connection that carries
 * nothing for SILENT_AFTER_MS -- the relay pings a quiet stream every few
 * seconds -- has died without saying so, and is replaced.
 *
 * `onStatus` hears every change at once, without a grace period: a host may
 * want to hold something back while messages cannot arrive, and apply its own
 * grace period to a banner. `onRefused` hears that the relay refused the host
 * token, which trying again cannot change, so the loop ends there.
 */
export function subscribeToMessages<M>(
  context: StreamContext,
  pin: string,
  hostToken: string,
  codec: PayloadCodec,
  onMessage: (message: IncomingMessage<M>) => void,
  onStatus: (status: ConnectionStatus) => void = () => {},
  onRefused: () => void = () => {},
): () => void {
  const { baseUrl, log } = context;
  const controller = new AbortController();
  const deliver = inOrder();

  /** Anyone who knows the pin can send the host anything, so a message that
   * does not decode is dropped -- with a line in the log, without its
   * content. */
  function receive({ player_id, payload }: { player_id: string; payload: unknown }) {
    deliver(async () => {
      let decoded: M;
      try {
        decoded = (await codec.decode(MESSAGE_CHANNEL, payload, player_id)) as M;
      } catch (e) {
        log("message unreadable", { player: player_id, error: describeError(e) });
        return;
      }
      if (!controller.signal.aborted) onMessage({ player_id, payload: decoded });
    });
  }

  void (async () => {
    while (!controller.signal.aborted) {
      const attempt = new AbortController();
      const cancel = () => attempt.abort();
      controller.signal.addEventListener("abort", cancel);
      let silent = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      // Armed before the request, so a reconnect that hangs is caught too.
      const feed = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          silent = true;
          attempt.abort();
        }, SILENT_AFTER_MS);
      };
      feed();
      try {
        const response = await fetch(`${baseUrl}/session/${pin}/message_stream`, {
          headers: { [HOST_TOKEN_HEADER]: hostToken, Accept: "text/event-stream" },
          signal: attempt.signal,
        });
        if (response.status === 403) {
          log("message stream refused");
          onRefused();
          return;
        }
        if (!response.ok || !response.body) {
          throw new Error(`message_stream failed (${response.status})`);
        }
        log("message stream open");
        onStatus("open");
        feed();
        const openedAt = Date.now();
        for await (const frame of readEventStream(response.body, feed)) {
          if (frame.event === "message") receive(JSON.parse(frame.data));
        }
        log("message stream ended", { after: `${Math.round((Date.now() - openedAt) / 1000)}s` });
        // The relay ends the stream every few minutes; that is routine and
        // is picked up again at once. One that ends straight away is not,
        // and must not turn this into a busy loop.
        if (Date.now() - openedAt < STREAM_MIN_LIFETIME_MS) {
          throw new Error("message_stream closed early");
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        log("message stream failed", {
          error: silent ? `nothing received for ${SILENT_AFTER_MS / 1000}s` : describeError(e),
        });
        onStatus("reconnecting");
        await sleep(1000);
      } finally {
        clearTimeout(watchdog);
        controller.signal.removeEventListener("abort", cancel);
      }
    }
  })();

  return () => controller.abort();
}

interface StreamFrame {
  event: string;
  data: string;
}

/** Minimal SSE parser: enough for the frames the relay emits (one `event:`
 * and one `data:` line, plus `:` comments). `onChunk` hears of every chunk
 * that arrives, whole frame or not, as a sign of life. */
async function* readEventStream(
  body: ReadableStream<Uint8Array>,
  onChunk: () => void = () => {},
): AsyncGenerator<StreamFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    onChunk();
    buffer += decoder.decode(value, { stream: true });

    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);

      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (data) yield { event, data };
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
