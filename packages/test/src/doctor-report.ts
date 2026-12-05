import { runCli } from './run.js';

/**
 * `doctor --json` as a queryable object. The shape is a CI contract, so it is written out here
 * rather than inferred, and a change to it should break these types first.
 */
export interface JsonReport {
  ok: boolean;
  exitCode: number;
  drift: { path: string; status: string; yours?: boolean; diff?: string }[];
  counts: {
    drifted: number;
    blocking: number;
    errors?: number;
    warnings?: number;
  };
  root?: string;
  configBlocked?: boolean;
  configProblems?: string[];
  findings?: { level: string; msg: string }[];
  readouts?: string[];
}

export function runDoctorJson(root: string, ...extra: string[]): JsonReport {
  return JSON.parse(
    runCli(['doctor', root, '--json', ...extra]).stdout,
  ) as JsonReport;
}

export function driftFor(
  report: JsonReport,
  path: string,
): JsonReport['drift'][number] | undefined {
  return report.drift.find((file) => file.path === path);
}
