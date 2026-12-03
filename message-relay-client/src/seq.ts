// Every state the host broadcasts carries a number, `seq`, that grows with
// each one -- across reloads of the host page too. The relay forwards states
// in the order they reach it, which after a stalled connection is not the
// order they were sent in: a backlog can arrive all at once, in any order.
// Participants apply only a state numbered above the last one they applied.

/** A state as it crosses the relay. `seq` is reserved for the numbering, so
 * an app's own state must not use that field. */
export type Numbered<S> = S & { seq?: number };

/** Whether `state` is newer than the last one applied, numbered `lastSeq`.
 * One without a number comes from a host page older than the numbering and
 * is always taken. */
export function isNewerState(state: { seq?: unknown }, lastSeq: number): boolean {
  return typeof state.seq !== "number" || state.seq > lastSeq;
}
