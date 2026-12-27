import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyProject,
  computeSimilarity,
  countZsh,
  formatCounts,
} from '../study/zsh-count.ts';

const SCRIPT = fileURLToPath(new URL('../study/zsh-count.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('./fixtures/zsh-count', import.meta.url));

const PROJECT_ROOT = join(ROOT, '-Users-x-houserules');
const QUOTING_ROOT = join(ROOT, '-Users-x-Projects-radium-sunrise');

describe('classifyProject', () => {
  for (const [directory, expected] of [
    ['-Users-x-Projects-radium-sunrise', 'radium-sunrise'],
    ['-Users-x-houserules', 'houserules'],
    ['-Users-x-Projects-houserules--claude-worktrees-slice-1', 'houserules'],
    ['-Users-x-Projects-houserules-site', 'houserules-site'],
    ['-private-var-T-houserules-ev-abc', 'eval-tmp'],
  ] as const) {
    it(`classes ${directory} as ${expected}`, () => {
      assert.equal(classifyProject(directory), expected);
    });
  }
});

describe('countZsh', () => {
  it('reads one project directory as the root, subagents and sessions included', () => {
    const counts = countZsh(PROJECT_ROOT, '2026-12-08');

    assert.deepEqual(counts.total, {
      calls: 7,
      phrase: 5,
      strict: 4,
      refusal: 1,
      flag: 2,
    });
    assert.deepEqual([...counts.byDay.keys()].sort(), [
      '2026-12-09 houserules main',
      '2026-12-10 houserules sub',
      '2026-12-11 houserules main',
    ]);
    assert.equal(counts.outcome.sessionsTouched, 2);
  });

  it('counts quoted copies of the message as phrase and not strict', () => {
    const counts = countZsh(QUOTING_ROOT, '2026-11-01');

    assert.deepEqual(counts.total, {
      calls: 2,
      phrase: 2,
      strict: 1,
      refusal: 0,
      flag: 0,
    });
    assert.equal(counts.outcome.failTokens, 1);
  });

  it('counts phrase, strict, refusal, and flag hits from 2026-12-08 on', () => {
    const counts = countZsh(ROOT, '2026-12-08');
    assert.deepEqual(counts.total, {
      calls: 9,
      phrase: 6,
      strict: 5,
      refusal: 1,
      flag: 2,
    });
    assert.deepEqual(counts.byDay.get('2026-12-09 houserules main'), {
      calls: 4,
      phrase: 3,
      strict: 2,
      refusal: 1,
      flag: 1,
    });
    assert.deepEqual(counts.byDay.get('2026-12-10 houserules sub'), {
      calls: 1,
      phrase: 1,
      strict: 1,
      refusal: 0,
      flag: 0,
    });
    assert.deepEqual(counts.byDay.get('2026-12-10 studio-buddy main'), {
      calls: 2,
      phrase: 1,
      strict: 1,
      refusal: 0,
      flag: 0,
    });
    assert.deepEqual(counts.byDay.get('2026-12-11 houserules main'), {
      calls: 2,
      phrase: 1,
      strict: 1,
      refusal: 0,
      flag: 1,
    });
    assert.equal(counts.byDay.size, 4);
  });

  it('breaks failures down by category and agent type', () => {
    const { outcome } = countZsh(ROOT, '2026-12-08');
    assert.deepEqual(Object.fromEntries(outcome.categories), {
      'flag --include/--exclude=GLOB': { main: 2, subagent: 0 },
      'ls dir/GLOB': { main: 1, subagent: 0 },
      'rm dir/GLOB': { main: 0, subagent: 1 },
      'read cmd (cat/head/tail/wc/du) dir/GLOB': { main: 1, subagent: 0 },
      other: { main: 1, subagent: 0 },
    });
    assert.deepEqual(Object.fromEntries(outcome.agentTypes), {
      main: { failures: 5, bashCalls: 8 },
      worker: { failures: 1, bashCalls: 1 },
    });
  });

  it('measures the one retry: turns, wall seconds, and weighted input', () => {
    const { outcome } = countZsh(ROOT, '2026-12-08');
    assert.equal(outcome.retried, 1);
    assert.equal(outcome.abandoned, 5);
    assert.deepEqual(outcome.retryTurns, [1]);
    assert.deepEqual(outcome.retryWallSeconds, [3]);
    assert.deepEqual(outcome.retryWeightedInput, [3075]);
    assert.deepEqual(Object.fromEntries(outcome.retryQuotedToken), { true: 1 });
    assert.equal(outcome.sessionsTouched, 3);
    assert.equal(outcome.touchedWeightedInput, 4075);
    assert.equal(outcome.allWeightedInput, 4075);
  });

  it('prints the retry share of the touched sessions weighted input', () => {
    const lines = formatCounts(countZsh(ROOT, '2026-12-08'));
    assert.ok(
      lines.includes(
        'touched sessions weighted input 4075 retry share % 75.46',
      ),
      lines.join('\n'),
    );
    assert.ok(
      lines.includes('retry turns: median 1 mean 1 dist 1=1'),
      lines.join('\n'),
    );
    assert.ok(
      lines.includes('retry wall s: median 3.0 mean 3.0 sum 3 p90 3.0'),
      lines.join('\n'),
    );
  });

  it('computes the sequence ratio difflib returns', () => {
    assert.equal(computeSimilarity('abcd', 'bcde'), 0.75);
    assert.equal(computeSimilarity('abc', 'xyz'), 0);
  });

  it('includes the early entry when --since reaches back to 2026-12-01', () => {
    const counts = countZsh(ROOT, '2026-12-01');
    assert.deepEqual(counts.total, {
      calls: 10,
      phrase: 7,
      strict: 6,
      refusal: 1,
      flag: 2,
    });
  });

  it('drops the 2026-12-09 entries when --since is 2026-12-10', () => {
    const counts = countZsh(ROOT, '2026-12-10');
    assert.deepEqual(counts.total, {
      calls: 5,
      phrase: 3,
      strict: 3,
      refusal: 0,
      flag: 1,
    });
  });
});

describe('zsh-count script', () => {
  it('prints counts only, no transcript text or token', () => {
    const result = spawnSync(
      'node',
      [SCRIPT, '--root', ROOT, '--since', '2026-12-08'],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0);
    assert.equal(
      result.stdout,
      `${formatCounts(countZsh(ROOT, '2026-12-08')).join('\n')}\n`,
    );
    assert.match(
      result.stdout,
      /^total calls 9 phrase 6 strict 5 refusal 1 flag 2$/m,
    );
    assert.doesNotMatch(result.stdout, /\*\.zzz|include=|docs\/|tmp\//);
  });

  it('accepts one project directory as --root', () => {
    const result = spawnSync(
      'node',
      [SCRIPT, '--root', PROJECT_ROOT, '--since', '2026-12-08'],
      { encoding: 'utf8' },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /^total calls 7 phrase 5 strict 4 refusal 1 flag 2$/m,
    );
  });

  it('exits 2 with a usage line on stderr when a flag is missing', () => {
    const result = spawnSync('node', [SCRIPT, '--root', ROOT], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^usage: /);
    assert.equal(result.stdout, '');
  });
});
