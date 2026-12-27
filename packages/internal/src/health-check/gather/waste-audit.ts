#!/usr/bin/env node
/**
 * Classifies the tool calls in Claude Code transcripts into eight waste kinds and prints one
 * `waste-audit@8` JSON object on stdout.
 *
 * Usage: node waste-audit.ts [--ablate] [--sessions <sessions.txt>] [<transcript.jsonl> ...]
 *
 * `--sessions` reads the baseline list: `#` lines are comments, every other line is
 * `path<TAB>bytes<TAB>last-write[<TAB>note]`. A file named `journal.jsonl` is skipped.
 * Cost is per API request, deduplicated by `message.id`, priced with the report command's price
 * table, and split evenly across the tool_use blocks of the request. A call's wall seconds are
 * its request's span split the same way. A request's span starts at the latest `api-request`
 * record after its latest user record, or at that user record when no `api-request` with a
 * parseable timestamp follows it, and ends at its last tool_result. Totals cover only requests
 * that carry a tool call.
 * The `small-agent` wall is the exception: it merges the spans of all the agent's requests, those
 * with no tool call too, and sums them. A `queued_command` attachment also starts such a span, so
 * the idle time before a resume is left out.
 * A call belongs to at most one kind. Kinds claim calls in CLAIM_ORDER, most specific first, and
 * an episode keeps only the calls no earlier kind claimed. A subagent transcript's `small-agent`
 * episode stays outside that order, since its calls live in the subagent's own file.
 * The `small-agent` kind entry, and no other, carries `agentTypes`: one
 * `{ agentType, count, calls, wallSeconds, costUsd }` per distinct agent type, `null` apart,
 * ranked by cost. The type is the `agentType` of the `.meta.json` beside each transcript whose
 * path has a `subagents` segment.
 * The top-level `entrypoints` key holds one `{ entrypoint, sessions, calls, wallSeconds,
 * costUsd }` row per entrypoint of the main transcripts, `null` for a transcript that records
 * none, sorted by sessions descending.
 * The top-level `bashWall` key is built from every Bash call outside the waste kinds, by the
 * same extractor as the report's "Bash wall time" section: per-family seconds and the slowest
 * calls, a subagent's calls under its parent session. `--ablate` leaves it unchanged.
 * Beside each raw seconds figure in it sits a discounted one: `discountedSeconds`, plus
 * `discountedMedianSeconds` and `discountedP90Seconds` on a family. A discounted call counts no
 * more than the limit `suspension.ts` gives it. Rows are chosen and ordered by the raw figures.
 * `--ablate` adds the `ablation` key: one `{ rule, kinds }` entry per correction rule, in the
 * order `compaction-ask`, `span-clock`, `terminal-handback`, `reread-reset`,
 * `rerun-classifier-blocked`, `rerun-keepalive`, `acceptance-claims`, and `all`, which turns
 * every rule off. Each `kinds` element holds a kind's figures and pointers recomputed with that
 * rule off, and no `rule` or `agentTypes` field. Without the flag the output has no `ablation` key.
 *
 * Exit codes: 0 printed, 2 no input. Reads the named files and each subagent transcript's
 * `.meta.json` sibling only, and writes stdout only.
 * Node builtins, `packages/cli/dist/` bash-wall and model-prices, and the sibling `compaction.ts`, `entrypoint.ts`, `keepalive.ts`, and `suspension.ts` only.
 */
import { readFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createBashCallCollector,
  summarizeBashWall,
  type BashCallCollector,
  type BashWallReport,
  type SessionBashCall,
} from '../../../../cli/dist/commands/report/bash-wall.js';
import { lookupModelPrice } from '../../../../cli/dist/commands/report/model-prices.js';
import { isCompactionRecord } from './compaction.ts';
import { HEADLESS_ENTRYPOINT, readEntrypoint } from './entrypoint.ts';
import {
  isKeepaliveCommand,
  splitLeadingCd,
  unwrapBounded,
} from './keepalive.ts';
import { computeForegroundLimitSeconds } from './suspension.ts';

/** The correction rules `--ablate` turns off one at a time. */
export const RULE_IDS = [
  'compaction-ask',
  'span-clock',
  'terminal-handback',
  'reread-reset',
  'rerun-classifier-blocked',
  'rerun-keepalive',
  'acceptance-claims',
];

const SCHEMA_VERSION = 'waste-audit@8';

const CACHE_WRITE_5M_MULTIPLE = 1.25;
const CACHE_WRITE_1H_MULTIPLE = 2;
const TOKENS_PER_MILLION = 1_000_000;
const COST_DECIMALS = 6;
const WALL_DECIMALS = 3;

/** A request-to-act gap shorter than this many calls is ordinary exploration. */
const ASK_TO_ACT_MIN_CALLS = 8;
/** Calls after a wireit skip line in which a log read counts as a re-check. */
const WIREIT_FOLLOW_WINDOW = 3;
/** A subagent transcript with fewer tool calls than this was not worth a spawn. */
const SMALL_AGENT_MAX_CALLS = 5;
/** Non-writing calls between the plan-project fire and the first plan write that count as waste. */
const PLAN_READ_MIN_CALLS = 10;
/** Bash calls after an empty recursive grep in which a same-pattern grep with matches counts as a retry. */
const EMPTY_GREP_RETRY_WINDOW = 5;
const EXIT_OK = 0;
const EXIT_NO_INPUT = 2;
/** A command shorter than this is too generic to match verbatim inside a report. */
const MIN_VERBATIM_COMMAND_LENGTH = 12;
const MILLISECONDS_PER_SECOND = 1000;
const KEY_SEPARATOR = '\u0000';

const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'Write',
  'Edit',
  'NotebookEdit',
]);
const REPORT_TOOLS: ReadonlySet<string> = new Set([
  'Agent',
  'Task',
  'SendMessage',
]);
const SPAWN_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);
/** A subagent's last call when it is one of these hands its result back and is not work. */
const TERMINAL_TOOLS: ReadonlySet<string> = new Set([
  'SubagentHandback',
  'StructuredOutput',
]);
/** The stable opening of the auto mode classifier's result for a Bash call it never ran. */
const CLASSIFIER_NO_VERDICT =
  'The server-side auto mode classifier gave no verdict';
const HANDBACK_MARKER = '[Subagent hand-back]';
/** A single `|` between pipeline stages, not the `||` of an or-list. */
const PIPE = /(?<!\|)\|(?!\|)/;
/** The diagnosis counter's test for a failing run's output. */
const FAILED_RESULT =
  /ℹ fail [1-9]|✖|^\s*not ok|\bFAIL\b|\b[1-9]\d* failed\b|error TS\d+|Exit code [1-9]|AssertionError/m;
/** A line that names the failing test, so a rerun is not needed to find it. */
const NAMED_FAILURE = /^\s*not ok|✖|\bFAIL\b/m;
/** A Bash result with nothing in it, or Claude Code's placeholder for that. */
const EMPTY_OUTPUT = /^\s*(?:\(Bash completed with no output\))?\s*$/;
const grepToken = /"[^"]*"|'[^']*'|\S+/g;
const WIREIT_SKIP = /Already fresh|Restored from cache/;
const LOG_READ_COMMAND = /\b(?:grep|rg|tail|cat|head)\b/;
const LOG_TARGET = /\.log\b|\/tmp\//;
/** A background task's output file, rewritten as the task runs, so reading it is not a re-check. */
const TASK_OUTPUT_TARGET = /\.output\b|\/tasks\//;
/** A command whose result can hold a wireit skip line. */
const WIREIT_RUN_COMMAND =
  /\bpnpm\b[^|;&\n]*\b(?:check|test|build|lint)\b|\bnpm run\b|\bwireit\b|verify-changed/;
/** The start of a path whose contents the user does not keep. */
const SCRATCH_PATH = String.raw`(?:\/(?:private\/)?tmp\/|\/dev\/|\$\{?TMPDIR\b)`;
/** A python or node heredoc that writes, matched on the raw command. */
const HEREDOC_WRITE =
  /\b(?:python3?|node)\b[^\n]*<<-?\s*['"]?\w+['"]?[\s\S]*(?:\.write|write_text|writeFile|appendFile|open\([^)]*['"][wa]\+?['"])/;
const MOVE_OR_COPY = /(?:^|[\s;&|(])(?:mv|cp)\s+\S/;
/**
 * A Bash command that writes a file: in-place sed or perl, a redirect to a target outside the
 * scratch paths, tee, mv, cp, or a python or node heredoc that writes. It takes the raw command,
 * since a newline ends the search for a sed flag.
 */
const BASH_EDIT = new RegExp(
  [
    // `-i` must open one of sed's own words. A pipe, `;`, `&`, or newline ends the command.
    String.raw`\bsed(?:(?:[ \t]|\\\n)+(?:'[^']*'|"[^"]*"|[^\s;&|'"])+)*?(?:[ \t]|\\\n)+(?:-[Enrszplaw0-9]*i|--in-place)`,
    String.raw`\bperl\s+-\S*i`,
    // The lookbehind drops `2>`, `&>`, and the arrows `=>` and `->`.
    String.raw`(?<![0-9&>=-])>>?\s*(?!&|["']?${SCRATCH_PATH})[^\s>&]`,
    String.raw`\btee\b`,
    MOVE_OR_COPY.source,
    HEREDOC_WRITE.source,
  ].join('|'),
);
/** A heredoc and its body. The first capture is the tag, the second the rest of the opening line. */
const HEREDOC_BODY =
  /(?<!<)<<(?!<)-?\s*['"]?(\w+)['"]?([^\n]*)\n[\s\S]*?(?:\n\s*\1(?=\n|$)|$)/g;
/** An escaped character, or a quoted string. */
const QUOTED = /\\.|'([^']*)'|"((?:\\.|[^"\\])*)"/g;
/** Quoted text that reads the same unquoted, such as a path. */
const BARE_WORD = /^[^\s<>|;&()]+$/;
/** `sed` or `perl` with `-i` among its own leading flags. */
const IN_PLACE_EDIT =
  /(?:^|[\s;&|(])(?:sed|perl)(?:\s+-[^\s;&|]+)*?\s+(?:-[Enrszplaw0-9]*i|--in-place)/;
const REDIRECT_TARGET = /(?<![0-9&>=-])>>?\|?\s*(?!&)([^\s;&|<>()]+)/g;
const TEE_TARGET = /(?:^|[\s;&|(])tee(?:\s+-\S+)*\s+([^\s;&|<>()]+)/g;
const SCRATCH_TARGET = new RegExp(`^${SCRATCH_PATH}`);
const CHECK_COMMAND =
  /(?:^|[\s&;|(])(?:pnpm|npx|vitest|tsc|eslint|prettier)(?:\s|$)|\bnpm run\b|\bnode --test\b|plan-lint|prose-lint/;
const MUTATING_BASH =
  /\bgit\s+(?:commit|push)\b|\bgh\s+(?:pr|issue)\s+(?:create|edit|comment)\b/;
const ASK_PATTERN =
  /\b(?:commit|push|edit|write|add|fix|implement|update|rename|delete|remove|rewrite|change|create|make|record|scaffold|apply)\b/i;
const NOT_A_REQUEST_PREFIX =
  /^\s*(?:<command-name>|<local-command|<task-notification>|<system-reminder>|\[Request interrupted)/;
const PLAN_COMMAND = /<command-name>\/plan-project<\/command-name>/;
const PLANS_PATH = '.claude/plans/';
const SUBAGENT_PATH = /[\\/]subagents[\\/]/;
const TASK_OUTPUT_PATH = /\/tasks\/[^/]+\.output$/;

const KIND_RULES = {
  'rerun-unchanged':
    "A Bash check command whose directory and normalized text both equal an earlier one's in the same transcript, with a node run-bounded.mjs [flags] -- '<command>' launch, also behind a cd <dir> &&, read as the command it wraps. The text drops a leading cd <dir> &&. The directory is that <dir>, resolved against the record's cwd when relative, or the cwd when there is no cd. The repeat has no Write, Edit, or NotebookEdit call and no non-check Bash call that edits a file (sed with -i among its own words, perl -i, a > or >> redirect to a target outside /tmp, /private/tmp, /dev, and $TMPDIR, tee, mv, cp, or a python3 or node heredoc that writes) between them. A call whose result opens with the auto mode classifier's no-verdict text never ran and counts as neither run, and a keepalive launched with run_in_background never counts.",
  'reread-unchanged':
    'A Read of a file_path already Read with the same offset and limit, with no Write, Edit, or NotebookEdit to that path between them. A compaction boundary clears the Read history, and a path matching /tasks/*.output never counts, since a background task rewrites it.',
  'ask-to-act-gap': `In a main transcript, the calls between a user text message that asks for a change and the first Write, Edit, Bash call that edits a file (sed or perl with -i among its leading flags, a > or >> redirect or a tee to a target outside /tmp, /private/tmp, /dev, and $TMPDIR, mv, cp, or a python3 or node heredoc that writes, with heredoc bodies and quoted text not read as commands), git commit or push, or gh pr or issue create, edit, or comment after it, when there are at least ${ASK_TO_ACT_MIN_CALLS} of them and no other user text message or compaction arrives first. A compaction summary or continuation message is not an ask. A transcript whose entrypoint is ${HEADLESS_ENTRYPOINT} has no episode, since a script wrote its prompt.`,
  'acceptance-rerun-after-report': `A Bash command whose text before its first pipe is at least ${MIN_VERBATIM_COMMAND_LENGTH} characters and appears verbatim in the last worker report, run after the report arrived and before the next Agent dispatch. A worker report is an Agent, Task, or SendMessage result, a task notification, or a ${HANDBACK_MARKER} message. Also a rerun of a check command, compared on its text before its first pipe, with no Write, Edit, or NotebookEdit since a failing run of it whose output held no not ok, ✖, or FAIL line. Both read a node run-bounded.mjs [flags] -- '<command>' launch, also behind a cd <dir> &&, as the command it wraps as well.`,
  'grep-after-wireit-skip': `A Bash grep, rg, tail, cat, or head over a log path within ${WIREIT_FOLLOW_WINDOW} calls after the result of a check command (pnpm check, test, build, or lint, npm run, wireit, verify-changed) that held a wireit skip line. A read of a path holding .output or /tasks/ never counts.`,
  'small-agent': `A subagent transcript that made fewer than ${SMALL_AGENT_MAX_CALLS} tool calls, not counting a final SubagentHandback or StructuredOutput call. Each episode carries the agentType from the .meta.json beside the transcript, or null. Its wall seconds are the merged spans of all the agent's requests, those with no tool call too, so the idle time before a resume is left out.`,
  'plan-read-before-write': `In a transcript where plan-project hasPlanProjectFired, the non-writing calls between that fire and the first Write or Edit under ${PLANS_PATH}, when there are at least ${PLAN_READ_MIN_CALLS} of them.`,
  'empty-grep-retry': `A recursive Bash grep, or any rg, whose output was empty, followed within ${EMPTY_GREP_RETRY_WINDOW} Bash calls by a grep or rg for the same pattern that returned output. Claude Code's grep honors ignore files and returns nothing when the search starts at or above a gitignored directory. The call counted is the empty one.`,
};
type KindName = keyof typeof KIND_RULES;

// Object.keys types as string[], and KIND_RULES is the one place the kind names are declared.
export const KIND_NAMES = Object.keys(KIND_RULES) as KindName[];
const ALL_RULES = 'all';
/** The `ablation` entries in print order: each rule alone, then every rule at once. */
export const ABLATION_IDS = [...RULE_IDS, ALL_RULES];
const NO_RULES_OFF: ReadonlySet<string> = new Set<string>();

const CLAIM_ORDER: KindName[] = [
  'acceptance-rerun-after-report',
  'grep-after-wireit-skip',
  'rerun-unchanged',
  'reread-unchanged',
  'plan-read-before-write',
  'empty-grep-retry',
  'ask-to-act-gap',
];

const finders: Record<KindName, (context: FindContext) => Episode[]> = {
  'rerun-unchanged': findRerunUnchanged,
  'reread-unchanged': findRereadUnchanged,
  'ask-to-act-gap': findAskToActGap,
  'acceptance-rerun-after-report': findAcceptanceRerun,
  'grep-after-wireit-skip': findGrepAfterWireitSkip,
  'small-agent': findSmallAgent,
  'plan-read-before-write': findPlanReadBeforeWrite,
  'empty-grep-retry': findEmptyGrepRetry,
};

const USAGE =
  'Usage: node waste-audit.ts [--ablate] [--sessions <sessions.txt>] [<transcript.jsonl> ...]';

/** The `waste-audit@8` document. */
export interface WasteAuditDocument {
  schema: string;
  sessions: number;
  totals: Totals;
  unpricedModels: string[];
  entrypoints: EntrypointRow[];
  bashWall: DiscountedBashWall;
  kinds: KindSummary[];
  ablation?: AblationEntry[];
}

/** A Bash call with its seconds capped at the limit a suspended host would overrun. */
type DiscountedBashCall = SessionBashCall & {
  discountedSeconds: number | null;
};

/** `bashWall` with a discounted figure beside each raw one. */
type DiscountedBashWall = Omit<BashWallReport, 'families' | 'slowest'> & {
  families: (BashWallReport['families'][number] & {
    discountedSeconds: number;
    discountedMedianSeconds: number;
    discountedP90Seconds: number;
  })[];
  slowest: (BashWallReport['slowest'][number] & {
    discountedSeconds: number;
  })[];
};

type JsonObject = Record<string, unknown>;
type NumericField = 'wallSeconds' | 'inputTokens' | 'outputTokens' | 'cost';

/** One request's token counts, read from a record's `message.usage`. */
interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
}

interface PricedRequest {
  cost: number;
  inputTokens: number;
  outputTokens: number;
}

/** One API request, shared by every tool_use block it carried. */
interface ModelRequest {
  startTimestampMilliseconds: number;
  /** The start for the `small-agent` wall, which a queued command can move later. */
  wallStartTimestampMilliseconds: number;
  endTimestampMilliseconds: number | undefined;
  lastAssistantTimestampMilliseconds: number;
  usage: Usage | undefined;
  model: string | undefined;
  callIndexes: number[];
  firstLine: number;
  priced: PricedRequest;
}

interface Call {
  index: number;
  line: number;
  id: string;
  name: string;
  input: JsonObject;
  /** The record's own working directory, absent from some records. */
  workingDirectory: string | undefined;
  /** The result record's `toolUseResult`, absent until the result arrives. */
  toolUseResult?: unknown;
  request: ModelRequest;
  cost: number;
  inputTokens: number;
  outputTokens: number;
  wallSeconds: number;
}

interface CompactionEvent {
  type: 'compaction';
  line: number;
}
interface CallEvent {
  type: 'call';
  call: Call;
}
interface ResultEvent {
  type: 'result';
  call: Call;
  text: string;
  line: number;
}
interface UserEvent {
  type: 'user';
  text: string;
  line: number;
}
interface HandbackEvent {
  type: 'handback';
  text: string;
  line: number;
}
type TranscriptEvent =
  CompactionEvent | CallEvent | ResultEvent | UserEvent | HandbackEvent;

interface ParseState {
  bashCollector: BashCallCollector;
  isClockOn: boolean;
  isAskResetOn: boolean;
  readsCompaction: boolean;
  keepsHandback: boolean;
  calls: Call[];
  events: TranscriptEvent[];
  requests: Map<string, ModelRequest>;
  callById: Map<string, Call>;
  entrypoint: string | null;
  previousTimestampMilliseconds: number | undefined;
  lastQueuedTimestampMilliseconds: number | undefined;
  lastUserTimestampMilliseconds: number | undefined;
  lastApiRequestTimestampMilliseconds: number | undefined;
}

interface ParsedTranscript {
  calls: Call[];
  events: TranscriptEvent[];
  requests: Map<string, ModelRequest>;
  entrypoint: string | null;
}

/** A run of calls one kind found, before earlier kinds' claims are removed. */
interface Episode {
  calls: Call[];
  line: number;
  minCalls?: number;
  agentType?: string | null;
  override?: Record<NumericField, number>;
}

interface FindContext {
  parsed: ParsedTranscript;
  fileName: string;
  agentType: string | null;
  off: ReadonlySet<string>;
}

/** One episode's pointer and summed figures. */
interface EpisodeFigures {
  pointer: string;
  calls: number;
  wallSeconds: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  agentType?: string | null | undefined;
}

interface Totals {
  calls: number;
  wallSeconds: number;
  costUsd: number;
}

/** One transcript's classification, as `classify` returns it. */
interface FileResult {
  fileName: string;
  entrypoint: string | null;
  totals: Totals;
  kinds: Record<KindName, EpisodeFigures[]>;
  unpriced: string[];
  bashCalls: DiscountedBashCall[];
}

/** One element of the document's `entrypoints` list. */
interface EntrypointRow extends Totals {
  entrypoint: string | null;
  sessions: number;
}

interface AgentTypeShare {
  agentType: string | null;
  count: number;
  calls: number;
  wallSeconds: number;
  costUsd: number;
}

interface Accumulator {
  count: number;
  calls: number;
  wallSeconds: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  files: Set<string>;
  episodes: EpisodeFigures[];
}

/** One element of the document's `kinds` list. */
interface KindSummary {
  kind: KindName;
  rule: string;
  count: number;
  calls: number;
  wallSeconds: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  sessionsAffected: number;
  pointers: string[];
  agentTypes?: AgentTypeShare[];
}

type AblatedKind = Omit<KindSummary, 'rule' | 'agentTypes'>;

interface AblationEntry {
  rule: string;
  kinds: AblatedKind[];
}

/**
 * Classifies one transcript.
 *
 * @param text The transcript's JSONL text.
 * @param fileName The path as it should appear in pointers. A path with a `subagents`
 * segment marks a subagent transcript.
 * @param agentType The subagent's type, as `readAgentType` returns it. Each `small-agent`
 * episode carries it as `agentType`.
 * @param disabledRules The `RULE_IDS` to turn off, or `all` for every one. Empty runs every rule.
 * @returns Per-file totals and, per kind, the episodes with their attributed cost.
 */
export function classify(
  text: string,
  fileName: string,
  agentType: string | null = null,
  disabledRules: ReadonlySet<string> = NO_RULES_OFF,
): FileResult {
  const off: ReadonlySet<string> = disabledRules.has(ALL_RULES)
    ? new Set(RULE_IDS)
    : disabledRules;
  const unpriced = new Set<string>();
  const isSubagent = SUBAGENT_PATH.test(fileName);
  const bashCollector = createBashCallCollector({ isSubagent });
  const parsed = parseTranscript(text, off, bashCollector);
  const session = parentSessionId(fileName, isSubagent);
  const bashCalls = discountBashCalls(
    bashCollector.finish().map((bashCall) => ({ ...bashCall, session })),
    parsed.calls,
  );
  attribute(parsed, unpriced);
  const found = findKinds({ parsed, fileName, agentType, off });
  const kinds = byKind((kind) =>
    found[kind].map((episode) => episodeFigures(kind, episode, fileName)),
  );
  return {
    fileName,
    entrypoint: parsed.entrypoint,
    totals: sumTotals(parsed.calls),
    kinds,
    unpriced: [...unpriced],
    bashCalls,
  };
}

/**
 * Folds per-file classifications into the `waste-audit@8` document. The `small-agent` kind
 * entry, and no other, carries `agentTypes`, one `{ agentType, count, calls, wallSeconds,
 * costUsd }` per distinct agent type with `null` as its own element, sorted by cost descending.
 */
export function summarize(
  fileResults: readonly FileResult[],
): WasteAuditDocument {
  const totals: Totals = { calls: 0, wallSeconds: 0, costUsd: 0 };
  const unpriced = new Set<string>();
  const accumulators = byKind(emptyAccumulator);
  for (const result of fileResults) {
    totals.calls += result.totals.calls;
    totals.wallSeconds += result.totals.wallSeconds;
    totals.costUsd += result.totals.costUsd;
    for (const model of result.unpriced) unpriced.add(model);
    for (const kind of KIND_NAMES)
      addEpisodes(accumulators[kind], result, result.kinds[kind]);
  }
  return {
    schema: SCHEMA_VERSION,
    sessions: fileResults.length,
    totals: {
      calls: totals.calls,
      wallSeconds: round(totals.wallSeconds, WALL_DECIMALS),
      costUsd: round(totals.costUsd, COST_DECIMALS),
    },
    unpricedModels: [...unpriced].sort(),
    entrypoints: collectEntrypointRows(fileResults),
    bashWall: summarizeDiscountedBashWall(
      fileResults.flatMap((result) => result.bashCalls),
    ),
    kinds: KIND_NAMES.map((kind) => kindEntry(kind, accumulators[kind])),
  };
}

/** Sets each timed call's `discountedSeconds` from what its `tool_use` and result record. */
function discountBashCalls(
  bashCalls: readonly SessionBashCall[],
  calls: readonly Call[],
): DiscountedBashCall[] {
  const callById = new Map(calls.map((call) => [call.id, call]));
  return bashCalls.map((bashCall) => {
    const call = callById.get(bashCall.id);
    const limit = computeForegroundLimitSeconds({
      command: bashCall.command,
      timeout: call?.input.timeout,
      toolUseResult: call?.toolUseResult,
    });
    const { seconds } = bashCall;
    return {
      ...bashCall,
      discountedSeconds:
        seconds === null ? null : Math.min(seconds, limit ?? seconds),
    };
  });
}

/**
 * `summarizeBashWall` over the raw seconds, which picks and orders the rows, with each row's
 * discounted figures added.
 */
function summarizeDiscountedBashWall(
  calls: readonly DiscountedBashCall[],
): DiscountedBashWall {
  // A slow row carries no call id, so its session slot holds the call's index until the join.
  const raw = summarizeBashWall(
    calls.map((call, index) => ({ ...call, session: String(index) })),
  );
  const discounted = summarizeBashWall(
    calls.map((call) => ({ ...call, seconds: call.discountedSeconds })),
    { families: calls.length },
  );
  const discountedFamilies = new Map(
    discounted.families.map((row) => [row.family, row]),
  );
  return {
    ...raw,
    families: raw.families.map((row) => {
      // Both summaries time the same calls, so every raw family has a discounted row.
      const match = discountedFamilies.get(row.family)!;
      return {
        ...row,
        discountedSeconds: match.seconds,
        discountedMedianSeconds: match.medianSeconds,
        discountedP90Seconds: match.p90Seconds,
      };
    }),
    slowest: raw.slowest.map((row) => {
      const call = calls[Number(row.session)]!;
      return {
        ...row,
        session: call.session,
        discountedSeconds: call.discountedSeconds!,
      };
    }),
  };
}

/** Sums the main transcripts per entrypoint, ranked by sessions. */
function collectEntrypointRows(
  fileResults: readonly FileResult[],
): EntrypointRow[] {
  const rows = new Map<string | null, EntrypointRow>();
  for (const { fileName, entrypoint, totals } of fileResults) {
    if (SUBAGENT_PATH.test(fileName)) continue;
    const row: EntrypointRow = rows.get(entrypoint) ?? {
      entrypoint,
      sessions: 0,
      calls: 0,
      wallSeconds: 0,
      costUsd: 0,
    };
    row.sessions += 1;
    row.calls += totals.calls;
    row.wallSeconds += totals.wallSeconds;
    row.costUsd += totals.costUsd;
    rows.set(entrypoint, row);
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      wallSeconds: round(row.wallSeconds, WALL_DECIMALS),
      costUsd: round(row.costUsd, COST_DECIMALS),
    }))
    .toSorted((left, right) => right.sessions - left.sessions);
}

/**
 * Reads a subagent's type from the `.meta.json` Claude Code writes beside its transcript, so
 * `agent-<id>.jsonl` reads `agent-<id>.meta.json`. Never throws.
 *
 * @param transcriptPath A subagent transcript's path, ending in `.jsonl`.
 * @returns The `agentType` string, or `null` when the file is missing, does not parse, or has
 * no string `agentType` field.
 */
export function readAgentType(transcriptPath: string): string | null {
  if (!transcriptPath.endsWith('.jsonl')) return null;
  try {
    const meta: unknown = JSON.parse(
      readFileSync(transcriptPath.replace(/\.jsonl$/, '.meta.json'), 'utf8'),
    );
    return isObject(meta) && typeof meta.agentType === 'string'
      ? meta.agentType
      : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function byKind<TValue>(
  build: (kind: KindName) => TValue,
): Record<KindName, TValue> {
  return Object.fromEntries(
    KIND_NAMES.map((kind) => [kind, build(kind)]),
  ) as Record<KindName, TValue>;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  const texts: string[] = [];
  for (const part of asArray(content))
    if (isObject(part) && part.type === 'text' && typeof part.text === 'string')
      texts.push(part.text);
  return texts.join('\n');
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

/** The token counts in `message.usage`, or undefined when it is not an object. */
function readUsage(value: unknown): Usage | undefined {
  if (!isObject(value)) return undefined;
  const cacheCreation = value.cache_creation;
  return {
    inputTokens: tokenCount(value.input_tokens),
    outputTokens: tokenCount(value.output_tokens),
    cacheReadTokens: tokenCount(value.cache_read_input_tokens),
    cacheWriteTokens: tokenCount(value.cache_creation_input_tokens),
    cacheWrite1hTokens: tokenCount(
      isObject(cacheCreation)
        ? cacheCreation.ephemeral_1h_input_tokens
        : undefined,
    ),
  };
}

function requestCost(
  usage: Usage | undefined,
  model: string | undefined,
  unpriced: Set<string>,
): PricedRequest {
  const price = model ? lookupModelPrice(model) : undefined;
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const cacheRead = usage?.cacheReadTokens ?? 0;
  const written = usage?.cacheWriteTokens ?? 0;
  const write1h = usage?.cacheWrite1hTokens ?? 0;
  const write5m = Math.max(0, written - write1h);
  let cost = 0;
  if (price) {
    cost =
      (input * price.input +
        output * price.output +
        cacheRead * price.cacheRead +
        write5m * price.input * CACHE_WRITE_5M_MULTIPLE +
        write1h * price.input * CACHE_WRITE_1H_MULTIPLE) /
      TOKENS_PER_MILLION;
  } else if (usage && model) {
    unpriced.add(model);
  }
  return {
    cost,
    inputTokens: input + cacheRead + written,
    outputTokens: output,
  };
}

/**
 * Reads one transcript into a call list, a request map, and an ordered event list. Every parsed
 * record also goes to `bashCollector`.
 */
function parseTranscript(
  text: string,
  off: ReadonlySet<string>,
  bashCollector: BashCallCollector,
): ParsedTranscript {
  const state = createParseState(off, bashCollector);
  for (const [lineIndex, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    parseRecord(state, record, lineIndex + 1);
  }
  return {
    calls: state.calls,
    events: state.events,
    requests: state.requests,
    entrypoint: state.entrypoint,
  };
}

function createParseState(
  off: ReadonlySet<string>,
  bashCollector: BashCallCollector,
): ParseState {
  const isAskResetOn = !off.has('compaction-ask');
  return {
    bashCollector,
    isClockOn: !off.has('span-clock'),
    isAskResetOn,
    readsCompaction: isAskResetOn || !off.has('reread-reset'),
    keepsHandback: !off.has('acceptance-claims'),
    calls: [],
    events: [],
    requests: new Map(),
    callById: new Map(),
    entrypoint: null,
    previousTimestampMilliseconds: undefined,
    lastQueuedTimestampMilliseconds: undefined,
    lastUserTimestampMilliseconds: undefined,
    lastApiRequestTimestampMilliseconds: undefined,
  };
}

function parseRecord(
  state: ParseState,
  record: unknown,
  lineNumber: number,
): void {
  state.bashCollector.add(record);
  if (!isObject(record)) return;
  state.entrypoint ??= readEntrypoint(record);
  const timestampMilliseconds = Date.parse(
    typeof record.timestamp === 'string' ? record.timestamp : '',
  );
  const message = isObject(record.message) ? record.message : undefined;
  const isCompaction = state.readsCompaction && isCompactionRecord(record);
  if (isCompaction) state.events.push({ type: 'compaction', line: lineNumber });
  // With compaction-ask off, a compaction record also parses as the message it was before.
  const isMessage = !isCompaction || !state.isAskResetOn;
  if (isMessage && record.type === 'assistant' && message)
    recordAssistant(state, record, message, lineNumber, timestampMilliseconds);
  else if (isMessage && record.type === 'user' && message)
    recordUser(state, record, message, lineNumber, timestampMilliseconds);
  trackTimestamps(state, record, timestampMilliseconds);
}

function openRequest(
  state: ParseState,
  lineNumber: number,
  timestampMilliseconds: number,
): ModelRequest {
  const startTimestampMilliseconds =
    (state.isClockOn ? state.lastApiRequestTimestampMilliseconds : undefined) ??
    state.lastUserTimestampMilliseconds ??
    state.previousTimestampMilliseconds ??
    timestampMilliseconds;
  return {
    startTimestampMilliseconds,
    wallStartTimestampMilliseconds: Math.max(
      startTimestampMilliseconds,
      state.lastQueuedTimestampMilliseconds ?? startTimestampMilliseconds,
    ),
    endTimestampMilliseconds: undefined,
    lastAssistantTimestampMilliseconds: timestampMilliseconds,
    usage: undefined,
    model: undefined,
    callIndexes: [],
    firstLine: lineNumber,
    priced: { cost: 0, inputTokens: 0, outputTokens: 0 },
  };
}

function recordAssistant(
  state: ParseState,
  record: JsonObject,
  message: JsonObject,
  lineNumber: number,
  timestampMilliseconds: number,
): void {
  const key =
    typeof message.id === 'string' ? message.id : `line:${lineNumber}`;
  let request = state.requests.get(key);
  if (!request) {
    request = openRequest(state, lineNumber, timestampMilliseconds);
    state.requests.set(key, request);
  }
  const usage = request.usage ? undefined : readUsage(message.usage);
  if (usage) {
    request.usage = usage;
    request.model =
      typeof message.model === 'string' ? message.model : undefined;
  }
  if (Number.isFinite(timestampMilliseconds))
    request.lastAssistantTimestampMilliseconds = timestampMilliseconds;
  const workingDirectory =
    typeof record.cwd === 'string' ? record.cwd : undefined;
  recordToolUses(state, request, message.content, lineNumber, workingDirectory);
}

function recordToolUses(
  state: ParseState,
  request: ModelRequest,
  content: unknown,
  lineNumber: number,
  workingDirectory: string | undefined,
): void {
  for (const block of asArray(content)) {
    if (!isObject(block) || block.type !== 'tool_use') continue;
    if (typeof block.id !== 'string') continue;
    const call: Call = {
      index: state.calls.length,
      line: lineNumber,
      id: block.id,
      name: typeof block.name === 'string' ? block.name : '',
      input: isObject(block.input) ? block.input : {},
      workingDirectory,
      request,
      cost: 0,
      inputTokens: 0,
      outputTokens: 0,
      wallSeconds: 0,
    };
    request.callIndexes.push(call.index);
    state.calls.push(call);
    state.callById.set(call.id, call);
    state.events.push({ type: 'call', call });
  }
}

function recordToolResult(
  state: ParseState,
  block: JsonObject,
  toolUseResult: unknown,
  lineNumber: number,
  timestampMilliseconds: number,
): void {
  const call =
    typeof block.tool_use_id === 'string'
      ? state.callById.get(block.tool_use_id)
      : undefined;
  if (!call) return;
  call.toolUseResult = toolUseResult;
  if (Number.isFinite(timestampMilliseconds))
    call.request.endTimestampMilliseconds = Math.max(
      call.request.endTimestampMilliseconds ?? timestampMilliseconds,
      timestampMilliseconds,
    );
  state.events.push({
    type: 'result',
    call,
    text: resultText(block.content),
    line: lineNumber,
  });
}

function recordUser(
  state: ParseState,
  record: JsonObject,
  message: JsonObject,
  lineNumber: number,
  timestampMilliseconds: number,
): void {
  const content = message.content;
  const texts: string[] = [];
  if (typeof content === 'string') texts.push(content);
  for (const block of asArray(content)) {
    if (!isObject(block)) continue;
    if (block.type === 'tool_result')
      recordToolResult(
        state,
        block,
        record.toolUseResult,
        lineNumber,
        timestampMilliseconds,
      );
    else if (block.type === 'text' && typeof block.text === 'string')
      texts.push(block.text);
  }
  if (texts.length === 0) return;
  const text = texts.join('\n');
  if (record.isMeta !== true)
    state.events.push({ type: 'user', text, line: lineNumber });
  else if (state.keepsHandback && text.includes(HANDBACK_MARKER))
    state.events.push({ type: 'handback', text, line: lineNumber });
}

function trackTimestamps(
  state: ParseState,
  record: JsonObject,
  timestampMilliseconds: number,
): void {
  if (!Number.isFinite(timestampMilliseconds)) return;
  if (
    record.type === 'attachment' &&
    isObject(record.attachment) &&
    record.attachment.type === 'queued_command'
  )
    state.lastQueuedTimestampMilliseconds = timestampMilliseconds;
  if (record.type === 'user') {
    state.lastUserTimestampMilliseconds = timestampMilliseconds;
    state.lastApiRequestTimestampMilliseconds = undefined;
  } else if (record.type === 'api-request') {
    state.lastApiRequestTimestampMilliseconds = timestampMilliseconds;
  }
  state.previousTimestampMilliseconds = timestampMilliseconds;
}

/** A request ends at its last tool_result, or at its last record when it has none. */
function resolveRequestEnd(request: ModelRequest): number {
  return (
    request.endTimestampMilliseconds ??
    request.lastAssistantTimestampMilliseconds
  );
}

/** Fills every call's cost, tokens, and wall seconds from its request. */
function attribute(parsed: ParsedTranscript, unpriced: Set<string>): void {
  for (const request of parsed.requests.values()) {
    const priced = requestCost(request.usage, request.model, unpriced);
    const end = resolveRequestEnd(request);
    const span = Number.isFinite(end - request.startTimestampMilliseconds)
      ? Math.max(0, end - request.startTimestampMilliseconds) /
        MILLISECONDS_PER_SECOND
      : 0;
    request.priced = priced;
    const shares = request.callIndexes.length;
    for (const index of request.callIndexes) {
      const call = parsed.calls[index]!;
      call.cost = priced.cost / shares;
      call.inputTokens = priced.inputTokens / shares;
      call.outputTokens = priced.outputTokens / shares;
      call.wallSeconds = span / shares;
    }
  }
}

function isWrite(call: Call): boolean {
  return WRITE_TOOLS.has(call.name);
}
function writePath(call: Call): unknown {
  return call.input.file_path ?? call.input.notebook_path ?? call.input.path;
}
function bashCommand(call: Call): string | undefined {
  return call.name === 'Bash' && typeof call.input.command === 'string'
    ? normalize(call.input.command)
    : undefined;
}

/** `directory` as seen from `base`. `base` stands when there is no `directory`. */
function resolveDirectory(base: string, directory: string | undefined): string {
  if (directory === undefined) return base;
  const path = isAbsolute(directory) ? directory : join(base, directory);
  // Joining `.` drops a trailing slash.
  return join(path, '.');
}

/**
 * What `rerun-unchanged` compares two runs on: the directory the check runs in and the check
 * itself. A `cd` may sit before the `run-bounded.mjs` launch, inside the wrapped command, or both.
 */
function buildDirectoryCheckKey(call: Call, command: string): string {
  const outer = splitLeadingCd(command);
  const inner = splitLeadingCd(unwrapBounded(outer.rest));
  const directory = resolveDirectory(
    resolveDirectory(call.workingDirectory ?? '', outer.directory),
    inner.directory,
  );
  return `${directory}${KEY_SEPARATOR}${inner.rest}`;
}

function isClassifierBlock(event: ResultEvent): boolean {
  return (
    event.call.name === 'Bash' &&
    event.text.trimStart().startsWith(CLASSIFIER_NO_VERDICT)
  );
}

// isKeepaliveCommand never reads run_in_background, so this checks it.
function isKeepaliveLaunch(call: Call): boolean {
  return (
    call.input.run_in_background === true &&
    isKeepaliveCommand(call.input.command)
  );
}

function findRerunUnchanged({
  parsed: { events },
  off,
}: Pick<FindContext, 'parsed' | 'off'>): Episode[] {
  const isBlockSkipOn = !off.has('rerun-classifier-blocked');
  const isKeepaliveSkipOn = !off.has('rerun-keepalive');
  const episodes: Episode[] = [];
  const blocked = new Set<number>();
  const firstRunOf = new Map<string, Call>();
  for (const event of events) {
    if (event.type === 'result') {
      if (!isBlockSkipOn || !isClassifierBlock(event)) continue;
      blocked.add(event.call.index);
      const command = bashCommand(event.call);
      if (command === undefined) continue;
      const key = buildDirectoryCheckKey(event.call, command);
      if (firstRunOf.get(key) === event.call) firstRunOf.delete(key);
      continue;
    }
    if (event.type !== 'call') continue;
    const { call } = event;
    if (isWrite(call)) {
      firstRunOf.clear();
      continue;
    }
    const command = bashCommand(call);
    if (command === undefined) continue;
    const check = unwrapBounded(command);
    if (!CHECK_COMMAND.test(check)) {
      if (BASH_EDIT.test(unwrapBounded(String(call.input.command))))
        firstRunOf.clear();
      continue;
    }
    if (isKeepaliveSkipOn && isKeepaliveLaunch(call)) continue;
    const key = buildDirectoryCheckKey(call, command);
    if (firstRunOf.has(key)) episodes.push({ calls: [call], line: call.line });
    else firstRunOf.set(key, call);
  }
  // Each episode above holds the one call that triggered it.
  return episodes.filter((episode) => !blocked.has(episode.calls[0]!.index));
}

function findRereadUnchanged({
  parsed: { events },
  off,
}: Pick<FindContext, 'parsed' | 'off'>): Episode[] {
  const isResetOn = !off.has('reread-reset');
  const episodes: Episode[] = [];
  const reads = new Map<string, true>();
  for (const event of events) {
    if (event.type === 'compaction') {
      if (isResetOn) reads.clear();
      continue;
    }
    if (event.type !== 'call') continue;
    const { call } = event;
    if (isWrite(call)) {
      const path = String(writePath(call));
      for (const key of reads.keys())
        if (key.startsWith(`${path}${KEY_SEPARATOR}`)) reads.delete(key);
      continue;
    }
    if (call.name !== 'Read') continue;
    if (isResetOn && TASK_OUTPUT_PATH.test(String(call.input.file_path ?? '')))
      continue;
    const key = `${String(call.input.file_path)}${KEY_SEPARATOR}${String(call.input.offset ?? '')}${KEY_SEPARATOR}${String(call.input.limit ?? '')}`;
    if (reads.has(key)) episodes.push({ calls: [call], line: call.line });
    reads.set(key, true);
  }
  return episodes;
}

/**
 * Whether a Bash command writes a file the user keeps. `rerun-unchanged` uses the looser
 * `BASH_EDIT`, which also counts a scratch `tee` and most text inside quotes.
 */
function editsFile(command: string): boolean {
  if (HEREDOC_WRITE.test(command)) return true;
  const code = command
    .replace(HEREDOC_BODY, '$2')
    .replace(QUOTED, (match, single?: string, double?: string) => {
      const text = single ?? double;
      if (text === undefined) return match;
      return BARE_WORD.test(text) ? text : 'QUOTED';
    });
  if (IN_PLACE_EDIT.test(code) || MOVE_OR_COPY.test(code)) return true;
  return [...code.matchAll(REDIRECT_TARGET), ...code.matchAll(TEE_TARGET)].some(
    (match) => !SCRATCH_TARGET.test(match[1]!),
  );
}

function isMutating(call: Call): boolean {
  return (
    isWrite(call) ||
    (call.name === 'Bash' &&
      (MUTATING_BASH.test(String(call.input.command ?? '')) ||
        editsFile(String(call.input.command ?? ''))))
  );
}

function findAskToActGap({
  parsed: { events, entrypoint },
  fileName,
  off,
}: Pick<FindContext, 'parsed' | 'fileName' | 'off'>): Episode[] {
  if (SUBAGENT_PATH.test(fileName) || entrypoint === HEADLESS_ENTRYPOINT)
    return [];
  const isAskResetOn = !off.has('compaction-ask');
  const episodes: Episode[] = [];
  let pending: Call[] | undefined;
  for (const event of events) {
    if (event.type === 'compaction') {
      if (isAskResetOn) pending = undefined;
      continue;
    }
    if (event.type === 'user') {
      pending =
        NOT_A_REQUEST_PREFIX.test(event.text) || !ASK_PATTERN.test(event.text)
          ? undefined
          : [];
      continue;
    }
    if (event.type !== 'call' || !pending) continue;
    if (isMutating(event.call)) {
      if (pending.length >= ASK_TO_ACT_MIN_CALLS)
        episodes.push({
          calls: pending,
          line: pending[0]!.line,
          minCalls: ASK_TO_ACT_MIN_CALLS,
        });
      pending = undefined;
    } else {
      pending.push(event.call);
    }
  }
  return episodes;
}

// split always yields a first element, so the text before the first pipe exists.
function withoutPipeFilters(command: string): string {
  return normalize(command.split(PIPE)[0]!);
}

/** The text of a worker report when `event` is one, else undefined. */
function reportTextOf(
  event: TranscriptEvent,
  isClaimsOn: boolean,
): string | undefined {
  if (event.type === 'result' && REPORT_TOOLS.has(event.call.name))
    return event.text;
  if (event.type === 'handback') return event.text;
  if (
    event.type === 'user' &&
    (event.text.includes('<task-notification>') ||
      (isClaimsOn && event.text.includes(HANDBACK_MARKER)))
  )
    return event.text;
  return undefined;
}

function isUnnamedFailure(text: string): boolean {
  return FAILED_RESULT.test(text) && !NAMED_FAILURE.test(text);
}

/**
 * Claims a run of a command the last worker report quotes, and a rerun after a failing run that
 * named no test. Both compare the command's text before its first pipe.
 */
function findAcceptanceRerun({
  parsed: { events },
  off,
}: Pick<FindContext, 'parsed' | 'off'>): Episode[] {
  const isClaimsOn = !off.has('acceptance-claims');
  const episodes: Episode[] = [];
  let report: string | undefined;
  const unnamedFailureSinceWrite = new Map<string, boolean>();
  for (const event of events) {
    const reportText = reportTextOf(event, isClaimsOn);
    if (reportText !== undefined) {
      report = normalize(reportText);
      continue;
    }
    if (event.type === 'result') {
      recordRunOutcome(unnamedFailureSinceWrite, event);
      continue;
    }
    if (event.type !== 'call') continue;
    const { call } = event;
    if (SPAWN_TOOLS.has(call.name)) {
      report = undefined;
      continue;
    }
    if (isWrite(call)) {
      unnamedFailureSinceWrite.clear();
      continue;
    }
    const command = bashCommand(call);
    if (
      command !== undefined &&
      isAcceptanceRerun(command, report, unnamedFailureSinceWrite, isClaimsOn)
    )
      episodes.push({ calls: [call], line: call.line });
  }
  return episodes;
}

/** Remembers whether a Bash command's latest run failed without naming a test. */
function recordRunOutcome(
  unnamedFailureSinceWrite: Map<string, boolean>,
  event: ResultEvent,
): void {
  const command = bashCommand(event.call);
  if (command !== undefined)
    unnamedFailureSinceWrite.set(
      resolveRerunKey(command),
      isUnnamedFailure(event.text),
    );
}

/**
 * The text a rerun is compared on: the command a `run-bounded.mjs` launch wraps, cut at its
 * first pipe. The pipe may sit inside the wrapped command or after the whole launch.
 */
function resolveRerunKey(command: string): string {
  const unwrapped = unwrapBounded(command);
  const inner =
    unwrapped === command
      ? unwrapBounded(withoutPipeFilters(command))
      : unwrapped;
  return withoutPipeFilters(inner);
}

/** A command the last report quotes, or a check rerun after a failure that named no test. */
function isAcceptanceRerun(
  command: string,
  report: string | undefined,
  unnamedFailureSinceWrite: ReadonlyMap<string, boolean>,
  isClaimsOn: boolean,
): boolean {
  if (!isClaimsOn) return isQuotedIn(report, command);
  const key = resolveRerunKey(command);
  const isReportRerun =
    isQuotedIn(report, withoutPipeFilters(command)) || isQuotedIn(report, key);
  const isBlindRerun =
    CHECK_COMMAND.test(key) && unnamedFailureSinceWrite.get(key) === true;
  return isReportRerun || isBlindRerun;
}

function isQuotedIn(report: string | undefined, command: string): boolean {
  return (
    report !== undefined &&
    command.length >= MIN_VERBATIM_COMMAND_LENGTH &&
    report.includes(command)
  );
}

function findGrepAfterWireitSkip({
  parsed: { events },
}: Pick<FindContext, 'parsed'>): Episode[] {
  const episodes: Episode[] = [];
  let sinceSkip = Infinity;
  for (const event of events) {
    if (event.type === 'result') {
      const skipCommand = bashCommand(event.call);
      if (
        skipCommand !== undefined &&
        WIREIT_RUN_COMMAND.test(skipCommand) &&
        WIREIT_SKIP.test(event.text)
      )
        sinceSkip = 0;
    } else if (event.type === 'call') {
      if (sinceSkip === Infinity) continue;
      sinceSkip += 1;
      if (sinceSkip > WIREIT_FOLLOW_WINDOW) {
        sinceSkip = Infinity;
        continue;
      }
      const command = bashCommand(event.call);
      if (
        command !== undefined &&
        LOG_READ_COMMAND.test(command) &&
        LOG_TARGET.test(command) &&
        !TASK_OUTPUT_TARGET.test(command)
      ) {
        episodes.push({ calls: [event.call], line: event.call.line });
        sinceSkip = Infinity;
      }
    }
  }
  return episodes;
}

/** A grep or rg command's pattern and whether it searches directories, or undefined. */
function parseGrepCommand(
  command: string,
): { pattern: string; isRecursive: boolean } | undefined {
  const tokens = command.match(grepToken) ?? [];
  const toolIndex = tokens.findIndex((token) => /^(?:grep|rg)$/.test(token));
  if (toolIndex === -1) return undefined;
  const isRipgrep = tokens[toolIndex] === 'rg';
  const args = tokens.slice(toolIndex + 1);
  const flags = args.filter((arg) => arg.startsWith('-'));
  const pattern = args.find((arg) => !arg.startsWith('-'));
  if (pattern === undefined) return undefined;
  return {
    pattern: pattern.replace(/^(["'])(.*)\1$/, '$2'),
    isRecursive:
      isRipgrep ||
      flags.some((flag) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(flag)),
  };
}

function findEmptyGrepRetry({
  parsed: { events },
}: Pick<FindContext, 'parsed'>): Episode[] {
  const outputOf = new Map<number, string>();
  const bashCalls: { call: Call; command: string }[] = [];
  for (const event of events) {
    if (event.type === 'result' && event.call.name === 'Bash')
      outputOf.set(event.call.index, event.text);
    if (event.type === 'call') {
      const command = bashCommand(event.call);
      if (command !== undefined) bashCalls.push({ call: event.call, command });
    }
  }
  function hasOutput(call: Call): boolean {
    const output = outputOf.get(call.index);
    return output !== undefined && !EMPTY_OUTPUT.test(output);
  }
  const episodes: Episode[] = [];
  for (const [position, { call, command }] of bashCalls.entries()) {
    const grep = parseGrepCommand(command);
    if (!grep?.isRecursive || !outputOf.has(call.index) || hasOutput(call))
      continue;
    const followers = bashCalls.slice(
      position + 1,
      position + 1 + EMPTY_GREP_RETRY_WINDOW,
    );
    const isRetried = followers.some(
      (follower) =>
        parseGrepCommand(follower.command)?.pattern === grep.pattern &&
        hasOutput(follower.call),
    );
    if (isRetried) episodes.push({ calls: [call], line: call.line });
  }
  return episodes;
}

/** The seconds covered by the requests' spans, counting overlapping time once. */
function sumRequestSpans(requests: Iterable<ModelRequest>): number {
  const spans = [...requests]
    .map(
      (request) =>
        [
          request.wallStartTimestampMilliseconds,
          resolveRequestEnd(request),
        ] as const,
    )
    .filter(([start, end]) => Number.isFinite(end - start))
    .toSorted((left, right) => left[0] - right[0]);
  let total = 0;
  let coveredUntil = -Infinity;
  for (const [start, end] of spans) {
    total += Math.max(0, end - Math.max(start, coveredUntil));
    coveredUntil = Math.max(coveredUntil, end);
  }
  return total / MILLISECONDS_PER_SECOND;
}

function findSmallAgent({
  parsed,
  fileName,
  agentType,
  off,
}: FindContext): Episode[] {
  if (!SUBAGENT_PATH.test(fileName)) return [];
  const lastCall = parsed.calls.at(-1);
  const workCalls =
    !off.has('terminal-handback') &&
    lastCall &&
    TERMINAL_TOOLS.has(lastCall.name)
      ? parsed.calls.slice(0, -1)
      : parsed.calls;
  if (workCalls.length >= SMALL_AGENT_MAX_CALLS) return [];
  let cost = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const firstLine = parsed.requests.values().next().value?.firstLine ?? 1;
  for (const request of parsed.requests.values()) {
    if (request.callIndexes.length === 0) continue;
    cost += request.priced.cost;
    inputTokens += request.priced.inputTokens;
    outputTokens += request.priced.outputTokens;
  }
  const wallSeconds = sumRequestSpans(parsed.requests.values());
  return [
    {
      calls: workCalls,
      line: parsed.calls[0]?.line ?? firstLine,
      agentType,
      override: { cost, inputTokens, outputTokens, wallSeconds },
    },
  ];
}

function findPlanReadBeforeWrite({
  parsed: { events },
}: Pick<FindContext, 'parsed'>): Episode[] {
  let hasPlanProjectFired = false;
  const between: Call[] = [];
  for (const event of events) {
    if (!hasPlanProjectFired) {
      hasPlanProjectFired =
        (event.type === 'call' &&
          event.call.name === 'Skill' &&
          /(?:^|:)plan-project$/.test(String(event.call.input.skill ?? ''))) ||
        (event.type === 'user' && PLAN_COMMAND.test(event.text));
      continue;
    }
    if (event.type !== 'call') continue;
    const { call } = event;
    const path = writePath(call);
    if (
      (call.name === 'Write' || call.name === 'Edit') &&
      typeof path === 'string' &&
      path.includes(PLANS_PATH)
    ) {
      return between.length >= PLAN_READ_MIN_CALLS
        ? [{ calls: between, line: between[0]!.line }]
        : [];
    }
    if (!isWrite(call)) between.push(call);
  }
  return [];
}

/** The session a transcript belongs to: a subagent's parent directory, else the file's own id. */
function parentSessionId(fileName: string, isSubagent: boolean): string {
  const parts = fileName.split(/[\\/]/);
  // A subagent path has a separator before its `subagents` segment, so an element precedes it.
  if (isSubagent) return parts[parts.lastIndexOf('subagents') - 1]!;
  return parts.at(-1)!.replace(/\.jsonl$/, '');
}

function sumTotals(calls: readonly Call[]): Totals {
  const totals: Totals = { calls: calls.length, wallSeconds: 0, costUsd: 0 };
  for (const call of calls) {
    totals.wallSeconds += call.wallSeconds;
    totals.costUsd += call.cost;
  }
  return totals;
}

/** Drops the calls an earlier kind claimed, and the episodes left too small to count. */
function keepUnclaimed(
  episodes: readonly Episode[],
  claimed: ReadonlySet<number>,
): Episode[] {
  const kept: Episode[] = [];
  for (const episode of episodes) {
    const remaining = episode.calls.filter((call) => !claimed.has(call.index));
    if (remaining.length === 0 || remaining.length < (episode.minCalls ?? 1))
      continue;
    kept.push({
      ...episode,
      calls: remaining,
      line:
        remaining.length === episode.calls.length
          ? episode.line
          : remaining[0]!.line,
    });
  }
  return kept;
}

/** Runs every finder, claiming calls in CLAIM_ORDER, and returns the episodes per kind. */
function findKinds(context: FindContext): Record<KindName, Episode[]> {
  const claimed = new Set<number>();
  const found = byKind<Episode[]>(() => []);
  for (const kind of [
    ...CLAIM_ORDER,
    ...KIND_NAMES.filter((name) => !CLAIM_ORDER.includes(name)),
  ]) {
    const episodes = finders[kind](context);
    const claims = CLAIM_ORDER.includes(kind);
    found[kind] = claims ? keepUnclaimed(episodes, claimed) : episodes;
    if (claims)
      for (const episode of found[kind])
        for (const call of episode.calls) claimed.add(call.index);
  }
  return found;
}

/** One episode's pointer and summed figures. */
function episodeFigures(
  kind: KindName,
  episode: Episode,
  fileName: string,
): EpisodeFigures {
  function sum(field: NumericField): number {
    return (
      episode.override?.[field] ??
      episode.calls.reduce((total, call) => total + call[field], 0)
    );
  }
  return {
    pointer: `${fileName}:${episode.line}`,
    calls: episode.calls.length,
    wallSeconds: sum('wallSeconds'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    costUsd: sum('cost'),
    ...(kind === 'small-agent' ? { agentType: episode.agentType } : {}),
  };
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Sums `small-agent` episodes per agent type, `null` as its own type, ranked by cost. */
function agentTypeShares(
  episodes: readonly EpisodeFigures[],
): AgentTypeShare[] {
  const groups = new Map<string | null, AgentTypeShare>();
  for (const episode of episodes) {
    const agentType = episode.agentType ?? null;
    const group: AgentTypeShare = groups.get(agentType) ?? {
      agentType,
      count: 0,
      calls: 0,
      wallSeconds: 0,
      costUsd: 0,
    };
    group.count += 1;
    group.calls += episode.calls;
    group.wallSeconds += episode.wallSeconds;
    group.costUsd += episode.costUsd;
    groups.set(agentType, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      wallSeconds: round(group.wallSeconds, WALL_DECIMALS),
      costUsd: round(group.costUsd, COST_DECIMALS),
    }))
    .toSorted((left, right) => right.costUsd - left.costUsd);
}

function emptyAccumulator(): Accumulator {
  return {
    count: 0,
    calls: 0,
    wallSeconds: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    files: new Set(),
    episodes: [],
  };
}

/** Adds one file's episodes of one kind to that kind's accumulator. */
function addEpisodes(
  accumulator: Accumulator,
  result: FileResult,
  kindEpisodes: readonly EpisodeFigures[],
): void {
  for (const episode of kindEpisodes) {
    accumulator.count += 1;
    accumulator.calls += episode.calls;
    accumulator.wallSeconds += episode.wallSeconds;
    accumulator.inputTokens += episode.inputTokens;
    accumulator.outputTokens += episode.outputTokens;
    accumulator.costUsd += episode.costUsd;
    accumulator.files.add(result.fileName);
    accumulator.episodes.push(episode);
  }
}

/** One element of the document's `kinds` list. */
function kindEntry(kind: KindName, accumulator: Accumulator): KindSummary {
  return {
    kind,
    rule: KIND_RULES[kind],
    count: accumulator.count,
    calls: accumulator.calls,
    wallSeconds: round(accumulator.wallSeconds, WALL_DECIMALS),
    inputTokens: Math.round(accumulator.inputTokens),
    outputTokens: Math.round(accumulator.outputTokens),
    costUsd: round(accumulator.costUsd, COST_DECIMALS),
    sessionsAffected: accumulator.files.size,
    pointers: accumulator.episodes
      .toSorted((left, right) => right.costUsd - left.costUsd)
      .map((episode) => episode.pointer),
    ...(kind === 'small-agent'
      ? { agentTypes: agentTypeShares(accumulator.episodes) }
      : {}),
  };
}

/** Reads the path column of a baseline sessions list. */
function parseSessionsList(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.split('\t')[0]!);
}

/** Keeps a summarized kind's figures and pointers, without its `rule` or `agentTypes`. */
function ablatedFigures(entry: KindSummary): AblatedKind {
  return {
    kind: entry.kind,
    count: entry.count,
    calls: entry.calls,
    wallSeconds: entry.wallSeconds,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    costUsd: entry.costUsd,
    sessionsAffected: entry.sessionsAffected,
    pointers: entry.pointers,
  };
}

/** Reads the flags and the transcript paths, or undefined when `--sessions` has no file. */
function parseArguments(
  argv: readonly string[],
): { paths: string[]; isAblating: boolean } | undefined {
  const paths: string[] = [];
  let isAblating = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--ablate') {
      isAblating = true;
    } else if (argv[i] === '--sessions') {
      const listFile = argv[i + 1];
      if (!listFile) return undefined;
      paths.push(...parseSessionsList(readFileSync(listFile, 'utf8')));
      i += 1;
    } else {
      paths.push(argv[i]!);
    }
  }
  return { paths, isAblating };
}

/** Classifies every readable transcript, once plain and once per ablated rule. */
function auditTranscripts(
  transcripts: readonly string[],
  isAblating: boolean,
): { results: FileResult[]; ablated: Map<string, FileResult[]> } {
  const results: FileResult[] = [];
  const ablated = new Map<string, FileResult[]>(
    (isAblating ? ABLATION_IDS : []).map((rule) => [rule, []]),
  );
  for (const path of transcripts) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      console.error(
        `skipped ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const agentType = SUBAGENT_PATH.test(path) ? readAgentType(path) : null;
    results.push(classify(text, path, agentType));
    for (const [rule, ruleResults] of ablated)
      ruleResults.push(classify(text, path, agentType, new Set([rule])));
  }
  return { results, ablated };
}

function main(argv: readonly string[]): number {
  const parsedArguments = parseArguments(argv);
  const transcripts = (parsedArguments?.paths ?? []).filter(
    (path) => basename(path) !== 'journal.jsonl',
  );
  if (!parsedArguments || transcripts.length === 0) {
    console.error(USAGE);
    return EXIT_NO_INPUT;
  }
  const { isAblating } = parsedArguments;
  const { results, ablated } = auditTranscripts(transcripts, isAblating);
  const output = summarize(results);
  if (isAblating)
    output.ablation = [...ablated].map(([rule, ruleResults]) => ({
      rule,
      kinds: summarize(ruleResults).kinds.map(ablatedFigures),
    }));
  console.log(JSON.stringify(output, null, 2));
  return EXIT_OK;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(2));
