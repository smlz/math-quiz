<script setup lang="ts">
import { onUnmounted, ref, watch } from "vue";
import QRCode from "qrcode";
import { debugLog } from "../debug/debugLog";
import SoundToggle from "./SoundToggle.vue";

const props = defineProps<{
  /** The only way to join (joinLink, message-relay-client): it carries the session key. */
  joinUrl: string;
  players: { player_id: string; nickname: string }[];
}>();

defineEmits<{ start: []; end: []; remove: [playerId: string] }>();

const qrDataUrl = ref("");
const copied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

watch(
  () => props.joinUrl,
  async (url) => {
    qrDataUrl.value = await QRCode.toDataURL(url, { width: 360 });
  },
  { immediate: true },
);

/** For pupils who cannot scan the code, e.g. on a laptop: the teacher sends
 * them the link by e-mail or chat. It is never shown on the projector, which
 * would gain nothing over the QR code. */
async function copyLink() {
  try {
    await navigator.clipboard.writeText(props.joinUrl);
    debugLog("join link copied");
    copied.value = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied.value = false), 2000);
  } catch {
    // No clipboard here (an older browser, or access refused): the link
    // to copy by hand instead.
    debugLog("join link shown for copying");
    window.prompt("Link zum Beitreten:", props.joinUrl);
  }
}

onUnmounted(() => clearTimeout(copiedTimer));
</script>

<template>
  <section class="host-lobby">
    <h2 class="host-lobby__title">QR-Code scannen, um beizutreten</h2>
    <a class="host-lobby__link" :href="joinUrl" target="_blank" rel="noopener noreferrer">
      <img v-if="qrDataUrl" :src="qrDataUrl" alt="QR-Code zum Beitreten" class="host-lobby__qr" />
    </a>
    <button
      type="button"
      class="host-lobby__copy"
      title="Zum Verschicken, z. B. per E-Mail oder Chat"
      @click="copyLink"
    >
      {{ copied ? "Link kopiert ✓" : "Link kopieren" }}
    </button>
    <p class="host-lobby__count">{{ players.length }} Spieler:innen beigetreten</p>
    <ul class="host-lobby__roster">
      <li v-for="player in players" :key="player.player_id">
        <span class="host-lobby__name">{{ player.nickname }}</span>
        <button
          type="button"
          class="host-lobby__remove"
          :aria-label="`${player.nickname} entfernen`"
          :title="`${player.nickname} entfernen`"
          @click="$emit('remove', player.player_id)"
        >
          ×
        </button>
      </li>
    </ul>
    <button type="button" class="host-lobby__start" :disabled="players.length === 0" @click="$emit('start')">
      Frage starten
    </button>
    <div class="host-lobby__footer">
      <SoundToggle />
      <button type="button" class="host-lobby__end" @click="$emit('end')">Quiz abbrechen</button>
    </div>
  </section>
</template>

<style scoped>
.host-lobby {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  text-align: center;
}
.host-lobby__start {
  width: 100%;
  margin-top: auto;
}
.host-lobby__footer {
  display: flex;
  justify-content: center;
  gap: 1rem;
  margin-top: 0.4rem;
}
.host-lobby__end {
  padding: 0.2rem 0.4rem;
  background: none;
  border: none;
  color: #888;
  font-size: 0.8rem;
  line-height: 1.2;
  text-decoration: underline;
  min-height: 1rem;
}
.host-lobby__title {
  font-size: 2rem;
  margin: 0.5rem 0 0;
}
.host-lobby__link {
  align-self: center;
}
.host-lobby__qr {
  margin: 1rem auto 0.5rem;
  display: block;
}
.host-lobby__copy {
  align-self: center;
  min-height: 0;
  margin-bottom: 1rem;
  padding: 0.4rem 0.9rem;
  font-size: 0.9rem;
}
.host-lobby__count {
  color: #444;
}
.host-lobby__roster {
  list-style: none;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  justify-content: center;
  margin-bottom: 1.5rem;
}
.host-lobby__roster li {
  background: #f0f0f0;
  border-radius: 999px;
  padding: 0.25rem 0.5rem 0.25rem 0.9rem;
}
.host-lobby__remove {
  margin-left: 0.4rem;
  padding: 0 0.3rem;
  min-height: 0;
  background: none;
  border: none;
  color: #999;
  font-size: 1rem;
  line-height: 1;
  cursor: pointer;
  /* Unobtrusive on the projector until the teacher points at it. */
  opacity: 0.4;
}
.host-lobby__remove:hover,
.host-lobby__remove:focus-visible {
  opacity: 1;
  color: #b00020;
}
</style>
