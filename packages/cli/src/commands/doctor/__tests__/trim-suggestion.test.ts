import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { claudeProjectDir } from '@houserules/payload/entry-ledger';

import { checkTrimSuggestion } from '../trim-suggestion.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-30T12:00:00Z');

function fixture(modules: string[]): {
  top: string;
  configDir: string;
  transcripts: string;
} {
  const base = mkdtempSync(join(tmpdir(), 'doctor-trim-'));
  const top = join(base, 'repo');
  const configDir = join(base, 'config');
  mkdirSync(join(top, '.claude'), { recursive: true });
  writeFileSync(
    join(top, '.claude', 'houserules.manifest.json'),
    JSON.stringify({
      kitVersion: '0.0.0',
      installedAt: '2026-01-01',
      modules,
      files: {},
    }),
  );
  const projects = join(configDir, 'projects');
  const transcripts = join(projects, claudeProjectDir(top, projects));
  mkdirSync(transcripts, { recursive: true });
  return { top, configDir, transcripts };
}

function writeSession(
  transcripts: string,
  resultBytes: number,
  ageDays: number,
): void {
  const stamp = new Date(NOW - ageDays * DAY).toISOString();
  const lines = [
    {
      type: 'assistant',
      sessionId: 'trim-session',
      timestamp: stamp,
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'r1', name: 'Read', input: { command: 'x' } },
        ],
      },
    },
    {
      type: 'user',
      sessionId: 'trim-session',
      timestamp: stamp,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'r1',
            content: 'a'.repeat(resultBytes),
          },
        ],
      },
    },
  ];
  const file = join(transcripts, 'trim-session.jsonl');
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
  const mtime = new Date(NOW - ageDays * DAY);
  utimesSync(file, mtime, mtime);
}

function run(top: string, configDir: string) {
  return checkTrimSuggestion(top, {
    repoTop: top,
    claudeConfigDir: configDir,
    now: NOW,
  });
}

describe('checkTrimSuggestion', () => {
  it('warns with a stable id when an over-cap Read ran in the window and trim is not installed', () => {
    const { top, configDir, transcripts } = fixture(['core']);
    writeSession(transcripts, 20_000, 1);

    const { findings } = run(top, configDir);

    expect(findings).toHaveLength(1);
    expect(findings[0]?.level).toBe('WARN');
    expect(findings[0]?.id).toBe('tool-output-trim-suggested');
    expect(findings[0]?.msg).toContain('npx houserules modules');
  });

  it('gives no finding when trim is installed', () => {
    const { top, configDir, transcripts } = fixture([
      'core',
      'tool-output-trim',
    ]);
    writeSession(transcripts, 20_000, 1);

    expect(run(top, configDir).findings).toEqual([]);
  });

  it('gives no finding when no result is over the cap', () => {
    const { top, configDir, transcripts } = fixture(['core']);
    writeSession(transcripts, 100, 1);

    expect(run(top, configDir).findings).toEqual([]);
  });

  it('gives no finding when the over-cap result is only in a session older than 14 days', () => {
    const { top, configDir, transcripts } = fixture(['core']);
    writeSession(transcripts, 20_000, 20);

    expect(run(top, configDir).findings).toEqual([]);
  });
});
