#!/usr/bin/env node
/**
 * Runs a command under a wall-clock deadline in its own process group, and keeps a record of
 * each live run so a later `list` or `reap` can find it.
 *
 * Usage:
 *   run-bounded.mjs [--tag <tag>] [--timeout-ms <n>] [--grace-ms <n>] -- <command...>
 *   run-bounded.mjs list [--tag <tag>]
 *   run-bounded.mjs reap [--tag <tag>] [--grace-ms <n>]
 *
 * One argument after `--` runs through `sh -c`. Several run as argv. Output passes through.
 *
 * Options:
 *   --tag <tag>       groups runs for `list` and `reap`. Defaults to `untagged`.
 *   --timeout-ms <n>  the deadline. Else `orchestrate.backgroundTimeoutMs` from
 *                     houserules.config.json, else 900000 (15 minutes).
 *   --grace-ms <n>    the wait between the terminate and the kill signal. Defaults to 5000.
 *
 * Exit codes: the command's own code. 128 plus the signal number when a signal ended it.
 * 124 past the deadline, after `timed out after <n>s` on stderr (n = ms / 1000, so `0.5` or
 * `900`). 127 when the command cannot start. 2 on a usage error. `list` and `reap` exit 0.
 *
 * Past the deadline the whole group gets SIGTERM, then SIGKILL after the grace, so a child
 * the command started dies with it. A process that left the group, such as one spawned
 * `detached` or through `setsid`, is out of reach and outlives the run. When the wrapper
 * itself gets SIGTERM, SIGINT, or SIGHUP, it kills the group, removes its record, and exits.
 *
 * Records live in `<git common dir>/houserules/runs/<pgid>.json`, so a linked worktree and its
 * main checkout share one list, or in `<os tmpdir>/houserules-runs/` outside a repo. A record
 * holds the group id, the command, the tag, the start time, the deadline, and the process
 * start time `ps -o lstart=` printed. A record write that fails warns once and the run goes
 * on unrecorded.
 *
 * `list` prints `<pgid> <started ISO> <command>` per live run of the tag. `reap` kills each
 * live run's group, SIGTERM then SIGKILL after the grace, removes its record, and prints
 * `reaped <pgid> <command>`. A record whose process is gone, or whose start time no longer
 * matches because the id was reused, is removed silently and never signaled.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadConfigSafe, type HouseConfig } from '@houserules/payload/config';
import { git, spawnBounded } from '@houserules/payload/proc';

const DEFAULT_DEADLINE_MS = 900_000;
const DEFAULT_GRACE_MS = 5000;
const DEFAULT_TAG = 'untagged';
const MILLISECONDS_PER_SECOND = 1000;
const SIGNAL_EXIT_BASE = 128;
const EXIT_TIMED_OUT = 124;
const EXIT_CANNOT_START = 127;
const EXIT_USAGE = 2;
const EXIT_FAILURE = 1;
/** A flag and its value take two argv slots. */
const FLAG_WITH_VALUE_WIDTH = 2;
const REAP_POLL_MS = 25;
const WRAPPER_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** One run's record file. */
interface RunRecord {
  pgid: number;
  command: string;
  tag: string;
  /** ISO time the wrapper started the command. */
  started: string;
  deadlineMs: number;
  /** The process start time as `ps -o lstart= -p <pgid>` printed it right after spawn. */
  lstart: string;
}

interface RunOptions {
  tag: string;
  timeoutMs: number | undefined;
  graceMs: number;
  command: string[];
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * The deadline in milliseconds: the flag when given, else `orchestrate.backgroundTimeoutMs`
 * when it is a positive number, else {@link DEFAULT_DEADLINE_MS}.
 */
export function resolveDeadlineMs(
  flagValue: number | undefined,
  config: Pick<HouseConfig, 'orchestrate'>,
): number {
  if (isPositiveNumber(flagValue)) return flagValue;
  const configured = config.orchestrate?.backgroundTimeoutMs;
  return isPositiveNumber(configured) ? configured : DEFAULT_DEADLINE_MS;
}

/** The exit code for a run that ended with `code` or `signal`. */
export function exitCodeFor(
  code: number | null,
  signal: NodeJS.Signals | null,
): number {
  if (signal !== null) {
    return SIGNAL_EXIT_BASE + (constants.signals[signal] ?? 0);
  }
  return code ?? EXIT_FAILURE;
}

function exitWithUsage(message: string): never {
  process.stderr.write(
    `run-bounded: ${message}\nusage: run-bounded.mjs [--tag <tag>] [--timeout-ms <n>] [--grace-ms <n>] -- <command...>\n       run-bounded.mjs list|reap [--tag <tag>] [--grace-ms <n>]\n`,
  );
  process.exit(EXIT_USAGE);
}

function parseMs(name: string, raw: string | undefined): number {
  const value = Number(raw);
  if (raw === undefined || !isPositiveNumber(value)) {
    exitWithUsage(`${name} needs a positive number of milliseconds`);
  }
  return value;
}

/** Parses the flags before `--` and the command after it. */
function parseRunArgs(argv: string[]): RunOptions {
  const options: RunOptions = {
    tag: DEFAULT_TAG,
    timeoutMs: undefined,
    graceMs: DEFAULT_GRACE_MS,
    command: [],
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') {
      options.command = argv.slice(index + 1);
      break;
    }
    const value = argv[index + 1];
    index++;
    if (arg === '--tag') {
      if (!value) exitWithUsage('--tag needs a value');
      options.tag = value;
    } else if (arg === '--timeout-ms') options.timeoutMs = parseMs(arg, value);
    else if (arg === '--grace-ms') options.graceMs = parseMs(arg, value);
    else exitWithUsage(`unknown argument ${arg}`);
  }
  return options;
}

/** The record directory for `cwd`: under the git common dir, else under the os tmpdir. */
function resolveRunsDirectory(cwd: string = process.cwd()): string {
  const commonDir = git(cwd, ['rev-parse', '--git-common-dir'])?.trim();
  return commonDir
    ? join(resolve(cwd, commonDir), 'houserules', 'runs')
    : join(tmpdir(), 'houserules-runs');
}

/** The start time `ps` prints for `pid`, or an empty string when the process is gone. */
function readProcessStart(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function buildRecordPath(directory: string, pgid: number): string {
  return join(directory, `${pgid}.json`);
}

function removeRecord(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // A record that cannot be removed is found stale by the next list or reap.
  }
}

/**
 * Writes `record` to the runs directory and returns its path, or warns on stderr and returns
 * undefined when the write fails, such as a sandbox denying `.git/`.
 */
function writeRunRecord(record: RunRecord): string | undefined {
  const directory = resolveRunsDirectory();
  const path = buildRecordPath(directory, record.pgid);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, `${JSON.stringify(record)}\n`);
    return path;
  } catch (error) {
    process.stderr.write(
      `run-bounded: could not write the run record in ${directory} (${(error as Error).message}), running unrecorded\n`,
    );
    return undefined;
  }
}

async function run(options: RunOptions): Promise<never> {
  if (options.command.length === 0) exitWithUsage('no command after --');
  const deadlineMs = resolveDeadlineMs(options.timeoutMs, loadConfigSafe());
  const [file, args]: [string, string[]] =
    options.command.length === 1
      ? ['sh', ['-c', options.command[0]!]]
      : [options.command[0]!, options.command.slice(1)];
  const bounded = spawnBounded(file, args, deadlineMs, options.graceMs, {
    stdio: 'inherit',
  });
  const pgid = bounded.child.pid;
  const path =
    pgid === undefined
      ? undefined
      : writeRunRecord({
          pgid,
          command: options.command.join(' '),
          tag: options.tag,
          started: new Date().toISOString(),
          deadlineMs,
          lstart: readProcessStart(pgid),
        });

  let wrapperSignal: NodeJS.Signals | undefined;
  for (const signal of WRAPPER_SIGNALS) {
    process.on(signal, () => {
      wrapperSignal ??= signal;
      bounded.kill();
    });
  }

  const result = await bounded.done;
  if (path !== undefined) removeRecord(path);
  if (wrapperSignal !== undefined) {
    process.exit(exitCodeFor(null, wrapperSignal));
  }
  if (result.timedOut) {
    process.stderr.write(
      `timed out after ${deadlineMs / MILLISECONDS_PER_SECOND}s\n`,
    );
    process.exit(EXIT_TIMED_OUT);
  }
  if (result.error) {
    process.stderr.write(`run-bounded: ${result.error.message}\n`);
    process.exit(EXIT_CANNOT_START);
  }
  process.exit(exitCodeFor(result.code, result.signal));
}

/**
 * The live records for `tag` in `directory`. A record whose process is gone, whose start time
 * no longer matches, or that does not parse is removed and left out.
 */
function liveRecords(directory: string, tag: string): RunRecord[] {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const live: RunRecord[] = [];
  for (const name of names.sort()) {
    const path = join(directory, name);
    let record: RunRecord;
    try {
      record = JSON.parse(readFileSync(path, 'utf8')) as RunRecord;
    } catch {
      continue;
    }
    if (record.tag !== tag) continue;
    const start =
      Number.isInteger(record.pgid) && record.pgid > 0
        ? readProcessStart(record.pgid)
        : '';
    if (start === '' || start !== record.lstart) {
      removeRecord(path);
      continue;
    }
    live.push(record);
  }
  return live;
}

function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

async function killGroups(
  records: RunRecord[],
  graceMs: number,
): Promise<void> {
  for (const record of records) signalGroup(record.pgid, 'SIGTERM');
  const startedAt = Date.now();
  while (
    Date.now() - startedAt < graceMs &&
    records.some((record) => signalGroup(record.pgid, 0))
  ) {
    await new Promise((resolveWait) => setTimeout(resolveWait, REAP_POLL_MS));
  }
  for (const record of records) signalGroup(record.pgid, 'SIGKILL');
}

/** Parses the `--tag` and `--grace-ms` flags `list` and `reap` take. */
function parseRegistryArgs(argv: string[]): { tag: string; graceMs: number } {
  let tag = DEFAULT_TAG;
  let graceMs = DEFAULT_GRACE_MS;
  for (let index = 0; index < argv.length; index += FLAG_WITH_VALUE_WIDTH) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === '--tag' && value) tag = value;
    else if (arg === '--grace-ms') graceMs = parseMs(arg, value);
    else exitWithUsage(`unknown argument ${arg}`);
  }
  return { tag, graceMs };
}

function list(argv: string[]): never {
  const { tag } = parseRegistryArgs(argv);
  for (const record of liveRecords(resolveRunsDirectory(), tag)) {
    process.stdout.write(
      `${record.pgid} ${record.started} ${record.command}\n`,
    );
  }
  process.exit(0);
}

async function reap(argv: string[]): Promise<never> {
  const { tag, graceMs } = parseRegistryArgs(argv);
  const directory = resolveRunsDirectory();
  const records = liveRecords(directory, tag);
  await killGroups(records, graceMs);
  for (const record of records) {
    removeRecord(buildRecordPath(directory, record.pgid));
    process.stdout.write(`reaped ${record.pgid} ${record.command}\n`);
  }
  process.exit(0);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [first, ...rest] = argv;
  if (first === 'list') list(rest);
  else if (first === 'reap') await reap(rest);
  else await run(parseRunArgs(argv));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  void main();
}
