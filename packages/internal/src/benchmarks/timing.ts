import { spawnSync } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BUFFER_BYTES = 256 * 1024 * 1024;
const NANOSECONDS_PER_MILLISECOND = 1e6;

/** One bench case. See packages/internal/benchmarks/README.md, "A case". */
export interface BenchCase {
  name: string;
  command: string;
  args?: readonly string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  stdin?: string | undefined;
  expectExit?: readonly number[] | undefined;
  timeoutMs?: number | undefined;
  beforeEach?: (() => void) | undefined;
}

/** A bench case that failed to run: unexpected exit, signal, or timeout. */
export class CaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaseError';
  }
}

/** Narrow what a suite's `cases` returned. Throws on an entry with no `name` and `command`. */
export function toBenchCases(entries: readonly object[]): BenchCase[] {
  return entries.map((entry) => {
    if (!isBenchCase(entry)) {
      throw new Error('a suite returned a case without name and command');
    }
    return entry;
  });
}

/**
 * Time a case as a whole process. `beforeEach` runs untimed before every run, warmup included.
 * @param benchCase see packages/internal/benchmarks/README.md, "A case"
 * @throws {CaseError}
 */
export function measureCase(
  benchCase: BenchCase,
  { warmup, runs }: { warmup: number; runs: number },
): { samplesMs: number[] } {
  const samplesMs: number[] = [];
  for (let i = 0; i < warmup + runs; i++) {
    if (benchCase.beforeEach) benchCase.beforeEach();
    const ms = runOnce(benchCase);
    if (i >= warmup) samplesMs.push(ms);
  }
  return { samplesMs };
}

function isBenchCase(value: object): value is BenchCase {
  return (
    'name' in value &&
    typeof value.name === 'string' &&
    'command' in value &&
    typeof value.command === 'string'
  );
}

function tail(text: string | null | undefined, lines = 20): string {
  return String(text ?? '')
    .trimEnd()
    .split('\n')
    .slice(-lines)
    .join('\n');
}

function runOnce(benchCase: BenchCase): number {
  const expect = benchCase.expectExit ?? [0];
  const timeoutMs = benchCase.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startNanoseconds = process.hrtime.bigint();
  const result = spawnSync(benchCase.command, benchCase.args ?? [], {
    cwd: benchCase.cwd,
    env: { ...process.env, ...benchCase.env },
    input: benchCase.stdin,
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BUFFER_BYTES,
    timeout: timeoutMs,
  });
  const endNanoseconds = process.hrtime.bigint();
  const stderrTail = tail(result.stderr);
  if (result.error) {
    const timedOut =
      'code' in result.error && result.error.code === 'ETIMEDOUT';
    throw new CaseError(
      `case ${benchCase.name}: ${timedOut ? `timed out after ${timeoutMs}ms` : `spawn failed: ${result.error.message}`}\n${stderrTail}`,
    );
  }
  if (result.signal) {
    throw new CaseError(
      `case ${benchCase.name}: killed by signal ${result.signal}\n${stderrTail}`,
    );
  }
  if (result.status === null || !expect.includes(result.status)) {
    throw new CaseError(
      `case ${benchCase.name}: exit status ${result.status}, expected ${expect.join(' or ')}\n${stderrTail}`,
    );
  }
  return (
    Number(endNanoseconds - startNanoseconds) / NANOSECONDS_PER_MILLISECOND
  );
}
