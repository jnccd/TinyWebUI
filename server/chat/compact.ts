import { textMap, EXPAND_CONTEXT } from '../tools/context_tool.ts';
import type { MessageRow } from '../store/messages.ts';
import type { ChatMessage, Content, ToolCall, ToolDef } from '../harness/types.ts';

/**
 * Context compaction.
 *
 * The window belongs to the selected model. When its free space falls below
 * the summary size plus padding, the oldest turns are summarised into a
 * checkpoint and removed from the wire until the prompt (the summary included)
 * is at or below the target share of that window. A long tool-heavy turn can also
 * exceed its opening budget before the next turn starts; its oldest tool
 * results are then replaced by stubs, with the full output kept as artifacts.
 *
 * Two invariants the stubs depend on:
 *
 *  1. Deterministic. A stub is a pure function of the artifact. No model call,
 *     no timestamp, no counter. It is also stored rather than recomputed, so a
 *     later change to this file cannot disturb a frozen prefix.
 *  2. Tool-agnostic. Tool output is an opaque blob from an arbitrary MCP
 *     server. Nothing below may look at a tool's name or know its schema; the
 *     only structure we infer is generic (JSON, XML-ish, or neither).
 */

export const DIGEST_HEAD = 400;
export const DIGEST_TAIL = 200;

/**
 * A one-line shape hint, derived only from generic structure. Gives the model
 * enough to judge whether re-reading is worth an expand_context call, without
 * the stub pretending to summarise content it has not understood.
 */
function outline(text: string) {
  const trimmed = text.trim();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return `json array, ${parsed.length} item(s)`;
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed);
        const shown = keys.slice(0, 12).join(', ');
        return `json object, keys: ${shown}${keys.length > 12 ? `, +${keys.length - 12} more` : ''}`;
      }
    } catch { /* not JSON after all; fall through */ }
  }

  // XML-ish covers a lot of MCP output without committing to a parser.
  const tags = trimmed.match(/<([a-zA-Z][\w:.-]*)(?=[\s/>])/g);
  if (tags && tags.length >= 2) {
    const counts = new Map<string, number>();
    for (const t of tags) {
      const name = t.slice(1);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    // Sorted by count, then name, so the line is stable for identical input.
    const top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([name, n]) => `${name}×${n}`);
    return `tags: ${top.join(', ')}`;
  }

  const lines = trimmed ? trimmed.split('\n').length : 0;
  return `plain text, ${lines} line(s)`;
}

/**
 * Builds the stub that replaces a tool result on the wire. Head and tail are
 * kept verbatim because the ends of a tool result are where the useful framing
 * usually is, and because a verbatim excerpt cannot hallucinate.
 */
export function digest(artifact: { id: string; tool_name?: string | null; content?: string | null },
  { head = DIGEST_HEAD, tail = DIGEST_TAIL } = {}): string {
  const text = artifact.content ?? '';
  const len = text.length;
  const id = artifact.id;
  const name = artifact.tool_name || 'tool';

  if (len <= head + tail) {
    // Nothing to gain; keep it whole rather than emit a stub bigger than its source.
    return text;
  }

  const elided = len - head - tail;
  // Only for prose: a JSON or XML outline already names its own structure, and
  // the model greps those by key or tag rather than paging through them.
  const shape = outline(text);
  const map = shape.startsWith('plain text') ? textMap(text) : '';
  return [
    `[compacted: artifact ${id} · ${name} · ${len.toLocaleString('en-US')} chars · ${shape}]`,
    ...(map ? [map] : []),
    text.slice(0, head),
    `\n… ${elided.toLocaleString('en-US')} chars elided …\n`,
    text.slice(len - tail),
    `[Full output retained. Read it with ${EXPAND_CONTEXT}("${id}", grep=... or offset/limit).]`
  ].join('\n');
}

/** What one image is counted as, in characters of text (about 1.5k tokens). */
export const IMAGE_CHARS = 6000;

/** Rough size of a tool block, so a large MCP toolset isn't mistaken for history. */
export function estimateToolTokens(tools: ToolDef[] = []): number {
  return tools.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0;
}

/** Rough size of the wire payload, for when a provider reports no usage at all. */
export function estimateTokens(wireMessages: { content?: Content; tool_calls?: ToolCall[] }[]): number {
  let chars = 0;
  for (const m of wireMessages) {
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text!.length;
        // Base64 length says nothing about what an image costs; providers bill
        // a tile-based figure in the low thousands of tokens.
        else if (p.type === 'image_url') chars += IMAGE_CHARS;
      }
    }
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.ceil(chars / 4);
}

/**
 * The compaction trigger and the target after it, both in tokens.
 *
 * `currentFixed` includes the checkpoint summary that is in the prompt now;
 * `baseFixed` is the prompt and tools without a summary. The summary is part
 * of the target: after dropping turns, the fixed prompt and messages are kept
 * under `targetPercent% * window - summaryTokens`; adding the new summary (up
 * to `summaryTokens`) leaves the prompt at or below the target share of the window.
 *
 * `scale` is the provider's own prompt count over our estimate from the last
 * request. The estimator is characters/4; a tokenizer can be a third larger,
 * and a target in estimated tokens would then miss the real window. The
 * trigger and target are in real tokens, with estimates scaled to match.
 */
export interface CompactionBudget {
  triggered: boolean;
  /** Prompt target after compaction, summary included. */
  targetTotal: number;
  /** Room left for conversation messages inside that target, in estimate units. */
  targetMessages: number;
}

export function compactionBudget({ window, summaryTokens, padding, targetPercent, currentFixed, baseFixed, messageTokens, pictureTokens = 0, scale = 1 }: {
  window: number; summaryTokens: number; padding: number; targetPercent: number;
  currentFixed: number; baseFixed: number; messageTokens: number; pictureTokens?: number; scale?: number;
}): CompactionBudget {
  const ratio = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const targetTotal = Math.max(0, Math.floor(window * targetPercent / 100));
  const targetMessages = Math.max(0, Math.floor((targetTotal - summaryTokens) / ratio) - baseFixed - pictureTokens);
  const current = (currentFixed + messageTokens + pictureTokens) * ratio;
  return {
    triggered: window > 0 && window - current < summaryTokens + padding,
    targetTotal,
    targetMessages
  };
}

/**
 * Drops the oldest turns when the messages exceed the target. The cut always
 * lands on a user message, so no tool call is ever separated from its result,
 * and the last `keepTurns` turns stay whatever they cost. Returns the new first
 * visible seq, or null to leave the window where it is. `rows` must already be
 * what the model would see (window applied, stubs in).
 */
export function planWindow(rows: MessageRow[], { maxTokens, targetTokens, keepTurns, toWire }:
  { maxTokens: number; targetTokens: number; keepTurns: number; toWire: (row: MessageRow) => ChatMessage }): number | null {
  const sizes = rows.map((r) => estimateTokens([toWire(r)]));
  let total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxTokens) return null;

  const userIdx = rows.map((r, i) => (r.role === 'user' ? i : -1)).filter((i) => i >= 0);
  if (userIdx.length <= keepTurns) return null;
  const lastCut = userIdx[userIdx.length - keepTurns];

  let cut = 0;
  for (const i of userIdx) {
    if (i === 0) continue;
    if (i > lastCut) break;
    for (let k = cut; k < i; k++) total -= sizes[k];
    cut = i;
    if (total <= targetTokens) break;
  }
  return cut > 0 ? rows[cut].seq : null;
}

/**
 * Applies a window to stored rows: drops what is before it and marks the
 * first remaining message so the model knows the conversation did not start
 * there. Pure and deterministic, so every rebuild sends the same bytes.
 */
export function windowRows(rows: MessageRow[], windowSeq: number, { summarized = false, omitted = 0 } = {}): MessageRow[] {
  if (!(windowSeq >= 0)) return rows;
  const kept = rows.filter((r) => r.seq >= windowSeq);
  const dropped = omitted + rows.length - kept.length;
  if (!dropped || !kept.length || kept[0].role !== 'user') return kept;
  const note = `[Earlier conversation omitted: ${dropped} message${dropped === 1 ? '' : 's'} before this`
    + ' point were removed to keep the conversation within the context window. '
    + (summarized
      ? 'They are summarised in the system prompt; if something you need is missing there, ask the user.]'
      : 'If something from before is needed and is not restated here, ask the user.]');
  return [{ ...kept[0], content: `${note}\n\n${kept[0].content ?? ''}` }, ...kept.slice(1)];
}
