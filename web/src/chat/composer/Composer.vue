<script setup lang="ts">
/**
 * The message box. While a turn runs, the arrow is Stop until something is
 * typed; then it becomes a Steer button that injects the text at the next safe
 * point (Enter steers too, Alt+Enter holds it for later). A llama.cpp endpoint
 * that is reasoning or running a tool call gets a Skip to answer button beside
 * it. Staged files sit inside the box, above the text, so what goes with the
 * message is read with it.
 */
import { useAssistant } from '../../stores/assistant.ts';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { canSkipToAnswer } from '../../model/turn_model.ts';
import { useChat } from '../../stores/chat.ts';
import { useUi } from '../../stores/ui.ts';
import { useAttachments } from '../../stores/attachments.ts';
import Icon from '../../ui/Icon.vue';
import QueueBar from './QueueBar.vue';
import ReplyBar from '../assistant/ReplyBar.vue';
import AttachmentTray from './AttachmentTray.vue';
import ComposerBar from './ComposerBar.vue';
const assistants = useAssistant();

const chat = useChat();
const ui = useUi();

const input = ref<HTMLTextAreaElement>();
const bar = ref<InstanceType<typeof ComposerBar>>();
const skipBusy = ref(false);

const attachments = useAttachments();

const stop = computed(() => chat.busy && !chat.draft.trim());
const steering = computed(() => chat.busy && Boolean(chat.draft.trim()));
// Nothing typed and nothing attached: the arrow has nothing to send, and says so by greying out.
const nothing = computed(() => !chat.busy && !chat.draft.trim() && !attachments.pending.length);
const sendLabel = computed(() => (stop.value ? 'Stop' : steering.value ? 'Steer the current turn' : 'Send'));
const skipAvailable = computed(() => canSkipToAnswer(chat.model, chat.busy));
const skipEntering = ref(false);
let skipEnteringTimer: ReturnType<typeof setTimeout> | undefined;
// The skip button widens into the bar over 700ms. During that shift both it
// and the context dial are inert, so a click aimed at where the dial was
// cannot land on the newly appeared button.
watch(skipAvailable, (now, before) => {
  if (now && !before) {
    skipEntering.value = true;
    clearTimeout(skipEnteringTimer);
    skipEnteringTimer = setTimeout(() => { skipEntering.value = false; skipEnteringTimer = undefined; }, 700);
  } else if (!now) {
    skipEntering.value = false;
    if (skipEnteringTimer) { clearTimeout(skipEnteringTimer); skipEnteringTimer = undefined; }
  }
}, { immediate: true });
onBeforeUnmount(() => { if (skipEnteringTimer) clearTimeout(skipEnteringTimer); });

function autosize() {
  const el = input.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 190)}px`;
}
watch(() => chat.draft, () => nextTick(autosize));
watch(() => chat.focusTick, () => { if (!ui.narrow) nextTick(() => input.value?.focus()); });
// Choosing Reply on a message means writing one now.
watch(() => chat.replyTo, (r) => { if (r) nextTick(() => input.value?.focus()); });

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (chat.uploading && !e.altKey) return;
  if (e.altKey && chat.busy) chat.holdInput();
  else chat.send();
}

async function skipReasoning() {
  if (skipBusy.value) return;
  skipBusy.value = true;
  try { await chat.skipReasoning(); } finally { skipBusy.value = false; }
}

onMounted(() => { if (!ui.narrow) input.value?.focus(); });
</script>

<template>
  <form id="form" class="composer" @submit.prevent="chat.send()" @dragover.prevent @dragenter.prevent @drop.prevent="bar?.stageAll($event.dataTransfer?.files)">
    <ReplyBar />
    <QueueBar />
    <AttachmentTray />
    <textarea id="input" ref="input" v-model="chat.draft" class="composer-input" rows="1" aria-label="Message"
              :placeholder="chat.busy ? 'Add a message to this turn…' : chat.messenger ? `Message ${assistants.name}…` : 'Ask anything…'" @keydown="onKey" @paste="bar?.onPaste($event)" />
    <ComposerBar ref="bar" :centred="chat.empty" :skip-entering="skipEntering">
      <button v-if="skipAvailable" type="button" class="composer-skip" :disabled="skipBusy"
              aria-label="Skip to answer" title="Skip tools and reasoning — answer now" @click="skipReasoning">
        <Icon name="skip" />
      </button>
      <button id="send" class="primary composer-send" type="submit" :class="{ stop, steer: steering }" :disabled="nothing" :aria-label="sendLabel"
              :title="steering ? 'Steer the current turn (Alt+Enter: hold for later)' : ''">
        <Icon :name="stop ? 'stop' : 'send'" />
        <span v-if="steering" class="send-label">Steer</span>
      </button>
    </ComposerBar>
  </form>
</template>
