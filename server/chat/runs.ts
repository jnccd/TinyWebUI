import { isNothingToday } from '../../shared/assistant.ts';
import { appendAttachmentNotes } from '../../shared/attachment_note.ts';
import { randomUUID } from 'node:crypto';
import { ASSISTANT_KIND, REACT, TINY_ID, resolveAssistant, toolAllowed, approvalPolicy, type ResolvedAssistant } from '../assistant/assistant.ts';
import { runChat, type FinalPromptContext } from './llm.ts';
import { createSessionLimiter } from './session_limiter.ts';
import { effectiveConfig, findConnector, findEntry, mcpServersOf, takesImages, thinkingFor, usesTools } from '../config/models.ts';
import { roleSettingsFor } from '../access/policy.ts';
import { logger } from '../log.ts';
import { leavesOut, type ToolPrefs } from '../../shared/tool_prefs.ts';
import type { ChatToolsReply, McpServerGroup } from '../../shared/api.ts';
import { EVENT, ERROR_KIND } from '../../shared/events.ts';
import { ConnectionError, isLocalEndpoint } from '../harness/provider.ts';
import { AUX_KIND, CORPUS, type Store } from '../store/index.ts';
import { titleSource, writeTitle, writeTitleFromConversation } from '../harness/title.ts';
import { localInferenceEndpoint, reasoningControlSupported, skipReasoning as skipProviderReasoning } from '../harness/reasoning_control.ts';
import type { ChatRow, QueuedItem, QuestionStatus } from '../store/chats.ts';
import type { UserRole } from '../store/users.ts';
import type { Config } from '../config/config.ts';
import type { McpHub } from '../mcp.ts';
import type { Retrieval } from '../retrieval/retrieval.ts';
import type { Emit, StreamEvent, ToolDef } from '../harness/types.ts';
import type { AskOutcome, AskRequest } from '../tools/types.ts';
import type { ApprovalDecision, Approve } from './tool_executor.ts';
import type { ServerResponse } from 'node:http';

const log = logger('retrieval');
const titleLog = logger('title');
/** How long a finished turn's stream waits for its title, so the page gets it in the same stream. */
const TITLE_WAIT_MS = 8000;

const RETAIN_MS = 5 * 60 * 1000;
// A turn can go quiet for minutes (a call waiting on approval, a slow tool),
// and proxies close a stream that idles past ~60 s. A comment line keeps it
// open; the page reads only `data:` frames, so it never sees one.
export const PING_MS = 20 * 1000;

/**
 * Write to a viewer without letting a response that has gone away throw into
 * the process. Node reports a late write as an asynchronous 'error' event, so
 * the state check here is as important as the try/catch.
 */
function writeToViewer(res: ServerResponse, chunk: string): boolean {
  if (res.destroyed || res.writableEnded) return false;
  try {
    res.write(chunk);
    return true;
  } catch {
    return false;
  }
}

/** The ask_user question a run is waiting on. */
export interface PendingQuestion {
  id: string;
  choices: string[];
  allowFreeText: boolean;
  /** True for the one caller that settled it. */
  settle(status: Exclude<QuestionStatus, 'pending'>, answer?: string | null): boolean;
}

/** One turn in flight; see createRuns. */
export interface Run {
  events: StreamEvent[];
  subs: Set<ServerResponse>;
  ac: AbortController;
  done: boolean;
  baseBefore: number;
  firstSeq: number;
  approvals: Map<string, { name: string; allowAlways: boolean; resolve: (decision: ApprovalDecision) => void }>;
  question: PendingQuestion | null;
  unattended: boolean;
  emit: Emit;
  /** The completion id and endpoint currently streaming, for llama.cpp's Skip reasoning. */
  completion: { cfg: Config; id: string } | null;
  /** True while this turn is queued behind a busy provider session, before its first request. */
  waitingForSlot: boolean;
  /** The user asked to skip tools/reasoning and get the final answer. */
  skipAc: AbortController;
  skipToAnswer: boolean;
  /** The completion whose reasoning was already ended, so it is not asked twice. */
  autoSkippedId: string | null;
}

export interface RunOptions {
  chat: ChatRow;
  tools: ToolDef[];
  onFinish?: (outcome: { ok: boolean; error: string | null; result: string }) => void;
  historyFromSeq?: number | null;
  unattended?: boolean;
  model?: string | null;
  lead?: QueuedItem | null;
  instructions?: string | null;
  /** The role of the person the turn is for: its settings apply over the global and per-model ones. */
  role?: UserRole | null;
  /** The thinking level the person asked for; the model's own settings decide whether it applies. */
  thinking?: string | null;
  /** A new chat's first message: a title is asked after the first answer (autoTitle). */
  titleFrom?: string | null;
}

/** The part of the app| null;
}

/** The part of the app a run reads live (built in server.js). */
export interface RunsApp {
  store: Store;
  cfg: Config;
  hub: McpHub;
  retrieval: Retrieval;
  /** Which extra MCP file a server came from, for the Tools menu's file groups. */
  mcpServerGroups?: () => Record<string, McpServerGroup>;
  onRunIdle(chatId: string): void;
}

export type Runs = ReturnType<typeof createRuns>;

/**
 * Turns in flight, by chat id.
 *
 * A turn used to live inside its HTTP response: the request's `close` event
 * aborted it, so closing the tab halfway through a twelve-round research run
 * threw the whole thing away, tokens already spent and all. A run is owned by
 * the server instead. The response is only a viewer -- it can come and go,
 * and more than one can watch at once.
 *
 * Every event is kept as well as broadcast, so a viewer that arrives late (a
 * reload, a second tab) replays what it missed from `from` and then follows
 * the rest live. The buffer is per-turn and dropped a few minutes after the
 * turn ends; the transcript itself lives in the store, as it always did.
 *
 * `app` supplies the live cfg and hub, the store and retrieval, and
 * `onRunIdle(chatId)`, called once a chat has nothing running.
 */
export function createRuns(app: RunsApp) {
  const { store } = app;
  const runs = new Map<string, Run>();
  // One set of provider slots for every turn in this server process.
  const sessions = createSessionLimiter();

  /** The configured provider and session cap a model entry will run on. */
  function sessionSlot(entry: { connector?: string } | null): { key: string; limit: number; label: string } {
    const conn = entry?.connector ? findConnector(app.cfg, entry.connector) : null;
    if (conn) {
      return {
        key: `connector:${conn.id}`,
        limit: Number(conn.maxConcurrentSessions) || 0,
        label: conn.label || conn.id
      };
    }
    return {
      key: 'default',
      limit: Number(app.cfg.maxConcurrentSessions) || 0,
      label: 'the default connection'
    };
  }

  const get = (chatId: string) => runs.get(chatId);
  const isRunning = (chatId: string) => {
    const run = runs.get(chatId);
    return Boolean(run && !run.done);
  };
  /** Running but still queued for a provider session: the sidebar shows it differently. */
  const isWaiting = (chatId: string) => {
    const run = runs.get(chatId);
    return Boolean(run && !run.done && run.waitingForSlot);
  };

  /** Tells everyone watching a chat's run what is queued now. */
  const announceQueue = (chatId: string) => runs.get(chatId)?.emit({ type: EVENT.QUEUE, items: store.chats.listQueued(chatId) });

  /**
   * The assistant a chat is a thread with, resolved against the live config;
   * null for an ordinary chat. A thread whose assistant is gone (deleted
   * since) is an ordinary chat again; one from before assistant_id is Tiny's.
   */
  function assistantOf(chatId: string): ResolvedAssistant | null {
    const row = store.chats.byId(chatId);
    if (row?.kind !== ASSISTANT_KIND) return null;
    const found = store.assistants.byId(row.assistant_id ?? TINY_ID);
    return found ? resolveAssistant(found, app.cfg) : null;
  }

  /**
   * What a turn on a chat runs with: the model's settings under the person's
   * role, the system prompt with the assistant's, the person's and the
   * folder's instructions added, and the tools it is offered. Read when the
   * turn starts, not when it was asked for, so an edit saved meanwhile counts.
   */
  function turnSetup({ chatId, tools, model, instructions, thinking, role, prefs = store.chats.toolPrefs(chatId) }:
    { chatId: string | null; tools: ToolDef[]; model: string | null; instructions: string | null; thinking: string | null; role: UserRole | null; prefs?: ToolPrefs }) {
    // Always sent when the model has a level. An endpoint that ignores it
    // answers as usual; one that rejects it has the field dropped for the
    // rest of this turn (post() in provider.ts). Nothing is remembered.
    const think = thinkingFor(app.cfg, model, thinking);
    // The role's settings for this model are looked up by its catalog id, which is how the role editor names it.
    const entry = findEntry(app.cfg, model ?? app.cfg.model);
    const modelId = entry?.id ?? model ?? app.cfg.model;
    const roleSettings = roleSettingsFor(app.cfg, role, modelId);
    const base = { ...effectiveConfig(app.cfg, model, roleSettings), thinkingLevel: think?.level ?? null, thinkingSend: think?.send, thinkingValue: think?.value ?? null,
      // Whether tools' pictures may reach this model; a model that turns out to refuse them anyway is handled in post().
      images: takesImages(entry) };
    // A chat moved into a folder, or a folder's prompt edited, counts from the
    // next turn on. The folder's comes last, as the most specific of the three.
    const row = chatId ? store.chats.byId(chatId) : null;
    const folderPrompt = row ? store.chats.folderPromptFor(row) : '';
    const assistant = chatId ? assistantOf(chatId) : null;
    const cfg = { ...base, systemPrompt: [
      base.systemPrompt,
      assistant?.prompt ?? '',
      instructions ? `The user's own instructions:\n${instructions}` : '',
      folderPrompt ? `This chat is in the user's folder "${row?.folder}". Instructions for the chats in it:\n${folderPrompt}` : ''
    ].filter(Boolean).join('\n\n') };
    // A model its admin set to no tools gets none, whatever the person's role allows.
    // react is an assistant thread's alone; an assistant gets only the tools it names.
    // A model scoped to some MCP servers gets only their tools, plus the built-ins.
    const serverOf = (name: string) => app.hub.serverOf(name);
    const scoped = mcpServersOf(entry);
    const available = usesTools(entry)
      ? tools.filter((t) => (assistant ? toolAllowed(assistant.tools, t.function.name, serverOf) : t.function.name !== REACT))
        .filter((t) => {
          if (!scoped) return true;
          const server = serverOf(t.function.name);
          return server === null || scoped.includes(server);
        }) : [];
    // Last, what this conversation leaves out. It can only take away.
    const offered = available.filter((t) => !leavesOut(prefs, t.function.name, serverOf(t.function.name)));
    // A server's instructions explain its tools: without any of them they are prompt spent on nothing.
    const mcpServers = [...new Set(offered.flatMap((t) => serverOf(t.function.name) ?? []))];
    return { base, cfg, entry, available, offered, mcpServers, scoped, assistant, roleApproval: roleSettings.toolApproval };
  }

  /**
   * What a chat could use (the role's tools, narrowed by its model and its
   * assistant) and what it leaves out of that, for the composer's menu. Out of
   * the same turnSetup as a turn, so the menu cannot offer what a turn would not.
   * A chat not started yet (null) keeps its choices in the page: they come with the request.
   */
  function toolChoice({ chat, tools, model = null, role = null, prefs }:
    { chat: ChatRow | null; tools: ToolDef[]; model?: string | null; role?: UserRole | null; prefs?: ToolPrefs }): ChatToolsReply {
    const persona = chat ? assistantOf(chat.id) : null;
    const { entry, available, scoped } = turnSetup({ chatId: chat?.id ?? null, tools, model: persona?.model ?? model, instructions: null, thinking: null, role });
    const brief = (t: ToolDef) => ({ name: t.function.name, description: t.function.description ?? '' });
    const byServer = new Map<string, { name: string; description: string }[]>();
    const builtins: { name: string; description: string }[] = [];
    for (const t of available) {
      const server = app.hub.serverOf(t.function.name);
      if (server === null) builtins.push(brief(t));
      else byServer.set(server, [...(byServer.get(server) ?? []), brief(t)]);
    }
    // One that is down has no tools to list, but someone may be looking for it here.
    const down = usesTools(entry) ? app.hub.inventory().servers.filter((s) => s.status === 'error' && (!scoped || scoped.includes(s.name))
      && (!persona?.tools || persona.tools.includes(s.name))).map((s) => s.name) : [];
    const groups = app.mcpServerGroups?.() ?? {};
    return {
      builtins, prefs: prefs ?? store.chats.toolPrefs(chat?.id ?? null), modelTools: usesTools(entry),
      offForEveryone: app.hub.tools.filter((t) => app.cfg.disabledTools?.includes(t.function.name)).length,
      servers: [...new Set([...byServer.keys(), ...down])].sort().map((name) => ({
        name, group: groups[name] ?? null, connected: !down.includes(name), tools: byServer.get(name) ?? []
      }))
    };
  }

  /**
   * `lead` is a queued follow-up that starts this run: stored after baseBefore
   * and sent as an event, so a live view and a reload each show it once.
   */
  function start({ chat, tools, onFinish, historyFromSeq = null, unattended = false, model = null, lead = null, instructions = null, thinking = null, role = null, titleFrom = null }: RunOptions): Run {
    // An assistant answers with the model its definition (or the workspace's assistantModel) names, whatever was picked.
    const persona = assistantOf(chat.id);
    const picked = model;
    if (persona?.model) model = persona.model;
    const run: Run = {
      events: [],
      subs: new Set(),
      ac: new AbortController(),
      done: false,
      // Where the store stood when the turn began, including the user message
      // that started it. A client reopening mid-turn replays up to here and
      // plays the events over the top.
      baseBefore: store.messages.nextSeq(chat.id),
      firstSeq: historyFromSeq ?? store.messages.nextSeq(chat.id),
      // Tool calls waiting on the user, by call id -> { name, resolve }.
      approvals: new Map(),
      // The ask_user question waiting on the user: { id, settle }, or null.
      question: null,
      unattended,
      emit,
      completion: null,
      waitingForSlot: false,
      skipAc: new AbortController(),
      skipToAnswer: false,
      autoSkippedId: null
    };
    runs.set(chat.id, run);
    // A stop settles every open question as "no", so the loop can unwind
    // instead of waiting forever on a prompt nobody will answer now.
    run.ac.signal.addEventListener('abort', () => {
      for (const { resolve } of run.approvals.values()) resolve('deny');
      run.approvals.clear();
      // Stop ends the run; the question is closed so no late answer revives it.
      run.question?.settle('cancelled');
    }, { once: true });
    // Unattended runs get no asker: the loop refuses gated calls itself.
    const approve: Approve | null = unattended ? null : ({ id, name, allowAlways }) =>
      new Promise((resolve) => run.approvals.set(id, { name, allowAlways, resolve }));

    /**
     * Puts one ask_user question to the user and waits: for an answer, a
     * skip, the timeout, or a stop. Persisted first, so the row decides who
     * settled it; the timer is read from the live config at ask time.
     */
    const askUser = unattended ? null : ({ question, choices, allowFreeText }: AskRequest): Promise<AskOutcome> => {
      if (run.ac.signal.aborted) return Promise.resolve({ answered: false, reason: 'cancelled' });
      // Calls are sequential, so a second one can only arrive after the first
      // settled; this is the guard should that ever change.
      if (run.question) return Promise.resolve({ answered: false, reason: 'busy' });
      const id = randomUUID();
      const seconds = Math.max(0, Number(roleSettingsFor(app.cfg, role).askUserTimeoutSeconds ?? app.cfg.askUserTimeoutSeconds) || 0);
      const deadline = seconds ? Date.now() + seconds * 1000 : null;
      store.chats.addQuestion(chat.id, { id, question, choices, allowFreeText, deadline });
      return new Promise((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const settle = (status: Exclude<QuestionStatus, 'pending'>, answer: string | null = null) => {
          if (!store.chats.settleQuestion(id, status, answer)) return false;
          clearTimeout(timer);
          if (run.question?.id === id) run.question = null;
          emit({ type: EVENT.QUESTION_DONE, id, status, answer });
          resolve(status === 'answered' ? { answered: true, answer: answer! } : { answered: false, reason: status });
          return true;
        };
        run.question = { id, choices, allowFreeText, settle };
        if (deadline) timer = setTimeout(() => settle('timeout'), seconds * 1000);
        emit({ type: EVENT.QUESTION, id, question, choices, allowFreeText, deadline, timeoutSeconds: seconds });
      });
    };

    function emit(event: StreamEvent) {
      run.events.push(event);
      for (const sub of run.subs) {
        if (!writeToViewer(sub, `data: ${JSON.stringify(event)}\n\n`)) run.subs.delete(sub);
      }
      // After a skip to the answer, don't let the final round burn more time
      // thinking either. End each later completion's reasoning once, through
      // llama.cpp's control route, until its answer starts.
      if (run.skipToAnswer && event.type === EVENT.REASONING && event.skip && run.completion
          && run.autoSkippedId !== run.completion.id) {
        const active = run.completion;
        run.autoSkippedId = active.id;
        void skipProviderReasoning(active.cfg, active.id).catch((err) => log.warn(`skip reasoning failed: ${err.message}`));
      }
    }

    emit({ type: EVENT.CHAT, id: chat.id, title: chat.title });
    // The chat keeps the model its turn ran on, so a later pick elsewhere or a
    // new default does not move it (modelFor reads it back). An assistant's
    // own model is its definition's, not the thread's: kept, it would outlive
    // a change to the assistant.
    if (picked && !persona?.model) store.chats.setModel(chat.id, picked);
    if (lead != null) {
      const documents = lead.documents ?? [];
      const images = lead.images ?? [];
      store.messages.add(chat.id, {
        role: 'user', content: appendAttachmentNotes(lead.content, documents), ...(images.length ? { images } : {})
      });
      emit({ type: EVENT.USER, content: lead.content, docs: documents, images });
    }
    emit({ type: EVENT.QUEUE, items: store.chats.listQueued(chat.id) });

    // Steering is interactive input: an unattended run never takes any, so
    // it cannot swallow what someone typed into a chat an automation shares.
    const takeInput = unattended ? null : () => {
      const items = store.chats.takeQueued(chat.id, { kind: 'steer' });
      if (items.length) emit({ type: EVENT.QUEUE, items: store.chats.listQueued(chat.id) });
      return items;
    };

    /**
     * A title from the conversation so far, asked after the first answer (or
     * after every answer in the refresh mode), so earlier turns and what the
     * latest tools found can inform it. It replaces the stand-in title only if
     * that is still the title (a rename meanwhile wins), and reaches the page
     * as a chat event. Its notices are dropped: a title is not worth a line in
     * the transcript.
     */
    function nameChat(cfg: Config, request: string, from: string, finalPrompt: FinalPromptContext | null = null): Promise<void> {
      const rows = store.messages.list(chat.id);
      const onUsage = (usage: { [key: string]: unknown } | null) => {
        if (usage) store.usage.addAuxiliary(chat.id, { kind: AUX_KIND.TITLE, model: (finalPrompt?.cfg ?? cfg).model, usage });
      };
      const title = finalPrompt && isLocalEndpoint(finalPrompt.cfg)
        ? writeTitleFromConversation({
          cfg: finalPrompt.cfg, tools: finalPrompt.tools, messages: finalPrompt.messages, chatId: chat.id,
          emit: () => {}, signal: AbortSignal.timeout(60_000), onUsage
        })
        : writeTitle({
          cfg, source: titleSource(rows, request), emit: () => {}, signal: AbortSignal.timeout(60_000), onUsage
        });
      return title.then((name) => {
        if (name && !run.ac.signal.aborted && store.chats.retitle(chat.id, from, name)) emit({ type: EVENT.CHAT, id: chat.id, title: name });
      }).catch((err) => { if (!run.ac.signal.aborted) titleLog.warn(`naming chat ${chat.id} failed: ${err.message}`); });
    }
    let titling: Promise<void> | null = null;
    let titleCfg: Config | null = null;
    let finalPrompt: FinalPromptContext | null = null;
    // The stand-in title when the run began: a rename made while the answer or
    // the title request was in flight must win over the generated title.
    const titleAtStart = store.chats.byId(chat.id)?.title ?? chat.title;

    // Not awaited: the run outlives the request that started it.
    void (async () => {
      let release: (() => void) | null = null;
      try {
        // Wait for a provider slot before the first request. The turn's setup
        // is read after the wait, so settings saved meanwhile count.
        const entryForSlot = findEntry(app.cfg, model ?? app.cfg.model);
        const slot = sessionSlot(entryForSlot);
        let waited = false;
        try {
          release = await sessions.acquire(slot.key, slot.limit, run.ac.signal, () => {
            waited = true;
            run.waitingForSlot = true;
            emit({ type: EVENT.NOTICE, waiting: true, text: `Waiting for a free session on ${slot.label}; this connection runs ${slot.limit} at a time.` });
          });
        } finally {
          run.waitingForSlot = false;
        }
        if (waited) emit({ type: EVENT.NOTICE, waiting: false, text: '' });

        const setup = turnSetup({ chatId: chat.id, tools, model, instructions, thinking, role });
        const { entry, base, offered, mcpServers, assistant } = setup;
        let cfg = setup.cfg;
        titleCfg = base;
        // Turned off in settings: its threads stay, but nothing new runs in them.
        if (assistant && app.cfg.assistantEnabled === false) throw new Error('Assistants are turned off in settings.');
        // Probe once per local llama.cpp-looking connection: its control route
        // makes the in-progress reasoning skippable, and only then is the flag
        // sent. A GGUF model name or a llama.cpp-named connection is the signal
        // available before any request; a generic local server is left alone.
        const llamaCpp = localInferenceEndpoint(base.baseUrl)
          && [base.model, entry?.id, entry?.label, entry?.connector].some((v) => typeof v === 'string' && /\.gguf\b|llama/i.test(v));
        if (llamaCpp && await reasoningControlSupported(base)) {
          base.reasoningControl = true;
          cfg = { ...cfg, reasoningControl: true };
        }
        await runChat({
          cfg, entryId: entry?.id ?? null, chatId: chat.id, store, tools: offered, mcpServers, hub: app.hub, emit, signal: run.ac.signal, historyFromSeq, unattended, approve, takeInput, askUser,
          contextWindow: entry?.contextWindow ?? null,
          skipSignal: run.skipAc.signal,
          onCompletion: (completion) => { run.completion = completion; },
          onFinalPrompt: (context) => { finalPrompt = context; },
          assistant: assistant && {
            policy: approvalPolicy(assistant.approval, app.hub), screenshots: assistant.screenshots, plain: assistant.plain,
            replyPass: assistant.replyPass, persona: assistant.memory === 'own' ? assistant.id : null
          }
        });
      } catch (err) {
        emit(run.ac.signal.aborted ? { type: EVENT.ERROR, error: 'Stopped.', kind: ERROR_KIND.STOPPED }
          : err instanceof ConnectionError ? { type: EVENT.ERROR, error: err.message, detail: err.detail, kind: ERROR_KIND.CONNECTION }
            : { type: EVENT.ERROR, error: err.message });
      } finally {
        try {
          run.completion = null;
          // Now that the answer is in the store, the title can use it. A title
          // still on its way gets a moment to land in this stream; never after a
          // stop, which should end at once. Later, the sidebar's poll picks it up.
          if (!titling && titleCfg && titleFrom?.trim() && titleCfg.autoTitle !== false
              && !assistantOf(chat.id) && store.chats.byId(chat.id)?.title_manual !== 1) {
            titling = nameChat(titleCfg, titleFrom, titleAtStart, finalPrompt);
          }
          if (titling && !run.ac.signal.aborted) {
            let wait: NodeJS.Timeout | undefined;
            await Promise.race([titling, new Promise<void>((r) => { wait = setTimeout(r, TITLE_WAIT_MS); })]);
            clearTimeout(wait);
          }
          store.chats.touch(chat.id);
          run.done = true;
          app.retrieval.ingest(CORPUS.CHATS, chat.id).catch((err) => log.error(`embedding chat ${chat.id} failed: ${err.message}`));
          // The run would go idle here, so the oldest queued item starts the
          // next one -- in this same synchronous block, so nothing queued before
          // `done` flipped can be missed. A stop or failure delivers nothing:
          // the queue stays put and the client hands it back to the composer.
          const ok = !run.events.some((event) => event.type === EVENT.ERROR) && !run.ac.signal.aborted;
          const next = ok && !unattended ? store.chats.takeQueued(chat.id, { first: true })[0] : null;
          const rows = store.messages.list(chat.id, run.firstSeq);
          const answer = rows.findLast((m) => m.role === 'assistant' && !m.tool_calls_json);
          const result = answer?.content ?? '';
          const shouldDeliver = unattended ? !ok || !isNothingToday(result) : ok && Boolean(result.trim()) && !isNothingToday(result);
          const delivery = shouldDeliver && !run.ac.signal.aborted
            ? answer ?? rows.find((m) => m.role === 'user')
            : undefined;
          if (delivery) {
            const through = store.chats.deliver(chat.id, delivery.seq);
            if (through != null) emit({ type: EVENT.DELIVERY, through });
          }
          if (next) {
            emit({ type: EVENT.NEXT_RUN });
            // The chat's model as it is now: one picked while this turn ran
            // (already checked by its route) is the one the follow-up was sent under.
            start({
              chat, tools, model: store.chats.byId(chat.id)?.model ?? model, lead: next, instructions, thinking, role,
              titleFrom: app.cfg.autoTitle === 'every' ? next.content : null
            });
          }
          // What an automation's record keeps: the error with what lay under it, as nobody watched it happen.
          const failed = run.events.find((event) => event.type === EVENT.ERROR);
          const why = failed && [failed.error, failed.detail].filter(Boolean).join(': ');
          try { onFinish?.({
            ok,
            error: (why as string | undefined) || (run.ac.signal.aborted ? 'Stopped.' : null),
            result
          }); } catch { /* a run observer cannot disrupt chat teardown */ }
          for (const sub of run.subs) { try { sub.end(); } catch { /* already gone */ } }
          run.subs.clear();
          // Held briefly so a client reconnecting a second later still gets the
          // tail of the turn rather than a 404.
          setTimeout(() => { if (runs.get(chat.id) === run) runs.delete(chat.id); }, RETAIN_MS).unref();
          queueMicrotask(() => app.onRunIdle(chat.id));
        } finally {
          release?.();
        }
      }
    })();

    return run;
  }

  /**
   * The user pressed Skip: stop waiting on tools now and force a final answer,
   * ending the active reasoning block when there is one. The next model round
   * is tools-disabled; any reasoning it starts is ended through llama.cpp too.
   */
  async function skipReasoning(chatId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const run = runs.get(chatId);
    if (!run || run.done) return { ok: false, error: 'No active turn is running.' };
    run.skipToAnswer = true;
    // Wake anything waiting on the person, the same way Stop does: the answer
    // is now what matters, not an approval or question.
    for (const { resolve } of run.approvals.values()) resolve('deny');
    run.approvals.clear();
    run.question?.settle('cancelled');
    run.skipAc.abort();
    const active = run.completion;
    if (active && active.cfg.reasoningControl) {
      run.autoSkippedId = active.id;
      return skipProviderReasoning(active.cfg, active.id);
    }
    return { ok: true };
  }

  /** Points one response at a run: the backlog from `from`, then the live rest. */
  function attach(run: Run, res: ServerResponse, from: number) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive'
    });
    let ping: NodeJS.Timeout | undefined;
    // Finish fires when our own end() completes; close fires when the client
    // leaves. Both must stop the timer: a response ended by the run is no
    // longer a place to send keep-alive comments. The error listener covers a
    // late write that Node reports asynchronously rather than from write().
    const cleanup = () => {
      if (ping) clearInterval(ping);
      run.subs.delete(res);
    };
    res.on('finish', cleanup);
    res.on('error', cleanup);
    res.on('close', cleanup);
    for (const ev of run.events.slice(from)) {
      if (!writeToViewer(res, `data: ${JSON.stringify(ev)}\n\n`)) return undefined;
    }
    if (run.done) return res.end();
    if (res.writableEnded || res.destroyed) return undefined;
    run.subs.add(res);
    ping = setInterval(() => { if (!writeToViewer(res, ': ping\n\n')) cleanup(); }, PING_MS);
    ping.unref();
    return undefined;
  }

  return { get, isRunning, isWaiting, start, attach, announceQueue, skipReasoning, toolChoice };
}
