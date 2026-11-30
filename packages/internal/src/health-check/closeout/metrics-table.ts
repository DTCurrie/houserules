#!/usr/bin/env node
// Dev-only. Prints a before/after Markdown table from `houserules doctor` and
// `houserules report` captures.
// Usage: node metrics-table.ts <before-doctor> <after-doctor> [<before-report> <after-report>]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NOT_CAPTURED = 'not captured';

const USAGE =
  'usage: node packages/internal/src/health-check/closeout/metrics-table.ts <before-doctor> <after-doctor> [<before-report> <after-report>]';

const REQUIRED_RESIDENT_PATTERNS = [
  /resident context \(CLAUDE\.md\): ~(\d+) tokens/,
  /resident skill\/agent descriptions[^:\n]*: ~(\d+) tokens/,
];
const OUTPUT_STYLE_PATTERN = /resident output style[^:\n]*: ~(\d+) tokens/;

/**
 * Sum of the resident lines, or null when the CLAUDE.md or descriptions line is
 * missing. An absent output style line counts as 0.
 */
function parseAlwaysLoaded(doctorText: string | null): number | null {
  if (doctorText == null) return null;
  let total = 0;
  for (const pattern of REQUIRED_RESIDENT_PATTERNS) {
    const match = pattern.exec(doctorText);
    if (!match) return null;
    total += Number(match[1]);
  }
  const style = OUTPUT_STYLE_PATTERN.exec(doctorText);
  return style ? total + Number(style[1]) : total;
}

function parseLargestSkill(doctorText: string | null): number | null {
  if (doctorText == null) return null;
  const match = /largest body (\d+) bytes/.exec(doctorText);
  return match ? Number(match[1]) : null;
}

// The p95ms column's position in a Stop hooks table row: hook, runs, p50ms, p95ms.
const P95_COLUMN_INDEX = 3;

/** The p95ms column of the lint-format-fix.mjs row in the Stop hooks table. */
function parseStopP95(reportText: string | null): number | null {
  if (reportText == null) return null;
  for (const line of reportText.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (
      cols[0] === 'lint-format-fix.mjs' &&
      /^\d+$/.test(cols[P95_COLUMN_INDEX] ?? '')
    ) {
      return Number(cols[P95_COLUMN_INDEX]);
    }
  }
  return null;
}

/**
 * Total of the `blocks` column (the last column) across every row of the
 * guard efficacy table. A present section with no rows is 0 blocks.
 */
function parseGuardBlocks(reportText: string | null): number | null {
  if (reportText == null) return null;
  const lines = reportText.split('\n');
  const start = lines.findIndex((line) =>
    line.includes('-- guard efficacy --'),
  );
  if (start === -1) return null;
  let lineIndex = start + 1;
  while (lineIndex < lines.length && !/^\s*-{3,}\s/.test(lines[lineIndex]!)) {
    if (/^\s*--\s/.test(lines[lineIndex]!)) return 0;
    lineIndex += 1;
  }
  let total = 0;
  for (
    lineIndex += 1;
    lineIndex < lines.length && lines[lineIndex]!.trim() !== '';
    lineIndex += 1
  ) {
    const lastColumn = lines[lineIndex]!.trim().split(/\s+/).at(-1);
    if (!/^\d+$/.test(lastColumn ?? '')) return null;
    total += Number(lastColumn);
  }
  return total;
}

function cell(value: number | null): string {
  return value == null ? NOT_CAPTURED : String(value);
}

function delta(before: number | null, after: number | null): string {
  if (before == null || after == null) return NOT_CAPTURED;
  const diff = after - before;
  return diff > 0 ? `+${diff}` : String(diff);
}

function row(
  label: string,
  before: number | null,
  after: number | null,
): string {
  return `| ${label} | ${cell(before)} | ${cell(after)} | ${delta(before, after)} |`;
}

/** Each capture's text, or null when that capture is absent. */
interface Captures {
  beforeDoctor: string | null;
  afterDoctor: string | null;
  beforeReport: string | null;
  afterReport: string | null;
}

function renderTable({
  beforeDoctor,
  afterDoctor,
  beforeReport,
  afterReport,
}: Captures): string {
  return [
    '| metric | before | after | delta |',
    '| --- | --- | --- | --- |',
    row(
      'always-loaded total (tokens)',
      parseAlwaysLoaded(beforeDoctor),
      parseAlwaysLoaded(afterDoctor),
    ),
    row(
      'largest skill body (bytes)',
      parseLargestSkill(beforeDoctor),
      parseLargestSkill(afterDoctor),
    ),
    row(
      'lint-format-fix.mjs Stop p95 (ms)',
      parseStopP95(beforeReport),
      parseStopP95(afterReport),
    ),
    row(
      'guard blocks',
      parseGuardBlocks(beforeReport),
      parseGuardBlocks(afterReport),
    ),
  ].join('\n');
}

const DOCTOR_ONLY_ARGS = 2;
const DOCTOR_AND_REPORT_ARGS = 4;

function main(argv: string[]): number {
  if (
    argv.length !== DOCTOR_ONLY_ARGS &&
    argv.length !== DOCTOR_AND_REPORT_ARGS
  ) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let texts: string[];
  try {
    texts = argv.map((file) => readFileSync(file, 'utf8'));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`,
    );
    return 2;
  }
  const [
    beforeDoctor = null,
    afterDoctor = null,
    beforeReport = null,
    afterReport = null,
  ] = texts;
  process.stdout.write(
    `${renderTable({ beforeDoctor, afterDoctor, beforeReport, afterReport })}\n`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
