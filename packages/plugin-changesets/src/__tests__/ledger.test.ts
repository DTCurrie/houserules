import { beforeEach, describe, expect, it } from 'vitest';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { useInstalledRepo } from '#test/repo';
import { runIn, runScript } from '#test/run';
import { houseConfigPath, readJson } from '#test/installed-tree';

const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('ledger', () => {
  let root: string;

  beforeEach(() => {
    root = useInstalledRepo('pnpm-monorepo', {
      modules: 'cs/ledger',
      plugins: [{ name: PLUGIN_ROOT, alias: 'cs' }],
    });
  });

  it('installs the ledger script', () => {
    expect(
      existsSync(join(root, '.claude/scripts/package-changelog.mjs')),
      '.claude/scripts/package-changelog.mjs exists',
    ).toBe(true);
  });

  it('ships the archivist agent template the ledger module references', () => {
    expect(
      existsSync(
        join(root, '.claude/templates/agents/archivist.agent.md.template'),
      ),
      '.claude/templates/agents/archivist.agent.md.template exists',
    ).toBe(true);
  });

  it('retargets each target’s changelog to .claude/changelogs/ instead of CHANGELOG.md', () => {
    const config = readJson<{
      ledger: { enabled: boolean };
      targets: { name: string; changelogPath: string; logPath: string }[];
    }>(houseConfigPath(root));
    expect(config.ledger.enabled, 'config.ledger.enabled is true').toBe(true);
    const cityville = config.targets.find((t) => t.name === 'cityville');
    expect(cityville?.changelogPath).toBe('.claude/changelogs/cityville.md');
    expect(cityville?.logPath).toBe('.claude/changelogs/cityville.log');
  });

  it('records a change into the retargeted changelog for a target', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);
    const rec = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });
    expect(rec.status, rec.stderr).toBe(0);
    const changelogPath = join(root, '.claude/changelogs/cityville.md');
    expect(existsSync(changelogPath), `${changelogPath} exists`).toBe(true);
    const logPath = join(root, '.claude/changelogs/cityville.log');
    expect(existsSync(logPath), `${logPath} exists`).toBe(true);
  });

  it('skips a commit that does not touch the target, exiting 0 with a diagnostic', () => {
    writeFileSync(
      join(root, 'apps/studio/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: studio change']);

    const rec = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });

    expect(rec.status).toBe(0);
    expect(rec.stderr).toMatch(
      /does not touch games\/cityville\/src\/\. Nothing recorded\./,
    );
    const changelogPath = join(root, '.claude/changelogs/cityville.md');
    expect(existsSync(changelogPath), `${changelogPath} absent`).toBe(false);
  });

  it('skips a duplicate record for a commit already in the changelog', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);
    runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });

    const rec = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });

    expect(rec.status).toBe(0);
    expect(rec.stderr).toMatch(/already in .*cityville\.md. Skipping\./);
  });

  it('exits 1 when --changes is missing', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);

    const rec = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD'],
    });

    expect(rec.status).toBe(1);
    expect(rec.stderr).toMatch(/Missing required --changes/);
    const changelogPath = join(root, '.claude/changelogs/cityville.md');
    expect(existsSync(changelogPath), `${changelogPath} absent`).toBe(false);
  });

  it('exits 1 with no matching entries when show finds no log file yet', () => {
    const r = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['show', 'cityville', 'abc1234'],
    });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/No cityville changelog log yet\./);
  });

  it('prints the matching recorded entry for show', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);
    const rec = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });
    const sha = rec.stdout.trim();

    const r = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['show', 'cityville', sha],
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/feat: cityville change/);
    expect(r.stdout).toMatch(/did a thing/);
  });

  it('exits 1 when show finds no entry matching the ref', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);
    runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });

    const r = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['show', 'cityville', 'deadbeef'],
    });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/No log entries for deadbeef\./);
  });

  it('lists every recorded entry for a target', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);
    runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });

    const r = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['list', 'cityville'],
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/feat: cityville change/);
  });

  it('reports skipped lines on stderr when the log has a corrupted entry, without dropping the good ones from list', () => {
    writeFileSync(
      join(root, 'games/cityville/src/extra.ts'),
      'export const extra = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville change']);
    runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['record', 'cityville', 'HEAD', '--changes', '- did a thing'],
    });
    appendFileSync(
      join(root, '.claude/changelogs/cityville.log'),
      'not valid json\n',
    );

    const r = runScript(root, '.claude/scripts/package-changelog.mjs', {
      args: ['list', 'cityville'],
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/feat: cityville change/);
    expect(r.stderr).toMatch(/skipped 1 line\(s\)/);
  });
});

const LEDGER_SCRIPT = '.claude/scripts/package-changelog.mjs';
const CITYVILLE_LOG = '.claude/changelogs/cityville.log';
const SHORT_SHA_LENGTH = 7;

describe('ledger entries recorded before their commit', () => {
  let root: string;

  beforeEach(() => {
    root = useInstalledRepo('pnpm-monorepo', {
      modules: 'cs/ledger',
      plugins: [{ name: PLUGIN_ROOT, alias: 'cs' }],
    });
    commitAll('chore: baseline');
  });

  function git(...args: string[]) {
    return runIn(root, 'git', args).trim();
  }

  function commitAll(message: string) {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }

  function edit(file: string) {
    writeFileSync(join(root, file), 'export const extra = 1;\n');
  }

  function ledger(...args: string[]) {
    return runScript(root, LEDGER_SCRIPT, { args });
  }

  function recordNext(target: string, subject: string) {
    const r = ledger(
      'record',
      target,
      '--subject',
      subject,
      '--changes',
      `- ${subject}`,
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  }

  function listedShas(target: string) {
    const r = ledger('list', target);
    expect(r.status, r.stderr).toBe(0);
    return r.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('  ')[0]);
  }

  function writeHashKeyedEntry(fullSha: string) {
    mkdirSync(join(root, '.claude/changelogs'), { recursive: true });
    writeFileSync(
      join(root, CITYVILLE_LOG),
      `${JSON.stringify({
        ts: '2026-01-02T03:04:05.000Z',
        action: 'record',
        sha: fullSha.slice(0, SHORT_SHA_LENGTH),
        fullSha,
        date: '2026-01-02',
        subject: 'feat: old entry',
        body: '',
        reason: '',
        backlog: [],
        files: ['games/cityville/src/extra.ts'],
        changes: '- old',
      })}\n`,
    );
  }

  it('prints an id from record that show reads back before any commit', () => {
    edit('games/cityville/src/extra.ts');

    const id = recordNext('cityville', 'feat: early entry');

    expect(id).toMatch(/^cl-[0-9a-f]{10}$/);
    const shown = ledger('show', 'cityville', id);
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('record pending — feat: early entry');
    expect(shown.stdout).toContain(`id: ${id}`);
    expect(shown.stdout).toContain('files: games/cityville/src/extra.ts');
    expect(
      readFileSync(join(root, '.claude/changelogs/cityville.md'), 'utf8'),
    ).toContain(`## [${id}] feat: early entry`);
  });

  it('lists an entry not yet committed as pending', () => {
    edit('games/cityville/src/extra.ts');
    recordNext('cityville', 'feat: early entry');

    expect(listedShas('cityville')).toEqual(['pending']);
  });

  it('refuses a second record while the first is not committed', () => {
    edit('games/cityville/src/extra.ts');
    const id = recordNext('cityville', 'feat: early entry');

    const r = ledger(
      'record',
      'cityville',
      '--subject',
      'feat: another',
      '--changes',
      '- another',
    );

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`Entry ${id}`);
    expect(listedShas('cityville')).toHaveLength(1);
  });

  it('takes only the staged files when something is staged', () => {
    edit('games/cityville/src/staged.ts');
    git('add', '-A');
    edit('games/cityville/src/unstaged.ts');

    const id = recordNext('cityville', 'feat: staged only');

    expect(ledger('show', 'cityville', id).stdout).toContain(
      'files: games/cityville/src/staged.ts\n',
    );
  });

  it('takes modified and untracked files when nothing is staged', () => {
    edit('games/cityville/src/game.ts');
    edit('games/cityville/src/extra.ts');

    const id = recordNext('cityville', 'feat: working tree');

    expect(ledger('show', 'cityville', id).stdout).toContain(
      'files: games/cityville/src/extra.ts, games/cityville/src/game.ts\n',
    );
  });

  it('records nothing when the staged change leaves the target out', () => {
    edit('apps/studio/src/extra.ts');
    git('add', '-A');
    edit('games/cityville/src/extra.ts');

    const r = ledger(
      'record',
      'cityville',
      '--subject',
      'feat: elsewhere',
      '--changes',
      '- elsewhere',
    );

    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/does not touch games\/cityville\/src\//);
    expect(existsSync(join(root, CITYVILLE_LOG))).toBe(false);
  });

  it('follows its commit through an amend', () => {
    edit('games/cityville/src/extra.ts');
    recordNext('cityville', 'feat: amended');
    const before = commitAll('feat: amended');
    git('commit', '-q', '--amend', '-m', 'feat: amended again');
    const after = git('rev-parse', 'HEAD');

    expect(after).not.toBe(before);
    expect(listedShas('cityville')).toEqual([after.slice(0, SHORT_SHA_LENGTH)]);
    expect(ledger('show', 'cityville', after).status).toBe(0);
    expect(ledger('show', 'cityville', before).status).toBe(1);
  });

  it('resolves the entries of two targets to the one commit that holds both', () => {
    edit('games/cityville/src/extra.ts');
    edit('apps/studio/src/extra.ts');
    recordNext('cityville', 'feat: city half');
    recordNext('studio', 'feat: studio half');
    const sha = commitAll('feat: both').slice(0, SHORT_SHA_LENGTH);

    expect(listedShas('cityville')).toEqual([sha]);
    expect(listedShas('studio')).toEqual([sha]);
  });

  it('stays on its commit when a later commit reformats the log', () => {
    edit('games/cityville/src/extra.ts');
    recordNext('cityville', 'feat: original');
    const original = commitAll('feat: original');
    const log = join(root, CITYVILLE_LOG);
    const entry = JSON.parse(readFileSync(log, 'utf8')) as object;
    const spaced = Object.entries(entry)
      .reverse()
      .map(([key, value]) => `"${key}" : ${JSON.stringify(value)}`)
      .join(' , ');
    writeFileSync(log, `{ ${spaced} }\n`);
    const reformat = commitAll('style: reformat the log');

    expect(reformat).not.toBe(original);
    expect(listedShas('cityville')).toEqual([
      original.slice(0, SHORT_SHA_LENGTH),
    ]);
  });

  it('resolves three entries to the squash merge that landed them', () => {
    const main = git('rev-parse', '--abbrev-ref', 'HEAD');
    git('checkout', '-qb', 'feature');
    for (const name of ['one', 'two', 'three']) {
      edit(`games/cityville/src/${name}.ts`);
      recordNext('cityville', `feat: ${name}`);
      commitAll(`feat: ${name}`);
    }
    expect(new Set(listedShas('cityville')).size).toBe(3);

    git('checkout', '-q', main);
    git('merge', '-q', '--squash', 'feature');
    const squash = commitAll('feat: squashed').slice(0, SHORT_SHA_LENGTH);

    expect(listedShas('cityville')).toEqual([squash, squash, squash]);
  });

  it('resolves an entry recorded into a merge commit', () => {
    const main = git('rev-parse', '--abbrev-ref', 'HEAD');
    git('checkout', '-qb', 'feature');
    edit('games/cityville/src/extra.ts');
    commitAll('feat: on the branch');
    git('checkout', '-q', main);
    git('merge', '-q', '--no-ff', '--no-commit', 'feature');
    recordNext('cityville', 'feat: merged');
    const merge = commitAll('merge: feature');

    expect(listedShas('cityville')).toEqual([merge.slice(0, SHORT_SHA_LENGTH)]);
  });

  it('skips a hash record for a commit that already carries its entry', () => {
    edit('games/cityville/src/extra.ts');
    recordNext('cityville', 'feat: carried');
    commitAll('feat: carried');

    const r = ledger('record', 'cityville', 'HEAD', '--changes', '- again');

    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/already in .*cityville\.md\. Skipping\./);
    expect(listedShas('cityville')).toHaveLength(1);
  });

  it('keeps the stored hash of an old entry while it is an ancestor of HEAD', () => {
    edit('games/cityville/src/extra.ts');
    const described = commitAll('feat: old entry');
    writeHashKeyedEntry(described);
    commitAll('chore: ledger');

    expect(listedShas('cityville')).toEqual([
      described.slice(0, SHORT_SHA_LENGTH),
    ]);
  });

  it('derives the hash of an old entry whose commit an amend replaced', () => {
    edit('games/cityville/src/extra.ts');
    const replaced = commitAll('feat: old entry');
    writeHashKeyedEntry(replaced);
    git('add', '-A');
    git('commit', '-q', '--amend', '--no-edit');
    const amended = git('rev-parse', 'HEAD');

    expect(listedShas('cityville')).toEqual([
      amended.slice(0, SHORT_SHA_LENGTH),
    ]);
    expect(ledger('show', 'cityville', replaced).status).toBe(0);
  });

  it('requires a hash when git ignores the log, and says why', () => {
    writeFileSync(join(root, '.gitignore'), '.claude/changelogs/\n');
    edit('games/cityville/src/extra.ts');

    const early = ledger(
      'record',
      'cityville',
      '--subject',
      'feat: ignored',
      '--changes',
      '- ignored',
    );
    expect(early.status).toBe(1);
    expect(early.stderr.trim().split('\n')).toHaveLength(1);
    expect(early.stderr).toMatch(/cityville\.log is ignored by git/);

    const sha = commitAll('feat: ignored').slice(0, SHORT_SHA_LENGTH);
    const late = ledger('record', 'cityville', 'HEAD', '--changes', '- late');
    expect(late.status, late.stderr).toBe(0);
    expect(late.stdout.trim()).toBe(sha);
    expect(late.stderr).toMatch(/cityville\.log is ignored by git/);
    expect(listedShas('cityville')).toEqual([sha]);
  });

  it('requires a hash when the log exists but git does not track it', () => {
    writeHashKeyedEntry(git('rev-parse', 'HEAD'));
    edit('games/cityville/src/extra.ts');

    const r = ledger(
      'record',
      'cityville',
      '--subject',
      'feat: untracked',
      '--changes',
      '- untracked',
    );

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cityville\.log is not tracked by git/);
  });

  it('refuses a hash and a subject together', () => {
    const r = ledger(
      'record',
      'cityville',
      'HEAD',
      '--subject',
      'feat: both',
      '--changes',
      '- both',
    );

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not both/);
  });
});
