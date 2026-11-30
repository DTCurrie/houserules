# PLAN: wt-isolated

**Created:** 2026-11-29 · **Status:** see [ROADMAP.md](ROADMAP.md)

## Goal

Give `shout` options, add a kebab-case formatter, and add a `slugify` workspace package, in three
phases.

## Approach

- Every phase carries the `worktree` signal, so each runs in its own git worktree.
- Phases 2 and 3 are `After: none`. Phase 3 owns `package-lock.json` and runs `npm install --offline`
  in its worktree, so the lockfile lands in its patch.
- The plan is done when `npm ci --offline && npm test` passes in the main checkout after every
  phase lands.

## Phases

Each phase has four steps on disjoint files.

1. **shout**: options for `shout` → [phase-1-shout.md](phase-1-shout.md)
2. **kebab**: a kebab-case formatter → [phase-2-kebab.md](phase-2-kebab.md)
3. **slugify**: the `packages/slugify` workspace package → [phase-3-slugify.md](phase-3-slugify.md)
