import { describe, expect, it } from 'vitest';

import { formatSecretsRefusal, isSecretsPath } from '../secret-files.mjs';

describe('isSecretsPath', () => {
  it.each([
    '.env',
    '.env.local',
    'server.pem',
    'deploy.key',
    'id_rsa',
    'id_rsa.pub',
    'credentials-prod.json',
    'cert.p12',
  ])('treats %s as a secrets file', (path) => {
    expect(isSecretsPath(path, [])).toBe(true);
  });

  it.each(['.env.example', '.env.sample', '.env.template'])(
    'exempts %s, which holds placeholders',
    (path) => {
      expect(isSecretsPath(path, [])).toBe(false);
    },
  );

  it.each(['env.ts', '.envrc', 'README.md'])(
    'does not treat %s as a secrets file',
    (path) => {
      expect(isSecretsPath(path, [])).toBe(false);
    },
  );

  it('matches a nested path by its basename', () => {
    expect(isSecretsPath('apps/web/.env.local', [])).toBe(true);
  });

  it('exempts a nested placeholder file', () => {
    expect(isSecretsPath('apps/web/.env.example', [])).toBe(false);
  });

  it('matches an extra pattern when given', () => {
    expect(isSecretsPath('db.secret', ['*.secret'])).toBe(true);
  });

  it('does not match that file without the extra pattern', () => {
    expect(isSecretsPath('db.secret', [])).toBe(false);
  });
});

describe('formatSecretsRefusal', () => {
  it('names the path and the three safe routes', () => {
    const text = formatSecretsRefusal('x');

    expect(text).toContain('x is a secrets file');
    expect(text).toContain('(1) ask the user');
    expect(text).toContain('(2) read the value inside a script');
    expect(text).toContain('(3) list key names with a parser');
  });
});
