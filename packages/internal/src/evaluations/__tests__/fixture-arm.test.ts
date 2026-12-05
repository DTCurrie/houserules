import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';

import { loadArmFixture, requireCommittedFixture } from '../fixture-arm.ts';
import { LEDGER, RUN_JSON, VERDICT } from '../layout.ts';
import { writeStubClaude } from './stub-claude.ts';

const RUN_SCRIPT = new URL('../run.ts', import.meta.url).pathname;
const EXIT_OK = 0;
const EXIT_NOT_STARTED = 2;
const WORKER_PATH = 'agents/task-worker.md';
const SKILL_PATH = 'skills/backlog-add/SKILL.md';
const INSTALLED_WORKER = 'installed worker\n';
const OVERLAY_WORKER = 'overlay worker wording\n';
const BACKLOG_LEDGER = '.claude/ledgers/backlog.jsonl';
const BACKLOG_ROW = '{"id":"QUE-1","action":"add"}';

/**
 * A stub `claude` that records each session's argv and cwd, then prints a result whose cost
 * and `by_type` come from `EVAL_STUB_COST` and `EVAL_STUB_BY_TYPE`. `EVAL_STUB_REWRITE` names a
 * file under the sample root to rewrite, and `EVAL_STUB_LEDGER_ROW` a row to append to the
 * backlog ledger.
 */
const STUB = writeStubClaude(`
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
const sessionId = randomUUID();
writeFileSync(join(process.env.EVAL_STUB_DIR, 'session-' + sessionId + '.json'),
  JSON.stringify({ argv, cwd: process.cwd() }));
if (process.env.EVAL_STUB_REWRITE) writeFileSync(process.env.EVAL_STUB_REWRITE, 'rewritten by the session\\n');
if (process.env.EVAL_STUB_LEDGER_ROW) {
  mkdirSync(dirname(${JSON.stringify(BACKLOG_LEDGER)}), { recursive: true });
  appendFileSync(${JSON.stringify(BACKLOG_LEDGER)}, process.env.EVAL_STUB_LEDGER_ROW + '\\n');
}
const emit = (event) => console.log(JSON.stringify({ session_id: sessionId, ...event }));
emit({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' });
emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  total_cost_usd: Number(process.env.EVAL_STUB_COST ?? '0.3'),
  subagent_stats: { by_type: JSON.parse(process.env.EVAL_STUB_BY_TYPE ?? '{"task-worker":1}') },
});
`);

type Json = Record<string, unknown>;

interface Context {
  base: string;
  recordDir: string;
  keyFile: string;
  work: string;
  out: string;
  home: string;
  fixture: string;
  checkout: string;
  cliPath: string;
}

interface StubSession {
  argv: string[];
  cwd: string;
}

interface RefusalCase {
  name: string;
  error: RegExp;
  args: (context: Context) => string[];
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRecord(text: string): Json {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`not a JSON object: ${text}`);
  return parsed;
}

function isStubSession(value: Json): value is Json & StubSession {
  return (
    Array.isArray(value.argv) &&
    value.argv.every((arg): arg is string => typeof arg === 'string') &&
    typeof value.cwd === 'string'
  );
}

function sampleRootOf(stdout: string): string {
  const match = /^sample root (.+)$/m.exec(stdout);
  assert.ok(match, stdout);
  return match[1]!;
}

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hr-eval-arm-${prefix}-`));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * A fake checkout whose `packages/cli/dist/cli.js` acts as `init`: it refuses a plugin module
 * unless the config names its alias by an absolute path holding a `package.json`, installs the
 * worker and the skill, and seeds a config with one target when none exists.
 */
function writeStubCheckout(
  base: string,
  recordDir: string,
): { checkout: string; cliPath: string } {
  const checkout = join(base, 'checkout');
  writeFile(
    join(checkout, 'packages', 'plugin-backlog', 'package.json'),
    '{}\n',
  );
  const cliPath = join(checkout, 'packages', 'cli', 'dist', 'cli.js');
  writeFile(
    cliPath,
    `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(recordDir, 'cli-calls'))}, argv.join(' ') + '\\n');
if (argv.slice(0, 3).join(' ') !== 'init --yes --modules') process.exit(3);
const modules = argv[3].split(',');
const configPath = '.claude/houserules.config.json';
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : null;
for (const id of modules.filter((id) => id.includes('/'))) {
  const entry = config?.plugins?.find((plugin) => plugin.alias === id.split('/')[0]);
  if (!entry || !isAbsolute(entry.name) || !existsSync(join(entry.name, 'package.json'))) {
    console.error('Unknown module ' + id);
    process.exit(4);
  }
}
mkdirSync('.claude/agents', { recursive: true });
mkdirSync('.claude/skills/backlog-add', { recursive: true });
writeFileSync('.claude/${WORKER_PATH}', ${JSON.stringify(INSTALLED_WORKER)});
writeFileSync('.claude/${SKILL_PATH}', 'installed skill\\n');
writeFileSync('.claude/houserules.manifest.json', JSON.stringify({ files: {
  '.claude/${WORKER_PATH}': 'x', '.claude/${SKILL_PATH}': 'x' } }));
writeFileSync(configPath, JSON.stringify({ ...(config ?? { version: 2, targets: [{ name: 'stub' }] }), modules }));
`,
  );
  return { checkout, cliPath };
}

/**
 * A fixture with three arms. `a` and `b` overlay the worker, `sonnet` also names its own
 * model, and `stray` overlays a file `init` never installs.
 */
function writeFixture(base: string, overrides: Json = {}): string {
  const dir = join(base, 'fixture');
  writeFile(join(dir, 'repo', 'package.json'), '{"name":"fixture-repo"}\n');
  for (const arm of ['a', 'b', 'sonnet']) {
    writeFile(
      join(dir, 'arms', arm, 'prompt.txt'),
      `Prompt for ${arm}.\nSecond line.\n`,
    );
    writeFile(join(dir, 'arms', arm, 'overlay', WORKER_PATH), OVERLAY_WORKER);
  }
  writeFile(join(dir, 'arms', 'stray', 'prompt.txt'), 'Prompt for stray.\n');
  writeFile(
    join(dir, 'arms', 'stray', 'overlay', 'agents', 'never-installed.md'),
    'x\n',
  );
  const spec = {
    modules: 'plans,backlog/backlog',
    plugins: [{ path: 'packages/plugin-backlog', alias: 'backlog' }],
    model: 'haiku',
    validityAgent: 'task-worker',
    collect: [BACKLOG_LEDGER, '.claude/ledgers/decisions.jsonl'],
    arms: {
      a: { prompt: 'arms/a/prompt.txt', overlay: 'arms/a/overlay' },
      b: { prompt: 'arms/b/prompt.txt', overlay: 'arms/b/overlay' },
      sonnet: {
        prompt: 'arms/sonnet/prompt.txt',
        overlay: 'arms/sonnet/overlay',
        model: 'sonnet',
      },
      stray: { prompt: 'arms/stray/prompt.txt', overlay: 'arms/stray/overlay' },
    },
    ...overrides,
  };
  writeFile(join(dir, 'eval.json'), `${JSON.stringify(spec, null, 2)}\n`);
  return dir;
}

function setup(): Context {
  const base = scratch('case');
  const recordDir = scratch('record');
  const keyFile = join(base, 'api-key');
  writeFileSync(keyFile, 'sk-eval-arm-key\n');
  chmodSync(keyFile, 0o600);
  return {
    base,
    recordDir,
    keyFile,
    work: join(base, 'work'),
    out: join(base, 'out'),
    home: scratch('home'),
    fixture: writeFixture(base),
    ...writeStubCheckout(base, recordDir),
  };
}

function runEval(
  context: Context,
  args: string[],
  extraEnv: Record<string, string> = {},
): SpawnSyncReturns<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: STUB.path,
    HOME: context.home,
    HOUSERULES_EVAL_CLI: context.cliPath,
    EVAL_STUB_DIR: context.recordDir,
    ...extraEnv,
  };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [RUN_SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  });
}

function armArgs(context: Context, arm: string, extra: string[]): string[] {
  return [
    '--fixture',
    context.fixture,
    '--arm',
    arm,
    '--paid',
    '--api-key-file',
    context.keyFile,
    '--work',
    context.work,
    '--out',
    context.out,
    ...extra,
  ];
}

function ledgerLines(out: string): Json[] {
  const path = join(out, LEDGER);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => parseRecord(line));
}

function stubSessions(recordDir: string): StubSession[] {
  return readdirSync(recordDir)
    .filter((name) => name.startsWith('session-'))
    .map((name) => {
      const session = parseRecord(readFileSync(join(recordDir, name), 'utf8'));
      if (!isStubSession(session)) throw new Error(`${name} is not a session`);
      return session;
    });
}

function readRun(out: string, arm: string, sample: number): Json {
  return parseRecord(
    readFileSync(join(out, arm, `sample-${sample}`, RUN_JSON), 'utf8'),
  );
}

const ONE_SAMPLE = [
  '--samples',
  '1',
  '--budget',
  '10',
  '--per-run',
  '1',
  '--margin',
  '0',
];

describe('run --fixture refusals', () => {
  const cases: RefusalCase[] = [
    {
      name: 'an unknown arm',
      error:
        /--arm "missing" is not in .*eval\.json, whose arms are a, b, sonnet, stray/,
      args: (context: Context) => [
        '--fixture',
        context.fixture,
        '--arm',
        'missing',
      ],
    },
    {
      name: 'a fixture with no eval.json',
      error: /--fixture has no .*eval\.json/,
      args: (context: Context) => ['--fixture', context.base, '--arm', 'a'],
    },
    {
      name: 'an arm whose prompt file is missing',
      error: /--fixture is missing .*nowhere\.txt/,
      args: () => [
        '--fixture',
        writeFixture(scratch('fixture'), {
          arms: { a: { prompt: 'nowhere.txt', overlay: 'arms/a/overlay' } },
        }),
        '--arm',
        'a',
      ],
    },
    {
      name: '--arm without --fixture',
      error: /--arm requires --fixture/,
      args: () => ['--arm', 'a'],
    },
    {
      name: '--fixture without --arm',
      error: /--fixture requires --arm/,
      args: (context: Context) => ['--fixture', context.fixture],
    },
    {
      name: '--fixture with --preflight',
      error: /--fixture takes no --preflight, --no-slug, or --verdict-only/,
      args: (context: Context) =>
        armArgs(context, 'a', [
          '--preflight',
          '--budget',
          '1',
          '--per-run',
          '0.02',
          '--margin',
          '0',
        ]),
    },
    {
      name: '--fixture with --no-slug',
      error: /--fixture takes no --preflight, --no-slug, or --verdict-only/,
      args: (context: Context) =>
        armArgs(context, 'a', ['--no-slug', ...ONE_SAMPLE]),
    },
    {
      name: '--fixture with --verdict-only',
      error: /--fixture takes no --preflight, --no-slug, or --verdict-only/,
      args: (context: Context) => [
        '--fixture',
        context.fixture,
        '--arm',
        'a',
        '--verdict-only',
        '--out',
        context.out,
      ],
    },
    {
      name: 'a non-boolean network',
      error: /eval\.json "network" must be a boolean/,
      args: () => [
        '--fixture',
        writeFixture(scratch('fixture'), { network: 'yes' }),
        '--arm',
        'a',
      ],
    },
    {
      name: '--sample without --fixture',
      error: /--sample requires --fixture and --arm/,
      args: () => ['--sample', '1'],
    },
    {
      name: '--sample with --samples',
      error: /--sample takes no --samples/,
      args: (context: Context) =>
        armArgs(context, 'a', ['--sample', '1', '--samples', '1']),
    },
    {
      name: '--sample with --budget',
      error: /--sample takes no --budget/,
      args: (context: Context) =>
        armArgs(context, 'a', [
          '--sample',
          '1',
          '--budget',
          '10',
          '--per-run',
          '1',
          '--margin',
          '0',
        ]),
    },
    {
      name: '--sample 0',
      error: /--sample must be a positive integer, got "0"/,
      args: (context: Context) => armArgs(context, 'a', ['--sample', '0']),
    },
    {
      name: '--sample 1.5',
      error: /--sample must be a positive integer, got "1.5"/,
      args: (context: Context) => armArgs(context, 'a', ['--sample', '1.5']),
    },
    {
      name: '--sample with --no-slug',
      error: /--sample takes no --no-slug, --preflight, or --verdict-only/,
      args: (context: Context) =>
        armArgs(context, 'a', ['--sample', '1', '--no-slug']),
    },
    {
      name: '--sample whose directory already exists under --paid',
      error: /--sample 2: .*a[\\/]sample-2 already exists/,
      args: (context: Context) => {
        mkdirSync(join(context.out, 'a', 'sample-2'), { recursive: true });
        return armArgs(context, 'a', [
          '--sample',
          '2',
          '--per-run',
          '1',
          '--margin',
          '0',
        ]);
      },
    },
  ];

  for (const refusal of cases) {
    it(`refuses ${refusal.name} with exit 2 before any init or session`, () => {
      const context = setup();
      const result = runEval(context, refusal.args(context));
      assert.equal(result.status, EXIT_NOT_STARTED, result.stdout);
      assert.match(result.stderr, refusal.error);
      assert.equal(existsSync(join(context.recordDir, 'cli-calls')), false);
      assert.equal(stubSessions(context.recordDir).length, 0);
      assert.equal(existsSync(join(context.out, LEDGER)), false);
    });
  }

  it('refuses an overlay path init did not install, and starts no session', () => {
    const context = setup();
    const result = runEval(context, armArgs(context, 'stray', ONE_SAMPLE));
    assert.equal(result.status, EXIT_NOT_STARTED, result.stdout);
    assert.match(
      result.stderr,
      /names agents\/never-installed\.md, which init did not install under \.claude\//,
    );
    assert.equal(stubSessions(context.recordDir).length, 0);
    assert.deepEqual(ledgerLines(context.out), []);
  });
});

describe('run --fixture free default', () => {
  it('assembles the arm sample with plugins by absolute path and prints one claude -p line', () => {
    const context = setup();
    const result = runEval(context, [
      '--fixture',
      context.fixture,
      '--arm',
      'a',
      '--work',
      context.work,
    ]);
    assert.equal(result.status, EXIT_OK, result.stderr);
    const commandLines = result.stdout
      .split('\n')
      .filter((line) => line.startsWith('claude '));
    assert.equal(commandLines.length, 1, result.stdout);
    const [commandLine = ''] = commandLines;
    assert.ok(
      commandLine.startsWith(
        `claude -p $'Prompt for a.\\nSecond line.\\n' --model haiku `,
      ),
      commandLine,
    );
    const root = sampleRootOf(result.stdout);
    assert.match(root, /[\\/]a[\\/]sample-1$/);
    const config = parseRecord(
      readFileSync(join(root, '.claude', 'houserules.config.json'), 'utf8'),
    );
    assert.deepEqual(config.plugins, [
      {
        name: join(context.checkout, 'packages', 'plugin-backlog'),
        alias: 'backlog',
      },
    ]);
    assert.deepEqual(config.targets, [{ name: 'stub' }]);
    assert.equal(
      readFileSync(join(root, '.claude', WORKER_PATH), 'utf8'),
      OVERLAY_WORKER,
    );
    const committed = spawnSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(committed.stdout, '');
    assert.equal(existsSync(context.out), false);
    assert.equal(stubSessions(context.recordDir).length, 0);
  });
});

describe('run --fixture free default, arm repo files', () => {
  const ARM_REPO_FILE = join('notes', 'b-only.txt');

  function assembleFree(context: Context, arm: string): string {
    const result = runEval(context, [
      '--fixture',
      context.fixture,
      '--arm',
      arm,
      '--work',
      context.work,
    ]);
    assert.equal(result.status, EXIT_OK, result.stderr);
    return sampleRootOf(result.stdout);
  }

  function giveArmRepoFile(context: Context, arm: string): void {
    writeFile(
      join(context.fixture, 'arms', arm, 'repo', ARM_REPO_FILE),
      'b only\n',
    );
    const specPath = join(context.fixture, 'eval.json');
    const spec = JSON.parse(readFileSync(specPath, 'utf8')) as {
      arms: Record<string, Record<string, string>>;
    };
    spec.arms[arm]!.repo = `arms/${arm}/repo`;
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
  }

  it('copies the arm repo files into that arm sample and commits them', () => {
    const context = setup();
    giveArmRepoFile(context, 'b');

    const root = assembleFree(context, 'b');

    assert.equal(readFileSync(join(root, ARM_REPO_FILE), 'utf8'), 'b only\n');
    const status = spawnSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(status.stdout, '');
  });

  it('leaves one arm repo files out of another arm sample', () => {
    const context = setup();
    giveArmRepoFile(context, 'b');

    const root = assembleFree(context, 'a');

    assert.equal(
      existsSync(join(root, ARM_REPO_FILE)),
      false,
      `${ARM_REPO_FILE} leaked into arm a`,
    );
  });
});

describe('run --fixture validity', () => {
  it('counts a sample whose by_type holds the fixture validityAgent as valid', () => {
    const context = setup();
    const first = runEval(context, armArgs(context, 'a', ONE_SAMPLE));
    assert.equal(first.status, EXIT_OK, first.stderr);
    assert.match(first.stdout, /^a\/sample-1: valid$/m);
    const rerun = runEval(context, armArgs(context, 'a', ONE_SAMPLE));
    assert.equal(rerun.status, EXIT_OK, rerun.stderr);
    assert.equal(stubSessions(context.recordDir).length, 1);
    const run = readRun(context.out, 'a', 1);
    assert.equal(run.validityAgent, 'task-worker');
    assert.equal(run.prompt, 'Prompt for a.\nSecond line.\n');
    assert.equal('leftTree' in run, false);
    assert.equal(existsSync(join(context.out, VERDICT)), false);
  });

  it('voids a sample whose by_type lacks the fixture validityAgent', () => {
    const context = setup();
    const stubEnv = { EVAL_STUB_BY_TYPE: '{"phase-orchestrator":1}' };
    const first = runEval(context, armArgs(context, 'a', ONE_SAMPLE), stubEnv);
    assert.equal(first.status, EXIT_OK, first.stderr);
    assert.match(first.stdout, /^a\/sample-1: void, no task-worker spawned$/m);
    runEval(context, armArgs(context, 'a', ONE_SAMPLE), stubEnv);
    assert.deepEqual(
      ledgerLines(context.out).map((line) => line.sample),
      [1, 2],
    );
  });

  it('voids a sample whose session rewrote an overlaid file, and records its three hashes', () => {
    const context = setup();
    const result = runEval(context, armArgs(context, 'a', ONE_SAMPLE), {
      EVAL_STUB_REWRITE: join('.claude', WORKER_PATH),
    });
    assert.equal(result.status, EXIT_OK, result.stderr);
    assert.match(
      result.stdout,
      /^a\/sample-1: void, overlay rewritten: agents\/task-worker\.md$/m,
    );
    assert.deepEqual(readRun(context.out, 'a', 1).overlays, [
      {
        path: WORKER_PATH,
        initSha256: sha256(INSTALLED_WORKER),
        overlaySha256: sha256(OVERLAY_WORKER),
        exitSha256: sha256('rewritten by the session\n'),
      },
    ]);
  });
});

describe('run --fixture arms on one --out', () => {
  it('meters both arms against the whole ledger: a starts 2, then b starts exactly 1', () => {
    const context = setup();
    const budget = [
      '--samples',
      '2',
      '--budget',
      '1',
      '--per-run',
      '0.30',
      '--margin',
      '0',
    ];
    const armA = runEval(context, armArgs(context, 'a', budget), {
      EVAL_STUB_COST: '0.30',
    });
    assert.equal(armA.status, EXIT_OK, armA.stderr);
    const armB = runEval(context, armArgs(context, 'b', budget), {
      EVAL_STUB_COST: '0.30',
    });
    assert.equal(armB.status, EXIT_NOT_STARTED, armB.stderr);
    assert.match(armB.stdout, /^meter refused b\/sample-2$/m);
    const lines = ledgerLines(context.out);
    assert.deepEqual(
      lines.map((line) => Object.keys(line)),
      Array.from({ length: 3 }, () => [
        'arm',
        'sample',
        'sessionId',
        'costUsd',
      ]),
    );
    assert.deepEqual(
      lines.map((line) => [line.arm, line.sample, line.costUsd]),
      [
        ['a', 1, 0.3],
        ['a', 2, 0.3],
        ['b', 1, 0.3],
      ],
    );
    assert.ok(existsSync(join(context.out, 'b', 'sample-1', 'stream.jsonl')));
    assert.equal(existsSync(join(context.out, 'b', 'sample-2')), false);
  });

  it('keeps --preflight working on the --out the arms use', () => {
    const context = setup();
    runEval(context, armArgs(context, 'a', ONE_SAMPLE));
    const preflight = runEval(context, [
      '--paid',
      '--preflight',
      '--api-key-file',
      context.keyFile,
      '--work',
      context.work,
      '--out',
      context.out,
      '--budget',
      '10',
      '--per-run',
      '0.02',
      '--margin',
      '1',
    ]);
    assert.match(preflight.stdout, /^probe b: /m, preflight.stderr);
    assert.deepEqual(
      ledgerLines(context.out).map(
        (line) => line.arm ?? `probe-${String(line.probe)}`,
      ),
      ['a', 'probe-a', 'probe-b'],
    );
  });
});

describe('run --fixture model', () => {
  it('passes the arm model when set, and the fixture model otherwise', () => {
    const context = setup();
    runEval(context, armArgs(context, 'sonnet', ONE_SAMPLE));
    runEval(context, armArgs(context, 'a', ONE_SAMPLE));
    const models = stubSessions(context.recordDir)
      .map((session) => session.argv[session.argv.indexOf('--model') + 1])
      .sort();
    assert.deepEqual(models, ['haiku', 'sonnet']);
    assert.equal(readRun(context.out, 'sonnet', 1).model, 'sonnet');
    assert.equal(readRun(context.out, 'a', 1).model, 'haiku');
  });
});

describe('run --fixture collect', () => {
  it('copies a collect path the session wrote into tree/, and skips one it never wrote', () => {
    const context = setup();
    const result = runEval(context, armArgs(context, 'a', ONE_SAMPLE), {
      EVAL_STUB_LEDGER_ROW: BACKLOG_ROW,
    });
    assert.equal(result.status, EXIT_OK, result.stderr);
    const tree = join(context.out, 'a', 'sample-1', 'tree');
    assert.equal(
      readFileSync(join(tree, BACKLOG_LEDGER), 'utf8'),
      `${BACKLOG_ROW}\n`,
    );
    assert.equal(
      existsSync(join(tree, '.claude', 'ledgers', 'decisions.jsonl')),
      false,
    );
  });
});

describe('run --fixture network', () => {
  function printedCommand(fixture: string, context: Context): string {
    const result = runEval(context, [
      '--fixture',
      fixture,
      '--arm',
      'a',
      '--work',
      context.work,
    ]);
    assert.equal(result.status, EXIT_OK, result.stderr);
    const command = result.stdout
      .split('\n')
      .find((line) => line.startsWith('claude '));
    assert.ok(command !== undefined, result.stdout);
    return command;
  }

  it('keeps the child off the web tools unless eval.json sets network true', () => {
    const context = setup();
    const lifted = writeFixture(scratch('fixture'), { network: true });

    const closed = printedCommand(context.fixture, context);
    assert.match(closed, /--disallowedTools WebFetch,WebSearch /);
    assert.match(closed, /--settings ".*failIfUnavailable\\":true/);
    const open = printedCommand(lifted, context);
    assert.doesNotMatch(open, /--disallowedTools/);
    assert.doesNotMatch(open, /--settings/);
  });
});

describe('eval.json seam keys', () => {
  function armWith(extra: Json): Json {
    return {
      a: {
        prompt: 'arms/a/prompt.txt',
        overlay: 'arms/a/overlay',
        ...extra,
      },
    };
  }

  it('reads an assembled tree when the suite has a suite.json', () => {
    const base = scratch('assembled');
    const partsDir = join(base, 'parts');
    writeFile(
      join(partsDir, 'sample', 'package.json'),
      '{"name":"from-part"}\n',
    );
    const suite = writeFixture(base);
    rmSync(join(suite, 'repo'), { recursive: true });
    writeFile(
      join(suite, 'suite.json'),
      '{"parts":[{"part":"sample","at":"repo"}]}',
    );

    const loaded = loadArmFixture(suite, 'a', partsDir);

    assert.notEqual(loaded.dir, resolve(suite));
    assert.equal(
      readFileSync(join(loaded.dir, 'repo', 'package.json'), 'utf8'),
      '{"name":"from-part"}\n',
    );
  });

  it('trusts the run root only for an arm that sets trustRunRoot', () => {
    const fixture = writeFixture(scratch('fixture'), {
      arms: {
        ...armWith({ trustRunRoot: true }),
        b: { prompt: 'arms/a/prompt.txt', overlay: 'arms/a/overlay' },
      },
    });

    assert.equal(loadArmFixture(fixture, 'a').isRunRootTrusted, true);
    assert.equal(loadArmFixture(fixture, 'b').isRunRootTrusted, false);
  });

  it('refuses a trustRunRoot that is not a boolean, naming the arm', () => {
    const fixture = writeFixture(scratch('fixture'), {
      arms: armWith({ trustRunRoot: 'yes' }),
    });

    assert.throws(
      () => loadArmFixture(fixture, 'a'),
      /arms\.a "trustRunRoot" must be a boolean/,
    );
  });

  it('reads an arm with no overlay key as no overlay', () => {
    const bare = writeFixture(scratch('fixture'), {
      arms: { a: { prompt: 'arms/a/prompt.txt' } },
    });

    assert.equal(loadArmFixture(bare, 'a').overlayDir, null);
  });

  it('refuses a named overlay directory that is missing', () => {
    const missing = writeFixture(scratch('fixture'), {
      arms: armWith({ overlay: 'arms/nowhere' }),
    });

    assert.throws(() => loadArmFixture(missing, 'a'), /arms[/\\]nowhere/);
  });

  it('returns permissionMode, auto when absent, and refuses other values naming the field', () => {
    const plain = writeFixture(scratch('fixture'));
    assert.equal(loadArmFixture(plain, 'a').permissionMode, 'auto');
    const manual = writeFixture(scratch('fixture'), {
      permissionMode: 'default',
    });
    assert.equal(loadArmFixture(manual, 'a').permissionMode, 'default');
    const bad = writeFixture(scratch('fixture'), { permissionMode: 'plan' });
    assert.throws(
      () => loadArmFixture(bad, 'a'),
      /eval\.json "permissionMode" must be "auto" or "default"/,
    );
  });

  it('reads arm settings, replacing {{fixtureDir}} in nested string values', () => {
    const dir = writeFixture(scratch('fixture'), {
      network: true,
      arms: armWith({ settings: 'settings/open.json' }),
    });
    writeFile(
      join(dir, 'settings', 'open.json'),
      JSON.stringify({
        env: { HOOKS: '{{fixtureDir}}/hooks' },
        list: ['{{fixtureDir}}', 'x'],
        count: 3,
      }),
    );
    assert.deepEqual(loadArmFixture(dir, 'a').settings, {
      env: { HOOKS: `${resolve(dir)}/hooks` },
      list: [resolve(dir), 'x'],
      count: 3,
    });
    assert.equal(
      loadArmFixture(writeFixture(scratch('fixture')), 'a').settings,
      undefined,
    );
  });

  it('refuses a settings file that is missing, not an object, or escapes the fixture', () => {
    const missing = writeFixture(scratch('fixture'), {
      arms: armWith({ settings: 'settings/nowhere.json' }),
    });
    assert.throws(() => loadArmFixture(missing, 'a'), /nowhere\.json/);
    const array = writeFixture(scratch('fixture'), {
      arms: armWith({ settings: 'settings/list.json' }),
    });
    writeFile(join(array, 'settings', 'list.json'), '[]');
    assert.throws(() => loadArmFixture(array, 'a'), /settings.*JSON object/);
    const escaped = writeFixture(scratch('fixture'), {
      arms: armWith({ settings: '../outside.json' }),
    });
    assert.throws(() => loadArmFixture(escaped, 'a'), /arms\.a settings/);
  });

  it('refuses a sandbox key in settings on a network-false fixture only', () => {
    const closed = writeFixture(scratch('fixture'), {
      arms: armWith({ settings: 'settings/s.json' }),
    });
    writeFile(
      join(closed, 'settings', 's.json'),
      '{"sandbox":{"enabled":false}}',
    );
    assert.throws(() => loadArmFixture(closed, 'a'), /"sandbox"/);
    const open = writeFixture(scratch('fixture'), {
      network: true,
      arms: armWith({ settings: 'settings/s.json' }),
    });
    writeFile(
      join(open, 'settings', 's.json'),
      '{"sandbox":{"enabled":false}}',
    );
    assert.deepEqual(loadArmFixture(open, 'a').settings, {
      sandbox: { enabled: false },
    });
  });

  it('returns a null validityAgent and still refuses a missing or empty one', () => {
    const nulled = writeFixture(scratch('fixture'), { validityAgent: null });
    assert.equal(loadArmFixture(nulled, 'a').validityAgent, null);
    const empty = writeFixture(scratch('fixture'), { validityAgent: '' });
    assert.throws(() => loadArmFixture(empty, 'a'), /"validityAgent"/);
  });

  it('prints --permission-mode default and the merged --settings in the free run', () => {
    const context = setup();
    const dir = writeFixture(scratch('fixture'), {
      permissionMode: 'default',
      arms: armWith({ settings: 'settings/s.json' }),
    });
    writeFile(
      join(dir, 'settings', 's.json'),
      JSON.stringify({ env: { DIR: '{{fixtureDir}}' } }),
    );
    const result = runEval(context, [
      '--fixture',
      dir,
      '--arm',
      'a',
      '--work',
      context.work,
    ]);
    assert.equal(result.status, EXIT_OK, result.stderr);
    const line = result.stdout.split('\n').find((l) => l.startsWith('claude '));
    assert.ok(line !== undefined, result.stdout);
    assert.match(line, /--permission-mode default /);
    assert.match(line, /failIfUnavailable\\":true/);
    assert.ok(line.includes(`${resolve(dir)}`), line);
  });

  it('keeps a sample with a null validityAgent valid without any spawn, and still voids a failed result', () => {
    const context = setup();
    context.fixture = writeFixture(scratch('fixture'), {
      validityAgent: null,
    });
    const ok = runEval(context, armArgs(context, 'a', ONE_SAMPLE), {
      EVAL_STUB_BY_TYPE: '{}',
    });
    assert.equal(ok.status, EXIT_OK, ok.stderr);
    assert.match(ok.stdout, /^a\/sample-1: valid$/m);
    assert.equal(readRun(context.out, 'a', 1).validityAgent, null);
  });
});

describe('run --sample', () => {
  it('runs exactly one session numbered k under --paid', () => {
    const context = setup();

    const result = runEval(
      context,
      armArgs(context, 'a', [
        '--sample',
        '3',
        '--per-run',
        '1',
        '--margin',
        '0',
      ]),
    );

    assert.equal(result.status, EXIT_OK, result.stderr);
    assert.equal(stubSessions(context.recordDir).length, 1);
    assert.deepEqual(
      ledgerLines(context.out).map((line) => [line.arm, line.sample]),
      [['a', 3]],
    );
    assert.deepEqual(readdirSync(join(context.out, 'a')), ['sample-3']);
    assert.equal(readRun(context.out, 'a', 3).sample, 3);
  });

  it('meters one session against per-run times one plus margin over the out ledger', () => {
    const context = setup();
    const flags = ['--per-run', '1', '--margin', '0'];
    const first = runEval(
      context,
      armArgs(context, 'a', ['--sample', '1', ...flags]),
      { EVAL_STUB_COST: '0.50' },
    );
    assert.equal(first.status, EXIT_OK, first.stderr);

    const second = runEval(
      context,
      armArgs(context, 'a', ['--sample', '2', ...flags]),
      { EVAL_STUB_COST: '0.50' },
    );

    assert.equal(second.status, EXIT_NOT_STARTED, second.stderr);
    assert.match(second.stdout, /^meter refused a\/sample-2$/m);
    assert.equal(stubSessions(context.recordDir).length, 1);
  });

  it('numbers the assembled sample k in a free run', () => {
    const context = setup();

    const result = runEval(context, [
      '--fixture',
      context.fixture,
      '--arm',
      'a',
      '--sample',
      '4',
      '--work',
      context.work,
    ]);

    assert.equal(result.status, EXIT_OK, result.stderr);
    assert.match(sampleRootOf(result.stdout), /a[\\/]sample-4$/);
    assert.equal(stubSessions(context.recordDir).length, 0);
  });
});

describe('requireCommittedFixture', () => {
  const root = resolve('/repo');

  it('accepts a directory under packages/internal/evaluations/suites', () => {
    assert.doesNotThrow(() =>
      requireCommittedFixture(
        'packages/internal/evaluations/suites/effort-stage-a',
        root,
      ),
    );
  });

  const refused: [string, string][] = [
    ['a path outside the fixtures', 'packages/cli'],
    [
      'a .. escape out of the fixtures',
      'packages/internal/evaluations/suites/../../bench',
    ],
    ['the fixtures directory itself', 'packages/internal/evaluations/suites'],
    ['an absolute path elsewhere', '/elsewhere/fixture'],
  ];
  for (const [name, path] of refused) {
    it(`refuses ${name}`, () => {
      assert.throws(
        () => requireCommittedFixture(path, root),
        /is not a directory under packages[\\/]internal[\\/]evaluations[\\/]suites/,
      );
    });
  }
});
