import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ensureNewestBuild } from '../../lib/build.ts';
import {
  cases,
  hookCaseEnv,
  scopeCases,
} from '../../../benchmarks/suites/hooks.mjs';

const REPO = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);
const build = ensureNewestBuild('HEAD', { repoDir: REPO });

const SCOPE_CASE_NAMES = [
  'stop-lint-format-fix-scope-off',
  'stop-lint-format-fix-scope-on',
  'stop-lint-format-fix-scope-on-dot',
];
const FIX_BUDGET_OVERRUN_RE =
  /^lint-format-fix: \S+ :: (lint:fix|format:fix) did not finish within the \d+ms fix budget/m;

const SETTINGS_SCRIPT_RE = /\.claude\/scripts\/([\w.-]+)\.mjs/;
const CLEAN_AND_EDITED_STOP_CASES = 2;
const NANOSECONDS_PER_MILLISECOND = 1e6;

const DISPATCH_COMMAND =
  'exec node "$CLAUDE_PROJECT_DIR/.claude/scripts/hook-dispatch.mjs"';

interface BenchCase {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  expectExit?: number[];
  timeoutMs?: number;
  beforeEach: () => void;
}

interface HookGroup {
  hooks: { command: string }[];
}

interface SettingsFile {
  hooks: Record<string, HookGroup[]>;
}

interface WiringFile {
  events: Record<string, { script: string }[]>;
}

interface WiredScript {
  event: string;
  script: string;
}

interface ScopeConfig {
  fix: { commands: string[]; passPaths: boolean };
  targets: { pathPrefix: string }[];
}

interface FakeBuild {
  root: string;
  repoDir: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isBenchCase(value: unknown): value is BenchCase {
  return (
    isObject(value) &&
    typeof value.name === 'string' &&
    typeof value.command === 'string' &&
    Array.isArray(value.args) &&
    typeof value.cwd === 'string' &&
    typeof value.beforeEach === 'function'
  );
}

function toBenchCases(list: readonly unknown[]): BenchCase[] {
  const benchCases = list.filter(isBenchCase);
  assert.equal(benchCases.length, list.length, 'every entry is a BenchCase');
  return benchCases;
}

function isHookGroup(value: unknown): value is HookGroup {
  return (
    isObject(value) &&
    Array.isArray(value.hooks) &&
    value.hooks.every(
      (hook: unknown) => isObject(hook) && typeof hook.command === 'string',
    )
  );
}

function isSettingsFile(value: unknown): value is SettingsFile {
  return (
    isObject(value) &&
    isObject(value.hooks) &&
    Object.values(value.hooks).every(
      (groups) => Array.isArray(groups) && groups.every(isHookGroup),
    )
  );
}

function isWiringFile(value: unknown): value is WiringFile {
  if (!isObject(value) || !isObject(value.events)) return false;
  for (const entries of Object.values(value.events)) {
    if (!Array.isArray(entries)) return false;
    for (const entry of entries as unknown[]) {
      if (!isObject(entry) || typeof entry.script !== 'string') return false;
    }
  }
  return true;
}

function isScopeConfig(value: unknown): value is ScopeConfig {
  return (
    isObject(value) &&
    isObject(value.fix) &&
    Array.isArray(value.fix.commands) &&
    typeof value.fix.passPaths === 'boolean' &&
    Array.isArray(value.targets)
  );
}

function itemAt<TItem>(items: readonly TItem[], index: number): TItem {
  const item = items[index];
  assert.ok(item !== undefined, `item ${index} exists`);
  return item;
}

function scriptArg(benchCase: BenchCase): string {
  return itemAt(benchCase.args, 1);
}

function kebabCase(event: string): string {
  return event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

function readBuildJson(...segments: string[]): unknown {
  const path = join(build.root, '.claude', ...segments);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function readSettings(): SettingsFile {
  const settings = readBuildJson('settings.json');
  assert.ok(isSettingsFile(settings), 'the build has a settings.json');
  return settings;
}

function wiredScripts(): WiredScript[] {
  const settings = readSettings();
  const wiring = readBuildJson('scripts', 'hook-wiring.json');
  const wired: WiredScript[] = [];
  for (const [event, groups] of Object.entries(settings.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        const script = SETTINGS_SCRIPT_RE.exec(hook.command)?.[1];
        assert.ok(script !== undefined, `${hook.command} names a script`);
        if (script !== 'hook-dispatch') {
          wired.push({ event, script });
          continue;
        }
        assert.ok(isWiringFile(wiring), 'the build has a hook-wiring.json');
        const entries = wiring.events[event];
        assert.ok(entries, `the wiring lists ${event}`);
        for (const entry of entries) {
          wired.push({ event, script: entry.script.replace(/\.mjs$/, '') });
        }
      }
    }
  }
  return wired;
}

function hasDispatchHook(groups: HookGroup[]): boolean {
  for (const group of groups) {
    for (const hook of group.hooks) {
      if (hook.command.includes('hook-dispatch')) return true;
    }
  }
  return false;
}

function configOf(benchCase: BenchCase): ScopeConfig {
  const config: unknown = JSON.parse(
    readFileSync(join(benchCase.cwd, '.claude/houserules.config.json'), 'utf8'),
  );
  assert.ok(isScopeConfig(config), `${benchCase.name} has a fix config`);
  return config;
}
function scriptsOf(benchCase: BenchCase): Record<string, unknown> {
  const manifest: unknown = JSON.parse(
    readFileSync(join(benchCase.cwd, 'package.json'), 'utf8'),
  );
  assert.ok(
    isObject(manifest) && isObject(manifest.scripts),
    `${benchCase.name} has package scripts`,
  );
  return manifest.scripts;
}

function runArmCase(
  t: TestContext,
  benchCase: BenchCase,
): { result: SpawnSyncReturns<string>; source: string } {
  const startedAt = process.hrtime.bigint();
  const result = runCase(benchCase);
  const wallMs =
    Number(process.hrtime.bigint() - startedAt) / NANOSECONDS_PER_MILLISECOND;
  t.diagnostic(
    `${benchCase.name} fix hook ran ${wallMs.toFixed(0)}ms, exit=${result.status}`,
  );
  const edited = itemAt(changedPaths(benchCase.cwd), 0);
  return {
    result,
    source: readFileSync(join(benchCase.cwd, edited), 'utf8'),
  };
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function writeFileEnsuringDirectory(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function makeFakeBuild(dir: string, fixerSource: string): FakeBuild {
  const root = join(dir, 'build');
  writeFileEnsuringDirectory(
    join(root, '.gitignore'),
    'node_modules/\npayload-dist/\n.bench-build.json\n',
  );
  writeFileEnsuringDirectory(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'fake',
      scripts: {
        'lint:fix': 'eslint . --fix',
        'format:fix': 'prettier --write .',
      },
    }),
  );
  writeFileEnsuringDirectory(
    join(root, 'packages/api/package.json'),
    '{"name":"@fake/api"}',
  );
  writeFileEnsuringDirectory(
    join(root, 'packages/api/src/index.ts'),
    'export const one = 1;\n',
  );
  writeFileEnsuringDirectory(
    join(root, 'packages/cli/payload-dist/scripts/lint-format-fix.mjs'),
    fixerSource,
  );
  writeFileEnsuringDirectory(join(root, 'node_modules/eslint/index.js'), '');
  writeFileEnsuringDirectory(join(root, 'node_modules/.bin/eslint'), '');
  writeFileEnsuringDirectory(
    join(root, 'packages/api/node_modules/dep/index.js'),
    '',
  );
  runGit(dir, ['init', '-q', '-b', 'main', root]);
  runGit(root, ['config', 'user.name', 'bench']);
  runGit(root, ['config', 'user.email', 'bench@example.invalid']);
  runGit(root, ['add', '-A']);
  runGit(root, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'fake build',
  ]);
  const commit = runGit(root, ['rev-parse', 'HEAD']).trim();
  writeFileEnsuringDirectory(
    join(root, '.bench-build.json'),
    JSON.stringify({ commit }),
  );
  const repoDir = join(dir, 'live');
  runGit(dir, ['clone', '-q', root, repoDir]);
  return { root, repoDir };
}

function runCase(benchCase: BenchCase): SpawnSyncReturns<string> {
  benchCase.beforeEach();
  return spawnSync(benchCase.command, benchCase.args, {
    cwd: benchCase.cwd,
    env: { ...process.env, ...benchCase.env },
    input: benchCase.stdin,
    encoding: 'utf8',
    timeout: benchCase.timeoutMs,
  });
}

function changedPaths(cwd: string): string[] {
  return runGit(cwd, ['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3));
}

function writeWiring(tree: string, scripts: string[]): void {
  writeFileEnsuringDirectory(
    join(tree, '.claude/settings.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: DISPATCH_COMMAND }] },
        ],
      },
    }),
  );
  writeFileEnsuringDirectory(
    join(tree, '.claude/scripts/hook-wiring.json'),
    JSON.stringify({
      version: 1,
      events: { UserPromptSubmit: scripts.map((script) => ({ script })) },
    }),
  );
}

describe('hookCaseEnv', () => {
  it('turns pnpm dependency verification off and points at the project', () => {
    const env = hookCaseEnv('/tmp/home', '/tmp/project');
    assert.equal(env.pnpm_config_verify_deps_before_run, 'false');
    assert.equal(env.CLAUDE_PROJECT_DIR, '/tmp/project');
  });
});

describe('hooks suite', () => {
  let workDir = '';
  let suite: BenchCase[] = [];
  let scopeSuite: BenchCase[] = [];

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'bench-hooks-test-'));
    const all = toBenchCases(
      await cases({ root: build.root, repoDir: REPO, workDir }),
    );
    suite = all.filter(
      (benchCase) => !SCOPE_CASE_NAMES.includes(benchCase.name),
    );
    scopeSuite = all.filter((benchCase) =>
      SCOPE_CASE_NAMES.includes(benchCase.name),
    );
  });

  after(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('appends the three scope cases after the hook cases of a build tree', () => {
    assert.deepEqual(
      scopeSuite.map((benchCase) => benchCase.name),
      SCOPE_CASE_NAMES,
    );
  });

  it('returns one case per wired script, and two per Stop script, plus one dispatcher case per dispatched event', () => {
    const wired = wiredScripts();
    const dispatcherCases = suite.filter((benchCase) =>
      scriptArg(benchCase).includes('/hook-dispatch'),
    );
    const dispatchedEvents: string[] = [];
    for (const [event, groups] of Object.entries(readSettings().hooks)) {
      if (hasDispatchHook(groups)) dispatchedEvents.push(event);
    }
    function eventsOf(script: string): number {
      return wired.filter((entry) => entry.script === script).length;
    }
    function casesFor({ event, script }: WiredScript): BenchCase[] {
      return suite.filter(
        (benchCase) =>
          scriptArg(benchCase).includes(`/${script}`) &&
          !dispatcherCases.includes(benchCase) &&
          (eventsOf(script) === 1 ||
            benchCase.name.startsWith(`${kebabCase(event)}-`)),
      );
    }

    const observed = wired.map(
      (entry) => `${entry.event} ${entry.script} x${casesFor(entry).length}`,
    );

    assert.deepEqual(
      observed,
      wired.map(
        ({ event, script }) =>
          `${event} ${script} x${event === 'Stop' ? CLEAN_AND_EDITED_STOP_CASES : 1}`,
      ),
    );
    assert.equal(
      suite.length,
      observed.length +
        wired.filter(({ event }) => event === 'Stop').length +
        dispatcherCases.length,
    );
    assert.deepEqual(
      dispatcherCases.map((benchCase) => benchCase.name),
      dispatchedEvents.map((event) => `${kebabCase(event)}-hook-dispatch`),
    );
  });

  it('splits each Stop script into a clean-tree and a dirty-tree case', () => {
    const stopScripts = wiredScripts().filter(({ event }) => event === 'Stop');

    const states: (string | undefined)[][] = [];
    for (const { script } of stopScripts) {
      const suffixes: (string | undefined)[] = [];
      for (const benchCase of suite) {
        if (scriptArg(benchCase).includes(`/${script}`))
          suffixes.push(benchCase.name.split('-').pop());
      }
      states.push(suffixes);
    }

    assert.notEqual(
      stopScripts.length,
      0,
      'the wiring lists no Stop script, so this test checks nothing',
    );
    assert.deepEqual(
      states,
      stopScripts.map(() => ['clean', 'dirty']),
    );
  });

  it('names every case uniquely in kebab-case and runs it under workDir', () => {
    const names = suite.map((benchCase) => benchCase.name);

    const misplaced = suite
      .filter(
        (benchCase) =>
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(benchCase.name) ||
          !benchCase.cwd.startsWith(workDir),
      )
      .map((benchCase) => `${benchCase.name} in ${benchCase.cwd}`);

    assert.equal(new Set(names).size, names.length, names.join(', '));
    assert.deepEqual(misplaced, []);
  });

  it('runs every case once to an expected exit status', (t) => {
    const failures: string[] = [];
    const outputs = new Map<string, SpawnSyncReturns<string>>();
    for (const benchCase of suite) {
      benchCase.beforeEach?.();
      const startedAt = process.hrtime.bigint();
      const result = spawnSync(benchCase.command, benchCase.args, {
        cwd: benchCase.cwd,
        env: { ...process.env, ...benchCase.env },
        input: benchCase.stdin,
        encoding: 'utf8',
        timeout: benchCase.timeoutMs ?? 60_000,
      });
      const wallMs =
        Number(process.hrtime.bigint() - startedAt) /
        NANOSECONDS_PER_MILLISECOND;
      const expectExit = benchCase.expectExit ?? [0];
      t.diagnostic(
        `${benchCase.name} exit=${result.status} expect=[${expectExit}] ${wallMs.toFixed(0)}ms`,
      );
      if (
        result.signal !== null ||
        result.status === null ||
        !expectExit.includes(result.status)
      )
        failures.push(
          `${benchCase.name} exited ${result.status} (${result.signal}), expected [${expectExit}]: ${result.stderr}`,
        );
      outputs.set(benchCase.name, result);
    }

    assert.deepEqual(failures, []);
    assert.match(
      outputs.get('ledger-inject')?.stdout ?? '',
      /\[houserules backlog\] BENCH-a1b2c3/,
    );
    assert.match(
      outputs.get('session-context')?.stdout ?? '',
      /\[houserules\] branch: main/,
    );
  });
});

describe('hook wiring source', () => {
  let dir = '';

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'bench-wiring-test-'));
  });

  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('takes the wiring from the build tree, so a script wired only in the live repo is not resolved', async () => {
    const fake = makeFakeBuild(dir, 'process.exit(0);\n');
    writeFileEnsuringDirectory(
      join(fake.root, 'packages/cli/payload-dist/scripts/bench-probe.mjs'),
      'process.exit(0);\n',
    );
    writeWiring(fake.root, ['bench-probe.mjs']);
    writeWiring(fake.repoDir, ['bench-probe.mjs', 'notice-interim.mjs']);

    const suite = toBenchCases(
      await cases({
        root: fake.root,
        repoDir: fake.repoDir,
        workDir: join(dir, 'work'),
      }),
    );

    assert.deepEqual(
      suite.map((benchCase) => benchCase.name),
      ['bench-probe', ...SCOPE_CASE_NAMES],
      'the live wiring names notice-interim.mjs, which the build lacks, so reading it fails with "expected one built notice-interim.mjs"',
    );
  });

  it('adds a dispatcher case ahead of its scripts when the build carries hook-dispatch', async () => {
    const buildDir = join(dir, 'dispatch-build');
    mkdirSync(buildDir);
    const fake = makeFakeBuild(buildDir, 'process.exit(0);\n');
    for (const script of ['bench-probe', 'hook-dispatch'])
      writeFileEnsuringDirectory(
        join(fake.root, `packages/cli/payload-dist/scripts/${script}.mjs`),
        'process.exit(0);\n',
      );
    writeWiring(fake.root, ['bench-probe.mjs']);

    const suite = toBenchCases(
      await cases({
        root: fake.root,
        repoDir: fake.repoDir,
        workDir: join(dir, 'dispatch-work'),
      }),
    );

    assert.deepEqual(
      suite.map((benchCase) => benchCase.name),
      ['user-prompt-submit-hook-dispatch', 'bench-probe', ...SCOPE_CASE_NAMES],
    );
    assert.match(scriptArg(itemAt(suite, 0)), /hook-dispatch\.mjs/);
  });

  it('throws naming the missing settings file when the build tree has none', async () => {
    const root = join(dir, 'bare-build');
    mkdirSync(root, { recursive: true });

    await assert.rejects(
      cases({ root, repoDir: REPO, workDir: join(dir, 'bare-work') }),
      /bare-build\/\.claude\/settings\.json is missing/,
    );
  });
});

describe('scope cases', () => {
  let dir = '';
  let fake: FakeBuild;
  let suite: BenchCase[] = [];
  let armWorkDir = '';
  let armSuite: BenchCase[] | undefined;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'bench-scope-test-'));
    fake = makeFakeBuild(dir, 'process.exit(2);\n');
    suite = toBenchCases(
      scopeCases({
        root: fake.root,
        repoDir: fake.repoDir,
        workDir: join(dir, 'work'),
      }),
    );
  });

  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (armWorkDir) rmSync(armWorkDir, { recursive: true, force: true });
  });

  function byName(name: string): BenchCase {
    const found = suite.find((benchCase) => benchCase.name === name);
    assert.ok(found, `no case ${name}`);
    return found;
  }

  it('refuses to run against the live repository as its own build', () => {
    assert.throws(
      () => scopeCases({ root: REPO, repoDir: REPO, workDir: dir }),
      /scope cases need a build tree/,
    );
  });

  it('returns the off, on, and on-dot cases', () => {
    assert.deepEqual(
      suite.map((benchCase) => benchCase.name),
      SCOPE_CASE_NAMES,
    );
  });

  it('sets each arm to its fix commands and passPaths setting', () => {
    const observed = suite.map((benchCase) => {
      benchCase.beforeEach();
      const { commands, passPaths } = configOf(benchCase).fix;
      return [benchCase.name, commands, passPaths];
    });

    assert.deepEqual(observed, [
      ['stop-lint-format-fix-scope-off', ['lint:fix', 'format:fix'], false],
      [
        'stop-lint-format-fix-scope-on',
        ['lint:fix:paths', 'format:paths'],
        true,
      ],
      ['stop-lint-format-fix-scope-on-dot', ['lint:fix', 'format:fix'], true],
    ]);
  });

  it("defines each arm's scripts in the fixture package.json", () => {
    for (const benchCase of suite) {
      benchCase.beforeEach();
      const scripts = scriptsOf(benchCase);
      for (const command of configOf(benchCase).fix.commands)
        assert.ok(command in scripts, `${benchCase.name}: ${command}`);
    }
    assert.equal(
      scriptsOf(itemAt(suite, 0))['format:paths'],
      'prettier --cache --write',
    );
    assert.equal(scriptsOf(itemAt(suite, 0))['lint:fix:paths'], 'eslint --fix');
  });

  it('leaves exactly one changed .ts path, under a configured target', () => {
    for (const benchCase of suite) {
      benchCase.beforeEach();
      const changed = changedPaths(benchCase.cwd);
      assert.equal(changed.length, 1, `${benchCase.name}: ${changed}`);
      const changedPath = itemAt(changed, 0);
      assert.match(changedPath, /\.ts$/);
      assert.ok(
        configOf(benchCase).targets.some((target) =>
          changedPath.startsWith(target.pathPrefix),
        ),
        `${benchCase.name}: ${changedPath}`,
      );
    }
  });

  it('restores the repository before each run', () => {
    const benchCase = byName('stop-lint-format-fix-scope-off');
    benchCase.beforeEach();
    writeFileEnsuringDirectory(join(benchCase.cwd, 'stray.ts'), 'x');
    benchCase.beforeEach();

    assert.deepEqual(changedPaths(benchCase.cwd), [
      'packages/api/src/index.ts',
    ]);
  });

  it('makes the root node_modules a directory of links into the build', () => {
    const benchCase = itemAt(suite, 0);
    const modules = join(benchCase.cwd, 'node_modules');

    assert.ok(lstatSync(modules).isDirectory());
    assert.deepEqual(readdirSync(modules).sort(), ['.bin', 'eslint']);
    for (const entry of readdirSync(modules))
      assert.equal(
        realpathSync(join(modules, entry)),
        realpathSync(join(fake.root, 'node_modules', entry)),
      );
    assert.equal(
      realpathSync(join(benchCase.cwd, 'packages/api/node_modules')),
      realpathSync(join(fake.root, 'packages/api/node_modules')),
    );
  });

  it('leaves the build tree untouched, even when the fixer exits midway', () => {
    for (const benchCase of suite) {
      const result = runCase(benchCase);
      assert.equal(result.status, 2);
    }

    assert.equal(runGit(fake.root, ['status', '--porcelain']), '');
    assert.deepEqual(readdirSync(join(fake.root, 'node_modules')).sort(), [
      '.bin',
      'eslint',
    ]);
    assert.deepEqual(readdirSync(join(fake.root, 'node_modules/eslint')), [
      'index.js',
    ]);
  });

  async function armCase(name: string): Promise<BenchCase> {
    if (!armSuite) {
      armWorkDir = mkdtempSync(join(tmpdir(), 'bench-scope-arm-test-'));
      armSuite = toBenchCases(
        await cases({
          root: build.root,
          repoDir: REPO,
          workDir: armWorkDir,
        }),
      );
    }
    const benchCase = armSuite.find((candidate) => candidate.name === name);
    assert.ok(benchCase, `no case ${name}`);
    return benchCase;
  }

  it('stop-lint-format-fix-scope-off leaves the edit as written', async () => {
    const benchCase = await armCase('stop-lint-format-fix-scope-off');

    const result = runCase(benchCase);
    const edited = itemAt(changedPaths(benchCase.cwd), 0);
    const source = readFileSync(join(benchCase.cwd, edited), 'utf8');

    assert.equal(result.status, 0, result.stderr);
    assert.match(
      source,
      /^export const {3}benchScope {2}= {2}1 ;$/m,
      'a Stop with fix.passPaths off runs no fix step, so the dirty edit survives',
    );
  });

  it('stop-lint-format-fix-scope-on reformats the edit', async (t) => {
    const benchCase = await armCase('stop-lint-format-fix-scope-on');

    const { result, source } = runArmCase(t, benchCase);

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /lint-format-fix: skipped/);
    assert.match(source, /^export const benchScope = 1;$/m);
    assert.doesNotMatch(source, /benchScope {2}=/);
  });

  it('stop-lint-format-fix-scope-on-dot reformats the edit, or names the step that outran the fix budget', async (t) => {
    const benchCase = await armCase('stop-lint-format-fix-scope-on-dot');

    const { result, source } = runArmCase(t, benchCase);
    const isReformatted =
      /^export const benchScope = 1;$/m.test(source) &&
      !/benchScope {2}=/.test(source);
    const hasOverrunNotice = FIX_BUDGET_OVERRUN_RE.test(result.stderr);

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /lint-format-fix: skipped/);
    assert.ok(
      isReformatted || hasOverrunNotice,
      `the whole-tree fix neither reformatted the edit nor reported a budget overrun. stderr: ${result.stderr}\nsource: ${source}`,
    );
  });
});
