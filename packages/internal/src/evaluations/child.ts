import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { STDERR, STREAM, TRANSCRIPTS } from './layout.ts';

const MS_PER_MINUTE = 60_000;
/** The file under a Claude Code config directory that holds per-project state. */
const CONFIG_FILE = '.claude.json';
/** The built-in tools that reach the network. Bash is covered by `NETWORK_SANDBOX`. */
const NETWORK_TOOLS = 'WebFetch,WebSearch';
/**
 * The `--settings` JSON that sandboxes Bash with no allowed network domains. `failIfUnavailable`
 * makes a platform that cannot sandbox (Linux without bubblewrap and socat) abort the session
 * instead of running Bash unsandboxed, and `allowUnsandboxedCommands: false` removes the retry
 * outside the sandbox. `--settings` sits above the project and local files that
 * `--setting-sources project,local` loads, so the sample repo cannot turn it off.
 */
const NETWORK_SANDBOX = {
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: [] },
  },
};

/** One parsed line of a child's `stream.jsonl`. */
export type StreamEvent = Record<string, unknown>;

export interface SessionResult extends SessionOutcome {
  sessionId: string | null;
  resultEvent: StreamEvent | null;
}

interface ChildArgvOptions {
  prompt: string;
  model: string;
  perRun: number;
  tools?: string | undefined;
  isNetworkAllowed?: boolean | undefined;
  permissionMode?: 'auto' | 'default' | undefined;
  settings?: Record<string, unknown> | undefined;
}

interface SessionOptions {
  cwd: string;
  outDir: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  timeoutMinutes: number;
  home: string;
  configDir?: string | undefined;
}

interface SessionOutcome {
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * The argv after `claude` for one child session, prompt right after `-p`.
 *
 * @param options
 *   `tools`, when set, adds `--tools <value>`, as preflight probe (a) passes `""`. `isNetworkAllowed`
 *   `false` adds `--disallowedTools WebFetch,WebSearch` and `--settings` with `NETWORK_SANDBOX`. `true` or absent adds nothing, so the
 *   preflight calls, which pass none, keep their argv. `permissionMode` absent means `auto`.
 *   `settings` is one `--settings` JSON: merged over `NETWORK_SANDBOX` when the network is closed
 *   (a `sandbox` key then throws), or alone otherwise.
 */
export function childArgv(options: ChildArgvOptions): string[] {
  const isClosed = options.isNetworkAllowed === false;
  if (
    isClosed &&
    options.settings !== undefined &&
    'sandbox' in options.settings
  ) {
    throw new Error(
      'settings must not set "sandbox" while the network is closed, since the runner owns it',
    );
  }
  const argv = [
    '-p',
    options.prompt,
    '--model',
    options.model,
    '--permission-mode',
    options.permissionMode ?? 'auto',
    '--setting-sources',
    'project,local',
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-budget-usd',
    String(options.perRun),
  ];
  if (options.tools !== undefined) argv.push('--tools', options.tools);
  if (isClosed) argv.push('--disallowedTools', NETWORK_TOOLS);
  if (isClosed || options.settings !== undefined) {
    const merged = isClosed
      ? { ...NETWORK_SANDBOX, ...options.settings }
      : options.settings;
    argv.push('--settings', JSON.stringify(merged));
  }
  return argv;
}

/** A copy of `env` with every variable whose name starts with `CLAUDE` removed. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('CLAUDE')),
  );
}

/** `claude --version` under `childEnv(env)`, trimmed. */
export function claudeVersion(env: NodeJS.ProcessEnv): string {
  const result = spawnSync('claude', ['--version'], {
    env: childEnv(env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  return result.stdout.trim();
}

/**
 * Writes a Claude Code config directory whose only content is the trust dialog accepted for
 * `root`. A child given it as `CLAUDE_CONFIG_DIR` loads the project's skills-directory plugins
 * and keeps its `permissions.allow` entries, which an untrusted headless session drops. The key is
 * written for `root` and for its real path, since a temp dir is often reached through a symlink.
 * `root` must be a main checkout: in a git worktree the lookup reads the main repository's path.
 *
 * @param configDir Created if missing.
 * @param root The sample root the child runs in.
 * @returns `configDir`.
 */
export function writeTrustedConfig(configDir: string, root: string): string {
  mkdirSync(configDir, { recursive: true });
  const trusted = { hasTrustDialogAccepted: true };
  const projects = { [root]: trusted, [realpathSync(root)]: trusted };
  writeFileSync(
    join(configDir, CONFIG_FILE),
    `${JSON.stringify({ projects }, null, 2)}\n`,
  );
  return configDir;
}

/**
 * Runs one child session in `cwd` with no shell and stdin from `/dev/null`. Writes stdout to
 * `<outDir>/stream.jsonl` and stderr to `<outDir>/stderr.txt`, kills the whole process group at
 * `timeoutMinutes`, then copies `<session_id>.jsonl` and `<session_id>/` from whichever
 * `<home>/.claude/projects/*\/` holds them into `<outDir>/transcripts/`.
 *
 * @param options `env` is used as given, so the caller passes `childEnv(...)`. With `configDir`,
 *   the child gets it as `CLAUDE_CONFIG_DIR` and its transcripts are read from there, not `home`.
 * @returns `resultEvent` is the last `type: "result"` line of the stream, parsed.
 */
export async function runSession(
  options: SessionOptions,
): Promise<SessionResult> {
  const { cwd, outDir, argv, timeoutMinutes, home, configDir } = options;
  const env =
    configDir === undefined
      ? options.env
      : { ...options.env, CLAUDE_CONFIG_DIR: configDir };
  const projectsDir =
    configDir === undefined
      ? join(home, '.claude', 'projects')
      : join(configDir, 'projects');
  mkdirSync(outDir, { recursive: true });
  const streamPath = join(outDir, STREAM);
  const stdinFd = openSync('/dev/null', 'r');
  const stdoutFd = openSync(streamPath, 'w');
  const stderrFd = openSync(join(outDir, STDERR), 'w');

  let outcome: SessionOutcome;
  try {
    outcome = await spawnWithTimeout({
      argv,
      cwd,
      env,
      stdio: [stdinFd, stdoutFd, stderrFd],
      timeoutMinutes,
    });
  } finally {
    closeSync(stdinFd);
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  const { exitCode, timedOut } = outcome;

  const events = readStream(streamPath);
  const sessionEvent = events.findLast(
    (event) => typeof event.session_id === 'string',
  );
  const sessionId =
    typeof sessionEvent?.session_id === 'string'
      ? sessionEvent.session_id
      : null;
  const resultEvent =
    events.findLast((event) => event.type === 'result') ?? null;
  if (sessionId !== null) copyTranscripts(projectsDir, sessionId, outDir);
  return { exitCode, timedOut, sessionId, resultEvent };
}

function isRecord(value: unknown): value is StreamEvent {
  return value !== null && typeof value === 'object';
}

/** Parses a `stream.jsonl` file: every JSON line, skipping lines that do not parse. */
function readStream(streamPath: string): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const line of readFileSync(streamPath, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) events.push(parsed);
    } catch {
      // A truncated line from a killed child is expected.
    }
  }
  return events;
}

function copyTranscripts(
  projectsDir: string,
  sessionId: string,
  outDir: string,
): void {
  if (!existsSync(projectsDir)) return;
  const target = join(outDir, TRANSCRIPTS);
  for (const slug of readdirSync(projectsDir)) {
    for (const name of [`${sessionId}.jsonl`, sessionId]) {
      const source = join(projectsDir, slug, name);
      if (!existsSync(source)) continue;
      mkdirSync(target, { recursive: true });
      cpSync(source, join(target, name), { recursive: true });
    }
  }
}

/** Spawns `claude` detached and kills its whole process group after `timeoutMinutes`. */
function spawnWithTimeout(options: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: number[];
  timeoutMinutes: number;
}): Promise<SessionOutcome> {
  const { argv, cwd, env, stdio, timeoutMinutes } = options;
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = spawn('claude', argv, { cwd, env, stdio, detached: true });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    }, timeoutMinutes * MS_PER_MINUTE);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut });
    });
  });
}
