import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Install from the lockfile, build the workspace, then run the build's own dogfood, so the
 * build carries the `.claude/settings.json` and `.claude/scripts/hook-wiring.json` its own
 * installer writes. Each entry is `[command, args]`.
 */
export const BUILD_STEPS: readonly BuildStep[] = [
  ['pnpm', ['install', '--frozen-lockfile']],
  ['pnpm', ['build']],
  ['pnpm', ['dogfood']],
];

const MARKER = '.bench-build.json';
const WORKTREES = '.worktrees';
const LOCK_SUFFIX = '.lock';
const LOCK_OWNER = 'pid';
const LOCK_POLL_MS = 1000;

/** A build step: the command, then its arguments. */
export type BuildStep = readonly [command: string, args: readonly string[]];

/** A finished build: the commit it built and the directory holding the built tree. */
interface BuildLocation {
  commit: string;
  root: string;
}

/** The completion marker a finished build writes at its root. */
interface BuildMarker {
  commit: string;
  finishedAt: string;
}

/** Where builds live. `cacheDir` defaults to {@link defaultCacheDir} of `repoDir`. */
interface CacheOptions {
  repoDir: string;
  cacheDir?: string | undefined;
}

/** {@link CacheOptions}, plus the steps a cache miss runs, which default to {@link BUILD_STEPS}. */
interface BuildOptions extends CacheOptions {
  steps?: readonly BuildStep[] | undefined;
}

interface StepFailure {
  step: string;
  result: SpawnSyncReturns<Buffer>;
}

/**
 * Default build cache: `<repoDir>/node_modules/.cache/houserules-bench/builds`. It sits inside
 * the repository, already gitignored, so a wireit script can declare the build markers as inputs.
 */
export function defaultCacheDir(repoDir: string): string {
  return join(repoDir, 'node_modules', '.cache', 'houserules-bench', 'builds');
}

/**
 * Look up a finished build of `rev` in `cacheDir` without building. Throws when `rev` names
 * no commit. Never runs a step, adds a worktree, or writes under `cacheDir`.
 */
export function findBuild(
  rev: string,
  { repoDir, cacheDir = defaultCacheDir(repoDir) }: CacheOptions,
): BuildLocation | null {
  const commit = resolveCommit(repoDir, rev);
  const root = join(cacheDir, commit);
  return existsSync(join(root, MARKER)) ? { commit, root } : null;
}

/**
 * The finished build in `cacheDir` whose marker records the latest `finishedAt`, or null when
 * none has finished. Reads only the markers, so the choice is a function of the files a wireit
 * script can declare as inputs. Never builds or writes.
 */
export function findNewestBuild({
  cacheDir,
}: {
  cacheDir: string;
}): BuildLocation | null {
  if (!existsSync(cacheDir)) return null;
  const finished = readdirSync(cacheDir)
    .map((name) => ({ name, marker: readMarker(join(cacheDir, name)) }))
    .filter(
      (entry): entry is { name: string; marker: BuildMarker } =>
        entry.marker !== null,
    )
    .sort((left, right) =>
      right.marker.finishedAt.localeCompare(left.marker.finishedAt),
    );
  const newest = finished[0];
  if (!newest) return null;
  return { commit: newest.marker.commit, root: join(cacheDir, newest.name) };
}

/**
 * Build `rev` of `repoDir` in a git worktree under `cacheDir` and keep the built tree at
 * `<cacheDir>/<sha>`. A cache hit needs the completion marker and runs no step. Concurrent
 * callers for one sha share a lock, so one builds and the rest wait and reuse its build.
 * Throws an Error naming the failed step, with the cause attached, and leaves no worktree behind.
 */
export function ensureBuild(
  rev: string,
  {
    repoDir,
    cacheDir = defaultCacheDir(repoDir),
    steps = BUILD_STEPS,
  }: BuildOptions,
): BuildLocation & { cached: boolean } {
  const found = findBuild(rev, { repoDir, cacheDir });
  if (found) return { ...found, cached: true };
  const commit = resolveCommit(repoDir, rev);
  mkdirSync(cacheDir, { recursive: true });
  const lockDir = join(cacheDir, `${commit}${LOCK_SUFFIX}`);
  acquireLock(lockDir);
  try {
    const builtMeanwhile = findBuild(commit, { repoDir, cacheDir });
    if (builtMeanwhile) return { ...builtMeanwhile, cached: true };
    buildUnlocked({ repoDir, cacheDir, steps, commit });
    return { commit, root: join(cacheDir, commit), cached: false };
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * The build the bench tests run against: the newest finished build in `cacheDir`, or, when none
 * has finished, a fresh build of `rev`. Never returns null, so a missing build is a build or a
 * thrown step failure, never a skipped test.
 */
export function ensureNewestBuild(
  rev: string,
  {
    repoDir,
    cacheDir = defaultCacheDir(repoDir),
    steps = BUILD_STEPS,
  }: BuildOptions,
): BuildLocation {
  const newest = findNewestBuild({ cacheDir });
  if (newest) return newest;
  const { commit, root } = ensureBuild(rev, { repoDir, cacheDir, steps });
  return { commit, root };
}

function tryGit(
  repoDir: string,
  args: readonly string[],
): SpawnSyncReturns<string> {
  return spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
}

function git(
  repoDir: string,
  args: readonly string[],
): SpawnSyncReturns<string> {
  const result = tryGit(repoDir, args);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${result.stderr || result.error?.message}`,
    );
  }
  return result;
}

function removeWorktree(repoDir: string, worktree: string): void {
  const removed = tryGit(repoDir, ['worktree', 'remove', '--force', worktree]);
  if (removed.status !== 0) {
    rmSync(worktree, { recursive: true, force: true });
    tryGit(repoDir, ['worktree', 'prune']);
  }
}

function describeStepFailure(result: SpawnSyncReturns<Buffer>): string {
  if (result.error) return result.error.message;
  if (result.signal) return `signal ${result.signal}`;
  return `exit ${result.status}`;
}

/** Runs each step in `worktree`. Returns the first failure as `{ step, result }`, or null. */
function runBuildSteps(
  worktree: string,
  steps: readonly BuildStep[],
): StepFailure | null {
  for (const [command, args] of steps) {
    const result = spawnSync(command, args, {
      cwd: worktree,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    if (result.status !== 0) {
      return { step: [command, ...args].join(' '), result };
    }
  }
  return null;
}

function resolveCommit(repoDir: string, rev: string): string {
  return git(repoDir, [
    'rev-parse',
    '--verify',
    `${rev}^{commit}`,
  ]).stdout.trim();
}

function sleep(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error, 'EPERM');
  }
}

/** True when the lock names a holder that has exited. A lock with no owner file yet is live. */
function isLockAbandoned(lockDir: string): boolean {
  const ownerFile = join(lockDir, LOCK_OWNER);
  if (!existsSync(ownerFile)) return false;
  const pid = Number(readFileSync(ownerFile, 'utf8'));
  return Number.isInteger(pid) && !isProcessAlive(pid);
}

/** Blocks until this process holds `lockDir`. A lock whose holder has exited is taken over. */
function acquireLock(lockDir: string): void {
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, LOCK_OWNER), String(process.pid));
      return;
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) throw error;
    }
    if (isLockAbandoned(lockDir))
      rmSync(lockDir, { recursive: true, force: true });
    else sleep(LOCK_POLL_MS);
  }
}

function isBuildMarker(value: unknown): value is BuildMarker {
  return (
    typeof value === 'object' &&
    value !== null &&
    'commit' in value &&
    typeof value.commit === 'string' &&
    'finishedAt' in value &&
    typeof value.finishedAt === 'string'
  );
}

/** The marker at `root`, or null when it is missing, unparsable, or not a marker's shape. */
function readMarker(root: string): BuildMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(root, MARKER), 'utf8'));
  } catch {
    return null;
  }
  return isBuildMarker(parsed) ? parsed : null;
}

function buildUnlocked({
  repoDir,
  cacheDir,
  steps,
  commit,
}: {
  repoDir: string;
  cacheDir: string;
  steps: readonly BuildStep[];
  commit: string;
}): void {
  const root = join(cacheDir, commit);
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });

  // Under the cache dir, not the OS temp dir, so the rename below never crosses a filesystem.
  const worktree = join(cacheDir, WORKTREES, `wt-${commit}-${process.pid}`);
  mkdirSync(join(cacheDir, WORKTREES), { recursive: true });
  git(repoDir, ['worktree', 'add', '--detach', worktree, commit]);

  const failure = runBuildSteps(worktree, steps);
  if (failure) {
    removeWorktree(repoDir, worktree);
    const why = describeStepFailure(failure.result);
    throw new Error(`build step "${failure.step}" failed (${why})`, {
      cause: failure.result.error ?? new Error(why),
    });
  }

  renameSync(worktree, root);
  git(repoDir, ['worktree', 'prune']);
  writeFileSync(
    join(root, MARKER),
    JSON.stringify({ commit, finishedAt: new Date().toISOString() }),
  );
}
