// message-relay-client: the browser's side of the stateless message relay.
//
//   client.ts                 requests and streams, bound to one relay
//   hostConnection.ts         the host: broadcasts its state, reads its inbox
//   participantConnection.ts  a participant: reads the state, sends until confirmed
//   codec.ts                  plain or end-to-end encrypted payloads
//   joinLink.ts               the link participants join with, key in the fragment
//   tabLock.ts                only one tab hosts a session

export {
  createRelayClient,
  JOIN_TIMEOUT_MS,
  PUBLISH_TIMEOUT_MS,
  RelayError,
  SEND_TIMEOUT_MS,
  type HostCredentials,
  type PlayerCredentials,
  type RelayClient,
  type RelayClientOptions,
} from "./client";
export {
  encryptedCodec,
  generateSessionKey,
  isSessionKey,
  MESSAGE_CHANNEL,
  PAD_BYTES,
  plainCodec,
  STATE_CHANNEL,
  type Envelope,
  type PayloadCodec,
} from "./codec";
export {
  BROADCAST_RETRY_MS,
  BROADCAST_THROTTLE_MS,
  IDLE_HOST,
  messagesAtRisk,
  openHostConnection,
  SETTLE_AFTER_RECONNECT_MS,
  SLOW_BROADCAST_MS,
  type HostConnection,
  type HostConnectionOptions,
  type HostStatus,
} from "./hostConnection";
export { joinLink, PIN_PATTERN, readJoinLink, takeJoinLink, type JoinLinkParts, type KeyStore, type TakenJoinLink } from "./joinLink";
export { describeError, noLog, type RelayLog } from "./log";
export {
  IDLE_PARTICIPANT,
  openParticipantConnection,
  RETRY_MS,
  TICK_MS,
  type Message,
  type ParticipantConnection,
  type ParticipantConnectionOptions,
  type ParticipantStatus,
} from "./participantConnection";
export { isNewerState, type Numbered } from "./seq";
export {
  HEARTBEAT_MS,
  HOST_TOKEN_HEADER,
  KEEP_ALIVE_MS,
  PLAYER_TOKEN_HEADER,
  RECONNECT_GRACE_MS,
  reportAfterGrace,
  SILENT_AFTER_MS,
  STALE_AFTER_MS,
  type ConnectionStatus,
  type IncomingMessage,
  type StateHandlers,
  type StatusReporter,
} from "./streams";
export { acquireTabLock, type TabLock, type TabLockOptions } from "./tabLock";
