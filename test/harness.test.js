// The tool loop as the model experiences it: what gets run, what gets refused,
// and what the model is told -- driven end to end against a scripted provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { buildBody, FINAL_NO_TOOLS_HINT } from '../server/harness/provider.ts';
import { manageAutomation, runMessage } from '../server/automations/automation.ts';

/** A provider that plays back one scripted reply per request and records every body. */
async function scripted(replies) {
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = reply.calls
        ? { tool_calls: reply.calls.map(([name, args], index) => ({
            index, id: `c${seen.length}_${index}`, type: 'function', function: { name, arguments: args }
          })) }
        : { content: reply.text };
      res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 10 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  return { seen, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => srv.close() };
}

function fakeHub({ idempotent = [], readOnly = [], results = {} } = {}) {
  const calls = [];
  return {
    calls,
    isIdempotent: (name) => idempotent.includes(name),
    readOnlyLabel: (name) => readOnly.includes(name) ? true : false,
    instructionsBlock: () => '',
    call: async (name, args) => {
      calls.push({ name, args });
      return typeof results[name] === 'function' ? results[name](args) : (results[name] ?? `ok ${calls.length}`);
    }
  };
}

const TOOLS = ['snapshot', 'search'].map((name) => ({
  type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {} } }
}));

async function drive(replies, { hub = fakeHub(), cfg = {} } = {}) {
  const provider = await scripted(replies);
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  store.messages.add(chat.id, { role: 'user', content: 'go' });
  const events = [];
  try {
    await runChat({
      cfg: { baseUrl: provider.baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys', maxToolRounds: 4, ...cfg },
      chatId: chat.id, store, tools: TOOLS, hub,
      emit: (e) => events.push(e), signal: new AbortController().signal
    });
  } finally {
    provider.close();
  }
  return { hub, seen: provider.seen, rows: store.messages.list(chat.id), events };
}

test('an identical call to a tool that has not declared itself idempotent runs again', async () => {
  const { hub } = await drive([
    { calls: [['snapshot', '{}']] },
    { calls: [['snapshot', '{}']] },
    { text: 'done' }
  ]);
  assert.equal(hub.calls.length, 2, 'the page may have changed between the two snapshots');
});

test('an idempotent repeat is skipped, but nested arguments that differ are not a repeat', async () => {
  const { hub, rows } = await drive([
    { calls: [['search', '{"q":{"text":"a"}}']] },
    { calls: [['search', '{"q":{"text":"b"}}']] },
    { calls: [['search', '{"q":{"text":"a"}}']] },
    { text: 'done' }
  ], { hub: fakeHub({ idempotent: ['search'] }) });

  assert.deepEqual(hub.calls.map((c) => c.args.q.text), ['a', 'b'], 'b is a new query; the second a is not');
  const skipped = rows.filter((r) => r.role === 'tool' && /^Skipped/.test(r.content));
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].content, /round 1/);
});

test('malformed arguments are refused, not run on defaults', async () => {
  const { hub, rows } = await drive([
    { calls: [['search', '{"q": "unterminated']] },
    { text: 'done' }
  ]);
  assert.equal(hub.calls.length, 0);
  const result = rows.find((r) => r.role === 'tool');
  assert.match(result.content, /were not valid JSON/);
  assert.match(result.content, /tool was not called/);
});

test('a local final pass keeps the tools and stops calls with a hint; a remote one keeps tool_choice none', () => {
  const plan = { turn: [{ role: 'user', content: 'go' }], tools: TOOLS, lastCall: true, epochIndex: -1 };
  const local = buildBody({ baseUrl: 'http://127.0.0.1:8080/v1', model: 'm', systemPrompt: 'sys' }, plan, new Set());
  assert.deepEqual(local.tools, TOOLS, 'local engines keep the tool block in the prompt');
  assert.equal(local.tool_choice, undefined);
  assert.equal(local.messages.at(-1).content, FINAL_NO_TOOLS_HINT);
  const remote = buildBody({ baseUrl: 'https://api.example.com/v1', model: 'm', systemPrompt: 'sys' }, plan, new Set());
  assert.deepEqual(remote.tools, TOOLS);
  assert.equal(remote.tool_choice, 'none');
  assert.notEqual(remote.messages.at(-1).content, FINAL_NO_TOOLS_HINT);
});

test('three failed results from one tool force a final tools-disabled answer', async () => {
  const { hub, seen, rows, events } = await drive([
    { calls: [['search', '{"q":"1"}']] },
    { calls: [['search', '{"q":"2"}']] },
    { calls: [['search', '{"q":"3"}']] },
    { text: 'Answer from what was already gathered.' }
  ], { hub: fakeHub({ results: { search: 'Error: no captions found' } }) });

  assert.equal(hub.calls.length, 3, 'the third failure is the last call tried');
  assert.equal(seen.length, 4, 'the next round is the answer, not another tool call');
  assert.equal(seen[3].tool_choice, undefined);
  assert.equal(seen[3].messages.at(-1).content, FINAL_NO_TOOLS_HINT);
  assert.ok(events.some((e) => e.type === 'notice' && /repeating without making progress/.test(e.text)));
  assert.match(rows.filter((r) => r.role === 'tool').at(-1).content, /Repeated failures from "search"/);
  assert.equal(rows.at(-1).content, 'Answer from what was already gathered.');
});

test('three repeated successful results from one read-only tool force a final answer', async () => {
  const url = 'https://www.youtube.com/watch?v=6z-ufrGnZ5k';
  const id = '6z-ufrGnZ5k';
  const { hub, seen, rows, events } = await drive([
    { calls: [['search', JSON.stringify({ q: url })]] },
    { calls: [['search', JSON.stringify({ q: id })]] },
    { calls: [['search', JSON.stringify({ q: url })]] },
    { calls: [['search', JSON.stringify({ q: id })]] },
    { text: 'Answer from what I have.' }
  ], {
    hub: fakeHub({ readOnly: ['search'], results: { search: (args) => `Transcript for ${args.q}: the same body.` } }),
    cfg: { maxToolRounds: 8 }
  });

  assert.equal(hub.calls.length, 4, 'the fourth identical result is the last call tried');
  assert.equal(seen.length, 5, 'the next round is the tools-disabled answer');
  assert.equal(seen[4].tool_choice, undefined);
  assert.equal(seen[4].messages.at(-1).content, FINAL_NO_TOOLS_HINT);
  assert.ok(events.some((e) => e.type === 'notice' && /repeating without making progress/.test(e.text)));
  assert.match(rows.filter((r) => r.role === 'tool').at(-1).content, /No new information from "search" after repeated calls/);
  assert.equal(rows.at(-1).content, 'Answer from what I have.');
});

test('a large repeated result is no progress even without a read-only annotation', async () => {
  const body = 'The same long transcript. '.repeat(80);
  const { hub, seen, rows } = await drive([
    { calls: [['search', '{"q":"a"}']] },
    { calls: [['search', '{"q":"b"}']] },
    { calls: [['search', '{"q":"c"}']] },
    { calls: [['search', '{"q":"d"}']] },
    { text: 'Answer from what I have.' }
  ], {
    hub: fakeHub({ results: { search: body } }),
    cfg: { maxToolRounds: 8 }
  });

  assert.equal(hub.calls.length, 4);
  assert.equal(seen[4].tool_choice, undefined);
  assert.equal(seen[4].messages.at(-1).content, FINAL_NO_TOOLS_HINT);
  assert.match(rows.filter((r) => r.role === 'tool').at(-1).content, /No new information from "search"/);
});

test('short repeated statuses from a non-read-only tool are not treated as a no-progress loop', async () => {
  const { hub, seen, events } = await drive([
    { calls: [['snapshot', '{}']] },
    { calls: [['snapshot', '{}']] },
    { calls: [['snapshot', '{}']] },
    { calls: [['snapshot', '{}']] },
    { text: 'done' }
  ], {
    hub: fakeHub({ results: { snapshot: 'ok' } }),
    cfg: { maxToolRounds: 8 }
  });

  assert.equal(hub.calls.length, 4, 'each snapshot may follow a real state change');
  assert.ok(!events.some((e) => e.type === 'notice' && /repeating without making progress/.test(e.text)));
  assert.notEqual(seen.at(-1).tool_choice, 'none');
});

test('a success clears a tool\'s failure streak', async () => {
  const { hub, seen, events } = await drive([
    { calls: [['search', '{"q":"1"}']] },
    { calls: [['search', '{"q":"2"}']] },
    { calls: [['search', '{"q":"3"}']] },
    { text: 'done' }
  ], { hub: fakeHub({ results: { search: (args) => args.q === '3' ? 'found it' : 'Error: no captions found' } }) });

  assert.equal(hub.calls.length, 3);
  assert.ok(!events.some((e) => e.type === 'notice' && /repeating without making progress/.test(e.text)));
  assert.notEqual(seen.at(-1).tool_choice, 'none', 'the normal answer after the success was not forced');
});

test('the budget rides in the system prompt and on each round\'s last result, never as a mid-conversation system message', async () => {
  const { seen, rows } = await drive([
    { calls: [['snapshot', '{}'], ['search', '{"q":"x"}']] },
    { calls: [['search', '{"q":"y"}']] },
    { text: 'done' }
  ], { cfg: { timezone: 'UTC' } });

  for (const body of seen) {
    assert.equal(body.messages.filter((m) => m.role === 'system').length, 1);
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[0].content, /^sys\n\n# Harness\nToday is /);
    assert.match(body.messages[0].content, /up to 4 rounds/);
  }
  assert.equal(seen[0].messages[0].content, seen[2].messages[0].content, 'same system bytes every round');

  const tools = rows.filter((r) => r.role === 'tool');
  assert.doesNotMatch(tools[0].content, /Tool budget/, 'only the last result of a round carries it');
  assert.match(tools[1].content, /\[Tool budget: 3 rounds of 4 left\.\]$/);
  assert.match(tools[2].content, /\[Tool budget: 2 rounds of 4 left -- stop broadening/);

  // What round two sent is exactly what the store rebuilds: the footer is
  // part of the history, not a note that comes and goes.
  const sentTool = seen[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === tools[1].tool_call_id);
  assert.equal(sentTool.content, tools[1].content);
});

test('the last budgeted round says the budget is spent, and the final pass has tools refused', async () => {
  const { seen, rows } = await drive([
    { calls: [['search', '{"q":"1"}']] },
    { calls: [['search', '{"q":"2"}']] },
    { text: 'answer' }
  ], { cfg: { maxToolRounds: 2 } });

  assert.match(rows.filter((r) => r.role === 'tool').at(-1).content, /Tool budget spent \(2 rounds used\)/);
  assert.equal(seen.at(-1).tool_choice, undefined);
  assert.equal(seen.at(-1).messages.at(-1).content, FINAL_NO_TOOLS_HINT);
  assert.ok(!rows.some((r) => r.content === FINAL_NO_TOOLS_HINT), 'the hint is never stored');
  assert.deepEqual(seen.at(-1).messages.slice(0, seen.at(-2).messages.length), seen.at(-2).messages,
    'the forced final pass leaves the earlier prompt unchanged');
  assert.deepEqual(seen.at(-1).tools, seen.at(-2).tools);
});



/* ---------- automations ---------- */

test('a scheduled run cannot create or trigger automations, but can still adjust one', async () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const ctx = { store, chatId: chat.id, unattended: true, triggerAutomation: async () => ({ ok: true }) };

  assert.match(
    await manageAutomation({ action: 'create', name: 'n', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC' }, ctx),
    /not available inside a scheduled run/
  );
  assert.match(await manageAutomation({ action: 'trigger', id: 'x' }, ctx), /not available inside a scheduled run/);

  const made = JSON.parse(await manageAutomation(
    { action: 'create', name: 'n', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC' },
    { ...ctx, unattended: false }
  ));
  const updated = JSON.parse(await manageAutomation({ action: 'update', id: made.id, enabled: false }, ctx));
  assert.equal(updated.enabled, false);
});

test('the run message says nobody is there to answer', () => {
  const text = runMessage({ name: 'digest', cron: '0 9 * * *', timezone: 'UTC', prompt: 'summarise the news' });
  assert.match(text, /unattended run: no one is present/);
  assert.match(text, /summarise the news$/);
});

/* ---------- dropping old turns ---------- */

import { planWindow, windowRows } from '../server/chat/compact.ts';
import { toWire } from '../server/store/index.ts';

function chatter(store, turns, size = 4000) {
  const chat = store.chats.create({ title: 't' });
  for (let i = 0; i < turns; i++) {
    store.messages.add(chat.id, { role: 'user', content: `q${i} ` + 'u'.repeat(size) });
    store.messages.add(chat.id, { role: 'assistant', content: `a${i} ` + 'a'.repeat(size) });
  }
  return chat;
}

test('the window cuts on a user message, down to the target, and never into the kept turns', () => {
  const store = new Store(':memory:');
  const chat = chatter(store, 10); // ~20k tokens, 2k per turn
  const rows = store.messages.list(chat.id);

  assert.equal(planWindow(rows, { maxTokens: 50000, targetTokens: 25000, keepTurns: 2, toWire }), null);

  const cut = planWindow(rows, { maxTokens: 15000, targetTokens: 7000, keepTurns: 2, toWire });
  const kept = rows.filter((r) => r.seq >= cut);
  assert.equal(kept[0].role, 'user');
  assert.ok(kept.length / 2 <= 3.5 && kept.length / 2 >= 3, `about 7k of 2k turns, got ${kept.length / 2}`);

  const tight = planWindow(rows, { maxTokens: 100, targetTokens: 50, keepTurns: 2, toWire });
  assert.equal(rows.filter((r) => r.seq >= tight).length, 4, 'the last two turns stay whatever they cost');

  const shown = windowRows(rows, cut);
  assert.match(shown[0].content, /^\[Earlier conversation omitted: \d+ messages before this point/);
  assert.deepEqual(windowRows(rows, cut), shown, 'deterministic');
});

/* ---------- empty answers and tool names ---------- */

import { uniqueName } from '../server/mcp.ts';

test('a final pass that comes back empty says so instead of storing a blank answer', async () => {
  const { rows } = await drive([
    { calls: [['search', '{"q":"1"}']] },
    { calls: [['search', '{"q":"2"}']] } // ignores tool_choice: none on the final pass
  ], { cfg: { maxToolRounds: 1 } });
  const last = rows.at(-1);
  assert.equal(last.role, 'assistant');
  assert.equal(last.tool_calls_json, null);
  assert.match(last.content, /^\(No answer: tool use ended/);
});

test('an empty reply mid-budget is marked too', async () => {
  const { rows } = await drive([{ text: '' }]);
  assert.equal(rows.at(-1).content, '(The model returned an empty reply.)');
});

test('flattened tool names never collide', () => {
  const taken = new Map();
  const add = (raw) => { const n = uniqueName(raw, taken); taken.set(n, raw); return n; };

  assert.equal(add('srv__a.b'), 'srv__a_b');
  assert.equal(add('srv__a_b'), 'srv__a_b_2', 'sanitising made these two the same');

  const long = 'x'.repeat(70);
  const one = add(`srv__${long}1`);
  const two = add(`srv__${long}2`);
  assert.equal(one.length, 64);
  assert.equal(two.length, 64);
  assert.notEqual(one, two, 'truncation made these two the same');

  assert.equal(add('expand_context'), 'expand_context_2', 'a built-in name is never shadowed');
});

/* ---------- approval ---------- */

function gatedHub({ readOnly = [], local = [] } = {}) {
  return { ...fakeHub(), isReadOnly: (n) => readOnly.includes(n), isLocal: (n) => local.includes(n) };
}

async function gated(replies, { hub, cfg = {}, answers = [], unattended = false }) {
  const provider = await scripted(replies);
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  store.messages.add(chat.id, { role: 'user', content: 'go' });
  const asked = [];
  const events = [];
  try {
    await runChat({
      cfg: { baseUrl: provider.baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys', toolApproval: 'writes', ...cfg },
      chatId: chat.id, store, tools: TOOLS, hub, unattended,
      emit: (e) => events.push(e), signal: new AbortController().signal,
      approve: async (call) => { asked.push(call.name); return answers.shift() ?? 'deny'; }
    });
  } finally {
    provider.close();
  }
  return { asked, events, rows: store.messages.list(chat.id), calls: hub.calls };
}

test('a write waits for the user, and a denied call is never run', async () => {
  const { asked, calls, rows, events } = await gated(
    [{ calls: [['snapshot', '{}']] }, { text: 'ok' }],
    { hub: gatedHub(), answers: ['deny'] }
  );
  assert.deepEqual(asked, ['snapshot']);
  assert.equal(calls.length, 0);
  assert.match(rows.find((r) => r.role === 'tool').content, /^The user declined this call/);
  assert.deepEqual(events.filter((e) => e.type.startsWith('approval')).map((e) => e.type), ['approval', 'approval_done']);
});

test('"always allow" runs the call and stops asking for that tool within the turn', async () => {
  const { asked, calls } = await gated(
    [{ calls: [['snapshot', '{}']] }, { calls: [['snapshot', '{"x":1}']] }, { text: 'ok' }],
    { hub: gatedHub(), answers: ['always'] }
  );
  assert.deepEqual(asked, ['snapshot'], 'asked once');
  assert.equal(calls.length, 2);
});

test('read-only tools, overrides and the built-ins decide who asks', async () => {
  const readOnly = await gated([{ calls: [['search', '{}']] }, { text: 'ok' }], { hub: gatedHub({ readOnly: ['search'] }) });
  assert.deepEqual(readOnly.asked, [], 'a declared read never asks under "writes"');

  const forced = await gated([{ calls: [['search', '{}']] }, { text: 'ok' }],
    { hub: gatedHub({ readOnly: ['search'] }), cfg: { confirmTools: ['search'] }, answers: ['allow'] });
  assert.deepEqual(forced.asked, ['search'], 'confirmTools wins over read-only');

  const trusted = await gated([{ calls: [['snapshot', '{}']] }, { text: 'ok' }],
    { hub: gatedHub(), cfg: { autoApproveTools: ['snapshot'] } });
  assert.deepEqual(trusted.asked, []);

  const builtin = await gated([{ calls: [['snapshot', '{}']] }, { text: 'ok' }],
    { hub: gatedHub({ local: ['snapshot'] }), cfg: { toolApproval: 'all', confirmTools: ['snapshot'] } });
  assert.deepEqual(builtin.asked, [], 'the harness\'s own tools never ask');
  assert.equal(builtin.calls.length, 1);
});

test('a scheduled run refuses a call that would ask, without asking anyone', async () => {
  const { asked, calls, rows } = await gated(
    [{ calls: [['snapshot', '{}']] }, { text: 'ok' }],
    { hub: gatedHub(), unattended: true }
  );
  assert.deepEqual(asked, []);
  assert.equal(calls.length, 0);
  assert.match(rows.find((r) => r.role === 'tool').content, /unattended scheduled run/);
});
