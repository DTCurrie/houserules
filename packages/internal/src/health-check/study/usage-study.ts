#!/usr/bin/env node
/**
 * Usage studies over one health-check pass workspace. Prints markdown tables and counts only,
 * and every figure in the pass reports comes from one of these subcommands.
 *
 * Usage: node usage-study.ts <wall|cost|friction|drift|cuts> --workspace <pass dir>
 *   --local-now <imports doc> --local-prev <imports doc> [--work-now <imports doc>
 *   --work-prev <imports doc>] [--wait-timeline <file>] [--waste-audit <file>]
 *   --current-cli <version>
 *
 * Each document flag is a file name under `<workspace>/imports/`. The matching usage JSON is read
 * from `<workspace>/baseline/`: `usage-local.json`, `usage-local-prev.json`, `usage-work.json`,
 * `usage-work-prev.json`, plus `exports/` and the files named by `--wait-timeline` and
 * `--waste-audit`, `wait-timeline.json` and `waste-audit.json` by default. The two work flags come
 * as a pair. Without them no work file is read and every table covers `local` only. "prev" is
 * the previous pass's documents plus the exports embedded under "## Exports" in the matching
 * imports document. "new" sessions are those in the now document and not in the prev one.
 *
 * Exit codes: 0 printed, 2 usage error. Reads the workspace and writes stdout only.
 * Node builtins and `packages/cli/dist/` model-prices only.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { lookupModelPrice } from '../../../../cli/dist/commands/report/model-prices.js';

type Machine = 'local' | 'work';
type Window = 'prev' | 'now';
type Cell = string | number | boolean | null | undefined;

interface ListPrice {
  total: number;
}

interface ProjectTotals {
  turns: number;
  weightedIn: number;
  cacheRead: number;
  sidechainPct?: number | string;
  listPrice?: ListPrice;
}

interface SessionModel {
  model: string;
  weightedIn: number;
  output: number;
}

interface UsageSession {
  id: string;
  turns: number;
  weightedIn: number;
  cacheRead: number;
  subagents?: { weightedIn: number };
  models: SessionModel[];
}

interface HookHealthRow {
  hook: string;
  fires: number;
  p50ms: number;
  p95ms: number;
  maxms: number;
  blocks: number;
  crashes: number;
  nonZero: number;
}

interface GuardReason {
  guard: string;
  reason: string;
  blocks: number;
}

interface InstallHealth {
  cliSource: string;
  cliVersion: string;
  exit: number;
  lines: string[];
}

interface ProjectFriction {
  compaction: { count: number };
  bashRetries: {
    runs: number;
    repeatedCalls: number;
    top: { command: string; count: number }[];
  };
}

interface UsageProject {
  name: string;
  render?: string;
  sessions: UsageSession[];
  sessionsStated: number;
  totals?: ProjectTotals | null;
  hookHealth: HookHealthRow[];
  guardReasons: GuardReason[];
  crashSignatures: { count: number; signature: string }[];
  installHealth?: InstallHealth | null;
  friction?: ProjectFriction;
  bashCalls: number;
}

interface UsageSummaryRow {
  project: string;
  kitVersion: string;
  installedAt: string;
  sessions: number;
  turns: number;
}

interface UsageDocument {
  projects: UsageProject[];
  summary: UsageSummaryRow[];
}

interface StopHookRow {
  hook: string;
  runs: number;
  p50: number;
  p95: number;
  max: number;
  timeouts: number;
  slowRuns?: number;
  timedOutRuns?: { date: string; session: string }[];
}

interface BashWallFamily {
  family: string;
  calls: number;
  unscopedCalls: number;
  seconds: number;
  medianSeconds: number;
  p90Seconds: number;
}

interface UsageExport {
  meta: { label: string; cliVersion: string };
  hooks: {
    stopHooks: StopHookRow[];
    runLog?: {
      guard: { runs: number; medianMilliseconds: number; totalSeconds: number };
    };
  };
  bashWall?: {
    calls: number;
    timed: number;
    background: number;
    families: BashWallFamily[];
  };
  friction?: { denials: unknown[]; interrupts: number };
  guard?: { reason?: string }[];
  kitVersions?: { rows: { source: string; version: string }[] };
}

interface Wait {
  session: string;
  waiter: string;
  awaited: string;
  charge: string;
  seconds: number;
  otherWork: string;
  endedBy: string;
  start: string;
}

interface WasteAudit {
  sessions: number;
  totals: { calls: number; wallSeconds: number; costUsd: number };
  bashWall: {
    calls: number;
    timed: number;
    families: BashWallFamily[];
  };
  kinds: {
    kind: string;
    count: number;
    calls: number;
    wallSeconds: number;
    costUsd: number;
    sessionsAffected: number;
  }[];
}

type PerMachineWindow<TValue> = Record<Machine, Record<Window, TValue>>;
type ExportsByLabel = Record<string, UsageExport>;

interface StudyContext {
  workspace: string;
  currentCli: string;
  waitTimelineFile: string;
  wasteAuditFile: string;
  /** The machines with documents. The maps below hold no entry for any other. */
  machines: readonly Machine[];
  importFiles: PerMachineWindow<string>;
  docs: PerMachineWindow<UsageDocument>;
  exports: PerMachineWindow<ExportsByLabel>;
}

interface SessionRow extends UsageSession {
  repo: string;
}

interface SessionRates {
  sessionCount: number;
  turns: number;
  weightedIn: number;
  cacheRead: number;
  subagentWeighted: number;
  splitWeighted: number;
}

const MACHINES: readonly Machine[] = ['local', 'work'];
const WINDOWS: readonly Window[] = ['prev', 'now'];
const EXIT_USAGE_ERROR = 2;
const TOKENS_PER_MILLION = 1e6;
const SECONDS_PER_HOUR = 3600;
const TIMEOUT_SECONDS = 120;
const SECONDS_PER_MINUTE = 60;
const PIPE_BUFFER_BYTES = 65536;
const MAX_TOP_RETRY_COMMANDS = 3;
const MAX_DOCTOR_LINE_LENGTH = 160;
const MAX_MANIFEST_LABEL_LENGTH = 40;
const MS_PER_THOUSAND = 1000;
const PERCENT_PER_HUNDRED = 100;
const STOP_TOTAL_HOOK = '(per Stop total)';
const PRE_TOOL_USE_PREFIX = 'PreToolUse';
const SUBCOMMANDS = ['wall', 'cost', 'friction', 'drift', 'cuts'] as const;

type Subcommand = (typeof SUBCOMMANDS)[number];

const REASON_KINDS: readonly (readonly [RegExp, string])[] = [
  [/^git commit/, 'git commit'],
  [/^git push/, 'git push'],
  [/^git stash/, 'git stash'],
  [/^git checkout\/restore/, 'git discard (checkout/restore/reset/clean)'],
  [/subagent write gate/, 'subagent write gate'],
  [/^Opening PRs/, 'PR/issue create'],
  [
    /read guard: (~\/\.claude\/projects|\/private\/tmp)/,
    'read guard: transcript or tool result',
  ],
  [/read guard: .*node_modules/, 'read guard: node_modules'],
  [/read guard: .*is large/, 'read guard: large file'],
  [/read guard/, 'read guard: other'],
  [/A live hunt/, 'repo rule (live hunt)'],
];
const TRANSCRIPT_READ_GUARD =
  /read guard: (~\/\.claude\/projects|\/private\/tmp)/;
const REASON_KIND_NAMES = [...new Set(REASON_KINDS.map(([, kind]) => kind))];
const OTHER_REASON_KIND = 'other';
const KIT_LINE_PATTERN =
  /installed houserules v|this CLI is v|always-loaded|resident context \(/;
const FLAG_NAMES = [
  'workspace',
  'local-now',
  'local-prev',
  'work-now',
  'work-prev',
  'wait-timeline',
  'waste-audit',
  'current-cli',
] as const;
const USAGE = `usage: usage-study.ts <${SUBCOMMANDS.join('|')}> --workspace <dir> --local-now <doc> --local-prev <doc> [--work-now <doc> --work-prev <doc>] [--wait-timeline <file>] [--waste-audit <file>] --current-cli <version>`;

/** Parses JSON the workspace wrote, trusting its shape as the caller's `TShape`. */
function parseWorkspaceJson<TShape>(text: string): TShape {
  return JSON.parse(text) as TShape;
}

function readWorkspaceJson<TShape>(path: string): TShape {
  return parseWorkspaceJson<TShape>(readFileSync(path, 'utf8'));
}

function sumOf<TItem>(
  items: readonly TItem[],
  pick: (item: TItem) => number | undefined = (item) => item as number,
): number {
  return items.reduce((total, item) => total + (pick(item) || 0), 0);
}

function computeMedian(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] as number;
  return sorted.length % 2
    ? upper
    : ((sorted[middle - 1] as number) + upper) / 2;
}

function formatPercent(part: number, whole: number, digits = 2): string {
  return whole ? ((100 * part) / whole).toFixed(digits) + '%' : 'n/a';
}

function formatInteger(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value)
    ? 'n/a'
    : Math.round(value).toLocaleString('en-US');
}

function formatQuotient(part: number, whole: number, digits: number): string {
  return whole ? (part / whole).toFixed(digits) : 'n/a';
}

function formatSignedChange(value: number, base: number): string {
  if (!base || !Number.isFinite(value)) return 'n/a';
  return `${value >= base ? '+' : ''}${((PERCENT_PER_HUNDRED * (value - base)) / base).toFixed(1)}%`;
}

function printRow(...cells: Cell[]): void {
  console.log('| ' + cells.join(' | ') + ' |');
}

function printHeader(...cells: string[]): void {
  printRow(...cells);
  printRow(...cells.map(() => '---'));
}

function collectProjects(doc: UsageDocument): UsageProject[] {
  return doc.projects.filter((project) => project.render !== 'empty');
}

function collectSessions(doc: UsageDocument): SessionRow[] {
  return collectProjects(doc).flatMap((project) =>
    project.sessions.map((session) => ({ ...session, repo: project.name })),
  );
}

function collectNewSessions(
  context: StudyContext,
  machine: Machine,
): SessionRow[] {
  const prevIds = new Set(
    collectSessions(context.docs[machine].prev).map(
      (session) => session.repo + '/' + session.id,
    ),
  );
  return collectSessions(context.docs[machine].now).filter(
    (session) => !prevIds.has(session.repo + '/' + session.id),
  );
}

function computeSessionRates(sessions: readonly SessionRow[]): SessionRates {
  const split = sessions.filter((session) => session.subagents);
  return {
    sessionCount: sessions.length,
    turns: sumOf(sessions, (session) => session.turns),
    weightedIn: sumOf(sessions, (session) => session.weightedIn),
    cacheRead: sumOf(sessions, (session) => session.cacheRead),
    subagentWeighted: sumOf(split, (session) => session.subagents?.weightedIn),
    splitWeighted: sumOf(split, (session) => session.weightedIn),
  };
}

function printRatesRow(label: string, rates: SessionRates): void {
  printRow(
    label,
    rates.sessionCount,
    formatInteger(rates.turns),
    formatInteger(rates.weightedIn),
    formatInteger(rates.turns ? rates.weightedIn / rates.turns : null),
    formatInteger(rates.turns ? rates.cacheRead / rates.turns : null),
    formatInteger(
      rates.sessionCount ? rates.weightedIn / rates.sessionCount : null,
    ),
    formatPercent(rates.subagentWeighted, rates.splitWeighted, 1),
  );
}

function computeListPricePerTurn(doc: UsageDocument): number {
  const projects = collectProjects(doc);
  return (
    sumOf(projects, (project) => project.totals?.listPrice?.total) /
    sumOf(projects, (project) => project.totals?.turns)
  );
}

function sumPreToolUseBlocks(project: UsageProject): number {
  return sumOf(
    project.hookHealth.filter((health) =>
      health.hook.startsWith(PRE_TOOL_USE_PREFIX),
    ),
    (health) => health.blocks,
  );
}

function classifyReason(reason: string): string {
  return (
    REASON_KINDS.find(([pattern]) => pattern.test(reason))?.[1] ??
    OTHER_REASON_KIND
  );
}

function findUsageProject(
  doc: UsageDocument,
  name: string,
): UsageProject | undefined {
  return doc.projects.find((project) => project.name === name);
}

function findKitVersion(
  doc: UsageDocument,
  project: string,
): string | undefined {
  return doc.summary.find((row) => row.project === project)?.kitVersion;
}

function collectExportsFromImport(
  workspace: string,
  file: string,
): ExportsByLabel {
  const text = readFileSync(join(workspace, 'imports', file), 'utf8');
  const tail = text.slice(text.indexOf('\n## Exports'));
  const exportsByLabel: ExportsByLabel = {};
  for (const match of tail.matchAll(/```json\n([\s\S]*?)\n```/g)) {
    const usageExport = parseWorkspaceJson<UsageExport>(match[1] as string);
    exportsByLabel[usageExport.meta.label] = usageExport;
  }
  return exportsByLabel;
}

function collectCurrentExports(
  workspace: string,
  machine: Machine,
): ExportsByLabel {
  const exportsDir = join(workspace, 'baseline', 'exports');
  const exportsByLabel: ExportsByLabel = {};
  for (const file of readdirSync(exportsDir)) {
    if (!file.startsWith(machine + '--')) continue;
    const usageExport = readWorkspaceJson<UsageExport>(join(exportsDir, file));
    exportsByLabel[usageExport.meta.label] = usageExport;
  }
  return exportsByLabel;
}

function buildPerMachine<TValue>(
  machines: readonly Machine[],
  build: (machine: Machine) => Record<Window, TValue>,
): PerMachineWindow<TValue> {
  return Object.fromEntries(
    machines.map((machine) => [machine, build(machine)]),
  ) as PerMachineWindow<TValue>;
}

function buildStudyContext(
  options: Omit<StudyContext, 'machines' | 'docs' | 'exports'>,
): StudyContext {
  const { workspace, importFiles } = options;
  const machines = MACHINES.filter((machine) => importFiles[machine]);
  function readDoc(file: string): UsageDocument {
    return readWorkspaceJson<UsageDocument>(join(workspace, 'baseline', file));
  }
  return {
    ...options,
    machines,
    docs: buildPerMachine(machines, (machine) => ({
      now: readDoc(`usage-${machine}.json`),
      prev: readDoc(`usage-${machine}-prev.json`),
    })),
    exports: buildPerMachine(machines, (machine) => ({
      now: collectCurrentExports(workspace, machine),
      prev: collectExportsFromImport(workspace, importFiles[machine].prev),
    })),
  };
}

function printPerMachineRates(context: StudyContext): void {
  console.log('## Per machine and window (sessions[] rows)\n');
  printHeader(
    'machine / window',
    'sessions',
    'turns',
    'weighted in',
    'weighted/turn',
    'cache read/turn',
    'weighted/session',
    'subagent share of weighted',
  );
  for (const machine of context.machines) {
    const { prev, now } = context.docs[machine];
    printRatesRow(
      `${machine} prev (whole doc)`,
      computeSessionRates(collectSessions(prev)),
    );
    printRatesRow(
      `${machine} now (whole doc)`,
      computeSessionRates(collectSessions(now)),
    );
    printRatesRow(
      `${machine} new sessions only`,
      computeSessionRates(collectNewSessions(context, machine)),
    );
  }
}

function printRateChanges(context: StudyContext): void {
  console.log('\n## Rate change against prev, per machine\n');
  printHeader(
    'machine',
    'window',
    'weighted/turn',
    'change',
    'cache read/turn',
    'change',
    'subagent share',
    'list $/turn',
    'change',
  );
  for (const machine of context.machines) {
    const { prev, now } = context.docs[machine];
    const base = computeSessionRates(collectSessions(prev));
    const basePrice = computeListPricePerTurn(prev);
    const windows: [string, SessionRow[], UsageDocument | null][] = [
      ['prev', collectSessions(prev), prev],
      ['now', collectSessions(now), now],
      ['new', collectNewSessions(context, machine), null],
    ];
    for (const [label, sessions, doc] of windows) {
      const rates = computeSessionRates(sessions);
      const weightedPerTurn = rates.weightedIn / rates.turns;
      const cacheReadPerTurn = rates.cacheRead / rates.turns;
      const listPerTurn = doc ? computeListPricePerTurn(doc) : null;
      printRow(
        machine,
        label,
        formatInteger(weightedPerTurn),
        formatSignedChange(weightedPerTurn, base.weightedIn / base.turns),
        formatInteger(cacheReadPerTurn),
        formatSignedChange(cacheReadPerTurn, base.cacheRead / base.turns),
        formatPercent(rates.subagentWeighted, rates.splitWeighted, 1),
        listPerTurn ? listPerTurn.toFixed(4) : 'n/a',
        listPerTurn ? formatSignedChange(listPerTurn, basePrice) : 'n/a',
      );
    }
  }
}

function printPerRepoTotals(context: StudyContext): void {
  console.log(
    '\n## Per repo, now against prev (totals block and list price)\n',
  );
  printHeader(
    'machine',
    'repo',
    'doc',
    'sessions',
    'turns',
    'weighted/turn',
    'cache read/turn',
    'sidechain turns %',
    'list $',
    '$/turn',
    '$/session',
  );
  for (const machine of context.machines)
    for (const window of WINDOWS)
      for (const project of collectProjects(context.docs[machine][window])) {
        const totals = project.totals;
        if (!totals) continue;
        const listTotal = totals.listPrice?.total;
        printRow(
          machine,
          project.name,
          window,
          project.sessionsStated,
          formatInteger(totals.turns),
          formatInteger(totals.weightedIn / totals.turns),
          formatInteger(totals.cacheRead / totals.turns),
          totals.sidechainPct ?? 'n/a',
          totals.listPrice && listTotal != null ? listTotal.toFixed(2) : 'n/a',
          totals.listPrice && listTotal != null
            ? formatQuotient(listTotal, totals.turns, 4)
            : 'n/a',
          totals.listPrice && listTotal != null
            ? formatQuotient(listTotal, project.sessionsStated, 2)
            : 'n/a',
        );
      }
}

function printNewSessionsPerRepo(context: StudyContext): void {
  console.log('\n## Per repo, new sessions only\n');
  printHeader(
    'machine',
    'repo',
    'sessions',
    'turns',
    'weighted/turn',
    'cache read/turn',
    'subagent share of weighted',
  );
  for (const machine of context.machines) {
    const byRepo: Record<string, SessionRow[]> = {};
    for (const session of collectNewSessions(context, machine))
      (byRepo[session.repo] ||= []).push(session);
    for (const [repo, sessions] of Object.entries(byRepo)) {
      const rates = computeSessionRates(sessions);
      printRow(
        machine,
        repo,
        rates.sessionCount,
        formatInteger(rates.turns),
        formatInteger(rates.turns ? rates.weightedIn / rates.turns : null),
        formatInteger(rates.turns ? rates.cacheRead / rates.turns : null),
        formatPercent(rates.subagentWeighted, rates.splitWeighted, 1),
      );
    }
  }
}

interface ModelMixRow {
  model: string;
  weighted: number;
  output: number;
  estimate: number;
  isPriced: boolean;
}

function collectModelMix(sessions: readonly SessionRow[]): ModelMixRow[] {
  const byModel: Record<string, { weighted: number; output: number }> = {};
  for (const session of sessions)
    for (const entry of session.models) {
      const bucket = (byModel[entry.model] ||= { weighted: 0, output: 0 });
      bucket.weighted += entry.weightedIn;
      bucket.output += entry.output;
    }
  return Object.entries(byModel).map(([model, bucket]) => {
    const price = lookupModelPrice(model);
    const estimate = price
      ? (bucket.weighted * price.input + bucket.output * price.output) /
        TOKENS_PER_MILLION
      : 0;
    return { model, ...bucket, estimate, isPriced: !!price };
  });
}

function printModelMix(context: StudyContext): void {
  console.log(
    '\n## Model mix (sessions[].models[]), estimated list $ = weightedIn x input + output x output',
  );
  console.log(
    'The estimate prices cache reads at 0.1x input, so it overstates models whose table cache multiple is lower. The ratio column compares the estimate to the sum of the printed list price totals.\n',
  );
  for (const machine of context.machines)
    for (const which of ['prev', 'now', 'new'] as const) {
      const sessions =
        which === 'new'
          ? collectNewSessions(context, machine)
          : collectSessions(context.docs[machine][which]);
      const rows = collectModelMix(sessions);
      const estimateTotal = sumOf(rows, (row) => row.estimate);
      const weightedTotal = sumOf(rows, (row) => row.weighted);
      const listed =
        which === 'new'
          ? null
          : sumOf(
              collectProjects(context.docs[machine][which]),
              (project) => project.totals?.listPrice?.total,
            );
      const listedSummary = listed
        ? `, printed list price $${listed.toFixed(2)}, ratio ${(estimateTotal / listed).toFixed(3)}`
        : '';
      console.log(
        `### ${machine} ${which}: ${sessions.length} sessions, estimate $${estimateTotal.toFixed(0)}${listedSummary}\n`,
      );
      printHeader(
        'model',
        'weighted in',
        'share of weighted',
        'output',
        'est $',
        'share of est $',
      );
      const ranked = rows.sort(
        (a, b) => b.estimate - a.estimate || b.weighted - a.weighted,
      );
      for (const row of ranked)
        printRow(
          row.model,
          formatInteger(row.weighted),
          formatPercent(row.weighted, weightedTotal, 1),
          formatInteger(row.output),
          row.isPriced ? row.estimate.toFixed(0) : 'unpriced',
          formatPercent(row.estimate, estimateTotal, 1),
        );
      console.log('');
    }
}

function printCostStudy(context: StudyContext): void {
  printPerMachineRates(context);
  printRateChanges(context);
  printPerRepoTotals(context);
  printNewSessionsPerRepo(context);
  printModelMix(context);
}

function printWaitGroups(waits: readonly Wait[]): void {
  printHeader(
    'waiter',
    'awaited',
    'charge',
    'waits',
    'seconds',
    'hours',
    'otherWork yes',
    'otherWork yes seconds',
  );
  const groups: Record<
    string,
    { count: number; seconds: number; otherCount: number; otherSeconds: number }
  > = {};
  for (const wait of waits) {
    const key = [
      wait.waiter === 'main' ? 'main' : 'subagent',
      wait.awaited.split(' ')[0],
      wait.charge,
    ].join('|');
    const group = (groups[key] ||= {
      count: 0,
      seconds: 0,
      otherCount: 0,
      otherSeconds: 0,
    });
    group.count++;
    group.seconds += wait.seconds;
    if (wait.otherWork === 'yes') {
      group.otherCount++;
      group.otherSeconds += wait.seconds;
    }
  }
  const ranked = Object.entries(groups).sort(
    (a, b) => b[1].seconds - a[1].seconds,
  );
  for (const [key, group] of ranked)
    printRow(
      ...key.split('|'),
      group.count,
      group.seconds.toFixed(0),
      (group.seconds / SECONDS_PER_HOUR).toFixed(2),
      group.otherCount,
      group.otherSeconds.toFixed(0),
    );
}

function printWaitSummaries(waits: readonly Wait[]): void {
  const mainAgent = waits.filter(
    (wait) => wait.waiter === 'main' && wait.awaited !== 'user',
  );
  console.log(
    `\nmain waits on anything but the user: ${mainAgent.length} waits, ${sumOf(mainAgent, (wait) => wait.seconds).toFixed(0)} s, median ${computeMedian(mainAgent.map((wait) => wait.seconds)) ?? 'n/a'} s`,
  );
  const mainUser = waits.filter(
    (wait) => wait.waiter === 'main' && wait.awaited === 'user',
  );
  console.log(
    `main waits on the user: ${mainUser.length} waits, ${sumOf(mainUser, (wait) => wait.seconds).toFixed(0)} s`,
  );
  const withOtherWork = waits.filter((wait) => wait.otherWork === 'yes');
  console.log(
    `waits with other work available: ${withOtherWork.length}, ${sumOf(withOtherWork, (wait) => wait.seconds).toFixed(0)} s`,
  );
  const ownTimer = waits.filter((wait) =>
    /^(keepalive|sleep)/.test(wait.endedBy),
  );
  console.log(
    `waits ended by the waiter's own timer: ${ownTimer.length}, ${sumOf(ownTimer, (wait) => wait.seconds).toFixed(0)} s, of which awaited something owed: ${ownTimer.filter((wait) => wait.awaited !== wait.endedBy).length}`,
  );
  const timerGroups: Record<
    string,
    { count: number; seconds: number; sessions: Set<string> }
  > = {};
  for (const wait of ownTimer) {
    const key = `${wait.waiter === 'main' ? 'main' : 'subagent'}, awaited ${wait.awaited.split(' ')[0]}`;
    const group = (timerGroups[key] ||= {
      count: 0,
      seconds: 0,
      sessions: new Set(),
    });
    group.count++;
    group.seconds += wait.seconds;
    group.sessions.add(wait.session);
  }
  for (const [key, group] of Object.entries(timerGroups))
    console.log(
      `  ${key}: ${group.count} waits, ${group.seconds.toFixed(0)} s, ${group.sessions.size} sessions`,
    );
  const mainWithOtherWork = waits.filter(
    (wait) =>
      wait.waiter === 'main' &&
      wait.awaited !== 'user' &&
      wait.otherWork === 'yes',
  );
  console.log(
    `main waits on anything but the user with other work available: ${mainWithOtherWork.length}, ${sumOf(mainWithOtherWork, (wait) => wait.seconds).toFixed(0)} s`,
  );
  const days: Record<string, number> = {};
  for (const wait of waits) {
    const day = wait.start.slice(0, 10);
    days[day] = (days[day] || 0) + 1;
  }
  const dayList = Object.entries(days)
    .sort()
    .map(([day, count]) => `${day} ${count}`)
    .join(', ');
  console.log(`waits by start day: ${dayList}`);
}

function printWasteAuditWall(
  context: StudyContext,
  waits: readonly Wait[],
): void {
  const audit = readWorkspaceJson<WasteAudit>(
    join(context.workspace, 'baseline', context.wasteAuditFile),
  );
  const mainAgent = waits.filter(
    (wait) => wait.waiter === 'main' && wait.awaited !== 'user',
  );
  console.log(
    `\n${context.wasteAuditFile}: ${audit.sessions} sessions, ${audit.totals.calls} requests, wall ${audit.totals.wallSeconds.toFixed(0)} s, cost $${audit.totals.costUsd.toFixed(2)}`,
  );
  console.log(
    `main-agent waits on anything but the user as a share of waste-audit wall: ${formatPercent(
      sumOf(mainAgent, (wait) => wait.seconds),
      audit.totals.wallSeconds,
      1,
    )}`,
  );
  console.log(
    `bashWall (main chains only): ${audit.bashWall.calls} calls, ${audit.bashWall.timed} timed, ${formatInteger(sumOf(audit.bashWall.families, (family) => family.seconds))} s in the 15 listed families`,
  );
  printHeader('family', 'calls', 'unscoped', 'seconds', 'median s', 'p90 s');
  for (const family of audit.bashWall.families)
    printRow(
      family.family,
      family.calls,
      family.unscopedCalls,
      family.seconds.toFixed(0),
      family.medianSeconds,
      family.p90Seconds,
    );
}

function printStopHooksPerExport(context: StudyContext): void {
  console.log(
    '\n## Stop hooks per export, prev against now (hooks.stopHooks, "(per Stop total)" row)\n',
  );
  printHeader(
    'machine',
    'repo',
    'doc',
    'kit',
    'Stop runs',
    'p50 ms',
    'p95 ms',
    'max ms',
    'timeouts (>=120 s)',
    'slow runs (>1 s)',
    'slow share',
    'timeout floor min',
  );
  for (const machine of context.machines) {
    const { prev, now } = context.exports[machine];
    for (const repo of new Set([...Object.keys(prev), ...Object.keys(now)]))
      for (const window of WINDOWS) {
        const usageExport = context.exports[machine][window][repo];
        if (!usageExport) continue;
        const total = usageExport.hooks.stopHooks.find(
          (hook) => hook.hook === STOP_TOTAL_HOOK,
        );
        const kit = findKitVersion(context.docs[machine][window], repo);
        if (!total) {
          printRow(machine, repo, window, kit, 0, '', '', '', '', '', '', '');
          continue;
        }
        printRow(
          machine,
          repo,
          window,
          kit,
          total.runs,
          total.p50,
          total.p95,
          total.max,
          total.timeouts,
          total.slowRuns ?? 'absent',
          total.slowRuns != null
            ? formatPercent(total.slowRuns, total.runs, 1)
            : '',
          ((total.timeouts * TIMEOUT_SECONDS) / SECONDS_PER_MINUTE).toFixed(0),
        );
      }
  }
}

function printStopScripts(context: StudyContext): void {
  console.log(
    '\n## Stop scripts, now (hooks.stopHooks rows other than the total)\n',
  );
  printHeader(
    'machine',
    'repo',
    'script',
    'runs',
    'p50',
    'p95',
    'max',
    'timeouts',
    'slow',
  );
  for (const machine of context.machines)
    for (const [repo, usageExport] of Object.entries(
      context.exports[machine].now,
    ))
      for (const hook of usageExport.hooks.stopHooks)
        if (hook.hook !== STOP_TOTAL_HOOK)
          printRow(
            machine,
            repo,
            '`' + hook.hook + '`',
            hook.runs,
            hook.p50,
            hook.p95,
            hook.max,
            hook.timeouts,
            hook.slowRuns,
          );
}

function printTimedOutStopRuns(context: StudyContext): void {
  console.log('\n## Timed-out Stop runs by date (stopHooks[].timedOutRuns)\n');
  for (const machine of context.machines)
    for (const window of WINDOWS)
      for (const [repo, usageExport] of Object.entries(
        context.exports[machine][window],
      ))
        for (const hook of usageExport.hooks.stopHooks)
          printTimedOutHook(`${machine} ${window} ${repo}`, hook);
}

function printTimedOutHook(label: string, hook: StopHookRow): void {
  if (!hook.timedOutRuns) return;
  const byDay: Record<string, number> = {};
  for (const run of hook.timedOutRuns) {
    const day = run.date.slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
  }
  const last = Object.keys(byDay).sort().at(-1);
  const dayList = Object.entries(byDay)
    .sort()
    .map(([day, count]) => `${day} ${count}`)
    .join(', ');
  console.log(
    `- ${label} ${hook.hook}: ${hook.timedOutRuns.length} runs in ${new Set(hook.timedOutRuns.map((run) => run.session)).size} sessions, by day ${dayList}, last ${last}`,
  );
}

function printOtherHookLatency(context: StudyContext): void {
  console.log('\n## Other hook latency (hookHealth), prev against now\n');
  printHeader(
    'machine',
    'repo',
    'hook',
    'prev fires',
    'prev p50/p95/max ms',
    'now fires',
    'now p50/p95/max ms',
  );
  for (const machine of context.machines)
    for (const project of context.docs[machine].now.projects) {
      const prevProject = findUsageProject(
        context.docs[machine].prev,
        project.name,
      );
      for (const health of project.hookHealth) {
        if (health.hook.startsWith(PRE_TOOL_USE_PREFIX)) continue;
        const before = prevProject?.hookHealth.find(
          (candidate) => candidate.hook === health.hook,
        );
        printRow(
          machine,
          project.name,
          health.hook,
          before ? before.fires : 0,
          before ? `${before.p50ms}/${before.p95ms}/${before.maxms}` : '',
          health.fires,
          `${health.p50ms}/${health.p95ms}/${health.maxms}`,
        );
      }
    }
}

function printGuardRunLog(context: StudyContext): void {
  console.log('\n## Guard hook run log (hooks.runLog.guard), now\n');
  printHeader('machine', 'repo', 'runs', 'median ms', 'total s');
  for (const machine of context.machines)
    for (const [repo, usageExport] of Object.entries(
      context.exports[machine].now,
    )) {
      const runLog = usageExport.hooks.runLog;
      if (!runLog) continue;
      printRow(
        machine,
        repo,
        runLog.guard.runs,
        runLog.guard.medianMilliseconds.toFixed(1),
        runLog.guard.totalSeconds,
      );
    }
}

function printBashWallPerExport(context: StudyContext): void {
  console.log(
    '\n## Bash wall per export, now (bashWall, subagents included)\n',
  );
  printHeader(
    'machine',
    'repo',
    'calls',
    'timed',
    'background',
    'listed seconds',
    'top family',
    'top seconds',
  );
  for (const machine of context.machines)
    for (const [repo, usageExport] of Object.entries(
      context.exports[machine].now,
    )) {
      const bashWall = usageExport.bashWall;
      if (!bashWall) continue;
      const top = bashWall.families[0];
      printRow(
        machine,
        repo,
        bashWall.calls,
        bashWall.timed,
        bashWall.background,
        formatInteger(sumOf(bashWall.families, (family) => family.seconds)),
        top ? top.family : '',
        top ? formatInteger(top.seconds) : '',
      );
    }
}

function printWallStudy(context: StudyContext): void {
  const timeline = readWorkspaceJson<{ waits: Wait[] }>(
    join(context.workspace, 'baseline', context.waitTimelineFile),
  );
  const waits = timeline.waits;
  console.log(
    `## ${context.waitTimelineFile}: ${waits.length} waits, ${new Set(waits.map((wait) => wait.session)).size} sessions\n`,
  );
  printWaitGroups(waits);
  printWaitSummaries(waits);
  printWasteAuditWall(context, waits);
  printStopHooksPerExport(context);
  printStopScripts(context);
  printTimedOutStopRuns(context);
  printOtherHookLatency(context);
  printGuardRunLog(context);
  printBashWallPerExport(context);
}

function printGuardBlocksByKind(context: StudyContext): void {
  console.log(
    '## Guard blocks by reason kind (guardReasons[]), prev against now\n',
  );
  printHeader(
    'machine',
    'doc',
    'Bash calls',
    'hookHealth PreToolUse blocks',
    'blocks per 1,000 Bash',
    'guardReasons blocks',
    ...REASON_KIND_NAMES,
  );
  const kinds = REASON_KIND_NAMES;
  for (const machine of context.machines)
    for (const window of WINDOWS) {
      const projects = context.docs[machine][window].projects;
      const byKind = Object.fromEntries(kinds.map((kind) => [kind, 0]));
      for (const project of projects)
        for (const reason of project.guardReasons)
          byKind[classifyReason(reason.reason)] =
            (byKind[classifyReason(reason.reason)] ?? 0) + reason.blocks;
      const reasoned = sumOf(projects, (project) =>
        sumOf(project.guardReasons, (reason) => reason.blocks),
      );
      const blocks = sumOf(projects, sumPreToolUseBlocks);
      const bash = sumOf(projects, (project) => project.bashCalls);
      printRow(
        machine,
        window,
        formatInteger(bash),
        blocks,
        formatQuotient(MS_PER_THOUSAND * blocks, bash, 2),
        reasoned,
        ...kinds.map((kind) => byKind[kind]),
      );
    }
}

function printGuardBlocksPerRepo(context: StudyContext): void {
  console.log('\n## Guard blocks per repo, prev against now\n');
  printHeader(
    'machine',
    'repo',
    'prev blocks',
    'now blocks',
    'new blocks',
    'prev Bash',
    'now Bash',
    'new blocks per 1,000 new Bash',
  );
  for (const machine of context.machines)
    for (const project of context.docs[machine].now.projects) {
      const prevProject = findUsageProject(
        context.docs[machine].prev,
        project.name,
      );
      const prevBlocks = prevProject ? sumPreToolUseBlocks(prevProject) : 0;
      const nowBlocks = sumPreToolUseBlocks(project);
      const prevBash = prevProject?.bashCalls ?? 0;
      const nowBash = project.bashCalls ?? 0;
      printRow(
        machine,
        project.name,
        prevBlocks,
        nowBlocks,
        nowBlocks - prevBlocks,
        prevBash,
        nowBash,
        machine === 'local' && nowBash > prevBash
          ? (
              (MS_PER_THOUSAND * (nowBlocks - prevBlocks)) /
              (nowBash - prevBash)
            ).toFixed(2)
          : 'n/a',
      );
    }
}

function printExportGuardRows(context: StudyContext): void {
  console.log(
    '\n## Export guard rows (guard[]) against document guardReasons, Read blocks on own transcripts\n',
  );
  printHeader(
    'machine',
    'doc',
    'export rows',
    'export rows with reason',
    'guardReasons blocks',
    'Read blocks',
    'Read blocks on transcripts or tool results',
  );
  for (const machine of context.machines)
    for (const window of WINDOWS) {
      const rows = Object.values(context.exports[machine][window]).flatMap(
        (usageExport) => usageExport.guard || [],
      );
      const reasons = context.docs[machine][window].projects.flatMap(
        (project) => project.guardReasons,
      );
      const readReasons = reasons.filter(
        (reason) => reason.guard === 'PreToolUse:Read',
      );
      printRow(
        machine,
        window,
        rows.length,
        rows.filter((row) => row.reason).length,
        sumOf(reasons, (reason) => reason.blocks),
        sumOf(readReasons, (reason) => reason.blocks),
        sumOf(
          readReasons.filter((reason) =>
            TRANSCRIPT_READ_GUARD.test(reason.reason),
          ),
          (reason) => reason.blocks,
        ),
      );
    }
}

function printHookCrashes(context: StudyContext): void {
  console.log(
    '\n## Hook crashes: crashSignatures[] and hookHealth crash and non-zero columns\n',
  );
  printHeader(
    'machine',
    'doc',
    'repo',
    'crash signatures',
    'hookHealth crashes',
    'non-zero not blocks',
  );
  for (const machine of context.machines)
    for (const window of WINDOWS)
      for (const project of context.docs[machine][window].projects) {
        const signatures = project.crashSignatures
          .map((crash) => `${crash.count}x ${crash.signature}`)
          .join('; ');
        const crashes = sumOf(project.hookHealth, (health) => health.crashes);
        const nonZeroNotBlocks = sumOf(
          project.hookHealth,
          (health) => health.nonZero - health.blocks - health.crashes,
        );
        if (signatures || crashes || nonZeroNotBlocks)
          printRow(
            machine,
            window,
            project.name,
            signatures || 'none',
            crashes,
            nonZeroNotBlocks,
          );
      }
}

function printDoctorExits(context: StudyContext): void {
  console.log('\n## Doctor exits (installHealth)\n');
  printHeader(
    'machine',
    'repo',
    'prev CLI',
    'prev exit',
    'now CLI',
    'now exit',
    'now ERROR lines',
    'now WARN lines',
    'now stale-file WARNs',
    'summary line present',
  );
  for (const machine of context.machines)
    for (const project of context.docs[machine].now.projects) {
      const prevHealth = findUsageProject(
        context.docs[machine].prev,
        project.name,
      )?.installHealth;
      const health = project.installHealth;
      if (!health) continue;
      const lines = health.lines;
      printRow(
        machine,
        project.name,
        prevHealth ? `${prevHealth.cliSource} ${prevHealth.cliVersion}` : '',
        prevHealth?.exit ?? '',
        `${health.cliSource} ${health.cliVersion}`,
        health.exit,
        lines.filter((line) => line.startsWith('✗ ERROR')).length,
        lines.filter((line) => line.startsWith('! WARN')).length,
        lines.filter((line) => /: stale\./.test(line)).length,
        lines.some((line) =>
          /error\(s\), \d+ warning|installation healthy/.test(line),
        )
          ? 'yes'
          : 'no',
      );
    }
}

function printFrictionRates(context: StudyContext): void {
  console.log(
    '\n## Friction keys per machine (friction{}), prev against now, as rates\n',
  );
  printHeader(
    'machine',
    'doc',
    'sessions',
    'compacted sessions',
    'compacted share',
    'Bash retry runs',
    'retries per 1,000 Bash',
    'rejected',
    'interrupted',
    'denials per 100 sessions',
  );
  for (const machine of context.machines)
    for (const window of WINDOWS) {
      const projects = collectProjects(context.docs[machine][window]).filter(
        (project) => project.friction,
      );
      const sessionCount = sumOf(projects, (project) => project.sessionsStated);
      const compacted = sumOf(
        projects,
        (project) => project.friction?.compaction.count,
      );
      const retryRuns = sumOf(
        projects,
        (project) => project.friction?.bashRetries.runs,
      );
      const bash = sumOf(projects, (project) => project.bashCalls);
      // Denials come from the export: a document section cut at 64 KiB loses its denials line.
      const exportsInWindow = Object.values(context.exports[machine][window]);
      const rejected = sumOf(
        exportsInWindow,
        (usageExport) => usageExport.friction?.denials.length,
      );
      const interrupted = sumOf(
        exportsInWindow,
        (usageExport) => usageExport.friction?.interrupts,
      );
      printRow(
        machine,
        window,
        sessionCount,
        compacted,
        formatPercent(compacted, sessionCount, 1),
        retryRuns,
        formatQuotient(MS_PER_THOUSAND * retryRuns, bash, 2),
        rejected,
        interrupted,
        formatQuotient(
          PERCENT_PER_HUNDRED * (rejected + interrupted),
          sessionCount,
          1,
        ),
      );
    }
}

function printFrictionPerRepo(context: StudyContext): void {
  console.log('\n## Friction keys per repo, now\n');
  printHeader(
    'machine',
    'repo',
    'sessions',
    'compacted',
    'retry runs',
    'repeated calls',
    'rejected',
    'interrupted',
    'top retry commands',
  );
  for (const machine of context.machines)
    for (const project of collectProjects(context.docs[machine].now)) {
      const friction = project.friction;
      if (!friction) continue;
      const usageExport = context.exports[machine].now[project.name];
      printRow(
        machine,
        project.name,
        project.sessionsStated,
        friction.compaction.count,
        friction.bashRetries.runs,
        friction.bashRetries.repeatedCalls,
        usageExport?.friction?.denials.length,
        usageExport?.friction?.interrupts,
        friction.bashRetries.top
          .slice(0, MAX_TOP_RETRY_COMMANDS)
          .map((entry) => `${entry.command} x${entry.count}`)
          .join(', '),
      );
    }
}

function printWasteAuditKinds(context: StudyContext): void {
  const audit = readWorkspaceJson<WasteAudit>(
    join(context.workspace, 'baseline', context.wasteAuditFile),
  );
  console.log(
    `\n## ${context.wasteAuditFile} kinds (${audit.sessions} local sessions)\n`,
  );
  printHeader('kind', 'count', 'calls', 'wall s', 'cost $', 'sessions');
  for (const kind of audit.kinds)
    printRow(
      kind.kind,
      kind.count,
      kind.calls,
      kind.wallSeconds.toFixed(0),
      kind.costUsd.toFixed(2),
      kind.sessionsAffected,
    );
}

function printFrictionStudy(context: StudyContext): void {
  printGuardBlocksByKind(context);
  printGuardBlocksPerRepo(context);
  printExportGuardRows(context);
  printHookCrashes(context);
  printDoctorExits(context);
  printFrictionRates(context);
  printFrictionPerRepo(context);
  printWasteAuditKinds(context);
}

function parseMajorMinor(version: string): [major: number, minor: number] {
  const [major, minor] = version.split('.').map(Number);
  return [major ?? 0, minor ?? 0];
}

function computeMinorsBehind(
  version: string,
  currentCli: string,
): number | string {
  const [major, minor] = parseMajorMinor(version);
  const [currentMajor, currentMinor] = parseMajorMinor(currentCli);
  return major === currentMajor ? currentMinor - minor : 'major';
}

function printKitVersionBehind(context: StudyContext): void {
  console.log(
    `## Kit version behind ${context.currentCli} (summary[]), prev against now\n`,
  );
  printHeader(
    'machine',
    'repo',
    'prev kit',
    'prev installed',
    'now kit',
    'now installed',
    'minors behind',
    'sessions now',
    'new sessions',
    'turns now',
    'weighted now',
  );
  for (const machine of context.machines) {
    const newSessions = collectNewSessions(context, machine);
    for (const row of context.docs[machine].now.summary) {
      const before = context.docs[machine].prev.summary.find(
        (candidate) => candidate.project === row.project,
      );
      const project = findUsageProject(context.docs[machine].now, row.project);
      printRow(
        machine,
        row.project,
        before?.kitVersion ?? '',
        before?.installedAt ?? '',
        row.kitVersion,
        row.installedAt,
        computeMinorsBehind(row.kitVersion, context.currentCli),
        row.sessions,
        newSessions.filter((session) => session.repo === row.project).length,
        formatInteger(row.turns),
        formatInteger(project?.totals?.weightedIn ?? 0),
      );
    }
  }
}

function printWeightedOnBehindKit(context: StudyContext): void {
  console.log(
    '\n## Weighted input on a kit behind current, per machine (now and new sessions)\n',
  );
  printHeader(
    'machine',
    'window',
    'sessions on a behind kit',
    'of sessions',
    'weighted on a behind kit',
    'share of weighted',
  );
  for (const machine of context.machines)
    for (const which of ['now', 'new'] as const) {
      const sessions =
        which === 'new'
          ? collectNewSessions(context, machine)
          : collectSessions(context.docs[machine].now);
      const behindProjects = new Set(
        context.docs[machine].now.summary
          .filter((row) => row.kitVersion !== context.currentCli)
          .map((row) => row.project),
      );
      const onBehindKit = sessions.filter((session) =>
        behindProjects.has(session.repo),
      );
      const behindWeighted = sumOf(
        onBehindKit,
        (session) => session.weightedIn,
      );
      printRow(
        machine,
        which,
        onBehindKit.length,
        sessions.length,
        formatInteger(behindWeighted),
        formatPercent(
          behindWeighted,
          sumOf(sessions, (session) => session.weightedIn),
          1,
        ),
      );
    }
}

function printExportKitVersions(context: StudyContext): void {
  console.log(
    '\n## Export kitVersions rows (source:version counts), prev and now\n',
  );
  printHeader(
    'machine',
    'doc',
    'repo',
    'export CLI',
    'manifest kit',
    'rows',
    'banner rows',
    'recorded rows',
    'recorded rows reading the export CLI',
    'banner versions',
  );
  for (const machine of context.machines)
    for (const window of WINDOWS)
      for (const [repo, usageExport] of Object.entries(
        context.exports[machine][window],
      )) {
        const rows = usageExport.kitVersions?.rows ?? [];
        const banners = rows.filter((row) => row.source === 'banner');
        const bannerCounts: Record<string, number> = {};
        for (const row of banners)
          bannerCounts[row.version] = (bannerCounts[row.version] || 0) + 1;
        printRow(
          machine,
          window,
          repo,
          usageExport.meta.cliVersion,
          findKitVersion(context.docs[machine][window], repo),
          rows.length,
          banners.length,
          rows.length - banners.length,
          rows.filter(
            (row) =>
              row.source !== 'banner' &&
              row.version === usageExport.meta.cliVersion,
          ).length,
          Object.entries(bannerCounts)
            .map(([version, count]) => `${version}:${count}`)
            .join(' '),
        );
      }
}

function printDoctorVersionLines(context: StudyContext): void {
  console.log('\n## Doctor version and update lines (installHealth)\n');
  for (const machine of context.machines)
    for (const project of context.docs[machine].now.projects)
      for (const line of project.installHealth?.lines ?? [])
        if (KIT_LINE_PATTERN.test(line))
          console.log(
            `- ${machine} ${project.name}: ${line.slice(0, MAX_DOCTOR_LINE_LENGTH)}`,
          );
}

function printDriftStudy(context: StudyContext): void {
  printKitVersionBehind(context);
  printWeightedOnBehindKit(context);
  printExportKitVersions(context);
  printDoctorVersionLines(context);
}

/**
 * Prints, per project of each imports document, the bytes of its `report --import` text inside
 * the document fence, from the "N session(s):" line to the closing fence. 65,536 means the text
 * stopped at the 64 KiB pipe buffer, and the sections after the cut are absent from the document
 * and its usage JSON.
 */
function printCutsStudy(context: StudyContext): void {
  printHeader(
    'document',
    'project',
    'bytes',
    'cut at 64 KiB',
    'last `-- section --` before the cut',
    'last line',
  );
  for (const machine of context.machines)
    for (const window of WINDOWS) {
      const file = context.importFiles[machine][window];
      const lines = readFileSync(
        join(context.workspace, 'imports', file),
        'utf8',
      ).split('\n');
      const exportsAt = lines.indexOf('## Exports');
      let name: string | null = null;
      let sessionAt = -1;
      for (let index = 0; index < exportsAt; index++) {
        const line = lines[index] as string;
        if (line.startsWith('### ')) {
          name = line.slice(4);
          sessionAt = -1;
        }
        if (name && sessionAt < 0 && /^\d+ session\(s\):$/.test(line))
          sessionAt = index;
        if (name && sessionAt >= 0 && line === '```') {
          const body = lines.slice(sessionAt, index);
          const bytes = Buffer.byteLength(body.join('\n'));
          const lastSection = [...body]
            .reverse()
            .find((candidate) => /^-- .* --$/.test(candidate));
          printRow(
            file,
            name,
            bytes,
            bytes === PIPE_BUFFER_BYTES - 1 || bytes === PIPE_BUFFER_BYTES
              ? 'yes'
              : 'no',
            lastSection ?? '',
            '`' + (body.at(-1) ?? '').slice(0, MAX_MANIFEST_LABEL_LENGTH) + '`',
          );
          name = null;
        }
      }
    }
}

const STUDIES: Record<Subcommand, (context: StudyContext) => void> = {
  wall: printWallStudy,
  cost: printCostStudy,
  friction: printFrictionStudy,
  drift: printDriftStudy,
  cuts: printCutsStudy,
};

function isSubcommand(value: string | undefined): value is Subcommand {
  return SUBCOMMANDS.some((name) => name === value);
}

function exitWithUsage(): never {
  console.error(USAGE);
  process.exit(EXIT_USAGE_ERROR);
}

function runCommandLine(): void {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: Object.fromEntries(
        FLAG_NAMES.map((name) => [name, { type: 'string' as const }]),
      ),
    });
  } catch {
    exitWithUsage();
  }
  const { values, positionals } = parsed;
  const subcommand = positionals[0];
  const workspace = values['workspace'];
  const localNow = values['local-now'];
  const localPrev = values['local-prev'];
  const workNow = values['work-now'];
  const workPrev = values['work-prev'];
  const currentCli = values['current-cli'];
  if (
    !isSubcommand(subcommand) ||
    positionals.length !== 1 ||
    !workspace ||
    !localNow ||
    !localPrev ||
    !workNow !== !workPrev ||
    !currentCli
  )
    return exitWithUsage();
  const importFiles = {
    local: { now: localNow, prev: localPrev },
    ...(workNow && workPrev && { work: { now: workNow, prev: workPrev } }),
  };
  const context = buildStudyContext({
    workspace,
    currentCli,
    waitTimelineFile: values['wait-timeline'] ?? 'wait-timeline.json',
    wasteAuditFile: values['waste-audit'] ?? 'waste-audit.json',
    importFiles: importFiles as PerMachineWindow<string>,
  });
  STUDIES[subcommand](context);
}

runCommandLine();
