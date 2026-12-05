import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  areaNamesOf,
  decodeBody,
  encodeBody,
  findSurfaceFiles,
  impliedSurfaceFiles,
  indexIsAuthoritative,
  ledgerDir,
  ledgerPath,
  normalizeSurfaceRef,
  parseEntries,
  PROJECTS_ENABLE_TOKEN,
  readLog,
  rebuildWouldDropEntries,
  renderMetadata,
  resolveAreaName,
  resolveSurfaceArg,
  unknownAreaMessage,
  surfacePath,
  surfaceRelFile,
  surfaceScope,
  resolveChat,
  claudeProjectDir,
  takeChatFlag,
} from '../entry-ledger.mjs';
import { emptyIndex, indexBasename, serializeIndex } from '../ledger-index.mjs';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'entry-ledger-'));
  roots.push(root);
  return root;
}

function writeAt(root: string, rel: string, body: string) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
  return full;
}

function onlyEntry(text: string) {
  const [entry] = parseEntries(text);
  if (!entry) throw new Error('expected parseEntries to return one entry');
  return entry;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('parseEntries', () => {
  it('returns the id, title, and body of an entry', () => {
    const entry = onlyEntry('## [SIM-aaaaaa] A title\n\nthe body\n\n---\n');

    expect(entry).toMatchObject({
      id: 'SIM-aaaaaa',
      title: 'A title',
      body: 'the body',
    });
  });

  it('lifts a metadata line out of the body and into meta', () => {
    const entry = onlyEntry(
      '## [SIM-aaaaaa] T\n\n**Logged:** 2026-01-01\n\nthe body\n\n---\n',
    );

    expect(entry.meta).toEqual({ Logged: '2026-01-01' });
    expect(entry.body).toBe('the body');
  });

  it('reads several labels joined by a middot on one line', () => {
    const entry = onlyEntry(
      '## [SIM-aaaaaa] T\n\n**Decided:** 2026-07-14 · **Status:** accepted\n\nbody\n\n---\n',
    );

    expect(entry.meta).toEqual({
      Decided: '2026-07-14',
      Status: 'accepted',
    });
  });

  it('keeps the first value when a label repeats', () => {
    const entry = onlyEntry(
      '## [SIM-aaaaaa] T\n\n**Logged:** 2026-01-01\n**Logged:** 2026-09-09\n\nbody\n\n---\n',
    );

    expect(entry.meta.Logged).toBe('2026-01-01');
  });

  it('leaves a repeated label line in the body rather than dropping it', () => {
    const entry = onlyEntry(
      '## [SIM-aaaaaa] T\n\n**Logged:** 2026-01-01\n**Logged:** 2026-09-09\n\nbody\n\n---\n',
    );

    expect(entry.body).toEqual('**Logged:** 2026-09-09\n\nbody');
  });

  it('ends an entry at the separator', () => {
    const entries = parseEntries(
      '## [SIM-aaaaaa] First\n\none\n\n---\n\n## [SIM-bbbbbb] Second\n\ntwo\n\n---\n',
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]?.body).toBe('one');
  });

  it('ignores prose before the first entry heading', () => {
    const entries = parseEntries(
      '# Backlog\n\nsome preamble\n\n## [SIM-aaaaaa] T\n\nbody\n\n---\n',
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]?.body).toBe('body');
  });
});

describe('renderMetadata', () => {
  it('renders one bolded label per line', () => {
    expect(renderMetadata({ Logged: '2026-01-01', Chat: 'abc' })).toBe(
      '**Logged:** 2026-01-01\n**Chat:** abc',
    );
  });

  it('drops a field whose value is null', () => {
    expect(renderMetadata({ Logged: '2026-01-01', Chat: null })).toBe(
      '**Logged:** 2026-01-01',
    );
  });

  it('round-trips through parseEntries', () => {
    const meta = renderMetadata({ Decided: '2026-07-14', Status: 'accepted' });

    const entry = onlyEntry(`## [SIM-aaaaaa] T\n\n${meta}\n\nbody\n\n---\n`);

    expect(entry.meta).toEqual({ Decided: '2026-07-14', Status: 'accepted' });
  });
});

describe('readLog', () => {
  it('returns nothing when the log does not exist', () => {
    expect(readLog(join(tempRoot(), 'absent.log'))).toEqual([]);
  });

  it('parses one record per line', () => {
    const root = tempRoot();
    const log = writeAt(root, 'a.log', '{"id":"A"}\n{"id":"B"}\n');

    expect(readLog(log)).toEqual([{ id: 'A' }, { id: 'B' }]);
  });

  it('skips an unparseable line rather than blinding the whole ledger', () => {
    const root = tempRoot();
    const log = writeAt(root, 'a.log', '{"id":"A"}\nnot json\n{"id":"B"}\n');

    expect(readLog(log)).toEqual([{ id: 'A' }, { id: 'B' }]);
  });
});

describe('findSurfaceFiles', () => {
  it('finds the root surface and every per-area surface in the ledger directory', () => {
    const root = tempRoot();
    writeAt(root, 'ledgers/BACKLOG.md', '');
    writeAt(root, 'ledgers/studio.BACKLOG.md', '');

    expect(findSurfaceFiles(join(root, 'ledgers'), 'BACKLOG.md')).toHaveLength(
      2,
    );
  });

  it('ignores a file with a different basename', () => {
    const root = tempRoot();
    writeAt(root, 'ledgers/DECISIONS.md', '');

    expect(findSurfaceFiles(join(root, 'ledgers'), 'BACKLOG.md')).toEqual([]);
  });

  it('ignores the ledger itself rather than treating it as a surface', () => {
    const root = tempRoot();
    writeAt(root, 'ledgers/backlog.jsonl', '');

    expect(findSurfaceFiles(join(root, 'ledgers'), 'BACKLOG.md')).toEqual([]);
  });

  it('returns nothing when the ledger directory does not exist', () => {
    expect(findSurfaceFiles(join(tempRoot(), 'absent'), 'BACKLOG.md')).toEqual(
      [],
    );
  });
});

describe('ledgerDir', () => {
  it('defaults to .claude/ledgers', () => {
    const root = tempRoot();

    expect(ledgerDir(root)).toBe(join(root, '.claude/ledgers'));
  });

  it('honors a configured directory', () => {
    const root = tempRoot();

    expect(ledgerDir(root, 'docs/ledgers')).toBe(join(root, 'docs/ledgers'));
  });

  it('falls back to the default when the configured path escapes the repo', () => {
    const root = tempRoot();

    expect(ledgerDir(root, '../outside')).toBe(join(root, '.claude/ledgers'));
  });

  it('refuses the repo root, where the self-ignore rule would hide every document', () => {
    const root = tempRoot();

    expect(ledgerDir(root, '.')).toBe(join(root, '.claude/ledgers'));
  });
});

describe('surfacePath', () => {
  it('leaves the root surface unprefixed', () => {
    expect(surfacePath('/l', 'BACKLOG.md')).toBe('/l/BACKLOG.md');
  });

  it('prefixes a per-area surface with the target name', () => {
    expect(surfacePath('/l', 'BACKLOG.md', 'studio')).toBe(
      '/l/studio.BACKLOG.md',
    );
  });
});

describe('surfaceScope', () => {
  it('names the repo root for an unprefixed surface', () => {
    expect(surfaceScope('/l/BACKLOG.md', 'BACKLOG.md', [])).toBe('repo root');
  });

  it('prefers the target label, which stays true when the surface holds repo-wide entries', () => {
    expect(
      surfaceScope('/l/studio.BACKLOG.md', 'BACKLOG.md', [
        { name: 'studio', label: 'Studio', pathPrefix: 'apps/studio/' },
      ]),
    ).toBe('Studio');
  });

  it('falls back to the path prefix for a target carrying no label', () => {
    expect(
      surfaceScope('/l/studio.BACKLOG.md', 'BACKLOG.md', [
        { name: 'studio', pathPrefix: 'apps/studio/' },
      ]),
    ).toBe('apps/studio');
  });

  it('falls back to the target name when no target matches', () => {
    expect(surfaceScope('/l/studio.BACKLOG.md', 'BACKLOG.md', [])).toBe(
      'studio',
    );
  });
});

describe('resolveSurfaceArg', () => {
  const LEDGERS = '/repo/.claude/ledgers';
  const TARGETS = [{ name: 'tower-push', pathPrefix: 'games/tower-push/' }];

  function resolveIn(arg?: string) {
    return resolveSurfaceArg('/repo', LEDGERS, 'BACKLOG.md', TARGETS, arg);
  }

  it('resolves an omitted argument to the root surface in the ledger directory', () => {
    expect(resolveIn()).toBe('/repo/.claude/ledgers/BACKLOG.md');
  });

  it('resolves the bare basename to the ledger directory rather than the repo root', () => {
    expect(resolveIn('BACKLOG.md')).toBe('/repo/.claude/ledgers/BACKLOG.md');
  });

  it('treats a bare word as an area name', () => {
    expect(resolveIn('studio')).toBe('/repo/.claude/ledgers/studio.BACKLOG.md');
  });

  it("treats an area's own surface filename as that area", () => {
    expect(resolveIn('studio.BACKLOG.md')).toBe(
      '/repo/.claude/ledgers/studio.BACKLOG.md',
    );
  });

  it('collapses a surface filename that already carries the basename twice', () => {
    expect(resolveIn('studio.BACKLOG.md.BACKLOG.md')).toBe(
      '/repo/.claude/ledgers/studio.BACKLOG.md',
    );
  });

  it('routes a path matching a configured pathPrefix to that area in the ledger directory', () => {
    expect(resolveIn('games/tower-push/BACKLOG.md')).toBe(
      '/repo/.claude/ledgers/tower-push.BACKLOG.md',
    );
  });

  it('routes a path matching no configured target to its trailing directory as the area', () => {
    expect(resolveIn('apps/studio/BACKLOG.md')).toBe(
      '/repo/.claude/ledgers/studio.BACKLOG.md',
    );
  });

  it('routes a ledger-dir-relative path back to the area it names', () => {
    expect(resolveIn('../../games/tower-push/BACKLOG.md')).toBe(
      '/repo/.claude/ledgers/tower-push.BACKLOG.md',
    );
  });

  it('resolves a path not naming a surface against the repo root, not the process cwd', () => {
    expect(resolveIn('docs/notes.md')).toBe('/repo/docs/notes.md');
  });

  it('falls back to the root surface for a literal path escaping the repo', () => {
    expect(resolveIn('../../elsewhere/notes.md')).toBe(
      '/repo/.claude/ledgers/BACKLOG.md',
    );
  });

  it.each([
    'games/tower-push/BACKLOG.md',
    'apps/studio/BACKLOG.md',
    '../../games/tower-push/BACKLOG.md',
    './BACKLOG.md',
    'studio',
    'BACKLOG.md',
    'docs/notes.md',
    'studio.BACKLOG.md',
    'studio.BACKLOG.md.BACKLOG.md',
  ])(
    'writes "%s" to the file the rebuild projection matches it to',
    (arg: string) => {
      const written = resolveIn(arg);

      expect(
        normalizeSurfaceRef(
          surfaceRelFile(LEDGERS, written),
          'BACKLOG.md',
          TARGETS,
        ),
      ).toBe(surfaceRelFile(LEDGERS, written));
    },
  );
});

describe('resolveAreaName', () => {
  const TARGETS = [{ name: 'tower-push', pathPrefix: 'games/tower-push/' }];

  function areaOf(arg: string) {
    return resolveAreaName(arg, 'BACKLOG.md', TARGETS);
  }

  it('reads a bare word as that area', () => {
    expect(areaOf('studio')).toBe('studio');
  });

  it("reads an area's own surface filename as that area", () => {
    expect(areaOf('studio.BACKLOG.md')).toBe('studio');
  });

  it('reads a path matching a configured pathPrefix as that target', () => {
    expect(areaOf('games/tower-push/BACKLOG.md')).toBe('tower-push');
  });

  it('reads a path matching no target as its trailing directory', () => {
    expect(areaOf('apps/studio/BACKLOG.md')).toBe('studio');
  });

  it('returns null for the bare basename, which names the repo-root surface', () => {
    expect(areaOf('BACKLOG.md')).toBeNull();
  });

  it('returns null for a dot-slash basename, which resolves to the root surface too', () => {
    expect(areaOf('./BACKLOG.md')).toBeNull();
  });

  it('returns null for a literal path that names no surface, since it escapes area resolution', () => {
    expect(areaOf('docs/notes.md')).toBeNull();
  });
});

describe('areaNamesOf', () => {
  const TARGETS = [{ name: 'tower-push', pathPrefix: 'games/tower-push/' }];

  it('names the area each per-area surface file stands for', () => {
    const files = [
      '/repo/.claude/ledgers/tower-push.BACKLOG.md',
      '/repo/.claude/ledgers/retired.BACKLOG.md',
    ];

    expect([
      ...areaNamesOf(files, '/repo/.claude/ledgers', 'BACKLOG.md', TARGETS),
    ]).toEqual(['tower-push', 'retired']);
  });

  it('skips the repo-root surface, which is not an area', () => {
    const files = ['/repo/.claude/ledgers/BACKLOG.md'];

    expect(
      areaNamesOf(files, '/repo/.claude/ledgers', 'BACKLOG.md', TARGETS).size,
    ).toBe(0);
  });
});

describe('unknownAreaMessage', () => {
  const TARGETS = [{ name: 'tower-push', pathPrefix: 'games/tower-push/' }];

  function complaintFor(arg?: string, existing: string[] = []) {
    return unknownAreaMessage(arg, 'BACKLOG.md', TARGETS, new Set(existing));
  }

  it('names the area, the config file, and every valid area', () => {
    expect(complaintFor('cli')).toBe(
      'Unknown area "cli". No target named "cli" is configured in houserules.config.json, ' +
        'and no surface for it exists yet.\n' +
        'Valid areas: (repo root), tower-push.',
    );
  });

  it('accepts a configured target', () => {
    expect(complaintFor('tower-push')).toBeNull();
  });

  it('accepts a path that resolves to a configured target', () => {
    expect(complaintFor('games/tower-push/BACKLOG.md')).toBeNull();
  });

  it('accepts an omitted argument, which means the repo-root surface', () => {
    expect(complaintFor()).toBeNull();
  });

  it('accepts an area the config no longer lists but whose surface still exists', () => {
    expect(complaintFor('retired', ['retired'])).toBeNull();
  });

  it('lists an existing unconfigured area among the valid ones', () => {
    expect(complaintFor('cli', ['retired'])).toBe(
      'Unknown area "cli". No target named "cli" is configured in houserules.config.json, ' +
        'and no surface for it exists yet.\n' +
        'Valid areas: (repo root), tower-push, retired.',
    );
  });

  it('rejects a path whose trailing directory names no target', () => {
    expect(complaintFor('apps/studio/BACKLOG.md')).toBe(
      'Unknown area "apps/studio/BACKLOG.md". No target named "studio" is configured in houserules.config.json, ' +
        'and no surface for it exists yet.\n' +
        'Valid areas: (repo root), tower-push.',
    );
  });
});

describe('normalizeSurfaceRef', () => {
  const TARGETS = [{ name: 'tower-push', pathPrefix: 'games/tower-push/' }];

  function normalize(recorded: string) {
    return normalizeSurfaceRef(recorded, 'DECISIONS.md', TARGETS);
  }

  it('leaves the root surface alone', () => {
    expect(normalize('DECISIONS.md')).toBe('DECISIONS.md');
  });

  it('leaves a canonical area surface alone', () => {
    expect(normalize('tower-push.DECISIONS.md')).toBe(
      'tower-push.DECISIONS.md',
    );
  });

  it('maps a repo-relative path onto the area its pathPrefix configures', () => {
    expect(normalize('games/tower-push/DECISIONS.md')).toBe(
      'tower-push.DECISIONS.md',
    );
  });

  it('falls back to the trailing directory for a path matching no target', () => {
    expect(normalize('apps/studio/DECISIONS.md')).toBe('studio.DECISIONS.md');
  });

  it('folds a doubled basename back onto the area it belongs to', () => {
    expect(normalize('tower-push.DECISIONS.md.DECISIONS.md')).toBe(
      'tower-push.DECISIONS.md',
    );
  });

  it('folds a basename repeated more than twice', () => {
    expect(normalize('tower-push.DECISIONS.md.DECISIONS.md.DECISIONS.md')).toBe(
      'tower-push.DECISIONS.md',
    );
  });

  it('leaves a bare area name alone, since it names no file yet', () => {
    expect(normalize('tower-push')).toBe('tower-push');
  });
});

describe('impliedSurfaceFiles', () => {
  const TARGETS = [{ name: 'tower-push', pathPrefix: 'games/tower-push/' }];

  it('implies a surface the ledger records but nothing has rendered', () => {
    const dir = join(tempRoot(), 'ledgers');

    expect(
      impliedSurfaceFiles(dir, 'DECISIONS.md', ['tower-push'], TARGETS),
    ).toEqual([join(dir, 'tower-push')]);
  });

  it('collapses a doubled surface left on disk onto the area it belongs to', () => {
    const root = tempRoot();
    writeAt(root, 'ledgers/tower-push.DECISIONS.md', '');
    writeAt(root, 'ledgers/tower-push.DECISIONS.md.DECISIONS.md', '');

    expect(
      impliedSurfaceFiles(join(root, 'ledgers'), 'DECISIONS.md', [], TARGETS),
    ).toEqual([join(root, 'ledgers/tower-push.DECISIONS.md')]);
  });

  it('collapses a doubled name recorded on a ledger entry', () => {
    const dir = join(tempRoot(), 'ledgers');

    expect(
      impliedSurfaceFiles(
        dir,
        'DECISIONS.md',
        ['tower-push.DECISIONS.md', 'tower-push.DECISIONS.md.DECISIONS.md'],
        TARGETS,
      ),
    ).toEqual([join(dir, 'tower-push.DECISIONS.md')]);
  });
});

describe('surfaceRelFile', () => {
  it('records the root surface as a bare basename, matching records written before the move', () => {
    expect(
      surfaceRelFile(
        '/repo/.claude/ledgers',
        '/repo/.claude/ledgers/BACKLOG.md',
      ),
    ).toBe('BACKLOG.md');
  });

  it('records an area surface by its prefixed filename', () => {
    expect(
      surfaceRelFile(
        '/repo/.claude/ledgers',
        '/repo/.claude/ledgers/studio.BACKLOG.md',
      ),
    ).toBe('studio.BACKLOG.md');
  });

  it('stays stable when the ledger directory is configured elsewhere', () => {
    expect(
      surfaceRelFile('/repo/docs/ledgers', '/repo/docs/ledgers/BACKLOG.md'),
    ).toBe('BACKLOG.md');
  });
});

describe('takeChatFlag', () => {
  it('splices a separated --chat and its value out of argv', () => {
    const argv = ['add', '--chat', 'session-7', 'TITLE'];

    expect(takeChatFlag(argv)).toBe('session-7');
    expect(argv).toEqual(['add', 'TITLE']);
  });

  it('splices a joined --chat= out of argv', () => {
    const argv = ['add', '--chat=session-7', 'TITLE'];

    expect(takeChatFlag(argv)).toBe('session-7');
    expect(argv).toEqual(['add', 'TITLE']);
  });

  it('returns null and leaves argv alone when the flag is absent', () => {
    const argv = ['add', 'TITLE'];

    expect(takeChatFlag(argv)).toBeNull();
    expect(argv).toEqual(['add', 'TITLE']);
  });
});

describe('resolveChat', () => {
  it('suppresses provenance for the sentinel "none"', () => {
    expect(resolveChat('none', tempRoot())).toBeNull();
  });

  it('takes an explicit id over anything detected', () => {
    expect(resolveChat('session-7', tempRoot())).toBe('session-7');
  });
});

describe('resolveChat session detection', () => {
  it('returns CLAUDE_CODE_SESSION_ID without reading transcripts', () => {
    vi.stubEnv('CLAUDE_SESSION_ID', '');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'harness-1');
    vi.stubEnv('HOME', join(tempRoot(), 'missing-home'));

    expect(resolveChat(null, tempRoot())).toBe('harness-1');
  });

  it('prefers CLAUDE_SESSION_ID when both are set', () => {
    vi.stubEnv('CLAUDE_SESSION_ID', 'manual-2');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'harness-1');

    expect(resolveChat(null, tempRoot())).toBe('manual-2');
  });
});

describe('claudeProjectDir', () => {
  it.each([
    ['/Users/x/repo', '-Users-x-repo'],
    ['/Users/x/Projects/my.repo', '-Users-x-Projects-my-repo'],
    ['/Users/x/my_repo', '-Users-x-my-repo'],
    ['/Users/x/my repo', '-Users-x-my-repo'],
  ])('encodes %s as %s', (path, expected) => {
    expect(claudeProjectDir(path)).toBe(expected);
  });

  it('returns the 200-character prefix when the projects directory is empty', () => {
    const projectsDir = tempRoot();

    expect(claudeProjectDir('/' + 'a'.repeat(300), projectsDir)).toBe(
      '-' + 'a'.repeat(199),
    );
  });

  it('returns the full directory name that starts with the prefix', () => {
    const projectsDir = tempRoot();
    const prefix = '-' + 'a'.repeat(199);
    mkdirSync(join(projectsDir, `${prefix}-x7k2p9`));
    mkdirSync(join(projectsDir, '-Users-other'));

    expect(claudeProjectDir('/' + 'a'.repeat(300), projectsDir)).toBe(
      `${prefix}-x7k2p9`,
    );
  });

  it('returns the prefix when two entries start with it', () => {
    const projectsDir = tempRoot();
    const prefix = '-' + 'a'.repeat(199);
    mkdirSync(join(projectsDir, `${prefix}-one`));
    mkdirSync(join(projectsDir, `${prefix}-two`));

    expect(claudeProjectDir('/' + 'a'.repeat(300), projectsDir)).toBe(prefix);
  });

  it('returns the prefix when the projects directory does not exist', () => {
    const missing = join(tempRoot(), 'missing');

    expect(claudeProjectDir('/' + 'a'.repeat(300), missing)).toBe(
      '-' + 'a'.repeat(199),
    );
  });

  it('returns a short name without reading the projects directory', () => {
    const projectsDir = tempRoot();
    mkdirSync(join(projectsDir, '-Users-x-repo-x7k2p9'));

    expect(claudeProjectDir('/Users/x/repo', projectsDir)).toBe(
      '-Users-x-repo',
    );
    expect(
      claudeProjectDir('/Users/x/repo', join(projectsDir, 'missing')),
    ).toBe('-Users-x-repo');
  });
});

function entriesOf(count: number): string {
  let text = '';
  for (let i = 0; i < count; i++) {
    text += `## [SIM-aaaaa${i}] Entry ${i}\n\nbody ${i}\n\n---\n\n`;
  }
  return text;
}

describe('ledgerPath', () => {
  it('returns the ledgers path when no ledger exists anywhere', () => {
    const root = tempRoot();

    const result = ledgerPath(root, 'decision-log');

    expect(result).toBe(join(root, '.claude/ledgers/decision-log.jsonl'));
  });

  it('returns the ledgers path and leaves it alone when it already exists', () => {
    const root = tempRoot();
    writeAt(root, '.claude/ledgers/decision-log.jsonl', '{"id":"A"}\n');

    const result = ledgerPath(root, 'decision-log');

    expect(result).toBe(join(root, '.claude/ledgers/decision-log.jsonl'));
    expect(readFileSync(result, 'utf8')).toBe('{"id":"A"}\n');
  });

  it('migrates a legacy .log and preserves its exact byte content', () => {
    const root = tempRoot();
    const legacyBody = '{"id":"A"}\n{"id":"B"}\n';
    writeAt(root, '.claude/decision-log.log', legacyBody);

    const result = ledgerPath(root, 'decision-log');

    expect(result).toBe(join(root, '.claude/ledgers/decision-log.jsonl'));
    expect(readFileSync(result, 'utf8')).toBe(legacyBody);
    expect(
      existsSync(join(root, '.claude/decision-log.log')),
      '.claude/decision-log.log was removed after migration',
    ).toBe(false);
  });

  it('migrates a flat .jsonl left by the previous layout', () => {
    const root = tempRoot();
    writeAt(root, '.claude/decision-log.jsonl', '{"id":"A"}\n');

    const result = ledgerPath(root, 'decision-log');

    expect(result).toBe(join(root, '.claude/ledgers/decision-log.jsonl'));
    expect(readFileSync(result, 'utf8')).toBe('{"id":"A"}\n');
    expect(
      existsSync(join(root, '.claude/decision-log.jsonl')),
      '.claude/decision-log.jsonl was removed after migration',
    ).toBe(false);
  });

  it('prefers the newest layout and leaves older files untouched', () => {
    const root = tempRoot();
    writeAt(root, '.claude/ledgers/decision-log.jsonl', '{"id":"current"}\n');
    writeAt(root, '.claude/decision-log.jsonl', '{"id":"flat"}\n');
    writeAt(root, '.claude/decision-log.log', '{"id":"legacy"}\n');

    const result = ledgerPath(root, 'decision-log');

    expect(readFileSync(result, 'utf8')).toBe('{"id":"current"}\n');
    expect(
      existsSync(join(root, '.claude/decision-log.jsonl')),
      '.claude/decision-log.jsonl is left untouched',
    ).toBe(true);
    expect(
      existsSync(join(root, '.claude/decision-log.log')),
      '.claude/decision-log.log is left untouched',
    ).toBe(true);
  });
});

describe('rebuildWouldDropEntries', () => {
  it('returns false when the file does not exist', () => {
    const root = tempRoot();

    expect(
      rebuildWouldDropEntries(join(root, 'DECISIONS.md'), entriesOf(1)),
      'a missing file reports no dropped entries',
    ).toBe(false);
  });

  it('returns false when the file has no entries', () => {
    const root = tempRoot();
    const file = writeAt(
      root,
      'DECISIONS.md',
      '# Decisions\n\nno entries yet\n',
    );

    expect(
      rebuildWouldDropEntries(file, entriesOf(1)),
      'a file with no entries reports no dropped entries',
    ).toBe(false);
  });

  it('returns true when a four-entry file is replaced by one-entry content', () => {
    const root = tempRoot();
    const file = writeAt(root, 'DECISIONS.md', entriesOf(4));

    expect(
      rebuildWouldDropEntries(file, entriesOf(1)),
      'replacing 4 entries with 1 reports dropped entries',
    ).toBe(true);
  });

  it('returns false when the only missing entry is one the ledger recorded as removed', () => {
    const root = tempRoot();
    const file = writeAt(root, 'BACKLOG.md', entriesOf(3));

    expect(
      rebuildWouldDropEntries(file, entriesOf(2), new Set(['SIM-aaaaa2'])),
      'a ledger-recorded removal reports no dropped entries',
    ).toBe(false);
  });

  it('returns true when an entry vanishes that the ledger did not record as removed', () => {
    const root = tempRoot();
    const file = writeAt(root, 'BACKLOG.md', entriesOf(3));

    expect(
      rebuildWouldDropEntries(file, entriesOf(2), new Set(['SIM-aaaaa9'])),
      'an unrecorded removal reports dropped entries',
    ).toBe(true);
  });

  it('returns true when one entry is swapped for another and the count is unchanged', () => {
    const root = tempRoot();
    const file = writeAt(root, 'BACKLOG.md', entriesOf(2));
    const swapped = `${entriesOf(1)}## [SIM-bbbbb0] Other\n\nbody\n\n---\n\n`;

    expect(
      rebuildWouldDropEntries(file, swapped),
      'swapping one entry for another reports dropped entries',
    ).toBe(true);
  });

  it('returns false when the replacement has the same entry count', () => {
    const root = tempRoot();
    const file = writeAt(root, 'DECISIONS.md', entriesOf(3));

    expect(
      rebuildWouldDropEntries(file, entriesOf(3)),
      'an unchanged entry count reports no dropped entries',
    ).toBe(false);
  });

  it('returns false when the replacement has more entries', () => {
    const root = tempRoot();
    const file = writeAt(root, 'DECISIONS.md', entriesOf(2));

    expect(
      rebuildWouldDropEntries(file, entriesOf(3)),
      'more entries than before reports no dropped entries',
    ).toBe(false);
  });
});

describe('encodeBody', () => {
  it('round-trips a body through decodeBody', () => {
    expect(decodeBody(encodeBody('a body · with punctuation'))).toBe(
      'a body · with punctuation',
    );
  });

  it('encodes an absent body as the empty string', () => {
    expect(decodeBody(encodeBody(undefined))).toBe('');
  });
});

describe('indexIsAuthoritative', () => {
  it('returns false when no enable token is present, even with an index file on disk', () => {
    const root = tempRoot();
    writeAt(
      root,
      indexBasename('backlog'),
      serializeIndex(emptyIndex('backlog', '2026-08-03T00:00:00.000Z')),
    );

    expect(
      indexIsAuthoritative(root, 'backlog'),
      'no enable token means the index is not authoritative',
    ).toBe(false);
  });

  it('returns false when the enable token is present but no index has been pulled', () => {
    const root = tempRoot();
    writeAt(root, PROJECTS_ENABLE_TOKEN, '{}');

    expect(
      indexIsAuthoritative(root, 'backlog'),
      'no pulled index means the index is not authoritative',
    ).toBe(false);
  });

  it('returns true when the enable token is present and a valid index has been pulled', () => {
    const root = tempRoot();
    writeAt(root, PROJECTS_ENABLE_TOKEN, '{}');
    writeAt(
      root,
      indexBasename('backlog'),
      serializeIndex(emptyIndex('backlog', '2026-08-03T00:00:00.000Z')),
    );

    expect(
      indexIsAuthoritative(root, 'backlog'),
      'an enable token plus a pulled index makes the index authoritative',
    ).toBe(true);
  });
});
