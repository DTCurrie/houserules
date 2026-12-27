import { describe, expect, it } from 'vitest';

import { HouseConfigError, parseHouseConfig } from '../config.js';

const minimalConfig = {
  version: 2,
  packageManager: 'pnpm',
  targets: [],
};

describe('parseHouseConfig', () => {
  it('accepts a minimal valid config', () => {
    expect(parseHouseConfig(JSON.stringify(minimalConfig))).toEqual(
      minimalConfig,
    );
  });

  it('rejects an unknown top-level key', () => {
    const raw = JSON.stringify({ ...minimalConfig, notAField: true });
    expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
  });

  it('accepts modules and payload.commit', () => {
    const config = {
      ...minimalConfig,
      modules: ['guard-bash', 'changesets'],
      payload: { commit: true },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('accepts guard.zshGlob off', () => {
    const config = { ...minimalConfig, guard: { zshGlob: 'off' } };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('accepts guard.zshGlob rewrite', () => {
    const config = { ...minimalConfig, guard: { zshGlob: 'rewrite' } };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('rejects guard.zshGlob warn', () => {
    const raw = JSON.stringify({
      ...minimalConfig,
      guard: { zshGlob: 'warn' },
    });
    expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
  });

  it('rejects an unknown key inside payload', () => {
    const raw = JSON.stringify({
      ...minimalConfig,
      payload: { unknown: true },
    });
    expect(() => parseHouseConfig(raw)).toThrow(
      'payload.unknown is not a known payload setting',
    );
  });

  it('rejects modules that is not an array of strings', () => {
    expect(() =>
      parseHouseConfig(JSON.stringify({ ...minimalConfig, modules: 'a' })),
    ).toThrow(HouseConfigError);
    expect(() =>
      parseHouseConfig(JSON.stringify({ ...minimalConfig, modules: [1] })),
    ).toThrow(HouseConfigError);
  });

  it('accepts design.themeEntry as a top-level design key', () => {
    const config = {
      ...minimalConfig,
      design: { themeEntry: 'packages/ui/src/app.css' },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('rejects a misspelled key inside design', () => {
    const raw = JSON.stringify({
      ...minimalConfig,
      design: { themeEntri: 'packages/ui/src/app.css' },
    });
    expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
  });

  it('accepts orchestrate.workerTools as a list of tool names', () => {
    const config = {
      ...minimalConfig,
      orchestrate: { workerTools: ['mcp__svelte__svelte-autofixer'] },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('accepts orchestrate.workerTools server patterns', () => {
    const config = {
      ...minimalConfig,
      orchestrate: { workerTools: ['mcp__x', 'mcp__y__*'] },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('accepts orchestrate.orchestratorTools as a list of tool names', () => {
    const config = {
      ...minimalConfig,
      orchestrate: { orchestratorTools: ['mcp__chrome-devtools'] },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('rejects a misspelled key inside orchestrate', () => {
    const raw = JSON.stringify({
      ...minimalConfig,
      orchestrate: { workerTool: ['mcp__svelte__svelte-autofixer'] },
    });
    expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
  });

  it('accepts orchestrate.maxWorkers as a positive integer', () => {
    const config = { ...minimalConfig, orchestrate: { maxWorkers: 16 } };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it.each([0, -2, 2.5])(
    'rejects orchestrate.maxWorkers of %s',
    (maxWorkers) => {
      const raw = JSON.stringify({
        ...minimalConfig,
        orchestrate: { maxWorkers },
      });
      expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
    },
  );

  it('accepts orchestrate.backgroundTimeoutMs as a positive integer', () => {
    const config = {
      ...minimalConfig,
      orchestrate: { backgroundTimeoutMs: 900000 },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('leaves orchestrate.backgroundTimeoutMs unset when omitted, so the wrapper default applies', () => {
    const config = { ...minimalConfig, orchestrate: { maxWorkers: 4 } };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it.each([0, -1000, 1.5, '900000'])(
    'rejects orchestrate.backgroundTimeoutMs of %s',
    (backgroundTimeoutMs) => {
      const raw = JSON.stringify({
        ...minimalConfig,
        orchestrate: { backgroundTimeoutMs },
      });
      expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
    },
  );

  it('accepts changesets.gateIgnore as a list of path globs', () => {
    const config = {
      ...minimalConfig,
      changesets: { gateIgnore: ['packages/*/eslint.config.js'] },
    };
    expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
  });

  it('rejects a non-array changesets.gateIgnore', () => {
    const raw = JSON.stringify({
      ...minimalConfig,
      changesets: { gateIgnore: 'packages/*/eslint.config.js' },
    });
    expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
  });

  it('rejects a missing required field', () => {
    const raw = JSON.stringify({ version: 2, targets: [] });
    try {
      parseHouseConfig(raw);
      throw new Error('expected parseHouseConfig to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(HouseConfigError);
      expect((error as HouseConfigError).problems).toContain(
        'packageManager is required',
      );
    }
  });

  describe('fix.pathTakingCommands', () => {
    const fix = {
      runner: 'pnpm',
      filterFlag: '',
      runScriptPrefix: ['run'],
      commands: ['lint:md'],
    };

    it('accepts a list of script names', () => {
      const config = {
        ...minimalConfig,
        fix: { ...fix, pathTakingCommands: ['lint:md'] },
      };
      expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
    });

    it('rejects an empty script name', () => {
      const raw = JSON.stringify({
        ...minimalConfig,
        fix: { ...fix, pathTakingCommands: [''] },
      });
      expect(() => parseHouseConfig(raw)).toThrow('pathTakingCommands');
    });
  });

  describe('verify.timeoutMs', () => {
    const runner = {
      runner: 'pnpm',
      filterFlag: '--filter',
      runScriptPrefix: ['run'],
      commands: ['check'],
    };

    it('accepts a positive integer', () => {
      const config = {
        ...minimalConfig,
        verify: { ...runner, timeoutMs: 600000 },
      };
      expect(parseHouseConfig(JSON.stringify(config))).toEqual(config);
    });

    it.each([0, -1, 1.5])('rejects %s', (timeoutMs) => {
      const raw = JSON.stringify({
        ...minimalConfig,
        verify: { ...runner, timeoutMs },
      });
      expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
    });

    it('rejects timeoutMs on the fix block', () => {
      const raw = JSON.stringify({
        ...minimalConfig,
        fix: { ...runner, timeoutMs: 1000 },
      });
      expect(() => parseHouseConfig(raw)).toThrow(HouseConfigError);
    });
  });
});
