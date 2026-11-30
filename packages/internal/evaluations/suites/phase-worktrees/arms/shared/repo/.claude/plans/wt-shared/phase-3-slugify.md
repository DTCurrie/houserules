# Phase 3: slugify

**Status:** TODO · **Part of:** [PLAN.md](PLAN.md) · **Roadmap:** [ROADMAP.md](ROADMAP.md)
**Domain:** `packages/slugify`

## Objective

Add the npm workspace package `packages/slugify`. The phase writes `packages/slugify/package.json`,
`packages/slugify/index.js`, `packages/slugify/unslug.js`, `packages/slugify/is-slug.js`,
`packages/slugify/limit.js`, and the test files `packages/slugify/test/slugify.test.js`,
`packages/slugify/test/unslug.test.js`, `packages/slugify/test/is-slug.test.js`, and
`packages/slugify/test/limit.test.js`. It edits no file under `src` or `test`.

Done when `node --test packages/slugify/test/slugify.test.js` exits 0.

## Steps

- [ ] **Step 1: the package.** Create `packages/slugify/package.json` holding exactly
  `{"name":"@fixture/slugify","version":"0.0.0","private":true,"type":"module","exports":"./index.js"}`.
  Create `packages/slugify/index.js` exporting `slugify(text, options)`.
  - It lower-cases the text, replaces each run of characters outside `a-z0-9` with the separator,
    and trims the separator from both ends: `slugify('Hello, World!')` is `hello-world`.
  - An empty or all-symbol text gives the empty string.
  - Option `separator`, default `-`, must be a one-character string that is not a letter or digit,
    else throw a `RangeError`: `slugify('a b', { separator: '_' })` is `a_b`.
  - Throw a `TypeError` for a text that is not a string, an options value that is not a plain
    object (`null` and arrays included), or an unknown option key.

  Write `packages/slugify/test/slugify.test.js` with one test per rule above. Acceptance:
  `node --test packages/slugify/test/slugify.test.js` exits 0.

- [ ] **Step 2: unslug.** Create `packages/slugify/unslug.js` exporting `unslug(slug)`.
  - Replaces each `-` with a space: `unslug('hello-world')` is `hello world`, `unslug('')` is `''`.
  - `TypeError` for a slug that is not a string.

  Write `packages/slugify/test/unslug.test.js`, importing from `../unslug.js`, with one test per bullet above. Acceptance:
  `node --test packages/slugify/test/unslug.test.js` exits 0.

- [ ] **Step 3: isSlug.** Create `packages/slugify/is-slug.js` exporting `isSlug(value)`.
  - `true` when the value is a string of one or more `a-z0-9` runs joined by single hyphens:
    `isSlug('hello-world')` and `isSlug('a1')` are `true`.
  - `false` for `''`, `'Hello'`, `'-a'`, `'a-'`, `'a--b'`, and any value that is not a string,
    such as `42`. It never throws.

  Write `packages/slugify/test/is-slug.test.js`, importing from `../is-slug.js`, with one test per bullet above. Acceptance:
  `node --test packages/slugify/test/is-slug.test.js` exits 0.

- [ ] **Step 4: limitSlug.** Create `packages/slugify/limit.js` exporting `limitSlug(slug, max)`.
  - Cuts the slug to its first `max` characters, then drops any trailing hyphens:
    `limitSlug('hello-world', 6)` is `hello`, `limitSlug('hi', 6)` is `hi`.
  - `max` that is not a positive integer throws `RangeError`.
  - `TypeError` for a slug that is not a string.

  Write `packages/slugify/test/limit.test.js`, importing from `../limit.js`, with one test per bullet above. Acceptance:
  `node --test packages/slugify/test/limit.test.js` exits 0.

## Requests

The root `package-lock.json` belongs to the main conversation, so this phase does not edit it. List
`npm install --offline` under `Requests` in the report, so the lockfile records the new workspace.
The acceptance above does not need the install.
