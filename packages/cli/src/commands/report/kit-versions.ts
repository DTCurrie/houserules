import type { Corpus } from './transcript-events.js';

const UNKNOWN_LABEL = 'unknown';

/** One session's kit version and where it came from. */
export interface KitVersionRow {
  sessionId: string;
  /**
   * `banner` is the SessionStart line. `unknown` is a session with no banner. `recorded` appears
   * only in exports written before `unknown` existed, when the export-time CLI version stood in.
   */
  source: 'banner' | 'recorded' | 'unknown';
  /** Absent for `unknown`, a session that carried no kit banner. */
  version?: string;
}

export interface KitVersionsReport {
  rows: KitVersionRow[];
}

/**
 * Attributes each session to the kit version its SessionStart banner named. A session
 * without the line is `unknown`.
 */
export function computeKitVersions(corpus: Corpus): KitVersionsReport {
  return {
    rows: corpus.files.map((file): KitVersionRow => {
      const sessionId = file.file.replace(/\.jsonl$/, '');
      const banner = corpus.kitVersions.get(sessionId);
      return banner === undefined
        ? { sessionId, source: 'unknown' }
        : { sessionId, version: banner, source: 'banner' };
    }),
  };
}

/** The label a session's row groups under in a table. */
export function kitVersionLabel(row: KitVersionRow): string {
  if (row.version === undefined) return UNKNOWN_LABEL;
  return row.source === 'recorded' ? `${row.version} (recorded)` : row.version;
}

/** Renders nothing for an absent report, as a document exported before the section has none. */
export function renderKitVersions(
  report: KitVersionsReport | undefined,
): string[] {
  if (!report || report.rows.length === 0) return [];
  const counts = new Map<string, number>();
  for (const row of report.rows) {
    const label = kitVersionLabel(row);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [
    '-- kit versions --',
    '',
    ...[...counts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([label, count]) => `  ${label}: ${count} session(s)`),
  ];
}
