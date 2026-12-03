// The client logs what happens to the connection -- requests that failed or
// were slow, streams that opened, ended or fell silent -- to whatever log the
// app hands it. The lines are meant for a diagnostic log a user can export,
// so they never carry a payload, only what happened to it.

/** Records one event, e.g. `log("request failed", { path, error })`. */
export type RelayLog = (event: string, details?: Record<string, unknown>) => void;

/** Logs nothing: the default for an app that keeps no log. */
export const noLog: RelayLog = () => {};

/** One line for anything thrown: an Error's name and message, or the value. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
