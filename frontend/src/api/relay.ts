// The quiz's connection to the relay (message-relay-client), logging to the
// quiz's diagnostic log.

import { acquireTabLock, createRelayClient, type TabLock } from "message-relay-client";
import { debugLog } from "../debug/debugLog";

// In dev and in the build for the Playwright e2e run (`--mode e2e`) go through
// Vite's proxy to the local backend; the production build is served from
// quiz.smlz.ch, which has no backend of its own, so it targets the relay
// directly (that origin is on the relay's CORS allowlist, see
// message_relay_api.py).
const API_BASE = import.meta.env.DEV || import.meta.env.MODE === "e2e"
  ? "/api/v1"
  : "https://quiz-api.fastapicloud.dev/api/v1";

export const relay = createRelayClient({ baseUrl: API_BASE, log: debugLog });

/** Only one tab may host a quiz (see acquireTabLock): resolves to the lock
 * once this tab holds it, or to null if another tab has kept it. */
export function acquireHostLock(pin: string, onLost: () => void, steal = false): Promise<TabLock | null> {
  return acquireTabLock(`math-quiz-host:${pin}`, { onLost, steal, log: debugLog });
}
