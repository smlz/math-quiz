"""Message relay backend: an ephemeral, stateless relay between a host and its
participants.

See SPEC.md (Appendix A). The host's browser owns the entire application
state; this service is a transport and nothing else. It never parses a
payload, never learns what a question or an answer is, and -- deliberately --
keeps no state at all:

  - identifiers are minted, not stored: every token is an HMAC of a server
    secret, so it can be verified after the process has forgotten everything,
  - the two per-session topics exist only as long as someone is subscribed.

The main exception is the map of pins currently in use to the session that
holds them. It keeps two concurrent hosts from being handed the same pin, and
it is what stops a host token from outliving its session: pins are only six
digits and get reused, so a token signed over the pin alone would also unlock
every later session that draws the same pin. A host releases its pin when the
quiz finishes, and a restart or scale-to-zero purges whatever was left
dangling -- the first valid host token seen for a pin afterward claims it
again (see `_require_host`).

Pins are a finite resource, so the other exception is a per-address rate
limit on creating sessions (see `_take_create_token`). It forgets an address
as soon as its allowance has refilled, and a restart that wipes it only hands
everyone a fresh allowance.

Because of all that, a restart or a scale-to-zero cold start needs no recovery
endpoint. Participants reconnect, the host's next state broadcast arrives,
and everyone is up to date again.

Reliability comes from idempotent state transfer rather than message
durability: the host re-broadcasts a full snapshot on every change and every
few seconds regardless, and players re-send a message until they observe its
effect in a snapshot. A dropped message therefore costs latency, never
correctness -- which is why there is no replay log and no `Last-Event-ID`
handling here.

Each session has two streams:

  - `state_stream`   host -> all players.  Public: knowing the pin is what
                     grants access, because the browser's native EventSource
                     cannot send an auth header and a token in the query
                     string would leak into access logs.
  - `message_stream` players -> host.      Host only, so one player can never
                     read another's messages. The host reads it with `fetch`
                     + ReadableStream, which *can* send a header.

Both streams end on their own after a few minutes, before the hosting
platform's ingress would cut them, and clients simply reconnect. While a
topic is quiet, each stream carries a `ping` event every few seconds, so a
client can tell a silent sender from a dead connection.

Everything is mounted under `/api/v1`, except the `/` health check.
"""

import asyncio
import base64
import collections
import contextlib
import hashlib
import hmac
import ipaddress
import json
import math
import os
import pathlib
import secrets
import time
import tomllib
from typing import Any, AsyncIterator

from fastapi import APIRouter, FastAPI, Header, HTTPException, Path, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel
from starlette.types import ASGIApp, Message, Receive, Scope, Send

API_PREFIX = "/api/v1"

PIN_ALPHABET = "0123456789"
PIN_LENGTH = 6
PIN_PATTERN = r"^\d{6}$"
# Far below the 10^6 pins there are, so a free pin is almost always found on
# the first draw and the live-session map stays small. Past the cap -- or if a
# free pin is not found within a bounded number of draws -- creating a session
# fails with 503 instead of spinning on the event loop, which would stall
# every running session along with it.
MAX_LIVE_SESSIONS = 100_000
MAX_PIN_DRAWS = 50

# Without a per-client limit, one script could fill MAX_LIVE_SESSIONS and
# lock every teacher out until the reservations expire a day later. Each
# client address gets a token bucket: a burst of CREATE_BURST sessions, then
# one more every CREATE_REFILL_SECONDS. A whole school shares one public
# address, so the burst is generous; at this rate it still takes some 65
# addresses a full day to reach the cap.
CREATE_BURST = 100
CREATE_REFILL_SECONDS = 60
# Bounds the bucket map when requests come from very many addresses. Evicting
# the stalest bucket only hands that address a fresh burst.
MAX_TRACKED_CLIENTS = 100_000
# Requests pass Cloudflare, then the platform's Istio gateway and a Knative
# proxy. Cloudflare sets this header to the address it accepted the
# connection from and refuses requests that bring their own, so it is the one
# address a client cannot choose. `request.client` is no use: the platform
# runs uvicorn with FORWARDED_ALLOW_IPS=*, which makes it the leftmost
# X-Forwarded-For entry -- whatever the client put there. A request without
# the header (local dev, tests) counts against a single shared bucket.
CLIENT_IP_HEADER = "CF-Connecting-IP"

# urlsafe-b64 of a SHA-256 digest, minus padding.
_SIGNATURE_LENGTH = 43
# `<session_id>.<expires>.<signature>` -- the random session id is what
# tells two sessions on the same pin apart; the expiry (unix seconds) bounds
# how long a token is any use at all, generously enough for a whole school day.
HOST_TOKEN_PATTERN = rf"^[A-Za-z0-9_-]{{12}}\.\d{{1,12}}\.[A-Za-z0-9_-]{{{_SIGNATURE_LENGTH}}}$"
SESSION_TTL_SECONDS = 24 * 60 * 60
# `<player_id>.<signature>` -- self-contained, so the server can recover the
# player's identity from the token alone without having stored anything.
PLAYER_TOKEN_PATTERN = rf"^[A-Za-z0-9_-]{{12}}\.[A-Za-z0-9_-]{{{_SIGNATURE_LENGTH}}}$"

HOST_TOKEN_HEADER = "X-Host-Token"
PLAYER_TOKEN_HEADER = "X-Player-Token"

# Snapshots and player messages are a few hundred bytes; this still fits a
# snapshot listing thousands of players. Anything bigger is abuse, and every
# frame is held in up to QUEUE_SIZE slots per topic.
MAX_BODY_BYTES = 64 * 1024

# A stream that has carried nothing for this long sends a `ping` event. It is
# an event rather than an SSE comment because EventSource hides comments from
# the page: a player that keeps receiving pings but no snapshots knows that
# the host has gone quiet, not its own connection (SPEC.md §4.3). Clients
# treat three missed pings as a dead connection and reconnect.
KEEP_ALIVE_SECONDS = 5
# FastAPI Cloud's ingress cuts every response after 300 s. Ending the stream
# ourselves a little earlier turns that into a clean close, which clients
# answer with a prompt reconnect instead of an error.
MAX_STREAM_SECONDS = 270
# Sent as the SSE `retry` field: how long EventSource waits before it
# reconnects, instead of the browser default of about 3 s.
RECONNECT_MS = 500
# One slot is enough for the state stream (only the newest snapshot matters)
# but the host inbox can legitimately burst when 25 players answer at once.
QUEUE_SIZE = 50

PinPath = Path(pattern=PIN_PATTERN)
HostTokenHeader = Header(
    default=None, alias=HOST_TOKEN_HEADER, pattern=HOST_TOKEN_PATTERN
)
PlayerTokenHeader = Header(
    default=None, alias=PLAYER_TOKEN_HEADER, pattern=PLAYER_TOKEN_PATTERN
)


# Tokens

# Without a fixed secret every token minted before a restart stops verifying.
# That is the right behavior for local dev and tests; production sets the
# env var so a cold-started replica still recognizes a running session.
_secret = os.environ.get("SERVER_SECRET")
SERVER_SECRET = _secret.encode() if _secret else secrets.token_bytes(32)


def _sign(message: str) -> str:
    digest = hmac.new(SERVER_SECRET, message.encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


def _host_token(pin: str, session_id: str, expires: int) -> str:
    return f"{session_id}.{expires}.{_sign(f'{pin}:host:{session_id}:{expires}')}"


def _player_token(pin: str, player_id: str) -> str:
    return f"{player_id}.{_sign(f'{pin}:player:{player_id}')}"


def _require_host(pin: str, token: str | None) -> None:
    """Accept only a validly signed, unexpired token of the session that
    currently holds `pin`.

    A pin with no live session (after a restart, or once released) is claimed
    by the first valid token that shows up: that is how a running quiz
    survives a cold start. The residual risk -- a still-unexpired token of an
    *earlier* session on the same pin racing the real host right after a
    restart -- is bounded by `SESSION_TTL_SECONDS`.
    """
    if token is None:
        raise HTTPException(status_code=403, detail="Invalid or missing host token")
    session_id, expires, _ = token.split(".")
    now = time.time()
    if (
        not hmac.compare_digest(token, _host_token(pin, session_id, int(expires)))
        or int(expires) <= now
    ):
        raise HTTPException(status_code=403, detail="Invalid or missing host token")
    current = live_sessions.get(pin)
    if current is None or current[1] <= now:
        live_sessions.pop(pin, None)
        live_sessions[pin] = (session_id, int(expires))
    elif current[0] != session_id:
        raise HTTPException(status_code=403, detail="Invalid or missing host token")


def _require_player(pin: str, token: str | None) -> str:
    """Return the authenticated player's id, taken from the token rather than
    the body so nobody can send a message as someone else."""
    if token is None:
        raise HTTPException(status_code=403, detail="Invalid or missing player token")
    player_id = token.partition(".")[0]
    if not hmac.compare_digest(token, _player_token(pin, player_id)):
        raise HTTPException(status_code=403, detail="Invalid or missing player token")
    return player_id


# Fan-out


def _format_sse(event: str, data: Any) -> bytes:
    payload = json.dumps(data, separators=(",", ":"))
    return f"event: {event}\ndata: {payload}\n\n".encode()


# EventSource drops an event without data, so the ping carries an empty object.
PING_FRAME = _format_sse("ping", {})


class Fanout:
    """Per-topic fan-out to currently connected subscribers.

    Holds no history: a subscriber that was not connected when something was
    published has simply missed it, and recovers through the next snapshot.
    """

    def __init__(self) -> None:
        self._queues: dict[str, set[asyncio.Queue[bytes]]] = collections.defaultdict(set)

    def publish(self, topic: str, event: str, data: Any) -> None:
        frame = _format_sse(event, data)
        for queue in self._queues.get(topic, ()):
            if queue.full():
                # Newest wins. Discarding the oldest frame is safe in both
                # directions: a stale snapshot is superseded by the next one,
                # and an unseen player message gets re-sent. Dropping the
                # *subscriber* instead would silently kill the stream.
                queue.get_nowait()
            queue.put_nowait(frame)

    def has_subscribers(self, topic: str) -> bool:
        return topic in self._queues

    async def subscribe(self, topic: str) -> AsyncIterator[bytes]:
        """Yield the topic's frames for MAX_STREAM_SECONDS, then end."""
        queue: asyncio.Queue[bytes] = asyncio.Queue(QUEUE_SIZE)
        self._queues[topic].add(queue)
        deadline = time.monotonic() + MAX_STREAM_SECONDS
        try:
            while (remaining := deadline - time.monotonic()) > 0:
                try:
                    yield await asyncio.wait_for(
                        queue.get(), min(KEEP_ALIVE_SECONDS, remaining)
                    )
                except asyncio.TimeoutError:
                    yield PING_FRAME
        finally:
            subscribers = self._queues[topic]
            subscribers.discard(queue)
            if not subscribers:
                del self._queues[topic]

    async def _frames(self, topic: str) -> AsyncIterator[bytes]:
        yield f"retry: {RECONNECT_MS}\n\n".encode()
        async with contextlib.aclosing(self.subscribe(topic)) as frames:
            async for frame in frames:
                yield frame

    def stream(self, topic: str) -> StreamingResponse:
        return StreamingResponse(
            self._frames(topic),
            media_type="text/event-stream",
            # Without these an intermediate proxy may buffer the stream and
            # deliver events in batches, or not at all.
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )


fanout = Fanout()

# Pin -> (session_id, expires) for every pin handed out and not yet released.
# A forgotten entry (host tab closed without finishing) costs nothing but one
# unusable pin until it expires or the process restarts.
live_sessions: dict[str, tuple[str, int]] = {}


# Client key -> (tokens left, monotonic time of the last update), oldest
# update first. A forgotten bucket is a full one, so dropping it is free.
create_buckets: dict[str, tuple[float, float]] = {}


def _client_key(request: Request) -> str:
    """The address a request counts against. An IPv6 client usually controls
    a whole /64, so that is what counts."""
    raw = request.headers.get(CLIENT_IP_HEADER, "")
    try:
        address = ipaddress.ip_address(raw)
    except ValueError:
        return ""
    if address.version == 6:
        return str(ipaddress.ip_network(f"{address}/64", strict=False))
    return str(address)


def _take_create_token(key: str, now: float) -> float:
    """Spend one of `key`'s session creations. Returns 0 if one was left,
    otherwise the seconds until the next one is."""
    # Untouched for this long, any bucket has refilled completely.
    full_after = CREATE_BURST * CREATE_REFILL_SECONDS
    while create_buckets:
        oldest, (_, updated) = next(iter(create_buckets.items()))
        if now - updated < full_after:
            break
        del create_buckets[oldest]

    tokens, updated = create_buckets.pop(key, (CREATE_BURST, now))
    tokens = min(CREATE_BURST, tokens + (now - updated) / CREATE_REFILL_SECONDS)
    wait = 0.0
    if tokens >= 1:
        tokens -= 1
    else:
        wait = (1 - tokens) * CREATE_REFILL_SECONDS
    # Re-inserted at the end, which keeps the map in update order.
    create_buckets[key] = (tokens, now)
    if len(create_buckets) > MAX_TRACKED_CLIENTS:
        del create_buckets[next(iter(create_buckets))]
    return wait


def _state_topic(pin: str) -> str:
    return f"{pin}:state"


def _message_topic(pin: str) -> str:
    return f"{pin}:message"


def _purge_expired(now: float) -> None:
    """Drop expired reservations from the front of the map. Entries are
    inserted in (nearly) expiry order, so this is amortized O(1); the rare
    straggler behind a younger entry is still treated as free by
    `_pin_in_use` and only lingers until the purge reaches it."""
    while live_sessions:
        pin, (_, expires) = next(iter(live_sessions.items()))
        if expires > now:
            return
        del live_sessions[pin]


def _pin_in_use(pin: str, now: float) -> bool:
    """A pin is taken while a session holds it -- or while anyone is still
    connected to it, which after a restart is the only trace left of a quiz
    whose host has not reconnected yet."""
    current = live_sessions.get(pin)
    return (
        (current is not None and current[1] > now)
        or fanout.has_subscribers(_state_topic(pin))
        or fanout.has_subscribers(_message_topic(pin))
    )


# Request/response models


class CreateSessionResponse(BaseModel):
    pin: str
    host_token: str


class JoinSessionResponse(BaseModel):
    player_id: str
    player_token: str


# App


class BodySizeLimitMiddleware:
    """Reject request bodies over `max_bytes` with 413 before they are
    buffered: up front from `Content-Length`, and while streaming for a
    chunked body that does not announce its size."""

    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        content_length = dict(scope["headers"]).get(b"content-length", b"")
        if content_length.isdigit() and int(content_length) > self.max_bytes:
            await JSONResponse(
                {"detail": "Request body too large"}, status_code=413
            )(scope, receive, send)
            return

        received = 0

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    # FastAPI re-raises an HTTPException from body parsing.
                    raise HTTPException(status_code=413, detail="Request body too large")
            return message

        await self.app(scope, limited_receive, send)

# Only the deployed frontend is allowed to call the relay from a browser,
# plus the local Vite dev/preview origins so a checkout can talk to a running
# relay. `ALLOWED_ORIGINS` (comma-separated) replaces the list entirely, e.g.
# for a staging deployment.
FRONTEND_ORIGIN = "https://quiz.smlz.ch"
DEV_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
]
_allowed_origins = os.environ.get("ALLOWED_ORIGINS")
ALLOWED_ORIGINS = (
    [origin.strip() for origin in _allowed_origins.split(",") if origin.strip()]
    if _allowed_origins
    else [FRONTEND_ORIGIN, *DEV_ORIGINS]
)

# The project is not installed as a package (`[tool.uv] package = false`), so
# importlib.metadata has nothing to report -- pyproject.toml is read directly.
with open(pathlib.Path(__file__).with_name("pyproject.toml"), "rb") as _pyproject:
    __version__ = tomllib.load(_pyproject)["project"]["version"]

# AGPL §13: users interacting with the relay over a network get a way to the
# source. A modified deployment must point this at its own source.
SOURCE_URL = "https://github.com/smlz/math-quiz"

app = FastAPI(
    title="Message Relay API",
    version=__version__,
    description=f"Source code: <{SOURCE_URL}>",
    license_info={"name": "AGPL-3.0-or-later", "identifier": "AGPL-3.0-or-later"},
)
# Added before CORS so CORS wraps it and a 413 still reaches the browser.
app.add_middleware(BodySizeLimitMiddleware, max_bytes=MAX_BODY_BYTES)
# No cookies or HTTP auth travel with a request -- identity is a token in a
# custom header -- so credentialed cross-origin requests stay disallowed.
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=[HOST_TOKEN_HEADER, PLAYER_TOKEN_HEADER, "Content-Type"],
)

router = APIRouter(prefix=API_PREFIX)


@app.get("/")
async def health():
    return {"ok": True, "source": SOURCE_URL}


@router.post("/session", response_model=CreateSessionResponse)
async def create_session(request: Request):
    wait = _take_create_token(_client_key(request), time.monotonic())
    if wait:
        raise HTTPException(
            status_code=429,
            detail="Too many sessions created",
            headers={"Retry-After": str(math.ceil(wait))},
        )
    now = time.time()
    _purge_expired(now)
    if len(live_sessions) >= MAX_LIVE_SESSIONS:
        raise HTTPException(status_code=503, detail="Too many live sessions")
    for _ in range(MAX_PIN_DRAWS):
        pin = "".join(secrets.choice(PIN_ALPHABET) for _ in range(PIN_LENGTH))
        if not _pin_in_use(pin, now):
            break
    else:
        raise HTTPException(status_code=503, detail="No free pin")
    session_id = secrets.token_urlsafe(9)
    expires = int(now) + SESSION_TTL_SECONDS
    live_sessions.pop(pin, None)
    live_sessions[pin] = (session_id, expires)
    return CreateSessionResponse(
        pin=pin, host_token=_host_token(pin, session_id, expires)
    )


@router.delete("/session/{pin}")
async def end_session(
    pin: str = PinPath,
    host_token: str | None = HostTokenHeader,
):
    _require_host(pin, host_token)
    live_sessions.pop(pin, None)
    return {"ok": True}


@router.post("/session/{pin}", response_model=JoinSessionResponse)
async def join_session(pin: str = PinPath):
    # No nickname: that is application data, so the player sends it to the
    # host as an ordinary message and learns it arrived by finding itself in
    # the next state snapshot -- the same loop every other message uses.
    player_id = secrets.token_urlsafe(9)
    return JoinSessionResponse(
        player_id=player_id, player_token=_player_token(pin, player_id)
    )


@router.get("/session/{pin}/state_stream")
async def state_stream(pin: str = PinPath):
    return fanout.stream(_state_topic(pin))


@router.get("/session/{pin}/message_stream")
async def message_stream(
    pin: str = PinPath,
    host_token: str | None = HostTokenHeader,
):
    _require_host(pin, host_token)
    return fanout.stream(_message_topic(pin))


@router.post("/session/{pin}/state")
async def publish_state(
    pin: str = PinPath,
    body: dict[str, Any] = ...,
    host_token: str | None = HostTokenHeader,
):
    _require_host(pin, host_token)
    fanout.publish(_state_topic(pin), "state", body)
    return {"ok": True}


@router.post("/session/{pin}/message")
async def publish_message(
    pin: str = PinPath,
    body: dict[str, Any] = ...,
    player_token: str | None = PlayerTokenHeader,
):
    player_id = _require_player(pin, player_token)
    fanout.publish(
        _message_topic(pin), "message", {"player_id": player_id, "payload": body}
    )
    return {"ok": True}


app.include_router(router)
