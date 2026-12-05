#!/usr/bin/env node
/**
 * Non-interactive changeset author. Validates package names and bump levels, then writes
 * the changeset with the repo's own @changesets/write, the exact writer `changeset add`
 * uses, so files always match the installed changesets version. That library is required.
 * When it cannot be resolved from the repo root this exits 1 with install instructions.
 *
 * Usage:
 *   changeset-write.mjs --pkg <name>[:none|patch|minor|major] [--pkg ...] --summary "..."
 *   changeset-write.mjs --empty --summary "why no release is needed"
 *   changeset-write.mjs --amend <id> --summary "..." [--pkg ...]
 *   changeset-write.mjs --amend <keep> --absorb <id> [--absorb ...] --summary "..."
 *   echo "summary" | changeset-write.mjs --pkg <name>
 *
 * Options:
 *   --pkg name[:level]  package to bump. Repeatable. Level defaults to --level.
 *   --level <l>         default bump level for --pkg entries without one (patch).
 *   --summary "..."     changelog body. Read from stdin when omitted and piped.
 *   --empty             record "no release needed" (no packages bumped).
 *   --amend <id>        rewrite a pending .changeset/<id>.md in place instead of adding
 *                       a new one, for a feature that already has a changeset. Its
 *                       declared bumps are kept and merged with any --pkg given.
 *   --absorb <id>       fold another pending changeset into --amend and delete it.
 *                       Repeatable. Requires --amend. The survivor's bumps are the
 *                       union of its own, every absorbed file's, and any --pkg given,
 *                       at the highest level named for each package.
 *   --chat <id>         session id to stamp on the outcome record, linking the
 *                       changeset to the session that wrote it.
 *
 * Package names are validated against the packages that actually exist, the workspace
 * members or the root package in a single-package repo, never against a possibly-stale
 * houserules.config.json.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import { BACKLOG_ID } from '@houserules/payload/backlog-id';
import { listPublishablePackageNames } from '@houserules/payload/workspaces';

import {
  SUMMARY_WORD_LIMIT,
  countSummaryWords,
} from './lib/changeset-summary.mjs';

const LEVELS: ReadonlySet<string> = new Set([
  'none',
  'patch',
  'minor',
  'major',
]);
const OUTCOME_RECORD = '.claude/state/changesets.jsonl';
const LEVEL_RANK: Record<string, number> = {
  none: 0,
  patch: 1,
  minor: 2,
  major: 3,
};
const RELEASE_LINE =
  /^\s*['"]?([^'"]+?)['"]?\s*:\s*(none|patch|minor|major)\s*$/;

interface Changeset {
  summary: string;
  releases: { name: string; type: string }[];
}

interface Release {
  name: string;
  level: string;
}

// Shape of the repo's own @changesets/write, resolved dynamically at runtime —
// it is never a dependency of this package (see loadOfficialWrite).
type ChangesetWriter = (changeset: Changeset, cwd: string) => Promise<string>;

interface WriteOptions {
  pkgArgs: string[];
  summaryArg: string | undefined;
  defaultLevel: string;
  isEmpty: boolean;
  amend: string | undefined;
  absorb: string[];
  chat: string | undefined;
}

interface Amendment {
  amendTarget: string | undefined;
  absorbTargets: string[];
}

// Falls back to @changesets/cli's own module context, because a strict layout like
// pnpm's does not expose transitive deps at the root.
async function loadOfficialWrite(
  root: string,
): Promise<ChangesetWriter | null> {
  const req = createRequire(join(root, 'package.json'));
  let resolved: string;
  try {
    resolved = req.resolve('@changesets/write');
  } catch {
    try {
      resolved = createRequire(
        req.resolve('@changesets/cli/package.json'),
      ).resolve('@changesets/write');
    } catch {
      return null;
    }
  }
  const mod = (await import(pathToFileURL(resolved).href)) as {
    default?: ChangesetWriter | { default?: ChangesetWriter };
  };
  const write =
    (mod.default as { default?: ChangesetWriter } | undefined)?.default ??
    (mod.default as ChangesetWriter | undefined);
  if (typeof write !== 'function')
    throw new Error(`@changesets/write at ${resolved} has no write function.`);
  return write;
}

function usage(message?: string): never {
  if (message) console.error(`${message}\n`);
  console.error(
    [
      'Usage:',
      '  changeset-write.mjs --pkg <name>[:none|patch|minor|major] [--pkg ...] --summary "..."',
      '  changeset-write.mjs --empty --summary "why no release is needed"',
      '  changeset-write.mjs --amend <id> --summary "..." [--pkg ...]',
      '  changeset-write.mjs --amend <keep> --absorb <id> [--absorb ...] --summary "..."',
      '',
      'Summary comes from --summary or stdin. Multiple --pkg flags allowed.',
    ].join('\n'),
  );
  process.exit(1);
}

// Appends to the outcome record: the durable, session-linked trace of what was written,
// which survives the changeset file's own deletion at release. Measurement metadata only,
// so a failed write warns and never fails the changeset.
function recordOutcome(
  repoRoot: string,
  file: string,
  chat: string | undefined,
  action: 'add' | 'amend',
): void {
  try {
    const recordPath = join(repoRoot, OUTCOME_RECORD);
    mkdirSync(dirname(recordPath), { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      file,
      action,
      ...(chat ? { chat } : {}),
    };
    appendFileSync(recordPath, `${JSON.stringify(entry)}\n`);
  } catch (e) {
    console.error(
      `note: could not record the changeset outcome: ${(e as Error)?.message ?? e}`,
    );
  }
}

// Accepts the id, the filename, or the path the script itself printed, so amending never
// needs the caller to reshape what they were handed.
function resolveAmendTarget(changesetDir: string, raw: string): string {
  const name = basename(raw).replace(/\.md$/i, '');
  if (!name || /^readme$/i.test(name)) {
    console.error(`"${raw}" is not a changeset id.`);
    process.exit(1);
  }
  const file = join(changesetDir, `${name}.md`);
  if (!existsSync(file)) {
    console.error(`No pending changeset at .changeset/${name}.md.`);
    process.exit(1);
  }
  return file;
}

// The frontmatter @changesets/write emits is one `'name': level` per line between two
// `---` fences, so a line scan reads it back without a parser dependency.
function readReleases(file: string): Release[] {
  const lines = readFileSync(file, 'utf8').split('\n');
  if (lines[0]?.trim() !== '---') return [];
  const releases: Release[] = [];
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    const match = RELEASE_LINE.exec(line);
    // Both capture groups in RELEASE_LINE are required (no `?`), so a successful match
    // always populates match[1] and match[2].
    if (match) releases.push({ name: match[1]!, level: match[2]! });
  }
  return releases;
}

// An amended changeset covers the whole feature, so a package the pending file already
// declares stays declared. On a conflict the higher bump wins, since the feature grew
// into it.
function mergeReleases(existing: Release[], incoming: Release[]): Release[] {
  const byName = new Map(existing.map((r) => [r.name, r]));
  for (const entry of incoming) {
    const prior = byName.get(entry.name);
    const entryRank = LEVEL_RANK[entry.level] ?? -1;
    const priorRank = prior ? (LEVEL_RANK[prior.level] ?? -1) : -1;
    if (!prior || entryRank > priorRank) byName.set(entry.name, entry);
  }
  return [...byName.values()];
}

function parseOptions(argv: string[]): WriteOptions {
  let values: {
    pkg?: string[];
    summary?: string;
    level?: string;
    empty?: boolean;
    amend?: string;
    absorb?: string[];
    chat?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        pkg: { type: 'string', multiple: true },
        summary: { type: 'string' },
        level: { type: 'string' },
        empty: { type: 'boolean' },
        amend: { type: 'string' },
        absorb: { type: 'string', multiple: true },
        chat: { type: 'string' },
      },
      allowPositionals: false,
    }));
  } catch (e) {
    const message = (e as Error).message;
    const bad = message.match(/'(-[^']*)'/)?.[1] ?? message;
    usage(`Unknown argument "${bad}".`);
  }

  const defaultLevel = values.level ?? 'patch';
  if (!LEVELS.has(defaultLevel))
    usage(`Invalid --level "${defaultLevel}" (none|patch|minor|major).`);
  return {
    pkgArgs: values.pkg ?? [],
    summaryArg: values.summary,
    defaultLevel,
    isEmpty: values.empty ?? false,
    amend: values.amend,
    absorb: values.absorb ?? [],
    chat: values.chat,
  };
}

function gitRoot(): string {
  try {
    return execSync('git rev-parse --show-toplevel', {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    console.error('Not inside a git work tree.');
    process.exit(1);
  }
}

/** The changelog summary from --summary or piped stdin, exiting 1 when it cannot be published. */
function readValidSummary(summaryArg: string | undefined): string {
  let summary = summaryArg;
  if (summary === undefined && !process.stdin.isTTY) {
    try {
      summary = readFileSync(0, 'utf8');
    } catch {
      summary = '';
    }
  }
  summary = (summary ?? '').trim();
  if (!summary)
    usage(
      'A non-empty --summary (or piped stdin) is required — it becomes the changelog entry.',
    );

  // A summary is published in the CHANGELOG, and a ledger id resolves only against this
  // repo's local ledger. One id already reached a published CHANGELOG this way.
  const leakedIds = [...new Set(summary.match(BACKLOG_ID) ?? [])];
  if (leakedIds.length) {
    console.error(
      `Summary carries ledger id(s) ${leakedIds.join(', ')}. A changeset is published text, and ids resolve only against the local ledger. Reword the summary to state the context itself.`,
    );
    process.exit(1);
  }

  const wordCount = countSummaryWords(summary);
  if (wordCount > SUMMARY_WORD_LIMIT) {
    console.error(
      `Summary is ${wordCount} words, over the limit of ${SUMMARY_WORD_LIMIT}. State the one change in ${SUMMARY_WORD_LIMIT} words or fewer.`,
    );
    process.exit(1);
  }
  return summary;
}

function prepareChangesetDir(root: string): string {
  const dir = join(root, '.changeset');
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, 'config.json'))) {
    console.error(
      'note: .changeset/config.json is missing — run `npx @changesets/cli init` before release time.',
    );
  }
  return dir;
}

/** The pending file --amend rewrites and the files --absorb folds into it, exiting on a bad pair. */
function resolveAmendment(dir: string, options: WriteOptions): Amendment {
  const amendTarget = options.amend
    ? resolveAmendTarget(dir, options.amend)
    : undefined;

  if (options.absorb.length && !amendTarget)
    usage(
      '--absorb requires --amend <id> to name the changeset that survives.',
    );
  if (options.absorb.length && options.isEmpty)
    usage(
      '--empty cannot be combined with --absorb. The absorbed bumps would be discarded.',
    );

  const absorbTargets: string[] = [];
  for (const raw of options.absorb) {
    const file = resolveAmendTarget(dir, raw);
    if (file === amendTarget) {
      console.error(`Cannot absorb "${raw}" into itself.`);
      process.exit(1);
    }
    absorbTargets.push(file);
  }
  return { amendTarget, absorbTargets };
}

function parsePkgArgs(pkgArgs: string[], defaultLevel: string): Release[] {
  return pkgArgs.map((raw) => {
    if (!raw) usage('--pkg needs a value.');
    const at = raw.lastIndexOf(':');
    const hasLevel = at > 0 && LEVELS.has(raw.slice(at + 1));
    const name = hasLevel ? raw.slice(0, at) : raw;
    const level = hasLevel ? raw.slice(at + 1) : defaultLevel;
    return { name, level };
  });
}

/** The releases to write: --pkg merged over any amended and absorbed bumps, each validated. */
function resolveReleases(
  root: string,
  options: WriteOptions,
  { amendTarget, absorbTargets }: Amendment,
): Release[] {
  if (options.isEmpty) return [];
  const valid = listPublishablePackageNames(root);
  if (!valid.length) {
    console.error(
      'No packages found (no workspace members and no named root package.json).',
    );
    process.exit(1);
  }
  let entries = parsePkgArgs(options.pkgArgs, options.defaultLevel);
  if (amendTarget) {
    let merged = readReleases(amendTarget);
    for (const file of absorbTargets)
      merged = mergeReleases(merged, readReleases(file));
    entries = mergeReleases(merged, entries);
  }
  if (!entries.length) {
    if (amendTarget) {
      if (!absorbTargets.length)
        usage(
          'The amended changeset declares no packages. Pass --pkg, or --empty to keep it release-free.',
        );
    } else if (valid.length === 1)
      // valid.length === 1 guarantees valid[0] is present.
      entries = [{ name: valid[0]!, level: options.defaultLevel }];
    else usage(`Specify --pkg. Valid packages: ${valid.join(', ')}`);
  }
  for (const entry of entries) {
    if (!valid.includes(entry.name)) {
      console.error(
        `Unknown package "${entry.name}". Valid packages: ${valid.join(', ')}`,
      );
      process.exit(1);
    }
  }
  return entries;
}

async function requireOfficialWrite(root: string): Promise<ChangesetWriter> {
  const officialWrite = await loadOfficialWrite(root);
  if (officialWrite) return officialWrite;
  console.error(
    [
      'Cannot author a changeset: @changesets/write is not resolvable from this repo.',
      'houserules writes changesets only with the official changesets library — no fallback.',
      'Fix: install the CLI as a root devDependency, then rerun:',
      '  pnpm add -D -w @changesets/cli   # npm: npm install -D @changesets/cli',
      'Notes: a pnpx/npx-only root script is not enough (nothing is resolvable from',
      'the repo root); pnpm catalogMode strict needs a catalog entry for it first.',
    ].join('\n'),
  );
  process.exit(1);
}

/** Writes with the official writer, moves an amendment onto its pending file, and prints the path. */
async function writeChangeset(
  root: string,
  dir: string,
  changeset: Changeset,
  { amendTarget, absorbTargets }: Amendment,
): Promise<string> {
  const officialWrite = await requireOfficialWrite(root);
  let id: string;
  try {
    id = await officialWrite(changeset, root);
  } catch (e) {
    console.error(`@changesets/write failed: ${(e as Error)?.message ?? e}`);
    process.exit(1);
  }

  // The official writer always mints its own human-id filename. Amending moves that output
  // onto the pending file, so the feature keeps one changeset at one stable path and the
  // rewrite reads as a modification rather than an add plus a delete.
  if (!amendTarget) {
    console.log(`.changeset/${id}.md`);
    return `${id}.md`;
  }
  renameSync(join(dir, `${id}.md`), amendTarget);
  for (const file of absorbTargets) unlinkSync(file);
  console.log(`.changeset/${basename(amendTarget)}`);
  return basename(amendTarget);
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const root = gitRoot();
  const summary = readValidSummary(options.summaryArg);
  const dir = prepareChangesetDir(root);
  const amendment = resolveAmendment(dir, options);
  const releases = resolveReleases(root, options, amendment).map((entry) => ({
    name: entry.name,
    type: entry.level,
  }));

  const file = await writeChangeset(
    root,
    dir,
    { summary, releases },
    amendment,
  );
  recordOutcome(
    root,
    file,
    options.chat,
    amendment.amendTarget ? 'amend' : 'add',
  );
}

// Guarded so the gate can import the count and the limit without running the author.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  await main();
}
