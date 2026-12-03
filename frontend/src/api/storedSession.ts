// Per-quiz session persistence in localStorage, so losing the connection (or
// simply reloading the page) resumes the same identity instead of creating a
// second player / abandoning a running quiz.
//
// Entries live for exactly as long as the quiz does: they are written on join
// (the session key: on opening the join link) and removed on
// `session_finished`. There is deliberately no TTL -- a quiz that is never
// finished keeps its entry so a player can come back to it hours later.

import { debugLog, describeError } from "../debug/debugLog";

const PLAYER_KEY_PREFIX = "math-quiz-player:";
const SESSION_KEY_PREFIX = "math-quiz-key:";
const RESULT_KEY_PREFIX = "math-quiz-result:";
const HOST_KEY = "math-quiz-host";
// The nickname last joined with, prefilled into the next join form.
const NICKNAME_KEY = "math-quiz-nickname";

/** The key to it is stored on its own (loadSessionKey): it is needed before
 * joining, and again after the host removed the player. */
export interface StoredPlayerSession {
  pin: string;
  playerId: string;
  playerToken: string;
  nickname: string;
  /** The player's own choice. Snapshots only say *that* someone answered,
   * never what, so a reload could not otherwise restore the locked-in pick. */
  selectedIndex: number | null;
  answeredQuestionIndex: number | null;
}

export interface StoredHostSession {
  pin: string;
  hostToken: string;
  /** The session key (encryptedCodec, message-relay-client). Absent in entries written before
   * the payloads were encrypted, which cannot be carried on. */
  key: string;
  quizSource: string;
  /** The `?src=` link the quiz was loaded from, so its images can be
   * fetched again after a reload. Absent for a pasted quiz. */
  quizSrc?: string;
  status: string;
  currentQuestionIndex: number;
  roster: [string, string][];
  scores: [string, number][];
  /** player_id -> option_index for the current question, in arrival order. */
  answers: [string, number][];
  /** Frozen at reveal, so a reload cannot re-score the same question. */
  correctOrder: string[];
  /** Removed player ids, still ignored after a reload. Absent in entries
   * written before players could be removed. */
  removed?: string[];
  /** player_id -> question index the player was last heard from at. Absent
   * in entries written before it was tracked. */
  lastSeen?: [string, number][];
  /** The number of the latest snapshot sent, which the next one must exceed.
   * Absent in entries written before snapshots were numbered. */
  seq?: number;
}

/** What the final screen shows, for a reload of it. The player's entry is gone
 * by then, and nobody could say any more once the teacher closes the quiz. */
export interface StoredResult {
  nickname: string;
  score: number;
  rank: number | null;
}

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch (e) {
    // Corrupt/unparsable entry is indistinguishable from no entry here.
    debugLog("stored entry unreadable", { key, error: describeError(e) });
    localStorage.removeItem(key);
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    // Private-mode/quota failures must never break the running quiz.
    console.warn("Could not persist session", e);
  }
}

export function loadPlayerSession(pin: string): StoredPlayerSession | null {
  return read<StoredPlayerSession>(PLAYER_KEY_PREFIX + pin);
}

export function savePlayerSession(session: StoredPlayerSession): void {
  write(PLAYER_KEY_PREFIX + session.pin, session);
}

export function clearPlayerSession(pin: string): void {
  localStorage.removeItem(PLAYER_KEY_PREFIX + pin);
}

/** The session key (encryptedCodec, message-relay-client) of the quiz on
 * `pin`, as the join link brought it (takeJoinLink). */
export function loadSessionKey(pin: string): string | null {
  const key = read<unknown>(SESSION_KEY_PREFIX + pin);
  return typeof key === "string" ? key : null;
}

export function saveSessionKey(pin: string, key: string): void {
  write(SESSION_KEY_PREFIX + pin, key);
}

export function clearSessionKey(pin: string): void {
  localStorage.removeItem(SESSION_KEY_PREFIX + pin);
}

// In sessionStorage, as it only serves a reload of this very tab: it goes away
// with the tab, so it needs no expiry and cannot meet a later quiz on this pin.
export function loadResult(pin: string): StoredResult | null {
  try {
    const raw = sessionStorage.getItem(RESULT_KEY_PREFIX + pin);
    return raw === null ? null : (JSON.parse(raw) as StoredResult);
  } catch {
    return null;
  }
}

export function saveResult(pin: string, result: StoredResult): void {
  try {
    sessionStorage.setItem(RESULT_KEY_PREFIX + pin, JSON.stringify(result));
  } catch (e) {
    console.warn("Could not keep the final result", e);
  }
}

export function loadHostSession(): StoredHostSession | null {
  return read<StoredHostSession>(HOST_KEY);
}

export function saveHostSession(session: StoredHostSession): void {
  write(HOST_KEY, session);
}

export function clearHostSession(): void {
  localStorage.removeItem(HOST_KEY);
}

export function loadNickname(): string {
  try {
    return localStorage.getItem(NICKNAME_KEY) ?? "";
  } catch {
    return "";
  }
}

// Stored as the bare string, not JSON, as it always has been.
export function saveNickname(nickname: string): void {
  try {
    localStorage.setItem(NICKNAME_KEY, nickname);
  } catch (e) {
    console.warn("Could not remember nickname", e);
  }
}

export function forgetNickname(): void {
  localStorage.removeItem(NICKNAME_KEY);
}
