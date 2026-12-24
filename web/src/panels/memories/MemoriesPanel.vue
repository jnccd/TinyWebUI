<script setup lang="ts">
/**
 * Memories: the person's own memory store, shown through the management page
 * its memory server already publishes. TinyContext's view is the source by
 * default, the same one the MCP page shows; here it has a place of its own in
 * settings, under You, and opens without hunting for the server.
 */
import { computed, ref } from 'vue';
import { api } from '../../core/api.ts';
import { FEATURE } from '../../../../shared/features.ts';
import { ASSISTANT_NAME } from '../../../../shared/assistant.ts';
import { PANEL } from '../../stores/panels.ts';
import { useSession } from '../../stores/session.ts';
import { usePanel } from '../usePanel.ts';
import IntegrationView from '../mcp/IntegrationView.vue';
import { findMemoryView, isTinyContext, type MemorySource } from './source.ts';
import type { IntegrationsReply } from '../../../../shared/api.ts';

const session = useSession();
const target = ref<MemorySource | null>(null);
const loading = ref(false);
const error = ref('');
const refresh = ref(0);
let seq = 0;

const sourceTitle = computed(() => target.value?.server.manifest?.title || target.value?.server.name || 'your memory server');
const intro = computed(() => {
  const source = target.value;
  if (!source) return '';
  const what = isTinyContext(source.server)
    ? `What ${ASSISTANT_NAME} remembers about you, kept by ${sourceTitle.value}. Edit or delete a memory here and ${ASSISTANT_NAME} will recall the change.`
    : `The memories kept about you by ${sourceTitle.value}. Edit or delete one here and it changes what is recalled.`;
  return `${what} The same list is on the MCP page.`;
});
const base = computed(() => {
  const source = target.value;
  return source ? `/api/integrations/${encodeURIComponent(source.server.name)}/views/${encodeURIComponent(source.view.id)}` : '';
});
const viewKey = computed(() => {
  const source = target.value;
  return source ? `${source.server.name}/${source.view.id}/${refresh.value}` : '';
});

async function load() {
  const mine = ++seq;
  error.value = '';
  target.value = null;
  if (!session.can(FEATURE.INTEGRATIONS)) {
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const out = await api.get<IntegrationsReply>('/api/integrations');
    if (mine !== seq) return;
    target.value = findMemoryView(out.servers);
    refresh.value++;
  } catch (err) {
    if (mine === seq) error.value = err.message || String(err);
  } finally {
    if (mine === seq) loading.value = false;
  }
}

const { isOpen } = usePanel(PANEL.MEMORIES, { onOpen: load });
</script>

<template>
  <section :id="PANEL.MEMORIES" class="set-panel" :class="{ open: isOpen }" aria-label="Memories">
    <div class="panel-head"><h2>Memories</h2></div>
    <div class="settings-content">
      <p v-if="!session.can(FEATURE.INTEGRATIONS)" class="data-note">Your role cannot open memory management.</p>
      <p v-else-if="error" class="int-error" role="alert">{{ error }}</p>
      <p v-else-if="loading" class="empty">Loading…</p>
      <template v-else-if="target">
        <template v-if="target.view.available">
          <p class="memories-intro">{{ intro }}</p>
          <IntegrationView :key="viewKey" :view="target.view" :base="base" />
        </template>
        <p v-else class="data-note">{{ sourceTitle }} cannot show memories to you. {{ target.view.reason || 'It has no view for the person using it.' }}</p>
      </template>
      <p v-else class="data-note">No per-person memory server with a management page is connected. TinyContext provides one by default when its management page is on.</p>
    </div>
  </section>
</template>
