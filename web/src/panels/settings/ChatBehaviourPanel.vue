<script setup lang="ts">
/**
 * Chat behaviour: the date the model is told, how long its questions wait, and
 * how compaction trims a long chat or a single tool result. Ordered by how
 * often each is changed: the general settings first, then context compaction
 * and the handling of tool results.
 */
import { computed } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { useSession } from '../../stores/session.ts';
import { PANEL } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';
import { AUTO_TITLE_OPTIONS } from './draft.ts';
import { useSettingsDraft } from './draft_store.ts';
import SettingsHead from './SettingsHead.vue';
import SaveBar from './SaveBar.vue';

const store = useSettingsDraft();
const draft = computed(() => store.draft);
const { locked } = store;
const session = useSession();

// The browser's IANA zones, plus whatever the config holds if the browser
// does not list it, so a saved value is never silently swapped for another.
const zones = computed(() => {
  const all = Intl.supportedValuesOf?.('timeZone') ?? [];
  const current = draft.value?.form.timezone;
  return current && !all.includes(current) ? [...all, current] : all;
});

const { isOpen } = usePanel(PANEL.CHAT, {
  onOpen: store.open,
  onClose: ({ swapping }) => { if (!swapping) useChat().focusTick++; },
  canClose: store.canClose
});
</script>

<template>
  <section :id="PANEL.CHAT" class="set-panel" :class="{ open: isOpen }" aria-label="Chat behaviour">
    <SettingsHead title="Chat behaviour" />
    <div v-if="draft" class="settings-content">
      <section class="set-group">
        <header><h3>General</h3></header>
        <div class="set-grid">
          <div><label for="timezone">Timezone</label>
            <select id="timezone" v-model="draft.form.timezone" :disabled="locked('timezone')"><option value="">Server's timezone</option><option v-for="z in zones" :key="z" :value="z">{{ z }}</option></select>
            <small>Used for the date shared with the model.</small></div>
          <div><label for="askUserTimeoutSeconds">Question timeout (seconds)</label>
            <input id="askUserTimeoutSeconds" v-model="draft.form.askUserTimeoutSeconds" type="number" min="0" max="86400" :disabled="locked('askUserTimeoutSeconds')">
            <small>How long a question from the model waits before it carries on alone. 0 waits until answered. Tool approval is set on the MCP page.{{ session.personal ? ' A role can set its own under People & roles.' : '' }}</small></div>
          <div><label for="progressUpdates">Progress updates</label>
            <select id="progressUpdates" v-model="draft.form.progressUpdates" :disabled="locked('progressUpdates')"><option value="false">In the activity details</option><option value="true">In the conversation</option></select>
            <small>What the model says between tool calls: folded into the activity, or shown between runs with a short progress line every few rounds.</small></div>
          <div v-if="store.admin"><label for="autoTitle">Chat titles</label>
            <select id="autoTitle" v-model="draft.form.autoTitle" :disabled="locked('autoTitle')"><option v-for="[value, label] in AUTO_TITLE_OPTIONS" :key="value" :value="value">{{ label }}</option></select>
            <small>After the first answer names the chat from the whole conversation so far; after every answer refreshes it the same way. The title request sees all your and the assistant's text, shortened to fit when long, and costs one extra request. A manual rename is kept.</small></div>
        </div>
      </section>
      <section class="set-group">
        <header><h3>Context compaction</h3><p>When free context falls below the summary size plus padding, old turns are summarised and removed until the context is at or below the target. Uses the selected model's context window.</p></header>
        <div class="set-grid">
          <div><label for="compactionTargetPercent">Target after compaction (%)</label><input id="compactionTargetPercent" v-model="draft.form.compactionTargetPercent" type="number" min="1" max="99" step="1" :disabled="locked('compactionTargetPercent')"><small>Maximum share of the model's context window to keep, summary included. 33 leaves about two thirds free.</small></div>
          <div><label for="compactionSummaryTokens">Compaction summary size (tokens)</label><input id="compactionSummaryTokens" v-model="draft.form.compactionSummaryTokens" type="number" min="256" step="256" :disabled="locked('compactionSummaryTokens')"><small>Maximum output for the summary; that room is reserved inside the target. A shorter summary leaves extra headroom.</small></div>
          <div><label for="compactionPadding">Compaction padding (tokens)</label><input id="compactionPadding" v-model="draft.form.compactionPadding" type="number" min="0" step="1024" :disabled="locked('compactionPadding')"><small>Free space required beyond the summary size before compaction starts.</small></div>
        </div>
      </section>
      <section class="set-group">
        <header><h3>Tool results</h3><p>A single long tool result can be compacted as it arrives, and expand_context can bring part of it back for the model.</p></header>
        <div class="set-grid">
          <div><label for="toolResultCompactionTokens">Tool result compaction threshold (tokens)</label><input id="toolResultCompactionTokens" v-model="draft.form.toolResultCompactionTokens" type="number" min="0" step="1024" :disabled="locked('toolResultCompactionTokens')"><small>A single tool result above this estimated size is replaced in the model's context by a compacted head/tail digest; the full result stays in the transcript and in expand_context. 0 waits for context pressure.</small></div>
          <div v-if="store.admin"><label for="expandCharBudget">Expand budget (characters)</label><input id="expandCharBudget" v-model="draft.form.expandCharBudget" type="number" min="0" step="1000" :disabled="locked('expandCharBudget')"><small>What one expand_context call may return.</small></div>
        </div>
      </section>
    </div>
    <SaveBar />
  </section>
</template>
