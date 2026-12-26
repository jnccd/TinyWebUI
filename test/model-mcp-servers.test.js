// A model entry can name the MCP servers it is offered, so one model can be
// "the kitchen" (recipes and groceries) and another "the library" (lore and
// rules) without every tool from every server riding on every request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMcpHttpServer } from './mcp-http-fixture.js';
import { configProblems } from '../server/config/config.ts';

// The provider: records every request body, answers "ok".
const seen = [];
let callNext = null; // a tool the next reply calls, by name
const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(404); return res.end(); }
    seen.push(JSON.parse(body));
    const delta = callNext
      ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: callNext, arguments: '{}' } }] }
      : { content: 'ok' };
    callNext = null;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
const port = await new Promise((r) => fake.listen(0, '127.0.0.1', () => r(fake.address().port)));

// Two MCP servers; the fixture gives each a `whoami` tool.
const kitchen = await startMcpHttpServer({ instructions: 'Check the pantry first.' });
const library = await startMcpHttpServer({ instructions: `Quote the page number. ${'Cite the shelf. '.repeat(4000)}` });

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-model-mcp-'));
const { start } = await import('../server/server.ts');
const srv = await start({
  port: 0, host: '127.0.0.1', configFile: false, dbPath: join(dir, 'chats.db'),
  mcpServers: { kitchen: { url: kitchen.url }, library: { url: library.url } },
  config: {
    authMode: 'trusted-header', trustedProxyCidrs: ['127.0.0.1/32', '::1/128'],
    baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', autoTitle: false,
    model: 'everything',
    models: [
      { id: 'everything' },
      { id: 'meal-time', mcpServers: ['kitchen'] },
      { id: 'no-mcp', mcpServers: [] },
      { id: 'small', mcpServers: ['kitchen'], contextWindow: 12000 },
      { id: 'small-everything', contextWindow: 12000 }
    ],
    access: { newUsers: 'approved', roles: { user: { features: ['chat', 'model-picker'] } } }
  }
});
test.after(async () => { await srv.shutdown(); fake.close(); await kitchen.close(); await library.close(); });

const base = `http://127.0.0.1:${srv.address().port}`;
const headers = { 'content-type': 'application/json', 'x-tinysuite-user-id': 'sub-cook' };
const pick = (model) => fetch(`${base}/api/me/prefs`, { method: 'POST', headers, body: JSON.stringify({ model }) });
/** The tool names the provider saw on a turn run with `model`. */
async function toolsOnTheWire(model) {
  assert.equal((await pick(model)).status, 200, `picked ${model}`);
  const before = seen.length;
  await (await fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'hi' }) })).text();
  assert.equal(seen.length, before + 1, 'one request reached the provider');
  return (seen.at(-1).tools || []).map((t) => t.function.name).sort();
}
const fromServer = (names, server) => names.filter((n) => n.startsWith(`${server}__`));
const builtIns = (names) => names.filter((n) => !n.includes('__'));

test('a model without mcpServers is offered every connected server, as before', async () => {
  const names = await toolsOnTheWire('everything');
  assert.deepEqual(fromServer(names, 'kitchen'), ['kitchen__whoami']);
  assert.deepEqual(fromServer(names, 'library'), ['library__whoami']);
});

test('a model that names its servers is offered only theirs, and keeps the built-ins', async () => {
  const all = await toolsOnTheWire('everything');
  const meal = await toolsOnTheWire('meal-time');
  assert.deepEqual(fromServer(meal, 'kitchen'), ['kitchen__whoami']);
  assert.deepEqual(fromServer(meal, 'library'), [], 'the library is not on the wire');
  assert.deepEqual(builtIns(meal), builtIns(all), 'built-in tools are not MCP servers and stay');
});

test('an empty list means no MCP servers, but the built-ins remain', async () => {
  const all = await toolsOnTheWire('everything');
  const none = await toolsOnTheWire('no-mcp');
  assert.deepEqual(none.filter((n) => n.includes('__')), []);
  assert.deepEqual(builtIns(none), builtIns(all));
});

test('a scoped model cannot run another server\'s tool by its full name', async () => {
  const callOn = async (model, name) => {
    assert.equal((await pick(model)).status, 200, `picked ${model}`);
    const before = library.calls.length;
    callNext = name;
    const stream = await (await fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'hi' }) })).text();
    return { ran: library.calls.length - before, stream };
  };
  assert.equal((await callOn('everything', 'library__whoami')).ran, 1, 'offered, so it runs');
  const meal = await callOn('meal-time', 'library__whoami');
  assert.equal(meal.ran, 0, 'the library never sees the call');
  assert.match(meal.stream, /is not available in this turn/);
});

test('a scoped model is told how to use only its own servers', async () => {
  const systemOf = async (model) => {
    await toolsOnTheWire(model);
    return JSON.stringify(seen.at(-1).messages.filter((m) => m.role === 'system'));
  };
  const all = await systemOf('everything');
  assert.match(all, /Check the pantry first/);
  assert.match(all, /Quote the page number/);
  const meal = await systemOf('meal-time');
  assert.match(meal, /Check the pantry first/);
  assert.doesNotMatch(meal, /Quote the page number/);
  assert.doesNotMatch(await systemOf('no-mcp'), /Check the pantry first|Quote the page number/);
});

test('the context meter weighs a scoped model as its turn sends it', async () => {
  const meter = async (model) => {
    assert.equal((await pick(model)).status, 200, `picked ${model}`);
    const { parts } = await (await fetch(`${base}/api/context`, { headers })).json();
    return {
      servers: parts.filter((p) => p.kind === 'tools' && p.server).map((p) => p.server).sort(),
      system: parts.find((p) => p.kind === 'system').tokens
    };
  };
  const all = await meter('everything');
  const meal = await meter('meal-time');
  const none = await meter('no-mcp');
  assert.deepEqual(all.servers, ['kitchen', 'library']);
  assert.deepEqual(meal.servers, ['kitchen']);
  assert.deepEqual(none.servers, []);
  assert.ok(all.system > meal.system && meal.system > none.system, 'instructions of servers it is not offered are not weighed');
});

test('a small model is not refused for the instructions of servers it is not offered', async () => {
  const askOn = async (model) => {
    assert.equal((await pick(model)).status, 200, `picked ${model}`);
    const before = seen.length;
    await (await fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'hi' }) })).text();
    return seen.length - before;
  };
  assert.equal(await askOn('small-everything'), 0, 'the library\'s long instructions do not fit');
  assert.equal(await askOn('small'), 1, 'without them the turn is sent');
});

test('mcpServers must be a list of server names', () => {
  const at = (mcpServers) => configProblems({ models: [{ id: 'a', mcpServers }], model: 'a' }).join();
  assert.match(at('kitchen'), /models\[0\]\.mcpServers must be a list of MCP server names/);
  assert.match(at([1]), /models\[0\]\.mcpServers must be a list of MCP server names/);
  assert.equal(at(['kitchen']), '');
  assert.equal(at([]), '');
});

test('saving the Models page keeps a model\'s mcpServers, an empty list included', async () => {
  const { fromConfig, buildPatch } = await import('../web/src/panels/settings/draft.ts');
  const draft = fromConfig({ models: [{ id: 'meal-time', mcpServers: ['kitchen'] }, { id: 'no-mcp', mcpServers: [] }, { id: 'everything' }], connectors: [] });
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.deepEqual(patch.models.find((m) => m.id === 'meal-time').mcpServers, ['kitchen']);
  assert.deepEqual(patch.models.find((m) => m.id === 'no-mcp').mcpServers, [], 'none is not all');
  assert.equal('mcpServers' in patch.models.find((m) => m.id === 'everything'), false, 'unset stays unset');
});
