// Only one tab may host a session. A second tab on the host page typically
// restores the same session from storage, and its heartbeats would then tell
// participants a state that has long moved on, with numbers just as new as
// the real ones.
//
// A Web Lock is what says which tab it is: the browser releases it when a tab
// closes or crashes, so nothing has to be cleaned up or timed out by hand.

import { describeError, noLog, type RelayLog } from "./log";

/** How long a tab waits for the lock. A page being reloaded may hold it for a
 * moment after its replacement has started. */
const WAIT_MS = 2000;

export interface TabLock {
  release(): void;
}

export interface TabLockOptions {
  /** Hears that another tab has stolen the lock from this one. */
  onLost: () => void;
  /** Takes the lock from whichever tab has it, without waiting. */
  steal?: boolean;
  log?: RelayLog;
}

/** Resolves to the lock `name` once this tab holds it, or to null if another
 * tab has kept it. Name it after the app and the session, e.g.
 * `my-app-host:<pin>`: the lock is shared by every page of the origin.
 *
 * Without Web Locks (an old browser, a page not on https) every tab counts as
 * holding it. */
export function acquireTabLock(name: string, options: TabLockOptions): Promise<TabLock | null> {
  const { onLost, steal = false, log = noLog } = options;
  const noLock: TabLock = { release() {} };
  if (!navigator.locks) return Promise.resolve(noLock);
  return new Promise((resolve) => {
    const waiting = new AbortController();
    const timer = steal ? undefined : setTimeout(() => waiting.abort(), WAIT_MS);
    let held = false;
    let release = () => {};
    const released = new Promise<void>((done) => (release = done));
    navigator.locks
      .request(name, steal ? { steal: true } : { signal: waiting.signal }, () => {
        held = true;
        clearTimeout(timer);
        resolve({ release });
        return released;
      })
      .catch((e) => {
        clearTimeout(timer);
        if (held) onLost();
        else if (waiting.signal.aborted) resolve(null);
        else {
          log("host lock failed", { error: describeError(e) });
          resolve(noLock);
        }
      });
  });
}
