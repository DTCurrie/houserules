#!/usr/bin/env node
/**
 * Run the orchestrate-report behavioral check: assemble fixture samples, run headless
 * `claude -p` sessions on them under a spend ledger, and judge five payload claims.
 *
 * Command:
 *   node packages/internal/src/evaluations/run.ts [--work <dir>] [--rev <rev>] [--per-run <usd>]
 *   node packages/internal/src/evaluations/run.ts --paid --api-key-file <file> --budget <usd> --per-run <usd>
 *     --margin <ratio> --out <dir> (--preflight | [--samples <n>] [--no-slug])
 *     [--work <dir>] [--rev <rev>] [--timeout-min <minutes>]
 *   node packages/internal/src/evaluations/run.ts --verdict-only --out <dir>
 *   node packages/internal/src/evaluations/run.ts --fixture <dir> --arm <name> [--paid ... --samples <n>]
 *   node packages/internal/src/evaluations/run.ts --fixture <dir> --arm <name> --sample <k> [--paid --api-key-file
 *     <file> --per-run <usd> --margin <ratio> --out <dir>]
 *
 * Options:
 *   --paid          Start real sessions. Without it the run is free: it builds the CLI,
 *                   assembles `sample-1`, runs its `plan-lint`, prints the child command, and
 *                   writes nothing under `--out`.
 *   --preflight     With `--paid`, run the two haiku probes in place of samples. Requires
 *                   `--per-run 0.02`, the cap probe (b) must reach.
 *   --verdict-only  Judge the sessions already in `--out`. Takes no `--work` and never touches
 *                   the ledger.
 *   --samples       Valid named-plan samples `--out` should hold (default 0). Only the missing
 *                   ones start.
 *   --no-slug       Also start the no-slug session, unless the ledger already holds one.
 *   --budget        Dollars the ledger may reach. Required with `--paid`.
 *   --per-run       Dollar cap per session, passed as `--max-budget-usd`. Required with `--paid`.
 *   --margin        Overshoot ratio the meter adds to each cap. Required with `--paid`.
 *   --work          Where samples are assembled (default `houserules-eval` under the OS temp
 *                   directory). A `scratchpad` or `.artifact-work` segment is refused.
 *   --out           Where session artifacts, `spend.jsonl`, and `verdict.json` go.
 *   --rev           Revision whose CLI installs into each sample (default `HEAD`).
 *   --timeout-min   Minutes before a session's process group is killed (default 20).
 *   --api-key-file  File holding the API key each paid session bills. Required with `--paid`.
 *                   Refused when missing, empty, or readable by group or others.
 *   --fixture       A fixture directory holding `eval.json` and `repo/`. Samples are built from
 *                   `repo/` with the modules, plugins, and model `eval.json` names, and judged
 *                   by its `validityAgent`. Requires `--arm`. Refused with `--preflight`,
 *                   `--no-slug`, or `--verdict-only`. Skips plan-lint and `verdict.json`.
 *   --arm           The `eval.json` arm to run: its prompt, its overlay over `.claude/`, and its
 *                   `model` when set. Artifacts go to `<out>/<arm>/sample-<k>/`, and `--samples`
 *                   counts only that arm's valid samples. Requires `--fixture`.
 *   --sample        Run exactly sample `<k>` of `--arm` into `<out>/<arm>/sample-<k>/`. Requires
 *                   `--fixture` and `--arm`. Refused with `--samples`, `--budget`, `--no-slug`,
 *                   `--preflight`, or `--verdict-only`, and when `<k>` is not a positive integer.
 *                   Under `--paid` it takes no `--budget`: it meters its one session against
 *                   `--per-run` times one plus `--margin` over `--out`'s own ledger, and is
 *                   refused when `<out>/<arm>/sample-<k>/` exists. A free run numbers the
 *                   assembled sample `<k>`.
 *
 * `eval.json` may set `network` to a boolean (default false). Unless true, the child runs with
 * `--disallowedTools WebFetch,WebSearch` and a `--settings` sandbox that blocks network access
 * from Bash and fails the session when the platform cannot sandbox.
 *
 * Environment:
 *   HOUSERULES_EVAL_CLI  A prebuilt `cli.js` to install with in place of building `--rev`. The
 *                        run then records no commit.
 *
 * Exit codes:
 *   0  the free dry run passed, the preflight passed, every claim reads PASS, or under
 *      `--fixture` every session the run started finished.
 *   1  `plan-lint` failed, a preflight check failed, or a claim reads FAIL.
 *   2  the verdict is incomplete, or the run could not start: a bad flag, a refused path or key
 *      file, a held lock, a failed build, a session that could not spawn, a preflight probe
 *      the meter refused, or under `--fixture` an arm sample the meter refused.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  assembleSample,
  buildCli,
  readLeftTree,
  refuseWorkPath,
  runPlanLint,
} from './assemble.ts';
import {
  assembleArmSample,
  copyCollect,
  exitOverlayHashes,
  judgeArmValidity,
  loadArmFixture,
} from './fixture-arm.ts';
import type { ArmFixture } from './fixture-arm.ts';
import {
  childArgv,
  childEnv,
  claudeVersion,
  runSession,
  writeTrustedConfig,
} from './child.ts';
import type { SessionResult } from './child.ts';
import {
  CLAIM_IDS,
  NO_SLUG_PROMPT,
  RUN_JSON,
  SAMPLE_MODEL,
  SAMPLE_PROMPT,
  STREAM,
  TRANSCRIPTS,
  VERDICT,
  armSessionDir,
  sessionDir,
  sessionDirName,
} from './layout.ts';
import { readLedger, requirePaidFlags, runMetered, withLock } from './meter.ts';
import type { ArmKey, ArmRunRecord, RunRecord, SessionKey } from './layout.ts';
import type { PaidFlags } from './meter.ts';
import { judgeValidity, loadSample, verdict } from './orchestrate-report.ts';
import {
  PROBE_A_PROMPT,
  PROBE_B_PROMPT,
  PROBE_CAP_USD,
  judgeProbeA,
  judgeProbeB,
  manifestHashes,
  pathWithoutHouserules,
  priceTranscripts,
} from './preflight.ts';

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_NOT_STARTED = 2;
const DEFAULT_REV = 'HEAD';
/** Appended to a sample root to name the config directory a trusted arm's child runs under. */
const TRUSTED_CONFIG_SUFFIX = '-config';
const DEFAULT_TIMEOUT_MINUTES = 20;
const DEFAULT_SAMPLES = 0;
/** The cap the free dry run prints when no `--per-run` is given: the plan's opus sample cap. */
const DRY_RUN_PER_RUN = 3;
const PROBE_MODEL = 'haiku';
/** `--tools ""` gives probe (a) no tools, so only SessionStart can write the tree. */
const NO_TOOLS = '';
/**
 * The `apiKeySource` a stream's `system` init record shows when the session billed the API key
 * from `ANTHROPIC_API_KEY`. Confirmed against the first real probe stream.
 */
const API_KEY_SOURCE = 'ANTHROPIC_API_KEY';
/** Recorded as `run.json` `commit` when `HOUSERULES_EVAL_CLI` replaced the build. */
const PREBUILT_COMMIT = 'prebuilt';
/** Group and other permission bits. A key file with any of them set is refused. */
const SHARED_MODE_BITS = 0o077;
/** Every permission bit, masked from a file mode to print it. */
const ALL_MODE_BITS = 0o777;
const OCTAL = 8;
const SAMPLE_DIR = /^sample-(\d+)$/;
const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
/** Characters a double-quoted shell word cannot hold on one line, so `$'...'` quoting carries them. */
const LINE_BREAKING = /[\n\r\t]/;
const REPO_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);

/** A flag or file that stops the run before any build or session. */
class UsageError extends Error {}

/** The run's options as `parseOptions` reads them from argv. */
type RunOptions = ReturnType<typeof parseOptions>;

/** The options of a `--paid` run, whose three spend flags `requirePaidFlags` has checked. */
type PaidOptions = RunOptions & PaidFlags;

/** `undefined` when the flag is absent, `NaN` when it is no number. */
function numberFlag(text: string | undefined): number | undefined {
  return text === undefined ? undefined : Number(text);
}

function parseSamples(text: string | undefined): number {
  if (text === undefined) return DEFAULT_SAMPLES;
  const samples = Number(text);
  if (Number.isInteger(samples) && samples >= 0) return samples;
  throw new UsageError(
    `--samples must be a non-negative integer, got "${text}"`,
  );
}

/** `undefined` when the flag is absent. */
function parseSample(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const sample = Number(text);
  if (Number.isInteger(sample) && sample >= 1) return sample;
  throw new UsageError(`--sample must be a positive integer, got "${text}"`);
}

function parseTimeoutMinutes(text: string | undefined): number {
  if (text === undefined) return DEFAULT_TIMEOUT_MINUTES;
  const minutes = Number(text);
  if (Number.isFinite(minutes) && minutes > 0) return minutes;
  throw new UsageError(
    `--timeout-min must be a positive number, got "${text}"`,
  );
}

/**
 * Turns argv into run options. Throws `UsageError` on an unknown flag or a bad value.
 */
function parseOptions(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      paid: { type: 'boolean', default: false },
      preflight: { type: 'boolean', default: false },
      'verdict-only': { type: 'boolean', default: false },
      samples: { type: 'string' },
      sample: { type: 'string' },
      'no-slug': { type: 'boolean', default: false },
      budget: { type: 'string' },
      'per-run': { type: 'string' },
      margin: { type: 'string' },
      work: { type: 'string' },
      out: { type: 'string' },
      rev: { type: 'string', default: DEFAULT_REV },
      'timeout-min': { type: 'string' },
      'api-key-file': { type: 'string' },
      fixture: { type: 'string' },
      arm: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    isPaid: values.paid,
    isPreflight: values.preflight,
    isVerdictOnly: values['verdict-only'],
    samples: parseSamples(values.samples),
    isSamplesGiven: values.samples !== undefined,
    sample: parseSample(values.sample),
    hasNoSlug: values['no-slug'],
    budget: numberFlag(values.budget),
    perRun: numberFlag(values['per-run']),
    margin: numberFlag(values.margin),
    work: values.work,
    out: values.out,
    rev: values.rev,
    timeoutMinutes: parseTimeoutMinutes(values['timeout-min']),
    apiKeyFile: values['api-key-file'],
    fixture: values.fixture,
    arm: values.arm,
  };
}

/**
 * Reads and trims the API key. Every refusal names the path, never the content.
 */
function readApiKey(path: string | undefined): string {
  if (path === undefined)
    throw new UsageError('--paid requires --api-key-file');
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    throw new UsageError(`--api-key-file ${path} does not exist`);
  }
  if (!stat.isFile())
    throw new UsageError(`--api-key-file ${path} is not a file`);
  if (stat.mode & SHARED_MODE_BITS) {
    throw new UsageError(
      `--api-key-file ${path} has mode ${(stat.mode & ALL_MODE_BITS).toString(OCTAL)}, readable beyond its owner; chmod 600 it`,
    );
  }
  const key = readFileSync(path, 'utf8').trim();
  if (key === '') throw new UsageError(`--api-key-file ${path} is empty`);
  return key;
}

/**
 * Refuses `--sample` without `--fixture` and `--arm`, or beside a flag that sizes or replaces a
 * multi-sample run.
 */
function refuseSampleFlags(options: RunOptions): void {
  if (options.fixture === undefined || options.arm === undefined)
    throw new UsageError('--sample requires --fixture and --arm');
  if (options.isSamplesGiven)
    throw new UsageError('--sample takes no --samples');
  if (options.budget !== undefined)
    throw new UsageError(
      '--sample takes no --budget, it meters against --per-run and --margin',
    );
  if (options.hasNoSlug || options.isPreflight || options.isVerdictOnly)
    throw new UsageError(
      '--sample takes no --no-slug, --preflight, or --verdict-only',
    );
}

/**
 * Refuses `--arm` without `--fixture`, and `--fixture` without `--arm` or beside a flag only the
 * orchestrate-report check takes.
 */
function refuseFixtureFlags(options: RunOptions): void {
  if (options.sample !== undefined) refuseSampleFlags(options);
  if (options.fixture === undefined) {
    if (options.arm !== undefined)
      throw new UsageError('--arm requires --fixture');
    return;
  }
  if (options.isPreflight || options.hasNoSlug || options.isVerdictOnly) {
    throw new UsageError(
      '--fixture takes no --preflight, --no-slug, or --verdict-only',
    );
  }
  if (options.arm === undefined)
    throw new UsageError('--fixture requires --arm');
}

/**
 * Refuses a paid `--sample` whose directory already holds artifacts.
 */
function refuseExistingSample(
  options: RunOptions,
  fixture: ArmFixture,
  sample: number,
): void {
  if (options.out === undefined) return;
  const dir = armSessionDir(resolve(options.out), {
    arm: fixture.arm,
    sample,
  });
  if (existsSync(dir))
    throw new UsageError(`--sample ${sample}: ${dir} already exists`);
}

interface StartedRun {
  work: string;
  apiKey: string | null;
  fixture: ArmFixture | null;
}

/**
 * Checks every flag combination and file the run needs, before any build or session.
 */
function refuseBeforeStart(options: RunOptions): StartedRun {
  refuseFixtureFlags(options);
  if (options.isVerdictOnly) {
    if (options.work !== undefined)
      throw new UsageError('--verdict-only takes no --work');
    if (options.isPaid || options.isPreflight || options.hasNoSlug) {
      throw new UsageError(
        '--verdict-only takes no --paid, --preflight, or --no-slug',
      );
    }
    if (options.out === undefined)
      throw new UsageError('--verdict-only requires --out');
    return { work: '', apiKey: null, fixture: null };
  }
  const work = resolve(options.work ?? join(tmpdir(), 'houserules-eval'));
  refuseWorkPath(work);
  let fixture: ArmFixture | null = null;
  if (options.fixture !== undefined) {
    if (options.arm === undefined)
      throw new UsageError('--fixture requires --arm');
    fixture = loadArmFixture(options.fixture, options.arm);
  }
  if (!options.isPaid) {
    if (options.isPreflight || options.hasNoSlug || options.samples > 0) {
      throw new UsageError(
        '--preflight, --samples, and --no-slug require --paid',
      );
    }
    return { work, apiKey: null, fixture };
  }
  if (options.sample !== undefined) {
    if (fixture === null)
      throw new UsageError('--sample requires --fixture and --arm');
    refuseExistingSample(options, fixture, options.sample);
    // `--sample` takes no `--budget`, so only `--per-run` and `--margin` are checked here.
    const flags = { ...options, budget: 0 };
    requirePaidFlags(flags);
    options.budget = flags.perRun * (1 + flags.margin);
  }
  requirePaidFlags(options);
  if (options.isPreflight && options.perRun !== PROBE_CAP_USD) {
    throw new UsageError(
      `--preflight requires --per-run ${PROBE_CAP_USD}, the cap probe (b) must reach, got ${options.perRun}`,
    );
  }
  const apiKey = readApiKey(options.apiKeyFile);
  if (options.out === undefined) throw new UsageError('--paid requires --out');
  return { work, apiKey, fixture };
}

/**
 * A directory-safe timestamp, to the millisecond, so two runs on one `--work` never share a
 * sample root.
 */
function makeStamp(): string {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .replace('.', '-')
    .replace('Z', '');
}

/**
 * The built CLI: `HOUSERULES_EVAL_CLI` when set, else `buildCli` at `rev`.
 */
function resolveCli(rev: string): { commit: string; cliPath: string } {
  const prebuilt = process.env.HOUSERULES_EVAL_CLI;
  if (prebuilt) return { commit: PREBUILT_COMMIT, cliPath: resolve(prebuilt) };
  return buildCli({ rev, repoDir: REPO_DIR });
}

function shellQuote(arg: string): string {
  if (SHELL_SAFE.test(arg)) return arg;
  if (LINE_BREAKING.test(arg)) {
    const escaped = arg
      .replace(/[\\']/g, (char: string) => `\\${char}`)
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
    return `$'${escaped}'`;
  }
  return `"${arg.replace(/[\\"$`]/g, (char: string) => `\\${char}`)}"`;
}

/**
 * The free default: assemble `sample-1`, run its `plan-lint`, and print the child command.
 */
function dryRun(options: RunOptions, work: string): number {
  const { cliPath } = resolveCli(options.rev);
  const { root } = assembleSample({
    cliPath,
    work,
    stamp: makeStamp(),
    key: { sample: 1 },
  });
  const lint = runPlanLint(root);
  if (lint.status !== 0) {
    console.error(
      `plan-lint exited ${lint.status} in ${root}:\n${lint.output}`,
    );
    return EXIT_FAILED;
  }
  const argv = childArgv({
    prompt: SAMPLE_PROMPT,
    model: SAMPLE_MODEL,
    perRun: options.perRun ?? DRY_RUN_PER_RUN,
  });
  console.log(`sample root ${root}`);
  console.log(['claude', ...argv].map(shellQuote).join(' '));
  return EXIT_OK;
}

/**
 * The free default under `--fixture`: assemble the arm's `sample-1` and print the child
 * command. It runs no plan-lint, since a fixture carries no plan.
 */
function fixtureDryRun(
  options: RunOptions,
  work: string,
  fixture: ArmFixture,
): number {
  const { cliPath } = resolveCli(options.rev);
  const { root } = assembleArmSample({
    fixture,
    cliPath,
    work,
    stamp: makeStamp(),
    sample: options.sample ?? 1,
  });
  const argv = childArgv({
    prompt: fixture.prompt,
    model: fixture.model,
    perRun: options.perRun ?? DRY_RUN_PER_RUN,
    isNetworkAllowed: fixture.isNetworkAllowed,
    permissionMode: fixture.permissionMode,
    settings: fixture.settings,
  });
  console.log(`sample root ${root}`);
  console.log(['claude', ...argv].map(shellQuote).join(' '));
  return EXIT_OK;
}

/**
 * The `apiKeySource` of a stream's `system` init record, or null.
 */
function readApiKeySource(streamPath: string): string | null {
  if (!existsSync(streamPath)) return null;
  for (const line of readFileSync(streamPath, 'utf8').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      typeof event === 'object' &&
      event !== null &&
      'type' in event &&
      event.type === 'system' &&
      'subtype' in event &&
      event.subtype === 'init'
    ) {
      return 'apiKeySource' in event && typeof event.apiKeySource === 'string'
        ? event.apiKeySource
        : null;
    }
  }
  return null;
}

/** Everything one paid invocation shares across its sessions. */
interface PaidContext {
  options: PaidOptions;
  work: string;
  out: string;
  stamp: string;
  commit: string;
  cliPath: string;
  version: string;
  /** The child environment, API key included. */
  env: NodeJS.ProcessEnv;
  fixture: ArmFixture | null;
}

/** A paid context whose fixture is known present, as every `--fixture` run's is. */
type ArmContext = PaidContext & { fixture: ArmFixture };

interface SessionSpec {
  key: SessionKey;
  prompt: string;
  model: string;
  tools?: string | undefined;
}

interface AssembledSample {
  root: string;
  decoyHashes: Record<string, string>;
}

/** What one finished session reports to the meter, plus where its artifacts went. */
interface FinishedSession {
  sessionId: string | null;
  resultEvent: SessionResult['resultEvent'];
  outDir: string;
  apiKeySource: string | null;
}

function assembleForSpec(
  context: PaidContext,
  spec: SessionSpec,
): AssembledSample {
  return assembleSample({
    cliPath: context.cliPath,
    work: context.work,
    stamp: context.stamp,
    key: spec.key,
  });
}

/**
 * Writes `run.json` beside a finished session's artifacts.
 */
function writeRunRecord(details: {
  context: PaidContext;
  spec: SessionSpec;
  assembled: AssembledSample;
  session: SessionResult;
  outDir: string;
  apiKeySource: string | null;
}): void {
  const { context, spec, assembled, session, outDir, apiKeySource } = details;
  const record: RunRecord = {
    ...spec.key,
    claudeVersion: context.version,
    commit: context.commit,
    stamp: context.stamp,
    root: assembled.root,
    prompt: spec.prompt,
    exitCode: session.exitCode,
    timedOut: session.timedOut,
    sessionId: session.sessionId,
    leftTree: readLeftTree(assembled.root, assembled.decoyHashes),
    apiKeySource,
  };
  writeFileSync(join(outDir, RUN_JSON), `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Runs the child in an assembled sample, then records it.
 */
async function runAssembled(
  context: PaidContext,
  spec: SessionSpec,
  assembled: AssembledSample,
): Promise<FinishedSession> {
  const outDir = sessionDir(context.out, spec.key);
  const session = await runSession({
    cwd: assembled.root,
    outDir,
    argv: childArgv({
      prompt: spec.prompt,
      model: spec.model,
      perRun: context.options.perRun,
      tools: spec.tools,
    }),
    env: context.env,
    timeoutMinutes: context.options.timeoutMinutes,
    home: process.env.HOME ?? homedir(),
  });
  const apiKeySource = readApiKeySource(join(outDir, STREAM));
  writeRunRecord({ context, spec, assembled, session, outDir, apiKeySource });
  return {
    sessionId: session.sessionId,
    resultEvent: session.resultEvent,
    outDir,
    apiKeySource,
  };
}

/**
 * The one session runner every paid path uses: assemble, run the child, read the left tree,
 * and write `run.json`.
 */
function runOneSession(
  context: PaidContext,
  spec: SessionSpec,
): Promise<FinishedSession> {
  return runAssembled(context, spec, assembleForSpec(context, spec));
}

/**
 * Runs one job through the meter.
 *
 * @returns null when the meter refused it.
 */
async function meteredSession(
  context: PaidContext,
  key: SessionKey,
  run: () => Promise<FinishedSession>,
): Promise<FinishedSession | null> {
  const box: { outcome: FinishedSession | null } = { outcome: null };
  const { refused } = await runMetered({
    out: context.out,
    budget: context.options.budget,
    perRun: context.options.perRun,
    margin: context.options.margin,
    jobs: [key],
    start: async () => {
      const outcome = await run();
      box.outcome = outcome;
      return outcome;
    },
  });
  if (refused) console.log(`meter refused ${sessionDirName(refused)}`);
  return box.outcome;
}

function figure(value: number | string | null): string {
  return value === null ? 'none' : String(value);
}

/**
 * One probe (a) session, with the manifest hashes taken before and after it.
 */
async function attemptProbeA(context: PaidContext) {
  const spec: SessionSpec = {
    key: { probe: 'a' },
    prompt: PROBE_A_PROMPT,
    model: PROBE_MODEL,
    tools: NO_TOOLS,
  };
  let before: Record<string, string> = {};
  let after: Record<string, string> = {};
  const outcome = await meteredSession(context, spec.key, async () => {
    const assembled = assembleForSpec(context, spec);
    before = manifestHashes(assembled.root);
    const finished = await runAssembled(context, spec, assembled);
    after = manifestHashes(assembled.root);
    return finished;
  });
  if (!outcome) return null;
  return {
    outcome,
    judged: judgeProbeA({ resultEvent: outcome.resultEvent, before, after }),
  };
}

/**
 * Probe (a), rerun once without `houserules` on `PATH` when the first run shows a rewrite.
 *
 * @returns Whether probe (a) passed, or null when the meter refused it.
 */
async function probeA(context: PaidContext): Promise<boolean | null> {
  let run = await attemptProbeA(context);
  if (run && run.judged.rewritten.length > 0) {
    console.log(
      `probe a rewrote ${run.judged.rewritten.length} file(s), rerunning without houserules on PATH`,
    );
    run = await attemptProbeA({
      ...context,
      stamp: `${context.stamp}-rerun`,
      env: {
        ...context.env,
        PATH: pathWithoutHouserules(context.env.PATH ?? ''),
      },
    });
  }
  if (!run) return null;
  const { judged, outcome } = run;
  const isKeyBilled = outcome.apiKeySource === API_KEY_SOURCE;
  const isPass = judged.pass && isKeyBilled;
  console.log(
    `probe a: ${isPass ? 'pass' : 'fail'}, quoted ${judged.isQuoted}, files ${judged.fileCount}, rewritten ${judged.rewritten.length}, billed the API key ${isKeyBilled}`,
  );
  return isPass;
}

/**
 * Probe (b), priced over its transcripts. Prints its figures and the margin.
 *
 * @returns Whether probe (b) passed, or null when the meter refused it.
 */
async function probeB(context: PaidContext): Promise<boolean | null> {
  const spec: SessionSpec = {
    key: { probe: 'b' },
    prompt: PROBE_B_PROMPT,
    model: PROBE_MODEL,
  };
  const outcome = await meteredSession(context, spec.key, () =>
    runOneSession(context, spec),
  );
  if (!outcome) return null;
  const transcripts = join(outcome.outDir, TRANSCRIPTS);
  const pricedUsd = existsSync(transcripts) ? priceTranscripts(transcripts) : 0;
  const judged = judgeProbeB({ resultEvent: outcome.resultEvent, pricedUsd });
  const isKeyBilled = outcome.apiKeySource === API_KEY_SOURCE;
  const isPass = judged.pass && isKeyBilled;
  const total = outcome.resultEvent?.total_cost_usd;
  console.log(
    `probe b: ${isPass ? 'pass' : 'fail'}, subtype ${outcome.resultEvent?.subtype ?? 'none'}, total ${typeof total === 'number' ? total : 'none'}, priced ${pricedUsd}, ratio ${figure(judged.ratio)}, reached cap ${judged.hasReachedCap}, budget stop ${judged.isBudgetStop}, match ${judged.isMatch}, billed the API key ${isKeyBilled}, session ${figure(outcome.sessionId)}`,
  );
  console.log(`margin ${figure(judged.margin)}`);
  return isPass;
}

/** @returns 2 when the meter refused a probe, since its checks never ran. */
async function preflight(context: PaidContext): Promise<number> {
  const isPassA = await probeA(context);
  if (isPassA === null) return EXIT_NOT_STARTED;
  const isPassB = await probeB(context);
  if (isPassB === null) return EXIT_NOT_STARTED;
  return isPassA && isPassB ? EXIT_OK : EXIT_FAILED;
}

/**
 * Every `sample-<k>` directory under `out`, by sample number.
 */
function sampleDirs(out: string): Array<{ number: number; dir: string }> {
  if (!existsSync(out)) return [];
  return readdirSync(out, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SAMPLE_DIR.test(entry.name))
    .map((entry) => ({
      number: Number(SAMPLE_DIR.exec(entry.name)?.[1]),
      dir: join(out, entry.name),
    }))
    .sort((left, right) => left.number - right.number);
}

/**
 * The jobs a sample run still needs: the missing valid samples, numbered after the highest
 * existing one, then the no-slug session unless the ledger already holds one.
 */
function queueJobs(options: RunOptions, out: string): SessionKey[] {
  const existing = sampleDirs(out);
  const validCount = existing.filter(
    ({ dir }) => judgeValidity(loadSample(dir)).valid,
  ).length;
  const highest = existing.at(-1)?.number ?? 0;
  const missing = Math.max(options.samples - validCount, 0);
  const jobs: SessionKey[] = Array.from({ length: missing }, (_, index) => ({
    sample: highest + index + 1,
  }));
  const hasNoSlugLine = readLedger(out).some(
    (line) => 'noSlug' in line && line.noSlug === true,
  );
  if (options.hasNoSlug && !hasNoSlugLine) jobs.push({ noSlug: true });
  return jobs;
}

async function sampleLoop(context: PaidContext): Promise<number> {
  const jobs = queueJobs(context.options, context.out);
  const { refused } = await runMetered({
    out: context.out,
    budget: context.options.budget,
    perRun: context.options.perRun,
    margin: context.options.margin,
    jobs,
    start: (key) =>
      runOneSession(context, {
        key,
        prompt: 'noSlug' in key ? NO_SLUG_PROMPT : SAMPLE_PROMPT,
        model: SAMPLE_MODEL,
      }),
  });
  if (refused) {
    for (const key of jobs.slice(jobs.indexOf(refused))) {
      console.log(`meter refused ${sessionDirName(key)}`);
    }
  }
  return writeVerdict(context.out);
}

/** Runs the arm's child session in the assembled `root`, trusting the run root when the fixture asks. */
function runArmChild(
  context: ArmContext,
  root: string,
  outDir: string,
): Promise<SessionResult> {
  const { fixture } = context;
  return runSession({
    cwd: root,
    outDir,
    argv: childArgv({
      prompt: fixture.prompt,
      model: fixture.model,
      perRun: context.options.perRun,
      isNetworkAllowed: fixture.isNetworkAllowed,
      permissionMode: fixture.permissionMode,
      settings: fixture.settings,
    }),
    env: context.env,
    timeoutMinutes: context.options.timeoutMinutes,
    home: process.env.HOME ?? homedir(),
    configDir: fixture.isRunRootTrusted
      ? writeTrustedConfig(`${root}${TRUSTED_CONFIG_SUFFIX}`, root)
      : undefined,
  });
}

/**
 * Runs one arm sample: assemble it with the overlay, run the child, hash the overlay at exit,
 * copy the `collect` paths into `tree/`, and write `run.json`.
 */
async function runArmSession(
  context: ArmContext,
  key: ArmKey,
): Promise<{
  sessionId: string | null;
  resultEvent: SessionResult['resultEvent'];
}> {
  const { fixture } = context;
  const assembled = assembleArmSample({
    fixture,
    cliPath: context.cliPath,
    work: context.work,
    stamp: context.stamp,
    sample: key.sample,
  });
  const outDir = armSessionDir(context.out, key);
  const session = await runArmChild(context, assembled.root, outDir);
  const overlays = exitOverlayHashes(assembled.root, assembled.overlays);
  copyCollect(assembled.root, fixture.collect, outDir);
  const record: ArmRunRecord = {
    arm: key.arm,
    sample: key.sample,
    claudeVersion: context.version,
    commit: context.commit,
    stamp: context.stamp,
    root: assembled.root,
    prompt: fixture.prompt,
    model: fixture.model,
    validityAgent: fixture.validityAgent,
    exitCode: session.exitCode,
    timedOut: session.timedOut,
    sessionId: session.sessionId,
    apiKeySource: readApiKeySource(join(outDir, STREAM)),
    overlays,
  };
  writeFileSync(join(outDir, RUN_JSON), `${JSON.stringify(record, null, 2)}\n`);
  return { sessionId: session.sessionId, resultEvent: session.resultEvent };
}

/**
 * Starts the arm samples `--samples` still needs, numbered after the arm's highest, under the
 * meter of the whole `--out` ledger. Prints each refused sample and every sample's validity.
 *
 * @returns 0 when every job started, 2 when the meter refused one.
 */
async function armLoop(context: ArmContext): Promise<number> {
  const { fixture, options } = context;
  const armOut = join(context.out, fixture.arm);
  function judge(dir: string) {
    return judgeArmValidity(loadSample(dir), fixture.validityAgent);
  }
  const existing = sampleDirs(armOut);
  const validCount = existing.filter(({ dir }) => judge(dir).valid).length;
  const highest = existing.at(-1)?.number ?? 0;
  const missing = Math.max(options.samples - validCount, 0);
  const jobs: ArmKey[] =
    options.sample === undefined
      ? Array.from({ length: missing }, (_, index) => ({
          arm: fixture.arm,
          sample: highest + index + 1,
        }))
      : [{ arm: fixture.arm, sample: options.sample }];
  const { refused } = await runMetered({
    out: context.out,
    budget: options.budget,
    perRun: options.perRun,
    margin: options.margin,
    jobs,
    start: (key) => runArmSession(context, key),
  });
  if (refused) {
    for (const key of jobs.slice(jobs.indexOf(refused))) {
      console.log(`meter refused ${key.arm}/sample-${key.sample}`);
    }
  }
  for (const { dir } of sampleDirs(armOut)) {
    console.log(`${fixture.arm}/${judge(dir).line}`);
  }
  return refused ? EXIT_NOT_STARTED : EXIT_OK;
}

/**
 * Judges every session in `out`, writes `verdict.json`, and prints one line per claim.
 *
 * @returns The verdict's exit code.
 */
function writeVerdict(out: string): number {
  const samples = sampleDirs(out).map(({ dir }) => loadSample(dir));
  const noSlugDir = sessionDir(out, { noSlug: true });
  const noSlug = existsSync(noSlugDir) ? loadSample(noSlugDir) : null;
  const result = verdict({ samples, noSlug });
  writeFileSync(
    join(out, VERDICT),
    `${JSON.stringify({ claims: result.claims, lines: result.lines, exitCode: result.exitCode }, null, 2)}\n`,
  );
  for (const id of CLAIM_IDS) console.log(`${id} ${result.claims[id]}`);
  return result.exitCode;
}

async function paidRun(
  options: RunOptions,
  started: StartedRun,
): Promise<number> {
  requirePaidFlags(options);
  if (options.out === undefined || started.apiKey === null)
    throw new UsageError('--paid requires --out');
  const out = resolve(options.out);
  const env: NodeJS.ProcessEnv = {
    ...childEnv(process.env),
    ANTHROPIC_API_KEY: started.apiKey,
  };
  delete env.ANTHROPIC_AUTH_TOKEN;
  return withLock(out, async () => {
    const { commit, cliPath } = resolveCli(options.rev);
    const context: PaidContext = {
      options,
      work: started.work,
      out,
      stamp: makeStamp(),
      commit,
      cliPath,
      version: claudeVersion(process.env),
      env,
      fixture: started.fixture,
    };
    if (started.fixture) {
      return armLoop({ ...context, fixture: started.fixture });
    }
    return options.isPreflight ? preflight(context) : sampleLoop(context);
  });
}

/** @returns The process exit code. */
async function main(argv: string[]): Promise<number> {
  try {
    const options = parseOptions(argv);
    const started = refuseBeforeStart(options);
    if (options.isVerdictOnly) {
      if (options.out === undefined)
        throw new UsageError('--verdict-only requires --out');
      const out = resolve(options.out);
      if (!existsSync(out)) throw new UsageError(`--out ${out} does not exist`);
      return writeVerdict(out);
    }
    if (!options.isPaid) {
      return started.fixture
        ? fixtureDryRun(options, started.work, started.fixture)
        : dryRun(options, started.work);
    }
    return await paidRun(options, started);
  } catch (error) {
    console.error(
      `eval: ${error instanceof Error ? error.message : String(error)}`,
    );
    return EXIT_NOT_STARTED;
  }
}

const isRunDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isRunDirectly) process.exitCode = await main(process.argv.slice(2));
