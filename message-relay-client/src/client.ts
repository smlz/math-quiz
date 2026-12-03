// The browser's side of the stateless relay.
//
// The relay moves opaque JSON between two roles and knows nothing else: a
// host, who broadcasts its state to everyone in the session, and the
// participants, who send messages to the host alone. What the state and the
// messages mean is the app's business entirely.
//
// Reliability comes from idempotent state transfer, not from delivery
// guarantees: the host re-broadcasts its complete state on every change and
// every few seconds regardless (hostConnection.ts), and participants re-send a
// message until the state shows that it landed (participantConnection.ts). Nothing
// here replays, buffers or acknowledges anything.
//
// Every payload goes out encoded, and comes in decoded, by the session's
// codec (codec.ts): the app decides whether that encrypts it.

import { MESSAGE_CHANNEL, STATE_CHANNEL, type PayloadCodec } from "./codec";
import { describeError, noLog, type RelayLog } from "./log";
import {
  HOST_TOKEN_HEADER,
  PLAYER_TOKEN_HEADER,
  subscribeToMessages,
  subscribeToState,
  type ConnectionStatus,
  type IncomingMessage,
  type StateHandlers,
} from "./streams";

/** How long a request may take before it is given up as failed. Without a
 * limit, a stalled connection piles up requests that all arrive minutes later
 * at once -- and a failure that never happens is never reported either. */
export const PUBLISH_TIMEOUT_MS = 6000;
export const SEND_TIMEOUT_MS = 8000;
/** Minting an identity may have to wait for a cold start of the relay. */
export const JOIN_TIMEOUT_MS = 15_000;

/** A request slower than this is worth a line in the log even when it
 * succeeds. */
const SLOW_REQUEST_MS = 2000;

/** A request the relay answered with an error status. */
export class RelayError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface HostCredentials {
  pin: string;
  hostToken: string;
}

export interface PlayerCredentials {
  playerId: string;
  playerToken: string;
}

export interface RelayClientOptions {
  /** The relay's API, e.g. "https://relay.example/api/v1". */
  baseUrl: string;
  /** Where the client logs what happens to the connection. */
  log?: RelayLog;
}

export interface RelayClient {
  /** The log the client was made with, for the connections built on it. */
  readonly log: RelayLog;
  /** Opens a session: its pin, and the token that makes this the host. */
  createSession(): Promise<HostCredentials>;
  /** Mints a participant's identity in the session on `pin`. */
  joinSession(pin: string): Promise<PlayerCredentials>;
  /** Releases the pin so it can be handed out again. Best-effort: a pin the
   * relay never hears about is freed by its next restart anyway. */
  endSession(pin: string, hostToken: string): Promise<void>;
  /** Broadcasts `state` to everyone subscribed to the session's state. */
  publishState(
    pin: string,
    hostToken: string,
    codec: PayloadCodec,
    state: object,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }>;
  /** Sends `message` to the host. */
  sendMessage(pin: string, player: PlayerCredentials, codec: PayloadCodec, message: object): Promise<{ ok: boolean }>;
  /** Reads the session's state stream until the returned function is called
   * (streams.ts). */
  subscribeToState<S>(pin: string, codec: PayloadCodec, handlers: StateHandlers<S>): () => void;
  /** Reads the host's inbox until the returned function is called
   * (streams.ts). */
  subscribeToMessages<M>(
    pin: string,
    hostToken: string,
    codec: PayloadCodec,
    onMessage: (message: IncomingMessage<M>) => void,
    onStatus?: (status: ConnectionStatus) => void,
    onRefused?: () => void,
  ): () => void;
}

export function createRelayClient(options: RelayClientOptions): RelayClient {
  const { baseUrl, log = noLog } = options;
  const context = { baseUrl, log };

  interface RequestOptions {
    headers?: Record<string, string>;
    /** Gives the request up as failed after this long. */
    timeoutMs?: number;
    /** Cancels the request. It then fails without a log line: whoever
     * canceled it no longer cares. */
    signal?: AbortSignal;
  }

  async function postJson<T>(path: string, body?: unknown, request: RequestOptions = {}): Promise<T> {
    const { headers = {}, timeoutMs, signal } = request;
    const startedAt = performance.now();
    const elapsed = () => `${Math.round(performance.now() - startedAt)}ms`;
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);
    const cancel = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", cancel);
    try {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (e) {
        if (!timedOut && !signal?.aborted) log("request failed", { path, error: describeError(e), after: elapsed() });
        throw e;
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        log("request rejected", { path, status: response.status, detail, after: elapsed() });
        throw new RelayError(`POST ${path} failed (${response.status}): ${detail}`, response.status);
      }
      if (performance.now() - startedAt > SLOW_REQUEST_MS) log("request slow", { path, after: elapsed() });
      return await response.json();
    } catch (e) {
      // Also while the body was still arriving.
      if (!timedOut) throw e;
      log("request timed out", { path, after: elapsed() });
      throw new Error(`POST ${path} timed out after ${timeoutMs} ms`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  return {
    log,

    async createSession() {
      const data = await postJson<{ pin: string; host_token: string }>("/session");
      return { pin: data.pin, hostToken: data.host_token };
    },

    async joinSession(pin) {
      const data = await postJson<{ player_id: string; player_token: string }>(`/session/${pin}`, undefined, {
        timeoutMs: JOIN_TIMEOUT_MS,
      });
      return { playerId: data.player_id, playerToken: data.player_token };
    },

    async endSession(pin, hostToken) {
      try {
        const response = await fetch(`${baseUrl}/session/${pin}`, {
          method: "DELETE",
          headers: { [HOST_TOKEN_HEADER]: hostToken },
        });
        log("session released", { status: response.status });
      } catch (e) {
        log("session release failed", { error: describeError(e) });
        throw e;
      }
    },

    async publishState(pin, hostToken, codec, state, signal) {
      return postJson(`/session/${pin}/state`, await codec.encode(STATE_CHANNEL, state), {
        headers: { [HOST_TOKEN_HEADER]: hostToken },
        timeoutMs: PUBLISH_TIMEOUT_MS,
        signal,
      });
    },

    async sendMessage(pin, player, codec, message) {
      return postJson(`/session/${pin}/message`, await codec.encode(MESSAGE_CHANNEL, message, player.playerId), {
        headers: { [PLAYER_TOKEN_HEADER]: player.playerToken },
        timeoutMs: SEND_TIMEOUT_MS,
      });
    },

    subscribeToState: (pin, codec, handlers) => subscribeToState(context, pin, codec, handlers),

    subscribeToMessages: (pin, hostToken, codec, onMessage, onStatus, onRefused) =>
      subscribeToMessages(context, pin, hostToken, codec, onMessage, onStatus, onRefused),
  };
}
