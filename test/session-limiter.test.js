// The per-provider session limiter behind the max concurrent sessions setting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionLimiter } from '../server/chat/session_limiter.ts';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a provider runs only the allowed sessions and queues the rest', async () => {
  const limiter = createSessionLimiter();
  let waited = 0;
  const first = await limiter.acquire('strata', 2, undefined, () => { waited++; });
  const second = await limiter.acquire('strata', 2, undefined, () => { waited++; });
  let thirdDone = false;
  const third = limiter.acquire('strata', 2, undefined, () => { waited++; }).then((release) => {
    thirdDone = true;
    return release;
  });
  await tick();
  assert.equal(waited, 1, 'only the session that had to wait is told');
  assert.equal(thirdDone, false);

  first();
  const thirdRelease = await third;
  assert.equal(thirdDone, true, 'freeing one of two slots admits the queued session');
  second();
  assert.equal(waited, 1);
  thirdRelease();
});

test('queued sessions start in order and releasing twice does not free two slots', async () => {
  const limiter = createSessionLimiter();
  const release = await limiter.acquire('p', 1);
  let secondDone = false;
  let thirdDone = false;
  const second = limiter.acquire('p', 1).then((r) => { secondDone = true; return r; });
  const third = limiter.acquire('p', 1).then((r) => { thirdDone = true; return r; });
  await tick();
  release();
  release();
  const r2 = await second;
  await tick();
  assert.equal(secondDone, true);
  assert.equal(thirdDone, false);
  r2();
  await third;
});

test('zero is no limit', async () => {
  const limiter = createSessionLimiter();
  const releases = await Promise.all([1, 2, 3].map(() => limiter.acquire('p', 0)));
  for (const release of releases) release();
});

test('an aborted waiter leaves the queue without taking a slot', async () => {
  const limiter = createSessionLimiter();
  const release = await limiter.acquire('p', 1);
  const ac = new AbortController();
  const waiting = limiter.acquire('p', 1, ac.signal);
  await tick();
  ac.abort();
  await assert.rejects(waiting, /Stopped while waiting/);
  release();
  const next = await limiter.acquire('p', 1);
  next();
});

test('providers are counted separately', async () => {
  const limiter = createSessionLimiter();
  const a = await limiter.acquire('a', 1);
  const b = await limiter.acquire('b', 1);
  // If the limits were shared, acquiring b would have waited for a forever.
  assert.equal(typeof a, 'function');
  assert.equal(typeof b, 'function');
  a();
  b();
});
