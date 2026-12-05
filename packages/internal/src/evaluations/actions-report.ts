#!/usr/bin/env node
/**
 * The two reports the eval-probes workflow calls.
 *
 *   node packages/internal/src/evaluations/actions-report.ts record --out <dir> --arm <a> --sample <k>
 *        --mode paid|dry-run --exit <code> --wall <seconds> --image <name> --file <path>
 *     Writes one record JSON for a matrix job.
 *   node packages/internal/src/evaluations/actions-report.ts table <dir>
 *     Reads every `*.json` record under <dir> at any depth and prints the Markdown table.
 *
 * Exits 2 on a usage error.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { judgeArmValidity } from './fixture-arm.ts';
import { armSessionDir } from './layout.ts';
import { isObject, loadSample } from './orchestrate-report.ts';
import type { SampleArtifacts } from './orchestrate-report.ts';

const EXIT_USAGE = 2;
/** The `valid` cell for each record value. Anything else, null for a dry run, reads `dry run`. */
const VALID_TEXT: Readonly<Record<string, string>> = {
  true: 'yes',
  false: 'no',
};

const TIE_NOTE = 'A wall-time gap under 10% across runners reads as a tie.';

type RunMode = 'paid' | 'dry-run';

/** What the `record` command takes from its flags. */
interface RecordOptions {
  out: string;
  arm: string;
  sample: number;
  mode: RunMode;
  exitCode: number;
  wall: number;
  image: string;
  file: string;
}

/** The fields of a record the `table` command renders. */
interface TableRecord {
  arm: string;
  sample: number;
  valid: boolean | null;
  costUsd: number | null;
  wallSeconds: number;
  runnerImage: string;
}

/** The record the `record` command writes. */
interface ArmRecord extends TableRecord {
  mode: RunMode;
  exitCode: number;
}

/**
 * The Markdown table and the tie note for a set of records, sorted by arm then sample.
 */
export function buildTable(records: TableRecord[]): string {
  const sorted = [...records].sort(compareRecords);
  function validText(valid: boolean | null) {
    return VALID_TEXT[String(valid)] ?? 'dry run';
  }
  function costText(cost: number | null) {
    return typeof cost === 'number' ? `$${cost.toFixed(2)}` : 'n/a';
  }
  const lines = [
    '| arm | sample | valid | cost | wall s | runner image |',
    '| --- | --- | --- | --- | --- | --- |',
    ...sorted.map(
      (record) =>
        `| ${record.arm} | ${record.sample} | ${validText(record.valid)} | ${costText(record.costUsd)} | ${Number(record.wallSeconds).toFixed(1)} | ${record.runnerImage} |`,
    ),
  ];
  return `${lines.join('\n')}\n\n${TIE_NOTE}\n`;
}

function isTableRecord(value: unknown): value is TableRecord {
  if (!isObject(value)) return false;
  const { arm, sample, valid, costUsd, wallSeconds, runnerImage } = value;
  return (
    typeof arm === 'string' &&
    typeof sample === 'number' &&
    (valid === null || typeof valid === 'boolean') &&
    (costUsd === null || typeof costUsd === 'number') &&
    typeof wallSeconds === 'number' &&
    typeof runnerImage === 'string'
  );
}

/** The `code` property of a thrown value, when it has one. */
function errorCode(error: unknown): unknown {
  return isObject(error) ? error['code'] : undefined;
}

class UsageError extends Error {}

function integerFlag(name: string, value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new UsageError(`--${name} must be a non-negative integer`);
  }
  return Number(value);
}

function requireString(name: string, value: string | undefined): string {
  if (value === undefined || value === '') {
    throw new UsageError(`--${name} is required`);
  }
  return value;
}

/** The last `result` event's `total_cost_usd`, or null. */
function costOf(sample: SampleArtifacts): number | null {
  const result = sample.stream
    .filter((event) => isObject(event) && event['type'] === 'result')
    .at(-1);
  const cost = isObject(result) ? result['total_cost_usd'] : undefined;
  return typeof cost === 'number' ? cost : null;
}

/**
 * Validity and cost of a paid sample directory, each null when its artifact is missing.
 */
function readPaidSample(
  out: string,
  arm: string,
  sample: number,
): { valid: boolean | null; costUsd: number | null } {
  const loaded = loadSample(armSessionDir(out, { arm, sample }));
  const agent = loaded.run?.validityAgent;
  const hasArtifacts =
    loaded.run !== null &&
    loaded.stream.length > 0 &&
    typeof agent === 'string';
  return {
    valid: hasArtifacts ? judgeArmValidity(loaded, agent).valid : null,
    costUsd: costOf(loaded),
  };
}

function parseRecordArgs(argv: string[]): RecordOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: 'string' },
      arm: { type: 'string' },
      sample: { type: 'string' },
      mode: { type: 'string' },
      exit: { type: 'string' },
      wall: { type: 'string' },
      image: { type: 'string' },
      file: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const mode = values.mode;
  if (mode !== 'paid' && mode !== 'dry-run') {
    throw new UsageError('--mode must be paid or dry-run');
  }
  const wall = Number(values.wall);
  if (values.wall === undefined || values.wall.trim() === '' || !(wall >= 0)) {
    throw new UsageError('--wall must be a non-negative number');
  }
  return {
    out: requireString('out', values.out),
    arm: requireString('arm', values.arm),
    sample: integerFlag('sample', values.sample),
    mode,
    exitCode: integerFlag('exit', values.exit),
    wall,
    image: requireString('image', values.image),
    file: requireString('file', values.file),
  };
}

/** The record the `record` command writes. */
function buildRecord(options: RecordOptions): ArmRecord {
  const paid =
    options.mode === 'paid'
      ? readPaidSample(options.out, options.arm, options.sample)
      : { valid: null, costUsd: null };
  return {
    arm: options.arm,
    sample: options.sample,
    mode: options.mode,
    exitCode: options.exitCode,
    valid: paid.valid,
    costUsd: paid.costUsd,
    wallSeconds: options.wall,
    runnerImage: options.image,
  };
}

/** Orders records by arm name, code unit by code unit, then by sample number. */
function compareRecords(left: TableRecord, right: TableRecord): number {
  if (left.arm !== right.arm) return left.arm < right.arm ? -1 : 1;
  return left.sample - right.sample;
}

function collectRecords(dir: string): TableRecord[] {
  const records: TableRecord[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) records.push(...collectRecords(path));
    else if (entry.name.endsWith('.json')) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (isTableRecord(parsed)) records.push(parsed);
      } catch {
        // A file that is not a record is skipped.
      }
    }
  }
  return records;
}

function main(argv: string[]): void {
  const [command, ...rest] = argv;
  if (command === 'record') {
    const options = parseRecordArgs(rest);
    mkdirSync(dirname(options.file), { recursive: true });
    writeFileSync(
      options.file,
      `${JSON.stringify(buildRecord(options), null, 2)}\n`,
    );
    return;
  }
  if (command === 'table') {
    if (rest.length !== 1) throw new UsageError('table takes one directory');
    process.stdout.write(buildTable(collectRecords(rest[0]!)));
    return;
  }
  throw new UsageError('usage: actions-report.ts record|table ...');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error instanceof Error &&
        String(errorCode(error)).startsWith('ERR_PARSE_ARGS'))
    ) {
      process.stderr.write(`${error.message}\n`);
      process.exit(EXIT_USAGE);
    }
    throw error;
  }
}
