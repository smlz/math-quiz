// End-to-end encryption of what crosses the relay (SPEC.md §4.2).
//
// The relay forwards opaque JSON objects and never looks inside, so whether
// they are encrypted is up to the app alone: it hands the transport in
// quizClient.ts a codec -- `plainCodec`, which sends every payload as it is,
// or one made by `encryptedCodec`, which seals each of them for the session's
// participants. The relay needs no change either way.
//
// The session key is 256 random bits, drawn by the host's browser and handed
// to the players in the join link's fragment (`#key=...`), which browsers
// never send to any server: neither the relay nor the server delivering the
// page ever sees it. Everyone in the session shares the one key. That suits
// the broadcast, which tells every player the same, and it is enough for the
// players' messages too, since the relay lets only the host read those.
//
// Each direction gets its own AES-256-GCM key, derived from the session key
// with HKDF, so a player's message can never pass for a snapshot. A message
// also authenticates the id of its sender: the relay attributes every message
// to the token it came with, and must not be able to pass one player's
// message off as another's. Replays need no defense of their own: a stale
// snapshot is recognized by its number and a repeated message is deduplicated
// by the host, just as without encryption.
//
// The plaintext is padded to a multiple of PAD_BYTES, so that the length of
// a join does not give away the length of the nickname.
//
// Nothing here may need more of the browser than WebCrypto: the e2e tests
// encrypt with it from Node.

/** How payloads cross the relay. The transport encodes everything it sends
 * and decodes everything it receives with the session's codec. */
export interface PayloadCodec {
  encodeState(state: object): Promise<object>;
  /** Rejects anything not encoded with this session's codec. */
  decodeState(data: unknown): Promise<unknown>;
  /** `senderId`: the player id the relay will attribute the message to. */
  encodeMessage(message: object, senderId: string): Promise<object>;
  /** Rejects anything not encoded with this session's codec by `senderId`. */
  decodeMessage(data: unknown, senderId: string): Promise<unknown>;
}

/** Sends every payload as it is: for an app that encrypts nothing. */
export const plainCodec: PayloadCodec = {
  encodeState: async (state) => state,
  decodeState: async (data) => data,
  encodeMessage: async (message) => message,
  decodeMessage: async (data) => data,
};

/** What the relay sees of an encrypted payload. */
export interface Envelope {
  v: 1;
  /** The AES-GCM nonce, base64url. */
  iv: string;
  /** Ciphertext and authentication tag, base64url. */
  ct: string;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
export const PAD_BYTES = 256;
// Base64url without padding: KEY_BYTES * 8 / 6 characters, rounded up.
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** A new session key, base64url-encoded for the join link. */
export function generateSessionKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

/** Whether `value` has the shape of a session key -- what a link that lost
 * some of its characters on the way does not. */
export function isSessionKey(value: string): boolean {
  return KEY_PATTERN.test(value);
}

/** Seals every payload with `sessionKey` (see generateSessionKey), bound to
 * the session `sessionId` -- the pin the relay addresses it by. */
export function encryptedCodec(sessionKey: string, sessionId: string): PayloadCodec {
  if (!isSessionKey(sessionKey)) throw new Error("Not a session key");
  const keys = deriveKeys(fromBase64Url(sessionKey));
  // Every use awaits it and fails in turn; this only keeps a failure (no
  // WebCrypto outside a secure context) from also going unhandled.
  keys.catch(() => {});
  const forState = sessionId;
  const forMessage = (senderId: string) => `${sessionId}/${senderId}`;
  return {
    encodeState: async (state) => seal((await keys).state, state, forState),
    decodeState: async (data) => open((await keys).state, data, forState),
    encodeMessage: async (message, senderId) => seal((await keys).message, message, forMessage(senderId)),
    decodeMessage: async (data, senderId) => open((await keys).message, data, forMessage(senderId)),
  };
}

async function deriveKeys(sessionKey: Uint8Array<ArrayBuffer>) {
  const root = await crypto.subtle.importKey("raw", sessionKey, "HKDF", false, ["deriveKey"]);
  const derive = (direction: string) =>
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(`relay e2e v1 ${direction}`) },
      root,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  const [state, message] = await Promise.all([derive("state"), derive("message")]);
  return { state, message };
}

async function seal(key: CryptoKey, value: object, additionalData: string): Promise<Envelope> {
  // Random nonces are safe for far more payloads than a session sends.
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(additionalData) },
    key,
    pad(encoder.encode(JSON.stringify(value))),
  );
  return { v: 1, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ciphertext)) };
}

async function open(key: CryptoKey, data: unknown, additionalData: string): Promise<unknown> {
  if (!isEnvelope(data)) throw new Error("Not an encrypted payload");
  const iv = fromBase64Url(data.iv);
  if (iv.length !== IV_BYTES) throw new Error("Malformed nonce");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(additionalData) },
    key,
    fromBase64Url(data.ct),
  );
  // JSON allows the padding's trailing spaces.
  return JSON.parse(decoder.decode(plaintext));
}

function isEnvelope(data: unknown): data is Envelope {
  if (typeof data !== "object" || data === null) return false;
  const { v, iv, ct } = data as Record<string, unknown>;
  return v === 1 && typeof iv === "string" && typeof ct === "string";
}

/** Fills up with spaces to the next multiple of PAD_BYTES. */
function pad(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const padded = new Uint8Array(Math.max(1, Math.ceil(bytes.length / PAD_BYTES)) * PAD_BYTES).fill(0x20);
  padded.set(bytes);
  return padded;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("Not base64url");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}
