import { createHash } from 'node:crypto';
import { attributeRequest, completeAttribution, markFinal, type InputEstimate, type SystemPart } from '../harness/attribution.ts';
import { toWire, parseColumn, AUX_KIND, ALL_USERS, type Store } from '../store/index.ts';
import type { MessageRow, NewMessage } from '../store/messages.ts';
import type { QueuedItem } from '../store/chats.ts';
import { appendAttachmentNotes } from '../../shared/attachment_note.ts';
import type { PrefixFingerprint, StoredUsage } from '../store/usage.ts';
import type { Config } from '../config/config.ts';
import type { McpHub } from '../mcp.ts';
import type { AskOutcome, AskRequest } from '../tools/types.ts';
import type { ChatMessage, Emit, Picture, ReasoningDetail, RequestBody, ToolCall, ToolDef, Usage, UpstreamTimings } from '../harness/types.ts';
import { inputTokens, outputTokens, type UsageTimings } from '../../shared/usage.ts';
import { toolExecutor, type Approve, type Hooks } from './tool_executor.ts';
import { ASK_USER } from '../tools/ask_tool.ts';
import { openTasksNote } from '../tools/task_tool.ts';
import { runAgentLoop, runHooks } from '../harness/agent.ts';
import { needsReply, replyInstruction, emDashFilter, noEmDash } from '../assistant/assistant.ts';
import type { ToolArgs } from '../tools/types.ts';
import { repairToolHistory } from '../harness/history.ts';
import { checkpointSource, checkpointSection, summarize } from '../harness/checkpoint.ts';
import { harnessBlock, budgetFooter } from '../harness/prompt.ts';
import { ContextLimitError, isOpenRouter, post, streamChunks, retryDelay, sleep, STREAM_RETRIES, StreamError } from '../harness/provider.ts';
import { EVENT, GENERATION_PHASE, type RetryInfo } from '../../shared/events.ts';
import {
  digest, planWindow, windowRows, estimateTokens, estimateToolTokens, compactionBudget, IMAGE_CHARS
} from './compact.ts';

/** An assistant round as stored: what the model sent, what it cost, and which model (and catalog entry) served it. */
export interface AssistantMessage extends ChatMessage { content: string | null; usage: StoredUsage; model: string; entry_id: string | null }
type SavedRound = { assistant: AssistantMessage; seq: number; hasReply: boolean };

/**
 * The provider's own prompt count over our characters/4 estimate, from the
 * newest assistant round of this same model. Without it a target in estimated
 * tokens can sit a third below the real window. Reports that are far below the
 * estimate (a partial/cached-only number, or old/fake usage) are not a
 * tokenizer calibration: trust the estimate instead of shrinking it.
 */
export function promptScale(rows: MessageRow[], model: string): number {
  const last = rows.findLast((r) => r.role === 'assistant' && r.usage_json && r.model === model);
  if (!last) return 1;
  const usage = parseColumn(last.usage_json, 'object') as any;
  const input = usage?.attribution?.input;
  const buckets = Array.isArray(input?.buckets) ? input.buckets : [];
  const total = Number(input?.total);
  const estimated = buckets.reduce((n: number, b: any) =>
    b?.category === 'provider_delta' ? n : n + (Number(b?.tokens) || 0), 0);
  if (!(Number.isFinite(total) && total > 0 && estimated > 0)) return 1;
  const ratio = total / estimated;
  if (!(ratio >= 0.5)) return 1;
  return Math.min(4, ratio);
}

/** How a turn in an assistant's thread differs (resolved by runs.ts from the assistant's definition). */
export interface AssistantRun {
  /** Its approval preset, over the workspace's rule; null defers. */
  policy: ((name: string, args: ToolArgs) => 'ask' | 'auto' | null) | null;
  screenshots: boolean;
  /** Its text never carries an em dash (noEmDash). */
  plain: boolean;
  /** One more request turns a report into a short message. */
  replyPass: boolean;
  /** Its own memory: the identity it reaches per-person servers as, or null for the person's. */
  persona: string | null;
}

/** What a finished run can hand its title request: the exact final prompt prefix. */
export interface FinalPromptContext {
  cfg: Config;
  tools: ToolDef[];
  messages: ChatMessage[];
}

/**
 * One chat turn: compacts old turns before requests when the selected model's
 * window is filling, then drives the generic loop in agent.js with TinyWebUI's
 * runtime -- the provider stream, the tool policy, and persistence.
 * `emit(event)` is called for every UI event. Returns the messages appended to
 * the conversation.
 */
export async function runChat({
  cfg, chatId, store, tools, mcpServers = null, hub, emit, signal, historyFromSeq = null, unattended = false,
  // The catalog entry `cfg` was built from, recorded on each assistant round; null with no catalog.
  entryId = null,
  // (call) => Promise<'allow' | 'always' | 'deny'>. Asked for each call the
  // approval policy stops; without it such calls are declined, never run.
  approve = null,
  // Extra lifecycle hooks (see agent.js), run after the built-in ones.
  hooks = {},
  // () => QueuedItem[]: steering input queued while this run works, taken at
  // each safe boundary. Persisted and shown as ordinary user messages.
  takeInput = null,
  // ({ question, choices, allowFreeText }) => Promise<{ answered, answer? , reason? }>:
  // puts an ask_user question to the user. Absent on unattended runs.
  askUser = null,
  // A thread with an assistant (assistant/assistant.ts): its own approval
  // rule and memory identity, and a last request that turns the work into a
  // short message. null for an ordinary chat.
  assistant = null,
  // The model's own context window (from discovery or the catalog): compaction
  // starts when its free space falls below the summary size plus padding.
  contextWindow = null,
  // The provider completion currently streaming, for llama.cpp's reasoning
  // control: set once its id arrives and cleared when that round is over.
  onCompletion = null,
  onFinalPrompt = null,
  skipSignal = undefined
}: {
  cfg: Config; chatId: string; store: Store; tools: ToolDef[]; mcpServers?: string[] | null; hub: McpHub; emit: Emit; signal?: AbortSignal; entryId?: string | null;
  historyFromSeq?: number | null; unattended?: boolean; approve?: Approve | null; hooks?: Hooks; contextWindow?: number | null;
  takeInput?: (() => QueuedItem[] | Promise<QueuedItem[]>) | null; askUser?: ((request: AskRequest) => Promise<AskOutcome>) | null;
  assistant?: AssistantRun | null;
  onCompletion?: ((active: { cfg: Config; id: string } | null) => void) | null;
  /** Gives a caller the final system prompt, tools and history for a cache-safe title request. */
  onFinalPrompt?: ((context: FinalPromptContext) => void) | null;
  /** The user asked for the final answer now: skip waiting on tools without stopping the turn. */
  skipSignal?: AbortSignal;
}): Promise<string | null> {
  const maxRounds = Math.max(1, cfg.maxToolRounds || 12);
  const operatorPrompt = cfg.systemPrompt;

  // Built once per turn, so every round of it sends the same system bytes.
  // Server-level MCP guidance (call order, when to prefer one tool over
  // another) rides along after the harness block.
  const instructions = hub?.instructionsBlock?.(mcpServers);
  const harness = harnessBlock({
    maxRounds, hasTools: tools.length > 0, timeZone: cfg.timezone,
    progress: cfg.progressUpdates === true,
    canAsk: tools.some((t) => t.function?.name === ASK_USER)
  });
  const owner = (name: string | undefined) => hub?.routes?.get(name!)?.server || 'built-ins';

  // Optional request fields this endpoint has already refused, learned once per turn.
  const disabled = new Set<string>();

  // Automation executions remain ordinary, visible chat turns, but do not
  // inherit the conversation that happened before the automation was created.
  // The boundary is captured at launch so subsequent rounds still include all
  // messages generated by this execution.
  // One loader for every (re)read, so a reload after compaction can't drop the
  // automation boundary or the window.
  const scopeStart = Number.isSafeInteger(historyFromSeq) ? historyFromSeq : null;
  // A checkpoint written under another history boundary (an automation run
  // in the same chat, or the chat itself) summarises messages this run must
  // not see, so it only counts when the boundary matches.
  const checkpoint = () => {
    const raw = store.chats.byId(chatId)!.checkpoint_json;
    const cp = parseColumn(raw, 'object');
    // A summary that is not text is no summary: the window falls back to sending what it has.
    return cp && typeof cp.summary === 'string' && cp.scopeStart === scopeStart ? cp as { summary: string, scopeStart: unknown } : null;
  };
  const scoped = () => {
    const all = store.messages.list(chatId);
    return scopeStart == null ? all : all.filter((row) => row.seq >= scopeStart);
  };
  const load = () => windowRows(scoped(), store.chats.byId(chatId)!.window_seq, { summarized: Boolean(checkpoint()) });
  // The selected model's context window decides when compaction runs and how
  // far it goes; there is no separate global ceiling. The summary size and
  // padding set the trigger, and the target percentage sets where it lands.
  const window = Number(contextWindow) > 0 ? Math.floor(Number(contextWindow)) : 0;
  const summaryTokens = Math.max(0, Math.floor(cfg.compactionSummaryTokens || 8192));
  const padding = Math.max(0, Math.floor(cfg.compactionPadding ?? 4096));
  const targetPercent = Math.min(99, Math.max(1, Math.floor(cfg.compactionTargetPercent || 33)));
  const fixedBase = estimateTokens([
    { content: operatorPrompt }, { content: harness }, { content: instructions || '' }
  ]) + estimateToolTokens(tools);
  const systemPartsFor = (cp: { summary: string } | null): SystemPart[] => [
    { category: 'operator', text: operatorPrompt },
    { category: 'harness', text: harness },
    { category: 'mcp_instructions', text: instructions },
    { category: 'checkpoint', text: cp ? checkpointSection(cp.summary) : '' }
  ];
  const systemPromptFor = (parts: SystemPart[]) => parts.map((p) => p.text).filter(Boolean).join('\n\n');
  let systemParts = systemPartsFor(checkpoint());
  cfg = { ...cfg, systemPrompt: systemPromptFor(systemParts) };
  const working = repairToolHistory(load().map((r) => toWire(r)));

  function stubToolResults(messages: ChatMessage[], target: number) {
    const rows = store.messages.list(chatId);
    const byCall = new Map<string, MessageRow[]>();
    for (const row of rows) {
      if (row.role !== 'tool' || !row.tool_call_id || !row.artifact_id) continue;
      const list = byCall.get(row.tool_call_id) ?? [];
      list.push(row);
      byCall.set(row.tool_call_id, list);
    }
    let stubbed = 0;
    for (const msg of messages) {
      if (estimateTokens(messages) <= target) break;
      if (msg.role !== 'tool' || typeof msg.content !== 'string') continue;
      const row = byCall.get(msg.tool_call_id || '')?.find((r) => r.content === msg.content);
      if (!row || !row.artifact_id) continue;
      let stub = row.stub_text;
      if (!stub) {
        const artifact = store.messages.getArtifact(row.artifact_id, chatId);
        if (!artifact) continue;
        stub = digest(artifact);
        // The round-budget footer is appended after the raw result, not part
        // of the artifact. Keep it with the stub so the model still knows how
        // many rounds remain.
        const raw = artifact.content ?? '';
        if (typeof row.content === 'string' && row.content.length > raw.length) {
          stub += row.content.slice(raw.length);
        }
      }
      if (stub.length >= msg.content.length) continue;
      store.messages.setStub(row.id, stub);
      msg.content = stub;
      stubbed++;
    }
    if (stubbed) {
      emit({
        type: EVENT.NOTICE,
        text: `Context compacted: ${stubbed} older tool result${stubbed === 1 ? '' : 's'} were stubbed so the turn can continue. Use expand_context to read them again.`
      });
    }
  }

  /**
   * Before every request: if free context is under the summary size plus
   * padding, bring the prompt to or below the target share of the model's window.
   * Old turns are summarised and dropped; if the current turn alone is still
   * too large, its older tool results become stubs. The current turn itself is
   * never cut.
   */
  async function compactBeforeRequest(messages: ChatMessage[], pictures: Picture[] | undefined, emergency = false) {
    if (!(window > 0)) return;
    const rows = load();
    const scale = promptScale(rows, cfg.model);
    const pictureTokens = Math.ceil(((pictures?.length ?? 0) * IMAGE_CHARS) / 4);
    const currentFixed = estimateTokens([{ content: cfg.systemPrompt }]) + estimateToolTokens(tools);
    // An emergency after the provider refused the request is a signal that the
    // estimate was too low: ignore the normal trigger and aim lower than the
    // configured target, still reserving the summary.
    const target = emergency ? Math.min(targetPercent, 20) : targetPercent;
    const budget = compactionBudget({
      window, summaryTokens, padding, targetPercent: target, scale,
      currentFixed, baseFixed: fixedBase, messageTokens: estimateTokens(messages), pictureTokens
    });
    if (!emergency && !budget.triggered) return;

    const before = rows.length;
    const cut = planWindow(rows, {
      maxTokens: budget.targetMessages, targetTokens: budget.targetMessages, keepTurns: 1, toWire
    });
    if (cut != null) {
      const dropped = scoped().filter((r) => r.seq >= (rows[0]?.seq ?? 0) && r.seq < cut);
      const summary = await summarizeDropped({ cfg, store, chatId, emit, signal, previous: checkpoint(), dropped });
      store.chats.touch(chatId, summary
        ? { window_seq: cut, boundary_seq: -1, checkpoint_json: JSON.stringify({ summary, throughSeq: cut - 1, scopeStart, model: cfg.model }) }
        : { window_seq: cut, boundary_seq: -1 });
      const after = load();
      const removed = before - after.length;
      messages.splice(0, messages.length, ...repairToolHistory(after.map((r) => toWire(r))));
      systemParts = systemPartsFor(checkpoint());
      cfg = { ...cfg, systemPrompt: systemPromptFor(systemParts) };
      emit({
        type: EVENT.NOTICE,
        text: `Context compacted: ${removed} oldest message${removed === 1 ? '' : 's'} removed from the prompt`
          + (summary ? ' and summarised in the system prompt.' : '.')
      });
    }

    stubToolResults(messages, budget.targetMessages);
    const total = (estimateTokens([{ content: cfg.systemPrompt }]) + estimateToolTokens(tools)
      + estimateTokens(messages) + pictureTokens) * scale;
    if (total > window) {
      throw new Error('This turn is too large for the model\'s context window, even after summarising older turns and compacting tool output. Start a new chat or use a model with a larger context window.');
    }
  }

  // Whose turn this is, for MCP servers that keep data per user. Read from
  // the chat record, so it is the owner the route already authorised and not
  // anything the caller, the browser or the model could name.
  const userId = store.chats.get(chatId, ALL_USERS)?.user_id ?? null;
  const tools_ = toolExecutor({ cfg, chatId, userId, store, hub, offered: tools.map((t) => t.function.name), policy: assistant?.policy ?? null, screenshots: assistant ? assistant.screenshots : true, persona: assistant?.persona ?? null, emit, unattended, approve, askUser, footer: (round) => budgetFooter(round, maxRounds) + openTasksNote(store.chats.listTasks(chatId)), hooks, signal, skipSignal });
  const saved: SavedRound[] = [];

  /** One request, with one emergency compaction if the provider says it is too large. */
  async function sendTurn(messages: ChatMessage[], lastCall: boolean, pictures: Picture[] | undefined, finalHint = true) {
    await compactBeforeRequest(messages, pictures);
    const send = () => streamTurn({
      cfg, entryId, chatId, store, emit, signal, disabled, tools, messages, lastCall, finalHint, pictures, plain: Boolean(assistant?.plain),
      attributionContext: { systemParts, owner },
      onCompletion: (id) => onCompletion?.(id ? { cfg, id } : null),
      onSaved: (round) => saved.push(round)
    });
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof ContextLimitError)) throw err;
      const before = estimateTokens(messages);
      // Trust the provider over our estimate: ignore the normal trigger, drop
      // to at most 20% of the window, then retry the same request once.
      await compactBeforeRequest(messages, pictures, true);
      if (estimateTokens(messages) >= before) throw err;
      emit({ type: EVENT.NOTICE, text: 'The provider refused the request as too large for its context window; compacted the conversation further and retrying once.' });
      return send();
    }
  }

  const appended = await runAgentLoop<AssistantMessage, NewMessage>({
    messages: working,
    maxRounds,
    signal,
    runtime: {
      onEvent: emit,
      streamTurn: ({ messages, lastCall, pictures }) => sendTurn(messages, lastCall, pictures),
      executeToolBatch: tools_.execute,
      pendingInput: takeInput && (async () => (await takeInput()).map((item) => {
        const documents = item.documents ?? [];
        const images = item.images ?? [];
        const content = appendAttachmentNotes(item.content, documents);
        const msg = { role: 'user' as const, content, ...(images.length ? { images } : {}) };
        store.messages.add(chatId, msg);
        emit({ type: EVENT.USER, content: item.content, docs: documents, images });
        // Images make the wire shape multimodal, so build it through toWire.
        return { wire: toWire(msg), message: msg };
      })),
      forceAnswer: () => tools_.loopDetected(),
      forceAnswerReason: () => tools_.loopReason(),
      shouldContinue: async ({ round, assistant, results }) => {
        if (tools_.stopRequested()) return false;
        try {
          return !(await runHooks(hooks.afterTurn, { round, assistant, results, signal }, (o) => Boolean(o.stop)));
        } catch (err) {
          if (signal?.aborted) throw err;
          // Stopping is the one outcome that cannot leave the transcript
          // half-built: the batch is complete, and no model call is pending.
          emit({ type: EVENT.NOTICE, text: `Turn hook failed (${err.message}) — stopping here.` });
          return false;
        }
      }
    }
  });
  // The assistant's reply: the work above ends in a full answer; one more
  // request turns it into the short message the person reads. Same tools and
  // prefix, so it mostly reads from the cache. Local engines keep the tool
  // block and get a final no-tools hint; remote ones keep tool_choice:none.
  // The full answer stays stored, and is folded into the activity like any note.
  const draft = saved.at(-1);
  if (assistant?.replyPass && draft && !draft.assistant.tool_calls?.length && !signal?.aborted
      && needsReply(String(draft.assistant.content ?? ''), saved.some((x) => x.assistant.tool_calls?.length))) {
    const replyBase = repairToolHistory(load().map((r) => toWire(r)));
    emit({ type: EVENT.REPLY });
    const replyRequest = [...replyBase, { role: 'user' as const, content: replyInstruction(cfg.progressUpdates === true) }];
    const reply = await sendTurn(replyRequest, true, undefined, false);
    appended.push(reply);
  }

  // A cache-safe title request needs the same system prompt, tools and stored
  // history the chat just used. This is the final history, after any reply pass.
  onFinalPrompt?.({ cfg, tools, messages: repairToolHistory(load().map((r) => toWire(r))) });

  // Hand the client the exact turns we appended -- including tool calls
  // and results -- so the next request replays an identical prefix.
  // The last reply is only known to be the answer once the run has ended.
  const final = saved.at(-1);
  if (final && !final.assistant.tool_calls?.length && !signal?.aborted) {
    final.assistant.usage.attribution = markFinal(final.assistant.usage.attribution!);
    store.messages.updateUsage(chatId, final.seq, final.assistant.usage);
  }
  emit({ type: EVENT.DONE, messages: appended });
  if (final?.hasReply && appended.at(-1) === final.assistant && !final.assistant.tool_calls?.length && !signal?.aborted) {
    return final.assistant.content;
  }
  return null;
}

/**
 * One model request: posts it, streams the reply to the UI, and persists the
 * assistant message it assembles. The provider-specific half of a round.
 */
/**
 * A fingerprint of what one request asked the provider to cache, so a miss can
 * be pinned on us or on them. `chain[i]` hashes the tool block and messages
 * 0..i cumulatively, so two requests agree up to exactly the first message
 * whose bytes differ. `matched` is how many leading messages this request
 * shares byte-for-byte with the previous one in the same chat: a miss where
 * `matched` covers the whole previous request is the provider's, not ours.
 */
const lastChains = new Map<string, string[]>();
// Only the chats a server is actively serving matter; the oldest go first.
const MAX_CHAINS = 200;

function rememberChain(chatId: string, chain: string[]) {
  lastChains.delete(chatId);
  lastChains.set(chatId, chain);
  if (lastChains.size > MAX_CHAINS) lastChains.delete(lastChains.keys().next().value!);
}

const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/**
 * The round's timing as the endpoint reported it, or as measured around the
 * stream. llama.cpp reports prompt processing and decode separately and
 * excludes the first token from its decode count; for everyone else the
 * first byte is the end of prefill and the rest is decode.
 */
function roundTimings({ startedAt, firstTokenAt, finishedAt, server, usage }: {
  startedAt: number; firstTokenAt: number; finishedAt: number; server: UpstreamTimings | null; usage: Usage | null;
}): UsageTimings {
  const promptN = positive(server?.prompt_n) ?? inputTokens(usage ?? {});
  const predictedN = positive(server?.predicted_n) ?? outputTokens(usage ?? {});
  const measuredPrefill = Math.max(0, firstTokenAt - startedAt);
  const measuredDecode = Math.max(0, finishedAt - firstTokenAt);
  const promptMs = positive(server?.prompt_ms) ?? (measuredPrefill > 0 ? measuredPrefill : null);
  const decodeMs = positive(server?.predicted_ms) ?? (measuredDecode > 0 ? measuredDecode : null);
  const promptTps = positive(server?.prompt_per_second) ?? (promptMs && promptN ? promptN * 1000 / promptMs : null);
  const decodeTps = positive(server?.predicted_per_second) ?? (decodeMs && predictedN ? predictedN * 1000 / decodeMs : null);
  const reported = Boolean(server && (positive(server.prompt_ms) || positive(server.predicted_ms)));
  return {
    ...(startedAt ? { startedAt } : {}),
    ...(firstTokenAt ? { firstTokenAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(startedAt && finishedAt ? { totalMs: Math.max(0, finishedAt - startedAt) } : {}),
    ...(promptMs ? { prefillMs: promptMs } : {}),
    ...(decodeMs ? { decodeMs } : {}),
    ...(promptN ? { prefillTokens: promptN } : {}),
    ...(predictedN ? { decodeTokens: predictedN } : {}),
    ...(promptTps ? { prefillTps: promptTps } : {}),
    ...(decodeTps ? { decodeTps } : {}),
    ...(positive(server?.cache_n) ? { cachedTokens: positive(server?.cache_n)! } : {}),
    source: reported ? 'provider' : 'measured'
  };
}

export function prefixFingerprint(body: Pick<RequestBody, 'tools' | 'messages'>, previous: string[] | undefined): PrefixFingerprint {
  const h = createHash('sha256');
  h.update(JSON.stringify(body.tools || []));
  const tools = h.copy().digest('hex').slice(0, 8);
  const chain = body.messages.map((m) => {
    h.update(JSON.stringify(m));
    return h.copy().digest('hex').slice(0, 8);
  });
  let matched = 0;
  if (previous) while (matched < chain.length && chain[matched] === previous[matched]) matched++;
  return { tools, chain, matched, previous: previous ? previous.length : null };
}

async function streamTurn({ cfg, entryId, chatId, store, emit, signal, disabled, tools, messages, lastCall, finalHint = true, pictures, attributionContext, onCompletion, onSaved, plain = false }: {
  // plain: the assistant chat's, whose text never carries an em dash (noEmDash).
  plain?: boolean;
  cfg: Config; entryId: string | null; chatId: string; store: Store; emit: Emit; signal?: AbortSignal; disabled: Set<string>; tools: ToolDef[];
  messages: ChatMessage[]; lastCall: boolean; finalHint?: boolean;
  // The newest pictures tools made this run; the reply pass sends none, since it only writes text.
  pictures?: Picture[];
  attributionContext: Parameters<typeof attributeRequest>[1]; onCompletion?: (id: string | null) => void; onSaved?: (round: SavedRound) => void;
}): Promise<AssistantMessage> {
  let input: InputEstimate | undefined;
  let prefix: PrefixFingerprint | undefined;
  let startedAt = 0;
  let firstTokenAt = 0;
  let finishedAt = 0;
  let serverTimings: UpstreamTimings | null = null;
  const request = () => post(cfg, { turn: messages, tools, lastCall, finalHint, epochIndex: -1, chatId, pictures,
    onRequest: (body) => {
      startedAt = Date.now();
      input = attributeRequest(body, attributionContext);
      prefix = prefixFingerprint(body, lastChains.get(chatId));
      rememberChain(chatId, prefix.chain);
    }
  }, signal, disabled, emit);

  let content: string;
  let reasoning: string;
  let reasoningDetails: ReasoningDetail[];
  let toolCalls: ToolCall[];
  let usage: Usage | null;
  // Which upstream actually served this round. A gateway that routes one
  // model across several providers gives each its own cache, so a round that
  // lands somewhere new misses in full however stable the prefix was --
  // indistinguishable from a prefix bug unless the provider is on the record.
  let provider: string | null;
  let finishReason: string | null;
  let completionId: string | null = null;

  // post() retries until the first byte. This covers what happens after it:
  // a stream that breaks or reports an upstream error part-way. The round is
  // repeated only while no answer text has reached the user -- a half-sent
  // tool call has run nothing and is simply discarded -- and never stored.
  for (let attempt = 0; ; attempt++) {
    content = ''; reasoning = ''; reasoningDetails = []; toolCalls = [];
    usage = null; provider = null; finishReason = null; completionId = null;
    onCompletion?.(null);
    startedAt = 0; firstTokenAt = 0; finishedAt = 0; serverTimings = null;
    const dashes = plain ? emDashFilter() : null;
    let rateTimer: NodeJS.Timeout | undefined;
    let generatedChars = 0;
    const stopRate = () => {
      if (rateTimer) { clearInterval(rateTimer); rateTimer = undefined; }
    };
    const startRate = () => {
      if (rateTimer || !firstTokenAt) return;
      rateTimer = setInterval(() => {
        if (!firstTokenAt) return;
        const seconds = (Date.now() - firstTokenAt) / 1000;
        if (seconds <= 0) return;
        emit({
          type: EVENT.PHASE, phase: GENERATION_PHASE.DRAFTING,
          tps: Math.ceil(generatedChars / 4) / seconds
        });
      }, 250);
      rateTimer.unref?.();
    };
    // OpenAI-compatible streams do not publish a prefill/generation state. The
    // client can still tell when the request is out, when headers came back,
    // and when the first generated token arrived; that is the phase sequence.
    emit({ type: EVENT.PHASE, phase: GENERATION_PHASE.CONNECTING });
    // post() has already spent its own retries on anything before the stream.
    const res = await request();
    emit({ type: EVENT.PHASE, phase: GENERATION_PHASE.READING });
    try {
      for await (const chunk of streamChunks(res)) {
        if (chunk.id && !completionId) {
          completionId = chunk.id;
          onCompletion?.(completionId);
        }
        if (chunk.usage) usage = chunk.usage;
        if (chunk.provider) provider = chunk.provider;
        if (chunk.timings && typeof chunk.timings === 'object') serverTimings = chunk.timings;
        // A failure after the 200 arrives in-band: an `error` object, or a choice
        // that finishes with reason "error". Either way the round did not happen.
        const finish = chunk.choices?.[0]?.finish_reason;
        if (chunk.error || finish === 'error') {
          throw new StreamError(chunk.error?.message || 'upstream error mid-stream');
        }
        if (finish) finishReason = finish;
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        // Reasoning is spelled differently per provider: `reasoning` on OpenRouter,
        // `reasoning_content` on DeepSeek/Qwen. Both are plain text deltas.
        const think = delta.reasoning ?? delta.reasoning_content;
        const structured = delta.reasoning_details || [];
        if (!firstTokenAt && (think || delta.content || delta.tool_calls?.length || structured.length)) {
          firstTokenAt = Date.now();
          emit({ type: EVENT.PHASE, phase: GENERATION_PHASE.DRAFTING });
          startRate();
        }
        if (think) {
          generatedChars += think.length;
          reasoning += think;
          emit({ type: EVENT.REASONING, delta: think, ...(cfg.reasoningControl && completionId ? { skip: true } : {}) });
        } else {
          for (const d of structured) generatedChars += (d.text?.length ?? 0) + (d.summary?.length ?? 0);
        }
        // Structured form, which has to be echoed back verbatim or providers reject
        // the follow-up request that carries tool results.
        for (const d of structured) {
          const slot = (reasoningDetails[d.index ?? reasoningDetails.length] ||= { ...d, text: '' });
          if (d.text) slot.text += d.text;
          if (d.summary) slot.summary = (slot.summary || '') + d.summary;
        }
        if (delta.content) {
          generatedChars += delta.content.length;
          content += delta.content;
          const shown = dashes ? dashes.push(delta.content) : delta.content;
          if (shown) emit({ type: EVENT.TEXT, delta: shown });
        }
        for (const tc of delta.tool_calls || []) {
          const slot = (toolCalls[tc.index] ||= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) {
            generatedChars += tc.function.name.length;
            slot.function.name += tc.function.name;
          }
          if (tc.function?.arguments) {
            generatedChars += tc.function.arguments.length;
            slot.function.arguments += tc.function.arguments;
          }
        }
      }
      stopRate();
      const rest = dashes?.flush();
      if (rest) emit({ type: EVENT.TEXT, delta: rest });
      finishedAt = Date.now();
      if (!firstTokenAt) firstTokenAt = finishedAt;
      break;
    } catch (err) {
      stopRate();
      if (signal?.aborted) throw err;
      if (content || attempt >= STREAM_RETRIES) {
        throw new Error(`The model's reply broke off part-way (${err.message}).`
          + (content ? ' Retry to run this round again.' : ''));
      }
      emit({
        type: EVENT.NOTICE, text: `Reply stream failed (${err.message}) — retrying the round (${attempt + 1}/${STREAM_RETRIES}).`,
        retry: { attempt: attempt + 1, of: STREAM_RETRIES } satisfies RetryInfo
      });
      await sleep(retryDelay(null, attempt + 1), signal);
    }
  }

  // Cut off by the output cap: say so, or a truncated tool call just looks
  // like the model writing bad arguments.
  if (finishReason === 'length') {
    emit({ type: EVENT.NOTICE, text: 'The reply hit the output token limit and was cut off (raise maxTokens if this recurs).' });
  }

  // Dropped before anything is stored: nothing will produce their results.
  // Attribute generated output before dropping refused calls or inserting UI notices.
  // onRequest has run: a stream only exists once its request was built.
  const attribution = completeAttribution(input!, usage, { content, reasoning,
    toolCalls: toolCalls.filter(Boolean), details: reasoningDetails.filter(Boolean) });
  if (lastCall) toolCalls.length = 0;

  // A reply with no text and no calls ends the turn with nothing to show --
  // most often the final pass on a provider that ignored tool_choice and
  // only tried to call more tools. Say so in the transcript rather than
  // leaving a blank bubble; stored like any answer, so the next turn's model
  // sees it too and knows the question went unanswered.
  const hasReply = Boolean(content.trim());
  if (!hasReply && !toolCalls.some(Boolean)) {
    content = lastCall
      ? '(No answer: tool use ended and the model replied without text. Ask again to have it'
        + ' answer from what it gathered.)'
      : '(The model returned an empty reply.)';
    emit({ type: EVENT.TEXT, delta: content });
  }

  // The model's own text is what it is billed and attributed on (above);
  // what is kept and replayed is what the person saw.
  if (plain) content = noEmDash(content);
  const assistant = { role: 'assistant', content: content || null } as AssistantMessage;
  // Keep both: `reasoning_details` is what the provider needs echoed back,
  // `reasoning` is the plain text the transcript replays from. Storing only
  // the former loses every thinking block when a saved chat is reopened.
  if (reasoningDetails.length) {
    const details = reasoningDetails.filter(Boolean);
    assistant.reasoning_details = details;
    if (!reasoning) reasoning = details.map((d) => d.text || d.summary || '').join('');
  }
  if (reasoning) assistant.reasoning = reasoning;
  if (toolCalls.length) assistant.tool_calls = toolCalls.filter(Boolean);
  // Usage rides on the message rather than living only in a transient event,
  // so a reopened chat can still show what each round cost and how much of it
  // was a cache read. Without that there is no way to tell whether any of the
  // caching or compaction work here is actually paying off.
  const timing = roundTimings({ startedAt, firstTokenAt, finishedAt, server: serverTimings, usage });
  assistant.usage = {
    ...(usage || {}),
    attribution,
    timings: timing,
    ...(prefix ? { prefix } : {}),
    ...(provider ? { provider } : {}),
    ...(usage?.cost != null && isOpenRouter(cfg) && usage.cost_currency == null ? { cost_currency: 'USD' } : {})
  };
  // Snapshotted per-round rather than read back from config later -- the
  // model can change between chats (or mid-session), and usage history
  // should report what actually served the round, not whatever is current.
  assistant.model = cfg.model;
  // The provider id alone cannot tell apart entries built on the same model.
  assistant.entry_id = entryId;
  const seq = store.messages.add(chatId, assistant);
  onSaved?.({ assistant, seq, hasReply });
  if (usage) emit({ type: EVENT.USAGE, usage: assistant.usage });
  onCompletion?.(null);
  return assistant;
}

/**
 * Summarises the rows a window move is about to drop, merged with the
 * previous checkpoint. Returns the summary, or null after a notice when it
 * could not be made: the window then moves as it always has, dropping them
 * unsummarised, rather than failing the user's turn.
 */
async function summarizeDropped({ cfg, store, chatId, emit, signal, previous, dropped }: {
  cfg: Config; store: Store; chatId: string; emit: Emit; signal?: AbortSignal;
  previous: { summary: string } | null; dropped: MessageRow[];
}): Promise<string | null> {
  try {
    const { text } = await summarize({
      cfg, signal, emit,
      // Raw rows, not the wire form: full tool text (cut down in the source)
      // and the artifact ids a stub would hide.
      source: checkpointSource({ previous: previous?.summary, rows: dropped.map((r) => ({
        role: r.role, content: r.content, artifact_id: r.artifact_id,
        tool_calls: parseColumn(r.tool_calls_json, 'array') as ToolCall[] | undefined
      })) }),
      onUsage: (usage) => usage && store.usage.addAuxiliary(chatId, { kind: AUX_KIND.CHECKPOINT, model: cfg.model, usage })
    });
    return text;
  } catch (err) {
    if (signal?.aborted) throw err;
    emit({ type: EVENT.NOTICE, text: `Could not summarise the earlier conversation (${err.message}); it is dropped without a summary.` });
    return null;
  }
}
