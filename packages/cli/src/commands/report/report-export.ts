import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import { HouseError } from '../../house-error.js';
import type { BashWallReport } from './bash-wall.js';
import { STOP_TOTAL_LABEL } from './hook-health.js';
import type { FixConfigSummary, ReportDocument } from './report-document.js';

const SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set(['git', 'gh']);
const MODULE_SIGNATURE = /^Cannot find module '([^']+)'$/;
const SCRIPT_SIGNATURE = /^missing script: (.+)$/;
const REDACTED_SIGNATURE = 'stderr line (redacted)';
// A leading `NAME=value` pair, whose value is often a path.
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/;
const ASSIGNMENT_ONLY = '(assignment)';
const EMPTY_COMMAND = '(empty)';

const REASON_REDACTED = '(reason redacted)';
const READ_GUARD_PREFIX = 'houserules read guard: ';
const READ_GUARD_DENYLISTED = 'matches a generated/denylisted pattern';
const READ_GUARD_WHY_PATTERN = `(${escapeRegExp(READ_GUARD_DENYLISTED)} \\(.+?\\)|is large \\(\\d+ KB > \\d+ KB\\))`;
const READ_GUARD_REASON = new RegExp(
  `^${escapeRegExp(READ_GUARD_PREFIX)}.+? ${READ_GUARD_WHY_PATTERN}${escapeRegExp(formatReadGuardAdvice('\u0000')).replace('\u0000', '.+?')}$`,
);
// An image's advice names no path, so it is kept as printed. Only its size limit varies.
const IMAGE_ADVICE_PATTERN = [
  'save a downscaled copy(?: under \\d+ KB)? in the scratchpad, then Read that copy\\.',
  'read what generates it instead\\. If you need to see it, save a copy(?: under \\d+ KB)? in the scratchpad, under a name the pattern does not match, then Read that copy\\.',
].join('|');
const IMAGE_READ_GUARD_REASON = new RegExp(
  `^${escapeRegExp(READ_GUARD_PREFIX)}.+? ${READ_GUARD_WHY_PATTERN}(\\. Don't read it whole — (?:${IMAGE_ADVICE_PATTERN}))$`,
);
const LEDGER_GATE_REASON =
  /^(Blocked by houserules subagent write gate: a subagent may not run ledger command )`.+`(\. Describe the issue and let the caller act on it\.)$/;
// The Bash guard's zsh glob block, as the current guard prints it and as CLI 0.22.0 did. A
// stored reason has no guard notice prefix. The flag word and its quoted form are masked.
const GLOB_BLOCK_BODIES = [
  '` has an unquoted glob, and zsh drops the command with `no matches found`. Outside a pipe, zsh abandons the rest of the list and exits 1. When this command feeds a pipe, the pipeline exits 0 and the list goes on. Quote the value: `',
  '` has an unquoted glob, and zsh drops the whole command with `no matches found` and exit 0. Quote the value: `',
] as const;
const GLOB_BLOCK_REASONS: readonly RegExp[] = GLOB_BLOCK_BODIES.map(
  (body) => new RegExp(`^\`[^\`]+(${escapeRegExp(body)})[^\`]+\`\\.$`),
);
// The Bash guard's block of a subagent's background command with no deadline. The reason quotes
// the wrapper path and the command, and a multi-line command cuts it off inside the command.
const DEADLINE_BLOCK_TEXT =
  "a subagent's background command runs with no deadline, so a hung command outlives the worker. Run it through run-bounded.mjs, which kills it at its deadline: ";
const DEADLINE_BLOCK_CLOSING = "'`. The tag comes from your brief.";
const DEADLINE_BLOCK_REASON = new RegExp(
  `^${escapeRegExp(`${DEADLINE_BLOCK_TEXT}\`node `)}.*?${escapeRegExp("run-bounded.mjs --tag <tag> -- '")}(.*)$`,
);
const FIXED_REASONS: ReadonlySet<string> = new Set([
  "git commit is the user's to run. Describe what's staged and stop.",
  "git push is the user's to run.",
  'git stash dumps the full untracked-file list into context. Use `git diff --name-only`, `git show HEAD:<path>`, or inspect the one file you changed.',
  'git checkout/restore/reset --hard/clean/switch -f discard uncommitted work, and a file reverted to HEAD loses every uncommitted edit in it, not only yours. Undo your own edit by applying its inverse with Edit. Switch branches with `git switch`. List untracked files with `git status --short`.',
  "Opening PRs/issues is the user's call. Describe what's ready and stop.",
  'Blocked by houserules subagent write gate: a subagent may not author a changeset. Changesets are one per feature, not one per incremental change. Describe the change and let the caller record it.',
  'Blocked by houserules subagent write gate: a subagent may not edit a ledger or changeset file directly.',
]);

const BARE_SCRIPT_NAME = /^[\w-]+\.(?:mjs|cjs|js)$/;
// A dispatcher's run is named by joining its scripts, `a.mjs, b.mjs`.
const JOINED_SCRIPT_NAMES =
  /^[\w-]+\.(?:mjs|cjs|js)(?:, [\w-]+\.(?:mjs|cjs|js))+$/;
const PRE_TOOL_USE_LABEL = /^PreToolUse:[\w-]+$/;

/**
 * Returns a copy with every command reduced to its family, every crash signature reduced
 * to a module basename or a fixed placeholder, and every Stop hook name that is not a bare
 * script name reduced to its command family. The input is not mutated.
 */
export function redactDocument(document: ReportDocument): ReportDocument {
  const { stopHooks } = document.hooks;
  const { fix, bashWall, ...rest } = document;
  return {
    ...rest,
    ...(fix ? { fix: maskFix(fix) } : {}),
    ...(bashWall ? { bashWall: maskBashWall(bashWall) } : {}),
    hooks: {
      ...document.hooks,
      crashSignatures: redactSignatures(document.hooks.crashSignatures),
      ...(stopHooks ? { stopHooks: redactStopHooks(stopHooks) } : {}),
    },
    guard: document.guard.map(({ reason, guard, ...block }) => ({
      ...block,
      ...(reason === undefined ? {} : { reason: redactReason(reason) }),
      blockedCommand: commandFamily(block.blockedCommand),
      ...(guard === undefined ? {} : { guard: redactHookName(guard) }),
    })),
    friction: {
      ...document.friction,
      denials: document.friction.denials.map((denial) => ({
        ...denial,
        command: commandFamily(denial.command),
      })),
      retryRuns: document.friction.retryRuns.map((run) => ({
        ...run,
        command: commandFamily(run.command),
      })),
    },
  };
}

/** Writes the document as pretty JSON, creating parent directories. */
export function writeExportFile(path: string, document: ReportDocument): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
}

/** Reads and validates each file in order. Throws `HouseError` naming the first bad path. */
export function readImportFiles(paths: string[]): ReportDocument[] {
  return paths.map(readImportFile);
}

// Shell punctuation that can precede the executable: subshell and group openers, quotes.
function bareToken(token: string): string {
  return token.replace(/^[({'"`]+/, '').replace(/['"`]+$/, '');
}

// A token with a slash is a path, which may name a machine, a user, or a repo. Keep what it
// ran, which is the basename, never where it lived.
function nameOf(token: string): string {
  const bare = bareToken(token);
  return bare.includes('/') ? basename(bare) : bare;
}

// A leading assignment, or bare punctuation such as a lone `(` or `{`, precedes the executable.
function isPrefixToken(token: string): boolean {
  return ENV_ASSIGNMENT.test(token) || bareToken(token) === '';
}

function commandFamily(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return EMPTY_COMMAND;
  let index = 0;
  while (index < tokens.length && isPrefixToken(tokens[index] ?? ''))
    index += 1;
  const first = tokens[index];
  if (first === undefined) return ASSIGNMENT_ONLY;
  const name = nameOf(first);
  const second = tokens[index + 1];
  if (second !== undefined && SUBCOMMAND_TOOLS.has(name))
    return `${name} ${nameOf(second)}`;
  return name;
}
function formatReadGuardAdvice(path: string): string {
  return `. Don't read it whole — grep for what you need (\`grep -n '<pattern>' ${path}\`) then Read with offset+limit, or re-run this Read with an explicit limit if you truly need a window.`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The read guard's message with the blocked path and the matched glob masked. Sizes are kept. */
function redactReadGuardReason(why: string, advice: string): string {
  const maskedWhy = why.startsWith(READ_GUARD_DENYLISTED)
    ? `${READ_GUARD_DENYLISTED} (<pattern>)`
    : why;
  return `${READ_GUARD_PREFIX}<path> ${maskedWhy}${advice}`;
}

// A closing text with anything after it is extra text, not a cut-off command.
function isDeadlineBlock(reason: string): boolean {
  const command = DEADLINE_BLOCK_REASON.exec(reason)?.[1];
  if (command === undefined) return false;
  return (
    !command.includes(DEADLINE_BLOCK_CLOSING) ||
    command.endsWith(DEADLINE_BLOCK_CLOSING)
  );
}

/**
 * Masks the interpolated parts of a guard reason: paths and globs from the read guard, the
 * ledger subcommand from the write gate, the wrapper path and command from the background
 * deadline block, the pattern of a config rule. Messages that interpolate
 * nothing pass through. A reason matching no known message shape becomes a placeholder, since an
 * unknown string may carry private input.
 */
function redactReason(reason: string): string {
  const read = READ_GUARD_REASON.exec(reason);
  if (read)
    return redactReadGuardReason(
      read[1] ?? '',
      formatReadGuardAdvice('<path>'),
    );
  const image = IMAGE_READ_GUARD_REASON.exec(reason);
  if (image) return redactReadGuardReason(image[1] ?? '', image[2] ?? '');
  const ledger = LEDGER_GATE_REASON.exec(reason);
  if (ledger) return `${ledger[1]}\`<subcommand>\`${ledger[2]}`;
  for (const pattern of GLOB_BLOCK_REASONS) {
    const glob = pattern.exec(reason);
    if (glob) return `\`<flag>${glob[1]}<quoted flag>\`.`;
  }
  if (isDeadlineBlock(reason))
    return `${DEADLINE_BLOCK_TEXT}\`node <wrapper> --tag <tag> -- '<command>${DEADLINE_BLOCK_CLOSING}`;
  if (FIXED_REASONS.has(reason)) return reason;
  return REASON_REDACTED;
}

function redactSignature(signature: string): string {
  const module = MODULE_SIGNATURE.exec(signature);
  if (module) return `Cannot find module '${basename(module[1] ?? '')}'`;
  const script = SCRIPT_SIGNATURE.exec(signature);
  if (script) return `missing script: ${basename(script[1] ?? '')}`;
  return REDACTED_SIGNATURE;
}

function redactSignatures(
  signatures: { signature: string; count: number }[],
): { signature: string; count: number }[] {
  const merged = new Map<string, number>();
  for (const { signature, count } of signatures) {
    const redacted = redactSignature(signature);
    merged.set(redacted, (merged.get(redacted) ?? 0) + count);
  }
  return [...merged].map(([signature, count]) => ({ signature, count }));
}
// A hook that maps to no script keeps its raw command as its name, and a command can carry a
// path or an argument. A bare script basename, the per-Stop total row, and a
// `PreToolUse:<tool>` label are safe.
function redactHookName(name: string): string {
  if (
    BARE_SCRIPT_NAME.test(name) ||
    JOINED_SCRIPT_NAMES.test(name) ||
    name === STOP_TOTAL_LABEL ||
    PRE_TOOL_USE_LABEL.test(name)
  )
    return name;
  return commandFamily(name);
}

function redactStopHooks(
  stopHooks: NonNullable<ReportDocument['hooks']['stopHooks']>,
): NonNullable<ReportDocument['hooks']['stopHooks']> {
  // Two raw commands can reduce to one family and stay two rows, since percentiles do not add.
  return stopHooks.map((row) => ({
    ...row,
    hook: redactHookName(row.hook),
  }));
}

/** Rebuilds the fix block from its named fields only, so a stray key never leaves the export. */
/** Keeps the slowest calls' timing and cuts each command to its family. */
function maskBashWall(bashWall: BashWallReport): BashWallReport {
  return {
    ...bashWall,
    slowest: bashWall.slowest.map((call) => ({
      ...call,
      command: commandFamily(call.command),
    })),
  };
}

function maskFix(fix: FixConfigSummary): FixConfigSummary {
  return {
    runsAtRoot: fix.runsAtRoot === true,
    commandCount: Number(fix.commandCount),
    hasFilterFlag: fix.hasFilterFlag === true,
    passPaths: fix.passPaths === true,
    targetsWithFixCommands: Number(fix.targetsWithFixCommands),
  };
}

function isReportDocument(value: unknown): value is ReportDocument {
  if (typeof value !== 'object' || value === null) return false;
  const { meta, tokens } = value as { meta?: unknown; tokens?: unknown };
  if (typeof meta !== 'object' || meta === null) return false;
  const { label, generatedAt } = meta as Record<string, unknown>;
  if (typeof label !== 'string' || typeof generatedAt !== 'string')
    return false;
  if (typeof tokens !== 'object' || tokens === null) return false;
  const { totals } = tokens as { totals?: unknown };
  return typeof totals === 'object' && totals !== null;
}

function readImportFile(path: string): ReportDocument {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (cause) {
    throw new HouseError(
      `Cannot read ${path}: the file is missing or unreadable.`,
      { cause },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new HouseError(`Cannot import ${path}: the file is not valid JSON.`, {
      cause,
    });
  }
  if (!isReportDocument(parsed))
    throw new HouseError(
      `Cannot import ${path}: the file is not a houserules report export.`,
    );
  return parsed;
}
