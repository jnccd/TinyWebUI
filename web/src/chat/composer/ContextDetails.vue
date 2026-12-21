<script setup lang="ts">
/** The context gauge's panel: what filled the window, what is left, and how fast this chat ran. */
import { computed } from 'vue';
import { inputTokens, outputTokens } from '../../../../shared/usage.ts';
import { useChat } from '../../stores/chat.ts';
import { useSession } from '../../stores/session.ts';
import { compactTokens, contextUsage, seconds, tokensPerSecond, wholeTokens } from '../context_usage.ts';

const chat = useChat();
const session = useSession();
const usage = computed(() => contextUsage(chat.model, session.me.modelContextWindow ?? null));

const SYSTEM = new Set(['operator', 'harness', 'mcp_instructions', 'checkpoint', 'system_other']);
const MESSAGES = new Set(['user_messages', 'assistant_history', 'tool_results', 'tool_history', 'reasoning_history', 'image_allowance', 'attachments_other']);
const COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)', 'var(--chart-7)', 'var(--chart-8)'];

type Row = { key: string, label: string, tokens: number, color: string | null };

const rows = computed<Row[]>(() => {
  const u = usage.value;
  const last = u.last;
  if (!last) return [];
  const prompt = inputTokens(last) ?? 0;
  const output = outputTokens(last) ?? 0;
  const groups: { key: string, label: string, tokens: number }[] = [];
  let messages = 0;
  let system = 0;
  let other = 0;
  const tools = new Map<string, number>();
  const attribution = last.attribution;
  const input = attribution && typeof attribution === 'object' ? (attribution as any).input : null;
  const buckets = Array.isArray(input?.buckets) ? input.buckets : [];
  for (const b of buckets) {
    const category = String(b?.category || '');
    const tokens = Number(b?.tokens);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;
    if (category === 'tool_schemas') {
      const key = String(b?.capability || 'tools');
      tools.set(key, (tools.get(key) || 0) + tokens);
    } else if (SYSTEM.has(category)) system += tokens;
    else if (MESSAGES.has(category)) messages += tokens;
    else other += tokens;
  }
  if (messages) groups.push({ key: 'messages', label: 'Messages', tokens: messages });
  if (system) groups.push({ key: 'system', label: 'System prompt', tokens: system });
  for (const [name, tokens] of tools) groups.push({
    key: `tool:${name}`, label: name === 'built-ins' ? 'Built-in tools' : `${name} tools`, tokens
  });
  if (other) groups.push({ key: 'other', label: 'Other', tokens: other });
  if (!groups.length && prompt) groups.push({ key: 'prompt', label: 'Prompt', tokens: prompt });

  // The attribution figures are character estimates; scale them to the
  // provider's real prompt count so the gauge's parts add up to what was used.
  const estimated = groups.reduce((n, g) => n + g.tokens, 0);
  if (estimated > 0 && prompt > 0) {
    const scale = prompt / estimated;
    for (const g of groups) g.tokens = Math.max(0, Math.round(g.tokens * scale));
    const delta = prompt - groups.reduce((n, g) => n + g.tokens, 0);
    const largest = groups.reduce((best, g, i) => (g.tokens > groups[best].tokens ? i : best), 0);
    if (delta && groups[largest]) groups[largest].tokens = Math.max(0, groups[largest].tokens + delta);
  }

  const out: Row[] = groups.map((g, i) => ({ ...g, color: COLORS[i % COLORS.length] }));
  if (output) out.push({ key: 'generated', label: 'Generated', tokens: output, color: COLORS[out.length % COLORS.length] });
  if (u.window) {
    const free = Math.max(0, u.window - u.used);
    if (free) out.push({ key: 'free', label: 'Free space', tokens: free, color: null });
  }
  return out;
});

const rowPercent = (n: number) => usage.value.window ? `${((n / usage.value.window) * 100).toFixed(1)}%` : '';
const hasSpeeds = computed(() => Boolean(usage.value.timing.prefillTps || usage.value.timing.decodeTps));
const last = computed(() => usage.value.lastTiming);
const average = computed(() => usage.value.timing);
</script>

<template>
  <div class="ctx-panel">
    <div class="ctx-title">
      <strong>Context</strong>
      <span class="usage">{{ usage.window ? `${compactTokens(usage.used)} / ${compactTokens(usage.window)}` : 'unknown window' }}</span>
    </div>
    <template v-if="usage.window">
      <div class="ctx-used">
        <span><strong>{{ usage.percent ?? 0 }}%</strong> used</span>
        <span><strong>{{ compactTokens(usage.remaining) }}</strong> remaining</span>
      </div>
      <div class="ctx-bar" role="img" :aria-label="`${usage.percent ?? 0}% of the context window used`">
        <span :style="{ width: `${Math.min(100, usage.percent ?? 0)}%` }" />
      </div>
    </template>
    <ol v-if="rows.length" class="ctx-rows">
      <li v-for="row in rows" :key="row.key">
        <span class="ctx-dot" :style="row.color ? { background: row.color } : undefined" aria-hidden="true" />
        <span class="ctx-label">{{ row.label }}</span>
        <span class="ctx-count">{{ wholeTokens(row.tokens) }}</span>
        <span class="ctx-pct">{{ rowPercent(row.tokens) }}</span>
      </li>
    </ol>
    <p v-else class="usage">No request yet. The first reply fills this in.</p>

    <div v-if="last.ok || hasSpeeds" class="ctx-speeds">
      <div v-if="last.ok" class="ctx-speed-head">Last round</div>
      <div v-if="last.ok && last.prefillTps" class="ctx-speed">
        <span>Prompt reading</span>
        <strong>{{ last.prefillTokens ? `${wholeTokens(last.prefillTokens)} tok` : '' }}{{ last.prefillMs ? ` · ${seconds(last.prefillMs)}` : '' }} · {{ tokensPerSecond(last.prefillTps) }} tk/s</strong>
      </div>
      <div v-if="last.ok && last.decodeTps" class="ctx-speed">
        <span>Generation</span>
        <strong>{{ last.decodeTokens ? `${wholeTokens(last.decodeTokens)} tok` : '' }}{{ last.decodeMs ? ` · ${seconds(last.decodeMs)}` : '' }} · {{ tokensPerSecond(last.decodeTps) }} tk/s</strong>
      </div>
      <template v-if="hasSpeeds">
        <div class="ctx-speed-head">Across this chat</div>
        <div v-if="average.prefillTps" class="ctx-speed"><span>Average prefill speed</span><strong>{{ tokensPerSecond(average.prefillTps) }} tk/s</strong></div>
        <div v-if="average.decodeTps" class="ctx-speed"><span>Average decode speed</span><strong>{{ tokensPerSecond(average.decodeTps) }} tk/s</strong></div>
      </template>
    </div>
  </div>
</template>
