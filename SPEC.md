# Math Quiz — Specification

A live math quiz application. A **host** runs a game on a shared screen
(e.g. projector); **players** join from their own devices through a QR code
or the same link sent around, and answer questions in real time.

## 1. Overview

- The host pastes a quiz, or loads it from a link: a static question set
  authored as a plain Typst document (§3). Then they start a live
  **session**.
- Players join by scanning the QR code on the shared screen, or by opening
  the same link, which the host can copy and send around (e-mail, chat).
  There is no PIN to type: the link carries the key that everything between
  host and players is encrypted with (§4.2).
- **Second-screen pattern:** a player's device shows only four plain colored
  A/B/C/D buttons, never the question or its options. Those are read off
  the host screen. A tap submits at once and is final.
- The host advances manually. There is no time limit: the host reveals the
  answer when ready, then a leaderboard, then the next question.
- Sessions are ephemeral and the game state lives in the host's browser. The
  backend is a stateless relay with no database. It holds nothing but the
  pins in use (§6.1), and it cannot read what it forwards, because every
  payload is end-to-end encrypted.

## 2. Tech stack

| Layer          | Choice |
|----------------|--------|
| Backend        | FastAPI (async), a single stateless module: `message_relay_api.py` |
| Database       | None (§6.1) |
| Real-time sync | Server-Sent Events (SSE): two streams per session (§4.2) |
| Encryption     | End to end, with the browsers' WebCrypto (AES-256-GCM, HKDF) (§4.2) |
| Relay client   | `message-relay-client/`: the browser side of the relay, independent of the quiz (Appendix A.4); TypeScript source, compiled by the app |
| Frontend       | Vue 3 (Composition API) + Vite + TypeScript, no router |
| Rendering      | Typst, compiled client-side to SVG by `typst.ts` (WASM). Text, math and figures (e.g. via the `cetz` package) all go through this one pipeline |
| QR code        | `qrcode` package, generated client-side on the host page |
| Hosting        | Backend on FastAPI Cloud; frontend on GitHub Pages under `https://quiz.smlz.ch` (served from the site root, so Vite's `base` stays `/`) |

The relay is its own app, mounted under `/api/v1` on its own deployment. It
shares no code with the frontend and knows nothing about quizzes, and
neither does the relay client. Their use-case-independent requirements are
in Appendix A.

## 3. Question authoring

- A quiz is one `.typ` file that is itself a valid Typst document (§3.2). It
  is not Markdown, and not a container format with Typst embedded in it.
- The prompt and all four answer options are **Typst** source. Typst covers
  plain text, inline/block math and figures in one uniform syntax, so there
  is no separate math-vs-figure mechanism.
- Authoring uses ordinary Typst tooling: the `typst` CLI, or VS Code with a
  Typst extension (Tinymist) for syntax highlighting, diagnostics and live
  preview. No project-specific editor plugin is needed.
- **Compiling the quiz file is the preview** (§3.3). The host's setup screen
  also shows a live preview next to its editor (§8), rendered from the same
  file in the browser.

### 3.1 Question types

**Multiple choice is the only question type**: exactly 4 options, always
labeled **A/B/C/D**, exactly one correct. Points follow a fixed ladder (§5)
and cannot be configured.

### 3.2 Quiz file structure

A quiz file has a **fixed** structure of exactly three parts, in this order:

1. **Template header**: two lines, verbatim, `#import "quiz.typ": *`
   followed by `#show: quiz`. Only blank lines and `//` comments may come
   before them, and the import may give a relative path to `quiz.typ`.
2. **Preamble**: optional further `#import`s and `#let` macros. Everything
   between the template header and the first `#question(` belongs here.
3. **Questions**: one or more top-level `#question(...)` calls, each
   starting at the beginning of a line. Questions have no title. They are
   identified by their position in the file only.

`quiz.typ` is the template shipped in `typst/` of this repository. It turns
the same file into a printable/projectable document (§3.3), and it is the
only project-specific thing an author has to import.

```typst
#import "quiz.typ": *
#show: quiz

#import "@preview/cetz:0.5.2": canvas, draw
#import "@preview/cetz-plot:0.1.4": plot

#let graph(body) = canvas(length: 1cm, body)

#question(
  correct: "C",
  answer-area-fraction: 0.65,
  prompt: [
    What is $x$ if $2x + 3 = 11$?
  ],
  options: (
    [$x = 2$],
    [$x = 3$],
    [$x = 4$],
    [$x = 5$],
  ),
)

#question(
  correct: "B",
  prompt: [
    Which graph shows $y = x^2$?
  ],
  options: (
    [#graph(draw.line((-2, 0), (2, 0)))],
    [#graph(plot.plot(size: (3, 3), { plot.add(domain: (-2, 2), x => x * x) }))],
    [...],
    [...],
  ),
)
```

`#question` takes four arguments, all named:

| Argument | Required | Meaning |
|----------|----------|---------|
| `correct` | yes | `"A"`–`"D"`: which option is correct, by position in `options` |
| `prompt` | yes | a content block `[...]`: the question's Typst source (text, math and/or a figure) |
| `options` | yes | an array of **exactly 4** content blocks, shown as A/B/C/D in that order |
| `answer-area-fraction` | no, default `0.5` | a number in `(0, 1)` |

- **`answer-area-fraction`** is the share of the space given to the 2×2
  answer grid. The rest goes to the prompt. Higher values suit a short
  prompt with dense answers, lower values a long prompt or a large figure.
  It applies to the host screen and to the compiled document alike.
- Validation errors (`correct` missing or outside `A`–`D`, wrong number of
  options, `answer-area-fraction` outside `(0, 1)`, a `prompt` or option
  that isn't a content block, content outside the three parts above, etc.)
  are shown to the host before a session can be created. The template
  repeats the same checks as Typst `assert`s, so a malformed quiz also fails
  to compile instead of producing a wrong-looking page.

### 3.3 Compiling a quiz file

`typst compile my-quiz.typ` (or the preview in VS Code) renders **one 16:9
page per question**, 1280pt × 720pt, so one Typst point is one CSS pixel of
the host screen's canonical 1280×720 canvas. Each page looks like the host
screen's reveal: the prompt above the 2×2 answer grid in the option colors
of §8, split per `answer-area-fraction`, with the **correct option
highlighted** (gold ring, the other three dimmed). The page number and count
("2 / 4") appear in gray at the bottom center, like the host screen's
progress counter.

So the quiz file can be proofread, printed or projected without the app.
The app's docs page (`/docs`, §8) offers `quiz.typ` and a minimal starter
quiz as downloads.

### 3.4 How the app reads a quiz file

The app does **not** run the template's page layout. It renders each snippet
into its own HTML element (§8), so it splits the file instead of compiling
it whole:

- Everything before the first top-level `#question(` is the **preamble**.
  It is prepended to every snippet the app compiles, so author macros and
  `@preview` imports work unchanged inside prompts and options.
- The two template-header lines are **checked and then dropped** from the
  preamble. They only set up the 16:9 page, which would fight the
  auto-sized page each snippet is compiled on, so nothing inside a prompt or
  option may depend on the template's exports.
- Each `#question(...)` call is extracted by scanning balanced brackets.
  `correct` and `answer-area-fraction` are read as literals, `prompt` and
  each `options` entry as the raw Typst source inside their `[...]` block.

### 3.5 Loading a quiz file from a link

Instead of pasting, the host page can be opened as `/create?src=<source>`.
The file is then fetched into the editor, where it is validated and started
like pasted text. A link only fills the editor on a fresh start: a session
resumed after a reload (§4.3) keeps its own quiz.

The fetch runs in the browser, so the server must send CORS headers. That
rules out the forges' `/raw/` web URLs on Codeberg and GitLab, so shortcuts
map to endpoints that do send them:

| `src`                          | Fetched from |
|--------------------------------|--------------|
| `https://…`                    | as given (only `https:`) |
| `gh:owner/repo[@ref]/path`     | `raw.githubusercontent.com/owner/repo/<ref or HEAD>/path` |
| `cb:owner/repo[@ref]/path`     | `codeberg.org/api/v1/repos/owner/repo/raw/path[?ref=ref]` |
| `gl:owner/repo[@ref]/path`     | `gitlab.com/api/v4/projects/owner%2Frepo/repository/files/<path>/raw?ref=<ref or HEAD>` |

Without `@ref` the default branch is used. A ref can't contain `/`, and
GitLab subgroups can't be expressed as a shortcut.

**Images.** A quiz loaded from a link may use images stored next to it
(`#image("img/kreis.svg")`). Typst reads files synchronously inside its WASM
compiler, so they can't be fetched on demand. Instead, the source is scanned
for `image("…")` calls with a literal path. Each file is fetched from the
same root as the quiz (the same repo and ref for a shortcut, the same origin
for an `https://` URL) and mapped into the compiler's virtual file system
before anything is compiled. Paths resolve as in Typst: relative to the quiz
file, or from the root with a leading `/`, and `..` never leaves the root.
Each snippet is compiled as a file in the quiz file's directory, so this
matches compiling the file locally.

- Image fetches need CORS headers too, and send no credentials. A quiz can
  load at most 50 images of at most 10 MB each.
- A missing image fails the snippet that uses it like any other compile
  error, with the fetch's reason (e.g. `HTTP 404`) added to the message.
- A path built at compile time (`image(name + ".png")`) isn't found by the
  scan and fails as a missing file.
- A pasted quiz has no location, so it can't use images.
- The link is stored with the session (§4.3), so the images are fetched
  again after a reload.

## 4. Game flow

### 4.1 Session lifecycle

```
lobby → question → reveal → leaderboard → question → …
                     └─→ finished          (after the last question)
```

Host actions publish a new snapshot (`POST /api/v1/session/{pin}/state`);
players see it on their stream (§4.2).

1. **Lobby.** "Quiz erstellen" on the setup screen creates a session: the
   relay mints a 6-digit PIN and a host token, and the host's browser draws
   the session key (§4.2). The lobby shows a QR code of the join link
   `https://quiz.smlz.ch/?pin=123456#key=...`. The player app is the site
   root and the host page is `/create`; a `404.html` redirect trick makes
   such real paths work on GitHub Pages, which has no server-side rewrites.

   The link is the **only way to join**. The key is far too long to type,
   so neither the PIN nor the link is shown as text. For pupils who cannot
   scan the code (on a laptop, say), "Link kopieren" copies the link for the
   teacher to send by e-mail or chat; without clipboard access it offers the
   link in a prompt to copy by hand. Opened without a link, the player page
   says to scan the code or open the teacher's link. Opened with a link that
   has lost its key, it says that the link is incomplete.

   A player joins by choosing a nickname, which reaches the host as an
   ordinary message (§6.2). The host's lobby lists the players and their
   number, and a player sees itself confirmed in the next snapshot. The
   nickname is remembered in localStorage and prefills the next join form,
   but joining always takes a tap, so a link alone can never hand a nickname
   to a session. A device joins a session **once**: a reload, or the link
   opened again in another tab, resumes the stored player instead of
   creating a second one (§4.3). "Frage starten" is enabled once someone has
   joined.

   **Removing and merging players.** The host can remove a player, mainly
   for a rude nickname: in the lobby from its list, and during the game from
   the **players list** behind the footer's "Spieler:innen" button (the
   projected leaderboard has no buttons). The removed id is ignored for the
   rest of the session and listed in the snapshot's `removed` field. That
   player's device then forgets its identity and remembered nickname and
   shows the join form again, so the pupil can rejoin under another name
   with a fresh id. The players list also folds a **duplicate entry** (the
   same pupil on a second device, or in a QR scanner's own browser, which
   nothing can link) into the entry the pupil plays on now. Its points move
   over, as does its answer to the open question if the other entry has
   none; a question both answered correctly counts once. The old entry is
   then removed as above. To tell which entry was abandoned, the list shows
   for each player the question they were last heard from at, and dims
   those with nothing for the latest question played.

2. **Question.** "Frage starten" (later "Nächste Frage") broadcasts a
   snapshot with the new question index. The host screen shows the prompt
   and options (§8); players see only their four buttons. Each player
   answers once, whenever ready. A tap submits at once and locks all four
   buttons. The host ignores answers for any question but the current one.

   The host does not see the per-option breakdown yet, only how many have
   answered: the reveal button doubles as that count, "Antwort zeigen · 2
   von 3 beantwortet", switching to "Alle haben geantwortet — Antwort
   zeigen". The host can reveal at any time, after a confirmation while
   answers are missing. Answers on their way may not reach the host while
   its inbox is down (or, after a reload, not up yet), while a broadcast
   fails or takes over 2 s, or within 3 s of either recovering, the time
   players need to re-send. If that happens before everyone has answered,
   the button adds "Verbindung unterbrochen" and the confirmation warns
   that answers still on their way would score as no answer.

3. **Reveal.** "Antwort zeigen" scores the question (§5) and broadcasts the
   correct option, the correct answerers in arrival order, and everyone
   whose answer arrived. The host screen now shows the per-option counts,
   which are never sent to players. Each player sees whether they were
   right and the points they won (§8). A pick the host never received is
   **not** called wrong: the player is told that the answer did not arrive
   in time (with the checkmark on the pick if it was right). A player who
   picked nothing is told so.

4. **Leaderboard.** "Rangliste anzeigen" broadcasts the players in rank
   order. The host screen shows the **top 5** by total score with nicknames
   and points. Each player sees only their own rank, derived from the
   snapshot's `scores` (§6.2). Tied players share a rank on both screens
   (standard competition ranking: 1, 1, 3). The host screen first shows the
   standings from before the question, then animates them into the new
   ones: the points won appear next to each score, which counts up, and the
   rows move to their new places, marked with the ranks gained or lost.

5. **Finished.** After the last question, the reveal is followed by
   "Endergebnis anzeigen" instead, which goes straight to the final
   leaderboard, animated the same way. The final screen keeps broadcasting
   like every other phase, so a phone that was asleep still gets its final
   rank. Joins are ignored from here on: a device that already cleared its
   session (§4.3) and joins again sees "quiz over" without a rank instead
   of a second, last-placed entry. Only "Quiz beenden" on the final screen
   stops the broadcasts, releases the pin and returns the host to the setup
   screen.

   "Quiz abbrechen" cancels the quiz at any time before that. It returns to
   the setup screen at once, whatever the connection does. Telling the
   players and releasing the pin follow on a best-effort basis, and while
   the connection is in trouble the confirmation says that players may not
   hear of it.

### 4.2 Real-time channels

Each session has exactly two SSE streams, and the relay never parses what
travels on either:

- **`/api/v1/session/{pin}/state_stream`**: host to all players. Carries
  `state` events, whose payload is a complete snapshot (§6.2). **Public**:
  knowing the pin grants access, because the browser's `EventSource` cannot
  send an auth header and a token in the query string would leak into
  access logs. That is acceptable because every event on it goes to all
  participants anyway, and is encrypted: the pin alone yields only
  ciphertext.
- **`/api/v1/session/{pin}/message_stream`**: players to the host. Carries
  `message` events, whose payload is `{player_id, payload}`. **Host only**,
  so one player can never read another's messages. The host reads it with
  `fetch` + `ReadableStream`, which *can* send a header.

Both carry a `ping` while quiet (§4.3).

Identity:

- The relay mints a public `pin` (6 digits) and a `host_token` known only to
  the host, but **stores neither**: every token is an HMAC of a server
  secret, so it can be verified after the process has forgotten everything
  (§6.1).
- The `host_token` has the form `<session_id>.<expires>.<signature>`. Pins
  are short and get reused, so a token signed over the pin alone would also
  unlock every later session that draws the same pin, and anyone could
  harvest such tokens just by creating sessions. The random `session_id`
  ties the token to one session (the relay remembers which session holds
  each live pin, §7), and the 24 h expiry bounds how long any token is of
  use.
- Each player gets a `player_token` of the form `<player_id>.<signature>`,
  returned only to its owner, so the relay recovers who is speaking from the
  token alone.
- **Paths carry only the public pin; identity is proved by a token in a
  request header** (`X-Host-Token` / `X-Player-Token`), never in the URL,
  where it would leak into browser history, referrers and access logs. A
  message's sender is taken from the token, never from the body, so one
  player cannot send a message as another.

End-to-end encryption (`message-relay-client/src/codec.ts`):

- Every payload on both streams is encrypted by its sender and decrypted by
  its receivers. The relay forwards ciphertext, and so does Cloudflare,
  which terminates TLS in front of it. They still see the pin, the player
  ids, who sends when, and from which address.
- The host's browser draws a **256-bit session key** when it creates the
  session. It reaches the players only in the join link's fragment
  (`#key=...`), which browsers never send to any server: neither to the
  relay nor to GitHub Pages. That separation is what makes the encryption
  worth having: the page's code comes from GitHub Pages, so the relay
  cannot hand out code that leaks the key.
- The player page **takes the key out of its address** as soon as it opens
  (`history.replaceState`, leaving `/?pin=...`) and keeps it in localStorage
  under `math-quiz-key:{pin}`. In the address bar it would be in plain
  sight: on the projector when a pupil's screen is shown, in screenshots, in
  links copied from there. A reload, a restored tab or a copy of the address
  finds the key by the pin. A key that cannot be stored stays in the
  address, so a reload still works.
- **One key for everyone.** A snapshot tells every player the same, so it is
  sealed once and fanned out by the relay. The players' messages use the
  same key, which is enough because only the host can read the inbox. Each
  direction has its own AES-256-GCM key, derived with HKDF, so a message
  cannot pass for a snapshot. A message also authenticates its sender's
  `player_id` (as additional data), so the relay cannot pass one player's
  message off as another's. Every payload is bound to its pin, and its
  plaintext is padded to a multiple of 256 bytes, so that a join's length
  does not give away the nickname's.
- On the wire a payload is `{"v": 1, "iv": ..., "ct": ...}`: the random
  nonce and the ciphertext with its tag, both base64url.
- Replays need nothing extra: a stale snapshot is dropped by its number, and
  a repeated message is deduplicated by the host (§4.3).
- What does not decrypt is dropped. The host writes a line to its log, since
  anyone who knows the pin can mint a token and send something. The player
  shows a banner saying that the link does not fit the running quiz.
- Decryption is asynchronous, so both streams pass payloads on strictly in
  the order they arrived: the host scores answers in arrival order (§5).
- A removed player keeps the key and can go on reading the snapshots. They
  hold nothing a player may not see anyway, so there is no re-keying.
- Encryption is the app's choice, not the relay's: the transport encodes and
  decodes through a codec, and `plainCodec` sends payloads as they are. The
  quiz always encrypts.

### 4.3 Reliability and reconnecting

Phones lock, networks switch, tabs get reloaded, and the backend can be
restarted or scaled to zero between two questions. Rather than making the
relay durable, **reliability comes from idempotent state transfer**: any
client can be brought fully up to date from the host's current state, never
from message history.

- The host re-broadcasts a full snapshot on **every change and every 5
  seconds regardless**. A player that missed something catches up on the
  next heartbeat, so there is no replay log and no `Last-Event-ID` handling
  anywhere. The heartbeat also keeps the backend replica warm (§9).
- Changes the host makes itself go out at once. Changes caused by player
  messages are **throttled**: the first message starts a 0.5 s window, and
  one snapshot confirms everything that arrived within it. A snapshot goes
  to every player, so one per message would cost N² deliveries when N
  players join or answer together.
- A player re-sends a message 2 s after it last sent it, until it
  **observes its effect** in a snapshot: its id in the roster after a
  `join`, or in the answered list after an `answer`. The host dedupes by
  `player_id`. This is at-least-once delivery with the host as the durable
  store, and a dropped message costs latency, never correctness. The 2 s
  count from the send, so that the throttle window plus a round trip fit
  inside them.
- Snapshots are **numbered** (`seq`). The relay forwards them in the order
  they reach it, which is not always the order they were sent in: a host
  whose connection stalls has its backlog arrive all at once, oldest and
  newest mixed. A player therefore ignores any snapshot that is not newer
  than the last one it applied. Otherwise its screen would flip between
  phases, and an old question would even clear the answer given to the
  current one. The host numbers with the larger of the previous number plus
  one and the clock, so numbers keep growing across a reload of the host
  page and a clock that is set back.
- The host has **one broadcast in flight** at a time and gives it up after
  6 s (a player's message after 8 s). A change made meanwhile goes out right
  after it. A failed broadcast is retried after 1 s rather than at the next
  heartbeat. Without a timeout, a stalled connection piles up requests that
  all arrive later in one burst, and a failure that never comes is never
  reported.
- A quiet stream carries a **`ping`** event every 5 s, an event rather than
  an SSE comment because `EventSource` shows the page events only. A stream
  that has carried nothing at all for 15 s has died without saying so, and
  both clients open it anew. The player also re-opens a stream the browser
  gave up on, as `EventSource` does after an HTTP error instead of retrying.
- Both streams **end on their own after 270 s** and carry an SSE `retry:
  500` field. FastAPI Cloud's ingress cuts every response after 300 s.
  Ending first turns that into a clean close, which the host picks up again
  at once and `EventSource` after 0.5 s instead of its default ~3 s.

What each side keeps locally:

- **Player**: `{pin, player_id, player_token, nickname, selectedIndex,
  answeredQuestionIndex}` in localStorage under `math-quiz-player:{pin}`.
  Tokens are signed rather than stored server-side, so resuming needs **no
  request at all**. The player's own choice is kept because a snapshot only
  says *that* someone answered, never what. It is kept with its question,
  and a reveal of any other question ignores it. The score is not kept: it
  arrives with every snapshot from the reveal on (§5). The entry is found
  by the pin in the page's address, and the session key next to it (§4.2),
  so a reload, or the browser restoring a discarded tab, resumes directly.
  The key is stored on opening the link, before joining, and outlasts the
  player's removal by the host, so rejoining needs no new link. A link that
  brings another key for a stored pin belongs to a later quiz that drew the
  same pin: the player stored under it is dropped rather than resumed. The
  relay replays nothing, so until the next heartbeat the page only says that
  it is reconnecting.
- **Host**: the quiz source and its `?src=` link, `pin`, `host_token`, the
  session key, phase, roster, scores, the current question's answers and
  the frozen correct-order list, removed players, when each player was last
  heard from, and the latest snapshot number, under `math-quiz-host`.
  Resuming is just reconnecting and broadcasting again; there is nothing on
  the server to re-fetch. The quiz source is only re-parsed, not
  re-validated with Typst, since it compiled cleanly when the session was
  created.
- **Only one tab hosts** a quiz, decided by a Web Lock on its pin, which the
  browser releases when a tab closes or crashes. Otherwise a second tab on
  the host page would resume the same session, and its heartbeats would
  throw players back to an old phase with numbers just as new as the real
  ones. A second tab instead says that the quiz runs elsewhere and offers to
  take it over: the first tab then stops, and the second one loads what the
  first one stored. Browsers without Web Locks behave as if the lock were
  always free.
- Both entries are removed when the quiz is over: the player's, with its
  key, when it sees the final snapshot; the host's when it closes the final
  screen (so a host reload there still restores it). The player's tab keeps
  its final result in sessionStorage, so a reload of the final screen shows
  it again; it goes away with the tab and cannot meet a later quiz on the
  same pin. There is deliberately no TTL: a quiz that is never formally
  finished keeps its entry so it can still be resumed later.

Failures are made **visible** rather than healed silently, so it is known
whether they happen in practice:

- Both roles show a "reconnecting" banner: the host when publishing or its
  stream has been failing for 5 s, the player when its stream has been down
  for 5 s or after three missed heartbeats. Shorter outages, like the stream
  rotation above, stay unannounced, and so does the time before a stream
  that just reopened delivers its first snapshot.
- A player page that was **away** (a locked phone, a background tab, a
  closed laptop lid) shows nothing while hidden. Once back, it first gets
  15 s to reconnect and hear the next heartbeat, and a banner shows only if
  that fails, even one that was up before the page left. A phone cuts its
  connections while locked, so an outage that begins while the page is away
  says nothing about the network, and an earlier one may have healed. A
  page is away while `document.visibilityState` is `hidden`, or while it is
  frozen, which shows only afterwards, as a gap of over 2 s between two
  runs of a timer. On the page's return, its state stream is opened anew at
  once unless it carried something within the last 6 s (a missed ping).
- When heartbeats are missed while pings still arrive, the player's own
  connection works and the host has gone quiet. The banner then says that
  the teacher has no connection and asks pupils to wait rather than reload,
  which would help nobody.
- The one failure that does not heal is a **refused host token** (HTTP 403):
  it has expired, a day after the quiz was created, or the pin now belongs
  to another session. The host then stops broadcasting and retrying, and
  says that the session is no longer valid. A reload tries again.
- Both roles keep a diagnostic log on the device, which is exported only
  by hand (`/debug`, §8).

## 5. Scoring

- Correct answers are scored by **submission order** within a question: the
  first correct answer gets **13 points**, the second **12**, the third
  **11**, every further one **10**. Wrong answers and non-answers score 0.
  Nothing about this is configurable.
- The order is the order the host received the answers in. Only *correct*
  answers take the 13/12/11 slots, so a fast wrong answer never costs anyone
  the bonus.
- At reveal the host publishes the correct answerers **in that order**, so
  the points just won follow from a player's position in that list alone,
  and no timestamp ever has to cross the wire. The host freezes that list at
  the reveal, so re-broadcasting cannot re-score anyone.
- Totals are kept by the host and **not** added up on the phone. A phone
  that slept through a reveal would miss those points, and one that reloaded
  during it would count them twice. From the reveal on, every snapshot
  carries the host's totals, and the player takes its score and rank from
  there.

## 6. Data model

### 6.1 Persisted

**Nothing.** There is no database and no session registry. The relay holds
only, in memory:

- the currently connected SSE subscribers per topic, which is connection
  bookkeeping and disappears with the last subscriber,
- a map from the pins currently in use to the session holding them (§7),
- the per-address rate-limit buckets for creating sessions (§7).

A restart or a scale-to-zero cold start is therefore survivable: a valid
token is all a session needs, so a freshly started replica serves a session
it has no record of ever minting. Verification needs a stable
`SERVER_SECRET` env var. Without one, a random secret is drawn per process,
which is right locally and in tests.

### 6.2 State

The authoritative copy lives in the **host's browser**. The shapes below are
pseudo-Python for readability; the implementation is TypeScript.

```python
class AnswerOption(NamedTuple):
    typst: str               # preamble + the option's Typst source (§3.4)

class QuestionState(NamedTuple):
    id: str                  # "q1", "q2", ...: 1-based position in the file
    prompt_typst: str        # preamble + the prompt's Typst source (§3.4)
    options: list[AnswerOption]  # exactly 4, A-D
    correct_index: int
    answer_area_fraction: float  # (0, 1), default 0.5 (§3.2)

class HostState:
    pin: str
    host_token: str
    key: str                 # session key (§4.2); reaches players only via the join link
    preamble: str            # the author's imports/macros, without the
                             # template header (§3.4)
    questions: list[QuestionState]
    phase: Literal["lobby", "question", "reveal", "leaderboard", "finished"]
    current_question_index: int
    roster: dict[str, str]        # player_id -> nickname
    scores: dict[str, int]        # player_id -> cumulative score
    answers: dict[str, int]       # player_id -> option_index, in arrival order
    correct_order: list[str]      # frozen at reveal (§5)
    removed: set[str]             # ignored for the rest of the session
    last_seen: dict[str, int]     # player_id -> question index of the latest
                                  # answer or join (-1: lobby), for the players list
```

**The snapshot** is what the host publishes, and it is deliberately tiny:
nicknames never cross the wire at all, and scores only keyed by the random
`player_id`:

```python
class SessionSnapshot(TypedDict):
    phase: Literal["lobby", "question", "reveal", "leaderboard", "finished"]
    question_index: int | None
    players: list[str]        # meaning depends on phase, see below
    correct_index: NotRequired[int]   # reveal only
    scores: NotRequired[dict[str, int]]  # reveal, leaderboard, finished:
                                         # player_id -> cumulative score
    removed: NotRequired[list[str]]   # players the host removed
    answered: NotRequired[list[str]]  # reveal only: everyone whose answer
                                      # reached the host, right or wrong
    seq: int                          # grows with every snapshot (§4.3)
```

`players` means something different in each phase, which is what keeps it
this small:

| phase | `players` is | the player derives |
|-------|--------------|--------------------|
| `lobby` | everyone who has joined | "my join landed" |
| `question` | everyone who has answered | "my answer landed" |
| `reveal` | who was correct, in arrival order | correct? → am I in it; points → my index (§5); total → `scores`; did my answer arrive? → `answered` |
| `leaderboard` | everyone, in rank order | total and rank → `scores` |
| `finished` | everyone, in rank order | final total and rank → `scores` |

`correct_index` appears **only** in the `reveal` phase, and what any player
chose is never broadcast at all, so nobody can see other people's answers
before the reveal.

Player messages travel the other way:

```python
PlayerMessage = (
    {"type": "join", "nickname": str, "visit": int}
    | {"type": "answer", "question_index": int, "option_index": int}
)
```

Both directions travel encrypted (§4.2); these shapes are what the sender
seals and the receiver opens.

`visit` is a random number the player page draws once per load and sends
with every join. It only feeds the host's diagnostic log: a join from a
known player with a new `visit` means the device came back (a reload, a
restored tab, a second tab) and gets one line. Re-sends of the same join
repeat the number and get none. A join without it, from an older page, is
handled as before.

## 7. API surface

Seven endpoints, mounted under `/api/v1` on the relay deployment. None of
them inspects a payload. A `GET /` health check outside the prefix also
returns the source-code URL (`{"ok": true, "source": ...}`, AGPL §13).

| Method | Path                                    | Who    | Auth header      | Purpose |
|--------|-----------------------------------------|--------|------------------|---------|
| POST   | `/api/v1/session`                       | Host   | —                | Mint `{pin, host_token}` (no body) |
| DELETE | `/api/v1/session/{pin}`                 | Host   | `X-Host-Token`   | Release the pin when the quiz ends |
| POST   | `/api/v1/session/{pin}`                 | Player | —                | Mint `{player_id, player_token}` (no body: the nickname is an ordinary message) |
| GET    | `/api/v1/session/{pin}/state_stream`    | Player | — (see §4.2)     | SSE: host → all players |
| GET    | `/api/v1/session/{pin}/message_stream`  | Host   | `X-Host-Token`   | SSE: players → host |
| POST   | `/api/v1/session/{pin}/state`           | Host   | `X-Host-Token`   | Publish a snapshot, republished verbatim |
| POST   | `/api/v1/session/{pin}/message`         | Player | `X-Player-Token` | Send a message, tagged by the relay with the sender's `player_id` |

The tokens are the only access-control secrets (§4.2). A missing or wrong
token is a `403`; a malformed one, or a malformed pin, is rejected with
`422` before any work happens.

Because nothing is stored, there is no "unknown session" error: a request
with a valid token for a pin is served whether or not this process minted
it. Pins, however, **are** checked for collisions. The relay keeps an
in-memory map from each pin in use to the session holding it, and draws
until it finds a pin that is neither held nor still has anyone connected to
it, so two live hosts never share a topic. Both the number of draws and the
number of live sessions (100 000, a tenth of the pin space) are capped.
Past either, creating a session fails with `503` rather than redrawing
forever, which would block the event loop and stall every running session.

A host token is only accepted for the session that currently holds its pin.
After a restart the map is empty, and the first valid, unexpired host token
seen for a pin claims it again. `DELETE` releases the pin when the quiz
ends. A host that never finishes leaves its pin reserved until the token
expires or the next restart, deployment or scale-to-zero empties the map.

So that a single client cannot fill the cap and lock everyone out for a
day, `POST /api/v1/session` is rate-limited per client address: a burst of
100, then one more per minute, beyond which it answers `429` with
`Retry-After`. The address is Cloudflare's `CF-Connecting-IP` header (a
whole `/64` for IPv6), not `request.client`, because the platform's uvicorn
trusts `X-Forwarded-For` from anyone. Nothing else is rate-limited (§9).

## 8. Frontend (Vue 3)

Routes are told apart by path, without a router: `/` player, `/create` host,
`/docs`, `/about`, `/debug`. The UI is in German.

- **Host view** (`/create`):
  - *Setup*: a Typst editor with syntax highlighting and, beside it, a live
    preview of every question as it will appear on the host screen, with
    the validation errors of §3.2. It links to `/docs`, and can be filled
    from a link (§3.5).
  - *Lobby*: QR code, "Link kopieren", the joined players (§4.1).
  - *Question*: prompt and 2×2 answer grid, sized per the question's
    `answer-area-fraction`, with no question-number heading; a progress
    counter ("2 / 4") at the bottom. Per-option answer counts are **hidden
    until the reveal**; the reveal button shows the answered count (§4.1).
  - *Reveal*: the correct option highlighted and each option's answer
    count, then "Rangliste anzeigen" (or "Endergebnis anzeigen").
  - *Leaderboard*: the animated **top 5** (§4.1), then "Nächste Frage".
  - From the first question to the last leaderboard, the footer has a
    "Spieler:innen" button that opens the players list for removing and
    merging entries (§4.1), and "Quiz abbrechen".
- **Host sound** (`frontend/src/sound/hostSound.ts`; clips and their credits
  in `frontend/public/audio/`, CC0 except one CC BY tune, which the footer's
  "Musik-Nachweise" link attributes). **Off by default**: a "Ton an/aus"
  switch in the footer of every host screen from the lobby on turns it on,
  and the choice is remembered in localStorage. While it is off, no audio
  context exists and nothing is loaded. When on:
  - the lobby is quiet;
  - a cheerful tune, one of four per quiz in random order (each once before
    any repeats, remembered in localStorage), starts with the first question
    and loops to the last leaderboard without restarting between phases;
  - while a leaderboard animates, if anyone scored, one of three short
    clapping-and-cheering clips plays, picked at random and never the same
    twice in a row. The shortest is cut off with a short fade when the
    animation ends, the other two play out, and every cheer stops when the
    next question starts;
  - on the final screen the tune crossfades into roaring applause (both
    fades take 2.5 s);
  - closing or canceling the quiz silences everything.

  Browsers only allow audio after a click, so after a reload mid-quiz the
  music resumes with the host's next click. Players' devices never play or
  load any sound.
- **Player view** (`/`): reached through the join link (§4.1), it asks for
  the nickname only; there is no PIN entry. Opened without a link, it says
  how to join and links to the host view. Then the answer screen:
  - **exactly four plain colored A/B/C/D buttons and nothing else**: no
    prompt, no option text, math or figures are ever rendered on the player
    device;
  - the nickname pinned at the top, and below it a status line ("Please
    answer now!", "Sending answer…" until a snapshot shows the host has it,
    then "Answer arrived — waiting for reveal…", "Correct! +N pts", in
    German);
  - the buttons **square** (2×2 grid, width-driven) and anchored to the
    bottom edge, so they're easy to tap on a phone;
  - a tap locks all four, dims the other three and outlines the tapped one;
  - on reveal: a ring on the correct button (plus a large green checkmark if
    it was the player's pick), the incorrect ones dimmed, and, if the pick
    was wrong, an outline plus a large red cross on it, with the
    correct/incorrect text and points earned above the grid.
- **Docs page** (`/docs`): how to write a quiz, in German, with examples
  compiled live by typst.ts, the `?src=` link forms (§3.5), and `quiz.typ`
  and a minimal starter quiz as downloads.
- **About page** (`/about`): what happens to the data and what the app can't
  do, in plain German for teachers, pupils and parents. The footer links to
  it as "Datenschutz". It is static text and loads nothing from third
  parties (unlike `/docs`), so a player following the privacy link doesn't
  break the promise it describes.
- **Diagnostics page** (`/debug`, `frontend/src/debug/debugLog.ts`): both
  roles log what happened to them (failed requests, dropped streams,
  snapshots received, messages taken or ignored, the page going to sleep) to
  a ring buffer in localStorage, kept for a day. The page shows the log of
  this device and offers to copy or share it. Nothing is ever uploaded, and
  the log names no one: players appear only by their random ids, never by
  nickname.
- **Answer button layout** (host and player screens): always exactly 4
  buttons in a fixed **2×2 grid**, labeled **A** (top-left), **B**
  (top-right), **C** (bottom-left), **D** (bottom-right). Each label has a
  fixed color, the same in every question and session, so players learn
  the layout once:

  | Label | Color              | Hex       |
  |-------|--------------------|-----------|
  | A     | raspberry red      | `#EF476F` |
  | B     | teal blue          | `#118AB2` |
  | C     | warm gold          | `#C79B33` |
  | D     | mint green         | `#06D6A0` |

  The color is the button background, with white label text. On the **host
  screen**, each option's Typst content is rendered in a white box with
  black text, inset within the colored button with visible padding so the
  color still shows around it; the label stays on the colored background.
- **Talking to the relay**: all of it goes through the relay client
  (Appendix A.4). `frontend/src/api/relay.ts` binds it to the relay's
  address and the diagnostic log, and names the hosting-tab lock
  `math-quiz-host:{pin}`. What the quiz itself puts on the wire, the
  snapshot and message contracts and the scoring function both roles run,
  is in `frontend/src/quiz/contract.ts`.

## 9. Non-functional requirements

- Class-sized: up to ~25 players, sessions of 5–10 minutes.
- Deployed on FastAPI Cloud with the replica maximum pinned to **1**. The
  live-pin map and the subscriber sets are per-process, so a second replica
  would split a session in half. Scale-to-zero cannot be disabled on the
  Hobby plan, which is why the design tolerates a cold start; the 5 s host
  heartbeat also keeps the replica warm for the life of a session.
- `SERVER_SECRET` must be set in production, or tokens minted before a
  restart stop verifying (§6.1).
- No accounts: `host_token` and `player_token` are secrets scoped to one
  session, not tied to user identities (§4.2).
- **Untrusted Typst output.** A quiz from a link can come from anyone, and
  its SVG goes into the page as markup. It is therefore sanitized
  (`frontend/src/quiz/sanitizeSvg.ts`): scripts, event handlers, embedded
  frames, SMIL animations and links other than `http(s):`, `mailto:` and
  in-document anchors are removed.
- **Content-Security-Policy**: the production build carries a CSP `<meta>`
  (GitHub Pages cannot send headers; see `contentSecurityPolicy()` in
  `frontend/vite.config.ts`). Scripts may come only from the site itself,
  the pinned typst.ts bundle and the page's own inline scripts by hash, so
  injected markup and `javascript:` URLs cannot run. `'unsafe-eval'` is
  required by typst.ts's WASM glue; `connect-src` allows any `https:` origin
  because a quiz may be fetched from any `?src=` URL.
- **Pinned typst.ts.** typst.ts and its WASM modules come from a CDN, and
  `@preview` packages from `packages.typst.org`, at render time. The script
  and WASM URLs are pinned to an exact version and the script carries a
  Subresource Integrity hash, so a new or tampered release cannot run on
  the site. Both are derived at build time from the `@myriaddreamin/*`
  devDependencies (`typstTsAssets()` in `frontend/vite.config.ts`), so
  Dependabot proposes typst.ts upgrades like any other dependency.
- **CORS is an allowlist, not `*`**: the deployed frontend
  (`https://quiz.smlz.ch`) plus the local Vite dev and preview origins
  (`http://localhost:5173` / `http://127.0.0.1:5173` and the `:4173` pair,
  both spellings because Windows resolves `localhost` to either loopback).
  `ALLOWED_ORIGINS` (comma-separated) replaces the list for a staging
  deployment. Only the methods and headers in use are allowed, and
  credentialed requests are not: identity travels in headers, never in a
  cookie. This is defense in depth rather than access control, since a
  non-browser client ignores CORS entirely.
- **Input validation.** The relay checks pin and token shape before any
  work, and caps request bodies at 64 KiB (`413` beyond that). Payloads are
  otherwise opaque to it. Since anyone with the join link can mint a token
  and send any JSON object, the host treats every payload as untrusted. It
  drops what does not decrypt (§4.2), messages from senders it has not seen
  join, and answers for another question. A nickname must be a string; it
  is normalized (NFKC), stripped of invisible and direction-override
  characters and of excess combining marks, cut to 30 characters, and
  numbered if the name is already taken ("Ada (2)"), so nobody can pass as a
  classmate on the projector. An id that has joined cannot rename itself,
  `option_index` must be an integer within the question's options, and the
  roster is capped at 200 players.
- **Accepted risks**, given 25 pupils in one room: anyone who knows the pin
  can open the state stream and mint a player token. Without the link's key
  that yields only ciphertext and messages the host drops, but a determined
  student with the link could still spam the host's inbox. Only creating
  sessions is rate-limited (§7); players are not, since a whole school
  shares one public address.

## 10. Out of scope for v1 (future extensions)

- Storing or managing quizzes in the app: a quiz lives in a file or behind a
  link.
- Randomly generated questions.
- Non-multiple-choice question types (numeric or expression free-entry) and
  CAS-based equivalence checking (e.g. via SymPy).
- Persistent player accounts, cross-session history, streak bonuses.
- Configurable scoring, and scoring by exact answer time. The only speed
  component is the 13/12/11 bonus for the first three correct answers (§5).
- Horizontal scaling (multi-replica fan-out via Redis or Postgres
  LISTEN/NOTIFY).
- Delivery guaranteed *across* a backend restart without client
  involvement. That would need a durable log; the host's snapshots make it
  unnecessary (§4.3).
- Presence/disconnect detection: the host cannot tell a player who left from
  one who is merely slow, and does not try to. The players list only dims
  those with nothing for the latest question played (§4.1).
- Non-idempotent one-shot effects (a countdown sound, a one-time
  animation). Everything broadcast is state, which is what makes repeating
  it harmless.

## 11. Open questions

- `typst.ts` rendering performance in the browser for complex `cetz`
  figures. Heavy diagrams may need a pre-rendered SVG fallback.
- There is no offline or self-hosted fallback for the typst.ts CDN and
  `packages.typst.org` (§9): without them the host screen cannot render.

## 12. Deployment and testing

### 12.1 Deployment

The backend goes first (`uv run fastapi deploy`, with `SERVER_SECRET` set
and the replica maximum pinned to 1), then the frontend to GitHub Pages, in
that order, since deployed pages rely on what the relay does. CI deploys
both when a version tag is pushed and the tests pass. The custom domain is
kept by `frontend/public/CNAME`, which Vite copies into the published
artifact, and it must be in the relay's CORS allowlist (§9), or every
browser request fails at the preflight.

### 12.2 Testing

- **Parser and game logic**: unit tests without I/O (Vitest), e.g. the
  validation errors of §3.2, the phase transitions of §4.1 and the scoring
  of §5.
- **Relay client**: its own Vitest unit tests and type check, run as a CI
  job of their own, with fake streams and timers instead of a relay. The
  codec tests also open envelopes sealed by an earlier release, so pages
  from either side of a deploy keep reading each other.
- **Relay**: integration tests against the FastAPI app (pytest, httpx
  `AsyncClient`). `ASGITransport` buffers the whole response, so an endless
  SSE generator hangs it: stream behavior is tested against the fan-out
  object directly.
- **End to end**: Playwright starts its own backend and preview server and
  plays full games with one host and several player contexts, up to a class
  of ten, in Chromium, Firefox and WebKit. It is the only layer that
  exercises real SSE, and historically the only one that catches reactivity
  and routing bugs.

## Appendix A — Relay framework (use-case independent)

The relay (`message_relay_api.py`) and its client (`message-relay-client/`) are
deliberately generic: nothing below mentions quizzes. This is the
framework-level view the sections above build on. The quiz's players are
the framework's *participants*, and its snapshot is the host's *state*.

### A.1 Roles and messages

- **Host**: receives messages from the participants and broadcasts its
  state to all of them.
- **Participant**: sends messages to the host and receives its broadcasts.

So there are exactly two directions, each a *channel*: participant → host
(`message`), and host → all participants (`state`). All participants are in
the same *physical* location. Sessions are ephemeral: the host creates one,
and participants join through a join link (QR code), or, in an app that does
not encrypt, through the PIN. The host maintains the application state; the
backend stores none (§6.1).

### A.2 Requirements

- Frontend and backend are publicly reachable; players connect over the
  internet.
- Messages are delivered reliably even across network interruptions.
- The backend stays simple, runs locally with minimal dependencies and is
  easy to deploy publicly.
- Class size up to 25 participants (§9).

### A.3 Design decisions

- One backend replica, no database, no server state beyond the live-pin map
  (§6.1). Tokens are HMACs of a server secret and topics are created lazily,
  so a restart needs no recovery endpoint: participants reconnect and the
  next broadcast heals them.
- Reliability by **idempotent state transfer**, not message durability
  (§4.3): the complete state on every change and every 5 s, numbered so a
  late one is dropped; participants re-send until they observe the effect,
  and the host dedupes. No replay log, no `Last-Event-ID`.
- Two SSE endpoints per session: a public state stream and a host-only
  inbox, read via `fetch` so the token travels in a header (§4.2).
- Payloads are opaque JSON. Whether they are encrypted end to end is the
  app's choice, made by the codec it hands the client (§4.2); the relay is
  the same either way. The encrypted codec derives one key per channel.
- Failures are visible: "reconnecting" banners rather than silent healing,
  and pings on quiet streams, so a client can tell a silent sender from a
  dead connection.
- Out of scope: presence detection, rate limiting beyond session creation,
  non-idempotent one-shot effects, replay as a latency optimization (§10).

### A.4 Client package

`message-relay-client/` ships TypeScript source with no build step; the app
that imports it compiles it. It knows nothing about what a state or a
message means: the app hands it a complete state to broadcast, and tells it
which of its messages the latest state does not confirm yet.

| Module | What it does |
|--------|--------------|
| `client.ts` | `createRelayClient({ baseUrl, log })`: the requests and both streams (`streams.ts`), bound to one relay and one log, with the request timeouts |
| `hostConnection.ts` | `openHostConnection`: heartbeat, throttled and numbered broadcasts with one in flight, the inbox, connection status (§4.3) |
| `participantConnection.ts` | `openParticipantConnection`: reads the state, drops out-of-date ones, re-sends until confirmed, tells a quiet host from a dead connection (§4.3) |
| `codec.ts` | `plainCodec`, or `encryptedCodec(key, pin)` with one AES-GCM key per channel (§4.2) |
| `joinLink.ts` | builds and reads the join link, and moves its key out of the address (§4.2) |
| `tabLock.ts` | `acquireTabLock`: only one tab hosts a session (§4.3) |

The wire format, keys included, is a contract with every page still open
on an older version, so changes to it stay backward compatible.
