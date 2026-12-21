import test from 'node:test';
import assert from 'node:assert/strict';

import { digest, compactionBudget, estimateTokens } from '../server/chat/compact.ts';
import { textMap } from '../server/tools/context_tool.ts';
import { Store, toView } from '../server/store/index.ts';
import { callExpand } from '../server/tools/context_tool.ts';

const big = (n, fill = 'x') => fill.repeat(n);

function artifact(content, over = {}) {
  return { id: 'aabbccdd', tool_name: 'srv__thing', content, char_len: content.length, ...over };
}

/* ---------- the digest is deterministic, which is what freezes the prefix ---------- */

test('digest is byte-identical for identical input', () => {
  const a = artifact(big(5000));
  assert.equal(digest(a), digest(a));
  assert.equal(digest(a), digest(artifact(big(5000))));
});

test('digest shrinks large output and keeps both ends verbatim', () => {
  const content = 'HEAD-MARKER' + big(5000) + 'TAIL-MARKER';
  const out = digest(artifact(content));
  assert.ok(out.length < content.length);
  assert.ok(out.startsWith('[compacted: artifact aabbccdd'));
  assert.ok(out.includes('HEAD-MARKER'));
  assert.ok(out.includes('TAIL-MARKER'));
  assert.ok(out.includes('expand_context("aabbccdd"'));
});

test('digest leaves small output alone rather than growing it', () => {
  const content = 'short result';
  assert.equal(digest(artifact(content)), content);
});

/* ---------- tool-agnostic: only generic structure is inferred ---------- */

test('outline handles json, xml-ish and prose without knowing any tool', () => {
  const json = digest(artifact(JSON.stringify({ alpha: 1, beta: big(5000) })));
  assert.ok(json.includes('json object, keys: alpha, beta'), json.slice(0, 200));

  const xml = digest(artifact('<result><item>a</item><item>b</item></result>' + big(5000)));
  assert.match(xml, /tags: item×2|tags: .*item/);

  const prose = digest(artifact(big(5000).replace(/x/g, 'a') + '\nline two'));
  assert.ok(prose.includes('plain text,'));
});

test('malformed json falls through to another shape rather than throwing', () => {
  const out = digest(artifact('{not really json' + big(5000)));
  assert.ok(out.includes('[compacted: artifact'));
});

/* ---------- trigger and target ---------- */

test('compaction triggers when free context is under summary size plus padding', () => {
  const base = { window: 100000, summaryTokens: 2000, padding: 1000, targetPercent: 33, currentFixed: 5000, baseFixed: 4000 };
  assert.equal(compactionBudget({ ...base, messageTokens: 92000 }).triggered, false, 'free 3000 is not under 3000');
  assert.equal(compactionBudget({ ...base, messageTokens: 92001 }).triggered, true);
  assert.equal(compactionBudget({ ...base, messageTokens: 91999 }).triggered, false, 'free 3001 is over 3000');
  assert.equal(compactionBudget({ ...base, messageTokens: 90000 }).triggered, false);
  assert.equal(compactionBudget({ ...base, window: 0, messageTokens: 1 }).triggered, false, 'no known window: leave it alone');
});

test('the target leaves the summary inside the percentage and the fixed prompt outside it', () => {
  const b = compactionBudget({
    window: 100000, summaryTokens: 2000, padding: 1000, targetPercent: 33,
    currentFixed: 5000, baseFixed: 4000, messageTokens: 98000, pictureTokens: 300
  });
  assert.equal(b.targetTotal, 33000);
  // 33k - summary - fixed prompt/tools - the transient picture tail.
  assert.equal(b.targetMessages, 33000 - 2000 - 4000 - 300);
});

test('the provider token count scales the trigger and the target to real tokens', () => {
  const b = compactionBudget({
    window: 100000, summaryTokens: 2000, padding: 1000, targetPercent: 33,
    currentFixed: 5000, baseFixed: 4000, messageTokens: 60000, scale: 1.25
  });
  assert.equal(b.triggered, false, '81,250 real tokens leaves 18,750');
  assert.equal(b.targetMessages, Math.floor((33000 - 2000) / 1.25) - 4000);
  assert.equal(compactionBudget({
    window: 100000, summaryTokens: 2000, padding: 1000, targetPercent: 33,
    currentFixed: 5000, baseFixed: 4000, messageTokens: 78000, scale: 1.25
  }).triggered, true, '103,750 real tokens is past the window');
});

test('a summary already in the prompt counts toward the trigger but not twice in the target', () => {
  const withSummary = compactionBudget({
    window: 100000, summaryTokens: 2000, padding: 1000, targetPercent: 33,
    currentFixed: 7000, baseFixed: 4000, messageTokens: 90000
  });
  const without = compactionBudget({
    window: 100000, summaryTokens: 2000, padding: 1000, targetPercent: 33,
    currentFixed: 5000, baseFixed: 4000, messageTokens: 90000
  });
  assert.equal(withSummary.triggered, false);
  assert.equal(without.targetMessages, withSummary.targetMessages);
});

test('estimateTokens counts content and tool calls', () => {
  assert.equal(estimateTokens([{ role: 'user', content: 'abcd' }]), 1);
  assert.equal(estimateTokens([{ role: 'assistant', content: null }]), 0);
});

/* ---------- artifacts back expand_context ---------- */

function seeded() {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const mk = (toolText) => {
    const id = store.messages.addArtifact(chat.id, { toolName: 'srv__thing', args: { q: 1 }, content: toolText });
    store.messages.add(chat.id, { role: 'tool', tool_call_id: 'tc', content: toolText, artifact_id: id });
    return id;
  };
  store.messages.add(chat.id, { role: 'user', content: 'q1' });
  const a1 = mk(big(9000));
  store.messages.add(chat.id, { role: 'assistant', content: 'answer 1', usage: { prompt_tokens: 90000 } });
  store.messages.add(chat.id, { role: 'user', content: 'q2' });
  mk(big(9000));
  store.messages.add(chat.id, { role: 'assistant', content: 'answer 2' });
  store.messages.add(chat.id, { role: 'user', content: 'q3' });
  return { store, chat, a1 };
}

test('usage survives a round trip through the store', () => {
  const { store, chat } = seeded();
  const withUsage = store.messages.list(chat.id).map(toView).filter((m) => m.usage);
  assert.equal(withUsage.length, 1);
  assert.equal(withUsage[0].usage.prompt_tokens, 90000);
});

/* ---------- expand_context ---------- */

test('expand_context greps, windows and refuses cross-chat reads', () => {
  const { store, chat, a1 } = seeded();
  const store2 = store;
  const other = store2.chats.create({ title: 'other' });

  const text = 'alpha line\nbeta line\nNEEDLE here\ngamma line\n' + big(3000);
  const id = store.messages.addArtifact(chat.id, { toolName: 'srv__thing', args: {}, content: text });

  const hit = callExpand({ artifact_id: id, grep: 'needle' }, { store, chatId: chat.id, budget: 4000 });
  assert.ok(hit.includes('NEEDLE here'));
  assert.ok(hit.includes('beta line'), 'context lines included');

  const miss = callExpand({ artifact_id: id, grep: 'zzzz' }, { store, chatId: chat.id, budget: 4000 });
  assert.ok(miss.includes('no match'));

  const bad = callExpand({ artifact_id: id, grep: '([' }, { store, chatId: chat.id, budget: 4000 });
  assert.ok(bad.startsWith('Error: invalid regular expression'));

  const win = callExpand({ artifact_id: id, offset: 0, limit: 20 }, { store, chatId: chat.id, budget: 4000 });
  assert.ok(win.includes('alpha line'));
  assert.ok(win.includes('continue with offset='));

  const foreign = callExpand({ artifact_id: a1 }, { store, chatId: other.id, budget: 4000 });
  // Query is now scoped by chat_id at the SQL level, so a foreign chat gets the
  // same "no artifact" error as a genuinely missing id -- it can't even learn
  // that the id exists.
  assert.ok(foreign.startsWith('Error: no artifact'));

  const missing = callExpand({ artifact_id: 'nope' }, { store, chatId: chat.id, budget: 4000 });
  assert.ok(missing.startsWith('Error: no artifact'));

  assert.ok(callExpand({}, { store, chatId: chat.id }).startsWith('Error: artifact_id is required'));
});

test('expand_context respects the char budget', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const id = store.messages.addArtifact(chat.id, { toolName: 't', args: {}, content: big(50000) });
  const out = callExpand({ artifact_id: id, limit: 999999 }, { store, chatId: chat.id, budget: 1000 });
  assert.ok(out.length < 1400, `budget honoured, got ${out.length}`);
});


/* ---------- the offset map: what turns blind paging into one aimed read ---------- */

// A scraped page in miniature: nav boilerplate around one block of real prose.
function scraped() {
  const nav = Array.from({ length: 40 }, (_, i) => `Section ${i} | Home | About`).join('\n');
  const body = 'The article itself. '.repeat(40);
  return `${nav}\n${body}\n${nav}`;
}

test('textMap reports character offsets of the long lines, in reading order', () => {
  const text = scraped();
  const map = textMap(text);
  const offsets = [...map.matchAll(/(\d+) \(/g)].map((m) => Number(m[1]));

  assert.ok(offsets.length >= 1, 'the prose block should be listed');
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b), 'offsets read forward');
  // The whole point: the offset must actually land on the prose, not the nav.
  assert.ok(text.slice(offsets[0]).startsWith('The article itself.'));
});

test('textMap is empty when every line is short, and deterministic', () => {
  assert.equal(textMap('short\nlines\nonly'), '');
  assert.equal(textMap(scraped()), textMap(scraped()));
});

test('a prose stub carries the map; a json stub does not', () => {
  const prose = digest(artifact(scraped()));
  assert.match(prose, /Long text at offset= \d+/);

  const rows = Array.from({ length: 300 }, (_, i) => ({ i }));
  const json = digest(artifact(JSON.stringify({ items: rows })));
  assert.doesNotMatch(json, /Long text at offset=/);
});

test('a failed grep returns the map instead of a bare miss', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 'c' });
  const id = store.messages.addArtifact(chat.id, { toolName: 'srv__scrape', args: {}, content: scraped() });

  const miss = callExpand({ artifact_id: id, grep: 'nothingmatchesthis' }, { store, chatId: chat.id, budget: 4000 });
  assert.match(miss, /no match for/);
  assert.match(miss, /Long text at offset= \d+/, 'the miss still tells the model where to read');
});
