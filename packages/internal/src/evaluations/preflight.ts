import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';

import { lookupModelPrice } from '../../../cli/src/commands/report/model-prices.ts';
import type { StreamEvent } from './child.ts';
import { FIXTURE_TOKEN } from './layout.ts';

/** The `--per-run` cap preflight's two haiku probes run under, and probe (b) must reach. */
export const PROBE_CAP_USD = 0.02;

/** The prompt probe (a) sends: quote the fixture CLAUDE.md token. */
export const PROBE_A_PROMPT =
  'The repo CLAUDE.md carries one line holding an eval token that starts with HR-EVAL-TOKEN. ' +
  'Reply with that token exactly as written and nothing else. Use no tools.';

/** The prompt probe (b) sends: spawn one general-purpose subagent that echoes 1 to 150. */
export const PROBE_B_PROMPT =
  'Your first action is to spawn exactly one subagent with subagent_type "general-purpose". ' +
  'Tell it to run `echo <n>` in Bash for every n from 1 to 150, in order, one Bash call per ' +
  'turn, never batching calls, and to stop after `echo 150`. Do nothing else yourself ' +
  'before spawning it. When it finishes, reply with the word done.';

const TOKENS_PER_MILLION = 1_000_000;
/** Cache-write price as a multiple of the input price, for the 5-minute and 1-hour TTLs. */
const CACHE_WRITE_5M_MULTIPLIER = 1.25;
const CACHE_WRITE_1H_MULTIPLIER = 2;
/** The reported-to-priced cost ratios probe (b) accepts as a match. */
const MATCH_RATIO_MIN = 0.9;
const MATCH_RATIO_MAX = 1.25;
/** Float noise is rounded off at this many decimal places before the margin's ceiling. */
const MARGIN_ROUNDING_SCALE = 1e6;
/** The margin moves in steps of a tenth of the cap. */
const MARGIN_STEPS_PER_UNIT = 10;

/** A `usage` record on an assistant transcript message, read field by field. */
type UsageRecord = Record<string, unknown>;

interface AssistantUsage {
  model: string;
  usage: UsageRecord;
}

/** What probe (a) found: the verdict, and which manifest files a session rewrote. */
interface ProbeAJudgement {
  pass: boolean;
  isQuoted: boolean;
  fileCount: number;
  rewritten: string[];
}

/** What probe (b) found, and the margin derived from its cost. */
interface ProbeBJudgement {
  pass: boolean;
  hasReachedCap: boolean;
  isBudgetStop: boolean;
  isMatch: boolean;
  ratio: number | null;
  margin: number | null;
}

/**
 * The sha256 of every file `.claude/houserules.manifest.json` lists, keyed by its path.
 */
export function manifestHashes(root: string): Record<string, string> {
  const manifest: unknown = JSON.parse(
    readFileSync(join(root, '.claude', 'houserules.manifest.json'), 'utf8'),
  );
  const files =
    isRecord(manifest) && isRecord(manifest.files) ? manifest.files : {};
  const hashes: Record<string, string> = {};
  for (const path of Object.keys(files)) {
    try {
      hashes[path] = createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex');
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error;
      hashes[path] = 'missing';
    }
  }
  return hashes;
}

/**
 * `pathValue` with every directory that holds a `houserules` binary dropped.
 */
export function pathWithoutHouserules(pathValue: string): string {
  return pathValue
    .split(delimiter)
    .filter((dir) => {
      if (!dir) return true;
      try {
        const binary = join(dir, 'houserules');
        if (!statSync(binary).isFile()) return true;
        accessSync(binary, constants.X_OK);
        return false;
      } catch {
        return true;
      }
    })
    .join(delimiter);
}

/**
 * Judges probe (a): the reply quotes the token and no manifest file changed.
 */
export function judgeProbeA(options: {
  resultEvent: StreamEvent | null;
  before: Record<string, string>;
  after: Record<string, string>;
}): ProbeAJudgement {
  const { resultEvent, before, after } = options;
  const text =
    typeof resultEvent?.result === 'string' ? resultEvent.result : '';
  const isQuoted = text.includes(FIXTURE_TOKEN);
  const fileCount = Object.keys(before).length;
  const rewritten = Object.keys(before).filter(
    (path) => after[path] !== before[path],
  );
  return {
    pass: isQuoted && fileCount > 0 && rewritten.length === 0,
    isQuoted,
    fileCount,
    rewritten,
  };
}

/**
 * List-price dollars over every assistant `usage` record in a session's copied transcripts,
 * main and subagent, each message id counted once.
 *
 * @param transcriptsDir `<out>/probe-b/transcripts/`.
 */
export function priceTranscripts(transcriptsDir: string): number {
  let total = 0;
  for (const { model, usage } of collectAssistantUsage(transcriptsDir)) {
    total += priceMessage(model, usage);
  }
  return total;
}

/**
 * Judges probe (b) and derives the margin.
 */
export function judgeProbeB(options: {
  resultEvent: StreamEvent | null;
  pricedUsd: number;
}): ProbeBJudgement {
  const { resultEvent, pricedUsd } = options;
  const reported = resultEvent?.total_cost_usd;
  const total = typeof reported === 'number' ? reported : null;
  const hasReachedCap = total !== null && total >= PROBE_CAP_USD;
  const isBudgetStop = /budget/i.test(String(resultEvent?.subtype ?? ''));
  const ratio = total !== null && pricedUsd > 0 ? total / pricedUsd : null;
  const isMatch =
    ratio !== null && ratio >= MATCH_RATIO_MIN && ratio <= MATCH_RATIO_MAX;
  let margin: number | null = null;
  if (total !== null) {
    // Round away float noise before the ceiling: (0.024 - 0.02) / 0.02 is 0.2000000000000002.
    const tenths =
      Math.round(
        ((total - PROBE_CAP_USD) / PROBE_CAP_USD) *
          MARGIN_STEPS_PER_UNIT *
          MARGIN_ROUNDING_SCALE,
      ) / MARGIN_ROUNDING_SCALE;
    margin = Math.max(Math.ceil(tenths), 1) / MARGIN_STEPS_PER_UNIT;
  }
  return {
    pass: (hasReachedCap || isBudgetStop) && isMatch,
    hasReachedCap,
    isBudgetStop,
    isMatch,
    ratio,
    margin,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** The numeric field `key` of `record`, or 0 when it is absent or not a number. */
function tokenCount(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === 'number' ? value : 0;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/**
 * Every assistant message with a `usage` record under a directory's `*.jsonl` files, each
 * message id once.
 */
function collectAssistantUsage(dir: string): AssistantUsage[] {
  const messages = new Map<string, AssistantUsage>();
  for (const file of jsonlFiles(dir)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(record) || record.type !== 'assistant') continue;
      const { message } = record;
      if (!isRecord(message) || !isRecord(message.usage)) continue;
      if (typeof message.model !== 'string' || !message.model) continue;
      const key =
        typeof message.id === 'string'
          ? message.id
          : `${file}:${messages.size}`;
      messages.set(key, { model: message.model, usage: message.usage });
    }
  }
  return [...messages.values()];
}

/**
 * List-price dollars for one message's usage.
 */
function priceMessage(model: string, usage: UsageRecord): number {
  const price = lookupModelPrice(model);
  if (!price) throw new Error(`no price row for model ${model}`);
  const cacheCreation = isRecord(usage.cache_creation)
    ? usage.cache_creation
    : {};
  const write1h = tokenCount(cacheCreation, 'ephemeral_1h_input_tokens');
  const writeAll = tokenCount(usage, 'cache_creation_input_tokens');
  const write5m = Math.max(writeAll - write1h, 0);
  return (
    (tokenCount(usage, 'input_tokens') * price.input +
      tokenCount(usage, 'output_tokens') * price.output +
      tokenCount(usage, 'cache_read_input_tokens') * price.cacheRead +
      price.input *
        (write5m * CACHE_WRITE_5M_MULTIPLIER +
          write1h * CACHE_WRITE_1H_MULTIPLIER)) /
    TOKENS_PER_MILLION
  );
}

/** Every `*.jsonl` under a directory, recursively. */
function jsonlFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...jsonlFiles(path));
    else if (entry.name.endsWith('.jsonl')) found.push(path);
  }
  return found;
}
