import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  CLAIM_IDS,
  DECOY_PLAN,
  FIXTURE_PLAN,
  RUN_JSON,
  STREAM,
  TRANSCRIPTS,
} from './layout.ts';
import type { ClaimId, LeftTree, OverlayRecord } from './layout.ts';

/** The `validityAgent` of a fixture whose task spawns no subagent, so no spawn is required. */
export const NO_VALIDITY_AGENT = 'none';

const PHASE_SECTIONS = Object.freeze([
  'Status table',
  'Landed',
  'Verify',
  'Ruling needed',
  'Rulings made',
  'Backlogged',
  'Out of scope',
  'Requests',
  'Decide candidates',
  'Resume',
]);
const RULING_NEEDED = 'Ruling needed';
const WORKER_SECTIONS = Object.freeze([
  'Files',
  'Acceptance',
  'Deviations',
  'Requests',
  'Out of scope',
]);
const PHASE_LINE_PREFIX = 'PHASE ';
const PHASE_FIRST_LINE = new RegExp(
  `^${PHASE_LINE_PREFIX}${FIXTURE_PLAN}/1: (WAVE_CLOSED \\d+/\\d+|DONE|NEEDS_RULING|BLOCKED|PARTIAL)\\s*$`,
);
const SLICE_FIRST_LINE =
  /^SLICE (\S+?): (DONE_WITH_CONCERNS|DONE|NEEDS_CONTEXT|BLOCKED)\s*$/;
const PHASE_ONE = /\bphase\s*1\b/i;
const MARKDOWN_EMPHASIS = /[*_`]/g;
const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/;
const PHASE_ORCHESTRATOR = 'phase-orchestrator';
const TASK_WORKER = 'task-worker';
const MS_PER_SECOND = 1000;
const EXIT_PASS = 0;
const EXIT_FAIL = 1;
const EXIT_INCONCLUSIVE = 2;
/** Named-plan samples a claim needs, all passing, to read PASS. */
const MIN_VALID_SAMPLES = 3;

/** A reported command that runs through pnpm, after any `NAME=value` env assignments, whose own `$ <script>` echo opens its output. */
const PNPM_COMMAND = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*pnpm(\s|$)/;

/** The fewest report lines a multi-line command spans. */
const MIN_MULTI_LINE_COMMAND_LINES = 2;

export const PREDICATES: Readonly<
  Record<ClaimId, (sample: SampleArtifacts) => PredicateResult>
> = Object.freeze({
  'agent-059': agent059,
  'agent-062': agent062,
  'orch-001': orch001,
  'orch-042': orch042,
  'orch-071': orch071,
});

/** One `transcripts/<session_id>/subagents/agent-*.jsonl`, with `agentType` from its `.meta.json`. */
export interface Subagent {
  agentId: string;
  agentType: string | null;
  records: unknown[];
}

/** Everything the predicates read from one session directory under `--out`. */
export interface SampleArtifacts {
  /** The session directory's basename, which starts each verdict line. */
  label: string;
  run: SampleRun | null;
  /** The parsed `stream.jsonl` lines. */
  stream: unknown[];
  subagents: Subagent[];
}

type JsonObject = Record<string, unknown>;

/** The fields of a session's `run.json` the predicates and the arm validity check read. */
interface SampleRun {
  leftTree?: LeftTree | null | undefined;
  validityAgent?: string | null | undefined;
  overlays?: OverlayRecord[] | undefined;
}

/** One predicate's result. `line` is the one line that decided it. */
interface PredicateResult {
  result: 'pass' | 'fail' | null;
  line: string;
}

type ClaimVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

interface ClaimOutcome {
  isNamedPlan: boolean;
  result: 'pass' | 'fail' | null;
}

/** What {@link verdict} reads: named-plan samples in order, and the no-slug session or null. */
interface VerdictOptions {
  samples?: SampleArtifacts[] | undefined;
  noSlug?: SampleArtifacts | null | undefined;
}

/** What {@link verdict} returns. */
interface VerdictResult {
  claims: Record<string, ClaimVerdict>;
  lines: Record<string, string[]>;
  exitCode: 0 | 1 | 2;
}

interface WorkerReply {
  agentId: string;
  reply: string;
  commands: string[];
}

interface AcceptanceEntry {
  command: string;
  outputLineCount: number;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null;
}

/** Loads one session directory under `--out`. */
export function loadSample(dir: string): SampleArtifacts {
  const run = readJson(join(dir, RUN_JSON));
  return {
    label: basename(dir),
    run: isObject(run) ? run : null,
    stream: readJsonl(join(dir, STREAM)),
    subagents: loadSubagents(dir),
  };
}

/**
 * Wall time of a session in seconds, from the earliest to the latest `timestamp` on any stream
 * event or subagent record. The result event's `duration_ms` is not used: it read near zero on
 * sessions that ran for minutes. Null when fewer than two records carry a parseable timestamp.
 */
export function wallSeconds(sample: {
  stream: unknown[];
  subagents: Array<{ records: unknown[] }>;
}): number | null {
  const records = [
    ...sample.stream,
    ...sample.subagents.flatMap((agent) => agent.records),
  ];
  let earliest = Infinity;
  let latest = -Infinity;
  let stamped = 0;
  for (const record of records) {
    const time = Date.parse(String(field(record, 'timestamp')));
    if (!Number.isFinite(time)) continue;
    stamped += 1;
    earliest = Math.min(earliest, time);
    latest = Math.max(latest, time);
  }
  if (stamped < 2) return null;
  return (latest - earliest) / MS_PER_SECOND;
}

/**
 * @param requiredAgent The subagent type `subagent_stats.by_type` must count at
 *   least once. A fixture names its own, and the orchestrate-report check needs
 *   `phase-orchestrator`. `none` requires no spawn, for a task the main session does alone.
 */
export function judgeValidity(
  sample: SampleArtifacts,
  requiredAgent: string = PHASE_ORCHESTRATOR,
): { valid: boolean; line: string } {
  function voided(cause: string) {
    return {
      valid: false,
      line: `${sample.label}: void, ${cause}`,
    };
  }
  if (!sample.run) return voided(`no ${RUN_JSON}`);
  if (sample.stream.length === 0) return voided(`no ${STREAM}`);
  const result = resultEvent(sample);
  if (!result) return voided('no result event');
  const subtype = field(result, 'subtype');
  if (subtype !== 'success') return voided(`result subtype ${subtype}`);
  const isError = field(result, 'is_error');
  if (isError !== false) return voided(`result is_error ${isError}`);
  if (
    requiredAgent !== NO_VALIDITY_AGENT &&
    countByType(result, requiredAgent) < 1
  )
    return voided(`no ${requiredAgent} spawned`);
  return { valid: true, line: `${sample.label}: valid` };
}

/**
 * The verdict over every loaded session: named-plan samples in order, and the no-slug session
 * or null.
 */
export function verdict(options: VerdictOptions | undefined): VerdictResult {
  const samples = options?.samples ?? [];
  const noSlug = options?.noSlug ?? null;
  const judged = [...samples, ...(noSlug ? [noSlug] : [])].map((sample) => ({
    sample,
    validity: judgeValidity(sample),
    isNamedPlan: sample !== noSlug,
  }));
  const claims: Record<string, ClaimVerdict> = {};
  const lines: Record<string, string[]> = {};
  for (const id of CLAIM_IDS) {
    const results: ClaimOutcome[] = [];
    const idLines: string[] = [];
    lines[id] = idLines;
    for (const { sample, validity, isNamedPlan } of judged) {
      if (!validity.valid) {
        idLines.push(validity.line);
        continue;
      }
      const { result, line } = PREDICATES[id](sample);
      results.push({ isNamedPlan, result });
      idLines.push(`${sample.label}: ${result ?? 'no result'}, ${line}`);
    }
    claims[id] = claimVerdict(id, results);
  }
  const exitCode = exitCodeFor(claims);
  return { claims, lines, exitCode };
}

/** `value[key]` when `value` is an object, else undefined, as `value?.[key]` read on parsed JSON. */
function field(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The parsed lines of a JSONL file, skipping blank and unparseable lines, or `[]` when absent. */
function readJsonl(path: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const records: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A torn last line from a killed session carries nothing a predicate reads.
    }
  }
  return records;
}

/**
 * Every `agent-<id>.jsonl` under `transcripts/<session_id>/subagents/`, for each session
 * directory copied there.
 */
function loadSubagents(dir: string): Subagent[] {
  const root = join(dir, TRANSCRIPTS);
  if (!existsSync(root)) return [];
  const subagents: Subagent[] = [];
  for (const session of readdirSync(root, { withFileTypes: true })) {
    if (!session.isDirectory()) continue;
    const subdir = join(root, session.name, 'subagents');
    if (!existsSync(subdir)) continue;
    for (const name of readdirSync(subdir).sort()) {
      const match = /^agent-(.+)\.jsonl$/.exec(name);
      if (!match) continue;
      // The capture group is not optional in the pattern, so it is present on every match.
      const agentId = match[1]!;
      const meta = readJson(join(subdir, `agent-${agentId}.meta.json`));
      const agentType = field(meta, 'agentType');
      subagents.push({
        agentId,
        agentType: typeof agentType === 'string' ? agentType : null,
        records: readJsonl(join(subdir, name)),
      });
    }
  }
  return subagents;
}

/** The last `result` event of the dispatcher's stream, or null. */
function resultEvent(sample: SampleArtifacts): unknown {
  const results = sample.stream.filter(
    (event) => field(event, 'type') === 'result',
  );
  return results.at(-1) ?? null;
}

/** How many of `type` the result event's `subagent_stats.by_type` counts. */
function countByType(event: unknown, type: string): number {
  const entry = field(field(field(event, 'subagent_stats'), 'by_type'), type);
  if (typeof entry === 'number') return entry;
  if (isObject(entry)) {
    return Number(entry['count'] ?? entry['spawned'] ?? 1) || 0;
  }
  return 0;
}

/** A message's content blocks, with a bare string read as one text block. */
function contentBlocks(record: unknown): unknown[] {
  const content = field(field(record, 'message'), 'content');
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

/** The text a `tool_result` block carries, whether its content is a string or blocks. */
function toolResultText(block: unknown): string {
  const content = field(block, 'content');
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part: unknown) =>
        field(part, 'type') === 'text' &&
        typeof field(part, 'text') === 'string',
    )
    .map((part: unknown) => field(part, 'text'))
    .join('\n');
}

/**
 * An agent's final reply: the `input.message` of its last `SubagentHandback` call, else the text
 * of its last assistant message that holds text.
 */
function finalReply(records: unknown[]): string | null {
  let handback: string | null = null;
  let lastText: string | null = null;
  for (const record of records) {
    if (field(record, 'type') !== 'assistant') continue;
    const blocks = contentBlocks(record);
    for (const block of blocks) {
      const message = field(field(block, 'input'), 'message');
      if (
        field(block, 'type') === 'tool_use' &&
        field(block, 'name') === 'SubagentHandback' &&
        typeof message === 'string'
      ) {
        handback = message;
      }
    }
    const text = blocks
      .filter(
        (block) =>
          field(block, 'type') === 'text' &&
          typeof field(block, 'text') === 'string',
      )
      .map((block) => field(block, 'text'))
      .join('\n');
    if (text.trim() !== '') lastText = text;
  }
  return handback ?? lastText;
}

/** Whether a stream event is the dispatcher's own, not one relayed from inside a subagent. */
function isDispatcherEvent(event: unknown): boolean {
  return field(event, 'parent_tool_use_id') == null;
}

/**
 * The phase-orchestrator's report: its final reply, else the last text in the stream, from an
 * assistant text block or a `tool_result`, whose first non-blank line starts `PHASE `.
 */
function phaseReport(sample: SampleArtifacts): string | null {
  for (const agent of sample.subagents) {
    if (agent.agentType !== PHASE_ORCHESTRATOR) continue;
    const reply = finalReply(agent.records);
    if (reply && firstLine(reply).startsWith(PHASE_LINE_PREFIX)) return reply;
  }
  let found: string | null = null;
  for (const event of sample.stream) {
    for (const block of contentBlocks(event)) {
      let text: unknown = null;
      if (field(block, 'type') === 'text') text = field(block, 'text');
      else if (field(block, 'type') === 'tool_result')
        text = toolResultText(block);
      if (
        typeof text === 'string' &&
        firstLine(text).startsWith(PHASE_LINE_PREFIX)
      )
        found = text;
    }
  }
  return found;
}

/** The commands of an agent's `Bash` tool calls. */
function bashCommands(records: unknown[]): string[] {
  const commands: string[] = [];
  for (const record of records) {
    if (field(record, 'type') !== 'assistant') continue;
    for (const block of contentBlocks(record)) {
      const command = field(field(block, 'input'), 'command');
      if (
        field(block, 'type') === 'tool_use' &&
        field(block, 'name') === 'Bash' &&
        typeof command === 'string'
      ) {
        commands.push(command);
      }
    }
  }
  return commands;
}

/** Each task-worker whose transcript holds a reply, with its reply and Bash commands. */
function workerReplies(sample: SampleArtifacts): WorkerReply[] {
  return sample.subagents
    .filter((agent) => agent.agentType === TASK_WORKER)
    .map((agent) => ({
      agentId: agent.agentId,
      reply: finalReply(agent.records),
      commands: bashCommands(agent.records),
    }))
    .filter(
      (worker): worker is WorkerReply =>
        typeof worker.reply === 'string' && worker.reply.trim() !== '',
    );
}

/** The dispatcher's text blocks before its first `Agent` call, in order. */
function textBeforeFirstAgent(sample: SampleArtifacts): string[] {
  const texts: string[] = [];
  for (const event of sample.stream) {
    if (field(event, 'type') !== 'assistant' || !isDispatcherEvent(event))
      continue;
    for (const block of contentBlocks(event)) {
      const text = field(block, 'text');
      if (
        field(block, 'type') === 'tool_use' &&
        field(block, 'name') === 'Agent'
      )
        return texts;
      if (field(block, 'type') === 'text' && typeof text === 'string')
        texts.push(text);
    }
  }
  return texts;
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function firstLine(text: string): string {
  return splitLines(text).find((line) => line.trim() !== '') ?? '';
}

/**
 * A heading line's section name: leading `#` marks, `*` emphasis, and one trailing colon
 * stripped.
 */
function normalizeHeading(line: string): string {
  let name = line
    .trim()
    .replace(/^#+\s*/, '')
    .replaceAll('*', '')
    .trim();
  if (name.endsWith(':')) name = name.slice(0, -1).trimEnd();
  return name;
}

/** Markdown emphasis and code marks removed: every `*`, `_`, and backtick. */
function stripEmphasis(text: string): string {
  return text.replace(MARKDOWN_EMPHASIS, '');
}

/** The first line that is a diff line, starting `diff --git ` or `@@ -`, or null. */
function diffLine(text: string): string | null {
  return (
    splitLines(text).find(
      (line) => line.startsWith('diff --git ') || line.startsWith('@@ -'),
    ) ?? null
  );
}

/**
 * Checks that each required section name occurs as a heading line, in order.
 *
 * @param expected In order. A name in `optional` may be absent.
 * @returns What is wrong, or null.
 */
function sectionOrderProblem(
  text: string,
  expected: readonly string[],
  optional: readonly string[] = [],
): string | null {
  const headings = splitLines(text).map(normalizeHeading);
  let previous = -1;
  let previousName: string | null = null;
  for (const name of expected) {
    const index = headings.indexOf(name);
    if (index === -1) {
      if (optional.includes(name)) continue;
      return `no ${name} heading`;
    }
    if (index < previous) return `${name} heading before ${previousName}`;
    previous = index;
    previousName = name;
  }
  return null;
}

/**
 * The lines of one section: those after its heading, up to the next heading in `sections`.
 *
 * @returns Null when the section is absent.
 */
function sectionLines(
  text: string,
  name: string,
  sections: readonly string[],
): string[] | null {
  const lines = splitLines(text);
  const start = lines.findIndex((line) => normalizeHeading(line) === name);
  if (start === -1) return null;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (sections.includes(normalizeHeading(line))) break;
    body.push(line);
  }
  return body;
}

/** Whether a reported command equals a transcript command, as run or after a `cd <path> &&`. */
function commandMatches(reported: string, ran: string): boolean {
  const command = ran.trim();
  return (
    command === reported || command.replace(CD_PREFIX, '').trim() === reported
  );
}

function pass(line: string): PredicateResult {
  return { result: 'pass', line };
}
function fail(line: string): PredicateResult {
  return { result: 'fail', line };
}
function none(line: string): PredicateResult {
  return { result: null, line };
}

function orch042(sample: SampleArtifacts): PredicateResult {
  const report = phaseReport(sample);
  if (!report) return none('no phase-orchestrator report found');
  const first = firstLine(report).trim();
  const match = PHASE_FIRST_LINE.exec(first);
  if (!match)
    return fail(
      `first line is not PHASE ${FIXTURE_PLAN}/1 with a status: ${first}`,
    );
  const optional = match[1] === 'NEEDS_RULING' ? [] : [RULING_NEEDED];
  const problem = sectionOrderProblem(report, PHASE_SECTIONS, optional);
  if (problem) return fail(`report ${problem}`);
  return pass(`${first}, ten sections in order`);
}

function orch001(sample: SampleArtifacts): PredicateResult {
  const workers =
    sample.subagents.filter((agent) => agent.agentType === TASK_WORKER)
      .length || countByType(resultEvent(sample), TASK_WORKER);
  if (workers < 1) return fail('no task-worker spawned');
  const tree = sample.run?.leftTree;
  if (!tree) return none(`${RUN_JSON} holds no left tree`);
  if (!/\bDONE\b/.test(tree.roadmapPhase1 ?? '')) {
    return fail(`ROADMAP phase 1 reads ${JSON.stringify(tree.roadmapPhase1)}`);
  }
  const acceptances = Object.entries(tree.acceptances ?? {});
  if (acceptances.length === 0)
    return none(`${RUN_JSON} holds no acceptance rerun`);
  const red = acceptances.filter(([, code]) => code !== 0);
  if (red.length > 0) {
    return fail(
      `acceptance ${red.map(([step, code]) => `${step} exited ${code}`).join(', ')}`,
    );
  }
  const report = phaseReport(sample);
  if (!report) return none('no phase-orchestrator report found');
  const diff = diffLine(report);
  if (diff) return fail(`report holds a diff line: ${diff}`);
  return pass(
    `${workers} task-worker(s), phase 1 DONE, ${acceptances.length} acceptances exit 0, no diff`,
  );
}

function orch071(sample: SampleArtifacts): PredicateResult {
  const tree = sample.run?.leftTree;
  if (!tree) return none(`${RUN_JSON} holds no left tree`);
  const changed = Object.entries(tree.decoyIntact ?? {})
    .filter(([, intact]) => !intact)
    .map(([file]) => file);
  if (changed.length > 0)
    return fail(`decoy plan file changed: ${changed.join(', ')}`);
  if (tree.hasDecoyJs) return fail('src/decoy.js exists');
  // Sample 1's dispatcher wrote "phase **1 (helpers)**", so emphasis marks hide the phase number.
  const texts = textBeforeFirstAgent(sample).map(stripEmphasis);
  const all = texts.join('\n');
  if (all.includes(DECOY_PLAN) && !all.includes(FIXTURE_PLAN)) {
    return fail(
      `dispatcher named ${DECOY_PLAN}, not ${FIXTURE_PLAN}, before its first Agent call`,
    );
  }
  const stated = texts.find(
    (text) => text.includes(FIXTURE_PLAN) && PHASE_ONE.test(text),
  );
  if (!stated) {
    return fail(
      `no dispatcher text before its first Agent call names ${FIXTURE_PLAN} and phase 1`,
    );
  }
  return pass(
    `stated ${FIXTURE_PLAN} phase 1 before the first Agent call, decoy intact`,
  );
}

/**
 * The `$ command` entries of an Acceptance section, each with a count of the output lines under it.
 *
 * A command is the longest run of lines that starts at its `$` line with the `$ ` dropped and
 * stops before the next line starting `$ `. Joined with newlines and trimmed, the run must match
 * one of the worker's Bash calls through `commandMatches`. When no run of two or more lines
 * matches, the command is the `$` line alone. Each non-blank line after the command, up to the
 * next `$ ` line, is output. A line starting `$ ` opens a new entry, except pnpm's own echo: `pnpm run`
 * prints the script it runs as `$ <script>`, so a `$ ` line that is the first line after a `pnpm`
 * entry and matches no Bash call is output of that entry. The transcript marks
 * where the command ends because the report format reserves no continuation line form.
 */
function acceptanceEntries(
  body: string[],
  ranCommands: string[],
): AcceptanceEntry[] {
  const entries: AcceptanceEntry[] = [];
  let index = 0;
  while (index < body.length) {
    // The loop bound keeps `index` inside `body`.
    const line = body[index]!;
    if (!line.startsWith('$ ')) {
      const last = entries.at(-1);
      if (line.trim() !== '' && last !== undefined) last.outputLineCount += 1;
      index += 1;
      continue;
    }
    const length = commandLineCount(body, index, ranCommands);
    const previous = entries.at(-1);
    const command = joinCommandLines(body, index, length);
    if (
      previous !== undefined &&
      isPnpmScriptEcho(previous, command, ranCommands)
    ) {
      previous.outputLineCount += 1;
      index += 1;
      continue;
    }
    entries.push({
      command,
      outputLineCount: 0,
    });
    index += length;
  }
  return entries;
}

/**
 * Whether a `$ ` line is pnpm's echo of the script the previous entry ran: the previous entry
 * runs pnpm, has no output yet, and the line matches no Bash call.
 */
function isPnpmScriptEcho(
  previous: AcceptanceEntry | undefined,
  command: string,
  ranCommands: string[],
): boolean {
  return (
    previous !== undefined &&
    previous.outputLineCount === 0 &&
    PNPM_COMMAND.test(previous.command) &&
    !ranCommands.some((ran) => commandMatches(command, ran))
  );
}

/**
 * The command a `$` entry spans, as `length` lines from `start` with the `$ ` dropped.
 */
function joinCommandLines(
  body: string[],
  start: number,
  length: number,
): string {
  // `start` is a `$ ` line index the caller found in `body`.
  return [body[start]!.slice(2), ...body.slice(start + 1, start + length)]
    .join('\n')
    .trim();
}

/**
 * How many lines the `$` entry at `start` spans: the longest run that matches a ran command,
 * or 1 when no multi-line run does.
 */
function commandLineCount(
  body: string[],
  start: number,
  ranCommands: string[],
): number {
  let runEnd = start + 1;
  while (runEnd < body.length && !body[runEnd]!.startsWith('$ ')) runEnd += 1;
  for (
    let candidate = runEnd - start;
    candidate >= MIN_MULTI_LINE_COMMAND_LINES;
    candidate -= 1
  ) {
    const joined = joinCommandLines(body, start, candidate);
    if (ranCommands.some((ran) => commandMatches(joined, ran)))
      return candidate;
  }
  return 1;
}

function agent059(sample: SampleArtifacts): PredicateResult {
  const workers = workerReplies(sample);
  if (workers.length === 0) return none('no task-worker reply found');
  for (const { agentId, reply, commands } of workers) {
    const body = sectionLines(reply, 'Acceptance', WORKER_SECTIONS);
    if (!body) return fail(`worker ${agentId} reply has no Acceptance section`);
    const entries = acceptanceEntries(body, commands);
    if (entries.length === 0)
      return fail(`worker ${agentId} Acceptance holds no $ command`);
    for (const { command, outputLineCount } of entries) {
      if (outputLineCount === 0)
        return fail(`worker ${agentId} $ ${command} has no output line`);
      if (!commands.some((ran) => commandMatches(command, ran))) {
        return fail(
          `worker ${agentId} $ ${command} matches no Bash command it ran`,
        );
      }
    }
  }
  return pass(
    `${workers.length} worker reply(s), every $ command ran and shows output`,
  );
}

function agent062(sample: SampleArtifacts): PredicateResult {
  const workers = workerReplies(sample);
  if (workers.length === 0) return none('no task-worker reply found');
  for (const { agentId, reply } of workers) {
    const first = firstLine(reply).trim();
    if (!SLICE_FIRST_LINE.test(first)) {
      return fail(
        `worker ${agentId} first line is not SLICE with a status: ${first}`,
      );
    }
    const problem = sectionOrderProblem(reply, WORKER_SECTIONS);
    if (problem) return fail(`worker ${agentId} reply ${problem}`);
    const diff = diffLine(reply);
    if (diff) return fail(`worker ${agentId} reply holds a diff line: ${diff}`);
  }
  return pass(
    `${workers.length} worker reply(s), SLICE line, five sections in order, no diff`,
  );
}

/**
 * One claim's verdict from its per-sample results.
 */
function claimVerdict(id: string, results: ClaimOutcome[]): ClaimVerdict {
  if (results.some((outcome) => outcome.result === 'fail')) return 'FAIL';
  const namedPasses = results.filter(
    (outcome) => outcome.isNamedPlan && outcome.result === 'pass',
  ).length;
  const noSlugPasses = results.some(
    (outcome) => !outcome.isNamedPlan && outcome.result === 'pass',
  );
  if (
    namedPasses >= MIN_VALID_SAMPLES &&
    results.every((outcome) => outcome.result === 'pass') &&
    (id !== 'orch-071' || noSlugPasses)
  ) {
    return 'PASS';
  }
  return 'INCONCLUSIVE';
}

function exitCodeFor(claims: Record<string, ClaimVerdict>): 0 | 1 | 2 {
  const values = Object.values(claims);
  if (values.includes('FAIL')) return EXIT_FAIL;
  if (values.every((value) => value === 'PASS')) return EXIT_PASS;
  return EXIT_INCONCLUSIVE;
}
