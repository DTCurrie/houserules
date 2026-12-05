/**
 * Extracts every lint-format-fix Stop run from Claude Code transcripts as `stop-runs@1`
 * JSON Lines on stdout. Read-only: it writes nothing but stdout and spawns only read-only
 * `git` commands.
 *
 * Usage, in both forms:
 *   node packages/internal/src/benchmarks/field-stop-runs.ts <repo>... [--projects-dir <dir>] [--home <dir>]
 *   node --input-type=module-typescript - <repo>... < packages/internal/src/benchmarks/field-stop-runs.ts
 *
 * One self-contained file, Node built-ins only, so it pipes over ssh. Each `<repo>` is a
 * repository's directory name. Sessions group by the git root of their recorded `cwd`.
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';

const SCHEMA = 'stop-runs@1';
const OVER_BUDGET_MS = 90_000;
const AT_TIMEOUT_MS = 120_000;
const PAST_TIMEOUT_MS = 125_000;
const HEAD_BYTES = 262_144;
const ERROR_EXCERPT = 300;
const ATTACHMENT_WINDOW_MS = 10_000;
const MAX_HISTORY = 300;
const GIT_MAX_BUFFER = 512 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
// `git cat-file --batch` heads each found object with `<sha> <type> <size>`.
const BATCH_HEADER_FIELDS = 3;
const BATCH_HEADER_TYPE = 1;
const BATCH_HEADER_SIZE = 2;
const PROJECTS_DIR_FLAG = '--projects-dir=';
const HOME_FLAG = '--home';
const HOME_FLAG_EQUALS = '--home=';
const USER_PLACEHOLDER = '<user>';
const USER_PATH = /^\/(Users|home)\/[^/]+/;
const USER_SLUG = /^-(Users|home)-[^-]+/;
const ERROR_PREFIX_OPEN = '[';
const ERROR_PREFIX_CLOSE = ']: ';

const FIXER_MESSAGES: ReadonlySet<string> = new Set([
  'Running lint/format auto-fix',
  'Running lint:fix + format:fix',
]);
const FIXER_SCRIPT = 'lint-format-fix';
const EDIT_TOOLS: ReadonlyMap<string, string> = new Map([
  ['Edit', 'file_path'],
  ['MultiEdit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
]);
const CHURN_COMMAND =
  /\bgit\s+(?:pull|switch|checkout)\b|\bgh\s+pr\s+checkout\b|\b(?:pnpm|npm|yarn|bun)\s+(?:install|i|add|ci)\b/;
const CLI_PACKAGE = '@houserules/cli';
const MANIFEST_PATH = '.claude/houserules.manifest.json';
const FIXER_PATH = '.claude/scripts/lint-format-fix.mjs';
const CONFIG_PATH = '.claude/houserules.config.json';

type JsonObject = Record<string, unknown>;
type Redactor = (text: string) => string;

interface TranscriptInfo {
  path: string;
  label: string;
  session: string;
  subagent: boolean;
}

interface RunAttachment {
  type: unknown;
  exitCode: number | null;
  stderr: unknown;
  stdout: unknown;
  durationMs: number | null;
  content: unknown;
}

interface StopRun {
  file: string;
  session: string;
  tsMs: number | null;
  ts: string | null;
  durationMs: number | null;
  subagent: boolean;
  claudeVersion: string | null;
  editedPaths: string[];
  transcriptBytes: number;
  bashChurn: number;
  hookErrors: string[];
  attachment: RunAttachment | null;
}

interface QueuedAttachment {
  tsMs: number;
  attachment: JsonObject;
  isUsed: boolean;
}

interface TurnState {
  turnPaths: Set<string>;
  churn: number;
}

interface ParsedTranscript {
  runs: StopRun[];
  summaryRecords: number;
  oldestMs: number;
  newestMs: number;
}

interface FileVersion {
  commit: string;
  date: string;
  dateMs: number;
  text: string;
}

interface FixerVersion {
  commit: string;
  date: string;
  dateMs: number;
  fixBudgetMs: number | null;
  detached: boolean;
}

interface ManifestVersion {
  kitVersion: string;
  installedAt: string | null;
  installedAtMs: number;
  commit: string | null;
}

interface CliVersion {
  commit: string;
  date: string;
  dateMs: number;
  version: unknown;
}

type ScriptTexts = Record<string, string | null>;

interface RepoFacts {
  trackedFiles: number | null;
  fix: unknown;
  targets: unknown[];
  scripts: { root: ScriptTexts; targets: Record<string, ScriptTexts> };
  verifyDepsBeforeRun: { value: string; file: string } | null;
  packageManager: unknown;
  remote: string | null;
  manifestHistory: ManifestVersion[];
  fixerHistory: FixerVersion[];
  cliHistory: CliVersion[];
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null;
}

function parseArgs(argv: string[]): {
  names: string[];
  projectsDir: string;
  home: string;
} {
  const names: string[] = [];
  let projectsDir: string | undefined;
  let home = homedir();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-') continue;
    if (arg === HOME_FLAG) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${HOME_FLAG} needs a value`);
      home = value;
    } else if (arg.startsWith(HOME_FLAG_EQUALS))
      home = arg.slice(HOME_FLAG_EQUALS.length);
    else if (arg === '--projects-dir') projectsDir = argv[++i];
    else if (arg.startsWith(PROJECTS_DIR_FLAG))
      projectsDir = arg.slice(PROJECTS_DIR_FLAG.length);
    else names.push(arg);
  }
  projectsDir ??= join(
    process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'),
    'projects',
  );
  return { names, projectsDir, home };
}

/**
 * Writes `~` for the home directory and a placeholder for the user segment of a path or of a
 * Claude Code project directory name, so no output line names the machine's user.
 */
function redactor(home: string): Redactor {
  const slugHome = slugify(home);
  const slugParent = slugify(dirname(home));
  return (text) => {
    if (text === home || text.startsWith(home + sep))
      return `~${text.slice(home.length)}`;
    if (text === slugHome || text.startsWith(`${slugHome}-`))
      return `${slugParent}-${USER_PLACEHOLDER}${text.slice(slugHome.length)}`;
    return text
      .replace(USER_PATH, `/$1/${USER_PLACEHOLDER}`)
      .replace(USER_SLUG, `-$1-${USER_PLACEHOLDER}`);
  };
}

function slugify(text: string): string {
  return text.replace(/[^a-zA-Z0-9]/g, '-');
}

function git(root: string, args: string[]): string | null {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return result.status === 0 ? result.stdout : null;
}

/**
 * Blob text for each `commit:path` spec, read by one `git cat-file --batch`
 * process. A spec git cannot resolve maps to null.
 */
function batchShow(root: string, specs: string[]): Map<string, string | null> {
  const texts = new Map<string, string | null>();
  if (specs.length === 0) return texts;
  const result = spawnSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: `${specs.join('\n')}\n`,
    maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.status !== 0) return texts;
  const out = result.stdout;
  let offset = 0;
  for (const spec of specs) {
    const end = out.indexOf(NEWLINE_BYTE, offset);
    if (end === -1) break;
    const header = out.toString('utf8', offset, end).split(' ');
    offset = end + 1;
    if (
      header.length !== BATCH_HEADER_FIELDS ||
      header[BATCH_HEADER_TYPE] !== 'blob'
    ) {
      texts.set(spec, null);
      continue;
    }
    const size = Number(header[BATCH_HEADER_SIZE]);
    texts.set(spec, out.toString('utf8', offset, offset + size));
    offset += size + 1;
  }
  return texts;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function gitRootOf(cwd: string): string | null {
  let dir = cwd;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function headCwd(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const length = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const lines = buffer.subarray(0, length).toString('utf8').split('\n');
    for (const line of lines) {
      const match = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
      if (!match) continue;
      try {
        const cwd: unknown = JSON.parse(`"${match[1]}"`);
        if (typeof cwd === 'string') return cwd;
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Every transcript under the projects dir whose slug could hold one of the named repos. */
function listTranscripts(
  projectsDir: string,
  names: string[],
): TranscriptInfo[] {
  const wanted = names.map(slugify);
  const found: TranscriptInfo[] = [];
  let slugs: string[];
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return found;
  }
  for (const slug of slugs.sort()) {
    if (!wanted.some((name) => slug.includes(name))) continue;
    const dir = join(projectsDir, slug);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (entry.endsWith('.jsonl')) {
        found.push({
          path: join(dir, entry),
          label: `${slug}/${entry}`,
          session: entry.replace(/\.jsonl$/, ''),
          subagent: false,
        });
        continue;
      }
      const subDir = join(dir, entry, 'subagents');
      if (!existsSync(subDir)) continue;
      let subs: string[];
      try {
        subs = readdirSync(subDir).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const sub of subs.sort())
        found.push({
          path: join(subDir, sub),
          label: `${slug}/${entry}/subagents/${sub}`,
          session: entry,
          subagent: true,
        });
    }
  }
  return found;
}

function isFixerEntry(entry: unknown): entry is JsonObject {
  if (!isObject(entry)) return false;
  for (const field of [entry.statusMessage, entry.command]) {
    if (typeof field !== 'string') continue;
    if (FIXER_MESSAGES.has(field) || field.includes(FIXER_SCRIPT)) return true;
  }
  return false;
}

function bucketOf(ms: number | null): string {
  if (ms === null) return 'unknown';
  if (ms < OVER_BUDGET_MS) return 'under';
  if (ms < AT_TIMEOUT_MS) return 'over-budget';
  if (ms < PAST_TIMEOUT_MS) return 'at-timeout';
  return 'past-timeout';
}

function messageContent(record: JsonObject): unknown {
  return isObject(record.message) ? record.message.content : undefined;
}

function isPrompt(record: JsonObject): boolean {
  if (record.type !== 'user' || record.isMeta) return false;
  const content = messageContent(record);
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  return !content.some(
    (block: unknown) => isObject(block) && block.type === 'tool_result',
  );
}

function remoteOf(url: string | null): string | null {
  if (!url) return null;
  const match = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** Splits a transcript into its parsed JSON records, each with the byte offset where its line starts. */
function readRecords(
  path: string,
): { record: JsonObject; lineStart: number }[] {
  const buffer = readFileSync(path);
  const records: { record: JsonObject; lineStart: number }[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    let end = buffer.indexOf(NEWLINE_BYTE, offset);
    if (end === -1) end = buffer.length;
    const lineStart = offset;
    offset = end + 1;
    if (end === lineStart) continue;
    let record: unknown;
    try {
      record = JSON.parse(buffer.toString('utf8', lineStart, end));
    } catch {
      continue;
    }
    if (!isObject(record)) continue;
    records.push({ record, lineStart });
  }
  return records;
}

/** The excerpts of a Stop summary's hook errors that came from the fixer. */
function hookErrorsOf(record: JsonObject, fixer: JsonObject): string[] {
  const errors: unknown[] = Array.isArray(record.hookErrors)
    ? record.hookErrors
    : [];
  const prefixes = [fixer.statusMessage, fixer.command].filter(
    (candidate): candidate is string => typeof candidate === 'string',
  );
  const hookErrors: string[] = [];
  for (const error of errors) {
    if (typeof error !== 'string') continue;
    const prefix = prefixes.find((candidate) =>
      error.startsWith(`${ERROR_PREFIX_OPEN}${candidate}${ERROR_PREFIX_CLOSE}`),
    );
    if (prefix !== undefined) {
      const bodyStart =
        ERROR_PREFIX_OPEN.length + prefix.length + ERROR_PREFIX_CLOSE.length;
      hookErrors.push(error.slice(bodyStart, bodyStart + ERROR_EXCERPT));
    } else if (error.includes(FIXER_SCRIPT)) {
      const cut = error.indexOf(ERROR_PREFIX_CLOSE);
      hookErrors.push(
        error
          .slice(cut === -1 ? 0 : cut + ERROR_PREFIX_CLOSE.length)
          .slice(0, ERROR_EXCERPT),
      );
    }
  }
  return hookErrors;
}

/** Matches each run to the nearest unused fixer Stop attachment in the same transcript. */
function matchAttachments(
  runs: StopRun[],
  attachments: QueuedAttachment[],
): void {
  for (const run of runs) {
    run.attachment = null;
    if (run.tsMs === null) continue;
    let best: { candidate: QueuedAttachment; gap: number } | undefined;
    for (const candidate of attachments) {
      if (candidate.isUsed) continue;
      const gap = Math.abs(candidate.tsMs - run.tsMs);
      if (gap > ATTACHMENT_WINDOW_MS) continue;
      if (!best || gap < best.gap) best = { candidate, gap };
    }
    if (!best) continue;
    best.candidate.isUsed = true;
    const attachment = best.candidate.attachment;
    run.attachment = {
      type: attachment.type ?? null,
      exitCode:
        typeof attachment.exitCode === 'number' ? attachment.exitCode : null,
      stderr: attachment.stderr ?? null,
      stdout: attachment.stdout ?? null,
      durationMs:
        typeof attachment.durationMs === 'number'
          ? attachment.durationMs
          : null,
      content: attachment.content ?? null,
    };
  }
}

/** Adds each edited path and counts each churn command in one assistant record into `state`. */
function collectTurnActivity(content: unknown[], state: TurnState): void {
  for (const block of content) {
    if (!isObject(block) || block.type !== 'tool_use') continue;
    const field =
      typeof block.name === 'string' ? EDIT_TOOLS.get(block.name) : undefined;
    const input = isObject(block.input) ? block.input : undefined;
    if (field) {
      const path = input?.[field];
      if (typeof path === 'string' && path) state.turnPaths.add(path);
    } else if (
      block.name === 'Bash' &&
      typeof input?.command === 'string' &&
      CHURN_COMMAND.test(input.command)
    ) {
      state.churn += 1;
    }
  }
}

/** Queues a Stop fixer attachment record for `matchAttachments`. */
function collectAttachment(
  record: JsonObject,
  tsMs: number,
  attachments: QueuedAttachment[],
): void {
  const attachment = record.attachment;
  if (!isObject(attachment)) return;
  const isStop =
    attachment.hookEvent === 'Stop' ||
    (typeof attachment.hookName === 'string' &&
      attachment.hookName.startsWith('Stop'));
  if (isStop && isFixerEntry(attachment) && !Number.isNaN(tsMs))
    attachments.push({ tsMs, attachment, isUsed: false });
}

/** The run a `stop_hook_summary` record describes, or null when no fixer ran. */
function runFromSummary({
  record,
  lineStart,
  tsMs,
  info,
  root,
  state,
}: {
  record: JsonObject;
  lineStart: number;
  tsMs: number;
  info: TranscriptInfo;
  root: string;
  state: TurnState;
}): StopRun | null {
  const infos: unknown[] = Array.isArray(record.hookInfos)
    ? record.hookInfos
    : [];
  const fixer = infos.find(isFixerEntry);
  if (!fixer) return null;
  const durationMs =
    typeof fixer.durationMs === 'number' ? fixer.durationMs : null;
  const paths = [...state.turnPaths].map((editedPath) =>
    editedPath.startsWith(root + sep)
      ? editedPath.slice(root.length + 1)
      : editedPath,
  );
  return {
    file: info.label,
    session: info.session,
    tsMs: Number.isNaN(tsMs) ? null : tsMs,
    ts: Number.isNaN(tsMs) ? null : new Date(tsMs).toISOString(),
    durationMs,
    subagent: info.subagent || record.isSidechain === true,
    claudeVersion: typeof record.version === 'string' ? record.version : null,
    editedPaths: paths,
    transcriptBytes: lineStart,
    bashChurn: state.churn,
    hookErrors: hookErrorsOf(record, fixer),
    attachment: null,
  };
}

/**
 * Parses one transcript into its Stop runs. Offsets are byte positions of each line, so a
 * run's `transcriptBytes` is the file size before its record.
 */
function parseTranscript(info: TranscriptInfo, root: string): ParsedTranscript {
  const runs: StopRun[] = [];
  const attachments: QueuedAttachment[] = [];
  const state: TurnState = { turnPaths: new Set<string>(), churn: 0 };
  let oldestMs = Infinity;
  let newestMs = -Infinity;
  let summaryRecords = 0;
  for (const { record, lineStart } of readRecords(info.path)) {
    const tsMs = Date.parse(
      typeof record.timestamp === 'string' ? record.timestamp : '',
    );
    if (!Number.isNaN(tsMs)) {
      oldestMs = Math.min(oldestMs, tsMs);
      newestMs = Math.max(newestMs, tsMs);
    }

    if (isPrompt(record)) {
      state.turnPaths = new Set<string>();
      continue;
    }
    const content = messageContent(record);
    if (record.type === 'assistant' && Array.isArray(content)) {
      collectTurnActivity(content, state);
      continue;
    }
    if (record.type === 'attachment' && record.attachment) {
      collectAttachment(record, tsMs, attachments);
      continue;
    }
    if (record.type !== 'system' || record.subtype !== 'stop_hook_summary')
      continue;
    summaryRecords += 1;
    const run = runFromSummary({ record, lineStart, tsMs, info, root, state });
    if (!run) continue;
    runs.push(run);
    state.churn = 0;
  }
  matchAttachments(runs, attachments);
  return { runs, summaryRecords, oldestMs, newestMs };
}

/** Commits touching `path`, oldest first, each with the file's text there (null if gone). */
function fileHistory(root: string, path: string): FileVersion[] {
  const log = git(root, [
    'log',
    `--max-count=${MAX_HISTORY}`,
    '--format=%H%x09%cI',
    '--',
    path,
  ]);
  if (!log) return [];
  const entries: { commit: string; date: string }[] = [];
  for (const line of log.split('\n').filter(Boolean).reverse()) {
    const [commit, date] = line.split('\t');
    if (commit !== undefined && date !== undefined)
      entries.push({ commit, date });
  }
  const texts = batchShow(
    root,
    entries.map(({ commit }) => `${commit}:${path}`),
  );
  const versions: FileVersion[] = [];
  for (const { commit, date } of entries) {
    const text = texts.get(`${commit}:${path}`);
    if (text !== undefined && text !== null)
      versions.push({ commit, date, dateMs: Date.parse(date), text });
  }
  return versions;
}

function dedupe<TItem>(
  items: TItem[],
  keyOf: (item: TItem) => unknown,
): TItem[] {
  const out: TItem[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last === undefined || keyOf(last) !== keyOf(item)) out.push(item);
  }
  return out;
}

function fixerHistory(root: string): FixerVersion[] {
  const versions = fileHistory(root, FIXER_PATH).map((v) => {
    const budget = /FIX_BUDGET_MS\s*=\s*([\d_]+)/.exec(v.text)?.[1];
    return {
      commit: v.commit,
      date: v.date,
      dateMs: v.dateMs,
      fixBudgetMs:
        budget === undefined ? null : Number(budget.replaceAll('_', '')),
      detached: /detached:\s*true/.test(v.text),
    };
  });
  return dedupe(versions, (v) => `${v.fixBudgetMs}|${v.detached}`);
}

function manifestHistory(root: string): ManifestVersion[] {
  const versions: ManifestVersion[] = [];
  function add(text: string, commit: string | null): void {
    try {
      const manifest: unknown = JSON.parse(text);
      if (!isObject(manifest) || typeof manifest.kitVersion !== 'string')
        return;
      const installedAt =
        typeof manifest.installedAt === 'string' ? manifest.installedAt : null;
      versions.push({
        kitVersion: manifest.kitVersion,
        installedAt,
        installedAtMs: Date.parse(installedAt ?? ''),
        commit,
      });
    } catch {
      // A manifest version that does not parse carries no kit version.
    }
  }
  for (const v of fileHistory(root, MANIFEST_PATH)) add(v.text, v.commit);
  const current = readText(join(root, MANIFEST_PATH));
  if (current !== null) add(current, null);
  return dedupe(versions, (v) => `${v.kitVersion}|${v.installedAt}`);
}

function cliHistory(root: string): CliVersion[] {
  const versions = fileHistory(root, 'package.json').map((v) => {
    let version: unknown = null;
    try {
      const pkg: unknown = JSON.parse(v.text);
      if (!isObject(pkg)) throw new Error('package.json is not an object');
      for (const deps of [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.peerDependencies,
      ]) {
        const declared = isObject(deps) ? deps[CLI_PACKAGE] : undefined;
        if (declared === undefined || declared === null) continue;
        version = declared;
        break;
      }
    } catch {
      // Unparseable package.json at that commit.
    }
    return { commit: v.commit, date: v.date, dateMs: v.dateMs, version };
  });
  return dedupe(versions, (v) => v.version);
}

function verifyDepsSetting(root: string): RepoFacts['verifyDepsBeforeRun'] {
  const npmrc = readText(join(root, '.npmrc'));
  const fromNpmrc = npmrc
    ? /^\s*verify-deps-before-run\s*=\s*(.+?)\s*$/m.exec(npmrc)?.[1]
    : undefined;
  if (fromNpmrc !== undefined) return { value: fromNpmrc, file: '.npmrc' };
  const yaml = readText(join(root, 'pnpm-workspace.yaml'));
  const fromYaml = yaml
    ? /^\s*verifyDepsBeforeRun\s*:\s*(.+?)\s*$/m.exec(yaml)?.[1]
    : undefined;
  if (fromYaml !== undefined)
    return { value: fromYaml, file: 'pnpm-workspace.yaml' };
  return null;
}

function scriptTexts(dir: string, commands: unknown[]): ScriptTexts {
  const pkg = readJson(join(dir, 'package.json'));
  const scripts: JsonObject =
    isObject(pkg) && isObject(pkg.scripts) ? pkg.scripts : {};
  const out: ScriptTexts = {};
  for (const command of commands) {
    if (typeof command !== 'string') continue;
    const script = scripts[command];
    out[command] = typeof script === 'string' ? script : null;
  }
  return out;
}

function commandsFor(target: JsonObject, globalCommands: unknown[]): unknown[] {
  if (Array.isArray(target.fixCommands)) return target.fixCommands;
  if (target.fixCommands === null) return [];
  return globalCommands;
}

function rootPackageManager(root: string): unknown {
  const pkg = readJson(join(root, 'package.json'));
  return (isObject(pkg) ? pkg.packageManager : undefined) ?? null;
}

function repoFacts(root: string): RepoFacts {
  const config = readJson(join(root, CONFIG_PATH));
  const configObject: JsonObject = isObject(config) ? config : {};
  const fix = configObject.fix ?? null;
  const targets: unknown[] = Array.isArray(configObject.targets)
    ? configObject.targets
    : [];
  const globalCommands: unknown[] =
    isObject(fix) && Array.isArray(fix.commands) ? fix.commands : [];
  const targetScripts: Record<string, ScriptTexts> = {};
  for (const target of targets) {
    if (!isObject(target) || typeof target.pathPrefix !== 'string') continue;
    targetScripts[target.pathPrefix] = scriptTexts(
      join(root, target.pathPrefix),
      commandsFor(target, globalCommands),
    );
  }
  const tracked = git(root, ['ls-files']);
  return {
    trackedFiles:
      tracked === null ? null : tracked.split('\n').filter(Boolean).length,
    fix,
    targets,
    scripts: {
      root: scriptTexts(root, globalCommands),
      targets: targetScripts,
    },
    verifyDepsBeforeRun: verifyDepsSetting(root),
    packageManager: rootPackageManager(root),
    remote: remoteOf(git(root, ['remote', 'get-url', 'origin'])),
    manifestHistory: manifestHistory(root),
    fixerHistory: fixerHistory(root),
    cliHistory: cliHistory(root),
  };
}

function fixerInForce(facts: RepoFacts, tsMs: number | null) {
  if (tsMs === null) return { source: 'unknown' };
  const tracked = facts.fixerHistory.filter((v) => v.dateMs <= tsMs).at(-1);
  if (tracked)
    return {
      source: 'fixer-history',
      commit: tracked.commit,
      fixBudgetMs: tracked.fixBudgetMs,
      detached: tracked.detached,
    };
  const installed = facts.manifestHistory
    .filter((v) => !Number.isNaN(v.installedAtMs) && v.installedAtMs <= tsMs)
    .sort((a, b) => a.installedAtMs - b.installedAtMs)
    .at(-1);
  if (installed)
    return {
      source: 'manifest',
      kitVersion: installed.kitVersion,
      installedAt: installed.installedAt,
    };
  const cli = facts.cliHistory
    .filter((v) => v.version !== null && v.dateMs <= tsMs)
    .at(-1);
  if (cli) return { source: 'package-json', cliVersion: cli.version };
  return { source: 'unknown' };
}

function targetsOf(facts: RepoFacts, paths: string[]): string[] {
  const prefixes = facts.targets
    .map((target) => (isObject(target) ? target.pathPrefix : undefined))
    .filter((prefix): prefix is string => typeof prefix === 'string');
  const matched: string[] = [];
  for (const prefix of prefixes) {
    if (paths.some((editedPath) => editedPath.startsWith(prefix)))
      matched.push(prefix);
  }
  return matched;
}

function overlapCounts(runs: StopRun[]): number[] {
  function span(tsMs: number, durationMs: number | null): [number, number] {
    return [tsMs - (durationMs ?? 0), tsMs];
  }
  const counts: number[] = [];
  for (const run of runs) {
    const runTsMs = run.tsMs;
    if (runTsMs === null) {
      counts.push(0);
      continue;
    }
    const [start, end] = span(runTsMs, run.durationMs);
    let overlapping = 0;
    for (const other of runs) {
      const otherTsMs = other.tsMs;
      if (other === run || otherTsMs === null) continue;
      if (other.session === run.session) continue;
      const [oStart, oEnd] = span(otherTsMs, other.durationMs);
      if (oStart <= end && start <= oEnd) overlapping += 1;
    }
    counts.push(overlapping);
  }
  return counts;
}

function groupByRoot(
  names: string[],
  projectsDir: string,
): Map<string, TranscriptInfo[]> {
  const byRoot = new Map<string, TranscriptInfo[]>();
  for (const info of listTranscripts(projectsDir, names)) {
    const cwd = headCwd(info.path);
    if (!cwd) continue;
    const root = gitRootOf(cwd);
    if (!root || !names.includes(basename(root))) continue;
    let group = byRoot.get(root);
    if (!group) {
      group = [];
      byRoot.set(root, group);
    }
    group.push(info);
  }
  return byRoot;
}

function repoLine(
  root: string,
  facts: RepoFacts,
  sessions: number,
  redact: Redactor,
) {
  return {
    kind: 'repo',
    schema: SCHEMA,
    repo: basename(root),
    root: redact(root),
    remote: facts.remote,
    sessions,
    trackedFiles: facts.trackedFiles,
    fix: facts.fix,
    targets: facts.targets,
    scripts: facts.scripts,
    verifyDepsBeforeRun: facts.verifyDepsBeforeRun,
    packageManager: facts.packageManager,
    manifestHistory: facts.manifestHistory.map(
      ({ kitVersion, installedAt, commit }) => ({
        kitVersion,
        installedAt,
        commit,
      }),
    ),
    fixerHistory: facts.fixerHistory.map(
      ({ commit, date, fixBudgetMs, detached }) => ({
        commit,
        date,
        fixBudgetMs,
        detached,
      }),
    ),
    cliHistory: facts.cliHistory.map(({ commit, date, version }) => ({
      commit,
      date,
      version,
    })),
  };
}

function runLine(
  root: string,
  facts: RepoFacts,
  run: StopRun,
  overlappingRuns: number,
  redact: Redactor,
) {
  return {
    kind: 'run',
    schema: SCHEMA,
    repo: basename(root),
    remote: facts.remote,
    file: redact(run.file),
    ts: run.ts,
    durationMs: run.durationMs,
    bucket: bucketOf(run.durationMs),
    subagent: run.subagent,
    claudeVersion: run.claudeVersion,
    editedPaths: run.editedPaths.map(redact),
    targets: targetsOf(facts, run.editedPaths),
    transcriptBytes: run.transcriptBytes,
    bashChurn: run.bashChurn,
    overlappingRuns,
    fixerInForce: fixerInForce(facts, run.tsMs),
    hookErrors: run.hookErrors,
    attachment: run.attachment,
  };
}

function metaLine(
  names: string[],
  {
    transcripts,
    summaryRecords,
    oldestMs,
    newestMs,
  }: {
    transcripts: number;
    summaryRecords: number;
    oldestMs: number;
    newestMs: number;
  },
) {
  function stamp(ms: number): string | null {
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return {
    kind: 'meta',
    schema: SCHEMA,
    generated: new Date().toISOString(),
    node: process.version,
    repos: names,
    transcripts,
    oldest: stamp(oldestMs),
    newest: stamp(newestMs),
    summaryRecords,
  };
}

function main() {
  const { names, projectsDir, home } = parseArgs(process.argv.slice(2));
  const redact = redactor(home);
  const byRoot = groupByRoot(names, projectsDir);

  const repoLines = [];
  const runLines: ReturnType<typeof runLine>[] = [];
  let oldestMs = Infinity;
  let newestMs = -Infinity;
  let transcripts = 0;
  let summaryRecords = 0;
  for (const root of [...byRoot.keys()].sort()) {
    const facts = repoFacts(root);
    const parsed: ParsedTranscript[] = [];
    const infos = byRoot.get(root)!;
    for (const info of infos) {
      try {
        parsed.push(parseTranscript(info, root));
      } catch {
        continue;
      }
      transcripts += 1;
    }
    const runs = parsed.flatMap((transcript) => transcript.runs);
    for (const transcript of parsed) {
      summaryRecords += transcript.summaryRecords;
      oldestMs = Math.min(oldestMs, transcript.oldestMs);
      newestMs = Math.max(newestMs, transcript.newestMs);
    }
    const overlaps = overlapCounts(runs);
    repoLines.push(repoLine(root, facts, infos.length, redact));
    runs.forEach((run, i) => {
      runLines.push(runLine(root, facts, run, overlaps[i]!, redact));
    });
  }
  runLines.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''));

  const meta = metaLine(names, {
    transcripts,
    summaryRecords,
    oldestMs,
    newestMs,
  });
  const lines = [meta, ...repoLines, ...runLines];
  process.stdout.write(
    lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
  );
}

main();
