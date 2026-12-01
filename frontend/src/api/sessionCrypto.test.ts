import { describe, expect, it } from "vitest";
import { encryptedCodec, generateSessionKey, isSessionKey, PAD_BYTES, plainCodec, type Envelope } from "./sessionCrypto";

const PIN = "123456";
const snapshot = { phase: "lobby", question_index: null, players: ["ada", "bo"], seq: 7 };
const join = { type: "join", nickname: "Ada Lovelace", visit: 42 };

/** The envelope with one character of its ciphertext changed. */
function tampered(envelope: Envelope): Envelope {
  const flipped = envelope.ct[5] === "A" ? "B" : "A";
  return { ...envelope, ct: envelope.ct.slice(0, 5) + flipped + envelope.ct.slice(6) };
}

describe("generateSessionKey", () => {
  it("draws 256 random bits, base64url-encoded", () => {
    const key = generateSessionKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isSessionKey(key)).toBe(true);
    expect(generateSessionKey()).not.toBe(key);
  });
});

describe("isSessionKey", () => {
  it("rejects a key that lost characters on the way", () => {
    const key = generateSessionKey();
    expect(isSessionKey(key.slice(0, -1))).toBe(false);
    expect(isSessionKey(`${key.slice(0, -1)}+`)).toBe(false);
    expect(isSessionKey("")).toBe(false);
  });
});

describe("encryptedCodec", () => {
  const key = generateSessionKey();
  const codec = encryptedCodec(key, PIN);

  it("opens what it sealed, in both directions", async () => {
    expect(await codec.decodeState(await codec.encodeState(snapshot))).toEqual(snapshot);
    expect(await codec.decodeMessage(await codec.encodeMessage(join, "ada"), "ada")).toEqual(join);
  });

  it("works across instances made from the same key, as host and player are", async () => {
    const player = encryptedCodec(key, PIN);
    expect(await codec.decodeMessage(await player.encodeMessage(join, "ada"), "ada")).toEqual(join);
    expect(await player.decodeState(await codec.encodeState(snapshot))).toEqual(snapshot);
  });

  it("shows the relay nothing of the content", async () => {
    const sealed = await codec.encodeMessage(join, "ada");
    expect(Object.keys(sealed).sort()).toEqual(["ct", "iv", "v"]);
    expect(JSON.stringify(sealed)).not.toContain("Ada");
    expect(JSON.stringify(sealed)).not.toContain("join");
  });

  it("seals the same payload differently every time", async () => {
    const first = (await codec.encodeState(snapshot)) as Envelope;
    const second = (await codec.encodeState(snapshot)) as Envelope;
    expect(first.iv).not.toBe(second.iv);
    expect(first.ct).not.toBe(second.ct);
  });

  it("does not give away the length of a nickname", async () => {
    const short = (await codec.encodeMessage({ ...join, nickname: "Bo" }, "bo")) as Envelope;
    const long = (await codec.encodeMessage({ ...join, nickname: "ß".repeat(30) }, "bo")) as Envelope;
    expect(short.ct.length).toBe(long.ct.length);
  });

  it("pads to a multiple of PAD_BYTES", async () => {
    const sealed = (await codec.encodeState({ filler: "x".repeat(PAD_BYTES) })) as Envelope;
    // Two blocks of plaintext plus the 16-byte tag, in base64url.
    expect(sealed.ct.length).toBe(Math.ceil(((2 * PAD_BYTES + 16) * 4) / 3));
  });

  it("rejects a payload that was tampered with", async () => {
    const sealed = (await codec.encodeState(snapshot)) as Envelope;
    await expect(codec.decodeState(tampered(sealed))).rejects.toThrow();
  });

  it("rejects a payload sealed with another key", async () => {
    const other = encryptedCodec(generateSessionKey(), PIN);
    await expect(codec.decodeState(await other.encodeState(snapshot))).rejects.toThrow();
  });

  it("rejects a payload sealed for another session", async () => {
    const elsewhere = encryptedCodec(key, "654321");
    await expect(codec.decodeState(await elsewhere.encodeState(snapshot))).rejects.toThrow();
  });

  it("rejects a message the relay attributes to another player", async () => {
    const sealed = await codec.encodeMessage(join, "ada");
    await expect(codec.decodeMessage(sealed, "eve")).rejects.toThrow();
  });

  it("rejects a message passed off as a snapshot, and the other way round", async () => {
    await expect(codec.decodeState(await codec.encodeMessage(join, "ada"))).rejects.toThrow();
    await expect(codec.decodeMessage(await codec.encodeState(snapshot), "ada")).rejects.toThrow();
  });

  it("rejects anything that is not an envelope, plain JSON included", async () => {
    await expect(codec.decodeMessage(join, "ada")).rejects.toThrow("Not an encrypted payload");
    await expect(codec.decodeState(null)).rejects.toThrow();
    await expect(codec.decodeState({ v: 1, iv: "short", ct: "" })).rejects.toThrow();
    await expect(codec.decodeState({ v: 1, iv: "!!!", ct: "!!!" })).rejects.toThrow();
  });

  it("refuses a key that is not one", () => {
    expect(() => encryptedCodec("not a key", PIN)).toThrow();
  });
});

describe("plainCodec", () => {
  it("passes payloads through as they are", async () => {
    expect(await plainCodec.encodeState(snapshot)).toBe(snapshot);
    expect(await plainCodec.decodeMessage(join, "ada")).toBe(join);
  });
});
