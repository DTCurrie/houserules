import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(
  new URL('../gather/list-sessions.ts', import.meta.url),
);

/** Writes a transcript of the records, last written at noon local time on the day. */
function write(file: string, day: string, records: object[]): void {
  writeFileSync(
    file,
    records.map((record) => JSON.stringify(record) + '\n').join(''),
  );
  const at = new Date(`${day}T12:00:00`);
  utimesSync(file, at, at);
}

function buildFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'list-sessions-test-'));
  write(join(dir, 'old.jsonl'), '2026-11-01', [{ type: 'user' }]);
  write(join(dir, 'headless.jsonl'), '2026-11-20', [
    { type: 'summary' },
    { type: 'user', entrypoint: 'sdk-cli' },
    { type: 'user', entrypoint: 'cli' },
  ]);
  write(join(dir, 'typed.jsonl'), '2026-11-10', [
    { type: 'user', entrypoint: 'cli' },
  ]);
  const nested = join(dir, 'headless', 'subagents', 'workflows', 'w1');
  mkdirSync(nested, { recursive: true });
  write(join(nested, 'agent-b.jsonl'), '2026-11-20', [{ entrypoint: 'cli' }]);
  write(join(nested, 'journal.jsonl'), '2026-11-20', [{}]);
  return dir;
}

function run(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

/** The listed lines as their fields, with each path made relative to the directory. */
function list(dir: string, flags: string[] = []): string[][] {
  const result = run([...flags, dir]);
  assert.equal(result.status, 0, result.stderr);
  const [comment, ...lines] = result.stdout.replace(/\n$/, '').split('\n');
  assert.match(comment ?? '', /^#/);
  return lines.map((line) => line.replace(`${dir}/`, '').split('\t'));
}

describe('list-sessions', () => {
  it('prints main transcripts newest first with size, time, and entrypoint', () => {
    const rows = list(buildFixture());
    assert.deepEqual(
      rows.map(([path, , lastWrite, note, entrypoint]) => [
        path,
        lastWrite,
        note,
        entrypoint,
      ]),
      [
        ['headless.jsonl', '2026-11-20T12:00:00', '', 'sdk-cli'],
        ['typed.jsonl', '2026-11-10T12:00:00', '', 'cli'],
        ['old.jsonl', '2026-11-01T12:00:00', '', ''],
      ],
    );
    assert.equal(rows[2]?.[1], String('{"type":"user"}\n'.length));
  });

  it('keeps sessions last written on or after --since', () => {
    const rows = list(buildFixture(), ['--since', '2026-11-10']);
    assert.deepEqual(
      rows.map(([path]) => path),
      ['headless.jsonl', 'typed.jsonl'],
    );
  });

  it('puts subagent transcripts after their main line with --subagents', () => {
    const rows = list(buildFixture(), ['--subagents']);
    assert.deepEqual(
      rows.map((row) => [row[0], row[4]]),
      [
        ['headless.jsonl', 'sdk-cli'],
        ['headless/subagents/workflows/w1/agent-b.jsonl', ''],
        ['typed.jsonl', 'cli'],
        ['old.jsonl', ''],
      ],
    );
  });

  it('exits 2 with a usage line on a missing or extra argument', () => {
    for (const args of [[], ['a', 'b'], ['--since'], ['--nope', 'a']]) {
      const result = run(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, /^usage: /);
      assert.equal(result.stdout, '');
    }
  });
});
