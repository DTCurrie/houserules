import { describe, expect, it, onTestFinished } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { exitCodeFor, resolveDeadlineMs } from '../run-bounded.mjs';

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'run-bounded.mts',
);
const POLL_MS = 25;
const WAIT_LIMIT_MS = 10_000;
const SYNC_LIMIT_MS = 20_000;
const LIST_LINE = /^(\d+) \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z (.+)$/;
const STALE_LSTART = 'Thu Jan  1 00:00:00 1970';

interface Sandbox {
  directory: string;
  env: NodeJS.ProcessEnv;
  tmpRuns: string;
}

function buildSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'run-bounded-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'work');
  const fakeTmp = join(root, 'tmp');
  mkdirSync(directory);
  mkdirSync(fakeTmp);
  return {
    directory,
    env: { ...process.env, TMPDIR: fakeTmp },
    tmpRuns: join(fakeTmp, 'houserules-runs'),
  };
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(result.stderr);
}

function initRepo(directory: string): void {
  git(directory, 'init', '-q');
  git(directory, 'commit', '-q', '--allow-empty', '-m', 'init');
}

function runWrapper(sandbox: Sandbox, args: string[], cwd = sandbox.directory) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    env: sandbox.env,
    encoding: 'utf8',
    timeout: SYNC_LIMIT_MS,
  });
}

function startWrapper(
  sandbox: Sandbox,
  args: string[],
  cwd = sandbox.directory,
) {
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    cwd,
    env: sandbox.env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; stderr: string }>(
    (resolve) => child.on('exit', (code) => resolve({ code, stderr })),
  );
  onTestFinished(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });
  return { child, exited };
}

function isAlive(pid: number): boolean {
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
  });
  const stat = result.stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

async function waitFor(predicate: () => boolean): Promise<boolean> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > WAIT_LIMIT_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}

async function waitForDeath(pid: number): Promise<boolean> {
  return waitFor(() => !isAlive(pid));
}

async function readPidFile(path: string): Promise<number> {
  await waitFor(() => existsSync(path) && readFileSync(path, 'utf8') !== '');
  return Number(readFileSync(path, 'utf8').trim());
}

function listLines(sandbox: Sandbox, tag: string, cwd?: string): string[] {
  const result = runWrapper(sandbox, ['list', '--tag', tag], cwd);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.split('\n').filter(Boolean);
}

async function waitForListed(
  sandbox: Sandbox,
  tag: string,
  count: number,
  cwd?: string,
): Promise<number[]> {
  let pgids: number[] = [];
  await waitFor(() => {
    pgids = listLines(sandbox, tag, cwd).map((line) =>
      Number(LIST_LINE.exec(line)?.[1]),
    );
    return pgids.length === count;
  });
  return pgids;
}

function startUnrelatedSleep(): number {
  const unrelated = spawn('sleep', ['1000'], { stdio: 'ignore' });
  onTestFinished(() => {
    unrelated.kill('SIGKILL');
  });
  return unrelated.pid!;
}

function writeRecord(
  directory: string,
  pgid: number,
  tag: string,
  lstart: string,
): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${pgid}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      pgid,
      command: 'sleep 1000',
      tag,
      started: '2026-12-08T10:00:00.000Z',
      deadlineMs: 900000,
      lstart,
    }),
  );
  return path;
}

describe('resolveDeadlineMs', () => {
  it.each([
    [5000, {}, 5000],
    [5000, { orchestrate: { backgroundTimeoutMs: 60000 } }, 5000],
    [undefined, { orchestrate: { backgroundTimeoutMs: 60000 } }, 60000],
    [undefined, {}, 900000],
    [undefined, { orchestrate: { maxWorkers: 4 } }, 900000],
    [undefined, { orchestrate: { backgroundTimeoutMs: 0 } }, 900000],
  ])('flag %s with config %j gives %i', (flag, config, expected) => {
    expect(resolveDeadlineMs(flag, config)).toBe(expected);
  });
});

describe('exitCodeFor', () => {
  it.each([
    [0, null, 0],
    [3, null, 3],
    [null, 'SIGKILL', 137],
    [null, 'SIGTERM', 143],
  ] as const)('code %s and signal %s give %i', (code, signal, expected) => {
    expect(exitCodeFor(code, signal)).toBe(expected);
  });
});

describe('run-bounded.mjs wrapper', () => {
  it('kills a command and its child past the deadline, exits 124, and removes its record', async () => {
    const sandbox = buildSandbox();
    const shellPidFile = join(sandbox.directory, 'sh.pid');
    const childPidFile = join(sandbox.directory, 'child.pid');

    const result = runWrapper(sandbox, [
      '--timeout-ms',
      '300',
      '--grace-ms',
      '200',
      '--',
      `echo $$ > ${shellPidFile}; sleep 1000 & echo $! > ${childPidFile}; wait`,
    ]);

    expect(result.status, result.stderr).toBe(124);
    expect(result.stderr).toBe('timed out after 0.3s\n');
    const shellPid = await readPidFile(shellPidFile);
    const childPid = await readPidFile(childPidFile);
    expect(await waitForDeath(shellPid), 'the command is dead').toBe(true);
    expect(await waitForDeath(childPid), 'the child it started is dead').toBe(
      true,
    );
    expect(readdirSync(sandbox.tmpRuns)).toEqual([]);
  });

  it('kills a command that ignores SIGTERM once the grace passes', async () => {
    const sandbox = buildSandbox();
    const pidFile = join(sandbox.directory, 'stubborn.pid');

    const result = runWrapper(sandbox, [
      '--timeout-ms',
      '200',
      '--grace-ms',
      '200',
      '--',
      'sh',
      '-c',
      `trap '' TERM; echo $$ > ${pidFile}; while :; do sleep 0.05; done`,
    ]);

    expect(result.status, result.stderr).toBe(124);
    expect(result.stderr).toBe('timed out after 0.2s\n');
    expect(
      await waitForDeath(await readPidFile(pidFile)),
      'SIGKILL after the grace ended the command',
    ).toBe(true);
  });

  it.each([
    [['sh', '-c', 'echo out; echo err >&2; exit 3'], 3, 'out\n', 'err\n'],
    [[`printf '%s\\n' "a  b"`], 0, 'a  b\n', ''],
    [['kill -9 $$'], 137, '', ''],
  ])(
    'passes %j through with its exit code and output',
    (command, status, stdout, stderr) => {
      const sandbox = buildSandbox();

      const result = runWrapper(sandbox, [
        '--timeout-ms',
        '10000',
        '--',
        ...command,
      ]);

      expect([result.status, result.stdout, result.stderr]).toEqual([
        status,
        stdout,
        stderr,
      ]);
    },
  );

  it('reads its deadline from orchestrate.backgroundTimeoutMs when no flag is given', () => {
    const sandbox = buildSandbox();
    initRepo(sandbox.directory);
    mkdirSync(join(sandbox.directory, '.claude'));
    writeFileSync(
      join(sandbox.directory, '.claude', 'houserules.config.json'),
      JSON.stringify({ orchestrate: { backgroundTimeoutMs: 250 } }),
    );

    const result = runWrapper(sandbox, [
      '--grace-ms',
      '100',
      '--',
      'sleep 1000',
    ]);

    expect(result.status, result.stderr).toBe(124);
    expect(result.stderr).toBe('timed out after 0.25s\n');
  });

  it('kills its group and removes its record when it gets SIGTERM itself', async () => {
    const sandbox = buildSandbox();
    const run = startWrapper(sandbox, [
      '--tag',
      'signal',
      '--grace-ms',
      '200',
      '--',
      'sleep',
      '1000',
    ]);
    const [pgid] = await waitForListed(sandbox, 'signal', 1);

    run.child.kill('SIGTERM');

    expect((await run.exited).code).toBe(143);
    expect(await waitForDeath(pgid!), 'the group is dead').toBe(true);
    expect(readdirSync(sandbox.tmpRuns)).toEqual([]);
  });

  it('does not reach a grandchild that left the process group, which outlives the timeout', async () => {
    const sandbox = buildSandbox();
    const pidFile = join(sandbox.directory, 'escaped.pid');
    const escaper = join(sandbox.directory, 'escape.mjs');
    writeFileSync(
      escaper,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const child = spawn('sleep', ['1000'], { detached: true, stdio: 'ignore' });",
        'writeFileSync(process.argv[2], String(child.pid));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const result = runWrapper(sandbox, [
      '--timeout-ms',
      '1500',
      '--grace-ms',
      '200',
      '--',
      process.execPath,
      escaper,
      pidFile,
    ]);
    const escapedPid = await readPidFile(pidFile);
    onTestFinished(() => {
      process.kill(escapedPid, 'SIGKILL');
    });

    expect(result.status, result.stderr).toBe(124);
    expect(
      isAlive(escapedPid),
      'the detached grandchild is outside the group, so no group signal reaches it',
    ).toBe(true);
  });
});

describe('run-bounded.mjs list and reap', () => {
  it('reaps only the runs of the given tag', async () => {
    const sandbox = buildSandbox();
    initRepo(sandbox.directory);
    const first = startWrapper(sandbox, [
      '--tag',
      'plan-a/4',
      '--',
      'sleep 1000',
    ]);
    const second = startWrapper(sandbox, [
      '--tag',
      'plan-a/4',
      '--',
      'sleep 1000',
    ]);
    startWrapper(sandbox, ['--tag', 'plan-b/4', '--', 'sleep', '1000']);
    const tagged = await waitForListed(sandbox, 'plan-a/4', 2);
    const [other] = await waitForListed(sandbox, 'plan-b/4', 1);

    const result = runWrapper(sandbox, [
      'reap',
      '--tag',
      'plan-a/4',
      '--grace-ms',
      '200',
    ]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean).sort()).toEqual(
      tagged.map((pgid) => `reaped ${pgid} sleep 1000`).sort(),
    );
    expect((await first.exited).code).toBe(143);
    expect((await second.exited).code).toBe(143);
    for (const pgid of tagged)
      expect(await waitForDeath(pgid), `reaped group ${pgid} is dead`).toBe(
        true,
      );
    expect(
      isAlive(other!),
      'a run tagged plan-b/4 must survive a reap of plan-a/4',
    ).toBe(true);
    expect(listLines(sandbox, 'plan-a/4')).toEqual([]);
    expect(listLines(sandbox, 'plan-b/4')).toHaveLength(1);
    expect(listLines(sandbox, 'plan-b/4')[0]).toMatch(LIST_LINE);
    expect(listLines(sandbox, 'plan-b/4')[0]).toMatch(/ sleep 1000$/);
  });

  it('removes a stale record without signaling the process that reused its pgid', () => {
    const sandbox = buildSandbox();
    const unrelatedPid = startUnrelatedSleep();
    const gonePid = spawnSync('true').pid;
    const reused = writeRecord(
      sandbox.tmpRuns,
      unrelatedPid,
      'stale',
      STALE_LSTART,
    );
    const gone = writeRecord(sandbox.tmpRuns, gonePid, 'stale', STALE_LSTART);
    const otherTag = writeRecord(
      sandbox.tmpRuns,
      999_999,
      'kept',
      STALE_LSTART,
    );

    const result = runWrapper(sandbox, [
      'reap',
      '--tag',
      'stale',
      '--grace-ms',
      '100',
    ]);

    expect([result.status, result.stdout]).toEqual([0, '']);
    expect([
      existsSync(reused),
      existsSync(gone),
      existsSync(otherTag),
    ]).toEqual([false, false, true]);
    expect(
      isAlive(unrelatedPid),
      'a process that reused a stale pgid is never signaled',
    ).toBe(true);
  });

  it('lists nothing for a stale record and removes it', () => {
    const sandbox = buildSandbox();
    const unrelatedPid = startUnrelatedSleep();
    const reused = writeRecord(
      sandbox.tmpRuns,
      unrelatedPid,
      'stale',
      STALE_LSTART,
    );

    const result = runWrapper(sandbox, ['list', '--tag', 'stale']);

    expect([result.status, result.stdout, existsSync(reused)]).toEqual([
      0,
      '',
      false,
    ]);
    expect(
      isAlive(unrelatedPid),
      'a process that reused a stale pgid is never signaled',
    ).toBe(true);
  });

  it('lists a run started in a linked worktree from the main checkout', async () => {
    const sandbox = buildSandbox();
    initRepo(sandbox.directory);
    const worktree = join(dirname(sandbox.directory), 'linked');
    git(sandbox.directory, 'worktree', 'add', '-q', '-b', 'linked', worktree);
    const run = startWrapper(
      sandbox,
      ['--tag', 'wt/1', '--', 'sleep 1000'],
      worktree,
    );

    const [pgid] = await waitForListed(sandbox, 'wt/1', 1);

    expect(
      existsSync(
        join(sandbox.directory, '.git', 'houserules', 'runs', `${pgid}.json`),
      ),
    ).toBe(true);
    const result = runWrapper(sandbox, [
      'reap',
      '--tag',
      'wt/1',
      '--grace-ms',
      '200',
    ]);
    expect(result.stdout).toBe(`reaped ${pgid} sleep 1000\n`);
    expect((await run.exited).code).toBe(143);
  });
});
