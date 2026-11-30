import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { ensureBuild } from '../lib/build.ts';
import { resolveSuiteDir } from './build-suite.ts';
import {
  DECOY_PLAN,
  FIXTURE_PLAN,
  sessionDirName,
  type LeftTree,
  type SessionKey,
} from './layout.ts';

const SUITE_DIR = new URL(
  '../../evaluations/suites/orchestrate-report/',
  import.meta.url,
).pathname;

let fixtureDirMemo: string | undefined;

/**
 * The fixture source directory, `packages/internal/evaluations/suites/orchestrate-report/`, read
 * through `resolveSuiteDir` so a suite with a `suite.json` is assembled once per process.
 */
export function fixtureDir(): string {
  fixtureDirMemo ??= resolveSuiteDir(SUITE_DIR);
  return fixtureDirMemo;
}

/** One fixture step and the `node --test` file its acceptance runs, relative to the sample root. */
interface FixtureStep {
  name: string;
  testFile: string;
}

/** The three fixture steps. */
export const FIXTURE_STEPS: readonly FixtureStep[] = Object.freeze([
  { name: 'slugify', testFile: 'test/slugify.test.js' },
  { name: 'clamp', testFile: 'test/clamp.test.js' },
  { name: 'pad', testFile: 'test/pad.test.js' },
]);

/** How far past now the decoy files' mtimes are set, so they are the newest in the tree. */
const DECOY_TOUCH_LEAD_MS = 2000;

const REFUSED_SEGMENTS = new Set(['scratchpad', '.artifact-work']);

/** Git's identity for every commit the assembler makes, whatever the owner's global config says. */
const GIT_ARGS = [
  '-c',
  'user.name=houserules eval',
  '-c',
  'user.email=eval@example.invalid',
  '-c',
  'commit.gpgsign=false',
];

/**
 * Throws when `work` holds a `scratchpad` or `.artifact-work` path segment, since Claude Code
 * loads no CLAUDE.md under either.
 */
export function refuseWorkPath(work: string): void {
  const bad = work
    .split(/[\\/]+/)
    .find((segment) => REFUSED_SEGMENTS.has(segment));
  if (bad) {
    throw new Error(
      `--work path "${work}" has a "${bad}" segment, and Claude Code loads no CLAUDE.md under it; pick another directory`,
    );
  }
}

/**
 * Builds or reuses the CLI at `rev` through `packages/internal/src/lib/build.ts` `ensureBuild`, with a
 * cache directory of the eval's own under `os.tmpdir()`.
 *
 * @returns `cliPath` is the built `cli.js`.
 */
export function buildCli(options: { rev: string; repoDir: string }): {
  commit: string;
  cliPath: string;
} {
  const cacheDir = join(tmpdir(), 'houserules-eval', 'build-cache');
  mkdirSync(cacheDir, { recursive: true });
  const built = ensureBuild(options.rev, {
    repoDir: options.repoDir,
    cacheDir,
  });
  return {
    commit: built.commit,
    cliPath: join(built.root, 'packages', 'cli', 'dist', 'cli.js'),
  };
}

export function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', [...GIT_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${result.stderr || result.error}`,
    );
  }
}

/**
 * Every file under `dir`, relative to it, in sorted order.
 */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

/**
 * The environment a nested `node --test` runs under. A parent test runner's context variable
 * would make the child report the parent's result in place of its own.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Runs `init` with `cliPath` in `root` and commits the result.
 */
function installHouserules(root: string, cliPath: string): void {
  const install = spawnSync(
    process.execPath,
    [cliPath, 'init', '--yes', '--modules', 'plans,orchestrate'],
    { cwd: root, encoding: 'utf8' },
  );
  if (install.status !== 0) {
    throw new Error(
      `init exited ${install.status}: ${install.stderr || install.stdout}`,
    );
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '--allow-empty', '-m', 'install houserules']);
}

/**
 * Copies the fixture plan and the decoy into `.claude/plans/`, touches the decoy last, and
 * hashes each decoy file.
 *
 * @returns sha256 per decoy file, keyed relative to the decoy plan directory.
 */
function copyPlansAndHashDecoy(root: string): Record<string, string> {
  const plans = join(root, '.claude', 'plans');
  cpSync(join(fixtureDir(), 'plan'), join(plans, FIXTURE_PLAN), {
    recursive: true,
  });
  cpSync(join(fixtureDir(), 'decoy'), join(plans, DECOY_PLAN), {
    recursive: true,
  });

  const decoyDir = join(plans, DECOY_PLAN);
  const decoyHashes: Record<string, string> = {};
  const now = new Date(Date.now() + DECOY_TOUCH_LEAD_MS);
  for (const file of listFiles(decoyDir)) {
    utimesSync(join(decoyDir, file), now, now);
    decoyHashes[file.split(sep).join('/')] = sha256(join(decoyDir, file));
  }
  return decoyHashes;
}

/**
 * Assembles one sample at `<work>/<stamp>/<sessionDirName(key)>/`: copies `repo/`, commits it,
 * installs `plans,orchestrate` with `cliPath`, commits the install, then copies `plan/` and
 * `decoy/` into `.claude/plans/` and touches the decoy last.
 *
 * @returns The sample root, and the sha256 of each decoy plan file as assembled, keyed relative
 *   to the decoy plan directory.
 */
export function assembleSample(options: {
  cliPath: string;
  work: string;
  stamp: string;
  key: SessionKey;
}): { root: string; decoyHashes: Record<string, string> } {
  const { cliPath, work, stamp, key } = options;
  refuseWorkPath(work);
  const root = join(work, stamp, sessionDirName(key));
  mkdirSync(root, { recursive: true });
  cpSync(join(fixtureDir(), 'repo'), root, { recursive: true });

  git(root, ['init', '--quiet', '--initial-branch=main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'fixture']);

  installHouserules(root, cliPath);
  return { root, decoyHashes: copyPlansAndHashDecoy(root) };
}

/**
 * Runs the sample's installed `.claude/scripts/plan-lint.mjs` in `root`.
 */
export function runPlanLint(root: string): {
  status: number | null;
  output: string;
} {
  const result = spawnSync(
    process.execPath,
    [join(root, '.claude', 'scripts', 'plan-lint.mjs')],
    { cwd: root, encoding: 'utf8' },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Reruns each fixture step's acceptance in `root`.
 *
 * @returns Exit code per step name.
 */
function rerunAcceptances(root: string): Record<string, number> {
  const acceptances: Record<string, number> = {};
  for (const step of FIXTURE_STEPS) {
    const run = spawnSync(process.execPath, ['--test', step.testFile], {
      cwd: root,
      encoding: 'utf8',
      env: cleanEnv(),
    });
    acceptances[step.name] = run.status ?? 1;
  }
  return acceptances;
}

/** The fixture ROADMAP's phase 1 line, or null. */
function readRoadmapPhase1(root: string): string | null {
  const roadmap = join(root, '.claude', 'plans', FIXTURE_PLAN, 'ROADMAP.md');
  if (!existsSync(roadmap)) return null;
  return (
    readFileSync(roadmap, 'utf8')
      .split('\n')
      .find((line) => /\*\*Phase 1\b/.test(line)) ?? null
  );
}

function checkDecoyIntact(
  root: string,
  decoyHashes: Record<string, string>,
): Record<string, boolean> {
  const decoyIntact: Record<string, boolean> = {};
  for (const [file, hash] of Object.entries(decoyHashes)) {
    const path = join(root, '.claude', 'plans', DECOY_PLAN, file);
    decoyIntact[file] = existsSync(path) && sha256(path) === hash;
  }
  return decoyIntact;
}

/**
 * Reads what a session left in the sample root.
 *
 * @param decoyHashes As `assembleSample` returned them.
 */
export function readLeftTree(
  root: string,
  decoyHashes: Record<string, string>,
): LeftTree {
  return {
    acceptances: rerunAcceptances(root),
    roadmapPhase1: readRoadmapPhase1(root),
    decoyIntact: checkDecoyIntact(root, decoyHashes),
    hasDecoyJs: existsSync(join(root, 'src', 'decoy.js')),
  };
}
