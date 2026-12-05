import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AWAY_AFTER_MS, watchPageResume, type AwayHow, type PageResumeWatch } from "./pageResume";

/** Stands in for the browser's document, which Node does not have. */
class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  show(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

describe("watchPageResume", () => {
  let doc: FakeDocument;
  let returns: [number, AwayHow][];
  let watch: PageResumeWatch;

  beforeEach(() => {
    vi.useFakeTimers();
    doc = new FakeDocument();
    vi.stubGlobal("document", doc);
    returns = [];
    watch = watchPageResume((awayMs, how) => returns.push([awayMs, how]));
  });

  afterEach(() => {
    watch.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Timers do not run while the page is frozen; the clock does. */
  const freeze = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("reports a page that was hidden, once it is visible again", () => {
    doc.show("hidden");
    expect(watch.away).toBe(true);
    vi.advanceTimersByTime(60_000);
    doc.show("visible");
    expect(watch.away).toBe(false);
    expect(returns).toEqual([[60_000, "hidden"]]);
  });

  it("reports a page that was frozen while visible, as a gap between checks", () => {
    watch.check();
    freeze(30_000);
    watch.check();
    expect(returns).toEqual([[30_000, "frozen"]]);
  });

  it("reports a hidden page that ran its timers before it heard it is visible once", () => {
    doc.show("hidden");
    watch.check();
    freeze(60_000);
    // A page that unfreezes runs its timers first.
    watch.check();
    expect(returns).toEqual([]);
    doc.show("visible");
    watch.check();
    expect(returns).toEqual([[60_000, "hidden"]]);
  });

  it("says nothing about a short absence", () => {
    doc.show("hidden");
    vi.advanceTimersByTime(AWAY_AFTER_MS);
    doc.show("visible");
    watch.check();
    freeze(AWAY_AFTER_MS);
    watch.check();
    expect(returns).toEqual([]);
  });

  it("hears nothing once stopped", () => {
    watch.stop();
    doc.show("hidden");
    vi.advanceTimersByTime(60_000);
    doc.show("visible");
    expect(returns).toEqual([]);
  });
});
