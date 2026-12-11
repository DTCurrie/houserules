#!/usr/bin/env node
/**
 * PreToolUse(Read) guard. Refuses a Read of a secrets file, such as `.env.local` or a `.pem`
 * key, because the file's values would land in the transcript.
 *
 * Offset and limit do not matter, since a window still prints values. Exit 2 with stderr
 * blocks and feeds the reason back to Claude. Every other path exits 0, because a guard that
 * crashes would block every Read.
 *
 * Config (houserules.config.json, guard.secretFiles, all defaulted): { mode, patterns }.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  loadConfigSafe,
  type SecretFilesConfig,
} from '@houserules/payload/config';
import { readStdinJson, repoRoot } from '@houserules/payload/proc';
import {
  formatSecretsRefusal,
  isSecretsPath,
} from '@houserules/payload/secret-files';

interface ReadPayload {
  tool_input?: {
    file_path?: string;
    path?: string;
  };
}

/**
 * The refusal for a `Read` of a secrets file, or null when the path is not one or
 * `secretFiles.mode` is `off`.
 */
function secretsRefusalFor(
  filePath: string,
  root: string,
  secretFiles: SecretFilesConfig | undefined,
): string | null {
  if (secretFiles?.mode === 'off') return null;
  if (!isSecretsPath(filePath, secretFiles?.patterns ?? [])) return null;

  const absolutePath = resolve(root, filePath);
  const relativePath = absolutePath.startsWith(root)
    ? absolutePath.slice(root.length + 1)
    : filePath;
  return formatSecretsRefusal(relativePath);
}

function main(): void {
  const input = readStdinJson<ReadPayload>();

  const toolInput = input?.tool_input ?? {};
  const filePath = toolInput.file_path ?? toolInput.path ?? '';
  if (!filePath) process.exit(0);

  let refusal: string | null = null;
  try {
    const root = repoRoot();
    refusal = secretsRefusalFor(
      filePath,
      root,
      loadConfigSafe(root).guard?.secretFiles,
    );
  } catch {
    // Any guard error allows the read.
    process.exit(0);
  }

  if (refusal) {
    process.stderr.write(refusal);
    process.exit(2);
  }
  process.exit(0);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main();
}
