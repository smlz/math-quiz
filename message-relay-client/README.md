# message-relay-client

The browser side of the stateless message relay
([message_relay_api.py](../message_relay_api.py)). It knows nothing about quizzes:
one **host** broadcasts its state to every **participant** in a session, and
participants send messages back to the host alone. The relay only forwards
opaque JSON and stores nothing.

Reliability comes from idempotent state transfer, not from delivery
guarantees. The host re-broadcasts its complete state on every change and
every few seconds. A participant re-sends a message until a state shows that
it landed.

The package ships TypeScript source with no build step. The app that imports
it compiles it (Vite, Vitest and Playwright all do).

## Modules

| Module | What it does |
|--------|--------------|
| `client.ts` | `createRelayClient({ baseUrl, log })`: requests and both streams, bound to one relay and one log |
| `hostConnection.ts` | `openHostConnection`: heartbeat, throttled broadcasts, numbered states, the inbox, connection status |
| `participantConnection.ts` | `openParticipantConnection`: reads the state, drops out-of-date states, re-sends until confirmed, tells a quiet host from a dead connection |
| `codec.ts` | `plainCodec` or `encryptedCodec(key, pin)`: AES-GCM per channel, key in the join link's fragment |
| `joinLink.ts` | builds and reads the join link, and moves its key out of the address |
| `tabLock.ts` | `acquireTabLock`: only one tab hosts a session |

## Use

```ts
import { createRelayClient, encryptedCodec, generateSessionKey, openHostConnection } from "message-relay-client";

const relay = createRelayClient({ baseUrl: "https://relay.example/api/v1" });
const { pin, hostToken } = await relay.createSession();
const key = generateSessionKey();

const connection = openHostConnection<MyState, MyMessage>({
  client: relay,
  pin,
  hostToken,
  codec: encryptedCodec(key, pin),
  snapshot: () => currentState(),          // complete, every time
  onMessage: ({ player_id, payload }) => { apply(player_id, payload); connection.broadcastSoon(); },
  onStatus: (status) => showBanner(status.down),
});
```

A participant joins with `relay.joinSession(pin)` and then calls
`openParticipantConnection`. It passes `unconfirmed()`, which returns the
messages the latest state does not yet show, and the connection re-sends
those.

## Tests

```powershell
npm install
npm test
npm run typecheck
```
