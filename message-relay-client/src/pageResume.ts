// A page is away when its phone is locked, its tab is in the background or
// its laptop's lid is closed. It is then hidden, frozen, or both: a hidden
// page may still run, though rarely, and a frozen one runs nothing at all,
// hidden or not. The phone may cut its connections meanwhile, so nothing
// arriving while the page was away says nothing about whether the
// connection works, and on its return the streams need a moment to come
// back. Reporting an outage before then would show a banner on nearly every
// return to the page.
//
// Hidden shows in document.visibilityState. Frozen shows only afterwards, as
// a gap between two runs of a timer that should have run in between.

/** A gap this long between two runs of a timer means the page was frozen,
 * not that a timer merely ran late. */
export const AWAY_AFTER_MS = 2000;

export type AwayHow = "hidden" | "frozen";

export interface PageResumeWatch {
  /** True while the page is hidden: what arrives, or fails to, is nobody's
   * concern until it is back. */
  readonly away: boolean;
  /** Call from a timer that runs anyway: a gap since the previous call means
   * the page was frozen. */
  check(): void;
  stop(): void;
}

/** Calls `onResume` when the page is back after being away for longer than
 * AWAY_AFTER_MS, with how long and how. A page that unfreezes while still
 * hidden runs its timers before it hears that it is visible again; that is
 * one return, reported once, when it is visible. */
export function watchPageResume(onResume: (awayMs: number, how: AwayHow) => void): PageResumeWatch {
  // Node, in tests, has no document: such a page is never hidden.
  const doc = typeof document === "undefined" ? null : document;
  const isHidden = () => doc?.visibilityState === "hidden";
  let hiddenAt: number | null = isHidden() ? Date.now() : null;
  let lastCheckAt = Date.now();

  const onVisibility = () => {
    const now = Date.now();
    if (isHidden()) {
      hiddenAt ??= now;
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    // The gap the next check would see belongs to this return.
    lastCheckAt = now;
    if (since !== null && now - since > AWAY_AFTER_MS) onResume(now - since, "hidden");
  };
  doc?.addEventListener("visibilitychange", onVisibility);

  return {
    get away() {
      return hiddenAt !== null;
    },
    check() {
      const now = Date.now();
      const gap = now - lastCheckAt;
      lastCheckAt = now;
      if (hiddenAt === null && gap > AWAY_AFTER_MS) onResume(gap, "frozen");
    },
    stop() {
      doc?.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
