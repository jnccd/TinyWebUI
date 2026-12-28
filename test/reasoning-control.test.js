// llama.cpp can end a running reasoning block on request. The control route is
// probed once per connection; the chat request is armed, its completion id is
// captured, and Skip reasoning targets that id without exposing it to the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { DEFAULTS } from '../server/config/config.ts';
import { createRuns } from '../server/chat/runs.ts';
import { localInferenceEndpoint, reasoningControlSupported, skipReasoning } from '../server/harness/reasoning_control.ts';

test('the control route is found, probed once, and targets the completion id', async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url === '/chat/completions/control') {
        const parsed = JSON.parse(body);
        seen.push({ url: req.url, body: parsed, auth: req.headers.authorization });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: parsed.id !== '__tinysuite_reasoning_probe__' }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  try {
    const cfg = { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'secret', model: 'm' };
    assert.equal(await reasoningControlSupported(cfg), true, 'the /v1 spelling falls back to the plain one');
    assert.equal(await reasoningControlSupported(cfg), true, 'the second check uses the cache');
    assert.equal(seen.filter((r) => r.body.id === '__tinysuite_reasoning_probe__').length, 1);
    assert.equal(seen[0].auth, 'Bearer secret');

    assert.deepEqual(await skipReasoning(cfg, 'cmpl-1'), { ok: true });
    assert.equal(seen.length, 2, 'the probe was cached and only the skip is new');
    const sent = seen.find((r) => r.body.id === 'cmpl-1');
    assert.equal(sent.url, '/chat/completions/control');
    assert.deepEqual(sent.body, { id: 'cmpl-1', action: 'reasoning_end', model: 'm' });

    assert.equal(localInferenceEndpoint('http://localhost:8080'), true);
    assert.equal(localInferenceEndpoint('http://192.168.1.10:8080'), true);
    assert.equal(localInferenceEndpoint('https://api.openai.com/v1'), false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('skip during a tool call abandons the tool and the final answer reasoning, then answers', async () => {
  const chatBodies = [];
  const controlBodies = [];
  const pending = new Map();
  let toolStarted;
  const started = new Promise((resolve) => { toolStarted = resolve; });
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (req.url.endsWith('/chat/completions/control')) {
        controlBodies.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (parsed.id === '__tinysuite_reasoning_probe__') return res.end(JSON.stringify({ success: false }));
        res.end(JSON.stringify({ success: true }));
        pending.get(parsed.id)?.();
        return;
      }
      if (req.url.endsWith('/chat/completions')) {
        chatBodies.push(parsed);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (chatBodies.length === 1) {
          res.write(`data: ${JSON.stringify({ id: 'cmpl-1', choices: [{ delta: { reasoning_content: 'I should look this up' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'cmpl-1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":"slow"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify({ id: 'cmpl-2', choices: [{ delta: { reasoning_content: 'Answering now' } }] })}\n\n`);
        pending.set('cmpl-2', () => {
          res.write(`data: ${JSON.stringify({ id: 'cmpl-2', choices: [{ delta: { content: 'final answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
          res.end('data: [DONE]\n\n');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 'Skip tools' });
    store.messages.add(chat.id, { role: 'user', content: 'look this up' });
    const app = {
      store,
      cfg: { ...DEFAULTS, baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'm.gguf', autoTitle: false, toolApproval: 'off', retrieval: { mode: 'lexical' } },
      hub: {
        instructionsBlock: () => '',
        serverOf: () => null,
        call: async () => { toolStarted(); return new Promise(() => {}); }
      },
      retrieval: { ingest: async () => {} },
      onRunIdle: () => {}
    };
    const runs = createRuns(app);
    const tool = [{ type: 'function', function: { name: 'search', description: '', parameters: { type: 'object', properties: {} } } }];
    const finished = new Promise((resolve) => {
      runs.start({ chat, tools: tool, onFinish: () => resolve() });
    });
    await started;
    const run = runs.get(chat.id);
    assert.ok(run, 'the turn is active while its tool runs');
    assert.deepEqual(await runs.skipReasoning(chat.id), { ok: true });
    await finished;

    assert.equal(chatBodies.length, 2, 'one tool round and one final answer round');
    assert.equal(chatBodies[1].tool_choice, undefined, 'the final answer is not allowed to call tools');
    assert.equal(chatBodies[1].messages.at(-1).role, 'user');
    assert.ok(controlBodies.some((b) => b.id === 'cmpl-2'), 'the final answer reasoning was ended too');
    assert.ok(run.events.some((e) => e.type === 'tool_call' && e.skip === true), 'the page is told the tool call can be skipped');
    assert.ok(run.events.some((e) => e.type === 'notice' && /skipped the tool work/.test(e.text)));
    const rows = store.messages.list(chat.id);
    assert.match(rows.find((r) => r.role === 'tool').content, /^Skipped:/);
    assert.equal(rows.at(-1).content, 'final answer');
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
});

test('a running completion is armed, its id is captured, and skip targets it', async () => {
  const chatBodies = [];
  const controlBodies = [];
  let finishStream;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (req.url.endsWith('/chat/completions/control')) {
        controlBodies.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (parsed.id === '__tinysuite_reasoning_probe__') {
          return res.end(JSON.stringify({ success: false, message: 'no active completion for this id' }));
        }
        res.end(JSON.stringify({ success: true }));
        finishStream?.();
        return;
      }
      if (req.url.endsWith('/chat/completions')) {
        chatBodies.push(parsed);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'cmpl-1', choices: [{ delta: { reasoning_content: 'thinking' } }] })}\n\n`);
        finishStream = () => {
          res.write(`data: ${JSON.stringify({ id: 'cmpl-1', choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
          res.end('data: [DONE]\n\n');
        };
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const store = new Store(':memory:');
  try {
    const chat = store.chats.create({ title: 'Skip test' });
    store.messages.add(chat.id, { role: 'user', content: 'think first' });
    const app = {
      store,
      cfg: { ...DEFAULTS, baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'm.gguf', autoTitle: false, retrieval: { mode: 'lexical' } },
      hub: { instructionsBlock: () => '', call: async () => '' },
      retrieval: { ingest: async () => {} },
      onRunIdle: () => {}
    };
    const runs = createRuns(app);
    const finished = new Promise((resolve) => {
      runs.start({ chat, tools: [], onFinish: () => resolve() });
    });
    for (let i = 0; i < 200 && runs.get(chat.id)?.completion?.id !== 'cmpl-1'; i++) await new Promise((r) => setTimeout(r, 10));

    assert.equal(runs.get(chat.id)?.completion?.id, 'cmpl-1');
    assert.equal(chatBodies[0].reasoning_control, true, 'the probe armed the chat request');
    assert.deepEqual(controlBodies[0], { id: '__tinysuite_reasoning_probe__', action: 'reasoning_end', model: 'm.gguf' });
    assert.deepEqual(await runs.skipReasoning(chat.id), { ok: true });
    await finished;

    assert.equal(controlBodies.at(-1).id, 'cmpl-1');
    assert.equal(store.messages.list(chat.id).at(-1).content, 'answer');
  } finally {
    await new Promise((r) => srv.close(r));
    store.close?.();
  }
});
