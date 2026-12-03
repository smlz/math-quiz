<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import {
  encryptedCodec,
  IDLE_PARTICIPANT,
  openParticipantConnection,
  takeJoinLink,
  type ParticipantConnection,
  type ParticipantStatus,
} from "message-relay-client";
import { relay } from "../api/relay";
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
import {
  pointsForReveal,
  rankForScore,
  revealOutcome,
  type PlayerMessage,
  type RevealOutcome,
  type SessionSnapshot,
} from "../quiz/contract";
import AppFooter from "./AppFooter.vue";
import DebugExport from "./DebugExport.vue";
import PlayerAnswerGrid from "./PlayerAnswerGrid.vue";
import PlayerJoin from "./PlayerJoin.vue";
import PlayerQuestion from "./PlayerQuestion.vue";

// "resuming": back after a reload, with no snapshot yet to say what is going on.
type Status = "join" | "resuming" | "lobby" | "question" | "reveal" | "leaderboard" | "finished";

/** Sent with every join from this page load, so that the host can tell the
 * device coming back from a join merely repeated (see PlayerMessage). */
const VISIT = Math.floor(Math.random() * 2 ** 31);

startDebugLog("player");

// The join link this page was opened with. Its key leaves the address at once
// and stays in storage until the quiz ends; the pin stays, to find it there.
const joinedWith = takeJoinLink({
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
addDebugSecret(joinedWith.key);
debugLog("join link", { pin: joinedWith.pin ?? "-", key: joinedWith.keyFrom ?? "-" });

const status = ref<Status>("join");
// The connection to the relay while this page takes part in a quiz: it reads
// the snapshots and re-sends every message until a snapshot confirms it.
let connection: ParticipantConnection<PlayerMessage> | null = null;
// How that connection is doing. A snapshot that could not be decrypted means
// the key in the join link is not this quiz's.
const connectionStatus = ref<ParticipantStatus>({ ...IDLE_PARTICIPANT });
const banner = computed(() => {
  const { stream, unreadable, overdue } = connectionStatus.value;
  return stream !== "open" ? "connection" : unreadable ? "link" : overdue;
});
const pin = ref<string | null>(null);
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
// the join link have been opened again.
const result = joinedWith.pin ? loadResult(joinedWith.pin) : null;
if (result) {
  debugLog("final result restored", { pin: joinedWith.pin });
  clearSessionKey(joinedWith.pin!);
  nickname.value = result.nickname;
  myScore.value = result.score;
  myRank.value = result.rank;
  status.value = "finished";
}

watch(banner, (reason) => debugLog(reason ? "banner shown" : "banner hidden", reason ? { reason } : undefined));
watch(joinAcknowledged, (acked) => {
  if (acked) debugLog("join confirmed", { after: sinceSent("join") });
});
watch(answerAcknowledged, (acked) => {
  if (acked) debugLog("answer confirmed", { q: currentQuestionIndex.value, after: sinceSent("answer") });
});

function sinceSent(kind: PlayerMessage["type"]): string {
  const sentAt = connection?.sentAt(kind) ?? 0;
  return sentAt ? `${Date.now() - sentAt}ms` : "-";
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
 * the wait for the next. The connection passes on only one newer than the last: an
 * old one would flip this screen back and forth between phases, and an old
 * question would even wipe out the answer already given to the current one. */
function handleSnapshot(snapshot: SessionSnapshot) {
  const me = playerId.value;
  if (!me) return;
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
      // question (see `unconfirmed`) stops being re-sent here.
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

/** What the host has not confirmed yet, for the connection to re-send. The two
 * are independent: during a question a snapshot only lists who has answered,
 * so a join made (or repeated after a reload) in that phase stays unconfirmed
 * until the answer itself lands. */
function unconfirmed(): PlayerMessage[] {
  const messages: PlayerMessage[] = [];
  if (!joinAcknowledged.value && nickname.value) {
    messages.push({ type: "join", nickname: nickname.value, visit: VISIT });
  }
  if (
    status.value === "question" &&
    selectedIndex.value !== null &&
    !answerAcknowledged.value &&
    currentQuestionIndex.value !== null
  ) {
    messages.push({
      type: "answer",
      question_index: currentQuestionIndex.value,
      option_index: selectedIndex.value,
    });
  }
  return messages;
}

// The stopped connection is kept until the next one replaces it: what it says about
// when it last sent goes into the log lines that follow.
function teardown() {
  connection?.stop();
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
  connectionStatus.value = { ...IDLE_PARTICIPANT };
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

  // Nothing has been sent under this identity yet, so the join goes out now.
  connection = openParticipantConnection<SessionSnapshot, PlayerMessage>({
    client: relay,
    pin: session.pin,
    player: { playerId: session.playerId, playerToken: session.playerToken },
    // PlayerJoin only joins with the join link's key.
    codec: encryptedCodec(joinedWith.key!, session.pin),
    onState: handleSnapshot,
    onStatus: (next) => (connectionStatus.value = next),
    unconfirmed,
    describeState: (snapshot) => ({ phase: snapshot.phase, q: snapshot.question_index }),
    // The nickname stays out of the log, see debugLog.ts.
    describeMessage: (message) => (message.type === "join" ? { type: "join" } : { ...message }),
  });
}

async function answer(optionIndex: number) {
  if (!pin.value || !playerToken.value || currentQuestionIndex.value === null) return;
  if (selectedIndex.value !== null) return;
  selectedIndex.value = optionIndex;
  answeredQuestionIndex.value = currentQuestionIndex.value;
  persist();
  try {
    await connection?.send({
      type: "answer",
      question_index: currentQuestionIndex.value,
      option_index: optionIndex,
    });
  } catch {
    // The connection keeps re-sending until a snapshot confirms it arrived.
  }
}

onUnmounted(teardown);
</script>

<template>
  <div class="player-app">
    <template v-if="status === 'join'">
      <PlayerJoin :pin="joinedWith.pin" :session-key="joinedWith.key" :notice="joinNotice" @joined="onJoined" />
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
