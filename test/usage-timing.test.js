// A round's timing is kept with its usage, so a reopened chat still shows how
// fast it generated -- and llama.cpp's own timings are preferred to our clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { trustedServer } from './trusted-helpers.js';

const fake = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 5 },
      timings: { prompt_n: 40, prompt_ms: 200, prompt_per_second: 200, predicted_n: 5, predicted_ms: 250, predicted_per_second: 20, cache_n: 10 }
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
const port = await new Promise((resolve) => fake.listen(0, '127.0.0.1', () => resolve(fake.address().port)));
const { srv, base, as } = await trustedServer({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm' });
const alice = as({ id: 'sub-alice' });
test.after(async () => { await srv.shutdown(); fake.close(); });

test('timings ride on the stored usage and survive a reload', async () => {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tinysuite-user-id': 'sub-alice' },
    body: JSON.stringify({ message: 'hi' })
  });
  assert.equal(res.status, 200);
  await res.text();
  const chats = (await alice('/api/chats')).data.chats;
  assert.equal(chats.length, 1);
  const chat = (await alice(`/api/chats/${chats[0].id}`)).data;
  const answer = chat.messages.find((m) => m.role === 'assistant');
  assert.ok(answer, 'the assistant reply is stored');
  assert.deepEqual(answer.usage.timings, {
    startedAt: answer.usage.timings.startedAt,
    firstTokenAt: answer.usage.timings.firstTokenAt,
    finishedAt: answer.usage.timings.finishedAt,
    totalMs: answer.usage.timings.totalMs,
    prefillMs: 200, decodeMs: 250, prefillTokens: 40, decodeTokens: 5,
    prefillTps: 200, decodeTps: 20, cachedTokens: 10, source: 'provider'
  });
  assert.equal(answer.usage.prompt_tokens, 50);
  assert.equal(answer.usage.completion_tokens, 5);
});
