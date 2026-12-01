<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import {
  isNewerSnapshot,
  pointsForReveal,
  rankForScore,
  revealOutcome,
  sendMessage,
  subscribeToState,
  STALE_AFTER_MS,
  type ConnectionStatus,
  type PlayerMessage,
  type RevealOutcome,
  type SessionSnapshot,
} from "../api/quizClient";
import { takeJoinLink } from "../api/joinLink";
import { encryptedCodec, type PayloadCodec } from "../api/sessionCrypto";
import {
  clearPlayerSession,
  clearSessionKey,
  forgetNickname,
  loadPlayerSession,
  loadResult,
  loadSessionKey,
  savePlayerSession,
  saveResult,
  saveSessionKey,
  type StoredPlayerSession,
} from "../api/storedSession";
import { addDebugSecret, debugLog, setDebugContext, startDebugLog } from "../debug/debugLog";
import AppFooter from "./AppFooter.vue";
import DebugExport from "./DebugExport.vue";
import PlayerAnswerGrid from "./PlayerAnswerGrid.vue";
import PlayerJoin from "./PlayerJoin.vue";
import PlayerQuestion from "./PlayerQuestion.vue";

// "resuming": back after a reload, with no snapshot yet to say what is going on.
type Status = "join" | "resuming" | "lobby" | "question" | "reveal" | "leaderboard" | "finished";

/** How long a sent message may stay unconfirmed before it is sent again,
 * until a snapshot shows it landed. This is the whole of the delivery
 * guarantee. */
const RETRY_MS = 2000;
/** How often `tick` checks. Finer than RETRY_MS so that a re-send follows the
 * send it repeats by about RETRY_MS, whenever that happened: the host confirms
 * a burst of messages with one snapshot up to half a second later, and a
 * re-send that fires before then is wasted. */
const TICK_MS = 500;
/** A gap this long between two ticks means the page was suspended (a locked
 * phone, a backgrounded tab), not that ticks merely ran late. */
const SUSPENDED_AFTER_MS = 4 * TICK_MS;
/** Sent with every join from this page load, so that the host can tell the
 * device coming back from a join merely repeated (see PlayerMessage). */
const VISIT = Math.floor(Math.random() * 2 ** 31);

startDebugLog("player");

// The join link this page was opened with. Its key leaves the address at once
// and stays in storage until the quiz ends; the pin stays, to find it there.
const link = takeJoinLink({
  load: loadSessionKey,
  save(pin, key) {
    // Another quiz has drawn this pin since: a player stored under it belongs
    // to the earlier one, and would only send messages this host cannot read.
    const stale = loadPlayerSession(pin);
    if (stale) {
      debugLog("stored player belongs to another quiz", { pin, player: stale.playerId });
      clearPlayerSession(pin);
    }
    saveSessionKey(pin, key);
  },
});
addDebugSecret(link.key);
debugLog("join link", { pin: link.pin ?? "-", key: link.keyFrom ?? "-" });

const status = ref<Status>("join");
// This device's own connection, as the state stream reports it.
const streamStatus = ref<ConnectionStatus>("open");
// Set by `tick` once snapshots are overdue: "host" while the relay's pings
// still arrive -- the connection works, the host has gone quiet -- and
// "connection" when nothing arrives at all.
const overdue = ref<"host" | "connection" | null>(null);
// The latest snapshot could not be decrypted: the key in the link is not this
// quiz's, which waiting does not mend.
const unreadable = ref(false);
const banner = computed(() =>
  streamStatus.value !== "open" ? "connection" : unreadable.value ? "link" : overdue.value,
);
const pin = ref<string | null>(null);
// What encrypts with the link's key (sessionCrypto.ts).
let codec: PayloadCodec | null = null;
const playerId = ref<string | null>(null);
const playerToken = ref<string | null>(null);
const nickname = ref<string | null>(null);

const currentQuestionIndex = ref<number | null>(null);
const selectedIndex = ref<number | null>(null);
const answeredQuestionIndex = ref<number | null>(null);
const joinAcknowledged = ref(false);
const answerAcknowledged = ref(false);
const lastPoints = ref(0);
const revealResult = ref<RevealOutcome>("none");
const revealCorrectIndex = ref<number | null>(null);
const myScore = ref(0);
const myRank = ref<number | null>(null);
// Explanation for the join form after the host removed us.
const joinNotice = ref<string | undefined>();

// This tab has seen the end of the quiz in its address: a reload comes back to
// the final screen, with nothing left to connect to -- nor to decrypt, should
// the link have been opened again.
const result = link.pin ? loadResult(link.pin) : null;
if (result) {
  debugLog("final result restored", { pin: link.pin });
  clearSessionKey(link.pin!);
  nickname.value = result.nickname;
  myScore.value = result.score;
  myRank.value = result.rank;
  status.value = "finished";
}

let unsubscribe: (() => void) | null = null;
let retryTimer: number | null = null;
let lastSnapshotAt = 0;
let lastPingAt = 0;
let lastTickAt = 0;
// The number of the last snapshot applied. A stalled host connection can
// deliver a backlog of old snapshots all at once, in any order; applying
// them would flip this screen back and forth between phases, and an old
// question would even wipe out the answer already given to the current one.
let lastSeq = 0;
// Per kind of message: a join and an answer can be unconfirmed at the same
// time, and waiting for one must not hold back the other.
const lastSentAt: Record<PlayerMessage["type"], number> = { join: 0, answer: 0 };

watch(banner, (reason) => debugLog(reason ? "banner shown" : "banner hidden", reason ? { reason } : undefined));
watch(joinAcknowledged, (acked) => {
  if (acked) debugLog("join confirmed", { after: sinceSent("join") });
});
watch(answerAcknowledged, (acked) => {
  if (acked) debugLog("answer confirmed", { q: currentQuestionIndex.value, after: sinceSent("answer") });
});

function sinceSent(kind: PlayerMessage["type"]): string {
  return lastSentAt[kind] ? `${Date.now() - lastSentAt[kind]}ms` : "-";
}

// Non-gameplay states (no answer grid) get their content vertically centered,
// except leaderboard, which aligns to the top (bottom stays reserved/empty,
// matching the host's button-anchored-to-bottom layout).
const isCenteredState = computed(() => ["resuming", "lobby", "finished"].includes(status.value));

// "Arrived" only once a snapshot shows that the host has the answer: until
// then it may still be lost, and the reveal would come as a surprise.
const questionInstruction = computed(() =>
  selectedIndex.value === null
    ? "Jetzt antworten!"
    : answerAcknowledged.value
      ? "Antwort angekommen — warte auf Auflösung…"
      : "Antwort wird gesendet …",
);

/** The only thing that drives this screen. Every snapshot is complete, so it
 * is applied from scratch rather than merged -- missing one costs nothing but
 * the wait for the next. */
function handleSnapshot(snapshot: SessionSnapshot) {
  lastSnapshotAt = Date.now();
  overdue.value = null;
  unreadable.value = false;

  const me = playerId.value;
  if (!me) return;
  if (!isNewerSnapshot(snapshot, lastSeq)) {
    debugLog("snapshot ignored", { reason: "out of date", phase: snapshot.phase, q: snapshot.question_index });
    return;
  }
  if (typeof snapshot.seq === "number") lastSeq = snapshot.seq;
  if (snapshot.removed?.includes(me)) {
    debugLog("removed by host");
    leaveAfterRemoval();
    return;
  }
  const listed = snapshot.players.includes(me);
  // Identical repeats (heartbeats) collapse into one line with a count.
  debugLog("snapshot", {
    phase: snapshot.phase,
    q: snapshot.question_index,
    listed,
    players: snapshot.players.length,
    ...(snapshot.scores ? { score: snapshot.scores[me] ?? "-" } : {}),
  });

  if (snapshot.phase === "question" && snapshot.question_index !== currentQuestionIndex.value) {
    currentQuestionIndex.value = snapshot.question_index;
    selectedIndex.value = null;
    answeredQuestionIndex.value = null;
    answerAcknowledged.value = false;
    revealCorrectIndex.value = null;
  }

  switch (snapshot.phase) {
    case "lobby":
      joinAcknowledged.value = listed;
      status.value = "lobby";
      break;
    case "question":
      // During a question the list is who has answered, so being in it also
      // proves the join landed.
      answerAcknowledged.value = listed;
      if (listed) joinAcknowledged.value = true;
      status.value = "question";
      break;
    case "reveal":
      // Only the next answer replaces the pick in storage, so after a reload
      // it may belong to an earlier question: this one was skipped.
      if (answeredQuestionIndex.value !== snapshot.question_index) {
        selectedIndex.value = null;
        answeredQuestionIndex.value = null;
      }
      revealCorrectIndex.value = snapshot.correct_index ?? null;
      // Recomputed from every repeat of the snapshot rather than added up:
      // a repeat, a reload or a missed reveal cannot skew anything.
      lastPoints.value = pointsForReveal(snapshot.players, me);
      revealResult.value = revealOutcome(snapshot, me, selectedIndex.value);
      applyScores(snapshot.scores, me);
      // The totals cover everyone on the host's roster, right or wrong, so
      // having one proves the join landed -- a join left unconfirmed by the
      // question (see `tick`) stops being re-sent here.
      if (snapshot.scores && Object.hasOwn(snapshot.scores, me)) joinAcknowledged.value = true;
      status.value = "reveal";
      break;
    case "leaderboard":
    case "finished": {
      applyScores(snapshot.scores, me);
      if (listed) joinAcknowledged.value = true;
      status.value = snapshot.phase;
      if (snapshot.phase === "finished") {
        // The quiz is over, so neither the reconnect credential nor the key
        // has any further use.
        if (pin.value) {
          clearPlayerSession(pin.value);
          clearSessionKey(pin.value);
        }
        if (pin.value && nickname.value) {
          saveResult(pin.value, { nickname: nickname.value, score: myScore.value, rank: myRank.value });
        }
        debugLog("quiz over", { score: myScore.value, rank: myRank.value });
        teardown();
      }
      break;
    }
  }
}

/** Total and rank are the host's numbers, taken as they come. A snapshot
 * without them (the host ending the quiz early) leaves no rank to show. */
function applyScores(scores: Record<string, number> | undefined, me: string) {
  if (!scores || !Object.hasOwn(scores, me)) {
    myRank.value = null;
    return;
  }
  myScore.value = scores[me];
  myRank.value = rankForScore(Object.values(scores), scores[me]);
}

// The player's own choice is the only state nobody else keeps for us, so it
// has to survive a reload locally.
function persist() {
  if (!pin.value || !playerId.value || !playerToken.value || !nickname.value) return;
  savePlayerSession({
    pin: pin.value,
    playerId: playerId.value,
    playerToken: playerToken.value,
    nickname: nickname.value,
    selectedIndex: selectedIndex.value,
    answeredQuestionIndex: answeredQuestionIndex.value,
  });
}

/** Every message goes out through here, so `tick` knows how long the host has
 * had to confirm the latest one of its kind. */
function send(message: PlayerMessage, retry = false) {
  // The nickname stays out of the log, see debugLog.ts.
  debugLog(retry ? "resend" : "send", message.type === "join" ? { type: "join" } : { ...message });
  lastSentAt[message.type] = Date.now();
  return sendMessage(pin.value!, { playerId: playerId.value!, playerToken: playerToken.value! }, codec!, message);
}

/** Re-sends whatever the host has not confirmed in time, and notices when
 * snapshots stop arriving. */
function tick() {
  if (!pin.value || !playerToken.value) return;
  const now = Date.now();
  // Nothing arrives while the page is suspended, and the stream needs a
  // moment to come back after it. Counting that time as missed snapshots
  // would put up the banner on every return to the tab.
  if (now - lastTickAt > SUSPENDED_AFTER_MS) lastSnapshotAt = now;
  lastTickAt = now;

  // The two are independent: during a question a snapshot only lists who has
  // answered, so a join made (or repeated after a reload) in that phase stays
  // unconfirmed until the answer itself lands.
  if (!joinAcknowledged.value && nickname.value && now - lastSentAt.join >= RETRY_MS) {
    void send({ type: "join", nickname: nickname.value, visit: VISIT }, lastSentAt.join > 0).catch(() => {});
  }
  if (
    status.value === "question" &&
    selectedIndex.value !== null &&
    !answerAcknowledged.value &&
    currentQuestionIndex.value !== null &&
    now - lastSentAt.answer >= RETRY_MS
  ) {
    void send(
      {
        type: "answer",
        question_index: currentQuestionIndex.value,
        option_index: selectedIndex.value,
      },
      true,
    ).catch(() => {});
  }

  if (now - lastSnapshotAt > STALE_AFTER_MS) {
    // Pings prove that this device's connection works, so it is the host
    // that has gone quiet. Saying so keeps pupils from reloading in vain.
    const reason = now - lastPingAt <= STALE_AFTER_MS ? "host" : "connection";
    if (overdue.value === null) debugLog("no snapshot", { for: `${now - lastSnapshotAt}ms` });
    overdue.value = reason;
  }
}

function teardown() {
  unsubscribe?.();
  unsubscribe = null;
  if (retryTimer !== null) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
}

/** The host removed this player, most likely over its nickname. The id is
 * dead for this session, so forget it along with the remembered name and
 * offer the join form again: joining anew mints a fresh id under a new name.
 * The key stays, as the quiz goes on. */
function leaveAfterRemoval() {
  teardown();
  if (pin.value) clearPlayerSession(pin.value);
  forgetNickname();
  joinNotice.value = "Wähle einen anderen Namen, um wieder beizutreten.";

  playerId.value = null;
  playerToken.value = null;
  nickname.value = null;
  currentQuestionIndex.value = null;
  selectedIndex.value = null;
  answeredQuestionIndex.value = null;
  joinAcknowledged.value = false;
  answerAcknowledged.value = false;
  lastPoints.value = 0;
  revealResult.value = "none";
  revealCorrectIndex.value = null;
  myScore.value = 0;
  myRank.value = null;
  overdue.value = null;
  unreadable.value = false;
  streamStatus.value = "open";
  status.value = "join";
}

function onJoined(session: StoredPlayerSession, resumed: boolean) {
  addDebugSecret(session.playerToken);
  setDebugContext({ pin: session.pin, player: session.playerId });
  debugLog("session", {
    pin: session.pin,
    player: session.playerId,
    answered: session.answeredQuestionIndex,
    selected: session.selectedIndex,
  });
  joinNotice.value = undefined;
  pin.value = session.pin;
  // PlayerJoin only joins with the link's key.
  codec = encryptedCodec(link.key!, session.pin);
  playerId.value = session.playerId;
  playerToken.value = session.playerToken;
  nickname.value = session.nickname;
  selectedIndex.value = session.selectedIndex;
  answeredQuestionIndex.value = session.answeredQuestionIndex;
  // Seeded so the first snapshot for the question we already answered is not
  // mistaken for a new one and does not clear the locked-in pick.
  currentQuestionIndex.value = session.answeredQuestionIndex;
  // The relay replays nothing, so the next heartbeat says what is going on.
  // Until then, "wait for the quiz to start" could be wrong by a long way.
  status.value = resumed ? "resuming" : "lobby";
  lastSnapshotAt = lastPingAt = Date.now();
  lastSeq = 0;

  unsubscribe = subscribeToState(session.pin, codec, {
    snapshot: handleSnapshot,
    unreadable: () => (unreadable.value = true),
    status: (state) => {
      // A stream that has just come back gets the full STALE_AFTER_MS for
      // its first snapshot; otherwise `tick` puts the banner straight back up.
      if (state === "open" && streamStatus.value !== "open") lastSnapshotAt = Date.now();
      streamStatus.value = state;
    },
    ping: () => {
      lastPingAt = Date.now();
    },
  });
  retryTimer = window.setInterval(tick, TICK_MS);
  // Nothing has been sent under this identity yet, so the join goes out now.
  lastSentAt.join = lastSentAt.answer = 0;
  tick();
}

async function answer(optionIndex: number) {
  if (!pin.value || !playerToken.value || currentQuestionIndex.value === null) return;
  if (selectedIndex.value !== null) return;
  selectedIndex.value = optionIndex;
  answeredQuestionIndex.value = currentQuestionIndex.value;
  persist();
  try {
    await send({
      type: "answer",
      question_index: currentQuestionIndex.value,
      option_index: optionIndex,
    });
  } catch {
    // `tick` keeps re-sending until a snapshot confirms it arrived.
  }
}

onUnmounted(teardown);
</script>

<template>
  <div class="player-app">
    <template v-if="status === 'join'">
      <PlayerJoin :pin="link.pin" :session-key="link.key" :notice="joinNotice" @joined="onJoined" />
      <AppFooter compact class="player-app__footer" />
    </template>

    <template v-else>
      <header class="player-app__header">
        <p class="player-app__nickname">{{ nickname }}</p>
        <p v-if="banner === 'connection'" class="player-app__reconnecting">
          Verbindung wird wiederhergestellt …
        </p>
        <p v-else-if="banner === 'link'" class="player-app__reconnecting player-app__reconnecting--link">
          Dieser Link passt nicht zum laufenden Quiz. Öffne den Link deiner Lehrperson noch einmal.
        </p>
        <p v-else-if="banner === 'host'" class="player-app__reconnecting player-app__reconnecting--host">
          Die Lehrperson hat gerade keine Verbindung. Bitte warten und die Seite nicht neu laden.
        </p>
      </header>

      <main class="player-app__main" :class="{ 'player-app__main--center': isCenteredState }">
        <div v-if="status === 'resuming'" class="player-app__panel">
          <h2>Verbinde wieder…</h2>
        </div>

        <div v-else-if="status === 'lobby'" class="player-app__panel">
          <h2>Du bist dabei, {{ nickname }}!</h2>
          <p>Warte, bis das Quiz startet…</p>
        </div>

        <template v-else-if="status === 'question'">
          <p class="player-app__instruction">{{ questionInstruction }}</p>
          <PlayerQuestion :selected-index="selectedIndex" @answer="answer" />
        </template>

        <template v-else-if="status === 'reveal'">
          <h2 v-if="revealResult === 'correct'" class="player-app__instruction player-app__reveal-correct">
            Richtig! +{{ lastPoints }} Punkte
          </h2>
          <!-- Not "wrong": the pick may well have been right, and the pupil
               should know that it was the connection that cost the points. -->
          <h2
            v-else-if="revealResult === 'lost'"
            class="player-app__instruction player-app__reveal-wrong player-app__reveal-lost"
          >
            Deine Antwort ist nicht rechtzeitig angekommen. +0 Punkte
          </h2>
          <h2 v-else-if="revealResult === 'none'" class="player-app__instruction player-app__reveal-wrong">
            Keine Antwort. +0 Punkte
          </h2>
          <h2 v-else class="player-app__instruction player-app__reveal-wrong">Falsch. +0 Punkte</h2>
          <p class="player-app__total-score">Gesamtpunktzahl: {{ myScore }}</p>
          <PlayerAnswerGrid
            :selected-index="selectedIndex"
            :correct-index="revealCorrectIndex"
            :disabled="true"
          />
        </template>

        <div v-else-if="status === 'leaderboard'" class="player-app__panel player-app__panel--top">
          <h2>Rangliste</h2>
          <p v-if="myRank">Du bist auf Platz {{ myRank }} mit {{ myScore }} Punkten</p>
        </div>

        <div v-else-if="status === 'finished'" class="player-app__panel">
          <h2>Quiz beendet!</h2>
          <p v-if="myRank">Du hast auf Platz {{ myRank }} mit {{ myScore }} Punkten abgeschlossen</p>
          <DebugExport role="player" class="player-app__debug" />
        </div>
      </main>
    </template>
  </div>
</template>

<style scoped>
.player-app {
  width: 100%;
  height: 100dvh;
  margin: 0;
  padding: 1rem;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  text-align: center;
}
/* Pinned to the bottom edge, like the host's footer. Doubled class to
   outrank AppFooter's own margin regardless of stylesheet order. */
.player-app__footer.player-app__footer {
  margin-top: auto;
  margin-bottom: -1rem;
}
.player-app__header {
  flex: 0 0 auto;
}
.player-app__nickname {
  margin: 0 0 0.5rem;
  font-weight: 700;
  color: #444;
}
.player-app__reconnecting {
  margin: 0 0 0.5rem;
  padding: 0.3rem 0.5rem;
  background: #b8860b;
  color: #fff;
  font-weight: 600;
  border-radius: 4px;
}
.player-app__main {
  flex: 1;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
}
.player-app__main--center {
  justify-content: center;
  align-items: center;
}
.player-app__panel {
  width: 100%;
  max-width: 480px;
  margin: auto;
}
.player-app__panel--top {
  margin: 0 auto;
}
.player-app__instruction {
  margin: 0 0 0.75rem;
  font-size: 1.1rem;
}
.player-app__reveal-correct {
  color: #1a7a1a;
}
.player-app__reveal-wrong {
  color: #c00000;
}
.player-app__debug {
  margin-top: 2rem;
}
.player-app__total-score {
  margin: 0 0 0.75rem;
  color: #444;
}
.player-app__standings {
  list-style: none;
  padding: 0;
  display: grid;
  gap: 0.4rem;
  text-align: left;
}
.player-app__standings li {
  padding: 0.4rem 0.8rem;
  border: 1px solid #eee;
  border-radius: 6px;
}
.player-app__me {
  border-color: #1565c0 !important;
  background: #e3f2fd;
  font-weight: 600;
}
</style>
