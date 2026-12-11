import { basename } from 'node:path';

import { globToRe } from './proc.mjs';

/** Basename globs naming a file that holds credentials. `guard.secretFiles.patterns` adds to these. */
const SECRET_FILE_PATTERNS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  'credentials*.json',
  '*.p12',
] as const;

/** Basenames a default pattern matches that, by convention, hold placeholders and no secret. */
const SECRET_FILE_EXEMPTIONS: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

/**
 * Whether `path` names a secrets file. Only the basename is matched, so a nested path such as
 * `apps/web/.env.local` counts. `extraPatterns` are basename globs added to the defaults.
 */
export function isSecretsPath(
  path: string,
  extraPatterns: readonly string[],
): boolean {
  const name = basename(path);
  if (!name || SECRET_FILE_EXEMPTIONS.has(name)) return false;
  return [...SECRET_FILE_PATTERNS, ...extraPatterns].some((pattern) =>
    globToRe(pattern).test(name),
  );
}

/**
 * The refusal both guards print for a command or a `Read` that would put `path`'s contents in
 * the transcript. It names the safe routes, since a redaction over the file is the failure it
 * guards against.
 */
export function formatSecretsRefusal(path: string): string {
  return (
    `Blocked by houserules guard: ${path} is a secrets file, and printing it puts its values in the transcript. ` +
    'A filter or redaction over it counts as printing it, so never print it, even redacted. Instead, ' +
    '(1) ask the user which credentials to use, ' +
    '(2) read the value inside a script that uses it without printing it, such as `set -a; source <file>` in a script file, or ' +
    '(3) list key names with a parser, such as `Object.keys`, never the values.\n'
  );
}
