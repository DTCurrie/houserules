#!/usr/bin/env node
/**
 * PreToolUse(Read) guard. Redirects only an unbounded whole-file Read of a generated or
 * oversized file toward a targeted read or a grep.
 *
 * A Read carrying offset or limit passes. Only a whole-file read of a denyGlob match or a
 * file larger than maxBytes is blocked. Exit 2 with stderr blocks and feeds the reason
 * back to Claude. Every other path exits 0, because a guard that crashes would block
 * every Read.
 *
 * Config (houserules.config.json, readGuard, all defaulted): { enabled, maxBytes, denyGlobs }.
 */

import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  READ_GUARD_DEFAULTS,
  loadConfigSafe,
} from '@houserules/payload/config';
import { globToRe, readStdinJson, repoRoot } from '@houserules/payload/proc';

export interface ReadGuardConfig {
  maxBytes: number;
  enabled?: boolean;
  denyGlobs?: string[];
}

// The image formats the Read tool renders. An svg is text, so grep and offset+limit work on it.
const IMAGE_PATH_RE = /\.(png|jpe?g|gif|webp)$/i;

interface ReadPayload {
  tool_input?: {
    file_path?: string;
    path?: string;
    offset?: number;
    limit?: number;
  };
}

/** The step that works on a refused file. Grep and offset+limit do nothing for an image. */
function formatAdvice(
  relativePath: string,
  isDenylisted: boolean,
  maxBytes: number,
): string {
  if (!IMAGE_PATH_RE.test(relativePath))
    return (
      `grep for what you need (\`grep -n '<pattern>' ${relativePath}\`) then Read with offset+limit, ` +
      `or re-run this Read with an explicit limit if you truly need a window.`
    );
  const sizeLimitClause = maxBytes
    ? ` under ${Math.floor(maxBytes / 1024)} KB`
    : '';
  if (isDenylisted)
    return (
      `read what generates it instead. If you need to see it, save a copy${sizeLimitClause} in the scratchpad, ` +
      `under a name the pattern does not match, then Read that copy.`
    );
  return `save a downscaled copy${sizeLimitClause} in the scratchpad, then Read that copy.`;
}

/**
 * The stderr message refusing an unbounded read of `filePath`, or null when the read is
 * bounded, the guard is disabled, or the file matches neither a deny glob nor `maxBytes`.
 */
export function readGuardRefusalFor(
  filePath: string,
  offset: number | undefined,
  limit: number | undefined,
  root: string,
  size: number,
  config: ReadGuardConfig,
): string | null {
  if (!filePath || offset != null || limit != null) return null;
  if (config.enabled === false) return null;

  const abs = resolve(root, filePath);
  const rel = abs.startsWith(root) ? abs.slice(root.length + 1) : filePath;
  const base = rel.split('/').pop() ?? rel;

  const matchedGlob = (config.denyGlobs ?? []).find((g) => {
    const re = globToRe(g);
    return re.test(rel) || re.test(base);
  });

  const tooBig = config.maxBytes && size > config.maxBytes;

  if (!matchedGlob && !tooBig) return null;

  const why = matchedGlob
    ? `matches a generated/denylisted pattern (${matchedGlob})`
    : `is large (${Math.round(size / 1024)} KB > ${Math.round(config.maxBytes / 1024)} KB)`;
  const advice = formatAdvice(rel, matchedGlob !== undefined, config.maxBytes);
  return `houserules read guard: ${rel} ${why}. Don't read it whole — ${advice}\n`;
}

function main(): void {
  const input = readStdinJson<ReadPayload>();

  const ti = input?.tool_input ?? {};
  const filePath = ti.file_path ?? ti.path ?? '';
  // A bounded read (offset/limit set) is exactly what we WANT — let it through.
  if (!filePath || ti.offset != null || ti.limit != null) process.exit(0);

  try {
    // Resolve a repo-relative path for glob matching (git root, else cwd). Resolved before
    // the config load so the root is passed in rather than spawned for a second time.
    const root = repoRoot();
    const cfg = {
      ...READ_GUARD_DEFAULTS,
      ...(loadConfigSafe(root).readGuard ?? {}),
    };
    if (cfg.enabled === false) process.exit(0);

    const abs = resolve(root, filePath);
    let size = 0;
    try {
      size = statSync(abs).size;
    } catch {
      /* unreadable/nonexistent — let Read report it, don't block */
    }

    const refusal = readGuardRefusalFor(
      filePath,
      ti.offset,
      ti.limit,
      root,
      size,
      cfg,
    );
    if (refusal) {
      process.stderr.write(refusal);
      process.exit(2);
    }
  } catch {
    process.exit(0); // Any guard error → allow the read.
  }

  process.exit(0);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main();
}
