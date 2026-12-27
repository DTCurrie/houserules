#!/usr/bin/env node
/**
 * Package changelog helper. Keeps a queryable history of what shipped in a tracked source
 * tree and why. The caller supplies the bullet summary and this script does the git plumbing
 * deterministically.
 *
 * Usage:
 *   record <target> --subject "..." --changes "- bullet\n- bullet" [--reason "..."] [--backlog ID[,ID]] [--quiet]
 *   record <target> <sha|HEAD> --changes "- bullet\n- bullet" [--reason "..."] [--backlog ID[,ID]] [--quiet]
 *   show   <target> <entry-id|short-or-full-sha>
 *   list   <target>
 *
 * The `--subject` form runs before the commit, so the entry ships in the commit it describes.
 * It stores a generated id and no hash. `show` and `list` derive the hash as the oldest commit
 * that added the id to the log, so an amend, a rebase, or a squash cannot make it stale.
 * The `<sha>` form records a commit that already exists and stores its hash. It is the only
 * form for a log git ignores or does not track, since no commit ever carries that entry.
 *
 * Targets are defined in .claude/houserules.config.json (the `targets` array. `name` is the key).
 *
 * Storage (per target):
 *   <changelogPath>            : human-readable index (subject, file count, backlog, reason, changes)
 *   <logPath>                  : append-only JSONL. Same metadata plus the full file list.
 *                                Diffs/prior file content are NOT stored. Recover via
 *                                `git show <sha>` or `git show <sha>~1:<file>`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

import { loadConfig, requireRepoRoot } from '@houserules/payload/config';
import { BACKLOG_ID } from '@houserules/payload/backlog-id';
import {
  appendEvent,
  nowIso,
  SEPARATOR,
  todayDate,
} from '@houserules/payload/entry-ledger';

const REPO_ROOT = requireRepoRoot();
const MAX_INLINE_FILES = 6;
const SHORT_SHA_LENGTH = 7;
const ENTRY_ID_BYTES = 5;
const COMMIT_MARK = '\x01';

const config = loadConfig(REPO_ROOT);
const TARGETS: Record<string, Target> = {};

const [, , action, ...rest] = process.argv;
const { values: flags, positionals: positional } = parseArgs({
  args: rest,
  options: {
    subject: { type: 'string' },
    changes: { type: 'string' },
    reason: { type: 'string' },
    backlog: { type: 'string' },
    quiet: { type: 'boolean' },
  },
  allowPositionals: true,
  strict: false,
});

interface Target {
  name: string;
  sourcePath: string;
  changelogPath: string;
  logPath: string;
  label: string;
}

interface ResolvedTarget extends Target {
  changelogFile: string;
  logFile: string;
}

interface CommitInfo {
  fullSha: string;
  shortSha: string;
  date: string;
  subject: string;
  body: string;
}

interface EntrySource {
  date: string;
  subject: string;
  body: string;
  /** Absent on an entry written before its commit exists. */
  commit?: { shortSha: string; fullSha: string };
}

interface ChangelogEntryInput {
  /** The heading's bracketed key: a short sha, or the entry id when no commit exists yet. */
  ref: string;
  date: string;
  subject: string;
  files: string[];
  backlog: string[];
  reason: string;
  changes: string;
}

interface RecordOptions {
  reason?: string;
  backlog?: string;
  changes?: string;
  quiet?: boolean;
}

type RecordableCheck =
  { skipped: true } | { skipped: false; files: string[]; changes: string };

interface LogRecord {
  /** Absent on an entry written before ids existed. */
  id?: string;
  ts: string;
  action: string;
  /** `sha` and `fullSha` are absent on an entry written before its commit. */
  sha?: string;
  fullSha?: string;
  date: string;
  subject: string;
  body: string;
  reason: string;
  backlog: string[];
  files: string[];
  changes: string;
}

function shStr(cmd: string): string {
  return execSync(cmd, { encoding: 'utf8' });
}
function tryShStr(cmd: string): string | null {
  try {
    return execSync(cmd, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

/** Runs git from the repo root, returning null when it exits non-zero. */
function runGit(args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: Infinity,
    });
  } catch {
    return null;
  }
}

function resolveTarget(name: string): ResolvedTarget {
  const t = TARGETS[name];
  if (!t) {
    console.error(
      `Unknown target "${name}". Valid: ${Object.keys(TARGETS).join(', ') || '(none — check .claude/houserules.config.json)'}.`,
    );
    process.exit(1);
  }
  return {
    ...t,
    changelogFile: resolve(REPO_ROOT, t.changelogPath),
    logFile: resolve(REPO_ROOT, t.logPath),
  };
}

function resolveSha(ref: string): string {
  const out = tryShStr(`git rev-parse --verify ${ref}^{commit}`);
  if (!out) {
    console.error(`Could not resolve commit "${ref}".`);
    process.exit(1);
  }
  return out.trim();
}

function gatherCommitInfo(fullSha: string): CommitInfo {
  const fmt = '%H%x1f%aI%x1f%s%x1f%b';
  const raw = shStr(`git show -s --format=${fmt} ${fullSha}`);
  const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  // fmt has four \x1f-delimited fields (%H, %aI, %s, %b), so a well-formed `git show`
  // line always splits into exactly four parts.
  const [sha, isoDate, subject, body = ''] = trimmed.split('\x1f');
  return {
    fullSha: sha!,
    shortSha: sha!.slice(0, SHORT_SHA_LENGTH),
    date: isoDate!.slice(0, 10),
    subject: subject!,
    body: body.replace(/\s+$/, ''),
  };
}

function listChangedFiles(fullSha: string, sourcePath: string): string[] {
  const out =
    tryShStr(`git show --name-only --pretty= ${fullSha} -- ${sourcePath}`) ||
    '';
  return out.split('\n').filter((f) => f && f.startsWith(sourcePath));
}

/**
 * The target's files the next commit will carry: the staged ones, or every changed and
 * untracked one when nothing at all is staged. A target with no staged file while something
 * else is staged has none, because the next commit does not touch it.
 */
function listUncommittedFiles(sourcePath: string): string[] {
  function listNames(args: string[]): string[] {
    return (runGit(args) ?? '').split('\0').filter(Boolean);
  }
  if (listNames(['diff', '--cached', '--name-only', '-z']).length) {
    return listNames([
      'diff',
      '--cached',
      '--name-only',
      '-z',
      '--',
      sourcePath,
    ]);
  }
  return [
    ...listNames(['diff', '--name-only', '-z', '--', sourcePath]),
    ...listNames([
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      sourcePath,
    ]),
  ].sort();
}

/**
 * Why no commit will carry an entry written to this log, or null when one will. A log that
 * does not exist yet is fine, because the commit it describes can add it.
 */
function findUntrackableReason(target: ResolvedTarget): string | null {
  if (runGit(['ls-files', '--', target.logPath])) return null;
  if (runGit(['check-ignore', '--', target.logPath]))
    return 'is ignored by git';
  return existsSync(target.logFile) ? 'is not tracked by git' : null;
}

function parseLogLine(line: string): LogRecord | null {
  try {
    return JSON.parse(line) as LogRecord;
  } catch {
    return null;
  }
}

function readLog(target: ResolvedTarget): LogRecord[] {
  if (!existsSync(target.logFile)) return [];
  const lines = readFileSync(target.logFile, 'utf8')
    .split('\n')
    .filter(Boolean);
  const records = lines.map(parseLogLine).filter((record) => record !== null);
  const unparsable = lines.length - records.length;
  if (unparsable) {
    console.error(
      `${target.logPath}: skipped ${unparsable} line(s) that could not be parsed as JSON.`,
    );
  }
  return records;
}

/** What identifies an entry in the log's history. A reformat of the line keeps it. */
function resolveEntryKey(record: LogRecord): string | undefined {
  return record.id ?? record.fullSha;
}

/**
 * Maps each entry key to the oldest commit reachable from HEAD that added it to the log.
 * One pass over the log's history, parents before children, so the first commit seen wins and
 * a later reformat of the line never takes the entry over. `-m` includes merge commits, since
 * an entry recorded just before a merge commit is added by the merge itself.
 */
function collectCommitsByEntryKey(target: ResolvedTarget): Map<string, string> {
  const history = runGit([
    'log',
    '--topo-order',
    '--reverse',
    `--format=${COMMIT_MARK}%H`,
    '-p',
    '-m',
    '--unified=0',
    '--text',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--',
    target.logPath,
  ]);
  const commits = new Map<string, string>();
  let commit = '';
  for (const line of (history ?? '').split('\n')) {
    if (line.startsWith(COMMIT_MARK)) commit = line.slice(1);
    if (!line.startsWith('+')) continue;
    const record = parseLogLine(line.slice(1));
    const key = record && resolveEntryKey(record);
    if (key && !commits.has(key)) commits.set(key, commit);
  }
  return commits;
}

/**
 * Resolves entries to the commit each describes, or null for one not yet committed. A stored
 * hash stands while it is an ancestor of HEAD. Otherwise the commit that added the entry wins,
 * and a stored hash with no such commit is all there is to report.
 */
function buildCommitResolver(
  target: ResolvedTarget,
): (record: LogRecord) => string | null {
  const addingCommits = collectCommitsByEntryKey(target);
  const ancestors = new Set((runGit(['rev-list', 'HEAD']) ?? '').split('\n'));
  return (record) => {
    if (record.fullSha && ancestors.has(record.fullSha)) return record.fullSha;
    return (
      addingCommits.get(resolveEntryKey(record) ?? '') ?? record.fullSha ?? null
    );
  };
}

function formatSha(commit: string | null): string {
  return commit?.slice(0, SHORT_SHA_LENGTH) ?? 'pending';
}

function extractBacklogIds(...sources: (string | undefined)[]): string[] {
  const ids = new Set<string>();
  for (const text of sources) {
    if (!text) continue;
    for (const m of text.match(BACKLOG_ID) || []) ids.add(m);
  }
  return [...ids];
}

function ensureChangelogHeader(target: ResolvedTarget) {
  if (existsSync(target.changelogFile)) return;
  mkdirSync(dirname(target.changelogFile), { recursive: true });
  writeFileSync(
    target.changelogFile,
    [
      `# ${target.label} Changelog`,
      '',
      `Per-commit record of changes to \`${target.sourcePath}/\`. Maintained by`,
      '`.claude/scripts/package-changelog.mjs` and the corresponding archivist agent.',
      '',
      'Each entry summarizes what shipped as a bullet list. For the full diff or',
      'any prior file state, use git directly:',
      '',
      '```',
      'git show <sha>',
      'git show <sha>~1:<file>',
      '```',
      '',
      'An entry headed by a `cl-` id was written before its commit. Look up its hash with',
      `\`node .claude/scripts/package-changelog.mjs show ${target.name} <id>\`.`,
      '',
      `The companion log \`${target.logPath}\` mirrors these entries as JSONL`,
      `for queries (\`node .claude/scripts/package-changelog.mjs list ${target.name}\`).`,
      '',
      SEPARATOR,
      '',
      '',
    ].join('\n'),
  );
}

function entryExistsInChangelog(
  target: ResolvedTarget,
  shortSha: string,
): boolean {
  if (!existsSync(target.changelogFile)) return false;
  const text = readFileSync(target.changelogFile, 'utf8');
  return new RegExp(`^## \\[${shortSha}\\] `, 'm').test(text);
}

/** Whether an entry written before its commit already describes this one. */
function hasShippedEntry(target: ResolvedTarget, fullSha: string): boolean {
  const addingCommits = collectCommitsByEntryKey(target);
  return readLog(target).some(
    (record) =>
      !record.fullSha && record.id && addingCommits.get(record.id) === fullSha,
  );
}

function renderChangelogEntry({
  ref,
  date,
  subject,
  files,
  backlog,
  reason,
  changes,
}: ChangelogEntryInput): string {
  const filesLine =
    files.length <= MAX_INLINE_FILES
      ? files.map((f) => `\`${f}\``).join(', ')
      : `${files.length} files`;
  const backlogLine = backlog.length ? backlog.join(', ') : '_none_';
  const reasonBlock = reason.trim() ? reason.trim() : '_no reason recorded_';
  const changesBlock = changes.trim() || '_(no changes recorded)_';
  return [
    `## [${ref}] ${subject}`,
    '',
    `**Date:** ${date} · **Files:** ${filesLine} · **Backlog:** ${backlogLine}`,
    '',
    reasonBlock,
    '',
    '### Changes',
    '',
    changesBlock,
    '',
    SEPARATOR,
    '',
    '',
  ].join('\n');
}

function appendToChangelog(target: ResolvedTarget, entry: string) {
  ensureChangelogHeader(target);
  const padded = readFileSync(target.changelogFile, 'utf8').replace(
    /\s*$/,
    '\n\n',
  );
  writeFileSync(target.changelogFile, padded + entry);
}

// The three ways a commit is NOT recordable: it never touched the target, it is already
// in the changelog, or the caller never supplied the required summary. Kept separate from
// the write itself so each precondition can be named and tested on its own.
function assertRecordable(
  target: ResolvedTarget,
  info: CommitInfo,
  changesInput: string | undefined,
  quiet: boolean | undefined,
): RecordableCheck {
  const files = listChangedFiles(info.fullSha, target.sourcePath);
  if (!files.length) {
    if (!quiet)
      console.error(
        `Commit ${info.shortSha} does not touch ${target.sourcePath}/. Nothing recorded.`,
      );
    return { skipped: true };
  }
  if (
    entryExistsInChangelog(target, info.shortSha) ||
    hasShippedEntry(target, info.fullSha)
  ) {
    if (!quiet)
      console.error(
        `Entry for ${info.shortSha} already in ${target.changelogPath}. Skipping.`,
      );
    return { skipped: true };
  }
  return { skipped: false, files, changes: requireChanges(changesInput) };
}

function requireChanges(changesInput: string | undefined): string {
  if (!changesInput || !changesInput.trim()) {
    console.error(
      'Missing required --changes "<bullet list>". The archivist agent must summarize what shipped.',
    );
    process.exit(1);
  }
  return changesInput.trim();
}

// The write itself: one changelog entry, appended to both the human-readable index and
// the JSONL log. Assumes the caller already checked its preconditions. Returns the entry's
// heading key, which is the short sha, or the entry id when no commit exists yet.
function writeRecord(
  target: ResolvedTarget,
  source: EntrySource,
  files: string[],
  changes: string,
  reasonOverride: string | undefined,
  backlogOverride: string | undefined,
): string {
  const id = `cl-${randomBytes(ENTRY_ID_BYTES).toString('hex')}`;
  const ref = source.commit?.shortSha ?? id;
  const reason = (reasonOverride ?? source.body).trim();

  let backlog;
  if (backlogOverride !== undefined) {
    backlog = backlogOverride
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } else {
    backlog = extractBacklogIds(source.subject, source.body, reason);
  }

  appendToChangelog(
    target,
    renderChangelogEntry({
      ref,
      date: source.date,
      subject: source.subject,
      files,
      backlog,
      reason,
      changes,
    }),
  );

  mkdirSync(dirname(target.logFile), { recursive: true });
  appendEvent(target.logFile, {
    id,
    ts: nowIso(),
    action: 'record',
    sha: source.commit?.shortSha,
    fullSha: source.commit?.fullSha,
    date: source.date,
    subject: source.subject,
    body: source.body,
    reason,
    backlog,
    files,
    changes,
  });

  return ref;
}

function recordCommit(
  target: ResolvedTarget,
  ref: string,
  {
    reason: reasonOverride,
    backlog: backlogOverride,
    changes: changesInput,
    quiet,
  }: RecordOptions = {},
) {
  const fullSha = resolveSha(ref);
  const info = gatherCommitInfo(fullSha);

  const check = assertRecordable(target, info, changesInput, quiet);
  if (check.skipped) return;

  const untrackableReason = findUntrackableReason(target);
  if (untrackableReason && !quiet) {
    console.error(
      `${target.logPath} ${untrackableReason}, so this entry stays keyed on ${info.shortSha}.`,
    );
  }

  const sha = writeRecord(
    target,
    { ...info, commit: info },
    check.files,
    check.changes,
    reasonOverride,
    backlogOverride,
  );

  if (!quiet) console.log(sha);
}

/** Records the change about to be committed, keyed on a generated id. */
function recordUncommitted(
  target: ResolvedTarget,
  subject: string,
  { reason, backlog, changes: changesInput, quiet }: RecordOptions,
) {
  const addingCommits = collectCommitsByEntryKey(target);
  const waiting = readLog(target).find(
    (record) => !record.fullSha && record.id && !addingCommits.has(record.id),
  );
  if (waiting) {
    console.error(
      `Entry ${waiting.id} in ${target.logPath} is not committed yet. Commit it, or drop it from both ledger files, before recording another.`,
    );
    process.exit(1);
  }

  const untrackableReason = findUntrackableReason(target);
  if (untrackableReason) {
    console.error(
      `${target.logPath} ${untrackableReason}, so no commit can carry the entry. Commit first, then pass its <sha> in place of --subject.`,
    );
    process.exit(1);
  }

  const files = listUncommittedFiles(target.sourcePath);
  if (!files.length) {
    if (!quiet)
      console.error(
        `The next commit does not touch ${target.sourcePath}/. Nothing recorded.`,
      );
    return;
  }

  const id = writeRecord(
    target,
    { date: todayDate(), subject, body: '' },
    files,
    requireChanges(changesInput),
    reason,
    backlog,
  );
  if (!quiet) console.log(id);
}

function show(target: ResolvedTarget, ref: string) {
  if (!existsSync(target.logFile)) {
    console.error(`No ${target.label.toLowerCase()} changelog log yet.`);
    process.exit(1);
  }
  const resolveCommit = buildCommitResolver(target);
  let found = 0;
  for (const record of readLog(target)) {
    const commit = resolveCommit(record);
    const matches =
      record.id === ref ||
      record.sha === ref ||
      (ref.length >= SHORT_SHA_LENGTH &&
        [record.fullSha, commit].some((sha) => sha?.startsWith(ref)));
    if (!matches) continue;
    found++;
    console.log(
      `[${record.ts}] ${record.action} ${formatSha(commit)} — ${record.subject}`,
    );
    if (record.id) console.log(`id: ${record.id}`);
    console.log(`date: ${record.date}`);
    console.log(`files: ${record.files.join(', ')}`);
    console.log(
      `backlog: ${record.backlog.length ? record.backlog.join(', ') : '(none)'}`,
    );
    console.log(`reason: ${record.reason || '(none)'}`);
    console.log('--- changes ---');
    console.log(record.changes || '(none)');
    console.log(SEPARATOR);
  }
  if (!found) {
    console.error(`No log entries for ${ref}.`);
    process.exit(1);
  }
}

function list(target: ResolvedTarget) {
  const records = readLog(target);
  if (!records.length) return;
  const resolveCommit = buildCommitResolver(target);
  for (const record of records) {
    const backlog = record.backlog?.length
      ? ` [${record.backlog.join(',')}]`
      : '';
    console.log(
      `${formatSha(resolveCommit(record))}  ${record.date}  ${record.subject}${backlog}`,
    );
  }
}

function usage() {
  console.error(
    [
      'Usage:',
      '  package-changelog.mjs record <target> --subject "..." --changes "<bullets>" [--reason "..."] [--backlog ID[,ID]] [--quiet]',
      '  package-changelog.mjs record <target> <sha|HEAD> --changes "<bullets>" [--reason "..."] [--backlog ID[,ID]] [--quiet]',
      '  package-changelog.mjs show   <target> <entry-id|short-or-full-sha>',
      '  package-changelog.mjs list   <target>',
      '',
      `Targets (from .claude/houserules.config.json): ${Object.keys(TARGETS).join(', ') || '(none defined)'}`,
      '',
      '--subject records the uncommitted change, before its commit. <sha|HEAD> records an existing commit.',
      '--changes is required and should be a markdown bullet list of what shipped.',
      'Pass via heredoc for multiline:',
      '  ... record <target> --subject "..." --changes "$(cat <<\'EOF\'',
      '  - one thing',
      '  - another thing',
      '  EOF',
      '  )"',
    ].join('\n'),
  );
}

for (const t of config.targets) {
  if (!t.sourcePath) continue;
  // Default paths live under .claude/changelogs/ so this ledger can NEVER collide
  // with the CHANGELOG.md that `changeset version` owns.
  TARGETS[t.name] = {
    name: t.name,
    sourcePath: t.sourcePath,
    changelogPath: t.changelogPath ?? `.claude/changelogs/${t.name}.md`,
    logPath: t.logPath ?? `.claude/changelogs/${t.name}.log`,
    label: t.label ?? t.name,
  };
}

switch (action) {
  case 'record': {
    const [name, ref] = positional;
    if (!name) {
      usage();
      process.exit(1);
    }
    const target = resolveTarget(name);
    const options = flags as RecordOptions;
    if (flags.subject === undefined) {
      recordCommit(target, ref ?? 'HEAD', options);
      break;
    }
    const subject = String(flags.subject).replace(/\s+/g, ' ').trim();
    if (ref || flags.subject === true || !subject) {
      console.error(
        'Pass --subject "<text>" before the commit, or a <sha> after it, not both.',
      );
      process.exit(1);
    }
    recordUncommitted(target, subject, options);
    break;
  }
  case 'show': {
    const [name, ref] = positional;
    if (!name || !ref) {
      usage();
      process.exit(1);
    }
    show(resolveTarget(name), ref);
    break;
  }
  case 'list': {
    const [name] = positional;
    if (!name) {
      usage();
      process.exit(1);
    }
    list(resolveTarget(name));
    break;
  }
  default:
    usage();
    process.exit(action ? 1 : 0);
}
