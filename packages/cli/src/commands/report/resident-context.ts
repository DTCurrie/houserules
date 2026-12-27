import { isAbsolute, relative } from 'node:path';

import { renderTable } from './render-table.js';
import { isHeadlessSession, type Corpus } from './transcript-events.js';

// Matches doctor/resident-surface.ts so the two token figures compare.
const BYTES_PER_TOKEN_ESTIMATE = 4;
// Matches the token table, which also shows the first eight characters of a session id.
const SESSION_ID_PREVIEW_LENGTH = 8;

const NOT_RECORDED_NOTE = 'not recorded (no session-start attachments)';

// The nested-loads readout lists this many files and summarizes the rest.
const NESTED_FILE_ROWS = 10;

const UNKNOWN_ENTRYPOINT = 'unknown';

/** One session's always-loaded context, read from the attachments Claude Code writes at session start. */
export interface ResidentContextRow {
  session: string;
  /** False when the transcript carries none of the session-start attachments. */
  recorded: boolean;
  systemPromptBytes: number;
  /** Sum over the instruction files, which hold CLAUDE.md and auto memory. */
  instructionBytes: number;
  skillListingBytes: number;
  agentListingBytes: number;
  outputStyleBytes: number;
  /** Sum of the five start-of-session byte fields above. */
  residentBytes: number;
  estimatedTokens: number;
  nestedMemoryLoads: number;
  nestedMemoryBytes: number;
  /** How the session was launched. Absent in an export written before it was recorded. */
  entrypoint?: string;
  /** Nested loads split by transcript origin. Absent in an export written before the split. */
  nestedMemoryByOrigin?: {
    main: NestedMemoryTally;
    subagent: NestedMemoryTally;
  };
  /** Per loaded file, sorted by bytes descending. Absent in an export written before the split. */
  nestedMemoryFiles?: ({ path: string } & NestedMemoryTally)[];
}

export interface EntrypointMedian {
  entrypoint: string;
  sessions: number;
  medianResidentBytes: number;
  medianEstimatedTokens: number;
}

export interface ResidentContextReport {
  rows: ResidentContextRow[];
  recorded: number;
  totalSessions: number;
  /** Median over the recorded interactive sessions, or over every recorded one without {@link interactiveSessions}. */
  medianResidentBytes: number;
  medianEstimatedTokens: number;
  /** Interactive sessions behind the two medians. Absent in an export whose medians hold headless runs too. */
  interactiveSessions?: number;
  /** Absent in an export written before medians were split by entrypoint. */
  medianByEntrypoint?: EntrypointMedian[];
}

interface NestedMemoryTally {
  loads: number;
  bytes: number;
}

/** Groups recorded rows by entrypoint, sorted by name, with rows lacking one under `unknown`. */
export function entrypointMedians(
  rows: ResidentContextRow[],
): EntrypointMedian[] {
  const groups = new Map<string, ResidentContextRow[]>();
  for (const row of rows) {
    if (!row.recorded) continue;
    const key = row.entrypoint ?? UNKNOWN_ENTRYPOINT;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const medians: EntrypointMedian[] = [];
  for (const [entrypoint, members] of [...groups.entries()].sort(
    ([left], [right]) => left.localeCompare(right),
  )) {
    medians.push({
      entrypoint,
      sessions: members.length,
      medianResidentBytes: median(members.map((row) => row.residentBytes)),
      medianEstimatedTokens: median(members.map((row) => row.estimatedTokens)),
    });
  }
  return medians;
}

/**
 * Medians cover recorded interactive sessions only. An unrecorded one has nothing to measure,
 * and a headless run starts with a different context.
 * Pass `top` to render nested-memory file paths relative to the repo root.
 */
export function computeResidentContext(
  corpus: Corpus,
  top?: string,
): ResidentContextReport {
  const rows = corpus.files.map((file): ResidentContextRow => {
    const session = file.file.replace(/\.jsonl$/, '');
    const capture = corpus.residentCaptures.get(session);
    const recorded =
      capture !== undefined &&
      (capture.systemPromptBytes !== undefined ||
        capture.instructionFiles.length > 0 ||
        capture.skillListingBytes !== undefined ||
        capture.agentListingBytes !== undefined ||
        capture.outputStyleBytes !== undefined);
    if (!recorded) {
      return {
        session,
        ...(capture?.entrypoint === undefined
          ? {}
          : { entrypoint: capture.entrypoint }),
        recorded: false,
        systemPromptBytes: 0,
        instructionBytes: 0,
        skillListingBytes: 0,
        agentListingBytes: 0,
        outputStyleBytes: 0,
        residentBytes: 0,
        estimatedTokens: 0,
        nestedMemoryLoads: 0,
        nestedMemoryBytes: 0,
      };
    }
    const systemPromptBytes = capture.systemPromptBytes ?? 0;
    let instructionBytes = 0;
    for (const entry of capture.instructionFiles) {
      instructionBytes += entry.bytes;
    }
    const skillListingBytes = capture.skillListingBytes ?? 0;
    const agentListingBytes = capture.agentListingBytes ?? 0;
    const outputStyleBytes = capture.outputStyleBytes ?? 0;
    const residentBytes =
      systemPromptBytes +
      instructionBytes +
      skillListingBytes +
      agentListingBytes +
      outputStyleBytes;
    const nestedMemoryFiles: NonNullable<
      ResidentContextRow['nestedMemoryFiles']
    > = [];
    for (const [path, tally] of capture.nestedMemoryFiles) {
      nestedMemoryFiles.push({ path: repoRelative(path, top), ...tally });
    }
    nestedMemoryFiles.sort(compareNestedMemoryFiles);
    return {
      session,
      ...(capture.entrypoint === undefined
        ? {}
        : { entrypoint: capture.entrypoint }),
      recorded: true,
      systemPromptBytes,
      instructionBytes,
      skillListingBytes,
      agentListingBytes,
      outputStyleBytes,
      residentBytes,
      estimatedTokens: Math.ceil(residentBytes / BYTES_PER_TOKEN_ESTIMATE),
      nestedMemoryLoads: capture.nestedMemoryLoads,
      nestedMemoryBytes: capture.nestedMemoryBytes,
      nestedMemoryByOrigin: capture.nestedMemoryByOrigin,
      nestedMemoryFiles,
    };
  });
  const recordedRows = rows.filter((row) => row.recorded);
  const interactiveRows = recordedRows.filter(
    (row) => !isHeadlessSession(corpus, row.session),
  );
  return {
    rows,
    recorded: recordedRows.length,
    totalSessions: rows.length,
    medianResidentBytes: median(
      interactiveRows.map((row) => row.residentBytes),
    ),
    medianEstimatedTokens: median(
      interactiveRows.map((row) => row.estimatedTokens),
    ),
    interactiveSessions: interactiveRows.length,
    medianByEntrypoint: entrypointMedians(recordedRows),
  };
}

export function renderResidentContext(report: ResidentContextReport): string[] {
  const lines = [
    '-- resident context --',
    '',
    `recorded ${report.recorded} of ${report.totalSessions} session(s)`,
  ];
  if (report.recorded === 0) {
    lines.push('no session recorded its session-start attachments');
    return lines;
  }
  const tableRows = report.rows.map((row) => {
    const id = row.session.slice(0, SESSION_ID_PREVIEW_LENGTH);
    if (!row.recorded)
      return [id, '', NOT_RECORDED_NOTE, '', '', '', '', '', '', ''];
    return [
      id,
      row.entrypoint ?? UNKNOWN_ENTRYPOINT,
      formatCount(row.systemPromptBytes),
      formatCount(row.instructionBytes),
      formatCount(row.skillListingBytes),
      formatCount(row.agentListingBytes),
      formatCount(row.outputStyleBytes),
      formatCount(row.residentBytes),
      formatCount(row.estimatedTokens),
      `${formatCount(row.nestedMemoryLoads)} (${formatCount(row.nestedMemoryBytes)})`,
    ];
  });
  lines.push(
    '',
    ...renderTable(
      [
        'session',
        'entrypoint',
        'system',
        'instructions',
        'skills',
        'agents',
        'style',
        'total',
        '~tokens',
        'nested loads',
      ],
      tableRows,
    ),
    '',
    ...medianLines(report),
    '',
    ...report.rows.flatMap((row) => nestedLines(row)),
    ...(report.rows.some((row) => nestedLines(row).length > 0) ? [''] : []),
    '  (bytes of what Claude Code attaches at session start: the system prompt, CLAUDE.md and auto memory,',
    '   the skill and agent listings, and the output style. Nested CLAUDE.md files load on demand and are counted separately.)',
  );
  return lines;
}

function formatCount(value: number) {
  return value.toLocaleString('en-US');
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  return Math.round(((sorted[middle - 1] ?? 0) + upper) / 2);
}

function repoRelative(path: string, top: string | undefined): string {
  if (top === undefined || !isAbsolute(path)) return path;
  const relativePath = relative(top, path);
  return relativePath.startsWith('..') || isAbsolute(relativePath)
    ? path
    : relativePath;
}

function compareNestedMemoryFiles(
  left: { path: string; bytes: number },
  right: { path: string; bytes: number },
): number {
  return right.bytes - left.bytes || left.path.localeCompare(right.path);
}

function medianLines(report: ResidentContextReport): string[] {
  const groups = report.medianByEntrypoint ?? entrypointMedians(report.rows);
  const scope =
    report.interactiveSessions === undefined
      ? 'all sessions'
      : `interactive, ${formatCount(report.interactiveSessions)} session(s)`;
  return [
    ...(report.interactiveSessions === 0
      ? []
      : [
          `medians (${scope}): total ${formatCount(report.medianResidentBytes)} bytes, ~tokens ${formatCount(report.medianEstimatedTokens)}`,
        ]),
    ...groups.map(
      (group) =>
        `medians (${group.entrypoint}, ${formatCount(group.sessions)} session(s)): total ${formatCount(group.medianResidentBytes)} bytes, ~tokens ${formatCount(group.medianEstimatedTokens)}`,
    ),
  ];
}

function nestedLines(row: ResidentContextRow): string[] {
  const origins = row.nestedMemoryByOrigin;
  if (!origins || row.nestedMemoryLoads === 0) return [];
  const files = row.nestedMemoryFiles ?? [];
  function tally(label: string, value: NestedMemoryTally) {
    return `    ${label}: ${formatCount(value.loads)} loads (${formatCount(value.bytes)} bytes)`;
  }
  const hidden = files.length - NESTED_FILE_ROWS;
  return [
    `  nested loads, ${row.session.slice(0, SESSION_ID_PREVIEW_LENGTH)}: ${formatCount(row.nestedMemoryLoads)} loads (${formatCount(row.nestedMemoryBytes)} bytes)`,
    tally('main chain', origins.main),
    tally('subagents', origins.subagent),
    ...files
      .slice(0, NESTED_FILE_ROWS)
      .map(
        (file) =>
          `    ${file.path}: ${formatCount(file.loads)} loads (${formatCount(file.bytes)} bytes)`,
      ),
    ...(hidden > 0 ? [`    +${hidden} more`] : []),
  ];
}
