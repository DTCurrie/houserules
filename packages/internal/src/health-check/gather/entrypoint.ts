/**
 * The record test `waste-audit.ts` and `list-sessions.ts` share for telling a headless run from an
 * interactive session. Claude Code stamps `entrypoint` on its records, and a transcript's
 * entrypoint is the first one found in it. `agent-ledger.ts` repeats the pattern, because it must
 * run as a lone copy.
 */

/** The entrypoint of a headless `claude -p` run. */
export const HEADLESS_ENTRYPOINT = 'sdk-cli';

const ENTRYPOINT = /^[a-z][a-z0-9-]{0,31}$/;

/** The record's entrypoint, or null when it carries none or a value outside the keyword shape. */
export function readEntrypoint(record: unknown): string | null {
  if (typeof record !== 'object' || record === null) return null;
  const { entrypoint } = record as { entrypoint?: unknown };
  return typeof entrypoint === 'string' && ENTRYPOINT.test(entrypoint)
    ? entrypoint
    : null;
}
