# Vendored `game-kit` Build Synergy Graph Modules

Copied from `@luobata/game-kit` (`main` @ `23d40bf`):

- `modules/build-graph/` (`VERSION` `0.1.0`): `types.ts`, `analyze.ts`
- `tools/studio/build-graph-svg.ts`: shared 3-column layered SVG synergy graph renderer (`renderBuildGraphSvgMarkup`, `mountBuildGraphSvg`)

Only relative import specifiers were rewritten from `.js` to `.ts` to match `pokemon-civilazation`'s `allowImportingTsExtensions` + Node strip-types setup. Logic is strictly read-only presentation in `src/guide/`; zero rules, content, or AI files are modified.
