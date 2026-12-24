// The target-based compaction settings, and an old file that still holds the
// previous threshold/keep/stub knobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULTS, configProblems, createConfigSource } from '../server/config/config.ts';

test('the compaction defaults and bounds', () => {
  assert.equal(DEFAULTS.compactionTargetPercent, 33);
  assert.equal(DEFAULTS.compactionSummaryTokens, 8192);
  assert.equal(DEFAULTS.compactionPadding, 4096);
  assert.equal(DEFAULTS.toolResultCompactionTokens, 0);
  for (const key of ['compactThreshold', 'keepTurns', 'compactMinSaved', 'maxInlineChars', 'maxTurnChars',
    'maxHistoryTokens', 'llmCompaction', 'compactionMaxTokens']) {
    assert.equal(key in DEFAULTS, false, `${key} is gone`);
  }
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', compactionTargetPercent: 0 }).join(), /compactionTargetPercent must be/);
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', compactionSummaryTokens: 10 }).join(), /compactionSummaryTokens must be/);
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', compactionPadding: -1 }).join(), /compactionPadding must be/);
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', toolResultCompactionTokens: -1 }).join(), /toolResultCompactionTokens must be/);
  assert.match(configProblems({ ...DEFAULTS, authMode: 'local', toolResultCompactionTokens: 1.5 }).join(), /toolResultCompactionTokens must be/);
  assert.deepEqual(configProblems({ ...DEFAULTS, authMode: 'local' }), []);
});

test('an old config file loads, keeps its summary cap, and drops the old keys on the next save', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-compactcfg-'));
  const file = join(dir, 'tinywebui.config.json');
  writeFileSync(file, JSON.stringify({
    authMode: 'local',
    compactionMaxTokens: 4096,
    compactThreshold: 60000,
    keepTurns: 2,
    compactMinSaved: 20000,
    maxInlineChars: 30000,
    maxTurnChars: 120000,
    maxHistoryTokens: 100000,
    llmCompaction: true
  }, null, 2));

  const source = createConfigSource({ configFile: file, mcpServers: {} });
  const cfg = source.load({ persistSecret: false });
  assert.equal(cfg.compactionSummaryTokens, 4096);
  assert.equal(cfg.compactionPadding, DEFAULTS.compactionPadding);
  assert.deepEqual(configProblems(cfg), []);

  source.save({ systemPrompt: 'Saved after the upgrade.' });
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.systemPrompt, 'Saved after the upgrade.');
  assert.equal(disk.compactionSummaryTokens, 4096);
  for (const key of ['compactThreshold', 'keepTurns', 'compactMinSaved', 'maxInlineChars', 'maxTurnChars',
    'maxHistoryTokens', 'llmCompaction', 'compactionMaxTokens']) {
    assert.equal(key in disk, false, `${key} is removed from the file`);
  }
});
