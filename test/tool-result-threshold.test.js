// The configured tool-result threshold stubs an individual long result as it
// arrives; it does not wait for the whole prompt to come under pressure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { DEFAULTS } from '../server/config/config.ts';
import { buildPatch, fromConfig } from '../web/src/panels/settings/draft.ts';

const BIG = 'x'.repeat(20000);

async function runTool(result, { threshold = 0, name = 'act' } = {}) {
  const seen = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (seen.length === 1) {
        res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ id: 'c2', choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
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
    const tool = [{ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {} } } }];
    await runChat({
      cfg: {
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', systemPrompt: 'sys',
        maxToolRounds: 2, toolResultCompactionTokens: threshold
      },
      chatId: chat.id, store, tools: tool,
      hub: { instructionsBlock: () => '', call: async () => result },
      emit: (e) => events.push(e), signal: new AbortController().signal
    });
    return {
      seen,
      events,
      row: store.messages.list(chat.id).find((r) => r.role === 'tool')
    };
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
}

test('a result over the threshold is compacted as soon as it arrives', async () => {
  const { seen, events, row } = await runTool(BIG, { threshold: 1000 });
  const wire = seen[1].messages.find((m) => m.role === 'tool');
  assert.match(wire.content, /^\[compacted: artifact /, 'the next model request carries the stub');
  assert.equal(wire.content, row.stub_text);
  assert.ok(row.content.startsWith(BIG), 'the full output stays in the transcript');
  assert.ok(row.stub_text.length < row.content.length);
  assert.equal(events.find((e) => e.type === 'tool_result').result, BIG, 'the live tool result is still the full output');
  assert.ok(events.some((e) => e.type === 'notice' && /compacted for context/.test(e.text)));
});

test('a result under the threshold stays whole', async () => {
  const { seen, row } = await runTool('small', { threshold: 1000 });
  assert.ok(seen[1].messages.find((m) => m.role === 'tool').content.startsWith('small'));
  assert.equal(row.stub_text, null);
});

test('the default zero leaves the result whole without context pressure', async () => {
  const { seen, row } = await runTool(BIG, { threshold: 0 });
  assert.ok(seen[1].messages.find((m) => m.role === 'tool').content.startsWith(BIG));
  assert.equal(row.stub_text, null);
});

test('expand_context output is not compacted on arrival', async () => {
  const { seen, row } = await runTool(BIG, { threshold: 1000, name: 'expand_context' });
  assert.ok(seen[1].messages.find((m) => m.role === 'tool').content.startsWith(BIG));
  assert.equal(row.stub_text, null);
});

test('the threshold round-trips through the settings draft, including zero', () => {
  const on = fromConfig({ ...DEFAULTS, toolResultCompactionTokens: 2048 });
  assert.equal(on.form.toolResultCompactionTokens, '2048');
  assert.equal(buildPatch(on, { admin: true, lockedKeys: new Set() }).toolResultCompactionTokens, 2048);
  const off = fromConfig({ ...DEFAULTS, toolResultCompactionTokens: 0 });
  assert.equal(off.form.toolResultCompactionTokens, '0');
  assert.equal(buildPatch(off, { admin: true, lockedKeys: new Set() }).toolResultCompactionTokens, 0);
});
