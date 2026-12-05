#!/usr/bin/env node
/**
 * Runs the existing checkers over each kind of generated document and prints, per kind, how
 * many documents there are, how many pass, the pass share, and the rules that failed.
 *
 * Usage: node doc-conformance.ts --repo <root> --issues <issues.json> [--before <ISO>] [--json <out>]
 *
 * `--repo` and `--issues` are required (exit 2 with a usage line when missing). `--before`
 * drops history changesets committed after that time. `--json` writes
 * `{ schema: "doc-conformance@1", kinds: [{ kind, documents, passed, share, warned, checkers, rules }] }`
 * where `checkers` lists every checker the kind maps to, sorted, whether or not any failed, and each rule is `{ checker, rule, failures, examples }`, `failures` counts documents,
 * and `examples` holds at most three paths or ids. `warned` counts documents with at least one
 * warning. Nothing else is written. Checkers load from this repo's payload sources under `packages/`, never
 * from `--repo`, and none is edited.
 *
 * A document passes a kind when every mapped checker reports no error-level defect on it.
 * Warnings never fail it. Mapping:
 *
 *   plan               plan-lint (run once over a temp copy of the plans tree, see below) and
 *                      prose-lint over every .md in the workspace. Documents are the
 *                      directories holding ROADMAP.md at any depth, plus each MILESTONE.md.
 *   changeset-disk     changeset-shape, public-text, and prose-lint over `.changeset/*.md`.
 *   changeset-history  the same three over every changeset file added in git history, read
 *                      with `git log` and `git show`, filtered by `--before`.
 *   issue              public-text and prose-lint over each body in `--issues`.
 *   findings           check-findings (its `checkFindings` export) and prose-lint over each
 *                      .md under `.claude/plans/` holding a `### XX-NN` block. The destination
 *                      set is the file's own destination values plus `none`, so a destination
 *                      is checked for pairing with its action but not against a phase list.
 *
 * plan-lint takes no path and reads only `.claude/plans/<slug>` and `<milestone>/<member>`.
 * To run it per workspace without editing it, this builds a temp root whose top-level entries
 * are symlinks to the repo, except `.claude/plans`, which holds copies of the markdown files
 * with each workspace under a container such as `_archive` or `_health-checks` lifted to
 * `<container>--<name>` so plan-lint reads it as a plan. Its output lines are mapped back to
 * the original workspace paths. Findings that belong to no workspace, such as a
 * config-level one, are dropped.
 *
 * `changeset-shape` and `public-text` are small checks defined here, since no checker script
 * validates a changeset or an issue body. changeset-shape checks the frontmatter fences, the
 * release lines, a non-empty summary, and the 20-word limit the changeset writer enforces.
 * public-text flags a ledger id such as `CLI-72633f`, which the project keeps out of public
 * text. It skips the id inside a board sync marker, `<!-- houserules:entry:<id> -->`, which the
 * sync writes on purpose. An id anywhere else in the body still fails.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import {
  type Dirent,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGES = resolve(HERE, '../../../..');

const proseLintExports = await importScript(
  'plugin-prose/payload/scripts/prose-lint.mts',
);
const findingBlockExports = await importScript(
  'payload/payload/scripts/lib/finding-blocks.mts',
);
const backlogIdExports = await importScript(
  'payload/payload/scripts/lib/backlog-id.mts',
);

const checkProseExport = requireExport(proseLintExports, 'checkProse');
const checkFindingsExport = requireExport(findingBlockExports, 'checkFindings');
const parseFindingsExport = requireExport(findingBlockExports, 'parseFindings');
const backlogIdPattern = backlogIdExports['BACKLOG_ID'];

const USAGE =
  'usage: node doc-conformance.ts --repo <root> --issues <issues.json> [--before <ISO>] [--json <out>]';
const KINDS = [
  'plan',
  'changeset-disk',
  'changeset-history',
  'issue',
  'findings',
] as const;
type Kind = (typeof KINDS)[number];
const syncMarker = /<!-- houserules:entry:[A-Z][A-Z0-9]*-[0-9a-f]{6} -->/g;
const MAX_EXAMPLES = 3;
const MAX_SUMMARY_WORDS = 20;
const RELEASE_LINE = /^\s*['"]?[^'"]+?['"]?\s*:\s*(patch|minor|major)\s*$/;
const FINDING_HEAD = /^### [A-Z]{2}-\d{2} /m;
const LINT_LINE = /^(.+?)(?::(\d+))? {2}(ERROR|WARN) {2}\[([^\]]+)\] {2}/;
const KEY_SEPARATOR = '\u0000';
const PERCENT = 100;
const MAX_CHILD_OUTPUT_BYTES = 256 * 1024 * 1024;

const findingRules: readonly (readonly [
  RegExp,
  (match: RegExpExecArray) => string,
])[] = [
  [
    /^missing (.+)$/,
    (match) => `findings/missing-${match[1]!.replace(/ /g, '-')}`,
  ],
  [/^tag /, () => 'findings/invalid-tag'],
  [/^candidate action /, () => 'findings/invalid-action'],
  [/^destination "/, () => 'findings/invalid-destination'],
  [/must name/, () => 'findings/action-destination-pairing'],
  [/^evidence has no/, () => 'findings/evidence-unanchored'],
  [/^numbering gap/, () => 'findings/numbering-gap'],
  [/^no findings and no statement/, () => 'findings/no-findings-statement'],
];

type Callable = (...args: unknown[]) => unknown;

interface ProseFinding {
  rule: string;
  level: string;
}

interface Defect {
  checker: string;
  rule: string;
  level: string;
}

interface ConformanceDocument {
  id: string;
  defects: Defect[];
}

interface PlanDocument {
  id: string;
  tempRelative: string;
  originalRelative: string;
  files: string[];
}

interface RuleRow {
  checker: string;
  rule: string;
  failures: number;
  examples: string[];
}

interface KindSummary {
  kind: Kind;
  documents: number;
  passed: number;
  share: number | null;
  warned: number;
  checkers: string[];
  rules: RuleRow[];
}

interface Options {
  repoArg: string;
  issuesPath: string;
  before: string | undefined;
  out: string | undefined;
}

interface Issue {
  number: number | string;
  title?: string | null | undefined;
  body?: string | null | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCallable(value: unknown): value is Callable {
  return typeof value === 'function';
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

async function importScript(
  relativePath: string,
): Promise<Record<string, unknown>> {
  const loaded: unknown = await import(join(PACKAGES, relativePath));
  if (!isRecord(loaded))
    throw new Error(`${relativePath} did not load as a module`);
  return loaded;
}

function requireExport(
  scriptExports: Record<string, unknown>,
  name: string,
): Callable {
  const value = scriptExports[name];
  if (!isCallable(value))
    throw new Error(`${name} is not an exported function`);
  return value;
}

function isProseFinding(value: unknown): value is ProseFinding {
  return (
    isRecord(value) &&
    typeof value['rule'] === 'string' &&
    typeof value['level'] === 'string'
  );
}

/** The findings `prose-lint`'s `checkProse` reports for one document. */
function checkProse(name: string, text: string): ProseFinding[] {
  const report = checkProseExport(name, text);
  if (!isRecord(report) || !Array.isArray(report['findings']))
    throw new Error('checkProse returned no findings list');
  const findings: unknown[] = report['findings'];
  if (!findings.every(isProseFinding))
    throw new Error('checkProse returned a malformed finding');
  return findings;
}

/** The defect strings `check-findings` reports for one document. */
function checkFindings(text: string, destinations: Set<string>): string[] {
  const defects = checkFindingsExport(text, destinations);
  if (!isStringArray(defects))
    throw new Error('checkFindings returned a non-string defect');
  return defects;
}

/** Every `destination` value across the finding blocks of one document. */
function findingDestinations(text: string): string[] {
  const blocks = parseFindingsExport(text);
  if (!Array.isArray(blocks))
    throw new Error('parseFindings returned no block list');
  const blockList: unknown[] = blocks;
  const destinations: string[] = [];
  for (const block of blockList) {
    if (!isRecord(block) || !(block['fields'] instanceof Map))
      throw new Error('parseFindings returned a malformed block');
    const values: unknown = block['fields'].get('destination') ?? [];
    if (!isStringArray(values))
      throw new Error('parseFindings returned a malformed destination');
    destinations.push(...values);
  }
  return destinations;
}

function isOptionalText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function isIssue(value: unknown): value is Issue {
  return (
    isRecord(value) &&
    (typeof value['number'] === 'number' ||
      typeof value['number'] === 'string') &&
    isOptionalText(value['title']) &&
    isOptionalText(value['body'])
  );
}

/** A defect list entry: `{ checker, rule, level }`. */
function makeDefect(checker: string, rule: string, level = 'error'): Defect {
  return {
    checker,
    rule,
    level,
  };
}

function proseDefects(name: string, text: string): Defect[] {
  return checkProse(name, text).map((finding) =>
    makeDefect('prose-lint', finding.rule, finding.level),
  );
}

function publicTextDefects(text: string): Defect[] {
  return [...text.replace(syncMarker, '').matchAll(BACKLOG_ID)].length > 0
    ? [makeDefect('public-text', 'public-text/ledger-id')]
    : [];
}

/** Splits a changeset into its frontmatter lines and its body, or null without fences. */
function splitChangeset(
  text: string,
): { front: string[]; body: string } | null {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  const close = lines.findIndex((line, at) => at > 0 && line.trim() === '---');
  if (close === -1) return null;
  return {
    front: lines.slice(1, close),
    body: lines.slice(close + 1).join('\n'),
  };
}

function changesetDefects(name: string, text: string): Defect[] {
  const parts = splitChangeset(text);
  if (!parts)
    return [makeDefect('changeset-shape', 'changeset/no-frontmatter')];
  const found: Defect[] = [];
  if (parts.front.some((line) => line.trim() && !RELEASE_LINE.test(line)))
    found.push(makeDefect('changeset-shape', 'changeset/bad-release-line'));
  const summary = parts.body.trim();
  if (!summary)
    found.push(makeDefect('changeset-shape', 'changeset/empty-summary'));
  else if (summary.split(/\s+/).length > MAX_SUMMARY_WORDS)
    found.push(
      makeDefect(
        'changeset-shape',
        `changeset/summary-over-${MAX_SUMMARY_WORDS}-words`,
      ),
    );
  found.push(...publicTextDefects(summary));
  found.push(...proseDefects(name, summary));
  return found;
}

function findFindingRule(
  body: string,
): (typeof findingRules)[number] | undefined {
  for (const rule of findingRules) {
    if (rule[0].test(body)) return rule;
  }
  return undefined;
}

function findingsDefects(name: string, text: string): Defect[] {
  const destinations = new Set(['none']);
  for (const value of findingDestinations(text)) destinations.add(value);
  const found: Defect[] = [];
  for (const message of checkFindings(text, destinations)) {
    const body = message.replace(/^[A-Z]{2}-\d{2}: /, '');
    const hit = findFindingRule(body);
    found.push(
      makeDefect(
        'check-findings',
        hit ? hit[1](hit[0].exec(body)!) : 'findings/other',
      ),
    );
  }
  return [...found, ...proseDefects(name, text)];
}

function walk(
  dir: string,
  keep: (name: string) => boolean,
  out: string[] = [],
): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, keep, out);
    else if (keep(entry.name)) out.push(path);
  }
  return out;
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Builds a temp root whose top-level entries are symlinks to the repo, except `.claude/plans`,
 * which starts empty for the caller to fill.
 */
function buildSymlinkedRoot(repo: string): string {
  const root = mkdtempSync(join(tmpdir(), 'doc-conformance-'));
  for (const name of readdirSync(repo))
    if (name !== '.claude') symlinkSync(join(repo, name), join(root, name));
  mkdirSync(join(root, '.claude/plans'), { recursive: true });
  const claude = join(repo, '.claude');
  for (const name of readdirSync(claude))
    if (name !== 'plans')
      symlinkSync(join(claude, name), join(root, '.claude', name));
  return root;
}

/**
 * Walks each top-level plan directory, copying it through `copy` and registering its
 * workspaces through `addDoc`. Both take an original and a temp path relative to `.claude/plans`.
 */
function classifyWorkspaces(
  plansDir: string,
  copy: (originalRelative: string, tempRelative: string) => void,
  addDoc: (originalRelative: string, tempRelative: string) => void,
): void {
  for (const slug of subdirs(plansDir)) {
    const dir = join(plansDir, slug);
    if (existsSync(join(dir, 'MILESTONE.md'))) {
      copy(slug, slug);
      addDoc(slug, slug);
      for (const member of subdirs(dir))
        if (existsSync(join(dir, member, 'ROADMAP.md')))
          addDoc(join(slug, member), join(slug, member));
    } else if (existsSync(join(dir, 'ROADMAP.md'))) {
      copy(slug, slug);
      addDoc(slug, slug);
    } else {
      const members = subdirs(dir).filter((member) =>
        existsSync(join(dir, member, 'ROADMAP.md')),
      );
      if (members.length === 0) copy(slug, slug);
      for (const member of members) {
        copy(join(slug, member), `${slug}--${member}`);
        addDoc(join(slug, member), `${slug}--${member}`);
      }
    }
  }
}

/**
 * Copies the plans tree into a temp root and returns `{ root, docs }`, each doc being
 * `{ id, tempRelative, originalRelative, files }` with paths relative to the root's `.claude/plans`.
 */
function stagePlans(repo: string): { root: string; docs: PlanDocument[] } {
  const plansDir = join(repo, '.claude/plans');
  const docs: PlanDocument[] = [];
  const root = buildSymlinkedRoot(repo);
  function copy(originalRelative: string, tempRelative: string): void {
    cpSync(
      join(plansDir, originalRelative),
      join(root, '.claude/plans', tempRelative),
      {
        recursive: true,
        filter: (source) =>
          !source.includes('node_modules') &&
          (!/\.[a-z0-9]+$/i.test(source) || source.endsWith('.md')),
      },
    );
  }
  function addDoc(originalRelative: string, tempRelative: string) {
    return docs.push({
      id: join('.claude/plans', originalRelative),
      tempRelative,
      originalRelative,
      files: walk(join(plansDir, originalRelative), (fileName) =>
        fileName.endsWith('.md'),
      ),
    });
  }
  classifyWorkspaces(plansDir, copy, addDoc);
  return { root, docs };
}

function runPlanLint(root: string): string {
  const run = spawnSync(
    'node',
    [join(PACKAGES, 'cli/payload/scripts/plan-lint.mts')],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: MAX_CHILD_OUTPUT_BYTES,
    },
  );
  return run.stdout ?? '';
}

/** Maps plan-lint output lines onto the doc whose staged path holds each one. */
function assignLintLines(
  output: string,
  docs: PlanDocument[],
): Map<PlanDocument, Defect[]> {
  const byDoc = new Map<PlanDocument, Defect[]>(docs.map((doc) => [doc, []]));
  const owners = [...docs].sort(
    (a, b) => b.tempRelative.length - a.tempRelative.length,
  );
  for (const line of output.split('\n')) {
    const match = LINT_LINE.exec(line);
    if (!match) continue;
    const file = match[1]!;
    const owner = owners.find((doc) => {
      const prefix = join('.claude/plans', doc.tempRelative);
      return file === prefix || file.startsWith(`${prefix}/`);
    });
    if (owner)
      byDoc
        .get(owner)!
        .push(makeDefect('plan-lint', match[4]!, match[3]!.toLowerCase()));
  }
  return byDoc;
}

function planDocuments(repo: string): ConformanceDocument[] {
  const plansDir = join(repo, '.claude/plans');
  if (!existsSync(plansDir)) return [];
  const { root, docs } = stagePlans(repo);
  try {
    const byDoc = assignLintLines(runPlanLint(root), docs);
    const documents: ConformanceDocument[] = [];
    for (const doc of docs) {
      const defects = [...byDoc.get(doc)!];
      for (const file of doc.files)
        defects.push(...proseDefects(file, readFileSync(file, 'utf8')));
      documents.push({ id: doc.id, defects });
    }
    return documents;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function changesetDisk(repo: string): ConformanceDocument[] {
  const dir = join(repo, '.changeset');
  return walk(dir, (name) => name.endsWith('.md') && name !== 'README.md')
    .filter((file) => dirname(file) === dir)
    .map((file) => ({
      id: relative(repo, file),
      defects: changesetDefects(file, readFileSync(file, 'utf8')),
    }));
}

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_CHILD_OUTPUT_BYTES,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** Returns the history doc for a changeset file added in `commit`, or null when git cannot show it. */
function readAddedChangeset(
  repo: string,
  commit: string,
  line: string,
): ConformanceDocument | null {
  let text: string;
  try {
    text = git(repo, ['show', `${commit}:${line}`]);
  } catch {
    return null;
  }
  return {
    id: `${commit.slice(0, 7)}:${line}`,
    defects: changesetDefects(line, text),
  };
}

function changesetHistory(
  repo: string,
  before: string | undefined,
): ConformanceDocument[] {
  let log: string;
  try {
    log = git(repo, [
      'log',
      '--diff-filter=A',
      '--name-only',
      '--format=@@%H %cI',
      '--',
      '.changeset',
    ]);
  } catch {
    return [];
  }
  const docs: ConformanceDocument[] = [];
  let commit: string | null = null;
  for (const line of log.split('\n')) {
    if (line.startsWith('@@')) {
      const [hash, when] = line.slice(2).split(' ');
      commit =
        !before || Date.parse(when!) <= Date.parse(before) ? hash! : null;
      continue;
    }
    if (!commit) continue;
    if (!/^\.changeset\/[^/]+\.md$/.test(line)) continue;
    if (line === '.changeset/README.md') continue;
    const doc = readAddedChangeset(repo, commit, line);
    if (doc) docs.push(doc);
  }
  return docs;
}

function issueDocuments(issuesPath: string): ConformanceDocument[] {
  const issues: unknown = JSON.parse(readFileSync(issuesPath, 'utf8'));
  if (!Array.isArray(issues) || !issues.every(isIssue))
    throw new Error(`${issuesPath} is not a list of issues`);
  return issues.map((issue) => {
    const text = `${issue.title ?? ''}\n\n${issue.body ?? ''}`;
    return {
      id: `#${issue.number}`,
      defects: [
        ...publicTextDefects(text),
        ...proseDefects('issue.md', issue.body ?? ''),
      ],
    };
  });
}

function findingsDocuments(repo: string): ConformanceDocument[] {
  const plansDir = join(repo, '.claude/plans');
  return walk(plansDir, (name) => name.endsWith('.md'))
    .map((file) => ({ file, text: readFileSync(file, 'utf8') }))
    .filter(({ text }) => FINDING_HEAD.test(text))
    .map(({ file, text }) => ({
      id: relative(repo, file),
      defects: findingsDefects(file, text),
    }));
}

function summarize(kind: Kind, docs: ConformanceDocument[]): KindSummary {
  function errorDefects(doc: ConformanceDocument): Defect[] {
    return doc.defects.filter((defect) => defect.level === 'error');
  }
  const passed = docs.filter((doc) => errorDefects(doc).length === 0).length;
  const rules = new Map<string, RuleRow>();
  for (const doc of docs) {
    const seen = new Set();
    for (const defect of errorDefects(doc)) {
      const key = `${defect.checker}${KEY_SEPARATOR}${defect.rule}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = rules.get(key) ?? {
        checker: defect.checker,
        rule: defect.rule,
        failures: 0,
        examples: [],
      };
      row.failures += 1;
      if (row.examples.length < MAX_EXAMPLES) row.examples.push(doc.id);
      rules.set(key, row);
    }
  }
  let warned = 0;
  for (const doc of docs) {
    if (doc.defects.some((defect) => defect.level !== 'error')) warned += 1;
  }
  return {
    kind,
    documents: docs.length,
    passed,
    share: docs.length === 0 ? null : passed / docs.length,
    warned,
    checkers: [...KIND_CHECKERS[kind]].sort(),
    rules: [...rules.values()].sort(
      (a, b) => b.failures - a.failures || a.rule.localeCompare(b.rule),
    ),
  };
}

function render(kinds: readonly KindSummary[]): string {
  const lines = ['kind\tdocuments\tpassed\tshare\twarned'];
  for (const row of kinds) {
    const share =
      row.share === null ? 'n/a' : `${(row.share * PERCENT).toFixed(1)}%`;
    lines.push(
      `${row.kind}\t${row.documents}\t${row.passed}\t${share}\t${row.warned}`,
    );
    for (const rule of row.rules)
      lines.push(`  ${rule.failures}\t${rule.checker}\t${rule.rule}`);
  }
  return lines.join('\n');
}

function parseOptions(argv: readonly string[]): Options {
  function flag(name: string): string | undefined {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  }
  const repoArg = flag('--repo');
  const issuesPath = flag('--issues');
  if (!repoArg || !issuesPath) {
    console.error(`doc-conformance: missing --repo or --issues\n${USAGE}`);
    process.exit(2);
  }
  const before = flag('--before');
  if (before && Number.isNaN(Date.parse(before))) {
    console.error(`doc-conformance: --before is not a timestamp\n${USAGE}`);
    process.exit(2);
  }
  return { repoArg, issuesPath, before, out: flag('--json') };
}

function main(): void {
  const { repoArg, issuesPath, before, out } = parseOptions(process.argv);
  const repo = resolve(repoArg);
  const byKind: Record<Kind, ConformanceDocument[]> = {
    plan: planDocuments(repo),
    'changeset-disk': changesetDisk(repo),
    'changeset-history': changesetHistory(repo, before),
    issue: issueDocuments(resolve(issuesPath)),
    findings: findingsDocuments(repo),
  };
  const kinds = KINDS.map((kind) => summarize(kind, byKind[kind]));
  process.stdout.write(`${render(kinds)}\n`);
  if (out)
    writeFileSync(
      out,
      `${JSON.stringify({ schema: 'doc-conformance@1', kinds }, null, 2)}\n`,
    );
}
if (!(backlogIdPattern instanceof RegExp))
  throw new Error('BACKLOG_ID is not an exported RegExp');
const BACKLOG_ID: RegExp = backlogIdPattern;

const KIND_CHECKERS: Readonly<Record<Kind, readonly string[]>> = Object.freeze({
  plan: ['plan-lint', 'prose-lint'],
  'changeset-disk': ['changeset-shape', 'prose-lint', 'public-text'],
  'changeset-history': ['changeset-shape', 'prose-lint', 'public-text'],
  issue: ['prose-lint', 'public-text'],
  findings: ['check-findings', 'prose-lint'],
});

main();
