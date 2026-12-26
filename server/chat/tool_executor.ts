import { createHash } from 'node:crypto';
import { toWire, type Store } from '../store/index.ts';
import type { NewMessage } from '../store/messages.ts';
import { approvalFor, mandatoryApproval } from '../config/approval.ts';
import type { Config } from '../config/config.ts';
import { runHooks, type Delivered, type Hook } from '../harness/agent.ts';
import type { ChatMessage, Emit, ToolCall } from '../harness/types.ts';
import type { McpHub } from '../mcp.ts';
import type { AskOutcome, AskRequest, ToolArgs, UserImage } from '../tools/types.ts';
import { EXPAND_CONTEXT } from '../tools/context_tool.ts';
import { digest, estimateTokens } from './compact.ts';
import { EVENT } from '../../shared/events.ts';
import { declinedResult } from '../../shared/declined.ts';

/** What a tool hook is handed (see the lifecycle hooks in harness/agent.js). */
export interface CallContext { name: string; args: ToolArgs; call: ToolCall; round: number; signal?: AbortSignal }
export interface TurnContext { round: number; assistant: ChatMessage; results: Delivered<StoredToolMessage>[]; signal?: AbortSignal }

export interface Hooks {
  beforeToolCall?: Hook<CallContext, { block?: unknown }>[];
  afterToolCall?: Hook<CallContext & { result: unknown }, { result?: unknown; stop?: boolean }>[];
  afterTurn?: Hook<TurnContext, { stop?: boolean }>[];
}

export type ApprovalDecision = 'allow' | 'always' | 'deny';
export type Approve = (call: { id: string; name: string; args: ToolArgs; allowAlways: boolean }) => Promise<ApprovalDecision>;

/** A tool result as stored and handed back: `compacted` when only its stub goes to the model. */
export type StoredToolMessage = NewMessage & { compacted?: true };

/**
 * A call that will not run (`result`), or one that will (`run`). `name` is
 * the tool it resolved to, which can be longer than the name the model wrote.
 */
interface Prepared { name: string; args: ToolArgs; result?: unknown; run?: CallContext; pictures?: UserImage[] }

/**
 * Key for spotting a repeated call. Keys are sorted at every depth: a flat
 * replacer list would also act as a whitelist on nested objects and collapse
 * {q:{text:"a"}} and {q:{text:"b"}} into the same key.
 */
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** Consecutive failed results from one tool before the turn is made to answer. */
const REPEATED_TOOL_FAILURES = 3;
/** Consecutive successful results that add no new information before the same cutoff. */
const REPEATED_TOOL_RESULTS = 3;
/** A repeated result this large counts even without a read-only annotation; side effects usually return short statuses. */
const SUBSTANTIAL_RESULT_CHARS = 512;

/** A result that made no progress: an error, a refused duplicate, or a decline. */
function failedResult(text: string): boolean {
  const trimmed = text.trimStart();
  return /^(?:Error\b|Skipped:)/i.test(trimmed) || trimmed.startsWith('The user declined this call to ');
}

/**
 * The same information often comes back with a different spelling of the
 * request (a YouTube URL vs its video id). Strip the argument strings before
 * fingerprinting, so two successful calls that only echo their inputs as
 * different text still look like the same result.
 */
function argumentStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.length >= 8) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) argumentStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) argumentStrings(item, out);
  }
  return out;
}

function resultSignature(text: string, args: ToolArgs): string {
  let normalized = text;
  for (const value of [...new Set(argumentStrings(args))].sort((a, b) => b.length - a.length)) {
    normalized = normalized.split(value).join(' ');
  }
  normalized = normalized.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * TinyWebUI's tool policy, as the loop's `executeToolBatch`: argument
 * validation, duplicate suppression, approvals, MCP dispatch, artifacts and
 * stubbing. State that spans the turn (seen calls, "always allow") lives in
 * the closure, so one executor serves exactly one turn.
 */
export function toolExecutor({ cfg, chatId, userId = null, store, hub, offered = null, workspaceAll = false, roleApproval, policy = null, screenshots = false, persona = null, emit, unattended, approve, askUser, footer: roundFooter, hooks, signal, skipSignal }: {
  // Pictures tools make for the person (browser screenshots) stream to the page: the assistant chat's, when on.
  screenshots?: boolean;
  // An assistant with memory of its own: per-person servers see it as this identity, not the person's (McpHub.clientFor).
  persona?: string | null;
  cfg: Config; chatId: string; userId?: string | null; store: Store; hub: McpHub; emit: Emit; unattended: boolean;
  // The names of the tools this turn offered the model; a call to any other is refused (null: all).
  offered?: string[] | null;
  // A chat's own approval rule, over the deployment's: 'ask' or 'auto' decides, null defers (the assistant's, assistant.ts).
  workspaceAll?: boolean; roleApproval?: string;
  policy?: ((name: string, args: ToolArgs) => 'ask' | 'auto' | null) | null;
  approve: Approve | null; askUser: ((request: AskRequest) => Promise<AskOutcome>) | null;
  footer: (round: number) => string; hooks: Hooks; signal?: AbortSignal;
  /** The user asked for the final answer now: stop waiting on tools without stopping the turn. */
  skipSignal?: AbortSignal;
}) {
  const toolCtx = { store, chatId, userId, persona, budget: cfg.expandCharBudget || 8000, unattended, askUser: unattended ? null : askUser };
  // Same tool name + same args, seen earlier in this turn, on a tool that has
  // declared its result depends only on its arguments: re-running it only burns
  // a round. Tracked by round so the model can be told exactly when it already
  // did this. Anything else -- a browser snapshot after a click, a list after a
  // create -- is run again, because its answer may well have changed.
  const seenCalls = new Map<string, number>();
  // A model can keep trying variants of one broken call even after every one
  // fails. After a short streak the next round is a tools-disabled answer
  // instead of another pointless batch. A success clears that tool's streak.
  const failures = new Map<string, number>();
  // Read-only/large successful results can loop too: the same transcript or
  // page comes back under a URL and its bare id, with no new information.
  const resultsSeen = new Map<string, { seen: Set<string>; streak: number }>();
  const noProgress = new Set<string>();
  let looped = false;
  // "Always allow" is saved by the server, but this turn's cfg is a snapshot
  // taken before it; remembered here so the next call in the turn doesn't ask.
  const allowedNow = new Set<string>();

  // Set by an afterToolCall hook; honoured once the batch is complete.
  let stop = false;

  /** Resolves one call against the approval policy: 'allow', 'deny' or 'unattended'. */
  const gate = async (name: string, args: ToolArgs, id: string) => {
    const allowAlways = !mandatoryApproval(cfg, hub, name, args, workspaceAll, roleApproval);
    if (allowAlways && (allowedNow.has(name) || (policy?.(name, args) ?? approvalFor(cfg, hub, name, args)) === 'auto')) return 'allow';
    if (unattended) return 'unattended';
    if (!approve) return 'deny';
    emit({ type: EVENT.APPROVAL, id, name, args, allowAlways });
    const picked = await approve({ id, name, args, allowAlways });
    const decision = !allowAlways && picked === 'always' ? 'allow' : picked;
    emit({ type: EVENT.APPROVAL_DONE, id, name, decision });
    if (decision === 'always') allowedNow.add(name);
    return decision === 'always' || decision === 'allow' ? 'allow' : 'deny';
  };

  const STOPPED = 'Error: the run was stopped before this call finished.';
  const SKIPPED = 'Skipped: the user asked for the final answer before this call finished.';
  // A configured per-result threshold stubs a long output as it arrives,
  // instead of waiting for the whole prompt to reach the compaction trigger.
  const resultThreshold = Number(cfg.toolResultCompactionTokens) || 0;

  /** Approval, as the first beforeToolCall hook. */
  const approval = async ({ name, args, call }: CallContext) => {
    const decision = await gate(name, args, call.id);
    if (decision === 'unattended') {
      return {
        block: `Error: "${name}" needs the user's approval before it runs, and this is an`
          + ' unattended scheduled run with no one to ask, so it was not called. Finish what'
          + ' you can without it and say in your result that it still needs doing.'
      };
    }
    if (decision === 'deny') {
      return { block: declinedResult(name) };
    }
    return undefined;
  };
  const before = [approval, ...(hooks.beforeToolCall || [])];

  /** Runs the afterToolCall chain; a failing hook leaves the result as it stood. */
  const after = async (ctx: CallContext & { result: unknown }) => {
    try {
      await runHooks(hooks.afterToolCall, ctx, (o) => {
        if (o.result !== undefined) ctx.result = o.result;
        if (o.stop) stop = true;
        return false;
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      emit({ type: EVENT.NOTICE, text: `Tool result hook failed for "${ctx.name}" (${err.message}); result kept as returned.` });
    }
    return ctx.result;
  };

  /**
   * Everything that has to happen before a call may run: argument checks,
   * duplicate suppression and the beforeToolCall chain (approval included).
   * Returns `{ args, result }` for a call that will not run, `{ args, run }`
   * for one that will.
   */
  const prepare = async (call: ToolCall, round: number): Promise<Prepared> => {
    // Resolved first, so approval, the hooks, duplicate tracking and the call
    // itself all see the tool's full name: a bare `search` is approved (and
    // "always allow" saved) as `tinysearch__search`, never as `search`. A
    // name that is no tool is answered here, before anyone is asked to
    // approve a call that could never run.
    const resolved = hub.resolve?.(call.function.name, offered) ?? { name: call.function.name };
    const name = 'name' in resolved ? resolved.name : call.function.name;
    let args: ToolArgs = {};
    let badArgs: string | null = null;
    try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; }
    catch (err) { badArgs = err.message; }
    if (!badArgs && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      badArgs = 'arguments must be a JSON object';
    }
    emit({ type: EVENT.TOOL_CALL, id: call.id, name, args: badArgs ? {} : args, ...(cfg.reasoningControl ? { skip: true } : {}) });
    if (skipSignal?.aborted) return { name, args: badArgs ? {} : args, result: SKIPPED };

    if ('error' in resolved) return { name, args: badArgs ? {} : args, result: resolved.error };
    if (badArgs) {
      // Never run a tool on arguments the model did not write. Falling back
      // to {} quietly runs it on its defaults, and the model then reasons as
      // if its own arguments had been used.
      return {
        name,
        args: {},
        result: `Error: the arguments for "${name}" were not valid JSON (${badArgs}), so the`
          + ' tool was not called. Retry with a well-formed JSON object.'
      };
    }
    const dupKey = `${name}:${stableKey(args)}`;
    const seenRound = hub.isIdempotent?.(name) ? seenCalls.get(dupKey) : undefined;
    if (seenRound !== undefined) {
      return {
        name,
        args,
        result: `Skipped: this is an identical call to "${name}" with the same arguments`
          + ` already made in round ${seenRound + 1} of this turn, and this tool returns the same`
          + ' result for the same arguments. Reuse what you got back then.'
      };
    }
    const ctx: CallContext = { name, args, call, round, signal };
    let blocked: string | null = null;
    try {
      await runHooks(before, ctx, (o) => {
        if (o.block === undefined) return false;
        blocked = String(o.block);
        return true;
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      // A policy check that cannot decide must not let the call through.
      emit({ type: EVENT.NOTICE, text: `Tool policy hook failed for "${name}" (${err.message}); call not run.` });
      blocked = `Error: a policy check for "${name}" failed (${err.message}), so the tool was not`
        + ' called. Continue without it.';
    }
    if (skipSignal?.aborted) return { name, args, result: SKIPPED };
    if (blocked !== null) return { name, args, result: blocked };
    seenCalls.set(dupKey, round);
    return { name, args, run: ctx };
  };

  /**
   * Runs one prepared call and its afterToolCall chain. A stop abandons it
   * rather than waiting on a tool that may never answer; the call still gets
   * a result, so the transcript stays valid.
   */
  const run = async (ctx: CallContext, pictures: UserImage[]) => {
    if (signal?.aborted) return STOPPED;
    if (skipSignal?.aborted) return SKIPPED;
    let onAbort: (() => void) | undefined;
    let onSkip: (() => void) | undefined;
    const stopped = new Promise<typeof STOPPED>((r) => {
      onAbort = () => r(STOPPED);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const skipped = new Promise<typeof SKIPPED>((r) => {
      onSkip = () => r(SKIPPED);
      skipSignal?.addEventListener('abort', onSkip, { once: true });
    });
    try {
      // A picture for the person goes out tagged with its call.
      const onImage = screenshots && !unattended
        ? (img: UserImage) => emit({ type: EVENT.SCREENSHOT, id: ctx.call.id, mime: img.mime, data: img.data })
        : null;
      // The model's copy is held for the next request's tail, never stored:
      // only the run that made it sends it, so it costs no cache to drop.
      const onModelImage = (img: UserImage) => { pictures.push(img); };
      const result = await Promise.race([hub.call(ctx.name, ctx.args, { ...toolCtx, onImage, onModelImage }), stopped, skipped]);
      if (result === STOPPED || result === SKIPPED) return result;
      return await after({ ...ctx, result });
    } catch (err) {
      if (signal?.aborted) return STOPPED;
      if (skipSignal?.aborted) return SKIPPED;
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort!);
      skipSignal?.removeEventListener('abort', onSkip!);
    }
  };

  const execute = async (calls: ToolCall[], { round }: { round: number }): Promise<Delivered<StoredToolMessage>[]> => {
    // Every call is checked and approved before any of them runs, so no
    // write can start while a later call in the batch still waits on the user.
    const prepared: Prepared[] = [];
    // The assistant turn holding these calls is already stored, so a Stop that
    // lands while one waits for approval must still answer all of them.
    for (const call of calls) {
      try {
        prepared.push(signal?.aborted
          ? { name: call.function.name, args: {}, result: STOPPED }
          : skipSignal?.aborted
            ? { name: call.function.name, args: {}, result: SKIPPED }
            : await prepare(call, round));
      } catch (err) {
        if (signal?.aborted) prepared.push({ name: call.function.name, args: {}, result: STOPPED });
        else if (skipSignal?.aborted) prepared.push({ name: call.function.name, args: {}, result: SKIPPED });
        else throw err;
      }
    }

    // One sequential call makes the whole batch sequential: deterministic, and
    // no guessing at which calls could safely overlap it.
    const parallel = prepared.every((p) => !p.run || hub.executionMode?.(p.run.name) === 'parallel');
    const finish = async (p: Prepared, call: ToolCall) => {
      if (p.run) p.result = await run(p.run, p.pictures = []);
      emit({ type: EVENT.TOOL_RESULT, id: call.id, name: p.name, result: p.result });
    };
    if (parallel) await Promise.all(prepared.map((p, i) => finish(p, calls[i])));
    else for (const [i, p] of prepared.entries()) await finish(p, calls[i]);

    // Decide the streak before writing the messages, so the last result can
    // carry the note the model needs on its forced final call.
    for (const p of prepared) {
      const text = String(p.result);
      if (skipSignal?.aborted && text === SKIPPED) {
        failures.delete(p.name);
        continue;
      }
      if (failedResult(text)) {
        failures.set(p.name, (failures.get(p.name) ?? 0) + 1);
        const state = resultsSeen.get(p.name);
        if (state) state.streak = 0;
        continue;
      }
      failures.delete(p.name);
      const repeatedEligible = hub.readOnlyLabel?.(p.name) === true || Boolean(hub.isIdempotent?.(p.name)) || text.length >= SUBSTANTIAL_RESULT_CHARS;
      if (!repeatedEligible) continue;
      const signature = resultSignature(text, p.args);
      const state = resultsSeen.get(p.name) ?? { seen: new Set<string>(), streak: 0 };
      if (state.seen.has(signature)) state.streak += 1;
      else { state.seen.add(signature); state.streak = 0; }
      resultsSeen.set(p.name, state);
      if (state.streak >= REPEATED_TOOL_RESULTS) noProgress.add(p.name);
    }
    const failedStalled = [...failures].filter(([, n]) => n >= REPEATED_TOOL_FAILURES).map(([name]) => `"${name}"`).join(', ');
    const repeatedStalled = [...noProgress].map((name) => `"${name}"`).join(', ');
    if (failedStalled || repeatedStalled) looped = true;
    const guardNotes = [
      skipSignal?.aborted ? 'The user skipped the remaining tool work' : '',
      failedStalled ? `Repeated failures from ${failedStalled}` : '',
      repeatedStalled ? `No new information from ${repeatedStalled} after repeated calls` : ''
    ].filter(Boolean);

    // Persisted in the order the model made the calls, whatever order they finished in.
    const out: Delivered<StoredToolMessage>[] = [];
    const compacted: string[] = [];
    for (const [i, call] of calls.entries()) {
      const { name, args, result, pictures } = prepared[i];

      const text = String(result);
      // Every tool result becomes an artifact, whatever tool produced it. This
      // is the one thing that makes compaction possible later: content can only
      // leave the window safely if the stub left behind can bring it back. The
      // artifact keeps the raw output; the budget footer is harness chatter.
      const artifactId = store.messages.addArtifact(chatId, { toolName: name, args, content: text });
      const footer = i === calls.length - 1 ? roundFooter(round) : '';
      const guardNote = (looped || skipSignal?.aborted) && i === calls.length - 1 && guardNotes.length
        ? `\n\n[${guardNotes.join('; ')}. Tools are disabled for the next reply:`
          + ' answer from the successful results already gathered.]'
        : '';
      const msg: NewMessage & { content: string } = { role: 'tool', tool_call_id: call.id, content: text + footer + guardNote, artifact_id: artifactId };
      // expand_context is the way back from a stub; compacting its answer would
      // just make the model ask again. Everything else is eligible at this
      // length, whether or not the turn is under context pressure.
      if (resultThreshold > 0 && name !== EXPAND_CONTEXT
          && estimateTokens([{ content: text }]) > resultThreshold) {
        const stub = digest({ id: artifactId, tool_name: name, content: text });
        if (stub.length < text.length) {
          msg.stub_text = stub + footer + guardNote;
          compacted.push(name);
        }
      }

      store.messages.add(chatId, msg);
      out.push({
        wire: toWire(msg),
        message: msg,
        ...(pictures?.length ? { pictures } : {})
      });
    }
    if (compacted.length) {
      emit({
        type: EVENT.NOTICE,
        text: `Long tool result${compacted.length === 1 ? '' : 's'} compacted for context: ${[...new Set(compacted)].join(', ')}. Use ${EXPAND_CONTEXT} to read the full output.`
      });
    }
    return out;
  };

  const loopReason = () => {
    if (skipSignal?.aborted) return 'The user skipped the tool work — answering with what has been gathered.';
    if (looped) return 'A tool is repeating without making progress — answering with what has been gathered.';
    return null;
  };
  return { execute, stopRequested: () => stop, loopDetected: () => looped || Boolean(skipSignal?.aborted), loopReason };
}
