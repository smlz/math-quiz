// End-to-end encryption of what crosses the relay.
//
// The relay forwards opaque JSON objects and never looks inside, so whether
// they are encrypted is up to the app alone: it hands the transport a codec --
// `plainCodec`, which sends every payload as it is, or one made by
// `encryptedCodec`, which seals each of them for the session's participants.
// The relay needs no change either way.
//
// The session key is 256 random bits, drawn by the host's browser and handed
// to the participants in the join link's fragment (`#key=...`, see
// joinLink.ts), which browsers never send to any server: neither the relay
// nor the server delivering the page ever sees it. Everyone in the session
// shares the one key. That suits a broadcast, which tells every participant
// the same, and it is enough for their messages too, as long as the relay
// lets only the host read those.
//
// Every channel -- a direction of traffic, such as the host's state or the
// participants' messages -- gets its own AES-256-GCM key, derived from the
// session key with HKDF, so a payload sealed for one channel can never pass
// for one of another. A payload with a sender also authenticates the sender's
// id: the relay attributes every message to the token it came with, and must
// not be able to pass one participant's message off as another's. Replays
// need no defense of their own: a stale state is recognized by its number and
// a repeated message is deduplicated by the host, just as without encryption.
//
// The plaintext is padded to a multiple of PAD_BYTES, so that the length of
// a payload does not give away the length of what is in it, a name say.
//
// Nothing here may need more of the browser than WebCrypto: tests encrypt
// with it from Node.

/** How payloads cross the relay. The transport encodes everything it sends
 * and decodes everything it receives with the session's codec. */
export interface PayloadCodec {
  /** `channel`: which kind of traffic this is, e.g. STATE_CHANNEL. `senderId`:
   * who the relay will attribute the payload to, if it attributes it to
   * anyone. */
  encode(channel: string, payload: object, senderId?: string): Promise<object>;
  /** Rejects anything not encoded with this session's codec, for `channel`,
   * by `senderId`. */
  decode(channel: string, data: unknown, senderId?: string): Promise<unknown>;
}

/** What the host broadcasts to every participant. */
export const STATE_CHANNEL = "state";
/** What a participant sends to the host. */
export const MESSAGE_CHANNEL = "message";

/** Sends every payload as it is: for an app that encrypts nothing. */
export const plainCodec: PayloadCodec = {
  encode: async (_channel, payload) => payload,
  decode: async (_channel, data) => data,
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
  const root = crypto.subtle.importKey("raw", fromBase64Url(sessionKey), "HKDF", false, ["deriveKey"]);
  // Every use awaits it and fails in turn; this only keeps a failure (no
  // WebCrypto outside a secure context) from also going unhandled.
  root.catch(() => {});
  const keys = new Map<string, Promise<CryptoKey>>();
  const keyFor = (channel: string) => {
    let key = keys.get(channel);
    if (!key) {
      key = root.then((rootKey) => deriveKey(rootKey, channel));
      keys.set(channel, key);
    }
    return key;
  };
  const boundTo = (senderId?: string) => (senderId === undefined ? sessionId : `${sessionId}/${senderId}`);
  return {
    encode: async (channel, payload, senderId) => seal(await keyFor(channel), payload, boundTo(senderId)),
    decode: async (channel, data, senderId) => open(await keyFor(channel), data, boundTo(senderId)),
  };
}

function deriveKey(root: CryptoKey, channel: string): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(`relay e2e v1 ${channel}`) },
    root,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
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
