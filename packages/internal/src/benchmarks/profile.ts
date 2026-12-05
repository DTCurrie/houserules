/**
 * CPU profiling for one bench case. Pure helpers merge V8 `.cpuprofile` files into self time per
 * frame, and `profileCase` runs a case under node's profiler and returns the merged top frames.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureCase, type BenchCase } from './timing.ts';

const MICROSECONDS_PER_MILLISECOND = 1000;
const PERCENT = 100;
const ROUND_FACTOR = 1000;
const FRAME_KEY_SEPARATOR = '\u0000';
const UNTIMED_WARMUP_SETTINGS = { warmup: 0, runs: 1 };
const ANONYMOUS = '(anonymous)';
const PROFILE_SUFFIX = '.cpuprofile';
const PROFILE_DIR_PREFIX = 'profile-';

/** One call-graph node of a V8 cpuprofile. */
interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
}

/** The parts of a V8 `.cpuprofile` this module reads. */
interface CpuProfile {
  nodes: ProfileNode[];
  samples: number[];
  timeDeltas: number[];
}

/** Self time charged to one frame. */
interface FrameSelfTime {
  functionName: string;
  url: string;
  line: number;
  selfMs: number;
}

/** A frame in the merged result, with its share of all self time. */
interface TopFrame extends FrameSelfTime {
  selfPercent: number;
}

/** Settings for {@link profileCase}. */
interface ProfileOptions {
  id: string;
  build: { root: string; sha: string };
  runs: number;
  top: number;
  interval: number;
  profilesRoot?: string | undefined;
}

/**
 * Self time per frame in one V8 cpuprofile. Sample `i` is charged the delta that follows it, the
 * time until the next sample, so the startup gap before the first sample is not charged to it.
 * The last sample has no following delta and is charged nothing.
 */
export function selfTimeByFrame(profile: CpuProfile): {
  totalMs: number;
  frames: Map<string, FrameSelfTime>;
} {
  const nodesById = new Map(profile.nodes.map((node) => [node.id, node]));
  const frames = new Map<string, FrameSelfTime>();
  let totalMs = 0;
  const chargeable = Math.min(
    profile.samples.length,
    profile.timeDeltas.length - 1,
  );
  for (let index = 0; index < chargeable; index++) {
    const node = nodesById.get(profile.samples[index]!);
    if (!node) throw new Error(`profile sample ${index} names no node`);
    const deltaMicroseconds = profile.timeDeltas[index + 1]!;
    const { functionName, url, lineNumber } = node.callFrame;
    const name = functionName || ANONYMOUS;
    const line = lineNumber + 1;
    const key = [name, url, line].join(FRAME_KEY_SEPARATOR);
    const selfMs = deltaMicroseconds / MICROSECONDS_PER_MILLISECOND;
    const entry = frames.get(key) ?? {
      functionName: name,
      url,
      line,
      selfMs: 0,
    };
    entry.selfMs += selfMs;
    frames.set(key, entry);
    totalMs += selfMs;
  }
  return { totalMs, frames };
}

/**
 * Merge profiles into top frames, keyed by function name, url, and line, by self time descending.
 *
 * @param profiles parsed `.cpuprofile` objects
 * @param top how many frames to keep
 */
export function mergeProfiles(
  profiles: readonly CpuProfile[],
  top: number,
): { totalSelfMs: number; totalsMs: number[]; topFrames: TopFrame[] } {
  const merged = new Map<string, FrameSelfTime>();
  const totalsMs: number[] = [];
  let totalSelfMs = 0;
  for (const profile of profiles) {
    const { totalMs, frames } = selfTimeByFrame(profile);
    totalsMs.push(totalMs);
    totalSelfMs += totalMs;
    for (const [key, frame] of frames) {
      const entry = merged.get(key) ?? { ...frame, selfMs: 0 };
      entry.selfMs += frame.selfMs;
      merged.set(key, entry);
    }
  }
  const topFrames = [...merged.values()]
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, top)
    .map((frame) => ({
      functionName: frame.functionName,
      url: frame.url,
      line: frame.line,
      selfMs: round(frame.selfMs),
      selfPercent:
        totalSelfMs > 0 ? round((frame.selfMs / totalSelfMs) * PERCENT) : 0,
    }));
  return { totalSelfMs: round(totalSelfMs), totalsMs, topFrames };
}

/**
 * Run one case under the profiler and return the merged result. One untimed warmup runs without
 * the profiler, then `runs` runs write `.cpuprofile` files into a fresh directory under
 * `profilesRoot`. Throws `CaseError` when a run fails.
 *
 * @param benchCase see packages/internal/benchmarks/README.md, "A case"
 */
export function profileCase(benchCase: BenchCase, options: ProfileOptions) {
  const { id, build, runs, top, interval } = options;
  const profilesRoot = options.profilesRoot ?? defaultProfilesRoot();
  mkdirSync(profilesRoot, { recursive: true });
  const profileDir = mkdtempSync(join(profilesRoot, PROFILE_DIR_PREFIX));
  const existing = benchCase.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS;
  const nodeOptions = [existing, profilerFlags(profileDir, interval)]
    .filter(Boolean)
    .join(' ');
  const profiledCase = {
    ...benchCase,
    env: { ...benchCase.env, NODE_OPTIONS: nodeOptions },
  };
  measureCase(benchCase, UNTIMED_WARMUP_SETTINGS);
  measureCase(profiledCase, { warmup: 0, runs });
  const { files, parsed } = readProfiles(profileDir);
  const merged = mergeProfiles(parsed, top);
  return {
    case: id,
    build,
    runs,
    interval,
    profileDir,
    profiles: files.map((file, index) => ({
      file,
      totalMs: round(merged.totalsMs[index]!),
    })),
    totalSelfMs: merged.totalSelfMs,
    topFrames: merged.topFrames,
  };
}

/** Default profile root: `<os.tmpdir()>/houserules-bench/profiles`. */
function defaultProfilesRoot(): string {
  return join(tmpdir(), 'houserules-bench', 'profiles');
}

function round(value: number): number {
  return Math.round(value * ROUND_FACTOR) / ROUND_FACTOR;
}

/** The profiler flags appended to `NODE_OPTIONS`, so child node processes profile too. */
function profilerFlags(dir: string, interval: number): string {
  return `--cpu-prof --cpu-prof-dir=${dir} --cpu-prof-interval=${interval}`;
}

function isCpuProfile(value: unknown): value is CpuProfile {
  return (
    typeof value === 'object' &&
    value !== null &&
    'nodes' in value &&
    Array.isArray(value.nodes) &&
    'samples' in value &&
    Array.isArray(value.samples) &&
    'timeDeltas' in value &&
    Array.isArray(value.timeDeltas)
  );
}

function parseCpuProfile(text: string): CpuProfile {
  const parsed: unknown = JSON.parse(text);
  if (!isCpuProfile(parsed)) throw new Error('not a V8 cpuprofile');
  return parsed;
}

function readProfiles(profileDir: string): {
  files: string[];
  parsed: CpuProfile[];
} {
  const files = readdirSync(profileDir)
    .filter((file) => file.endsWith(PROFILE_SUFFIX))
    .sort();
  const parsed = files.map((file) =>
    parseCpuProfile(readFileSync(join(profileDir, file), 'utf8')),
  );
  return { files, parsed };
}
