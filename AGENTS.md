# Notes for agents

## Test gate

- Run `npm run check` before every commit while you work. It computes the checks this branch needs (merge-base with `main` up to HEAD, plus the working tree) and runs only those: tsc, eslint on the changed files, the related vitest files, the mapped Playwright specs, the production-build e2e when CSS, html or layout changes, and `tools/smoke-parallel.ts` when rule/AI code changes. Its smoke is a QUICK sample (8 of the 48 v30 games) and is labelled `QUICK — not merge-proof`. Use `npm run check:plan` to see the plan and its reasons without running it.
- Before merging to `main`, `npm run check:merge` must pass. It makes the same selection but runs all 48 v30 smoke games and compares them byte for byte with the base. The byte-identical guarantee comes only from this tier (or from full / release). Quote its result, not the quick one, in a merge report.
- Run `npm run check:full` instead of `check:merge` when the plan says `FULL GATE`. That happens when package.json, the lockfile, a tsconfig, the eslint/vite/playwright config or the planner (`tools/test-plan*.ts`, `tools/smoke-parallel.ts`) changed. Also run it when you flip a global default such as the renderer or theme.
- Run `npm run check:release` for releases. It runs everything, then prints the 216-game balance-gate commands to run by hand.
- Never start the 216-game balance gate (`tools/balance-run.ts --preset gate`) on your own. When rule or AI files change, the plan recommends a 54-game `balance-sweep` with the relevant knobs. Run it if the change is meant to move balance.
- A new browser spec or client module needs a row in `tools/test-plan-map.ts` (`SPEC_RULES`). `tests/tools/test-plan.test.ts` fails on orphaned specs.
- When local `main` is stale, pass `--base origin/main` after fetching and verifying the base. The v30 smoke compares the engine directly, including on the initial v30 base whose smoke CLI predates v30.
- This machine is shared, so keep worker counts modest (`--pw-workers`, `--smoke-workers`), and stop every process you start.

## Shared-host scheduling

- 未改 `src/core/`、`src/ai/`、`src/content/` 时严禁手传 `--smoke-versions 30`。Let the runtime closure and full-gate triggers decide. A full gate already includes v30.
- Do not wrap a review in `/tmp/pokemon-civ-review.lock`. Use isolated worktrees. Type checks, lint, Vitest and build run concurrently without a lock. Browser steps alone take one of two per-user Linux flock slots and allocate loopback ports (overrides `E2E_PORT`, `E2E_PROD_PORT`). Keep one gate per worktree because build outputs and screenshots are shared within it.
- `check`, `check:merge` and `test:e2e` use the desktop suite (3 workers), retaining landscape and rotation. Run `npm run test:e2e:mobile-legacy` for portrait-only checks. Explicit full and release include both. Keep the filter in `tools/test-plan-map.ts` aligned with test titles.
- Smoke has its own CPU budget. On the 64-core host use `--smoke-workers 12` under normal load, or lower it when busy. Prewarm once with `npm run smoke:warm-base`. Use only trusted, byte-verified SSH aliases via `--remote-hosts` or `CIV_REMOTE_SIM_HOSTS`, with optional `--fallback-local`. No host means local execution. Revalidate after changing the engine or Node. See `docs/tech/testing.md`.
- Changes to `tools/remote-sim.ts` or `tools/remote-shard.ts` also require the full gate. Remote execution grants no authorization to start balance runs.
