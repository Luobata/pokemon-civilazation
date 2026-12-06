/**
 * Read-only CLI exporter for Pokémon × Civilization `build-pack.v1` pool JSON
 * (species, policies, and promotions `provides` / `needs` tags).
 *
 * Usage:
 *   node tools/export-build-pool.ts [--out path/to/civ-pool.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildCivPool, civPoolCounts } from '../src/guide/build-graph/civ-pool.ts';

const pool = buildCivPool();
const outIdx = process.argv.indexOf('--out');
const json = `${JSON.stringify(pool, null, 2)}\n`;

if (outIdx >= 0 && process.argv[outIdx + 1]) {
  const target = path.resolve(process.argv[outIdx + 1]);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, json, 'utf8');
  const counts = civPoolCounts(pool);
  console.log(
    `Exported ${counts.total} pieces (species=${counts.species}, policies=${counts.policies}, promotions=${counts.promotions}) -> ${target}`,
  );
} else {
  process.stdout.write(json);
}
