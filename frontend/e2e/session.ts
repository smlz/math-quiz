import { expect, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { encryptedCodec, MESSAGE_CHANNEL, STATE_CHANNEL, type PayloadCodec } from "message-relay-client";

// The lobby's join link is the only way into a quiz, and everything that
// crosses the relay is encrypted with the key it carries. Tests that play a
// player or the host directly against the relay encrypt with the app's own
// code, like a page would.

export interface Lobby {
  /** The join link, as the QR code carries it. */
  link: string;
  /** The player page's address once it has taken the key out of it. */
  address: string;
  pin: string;
  key: string;
  codec: PayloadCodec;
}

/** Reads the join link off the host's lobby. */
export async function readLobby(host: Page): Promise<Lobby> {
  const link = (await host.locator(".host-lobby__link").getAttribute("href"))!;
  const url = new URL(link);
  const pin = url.searchParams.get("pin")!;
  const key = new URLSearchParams(url.hash.slice(1)).get("key")!;
  expect(pin).toMatch(/^\d{6}$/);
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return { link, address: link.split("#")[0], pin, key, codec: encryptedCodec(key, pin) };
}

export interface TestPlayer {
  id: string;
  token: string;
}

/** Mints a player at the relay, as the join form does. */
export async function mintPlayer(request: APIRequestContext, lobby: Lobby): Promise<TestPlayer> {
  const response = await request.post(`/api/v1/session/${lobby.pin}`);
  expect(response.ok()).toBe(true);
  const { player_id, player_token } = await response.json();
  return { id: player_id, token: player_token };
}

/** Sends the host `payload` as `player`, encrypted as a player page would. */
export async function sendAsPlayer(request: APIRequestContext, lobby: Lobby, player: TestPlayer, payload: object) {
  const response = await request.post(`/api/v1/session/${lobby.pin}/message`, {
    headers: { "X-Player-Token": player.token },
    data: await lobby.codec.encode(MESSAGE_CHANNEL, payload, player.id),
  });
  expect(response.ok()).toBe(true);
}

/** What a player page sent in `request`, opened as the host would: on the
 * wire it is sealed. */
export async function openMessage(lobby: Lobby, request: Request): Promise<{ type?: string; visit?: number }> {
  const sender = request.headers()["x-player-token"].split(".")[0];
  return (await lobby.codec.decode(MESSAGE_CHANNEL, request.postDataJSON(), sender)) as { type?: string; visit?: number };
}

/** Publishes `snapshot` with the host's own token, encrypted as the host page
 * would. */
export async function publishAsHost(request: APIRequestContext, host: Page, lobby: Lobby, snapshot: object) {
  const { hostToken } = await host.evaluate(() => JSON.parse(localStorage.getItem("math-quiz-host")!));
  const response = await request.post(`/api/v1/session/${lobby.pin}/state`, {
    headers: { "X-Host-Token": hostToken },
    data: await lobby.codec.encode(STATE_CHANNEL, snapshot),
  });
  expect(response.ok()).toBe(true);
}
