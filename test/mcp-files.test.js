// Extra MCP files: read-only maps merged after mcp.json, with mcp.json winning
// a name clash and the config setting itself admin-only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configProblems, createConfigSource, DEFAULTS } from '../server/config/config.ts';

const fresh = () => mkdtempSync(join(tmpdir(), 'tinywebui-mcp-files-'));

test('extra files add servers; the main file wins on a duplicate name', () => {
  const dir = fresh();
  const extra = join(dir, 'extra.mcp.json');
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: {
    local: { url: 'http://127.0.0.1:9/from-main', owner: 'main' }
  } }));
  writeFileSync(extra, JSON.stringify({ mcpServers: {
    shared: { command: 'node', args: ['shared.js'] },
    local: { url: 'http://127.0.0.1:9/from-extra', owner: 'extra' }
  } }));
  writeFileSync(join(dir, 'tinywebui.config.json'), JSON.stringify({ mcpFiles: ['extra.mcp.json'] }));
  const source = createConfigSource({ configFile: join(dir, 'tinywebui.config.json') });
  const servers = source.loadMcpServers();
  assert.deepEqual(Object.keys(servers).sort(), ['local', 'shared']);
  assert.equal(servers.local.owner, 'main');
  assert.equal(servers.shared.command, 'node');
  const groups = source.mcpServerGroups();
  assert.equal(groups.local, undefined, 'a mcp.json entry is not part of an extra file group');
  assert.equal(groups.shared.label, 'extra.mcp.json');
  assert.match(groups.shared.id, /^[0-9a-f]{12}$/);
  // Saving the main file still returns the merged map, so the hub keeps the extras.
  const afterSave = source.saveMcpFile(JSON.stringify({ mcpServers: servers }));
  assert.deepEqual(Object.keys(afterSave).sort(), ['local', 'shared']);
});

test('a new install keeps the bundled servers and adds the extra file', () => {
  const dir = fresh();
  const extra = join(dir, 'llama.mcp.json');
  writeFileSync(extra, JSON.stringify({ mcpServers: {
    math: { command: 'python', args: ['mcp_math.py'] },
    time: { command: 'python', args: ['mcp_time.py'] }
  } }));
  writeFileSync(join(dir, 'tinywebui.config.json'), JSON.stringify({ authMode: 'local', mcpFiles: [extra] }));
  const source = createConfigSource({ configFile: join(dir, 'tinywebui.config.json') });
  const servers = source.loadMcpServers();
  assert.ok(servers.math, 'the extra server is included');
  assert.ok(servers.tinysearch && servers.tinycontext, 'the old bundled servers stay');
  const groups = source.mcpServerGroups();
  assert.equal(groups.math.label, 'llama.mcp.json');
  assert.equal(groups.time.id, groups.math.id, 'two servers from one file share a group');
  assert.equal(groups.tinysearch, undefined, 'bundled servers are not in an imported-file group');
});

test('a missing or broken extra file is skipped, not fatal', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { local: { url: 'http://127.0.0.1:9/mcp' } } }));
  writeFileSync(join(dir, 'tinywebui.config.json'), JSON.stringify({ mcpFiles: ['missing.json'] }));
  const source = createConfigSource({ configFile: join(dir, 'tinywebui.config.json') });
  assert.deepEqual(Object.keys(source.loadMcpServers()), ['local']);
  const bad = join(dir, 'bad.mcp.json');
  writeFileSync(bad, '{ not json');
  writeFileSync(join(dir, 'tinywebui.config.json'), JSON.stringify({ mcpFiles: [bad] }));
  assert.deepEqual(Object.keys(createConfigSource({ configFile: join(dir, 'tinywebui.config.json') }).loadMcpServers()), ['local']);
});

test('mcpFiles is a list of paths, and only an admin may change it', async () => {
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', mcpFiles: 'one.json' }).join(), /mcpFiles must be a list of file paths/);
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', mcpFiles: [''] }).join(), /mcpFiles must be a list of file paths/);
  assert.deepEqual(configProblems({ ...DEFAULTS, authMode: 'local', mcpFiles: ['one.json'] }), []);

  const dir = fresh();
  const configFile = join(dir, 'tinywebui.config.json');
  const extra = join(dir, 'extra.mcp.json');
  writeFileSync(extra, JSON.stringify({ mcpServers: { included: { url: 'http://127.0.0.1:9/mcp' } } }));
  writeFileSync(join(dir, 'mcp.json'), '{ "mcpServers": {} }\n');
  writeFileSync(configFile, JSON.stringify({
    baseUrl: 'http://127.0.0.1:9/v1', model: 'm', authMode: 'trusted-header', trustedProxyCidrs: ['127.0.0.1/32'],
    access: { bootstrapAdmins: ['sub-root'], newUsers: 'approved' }
  }));
  const { start } = await import('../server/server.ts');
  const srv = await start({ port: 0, host: '127.0.0.1', configFile, dbPath: join(dir, 'm.db') });
  try {
    const call = async (id, path, method, body) => {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, {
        method, headers: { 'content-type': 'application/json', 'x-tinysuite-user-id': id },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    assert.equal((await call('sub-user', '/api/mcp/files', 'POST', { files: [extra] })).status, 403);
    const saved = await call('sub-root', '/api/mcp/files', 'POST', { files: [extra] });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    const included = saved.data.servers.find((s) => s.name === 'included');
    assert.ok(included, 'the hub now knows the extra server');
    assert.equal(included.group.label, 'extra.mcp.json', 'the tools reply says which file it came from');
    assert.match(included.group.id, /^[0-9a-f]{12}$/);
    assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).mcpFiles, [extra]);
  } finally { await srv.shutdown(); }
});
