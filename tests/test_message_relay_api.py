"""Tests for the stateless relay backend (message_relay_api.py)."""

import asyncio
import contextlib
import re
import time
import tomllib
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

import message_relay_api as relay


@pytest.fixture(autouse=True)
def _forget_live_sessions():
    # The live-session map and the rate-limit buckets are the relay's only
    # module-level state; without this, pins handed out and sessions counted
    # by one test would leak into the next.
    relay.live_sessions.clear()
    relay.create_buckets.clear()
    yield
    relay.live_sessions.clear()
    relay.create_buckets.clear()


@pytest.fixture
async def client():
    # Base URL carries the API prefix so the paths below stay readable.
    transport = ASGITransport(app=relay.app)
    async with AsyncClient(transport=transport, base_url=f"http://test{relay.API_PREFIX}") as ac:
        yield ac


async def _create_session(client):
    response = await client.post("/session")
    assert response.status_code == 200
    return response.json()


async def _join(client, pin):
    response = await client.post(f"/session/{pin}")
    assert response.status_code == 200
    return response.json()


async def _start_subscriber(topic):
    """Subscribe and wait until the queue is actually registered.

    `subscribe` only registers on first iteration, so publishing before that
    would be a genuine (but here unintended) miss.
    """
    stream = relay.fanout.subscribe(topic)
    task = asyncio.create_task(stream.__anext__())
    for _ in range(100):
        await asyncio.sleep(0)
        if relay.fanout._queues.get(topic):
            return stream, task
    raise AssertionError(f"subscriber for {topic!r} never registered")


async def _stop_subscriber(stream, task):
    # The generator cannot be closed while a pending `__anext__` is still
    # running, so the cancellation has to be awaited first.
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task
    await stream.aclose()


def _mint_host_token(pin, session_id="aaaaaaaaaaaa", ttl=relay.SESSION_TTL_SECONDS):
    """A host token the relay never handed out, as after a restart."""
    return relay._host_token(pin, session_id, int(time.time()) + ttl)


def _parse_sse(frame: bytes) -> tuple[str, str]:
    match = re.fullmatch(r"event: (.+)\ndata: (.+)\n\n", frame.decode())
    assert match, f"not an SSE data frame: {frame!r}"
    return match.group(1), match.group(2)


# Metadata


def test_openapi_reports_the_pyproject_version():
    with open(Path(relay.__file__).with_name("pyproject.toml"), "rb") as f:
        expected = tomllib.load(f)["project"]["version"]
    assert relay.app.openapi()["info"]["version"] == expected


# Minting


async def test_create_session_returns_pin_and_host_token(client):
    session = await _create_session(client)
    assert re.fullmatch(r"\d{6}", session["pin"])
    assert re.fullmatch(relay.HOST_TOKEN_PATTERN, session["host_token"])


async def test_create_session_returns_a_different_pin_each_time(client):
    pins = {(await _create_session(client))["pin"] for _ in range(20)}
    assert len(pins) > 1


async def test_join_returns_player_id_and_matching_token(client):
    session = await _create_session(client)
    player = await _join(client, session["pin"])
    assert re.fullmatch(relay.PLAYER_TOKEN_PATTERN, player["player_token"])
    assert player["player_token"].startswith(f"{player['player_id']}.")


async def test_join_rejects_malformed_pin(client):
    assert (await client.post("/session/12345")).status_code == 422
    assert (await client.post("/session/abcdef")).status_code == 422


async def test_create_session_redraws_a_pin_that_is_already_live(client, monkeypatch):
    digits = iter("111111" + "222222")
    monkeypatch.setattr(relay.secrets, "choice", lambda _alphabet: next(digits))
    relay.live_sessions["111111"] = ("aaaaaaaaaaaa", int(time.time()) + 60)

    assert (await _create_session(client))["pin"] == "222222"


async def test_create_session_fails_instead_of_hanging_when_no_pin_is_free(
    client, monkeypatch
):
    # An endless redraw loop would block the event loop and with it every
    # running session.
    monkeypatch.setattr(relay.secrets, "choice", lambda _alphabet: "1")
    relay.live_sessions["111111"] = ("aaaaaaaaaaaa", int(time.time()) + 60)

    response = await asyncio.wait_for(client.post("/session"), timeout=5)
    assert response.status_code == 503


async def test_create_session_fails_once_the_live_session_cap_is_reached(
    client, monkeypatch
):
    monkeypatch.setattr(relay, "MAX_LIVE_SESSIONS", 2)
    await _create_session(client)
    await _create_session(client)

    assert (await client.post("/session")).status_code == 503


def _from(address):
    return {relay.CLIENT_IP_HEADER: address}


async def test_create_session_is_rate_limited_per_address(client, monkeypatch):
    monkeypatch.setattr(relay, "CREATE_BURST", 3)
    for _ in range(3):
        assert (await client.post("/session", headers=_from("192.0.2.1"))).status_code == 200

    response = await client.post("/session", headers=_from("192.0.2.1"))
    assert response.status_code == 429
    assert 0 < int(response.headers["Retry-After"]) <= relay.CREATE_REFILL_SECONDS
    # A different address still has its whole allowance.
    assert (await client.post("/session", headers=_from("192.0.2.2"))).status_code == 200


async def test_forwarded_for_does_not_escape_the_rate_limit(client, monkeypatch):
    # uvicorn on the platform trusts X-Forwarded-For from anyone, so a client
    # can make `request.client` say whatever it likes.
    monkeypatch.setattr(relay, "CREATE_BURST", 1)
    await client.post("/session", headers=_from("192.0.2.1"))

    response = await client.post(
        "/session", headers={**_from("192.0.2.1"), "X-Forwarded-For": "198.51.100.7"}
    )
    assert response.status_code == 429


async def test_an_ipv6_slash_64_counts_as_one_address(client, monkeypatch):
    monkeypatch.setattr(relay, "CREATE_BURST", 1)
    await client.post("/session", headers=_from("2001:db8:1:2::1"))

    assert (await client.post("/session", headers=_from("2001:db8:1:2::ffff"))).status_code == 429
    assert (await client.post("/session", headers=_from("2001:db8:1:3::1"))).status_code == 200


def test_the_create_allowance_refills_over_time(monkeypatch):
    monkeypatch.setattr(relay, "CREATE_BURST", 2)
    monkeypatch.setattr(relay, "CREATE_REFILL_SECONDS", 10)
    assert relay._take_create_token("a", 0) == 0
    assert relay._take_create_token("a", 0) == 0
    assert relay._take_create_token("a", 4) == pytest.approx(6)
    assert relay._take_create_token("a", 10) == 0
    assert relay._take_create_token("a", 10) > 0


def test_a_refilled_bucket_is_forgotten(monkeypatch):
    monkeypatch.setattr(relay, "CREATE_BURST", 2)
    monkeypatch.setattr(relay, "CREATE_REFILL_SECONDS", 10)
    relay._take_create_token("a", 0)
    relay._take_create_token("b", 15)

    relay._take_create_token("c", 20)
    assert list(relay.create_buckets) == ["b", "c"]


def test_the_bucket_map_is_bounded(monkeypatch):
    monkeypatch.setattr(relay, "MAX_TRACKED_CLIENTS", 2)
    for key in "abc":
        relay._take_create_token(key, 0)

    assert list(relay.create_buckets) == ["b", "c"]


async def test_expired_reservations_free_their_pin(client, monkeypatch):
    relay.live_sessions["111111"] = ("aaaaaaaaaaaa", int(time.time()) - 1)
    monkeypatch.setattr(relay.secrets, "choice", lambda _alphabet: "1")

    assert (await _create_session(client))["pin"] == "111111"


async def test_end_session_releases_the_pin(client):
    session = await _create_session(client)
    assert session["pin"] in relay.live_sessions

    response = await client.delete(
        f"/session/{session['pin']}",
        headers={relay.HOST_TOKEN_HEADER: session["host_token"]},
    )
    assert response.status_code == 200
    assert session["pin"] not in relay.live_sessions


async def test_end_session_requires_the_host_token(client):
    session = await _create_session(client)

    assert (await client.delete(f"/session/{session['pin']}")).status_code == 403
    assert session["pin"] in relay.live_sessions


# Statelessness


async def test_relay_accepts_a_session_it_never_minted(client):
    # Proves the cold-start story: a valid token is the only thing needed,
    # so a restarted replica keeps serving a session it has no record of.
    pin = "424242"
    response = await client.post(
        f"/session/{pin}/state",
        json={"phase": "lobby"},
        headers={relay.HOST_TOKEN_HEADER: _mint_host_token(pin)},
    )
    assert response.status_code == 200


async def test_no_subscribers_leaves_no_topics_behind(client):
    session = await _create_session(client)
    await client.post(
        f"/session/{session['pin']}/state",
        json={"phase": "lobby"},
        headers={relay.HOST_TOKEN_HEADER: session["host_token"]},
    )
    assert relay.fanout._queues == {}


# Authorization


async def test_publish_state_requires_the_host_token(client):
    session = await _create_session(client)
    path = f"/session/{session['pin']}/state"

    assert (await client.post(path, json={})).status_code == 403
    assert (
        await client.post(
            path, json={}, headers={relay.HOST_TOKEN_HEADER: _mint_host_token("000000")}
        )
    ).status_code == 403
    assert (
        await client.post(path, json={}, headers={relay.HOST_TOKEN_HEADER: "nope"})
    ).status_code == 422


async def test_message_stream_requires_the_host_token(client):
    session = await _create_session(client)
    player = await _join(client, session["pin"])
    path = f"/session/{session['pin']}/message_stream"

    assert (await client.get(path)).status_code == 403
    # A player must not be able to read what other players send.
    assert (
        await client.get(path, headers={relay.HOST_TOKEN_HEADER: _mint_host_token("000000")})
    ).status_code == 403
    assert player["player_token"] not in session["host_token"]


async def test_host_token_of_an_earlier_session_on_the_same_pin_is_rejected(
    client, monkeypatch
):
    # Pins are reused, so a token must not unlock a later session that
    # happens to draw the same pin -- otherwise anyone could harvest host
    # tokens for every pin just by creating and releasing sessions.
    monkeypatch.setattr(relay.secrets, "choice", lambda _alphabet: "7")
    earlier = await _create_session(client)
    await client.delete(
        f"/session/{earlier['pin']}",
        headers={relay.HOST_TOKEN_HEADER: earlier["host_token"]},
    )
    later = await _create_session(client)
    assert later["pin"] == earlier["pin"]
    assert later["host_token"] != earlier["host_token"]

    path = f"/session/{later['pin']}/state"
    stale = {relay.HOST_TOKEN_HEADER: earlier["host_token"]}
    assert (await client.post(path, json={}, headers=stale)).status_code == 403
    assert (
        await client.get(f"/session/{later['pin']}/message_stream", headers=stale)
    ).status_code == 403
    current = {relay.HOST_TOKEN_HEADER: later["host_token"]}
    assert (await client.post(path, json={}, headers=current)).status_code == 200


async def test_expired_host_token_is_rejected(client):
    response = await client.post(
        "/session/424242/state",
        json={},
        headers={relay.HOST_TOKEN_HEADER: _mint_host_token("424242", ttl=-1)},
    )
    assert response.status_code == 403


async def test_tampered_host_token_expiry_is_rejected(client):
    session = await _create_session(client)
    session_id, expires, signature = session["host_token"].split(".")
    extended = f"{session_id}.{int(expires) + 1}.{signature}"

    response = await client.post(
        f"/session/{session['pin']}/state",
        json={},
        headers={relay.HOST_TOKEN_HEADER: extended},
    )
    assert response.status_code == 403


async def test_after_a_restart_the_first_valid_host_token_claims_the_pin(client):
    pin = "424242"
    first = {relay.HOST_TOKEN_HEADER: _mint_host_token(pin, "aaaaaaaaaaaa")}
    other = {relay.HOST_TOKEN_HEADER: _mint_host_token(pin, "bbbbbbbbbbbb")}

    assert (await client.post(f"/session/{pin}/state", json={}, headers=first)).status_code == 200
    assert (await client.post(f"/session/{pin}/state", json={}, headers=other)).status_code == 403


async def test_create_session_skips_a_pin_someone_is_still_connected_to(
    client, monkeypatch
):
    # After a restart the live-session map is empty, but a quiz whose host
    # has not reconnected yet still has players listening on its pin.
    stream, task = await _start_subscriber(relay._state_topic("111111"))
    try:
        digits = iter("111111" + "222222")
        monkeypatch.setattr(relay.secrets, "choice", lambda _alphabet: next(digits))
        assert (await _create_session(client))["pin"] == "222222"
    finally:
        await _stop_subscriber(stream, task)


async def test_publish_message_requires_the_player_token(client):
    session = await _create_session(client)
    path = f"/session/{session['pin']}/message"

    assert (await client.post(path, json={})).status_code == 403
    assert (
        await client.post(path, json={}, headers={relay.PLAYER_TOKEN_HEADER: "nope"})
    ).status_code == 422


async def test_oversized_body_is_rejected(client):
    session = await _create_session(client)
    player = await _join(client, session["pin"])

    response = await client.post(
        f"/session/{session['pin']}/message",
        json={"nickname": "A" * relay.MAX_BODY_BYTES},
        headers={relay.PLAYER_TOKEN_HEADER: player["player_token"]},
    )
    assert response.status_code == 413


async def test_oversized_chunked_body_is_rejected(client):
    # No Content-Length to check up front: the limit must hold while reading.
    session = await _create_session(client)

    async def chunks():
        yield b'{"padding":"'
        for _ in range(relay.MAX_BODY_BYTES // 1024 + 1):
            yield b"A" * 1024
        yield b'"}'

    response = await client.post(
        f"/session/{session['pin']}/state",
        content=chunks(),
        headers={
            relay.HOST_TOKEN_HEADER: session["host_token"],
            "Content-Type": "application/json",
        },
    )
    assert "content-length" not in response.request.headers
    assert response.status_code == 413


async def test_player_token_is_bound_to_its_session(client):
    other = await _create_session(client)
    session = await _create_session(client)
    player = await _join(client, other["pin"])

    response = await client.post(
        f"/session/{session['pin']}/message",
        json={"answer": 2},
        headers={relay.PLAYER_TOKEN_HEADER: player["player_token"]},
    )
    assert response.status_code == 403


async def test_player_cannot_forge_another_players_id(client):
    session = await _create_session(client)
    player = await _join(client, session["pin"])
    forged = "aaaaaaaaaaaa." + player["player_token"].partition(".")[2]

    response = await client.post(
        f"/session/{session['pin']}/message",
        json={},
        headers={relay.PLAYER_TOKEN_HEADER: forged},
    )
    assert response.status_code == 403


# Relaying


async def test_state_reaches_players(client):
    session = await _create_session(client)
    stream, task = await _start_subscriber(relay._state_topic(session["pin"]))
    try:
        await client.post(
            f"/session/{session['pin']}/state",
            json={"phase": "question", "index": 1},
            headers={relay.HOST_TOKEN_HEADER: session["host_token"]},
        )
        event, data = _parse_sse(await asyncio.wait_for(task, 1))
        assert event == "state"
        assert data == '{"phase":"question","index":1}'
    finally:
        await _stop_subscriber(stream, task)


async def test_message_reaches_the_host_tagged_with_the_sender(client):
    session = await _create_session(client)
    player = await _join(client, session["pin"])
    stream, task = await _start_subscriber(relay._message_topic(session["pin"]))
    try:
        await client.post(
            f"/session/{session['pin']}/message",
            json={"answer": 2},
            headers={relay.PLAYER_TOKEN_HEADER: player["player_token"]},
        )
        event, data = _parse_sse(await asyncio.wait_for(task, 1))
        assert event == "message"
        assert data == (
            '{"player_id":"%s","payload":{"answer":2}}' % player["player_id"]
        )
    finally:
        await _stop_subscriber(stream, task)


async def test_the_two_streams_are_separate(client):
    session = await _create_session(client)
    player = await _join(client, session["pin"])
    stream, task = await _start_subscriber(relay._state_topic(session["pin"]))
    try:
        await client.post(
            f"/session/{session['pin']}/message",
            json={"answer": 2},
            headers={relay.PLAYER_TOKEN_HEADER: player["player_token"]},
        )
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(task), 0.05)
    finally:
        await _stop_subscriber(stream, task)


async def test_sessions_do_not_leak_into_each_other(client):
    session = await _create_session(client)
    other = await _create_session(client)
    stream, task = await _start_subscriber(relay._state_topic(other["pin"]))
    try:
        await client.post(
            f"/session/{session['pin']}/state",
            json={"phase": "lobby"},
            headers={relay.HOST_TOKEN_HEADER: session["host_token"]},
        )
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(task), 0.05)
    finally:
        await _stop_subscriber(stream, task)


async def test_a_full_queue_drops_the_oldest_frame_not_the_subscriber():
    stream, task = await _start_subscriber("t")
    try:
        for index in range(relay.QUEUE_SIZE + 10):
            relay.fanout.publish("t", "state", {"n": index})
        # Still subscribed, and holding the newest frames rather than the
        # oldest -- a stale snapshot is worthless, the latest one is not.
        assert relay.fanout._queues["t"]
        _, data = _parse_sse(await asyncio.wait_for(task, 1))
        assert data == '{"n":10}'
    finally:
        await _stop_subscriber(stream, task)


async def test_a_quiet_stream_sends_ping_events(monkeypatch):
    # An event rather than an SSE comment: EventSource shows the page events
    # only, and a player needs to see that its connection is alive while the
    # host is silent.
    monkeypatch.setattr(relay, "KEEP_ALIVE_SECONDS", 0.01)
    stream, task = await _start_subscriber("t")
    try:
        assert _parse_sse(await asyncio.wait_for(task, 1)) == ("ping", "{}")
        relay.fanout.publish("t", "state", {"n": 1})
        frames = [await asyncio.wait_for(stream.__anext__(), 1) for _ in range(3)]
        assert (b"event: state\ndata: {\"n\":1}\n\n") in frames
    finally:
        await _stop_subscriber(stream, task)


async def test_a_stream_ends_on_its_own_and_unsubscribes(monkeypatch):
    # Before the hosting platform's ingress would cut it mid-flight.
    monkeypatch.setattr(relay, "MAX_STREAM_SECONDS", 0.05)

    async def drain():
        return [frame async for frame in relay.fanout.subscribe("t")]

    await asyncio.wait_for(drain(), 1)
    assert not relay.fanout.has_subscribers("t")


async def test_a_stream_tells_the_client_how_soon_to_reconnect():
    frames = relay.fanout.stream("t").body_iterator
    try:
        assert await frames.__anext__() == b"retry: %d\n\n" % relay.RECONNECT_MS
    finally:
        await frames.aclose()
    assert not relay.fanout.has_subscribers("t")


@pytest.mark.parametrize(
    "origin", [relay.FRONTEND_ORIGIN, "http://127.0.0.1:5173", "http://localhost:5173"]
)
async def test_cors_preflight_allows_the_frontend_and_dev_origins(client, origin):
    response = await client.options(
        "/session",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": relay.HOST_TOKEN_HEADER,
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == origin


async def test_cors_preflight_rejects_an_unknown_origin(client):
    response = await client.options(
        "/session",
        headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert "access-control-allow-origin" not in response.headers
