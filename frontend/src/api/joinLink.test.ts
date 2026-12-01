import { describe, expect, it, vi } from "vitest";
import { joinLink, readJoinLink, takeJoinLink, type KeyStore } from "./joinLink";
import { generateSessionKey } from "./sessionCrypto";

const address = (link: string) => {
  const url = new URL(link);
  return { search: url.search, hash: url.hash };
};

describe("joinLink", () => {
  it("carries the pin in the query and the key in the fragment", () => {
    const key = generateSessionKey();
    const link = joinLink("https://quiz.smlz.ch/", "123456", key);
    expect(link).toBe(`https://quiz.smlz.ch/?pin=123456#key=${key}`);
    expect(readJoinLink(address(link))).toEqual({ pin: "123456", key });
  });

  it("has no fragment without a key", () => {
    expect(joinLink("https://quiz.smlz.ch/", "123456")).toBe("https://quiz.smlz.ch/?pin=123456");
  });
});

describe("readJoinLink", () => {
  it("finds nothing in a bare address", () => {
    expect(readJoinLink({ search: "", hash: "" })).toEqual({ pin: null, key: null });
  });

  it("drops a part that lost characters on the way", () => {
    const key = generateSessionKey();
    expect(readJoinLink({ search: "?pin=12345", hash: `#key=${key}` })).toEqual({ pin: null, key });
    expect(readJoinLink({ search: "?pin=123456", hash: `#key=${key.slice(0, 20)}` })).toEqual({
      pin: "123456",
      key: null,
    });
  });
});

describe("takeJoinLink", () => {
  const KEY = generateSessionKey();

  /** A store that keeps keys in a map, or, `broken`, keeps nothing. */
  function store(entries: Record<string, string> = {}, broken = false) {
    const saved = new Map(Object.entries(entries));
    const keyStore: KeyStore = {
      load: (pin) => saved.get(pin) ?? null,
      save: vi.fn((pin: string, key: string) => {
        if (!broken) saved.set(pin, key);
      }),
    };
    return { keyStore, saved };
  }

  function open(link: string, keyStore: KeyStore) {
    const url = new URL(link, "https://quiz.smlz.ch");
    const replace = vi.fn();
    const taken = takeJoinLink(keyStore, { pathname: url.pathname, search: url.search, hash: url.hash }, replace);
    return { taken, replace };
  }

  it("moves the key out of the address into the store", () => {
    const { keyStore, saved } = store();
    const { taken, replace } = open(`/?pin=123456#key=${KEY}`, keyStore);
    expect(taken).toEqual({ pin: "123456", key: KEY, keyFrom: "address" });
    expect(saved.get("123456")).toBe(KEY);
    expect(replace).toHaveBeenCalledWith("/?pin=123456");
  });

  it("finds the key in the store once the address has lost it", () => {
    const { keyStore } = store({ "123456": KEY });
    const { taken, replace } = open("/?pin=123456", keyStore);
    expect(taken).toEqual({ pin: "123456", key: KEY, keyFrom: "store" });
    expect(replace).not.toHaveBeenCalled();
  });

  it("saves only a key that differs from the stored one", () => {
    const same = store({ "123456": KEY });
    expect(open(`/?pin=123456#key=${KEY}`, same.keyStore).replace).toHaveBeenCalledWith("/?pin=123456");
    expect(same.keyStore.save).not.toHaveBeenCalled();

    const other = store({ "123456": generateSessionKey() });
    expect(open(`/?pin=123456#key=${KEY}`, other.keyStore).taken.key).toBe(KEY);
    expect(other.keyStore.save).toHaveBeenCalledWith("123456", KEY);
    expect(other.saved.get("123456")).toBe(KEY);
  });

  it("leaves the key in the address when it could not be stored", () => {
    const { keyStore } = store({}, true);
    const { taken, replace } = open(`/?pin=123456#key=${KEY}`, keyStore);
    expect(taken.key).toBe(KEY);
    expect(replace).not.toHaveBeenCalled();
  });

  it("stores nothing without a pin to store it under", () => {
    const { keyStore } = store();
    const { taken, replace } = open(`/?pin=12345#key=${KEY}`, keyStore);
    expect(taken).toEqual({ pin: null, key: KEY, keyFrom: "address" });
    expect(keyStore.save).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("finds no key in a bare address, nor in a broken entry", () => {
    expect(open("/?pin=123456", store().keyStore).taken).toEqual({ pin: "123456", key: null, keyFrom: null });
    expect(open("/?pin=123456", store({ "123456": "short" }).keyStore).taken.key).toBeNull();
    expect(open("/", store().keyStore).taken).toEqual({ pin: null, key: null, keyFrom: null });
  });
});
