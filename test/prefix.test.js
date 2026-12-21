import test from 'node:test';
import assert from 'node:assert/strict';
import { prefixFingerprint, promptScale } from '../server/chat/llm.ts';

const sys = { role: 'system', content: 'sys' };
const u = { role: 'user', content: 'hi' };
const a = { role: 'assistant', content: 'yo' };

test('an append matches every message of the previous request', () => {
  const first = prefixFingerprint({ messages: [sys, u] });
  assert.equal(first.matched, 0);
  assert.equal(first.previous, null);
  const next = prefixFingerprint({ messages: [sys, u, a] }, first.chain);
  assert.equal(next.matched, 2);
  assert.equal(next.previous, 2);
});

test('a rewritten message breaks the match exactly there', () => {
  const first = prefixFingerprint({ messages: [sys, u, a] });
  const next = prefixFingerprint({ messages: [sys, { ...u, content: 'changed' }, a] }, first.chain);
  assert.equal(next.matched, 1);
});

test('a changed tool block breaks the match from the start', () => {
  const first = prefixFingerprint({ messages: [sys, u], tools: [] });
  const next = prefixFingerprint({ messages: [sys, u], tools: [{ type: 'function' }] }, first.chain);
  assert.equal(next.matched, 0);
  assert.notEqual(next.tools, first.tools);
});

test('the provider prompt count calibrates the token estimate when the report is plausible', () => {
  const row = (total, estimated) => ({
    role: 'assistant', model: 'm',
    usage_json: JSON.stringify({
      attribution: { input: { total, buckets: [
        { category: 'operator', tokens: estimated },
        { category: 'provider_delta', tokens: total - estimated }
      ] } }
    })
  });
  assert.equal(promptScale([row(130, 100)], 'm'), 1.3);
  assert.equal(promptScale([row(80, 100)], 'm'), 0.8);
  assert.equal(promptScale([row(10, 100)], 'm'), 1, 'a partial or old count is not a calibration');
  assert.equal(promptScale([row(500, 100)], 'm'), 4, 'implausible ratios are clamped');
  assert.equal(promptScale([row(130, 100)], 'other'), 1, 'another model does not calibrate this one');
  assert.equal(promptScale([], 'm'), 1);
});

test('a model entry keeps the global provider data policy', async () => {
  const { effectiveConfig } = await import('../server/config/models.ts');
  const cfg = {
    model: 'flash',
    extraBody: { provider: { zdr: true, data_collection: 'deny' } },
    models: [{ id: 'flash', model: 'm', extraBody: { provider: { order: ['Relace'] } } }]
  };
  assert.deepEqual(effectiveConfig(cfg, 'flash').extraBody.provider,
    { zdr: true, data_collection: 'deny', order: ['Relace'] });
});
