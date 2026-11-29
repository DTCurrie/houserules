import { join, resolve } from 'node:path';

/** The absolute path of the houserules checkout this package sits in. */
const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');

/** An absolute path inside the checkout, so a module never depends on the working directory. */
export function repoPath(...segments: string[]): string {
  return join(REPO_ROOT, ...segments);
}
