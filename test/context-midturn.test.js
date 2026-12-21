// A single agentic turn can add more tool output between model rounds than the
// prompt at its start. Before the next request the older results go to stubs,
// so the provider never sees a prompt past the model's window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';

const TOOLS = [{ type: 'function', function: { name: 'act', description: '', parameters: { type: 'object', properties: {} } } }];
const BIG = 'x'.repeat(20000);

test('a turn that grows past its window mid-round compacts older tool output before the next request', async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (seen.length === 1) {
        res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'act', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ id: 'c2', choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 't' });
    store.messages.add(chat.id, { role: 'user', content: 'go' });
    const events = [];
    await runChat({
      cfg: {
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', systemPrompt: 'sys',
        compactionSummaryTokens: 256, compactionPadding: 50, compactionTargetPercent: 33,
        maxToolRounds: 4
      },
      chatId: chat.id, store, tools: TOOLS,
      hub: { instructionsBlock: () => '', call: async () => BIG },
      contextWindow: 2000,
      emit: (e) => events.push(e), signal: new AbortController().signal
    });

    const tool = seen[1].messages.find((m) => m.role === 'tool');
    assert.match(tool.content, /^\[compacted: artifact /, 'the next request carries the stub, not the whole result');
    assert.ok(events.some((e) => e.type === 'notice' && /compacted/.test(e.text)), 'the transcript says what happened');
    const row = store.messages.list(chat.id).find((r) => r.role === 'tool');
    assert.ok(row.content.startsWith(BIG), 'the full output stays in the transcript');
    assert.ok(row.stub_text && row.stub_text.length < BIG.length, 'the stored stub is what later turns send');
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
});
