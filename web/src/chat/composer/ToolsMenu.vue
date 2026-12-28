<script setup lang="ts">
/**
 * The composer's Tools menu: which of the tools this chat could use it does
 * use. What is listed is what its model, the person's role and its assistant
 * allow; a switch here takes something out of this one conversation and
 * changes nothing for any other. The servers themselves are the MCP page's.
 */
import { computed, onMounted } from 'vue';
import { FEATURE } from '../../../../shared/features.ts';
import type { ChatToolsReply } from '../../../../shared/api.ts';
import { useSession } from '../../stores/session.ts';
import { useChatTools } from '../../stores/tools.ts';
import Icon from '../../ui/Icon.vue';
import Switch from '../../ui/Switch.vue';

const emit = defineEmits<{ manage: [] }>();
const session = useSession();
const tools = useChatTools();

/** "tinysearch__search_images" as "Search images": the server is the heading above it. */
function words(name: string, server: string | null) {
  const own = server && name.startsWith(`${server}__`) ? name.slice(server.length + 2) : name;
  const text = own.replace(/[_-]+/g, ' ').trim();
  return text ? text[0]!.toUpperCase() + text.slice(1) : name;
}
const hint = (t: { name: string, description: string }) => [t.name, t.description].filter(Boolean).join('\n\n');
type ToolServer = ChatToolsReply['servers'][number];
type ServerGroup = { key: string; label: string; servers: ToolServer[]; file: boolean };
type GroupTool = { name: string; description: string; server: string };
// Servers imported from one extra mcp.json stay together, as one group of that file.
const groups = computed<ServerGroup[]>(() => {
  const out: ServerGroup[] = [];
  const byFile = new Map<string, ServerGroup>();
  for (const s of tools.report?.servers ?? []) {
    if (s.group) {
      let g = byFile.get(s.group.id);
      if (!g) {
        g = { key: `file:${s.group.id}`, label: s.group.label, servers: [], file: true };
        byFile.set(s.group.id, g);
        out.push(g);
      }
      g.servers.push(s);
    } else {
      out.push({ key: `server:${s.name}`, label: s.name, servers: [s], file: false });
    }
  }
  return out;
});
const groupCount = (g: ServerGroup) => g.servers.reduce((n, s) => n + tools.countOn(s.tools, s.name), 0);
const groupTotal = (g: ServerGroup) => g.servers.reduce((n, s) => n + s.tools.length, 0);
const groupTools = (g: ServerGroup): GroupTool[] =>
  g.servers.flatMap((s) => s.tools.map((t) => ({ ...t, server: s.name })));
const groupOn = (g: ServerGroup) => g.servers.some((s) => tools.isServerOn(s.name))
  && groupTools(g).some((t) => tools.isToolOn(t.name));
const groupConnected = (g: ServerGroup) => g.servers.some((s) => s.connected);
async function setGroup(g: ServerGroup, on: boolean) {
  // Turning the file on must also undo a server-level switch, since this one
  // group is the only control the menu shows for its servers.
  if (on) for (const s of g.servers) tools.setServer(s.name, true);
  for (const t of groupTools(g)) tools.setTool(t.name, on);
}
// The store shows the change at once and says so if it could not be kept.
const flip = async (run: () => void) => run();

// Read again whenever it opens: a server may have come up or gone since.
onMounted(() => tools.load());
</script>

<template>
  <div v-if="tools.report" class="pop-label pop-count"><span>Tools in this chat</span><span class="pop-meta">{{ tools.on }} of {{ tools.total }}</span></div>
  <div v-if="tools.error" class="pop-note pop-warn" role="alert">{{ tools.error }}</div>
  <div v-if="tools.report?.modelTools === false" class="pop-note pop-warn">The current model is set to use no tools.</div>
  <div class="pop-scroll">
    <div v-if="!tools.report && !tools.error" class="pop-note">Loading tools…</div>
    <template v-else-if="tools.report">
      <details v-if="tools.report.builtins.length" class="pop-group">
        <summary class="pop-item">
          <span class="pop-name">Built-in tools</span>
          <span class="pop-meta">{{ tools.countOn(tools.report.builtins, null) }}/{{ tools.report.builtins.length }}</span>
        </summary>
        <div class="pop-tools">
          <div v-for="t in tools.report.builtins" :key="t.name" class="pop-tool">
            <span class="pop-tool-name" :title="hint(t)">{{ words(t.name, null) }}</span>
            <Switch :on="tools.isToolOn(t.name)" :label="t.name" :toggle="(next) => flip(() => tools.setTool(t.name, next))" />
          </div>
        </div>
      </details>
      <template v-for="g in groups" :key="g.key">
        <details v-if="g.file" class="pop-group">
          <summary class="pop-item">
            <span class="pop-name">{{ g.label }}</span>
            <span class="pop-meta">{{ groupConnected(g) ? `${groupCount(g)}/${groupTotal(g)}` : 'not connected' }}</span>
            <Switch v-if="groupTools(g).length" :on="groupOn(g)" :label="`Turn every tool from ${g.label} on or off`" :toggle="(next) => flip(() => setGroup(g, next))" />
          </summary>
          <div class="pop-tools">
            <div v-for="t in groupTools(g)" :key="t.name" class="pop-tool">
              <span class="pop-tool-name" :title="hint(t)">{{ words(t.name, t.server) }}</span>
              <Switch :on="tools.isToolOn(t.name)" :label="t.name" :toggle="(next) => flip(() => tools.setTool(t.name, next))" />
            </div>
            <div v-if="!groupTools(g).length" class="pop-note">{{ groupConnected(g) ? 'No tools' : 'Its tools appear here once it is connected.' }}</div>
          </div>
        </details>
        <template v-else>
          <details v-for="s in g.servers" :key="s.name" class="pop-group">
            <summary class="pop-item">
              <span class="pop-name">{{ s.name }}</span>
              <span class="pop-meta">{{ s.connected ? `${tools.countOn(s.tools, s.name)}/${s.tools.length}` : 'not connected' }}</span>
              <Switch :on="tools.isServerOn(s.name)" :label="`${s.name} in this chat`" :toggle="(next) => flip(() => tools.setServer(s.name, next))" />
            </summary>
            <!-- With the server off its tools keep their own switches, for when it is back on. -->
            <div class="pop-tools" :class="{ dim: !tools.isServerOn(s.name) }">
              <div v-for="t in s.tools" :key="t.name" class="pop-tool">
                <span class="pop-tool-name" :title="hint(t)">{{ words(t.name, s.name) }}</span>
                <Switch :on="tools.isToolOn(t.name)" :label="t.name" :toggle="(next) => flip(() => tools.setTool(t.name, next))" />
              </div>
              <div v-if="!s.tools.length" class="pop-note">{{ s.connected ? 'No tools' : 'Its tools appear here once it is connected.' }}</div>
            </div>
          </details>
        </template>
      </template>
    </template>
  </div>
  <div v-if="tools.report?.offForEveryone && session.can(FEATURE.MCP)" class="pop-note">{{ tools.report.offForEveryone }} more {{ tools.report.offForEveryone === 1 ? 'is' : 'are' }} switched off for everyone on the MCP page.</div>
  <div class="pop-feet">
    <button type="button" class="pop-item pop-foot" :disabled="!tools.changed" @click="tools.reset()">Reset to defaults</button>
    <button v-if="session.can(FEATURE.MCP)" type="button" class="pop-item pop-foot" @click="emit('manage')">
      Manage MCP servers<Icon name="chevronRight" size=".875rem" class="pop-foot-go" />
    </button>
  </div>
</template>
