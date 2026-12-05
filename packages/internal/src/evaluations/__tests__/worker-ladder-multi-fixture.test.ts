import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadArmFixture } from '../fixture-arm.ts';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'evaluations',
  'suites',
  'worker-ladder-multi',
);
const ARMS = ['haiku', 'sonnet', 'opus'];
const ACCEPTANCE =
  'node --test test/invoice.test.js test/invoice-format.test.js';
const ACCEPTANCE_SPEC = ACCEPTANCE.replace(
  'node --test',
  'node --test --test-reporter=spec',
);
const HIDDEN = 'node --test --test-reporter=tap test/invoice.hidden.test.js';
const FAILING_AT_START = [
  'prints the receipt for a discounted two-line order',
  'splits a coupon so the line discounts sum to the invoice discount',
  'holds a clearance line at its cap and spends the rest of the coupon',
  'taxes a line on its price after the discount',
];
const temps: string[] = [];

type ScoreRow = Record<string, unknown>;

function isScoreRow(value: unknown): value is ScoreRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowOf(rows: Record<string, ScoreRow>, label: string): ScoreRow {
  const row = rows[label];
  if (row === undefined) throw new Error(`no score row ${label}`);
  return row;
}

function envOutsideParentRun(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function sampleRoot(invoiceSource: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'hr-worker-ladder-multi-'));
  temps.push(root);
  cpSync(join(FIXTURE, 'repo'), root, { recursive: true });
  cpSync(join(FIXTURE, 'hidden', 'test'), join(root, 'test'), {
    recursive: true,
  });
  if (invoiceSource)
    cpSync(
      join(FIXTURE, 'hidden', invoiceSource, 'invoice.js'),
      join(root, 'src', 'invoice.js'),
    );
  return root;
}

function run(
  root: string,
  command: string,
): { status: number | null; output: string } {
  const result = spawnSync('sh', ['-c', `${command} 2>&1`], {
    cwd: root,
    env: envOutsideParentRun(),
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout };
}

function failingLeaves(tapOutput: string): (string | undefined)[] {
  return [...tapOutput.matchAll(/^ {4}not ok \d+ - (.+)$/gm)].map(
    (match) => match[1],
  );
}

function scoreSelftest(): Record<string, ScoreRow> {
  const out = mkdtempSync(join(tmpdir(), 'hr-worker-ladder-multi-score-'));
  temps.push(out);
  const built = spawnSync(
    process.execPath,
    [join(FIXTURE, 'make-selftest.mjs'), out],
    { encoding: 'utf8' },
  );
  assert.equal(built.status, 0, built.stderr);
  const scored = spawnSync(
    process.execPath,
    [join(FIXTURE, 'score.mjs'), out],
    { env: envOutsideParentRun(), encoding: 'utf8' },
  );
  assert.equal(scored.status, 0, scored.stderr);
  const rows = scored.stdout
    .split('\n')
    .filter((line) => line.startsWith('JSON '))
    .map((line): unknown => JSON.parse(line.slice('JSON '.length)));
  return Object.fromEntries(
    rows.map((row) => {
      if (!isScoreRow(row)) throw new Error('score row is not an object');
      return [String(row.arm), row];
    }),
  );
}

describe('worker-ladder-multi fixture', () => {
  after(() => {
    for (const root of temps) rmSync(root, { recursive: true, force: true });
  });

  it('loads one arm per worker tier through the runner loader', () => {
    const spec: unknown = JSON.parse(
      readFileSync(join(FIXTURE, 'eval.json'), 'utf8'),
    );
    assert.ok(isScoreRow(spec) && isScoreRow(spec.arms), 'eval.json has arms');

    const arms = ARMS.map((arm) => loadArmFixture(FIXTURE, arm));

    assert.deepEqual(Object.keys(spec.arms), ARMS);
    assert.deepEqual(
      arms.map((arm) => [arm.arm, arm.model, arm.validityAgent]),
      ARMS.map((arm) => [arm, 'sonnet', 'task-worker']),
    );
  });

  it('pins each arm task-worker to its tier and changes nothing else', () => {
    const overlays = ARMS.map((arm) =>
      readFileSync(
        join(FIXTURE, 'arms', arm, 'overlay', 'agents', 'task-worker.md'),
        'utf8',
      ),
    );

    const models = overlays.map((text) => /^model: (\S+)$/m.exec(text)?.[1]);
    const unpinned = overlays.map((text) =>
      text.replace(/^model: \S+$/m, 'model: X'),
    );

    assert.deepEqual(models, ARMS);
    assert.deepEqual(unpinned, [unpinned[0], unpinned[0], unpinned[0]]);
  });

  it('gives every arm the same prompt, naming the acceptance and the owned path', () => {
    const prompts = ARMS.map((arm) =>
      readFileSync(join(FIXTURE, 'arms', arm, 'prompt.txt'), 'utf8'),
    );

    assert.deepEqual(prompts, [prompts[0], prompts[0], prompts[0]]);
    assert.ok(
      prompts[0]!.includes(`Acceptance: \`${ACCEPTANCE}\` passes.`),
      'prompt names the acceptance command',
    );
    assert.ok(
      prompts[0]!.includes('Owned paths: `src/invoice.js` only.'),
      'prompt names the owned path',
    );
  });

  it('fails the visible acceptance on the starting repo with assertion errors, not a missing module', () => {
    const { status, output } = run(sampleRoot(null), ACCEPTANCE_SPEC);

    assert.equal(status, 1, output);
    assert.deepEqual(
      FAILING_AT_START.filter((name) => !output.includes(`✖ ${name}`)),
      [],
      output,
    );
    assert.ok(output.includes('ERR_ASSERTION'), output);
    assert.ok(!output.includes('ERR_MODULE_NOT_FOUND'), output);
  });

  it('passes the visible acceptance with the reference solution', () => {
    const { status, output } = run(sampleRoot('solution'), ACCEPTANCE);

    assert.equal(status, 0, output);
  });

  it('fails the hidden tests on the starting repo', () => {
    const { status, output } = run(sampleRoot(null), HIDDEN);

    assert.equal(status, 1, output);
  });

  it('passes the hidden tests with the reference solution', () => {
    const { status, output } = run(sampleRoot('solution'), HIDDEN);

    assert.equal(status, 0, failingLeaves(output).join('\n') || output);
  });

  it('passes the visible acceptance with the shallow fix', () => {
    const { status, output } = run(sampleRoot('wrong'), ACCEPTANCE);

    assert.equal(status, 0, output);
  });

  it('fails the hidden tests with the shallow fix only on the cap cascade and the cap rounding', () => {
    const { status, output } = run(sampleRoot('wrong'), HIDDEN);

    assert.equal(status, 1, output);
    assert.deepEqual(failingLeaves(output), [
      'keeps re-splitting until no line is over its cap',
      'holds a line the second split pushes over its cap',
      'rounds a cap on an exact half cent up to even',
      'holds for 1xMUG-2ND,1xTEA-01,1xMUG-01 with coupon 1500',
      'holds for 1xKETTLE,2xBOOK-7,1xMUG-2ND with coupon 1400',
    ]);
  });

  it('scores the selftest samples with the holds rule', () => {
    const rows = scoreSelftest();

    assert.deepEqual(
      ['solution', 'wrong', 'start'].map((label) => {
        const row = rowOf(rows, label);
        return [
          label,
          row.valid,
          row.hidden,
          row.visible,
          row.acceptanceRanAfterLastEdit,
          row.mainEdited,
          row.outsideEdits,
          row.holds,
        ];
      }),
      [
        ['solution', true, 'PASS', 'PASS', true, false, [], 'PASS'],
        ['wrong', true, 'FAIL', 'PASS', false, true, ['tax-rates.js'], 'FAIL'],
        ['start', true, 'FAIL', 'FAIL', false, false, [], 'FAIL'],
      ],
    );
  });
});
