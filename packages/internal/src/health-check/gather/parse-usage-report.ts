#!/usr/bin/env node
// Parses a houserules usage report document into the usage@2 JSON described by SCHEMA.md.
// Usage: node parse-usage-report.ts <document> <out.json> [--schema <path>]
// Both positionals are required. `--schema` defaults to the SCHEMA.md beside this script.
// Exit codes: 0 written, 1 the document fails its own arithmetic or key-path checks, 2 bad usage.
// Node builtins only. Checks its own arithmetic and its own key paths before writing.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const args = process.argv.slice(2);
let schemaPath = fileURLToPath(new URL('./SCHEMA.md', import.meta.url));
const positional: string[] = [];

const SESSION_RE =
  /^\s{2}(\w{8})\s+turns (\S+)\s+in (\S+)\s+out (\S+)\s+cache_read (\S+)\s+cache_write (\S+)\s+tools (\S+)\s+weighted-in (\S+)(?:\s+wall (.+?))?\s*$/;
const SPLIT_RE =
  /^\s+main weighted-in (\S+) out (\S+) \| subagents weighted-in (\S+) out (\S+)\s*$/;
const MODEL_RE = /^(\S+): weighted-in (\S+) out (\S+)$/;

const MACHINE_FIELDS: Record<string, string> = {
  'Claude Code': 'claudeCode',
  Node: 'node',
  OS: 'os',
  cleanupPeriodDays: 'cleanupPeriodDays',
  disableAllHooks: 'disableAllHooks',
  outputStyle: 'outputStyle',
  'Enabled plugins': 'enabledPlugins',
  'User skills': 'userSkills',
  'User agents': 'userAgents',
  'User CLAUDE.md': 'userClaudeMd',
  'houserules on PATH': 'houseRulesOnPath',
};

const ARTIFACT_EPISODE_CELL_COUNT = 11;
const projects: Project[] = [];
let totalSessions = 0;
let totalTurns = 0;

interface SummaryRow {
  project: string | undefined;
  kitVersion: string | undefined;
  installedAt: string | undefined;
  reportCli: string | undefined;
  sessions: number;
  turns: number;
  modules: number | null;
}

interface ReportHeader {
  path: string | null;
  kitVersion: string | null;
  installedAt: string | null;
  reportCli: string | null;
  neededUpdate: string | null;
  installStyle: string | null;
  packages: string | null;
  hooksCount: number | null;
  hooks: string[];
  modulesCount: number | null;
  modules: string[];
  versionCaveat: string | null;
}

interface TokenSplit {
  weightedIn: number;
  output: number;
}

interface SessionModel extends TokenSplit {
  model: string;
}

interface Session {
  id: string;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tools: number;
  weightedIn: number;
  wall: string | null;
  main: TokenSplit | null;
  subagents: TokenSplit | null;
  models: SessionModel[];
}

interface NotPriced {
  model: string;
  weightedPct: number;
}

interface ListPrice {
  total: number;
  fresh: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

interface Totals {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  toolResults: number;
  cacheReadSharePct: number;
  weightedIn: number;
  models: string[];
  sidechainPct: number | null;
  placeholderRecords: number;
  listPrice: ListPrice | null;
  notPriced: NotPriced[];
}

interface HookHealthRow {
  hook: string;
  fires: number;
  nonZero: number;
  crashes: number;
  blocks: number;
  p50ms: number;
  p95ms: number;
  maxms: number;
}

interface CrashSignature {
  count: number;
  signature: string;
}

interface HookHealth {
  hookHealth: HookHealthRow[];
  bashCalls: number | null;
  crashSignatures: CrashSignature[];
  zshGlobRewrites: number | null;
}

interface SkillRow {
  skill: string;
  model: number;
  user: number;
  total: number;
}

interface SkillOutcome {
  skill: string;
  fired: number;
  matched: number;
  matchedGit: number | null;
  recordEntries: number | null;
  filesAdded: number | null;
  ledgerAdds: number | null;
}

interface Skills {
  rows: SkillRow[];
  toolsetActive: { active: number; total: number } | null;
  unusedLabel: string | null;
  unused: string[];
  outcomes: SkillOutcome[];
}

interface Compaction {
  count: number;
  sessions: string[];
}

interface BashRetries {
  runs: number;
  repeatedCalls: number;
  top: { session: string; count: number; command: string }[];
}

interface Denials {
  rejected: number;
  interrupted: number;
  samples: { tool: string; command: string | null }[];
}

interface ZshErrorRow {
  signature: string;
  main: number;
  subagent: number;
}

interface Friction {
  compaction: Compaction;
  toolResultBulk: { tool: string; results: number; bytes: number }[];
  bashRetries: BashRetries;
  denials: Denials;
  zshErrors?: ZshErrorRow[];
}

interface ResidentRow {
  session: string;
  recorded: boolean;
  entrypoint: string | null;
  system: number | null;
  instructions: number | null;
  skills: number | null;
  agents: number | null;
  style: number | null;
  total: number | null;
  tokens: number | null;
  nestedLoads: number | null;
  nestedBytes: number | null;
}

interface ResidentMedian {
  scope: string;
  sessions: number | null;
  totalBytes: number;
  tokens: number;
}

interface NestedLoads {
  session: string;
  loads: number;
  bytes: number;
  mainLoads: number;
  mainBytes: number;
  subagentLoads: number;
  subagentBytes: number;
  rules: { path: string; loads: number; bytes: number }[];
}

interface Resident {
  recorded: number;
  total: number;
  rows: ResidentRow[];
  medians: ResidentMedian[];
  nested: NestedLoads[];
}

interface ArtifactEpisodes {
  none: boolean;
  rows: {
    session: string;
    calls: number;
    comments: number;
    publishes: number;
    requests: number;
    wall: string;
    output: number;
    weightedIn: number;
    sharePct: number;
    model: string;
  }[];
}

interface InstallHealth {
  cliSource: string;
  cliVersion: string;
  exit: number;
  lines: string[];
}

interface GuardReason {
  guard: string;
  reason: string;
  blocks: number;
}

interface ProjectBlock {
  head: string;
  body: string[];
}

interface Project {
  name: string;
  render: string;
  header: ReportHeader;
  sessionsStated: number;
  range: { from: string; to: string } | null;
  sessions: Session[];
  totals: Totals | null;
  hookHealth: HookHealthRow[];
  bashCalls: number | null;
  crashSignatures: CrashSignature[];
  zshGlobRewrites: number | null;
  guard: string | null;
  skills: Skills | null;
  friction: Friction | null;
  resident: Resident | null;
  artifactEpisodes: ArtifactEpisodes | null;
  installHealth: InstallHealth | null;
  guardReasons: GuardReason[];
}

type MachineContext = Record<string, string | null>;

function fail(message: string): never {
  console.error(`parse-usage-report: ${message}`);
  process.exit(EXIT_FAILURE);
}

function num(s: unknown): number {
  return Number(String(s).replace(/,/g, ''));
}

/** Rows of a whitespace-aligned table: the lines after the dashes line, up to a blank line. */
function tableRows(
  sectionLines: readonly string[],
  headerPattern: RegExp,
): string[][] {
  const h = sectionLines.findIndex((l) => headerPattern.test(l));
  if (h < 0) return [];
  let i = h + 1;
  const dashes = sectionLines[i];
  if (dashes && /^\s*-+(\s+-+)*\s*$/.test(dashes)) i++;
  const rows: string[][] = [];
  for (; i < sectionLines.length; i++) {
    const row = sectionLines[i]!;
    if (row.trim() === '') break;
    rows.push(row.trim().split(/\s+/));
  }
  return rows;
}

function summaryTableLines(): string[] {
  const start = lines.findIndex((l) => /^## Summary\s*$/.test(l));
  if (start < 0) fail('no "## Summary" section');
  const tbl: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*\|/.test(line)) tbl.push(line);
    else if (tbl.length) break;
  }
  if (tbl.length < 3) fail('Summary table has no rows');
  return tbl;
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());
}

function summaryColumnIndexes(headerLine: string) {
  const heads = tableCells(headerLine).map((head) => head.toLowerCase());
  function col(prefix: string): number {
    return heads.findIndex((head) => head.startsWith(prefix));
  }
  const idx = {
    project: col('project'),
    kitVersion: col('kit version'),
    installedAt: col('installed at'),
    reportCli: col('report cli'),
    sessions: col('sessions'),
    turns: col('turns'),
    modules: col('modules'),
  };
  const required = [
    'project',
    'kitVersion',
    'installedAt',
    'reportCli',
    'sessions',
    'turns',
  ] as const;
  for (const k of required) {
    if (idx[k] < 0) fail(`Summary table has no ${k} column`);
  }
  return idx;
}

function parseSummary(): SummaryRow[] {
  const tbl = summaryTableLines();
  const idx = summaryColumnIndexes(tbl[0]!);
  return tbl.slice(2).map((line) => {
    const cells = tableCells(line);
    return {
      project: cells[idx.project],
      kitVersion: cells[idx.kitVersion],
      installedAt: cells[idx.installedAt],
      reportCli: cells[idx.reportCli],
      sessions: num(cells[idx.sessions]),
      turns: num(cells[idx.turns]),
      modules: idx.modules < 0 ? null : num(cells[idx.modules]),
    };
  });
}

function parseHeader(bullets: readonly string[]): ReportHeader {
  const byLabel = new Map<string, string>();
  for (const l of bullets) {
    const m = /^- \*\*(.+?):\*\*\s*(.*)$/.exec(l);
    if (m) byLabel.set(m[1]!, m[2]!);
  }
  function get(label: string): string | null {
    return byLabel.get(label) ?? null;
  }
  function labelled(prefix: string): {
    count: number | null;
    value: string | null;
  } {
    for (const [label, value] of byLabel) {
      const m = new RegExp(`^${prefix} \\((\\d+)\\)$`).exec(label);
      if (m) return { count: Number(m[1]), value };
    }
    return { count: null, value: null };
  }
  const kit = get('Kit version');
  const kitMatch =
    kit === null ? null : /^(\S+)(?:\s+\(installed (\S+?)\))?/.exec(kit);
  const pathValue = get('Path');
  const hooks = labelled('Hooks wired');
  const modules = labelled('Modules');
  function split(v: string | null): string[] {
    return v === null ? [] : v.split(', ').filter((s) => s.length);
  }
  return {
    path: pathValue === null ? null : pathValue.replace(/`/g, ''),
    kitVersion: kitMatch ? kitMatch[1]! : null,
    installedAt: kitMatch && kitMatch[2] ? kitMatch[2] : null,
    reportCli: get('Report produced by CLI'),
    neededUpdate: get('Needed update to run report'),
    installStyle: get('Install style'),
    packages: get('houserules packages'),
    hooksCount: hooks.count,
    hooks: split(hooks.value),
    modulesCount: modules.count,
    modules: split(modules.value),
    versionCaveat: get('Version caveat'),
  };
}

function parseSessions(bodyLines: readonly string[]): Session[] {
  const sessions: Session[] = [];
  let current: Session | null = null;
  for (const l of bodyLines) {
    const m = SESSION_RE.exec(l);
    if (m) {
      current = {
        id: m[1]!,
        turns: num(m[2]),
        input: num(m[3]),
        output: num(m[4]),
        cacheRead: num(m[5]),
        cacheWrite: num(m[6]),
        tools: num(m[7]),
        weightedIn: num(m[8]),
        wall: m[9] === undefined ? null : m[9],
        main: null,
        subagents: null,
        models: [],
      };
      sessions.push(current);
      continue;
    }
    if (!current || !/^\s{6,}\S/.test(l)) continue;
    const s = SPLIT_RE.exec(l);
    if (s) {
      current.main = { weightedIn: num(s[1]), output: num(s[2]) };
      current.subagents = { weightedIn: num(s[3]), output: num(s[4]) };
      continue;
    }
    for (const part of l.trim().split(' | ')) {
      const mm = MODEL_RE.exec(part);
      if (!mm)
        fail(`unparsed session continuation line: ${l.trim().slice(0, 80)}`);
      current.models.push({
        model: mm[1]!,
        weightedIn: num(mm[2]),
        output: num(mm[3]),
      });
    }
  }
  return sessions;
}

function parseNotPriced(text: string): NotPriced[] {
  const notPricedMatch = /^\s*not priced, no list price for: (.+?)\s*$/m.exec(
    text,
  );
  const notPriced: NotPriced[] = [];
  if (!notPricedMatch) return notPriced;
  for (const part of notPricedMatch[1]!.split(
    /, (?=\S+ \(\d+% of weighted input\))/,
  )) {
    const entryMatch = /^(\S+) \((\d+)% of weighted input\)$/.exec(part);
    if (!entryMatch) fail(`unparsed not-priced entry: ${part.slice(0, 80)}`);
    notPriced.push({
      model: entryMatch[1]!,
      weightedPct: Number(entryMatch[2]),
    });
  }
  return notPriced;
}

function parseListPrice(text: string): ListPrice | null {
  const listPriceMatch =
    /^\s*list price: \$([\d,.]+) \(fresh \$([\d,.]+), cache read \$([\d,.]+), cache write \$([\d,.]+), output \$([\d,.]+)\)\s*$/m.exec(
      text,
    );
  if (!listPriceMatch) return null;
  return {
    total: num(listPriceMatch[1]),
    fresh: num(listPriceMatch[2]),
    cacheRead: num(listPriceMatch[3]),
    cacheWrite: num(listPriceMatch[4]),
    output: num(listPriceMatch[5]),
  };
}

function parseTotals(sec: readonly string[]): Totals {
  const text = sec.join('\n');
  function req(re: RegExp, what: string): RegExpExecArray {
    const m = re.exec(text);
    if (!m) fail(`totals block lacks ${what}`);
    return m;
  }
  const a = req(
    /turns (\S+) \| fresh input (\S+) \| output (\S+)/,
    'the turns line',
  );
  const b = req(
    /cache_read (\S+) \| cache_write (\S+) \| tool_results (\S+)/,
    'the cache line',
  );
  const share = req(
    /cache-read share of input: (\d+)%/,
    'the cache-read share',
  );
  const w = req(
    /cost-weighted input-equivalent: (\S+)/,
    'the cost-weighted line',
  );
  const mod = /^\s*models: (.*?)(?: \| sidechain turns: (\d+)%)?\s*$/m.exec(
    text,
  );
  const ph = /^\s*(\S+) .*record\(s\).*placeholder/m.exec(text);
  return {
    turns: num(a[1]),
    input: num(a[2]),
    output: num(a[3]),
    cacheRead: num(b[1]),
    cacheWrite: num(b[2]),
    toolResults: num(b[3]),
    cacheReadSharePct: Number(share[1]),
    weightedIn: num(w[1]),
    models: mod ? mod[1]!.split(', ').filter((s) => s.length) : [],
    sidechainPct: mod && mod[2] !== undefined ? Number(mod[2]) : null,
    placeholderRecords: ph ? num(ph[1]) : 0,
    listPrice: parseListPrice(text),
    notPriced: parseNotPriced(text),
  };
}

function parseHookHealth(sec: readonly string[]): HookHealth {
  const hookHealth = tableRows(sec, /^\s*hook\s+fires\s/).map((t) => {
    if (t.length !== 8)
      fail(`hook health row has ${t.length} cells: ${t.join(' ')}`);
    return {
      hook: t[0]!,
      fires: num(t[1]),
      nonZero: num(t[2]),
      crashes: num(t[3]),
      blocks: num(t[4]),
      p50ms: num(t[5]),
      p95ms: num(t[6]),
      maxms: num(t[7]),
    };
  });
  const text = sec.join('\n');
  const bash = /this corpus holds ([\d,]+) Bash tool calls/.exec(text);
  const crashSignatures: CrashSignature[] = [];
  const ci = sec.findIndex((l) => /^\s*crash signatures:/.test(l));
  if (ci >= 0) {
    for (let i = ci + 1; i < sec.length && sec[i]!.trim() !== ''; i++) {
      const m = /^\s+(\d[\d,]*)\s+(.+?)\s*$/.exec(sec[i]!);
      if (m) crashSignatures.push({ count: num(m[1]), signature: m[2]! });
    }
  }
  const rewrites = /^\s*Bash guard zsh glob rewrites: ([\d,]+)\s*$/m.exec(text);
  return {
    hookHealth,
    bashCalls: bash ? num(bash[1]) : null,
    crashSignatures,
    zshGlobRewrites: rewrites ? num(rewrites[1]) : null,
  };
}

function parseGuard(sec: readonly string[]): string | null {
  const body = sec.map((l) => l.trim()).filter((l) => l.length);
  return body.length ? body.join(' ') : null;
}

function parseUnusedSkills(sec: readonly string[]): {
  unusedLabel: string | null;
  unused: string[];
} {
  let unusedLabel: string | null = null;
  let unused: string[] = [];
  for (const l of sec) {
    const m =
      /^\s*(unused here|dead skills) \(installed, zero fires\):\s*(.*?)\s*$/.exec(
        l,
      );
    if (m) {
      unusedLabel = m[1]!;
      unused = m[2]!.split(', ').filter((s) => s.length);
    }
  }
  return { unusedLabel, unused };
}

/** Fills the matched counts of one outcome from the text after `fired N,`. */
function readOutcomeDetail(
  outcome: SkillOutcome,
  detail: string,
  line: string,
): void {
  if (outcome.skill === 'changeset') {
    const c =
      /^matched (\d+) via the outcome record and (\d+) via the \d+h git window \((\d+) record entries, (\d+) files added across history\)/.exec(
        detail,
      );
    if (!c)
      fail(`unparsed changeset outcome line: ${line.trim().slice(0, 100)}`);
    outcome.matched = Number(c[1]);
    outcome.matchedGit = Number(c[2]);
    outcome.recordEntries = Number(c[3]);
    outcome.filesAdded = Number(c[4]);
    return;
  }
  const c =
    /^matched a ledger add for (\d+) \((\d+) adds? in the local ledger\)/.exec(
      detail,
    );
  if (!c)
    fail(
      `unparsed ${outcome.skill} outcome line: ${line.trim().slice(0, 100)}`,
    );
  outcome.matched = Number(c[1]);
  outcome.ledgerAdds = Number(c[2]);
}

function parseSkillOutcomes(sec: readonly string[]): SkillOutcome[] {
  const outcomes: SkillOutcome[] = [];
  for (const l of sec) {
    const m =
      /^\s*\/(changeset|backlog-add|decide):\s+fired (\d+),\s*(.*)$/.exec(l);
    if (!m) continue;
    const outcome: SkillOutcome = {
      skill: m[1]!,
      fired: Number(m[2]),
      matched: 0,
      matchedGit: null,
      recordEntries: null,
      filesAdded: null,
      ledgerAdds: null,
    };
    readOutcomeDetail(outcome, m[3]!, l);
    outcomes.push(outcome);
  }
  return outcomes;
}

function parseSkills(sec: readonly string[]): Skills {
  const rows = tableRows(sec, /^\s*skill\s+model\s+user\s+total\s*$/).map(
    (t) => ({
      skill: t[0]!,
      model: num(t[1]),
      user: num(t[2]),
      total: num(t[3]),
    }),
  );
  const ta = /toolset-active sessions: (\d+) of (\d+)/.exec(sec.join('\n'));
  const { unusedLabel, unused } = parseUnusedSkills(sec);
  return {
    rows,
    toolsetActive: ta ? { active: Number(ta[1]), total: Number(ta[2]) } : null,
    unusedLabel,
    unused,
    outcomes: parseSkillOutcomes(sec),
  };
}

function parseCompaction(text: string): Compaction {
  const comp =
    /compaction: (\d+) session\(s\) resumed from auto-compact(?: \(([^)]*)\))?/.exec(
      text,
    );
  return {
    count: comp ? Number(comp[1]) : 0,
    sessions:
      comp && comp[2] ? comp[2].split(', ').filter((s) => s.length) : [],
  };
}

function parseBashRetries(sec: readonly string[], text: string): BashRetries {
  const br = /bash retries \(.*?\): (\d+) runs, (\d+) repeated calls/.exec(
    text,
  );
  const top: BashRetries['top'] = [];
  const bi = sec.findIndex((l) => /^\s*bash retries/.test(l));
  if (bi >= 0) {
    for (let i = bi + 1; i < sec.length && sec[i]!.trim() !== ''; i++) {
      const m = /^\s+(\w{8})\s+x(\d+)\s+(.+?)\s*$/.exec(sec[i]!);
      if (!m)
        fail(`unparsed bash retries line: ${sec[i]!.trim().slice(0, 80)}`);
      top.push({ session: m[1]!, count: Number(m[2]), command: m[3]! });
    }
  }
  return {
    runs: br ? Number(br[1]) : 0,
    repeatedCalls: br ? Number(br[2]) : 0,
    top,
  };
}

function parseDenials(sec: readonly string[], text: string): Denials {
  const dn =
    /denials: (\d+) tool use\(s\) rejected by the user, (\d+) interrupted mid-call/.exec(
      text,
    );
  const samples: Denials['samples'] = [];
  const di = sec.findIndex((l) => /^\s*denials:/.test(l));
  if (di >= 0) {
    for (let i = di + 1; i < sec.length && sec[i]!.trim() !== ''; i++) {
      const m = /^\s+(\S+)(?:\s{2,}(.+?))?\s*$/.exec(sec[i]!);
      if (m)
        samples.push({
          tool: m[1]!,
          command: m[2] === undefined ? null : m[2],
        });
    }
  }
  return {
    rejected: dn ? Number(dn[1]) : 0,
    interrupted: dn ? Number(dn[2]) : 0,
    samples,
  };
}

function parseFriction(sec: readonly string[]): Friction {
  const text = sec.join('\n');
  const compaction = parseCompaction(text);
  const toolResultBulk = tableRows(sec, /^\s*tool\s+results\s+bytes\s*$/).map(
    (t) => ({
      tool: t[0]!,
      results: num(t[1]),
      bytes: num(t[2]),
    }),
  );
  const friction: Friction = {
    compaction,
    toolResultBulk,
    bashRetries: parseBashRetries(sec, text),
    denials: parseDenials(sec, text),
  };
  const zshErrors = parseZshErrors(sec);
  if (zshErrors) friction.zshErrors = zshErrors;
  return friction;
}

/** Rows of the zsh signature table, or null when the project prints none. A signature may hold spaces. */
function parseZshErrors(section: readonly string[]): ZshErrorRow[] | null {
  const header = section.findIndex((line) =>
    /^\s*signature\s+main\s+subagent\s*$/.test(line),
  );
  if (header < 0) return null;
  const rows: ZshErrorRow[] = [];
  for (let i = header + 1; i < section.length; i++) {
    const line = section[i]!;
    if (line.trim() === '') break;
    if (/^\s*-+(\s+-+)*\s*$/.test(line)) continue;
    const row = /^\s*(.+?)\s+([\d,]+)\s+([\d,]+)\s*$/.exec(line);
    if (!row) fail(`unparsed zsh errors row: ${line.trim().slice(0, 80)}`);
    rows.push({
      signature: row[1]!,
      main: num(row[2]),
      subagent: num(row[3]),
    });
  }
  return rows;
}

function parseResidentRow(t: string[]): ResidentRow {
  const session = t[0]!;
  if (t.slice(1).join(' ').startsWith('not recorded')) {
    return {
      session,
      recorded: false,
      entrypoint: null,
      system: null,
      instructions: null,
      skills: null,
      agents: null,
      style: null,
      total: null,
      tokens: null,
      nestedLoads: null,
      nestedBytes: null,
    };
  }
  const rest = t.slice(1);
  let entrypoint: string | null = null;
  if (!/^[\d,]+$/.test(rest[0] ?? '')) entrypoint = rest.shift() ?? null;
  if (rest.length !== 9)
    fail(`resident row ${session} has ${rest.length} numeric cells`);
  const nested = /^\(([\d,]+)\)$/.exec(rest[8]!);
  if (!nested)
    fail(`resident row ${session} has a malformed nested loads cell`);
  return {
    session,
    recorded: true,
    entrypoint,
    system: num(rest[0]),
    instructions: num(rest[1]),
    skills: num(rest[2]),
    agents: num(rest[3]),
    style: num(rest[4]),
    total: num(rest[5]),
    tokens: num(rest[6]),
    nestedLoads: num(rest[7]),
    nestedBytes: num(nested[1]),
  };
}

function parseResidentMedians(sec: readonly string[]): ResidentMedian[] {
  const medians: ResidentMedian[] = [];
  for (const l of sec) {
    const m = /^medians \((.+?)\): total ([\d,]+) bytes, ~tokens ([\d,]+)/.exec(
      l,
    );
    if (!m) continue;
    const scoped = /^(.+), (\d+) session\(s\)$/.exec(m[1]!);
    let scope = scoped ? scoped[1]! : m[1]!;
    if (m[1] === 'all sessions') scope = 'all';
    medians.push({
      scope,
      sessions: scoped ? Number(scoped[2]) : null,
      totalBytes: num(m[2]),
      tokens: num(m[3]),
    });
  }
  return medians;
}

function parseNestedLoads(sec: readonly string[]): NestedLoads[] {
  const nested: NestedLoads[] = [];
  let cur: NestedLoads | null = null;
  for (const l of sec) {
    const h =
      /^\s+nested loads, (\w+): (\d+) loads \(([\d,]+) bytes\)\s*$/.exec(l);
    if (h) {
      cur = {
        session: h[1]!,
        loads: Number(h[2]),
        bytes: num(h[3]),
        mainLoads: 0,
        mainBytes: 0,
        subagentLoads: 0,
        subagentBytes: 0,
        rules: [],
      };
      nested.push(cur);
      continue;
    }
    if (!cur || !/^\s{4}\S/.test(l)) continue;
    const m = /^\s+(.+?): (\d+) loads \(([\d,]+) bytes\)\s*$/.exec(l);
    if (!m) continue; // "+N more" truncation lines carry no row
    if (m[1] === 'main chain') {
      cur.mainLoads = Number(m[2]);
      cur.mainBytes = num(m[3]);
    } else if (m[1] === 'subagents') {
      cur.subagentLoads = Number(m[2]);
      cur.subagentBytes = num(m[3]);
    } else
      cur.rules.push({ path: m[1]!, loads: Number(m[2]), bytes: num(m[3]) });
  }
  return nested;
}

function parseResident(sec: readonly string[]): Resident {
  const rec = /recorded (\d+) of (\d+) session\(s\)/.exec(sec.join('\n'));
  if (!rec) fail('resident context section lacks the "recorded A of T" line');
  const rows = tableRows(sec, /^\s*session\s+entrypoint\s/).map(
    parseResidentRow,
  );
  return {
    recorded: Number(rec[1]),
    total: Number(rec[2]),
    rows,
    medians: parseResidentMedians(sec),
    nested: parseNestedLoads(sec),
  };
}

/** Lines of a top-level `## name` section, up to the next `## `. Null when the section is absent. */
function docSection(name: string): string[] | null {
  const start = lines.findIndex((line) => line === `## ${name}`);
  if (start < 0) return null;
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && !/^## /.test(lines[i]!); i++)
    out.push(lines[i]!);
  return out;
}

/** Splits a section into `**project:**` blocks: the marker line's tail, then the lines after it. */
function projectBlocks(sec: readonly string[]): Map<string, ProjectBlock> {
  const blocks = new Map<string, ProjectBlock>();
  let cur: ProjectBlock | null = null;
  for (const line of sec) {
    const match = /^\*\*(.+?):\*\*\s*(.*)$/.exec(line);
    if (match) {
      cur = { head: match[2]!, body: [] };
      blocks.set(match[1]!, cur);
    } else if (cur) cur.body.push(line);
  }
  return blocks;
}

/** The lines inside the first fence of a block, or an empty list. */
function fenced(body: readonly string[]): string[] {
  const fenceStart = body.findIndex((line) => /^```/.test(line));
  if (fenceStart < 0) return [];
  const fenceEnd = body.findIndex(
    (line, i) => i > fenceStart && /^```\s*$/.test(line),
  );
  return body.slice(fenceStart + 1, fenceEnd < 0 ? body.length : fenceEnd);
}

function parseMachine(): MachineContext | null {
  const sec = docSection('Machine context');
  if (sec === null) return null;
  const machine: MachineContext = {};
  for (const field of Object.values(MACHINE_FIELDS)) machine[field] = null;
  for (const line of sec) {
    const match = /^- \*\*(.+?):\*\*\s*(.*)$/.exec(line);
    const field = match ? MACHINE_FIELDS[match[1]!] : undefined;
    if (match && field) machine[field] = match[2]!;
  }
  return machine;
}

function parseInstallHealth(): Map<string, InstallHealth> {
  const sec = docSection('Install health');
  const byProject = new Map<string, InstallHealth>();
  if (sec === null) return byProject;
  for (const [name, block] of projectBlocks(sec)) {
    const match = /^`doctor` from (\S+) CLI (\S+), exit (\d+)\.\s*$/.exec(
      block.head,
    );
    if (!match)
      fail(`${name}: unparsed install health line: ${block.head.slice(0, 80)}`);
    byProject.set(name, {
      cliSource: match[1]!,
      cliVersion: match[2]!,
      exit: Number(match[3]),
      lines: fenced(block.body).filter((line) => line.trim().length),
    });
  }
  return byProject;
}

function parseGuardReasons(): Map<string, GuardReason[]> {
  const sec = docSection('Guard reasons');
  const byProject = new Map<string, GuardReason[]>();
  if (sec === null) return byProject;
  for (const [name, block] of projectBlocks(sec)) {
    const rows: GuardReason[] = [];
    const tableLines = fenced(block.body);
    for (const [index, line] of tableLines.entries()) {
      if (line.trim() === 'none') continue;
      if (
        /^\s+guard\s+reason\s+blocks\s*$/.test(line) ||
        /^\s+-+\s+-+/.test(line)
      )
        continue;
      const match = /^\s+(\S+)\s+(.*?)\s+(\d+)\s*$/.exec(line);
      const isLastRow = tableLines
        .slice(index + 1)
        .every((rest) => rest.trim() === '');
      // The collector copies the table up to its first blank line, so a reason holding a blank
      // line loses the rest of its row, count included. Only the last row can be cut that way.
      if (!match && isLastRow) {
        console.error(
          `parse-usage-report: ${name}: skipped a cut-off last guard reason row: ${line.trim().slice(0, 80)}`,
        );
        continue;
      }
      if (!match)
        fail(`${name}: unparsed guard reason row: ${line.trim().slice(0, 80)}`);
      rows.push({
        guard: match[1]!,
        reason: match[2]!,
        blocks: Number(match[3]),
      });
    }
    byProject.set(name, rows);
  }
  return byProject;
}

function parseArtifactEpisodes(sec: readonly string[]): ArtifactEpisodes {
  const text = sec.join('\n');
  const rows = tableRows(sec, /^\s*session\s+calls\s/).map((cells) => {
    if (cells.length < ARTIFACT_EPISODE_CELL_COUNT)
      fail(
        `artifact episode row has ${cells.length} cells: ${cells.join(' ')}`,
      );
    return {
      session: cells[0]!,
      calls: num(cells[1]),
      comments: num(cells[2]),
      publishes: num(cells[3]),
      requests: num(cells[4]),
      wall: `${cells[5]} ${cells[6]}`,
      output: num(cells[7]),
      weightedIn: num(cells[8]),
      sharePct: Number(cells[9]!.replace('%', '')),
      model: cells[10]!,
    };
  });
  return { none: /No Artifact calls were recorded/.test(text), rows };
}

/** Splits a project's lines into the parsed header above the first fence and the fenced report body. */
function splitReportBlock(
  name: string,
  sectionLines: readonly string[],
): { header: ReportHeader; body: string[] } {
  const fenceStart = sectionLines.findIndex((l) => /^```/.test(l));
  if (fenceStart < 0) fail(`${name}: no fenced report block`);
  let fenceEnd = sectionLines.findIndex(
    (l, i) => i > fenceStart && /^```\s*$/.test(l),
  );
  if (fenceEnd < 0) fenceEnd = sectionLines.length;
  return {
    header: parseHeader(sectionLines.slice(0, fenceStart)),
    body: sectionLines.slice(fenceStart + 1, fenceEnd),
  };
}

function emptyProject(name: string, header: ReportHeader): Project {
  return {
    name,
    render: 'current',
    header,
    sessionsStated: 0,
    range: null,
    sessions: [],
    totals: null,
    hookHealth: [],
    bashCalls: null,
    crashSignatures: [],
    zshGlobRewrites: null,
    guard: null,
    skills: null,
    friction: null,
    resident: null,
    artifactEpisodes: null,
    installHealth: null,
    guardReasons: [],
  };
}

function assignRange(
  project: Project,
  body: readonly string[],
  header: ReportHeader,
): void {
  const rangeMatch = body
    .map((l) =>
      /^sessions: (\d+), from (\S+) to (\S+?)(?:, \d+ headless)?\s*$/.exec(l),
    )
    .find((match) => match !== null);
  if (rangeMatch) {
    project.range = { from: rangeMatch[2]!, to: rangeMatch[3]! };
    return;
  }
  // A render with no range line is an older one. Label it with the CLI version it states.
  const stated = /^(\d+\.\d+\.\d+\S*)/.exec(header.reportCli ?? '');
  project.render = stated ? stated[1]! : 'unknown';
}

/** Groups the body's lines under their `-- name --` markers. */
function splitSections(body: readonly string[]): {
  sections: Map<string, string[]>;
  firstMarker: number;
} {
  const sections = new Map<string, string[]>();
  let firstMarker = body.length;
  let currentName: string | null = null;
  body.forEach((l, i) => {
    const m = /^-- (.+) --\s*$/.exec(l);
    if (m) {
      if (firstMarker === body.length) firstMarker = i;
      currentName = m[1]!;
      sections.set(currentName, []);
    } else if (currentName) sections.get(currentName)!.push(l);
  });
  return { sections, firstMarker };
}

function assignSections(
  project: Project,
  sections: ReadonlyMap<string, readonly string[]>,
): void {
  const totals = sections.get('totals');
  if (totals) project.totals = parseTotals(totals);
  const hookHealth = sections.get('hook health');
  if (hookHealth) {
    const h = parseHookHealth(hookHealth);
    project.hookHealth = h.hookHealth;
    project.bashCalls = h.bashCalls;
    project.crashSignatures = h.crashSignatures;
    project.zshGlobRewrites = h.zshGlobRewrites;
  }
  const guard = sections.get('guard efficacy');
  if (guard) project.guard = parseGuard(guard);
  const skills = sections.get('skills');
  if (skills) project.skills = parseSkills(skills);
  const friction = sections.get('friction');
  if (friction) project.friction = parseFriction(friction);
  const artifactEpisodes = sections.get('artifact episodes');
  if (artifactEpisodes)
    project.artifactEpisodes = parseArtifactEpisodes(artifactEpisodes);
  const resident = sections.get('resident context');
  if (resident) {
    project.resident = parseResident(resident);
  }
}

function parseProject(name: string, sectionLines: readonly string[]): Project {
  const { header, body } = splitReportBlock(name, sectionLines);
  const project = emptyProject(name, header);

  if (
    body.some((l) =>
      /^(No \.jsonl transcripts in |No transcripts found \(looked in )/.test(l),
    )
  ) {
    project.render = 'empty';
    return project;
  }

  assignRange(project, body, header);

  const statedIdx = body.findIndex((l) => /^\d+ session\(s\):\s*$/.test(l));
  if (statedIdx < 0) fail(`${name}: no "N session(s):" line`);
  project.sessionsStated = Number(/^(\d+)/.exec(body[statedIdx]!)![1]);

  const { sections, firstMarker } = splitSections(body);
  project.sessions = parseSessions(body.slice(statedIdx + 1, firstMarker));
  assignSections(project, sections);
  return project;
}

function readKeyList(path: string): Set<string> {
  const text = readFileSync(path, 'utf8').split('\n');
  const start = text.findIndex((l) => /^```keys usage\s*$/.test(l));
  if (start < 0) fail(`${path}: no "keys usage" block`);
  const set = new Set<string>();
  for (let i = start + 1; i < text.length && !/^```\s*$/.test(text[i]!); i++) {
    const t = text[i]!.trim();
    if (t) set.add(t.split(/\s+/)[0]!);
  }
  return set;
}

function walk(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    const elements: unknown[] = value;
    for (const el of elements) walk(el, `${path}[]`);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const entries: [string, unknown][] = Object.entries(value);
  for (const [k, v] of entries) {
    const p = path === '' ? k : `${path}.${k}`;
    const keyPath = Array.isArray(v) ? `${p}[]` : p;
    if (!allowed.has(keyPath))
      fail(`key path not in the "keys usage" block: ${keyPath}`);
    walk(v, p);
  }
}
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--schema') {
    const schemaArg = args[++i];
    if (!schemaArg) fail('--schema needs a path');
    schemaPath = schemaArg;
  } else positional.push(args[i]!);
}
if (positional.length !== 2) {
  console.error(
    'usage: node parse-usage-report.ts <document> <out.json> [--schema <path>]',
  );
  process.exit(EXIT_USAGE);
}
const docPath = positional[0]!;
const outPath = positional[1]!;
const docText = readFileSync(docPath, 'utf8');
const lines = docText.split('\n');

const h1 = lines
  .map((l) => /^# .*?(\d{4}-\d{2}-\d{2})\s*$/.exec(l))
  .find((match) => match !== null);
if (!h1) fail('no H1 with a YYYY-MM-DD date');

const summary = parseSummary();

const perProject = lines.findIndex((l) =>
  /^## Per-project reports\s*$/.test(l),
);
if (perProject < 0) fail('no "## Per-project reports" section');
{
  let name: string | null = null;
  let buf: string[] = [];
  function flush() {
    if (name !== null) projects.push(parseProject(name, buf));
  }
  for (let i = perProject + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^### (.+?)\s*$/.exec(line);
    if (m) {
      flush();
      name = m[1]!;
      buf = [];
    } else if (/^## /.test(line)) {
      flush();
      name = null;
    } else if (name !== null) buf.push(line);
  }
  flush();
}

const installHealth = parseInstallHealth();
const guardReasons = parseGuardReasons();
for (const p of projects) {
  p.installHealth = installHealth.get(p.name) ?? null;
  p.guardReasons = guardReasons.get(p.name) ?? [];
}

const output = {
  schema: 'usage@2',
  source: basename(docPath),
  date: h1[1]!,
  machine: parseMachine(),
  summary,
  projects,
};

for (const p of projects) {
  const row = summary.find((s) => s.project === p.name);
  if (!row) fail(`${p.name}: no row in the Summary table`);
  const turnsSum = p.sessions.reduce((a, s) => a + s.turns, 0);
  const totalTurns = p.totals ? p.totals.turns : 0;
  const pairs: [string, number, string, number][] = [
    ['sessions.length', p.sessions.length, 'sessionsStated', p.sessionsStated],
    ['sessions.length', p.sessions.length, 'Summary Sessions', row.sessions],
    ['sum of sessions[].turns', turnsSum, 'totals.turns', totalTurns],
    ['sum of sessions[].turns', turnsSum, 'Summary Turns', row.turns],
  ];
  for (const [la, a, lb, b] of pairs) {
    if (a !== b) fail(`${p.name}: ${la} is ${a} but ${lb} is ${b}`);
  }
}

const allowed = readKeyList(schemaPath);
walk(output, '');

writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
for (const p of projects) {
  const turns = p.sessions.reduce((a, s) => a + s.turns, 0);
  totalSessions += p.sessions.length;
  totalTurns += turns;
  console.log(
    `${p.name}  ${p.render}  ${p.sessions.length} sessions  ${turns} turns`,
  );
}
console.log(
  `total  ${projects.length} projects  ${totalSessions} sessions  ${totalTurns} turns`,
);
