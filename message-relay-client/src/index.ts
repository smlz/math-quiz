// message-relay-client: the browser's side of the stateless message relay.
//
//   client.ts           requests and streams, bound to one relay
//   hostLink.ts         the host: broadcasts its state, reads its inbox
//   participantLink.ts  a participant: reads the state, sends until confirmed
//   codec.ts            plain or end-to-end encrypted payloads
//   joinLink.ts         the link participants join with, key in the fragment
//   tabLock.ts          only one tab hosts a session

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
  IDLE_LINK,
  messagesAtRisk,
  openHostLink,
  SETTLE_AFTER_RECONNECT_MS,
  SLOW_BROADCAST_MS,
  type HostLink,
  type HostLinkOptions,
  type LinkStatus,
} from "./hostLink";
export { joinLink, PIN_PATTERN, readJoinLink, takeJoinLink, type JoinLinkParts, type KeyStore, type TakenJoinLink } from "./joinLink";
export { describeError, noLog, type RelayLog } from "./log";
export {
  IDLE_PARTICIPANT,
  openParticipantLink,
  RETRY_MS,
  TICK_MS,
  type Message,
  type ParticipantLink,
  type ParticipantLinkOptions,
  type ParticipantStatus,
} from "./participantLink";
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
