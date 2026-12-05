#!/usr/bin/env node
/**
 * Gives one planned phase its own git worktree under `.claude/worktrees/`, then carries its edits
 * back to the main working tree as a patch.
 *
 * Usage:
 *   phase-worktree.mjs create <plan> <phase>
 *   phase-worktree.mjs patch <root>
 *   phase-worktree.mjs check <patch> [--domain <root,root | root root>]
 *   phase-worktree.mjs apply <patch>...
 *   phase-worktree.mjs remove <root> [--discard]
 *
 * `create` adds a detached worktree at `HEAD` named `<plan>-<phase>`, with `/` in the plan slug
 * written as `-`. It seeds the worktree with the main checkout's `git diff HEAD` and its untracked
 * files that are not ignored, stages all of it in the worktree's own index, and records that
 * index's tree id in `houserules-base` inside the worktree's git directory. It prints exactly
 * three lines: `root: <absolute path>`, `base: <tree id>`, and `install: <command>`, where the
 * command is the lockfile's offline install, or `none`. It never runs the install. When a Bash
 * sandbox denies the git write, it exits 2 with a line naming `sandbox.filesystem.allowWrite`.
 *
 * `patch` writes one binary patch of the worktree against its recorded base to
 * `houserules.patch` in the worktree's git directory, then prints `patch: <path>`,
 * `paths: <n>`, and one touched path per line. No change since seeding writes an empty patch.
 *
 * `check` exits 0 when the patch applies to the main working tree as it stands and every path
 * sits under a `--domain` root, which is relative to the repository root. Roots are comma-separated or
 * space-separated, and run up to the next `--` flag, so put `<patch>` before `--domain`. Otherwise it prints one
 * line per failing path, `outside-domain <path>` or `does-not-apply <path>`, and exits 1.
 *
 * `apply` checks every patch, in the order given, against a scratch copy of the paths they
 * touch, then applies all of them to the main working tree, unstaged, or none. A patch that
 * `patch` wrote is marked applied, which is what lets `remove` drop its worktree.
 *
 * `remove` refuses a root outside `.claude/worktrees/`, and refuses a worktree whose current
 * patch is not empty and not applied, unless `--discard` is passed.
 *
 * The main checkout is resolved through the git common directory, so every subcommand works from
 * inside any worktree. Nothing here runs `git add`, `git commit`, or `git stash` against the main
 * checkout. Exit 0 is a pass, 1 a finding or a refusal, 2 a usage error or a failed git call.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const GIT_MAX_BYTES = 256 * 1024 * 1024;
const WORKTREES_DIR = join('.claude', 'worktrees');
const BASE_FILE = 'houserules-base';
const PATCH_FILE = 'houserules.patch';
const APPLIED_FILE = 'houserules-applied';
/** The text git prints when a Bash sandbox denies a write under `.git/`. */
const SANDBOX_DENIAL_MESSAGE = 'Operation not permitted';
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const USAGE = [
  'usage: phase-worktree.mjs create <plan> <phase>',
  '       phase-worktree.mjs patch <root>',
  '       phase-worktree.mjs check <patch> [--domain <root,root | root root>]',
  '       phase-worktree.mjs apply <patch>...',
  '       phase-worktree.mjs remove <root> [--discard]',
].join('\n');
/** Lockfiles in the order an install command is chosen from, first match wins. */
const INSTALL_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['pnpm-lock.yaml', 'pnpm install --offline --frozen-lockfile'],
  ['package-lock.json', 'npm ci --offline'],
  ['yarn.lock', 'yarn install --frozen-lockfile --offline'],
];
/** A patch header naming the old path of a rename or copy. */
const sourceHeader = /^(?:rename|copy) from (.+)$/gm;
/** The single-letter escapes git's C-style path quoting writes, and the bytes they stand for. */
const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '"': 0x22,
  '\\': 0x5c,
};
const OCTAL_ESCAPE = /^[0-7]{3}/;
const OCTAL_RADIX = 8;
/** A finding or a refusal. */
const EXIT_FINDING = 1;
/** A usage error or a failed git call. */
const EXIT_USAGE = 2;
const subcommands: Record<string, (args: string[], cwd: string) => string> = {
  create,
  patch,
  check,
  apply,
  remove,
};
type StopStatus = typeof EXIT_FINDING | typeof EXIT_USAGE;

interface RunResult {
  status: 0 | StopStatus;
  stdout: string;
  stderr: string;
}

/**
 * Ends a subcommand early. Findings, one per line, go to stdout. Refusals and usage errors go to
 * stderr.
 */
class Stop extends Error {
  readonly status: StopStatus;
  readonly stream: 'stdout' | 'stderr';

  constructor(
    status: StopStatus,
    message: string,
    stream: 'stdout' | 'stderr' = 'stderr',
  ) {
    super(message);
    this.status = status;
    this.stream = stream;
  }
}

function gitBytes(args: string[], cwd: string, input?: Buffer): Buffer {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    input,
    maxBuffer: GIT_MAX_BYTES,
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.toString().trim() ?? String(result.error);
    throw new Stop(
      EXIT_USAGE,
      `phase-worktree: git ${args[0]} failed: ${detail}`,
    );
  }
  return result.stdout;
}

function gitText(args: string[], cwd: string): string {
  return gitBytes(args, cwd).toString('utf8').trim();
}

/** The stderr of a git call that is allowed to fail, or null when it passed. */
function gitFailure(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BYTES,
  });
  if (result.error) return String(result.error);
  return result.status === 0 ? null : result.stderr.trim();
}

/** The main checkout's root, read through the common git directory every worktree shares. */
function mainRoot(cwd: string): string {
  const commonDir = gitText(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    cwd,
  );
  return dirname(commonDir);
}

function worktreeGitDir(root: string): string {
  return gitText(['rev-parse', '--absolute-git-dir'], root);
}

function splitNul(bytes: Buffer): string[] {
  return bytes
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry !== '');
}

function installCommand(main: string): string {
  const match = INSTALL_COMMANDS.find(([lockfile]) =>
    existsSync(join(main, lockfile)),
  );
  return match ? match[1] : 'none';
}

/** Copies one path, keeping a symlink a symlink and a file's mode bits. */
function copyEntry(from: string, to: string): void {
  const stat = lstatSync(from);
  mkdirSync(dirname(to), { recursive: true });
  if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), to);
    return;
  }
  copyFileSync(from, to);
  chmodSync(to, stat.mode);
}

/** Whether a repository-relative path, as git prints it, sits under `.claude/worktrees/`. */
function isInsideWorktrees(path: string): boolean {
  return path === WORKTREES_DIR || path.startsWith(`${WORKTREES_DIR}/`);
}

/** Runs `git worktree add`, and on a sandbox denial names the setting that allows the write. */
function addWorktree(main: string, root: string): void {
  try {
    gitBytes(['worktree', 'add', '--quiet', '--detach', root, 'HEAD'], main);
  } catch (error) {
    if (
      !(error instanceof Stop) ||
      !error.message.includes(SANDBOX_DENIAL_MESSAGE)
    )
      throw error;
    const allowed = [
      join(main, '.git', 'worktrees'),
      join(main, WORKTREES_DIR),
    ];
    throw new Stop(
      error.status,
      `${error.message}\nphase-worktree: a Bash sandbox denied the write. Add ${JSON.stringify(allowed)} to sandbox.filesystem.allowWrite in .claude/settings.local.json, then restart the session.`,
    );
  }
}

function create(args: string[], cwd: string): string {
  const [plan, phase, ...rest] = args;
  if (plan === undefined || phase === undefined || rest.length > 0) {
    throw new Stop(EXIT_USAGE, USAGE);
  }
  const segments = [...plan.split('/'), phase];
  if (!segments.every((segment) => SLUG.test(segment))) {
    throw new Stop(
      EXIT_USAGE,
      `phase-worktree: plan and phase must be slugs, got ${plan} ${phase}`,
    );
  }
  const main = mainRoot(cwd);
  const root = join(main, WORKTREES_DIR, segments.join('-'));
  if (existsSync(root)) {
    throw new Stop(
      EXIT_FINDING,
      `phase-worktree: ${root} already exists. Remove it first.`,
    );
  }
  mkdirSync(dirname(root), { recursive: true });
  addWorktree(main, root);
  seedWorktree(main, root);
  gitBytes(['add', '--all'], root);
  const base = gitText(['write-tree'], root);
  writeFileSync(join(worktreeGitDir(root), BASE_FILE), `${base}\n`);
  return `root: ${root}\nbase: ${base}\ninstall: ${installCommand(main)}\n`;
}

/** Copies the main checkout's uncommitted state into a fresh worktree: tracked edits, then untracked files that are not ignored. */
function seedWorktree(main: string, root: string): void {
  const trackedChanges = gitBytes(
    ['diff', 'HEAD', '--binary', '--full-index'],
    main,
  );
  if (trackedChanges.length > 0)
    gitBytes(['apply', '--binary'], root, trackedChanges);
  const untracked = splitNul(
    gitBytes(['ls-files', '--others', '--exclude-standard', '-z'], main),
  );
  // A nested repository lists as `dir/`, and a worktree nested in the tree must not copy itself.
  for (const path of untracked.filter(
    (entry) => !entry.endsWith('/') && !isInsideWorktrees(entry),
  )) {
    copyEntry(join(main, path), join(root, path));
  }
}

/** The recorded base of a worktree `create` made, or a refusal naming the root. */
function recordedBase(root: string): { gitDir: string; base: string } {
  if (!existsSync(root))
    throw new Stop(EXIT_FINDING, `phase-worktree: ${root} does not exist`);
  const gitDir = worktreeGitDir(root);
  const basePath = join(gitDir, BASE_FILE);
  if (!existsSync(basePath)) {
    throw new Stop(
      EXIT_FINDING,
      `phase-worktree: ${root} has no ${BASE_FILE}, so phase-worktree did not create it`,
    );
  }
  return { gitDir, base: readFileSync(basePath, 'utf8').trim() };
}

/** Stages the worktree in its own index and returns its patch against the base, plus the paths. */
function currentPatch(
  root: string,
  base: string,
): { bytes: Buffer; paths: string[] } {
  gitBytes(['add', '--all'], root);
  return {
    bytes: gitBytes(
      ['diff', '--cached', '--binary', '--full-index', base],
      root,
    ),
    paths: splitNul(
      gitBytes(['diff', '--cached', '--name-only', '-z', base], root),
    ),
  };
}

function patch(args: string[], cwd: string): string {
  const [rootArg, ...rest] = args;
  if (rootArg === undefined || rest.length > 0)
    throw new Stop(EXIT_USAGE, USAGE);
  const root = resolve(cwd, rootArg);
  const { gitDir, base } = recordedBase(root);
  const { bytes, paths } = currentPatch(root, base);
  const patchPath = join(gitDir, PATCH_FILE);
  writeFileSync(patchPath, bytes);
  return (
    [`patch: ${patchPath}`, `paths: ${paths.length}`, ...paths].join('\n') +
    '\n'
  );
}

/** Every path a patch touches, both sides of a rename or copy included. */
function patchPaths(patchPath: string, cwd: string): string[] {
  const bytes = readFileSync(patchPath);
  if (bytes.length === 0) return [];
  const targets = splitNul(
    gitBytes(['apply', '--numstat', '-z', patchPath], cwd),
  ).map((entry) => entry.split('\t')[2] ?? '');
  // `git apply --numstat` prints only a rename's new path, so each old path comes from its header.
  const sources = [...bytes.toString('utf8').matchAll(sourceHeader)].map(
    (match) => unquotePath(match[1] ?? ''),
  );
  return [...new Set([...targets, ...sources])].filter((path) => path !== '');
}

/** A path from a patch header, with git's C-style quoting undone when the path is quoted. */
function unquotePath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"'))
    return path;
  const chars = Array.from(path.slice(1, -1));
  const bytes: number[] = [];
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? '';
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'));
      continue;
    }
    const octal = OCTAL_ESCAPE.exec(chars.slice(index + 1).join(''))?.[0];
    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, OCTAL_RADIX));
      index += octal.length;
      continue;
    }
    const escaped = C_ESCAPES[chars[index + 1] ?? ''];
    if (escaped !== undefined) bytes.push(escaped);
    index += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/** A literal path as a `git apply --include` pattern, so `*`, `?`, `[`, and `\` match themselves. */
function literalPattern(path: string): string {
  return path.replace(/[\\*?[]/g, (character) => `\\${character}`);
}

function isUnderRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function parseDomain(args: string[]): {
  rest: string[];
  domain: string[] | null;
} {
  const rest: string[] = [];
  let domain: string[] | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg !== '--domain' && !arg.startsWith('--domain=')) {
      rest.push(arg);
      continue;
    }
    const first =
      arg === '--domain' ? args[++index] : arg.slice('--domain='.length);
    if (first === undefined || first === '' || first.startsWith('--')) {
      throw new Stop(EXIT_USAGE, `--domain needs a value\n${USAGE}`);
    }
    const values: string[] = [first];
    while (arg === '--domain') {
      const next = args[index + 1];
      if (next === undefined || next.startsWith('--')) break;
      values.push(next);
      index += 1;
    }
    domain = values
      .flatMap((entry) => entry.split(','))
      .map((root) => root.replace(/\/+$/, ''))
      .filter((root) => root !== '');
  }
  return { rest, domain };
}

function check(args: string[], cwd: string): string {
  const { rest, domain } = parseDomain(args);
  const [patchArg, ...extra] = rest;
  if (patchArg === undefined || extra.length > 0)
    throw new Stop(EXIT_USAGE, USAGE);
  const patchPath = resolve(cwd, patchArg);
  if (!existsSync(patchPath))
    throw new Stop(EXIT_USAGE, `phase-worktree: ${patchPath} does not exist`);
  const main = mainRoot(cwd);
  const paths = patchPaths(patchPath, main);
  if (paths.length === 0) return 'check: 0 paths, nothing to apply\n';
  const findings: string[] = [];
  if (domain !== null) {
    for (const path of paths) {
      if (!domain.some((root) => isUnderRoot(path, root)))
        findings.push(`outside-domain ${path}`);
    }
  }
  findings.push(...doesNotApplyPaths(patchPath, paths, main));
  if (findings.length > 0)
    throw new Stop(EXIT_FINDING, findings.join('\n'), 'stdout');
  return `check: ${paths.length} paths, applies\n`;
}

/** `does-not-apply` lines for each path of a patch that fails to apply to the main tree, or none when the whole patch applies. */
function doesNotApplyPaths(
  patchPath: string,
  paths: string[],
  main: string,
): string[] {
  const check = ['apply', '--check', '--binary'];
  if (gitFailure([...check, patchPath], main, process.env) === null) return [];
  return paths
    .filter(
      (path) =>
        gitFailure(
          [...check, `--include=${literalPattern(path)}`, patchPath],
          main,
          process.env,
        ) !== null,
    )
    .map((path) => `does-not-apply ${path}`);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The first git error line for a patch that failed against the scratch copy. */
function firstError(stderr: string): string {
  return (
    stderr.split('\n').find((line) => line.startsWith('error:')) ??
    stderr.split('\n')[0] ??
    ''
  );
}

/** Applies each patch in order to a scratch copy of the paths they touch, or names the first that fails. */
function rehearse(main: string, patches: string[]): void {
  const scratch = mkdtempSync(join(tmpdir(), 'phase-worktree-'));
  // Stops git from discovering a repository above the scratch copy, so it applies to plain files.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(scratch) };
  try {
    const touched = new Set(
      patches.flatMap((patchPath) => patchPaths(patchPath, main)),
    );
    for (const path of touched) {
      const from = join(main, path);
      if (existsSync(from) || isSymlink(from))
        copyEntry(from, join(scratch, path));
    }
    for (const patchPath of patches) {
      const stderr = gitFailure(['apply', '--binary', patchPath], scratch, env);
      if (stderr !== null) {
        throw new Stop(
          EXIT_FINDING,
          `does-not-apply ${patchPath}: ${firstError(stderr)}`,
          'stdout',
        );
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function apply(args: string[], cwd: string): string {
  if (args.length === 0) throw new Stop(EXIT_USAGE, USAGE);
  const patches = args.map((patchArg) => resolve(cwd, patchArg));
  const missing = patches.find((patchPath) => !existsSync(patchPath));
  if (missing)
    throw new Stop(EXIT_USAGE, `phase-worktree: ${missing} does not exist`);
  const main = mainRoot(cwd);
  const nonEmpty = patches.filter(
    (patchPath) => readFileSync(patchPath).length > 0,
  );
  rehearse(main, nonEmpty);
  for (const patchPath of nonEmpty)
    gitBytes(['apply', '--binary', patchPath], main);
  for (const patchPath of patches) {
    if (existsSync(join(dirname(patchPath), BASE_FILE))) {
      writeFileSync(
        join(dirname(patchPath), APPLIED_FILE),
        `${sha256(readFileSync(patchPath))}\n`,
      );
    }
  }
  return nonEmpty.length === 0
    ? 'apply: 0 patches applied, nothing to do\n'
    : `apply: ${nonEmpty.length} patches applied\n`;
}

/** Whether the worktree's edits since seeding are empty or already applied. */
function isSafeToRemove(root: string, gitDir: string, base: string): boolean {
  const { bytes } = currentPatch(root, base);
  if (bytes.length === 0) return true;
  const appliedPath = join(gitDir, APPLIED_FILE);
  return (
    existsSync(appliedPath) &&
    readFileSync(appliedPath, 'utf8').trim() === sha256(bytes)
  );
}

function remove(args: string[], cwd: string): string {
  const isDiscard = args.includes('--discard');
  const [rootArg, ...rest] = args.filter((arg) => arg !== '--discard');
  if (rootArg === undefined || rest.length > 0)
    throw new Stop(EXIT_USAGE, USAGE);
  const main = mainRoot(cwd);
  const worktrees = join(realpathSync(main), WORKTREES_DIR);
  const root = resolve(cwd, rootArg);
  const real = existsSync(root) ? realpathSync(root) : root;
  const relativeToWorktrees = relative(worktrees, real);
  if (
    relativeToWorktrees === '' ||
    relativeToWorktrees.startsWith('..') ||
    isAbsolute(relativeToWorktrees)
  ) {
    throw new Stop(
      EXIT_FINDING,
      `phase-worktree: refuses ${root}, which is outside ${worktrees}`,
    );
  }
  const { gitDir, base } = recordedBase(real);
  if (!isDiscard && !isSafeToRemove(real, gitDir, base)) {
    throw new Stop(
      EXIT_FINDING,
      `phase-worktree: refuses ${real}, whose current patch is not applied. Apply it, or pass --discard.`,
    );
  }
  gitBytes(['worktree', 'remove', '--force', real], main);
  gitBytes(['worktree', 'prune'], main);
  return `remove: ${real}\n`;
}

function run(args: string[], cwd: string): RunResult {
  const [name = '', ...rest] = args;
  const subcommand = subcommands[name];
  if (subcommand === undefined)
    return { status: EXIT_USAGE, stdout: '', stderr: `${USAGE}\n` };
  try {
    return { status: 0, stdout: subcommand(rest, cwd), stderr: '' };
  } catch (error) {
    if (error instanceof Stop) {
      const message = `${error.message}\n`;
      return error.stream === 'stdout'
        ? { status: error.status, stdout: message, stderr: '' }
        : { status: error.status, stdout: '', stderr: message };
    }
    throw error;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const result = run(process.argv.slice(2), process.cwd());
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
