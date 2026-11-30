import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSuite } from '../build-suite.ts';

const SUITES = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'evaluations',
  'suites',
);
const FIXTURE = join(SUITES, 'flat-vs-nested');
const NESTED_OVERLAY = join(
  'overlay',
  'skills',
  'orchestrate',
  'references',
  'nested.md',
);
const SIZING_MARKER = '**Size before the spawn.**';
const temps: string[] = [];

function envOutsideParentRun(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function armFile(arm: string, relative: string): string {
  return readFileSync(join(FIXTURE, 'arms', arm, relative), 'utf8');
}

type ScoreRow = Record<string, unknown>;

function isScoreRow(value: unknown): value is ScoreRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowOf(rows: Record<string, ScoreRow>, key: string): ScoreRow {
  const row = rows[key];
  if (row === undefined) throw new Error(`no score row ${key}`);
  return row;
}

function assembleSelftestScript(): string {
  const root = mkdtempSync(join(tmpdir(), 'hr-flat-vs-nested-suites-'));
  temps.push(root);
  buildSuite(FIXTURE, join(root, 'flat-vs-nested'));
  buildSuite(
    join(SUITES, 'orchestrate-report'),
    join(root, 'orchestrate-report'),
  );
  return join(root, 'flat-vs-nested', 'make-selftest.mjs');
}

function scoreSelftest(): {
  rows: Record<string, ScoreRow>;
  summaries: string[];
} {
  const out = mkdtempSync(join(tmpdir(), 'hr-flat-vs-nested-score-'));
  temps.push(out);
  const built = spawnSync(process.execPath, [assembleSelftestScript(), out], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, built.stderr);
  const scored = spawnSync(
    process.execPath,
    [join(FIXTURE, 'score.mjs'), out],
    {
      env: envOutsideParentRun(),
      encoding: 'utf8',
    },
  );
  assert.equal(scored.status, 0, scored.stderr);
  const rows = scored.stdout
    .split('\n')
    .filter((line) => line.startsWith('JSON '))
    .map((line): unknown => JSON.parse(line.slice('JSON '.length)));
  return {
    rows: Object.fromEntries(
      rows.map((row) => {
        if (!isScoreRow(row)) throw new Error('score row is not an object');
        return [`${String(row.arm)}-${String(row.sample)}`, row];
      }),
    ),
    summaries: scored.stdout
      .split('\n')
      .filter((line) => line.startsWith('summary ')),
  };
}

describe('flat-vs-nested fixture', () => {
  after(() => {
    for (const root of temps) rmSync(root, { recursive: true, force: true });
  });

  it('gives each arm its exact prompt', () => {
    assert.deepEqual(
      ['nested', 'sized', 'flat'].map((arm) => armFile(arm, 'prompt.txt')),
      [
        '/orchestrate eval-fixture all --auto',
        '/orchestrate eval-fixture all --auto',
        '/orchestrate eval-fixture all --auto --flat',
      ],
    );
  });

  it('removes the sizing step from the nested overlay and keeps it in the sized overlay', () => {
    assert.equal(
      armFile('nested', NESTED_OVERLAY).includes(SIZING_MARKER),
      false,
    );
    assert.equal(
      armFile('sized', NESTED_OVERLAY).includes(SIZING_MARKER),
      true,
    );
  });

  describe('score.mjs on the recorded selftest samples', () => {
    it('scores the valid nested sample with one revise and not the orchestrator continue', () => {
      const { rows } = scoreSelftest();

      assert.deepEqual(
        {
          valid: rowOf(rows, 'nested-1').valid,
          cause: rowOf(rows, 'nested-1').cause,
          cost: rowOf(rows, 'nested-1').cost,
          wallSeconds: rowOf(rows, 'nested-1').wallSeconds,
          maxGapSeconds: rowOf(rows, 'nested-1').maxGapSeconds,
          revises: rowOf(rows, 'nested-1').revises,
          workers: rowOf(rows, 'nested-1').workers,
          orchestrators: rowOf(rows, 'nested-1').orchestrators,
          phasesDone: rowOf(rows, 'nested-1').phasesDone,
          acceptance: rowOf(rows, 'nested-1').acceptance,
        },
        {
          valid: true,
          cause: null,
          cost: 1.5,
          wallSeconds: 300,
          maxGapSeconds: 110,
          revises: 1,
          workers: 2,
          orchestrators: 2,
          phasesDone: 2,
          acceptance: 'PASS',
        },
      );
    });

    it('scores the valid flat sample with no orchestrators and no revise', () => {
      const { rows } = scoreSelftest();

      assert.deepEqual(
        {
          valid: rowOf(rows, 'flat-1').valid,
          cost: rowOf(rows, 'flat-1').cost,
          wallSeconds: rowOf(rows, 'flat-1').wallSeconds,
          maxGapSeconds: rowOf(rows, 'flat-1').maxGapSeconds,
          revises: rowOf(rows, 'flat-1').revises,
          workers: rowOf(rows, 'flat-1').workers,
          orchestrators: rowOf(rows, 'flat-1').orchestrators,
          acceptance: rowOf(rows, 'flat-1').acceptance,
        },
        {
          valid: true,
          cost: 1.0,
          wallSeconds: 180,
          maxGapSeconds: 60,
          revises: 0,
          workers: 2,
          orchestrators: 0,
          acceptance: 'PASS',
        },
      );
    });

    it('counts a revise to a worker whose only report is a completed task-notification', () => {
      const { rows } = scoreSelftest();

      assert.deepEqual(
        [
          rowOf(rows, 'flat-2').valid,
          rowOf(rows, 'flat-2').revises,
          rowOf(rows, 'flat-2').workers,
        ],
        [true, 1, 1],
      );
    });

    it('marks a sample with a gap over 600 seconds invalid with a rerun cause', () => {
      const { rows } = scoreSelftest();

      assert.deepEqual(
        [
          rowOf(rows, 'sized-2').valid,
          rowOf(rows, 'sized-2').cause,
          rowOf(rows, 'sized-2').acceptance,
        ],
        [false, 'gap 680s over 600s, rerun', 'PASS'],
      );
    });

    it('names the failing leaf tests when the acceptance fails on the plain repo source', () => {
      const { rows } = scoreSelftest();

      assert.equal(rowOf(rows, 'nested-2').valid, false);
      assert.equal(rowOf(rows, 'nested-2').acceptance, 'FAIL');
      const { cause } = rowOf(rows, 'nested-2');
      assert.ok(typeof cause === 'string', 'cause is a string');
      assert.match(cause, /^acceptance failed: .+/);
    });

    it('marks a sample that stopped at a ruling invalid, never a cheap success', () => {
      const { rows } = scoreSelftest();

      assert.deepEqual(
        [
          rowOf(rows, 'sized-1').valid,
          rowOf(rows, 'sized-1').cause,
          rowOf(rows, 'sized-1').phasesDone,
        ],
        [false, 'stopped at a ruling', 1],
      );
    });

    it('leaves invalid samples out of the arm means', () => {
      const { summaries } = scoreSelftest();

      assert.deepEqual(summaries, [
        'summary flat\tvalid=2\tinvalid=0\tcost=0.9 (0.8-1)\twall=165 (150-180)\trevises=0.5 (0-1)',
        'summary nested\tvalid=1\tinvalid=1\tcost=1.5 (1.5-1.5)\twall=300 (300-300)\trevises=1 (1-1)',
        'summary sized\tvalid=0\tinvalid=2\tcost=-\twall=-\trevises=-',
      ]);
    });
  });
});
