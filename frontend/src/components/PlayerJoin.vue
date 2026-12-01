<script setup lang="ts">
import { onMounted, ref } from "vue";
import { joinSession } from "../api/quizClient";
import { debugLog } from "../debug/debugLog";
import {
  loadNickname,
  loadPlayerSession,
  saveNickname,
  savePlayerSession,
  type StoredPlayerSession,
} from "../api/storedSession";

// The only way in is the join link, from the lobby's QR code or sent by the
// teacher: it carries the key the quiz is encrypted with, far too long to
// type. PlayerApp has taken both out of the address (joinLink.ts).
const { pin, sessionKey } = defineProps<{
  pin: string | null;
  sessionKey: string | null;
  /** Shown above the form, e.g. after the host removed this player. */
  notice?: string;
}>();

// With neither, the page was opened as it is: by a teacher, perhaps. With only
// one, the link has lost part of itself on the way.
const linkProblem =
  pin !== null && sessionKey !== null ? null : pin === null && sessionKey === null ? "none" : "incomplete";
const nickname = ref(loadNickname());
const error = ref("");
const joining = ref(false);
const reconnecting = ref(false);

/** `resumed`: an earlier player came back, so the quiz may be anywhere by now. */
const emit = defineEmits<{ joined: [session: StoredPlayerSession, resumed: boolean] }>();

/** The player this device already is in the linked quiz. One left over from
 * an earlier quiz on the same pin is gone by now: storing the new key dropped
 * it (PlayerApp). */
function storedPlayer(): StoredPlayerSession | null {
  return pin !== null && sessionKey !== null ? loadPlayerSession(pin) : null;
}

async function join() {
  if (pin === null || sessionKey === null) return;
  error.value = "";
  const trimmedNickname = nickname.value.trim();
  if (!trimmedNickname) {
    error.value = "Gib einen Nickname ein";
    return;
  }

  // Another tab on the same link may have joined meanwhile. Joining again
  // would add a second player and leave the first one's points behind, so
  // that player comes back instead -- under the name the host already knows.
  const stored = storedPlayer();
  if (stored) {
    debugLog("join form resumes the stored player", { pin, player: stored.playerId });
    emit("joined", stored, true);
    return;
  }

  joining.value = true;
  try {
    // Minting an identity is anonymous; the nickname reaches the host as an
    // ordinary message, retried by PlayerApp until the roster confirms it.
    const { playerId, playerToken } = await joinSession(pin);
    debugLog("join form creates a new player", { pin, player: playerId });
    saveNickname(trimmedNickname);
    const session: StoredPlayerSession = {
      pin,
      playerId,
      playerToken,
      nickname: trimmedNickname,
      selectedIndex: null,
      answeredQuestionIndex: null,
    };
    savePlayerSession(session);
    emit("joined", session, false);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    joining.value = false;
  }
}

// A stored token means this device already belongs to a player in this quiz.
// Tokens are signed rather than stored server-side, so resuming needs no
// request at all -- and re-joining would only create a duplicate player.
//
// Anything else always waits for a tap, even with a nickname from an earlier
// quiz already filled in: joining on load would let any join link, from
// anyone, hand this device's nickname to whatever session it names.
onMounted(() => {
  const stored = storedPlayer();
  if (stored) {
    debugLog("link resumes the stored player", { pin: stored.pin, player: stored.playerId });
    reconnecting.value = true;
    emit("joined", stored, true);
  }
});
</script>

<template>
  <p v-if="reconnecting" class="player-join__reconnecting">Verbinde wieder…</p>

  <section v-else-if="linkProblem" class="player-join">
    <h2>Einem Quiz beitreten</h2>
    <p v-if="linkProblem === 'incomplete'" class="player-join__notice">
      Dieser Link ist unvollständig. Öffne den Link deiner Lehrperson noch einmal, oder scanne den QR-Code.
    </p>
    <p v-else>Scanne den QR-Code am Beamer, oder öffne den Link, den deine Lehrperson geteilt hat.</p>
    <a v-if="linkProblem === 'none'" class="player-join__create" href="/create">Eigenes Quiz erstellen</a>
  </section>

  <form v-else class="player-join" @submit.prevent="join()">
    <h2>Einem Quiz beitreten</h2>
    <p v-if="notice" class="player-join__notice">{{ notice }}</p>
    <label>
      Nickname
      <input v-model="nickname" maxlength="30" placeholder="Dein Name" />
    </label>
    <p v-if="error" class="player-join__error">{{ error }}</p>
    <button type="submit" :disabled="joining">{{ joining ? "Trete bei…" : "Beitreten" }}</button>
  </form>
</template>

<style scoped>
.player-join {
  max-width: 320px;
  margin: 3rem auto;
  display: grid;
  gap: 1rem;
  text-align: left;
}
.player-join label {
  display: grid;
  gap: 0.25rem;
  font-weight: 600;
}
.player-join input {
  font-size: 1.1rem;
  padding: 0.5rem;
  box-sizing: border-box;
}
.player-join__notice {
  margin: 0;
  padding: 0.6rem 0.8rem;
  background: #fff4e5;
  border-radius: 6px;
}
.player-join__error {
  color: #b00020;
}
.player-join__create {
  justify-self: center;
  font-size: 0.9rem;
}
.player-join__reconnecting {
  margin: 3rem auto;
  font-weight: 600;
}
</style>
