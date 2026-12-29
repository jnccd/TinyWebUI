// A connector URL with only an origin must work across chat layout changes:
// llama.cpp serves the root chat path, Strata only the /v1 one, and discovery
// follows the same layout rules (/v1/models first, then the root listing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { forgetChatEndpoint } from '../server/harness/chat_endpoints.ts';

function layoutServer(initial) {
  let mode = initial;
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(req.url);
      const wanted = mode === 'v1' ? '/v1/chat/completions' : mode === 'root' ? '/chat/completions' : null;
      if (req.url !== wanted) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'not found' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  return { srv, seen, setMode: (next) => { mode = next; } };
}

async function listen(srv) {
  const port = await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
  return `http://127.0.0.1:${port}`;
}

async function chat(baseUrl) {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 'layout' });
  store.messages.add(chat.id, { role: 'user', content: 'hi' });
  const events = [];
  try {
    await runChat({
      cfg: { baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys', maxToolRounds: 1 },
      chatId: chat.id, store, tools: [], hub: null,
      emit: (ev) => events.push(ev),
      signal: new AbortController().signal
    });
  } catch (err) {
    events.push({ type: 'error', error: err.message });
  } finally {
    store.close?.();
  }
  return events;
}

async function close(srv) {
  await new Promise((resolve) => srv.close(resolve));
}

test('a bare origin uses the /v1 chat path first, so a Strata-style server needs no fallback', async () => {
  forgetChatEndpoint();
  const provider = layoutServer('v1');
  const baseUrl = await listen(provider.srv);
  try {
    const events = await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/v1/chat/completions']);
    assert.equal(events.some((e) => e.type === 'error'), false);
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'ok');
  } finally { await close(provider.srv); }
});

test('a server that only serves the root chat path is found by falling back, then remembered', async () => {
  forgetChatEndpoint();
  const provider = layoutServer('root');
  const baseUrl = await listen(provider.srv);
  try {
    const first = await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/v1/chat/completions', '/chat/completions']);
    assert.equal(first.some((e) => e.type === 'error'), false);
    assert.equal(first.filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'ok');

    provider.seen.length = 0;
    const second = await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/chat/completions'], 'the layout that worked is tried first next time');
    assert.equal(second.some((e) => e.type === 'error'), false);
  } finally { await close(provider.srv); }
});

test('a server changing chat layouts at the same address is detected again', async () => {
  forgetChatEndpoint();
  const provider = layoutServer('root');
  const baseUrl = await listen(provider.srv);
  try {
    await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/v1/chat/completions', '/chat/completions']);

    provider.setMode('v1');
    provider.seen.length = 0;
    const switched = await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/chat/completions', '/v1/chat/completions']);
    assert.equal(switched.some((e) => e.type === 'error'), false);

    provider.seen.length = 0;
    await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/v1/chat/completions'], 'and the new layout sticks');

    provider.setMode('root');
    provider.seen.length = 0;
    const back = await chat(baseUrl);
    assert.deepEqual(provider.seen, ['/v1/chat/completions', '/chat/completions'], 'and switching back is detected again');
    assert.equal(back.some((e) => e.type === 'error'), false);
  } finally { await close(provider.srv); }
});

test('a 404 naming the model is not treated as a missing chat layout', async () => {
  forgetChatEndpoint();
  let rootHit = false;
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(req.url);
      if (req.url === '/v1/chat/completions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: "The model 'm' is not loaded; currently serving 'other'" } }));
      }
      rootHit = true;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
  });
  const baseUrl = await listen(srv);
  try {
    const events = await chat(baseUrl);
    assert.deepEqual(seen, ['/v1/chat/completions'], 'the model answer is not a layout signal');
    assert.equal(rootHit, false);
    assert.ok(events.some((e) => e.type === 'error'));
  } finally { await close(srv); }
});

test('a request error is not retried at the other layout', async () => {
  forgetChatEndpoint();
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(req.url);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad request' } }));
    });
  });
  const baseUrl = await listen(srv);
  try {
    const events = await chat(baseUrl);
    assert.deepEqual(seen, ['/v1/chat/completions'], 'a 400 is an answer, not a missing route');
    assert.ok(events.some((e) => e.type === 'error'));
  } finally { await close(srv); }
});
