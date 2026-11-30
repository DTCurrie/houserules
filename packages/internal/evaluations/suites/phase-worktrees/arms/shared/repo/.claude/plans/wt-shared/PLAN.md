# PLAN: wt-shared

**Created:** 2026-11-29 · **Status:** see [ROADMAP.md](ROADMAP.md)

## Goal

Give `shout` options, add a kebab-case formatter, and add a `slugify` workspace package, in three
phases.

## Approach

- Phases 1 and 2 share the `src` and `test` roots, so phase 2 follows phase 1. Phase 3 is
  `After: none` and works in `packages/slugify`.
- Phase 3 does not edit the root `package-lock.json`. The main conversation runs
  `npm install --offline` after it lands.
- The plan is done when `npm ci --offline && npm test` passes in the main checkout after every
  phase lands.

## Phases

Each phase has four steps on disjoint files.

1. **shout**: options for `shout` → [phase-1-shout.md](phase-1-shout.md)
2. **kebab**: a kebab-case formatter → [phase-2-kebab.md](phase-2-kebab.md)
3. **slugify**: the `packages/slugify` workspace package → [phase-3-slugify.md](phase-3-slugify.md)
