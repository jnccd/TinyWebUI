// The live request phase is inferred from the stream: request out, headers
// back, then the first generated token. The rate is estimated while drafting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('a slow stream reports connecting, reading, drafting, and a live rate', async () => {
  const events = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      }, 500);
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 't' });
    store.messages.add(chat.id, { role: 'user', content: 'go' });
    await runChat({
      cfg: {
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', systemPrompt: 'sys',
        maxToolRounds: 1
      },
      chatId: chat.id, store, tools: [],
      hub: { instructionsBlock: () => '', call: async () => '' },
      emit: (e) => events.push(e), signal: new AbortController().signal
    });
    const phases = events.filter((e) => e.type === 'phase');
    assert.deepEqual(phases.slice(0, 3).map((e) => e.phase), ['connecting', 'reading', 'drafting']);
    assert.ok(phases.some((e) => e.phase === 'drafting' && typeof e.tps === 'number' && e.tps > 0),
      'the interval reports a positive estimated rate while drafting');
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
});

test('an aborted stream does not leave a rate timer running', async () => {
  const events = [];
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`);
      // Deliberately leave the stream open.
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 't' });
    store.messages.add(chat.id, { role: 'user', content: 'go' });
    const ac = new AbortController();
    const running = runChat({
      cfg: {
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', systemPrompt: 'sys',
        maxToolRounds: 1
      },
      chatId: chat.id, store, tools: [],
      hub: { instructionsBlock: () => '', call: async () => '' },
      emit: (e) => events.push(e), signal: ac.signal
    });
    await tick(400);
    ac.abort();
    await assert.rejects(running);
    const count = events.filter((e) => e.type === 'phase').length;
    await tick(600);
    assert.equal(events.filter((e) => e.type === 'phase').length, count, 'no phase ticks after the abort');
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
});
