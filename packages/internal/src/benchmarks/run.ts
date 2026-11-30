#!/usr/bin/env node
/**
 * Measure how long houserules' code takes to run, on a build of a named commit.
 *
 * Command:
 *   node packages/internal/src/benchmarks/run.ts --suite <hooks|cli|scripts|all> --out <file>
 *     [--commit <rev>] [--smoke] [--runs <n>] [--warmup <n>]
 *   node packages/internal/src/benchmarks/run.ts --profile <suite/case> [--out <file>] [--commit <rev>]
 *     [--runs <n>] [--top <n>] [--interval <us>]
 *
 * Options:
 *   --suite   One suite name, or `all` (default `all`).
 *   --out     Path of the JSON result. Required.
 *   --commit  Revision to build and measure (default `HEAD`).
 *   --smoke   1 warmup run and 3 timed runs per case.
 *   --runs    Timed runs per case (default 20).
 *   --warmup  Untimed runs per case (default 3).
 *   --profile Profile one case id instead of timing, and print the top frames as JSON.
 *             `--out` becomes optional, `--runs` defaults to 5.
 *   --top     Frames to print under `--profile` (default 20).
 *   --interval  Profiler sampling interval in microseconds under `--profile` (default 100).
 *
 * Exit codes:
 *   0  every case ran and no case has the gate verdict `fail`.
 *   1  every case ran and at least one case has the gate verdict `fail`. The JSON is written.
 *   2  setup error: bad flags, a failed build, a fixture error, or a case that exited outside its
 *      `expectExit`. The message goes to stderr and no JSON is written.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ensureBuild } from '../lib/build.ts';
import { machineFacts } from './machine.ts';
import {
  GATE,
  gateVerdict,
  summarize,
  type GateVerdict,
  type Summary,
} from './stats.ts';
import { profileCase } from './profile.ts';
import { SUITES } from '../../benchmarks/suites/index.mjs';
import { measureCase, toBenchCases, type BenchCase } from './timing.ts';

/** What a suite's `cases` receives: the build under measurement and a scratch directory. */
interface CaseContext {
  root: string;
  repoDir: string;
  workDir: string;
}

type BuildContext = Omit<CaseContext, 'workDir'>;

interface SuiteModule {
  cases: (context: CaseContext) => object[] | Promise<object[]>;
}

type SuiteLoaders = Record<string, () => Promise<SuiteModule>>;

/** Options of a timing run. */
interface RunOptions {
  suite: string;
  out: string;
  commit: string;
  isSmoke: boolean;
  runs: number;
  warmup: number;
  profile?: undefined;
  top?: undefined;
}

/** Options of a `--profile` run. */
interface ProfileRunOptions {
  profile: string;
  out?: string | undefined;
  commit: string;
  isSmoke: boolean;
  runs: number;
  top: number;
  interval: number;
  suite?: undefined;
  warmup?: undefined;
}

/** Everything a run touches outside itself, replaceable by a test. */
interface Deps {
  ensureBuild: (
    rev: string,
    options: { repoDir: string },
  ) => { commit: string; root: string; cached: boolean };
  SUITES: SuiteLoaders;
  measureCase: (
    benchCase: BenchCase,
    settings: { warmup: number; runs: number },
  ) => { samplesMs: number[] };
  machineFacts: (commit: string) => unknown;
  profileCase: (
    benchCase: BenchCase,
    options: {
      id: string;
      build: { root: string; sha: string };
      runs: number;
      top: number;
      interval: number;
      profilesRoot?: string | undefined;
    },
  ) => unknown;
  repoDir: string;
  profilesRoot?: string | undefined;
  log: (line: string) => void;
}

interface MeasuredCase {
  id: string;
  suite: string;
  name: string;
  samplesMs: number[];
  stats: Summary;
  gate: GateVerdict;
}

const SCHEMA_VERSION = 1;
const ALL_SUITES = 'all';
const DEFAULT_COMMIT = 'HEAD';
const DEFAULT_RUNS = 20;
const DEFAULT_WARMUP = 3;
const PROFILE_RUNS = 5;
const PROFILE_TOP = 20;
const PROFILE_INTERVAL_MICROSECONDS = 100;
const SMOKE_RUNS = 3;
const SMOKE_WARMUP = 1;
const EXIT_OK = 0;
const EXIT_GATE_FAIL = 1;
const EXIT_SETUP_ERROR = 2;
const MODE = Object.freeze({ smoke: 'smoke', full: 'full' });
const VERDICT = Object.freeze({ fail: 'fail', pass: 'pass' });
const WORK_DIR_PREFIX = 'houserules-bench-work-';
const REPO_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);

const REAL_DEPS: Omit<Deps, 'repoDir' | 'log' | 'profilesRoot'> = {
  ensureBuild,
  SUITES,
  measureCase,
  machineFacts,
  profileCase,
};

/** A flag value that cannot be used. Reported as a setup error. */
class UsageError extends Error {}

function parseCount(text: string, flag: string, minimum: number): number {
  const count = Number(text);
  if (!Number.isInteger(count) || count < minimum) {
    throw new UsageError(
      `${flag} must be an integer of at least ${minimum}, got "${text}"`,
    );
  }
  return count;
}

function countOrDefault(
  text: string | undefined,
  flag: string,
  fallback: number,
): number {
  return text === undefined ? fallback : parseCount(text, flag, 1);
}

function resolveCount({
  text,
  flag,
  minimum,
  smokeDefault,
  fullDefault,
  isSmoke,
}: {
  text: string | undefined;
  flag: string;
  minimum: number;
  smokeDefault: number;
  fullDefault: number;
  isSmoke: boolean;
}): number {
  if (text !== undefined) return parseCount(text, flag, minimum);
  if (isSmoke) return smokeDefault;
  return fullDefault;
}

function parseRunArgs(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      suite: { type: 'string', default: ALL_SUITES },
      out: { type: 'string' },
      commit: { type: 'string', default: DEFAULT_COMMIT },
      smoke: { type: 'boolean', default: false },
      runs: { type: 'string' },
      warmup: { type: 'string' },
      profile: { type: 'string' },
      top: { type: 'string' },
      interval: { type: 'string' },
    },
    strict: true,
  });
  return values;
}

/**
 * Turn argv into run options. Throws UsageError on a missing `--out` or a bad value.
 */
export function parseOptions(argv: string[]): RunOptions | ProfileRunOptions {
  const values = parseRunArgs(argv);
  const isSmoke = values.smoke;
  if (values.profile !== undefined) {
    return {
      profile: values.profile,
      out: values.out,
      commit: values.commit,
      isSmoke,
      runs: countOrDefault(values.runs, '--runs', PROFILE_RUNS),
      top: countOrDefault(values.top, '--top', PROFILE_TOP),
      interval: countOrDefault(
        values.interval,
        '--interval',
        PROFILE_INTERVAL_MICROSECONDS,
      ),
    };
  }
  if (!values.out) throw new UsageError('--out is required');
  return {
    suite: values.suite,
    out: values.out,
    commit: values.commit,
    isSmoke,
    runs: resolveCount({
      text: values.runs,
      flag: '--runs',
      minimum: 1,
      smokeDefault: SMOKE_RUNS,
      fullDefault: DEFAULT_RUNS,
      isSmoke,
    }),
    warmup: resolveCount({
      text: values.warmup,
      flag: '--warmup',
      minimum: 0,
      smokeDefault: SMOKE_WARMUP,
      fullDefault: DEFAULT_WARMUP,
      isSmoke,
    }),
  };
}

function selectSuiteNames(suite: string, suites: SuiteLoaders): string[] {
  if (suite === ALL_SUITES) return Object.keys(suites);
  if (!Object.hasOwn(suites, suite)) {
    throw new UsageError(
      `unknown suite "${suite}", expected ${[...Object.keys(suites), ALL_SUITES].join(', ')}`,
    );
  }
  return [suite];
}

async function loadCases(
  suiteName: string,
  context: CaseContext,
  deps: Deps,
): Promise<BenchCase[]> {
  const load = deps.SUITES[suiteName];
  if (!load) throw new UsageError(`unknown suite "${suiteName}"`);
  const { cases } = await load();
  const loaded = await cases(context);
  return toBenchCases(loaded);
}

async function measureSuite(
  suiteName: string,
  context: BuildContext,
  settings: { warmup: number; runs: number },
  deps: Deps,
): Promise<MeasuredCase[]> {
  const workDir = mkdtempSync(join(tmpdir(), WORK_DIR_PREFIX));
  try {
    const benchCases = await loadCases(
      suiteName,
      { ...context, workDir },
      deps,
    );
    return benchCases.map((benchCase) => {
      const { samplesMs } = deps.measureCase(benchCase, settings);
      const stats = summarize(samplesMs);
      return {
        id: `${suiteName}/${benchCase.name}`,
        suite: suiteName,
        name: benchCase.name,
        samplesMs,
        stats,
        gate: gateVerdict(stats, GATE),
      };
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function allCaseIds(
  deps: Deps,
  context: BuildContext,
): Promise<string[]> {
  const ids: string[] = [];
  for (const suiteName of Object.keys(deps.SUITES)) {
    const workDir = mkdtempSync(join(tmpdir(), WORK_DIR_PREFIX));
    try {
      const benchCases = await loadCases(
        suiteName,
        { ...context, workDir },
        deps,
      );
      for (const benchCase of benchCases) {
        ids.push(`${suiteName}/${benchCase.name}`);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  return ids;
}

async function unknownCaseError(
  id: string,
  deps: Deps,
  context: BuildContext,
): Promise<UsageError> {
  const ids = await allCaseIds(deps, context);
  return new UsageError(
    `unknown case "${id}", expected one of ${ids.join(', ')}`,
  );
}

async function findProfileCase(
  id: string,
  context: BuildContext,
  workDir: string,
  deps: Deps,
): Promise<BenchCase> {
  const separator = id.indexOf('/');
  if (separator < 0) throw await unknownCaseError(id, deps, context);
  const suiteName = id.slice(0, separator);
  const caseName = id.slice(separator + 1);
  if (!Object.hasOwn(deps.SUITES, suiteName)) {
    throw await unknownCaseError(id, deps, context);
  }
  const benchCases = await loadCases(suiteName, { ...context, workDir }, deps);
  const benchCase = benchCases.find((entry) => entry.name === caseName);
  if (!benchCase) throw await unknownCaseError(id, deps, context);
  return benchCase;
}

/**
 * Profile one case, print the JSON, write it to `options.out` when given, and return the exit
 * code. Throws on any setup error.
 *
 * @returns the process exit code
 */
export async function runProfile(
  options: Omit<ProfileRunOptions, 'isSmoke'>,
  overrides: Partial<Deps> = {},
): Promise<number> {
  const deps: Deps = {
    ...REAL_DEPS,
    repoDir: REPO_DIR,
    log: console.log,
    ...overrides,
  };
  const build = deps.ensureBuild(options.commit, { repoDir: deps.repoDir });
  const context = { root: build.root, repoDir: deps.repoDir };
  const workDir = mkdtempSync(join(tmpdir(), WORK_DIR_PREFIX));
  try {
    const benchCase = await findProfileCase(
      options.profile,
      context,
      workDir,
      deps,
    );
    const result = deps.profileCase(benchCase, {
      id: options.profile,
      build: { root: build.root, sha: build.commit },
      runs: options.runs,
      top: options.top,
      interval: options.interval,
      profilesRoot: deps.profilesRoot,
    });
    const json = `${JSON.stringify(result, null, 2)}\n`;
    if (options.out) {
      mkdirSync(dirname(resolve(options.out)), { recursive: true });
      writeFileSync(options.out, json);
    }
    deps.log(json.trimEnd());
    return EXIT_OK;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function formatCaseLine(measured: MeasuredCase): string {
  const { id, stats, gate } = measured;
  return [
    id,
    `median ${stats.median.toFixed(1)}ms`,
    `p95 ${stats.p95.toFixed(1)}ms`,
    `relMad ${stats.relMad.toFixed(4)}`,
    gate,
  ].join('  ');
}

function buildResult({
  options,
  build,
  settings,
  cases,
  machine,
}: {
  options: RunOptions;
  build: { root: string; cached: boolean };
  settings: { warmup: number; runs: number };
  cases: MeasuredCase[];
  machine: unknown;
}) {
  const hasFailure = cases.some((measured) => measured.gate === VERDICT.fail);
  return {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    mode: options.isSmoke ? MODE.smoke : MODE.full,
    requested: options.commit,
    machine,
    build: { root: build.root, cached: build.cached },
    settings,
    gate: GATE,
    cases,
    verdict: hasFailure ? VERDICT.fail : VERDICT.pass,
  };
}

/**
 * Build the commit, measure the chosen suites, write the JSON, and return the exit code.
 * Throws on any setup error, and writes nothing in that case.
 *
 * @returns the process exit code
 */
export async function runBench(
  options: RunOptions,
  deps: Partial<Deps> = {},
): Promise<number> {
  const resolved: Deps = {
    ...REAL_DEPS,
    repoDir: REPO_DIR,
    log: console.log,
    ...deps,
  };
  const suiteNames = selectSuiteNames(options.suite, resolved.SUITES);
  const build = resolved.ensureBuild(options.commit, {
    repoDir: resolved.repoDir,
  });
  const settings = { warmup: options.warmup, runs: options.runs };
  const context = { root: build.root, repoDir: resolved.repoDir };
  const cases: MeasuredCase[] = [];
  for (const suiteName of suiteNames) {
    cases.push(...(await measureSuite(suiteName, context, settings, resolved)));
  }
  const result = buildResult({
    options,
    build,
    settings,
    cases,
    machine: resolved.machineFacts(build.commit),
  });
  mkdirSync(dirname(resolve(options.out)), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(result, null, 2)}\n`);
  for (const measured of cases) resolved.log(formatCaseLine(measured));
  return result.verdict === VERDICT.fail ? EXIT_GATE_FAIL : EXIT_OK;
}

async function main(): Promise<void> {
  try {
    const options = parseOptions(process.argv.slice(2));
    process.exitCode =
      options.profile === undefined
        ? await runBench(options)
        : await runProfile(options);
  } catch (error) {
    console.error(
      `bench: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = EXIT_SETUP_ERROR;
  }
}

const isRunDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isRunDirectly) await main();
