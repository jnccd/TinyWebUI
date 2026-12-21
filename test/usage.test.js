// One reader of provider usage for the page and the server (shared/usage.ts),
// so a turn's usage line and the Statistics panel agree on cache hits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputTokens, outputTokens, cacheReads, cacheWrites, tally, timingTally } from '../shared/usage.ts';

test('cache reads are found under every provider spelling', () => {
  assert.equal(cacheReads({ prompt_tokens_details: { cached_tokens: 5 } }), 5); // OpenAI chat
  assert.equal(cacheReads({ input_tokens_details: { cached_tokens: 6 } }), 6); // OpenAI Responses
  assert.equal(cacheReads({ cache_read_input_tokens: 7 }), 7); // Anthropic
  assert.equal(cacheReads({ prompt_cache_hit_tokens: 8 }), 8); // DeepSeek
  assert.equal(cacheReads({ cached_tokens: 9 }), 9);
});

test('"not reported" is null, not zero', () => {
  assert.equal(cacheReads({ prompt_tokens: 10 }), null);
  assert.equal(cacheWrites({}), null);
  assert.equal(inputTokens(null), null);
  assert.equal(cacheReads({ cache_read_input_tokens: 0 }), 0);
  assert.equal(inputTokens({ prompt_tokens: 'junk' }), null);
});

test('input and output accept both naming schemes', () => {
  assert.equal(inputTokens({ input_tokens: 3 }), 3);
  assert.equal(outputTokens({ completion_tokens: 4 }), 4);
});

test('tally sums rounds and tells "zero" from "unreported"', () => {
  const t = tally([
    { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40, provider: 'a' },
    { input_tokens: 50, output_tokens: 5, cache_creation_input_tokens: 20, provider: 'b' }
  ]);
  assert.deepEqual([t.in, t.out, t.cached, t.written, t.providers], [150, 15, 40, 20, ['a', 'b']]);
  assert.equal(t.reported, true);
  assert.equal(tally([{ prompt_tokens: 1, completion_tokens: 1 }]).reported, false);
});

test('speeds are weighted over the work, and a turn without timings is just unknown', () => {
  const t = timingTally([
    { timings: { prefillMs: 1000, prefillTokens: 1000, decodeMs: 1000, decodeTokens: 50, totalMs: 2000, source: 'provider' } },
    { timings: { prefillMs: 1000, prefillTokens: 3000, decodeMs: 1000, decodeTokens: 150, totalMs: 2000, source: 'provider' } }
  ]);
  assert.equal(t.ok, true);
  assert.equal(t.prefillTps, 2000, '(1000 + 3000) tokens over two seconds');
  assert.equal(t.decodeTps, 100, '(50 + 150) tokens over two seconds');
  assert.equal(t.totalMs, 4000);
  assert.equal(t.source, 'provider');
  assert.equal(timingTally([{ prompt_tokens: 1, completion_tokens: 1 }]).ok, false);
});

test('a provider-reported rate is kept even when its token count has a different basis', () => {
  // llama.cpp reports 79.5 tk/s for 13 predicted tokens over 150.906 ms: its
  // first token came from the prompt batch and is not a decode step.
  const t = timingTally([{ timings: { decodeMs: 150.906, decodeTokens: 13, decodeTps: 79.5197 } }]);
  assert.equal(t.decodeTps, 79.5197);
});
