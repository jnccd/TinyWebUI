// Model listing, the picker and the connection check follow the same layout
// as chat: a bare origin asks /v1/models, not the root path that modern
// OpenAI-compatible servers no longer serve.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { trustedServer } from './trusted-helpers.js';

const start = (handler) => new Promise((resolve) => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done))
  }));
});

test('a bare connector URL lists models at /v1/models for the picker and connection test', async () => {
  const seen = [];
  const mock = await start((req, res) => {
    seen.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'served', context_length: 8192 }] }));
    res.statusCode = 404;
    res.end('{}');
  });
  const { srv, as } = await trustedServer({ baseUrl: mock.url, model: 'served' });
  const admin = as({ id: 'root', role: 'admin' });
  try {
    const list = await admin('/api/models');
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.models.map((m) => m.id), ['served']);
    assert.deepEqual(seen, ['/v1/models'], 'the picker did not ask the root /models path');

    seen.length = 0;
    const tested = await admin('/api/connectors/test', {
      method: 'POST', body: { id: 'default', baseUrl: mock.url, apiKey: '' }
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.data.ok, true);
    assert.equal(tested.data.status, 200);
    assert.equal(tested.data.models, 1);
    assert.deepEqual(seen, ['/v1/models']);
  } finally {
    await srv.shutdown();
    await mock.close();
  }
});
