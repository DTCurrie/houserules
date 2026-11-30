import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
    // These suites import from `node:test`, and the root `test:scripts` block runs them with
    // `node --test`. Vitest picking them up as well would run each one under the wrong runner.
    exclude: [
      ...configDefaults.exclude,
      'src/benchmarks/**',
      'src/evaluations/**',
      'src/health-check/**',
      'src/lib/__tests__/build.test.ts',
    ],
    expect: { requireAssertions: true },
  },
});
