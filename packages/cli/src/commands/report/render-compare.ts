import { computeListPrice } from './model-prices.js';
import { kitVersionLabel } from './kit-versions.js';
import { entrypointMedians } from './resident-context.js';
import {
  GUARD_SCRIPT,
  SLOW_STOP_LABEL,
  STOP_TOTAL_LABEL,
  formatTailShare,
} from './hook-health.js';
import type { ReportDocument } from './report-document.js';
import type { UsageSlice } from './transcript-events.js';
import { renderTable } from './render-table.js';
import { weightedInput } from './token-usage.js';

// Dollars print to the cent.
const CENTS_DIGITS = 2;

const MISSING = '-';

// Families compared per document, slowest first.
const TOP_FAMILIES = 5;
const SECONDS_DIGITS = 2;

type Row = [metric: string, ...values: (string | number)[]];

/** Renders the documents as one table per section, one value column per `meta.label`. */
export function renderComparison(documents: ReportDocument[]): string[] {
  const headers = ['metric', ...documents.map((doc) => doc.meta.label)];
  const sections: [title: string, rows: Row[]][] = [
    ['tokens', tokenRows(documents)],
    ['hook health', hookRows(documents)],
    ['guard efficacy', [row('blocks', documents, (doc) => doc.guard.length)]],
    ['skill adoption', skillRows(documents)],
    ['skill outcomes', outcomeRows(documents)],
    ['friction', frictionRows(documents)],
    ['resident context', residentRows(documents)],
    ['bash wall', bashWallRows(documents)],
    ['kit versions', kitVersionRows(documents)],
    [
      'artifact episodes',
      [
        optionalRow(
          'episodes',
          documents,
          (doc) => doc.artifacts?.episodes.length,
        ),
      ],
    ],
  ];
  return sections.flatMap(([title, rows]) => [
    `-- ${title} --`,
    '',
    ...renderTable(headers, rows),
    '',
  ]);
}

function formatCount(value: number) {
  return value.toLocaleString('en-US');
}

function sum(values: number[]) {
  return values.reduce((total, value) => total + value, 0);
}

function row(
  metric: string,
  documents: ReportDocument[],
  value: (document: ReportDocument) => number,
): Row {
  return [metric, ...documents.map((document) => formatCount(value(document)))];
}

/** A row whose value a document may lack, shown as `-` rather than a zero it never recorded. */
function optionalRow(
  metric: string,
  documents: ReportDocument[],
  value: (document: ReportDocument) => number | undefined,
): Row {
  return [
    metric,
    ...documents.map((document) => {
      const found = value(document);
      return found === undefined ? MISSING : formatCount(found);
    }),
  ];
}

function stopTotal(doc: ReportDocument) {
  return doc.hooks.stopHooks?.find((stop) => stop.hook === STOP_TOTAL_LABEL);
}

function formatListPrice(doc: ReportDocument): string {
  const slices: [string, UsageSlice][] = [];
  for (const file of doc.tokens.files) {
    slices.push(...Object.entries(file.byModel));
  }
  const price = computeListPrice(slices, weightedInput);
  const models = new Set(slices.map(([model]) => model));
  if (price.unpriced.length === models.size) return MISSING;
  return price.total.toLocaleString('en-US', {
    minimumFractionDigits: CENTS_DIGITS,
    maximumFractionDigits: CENTS_DIGITS,
  });
}

function listPriceRow(documents: ReportDocument[]): Row {
  return ['list price ($)', ...documents.map(formatListPrice)];
}

/** One row per name in the union across documents, `-` where a document never saw the name. */
function unionRows(
  documents: ReportDocument[],
  names: (document: ReportDocument) => Map<string, number>,
  metric: (name: string) => string,
): Row[] {
  const perDocument = documents.map(names);
  const all = [
    ...new Set(perDocument.flatMap((map) => [...map.keys()])),
  ].sort();
  const rows: Row[] = [];
  for (const name of all) {
    const cells: string[] = [];
    for (const map of perDocument) {
      const found = map.get(name);
      cells.push(found === undefined ? MISSING : formatCount(found));
    }
    rows.push([metric(name), ...cells]);
  }
  return rows;
}

function tokenRows(documents: ReportDocument[]): Row[] {
  return [
    row('sessions', documents, (doc) => doc.meta.sessions),
    optionalRow(
      'headless sessions',
      documents,
      (doc) => doc.meta.headlessSessions,
    ),
    row('turns', documents, (doc) => doc.tokens.totals.turns),
    row('fresh input', documents, (doc) => doc.tokens.totals.input),
    row('output', documents, (doc) => doc.tokens.totals.output),
    row('cache read', documents, (doc) => doc.tokens.totals.cacheRead),
    row('cache write', documents, (doc) => doc.tokens.totals.cacheWrite),
    optionalRow(
      'cache write (1-hour)',
      documents,
      (doc) => doc.tokens.totals.cacheWrite1h,
    ),
    row('weighted-in', documents, (doc) =>
      sum(doc.tokens.files.map((file) => weightedInput(file))),
    ),
    listPriceRow(documents),
    row(
      'sidechain turns',
      documents,
      (doc) => doc.tokens.totals.sidechainTurns,
    ),
    row('tool results', documents, (doc) => doc.tokens.totals.toolResults),
  ];
}

function hookRows(documents: ReportDocument[]): Row[] {
  function total(pick: 'fires' | 'nonZero' | 'crashes' | 'blocks') {
    return (doc: ReportDocument) =>
      sum(doc.hooks.rows.map((hook) => hook[pick]));
  }
  return [
    row('fires', documents, total('fires')),
    row('non-zero', documents, total('nonZero')),
    row('crashes', documents, total('crashes')),
    row('blocks', documents, total('blocks')),
    row('bash calls', documents, (doc) => doc.hooks.bashCalls),
    optionalRow('stop runs', documents, (doc) =>
      doc.hooks.stopHooks ? (stopTotal(doc)?.runs ?? 0) : undefined,
    ),
    optionalRow('stop p95 ms (per Stop)', documents, (doc) =>
      doc.hooks.stopHooks ? stopTotal(doc)?.p95 : undefined,
    ),
    [
      `stop ${SLOW_STOP_LABEL} (per Stop)`,
      ...documents.map((doc) => {
        const total = stopTotal(doc);
        return doc.hooks.stopHooks && total ? formatTailShare(total) : MISSING;
      }),
    ],
    ...unionRows(
      documents,
      (doc) => new Map(doc.hooks.rows.map((hook) => [hook.hook, hook.fires])),
      (hook) => `fires: ${hook}`,
    ),
    ...runLogRows(documents),
  ];
}

/** Run-log rows: a document without `runLog` shows `-`, since it never recorded the figure. */
function runLogRows(documents: ReportDocument[]): Row[] {
  function stopFigures(pick: 'runs' | 'medianMilliseconds') {
    return (doc: ReportDocument) =>
      doc.hooks.runLog
        ? new Map(
            doc.hooks.runLog.stopPaths.map((path) => [
              `${path.script} ${path.path}`,
              path[pick],
            ]),
          )
        : new Map<string, number>();
  }
  return [
    ...unionRows(
      documents,
      stopFigures('runs'),
      (name) => `run log runs: ${name}`,
    ),
    ...unionRows(
      documents,
      stopFigures('medianMilliseconds'),
      (name) => `run log median ms: ${name}`,
    ),
    optionalRow(
      `run log runs: ${GUARD_SCRIPT}`,
      documents,
      (doc) => doc.hooks.runLog?.guard?.runs,
    ),
    optionalRow(
      `run log median ms: ${GUARD_SCRIPT}`,
      documents,
      (doc) => doc.hooks.runLog?.guard?.medianMilliseconds,
    ),
  ];
}

function skillRows(documents: ReportDocument[]): Row[] {
  return [
    row(
      'toolset-active sessions',
      documents,
      (doc) => doc.skills.toolsetActiveSessions,
    ),
    row('adoption sessions', documents, (doc) => doc.skills.totalSessions),
    ...unionRows(
      documents,
      (doc) =>
        new Map(
          doc.skills.counts.map((count) => [
            count.skill,
            count.model + count.user,
          ]),
        ),
      (skill) => `${skill} (model+user)`,
    ),
  ];
}

function outcomeRows(documents: ReportDocument[]): Row[] {
  function ledgerValue(pick: 'fires' | 'matched') {
    return (doc: ReportDocument) =>
      new Map(
        doc.outcomes.ledgers.map((ledger) => [ledger.skill, ledger[pick]]),
      );
  }
  const fires = unionRows(
    documents,
    ledgerValue('fires'),
    (skill) => `${skill} fires`,
  );
  const matched = unionRows(
    documents,
    ledgerValue('matched'),
    (skill) => `${skill} matched`,
  );
  const ledgerRows = fires.flatMap((firesRow, index) => [
    firesRow,
    matched[index] as Row,
  ]);
  return [
    row('changeset fires', documents, (doc) => doc.outcomes.changesets.fires),
    row('changeset exact', documents, (doc) => doc.outcomes.changesets.exact),
    row(
      'changeset windowed',
      documents,
      (doc) => doc.outcomes.changesets.windowed,
    ),
    ...ledgerRows,
  ];
}

function frictionRows(documents: ReportDocument[]): Row[] {
  return [
    row(
      'compacted sessions',
      documents,
      (doc) => doc.friction.compactedSessions.length,
    ),
    row('interrupts', documents, (doc) => doc.friction.interrupts),
    row('denials', documents, (doc) => doc.friction.denials.length),
    row('retry runs', documents, (doc) => doc.friction.retryRuns.length),
    row('bulk tool bytes', documents, (doc) =>
      sum(doc.friction.bulkByTool.map((tool) => tool.bytes)),
    ),
    optionalRow(
      'Read results over trim cap',
      documents,
      (doc) => doc.friction.toolResultSizes?.read.overCap,
    ),
    optionalRow(
      'Bash results over trim cap',
      documents,
      (doc) => doc.friction.toolResultSizes?.bash.overCap,
    ),
  ];
}

function entrypointBytes(doc: ReportDocument): Map<string, number> {
  const groups =
    doc.residentContext.medianByEntrypoint ??
    entrypointMedians(doc.residentContext.rows);
  return new Map(
    groups.map((group) => [group.entrypoint, group.medianResidentBytes]),
  );
}

function residentRows(documents: ReportDocument[]): Row[] {
  return [
    row('recorded sessions', documents, (doc) => doc.residentContext.recorded),
    optionalRow('median resident bytes', documents, (doc) =>
      doc.residentContext.interactiveSessions === 0
        ? undefined
        : doc.residentContext.medianResidentBytes,
    ),
    optionalRow('median ~tokens', documents, (doc) =>
      doc.residentContext.interactiveSessions === 0
        ? undefined
        : doc.residentContext.medianEstimatedTokens,
    ),
    ...unionRows(
      documents,
      (doc) => entrypointBytes(doc),
      (name) => `median resident bytes (${name})`,
    ),
  ];
}

function formatSeconds(value: number) {
  return value.toFixed(SECONDS_DIGITS);
}

function topFamilies(doc: ReportDocument) {
  return (doc.bashWall?.families ?? []).slice(0, TOP_FAMILIES);
}

function collectFamilySeconds(doc: ReportDocument): Map<string, number> {
  const seconds = new Map<string, number>();
  for (const wall of topFamilies(doc)) seconds.set(wall.family, wall.seconds);
  return seconds;
}

function formatListedFamilySeconds(doc: ReportDocument): string {
  if (!doc.bashWall) return MISSING;
  return formatSeconds(sum(doc.bashWall.families.map((wall) => wall.seconds)));
}

function bashWallRows(documents: ReportDocument[]): Row[] {
  const perDocument = documents.map(collectFamilySeconds);
  const names = [...new Set(perDocument.flatMap((map) => [...map.keys()]))];
  return [
    optionalRow('timed calls', documents, (doc) => doc.bashWall?.timed),
    ['seconds (listed families)', ...documents.map(formatListedFamilySeconds)],
    ...names.sort().map((name): Row => {
      const cells: string[] = [];
      for (const map of perDocument) {
        const found = map.get(name);
        cells.push(found === undefined ? MISSING : formatSeconds(found));
      }
      return [`seconds: ${name}`, ...cells];
    }),
  ];
}

function kitVersionRows(documents: ReportDocument[]): Row[] {
  return unionRows(
    documents,
    (doc) => {
      const counts = new Map<string, number>();
      for (const entry of doc.kitVersions?.rows ?? []) {
        const label = kitVersionLabel(entry);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      return counts;
    },
    (label) => `version ${label}`,
  );
}
