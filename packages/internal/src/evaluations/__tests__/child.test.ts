import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  childArgv,
  childEnv,
  runSession,
  writeTrustedConfig,
} from '../child.ts';
import { NO_SLUG_PROMPT, SAMPLE_MODEL, SAMPLE_PROMPT } from '../layout.ts';
import { writeStubClaude } from './stub-claude.ts';

const PER_RUN = 7.5;

const GROUP_REAP_WAIT_MS = 5000;
const GROUP_POLL_MS = 50;

const RECORDING_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const out = process.env.EVAL_STUB_RECORD;
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch {}
appendFileSync(out, JSON.stringify({
  prompt: argv[argv.indexOf('-p') + 1],
  envKeys: Object.keys(process.env),
  stdin,
  argv,
}));
console.log(JSON.stringify({ type: 'result', session_id: 'none', total_cost_usd: 0 }));
`;

/**
 * The error code `kill(-groupLeader, 0)` settles on within `waitMs`, or null while the group
 * still answers. A killed process stays in its group until its parent reaps it, so the group can
 * outlive the kill by a moment.
 */
async function groupErrorWithin(
  groupLeader: number,
  waitMs: number,
): Promise<unknown> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-groupLeader, 0);
    } catch (error) {
      return error instanceof Error && 'code' in error ? error.code : undefined;
    }
    await delay(GROUP_POLL_MS);
  }
  return null;
}

function scratch() {
  return mkdtempSync(join(tmpdir(), 'hr-eval-child-'));
}

async function runRecording(prompt: string) {
  const dir = scratch();
  const stub = writeStubClaude(RECORDING_STUB);
  const recordPath = join(dir, 'record.json');
  const argv = childArgv({ prompt, model: SAMPLE_MODEL, perRun: PER_RUN });
  await runSession({
    cwd: dir,
    outDir: join(dir, 'out'),
    argv,
    env: childEnv({
      PATH: stub.path,
      EVAL_STUB_RECORD: recordPath,
      CLAUDE_X: '1',
      CLAUDECODE: '1',
    }),
    timeoutMinutes: 1,
    home: dir,
  });
  return JSON.parse(readFileSync(recordPath, 'utf8'));
}

describe('child invocation', () => {
  it('sends SAMPLE_PROMPT right after -p and the specified flags', async () => {
    const record = await runRecording(SAMPLE_PROMPT);
    assert.equal(record.prompt, SAMPLE_PROMPT);
    assert.ok(
      record.argv.join(' ').includes('--setting-sources project,local'),
    );
    assert.equal(
      record.argv[record.argv.indexOf('--max-budget-usd') + 1],
      String(PER_RUN),
    );
    assert.ok(!record.argv.includes('--tools'));
  });

  it('builds the no-slug argv with /orchestrate --auto', () => {
    const argv = childArgv({
      prompt: NO_SLUG_PROMPT,
      model: SAMPLE_MODEL,
      perRun: PER_RUN,
    });
    assert.equal(argv[argv.indexOf('-p') + 1], '/orchestrate --auto');
  });

  it('adds --tools only when given, including the empty string', () => {
    const argv = childArgv({
      prompt: 'x',
      model: SAMPLE_MODEL,
      perRun: 1,
      tools: '',
    });
    assert.equal(argv[argv.indexOf('--tools') + 1], '');
  });

  it('disallows the web tools when network is false and adds nothing otherwise', () => {
    const base = ['-p', 'x', '--model', 'haiku', '--permission-mode', 'auto'];
    const common = {
      prompt: 'x',
      model: 'haiku',
      perRun: 1,
    };
    const prefix = [
      ...base,
      '--setting-sources',
      'project,local',
      '--output-format',
      'stream-json',
      '--verbose',
      '--max-budget-usd',
      '1',
    ];

    const closed = childArgv({ ...common, isNetworkAllowed: false });
    const settingsAt = closed.indexOf('--settings');
    assert.deepEqual(closed.slice(0, prefix.length), prefix);
    assert.deepEqual(closed.slice(prefix.length, prefix.length + 2), [
      '--disallowedTools',
      'WebFetch,WebSearch',
    ]);
    assert.equal(settingsAt, prefix.length + 2);
    assert.equal(closed.length, settingsAt + 2);
    assert.deepEqual(JSON.parse(closed[settingsAt + 1]!), {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        network: { allowedDomains: [] },
      },
    });
    assert.ok(!prefix.includes('--settings'));
    assert.deepEqual(childArgv({ ...common, isNetworkAllowed: true }), prefix);
    assert.deepEqual(childArgv(common), prefix);
  });

  it('passes --permission-mode default when asked and auto otherwise', () => {
    const common = { prompt: 'x', model: 'haiku', perRun: 1 };
    function modeOf(argv: string[]) {
      return argv[argv.indexOf('--permission-mode') + 1];
    }
    assert.equal(modeOf(childArgv(common)), 'auto');
    assert.equal(
      modeOf(childArgv({ ...common, permissionMode: 'auto' })),
      'auto',
    );
    assert.equal(
      modeOf(childArgv({ ...common, permissionMode: 'default' })),
      'default',
    );
  });

  it('merges arm settings over the sandbox when network is closed, and emits them alone when open', () => {
    const common = { prompt: 'x', model: 'haiku', perRun: 1 };
    const settings = {
      permissions: { allow: ['Bash(curl:*)'] },
      env: { A: '1' },
    };
    function settingsOf(argv: string[]) {
      assert.equal(argv.filter((arg) => arg === '--settings').length, 1);
      return JSON.parse(argv[argv.indexOf('--settings') + 1]!);
    }
    assert.deepEqual(
      settingsOf(childArgv({ ...common, isNetworkAllowed: false, settings })),
      {
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          allowUnsandboxedCommands: false,
          network: { allowedDomains: [] },
        },
        ...settings,
      },
    );
    assert.deepEqual(
      settingsOf(childArgv({ ...common, isNetworkAllowed: true, settings })),
      settings,
    );
    assert.deepEqual(settingsOf(childArgv({ ...common, settings })), settings);
  });

  it('refuses a sandbox key in arm settings when network is closed', () => {
    assert.throws(
      () =>
        childArgv({
          prompt: 'x',
          model: 'haiku',
          perRun: 1,
          isNetworkAllowed: false,
          settings: { sandbox: { enabled: false } },
        }),
      /sandbox/,
    );
  });

  it('removes every CLAUDE variable and gives the child an empty stdin', async () => {
    const record = await runRecording(SAMPLE_PROMPT);
    assert.deepEqual(
      record.envKeys.filter((name: string) => name.startsWith('CLAUDE')),
      [],
    );
    assert.ok(record.envKeys.includes('EVAL_STUB_RECORD'));
    assert.equal(record.stdin, '');
  });

  it('copies the transcript file and directory and returns the result event', async () => {
    const dir = scratch();
    const home = join(dir, 'home');
    const stub = writeStubClaude(`
import { mkdirSync, writeFileSync } from 'node:fs';
const sid = 'sid-123';
const base = process.env.HOME + '/.claude/projects/some-slug';
mkdirSync(base + '/' + sid + '/subagents', { recursive: true });
writeFileSync(base + '/' + sid + '.jsonl', '{}\\n');
writeFileSync(base + '/' + sid + '/subagents/agent-x.jsonl', '{}\\n');
console.log(JSON.stringify({ type: 'system', session_id: sid }));
console.log('not json');
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 1.25 }));
`);
    const outDir = join(dir, 'out');
    const result = await runSession({
      cwd: dir,
      outDir,
      argv: childArgv({
        prompt: SAMPLE_PROMPT,
        model: SAMPLE_MODEL,
        perRun: PER_RUN,
      }),
      env: { PATH: stub.path, HOME: home },
      timeoutMinutes: 1,
      home,
    });
    assert.equal(result.sessionId, 'sid-123');
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.resultEvent?.total_cost_usd, 1.25);
    assert.ok(existsSync(join(outDir, 'transcripts', 'sid-123.jsonl')));
    assert.ok(
      existsSync(
        join(outDir, 'transcripts', 'sid-123', 'subagents', 'agent-x.jsonl'),
      ),
    );
    assert.ok(existsSync(join(outDir, 'stream.jsonl')));
    assert.ok(existsSync(join(outDir, 'stderr.txt')));
  });

  it('accepts the trust dialog for the root and its real path in a config directory', () => {
    const dir = scratch();
    const root = join(dir, 'root');
    mkdirSync(root);

    const configDir = writeTrustedConfig(join(dir, 'config'), root);

    const config = JSON.parse(
      readFileSync(join(configDir, '.claude.json'), 'utf8'),
    );
    assert.deepEqual(config.projects[root], { hasTrustDialogAccepted: true });
    assert.deepEqual(config.projects[realpathSync(root)], {
      hasTrustDialogAccepted: true,
    });
  });

  it('runs the child under configDir and reads its transcripts from there', async () => {
    const dir = scratch();
    const configDir = join(dir, 'config');
    const recordPath = join(dir, 'config-dir.txt');
    const stub = writeStubClaude(`
import { mkdirSync, writeFileSync } from 'node:fs';
const sid = 'sid-456';
const base = process.env.CLAUDE_CONFIG_DIR + '/projects/-tmp-proj';
mkdirSync(base, { recursive: true });
writeFileSync(base + '/' + sid + '.jsonl', '{}\\n');
writeFileSync(process.env.EVAL_STUB_RECORD, process.env.CLAUDE_CONFIG_DIR);
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0 }));
`);
    const outDir = join(dir, 'out');

    await runSession({
      cwd: dir,
      outDir,
      argv: childArgv({
        prompt: SAMPLE_PROMPT,
        model: SAMPLE_MODEL,
        perRun: PER_RUN,
      }),
      env: { PATH: stub.path, EVAL_STUB_RECORD: recordPath },
      timeoutMinutes: 1,
      home: join(dir, 'empty-home'),
      configDir,
    });

    assert.equal(readFileSync(recordPath, 'utf8'), configDir);
    assert.ok(
      existsSync(join(outDir, 'transcripts', 'sid-456.jsonl')),
      'the transcript under configDir/projects was not copied',
    );
  });

  it('kills the whole process group at the timeout', async () => {
    const dir = scratch();
    const pidFile = join(dir, 'grandchild.pid');
    const stub = writeStubClaude(`
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const grandchild = spawn('sleep', ['60'], { stdio: 'ignore' });
writeFileSync(process.env.EVAL_STUB_PIDFILE, String(process.pid) + '\\n');
setTimeout(() => {}, 60000);
`);
    const result = await runSession({
      cwd: dir,
      outDir: join(dir, 'out'),
      argv: childArgv({
        prompt: SAMPLE_PROMPT,
        model: SAMPLE_MODEL,
        perRun: PER_RUN,
      }),
      env: { PATH: stub.path, EVAL_STUB_PIDFILE: pidFile },
      timeoutMinutes: 0.05,
      home: dir,
    });
    assert.equal(result.timedOut, true);
    const groupLeader = Number(readFileSync(pidFile, 'utf8').trim());
    assert.equal(
      await groupErrorWithin(groupLeader, GROUP_REAP_WAIT_MS),
      'ESRCH',
      'the process group outlived the timeout kill',
    );
  });
});
