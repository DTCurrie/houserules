#!/usr/bin/env node
/**
 * Prints a session list for the audit scripts: one `#` comment line, then one
 * `path<TAB>bytes<TAB>last-write<TAB>note<TAB>entrypoint` line per transcript. The top-level
 * `*.jsonl` files of the directory come newest last-write first. The note is empty.
 *
 * Usage: node list-sessions.ts [--since <YYYY-MM-DD>] [--subagents] <transcripts-dir>
 *
 * `--since` keeps a session whose local last-write date is on or after that date. `--subagents`
 * puts every `subagents/**\/agent-*.jsonl` of a session after its main line, with an empty
 * entrypoint.
 *
 * Exit codes: 0 printed, 2 bad usage. Reads the directory only and writes stdout only.
 * Node builtins and the sibling `entrypoint.ts` only.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readEntrypoint } from './entrypoint.ts';

const USAGE =
  'usage: node list-sessions.ts [--since <YYYY-MM-DD>] [--subagents] <transcripts-dir>';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EXIT_USAGE = 2;
const MILLISECONDS_PER_MINUTE = 60_000;

/** Local time to the second, with no zone suffix. */
function formatLastWrite(date: Date): string {
  const shifted =
    date.getTime() - date.getTimezoneOffset() * MILLISECONDS_PER_MINUTE;
  return new Date(shifted).toISOString().slice(0, 19);
}

function findEntrypoint(file: string): string {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    try {
      const entrypoint = readEntrypoint(JSON.parse(line));
      if (entrypoint !== null) return entrypoint;
    } catch {
      // A blank or torn line carries no entrypoint.
    }
  }
  return '';
}

function formatLine(file: string, entrypoint: string): string {
  const { size, mtime } = statSync(file);
  return [file, size, formatLastWrite(mtime), '', entrypoint].join('\t');
}

function collectSubagentFiles(sessionDir: string): string[] {
  const dir = join(sessionDir, 'subagents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => /^agent-.*\.jsonl$/.test(basename(name)))
    .sort()
    .map((name) => join(dir, name));
}

function readArgs() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { since: { type: 'string' }, subagents: { type: 'boolean' } },
    });
    const [dir, ...extra] = positionals;
    const isBadDate = values.since !== undefined && !DATE.test(values.since);
    if (dir === undefined || extra.length || isBadDate) return undefined;
    return { dir: resolve(dir), ...values };
  } catch {
    return undefined;
  }
}

function main(): void {
  const args = readArgs();
  if (!args) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = EXIT_USAGE;
    return;
  }
  const sessions = readdirSync(args.dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => join(args.dir, name))
    .map((file) => ({ file, mtime: statSync(file).mtime }))
    .filter(({ mtime }) => !args.since || formatLastWrite(mtime) >= args.since)
    .sort((left, right) => right.mtime.getTime() - left.mtime.getTime());
  console.log('# path\tbytes\tlast-write\tnote\tentrypoint');
  for (const { file } of sessions) {
    console.log(formatLine(file, findEntrypoint(file)));
    if (!args.subagents) continue;
    for (const agent of collectSubagentFiles(file.replace(/\.jsonl$/, '')))
      console.log(formatLine(agent, ''));
  }
}

main();
