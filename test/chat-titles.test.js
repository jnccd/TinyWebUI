// A new chat is named by its model from the conversation so far, after the
// answer; a rename made meanwhile wins, and the setting turns it off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Store } from '../server/store/index.ts';
import { DEFAULTS, configProblems } from '../server/config/config.ts';
import { buildPatch, fromConfig } from '../web/src/panels/settings/draft.ts';
import { createRuns } from '../server/chat/runs.ts';
import { TITLE_INSTRUCTION, TITLE_PROMPT, cleanTitle, titleSource, writeTitle, writeTitleFromConversation } from '../server/harness/title.ts';

/** A provider that answers title requests with the given titles and anything else with `answer`. */
async function provider({ title = 'Paris trip planning', titles: titleList = null, answer = 'ok', delay = 0 } = {}) {
  const turns = [];
  const titles = [];
  const order = [];
  let titleIndex = 0;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body);
      const isTitle = b.messages[0].content === TITLE_PROMPT || b.messages.at(-1)?.content === TITLE_INSTRUCTION;
      (isTitle ? titles : turns).push(b);
      order.push(isTitle ? 'title' : 'turn');
      const tone = isTitle ? (Array.isArray(titleList) ? titleList[Math.min(titleIndex++, titleList.length - 1)] : title) : answer;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: tone }, finish_reason: 'stop' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 5 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }, isTitle ? delay : 0);
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  return { turns, titles, order, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => srv.close() };
}

/** Runs one turn of `chat` to its end and returns what it streamed. */
function runTurn(store, chat, p, { cfg = {}, titleFrom = null } = {}) {
  const app = {
    store, cfg: { ...DEFAULTS, baseUrl: p.baseUrl, apiKey: 'k', model: 'm', ...cfg },
    hub: { instructionsBlock: () => '', call: async () => '' },
    retrieval: { ingest: async () => {} }, onRunIdle: () => {}
  };
  const runs = createRuns(app);
  return new Promise((resolve) => {
    const run = runs.start({ chat, tools: [], titleFrom, onFinish: () => resolve(run.events) });
  });
}

test('a reply is cut down to its title', () => {
  assert.equal(cleanTitle('"Planning a trip to Paris."'), 'Planning a trip to Paris');
  assert.equal(cleanTitle('Title: **Weekend hiking plan**\nextra line'), 'Weekend hiking plan');
  assert.equal(cleanTitle('<think>the user wants a name</think>\n\nBudget spreadsheet help'), 'Budget spreadsheet help');
  assert.equal(cleanTitle('# Rust lifetimes'), 'Rust lifetimes');
  assert.equal(cleanTitle('<think>still thinking when the cap hit'), '');
  assert.equal(cleanTitle('   '), '');
  assert.ok(cleanTitle('word '.repeat(40)).length <= 80);
});

test('the title source carries the whole conversation, not just the latest exchange', () => {
  const source = titleSource([
    { role: 'user', content: 'Help me plan three days in Paris in May' },
    { role: 'assistant', content: 'Start with the Louvre, then the Marais.' },
    { role: 'user', content: 'Add a day for Versailles.' },
    { role: 'tool', content: 'search result that is not conversation' },
    { role: 'assistant', content: 'Move the second day to Versailles.' }
  ]);
  assert.match(source, /^Conversation so far:/);
  assert.match(source, /User: Help me plan three days in Paris in May/);
  assert.match(source, /Assistant: Start with the Louvre, then the Marais\./);
  assert.match(source, /User: Add a day for Versailles\./);
  assert.match(source, /Assistant: Move the second day to Versailles\./);
  assert.doesNotMatch(source, /search result that is not conversation/);
  assert.ok(source.length <= 6000);
});

test('a long conversation is shortened per message and keeps every turn', () => {
  const huge = 'word '.repeat(1000).trim();
  const source = titleSource([
    { role: 'user', content: `first ${huge}` },
    { role: 'assistant', content: `second ${huge}` },
    { role: 'user', content: `third ${huge}` }
  ]);
  assert.ok(source.length <= 6000);
  assert.match(source, /User: first /);
  assert.match(source, /Assistant: second /);
  assert.match(source, /User: third /);
});

test('the title request carries only the conversation, no tools and no thinking', async () => {
  const p = await provider();
  try {
    const usage = [];
    const source = titleSource([
      { role: 'user', content: 'Help me plan three days in Paris in May' },
      { role: 'assistant', content: 'Start with the Louvre, then the Marais.' }
    ]);
    const title = await writeTitle({
      cfg: { baseUrl: p.baseUrl, apiKey: 'k', model: 'm', extraBody: { tools: [{}], tool_choice: 'required' }, thinkingLevel: 'high' },
      source, emit: () => {}, onUsage: (u) => usage.push(u)
    });
    assert.equal(title, 'Paris trip planning');
    const [req] = p.titles;
    assert.equal(req.messages.length, 2);
    assert.equal(req.messages[1].content, source);
    assert.match(req.messages[1].content, /^Conversation so far:/);
    assert.match(req.messages[1].content, /User: Help me plan/);
    assert.match(req.messages[1].content, /Assistant: Start with the Louvre/);
    assert.equal(req.tools, undefined);
    assert.equal(req.tool_choice, undefined);
    assert.equal(usage.length, 1, 'billed usage is reported');
  } finally { p.close(); }
});

test('a local title request extends the chat prompt with the same system prompt and tools', async () => {
  const p = await provider();
  try {
    const tools = [{ type: 'function', function: { name: 'search', description: 'find things', parameters: { type: 'object', properties: {} } } }];
    const messages = [
      { role: 'user', content: 'Help me plan Paris' },
      { role: 'assistant', content: 'Louvre, then the Marais.' }
    ];
    const cfg = { baseUrl: p.baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys' };
    const title = await writeTitleFromConversation({ cfg, tools, messages, chatId: 'c1', emit: () => {} });
    assert.equal(title, 'Paris trip planning');
    const [req] = p.titles;
    assert.equal(req.messages[0].role, 'system');
    assert.equal(req.messages[0].content, 'sys');
    assert.deepEqual(req.messages.slice(1, -1), messages);
    assert.equal(req.messages.at(-1).content, TITLE_INSTRUCTION);
    assert.deepEqual(req.tools, tools, 'the tool block stays for the prefix');
    assert.equal(req.tool_choice, undefined, 'the title instruction, not tool_choice, stops tools');
  } finally { p.close(); }
});

test('a new chat is named after the first answer, and the title request sees that answer', async () => {
  const p = await provider({ title: 'Aurora footage', answer: 'The video shows bright aurora over a snowy landscape.' });
  const store = new Store(':memory:');
  try {
    const request = 'https://youtu.be/example';
    const chat = store.chats.create({ title: request });
    store.messages.add(chat.id, { role: 'user', content: request });
    const events = await runTurn(store, chat, p, { titleFrom: request });
    assert.deepEqual(p.order, ['turn', 'title'], 'the title is asked only after the answer');
    const titleReq = p.titles[0];
    assert.equal(titleReq.messages[0].content, p.turns[0].messages[0].content, 'same system prompt as the chat');
    assert.deepEqual(titleReq.messages.slice(0, p.turns[0].messages.length), p.turns[0].messages,
      'the title request extends the last chat prompt');
    assert.equal(titleReq.messages[1].content, request);
    assert.equal(titleReq.messages[2].content, 'The video shows bright aurora over a snowy landscape.');
    assert.equal(titleReq.messages.at(-1).content, TITLE_INSTRUCTION);
    assert.ok(!store.messages.list(chat.id).some((m) => m.content === TITLE_INSTRUCTION), 'the title instruction is never stored');
    assert.equal(store.chats.byId(chat.id).title, 'Aurora footage');
    assert.ok(events.some((e) => e.type === 'chat' && e.title === 'Aurora footage'));
    assert.equal(p.turns.length, 1, 'the turn itself ran as usual');
  } finally { p.close(); store.close?.(); }
});

test('a rename made while the title was on its way is kept', async () => {
  const p = await provider({ delay: 150 });
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 'first message' });
    store.messages.add(chat.id, { role: 'user', content: 'first message' });
    const done = runTurn(store, chat, p, { titleFrom: 'first message' });
    setTimeout(() => store.chats.rename(chat.id, 'My own name', null), 50);
    await done;
    assert.equal(store.chats.byId(chat.id).title, 'My own name');
  } finally { p.close(); store.close?.(); }
});

test('with autoTitle off no title is asked for, and later turns never ask', async () => {
  const p = await provider();
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 'first message' });
    store.messages.add(chat.id, { role: 'user', content: 'first message' });
    await runTurn(store, chat, p, { titleFrom: 'first message', cfg: { autoTitle: false } });
    await runTurn(store, chat, p, { titleFrom: null });
    assert.equal(p.titles.length, 0);
    assert.equal(store.chats.byId(chat.id).title, 'first message');
  } finally { p.close(); store.close?.(); }
});

test('autoTitle every refreshes the title after each answer and keeps a manual rename', async () => {
  const p = await provider({ titles: ['First title', 'Second title', 'Third title'], answer: 'An answer.' });
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 'first' });
    store.messages.add(chat.id, { role: 'user', content: 'first' });
    await runTurn(store, chat, p, { titleFrom: 'first', cfg: { autoTitle: 'every' } });
    assert.equal(store.chats.byId(chat.id).title, 'First title');
    assert.equal(p.titles.length, 1);

    store.messages.add(chat.id, { role: 'user', content: 'second' });
    await runTurn(store, chat, p, { titleFrom: 'second', cfg: { autoTitle: 'every' } });
    assert.equal(store.chats.byId(chat.id).title, 'Second title');
    assert.equal(p.titles.length, 2);
    assert.ok(p.titles[1].messages.some((m) => m.role === 'user' && m.content === 'first'));
    assert.ok(p.titles[1].messages.some((m) => m.role === 'user' && m.content === 'second'));
    assert.ok(p.titles[1].messages.some((m) => m.role === 'assistant' && m.content === 'An answer.'));
    assert.equal(p.titles[1].messages.at(-1).content, TITLE_INSTRUCTION);

    store.chats.rename(chat.id, 'My own name', null);
    store.messages.add(chat.id, { role: 'user', content: 'third' });
    await runTurn(store, chat, p, { titleFrom: 'third', cfg: { autoTitle: 'every' } });
    assert.equal(store.chats.byId(chat.id).title, 'My own name');
    assert.equal(p.titles.length, 2, 'a manually renamed chat does not ask again');
  } finally { p.close(); store.close?.(); }
});

test('an assistant thread keeps the assistant name as its title', async () => {
  const p = await provider({ title: 'Should not be used' });
  const store = new Store(':memory:');
  try {
    const assistant = store.assistants.create({ name: 'Chef', prompt: 'You cook.' }, {}, null);
    const { chat } = store.chats.threadFor(assistant.id, assistant.def.name, null);
    store.messages.add(chat.id, { role: 'user', content: 'What is for dinner?' });
    await runTurn(store, chat, p, { titleFrom: 'What is for dinner?', cfg: { autoTitle: 'every' } });
    assert.equal(store.chats.byId(chat.id).title, 'Chef');
    assert.equal(p.titles.length, 0);
  } finally { p.close(); store.close?.(); }
});

test('the config accepts every as a title mode and refuses an unknown one', () => {
  const cfg = { ...DEFAULTS, authMode: 'local' };
  assert.deepEqual(configProblems({ ...cfg, autoTitle: 'every' }), []);
  assert.match(configProblems({ ...cfg, autoTitle: 'sometimes' }).join(), /autoTitle must be one of false, true, every/);
});

test('the settings draft round-trips the every title mode', () => {
  const draft = fromConfig({ ...DEFAULTS, autoTitle: 'every' });
  assert.equal(draft.form.autoTitle, 'every');
  assert.equal(buildPatch(draft, { admin: true, lockedKeys: new Set() }).autoTitle, 'every');
});

test('a real server refreshes the title after every message until a manual rename', async () => {
  const p = await provider({ titles: ['First title', 'Second title', 'Third title'], answer: 'An answer.' });
  const { start } = await import('../server/server.ts');
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile: false, dbPath: ':memory:', mcpServers: {},
    config: { authMode: 'local', baseUrl: p.baseUrl, apiKey: 'k', model: 'm', autoTitle: 'every', retrieval: { mode: 'lexical' } }
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const send = async (message) => {
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: 'every-title', message })
    });
    await res.text();
    return res.status;
  };
  try {
    assert.equal(await send('first'), 200);
    assert.equal((await (await fetch(`${base}/api/chats/every-title`)).json()).title, 'First title');
    assert.equal(await send('second'), 200);
    assert.equal((await (await fetch(`${base}/api/chats/every-title`)).json()).title, 'Second title');
    assert.equal(p.titles.length, 2);
    assert.ok(p.titles[1].messages.some((m) => m.role === 'user' && m.content === 'first'));
    assert.ok(p.titles[1].messages.some((m) => m.role === 'user' && m.content === 'second'));
    assert.equal(p.titles[1].messages.at(-1).content, TITLE_INSTRUCTION);

    const renamed = await fetch(`${base}/api/chats/every-title`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'My own name' })
    });
    assert.equal(renamed.status, 200);
    assert.equal(await send('third'), 200);
    assert.equal((await (await fetch(`${base}/api/chats/every-title`)).json()).title, 'My own name');
    assert.equal(p.titles.length, 2, 'no title request after a manual rename');
  } finally {
    await srv.shutdown();
    p.close();
  }
});

test('pinning keeps a chat at the top of the list without counting as activity', () => {
  const store = new Store(':memory:');
  const old = store.chats.create({ title: 'old', createdAt: 1000 });
  const fresh = store.chats.create({ title: 'fresh' });
  const before = store.chats.byId(old.id).updated_at;
  assert.ok(store.chats.pin(old.id, true, null));
  assert.equal(store.chats.byId(old.id).updated_at, before);
  // Even past the limit, a pinned chat is listed.
  const [first] = store.chats.list(1, null);
  assert.equal(first.id, old.id);
  assert.ok(first.pinned_at > 0);
  store.chats.pin(old.id, false, null);
  assert.equal(store.chats.byId(old.id).pinned_at, null);
  assert.equal(store.chats.list(1, null)[0].id, fresh.id);
});
