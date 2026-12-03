import { describe, expect, it } from "vitest";
import {
  encryptedCodec,
  generateSessionKey,
  isSessionKey,
  MESSAGE_CHANNEL,
  PAD_BYTES,
  plainCodec,
  STATE_CHANNEL,
  type Envelope,
} from "./codec";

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
  const sealState = (state: object) => codec.encode(STATE_CHANNEL, state);
  const sealMessage = (message: object, sender: string) => codec.encode(MESSAGE_CHANNEL, message, sender);

  it("opens what it sealed, in both directions", async () => {
    expect(await codec.decode(STATE_CHANNEL, await sealState(snapshot))).toEqual(snapshot);
    expect(await codec.decode(MESSAGE_CHANNEL, await sealMessage(join, "ada"), "ada")).toEqual(join);
  });

  it("works across instances made from the same key, as host and player are", async () => {
    const player = encryptedCodec(key, PIN);
    expect(await codec.decode(MESSAGE_CHANNEL, await player.encode(MESSAGE_CHANNEL, join, "ada"), "ada")).toEqual(join);
    expect(await player.decode(STATE_CHANNEL, await sealState(snapshot))).toEqual(snapshot);
  });

  it("opens what pages from before the channels sealed", async () => {
    // Sealed by the codec of math-quiz 1.0.21, whose pages may still be open
    // in class when a newer one is deployed.
    const legacy = encryptedCodec("L5oXtkKfbQGoeqOECMbI6uJ0zbsaGJcp9WsFqJ05I04", "314159");
    const state = {
      v: 1,
      iv: "eXMyZirtjejhgG2u",
      ct:
        "ZFpubScYUKOb3QcrkdEHSG0bCdDZYlu30dhUMfNfaNmty25DNm2d6C2Y7pDwPpOLIGTNGLQq1c8c3eFvqDPg7XTaaHhTOpxEa155pXQJBiBv" +
        "0ooeUn9gF2qvhZUwkWF-rP2A6ILUajxIqbPnlNiSgphMKtdc6ui6PptUkpY74Kx9Mvv1SmNYVeWroI3iLKZXW8c4E_MjqE3_cCgeNK66JNoe" +
        "AEyW-dJOFGgRVdCGQSlmBte_Os14b3PavcvdyflxWBzqe9VnFCjt4YaHe-oRlk9CjD3EjVHqV4VpDiZt0vgm8DL3KpoOW6lvgqSzW2ucKalK" +
        "PzvuBG4Ld1GBlH-L4QncEabkcdnyH5u6E95LjS4",
    };
    const message = {
      v: 1,
      iv: "T7tlN-JLcf4wDMex",
      ct:
        "jAaBxqIbms5pSbh8UMIIZ5K9RcB6jh5IEwSdAOhVNkRqXMiR21MtoJeQRHQ-WPRZYJSwtSCFyNXSnSkaxr1KY8YBbFwITSYF_k5wXtfPPfQN" +
        "NOMLgV76Pxx72FvL2NTTD6c7WH_OE8aF7yCBdlQEdLgF5dgrai5qNdXQRpxL20OhKhvJj9FxL08FC24ZiXWo9dZbmpjK0nIelBfHW000n1od" +
        "CY_xLiIxOCsssU46U4jbxLnDUWv9y60byAWCx7je5Nl8NMQpbsAMiX4Mrp5JE2yD5TTLl_jvdBTQQcVoT6GrVJE3HGnd9RrbHNFnm1o-eCTk" +
        "bs-6B7XYMRDH-Op0f93V6pH4UjAJ4pqir3-vJUY",
    };
    expect(await legacy.decode(STATE_CHANNEL, state)).toEqual({
      phase: "lobby",
      question_index: null,
      players: ["ada"],
      seq: 7,
    });
    expect(await legacy.decode(MESSAGE_CHANNEL, message, "ada")).toEqual({ type: "join", nickname: "Ada", visit: 42 });
  });

  it("shows the relay nothing of the content", async () => {
    const sealed = await sealMessage(join, "ada");
    expect(Object.keys(sealed).sort()).toEqual(["ct", "iv", "v"]);
    expect(JSON.stringify(sealed)).not.toContain("Ada");
    expect(JSON.stringify(sealed)).not.toContain("join");
  });

  it("seals the same payload differently every time", async () => {
    const first = (await sealState(snapshot)) as Envelope;
    const second = (await sealState(snapshot)) as Envelope;
    expect(first.iv).not.toBe(second.iv);
    expect(first.ct).not.toBe(second.ct);
  });

  it("does not give away the length of a nickname", async () => {
    const short = (await sealMessage({ ...join, nickname: "Bo" }, "bo")) as Envelope;
    const long = (await sealMessage({ ...join, nickname: "ß".repeat(30) }, "bo")) as Envelope;
    expect(short.ct.length).toBe(long.ct.length);
  });

  it("pads to a multiple of PAD_BYTES", async () => {
    const sealed = (await sealState({ filler: "x".repeat(PAD_BYTES) })) as Envelope;
    // Two blocks of plaintext plus the 16-byte tag, in base64url.
    expect(sealed.ct.length).toBe(Math.ceil(((2 * PAD_BYTES + 16) * 4) / 3));
  });

  it("rejects a payload that was tampered with", async () => {
    const sealed = (await sealState(snapshot)) as Envelope;
    await expect(codec.decode(STATE_CHANNEL, tampered(sealed))).rejects.toThrow();
  });

  it("rejects a payload sealed with another key", async () => {
    const other = encryptedCodec(generateSessionKey(), PIN);
    await expect(codec.decode(STATE_CHANNEL, await other.encode(STATE_CHANNEL, snapshot))).rejects.toThrow();
  });

  it("rejects a payload sealed for another session", async () => {
    const elsewhere = encryptedCodec(key, "654321");
    await expect(codec.decode(STATE_CHANNEL, await elsewhere.encode(STATE_CHANNEL, snapshot))).rejects.toThrow();
  });

  it("rejects a message the relay attributes to another player", async () => {
    const sealed = await sealMessage(join, "ada");
    await expect(codec.decode(MESSAGE_CHANNEL, sealed, "eve")).rejects.toThrow();
    await expect(codec.decode(MESSAGE_CHANNEL, sealed)).rejects.toThrow();
  });

  it("rejects a message passed off as a snapshot, and the other way round", async () => {
    await expect(codec.decode(STATE_CHANNEL, await sealMessage(join, "ada"))).rejects.toThrow();
    await expect(codec.decode(MESSAGE_CHANNEL, await sealState(snapshot), "ada")).rejects.toThrow();
  });

  it("keeps every channel apart, whatever the sender", async () => {
    const sealed = await codec.encode("chat", join, "ada");
    expect(await codec.decode("chat", sealed, "ada")).toEqual(join);
    await expect(codec.decode(MESSAGE_CHANNEL, sealed, "ada")).rejects.toThrow();
  });

  it("rejects anything that is not an envelope, plain JSON included", async () => {
    await expect(codec.decode(MESSAGE_CHANNEL, join, "ada")).rejects.toThrow("Not an encrypted payload");
    await expect(codec.decode(STATE_CHANNEL, null)).rejects.toThrow();
    await expect(codec.decode(STATE_CHANNEL, { v: 1, iv: "short", ct: "" })).rejects.toThrow();
    await expect(codec.decode(STATE_CHANNEL, { v: 1, iv: "!!!", ct: "!!!" })).rejects.toThrow();
  });

  it("refuses a key that is not one", () => {
    expect(() => encryptedCodec("not a key", PIN)).toThrow();
  });
});

describe("plainCodec", () => {
  it("passes payloads through as they are", async () => {
    expect(await plainCodec.encode(STATE_CHANNEL, snapshot)).toBe(snapshot);
    expect(await plainCodec.decode(MESSAGE_CHANNEL, join, "ada")).toBe(join);
  });
});
