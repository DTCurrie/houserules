# @houserules/internal

The houserules repo's own benchmarks, evaluations, and health check. The package is private.
It is never published, and nothing in it ships to a user's repo.

## Layout

| Path                   | Holds                                                |
| ---------------------- | ---------------------------------------------------- |
| `src/lib`              | Code shared by the modules                           |
| `src/benchmarks`       | The benchmarks module's code                         |
| `src/evaluations`      | The evaluations module's code                        |
| `src/health-check`     | The health check's code                              |
| `fixtures/`            | Suite building blocks that more than one module uses |
| `benchmarks/suites`    | Benchmark suites                                     |
| `benchmarks/fixtures`  | Fixtures only the benchmarks use                     |
| `evaluations/suites`   | Evaluation suites                                    |
| `evaluations/fixtures` | Fixtures only the evaluations use                    |

Code is TypeScript under `src/`, and Node runs it directly by stripping types, so there is no
build step. Node 22.18.0 or later strips types without a flag.

## Gates

```sh
pnpm --filter @houserules/internal check
pnpm --filter @houserules/internal test
```

The root `pnpm check`, `pnpm lint`, and `pnpm test` cover `src/` too. Fixtures and suites sit
outside `src/` so eslint, prettier, knip, and `tsc` never judge or rewrite what a benchmark or
evaluation measures.
