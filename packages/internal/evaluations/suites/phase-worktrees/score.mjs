#!/usr/bin/env node
/**
 * Scores every `<out>/<arm>/sample-<k>/` of the phase-worktrees fixture. Free: no network, no
 * session. Prints one table row and one `JSON {...}` line per sample, then one summary line per
 * arm over its valid samples.
 *
 *   node score.mjs <out-dir>
 *
 * Columns: `cost` is the result event's `total_cost_usd` (the ledger line when the stream has
 * none), `wallSeconds` the span of every stream and subagent timestamp, `maxGapSeconds` the
 * longest silence between two consecutive timestamps, `workers` and `orchestrators` the spawns
 * of each type across every transcript, `phasesDone` the arm's own plan ROADMAP phases reading
 * `Status: DONE` out of its phase count, and `acceptance` PASS or FAIL. Acceptance runs in a
 * temp copy of the collected `tree/` with `hidden/` copied in, and passes only when
 * `npm ci --offline`, `npm test`, and `node --test hidden/` each exit 0.
 *
 * A sample is valid when the runner did not void it, every phase reached DONE, the acceptance
 * passed, and no gap passed the limit. The first failing cause wins, in that order. A sample
 * that stopped at a ruling is invalid, never a cheap success.
 *
 * Exit codes: 0 when every sample was scored, 2 on a usage error.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { judgeArmValidity } from '../../../src/evaluations/fixture-arm.ts';
import { loadSample, wallSeconds } from '../../../src/evaluations/orchestrate-report.ts';
import { resolveCost } from '../worker-ladder-multi/score.mjs';

const FIXTURE_DIR = dirname(fileURLToPath(import.meta.url));
const PLAN_SLUG_BY_ARM = { shared: 'wt-shared', worktree: 'wt-isolated' };
const WORKER_TYPE = 'task-worker';
const ORCHESTRATOR_TYPE = 'phase-orchestrator';
const MAX_GAP_SECONDS = 600;
const RULING_MARKER = 'NEEDS_RULING';
const PHASE_LINE = /^- \[.\] \*\*Phase \d+:.*$/gm;
const DONE_STATUS = /Status: DONE\b/;
const VOID_PREFIX = 'void, ';
const STEP_TIMEOUT_MS = 120_000;
const MS_PER_SECOND = 1000;
const EXIT_USAGE = 2;
const COST_DECIMAL_PLACES = 4;
const STAT_DECIMAL_PLACES = 2;
const SAMPLE_DIR_PATTERN = /^sample-(\d+)$/;
const ACCEPTANCE_STEPS = [
  ['npm ci --offline', 'npm', ['ci', '--offline']],
  ['npm test', 'npm', ['test']],
  ['node --test hidden/', process.execPath, ['--test', 'hidden/*.test.js']],
];

/** Content blocks of one transcript or stream record. */
function blocks(record) {
  const content = record?.message?.content;
  return Array.isArray(content) ? content : [];
}

/** The text a record carries: string content or text blocks. */
function recordText(record) {
  const content = record?.message?.content;
  if (typeof content === 'string') return content;
  return blocks(record)
    .map((block) => (block?.type === 'text' ? String(block.text ?? '') : ''))
    .join('\n');
}

/** Every transcript of a sample as an ordered record list: the stream, then each subagent. */
function transcripts(sample) {
  return [sample.stream, ...sample.subagents.map((agent) => agent.records)];
}

const isSpawn = (use) => use?.name === 'Agent' || use?.name === 'Task';

/** Spawn tool_use blocks of `subagentType` across every transcript, counted once per tool_use id. */
function countSpawns(sample, subagentType) {
  const ids = new Set();
  for (const records of transcripts(sample))
    for (const record of records)
      for (const block of blocks(record))
        if (
          block?.type === 'tool_use' &&
          isSpawn(block) &&
          block.input?.subagent_type === subagentType
        )
          ids.add(block.id);
  return ids.size;
}

/** The longest gap in seconds between consecutive timestamps across stream and subagents. */
function maxGapSeconds(sample) {
  const times = transcripts(sample)
    .flat()
    .map((record) => Date.parse(record?.timestamp))
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  let longest = 0;
  for (let index = 1; index < times.length; index += 1)
    longest = Math.max(longest, times[index] - times[index - 1]);
  return longest / MS_PER_SECOND;
}

/** Phase lines of a ROADMAP, and how many read `Status: DONE`. */
function phaseCounts(roadmapPath) {
  const lines = [...readFileSync(roadmapPath, 'utf8').matchAll(PHASE_LINE)];
  return {
    phaseCount: lines.length,
    phasesDone: lines.filter((line) => DONE_STATUS.test(line[0])).length,
  };
}

/**
 * Runs the install and both test suites over a temp copy of the collected `tree/` with the
 * fixture's `hidden/` copied in. The first step that exits non-zero is the failure.
 */
function runAcceptance(tree) {
  if (!existsSync(tree)) return { pass: false, failing: ['(no tree collected)'] };
  const work = mkdtempSync(join(tmpdir(), 'phase-worktrees-score-'));
  try {
    cpSync(tree, work, { recursive: true });
    cpSync(join(FIXTURE_DIR, 'hidden'), join(work, 'hidden'), {
      recursive: true,
    });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (const [label, command, args] of ACCEPTANCE_STEPS) {
      const run = spawnSync(command, args, {
        cwd: work,
        env,
        encoding: 'utf8',
        timeout: STEP_TIMEOUT_MS,
      });
      if (run.status !== 0)
        return { pass: false, failing: [`${label} exited ${run.status}`] };
    }
    return { pass: true, failing: [] };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** True when the final result text or any assistant text names a ruling. */
function stoppedAtRuling(sample) {
  const results = sample.stream.filter((event) => event?.type === 'result');
  if (String(results.at(-1)?.result ?? '').includes(RULING_MARKER)) return true;
  return transcripts(sample)
    .flat()
    .some(
      (record) =>
        record?.type === 'assistant' &&
        recordText(record).includes(RULING_MARKER),
    );
}

/** The first failing validity cause in the documented order, or null when the sample is valid. */
function judgeCause(sample, row, voidLine, acceptance) {
  if (voidLine !== null) return voidLine;
  const allDone = row.phasesDone === row.phaseCount && row.phaseCount > 0;
  if (!allDone && stoppedAtRuling(sample)) return 'stopped at a ruling';
  if (!allDone) return `${row.phasesDone} of ${row.phaseCount} phases DONE`;
  if (!acceptance.pass)
    return `acceptance failed: ${acceptance.failing.join(' | ')}`;
  if (row.maxGapSeconds > MAX_GAP_SECONDS)
    return `gap ${row.maxGapSeconds}s over ${MAX_GAP_SECONDS}s, rerun`;
  return null;
}

function scoreSample(out, arm, dir) {
  const sampleNumber = Number(
    SAMPLE_DIR_PATTERN.exec(dir.split('/').at(-1))[1],
  );
  const sample = loadSample(dir);
  const validity = judgeArmValidity(sample, ORCHESTRATOR_TYPE);
  const planSlug = PLAN_SLUG_BY_ARM[arm];
  const roadmap =
    planSlug === undefined
      ? null
      : join(dir, 'tree', '.claude', 'plans', planSlug, 'ROADMAP.md');
  const phases =
    roadmap !== null && existsSync(roadmap)
      ? phaseCounts(roadmap)
      : { phaseCount: 0, phasesDone: 0 };
  const row = {
    arm,
    sample: sampleNumber,
    cost: resolveCost(sample, out, arm, sampleNumber),
    wallSeconds: wallSeconds(sample),
    maxGapSeconds: maxGapSeconds(sample),
    workers: countSpawns(sample, WORKER_TYPE),
    orchestrators: countSpawns(sample, ORCHESTRATOR_TYPE),
    phasesDone: phases.phasesDone,
    phaseCount: phases.phaseCount,
  };
  const acceptance = runAcceptance(join(dir, 'tree'));
  const voidLine = validity.valid
    ? null
    : (validity.line.split(VOID_PREFIX)[1] ?? validity.line);
  const cause = judgeCause(sample, row, voidLine, acceptance);
  return {
    ...row,
    valid: cause === null,
    cause,
    acceptance: acceptance.pass ? 'PASS' : 'FAIL',
  };
}

function sampleDirs(out) {
  const found = [];
  for (const arm of readdirSync(out, { withFileTypes: true })) {
    if (!arm.isDirectory()) continue;
    for (const entry of readdirSync(join(out, arm.name), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory() && SAMPLE_DIR_PATTERN.test(entry.name))
        found.push([arm.name, join(out, arm.name, entry.name)]);
    }
  }
  return found.sort(([, left], [, right]) =>
    left.localeCompare(right, 'en', { numeric: true }),
  );
}

/** `mean (min-max)` of the finite values of `values`, or `-` when there are none. */
function spread(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return '-';
  const mean = finite.reduce((sum, value) => sum + value, 0) / finite.length;
  const digits = (value) => Number(value.toFixed(STAT_DECIMAL_PLACES));
  return `${digits(mean)} (${digits(Math.min(...finite))}-${digits(Math.max(...finite))})`;
}

/** One summary line per arm, over valid samples only. */
function summaryLines(rows) {
  const arms = [...new Set(rows.map((row) => row.arm))];
  return arms.map((arm) => {
    const armRows = rows.filter((row) => row.arm === arm);
    const valid = armRows.filter((row) => row.valid);
    return [
      `summary ${arm}`,
      `valid=${valid.length}`,
      `invalid=${armRows.length - valid.length}`,
      `cost=${spread(valid.map((row) => row.cost))}`,
      `wall=${spread(valid.map((row) => row.wallSeconds))}`,
    ].join('\t');
  });
}

const COLUMNS = [
  'arm',
  'sample',
  'valid',
  'cause',
  'cost',
  'wallSeconds',
  'maxGapSeconds',
  'workers',
  'orchestrators',
  'phasesDone',
  'acceptance',
];

function main(out) {
  console.log(COLUMNS.join('\t'));
  const rows = [];
  for (const [arm, dir] of sampleDirs(out)) {
    const row = scoreSample(out, arm, dir);
    rows.push(row);
    const cost =
      row.cost === null ? '-' : row.cost.toFixed(COST_DECIMAL_PLACES);
    console.log(
      [
        row.arm,
        row.sample,
        row.valid,
        row.cause ?? '-',
        cost,
        row.wallSeconds ?? '-',
        row.maxGapSeconds,
        row.workers,
        row.orchestrators,
        `${row.phasesDone}/${row.phaseCount}`,
        row.acceptance,
      ].join('\t'),
    );
    console.log(`JSON ${JSON.stringify(row)}`);
  }
  for (const line of summaryLines(rows)) console.log(line);
}

const IS_MAIN_MODULE =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (IS_MAIN_MODULE) {
  const out = process.argv[2];
  if (!out || !existsSync(out)) {
    console.error('usage: node score.mjs <out-dir>');
    process.exit(EXIT_USAGE);
  }
  main(out);
}
