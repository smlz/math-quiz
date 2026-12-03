// What the quiz's host and players tell each other through the relay
// (message-relay-client), which knows nothing about quizzes: the shape of what
// the host broadcasts (`SessionSnapshot`) and what players send back
// (`PlayerMessage`), and the rules both sides derive from them.

import type { IncomingMessage as RelayMessage } from "message-relay-client";

export type Phase = "lobby" | "question" | "reveal" | "leaderboard" | "finished";

/**
 * Everything a player needs to render, in full, every time.
 *
 * `players` carries a different meaning per phase, which is what keeps the
 * snapshot this small -- nicknames never travel at all:
 *
 *   lobby        everyone who has joined      -- "my join landed"
 *   question     everyone who has answered    -- "my answer landed"
 *   reveal       who answered correctly, in submission order
 *   leaderboard  everyone, in rank order
 *   finished     everyone, in rank order
 *
 * A player derives the points it just won from its position in the `reveal`
 * list. Its total and rank come from `scores`, the host's own totals, rather
 * than from a tally of its own: a phone that slept through a reveal, or
 * reloaded during one, would otherwise count it zero times or twice.
 */
export interface SessionSnapshot {
  phase: Phase;
  question_index: number | null;
  players: string[];
  /** Reveal only, so nobody learns the answer early. */
  correct_index?: number;
  /** Reveal, leaderboard and finished: every player's cumulative score,
   * including the question just revealed. Keyed by the random id, so it says
   * nothing about who is who. */
  scores?: Record<string, number>;
  /** Players the host removed from this session (e.g. for a rude nickname).
   * A removed player's device drops its identity and offers to join again
   * under a new name; the host ignores the old id from then on. */
  removed?: string[];
  /** Reveal only: everyone whose answer reached the host, right or wrong, so
   * a player can tell "wrong" from "never arrived". */
  answered?: string[];
  /** Set by the host link: grows with every snapshot the host publishes
   * (see Numbered in message-relay-client). */
  seq?: number;
}

export type PlayerMessage =
  /** `visit`: a random number drawn once per page load. A join that repeats
   * it is a re-send; a known player's join with a new one is the device
   * coming back (a reload, a restored tab, a second tab), which the host
   * logs. Absent from player pages that predate it. */
  | { type: "join"; nickname: string; visit?: number }
  | { type: "answer"; question_index: number; option_index: number };

/** A player message as the relay delivers it, decoded: the sender is
 * attributed by the server from the token, never taken from the body. */
export type IncomingMessage = RelayMessage<PlayerMessage>;

// First correct answer scores 13, second 12, third 11, every further one 10.
const POINTS_BY_CORRECT_RANK = [13, 12, 11];
const POINTS_PER_CORRECT_ANSWER = 10;

/** Points a player earned for the question in a `reveal` snapshot, derived
 * purely from their position in the chronological list of correct answers.
 * Host and player run the identical function, so their totals cannot drift. */
export function pointsForReveal(correctPlayerIds: string[], playerId: string): number {
  const rank = correctPlayerIds.indexOf(playerId);
  if (rank === -1) return 0;
  return POINTS_BY_CORRECT_RANK[rank] ?? POINTS_PER_CORRECT_ANSWER;
}

/** Standard competition ranking, as on the host's leaderboard: tied players
 * share a rank and the next score skips ahead (1, 2, 2, 4). */
export function rankForScore(scores: number[], score: number): number {
  return 1 + scores.filter((other) => other > score).length;
}

/** What a player is told when the answer is revealed. */
export type RevealOutcome = "correct" | "wrong" | "lost" | "none";

/** `lost`: the player picked an option, but the host never got it -- which
 * must not be passed off as a wrong answer. `none`: no pick at all. */
export function revealOutcome(
  snapshot: SessionSnapshot,
  playerId: string,
  selectedIndex: number | null,
): RevealOutcome {
  if (snapshot.players.includes(playerId)) return "correct";
  // From a host that does not send `answered`, only a right pick that is
  // missing from the correct ones is known for certain to have been lost.
  const arrived = snapshot.answered
    ? snapshot.answered.includes(playerId)
    : selectedIndex !== null && selectedIndex !== snapshot.correct_index;
  if (arrived) return "wrong";
  return selectedIndex === null ? "none" : "lost";
}

/** What the log says about a snapshot: never a nickname. */
export function describeSnapshot(snapshot: SessionSnapshot): Record<string, unknown> {
  return { phase: snapshot.phase, q: snapshot.question_index, players: snapshot.players.length };
}
