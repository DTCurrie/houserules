#!/usr/bin/env node
/**
 * Assemble an evaluation suite from its own files and the shared parts its `suite.json` names.
 *
 * Command:
 *   node packages/internal/src/evaluations/build-suite.ts <suite> <out>
 *
 * `<suite>` is a suite directory. `<out>` must not exist, or be an empty directory.
 *
 * Manifest, `<suite>/suite.json`:
 *   { "parts": [{ "part": "sample-repo", "at": "repo" }] }
 *
 * `part` names a directory under `packages/internal/evaluations/fixtures/`. `at` is the path
 * inside the assembled suite the part is copied to. Every suite file except `suite.json` is
 * copied over the mounted parts, so a suite file wins over the part file at the same path.
 *
 * Exit codes:
 *   0  the suite was assembled.
 *   2  a bad argument, a malformed manifest, or a missing part, with the reason on stderr.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoPath } from '../lib/repo-root.ts';

/** Where shared evaluation parts live. */
export const PARTS_DIR = repoPath(
  'packages',
  'internal',
  'evaluations',
  'fixtures',
);

/** The manifest file a suite holds when it names shared parts. */
const SUITE_MANIFEST = 'suite.json';

const PART_NAME = /^[a-z0-9][a-z0-9-]*$/;
const EXIT_REFUSED = 2;

/** One shared part and the path inside the assembled suite it mounts at. */
interface PartMount {
  part: string;
  at: string;
}

/** A checked `suite.json`. */
interface SuiteManifest {
  parts: PartMount[];
}

/**
 * Reads and checks `<suiteDir>/suite.json`. Returns null when the suite holds none. Throws an
 * Error naming the manifest path and the field (such as `parts[0].at`) on a malformed manifest
 * or a part missing from `partsDir`.
 */
export function readSuiteManifest(
  suiteDir: string,
  partsDir: string = PARTS_DIR,
): SuiteManifest | null {
  const where = join(suiteDir, SUITE_MANIFEST);
  if (!existsSync(where)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(where, 'utf8'));
  } catch (error) {
    throw new Error(`${where} is not valid JSON: ${String(error)}`, {
      cause: error,
    });
  }
  if (!isRecord(raw)) throw new Error(`${where} is not a JSON object`);
  for (const key of Object.keys(raw)) {
    if (key !== 'parts')
      throw new Error(`${where} has an unknown key "${key}"`);
  }
  if (!Array.isArray(raw.parts) || raw.parts.length === 0) {
    throw new Error(`${where} "parts" must be a non-empty array`);
  }
  const seen = new Set<string>();
  const parts = raw.parts.map((entry: unknown, index) =>
    readMount(entry, `${where} parts[${index}]`, partsDir, seen),
  );
  return { parts };
}

/**
 * Assembles `suiteDir` into `outDir`: each part copied at its `at` path, then every suite file
 * except `suite.json` copied over them. Throws when the suite holds no manifest, or when
 * `outDir` exists and is not empty.
 */
export function buildSuite(
  suiteDir: string,
  outDir: string,
  partsDir: string = PARTS_DIR,
): void {
  const manifest = readSuiteManifest(suiteDir, partsDir);
  if (manifest === null) {
    throw new Error(`${join(suiteDir, SUITE_MANIFEST)} does not exist`);
  }
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(`${outDir} exists and is not empty`);
  }
  mkdirSync(outDir, { recursive: true });
  for (const { part, at } of manifest.parts) {
    cpSync(join(partsDir, part), join(outDir, at), { recursive: true });
  }
  for (const name of readdirSync(suiteDir)) {
    if (name === SUITE_MANIFEST) continue;
    cpSync(join(suiteDir, name), join(outDir, name), { recursive: true });
  }
}

/**
 * The directory a harness reads a suite from: `suiteDir` itself when it holds no `suite.json`,
 * otherwise `<fresh temp dir>/<basename of suiteDir>`, filled by `buildSuite`.
 */
export function resolveSuiteDir(
  suiteDir: string,
  partsDir: string = PARTS_DIR,
): string {
  if (readSuiteManifest(suiteDir, partsDir) === null) return suiteDir;
  const out = join(
    mkdtempSync(join(tmpdir(), 'houserules-suite-')),
    basename(suiteDir),
  );
  buildSuite(suiteDir, out, partsDir);
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readMount(
  entry: unknown,
  where: string,
  partsDir: string,
  seen: Set<string>,
): PartMount {
  if (!isRecord(entry)) throw new Error(`${where} is not an object`);
  for (const key of Object.keys(entry)) {
    if (key !== 'part' && key !== 'at') {
      throw new Error(`${where} has an unknown key "${key}"`);
    }
  }
  const { part, at } = entry;
  if (typeof part !== 'string' || !PART_NAME.test(part)) {
    throw new Error(`${where}.part must match ${PART_NAME}`);
  }
  if (
    !existsSync(join(partsDir, part)) ||
    !statSync(join(partsDir, part)).isDirectory()
  ) {
    throw new Error(
      `${where}.part "${part}" is not a directory under ${partsDir}`,
    );
  }
  if (typeof at !== 'string' || at === '') {
    throw new Error(`${where}.at must be a non-empty string`);
  }
  const normalized = normalize(at);
  if (
    isAbsolute(at) ||
    normalized === '..' ||
    normalized.startsWith(`..${sep}`)
  ) {
    throw new Error(
      `${where}.at "${at}" must be relative and stay inside the suite`,
    );
  }
  if (seen.has(normalized)) {
    throw new Error(`${where}.at "${at}" repeats an earlier entry`);
  }
  seen.add(normalized);
  return { part, at };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  try {
    const [suite, out, ...extra] = args;
    if (suite === undefined || out === undefined || extra.length > 0) {
      throw new Error('usage: build-suite.ts <suite> <out>');
    }
    buildSuite(suite, out);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`build-suite: ${message}\n`);
    process.exit(EXIT_REFUSED);
  }
}
