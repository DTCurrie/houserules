import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { StreamEvent } from './child.ts';
import { LEDGER, LOCK } from './layout.ts';
import type { LedgerLine, SessionKey } from './layout.ts';

const SPEND_EPSILON = 1e-9;
const PAID_FLAG_NAMES = ['budget', 'perRun', 'margin'] as const;

/** The three `--paid` flags once validated. */
export interface PaidFlags {
  budget: number;
  perRun: number;
  margin: number;
}

/** What a started job reports back to the meter. */
export interface StartedSession {
  sessionId: string | null;
  resultEvent: StreamEvent | null;
}

/** The three flags `--paid` has no defaults for. Each may be absent before validation. */
interface PaidFlagInput {
  budget?: number | undefined;
  perRun?: number | undefined;
  margin?: number | undefined;
}

/**
 * Throws, naming each missing flag, unless `budget`, `perRun`, and `margin` are all finite
 * non-negative numbers. `--paid` has no defaults for them.
 */
export function requirePaidFlags<TOptions extends PaidFlagInput>(
  options: TOptions,
): asserts options is TOptions & PaidFlags {
  const bad = PAID_FLAG_NAMES.filter((name) => {
    const value = options?.[name];
    return typeof value !== 'number' || !Number.isFinite(value) || value < 0;
  });
  if (bad.length > 0) {
    throw new Error(
      `--paid requires finite non-negative values for: ${bad.join(', ')}`,
    );
  }
}

/** The parsed lines of `<out>/spend.jsonl`, or `[]` when it is absent. */
export function readLedger(out: string): LedgerLine[] {
  let text: string;
  try {
    text = readFileSync(join(out, LEDGER), 'utf8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line): LedgerLine => {
      const parsed: unknown = JSON.parse(line);
      if (!isLedgerLine(parsed)) {
        throw new Error(`${LEDGER} holds a malformed line: ${line}`);
      }
      return parsed;
    });
}

/**
 * Dollars a session is charged: the result event's `total_cost_usd` when it is a number, else
 * `perRun`.
 */
export function chargeFor(
  resultEvent: StreamEvent | null,
  perRun: number,
): number {
  const cost = resultEvent?.total_cost_usd;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : perRun;
}

/**
 * Runs `action` holding `<out>/.lock`, created with the `wx` flag and holding this pid. Throws
 * without calling `action` when the lock's pid is alive. Removes a lock whose pid is dead, then
 * proceeds. Removes its own lock when `action` settles.
 *
 */
export async function withLock<TResult>(
  out: string,
  action: () => Promise<TResult>,
): Promise<TResult> {
  mkdirSync(out, { recursive: true });
  const lockPath = join(out, LOCK);
  if (!tryCreateLock(lockPath)) {
    const holder = Number.parseInt(readFileSync(lockPath, 'utf8'), 10);
    if (Number.isInteger(holder) && isAlive(holder)) {
      throw new Error(`${lockPath} is held by running pid ${holder}`);
    }
    rmSync(lockPath, { force: true });
    if (!tryCreateLock(lockPath))
      throw new Error(`${lockPath} was taken by another run`);
  }
  try {
    return await action();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

/**
 * Starts each job in order while the ledger sum plus `perRun * (1 + margin)` is at most
 * `budget`, appending one ledger line per started job. Stops at the first job it refuses.
 */
export async function runMetered<TKey extends SessionKey>({
  out,
  budget,
  perRun,
  margin,
  jobs,
  start,
}: PaidFlags & {
  out: string;
  jobs: TKey[];
  start: (key: TKey) => Promise<StartedSession>;
}): Promise<{ started: LedgerLine[]; refused: TKey | null }> {
  mkdirSync(out, { recursive: true });
  let spent = readLedger(out).reduce((sum, line) => sum + line.costUsd, 0);
  const started: LedgerLine[] = [];
  for (const key of jobs) {
    if (spent + perRun * (1 + margin) > budget + SPEND_EPSILON)
      return { started, refused: key };
    const { sessionId, resultEvent } = await start(key);
    const line: LedgerLine = {
      ...key,
      sessionId,
      costUsd: chargeFor(resultEvent, perRun),
    };
    appendFileSync(join(out, LEDGER), `${JSON.stringify(line)}\n`);
    spent += line.costUsd;
    started.push(line);
  }
  return { started, refused: null };
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isLedgerLine(value: unknown): value is LedgerLine {
  return (
    typeof value === 'object' &&
    value !== null &&
    'costUsd' in value &&
    typeof value.costUsd === 'number' &&
    'sessionId' in value &&
    (typeof value.sessionId === 'string' || value.sessionId === null)
  );
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error, 'EPERM');
  }
}

/** Whether the lock was created. */
function tryCreateLock(lockPath: string): boolean {
  try {
    writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'EEXIST')) return false;
    throw error;
  }
}
