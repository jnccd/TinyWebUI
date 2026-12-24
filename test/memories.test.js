// Which management view the Settings → Memories page shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findMemoryView } from '../web/src/panels/memories/source.ts';

const view = (over = {}) => ({
  id: 'memories', title: 'Memories', kind: 'table', scope: 'user', pageSize: 50,
  params: [], columns: [], rowKey: 'id', hasDetail: true, actions: [], available: true, reason: null,
  ...over
});
const server = (over = {}) => ({
  name: 'tinycontext', status: 'ready', error: null, perUser: true, shared: false, tools: 6,
  bundled: true, managed: true,
  manifest: {
    id: 'tinycontext', title: 'TinyContext', description: '', icon: 'memory', version: '1',
    views: [view()]
  },
  ...over
});

test('the TinyContext memories view is chosen, not its instance service view', () => {
  const service = view({ id: 'service', title: 'Service', kind: 'stats', scope: 'instance', available: true });
  const memories = view();
  const source = findMemoryView([server({ manifest: { ...server().manifest, views: [service, memories] } })]);
  assert.equal(source?.server.name, 'tinycontext');
  assert.equal(source?.view.id, 'memories');
});

test('a view named memories is enough without the memory icon', () => {
  const s = server({
    name: 'notes', manifest: { ...server().manifest, icon: 'database', views: [view({ id: 'saved', title: 'Saved memories' })] }
  });
  assert.equal(findMemoryView([s])?.view.title, 'Saved memories');
});

test('TinyContext wins over another connected memory server', () => {
  const custom = server({
    name: 'other', manifest: { ...server().manifest, id: 'other', title: 'Other memory', views: [view()] }
  });
  assert.equal(findMemoryView([custom, server()])?.server.name, 'tinycontext');
});

test('an unavailable TinyContext view is returned with its reason', () => {
  const source = findMemoryView([server({
    manifest: { ...server().manifest, views: [view({ available: false, reason: 'This server is shared by everyone here.' })] }
  })]);
  assert.equal(source?.view.available, false);
  assert.match(source?.view.reason ?? '', /shared/);
});

test('instance views and servers without a memory view are ignored', () => {
  const instanceOnly = server({
    manifest: { ...server().manifest, views: [view({ id: 'memories', scope: 'instance' })] }
  });
  const statsOnly = server({
    name: 'search',
    manifest: { ...server().manifest, id: 'tinysearch', title: 'TinySearch', icon: 'search', views: [view({ id: 'history', title: 'Searches' })] }
  });
  assert.equal(findMemoryView([instanceOnly, statsOnly]), null);
});
