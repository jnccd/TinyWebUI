<script setup lang="ts">
import type { DocumentTextReply } from '../../../../shared/api.ts';
/**
 * Images and files, opened over the app rather than in a new tab. An image
 * shows full size; a PDF in the browser's own viewer, framed; Markdown
 * rendered; an HTML output in a sandbox with its source a click away and an
 * opt-in for scripts and external resources; anything else as the text
 * extracted from it (what the model reads), with the original a Download
 * away. Arrow keys step through the other files it was opened with.
 */
import { computed, ref, watch } from 'vue';
import { api } from '../../core/api.ts';
import { useViewer, isPictureMime, outputUrl, outputPreviewUrl } from '../../stores/viewer.ts';
import Icon from '../../ui/Icon.vue';
import Modal from '../../ui/Modal.vue';
import Markdown from '../Markdown.vue';

const viewer = useViewer();
const item = computed(() => viewer.current!);
const ext = computed(() => /\.[^.]+$/.exec(item.value.name.toLowerCase())?.[0] ?? '');

// A created HTML page opens as a sandboxed preview; Source shows the same
// bytes the model wrote, for when the page needs debugging.
const html = computed(() => item.value.kind === 'output' && item.value.mime.toLowerCase().startsWith('text/html'));
const showSource = ref(false);
const allowScripts = ref(false);
const preview = computed(() => item.value.kind === 'output' ? outputPreviewUrl(item.value.id, allowScripts.value) : '');

/** How the current item is drawn. */
const mode = computed<'image' | 'pdf' | 'html' | 'markdown' | 'text'>(() => {
  const it = item.value;
  if (it.kind === 'image') return 'image';
  if (it.kind === 'output' && isPictureMime(it.mime)) return 'image';
  if (html.value && !showSource.value) return 'html';
  if (it.kind === 'document' && ext.value === '.pdf') return 'pdf';
  return ext.value === '.md' || ext.value === '.markdown' ? 'markdown' : 'text';
});
// Formats whose text is the file itself; for the rest (Word, Excel, ...) it is what was extracted from it.
const PLAIN = new Set(['', '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.xml', '.yaml', '.yml', '.html', '.htm']);
const extracted = computed(() => item.value.kind === 'document' && mode.value === 'text' && !PLAIN.has(ext.value));

const original = computed(() => (item.value.kind === 'document' ? `/api/documents/${encodeURIComponent(item.value.id)}/original` : ''));
const download = computed(() => {
  const it = item.value;
  if (it.kind === 'image') return it.src;
  if (it.kind === 'output') return outputUrl(it.id, true);
  return original.value;
});
const picture = computed(() => {
  const it = item.value;
  return it.kind === 'image' ? it.src : it.kind === 'output' ? outputUrl(it.id) : '';
});

// A document's text is fetched when it is the one shown, and only then.
const text = ref('');
const error = ref('');
const loading = ref(false);
let request = 0;
watch(item, async (it) => {
  error.value = '';
  showSource.value = false;
  allowScripts.value = false;
  text.value = it.kind === 'text' ? it.text : '';
  if ((it.kind !== 'document' && it.kind !== 'output') || mode.value === 'pdf' || mode.value === 'image') return;
  const mine = ++request;
  loading.value = true;
  try {
    let content: string;
    if (it.kind === 'output') {
      content = await api.text(outputUrl(it.id)).catch((err) => {
        throw err.status === 404 ? new Error('it is no longer there') : err;
      });
    } else {
      content = String((await api.get<DocumentTextReply>(`/api/documents/${encodeURIComponent(it.id)}`)).content ?? '');
    }
    if (mine === request) text.value = content;
  } catch (err) {
    if (mine === request) error.value = `Couldn't open ${it.name}: ${err.message}`;
  } finally {
    if (mine === request) loading.value = false;
  }
}, { immediate: true });

function onKey(e: KeyboardEvent) {
  if (e.key === 'ArrowLeft') { e.preventDefault(); viewer.step(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); viewer.step(1); }
}
</script>

<template>
  <Modal labelledby="viewerTitle" class="viewer" @close="viewer.close()">
    <div class="viewer-frame" tabindex="-1" @keydown="onKey">
      <header class="viewer-head">
        <Icon :name="item.kind === 'image' ? 'image' : 'doc'" />
        <h2 id="viewerTitle" :title="item.name">{{ item.name }}</h2>
        <span v-if="viewer.items.length > 1" class="viewer-count">{{ viewer.index + 1 }} of {{ viewer.items.length }}</span>
        <div v-if="html" class="viewer-tabs" role="group" aria-label="HTML view">
          <button type="button" :aria-pressed="!showSource" title="Preview the page" @click="showSource = false">Preview</button>
          <button type="button" :aria-pressed="showSource" title="Show the HTML source" @click="showSource = true">Source</button>
        </div>
        <a v-if="download" class="btn viewer-download" :href="download" :download="item.name">Download</a>
        <button type="button" class="icon-btn" aria-label="Close" title="Close (Esc)" @click="viewer.close()"><Icon name="x" /></button>
      </header>
      <div class="viewer-body" :class="`is-${mode}`">
        <img v-if="mode === 'image'" :src="picture" :alt="item.name">
        <iframe v-else-if="mode === 'pdf'" :src="original" :title="item.name" />
        <template v-else-if="mode === 'html'">
          <div class="viewer-html-bar">
            <p class="viewer-note">
              {{ allowScripts
                ? 'Sandboxed preview. Scripts and external resources are allowed; the page still has no access to TinyWebUI’s page or storage.'
                : 'Sandboxed preview. Scripts and external resources are blocked; Download opens the full page.' }}
            </p>
            <label class="viewer-allow" title="Run the page’s scripts and load remote assets. It still runs in a sandbox without access to TinyWebUI.">
              <input v-model="allowScripts" type="checkbox">
              <span>Allow scripts and external resources</span>
            </label>
          </div>
          <!-- Recreate the frame when the sandbox changes: changing src before
               the sandbox attribute would load the new page under the old flags. -->
          <iframe :key="allowScripts ? 'allow-scripts' : 'safe'" :src="preview" :title="`${item.name} preview`" :sandbox="allowScripts ? 'allow-scripts' : ''" referrerpolicy="no-referrer" />
        </template>
        <p v-else-if="error" class="viewer-msg" role="alert">{{ error }}</p>
        <p v-else-if="loading" class="viewer-msg">Loading…</p>
        <template v-else>
          <p v-if="extracted" class="viewer-note">The text taken from this file, as the model reads it. Download it to see it as it was.</p>
          <div v-if="mode === 'markdown'" class="viewer-doc"><Markdown :text="text" /></div>
          <pre v-else class="viewer-text">{{ text }}</pre>
        </template>
      </div>
      <template v-if="viewer.items.length > 1">
        <button type="button" class="viewer-nav prev" aria-label="Previous file" title="Previous (←)" @click="viewer.step(-1)"><Icon name="chevronLeft" /></button>
        <button type="button" class="viewer-nav next" aria-label="Next file" title="Next (→)" @click="viewer.step(1)"><Icon name="chevronRight" /></button>
      </template>
    </div>
  </Modal>
</template>
