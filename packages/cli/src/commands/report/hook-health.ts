import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HOOK_RUNS_LOG_PATH,
  HOOK_RUNS_ROTATED_PATH,
  hookRunPath,
  type HookRunRecord,
} from '../../hook-runs-log.js';
import type { Corpus, HookFire, HookOutcome } from './transcript-events.js';
import {
  crashSignature,
  dispatchedFailures,
  isCrash,
  uncoveredOutcomes,
} from './hook-crash.js';
import { renderTable } from './render-table.js';

export const GUARD_SCRIPT = 'guard-bash.mjs';
export const STOP_TOTAL_LABEL = '(per Stop total)';
const STOP_EVENT = 'Stop';
const ZSH_GLOB_REWRITE = 'zshGlob';
const TOTAL_SECONDS_DECIMALS = 1;
const MEDIAN_PERCENTILE = 50;
const TAIL_PERCENTILE = 95;

const STOP_HOOK_TIMEOUT_MS = 120_000;
const MS_PER_SECOND = 1000;
const SLOW_STOP_MS = 1000;
/** Column label for {@link formatTailShare}, derived so it tracks the threshold. */
export const SLOW_STOP_LABEL = `over ${SLOW_STOP_MS / MS_PER_SECOND}s`;
const PERCENT = 100;
const TAIL_SHARE_DECIMALS = 2;
const ABSENT = '-';

// A summary names a hook by its statusMessage when it set one. lint-fix.ts sets the first
// text, and the second is the older wording field-quality-scan.mjs also maps.
const STATUS_MESSAGE_SCRIPTS: ReadonlyMap<string, string> = new Map([
  ['Running lint/format auto-fix', 'lint-format-fix.mjs'],
  ['Running lint:fix + format:fix', 'lint-format-fix.mjs'],
]);
const SCRIPT_BASENAME = /([\w-]+\.mjs)/;

const DISPATCHER_SCRIPT = 'hook-dispatch.mjs';

// A guard block reaches the transcript only as an error tool_result, which records no exit
// code and no position, so the synthesized fire takes the blocking exit and no position.
const BLOCKING_EXIT_CODE = 2;
const UNKNOWN_TOOL_USE_POSITION = 0;

export interface HookHealthReport {
  rows: HookHealthRow[];
  crashSignatures: { signature: string; count: number }[];
  bashCalls: number;
  /** Absent in a document exported before Stop runs were read, and rendered as absent, not zero. */
  stopHooks?: StopHookRow[];
  /** Absent when the repo has no dispatcher run log, and in a document exported before it was read. */
  runLog?: RunLogReport;
}

interface HookHealthRow {
  hook: string;
  fires: number;
  nonZero: number;
  crashes: number;
  blocks: number;
  p50: number;
  p95: number;
  max: number;
}

interface SlowStopRun {
  session: string;
  durationMs: number;
  date?: string;
}

/** One Stop hook's timing over every `stop_hook_summary`, quiet runs included. */
interface StopHookRow {
  /** The script the hook runs, mapped back from the record's `statusMessage` where one was set. */
  hook: string;
  runs: number;
  p50: number;
  p95: number;
  max: number;
  /**
   * Runs at or past {@link STOP_HOOK_TIMEOUT_MS}. The record carries no timeout marker, so
   * this is the kit's 120 s Stop-hook timeout read off `durationMs`. A run with no
   * `durationMs` counts as 0 ms.
   */
  timeouts: number;
  /**
   * Runs longer than {@link SLOW_STOP_MS}, the tail the p95 can hide. Absent in a document
   * exported before it was counted, and rendered as absent, not zero.
   */
  slowRuns?: number;
  /**
   * Each run counted in {@link timeouts}, with its ISO timestamp and the session's `file` key
   * the token rows carry. Absent in a document exported before it was recorded. A run whose
   * record had no timestamp has no `date`.
   */
  timedOutRuns?: { session: string; date?: string }[];
  /**
   * Each run counted in {@link slowRuns}, with its ISO timestamp, the session's `file` key, and
   * its duration. Absent in a document exported before it was recorded, and on the per-Stop
   * total row. A run whose record had no timestamp has no `date`.
   */
  slowRunList?: SlowStopRun[];
}

/** One group of dispatcher runs: how many, the median wall time, and the total wall time. */
interface RunLogTiming {
  /** Runs in the group. */
  runs: number;
  /** Median wall time of the group, in milliseconds. */
  medianMilliseconds: number;
  /** Summed wall time of the group, in seconds, rounded to one decimal. */
  totalSeconds: number;
}

/** One path a Stop script took, read from the dispatcher run log. */
interface StopPathRow extends RunLogTiming {
  /** The Stop script's basename. */
  script: string;
  /** `clean` exited 0 and printed nothing. `dirty` is any other run, the one that costs a turn. */
  path: 'clean' | 'dirty';
}

/** One Stop script's runs over both paths, read from the dispatcher run log. */
interface StopScriptRow {
  /** The Stop script's basename. */
  script: string;
  runs: number;
  medianMilliseconds: number;
  p95Milliseconds: number;
  /**
   * Runs the dispatcher killed at their timeout. Absent when no run of the script recorded an
   * outcome, since a line without one cannot tell a timeout from a signal.
   */
  timeouts?: number;
}

/** What the dispatcher run log recorded inside the corpus window. */
interface RunLogReport {
  /** One row per Stop script, sorted by script. Absent in a document exported before it was computed. */
  stopScripts?: StopScriptRow[];
  /** One row per Stop script and path that ran, sorted by script then clean before dirty. */
  stopPaths: StopPathRow[];
  /** Timing of every `guard-bash.mjs` run. Absent when the log holds none. */
  guard?: RunLogTiming;
  /**
   * How many commands the guard's zsh glob rewrite changed in the window. Absent when the log
   * holds no rewrite record, and in a document exported before rewrites were recorded.
   */
  zshGlobRewrites?: number;
}

interface HookAccumulator {
  fires: number;
  nonZero: number;
  crashes: number;
  blocks: number;
  durations: number[];
}

/** `<count> (<pct>%)` of runs over {@link SLOW_STOP_MS}, or `-` for a row without the count. */
export function formatTailShare(row: StopHookRow): string {
  if (row.slowRuns === undefined) return ABSENT;
  const pct = row.runs ? (row.slowRuns / row.runs) * PERCENT : 0;
  return `${row.slowRuns} (${pct.toFixed(TAIL_SHARE_DECIMALS)}%)`;
}

/** `root` is the repo root holding the dispatcher run log under `.claude/state/`. */
export function computeHookHealth(
  corpus: Corpus,
  root: string,
): HookHealthReport {
  const byHook = new Map<string, HookAccumulator>();
  const crashSignatureCounts = new Map<string, number>();
  let bashCalls = 0;
  for (const session of corpus.sessions.values()) {
    const fires = [
      ...session.hookFires.flatMap(splitDispatched),
      ...uncoveredOutcomes(session).map(fireFromOutcome),
    ];
    for (const fire of fires) {
      accumulate(fire, byHook);
      countCrashSignature(fire, crashSignatureCounts);
    }
    bashCalls += session.toolUses.filter((use) => use.name === 'Bash').length;
  }

  const rows: HookHealthRow[] = [];
  for (const [hook, row] of byHook) {
    const durations = [...row.durations].sort((a, b) => a - b);
    rows.push({
      hook,
      fires: row.fires,
      nonZero: row.nonZero,
      crashes: row.crashes,
      blocks: row.blocks,
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      max: durations.at(-1) ?? 0,
    });
  }
  rows.sort((a, b) => b.fires - a.fires);

  const crashSignatures = [...crashSignatureCounts.entries()]
    .map(([signature, count]) => ({ signature, count }))
    .sort((a, b) => b.count - a.count);

  const runLog = computeRunLog(corpus, root);
  return {
    rows,
    crashSignatures,
    bashCalls,
    stopHooks: computeStopHooks(corpus, runLog),
    ...(runLog ? { runLog } : {}),
  };
}

export function renderHookHealth(report: HookHealthReport): string[] {
  const tableRows = report.rows.map((row) => [
    row.hook,
    row.fires,
    row.nonZero,
    row.crashes,
    row.blocks,
    row.p50,
    row.p95,
    row.max,
  ]);
  const lines = [
    '-- hook health --',
    '',
    ...renderTable(
      [
        'hook',
        'fires',
        'non-zero',
        'crashes',
        'blocks',
        'p50ms',
        'p95ms',
        'maxms',
      ],
      tableRows,
    ),
    '',
    '  (fires counts recorded attachments, which exist only when a hook emitted output.',
    `   For scale: this corpus holds ${report.bashCalls} Bash tool calls.)`,
  ];
  if (report.crashSignatures.length) {
    lines.push('', '  crash signatures:');
    for (const { signature, count } of report.crashSignatures)
      lines.push(`    ${String(count).padStart(4)}  ${signature}`);
  }
  if (report.stopHooks) lines.push(...renderStopHooks(report.stopHooks));
  if (report.runLog) lines.push(...renderRunLog(report.runLog));
  return lines;
}

function isRunRecord(value: unknown): value is HookRunRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.at === 'string' &&
    typeof record.event === 'string' &&
    typeof record.script === 'string' &&
    typeof record.hasOutput === 'boolean' &&
    typeof record.durationMilliseconds === 'number' &&
    (record.outcome === undefined || typeof record.outcome === 'string') &&
    (record.exitCode === null || typeof record.exitCode === 'number')
  );
}

/** Reads one log file's records, skipping unparseable lines. A missing file is no records. */
function readRunFile(path: string): HookRunRecord[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const records: HookRunRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRunRecord(parsed)) records.push(parsed);
    } catch {
      continue;
    }
  }
  return records;
}

/** Reads one log file's zsh glob rewrite lines, the guard's records that lack run fields. */
function readRewriteTimes(path: string): number[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const times: number[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) continue;
      const record = parsed as Record<string, unknown>;
      if (record.rewrite === ZSH_GLOB_REWRITE && typeof record.at === 'string')
        times.push(Date.parse(record.at));
    } catch {
      continue;
    }
  }
  return times;
}

function timing(durations: number[]): RunLogTiming {
  const sorted = [...durations].sort((a, b) => a - b);
  const total = sorted.reduce((sum, duration) => sum + duration, 0);
  return {
    runs: sorted.length,
    medianMilliseconds: percentile(sorted, MEDIAN_PERCENTILE),
    totalSeconds: Number(
      (total / MS_PER_SECOND).toFixed(TOTAL_SECONDS_DECIMALS),
    ),
  };
}

function computeRunLog(corpus: Corpus, root: string): RunLogReport | undefined {
  const files = [
    join(root, HOOK_RUNS_ROTATED_PATH),
    join(root, HOOK_RUNS_LOG_PATH),
  ];
  if (!files.some((file) => existsSync(file))) return undefined;
  const { firstTs, lastTs } = corpus;
  const records = files.flatMap(readRunFile).filter((record) => {
    if (firstTs === undefined || lastTs === undefined) return true;
    const at = Date.parse(record.at);
    return at >= firstTs && at <= lastTs;
  });
  const guardDurations = records
    .filter((record) => record.script === GUARD_SCRIPT)
    .map((record) => record.durationMilliseconds);
  const zshGlobRewrites = files.flatMap(readRewriteTimes).filter((at) => {
    if (firstTs === undefined || lastTs === undefined) return true;
    return at >= firstTs && at <= lastTs;
  }).length;
  const stopRecords = records.filter((record) => record.event === STOP_EVENT);
  return {
    stopScripts: groupStopScripts(stopRecords),
    stopPaths: groupStopPaths(stopRecords),
    ...(guardDurations.length ? { guard: timing(guardDurations) } : {}),
    ...(zshGlobRewrites > 0 ? { zshGlobRewrites } : {}),
  };
}

function groupStopScripts(records: HookRunRecord[]): StopScriptRow[] {
  const byScript = new Map<string, HookRunRecord[]>();
  for (const record of records) {
    const runs = byScript.get(record.script) ?? [];
    runs.push(record);
    byScript.set(record.script, runs);
  }
  return [...byScript]
    .map(([script, runs]) => buildStopScriptRow(script, runs))
    .sort((left, right) => left.script.localeCompare(right.script));
}

function buildStopScriptRow(
  script: string,
  runs: HookRunRecord[],
): StopScriptRow {
  const durations = runs
    .map((run) => run.durationMilliseconds)
    .sort((left, right) => left - right);
  const outcomes = runs.flatMap((run) => run.outcome ?? []);
  return {
    script,
    runs: runs.length,
    medianMilliseconds: percentile(durations, MEDIAN_PERCENTILE),
    p95Milliseconds: percentile(durations, TAIL_PERCENTILE),
    ...(outcomes.length
      ? {
          timeouts: outcomes.filter((outcome) => outcome === 'timeout').length,
        }
      : {}),
  };
}

/** One row per Stop script and path it took, sorted by script then path. */
function groupStopPaths(records: HookRunRecord[]): StopPathRow[] {
  const byScript = new Map<string, Map<StopPathRow['path'], number[]>>();
  for (const record of records) {
    const byPath = byScript.get(record.script) ?? new Map();
    const path = hookRunPath(record);
    byPath.set(path, [
      ...(byPath.get(path) ?? []),
      record.durationMilliseconds,
    ]);
    byScript.set(record.script, byPath);
  }
  const stopPaths: StopPathRow[] = [];
  for (const [script, byPath] of byScript) {
    for (const [path, durations] of byPath) {
      stopPaths.push({ script, path, ...timing(durations) });
    }
  }
  return stopPaths.sort(
    (a, b) => a.script.localeCompare(b.script) || a.path.localeCompare(b.path),
  );
}

function stopHookName(command: string): string {
  const mapped = STATUS_MESSAGE_SCRIPTS.get(command);
  if (mapped) return mapped;
  return SCRIPT_BASENAME.exec(command)?.[1] ?? command;
}

function stopRow(
  hook: string,
  durations: number[],
  timedOutRuns: { session: string; date?: string }[],
  slowRunList: SlowStopRun[],
): StopHookRow {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    hook,
    runs: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted.at(-1) ?? 0,
    timeouts: sorted.filter((ms) => ms >= STOP_HOOK_TIMEOUT_MS).length,
    slowRuns: sorted.filter((ms) => ms > SLOW_STOP_MS).length,
    ...(timedOutRuns.length ? { timedOutRuns } : {}),
    ...(slowRunList.length ? { slowRunList } : {}),
  };
}

/**
 * The name a dispatched Stop run shows under. A summary records only the dispatcher's own
 * command, so the scripts come from the run log: every Stop script it recorded in the window,
 * joined. With no run-log Stop records the dispatcher keeps its own name.
 */
function dispatchedName(runLog: RunLogReport | undefined): string {
  const scripts = [...new Set(runLog?.stopPaths.map((row) => row.script))];
  return scripts.length ? scripts.join(', ') : DISPATCHER_SCRIPT;
}

function computeStopHooks(
  corpus: Corpus,
  runLog: RunLogReport | undefined,
): StopHookRow[] {
  const dispatched = dispatchedName(runLog);
  const byHook = new Map<string, number[]>();
  const timedOut = new Map<string, { session: string; date?: string }[]>();
  const slow = new Map<string, SlowStopRun[]>();
  const totals: number[] = [];
  for (const session of corpus.sessions.values())
    for (const summary of session.stopHookSummaries) {
      let total = 0;
      for (const run of summary.hooks) {
        const base = stopHookName(run.command);
        const name = base === DISPATCHER_SCRIPT ? dispatched : base;
        const ms = run.durationMs ?? 0;
        const list = byHook.get(name) ?? [];
        list.push(ms);
        byHook.set(name, list);
        total += ms;
        const date =
          summary.ts === undefined
            ? {}
            : { date: new Date(summary.ts).toISOString() };
        if (ms > SLOW_STOP_MS) {
          const slowRunsForHook = slow.get(name) ?? [];
          slowRunsForHook.push({
            ...date,
            session: summary.file,
            durationMs: ms,
          });
          slow.set(name, slowRunsForHook);
        }
        if (ms >= STOP_HOOK_TIMEOUT_MS) {
          const runs = timedOut.get(name) ?? [];
          runs.push({
            ...(summary.ts === undefined
              ? {}
              : { date: new Date(summary.ts).toISOString() }),
            session: summary.file,
          });
          timedOut.set(name, runs);
        }
      }
      totals.push(total);
    }
  if (!totals.length) return [];
  const rows = [...byHook.entries()]
    .map(([hook, durations]) =>
      stopRow(hook, durations, timedOut.get(hook) ?? [], slow.get(hook) ?? []),
    )
    .sort((a, b) => b.runs - a.runs || a.hook.localeCompare(b.hook));
  return [...rows, stopRow(STOP_TOTAL_LABEL, totals, [], [])];
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[index] ?? 0;
}

function accumulate(
  fire: HookFire,
  byHook: Map<string, HookAccumulator>,
): void {
  let row = byHook.get(fire.hookName);
  if (!row) {
    row = { fires: 0, nonZero: 0, crashes: 0, blocks: 0, durations: [] };
    byHook.set(fire.hookName, row);
  }
  row.fires += 1;
  if (typeof fire.durationMs === 'number') row.durations.push(fire.durationMs);
  if (!fire.exitCode) return;
  row.nonZero += 1;
  if (isCrash(fire)) row.crashes += 1;
  else row.blocks += 1;
}

function fireFromOutcome(outcome: HookOutcome): HookFire {
  return {
    hookName: `PreToolUse:${outcome.tool}`,
    exitCode: BLOCKING_EXIT_CODE,
    stderr: outcome.stderr,
    content: '',
    toolUseID: outcome.toolUseId,
    afterToolUseCount: UNKNOWN_TOOL_USE_POSITION,
  };
}

function countCrashSignature(
  fire: HookFire,
  crashSignatureCounts: Map<string, number>,
): void {
  if (!fire.exitCode || !isCrash(fire)) return;
  const signature = crashSignature(fire);
  crashSignatureCounts.set(
    signature,
    (crashSignatureCounts.get(signature) ?? 0) + 1,
  );
}

/** A dispatched record becomes one fire per failed script it names, other records pass through. */
function splitDispatched(fire: HookFire): HookFire[] {
  const failures = dispatchedFailures(fire.stderr);
  if (!failures.length) return [fire];
  return failures.map((failure) => ({
    ...fire,
    hookName: failure.script,
    exitCode: failure.exitCode,
    stderr: failure.line,
  }));
}

function renderRunLog(runLog: RunLogReport): string[] {
  const lines: string[] = [];
  if (runLog.stopScripts?.length)
    lines.push(
      '',
      '  Stop hook scripts:',
      ...renderTable(
        ['script', 'runs', 'median ms', 'p95 ms', 'timeouts'],
        runLog.stopScripts.map((row) => [
          row.script,
          row.runs,
          Math.round(row.medianMilliseconds),
          Math.round(row.p95Milliseconds),
          row.timeouts ?? ABSENT,
        ]),
      ),
      '  (from the dispatcher run log, whose older runs may record no outcome, so timeouts can read low.)',
    );
  if (runLog.stopPaths.length)
    lines.push(
      '',
      '  Stop hook paths:',
      ...renderTable(
        ['script', 'path', 'runs', 'median ms', 'total s'],
        runLog.stopPaths.map((row) => [
          row.script,
          row.path,
          row.runs,
          row.medianMilliseconds,
          row.totalSeconds,
        ]),
      ),
    );
  if (runLog.guard)
    lines.push(
      '',
      '  Bash guard duration:',
      ...renderTable(
        ['script', 'runs', 'median ms', 'total s'],
        [
          [
            GUARD_SCRIPT,
            runLog.guard.runs,
            runLog.guard.medianMilliseconds,
            runLog.guard.totalSeconds,
          ],
        ],
      ),
    );
  if (runLog.zshGlobRewrites !== undefined)
    lines.push('', `  Bash guard zsh glob rewrites: ${runLog.zshGlobRewrites}`);
  return lines;
}

function renderStopHooks(stopHooks: StopHookRow[]): string[] {
  if (!stopHooks.length)
    return ['', '  Stop hooks: no Stop runs were recorded.'];
  return [
    '',
    '  Stop hooks (every stop_hook_summary, quiet runs included):',
    ...renderTable(
      ['hook', 'runs', 'p50ms', 'p95ms', SLOW_STOP_LABEL, 'maxms', 'timeouts'],
      stopHooks.map((row) => [
        row.hook,
        row.runs,
        row.p50,
        row.p95,
        formatTailShare(row),
        row.max,
        row.timeouts,
      ]),
    ),
    `  (timeouts count runs of ${STOP_HOOK_TIMEOUT_MS / MS_PER_SECOND} s or more.)`,
  ];
}
