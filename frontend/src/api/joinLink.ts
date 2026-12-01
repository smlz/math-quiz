// The link a player joins with: the player page's address with the session's
// pin in the query and, for an encrypted session, its key in the fragment.
// Browsers never send the fragment to a server, so the key reaches the
// players without passing the relay (sessionCrypto.ts). Once opened, the page
// moves the key out of its address into storage (takeJoinLink).

import { isSessionKey } from "./sessionCrypto";

// The relay's pin format (PIN_PATTERN in quiz_relay_api.py).
const PIN_PATTERN = /^\d{6}$/;

/** `base`: the player page's address, e.g. "https://quiz.smlz.ch/". */
export function joinLink(base: string, pin: string, key?: string): string {
  return `${base}?pin=${pin}` + (key ? `#key=${key}` : "");
}

/** What a join link carries. Each part is null when it is missing or has
 * lost some of its characters on the way. */
export interface JoinLinkParts {
  pin: string | null;
  key: string | null;
}

export function readJoinLink(address: { search: string; hash: string }): JoinLinkParts {
  const pin = new URLSearchParams(address.search).get("pin");
  const key = new URLSearchParams(address.hash.slice(1)).get("key");
  return {
    pin: pin !== null && PIN_PATTERN.test(pin) ? pin : null,
    key: key !== null && isSessionKey(key) ? key : null,
  };
}

/** Where a page keeps the key it took out of its address, by pin, for as
 * long as the quiz runs. */
export interface KeyStore {
  load(pin: string): string | null;
  save(pin: string, key: string): void;
}

export interface TakenJoinLink extends JoinLinkParts {
  /** Where the key came from, for the debug log. */
  keyFrom: "address" | "store" | null;
}

/**
 * The join link this page was opened with, its key moved out of the address
 * into `store`. Left in the address bar, the key would be in plain sight: on
 * the projector when a pupil's screen is shown, in a screenshot, in a link
 * copied from there. The pin stays, so a reload, a restored tab or a copy of
 * the address finds the key again in `store`.
 *
 * `store.save` is only called with a key other than the stored one, which
 * means another session on the same pin. The key stays in the address when
 * it could not be stored, so that a reload still works, and when there is no
 * pin to store it under.
 */
export function takeJoinLink(
  store: KeyStore,
  address: { pathname: string; search: string; hash: string } = location,
  replaceAddress: (url: string) => void = (url) => history.replaceState(history.state, "", url),
): TakenJoinLink {
  const { pin, key } = readJoinLink(address);
  if (pin === null) return { pin, key, keyFrom: key === null ? null : "address" };
  if (key === null) {
    const stored = store.load(pin);
    return stored !== null && isSessionKey(stored)
      ? { pin, key: stored, keyFrom: "store" }
      : { pin, key: null, keyFrom: null };
  }
  if (store.load(pin) !== key) store.save(pin, key);
  if (store.load(pin) === key) replaceAddress(address.pathname + address.search);
  return { pin, key, keyFrom: "address" };
}
