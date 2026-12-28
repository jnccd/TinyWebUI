// A provider's max concurrent sessions is a cap on whole chat turns, not on
// one HTTP request: queued turns wait before their first model request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Store } from '../server/store/index.ts';
import { createRuns } from '../server/chat/runs.ts';
import { DEFAULTS, configProblems } from '../server/config/config.ts';
import { buildPatch, fromConfig } from '../web/src/panels/settings/draft.ts';

async function provider(ms = 80) {
  let active = 0;
  let maxActive = 0;
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        active--;
      }, ms);
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get maxActive() { return maxActive; },
    close: () => new Promise((r) => srv.close(r))
  };
}

function appFor(store, baseUrl, cfg) {
  return {
    store, cfg,
    hub: { instructionsBlock: () => '', call: async () => '' },
    retrieval: { ingest: async () => {} },
    onRunIdle: () => {}
  };
}

async function runMany(runs, chats, model = 'm') {
  const finished = [];
  const started = chats.map((chat) => {
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    finished.push(done);
    return runs.start({
      chat, tools: [], model, titleFrom: null, onFinish: () => resolve()
    });
  });
  await Promise.all(finished);
  return started;
}

test('at most the configured number of chats run on a connector at once', async () => {
  const p = await provider();
  const store = new Store(':memory:');
  try {
    const cfg = {
      ...DEFAULTS, authMode: 'local', baseUrl: p.baseUrl, apiKey: 'k', model: 'm',
      connectors: [{ id: 'local', label: 'Strata', baseUrl: p.baseUrl, maxConcurrentSessions: 2 }],
      models: [{ id: 'm', model: 'm', connector: 'local' }],
      autoTitle: false, toolApproval: 'off'
    };
    const runs = createRuns(appFor(store, p.baseUrl, cfg));
    const chats = [0, 1, 2, 3, 4].map((i) => {
      const chat = store.chats.create({ title: `chat ${i}` });
      store.messages.add(chat.id, { role: 'user', content: 'go' });
      return chat;
    });
    const started = await runMany(runs, chats);
    assert.equal(p.maxActive, 2, 'no more than two turns asked the provider at once');
    const waiting = started.filter((run) => run.events.some((e) => e.type === 'notice' && e.waiting === true));
    assert.equal(waiting.length, 3, 'the queued chats say why they wait');
    assert.ok(waiting.every((run) => run.events.some((e) => e.type === 'notice' && e.waiting === false)), 'each queued chat is told when it got access');
  } finally {
    await p.close();
    store.close?.();
  }
});

test('a session queued for a slot reports waiting until it gets one', async () => {
  const p = await provider(120);
  const store = new Store(':memory:');
  try {
    const cfg = {
      ...DEFAULTS, authMode: 'local', baseUrl: p.baseUrl, apiKey: 'k', model: 'm',
      maxConcurrentSessions: 1, autoTitle: false, toolApproval: 'off'
    };
    const runs = createRuns(appFor(store, p.baseUrl, cfg));
    const chat = store.chats.create({ title: 'first' });
    const queued = store.chats.create({ title: 'queued' });
    for (const c of [chat, queued]) store.messages.add(c.id, { role: 'user', content: 'go' });
    const finished = [];
    const started = [chat, queued].map((c) => {
      let resolve;
      const done = new Promise((r) => { resolve = r; });
      finished.push(done);
      runs.start({ chat: c, tools: [], model: 'm', titleFrom: null, onFinish: () => resolve() });
    });
    assert.equal(runs.isRunning(chat.id), true);
    assert.equal(runs.isWaiting(chat.id), false, 'the first turn has the slot');
    assert.equal(runs.isWaiting(queued.id), true, 'the second turn is queued');
    await Promise.all(finished);
    assert.equal(started.length, 2);
    assert.equal(runs.isWaiting(queued.id), false, 'it is no longer waiting once it has run');
  } finally {
    await p.close();
    store.close?.();
  }
});

test('the default connection has its own cap', async () => {
  const p = await provider(60);
  const store = new Store(':memory:');
  try {
    const cfg = {
      ...DEFAULTS, authMode: 'local', baseUrl: p.baseUrl, apiKey: 'k', model: 'm',
      maxConcurrentSessions: 1, autoTitle: false, toolApproval: 'off'
    };
    const runs = createRuns(appFor(store, p.baseUrl, cfg));
    const chats = [0, 1, 2].map((i) => {
      const chat = store.chats.create({ title: `default ${i}` });
      store.messages.add(chat.id, { role: 'user', content: 'go' });
      return chat;
    });
    await runMany(runs, chats);
    assert.equal(p.maxActive, 1);
  } finally {
    await p.close();
    store.close?.();
  }
});

test('the limits are validated and round-trip through the settings draft', () => {
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', maxConcurrentSessions: -1 }).join(), /maxConcurrentSessions must be/);
  assert.match(configProblems({
    ...DEFAULTS, authMode: 'local', connectors: [{ id: 'x', baseUrl: 'http://h', maxConcurrentSessions: 1.5 }]
  }).join(), /maxConcurrentSessions must be/);
  const draft = fromConfig({
    ...DEFAULTS, baseUrl: 'http://h/v1', usesDefaultEndpoint: true, maxConcurrentSessions: 3,
    connectors: [{ id: 'local', baseUrl: 'http://h/v1', maxConcurrentSessions: 2, hasApiKey: false, keyHint: null }]
  });
  assert.equal(draft.form.maxConcurrentSessions, '3');
  assert.equal(draft.connectors[0].maxConcurrentSessions, '2');
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.equal(patch.maxConcurrentSessions, 3);
  assert.equal(patch.connectors[0].maxConcurrentSessions, 2);
  // A number input writes a number into these draft fields at runtime.
  draft.form.maxConcurrentSessions = 4;
  draft.connectors[0].maxConcurrentSessions = 2;
  const numeric = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.equal(numeric.maxConcurrentSessions, 4);
  assert.equal(numeric.connectors[0].maxConcurrentSessions, 2);
});
