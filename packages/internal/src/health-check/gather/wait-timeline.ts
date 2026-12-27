#!/usr/bin/env node
/**
 * Prints one row per wait in a session's transcripts: session, waiter, awaited event, start, end,
 * seconds, discounted seconds, other-work, and charge.
 *
 * Usage: node wait-timeline.ts [--sessions <sessions.txt>] [--min-seconds <n>] [--json <out>] [<main.jsonl>...]
 *
 * Each positional path is a main transcript `<dir>/<session>.jsonl`. The script also reads every
 * subagent transcript under `<dir>/<session>/subagents/`, workflows included. `--sessions` reads
 * the paths from a baseline `sessions.txt`, the first tab-separated field of each line that is not
 * a `#` comment, and keeps the main transcripts. `--min-seconds` drops waits shorter than n
 * seconds, 30 by default. `--json` also writes
 * `{ "schema": "wait-timeline@4", "waits": [{ "session", "waiter", "awaited", "start", "end", "seconds", "discountedSeconds", "otherWork", "endedBy", "charge" }] }`.
 * Rows are sorted by session, then start.
 *
 * Definitions. A party is one transcript, `main` or a subagent named by its agent id. Its own
 * activity is an assistant record, a tool_result record, or a `stop_hook_summary` or
 * `turn_duration` system record. A compaction record, as `compaction.ts` defines it, is neither
 * activity nor input. An input is a user record that carries no tool_result: a human
 * prompt, a task notification, a peer message or hand-back, or a coordinator message. A meta user
 * record with no `origin` rides along with the input it follows and never counts on its own.
 *
 * A wait is one of two intervals. An idle wait runs from a party's last activity, with no
 * foreground tool call outstanding, to the input that wakes it, which is the last input before
 * its next assistant record. A blocking wait runs from a foreground tool call to its tool_result
 * when the call is `AskUserQuestion`, an `Agent` call without `run_in_background`, or a Bash
 * command that is a keepalive command as `keepalive.ts` defines it. A party that never wakes again has no row, because no end
 * is recorded.
 *
 * The awaited event is a short label for what the waiter was blocked on. It equals the event that
 * ended the wait, kept in the JSON as `endedBy`, with one exception. When the wait ended on the
 * waiter's own timer, a `keepalive` or a `sleep`, and the waiter was still owed something at that
 * moment, the awaited event is the owed item instead. Owed items are checked in this order: an
 * agent that reported and that the waiter later sends a message to is owed `finished <agent>`, a
 * background agent spawned or resumed with no report since is owed `report <agent>`, and a
 * background command that is not a keepalive and has not completed is owed `background <task>`.
 * A message to `main` resumes no agent, since `main` is a party that is never owed a report by
 * anyone, so it adds no owed item. The timer label stays only when nothing was owed. The labels:
 * - `report <agent>`: a hand-back, or the result of a foreground `Agent` call.
 * - `finished <agent>`: a task notification saying the agent finished.
 * - `interim <agent>`: a task notification saying the agent waits on its own background work.
 * - `keepalive <task>`: a background command that is a keepalive command as `keepalive.ts` defines it completed.
 * - `background <task>`: any other background command completed or failed.
 * - `workflow <task>`: a dynamic workflow completed.
 * - `notice <task>`: a task notification of any other kind.
 * - `message <agent>`: a peer message that is not a hand-back.
 * - `coordinator`: a message from the party that spawned this subagent, its brief included.
 * - `user`: a human prompt to main, the answer to `AskUserQuestion`, or an `artifact-auto-react`
 *   task notification, which a comment on an artifact causes.
 * - `sleep`: a foreground keepalive command returned.
 * - `harness`: an input with no origin that only the harness writes, such as a hand-back nudge.
 *
 * Other-work is `yes` when an actionable input reached the waiter inside the wait, at least
 * OTHER_WORK_SLACK_SECONDS before it ended, and was not the input that ended it. That input was
 * an unblocked item the waiter could have handled. Actionable inputs are reports, user and
 * coordinator messages, peer messages, background and workflow completions, and a `finished`
 * notice for an agent the waiter later sent a message to, with no new report from that agent in
 * between. Interim notices, keepalive completions, and harness nudges are not actionable. Every
 * other wait is `no`.
 *
 * `seconds` is the raw span. `discountedSeconds` is that span minus the time a suspended host is
 * read to have added, never below 0, and equal to `seconds` with no such time. A wait ended as
 * `sleep` drops the time its command ran past the limit `suspension.ts` gives. A wait ended as
 * `keepalive <task>` drops the time from launch to notification past the command's keepalive cap.
 * No other wait is discounted. `--min-seconds` filters on `seconds`.
 *
 * Charge is `runtime` when `endedBy` is an `interim` label, since those seconds are the awaited
 * worker's own runtime, and `wait` otherwise.
 *
 * Exit codes: 0 printed, 2 bad usage. Reads transcripts only, writes `--json` only. Node builtins
 * and the sibling `compaction.ts`, `keepalive.ts`, and `suspension.ts` only.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isCompactionRecord } from './compaction.ts';
import { isKeepaliveCommand, computeKeepaliveCapSeconds } from './keepalive.ts';
import { computeForegroundLimitSeconds } from './suspension.ts';

const SCHEMA_VERSION = 'wait-timeline@4';
const DEFAULT_MIN_SECONDS = 30;
const OTHER_WORK_SLACK_SECONDS = 5;
/**
 * A human prompt counts as re-sent when the next human prompt, compared after lowercasing and
 * collapsing whitespace, is identical, or both are at least EDIT_PREFIX_CHARS long and share that
 * prefix. A shorter prompt matches only exactly. Two prompts that diverge sooner are separate work.
 */
const EDIT_PREFIX_CHARS = 20;
const MILLISECONDS_PER_SECOND = 1000;
const MILLISECONDS_PER_TENTH = 100;
const TENTHS_PER_SECOND = 10;
const EXIT_USAGE = 2;
const INTERIM_PREFIX = 'interim ';
const TURN_ENDING_TOOL = 'SubagentHandback';
const ACTIVITY_SUBTYPES: ReadonlySet<string> = new Set([
  'stop_hook_summary',
  'turn_duration',
]);
const NOT_ACTIONABLE: ReadonlySet<string> = new Set([
  'interim',
  'keepalive',
  'harness',
  'notice',
]);
const MAIN_PARTY = 'main';
const TIMER = Object.freeze({ sleep: 'sleep', keepalive: 'keepalive' });
const OWED_STATE = Object.freeze({
  running: 'running',
  reported: 'reported',
} satisfies Record<OwedState, OwedState>);
const USAGE =
  'usage: node wait-timeline.ts [--sessions <sessions.txt>] [--min-seconds <n>] [--json <out>] [<main.jsonl>...]';

interface ToolInput {
  command?: unknown;
  timeout?: unknown;
  to?: string;
  run_in_background?: unknown;
}

interface ContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: ToolInput;
  tool_use_id?: string;
}

interface Origin {
  kind?: string;
  handback?: boolean;
  from?: string;
}

interface ToolUseResult {
  backgroundTaskId?: string;
  agentId?: string;
  isAsync?: boolean;
}

interface TranscriptRecord {
  type?: string;
  subtype?: string;
  timestamp?: unknown;
  isMeta?: boolean;
  origin?: Origin;
  parentUuid?: string;
  message?: { content?: string | ContentBlock[] };
  toolUseResult?: ToolUseResult;
}

interface TimedRecord extends TranscriptRecord {
  timestamp: string;
}

interface ClassifiedInput {
  kind: string;
  subject: string | null;
  isArtifactReaction?: boolean;
}

interface WaitInput extends ClassifiedInput {
  at: number;
  record: TimedRecord;
  assistantCount: number;
  isResent?: boolean;
}

interface Send {
  at: number;
  to: string;
}

interface OutstandingCall {
  at: number;
  block: ContentBlock;
}

interface Wait {
  session: string;
  waiter: string;
  awaited: string;
  start: string;
  end: string;
  seconds: number;
  discountedSeconds: number;
  otherWork: 'yes' | 'no';
  endedBy: string;
  charge: 'runtime' | 'wait';
}

interface Options {
  sessions: string | null;
  minSeconds: number;
  json: string | null;
  mains: string[];
}

type OwedState = 'running' | 'reported';
type MessageOwedCheck = (agentId: string | null, after: number) => boolean;
type Emit = (
  start: number,
  end: number,
  endedBy: string,
  pending: WaitInput[],
  waking: WaitInput | null,
  suspendedMilliseconds: number,
) => void;

/** A background command's start, which its completion notification is measured from. */
interface Launch {
  at: number;
  command: string;
}

interface OwedTracker {
  started: (
    block: ContentBlock,
    toolUseResult: ToolUseResult | undefined,
  ) => void;
  resumed: (agentId: string) => void;
  heard: (input: WaitInput) => void;
  firstAt: (end: number) => string | null;
}

function usageError(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(EXIT_USAGE);
}

function mainsFromSessionsFile(path: string): string[] {
  const mains: string[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const transcript = line.split('\t')[0]!;
    if (transcript.endsWith('.jsonl') && !transcript.includes('/subagents/'))
      mains.push(transcript);
  }
  return mains;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    sessions: null,
    minSeconds: DEFAULT_MIN_SECONDS,
    json: null,
    mains: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--sessions' || arg === '--min-seconds' || arg === '--json') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--'))
        usageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--sessions') options.sessions = value;
      else if (arg === '--json') options.json = value;
      else {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds < 0)
          usageError(`--min-seconds takes a number, got ${value}`);
        options.minSeconds = seconds;
      }
    } else if (arg.startsWith('--')) {
      usageError(`unknown flag ${arg}`);
    } else {
      options.mains.push(arg);
    }
  }
  if (options.sessions)
    options.mains.push(...mainsFromSessionsFile(options.sessions));
  if (options.mains.length === 0) usageError('no main transcript given');
  return options;
}

function isTranscriptRecord(value: unknown): value is TranscriptRecord {
  return typeof value === 'object' && value !== null;
}

function isTimed(record: TranscriptRecord): record is TimedRecord {
  return typeof record.timestamp === 'string';
}

function readRecords(path: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isTranscriptRecord(parsed)) records.push(parsed);
    } catch {
      // A torn last line from a live session is skipped.
    }
  }
  return records;
}

function subagentTranscripts(mainPath: string): string[] {
  const root = join(
    dirname(mainPath),
    basename(mainPath, '.jsonl'),
    'subagents',
  );
  const found: string[] = [];
  function walk(dir: string): void {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/^agent-.+\.jsonl$/.test(entry.name)) found.push(path);
    }
  }
  walk(root);
  return found.sort();
}

function contentBlocks(record: TranscriptRecord): ContentBlock[] {
  const content = record.message?.content;
  return Array.isArray(content) ? content : [];
}

function contentText(record: TranscriptRecord): string {
  const content = record.message?.content;
  if (typeof content === 'string') return content;
  return contentBlocks(record)
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('');
}

function isToolResult(record: TranscriptRecord): boolean {
  return contentBlocks(record).some((block) => block.type === 'tool_result');
}

function tagContent(text: string, name: string): string | null {
  // Lazy and not `[^<]*`: an agent description inside `<summary>` may itself hold a `<`.
  const match = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match?.[1]?.trim() ?? null;
}

/**
 * Classifies one input record as `{ kind, subject, actionable }`, or null for a meta record with
 * no origin, which rides along with the input before it. `commands` maps a tool_use id and a
 * background task id to the Bash command that started it.
 */
function classifyInput(
  record: TranscriptRecord,
  isMain: boolean,
  commands: Map<string, string>,
): ClassifiedInput | null {
  const origin = record.origin;
  if (!origin) {
    if (record.isMeta) return null;
    const text = contentText(record);
    if (/^\[handback-[a-z-]+\]/.test(text))
      return { kind: 'harness', subject: null };
    return { kind: isMain ? 'user' : 'coordinator', subject: null };
  }
  if (origin.kind === 'human') return { kind: 'user', subject: null };
  if (origin.kind === 'coordinator')
    return { kind: 'coordinator', subject: null };
  if (origin.kind === 'peer') {
    return {
      kind: origin.handback ? 'report' : 'message',
      subject: origin.from ?? null,
    };
  }
  if (origin.kind === 'task-notification') {
    const text = contentText(record);
    if (tagContent(text, 'task-type') === 'artifact-auto-react')
      return { kind: 'user', subject: null, isArtifactReaction: true };
    const taskId = tagContent(text, 'task-id');
    const summary = tagContent(text, 'summary') ?? '';
    if (/^Agent .* finished$/.test(summary))
      return { kind: 'finished', subject: taskId };
    if (/^Agent .* waiting on its own background work$/.test(summary)) {
      return { kind: 'interim', subject: taskId };
    }
    if (/^Background command /.test(summary)) {
      function lookup(key: string | null): string | undefined {
        return key === null ? undefined : commands.get(key);
      }
      const command = lookup(tagContent(text, 'tool-use-id')) ?? lookup(taskId);
      const kind =
        command !== undefined && isKeepaliveCommand(command)
          ? TIMER.keepalive
          : 'background';
      return { kind, subject: taskId };
    }
    if (/^Dynamic workflow /.test(summary))
      return { kind: 'workflow', subject: taskId };
    return { kind: 'notice', subject: taskId };
  }
  return { kind: 'harness', subject: null };
}

function label(input: ClassifiedInput): string {
  return input.subject ? `${input.kind} ${input.subject}` : input.kind;
}

function roundToTenths(milliseconds: number): number {
  return Math.round(milliseconds / MILLISECONDS_PER_TENTH) / TENTHS_PER_SECOND;
}

/**
 * Indexes the commands behind background task ids, and the SendMessage calls that show a
 * `finished` notice was owed a message.
 */
function indexCommandsAndSends(timed: TimedRecord[]): {
  commands: Map<string, string>;
  launches: Map<string, Launch>;
  sends: Send[];
} {
  const commands = new Map<string, string>();
  const startedAt = new Map<string, number>();
  const launches = new Map<string, Launch>();
  const sends: Send[] = [];
  for (const record of timed) {
    for (const block of contentBlocks(record)) {
      if (record.type === 'assistant' && block.type === 'tool_use') {
        if (block.name === 'Bash' && block.id !== undefined) {
          commands.set(block.id, String(block.input?.command ?? ''));
          startedAt.set(block.id, Date.parse(record.timestamp));
        }
        if (block.name === 'SendMessage' && block.input?.to) {
          sends.push({ at: Date.parse(record.timestamp), to: block.input.to });
        }
      }
    }
    const taskId = record.toolUseResult?.backgroundTaskId;
    if (taskId) {
      const result = contentBlocks(record).find(
        (block) => block.type === 'tool_result',
      );
      const command =
        result?.tool_use_id === undefined
          ? undefined
          : commands.get(result.tool_use_id);
      if (command !== undefined) {
        commands.set(taskId, command);
        // `command` was found by the result's tool_use id, whose start was set beside it.
        launches.set(taskId, {
          at: startedAt.get(result!.tool_use_id!)!,
          command,
        });
      }
    }
  }
  return { commands, launches, sends };
}

function collectInputs(
  timed: TimedRecord[],
  isMain: boolean,
  commands: Map<string, string>,
): WaitInput[] {
  const inputs: WaitInput[] = [];
  let assistantCount = 0;
  for (const record of timed) {
    if (record.type === 'assistant') assistantCount++;
    if (record.type !== 'user' || isToolResult(record)) continue;
    if (isCompactionRecord(record)) continue;
    const input = classifyInput(record, isMain, commands);
    if (input)
      inputs.push({
        ...input,
        at: Date.parse(record.timestamp),
        record,
        assistantCount,
      });
  }
  markResentPrompts(inputs);
  return inputs;
}

function normalizePrompt(record: TranscriptRecord): string {
  return contentText(record).toLowerCase().replace(/\s+/g, ' ').trim();
}

function isResend(earlier: string, later: string): boolean {
  if (earlier.length === 0 || later.length === 0) return false;
  if (earlier === later) return true;
  const shorter = Math.min(earlier.length, later.length);
  if (shorter < EDIT_PREFIX_CHARS) return false;
  return (
    earlier.slice(0, EDIT_PREFIX_CHARS) === later.slice(0, EDIT_PREFIX_CHARS)
  );
}

/**
 * The later prompt replaces the earlier one when it branches from the same parent record, or
 * when no assistant record lies between them, so the earlier one was never answered.
 */
function replacesUnanswered(earlier: WaitInput, later: WaitInput): boolean {
  const parent = earlier.record.parentUuid;
  if (parent !== undefined && parent === later.record.parentUuid) return true;
  return earlier.assistantCount === later.assistantCount;
}

/**
 * Sets `isResent` on each typed `user` input that the next one repeats or edits. Artifact
 * reactions share one fixed text, so they are not compared.
 */
function markResentPrompts(inputs: WaitInput[]): void {
  const prompts = inputs.filter(
    (input) => input.kind === 'user' && !input.isArtifactReaction,
  );
  for (let index = 0; index + 1 < prompts.length; index++) {
    const earlier = prompts[index]!;
    const later = prompts[index + 1]!;
    if (
      replacesUnanswered(earlier, later) &&
      isResend(normalizePrompt(earlier.record), normalizePrompt(later.record))
    )
      earlier.isResent = true;
  }
}

/**
 * A `finished` notice for an agent owes the waiter a message when the waiter later sends that
 * agent one, with no new report from it in between.
 */
function makeMessageOwedCheck(
  sends: Send[],
  inputs: WaitInput[],
): MessageOwedCheck {
  return (agentId, after) => {
    for (const send of sends) {
      if (send.to !== agentId || send.at <= after) continue;
      let hasReportBetween = false;
      for (const other of inputs) {
        if (
          other.kind === 'report' &&
          other.subject === agentId &&
          other.at > after &&
          other.at < send.at
        ) {
          hasReportBetween = true;
          break;
        }
      }
      if (!hasReportBetween) return true;
    }
    return false;
  };
}

function makeActionableCheck(
  isMessageOwed: MessageOwedCheck,
): (input: WaitInput) => boolean {
  return (input) => {
    if (input.isResent) return false;
    if (input.kind === 'finished')
      return isMessageOwed(input.subject, input.at);
    return !NOT_ACTIONABLE.has(input.kind);
  };
}

function makeEmitter({
  waits,
  session,
  waiter,
  owed,
  isActionable,
}: {
  waits: Wait[];
  session: string;
  waiter: string;
  owed: OwedTracker;
  isActionable: (input: WaitInput) => boolean;
}): Emit {
  return (start, end, endedBy, pending, waking, suspendedMilliseconds) => {
    if (end < start) return;
    const hasOtherWork = pending.some(
      (input) =>
        input !== waking &&
        input.at >= start &&
        input.at <= end - OTHER_WORK_SLACK_SECONDS * MILLISECONDS_PER_SECOND &&
        isActionable(input),
    );
    const isOwnTimer =
      endedBy === TIMER.sleep || endedBy.startsWith(`${TIMER.keepalive} `);
    waits.push({
      session,
      waiter,
      awaited: (isOwnTimer && owed.firstAt(end)) || endedBy,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      seconds: roundToTenths(end - start),
      discountedSeconds: roundToTenths(
        Math.max(0, end - start - suspendedMilliseconds),
      ),
      otherWork: hasOtherWork ? 'yes' : 'no',
      endedBy,
      charge: endedBy.startsWith(INTERIM_PREFIX) ? 'runtime' : 'wait',
    });
  };
}

/** Registers each tool call of an assistant record as outstanding. */
function recordToolUses(
  record: TranscriptRecord,
  at: number,
  outstanding: Map<string | undefined, OutstandingCall>,
  owed: OwedTracker,
): void {
  for (const block of contentBlocks(record)) {
    if (block.type !== 'tool_use') continue;
    outstanding.set(block.id, { at, block });
    if (block.name === 'SendMessage' && block.input?.to)
      owed.resumed(block.input.to);
  }
}

/**
 * Closes the outstanding calls a tool-result record answers, emitting a wait for each blocking one.
 * @returns Whether one of them was the turn-ending tool.
 */
function settleToolResults(
  record: TranscriptRecord,
  at: number,
  outstanding: Map<string | undefined, OutstandingCall>,
  owed: OwedTracker,
  emit: Emit,
  pending: WaitInput[],
): boolean {
  let endsTurn = false;
  for (const block of contentBlocks(record)) {
    if (block.type !== 'tool_result') continue;
    const call = outstanding.get(block.tool_use_id);
    if (!call) continue;
    outstanding.delete(block.tool_use_id);
    if (call.block.name === TURN_ENDING_TOOL) endsTurn = true;
    owed.started(call.block, record.toolUseResult);
    const endedBy = blockingLabel(call.block, record);
    if (!endedBy) continue;
    const suspendedMilliseconds =
      endedBy === TIMER.sleep
        ? computeMillisecondsPast(
            at - call.at,
            computeForegroundLimitSeconds({
              command: call.block.input?.command,
              timeout: call.block.input?.timeout,
              toolUseResult: record.toolUseResult,
            }),
          )
        : 0;
    emit(call.at, at, endedBy, pending, null, suspendedMilliseconds);
  }
  return endsTurn;
}

/** The part of a span that lies past `limitSeconds`, 0 when there is no limit. */
function computeMillisecondsPast(
  spanMilliseconds: number,
  limitSeconds: number | undefined,
): number {
  if (limitSeconds === undefined) return 0;
  return Math.max(0, spanMilliseconds - limitSeconds * MILLISECONDS_PER_SECOND);
}

/** Emits the wait that ended when the assistant answered the inputs queued since the last activity. */
function emitWakingWait(
  lastActivity: number | null,
  pending: WaitInput[],
  emit: Emit,
  launches: ReadonlyMap<string, Launch>,
): void {
  if (pending.length === 0 || lastActivity === null) return;
  const waking = pending[pending.length - 1]!;
  const launch =
    waking.kind === TIMER.keepalive && waking.subject !== null
      ? launches.get(waking.subject)
      : undefined;
  const suspendedMilliseconds = launch
    ? computeMillisecondsPast(
        waking.at - launch.at,
        computeKeepaliveCapSeconds(launch.command),
      )
    : 0;
  emit(
    lastActivity,
    waking.at,
    label(waking),
    pending,
    waking,
    suspendedMilliseconds,
  );
}

function isActivitySystemRecord(record: TimedRecord): boolean {
  return (
    record.type === 'system' &&
    record.subtype !== undefined &&
    ACTIVITY_SUBTYPES.has(record.subtype)
  );
}

/**
 * Walks the party's records in file order and emits each wait it finds.
 */
function walkRecords(
  timed: TimedRecord[],
  inputs: WaitInput[],
  owed: OwedTracker,
  emit: Emit,
  launches: ReadonlyMap<string, Launch>,
): void {
  const outstanding = new Map<string | undefined, OutstandingCall>();
  const inputByRecord = new Map(inputs.map((input) => [input.record, input]));
  let lastActivity: number | null = null;
  let pending: WaitInput[] = [];
  for (const record of timed) {
    const at = Date.parse(record.timestamp);
    if (Number.isNaN(at) || isCompactionRecord(record)) continue;
    if (record.type === 'assistant') {
      if (outstanding.size === 0) {
        emitWakingWait(lastActivity, pending, emit, launches);
      }
      recordToolUses(record, at, outstanding, owed);
      lastActivity = at;
      pending = [];
    } else if (record.type === 'user' && isToolResult(record)) {
      const endsTurn = settleToolResults(
        record,
        at,
        outstanding,
        owed,
        emit,
        pending,
      );
      lastActivity = endsTurn ? at : null;
      pending = [];
    } else if (record.type === 'user') {
      const input = inputByRecord.get(record);
      if (input) {
        pending.push(input);
        owed.heard(input);
      }
    } else if (isActivitySystemRecord(record)) {
      lastActivity = at;
    }
  }
}

/**
 * Reads one transcript and returns its waits, before the `--min-seconds` filter.
 */
function waitsOf(
  records: TranscriptRecord[],
  session: string,
  waiter: string,
): Wait[] {
  const timed = records.filter(isTimed);
  const { commands, launches, sends } = indexCommandsAndSends(timed);
  const inputs = collectInputs(timed, waiter === MAIN_PARTY, commands);
  const isMessageOwed = makeMessageOwedCheck(sends, inputs);
  const owed = createOwedTracker(isMessageOwed);
  const waits: Wait[] = [];
  const emit = makeEmitter({
    waits,
    session,
    waiter,
    owed,
    isActionable: makeActionableCheck(isMessageOwed),
  });
  walkRecords(timed, inputs, owed, emit, launches);
  return waits;
}

/**
 * Tracks what a party is owed as its records are walked: background agents it spawned or resumed
 * that have not reported, agents that reported and will be sent a message once they finish, and
 * background commands other than keepalives that have not completed. `isMessageOwed(agentId, at)`
 * says whether the party sends that agent a message after `at`.
 */
function createOwedTracker(isMessageOwed: MessageOwedCheck): OwedTracker {
  const agents = new Map<string, OwedState>();
  const commands = new Set<string>();
  return {
    started: (block, toolUseResult) => {
      if (block.name === 'Agent' && toolUseResult?.agentId) {
        if (toolUseResult.isAsync || block.input?.run_in_background) {
          agents.set(toolUseResult.agentId, OWED_STATE.running);
        }
      }
      const taskId = toolUseResult?.backgroundTaskId;
      if (
        block.name === 'Bash' &&
        taskId &&
        !(
          block.input?.run_in_background &&
          isKeepaliveCommand(String(block.input?.command ?? ''))
        )
      ) {
        commands.add(taskId);
      }
    },
    resumed: (agentId) => {
      if (agentId === MAIN_PARTY) return;
      agents.set(agentId, OWED_STATE.running);
    },
    heard: (input) => {
      const { subject } = input;
      if (subject === null) return;
      if (input.kind === 'report') agents.set(subject, OWED_STATE.reported);
      if (input.kind === 'finished') agents.delete(subject);
      if (input.kind === 'background' || input.kind === TIMER.keepalive)
        commands.delete(subject);
    },
    /** The label of the first item owed at `end`, a `finished` before a `report` before a command. */
    firstAt: (end) => {
      for (const [agentId, state] of agents) {
        if (state === OWED_STATE.reported && isMessageOwed(agentId, end))
          return `finished ${agentId}`;
      }
      for (const [agentId, state] of agents) {
        if (state === OWED_STATE.running) return `report ${agentId}`;
      }
      for (const taskId of commands) return `background ${taskId}`;
      return null;
    },
  };
}

/**
 * The awaited label of a foreground tool call that blocks on something outside the party, or
 * null for a call that is the party's own work.
 */
function blockingLabel(
  block: ContentBlock,
  resultRecord: TranscriptRecord,
): string | null {
  if (block.name === 'AskUserQuestion') return 'user';
  if (block.name === 'Agent' && !block.input?.run_in_background) {
    const agentId = resultRecord.toolUseResult?.agentId;
    if (resultRecord.toolUseResult?.isAsync) return null;
    return agentId ? `report ${agentId}` : 'report';
  }
  if (block.name === 'Bash' && !block.input?.run_in_background) {
    if (isKeepaliveCommand(String(block.input?.command ?? '')))
      return TIMER.sleep;
  }
  return null;
}

function collectWaits(options: Options): Wait[] {
  const waits: Wait[] = [];
  for (const mainPath of options.mains) {
    if (!existsSync(mainPath)) {
      console.error(`missing transcript: ${mainPath}`);
      continue;
    }
    const session = basename(mainPath, '.jsonl');
    waits.push(...waitsOf(readRecords(mainPath), session, MAIN_PARTY));
    for (const path of subagentTranscripts(mainPath)) {
      const waiter = basename(path, '.jsonl').replace(/^agent-/, '');
      waits.push(...waitsOf(readRecords(path), session, waiter));
    }
  }
  return waits
    .filter((wait) => wait.seconds >= options.minSeconds)
    .sort((a, b) =>
      a.session === b.session
        ? a.start.localeCompare(b.start)
        : a.session.localeCompare(b.session),
    );
}

function formatTable(waits: Wait[]): string {
  const header = [
    'session',
    'waiter',
    'awaited',
    'start',
    'end',
    'seconds',
    'discounted',
    'other-work',
    'charge',
  ];
  const rows = waits.map((wait) => [
    wait.session,
    wait.waiter,
    wait.awaited,
    wait.start,
    wait.end,
    wait.seconds.toFixed(1),
    wait.discountedSeconds.toFixed(1),
    wait.otherWork,
    wait.charge,
  ]);
  const widths: number[] = [];
  for (const [column, name] of header.entries()) {
    const cellLengths: number[] = [];
    for (const row of rows) cellLengths.push(row[column]!.length);
    widths.push(Math.max(name.length, ...cellLengths));
  }
  function format(row: string[]): string {
    return row
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join('  ')
      .trimEnd();
  }
  return [format(header), ...rows.map(format)].join('\n');
}

function writeJson(path: string, waits: Wait[]): void {
  writeFileSync(
    path,
    `${JSON.stringify({ schema: SCHEMA_VERSION, waits }, null, 2)}\n`,
  );
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const waits = collectWaits(options);
  console.log(formatTable(waits));
  if (options.json) writeJson(options.json, waits);
}

main();
