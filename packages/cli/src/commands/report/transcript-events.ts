import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { createBashCallCollector, type SessionBashCall } from './bash-wall.js';
import {
  createSubagentRecordCollector,
  type SubagentMeta,
  type SubagentRecord,
} from './subagent-records.js';

/** Case-sensitive substrings that mark a zsh error in a Bash result. */
export const ZSH_SIGNATURES = [
  'no matches found',
  'no such file or directory',
  'command not found',
  'bad math expression',
  'zsh: unquoted',
] as const;

// A signature the Bash guard's refusal text also holds counts only in the form zsh prints.
const ZSH_OWN_FORMS: Partial<Record<(typeof ZSH_SIGNATURES)[number], RegExp>> =
  { 'no matches found': /no matches found: \S/ };

/** Claude Code stamped subagent transcripts with placeholder token usage before this release. */
export const REAL_SUBAGENT_USAGE_FROM = '2.1.307';

/** Stored head of a Bash command. Similarity and denial rendering compare heads only. */
const COMMAND_PREVIEW_LENGTH = 200;

// How a user-typed slash command appears inside a user message.
const commandNamePattern = /<command-name>\/([a-z0-9-]+)<\/command-name>/g;

// How the harness encodes a user's permission denial and an interrupt inside a tool_result.
const DENIAL_PREFIX = "The user doesn't want to proceed with this tool use";
const INTERRUPT_PREFIX = '[Request interrupted by user';
const realSubagentUsageFromParts =
  REAL_SUBAGENT_USAGE_FROM.split('.').map(Number);

/** The entrypoint Claude Code stamps on every record of a headless `claude -p` run. */
const HEADLESS_ENTRYPOINT = 'sdk-cli';

const KIT_VERSION_PATTERN = /^\[houserules\] kit (\S+)\s*$/m;

const RESIDENT_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
  'prompt_snapshot',
  'instructions',
  'skill_listing',
  'agent_listing_delta',
  'output_style_instructions',
  'nested_memory',
]);

const UNNAMED_NESTED_FILE = '(unnamed)';

const HOOK_ERROR_PATTERN = /^PreToolUse:(\w+) hook error: ?/;
// On an exit-2 refusal the harness echoes the hook command in brackets before the stderr, and
// the wrapper's own fallback text sits inside that command, so only the text after this marker
// is the stderr. A JSON deny's reason follows the label with no command.
const HOOK_COMMAND_START = '[';
const HOOK_COMMAND_END = ']: ';

/** One hook attachment. Attachments exist only when the hook emitted output. */
export interface HookFire {
  hookName: string;
  stderr: string;
  content: string;
  /** Tool_use count the session had seen at this fire, anchoring one with no toolUseID. */
  afterToolUseCount: number;
  exitCode?: number | undefined;
  durationMs?: number | undefined;
  toolUseID?: string | undefined;
}

/** A PreToolUse refusal the harness recorded as an error tool_result rather than an attachment. */
export interface HookOutcome {
  tool: string;
  /** The hook's stderr, with the echoed hook command stripped. */
  stderr: string;
  isSubagent: boolean;
  toolUseId?: string | undefined;
}

/** One main-chain API response, counted once on the same basis as the token totals. */
export interface MainRequest {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The 1-hour TTL part of `cacheWrite`, from `usage.cache_creation.ephemeral_1h_input_tokens`. */
  cacheWrite1h: number;
  ts?: number | undefined;
  model?: string | undefined;
}

export interface SessionEvents {
  hookFires: HookFire[];
  hookOutcomes: HookOutcome[];
  toolUses: ToolUse[];
  toolUseIndexById: Map<string, number>;
  toolResults: ToolResultMeta[];
  commandFires: CommandFire[];
  /** Interrupts that landed as text blocks in a user message rather than tool_results. */
  interrupts: number;
  stopHookSummaries: StopHookSummary[];
  /** Main-chain responses in transcript order. Folded subagent transcripts add none. */
  mainRequests: MainRequest[];
}

/** Token counts for one slice of a session, split by transcript origin or by model. */
export interface UsageSlice {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * The 1-hour TTL part of `cacheWrite`. Absent in a document exported before the field
   * existed, which reads as 0, so every write prices at the 5-minute rate there.
   */
  cacheWrite1h?: number;
}

/** Token telemetry for one transcript file, the shape the token section renders. */
export interface FileUsage {
  file: string;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  toolResults: number;
  models: Set<string>;
  sidechainTurns: number;
  skippedLines: number;
  /** Subagent records left out of the token counts: Claude Code before 2.1.307 wrote placeholder usage. */
  excludedPlaceholderRecords: number;
  /** The same counts split by origin: the main conversation against its folded subagents. */
  byOrigin: { main: UsageSlice; subagent: UsageSlice };
  /** The same counts keyed by model id, so a nested run shows its sonnet share. */
  byModel: Map<string, UsageSlice>;
  /** The 1-hour TTL part of `cacheWrite`. Absent in a document exported before the field existed. */
  cacheWrite1h?: number;
  /** Earliest and latest timestamped record in this session, folded subagents included, epoch ms. */
  firstTs?: number;
  lastTs?: number;
}

export interface Corpus {
  slugs: string[];
  files: FileUsage[];
  unreadableFiles: { file: string; message: string }[];
  missingDirs: string[];
  lines: number;
  skippedLines: number;
  /** Session files left out because they predate {@link CorpusOptions.since}. */
  skippedBySince: number;
  sessions: Map<string, SessionEvents>;
  seenCommandUuids: Set<string>;
  /** Keyed by session id. Start-of-session fields take the first attachment seen. */
  residentCaptures: Map<string, ResidentCapture>;
  /** Keyed by session id. The first `[houserules] kit <version>` line a SessionStart hook printed. */
  kitVersions: Map<string, string>;
  /** Keyed by session id. The first `entrypoint` stamp seen, with no entry for a session that has none. */
  entrypoints: Map<string, string>;
  /** Every `version` stamp seen on a record, so a report can say which CLI wrote it. */
  claudeVersions: Set<string>;
  /** Every Bash call in every transcript, a subagent's under its parent session. */
  bashCalls: SessionBashCall[];
  /** One record per subagent transcript, in read order. */
  subagents: SubagentRecord[];
  /** Earliest and latest timestamped record across the corpus, epoch ms. */
  firstTs?: number;
  lastTs?: number;
}

/** Options for {@link readCorpus}. */
export interface CorpusOptions {
  /**
   * Epoch ms. A session file whose first timestamped record predates it is skipped, along
   * with its subagent transcripts. A file with no timestamps falls back to its mtime.
   */
  since?: number | undefined;
}

/** Every skill invocation: model Skill tool calls plus user-typed slash commands. */
export interface SkillFire {
  skill: string;
  sessionId: string;
  source: 'model' | 'user';
  ts?: number | undefined;
}

/** One hook inside a `stop_hook_summary` record, named as the record names it. */
interface StopHookRun {
  /** The hook's `statusMessage` when it set one, otherwise its command. Never mapped here. */
  command: string;
  durationMs?: number | undefined;
}

/**
 * One `system` record with subtype `stop_hook_summary`: every Stop hook that ran at one turn
 * end, including the quiet runs no attachment records.
 */
interface StopHookSummary {
  hooks: StopHookRun[];
  /** Entries in the record's `hookErrors`. */
  errorCount: number;
  preventedContinuation: boolean;
  isSubagent: boolean;
  /** The transcript file name the per-session token row carries as `file`. */
  file: string;
  /** The record's `version` stamp, e.g. `2.1.327`. */
  version?: string | undefined;
  /** The record's timestamp in epoch milliseconds, when it parsed. */
  ts?: number | undefined;
}

interface ToolUse {
  id: string;
  name: string;
  /** First {@link COMMAND_PREVIEW_LENGTH} chars of a Bash command, empty for other tools. */
  command: string;
  isSidechain: boolean;
  /** Set only for a model-initiated Skill tool call. */
  skill?: string | undefined;
  /** Set only for an `Artifact` tool call that names an `action` input. */
  action?: string | undefined;
  ts?: number | undefined;
}

interface ToolResultMeta {
  bytes: number;
  denied: boolean;
  interrupted: boolean;
  /** Whether the result came from a subagent transcript. */
  isSubagent: boolean;
  /** The zsh error signatures the result text holds, from {@link ZSH_SIGNATURES}. Never the text. */
  zshSignatures: string[];
  toolUseId?: string | undefined;
}

/** A slash command the user typed. It injects the skill with no Skill tool call. */
interface CommandFire {
  skill: string;
  ts?: number | undefined;
}

/**
 * The always-loaded context a session started with, read from the attachments Claude Code
 * writes at session start: the `prompt_snapshot` system prompt, the `instructions` files
 * (CLAUDE.md and auto memory), the `skill_listing`, the initial `agent_listing_delta`, and the
 * `output_style_instructions` prompt. Sizes only, never text or paths, so an export built from
 * this carries nothing to redact. `nested_memory` loads accumulate over the whole session,
 * since a nested CLAUDE.md enters context on demand rather than at start.
 */
interface ResidentCapture {
  sessionId: string;
  /** One entry per file in the first `instructions` attachment, e.g. `Project`, `AutoMem`. */
  instructionFiles: { type: string; bytes: number }[];
  nestedMemoryLoads: number;
  nestedMemoryBytes: number;
  /** The same nested loads split by transcript origin, so a subagent-heavy session shows. */
  nestedMemoryByOrigin: {
    main: { loads: number; bytes: number };
    subagent: { loads: number; bytes: number };
  };
  /** Loads and bytes per loaded file path. A load that names no path counts under `(unnamed)`. */
  nestedMemoryFiles: Map<string, { loads: number; bytes: number }>;
  ts?: number | undefined;
  /** How the session was launched, e.g. `cli` for interactive and `sdk-cli` for headless. */
  entrypoint?: string | undefined;
  systemPromptBytes?: number;
  skillListingBytes?: number;
  skillCount?: number | undefined;
  agentListingBytes?: number;
  agentCount?: number | undefined;
  outputStyleBytes?: number;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_1h_input_tokens?: number;
    ephemeral_5m_input_tokens?: number;
  };
}

interface ContentBlock {
  type?: string;
  text?: string;
  content?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  id?: string;
  name?: string;
  input?: { command?: unknown; skill?: unknown; action?: unknown };
}

interface TranscriptMessage {
  id?: string;
  role?: string;
  model?: string;
  usage?: Usage;
  content?: unknown;
}

interface HookAttachment {
  type?: string;
  hookName?: string;
  exitCode?: number;
  stderr?: string;
  content?: unknown;
  durationMs?: number;
  toolUseID?: string;
  /** Session-start attachments: `prompt_snapshot`, `instructions`, `skill_listing`, and so on. */
  systemPrompt?: unknown;
  files?: unknown;
  skillCount?: unknown;
  addedLines?: unknown;
  addedTypes?: unknown;
  isInitial?: unknown;
  style?: unknown;
  /** `nested_memory`: the file that loaded. Older transcripts put it on `content.path` instead. */
  path?: unknown;
}

/**
 * One transcript line, only the fields the reader consumes. The format is Claude Code
 * internal and unversioned, so every field is optional and read defensively.
 */
interface TranscriptRecord {
  type?: string;
  uuid?: string;
  sessionId?: string;
  timestamp?: string;
  entrypoint?: string;
  version?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  requestId?: string;
  subtype?: string;
  hookInfos?: unknown;
  hookErrors?: unknown;
  preventedContinuation?: unknown;
  attachment?: HookAttachment;
  message?: TranscriptMessage;
}

export function emptyUsageSlice(): UsageSlice {
  return {
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
  };
}

export function emptyCorpus(slugs: string[]): Corpus {
  return {
    slugs,
    files: [],
    unreadableFiles: [],
    missingDirs: [],
    lines: 0,
    skippedLines: 0,
    skippedBySince: 0,
    sessions: new Map(),
    seenCommandUuids: new Set(),
    residentCaptures: new Map(),
    kitVersions: new Map(),
    entrypoints: new Map(),
    claudeVersions: new Set(),
    bashCalls: [],
    subagents: [],
  };
}

/**
 * Reads every `.jsonl` transcript under each slug's directory into one corpus. A missing
 * directory is recorded, an unreadable file is recorded and skipped, a bad line is counted
 * and skipped. Nothing here throws on transcript content.
 */
export function readCorpus(
  projectsBase: string,
  slugs: string[],
  options: CorpusOptions = {},
): Corpus {
  const corpus = emptyCorpus(slugs);
  for (const slug of slugs) {
    const dir = join(projectsBase, slug);
    if (!existsSync(dir)) {
      corpus.missingDirs.push(dir);
      continue;
    }
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort();
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(join(dir, file), 'utf8');
        if (
          options.since !== undefined &&
          startedAt(text, join(dir, file)) < options.since
        ) {
          corpus.skippedBySince += 1;
          continue;
        }
      } catch (error) {
        corpus.unreadableFiles.push({
          file,
          message: (error as Error).message,
        });
        continue;
      }
      const usage = createFileUsage(file);
      corpus.files.push(usage);
      ingestTranscript(corpus, file, text, usage);
      // Subagent transcripts live in `<session>/subagents/*.jsonl` and carry the parent's
      // sessionId, so their tokens and skill invocations fold into the parent session row.
      const subDir = join(dir, file.replace(/\.jsonl$/, ''), 'subagents');
      if (!existsSync(subDir)) continue;
      for (const subFile of readdirSync(subDir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort()) {
        try {
          ingestTranscript(
            corpus,
            subFile,
            readFileSync(join(subDir, subFile), 'utf8'),
            usage,
            readSubagentMeta(
              join(subDir, subFile.replace(/\.jsonl$/, '.meta.json')),
            ),
          );
        } catch (error) {
          corpus.unreadableFiles.push({
            file: join(file.replace(/\.jsonl$/, ''), 'subagents', subFile),
            message: (error as Error).message,
          });
        }
      }
    }
  }
  return corpus;
}

/**
 * One pass over a transcript's lines, feeding both the per-file token aggregate and the
 * per-session event lists. Records with no sessionId fall back to the file name as the
 * session key. Pass `into` to fold a subagent transcript's tokens and events into its
 * parent session's row rather than opening a new one.
 */
export function ingestTranscript(
  corpus: Corpus,
  file: string,
  text: string,
  into?: FileUsage,
  meta: SubagentMeta = {},
): void {
  const usage = into ?? createFileUsage(file);
  if (!into) corpus.files.push(usage);
  // A subagent transcript (folded into `into`) belongs to its parent session, so a record
  // there with no sessionId falls back to the parent's id, never the agent file name.
  const fallbackSession = (into?.file ?? file).replace(/\.jsonl$/, '');
  // The main call also passes its own row as `into`, so only a different file is a subagent.
  const isSubagent = into !== undefined && into.file !== file;
  const origin = isSubagent ? 'subagent' : 'main';
  const seenResponses = new Set<string>();
  const bashCollector = createBashCallCollector({ isSubagent });
  const subagentCollector = createSubagentRecordCollector(
    fallbackSession,
    file,
    meta,
  );
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    corpus.lines += 1;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      corpus.skippedLines += 1;
      usage.skippedLines += 1;
      continue;
    }
    bashCollector.add(record);
    trackRecordStamps(record, corpus, usage);
    trackEntrypoint(record, corpus, fallbackSession);
    const counted = aggregateUsage(record, usage, origin, seenResponses);
    if (counted && !isSubagent)
      sessionOf(corpus, record.sessionId ?? fallbackSession).mainRequests.push(
        counted,
      );
    subagentCollector.add(counted, record.attachment?.type === 'nested_memory');
    extractEvents(record, fallbackSession, corpus, isSubagent, usage.file);
  }
  if (isSubagent) corpus.subagents.push(subagentCollector.finish());
  for (const call of bashCollector.finish())
    corpus.bashCalls.push({ ...call, session: fallbackSession });
}

/** Whether the session is a headless run. One with no recorded entrypoint counts as interactive. */
export function isHeadlessSession(corpus: Corpus, sessionId: string): boolean {
  return corpus.entrypoints.get(sessionId) === HEADLESS_ENTRYPOINT;
}

/** How many of the corpus's main transcripts are headless runs. */
export function countHeadlessSessions(corpus: Corpus): number {
  return corpus.files.filter((file) =>
    isHeadlessSession(corpus, file.file.replace(/\.jsonl$/, '')),
  ).length;
}

export function skillFires(corpus: Corpus, skillName?: string): SkillFire[] {
  const fires: SkillFire[] = [];
  for (const [sessionId, session] of corpus.sessions) {
    for (const use of session.toolUses)
      if (use.skill && (!skillName || use.skill === skillName))
        fires.push({
          skill: use.skill,
          ts: use.ts,
          sessionId,
          source: 'model',
        });
    for (const fire of session.commandFires)
      if (!skillName || fire.skill === skillName)
        fires.push({
          skill: fire.skill,
          ts: fire.ts,
          sessionId,
          source: 'user',
        });
  }
  return fires;
}

function readSubagentMeta(metaPath: string): SubagentMeta {
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      agentType?: unknown;
      model?: unknown;
    };
    return {
      ...(typeof parsed.agentType === 'string'
        ? { agentType: parsed.agentType }
        : {}),
      ...(typeof parsed.model === 'string' ? { model: parsed.model } : {}),
    };
  } catch {
    return {};
  }
}

function firstTimestamp(text: string): number | undefined {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      continue;
    }
    const ts = Date.parse(record.timestamp ?? '');
    if (ts) return ts;
  }
  return undefined;
}

function startedAt(text: string, path: string): number {
  return firstTimestamp(text) ?? statSync(path).mtimeMs;
}

function createFileUsage(file: string): FileUsage {
  return {
    file,
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    toolResults: 0,
    models: new Set(),
    sidechainTurns: 0,
    skippedLines: 0,
    excludedPlaceholderRecords: 0,
    byOrigin: { main: emptyUsageSlice(), subagent: emptyUsageSlice() },
    byModel: new Map(),
  };
}

/**
 * True when a record's `version` is numerically below `REAL_SUBAGENT_USAGE_FROM`. A missing
 * or unparseable stamp is not excluded, since nothing proves such a record carries placeholder usage.
 */
function isPlaceholderUsageVersion(version: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  for (const [i, floor] of realSubagentUsageFromParts.entries()) {
    const part = Number(match[i + 1]);
    if (part !== floor) return part < floor;
  }
  return false;
}

/**
 * True when the record repeats a response already counted in this file, matched on
 * `message.id` plus `requestId`. A record carrying neither is always its own response.
 */
function isRepeatedResponse(
  record: TranscriptRecord,
  seenResponses: Set<string>,
): boolean {
  const responseId = record.message?.id;
  if (responseId === undefined && record.requestId === undefined) return false;
  const key = JSON.stringify([responseId, record.requestId]);
  if (seenResponses.has(key)) return true;
  seenResponses.add(key);
  return false;
}

/**
 * Adds one record's tokens to the file row. Token aggregation matches the original report
 * command exactly, keying on type OR role, so promoting the metrics families leaves the
 * token section's numbers unchanged.
 *
 * @returns The response this record counted, or `undefined` when it counted none, so the
 * request series and the totals share one dedup decision.
 */
function aggregateUsage(
  record: TranscriptRecord,
  usage: FileUsage,
  origin: 'main' | 'subagent',
  seenResponses: Set<string>,
): MainRequest | undefined {
  const msg = record.message ?? {};
  if (record.type === 'assistant' || msg.role === 'assistant') {
    // Claude Code writes one record per content block of a response, each with a copy of the
    // same usage. A record with no usage is not a response, and a repeated id pair is a copy.
    if (!msg.usage) return undefined;
    if (isRepeatedResponse(record, seenResponses)) return undefined;
    // The turn still happened, so it counts. Only its placeholder token fields are dropped.
    const hasPlaceholderUsage =
      origin === 'subagent' && isPlaceholderUsageVersion(record.version);
    if (hasPlaceholderUsage) usage.excludedPlaceholderRecords += 1;
    usage.turns += 1;
    if (record.isSidechain) usage.sidechainTurns += 1;
    if (msg.model) usage.models.add(msg.model);
    const u: Usage = hasPlaceholderUsage ? {} : (msg.usage ?? {});
    const cacheWrite1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    usage.input += u.input_tokens ?? 0;
    usage.output += u.output_tokens ?? 0;
    usage.cacheRead += u.cache_read_input_tokens ?? 0;
    usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
    usage.cacheWrite1h = (usage.cacheWrite1h ?? 0) + cacheWrite1h;
    const slices = [usage.byOrigin[origin]];
    if (msg.model) {
      let modelSlice = usage.byModel.get(msg.model);
      if (!modelSlice) {
        modelSlice = emptyUsageSlice();
        usage.byModel.set(msg.model, modelSlice);
      }
      slices.push(modelSlice);
    }
    for (const slice of slices) {
      slice.turns += 1;
      slice.input += u.input_tokens ?? 0;
      slice.output += u.output_tokens ?? 0;
      slice.cacheRead += u.cache_read_input_tokens ?? 0;
      slice.cacheWrite += u.cache_creation_input_tokens ?? 0;
      slice.cacheWrite1h = (slice.cacheWrite1h ?? 0) + cacheWrite1h;
    }
    return {
      ts: Date.parse(record.timestamp ?? '') || undefined,
      model: msg.model,
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      cacheWrite1h,
    };
  } else if (record.type === 'user' || msg.role === 'user') {
    const content = msg.content;
    if (Array.isArray(content))
      usage.toolResults += content.filter(
        (b) => (b as ContentBlock)?.type === 'tool_result',
      ).length;
  }
  return undefined;
}

function sessionOf(corpus: Corpus, id: string): SessionEvents {
  let session = corpus.sessions.get(id);
  if (!session) {
    session = {
      hookFires: [],
      hookOutcomes: [],
      toolUses: [],
      toolUseIndexById: new Map(),
      toolResults: [],
      commandFires: [],
      interrupts: 0,
      stopHookSummaries: [],
      mainRequests: [],
    };
    corpus.sessions.set(id, session);
  }
  return session;
}

function extractEvents(
  record: TranscriptRecord,
  fallbackSession: string,
  corpus: Corpus,
  isSubagent: boolean,
  file: string,
): void {
  const sessionId = record.sessionId ?? fallbackSession;
  const session = sessionOf(corpus, sessionId);
  const attachment = record.attachment;
  if (attachment?.type && RESIDENT_ATTACHMENT_TYPES.has(attachment.type)) {
    recordResidentCapture(record, attachment, sessionId, corpus, isSubagent);
    return;
  }
  if (record.type === 'attachment' && attachment?.hookName) {
    recordKitVersion(attachment, sessionId, corpus);
    session.hookFires.push({
      hookName: attachment.hookName,
      exitCode: attachment.exitCode,
      stderr: attachment.stderr ?? '',
      content: typeof attachment.content === 'string' ? attachment.content : '',
      durationMs: attachment.durationMs,
      toolUseID: attachment.toolUseID,
      afterToolUseCount: session.toolUses.length,
    });
    return;
  }
  if (record.type === 'system' && record.subtype === 'stop_hook_summary') {
    session.stopHookSummaries.push(stopHookSummaryOf(record, isSubagent, file));
    return;
  }
  const message = record.message;
  if (record.type === 'user') scanUserCommands(record, session, corpus);
  if (record.type === 'user' && Array.isArray(message?.content)) {
    for (const block of message.content as ContentBlock[]) {
      if (block?.type === 'tool_result') {
        const parts = textParts(block.content);
        recordHookOutcome(session, block, parts.join('\n'), isSubagent);
        const zshSignatures = collectZshSignatures(parts);
        session.toolResults.push({
          toolUseId: block.tool_use_id,
          bytes: JSON.stringify(block.content ?? '').length,
          denied: parts.some((part) => part.startsWith(DENIAL_PREFIX)),
          interrupted: parts.some((part) => part.startsWith(INTERRUPT_PREFIX)),
          isSubagent,
          zshSignatures,
        });
      } else if (
        block?.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.startsWith(INTERRUPT_PREFIX)
      ) {
        // An interrupt lands as a text block in the user message, not as a tool_result.
        session.interrupts += 1;
      }
    }
    return;
  }
  if (record.type !== 'assistant' || !Array.isArray(message?.content)) return;
  for (const block of message.content as ContentBlock[]) {
    if (
      block?.type !== 'tool_use' ||
      typeof block.id !== 'string' ||
      typeof block.name !== 'string'
    )
      continue;
    const command =
      typeof block.input?.command === 'string'
        ? block.input.command.slice(0, COMMAND_PREVIEW_LENGTH)
        : '';
    session.toolUseIndexById.set(block.id, session.toolUses.length);
    session.toolUses.push({
      id: block.id,
      name: block.name,
      command,
      skill:
        block.name === 'Skill' && typeof block.input?.skill === 'string'
          ? block.input.skill
          : undefined,
      action:
        block.name === 'Artifact' && typeof block.input?.action === 'string'
          ? block.input.action
          : undefined,
      ts: Date.parse(record.timestamp ?? '') || undefined,
      isSidechain: record.isSidechain === true,
    });
  }
}

// A resumed session replays its first banner, so the first one seen stays.
function recordKitVersion(
  attachment: HookAttachment,
  sessionId: string,
  corpus: Corpus,
): void {
  if (
    !attachment.hookName?.startsWith('SessionStart') ||
    typeof attachment.content !== 'string' ||
    corpus.kitVersions.has(sessionId)
  )
    return;
  const version = KIT_VERSION_PATTERN.exec(attachment.content)?.[1];
  if (version) corpus.kitVersions.set(sessionId, version);
}

function stopHookSummaryOf(
  record: TranscriptRecord,
  isSubagent: boolean,
  file: string,
): StopHookSummary {
  const hooks: StopHookRun[] = [];
  if (Array.isArray(record.hookInfos))
    for (const info of record.hookInfos as unknown[]) {
      const entry = (info ?? {}) as {
        statusMessage?: unknown;
        command?: unknown;
        durationMs?: unknown;
      };
      let command: string | undefined;
      if (typeof entry.statusMessage === 'string' && entry.statusMessage)
        command = entry.statusMessage;
      else if (typeof entry.command === 'string') command = entry.command;
      if (command === undefined) continue;
      hooks.push({
        command,
        durationMs:
          typeof entry.durationMs === 'number' ? entry.durationMs : undefined,
      });
    }
  return {
    hooks,
    errorCount: Array.isArray(record.hookErrors) ? record.hookErrors.length : 0,
    preventedContinuation: record.preventedContinuation === true,
    version: typeof record.version === 'string' ? record.version : undefined,
    isSubagent,
    ts: Date.parse(record.timestamp ?? '') || undefined,
    file,
  };
}

function trackRecordStamps(
  record: TranscriptRecord,
  corpus: Corpus,
  usage: FileUsage,
): void {
  if (typeof record.version === 'string')
    corpus.claudeVersions.add(record.version);
  const ts = Date.parse(record.timestamp ?? '');
  if (!ts) return;
  if (corpus.firstTs === undefined || ts < corpus.firstTs) corpus.firstTs = ts;
  if (corpus.lastTs === undefined || ts > corpus.lastTs) corpus.lastTs = ts;
  if (usage.firstTs === undefined || ts < usage.firstTs) usage.firstTs = ts;
  if (usage.lastTs === undefined || ts > usage.lastTs) usage.lastTs = ts;
}

function trackEntrypoint(
  record: TranscriptRecord,
  corpus: Corpus,
  fallbackSession: string,
): void {
  if (typeof record.entrypoint !== 'string') return;
  const sessionId = record.sessionId ?? fallbackSession;
  if (corpus.entrypoints.has(sessionId)) return;
  corpus.entrypoints.set(sessionId, record.entrypoint);
}

function utf8Bytes(value: unknown): number {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
}

function joinedBytes(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.reduce<number>((sum, part) => sum + utf8Bytes(part), 0);
}

function captureOf(corpus: Corpus, sessionId: string): ResidentCapture {
  let capture = corpus.residentCaptures.get(sessionId);
  if (!capture) {
    capture = {
      sessionId,
      instructionFiles: [],
      nestedMemoryLoads: 0,
      nestedMemoryBytes: 0,
      nestedMemoryByOrigin: {
        main: { loads: 0, bytes: 0 },
        subagent: { loads: 0, bytes: 0 },
      },
      nestedMemoryFiles: new Map(),
    };
    corpus.residentCaptures.set(sessionId, capture);
  }
  return capture;
}

// Start-of-session attachments keep the first value seen, so a resumed session that replays
// them does not double count. Nested memory accumulates, since every load costs context.
function recordResidentCapture(
  record: TranscriptRecord,
  attachment: HookAttachment,
  sessionId: string,
  corpus: Corpus,
  isSubagent: boolean,
): void {
  const capture = captureOf(corpus, sessionId);
  capture.ts ??= Date.parse(record.timestamp ?? '') || undefined;
  capture.entrypoint ??= record.entrypoint;
  switch (attachment.type) {
    case 'prompt_snapshot':
      capture.systemPromptBytes ??= joinedBytes(attachment.systemPrompt);
      return;
    case 'instructions':
      if (
        capture.instructionFiles.length === 0 &&
        Array.isArray(attachment.files)
      )
        capture.instructionFiles = attachment.files.map((file) => {
          const entry = (file ?? {}) as { type?: unknown; content?: unknown };
          return {
            type: typeof entry.type === 'string' ? entry.type : 'unknown',
            bytes: utf8Bytes(entry.content),
          };
        });
      return;
    case 'skill_listing':
      capture.skillListingBytes ??= utf8Bytes(attachment.content);
      capture.skillCount ??=
        typeof attachment.skillCount === 'number'
          ? attachment.skillCount
          : undefined;
      return;
    case 'agent_listing_delta':
      if (attachment.isInitial !== true) return;
      capture.agentListingBytes ??= joinedBytes(attachment.addedLines);
      capture.agentCount ??= Array.isArray(attachment.addedTypes)
        ? attachment.addedTypes.length
        : undefined;
      return;
    case 'output_style_instructions': {
      const style = (attachment.style ?? {}) as { prompt?: unknown };
      capture.outputStyleBytes ??= utf8Bytes(style.prompt);
      return;
    }
    case 'nested_memory': {
      const content = (attachment.content ?? {}) as
        { content?: unknown; path?: unknown } | string;
      const bytes = utf8Bytes(
        typeof content === 'string' ? content : content.content,
      );
      capture.nestedMemoryLoads += 1;
      capture.nestedMemoryBytes += bytes;
      const origin =
        capture.nestedMemoryByOrigin[isSubagent ? 'subagent' : 'main'];
      origin.loads += 1;
      origin.bytes += bytes;
      let nestedPath = UNNAMED_NESTED_FILE;
      if (typeof attachment.path === 'string') nestedPath = attachment.path;
      else if (typeof content === 'object' && typeof content.path === 'string')
        nestedPath = content.path;
      const file = capture.nestedMemoryFiles.get(nestedPath) ?? {
        loads: 0,
        bytes: 0,
      };
      file.loads += 1;
      file.bytes += bytes;
      capture.nestedMemoryFiles.set(nestedPath, file);
      return;
    }
    default:
      return;
  }
}

// Resumed sessions copy prior messages forward, so command fires dedupe on the message uuid.
function scanUserCommands(
  record: TranscriptRecord,
  session: SessionEvents,
  corpus: Corpus,
): void {
  if (record.isMeta === true) return;
  if (typeof record.uuid === 'string') {
    if (corpus.seenCommandUuids.has(record.uuid)) return;
    corpus.seenCommandUuids.add(record.uuid);
  }
  for (const text of textParts(record.message?.content))
    for (const match of text.matchAll(commandNamePattern))
      if (match[1] !== undefined)
        session.commandFires.push({
          skill: match[1],
          ts: Date.parse(record.timestamp ?? '') || undefined,
        });
}

/** The refusal text after the label, without the echoed command an exit-2 refusal carries. */
function refusalReasonOf(afterLabel: string): string {
  if (!afterLabel.startsWith(HOOK_COMMAND_START)) return afterLabel;
  const commandEnd = afterLabel.indexOf(HOOK_COMMAND_END);
  return commandEnd >= 0
    ? afterLabel.slice(commandEnd + HOOK_COMMAND_END.length)
    : afterLabel;
}

/**
 * Records a PreToolUse refusal that reached the transcript as an error tool_result, either an
 * exit-2 refusal or a JSON `permissionDecision: "deny"`. Neither leaves a hook attachment.
 */
function recordHookOutcome(
  session: SessionEvents,
  block: ContentBlock,
  text: string,
  isSubagent: boolean,
): void {
  if (block.is_error !== true) return;
  const hookError = HOOK_ERROR_PATTERN.exec(text);
  if (!hookError?.[1]) return;
  session.hookOutcomes.push({
    tool: hookError[1],
    toolUseId: block.tool_use_id,
    stderr: refusalReasonOf(text.slice(hookError[0].length)),
    isSubagent,
  });
}

/** The {@link ZSH_SIGNATURES} any of `parts` holds, in signature order. */
function collectZshSignatures(parts: string[]): string[] {
  const found: string[] = [];
  for (const signature of ZSH_SIGNATURES) {
    const pattern = ZSH_OWN_FORMS[signature];
    const holdsSignature = parts.some((part) =>
      pattern ? pattern.test(part) : part.includes(signature),
    );
    if (holdsSignature) found.push(signature);
  }
  return found;
}

function textParts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return (content as ContentBlock[])
    .filter(
      (part): part is ContentBlock & { text: string } =>
        part?.type === 'text' && typeof part.text === 'string',
    )
    .map((part) => part.text);
}
