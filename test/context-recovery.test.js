// A provider can know better than our characters/4 estimate that a request is
// too large. In that case the turn compacts once more and retries; the full
// transcript and the retry remain visible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { CHECKPOINT_PROMPT } from '../server/harness/checkpoint.ts';

const GOOD = ['Objective', 'User constraints', 'Decisions', 'Verified findings',
  'Assumptions and uncertainty', 'Unfinished work'].map((h) => `## ${h}\nNone`).join('\n');

test('a provider context refusal compacts further and retries once', async () => {
  const seen = [];
  let chatRequests = 0;
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const b = JSON.parse(raw);
      const isSummary = b.messages[0]?.content === CHECKPOINT_PROMPT;
      seen.push({ isSummary, messages: b.messages.length, body: b });
      if (!isSummary && chatRequests++ === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 10000 tokens; the request is too large.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: isSummary ? GOOD : 'ok' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 't' });
    for (let i = 0; i < 30; i++) {
      store.messages.add(chat.id, { role: 'user', content: `old user ${i} ` + 'x'.repeat(200) });
      store.messages.add(chat.id, { role: 'assistant', content: `old reply ${i} ` + 'y'.repeat(200) });
    }
    store.messages.add(chat.id, { role: 'user', content: 'latest question' });
    const events = [];
    await runChat({
      cfg: {
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', systemPrompt: 'sys',
        compactionSummaryTokens: 256, compactionPadding: 50, compactionTargetPercent: 33
      },
      chatId: chat.id, store, tools: [], hub: { instructionsBlock: () => '', call: async () => '' },
      contextWindow: 10000, emit: (e) => events.push(e), signal: new AbortController().signal
    });
    const chats = seen.filter((s) => !s.isSummary);
    assert.equal(chats.length, 2, 'the failed request was tried once more after compacting');
    assert.ok(chats[1].messages < chats[0].messages, 'the retry carried a compacted conversation');
    assert.ok(seen.some((s) => s.isSummary), 'the dropped turns were summarised');
    assert.ok(events.some((e) => e.type === 'notice' && /refused the request as too large/.test(e.text)));
    assert.ok(store.messages.list(chat.id).some((m) => m.role === 'assistant' && m.content === 'ok'));
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
});
