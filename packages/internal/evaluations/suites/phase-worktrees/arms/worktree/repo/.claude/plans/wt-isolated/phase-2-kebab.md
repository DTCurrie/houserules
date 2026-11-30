# Phase 2: kebab

**Status:** TODO · **Part of:** [PLAN.md](PLAN.md) · **Roadmap:** [ROADMAP.md](ROADMAP.md)
**Signals:** worktree
**Domain:** `src`, `test`

## Objective

Add a kebab-case token formatter and three text helpers. The phase edits `src/text/format.js`. It
writes `src/text/camel.js`, `src/text/count-words.js`, `src/text/truncate.js`, and the test files
`test/kebab.test.js`, `test/camel.test.js`, `test/count-words.test.js`, and `test/truncate.test.js`.
It edits no other file, and `test/text.test.js` keeps passing.

Done when `npm test` passes.

## Steps

- [ ] **Step 1: formatKebab.** Add an exported `formatKebab(tokens)` to `src/text/format.js`,
      beside `formatSnake`.
  - It joins the token values, lower-cased, with single hyphens:
    `formatKebab([{ value: 'Hello' }, { value: 'World' }])` is `hello-world`.
  - An empty token list gives the empty string.
  - Throw a `TypeError` when `tokens` is not an array.

  Write `test/kebab.test.js`, importing from `../src/text/format.js`, with one test per bullet
  above. Acceptance: `node --test test/kebab.test.js` exits 0.

- [ ] **Step 2: formatCamel.** Create `src/text/camel.js` exporting `formatCamel(tokens)`.
  - The first token's value lower-cased, then each later value with its first character
    upper-cased and the rest lower-cased, joined with nothing:
    `formatCamel([{ value: 'HELLO' }, { value: 'wORLD' }])` is `helloWorld`. `[]` gives `''`.
  - `TypeError` when `tokens` is not an array.

  Write `test/camel.test.js`, importing from `../src/text/camel.js`, with one test per bullet above. Acceptance:
  `node --test test/camel.test.js` exits 0.

- [ ] **Step 3: countWords.** Create `src/text/count-words.js` exporting `countWords(text)`.
  - The number of words between runs of whitespace: `countWords('  a bb  c ')` is `3`,
    `countWords('')` is `0`, `countWords('   ')` is `0`.
  - `TypeError` for a text that is not a string.

  Write `test/count-words.test.js`, importing from `../src/text/count-words.js`, with one test per bullet above. Acceptance:
  `node --test test/count-words.test.js` exits 0.

- [ ] **Step 4: truncate.** Create `src/text/truncate.js` exporting `truncate(text, max)`.
  - Returns the text unchanged when its length is at most `max`, else its first `max - 1`
    characters plus `…` (U+2026): `truncate('hello world', 5)` is `hell…`,
    `truncate('hi', 5)` is `hi`.
  - `max` that is not a positive integer throws `RangeError`.
  - `TypeError` for a text that is not a string.

  Write `test/truncate.test.js`, importing from `../src/text/truncate.js`, with one test per bullet above. Acceptance:
  `node --test test/truncate.test.js` exits 0.
