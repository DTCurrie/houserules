import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { git, sha256 } from './assemble.ts';
import { resolveSuiteDir } from './build-suite.ts';
import {
  NO_VALIDITY_AGENT,
  judgeValidity,
  type SampleArtifacts,
} from './orchestrate-report.ts';
import { sessionDirName, type OverlayRecord } from './layout.ts';

const EVAL_JSON = 'eval.json';
const REPO_DIR = 'repo';
const CLAUDE_DIR = '.claude';
const CONFIG_FILE = join(CLAUDE_DIR, 'houserules.config.json');
const MANIFEST_FILE = join(CLAUDE_DIR, 'houserules.manifest.json');
/** The directory under a session's artifacts that `collect` paths are copied into. */
const TREE = 'tree';
const ARM_NAME = /^[a-z0-9][a-z0-9-]*$/;
/** Names a session directory directly under `--out` already takes, so no arm may use them. */
const RESERVED_ARM_NAME = /^(sample-\d+|probe-[ab]|no-slug)$/;
/**
 * The module `init` seeds a config with before plugins are added. Every install has it, so the
 * seeding pass adds nothing the fixture's own module list would not.
 */
const SEED_MODULE = 'core';
/** The built `cli.js` sits in `packages/cli/dist/`, three directories below its repo root. */
const CLI_DIR_DEPTH = 3;

/** A plugin entry of a fixture: `path` relative to the built root. */
interface ArmPlugin {
  path: string;
  alias: string;
}

/** The child's `--permission-mode`. */
type PermissionMode = (typeof PERMISSION_MODES)[number];

/** One overlaid file's hash after `init` and after the overlay copy. */
interface OverlayHash {
  path: string;
  initSha256: string;
  overlaySha256: string;
}

/** One fixture arm, read from `<fixture>/eval.json`, with every path resolved and the prompt read. */
export interface ArmFixture {
  /** The fixture directory, absolute. */
  dir: string;
  arm: string;
  /** The `init --yes --modules` list, plugin modules as `<alias>/<id>`. */
  modules: string;
  plugins: ArmPlugin[];
  /** The child's `--model`: the arm's `model` when set, else the fixture's. */
  model: string;
  /** The subagent type a valid sample's `by_type` must count, or null to skip that test. */
  validityAgent: string | null;
  /** The child's `--permission-mode`, from `eval.json`. */
  permissionMode: PermissionMode;
  /** The arm's settings object, with `{{fixtureDir}}` replaced, merged into the child's `--settings`. */
  settings: Record<string, unknown> | undefined;
  /** Paths relative to the sample root, copied into `tree/` on exit. */
  collect: string[];
  /** The arm's prompt file, verbatim, which becomes the `-p` text. */
  prompt: string;
  /** The arm's overlay directory, absolute, or null when the arm sets no `overlay`. */
  overlayDir: string | null;
  /** The arm's own repo files, copied over `repo/` before the fixture commit, or null when the arm sets no `repo`. */
  armRepoDir: string | null;
  /** Whether the child's tools may reach the network, from `eval.json`. */
  isNetworkAllowed: boolean;
  /** Whether the child runs under its own config directory with the trust dialog accepted for the sample root, from the arm's `trustRunRoot`. */
  isRunRootTrusted: boolean;
}

function readJsonFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`--fixture has no ${path}`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON`, { cause: error });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(
  spec: Record<string, unknown>,
  field: string,
  where: string,
): string {
  const value = spec[field];
  if (typeof value === 'string' && value !== '') return value;
  throw new Error(`${where} needs a non-empty string "${field}"`);
}

function isInsideRelative(path: string): boolean {
  return (
    !isAbsolute(path) && !path.split(/[\\/]+/).some((part) => part === '..')
  );
}

/** Where a fixture the Actions workflow runs must live, relative to the repo root. */
const COMMITTED_FIXTURES = join(
  'packages',
  'internal',
  'evaluations',
  'suites',
);

/**
 * Refuses a fixture directory outside `packages/internal/evaluations/suites` under `repoRoot`, since a runner
 * sees only committed files.
 *
 * @throws {Error} Naming the path, when it resolves outside the committed fixtures.
 */
export function requireCommittedFixture(
  fixtureDir: string,
  repoRoot: string,
): void {
  const fixtures = resolve(repoRoot, COMMITTED_FIXTURES);
  const fromFixtures = relative(fixtures, resolve(repoRoot, fixtureDir));
  if (fromFixtures === '' || !isInsideRelative(fromFixtures)) {
    throw new Error(
      `fixture ${fixtureDir} is not a directory under ${COMMITTED_FIXTURES}`,
    );
  }
}

function readPlugins(plugins: unknown, where: string): ArmPlugin[] {
  if (!Array.isArray(plugins))
    throw new Error(`${where} needs a "plugins" array`);
  return plugins.map((entry: unknown, index: number) => {
    if (!isRecord(entry))
      throw new Error(`${where} plugins[${index}] is not an object`);
    return {
      path: requireString(entry, 'path', `${where} plugins[${index}]`),
      alias: requireString(entry, 'alias', `${where} plugins[${index}]`),
    };
  });
}

function readCollect(collect: unknown, where: string): string[] {
  if (!Array.isArray(collect))
    throw new Error(`${where} needs a "collect" array`);
  return collect.map((path: unknown, index: number) => {
    if (typeof path !== 'string' || path === '' || !isInsideRelative(path)) {
      throw new Error(
        `${where} collect[${index}] must be a path relative to the sample root, got ${JSON.stringify(path)}`,
      );
    }
    return path;
  });
}

function requireEntry(path: string, kind: 'file' | 'directory'): void {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch (error) {
    throw new Error(`--fixture is missing ${path}`, { cause: error });
  }
  const isKind = kind === 'file' ? stat.isFile() : stat.isDirectory();
  if (!isKind) throw new Error(`--fixture ${path} is not a ${kind}`);
}

const FIXTURE_DIR_TOKEN = '{{fixtureDir}}';
const PERMISSION_MODES = ['auto', 'default'] as const;

/** Returns `value` with the token replaced in every string, however deep. */
function substituteFixtureDir(
  value: Record<string, unknown>,
  dir: string,
): Record<string, unknown>;
function substituteFixtureDir(value: unknown, dir: string): unknown;
function substituteFixtureDir(value: unknown, dir: string): unknown {
  if (typeof value === 'string')
    return value.replaceAll(FIXTURE_DIR_TOKEN, dir);
  if (Array.isArray(value))
    return value.map((item) => substituteFixtureDir(item, dir));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        substituteFixtureDir(item, dir),
      ]),
    );
  }
  return value;
}

function readArmSettings(
  dir: string,
  arm: Record<string, unknown>,
  armWhere: string,
  isNetworkAllowed: boolean,
): Record<string, unknown> | undefined {
  if (arm.settings === undefined) return undefined;
  const relativePath = requireString(arm, 'settings', armWhere);
  if (!isInsideRelative(relativePath)) {
    throw new Error(
      `${armWhere} settings must be a path inside the fixture, got ${JSON.stringify(relativePath)}`,
    );
  }
  const parsed = readJsonFile(join(dir, relativePath));
  if (!isRecord(parsed)) {
    throw new Error(
      `${armWhere} settings ${relativePath} is not a JSON object`,
    );
  }
  if (!isNetworkAllowed && 'sandbox' in parsed) {
    throw new Error(
      `${armWhere} settings ${relativePath} sets "sandbox", which a network-false fixture owns`,
    );
  }
  return substituteFixtureDir(parsed, dir);
}

/**
 * The fixture's `permissionMode`, `auto` when absent. Throws on any other value.
 */
function readPermissionMode(
  spec: Record<string, unknown>,
  where: string,
): PermissionMode {
  const mode = spec.permissionMode;
  if (mode === undefined) return 'auto';
  const matched = PERMISSION_MODES.find((allowed) => allowed === mode);
  if (matched === undefined) {
    throw new Error(`${where} "permissionMode" must be "auto" or "default"`);
  }
  return matched;
}

/** The directory an arm's `key` names, absolute, or null when the arm sets no `key`. Throws when a named one is absent. */
function readArmDir(
  dir: string,
  arm: Record<string, unknown>,
  key: 'overlay' | 'repo',
  armWhere: string,
): string | null {
  if (arm[key] === undefined) return null;
  const armDir = join(dir, requireString(arm, key, armWhere));
  requireEntry(armDir, 'directory');
  return armDir;
}

/** Reads `eval.json` at `where` and returns it with its `arms` object, throwing when either is not an object. */
function readEvalSpec(where: string): {
  spec: Record<string, unknown>;
  arms: Record<string, unknown>;
} {
  const spec = readJsonFile(where);
  if (!isRecord(spec)) throw new Error(`${where} is not a JSON object`);
  if (!isRecord(spec.arms)) throw new Error(`${where} needs an "arms" object`);
  return { spec, arms: spec.arms };
}

/** Picks `arms.<armName>`, throwing when it is absent or its name is not a valid session label. */
function pickArm(
  arms: Record<string, unknown>,
  armName: string,
  where: string,
): Record<string, unknown> {
  const arm = arms[armName];
  if (!isRecord(arm)) {
    throw new Error(
      `--arm "${armName}" is not in ${where}, whose arms are ${Object.keys(arms).join(', ')}`,
    );
  }
  if (!ARM_NAME.test(armName) || RESERVED_ARM_NAME.test(armName)) {
    throw new Error(
      `--arm "${armName}" must be lowercase letters, digits, and dashes, and not a session directory name`,
    );
  }
  return arm;
}

function requireOptionalBooleans(
  spec: Record<string, unknown>,
  arm: Record<string, unknown>,
  where: string,
  armWhere: string,
): void {
  if (spec.network !== undefined && typeof spec.network !== 'boolean') {
    throw new Error(`${where} "network" must be a boolean`);
  }
  if (arm.trustRunRoot !== undefined && typeof arm.trustRunRoot !== 'boolean') {
    throw new Error(`${armWhere} "trustRunRoot" must be a boolean`);
  }
}

/**
 * Reads `<fixtureDir>/eval.json` and picks `arms.<armName>`. Throws, naming the field or path,
 * on a missing file, a malformed field, an unknown arm, or a prompt or named overlay that is absent.
 */
export function loadArmFixture(
  fixtureDir: string,
  armName: string,
  partsDir?: string,
): ArmFixture {
  const dir = resolveSuiteDir(resolve(fixtureDir), partsDir);
  const where = join(dir, EVAL_JSON);
  const { spec, arms } = readEvalSpec(where);
  const arm = pickArm(arms, armName, where);
  const armWhere = `${where} arms.${armName}`;
  const promptPath = join(dir, requireString(arm, 'prompt', armWhere));
  const overlayDir = readArmDir(dir, arm, 'overlay', armWhere);
  const armRepoDir = readArmDir(dir, arm, 'repo', armWhere);
  const armModel =
    arm.model === undefined ? undefined : requireString(arm, 'model', armWhere);
  requireOptionalBooleans(spec, arm, where, armWhere);
  const permissionMode = readPermissionMode(spec, where);
  const isNetworkAllowed = spec.network === true;
  const settings = readArmSettings(dir, arm, armWhere, isNetworkAllowed);
  requireEntry(join(dir, REPO_DIR), 'directory');
  requireEntry(promptPath, 'file');
  return {
    dir,
    arm: armName,
    modules: requireString(spec, 'modules', where),
    plugins: readPlugins(spec.plugins, where),
    model: armModel ?? requireString(spec, 'model', where),
    validityAgent:
      spec.validityAgent === null
        ? null
        : requireString(spec, 'validityAgent', where),
    permissionMode,
    settings,
    collect: readCollect(spec.collect, where),
    prompt: readFileSync(promptPath, 'utf8'),
    overlayDir,
    armRepoDir,
    isNetworkAllowed,
    isRunRootTrusted: arm.trustRunRoot === true,
  };
}

/**
 * The repo root a built `cli.js` sits in, which a fixture's `plugins` paths are relative to.
 * That is the `--rev` build's root, or the checkout `HOUSERULES_EVAL_CLI` points into.
 */
function pluginRootOf(cliPath: string): string {
  return resolve(
    dirname(cliPath),
    ...Array.from({ length: CLI_DIR_DEPTH }, () => '..'),
  );
}

function runInit(root: string, cliPath: string, modules: string): void {
  const install = spawnSync(
    process.execPath,
    [cliPath, 'init', '--yes', '--modules', modules],
    { cwd: root, encoding: 'utf8' },
  );
  if (install.status !== 0) {
    throw new Error(
      `init --modules ${modules} exited ${install.status}: ${install.stderr || install.stdout}`,
    );
  }
}

/**
 * Installs the fixture's modules. With plugins, a first `init` seeds the config with the
 * targets it detects, the runner adds the `plugins` entries by absolute path into the built
 * root, and a second `init` installs the full module list, since `init` refuses a plugin module
 * whose plugin no config names.
 */
function installFixtureModules(
  root: string,
  cliPath: string,
  fixture: ArmFixture,
): void {
  if (fixture.plugins.length === 0) {
    runInit(root, cliPath, fixture.modules);
    return;
  }
  runInit(root, cliPath, SEED_MODULE);
  const configPath = join(root, CONFIG_FILE);
  const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!isRecord(config)) throw new Error(`${configPath} is not a JSON object`);
  const pluginRoot = pluginRootOf(cliPath);
  config.plugins = fixture.plugins.map(({ path, alias }) => ({
    name: resolve(pluginRoot, path),
    alias,
  }));
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  runInit(root, cliPath, fixture.modules);
}

/**
 * Every file under `dir`, relative to it with `/` separators, in sorted order.
 */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'),
    )
    .sort();
}

/**
 * Copies the arm's overlay over the sample's `.claude/`. Throws before copying anything when an
 * overlay path names a file the install manifest does not track.
 */
function applyOverlay(root: string, overlayDir: string | null): OverlayHash[] {
  if (overlayDir === null) return [];
  const manifestPath = join(root, MANIFEST_FILE);
  const manifest: unknown = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : {};
  const manifestFiles =
    isRecord(manifest) && isRecord(manifest.files) ? manifest.files : {};
  const installed = new Set(Object.keys(manifestFiles));
  const files = listFiles(overlayDir);
  const refused = files.filter(
    (path) => !installed.has(`${CLAUDE_DIR}/${path}`),
  );
  if (refused.length > 0) {
    throw new Error(
      `overlay ${overlayDir} names ${refused.join(', ')}, which init did not install under .claude/`,
    );
  }
  return files.map((path) => {
    const source = join(overlayDir, path);
    const dest = join(root, CLAUDE_DIR, path);
    const initSha256 = sha256(dest);
    cpSync(source, dest);
    return { path, initSha256, overlaySha256: sha256(source) };
  });
}

/**
 * Assembles one arm sample at `<work>/<stamp>/<arm>/sample-<k>/`: copies `repo/` and the arm's
 * own `repo` files, commits them,
 * installs the fixture's modules, copies the arm's overlay over `.claude/`, then commits the
 * install.
 */
export function assembleArmSample(options: {
  fixture: ArmFixture;
  cliPath: string;
  work: string;
  stamp: string;
  sample: number;
}): { root: string; overlays: OverlayHash[] } {
  const { fixture, cliPath, work, stamp, sample } = options;
  const root = join(work, stamp, fixture.arm, sessionDirName({ sample }));
  mkdirSync(root, { recursive: true });
  cpSync(join(fixture.dir, REPO_DIR), root, { recursive: true });
  if (fixture.armRepoDir !== null) {
    cpSync(fixture.armRepoDir, root, { recursive: true });
  }

  git(root, ['init', '--quiet', '--initial-branch=main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'fixture']);

  installFixtureModules(root, cliPath, fixture);
  const overlays = applyOverlay(root, fixture.overlayDir);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '--allow-empty', '-m', 'install houserules']);
  return { root, overlays };
}

/**
 * Adds each overlaid file's sha256 at session exit, or null when the session deleted it.
 */
export function exitOverlayHashes(
  root: string,
  overlays: OverlayHash[],
): OverlayRecord[] {
  return overlays.map((overlay) => {
    const path = join(root, CLAUDE_DIR, overlay.path);
    return { ...overlay, exitSha256: existsSync(path) ? sha256(path) : null };
  });
}

/**
 * Copies each `collect` path that exists in the sample root into `<outDir>/tree/<path>`.
 *
 * @returns The paths copied.
 */
export function copyCollect(
  root: string,
  collect: string[],
  outDir: string,
): string[] {
  const copied = collect.filter((path) => existsSync(join(root, path)));
  for (const path of copied) {
    const dest = join(outDir, TREE, path);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(root, path), dest, { recursive: true });
  }
  return copied;
}

/**
 * An arm sample is valid when the dispatcher's result is a success that spawned the fixture's
 * `validityAgent`, and every overlaid file still holds the overlay's bytes at exit.
 *
 * @param validityAgent Null skips the agent test.
 */
export function judgeArmValidity(
  sample: SampleArtifacts,
  validityAgent: string | null,
): { valid: boolean; line: string } {
  const judged = judgeValidity(sample, validityAgent ?? NO_VALIDITY_AGENT);
  if (!judged.valid) return judged;
  const overlays = sample.run?.overlays;
  if (!Array.isArray(overlays)) {
    return { valid: false, line: `${sample.label}: void, no overlays record` };
  }
  const rewritten = overlays
    .filter((overlay) => overlay.exitSha256 !== overlay.overlaySha256)
    .map((overlay) => overlay.path);
  if (rewritten.length > 0) {
    return {
      valid: false,
      line: `${sample.label}: void, overlay rewritten: ${rewritten.join(', ')}`,
    };
  }
  return judged;
}
