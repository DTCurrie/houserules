#!/usr/bin/env node
/**
 * Reads a `.claude/plans/<slug>/` workspace and reports each phase's state.
 *
 * Usage:
 *   plan-state.mjs show <workspace> [--json]
 *   plan-state.mjs set <workspace> <phase> <status> [--log <line>]
 *   plan-state.mjs set <workspace> <phase> --slice <id> <status> [--log <line>]
 *   plan-state.mjs set <workspace> --log <line>
 *   plan-state.mjs set <milestone-dir> --step <slug> <status> [--log <line>]
 *   plan-state.mjs set <milestone-dir> --gate <id> <OPEN|CLOSED|WAIVED> [--log <line>]
 *   plan-state.mjs set <milestone-dir> --log <line>
 *
 * `<workspace>` is a directory holding `ROADMAP.md`, absolute or relative to the current
 * directory. For each ROADMAP phase line it prints the ROADMAP status, the sub-plan's
 * `**Status:**` header, and the `## Slices` table rows. A phase whose two statuses differ is
 * flagged as a mismatch, which is data and still exits 0. A missing workspace, a missing
 * `ROADMAP.md`, or a ROADMAP with no phase line exits 1 with one message naming the path. No
 * arguments or an unknown subcommand exits 2 with a usage line.
 *
 * `set` writes a phase status (ROADMAP line, checkbox, date, `**Updated:**`, and the sub-plan
 * `**Status:**` header) or one slice row, and `--log` appends a dated line to the ROADMAP
 * `## Log`. `<phase>` is a phase number or a sub-plan slug. A status outside its vocabulary,
 * or malformed arguments, exits 2. An unknown phase or slice, a missing Slices table or Log
 * section, or a milestone directory exits 1. Every refusal writes nothing, and a failed
 * sub-plan write restores the ROADMAP.
 *
 * On a milestone directory, `--step` rewrites one `### Step:` status, `--gate` rewrites one
 * `## Gates` bullet's state and reconciles the `Needs` lines to the gate's `blocks` step, and
 * `--log` appends a dated line to `MILESTONE.md` `## Log`. Each also sets `**Updated:**`.
 *
 * Every successful `set` then runs the sibling `plan-lint` script and prints only the finding
 * lines that name a file the call wrote. The write has landed by then. Exit 3 means the lint
 * reported an ERROR in one of those files. A repo without `plan-lint` skips the lint.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { repoRootSafe } from '@houserules/payload/config';
import {
  parseRoadmapPhases,
  parseSliceTable,
  parseStatusHeader,
  ROADMAP_PHASE_LINE,
  type RoadmapPhase,
  PHASE_STATUSES,
  SLICE_STATUSES,
} from '@houserules/payload/plan-markdown';

const USAGE = [
  'usage: plan-state.mjs show <workspace> [--json]',
  '       plan-state.mjs set <workspace> <phase> <status> [--log <line>]',
  '       plan-state.mjs set <workspace> <phase> --slice <id> <status> [--log <line>]',
  '       plan-state.mjs set <workspace> --log <line>',
  '       plan-state.mjs set <milestone-dir> --step <slug> <status> [--log <line>]',
  '       plan-state.mjs set <milestone-dir> --gate <id> <OPEN|CLOSED|WAIVED> [--log <line>]',
  '       plan-state.mjs set <milestone-dir> --log <line>',
  'exit 3: the write landed and plan-lint reported an ERROR in a file it wrote',
].join('\n');
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const EXIT_LINT_ERROR = 3;
const GATE_STATES = ['OPEN', 'CLOSED', 'WAIVED'] as const;

const CHECKBOX_OF: Record<PhaseStatus, string> = {
  TODO: ' ',
  'IN PROGRESS': '~',
  BLOCKED: '~',
  DONE: 'x',
  DROPPED: 'x',
};

const DATED_STATUSES: readonly string[] = ['DONE', 'DROPPED'];

const VOCABULARY_OF: Record<
  Exclude<SetRequest['kind'], 'log'>,
  readonly string[]
> = {
  gate: GATE_STATES,
  slice: SLICE_STATUSES,
  step: PHASE_STATUSES,
  phase: PHASE_STATUSES,
};

const MILESTONE_STEP_HEADING = /^### Step:\s*(.+?)\s*·\s*Status:\s*\S.*$/;
const GATE_BULLET = /^(\s*-\s+)([^·]+?)(\s*·\s*)([^·]+?)(\s*·.*)$/;
const NEEDS_LINE = /^(-\s+Needs:\s*)(.*)$/;

const FINDING_LINE = /^(.+?)(?::\d+)?\s{2}(ERROR|WARN)\s{2}\[/;

interface SliceState {
  id: string;
  owns: string;
  depends: string;
  wave: string;
  status: string;
}

interface PhaseState {
  number: number;
  slug: string;
  roadmapStatus: string;
  headerStatus: string | null;
  mismatch: boolean;
  slices: SliceState[];
}

interface PlanState {
  workspace: string;
  kind: 'plan' | 'member';
  phases: PhaseState[];
}

type PhaseStatus = (typeof PHASE_STATUSES)[number];

interface SetTarget {
  workspace: string;
  log: string | null;
}

type SetRequest =
  | (SetTarget & { kind: 'phase'; phase: string; status: string })
  | (SetTarget & {
      kind: 'slice';
      phase: string;
      sliceId: string;
      status: string;
    })
  | (SetTarget & { kind: 'step'; stepSlug: string; status: string })
  | (SetTarget & { kind: 'gate'; gateId: string; status: string })
  | (SetTarget & { kind: 'log' });

interface SetFlags {
  positional: string[];
  sliceId: string | null;
  log: string | null;
  stepSlug: string | null;
  gateId: string | null;
}

class PlanStateError extends Error {}

class UsageError extends Error {}

function readSlices(markdown: string): SliceState[] {
  const table = parseSliceTable(markdown);
  if (table === null) return [];
  const names = table.header.map((cell) => cell.toLowerCase());
  function cellOf(row: string[], name: string): string {
    const index = names.indexOf(name);
    return index === -1 ? '' : (row[index] ?? '').trim();
  }
  return table.rows.map((row) => ({
    id: cellOf(row, 'id'),
    owns: cellOf(row, 'owns'),
    depends: cellOf(row, 'depends'),
    wave: cellOf(row, 'wave'),
    status: cellOf(row, 'status'),
  }));
}

function slugOf(subplan: string, number: number): string {
  const match = basename(subplan).match(/^phase-\d+-(.+)\.md$/);
  return match?.[1] ?? `phase-${number}`;
}

/** Reads one ROADMAP phase and its sub-plan, which may not exist yet. */
function readPhaseState(dir: string, phase: RoadmapPhase): PhaseState {
  const subplanPath = resolve(dir, phase.subplan);
  const markdown = existsSync(subplanPath)
    ? readFileSync(subplanPath, 'utf8')
    : null;
  const headerStatus = markdown === null ? null : parseStatusHeader(markdown);
  return {
    number: phase.number,
    slug: slugOf(phase.subplan, phase.number),
    roadmapStatus: phase.status,
    headerStatus,
    mismatch: headerStatus !== null && headerStatus !== phase.status,
    slices: markdown === null ? [] : readSlices(markdown),
  };
}

/** Reads one workspace into its phases. Throws `PlanStateError` naming the path on a bad workspace. */
function readPlanState(workspace: string): PlanState {
  const dir = resolve(workspace);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new PlanStateError(`workspace not found: ${workspace}`);
  }
  const roadmapPath = join(dir, 'ROADMAP.md');
  if (!existsSync(roadmapPath)) {
    throw new PlanStateError(`ROADMAP.md not found: ${roadmapPath}`);
  }
  const roadmapPhases = parseRoadmapPhases(readFileSync(roadmapPath, 'utf8'));
  if (roadmapPhases.length === 0) {
    throw new PlanStateError(
      `unparseable ROADMAP, no phase lines found: ${roadmapPath}`,
    );
  }
  const phases = roadmapPhases.map((phase) => readPhaseState(dir, phase));
  const kind = existsSync(join(dirname(dir), 'MILESTONE.md'))
    ? 'member'
    : 'plan';
  return { workspace, kind, phases };
}

/** Renders the plain-text form, one block per phase, with `MISMATCH` on a phase whose statuses differ. */
function renderState(state: PlanState): string {
  const lines = [`${state.workspace} (${state.kind})`];
  for (const phase of state.phases) {
    const header = phase.headerStatus ?? '(no sub-plan)';
    const flag = phase.mismatch ? '  MISMATCH' : '';
    lines.push(
      '',
      `Phase ${phase.number} ${phase.slug}`,
      `  roadmap: ${phase.roadmapStatus}  header: ${header}${flag}`,
    );
    for (const slice of phase.slices) {
      lines.push(
        `  ${slice.id} | ${slice.owns} | depends ${slice.depends} | wave ${slice.wave} | ${slice.status}`,
      );
    }
  }
  return lines.join('\n');
}

/** Local date as `YYYY-MM-DD`. */
function localDate(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/** Splits the arguments after `set` into flags and positionals, or `null` when a flag has no value. */
function readSetFlags(args: string[]): SetFlags | null {
  const flags: SetFlags = {
    positional: [],
    sliceId: null,
    log: null,
    stepSlug: null,
    gateId: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (
      arg === '--slice' ||
      arg === '--log' ||
      arg === '--step' ||
      arg === '--gate'
    ) {
      const value = args[index + 1];
      if (value === undefined) return null;
      if (arg === '--slice') flags.sliceId = value;
      else if (arg === '--step') flags.stepSlug = value;
      else if (arg === '--gate') flags.gateId = value;
      else flags.log = value;
      index += 1;
    } else {
      flags.positional.push(arg);
    }
  }
  return flags;
}

/** Reads `<milestone-dir> <status>` for a `--step` or `--gate` call, or `null` when the flags conflict. */
function parseMilestoneSet(flags: SetFlags): SetRequest | null {
  const { stepSlug, gateId, sliceId, log } = flags;
  if ((stepSlug !== null && gateId !== null) || sliceId !== null) return null;
  const [workspace, status, ...extra] = flags.positional;
  if (workspace === undefined || status === undefined || extra.length > 0) {
    return null;
  }
  if (stepSlug !== null) {
    return { kind: 'step', workspace, stepSlug, status, log };
  }
  if (gateId !== null) return { kind: 'gate', workspace, gateId, status, log };
  return null;
}

/** Reads the arguments after `set`, or `null` when they fit none of the forms. */
function parseSetArgs(args: string[]): SetRequest | null {
  const flags = readSetFlags(args);
  if (flags === null) return null;
  const { log, sliceId } = flags;
  if (log !== null && (log.trim() === '' || log.includes('\n'))) return null;
  if (flags.stepSlug !== null || flags.gateId !== null) {
    return parseMilestoneSet(flags);
  }
  const [workspace, phase, status, ...extra] = flags.positional;
  if (workspace === undefined || extra.length > 0) return null;
  if (phase === undefined) {
    return log === null || sliceId !== null
      ? null
      : { kind: 'log', workspace, log };
  }
  if (status === undefined) return null;
  if (sliceId !== null) {
    return { kind: 'slice', workspace, phase, sliceId, status, log };
  }
  return { kind: 'phase', workspace, phase, status, log };
}

/** Refuses a status outside the vocabulary of what is being set. */
function assertKnownStatus(request: SetRequest): void {
  if (request.kind === 'log') return;
  const vocabulary = VOCABULARY_OF[request.kind];
  if (vocabulary.includes(request.status)) return;
  throw new UsageError(
    `${request.kind} status "${request.status}" is not one of: ${vocabulary.join(', ')}`,
  );
}

function milestoneMembers(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(dir, entry.name, 'ROADMAP.md')),
    )
    .map((entry) => entry.name)
    .sort();
}

/** Finds the ROADMAP phase `<phase>` names, by number when it is a bare integer and by sub-plan slug otherwise. */
function findPhase(phases: RoadmapPhase[], phase: string): RoadmapPhase {
  const found = /^\d+$/.test(phase)
    ? phases.find((candidate) => candidate.number === Number(phase))
    : phases.find(
        (candidate) => slugOf(candidate.subplan, candidate.number) === phase,
      );
  if (found === undefined) {
    const known = phases
      .map((candidate) => slugOf(candidate.subplan, candidate.number))
      .join(', ');
    throw new PlanStateError(`no phase matches "${phase}", known: ${known}`);
  }
  return found;
}

function statusText(status: string, date: string): string {
  return DATED_STATUSES.includes(status) ? `${status} (${date})` : status;
}

/** Replaces the status cell and checkbox on the ROADMAP line of phase `number`. */
function rewritePhaseLine(
  roadmap: string,
  number: number,
  status: PhaseStatus,
  date: string,
): string {
  const lines = roadmap.split('\n');
  const lineRe = new RegExp(ROADMAP_PHASE_LINE.source);
  for (const [index, line] of lines.entries()) {
    const match = lineRe.exec(line);
    if (match === null || Number(match[1]) !== number) continue;
    const cell = match[2] as string;
    const cellStart = line.indexOf(cell, line.indexOf('Status:'));
    const trailing = /\s*$/.exec(cell)?.[0] ?? '';
    const rewritten =
      line.slice(0, cellStart) +
      statusText(status, date) +
      trailing +
      line.slice(cellStart + cell.length);
    lines[index] = rewritten.replace(
      /^(\s*[-*]\s*\[)[ x~](\])/,
      (_whole, open: string, close: string) =>
        `${open}${CHECKBOX_OF[status]}${close}`,
    );
    return lines.join('\n');
  }
  throw new PlanStateError(`ROADMAP line for phase ${number} not found`);
}

function bumpUpdated(markdown: string, date: string): string {
  return markdown.replace(
    /(\*\*Updated:\*\*\s*)[^\s·]+/,
    (_whole, label: string) => `${label}${date}`,
  );
}

/** Appends `- <date>: <line>` after the last non-blank line of the `## Log` section. */
function appendLog(
  markdown: string,
  line: string,
  date: string,
  file: string,
): string {
  const lines = markdown.split('\n');
  const heading = lines.findIndex((candidate) => /^## Log\s*$/.test(candidate));
  if (heading === -1) throw new PlanStateError(`${file} has no ## Log section`);
  let end = lines.findIndex(
    (candidate, index) => index > heading && candidate.startsWith('## '),
  );
  if (end === -1) end = lines.length;
  let last = heading;
  for (let index = heading + 1; index < end; index += 1) {
    if ((lines[index] as string).trim() !== '') last = index;
  }
  lines.splice(last + 1, 0, `- ${date}: ${line}`);
  return lines.join('\n');
}

/** Replaces the first `**Status:**` value, up to the first `·` or the end of the line. */
function rewriteHeader(subplan: string, status: string): string {
  const header = /(\*\*Status:\*\*\s*)([^\n·]+)/;
  const match = header.exec(subplan);
  if (match === null)
    throw new PlanStateError('sub-plan has no **Status:** header');
  const trailing = /\s*$/.exec(match[2] as string)?.[0] ?? '';
  return subplan.replace(
    header,
    (_whole, label: string) => `${label}${status}${trailing}`,
  );
}

/** Replaces the status cell of the slice row `sliceId`, keeping the table's padding. */
function rewriteSliceRow(
  subplan: string,
  sliceId: string,
  status: string,
): string {
  const table = parseSliceTable(subplan);
  if (table === null)
    throw new PlanStateError('sub-plan has no ## Slices table');
  const names = table.header.map((cell) => cell.toLowerCase());
  const idColumn = names.indexOf('id');
  const statusColumn = names.indexOf('status');
  if (idColumn === -1 || statusColumn === -1) {
    throw new PlanStateError('Slices table needs id and status columns');
  }
  const row = table.rows.findIndex((cells) => cells[idColumn] === sliceId);
  if (row === -1)
    throw new PlanStateError(`no slice "${sliceId}" in the table`);
  const lines = subplan.split('\n');
  const lineIndex = (table.rowLines[row] as number) - 1;
  const parts = (lines[lineIndex] as string).split('|');
  const old = parts[statusColumn + 1] as string;
  const leading = /^\s*/.exec(old)?.[0] ?? '';
  parts[statusColumn + 1] =
    `${leading}${status} `.length <= old.length
      ? `${leading}${status}`.padEnd(old.length)
      : ` ${status} `;
  lines[lineIndex] = parts.join('|');
  return lines.join('\n');
}

/** Writes the ROADMAP then the sub-plan, restoring the ROADMAP when the second write fails. */
function writeBoth(
  roadmap: { path: string; before: string; after: string } | null,
  subplan: { path: string; after: string } | null,
): void {
  if (roadmap !== null) writeFileSync(roadmap.path, roadmap.after);
  if (subplan === null) return;
  try {
    writeFileSync(subplan.path, subplan.after);
  } catch (error) {
    if (roadmap !== null) writeFileSync(roadmap.path, roadmap.before);
    throw new PlanStateError(
      `could not write ${subplan.path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Resolves a workspace to its ROADMAP path. Throws naming the members when it is a milestone directory. */
function resolveRoadmapPath(workspace: string): {
  dir: string;
  roadmapPath: string;
} {
  const dir = resolve(workspace);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new PlanStateError(`workspace not found: ${workspace}`);
  }
  const roadmapPath = join(dir, 'ROADMAP.md');
  if (existsSync(roadmapPath)) return { dir, roadmapPath };
  if (!existsSync(join(dir, 'MILESTONE.md'))) {
    throw new PlanStateError(`ROADMAP.md not found: ${roadmapPath}`);
  }
  const members = milestoneMembers(dir).map(
    (name) => `${workspace.replace(/\/+$/, '')}/${name}`,
  );
  throw new PlanStateError(
    `${workspace} is a milestone directory, name a member plan: ${members.join(', ') || '(no member holds a ROADMAP.md)'}`,
  );
}

/** The line range `[start, end)` under the `## <name>` heading, or null when the section is missing. */
function sectionBounds(
  lines: string[],
  name: string,
): { start: number; end: number } | null {
  const heading = lines.findIndex((line) => line.trimEnd() === `## ${name}`);
  if (heading === -1) return null;
  let end = lines.findIndex(
    (line, index) => index > heading && /^## \S/.test(line),
  );
  if (end === -1) end = lines.length;
  return { start: heading + 1, end };
}

function requireSection(
  lines: string[],
  name: string,
): { start: number; end: number } {
  const bounds = sectionBounds(lines, name);
  if (bounds === null) {
    throw new PlanStateError(`MILESTONE.md has no ## ${name} section`);
  }
  return bounds;
}

/** Rewrites the status of the `### Step: <slug>` heading, keeping the rest of the line. */
function setStepStatus(lines: string[], slug: string, status: string): void {
  const { start, end } = requireSection(lines, 'Steps');
  for (let index = start; index < end; index += 1) {
    const line = lines[index] as string;
    const heading = MILESTONE_STEP_HEADING.exec(line);
    if (heading === null || heading[1] !== slug) continue;
    lines[index] = line.replace(
      /^(.*Status:\s*).+?(\s*)$/,
      (_whole, head: string, trailing: string) => `${head}${status}${trailing}`,
    );
    return;
  }
  throw new PlanStateError(`no step "${slug}" in MILESTONE.md`);
}

/** Gate ids on a `Needs` value, empty for `none`. */
function needsIds(value: string): string[] {
  return value
    .split(',')
    .map((id) =>
      id
        .trim()
        .replace(/^`([^`]*)`$/, '$1')
        .trim(),
    )
    .filter((id) => id !== '' && id !== 'none');
}

/** Rewrites the state cell of gate `id` and returns the slug of the step it blocks. */
function setGateState(lines: string[], id: string, state: string): string {
  const { start, end } = requireSection(lines, 'Gates');
  for (let index = start; index < end; index += 1) {
    const line = lines[index] as string;
    const match = GATE_BULLET.exec(line);
    if (match === null || match[2] !== id) continue;
    const blocks = /blocks\s+`([^`]+)`/.exec(line)?.[1] ?? '';
    lines[index] = `${match[1]}${match[2]}${match[3]}${state}${match[5]}`;
    return blocks;
  }
  throw new PlanStateError(`no gate "${id}" in MILESTONE.md`);
}

/** Adds gate `id` to the Needs line of step `blocks` and drops it from every other step's Needs line. */
function reconcileNeeds(lines: string[], id: string, blocks: string): void {
  const { start, end } = requireSection(lines, 'Steps');
  let slug: string | null = null;
  for (let index = start; index < end; index += 1) {
    const line = lines[index] as string;
    const heading = MILESTONE_STEP_HEADING.exec(line);
    if (heading !== null) slug = heading[1] as string;
    else if (/^###\s/.test(line)) slug = null;
    const needs = NEEDS_LINE.exec(line);
    if (needs === null || slug === null) continue;
    const ids = needsIds(needs[2] as string);
    let wanted: string[];
    if (slug !== blocks) wanted = ids.filter((candidate) => candidate !== id);
    else if (ids.includes(id)) wanted = ids;
    else wanted = [...ids, id];
    if (wanted.length === ids.length) continue;
    lines[index] =
      `${needs[1]}${wanted.length === 0 ? 'none' : wanted.join(', ')}`;
  }
}

/** Applies a milestone `set` and returns the path it wrote. A refusal writes nothing. */
function setMilestone(
  request: Extract<SetRequest, { kind: 'step' | 'gate' | 'log' }>,
): string[] {
  const path = join(resolve(request.workspace), 'MILESTONE.md');
  const date = localDate();
  const lines = readFileSync(path, 'utf8').split('\n');
  if (request.kind === 'step') {
    setStepStatus(lines, request.stepSlug, statusText(request.status, date));
  }
  if (request.kind === 'gate') {
    const state =
      request.status === 'OPEN' ? 'OPEN' : `${request.status} (${date})`;
    const blocks = setGateState(lines, request.gateId, state);
    reconcileNeeds(lines, request.gateId, blocks);
  }
  let markdown = lines.join('\n');
  if (request.log !== null) {
    markdown = appendLog(markdown, request.log, date, 'MILESTONE.md');
  }
  writeFileSync(path, bumpUpdated(markdown, date));
  return [path];
}

/** True for a directory holding `MILESTONE.md` and no `ROADMAP.md`. */
function isMilestoneDir(workspace: string): boolean {
  const dir = resolve(workspace);
  return (
    existsSync(join(dir, 'MILESTONE.md')) &&
    !existsSync(join(dir, 'ROADMAP.md'))
  );
}

/** The file and severity of one plan-lint finding line, or null for any other line. */
function parseFinding(
  line: string,
): { file: string; severity: 'ERROR' | 'WARN' } | null {
  const match = FINDING_LINE.exec(line);
  if (match === null) return null;
  return {
    file: match[1] as string,
    severity: match[2] as 'ERROR' | 'WARN',
  };
}

/** Runs the sibling `plan-lint` from `root` and returns its stdout, or null when the script is absent. */
function runPlanLint(root: string): string | null {
  const self = fileURLToPath(import.meta.url);
  const lintPath = join(dirname(self), `plan-lint${extname(self)}`);
  if (!existsSync(lintPath)) return null;
  const result = spawnSync(process.execPath, [lintPath], {
    cwd: root,
    encoding: 'utf8',
  });
  return result.stdout ?? '';
}

/**
 * Prints the plan-lint finding lines naming a file in `touched`. Returns 3 when one of them is
 * an ERROR, else 0. A missing lint script skips.
 */
function lintTouched(touched: string[]): number {
  const root = repoRootSafe() ?? process.cwd();
  const output = runPlanLint(root);
  if (output === null) return 0;
  const realRoot = realpathSync(root);
  const names = new Set(
    touched.map((file) =>
      relative(realRoot, realpathSync(file)).split('\\').join('/'),
    ),
  );
  const hits = output
    .split('\n')
    .map((line) => ({ line, finding: parseFinding(line) }))
    .filter(({ finding }) => finding !== null && names.has(finding.file));
  if (hits.length > 0) {
    process.stdout.write(`${hits.map(({ line }) => line).join('\n')}\n`);
  }
  return hits.some(({ finding }) => finding?.severity === 'ERROR')
    ? EXIT_LINT_ERROR
    : 0;
}

/** Writes the ROADMAP and sub-plan a phase, slice, or log request names. Computes every new content first, so a refusal writes nothing. */
function setState(
  request: Extract<SetRequest, { kind: 'phase' | 'slice' | 'log' }>,
): string[] {
  const { dir, roadmapPath } = resolveRoadmapPath(request.workspace);
  const date = localDate();
  const before = readFileSync(roadmapPath, 'utf8');
  let roadmap = before;
  let isRoadmapChanged = false;
  let subplan: { path: string; after: string } | null = null;
  if (request.kind !== 'log') {
    const phase = findPhase(parseRoadmapPhases(before), request.phase);
    const subplanPath = resolve(dir, phase.subplan);
    if (!existsSync(subplanPath)) {
      throw new PlanStateError(`sub-plan not found: ${subplanPath}`);
    }
    const current = readFileSync(subplanPath, 'utf8');
    if (request.kind === 'phase') {
      const status = request.status as PhaseStatus;
      roadmap = rewritePhaseLine(roadmap, phase.number, status, date);
      isRoadmapChanged = true;
      subplan = {
        path: subplanPath,
        after: rewriteHeader(current, statusText(status, date)),
      };
    } else {
      subplan = {
        path: subplanPath,
        after: rewriteSliceRow(current, request.sliceId, request.status),
      };
    }
  }
  if (request.log !== null) {
    roadmap = appendLog(roadmap, request.log, date, 'ROADMAP');
    isRoadmapChanged = true;
  }
  writeBoth(
    isRoadmapChanged
      ? { path: roadmapPath, before, after: bumpUpdated(roadmap, date) }
      : null,
    subplan,
  );
  return [
    ...(isRoadmapChanged ? [roadmapPath] : []),
    ...(subplan === null ? [] : [subplan.path]),
  ];
}

/** Routes a request to the MILESTONE.md writer or the ROADMAP writer and returns the files written. */
function applySet(request: SetRequest): string[] {
  const isMilestone = isMilestoneDir(request.workspace);
  if (request.kind === 'step' || request.kind === 'gate') {
    if (!isMilestone) {
      throw new PlanStateError(
        `not a milestone directory, no MILESTONE.md: ${request.workspace}`,
      );
    }
    return setMilestone(request);
  }
  if (isMilestone && request.kind === 'log') return setMilestone(request);
  return setState(request);
}

function runSet(args: string[]): number {
  const request = parseSetArgs(args);
  if (request === null) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT_USAGE;
  }
  try {
    assertKnownStatus(request);
    return lintTouched(applySet(request));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`plan-state: ${error.message}\n`);
      return EXIT_USAGE;
    }
    if (!(error instanceof PlanStateError)) throw error;
    process.stderr.write(`plan-state: ${error.message}\n`);
    return EXIT_FAILURE;
  }
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (command === 'set') return runSet(rest);
  const wantsJson = rest.includes('--json');
  const positional = rest.filter((arg) => arg !== '--json');
  const workspace = positional[0];
  if (command !== 'show' || workspace === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT_USAGE;
  }
  try {
    const state = readPlanState(workspace);
    process.stdout.write(
      `${wantsJson ? JSON.stringify(state, null, 2) : renderState(state)}\n`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof PlanStateError)) throw error;
    process.stderr.write(`plan-state: ${error.message}\n`);
    return EXIT_FAILURE;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  process.exit(main(process.argv.slice(2)));
}
