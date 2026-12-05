import { DEFAULT_LEDGER_DIR } from '@houserules/payload/entry-ledger';

import type { Ctx } from '../detect.js';

// Matched against a plugin entry's last path segment rather than its full name, because an
// entry may be an npm name (`@houserules/plugin-backlog`) or a repo-relative path
// (`packages/plugin-backlog`), and both end in the package directory.
const LEDGER_CONSUMER_PLUGINS: ReadonlySet<string> = new Set([
  'plugin-backlog',
  'plugin-decisions',
  'plugin-github',
]);

/**
 * The repo-relative ledger directory, or null when houserules must not manage it.
 *
 * Mirrors `ledgerDir` in the payload's entry-ledger lib, which the scripts use at runtime.
 * Null for a path that is absolute, escapes the repo, or resolves to the repo root. The root
 * matters most: houserules self-ignores this directory with `*`, and that rule at the repo root
 * would hide every file in the project.
 *
 * Its own module because three callers need the same answer. Core writes the ignore file,
 * doctor reports committed ledgers, and update untracks them. Resolving it separately in each
 * is how the two ledger scripts drifted apart before this was written down.
 */
export function ledgerDirFor(ctx: Ctx): string | null {
  const configured = ctx.claude.houseConfig?.ledgers?.dir;
  if (!configured) return DEFAULT_LEDGER_DIR;
  const normalized = configured.replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('/')) {
    return null;
  }
  return normalized.split('/').includes('..') ? null : normalized;
}

/**
 * Whether anything in this install writes into the ledger directory: one of the
 * ledger-consuming plugins, or an explicit `ledgers.dir` opting in. A third-party plugin
 * that keeps a ledger opts in the same way, by setting `ledgers.dir`. Core consults this
 * before planning the directory's self-gitignore, so a consumer-less install never grows
 * an empty `.claude/ledgers/`.
 */
export function ledgerConsumersPresent(ctx: Ctx): boolean {
  if (ctx.claude.houseConfig?.ledgers?.dir) return true;
  const plugins = ctx.claude.houseConfig?.plugins ?? [];
  return plugins.some((plugin) => {
    const lastSegment = plugin.name.replace(/\/+$/, '').split('/').at(-1);
    return (
      lastSegment !== undefined && LEDGER_CONSUMER_PLUGINS.has(lastSegment)
    );
  });
}
