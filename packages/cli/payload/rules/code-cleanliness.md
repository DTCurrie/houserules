---
paths:
  - '**/*.ts'
  - '**/*.tsx'
  - '**/*.mts'
  - '**/*.js'
  - '**/*.jsx'
  - '**/*.mjs'
  - '**/*.cjs'
  - '**/*.svelte'
  - '**/*.svelte.ts'
  - '**/*.svelte.js'
---

# Code Cleanliness

This rule decides how the code you write reads: naming, function size, magic values, and
dead code. The principles are language-agnostic. The examples are TypeScript. Deeper
design and structure principles, such as when to introduce an abstraction, live in the
reference doc linked below.

## Rule

### Naming

- **Prefer intention-revealing names over short ones.** A name should say what a thing is
  or does, not save keystrokes. No single letters outside a tight loop index.
- **Spell out abbreviations.** An unexplained abbreviation forces every future reader to
  guess what it stands for.
- **Name booleans as predicates.** `isActive`, `hasProduct`, not `active` or `productFlag`.
  A predicate name reads correctly at the call site: `if (isActive)`.
- **A `const` whose value is deeply immutable is `SCREAMING_SNAKE`.** That means a
  primitive, a `Symbol` key, a regex literal without the `g` or `y` flag, a table typed
  `ReadonlySet` or `ReadonlyMap`, or an `as const` table nobody mutates. Another instance or
  anything with behavior is camelCase, such as `Annotation.define(...)` or a table of
  functions. A plain data literal nobody mutates gets `as const` added, and without the
  marker it is camelCase. An enum-like `as const` object whose type shares its name stays
  PascalCase. In specs, a value the test feeds to the subject or its setup is camelCase
  fixture data, rendered or not. An expected value the test only asserts against, a tuning
  number, and a config string stay `SCREAMING_SNAKE`. A renamed fixture can be shadowed by a
  parameter of the same name: renaming `PROPS` to `props` let a `props` parameter shadow it,
  so `{ ...props, ...props }` dropped fields. The casing is the convention readers scan by,
  so breaking it costs a re-read.
- **Types are `PascalCase`.** This casing is the convention readers scan by, so breaking it
  costs a re-read.
- **Functions start with a verb from a fixed vocabulary.**

  | Verb      | Use                                                        |
  | --------- | ---------------------------------------------------------- |
  | `query`   | DOM elements                                               |
  | `read`    | DOM text or attributes, or a current value through a thunk |
  | `measure` | rects, sizes, offsets                                      |
  | `compute` | numbers from inputs                                        |
  | `find`    | a search that may return `undefined`                       |
  | `collect` | lists gathered from nested data                            |
  | `build`   | fixtures and structures                                    |
  | `format`  | strings                                                    |
  | `wait`    | promises                                                   |
  | `place`   | positions                                                  |
  | `fetch`   | a network request                                          |
  | `resolve` | a value with a fallback                                    |
  - **Other verbs:** fine where none of these fits.
  - **Never `get`:** it reads as a getter.
  - **Listeners:** named `on<event>` in lowercase, like the DOM, never `handle*`. When one
    component listens for the same event on two elements, the name takes the element, as in
    `onframekeydown`. A forwarded consumer handler of the same name is aliased where props
    are destructured, and the listener keeps the plain name. Callback props a component
    exposes follow the framework's own rule, when one is installed.
  - **Attachments:** named for the behavior they attach, never with an `on` prefix.
  - **Exempt:** `is`/`has` predicates, `create`/`provide`/`use`, thunks and getters in
    options objects, names that mirror an external API, `aToB` conversions, and accessor
    props that read a field off a consumer's object (the TanStack `getRowId` idiom).

- **Generics get a descriptive `T`-prefixed name, never a bare `T`.** `TRequest`, not `T`.
  A bare letter carries no meaning once a generic function has more than one type
  parameter.
- **Write acronyms as words.** `generateUserUrl`, not `generateUserURL`. Mixed-case
  acronyms break camelCase parsing at a glance.
- **If a comment is needed to explain a name, rename instead.** A name that needs a
  footnote is the wrong name.

### Function size

- **One function, one nameable task.** If you cannot name what a function does in a short
  phrase without "and", it is doing more than one thing.
- **Past 20 to 30 lines, look again.** It may mix abstraction, or be one task a
  split would only fragment.
- **Prefer early return over nested conditionals.** Nesting is what makes a function
  expensive to read, since the reader has to hold every enclosing condition in mind at
  once.
- **Prefer required parameters over optional ones.** A function that takes a bag of
  optional flags is usually two functions, or a discriminated union that makes the valid
  combinations explicit.
- **No array callback nested inside another.** Use `for...of` with an early return. Never
  `flatMap` first just to read flat, since that copies every element before the check.
- **No nested ternary chains.** Use a lookup table with `.find(...)?.[key] ?? fallback`, or
  early returns.
- **An object used once goes inline at its use.** Name it when it is referenced twice, when
  its identity matters, or when inlining hurts reading.
- **Do not wrap an object of getters in another one to add or override a field.** The
  producer builds the final shape.
- **Config and manifest schemas grow additively.** Prefer keyed maps, and enums over
  booleans for which-variant fields. Opt out with a sentinel value.

### Magic values

- **No unexplained literal in an expression.** A reader hitting `if (retries > 4)` has to
  guess whether 4 is a limit or a typo. Name it, or put it in an `as const` table.
- **Loop bounds and array indices of 0 and 1 are exempt.** `arr[0]`, `i < arr.length`, and
  `for (let i = 0; ...)` are idiomatic and naming them adds noise instead of clarity.

### Dead and speculative code

- **Delete unused exports.** An export nothing imports is dead weight a future reader has
  to rule out as unused before trusting it is unused.
- **Delete unreachable branches.** A branch nothing can hit is a lie about the code's
  behavior.
- **Delete speculative handling for cases the product does not have.** It adds a path to
  test and reason about for no behavior anyone needs. Version control remembers it.

### Catch-all files

- **Never create `types.ts`, `constants.ts`, `utils.ts`, `shared.ts`, or `helpers.ts`.**
  These names describe how a file was filled, not what it is responsible for, so nothing
  is ever out of place in one. They accumulate unrelated behavior until every module
  imports them and none can be read on its own.
- **Code lives in the module that owns its domain**, not the first module that needed it.
  A pure helper with an obvious second use moves out early. A type, constant, or helper
  with one consumer belongs in that consumer. Proximity is what makes it findable, and a grep for the symbol
  lands the reader somewhere that explains it.
- **Genuinely shared code gets its own module, named for its responsibility.** Name it for
  what it does, not for the fact that several places need it. `retry-policy.ts` and
  `currency-format.ts` say what they hold. `utils.ts` says only that someone had nowhere
  else to put it.
- **The test is whether you can name the file's job without "and".** If you cannot, it is
  two modules. This is the one-nameable-task rule from Function size applied one level up,
  and it is the Single Responsibility Principle. See `../reference/design-principles.md`.

### Where other rules apply

- Whether and how to comment: see `code-comments.md` if that rule is installed.
- Formatting: the repo's own formatter owns it, not this rule.
- Import order: the repo's linter owns it only where an import-order rule is configured. Where
  none is configured, nothing enforces it and this rule makes no claim about it.
- Deeper design principles, such as when duplication should become an abstraction: see
  `../reference/design-principles.md`.

### What is checked automatically

Where the repo's ESLint config has them on: unreachable branches, `PascalCase` type names,
`T`-prefixed generics, and nesting depth past `max-depth` are errors. Catch-all filenames are
caught by `.claude/scripts/catch-all-filename.mjs`, where installed. `/tidy` runs both over your
diff. A function past the length threshold surfaces as a candidate to judge, not a pass or fail.
Everything else in this rule, including booleans read as predicates, magic values, abbreviations,
and dead or speculative code beyond unreachable branches, is not yet automated.

## Examples

**Bad — cryptic name and unexplained abbreviation:**

```ts
function calc(u: User, t: number): number {
  return u.bal - t;
}
```

**Good — intention-revealing names:**

```ts
function calculateRemainingBalance(user: User, withdrawal: number): number {
  return user.balance - withdrawal;
}
```

**Bad — one function doing three things, nested three deep:**

```ts
function processOrder(order: Order) {
  if (order.items.length > 0) {
    if (order.customer) {
      if (order.customer.isVerified) {
        // charge, update inventory, send confirmation email, all inline
      }
    }
  }
}
```

**Good — early return, extracted steps:**

```ts
function processOrder(order: Order) {
  if (order.items.length === 0) return;
  if (!order.customer?.isVerified) return;

  chargeCustomer(order);
  updateInventory(order);
  sendConfirmationEmail(order);
}
```

**Bad — magic values with no explanation:**

```ts
if (retryCount > 4) {
  throw new Error('Too many retries');
}
```

**Good — named constant:**

```ts
const MAX_RETRIES = 4;

if (retryCount > MAX_RETRIES) {
  throw new Error('Too many retries');
}
```

**Bad — dead branch for a case the product does not have:**

```ts
function formatCurrency(amount: number, currency: 'USD' | 'EUR') {
  if (currency === 'USD') return `$${amount}`;
  if (currency === 'EUR') return `€${amount}`;
  // GBP support was never added, but this branch was left "just in case"
  return `£${amount}`;
}
```

**Good — deleted, matching the actual union:**

```ts
function formatCurrency(amount: number, currency: 'USD' | 'EUR') {
  if (currency === 'USD') return `$${amount}`;
  return `€${amount}`;
}
```

**Bad — catch-all files nothing can be out of place in:**

```
src/
  types.ts        // every type in the app
  utils.ts        // formatting, retry, date math, a JSON guard
  constants.ts    // timeouts next to feature flags next to copy strings
  checkout/
    index.ts
```

**Good — each file named for one job, most of it next to its consumer:**

```
src/
  retry-policy.ts       // the retry constants and the backoff that uses them
  currency-format.ts
  checkout/
    index.ts
    checkout-types.ts   // the types only checkout uses, beside checkout
```
