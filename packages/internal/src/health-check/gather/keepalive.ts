const NAME = String.raw`[A-Za-z_]\w*`;
const SECONDS = String.raw`\d+(?:\.\d+)?`;
const BARE_SLEEP = new RegExp(String.raw`^sleep\s+${SECONDS}$`);
const WAIT_LOOP = new RegExp(
  String.raw`^(?:(${NAME})=(\d+)\s*;\s*)?while\s+(.+?)\s*;\s*do\s+(.+?)\s*;\s*done$`,
);
const COUNTER_TEST = new RegExp(
  String.raw`^\[\s+(?:"\$(${NAME})"|\$(${NAME}))\s+-lt\s+(\d+)\s+\]$`,
);
const GREP_TEST = /^grep\s+-qE?(?:\s|$)/;
const INCREMENT = new RegExp(
  String.raw`^(${NAME})=\$\(\(\s*(${NAME})\s*\+\s*1\s*\)\)$`,
);
// The command after `--` is single-quoted, with the guard's '\'' escape, double-quoted, or bare words.
const BOUNDED_WRAPPER =
  /^node\s+\S*run-bounded\.mjs(?:\s+--[a-z][a-z-]*\s+\S+)*\s+--\s+(?:'((?:[^']|'\\'')*)'|"([^"\\]*)"|([^\s'"\\;&|`()<>][^'"\\;&|`()<>]*))$/;
// A `cd <dir> &&` prefix, with the directory single-quoted, double-quoted, or bare.
const LEADING_CD =
  /^cd\s+(?:'([^']*)'|"([^"\\]*)"|([^\s'"\\;&|`()<>]+))\s*&&\s*/;
const ESCAPED_SINGLE_QUOTE = "'\\''";
const AND = '&&';
// Outside quotes, each of these ends a test and starts a command of its own.
const COMMAND_BREAKS: ReadonlySet<string> = new Set([
  ';',
  '|',
  '&',
  '`',
  '(',
  ')',
]);

/**
 * Returns whether a Bash command is a keepalive: a bare `sleep <n>`, or the wait loop that
 * `packages/cli/payload/agents/phase-orchestrator.md` prescribes. The loop's condition is a
 * counter test, a `grep -q` or `grep -qE` test, or one of each joined by `&&`. Its body is one
 * `sleep <n>`, plus the counter's increment when the condition tests a counter, and a loop that
 * runs any other command is not a keepalive. Either form also counts as the command of a
 * `run-bounded.mjs` call, read by `unwrapBounded`, which is how a subagent starts it. That call
 * may sit behind a `cd <dir> &&`.
 *
 * It never reads `run_in_background`, so each caller checks that itself.
 *
 * @param command A Bash call's `input.command`, trimmed before matching. Any value that is not a
 * string is not a keepalive.
 */
export function isKeepaliveCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const unwrapped = unwrapBounded(command);
  if (BARE_SLEEP.test(unwrapped)) return true;
  const loop = WAIT_LOOP.exec(unwrapped);
  if (!loop) return false;
  const [, initialized, , condition, body] = loop;
  // Groups 3 and 4 are not optional in WAIT_LOOP, so a match always fills them.
  const counter = conditionCounter(condition!);
  if (counter === null) return false;
  if (initialized !== undefined && counter !== '' && initialized !== counter) {
    return false;
  }
  return isWaitBody(body!, counter);
}

/**
 * Returns the seconds of sleep a keepalive command asks for: `<n>` for a bare `sleep <n>`, and
 * the counter's remaining turns times the sleep for a wait loop. `undefined` for a command that
 * is not a keepalive, and for a loop that only a `grep` test ends, since its text sets no cap.
 */
export function computeKeepaliveCapSeconds(
  command: unknown,
): number | undefined {
  if (typeof command !== 'string' || !isKeepaliveCommand(command)) {
    return undefined;
  }
  const unwrapped = unwrapBounded(command);
  const loop = WAIT_LOOP.exec(unwrapped);
  if (!loop) return findSleepSeconds(unwrapped);
  const [, , start, condition, body] = loop;
  // isKeepaliveCommand accepted the loop, so its condition splits and its body holds one sleep.
  const limit = splitAtAnd(condition!)!
    .map((test) => COUNTER_TEST.exec(test)?.[3])
    .find((bound) => bound !== undefined);
  if (limit === undefined) return undefined;
  const sleep = body!
    .split(';')
    .map((step) => findSleepSeconds(step.trim()))
    .find((seconds) => seconds !== undefined);
  return Math.max(0, Number(limit) - Number(start ?? 0)) * sleep!;
}

/**
 * Returns the command a `node run-bounded.mjs [flags] -- <command>` call runs, trimmed, or the
 * trimmed input when it is not that call. A `cd <dir> &&` before the call is dropped with the
 * wrapper. Before any other command it stays. The wrapped command may be single-quoted, double-quoted, or
 * bare words with no quote or shell operator. A single-quoted one has each `'\''` turned back
 * into `'`, the escape the Bash guard's suggested rewrite uses.
 */
export function unwrapBounded(command: string): string {
  const trimmed = command.trim();
  const match = BOUNDED_WRAPPER.exec(splitLeadingCd(trimmed).rest);
  if (!match) return trimmed;
  const [, singleQuoted, doubleQuoted, bare] = match;
  if (singleQuoted !== undefined)
    return singleQuoted.replaceAll(ESCAPED_SINGLE_QUOTE, "'").trim();
  // The regex's three alternatives are exhaustive, so a match fills one of them.
  return (doubleQuoted ?? bare!).trim();
}

/**
 * Splits a trimmed command at its leading `cd <dir> &&`. Without one, `directory` is
 * `undefined` and `rest` is the whole command.
 */
export function splitLeadingCd(command: string): {
  directory: string | undefined;
  rest: string;
} {
  const match = LEADING_CD.exec(command);
  if (!match) return { directory: undefined, rest: command };
  const [prefix, singleQuoted, doubleQuoted, bare] = match;
  return {
    directory: singleQuoted ?? doubleQuoted ?? bare,
    rest: command.slice(prefix.length),
  };
}

/**
 * The variable a loop condition counts with, `''` when it counts none, or `null` when the
 * condition is not one counter test and one grep test at most.
 */
function conditionCounter(condition: string): string | null {
  const tests = splitAtAnd(condition);
  if (tests === null) return null;
  const counters = tests.map(counterName).filter((name) => name !== undefined);
  const grepCount = tests.filter((test) => GREP_TEST.test(test)).length;
  const isOneOfEachAtMost =
    counters.length <= 1 &&
    grepCount <= 1 &&
    counters.length + grepCount === tests.length;
  if (!isOneOfEachAtMost) return null;
  return counters[0] ?? '';
}

/** The `<n>` of a bare `sleep <n>`, or `undefined` for any other command. */
function findSleepSeconds(command: string): number | undefined {
  return BARE_SLEEP.test(command)
    ? Number(command.slice('sleep'.length))
    : undefined;
}

/** The variable a counter test reads, or `undefined` when `test` is not a counter test. */
function counterName(test: string): string | undefined {
  const match = COUNTER_TEST.exec(test);
  return match ? (match[1] ?? match[2]) : undefined;
}

/**
 * Splits a loop condition at each `&&` outside quotes. Returns `null` on an unclosed quote or on
 * any other operator outside quotes.
 */
function splitAtAnd(condition: string): string[] | null {
  const tests: string[] = [];
  let quote = '';
  let start = 0;
  for (let index = 0; index < condition.length; index += 1) {
    const char = condition.charAt(index);
    if (char === '\\' && quote !== "'") {
      index += 1;
    } else if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (condition.startsWith(AND, index)) {
      tests.push(condition.slice(start, index).trim());
      start = index + AND.length;
      index = start - 1;
    } else if (COMMAND_BREAKS.has(char)) {
      return null;
    }
  }
  if (quote) return null;
  tests.push(condition.slice(start).trim());
  return tests;
}

/** Whether a loop body is one `sleep <n>`, plus the increment of `counter` when there is one. */
function isWaitBody(body: string, counter: string): boolean {
  const steps = body.split(';').map((step) => step.trim());
  const sleepCount = steps.filter((step) => BARE_SLEEP.test(step)).length;
  const incrementCount = steps.filter((step) =>
    isIncrementOf(step, counter),
  ).length;
  const expectedIncrements = counter === '' ? 0 : 1;
  return (
    sleepCount === 1 &&
    incrementCount === expectedIncrements &&
    steps.length === 1 + expectedIncrements
  );
}

function isIncrementOf(step: string, counter: string): boolean {
  const match = INCREMENT.exec(step);
  return match !== null && match[1] === counter && match[2] === counter;
}
