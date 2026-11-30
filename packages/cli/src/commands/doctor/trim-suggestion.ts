import { homedir } from 'node:os';
import { join } from 'node:path';

import { claudeProjectDir } from '@houserules/payload/entry-ledger';
import type { CheckResult, Finding } from '@houserules/api';

import { detect } from '../../detect.js';
import {
  computeFriction,
  isTrimSuggested,
  readTrimInstalled,
} from '../report/friction.js';
import { readCorpus } from '../report/transcript-events.js';

const WINDOW_DAYS = 14;
const DAY_MS = 86_400_000;

export interface TrimSuggestionOptions {
  /** Directory holding `projects/<slug>`. Defaults to `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  claudeConfigDir?: string;
  /** The git top of `root`, when the caller already ran `detect`. Detected here otherwise. */
  repoTop?: string;
  /** Epoch milliseconds the window ends at. Defaults to the current time. */
  now?: number;
}

/**
 * Names `tool-output-trim` when `houserules report` would suggest it over the last 14 days of
 * local transcripts: the module is not installed and a Read or Bash result ran over the cap.
 * Read-only, and never throws on transcript content.
 */
export function checkTrimSuggestion(
  root: string,
  options: TrimSuggestionOptions = {},
): CheckResult {
  const findings: Finding[] = [];
  try {
    const top = options.repoTop ?? detect(root).git.top ?? root;
    const base =
      options.claudeConfigDir ??
      process.env.CLAUDE_CONFIG_DIR ??
      join(homedir(), '.claude');
    const projectsDir = join(base, 'projects');
    const corpus = readCorpus(
      projectsDir,
      [claudeProjectDir(top, projectsDir)],
      { since: (options.now ?? Date.now()) - WINDOW_DAYS * DAY_MS },
    );
    const friction = computeFriction(corpus);
    if (friction.toolResultSizes) {
      const isTrimInstalled = readTrimInstalled(top);
      if (isTrimInstalled !== undefined)
        friction.toolResultSizes.isTrimInstalled = isTrimInstalled;
      if (isTrimSuggested(friction.toolResultSizes))
        findings.push({
          level: 'WARN',
          id: 'tool-output-trim-suggested',
          msg: `Read or Bash results over the ${friction.toolResultSizes.capBytes.toLocaleString('en-US')}-byte cap in the last ${WINDOW_DAYS} days of transcripts, and tool-output-trim is not installed. Enable it with \`npx houserules modules\`.`,
        });
    }
  } catch {
    return { findings: [], readouts: [] };
  }
  return { findings, readouts: [] };
}
