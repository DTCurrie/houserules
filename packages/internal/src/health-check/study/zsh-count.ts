#!/usr/bin/env node
/**
 * Counts zsh `no matches found` failures among the Bash tool results in Claude Code transcripts
 * and prints counts only, never transcript text or a matched token.
 *
 * Usage: node zsh-count.ts --root <projects dir | project dir> --since <YYYY-MM-DD>
 *
 * Both flags are required. A missing one prints a usage line to stderr and exits 2.
 * `--root` is the directory that holds the project directories, or one project directory. It is
 * one project directory when a `.jsonl` sits directly in it or a `subagents` directory is one level
 * down. The project is then the root's own basename.
 * Population: every `.jsonl` under `--root`, tool_use blocks deduplicated by id, entries
 * stamped from `--since` on. A `subagents` path segment marks a subagent transcript.
 * - phrase: a Bash result holds `no matches found`. Every phrase hit is a failure.
 * - strict: a phrase result with a line zsh printed, one that starts with
 *   `(eval):<n>: no matches found: ` or `zsh:<n>: no matches found: `. Quoted copies do not count.
 * - refusal: a phrase result that holds `has an unquoted glob`, the Bash guard's block text.
 * - flag: a strict result whose first token starts with `--` and holds `=`.
 * - retry: within the next four tool calls, a Bash call whose first 600 characters are at least
 *   0.5 similar to the failing one, or that quotes the failing token. A retry that fails too
 *   counts as a repeat failure and the search goes on. Retry cost is the weighted input of the
 *   assistant messages between the failure and its retry, weighted the report's way: 1-hour
 *   cache writes at 2, 5-minute writes at 1.25, reads at 0.1.
 * Breakdowns: per day and project class, per category, per agent type, per project class.
 * Project class is the project directory name without a leading `-Users-<name>-` and `Projects-`
 * and without a trailing `--claude-worktrees-...`. A name that holds `houserules-ev` is `eval-tmp`.
 *
 * Exit codes: 0 printed, 2 missing flag. Reads transcripts and `.meta.json` siblings, writes
 * stdout only. Node builtins only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Tally {
  calls: number;
  phrase: number;
  strict: number;
  refusal: number;
  flag: number;
}

interface SideCount {
  main: number;
  subagent: number;
}

interface AgentTypeCount {
  failures: number;
  bashCalls: number;
}

interface OutcomeCounts {
  bashCalls: number;
  failCalls: number;
  flagged: number;
  failTokens: number;
  failWithOtherOutput: number;
  sessionsTouched: number;
  categories: Map<string, SideCount>;
  agentTypes: Map<string, AgentTypeCount>;
  retried: number;
  abandoned: number;
  retryQuotedToken: Map<boolean, number>;
  repeatFailures: Map<number, number>;
  retryTurns: number[];
  retryWallSeconds: number[];
  retryWeightedInput: number[];
  touchedWeightedInput: number;
  touchedRetryWeightedInput: number;
  allWeightedInput: number;
  byProjectClass: Map<string, number>;
  noRetryOtherOutput: Map<boolean, number>;
  noRetryGrepTool: Map<boolean, number>;
  noRetryByCategory: Map<string, number>;
  transcriptsWithFailures: number;
  transcriptsWithMultiple: number;
  failuresInMultiple: number;
  maxFailuresPerTranscript: number;
}

interface ZshCounts {
  total: Tally;
  byDay: Map<string, Tally>;
  outcome: OutcomeCounts;
}

interface ToolCall {
  id: string;
  name: string;
  command: string;
  timestamp: string;
  messageId: string | undefined;
}

interface ToolResult {
  text: string;
  isError: boolean;
  timestamp: string;
}

interface TranscriptUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number };
}

interface TranscriptEntry {
  type?: string;
  timestamp?: unknown;
  message?: { id?: string; usage?: TranscriptUsage; content?: unknown };
}

interface TranscriptData {
  calls: ToolCall[];
  results: Map<string, ToolResult>;
  messageWeights: Map<string, number>;
}

const STRICT_PATTERN = /^(?:\(eval\)|zsh):\d+: no matches found: (\S+)/gm;
const COMMAND_SPLIT = /&&|\|\||;|\||\n|\$\(|`/;
const WRAPPER_WORDS = new Set([
  'sudo',
  'time',
  'do',
  'then',
  'else',
  '!',
  'xargs',
  'command',
  '(',
  '{',
]);
const READ_VERBS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'md5',
  'shasum',
  'du',
]);
const TOOL_VERBS = new Set([
  'node',
  'npx',
  'pnpm',
  'vitest',
  'tsc',
  'prettier',
  'eslint',
  'python3',
  'python',
  'jq',
]);
const RETRY_WINDOW = 4;
const RETRY_SIMILARITY = 0.5;
const SIMILARITY_PREFIX = 600;
const AUTOJUNK_MIN_LENGTH = 200;
const REPEAT_CAP = 3;
const FIVE_MINUTE_WRITE_WEIGHT = 1.25;
const ONE_HOUR_WRITE_WEIGHT = 2;
const CACHE_READ_WEIGHT = 0.1;
const P90_QUANTILE = 0.9;

function emptyTally(): Tally {
  return { calls: 0, phrase: 0, strict: 0, refusal: 0, flag: 0 };
}

function readResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof part.text === 'string'
        ? part.text
        : '',
    )
    .join('\n');
}

/** Names the class of a transcript project directory. A repo's worktrees share its class. */
export function classifyProject(projectDir: string): string {
  if (projectDir.includes('houserules-ev')) return 'eval-tmp';
  return projectDir
    .replace(/--claude-worktrees-.*$/, '')
    .replace(/^-Users-[^-]+-/, '')
    .replace(/^Projects-/, '');
}

function findSegmentVerb(command: string, token: string): string {
  if (token === '') return 'not-located';
  const segment = command
    .split(COMMAND_SPLIT)
    .find((candidate) => candidate.includes(token));
  if (segment === undefined) return 'not-located';
  let words = segment
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '' && !/^[A-Z_]+=/.test(word));
  while (words.length > 0 && WRAPPER_WORDS.has(words[0]!))
    words = words.slice(1);
  return words.length > 0 ? basename(words[0]!) : '?';
}

/** Names the shape of the failing token, using the verb of the command segment that holds it. */
function categorize(token: string, command: string): string {
  const trimmed = token.trim();
  const verb = findSegmentVerb(command, trimmed);
  if (trimmed.startsWith('-')) {
    return trimmed.includes('include') || trimmed.includes('exclude')
      ? 'flag --include/--exclude=GLOB'
      : 'other flag=GLOB';
  }
  if (
    trimmed.includes('://') ||
    (trimmed.includes('?') && trimmed.includes('='))
  )
    return 'URL or query string with ?';
  if (trimmed.includes('[') && !trimmed.includes('*') && !trimmed.includes('?'))
    return 'bracket subscript [..]';
  if (trimmed.includes('**')) return 'recursive ** path';
  if (verb === 'find') return 'find -name/-path unquoted pattern';
  if (!/[*?[]/.test(trimmed)) return 'other';
  if (verb === 'ls') return 'ls dir/GLOB';
  if (verb === 'rm' || verb === 'rmdir') return 'rm dir/GLOB';
  if (READ_VERBS.has(verb)) return 'read cmd (cat/head/tail/wc/du) dir/GLOB';
  if (['grep', 'rg', 'ugrep', 'egrep'].includes(verb))
    return 'grep/rg path arg GLOB';
  if (['cp', 'mv', 'ln', 'chmod', 'touch'].includes(verb))
    return 'cp/mv/chmod dir/GLOB';
  if (verb === 'for' || verb === 'in') return 'for x in GLOB loop';
  if (TOOL_VERBS.has(verb)) return 'tool arg GLOB (node/pnpm/npx/jq/...)';
  if (verb === 'git') return 'git pathspec GLOB';
  return 'other path GLOB';
}

function findLongestMatch(
  a: string[],
  b: string[],
  indexByChar: Map<string, number[]>,
  bounds: [alo: number, ahi: number, blo: number, bhi: number],
): [number, number, number] {
  const [alo, ahi, blo, bhi] = bounds;
  let bestI = alo;
  let bestJ = blo;
  let bestSize = 0;
  let previousLengths = new Map<number, number>();
  for (let i = alo; i < ahi; i += 1) {
    const lengths = new Map<number, number>();
    for (const j of indexByChar.get(a[i]!) ?? []) {
      if (j < blo) continue;
      if (j >= bhi) break;
      const size = (previousLengths.get(j - 1) ?? 0) + 1;
      lengths.set(j, size);
      if (size > bestSize) {
        bestI = i - size + 1;
        bestJ = j - size + 1;
        bestSize = size;
      }
    }
    previousLengths = lengths;
  }
  while (bestI > alo && bestJ > blo && a[bestI - 1] === b[bestJ - 1]) {
    bestI -= 1;
    bestJ -= 1;
    bestSize += 1;
  }
  while (
    bestI + bestSize < ahi &&
    bestJ + bestSize < bhi &&
    a[bestI + bestSize] === b[bestJ + bestSize]
  ) {
    bestSize += 1;
  }
  return [bestI, bestJ, bestSize];
}

/**
 * The ratio Python's `difflib.SequenceMatcher(None, a, b).ratio()` returns over the first 600
 * code points of each string, autojunk included.
 */
export function computeSimilarity(first: string, second: string): number {
  const a = Array.from(first).slice(0, SIMILARITY_PREFIX);
  const b = Array.from(second).slice(0, SIMILARITY_PREFIX);
  if (a.length + b.length === 0) return 1;
  const indexByChar = new Map<string, number[]>();
  b.forEach((char, index) =>
    indexByChar.set(char, [...(indexByChar.get(char) ?? []), index]),
  );
  if (b.length >= AUTOJUNK_MIN_LENGTH) {
    const popularLimit = Math.floor(b.length / 100) + 1;
    for (const [char, indexes] of indexByChar)
      if (indexes.length > popularLimit) indexByChar.delete(char);
  }
  const queue: [number, number, number, number][] = [
    [0, a.length, 0, b.length],
  ];
  let matched = 0;
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const [i, j, size] = findLongestMatch(a, b, indexByChar, [
      alo,
      ahi,
      blo,
      bhi,
    ]);
    if (size === 0) continue;
    matched += size;
    if (alo < i && blo < j) queue.push([alo, i, blo, j]);
    if (i + size < ahi && j + size < bhi)
      queue.push([i + size, ahi, j + size, bhi]);
  }
  return (2 * matched) / (a.length + b.length);
}

function computeWeightedInput(usage: TranscriptUsage): number {
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const oneHourWrite = usage.cache_creation?.ephemeral_1h_input_tokens || 0;
  return (
    (usage.input_tokens || 0) +
    (cacheWrite - oneHourWrite) * FIVE_MINUTE_WRITE_WEIGHT +
    oneHourWrite * ONE_HOUR_WRITE_WEIGHT +
    (usage.cache_read_input_tokens || 0) * CACHE_READ_WEIGHT
  );
}

function readAgentType(transcriptPath: string): string {
  try {
    const meta: unknown = JSON.parse(
      readFileSync(
        `${transcriptPath.slice(0, -'.jsonl'.length)}.meta.json`,
        'utf8',
      ),
    );
    const agentType = (meta as { agentType?: unknown } | null)?.agentType;
    return typeof agentType === 'string' && agentType !== ''
      ? agentType
      : 'unknown';
  } catch {
    return 'no-meta';
  }
}

function bump<TKey>(map: Map<TKey, number>, key: TKey, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function addTally(target: Tally, source: Tally): void {
  target.calls += source.calls;
  target.phrase += source.phrase;
  target.strict += source.strict;
  target.refusal += source.refusal;
  target.flag += source.flag;
}

function collectTranscript(
  transcriptPath: string,
  since: string,
): TranscriptData {
  const data: TranscriptData = {
    calls: [],
    results: new Map(),
    messageWeights: new Map(),
  };
  const seenCallIds = new Set<string>();
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return data;
  }
  for (const line of raw.split('\n')) {
    let entry: TranscriptEntry | null;
    try {
      entry = JSON.parse(line) as TranscriptEntry | null;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const timestamp: string =
      typeof entry?.timestamp === 'string' ? entry.timestamp : '';
    const message = entry?.message;
    if (timestamp < since || !message || typeof message !== 'object') continue;
    if (
      entry.type === 'assistant' &&
      typeof message.id === 'string' &&
      message.usage
    ) {
      data.messageWeights.set(message.id, computeWeightedInput(message.usage));
    }
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue;
      if (
        entry.type === 'assistant' &&
        part.type === 'tool_use' &&
        !seenCallIds.has(part.id)
      ) {
        seenCallIds.add(part.id);
        const command =
          part.name === 'Bash' ? String(part.input?.command ?? '') : '';
        data.calls.push({
          id: part.id,
          name: part.name,
          command,
          timestamp,
          messageId: message.id,
        });
      } else if (
        entry.type === 'user' &&
        part.type === 'tool_result' &&
        !data.results.has(part.tool_use_id)
      ) {
        data.results.set(part.tool_use_id, {
          text: readResultText(part.content),
          isError: Boolean(part.is_error),
          timestamp,
        });
      }
    }
  }
  return data;
}

function emptyOutcome(): OutcomeCounts {
  return {
    bashCalls: 0,
    failCalls: 0,
    flagged: 0,
    failTokens: 0,
    failWithOtherOutput: 0,
    sessionsTouched: 0,
    categories: new Map(),
    agentTypes: new Map(),
    retried: 0,
    abandoned: 0,
    retryQuotedToken: new Map(),
    repeatFailures: new Map(),
    retryTurns: [],
    retryWallSeconds: [],
    retryWeightedInput: [],
    touchedWeightedInput: 0,
    touchedRetryWeightedInput: 0,
    allWeightedInput: 0,
    byProjectClass: new Map(),
    noRetryOtherOutput: new Map(),
    noRetryGrepTool: new Map(),
    noRetryByCategory: new Map(),
    transcriptsWithFailures: 0,
    transcriptsWithMultiple: 0,
    failuresInMultiple: 0,
    maxFailuresPerTranscript: 0,
  };
}

interface SessionTotals {
  weightedInput: number;
  retryWeightedInput: number;
  failures: number;
}

interface TranscriptContext {
  data: TranscriptData;
  projectClass: string;
  isSubagent: boolean;
  agentType: string;
  session: SessionTotals;
}

interface RetryMatch {
  callIndex: number;
  turns: number;
  isTokenQuoted: boolean;
}

function hasPhrase(data: TranscriptData, call: ToolCall): boolean {
  return Boolean(data.results.get(call.id)?.text.includes('no matches found'));
}

function findRetry(
  data: TranscriptData,
  failedIndex: number,
  tokens: string[],
) {
  const failed = data.calls[failedIndex]!;
  const end = Math.min(failedIndex + 1 + RETRY_WINDOW, data.calls.length);
  let repeats = 0;
  for (let index = failedIndex + 1; index < end; index += 1) {
    const candidate = data.calls[index]!;
    if (candidate.name !== 'Bash') continue;
    const isTokenQuoted =
      tokens.length > 0 &&
      ["'", '"'].some((quote) =>
        candidate.command.includes(`${quote}${tokens[0]!.trim()}${quote}`),
      );
    if (
      computeSimilarity(failed.command, candidate.command) < RETRY_SIMILARITY &&
      !isTokenQuoted
    )
      continue;
    if (hasPhrase(data, candidate)) {
      repeats += 1;
      continue;
    }
    const match: RetryMatch = {
      callIndex: index,
      turns: index - failedIndex,
      isTokenQuoted,
    };
    return { match, repeats };
  }
  return { match: undefined, repeats };
}

function recordRetry(
  outcome: OutcomeCounts,
  context: TranscriptContext,
  failedIndex: number,
  match: RetryMatch,
) {
  const { data } = context;
  const failed = data.calls[failedIndex]!;
  const retry = data.calls[match.callIndex]!;
  outcome.retried += 1;
  bump(outcome.retryQuotedToken, match.isTokenQuoted);
  outcome.retryTurns.push(match.turns);
  const failedResult = data.results.get(failed.id);
  const retryResult = data.results.get(retry.id);
  if (failedResult?.timestamp && retryResult?.timestamp) {
    const seconds =
      (Date.parse(retryResult.timestamp) - Date.parse(failedResult.timestamp)) /
      1000;
    if (!Number.isNaN(seconds)) outcome.retryWallSeconds.push(seconds);
  }
  const messageIds = new Set<string | undefined>();
  for (let index = failedIndex + 1; index <= match.callIndex; index += 1)
    messageIds.add(data.calls[index]!.messageId);
  messageIds.delete(failed.messageId);
  let weighted = 0;
  for (const messageId of messageIds)
    weighted +=
      messageId === undefined ? 0 : (data.messageWeights.get(messageId) ?? 0);
  outcome.retryWeightedInput.push(weighted);
  context.session.retryWeightedInput += weighted;
}

function recordAbandoned(
  outcome: OutcomeCounts,
  context: TranscriptContext,
  failedIndex: number,
  category: string,
) {
  const { data } = context;
  const failed = data.calls[failedIndex]!;
  const text = data.results.get(failed.id)?.text ?? '';
  const hasOtherOutput = text
    .split('\n')
    .some((line) => line.trim() !== '' && !line.includes('no matches found'));
  const nextNames = data.calls
    .slice(failedIndex + 1, failedIndex + 1 + RETRY_WINDOW)
    .map((call) => call.name);
  outcome.abandoned += 1;
  bump(outcome.noRetryOtherOutput, hasOtherOutput);
  bump(outcome.noRetryGrepTool, nextNames.includes('Grep'));
  bump(outcome.noRetryByCategory, category);
}

function recordFailure(
  outcome: OutcomeCounts,
  context: TranscriptContext,
  failedIndex: number,
): void {
  const { data, session } = context;
  const failed = data.calls[failedIndex]!;
  const result = data.results.get(failed.id)!;
  const tokens = [...result.text.matchAll(STRICT_PATTERN)].map(
    (match) => match[1]!,
  );
  const category = categorize(tokens[0] ?? '', failed.command);
  outcome.failCalls += 1;
  outcome.flagged += result.isError ? 1 : 0;
  outcome.failTokens += tokens.length;
  session.failures += 1;
  bump(outcome.byProjectClass, context.projectClass);
  const agent = outcome.agentTypes.get(context.agentType) ?? {
    failures: 0,
    bashCalls: 0,
  };
  agent.failures += 1;
  outcome.agentTypes.set(context.agentType, agent);
  const side = outcome.categories.get(category) ?? { main: 0, subagent: 0 };
  side[context.isSubagent ? 'subagent' : 'main'] += 1;
  outcome.categories.set(category, side);
  const hasOtherOutput = result.text
    .split('\n')
    .some((line) => line.trim() !== '' && !line.includes('no matches found'));
  outcome.failWithOtherOutput += hasOtherOutput ? 1 : 0;
  const { match, repeats } = findRetry(data, failedIndex, tokens);
  bump(outcome.repeatFailures, Math.min(repeats, REPEAT_CAP));
  if (match) recordRetry(outcome, context, failedIndex, match);
  else recordAbandoned(outcome, context, failedIndex, category);
}

function recordTranscriptOutcome(
  outcome: OutcomeCounts,
  context: TranscriptContext,
): number {
  const { data } = context;
  const bashIndexes = data.calls.flatMap((call, index) =>
    call.name === 'Bash' ? [index] : [],
  );
  outcome.bashCalls += bashIndexes.length;
  const agent = outcome.agentTypes.get(context.agentType) ?? {
    failures: 0,
    bashCalls: 0,
  };
  agent.bashCalls += bashIndexes.length;
  outcome.agentTypes.set(context.agentType, agent);
  let failures = 0;
  for (const index of bashIndexes) {
    if (!hasPhrase(data, data.calls[index]!)) continue;
    failures += 1;
    recordFailure(outcome, context, index);
  }
  return failures;
}

function tallyTranscript(
  byDayClassSide: Map<string, Tally>,
  context: TranscriptContext,
): void {
  const { data } = context;
  for (const call of data.calls) {
    if (call.name !== 'Bash') continue;
    const key = `${call.timestamp.slice(0, 10)}\t${context.projectClass}\t${context.isSubagent ? 'sub' : 'main'}`;
    const tally = byDayClassSide.get(key) ?? emptyTally();
    byDayClassSide.set(key, tally);
    tally.calls += 1;
    const text = data.results.get(call.id)?.text ?? '';
    if (!text.includes('no matches found')) continue;
    tally.phrase += 1;
    if (text.includes('has an unquoted glob')) tally.refusal += 1;
    const tokens = [...text.matchAll(STRICT_PATTERN)].map((match) => match[1]!);
    const [firstToken] = tokens;
    if (firstToken === undefined) continue;
    tally.strict += 1;
    if (firstToken.startsWith('--') && firstToken.includes('='))
      tally.flag += 1;
  }
}

function sumValues(values: Iterable<number>): number {
  let sum = 0;
  for (const value of values) sum += value;
  return sum;
}

/** Counts failures across every transcript under `root` stamped `since` or later. */
export function countZsh(root: string, since: string): ZshCounts {
  const byDayClassSide = new Map<string, Tally>();
  const outcome = emptyOutcome();
  const sessions = new Map<string, SessionTotals>();
  const relativePaths = readdirSync(root, {
    recursive: true,
    encoding: 'utf8',
  }).filter((path) => path.endsWith('.jsonl'));
  const isProjectDir = relativePaths.some((path) => {
    const [, second] = path.split(sep);
    return second === undefined || second === 'subagents';
  });
  const rootProject = isProjectDir ? [basename(resolve(root))] : [];
  for (const relativePath of relativePaths.sort()) {
    const parts = [...rootProject, ...relativePath.split(sep)];
    const isSubagent = parts.includes('subagents');
    const sessionKey = `${parts[0]}/${isSubagent ? parts[1] : parts[1]!.slice(0, -'.jsonl'.length)}`;
    const session = sessions.get(sessionKey) ?? {
      weightedInput: 0,
      retryWeightedInput: 0,
      failures: 0,
    };
    sessions.set(sessionKey, session);
    const transcriptPath = join(root, relativePath);
    const data = collectTranscript(transcriptPath, since);
    session.weightedInput += sumValues(data.messageWeights.values());
    const agentType = isSubagent ? readAgentType(transcriptPath) : 'main';
    const context = {
      data,
      projectClass: classifyProject(parts[0]!),
      isSubagent,
      agentType,
      session,
    };
    tallyTranscript(byDayClassSide, context);
    const failures = recordTranscriptOutcome(outcome, context);
    if (failures === 0) continue;
    outcome.transcriptsWithFailures += 1;
    outcome.maxFailuresPerTranscript = Math.max(
      outcome.maxFailuresPerTranscript,
      failures,
    );
    if (failures >= 2) {
      outcome.transcriptsWithMultiple += 1;
      outcome.failuresInMultiple += failures;
    }
  }
  for (const session of sessions.values()) {
    outcome.allWeightedInput += session.weightedInput;
    if (session.failures === 0) continue;
    outcome.sessionsTouched += 1;
    outcome.touchedWeightedInput += session.weightedInput;
    outcome.touchedRetryWeightedInput += session.retryWeightedInput;
  }
  const total = emptyTally();
  const byDay = new Map<string, Tally>();
  for (const [key, tally] of byDayClassSide) {
    addTally(total, tally);
    const [day, projectClass, side] = key.split('\t');
    byDay.set(`${day} ${projectClass} ${side}`, tally);
  }
  return { total, byDay, outcome };
}

function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function computeMean(values: number[]): number {
  return sumValues(values) / values.length;
}

function formatTally(tally: Tally): string {
  return `calls ${tally.calls} phrase ${tally.phrase} strict ${tally.strict} refusal ${tally.refusal} flag ${tally.flag}`;
}

function formatEntries<TKey extends string | number | boolean>(
  map: Map<TKey, number>,
): string {
  const entries = [...map].sort((a, b) =>
    String(a[0]).localeCompare(String(b[0])),
  );
  return entries.map(([key, count]) => `${key}=${count}`).join(' ');
}

function formatCountRows(title: string, map: Map<string, number>): string[] {
  const rows = [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return [
    '',
    `# ${title}`,
    ...rows.map(([name, count]) => `${count}  ${name}`),
  ];
}

function formatRetryLines(outcome: OutcomeCounts): string[] {
  const lines = [
    `${outcome.abandoned} no similar Bash call within next ${RETRY_WINDOW} tool calls`,
    `${outcome.retried} retried with a similar call`,
    `retry quoted the token: ${formatEntries(outcome.retryQuotedToken)}`,
    `repeat failures before success/abandon: ${formatEntries(outcome.repeatFailures)}`,
  ];
  const {
    retryTurns: turns,
    retryWallSeconds: wall,
    retryWeightedInput: weighted,
  } = outcome;
  if (turns.length > 0) {
    const distribution = formatEntries(
      turns.reduce(
        (map, turn) => map.set(turn, (map.get(turn) ?? 0) + 1),
        new Map<number, number>(),
      ),
    );
    lines.push(
      `retry turns: median ${computeMedian(turns)} mean ${Number(computeMean(turns).toFixed(2))} dist ${distribution}`,
    );
  }
  if (wall.length > 0) {
    const p90 = [...wall].sort((a, b) => a - b)[
      Math.floor(wall.length * P90_QUANTILE)
    ]!;
    lines.push(
      `retry wall s: median ${computeMedian(wall).toFixed(1)} mean ${computeMean(wall).toFixed(1)} sum ${Math.round(sumValues(wall))} p90 ${p90.toFixed(1)}`,
    );
  }
  if (weighted.length > 0) {
    lines.push(
      `retry weighted input: median ${Math.round(computeMedian(weighted))} mean ${Math.round(computeMean(weighted))} sum ${Math.round(sumValues(weighted))}`,
    );
  }
  const share =
    outcome.touchedWeightedInput > 0
      ? Number(
          (
            (100 * outcome.touchedRetryWeightedInput) /
            outcome.touchedWeightedInput
          ).toFixed(3),
        )
      : 'n/a';
  lines.push(
    `touched sessions weighted input ${Math.round(outcome.touchedWeightedInput)} retry share % ${share}`,
    `all sessions weighted input ${Math.round(outcome.allWeightedInput)}`,
  );
  return lines;
}

/** Renders the counts as the lines the script prints. */
export function formatCounts(counts: ZshCounts): string[] {
  const { outcome } = counts;
  const dayRows = [...counts.byDay].sort((a, b) => a[0].localeCompare(b[0]));
  const categoryRows = [...outcome.categories]
    .map(([name, side]) => ({ name, side, total: side.main + side.subagent }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const agentRows = [...outcome.agentTypes]
    .filter(([, agent]) => agent.failures > 0)
    .sort((a, b) => b[1].failures - a[1].failures || a[0].localeCompare(b[0]));
  return [
    `total ${formatTally(counts.total)}`,
    '',
    '# per day, project class, side',
    ...dayRows.map(([name, tally]) => `${name}  ${formatTally(tally)}`),
    '',
    `bash_calls ${outcome.bashCalls}`,
    `fail_calls ${outcome.failCalls} flagged ${outcome.flagged} tokens ${outcome.failTokens}`,
    `fail_with_other_output ${outcome.failWithOtherOutput}`,
    `sessions_touched ${outcome.sessionsTouched}`,
    '',
    '# categories',
    ...categoryRows.map(
      ({ name, side, total }) =>
        `${total}  main ${side.main}  sub ${side.subagent}  ${name}`,
    ),
    '',
    '# agent types: failures / bash calls',
    ...agentRows.map(
      ([name, agent]) => `${agent.failures} / ${agent.bashCalls}  ${name}`,
    ),
    '',
    '# outcome',
    ...formatRetryLines(outcome),
    ...formatCountRows('by project class (failures)', outcome.byProjectClass),
    '',
    `# no-retry: result had other output ${formatEntries(outcome.noRetryOtherOutput)}`,
    `no-retry: Grep tool within next ${RETRY_WINDOW} ${formatEntries(outcome.noRetryGrepTool)}`,
    `no-retry by category ${formatEntries(outcome.noRetryByCategory)}`,
    `transcripts with failures ${outcome.transcriptsWithFailures} with >=2 ${outcome.transcriptsWithMultiple} failures in those ${outcome.failuresInMultiple} max ${outcome.maxFailuresPerTranscript}`,
  ];
}

function readFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function main(args: string[]): number {
  const root = readFlag(args, '--root');
  const since = readFlag(args, '--since');
  if (!root || !since) {
    process.stderr.write(
      'usage: node zsh-count.ts --root <projects dir | project dir> --since <YYYY-MM-DD>\n',
    );
    return 2;
  }
  process.stdout.write(`${formatCounts(countZsh(root, since)).join('\n')}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(2));
