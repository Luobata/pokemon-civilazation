import { describe, expect, it } from 'vitest';
import { LATEST_GAMEPLAY_VERSION } from '../../src/content/eras.ts';
import { POLICY_IDS } from '../../src/content/policies.ts';
import { PROMOTION_TRAIT_IDS } from '../../src/content/promotions.ts';
import { contentFor } from '../../src/content/units.ts';
import { CIV_BUILD_PRESETS, buildCivPool, civPoolCounts } from '../../src/guide/build-graph/civ-pool.ts';
import { analyzeBuildGraph, renderBuildGraphSvgMarkup } from '../../src/guide/build-graph/vendor/index.ts';

describe('P4 Civ Read-Only Build Synergy Graph (species / policies / promotions)', () => {
  const pool = buildCivPool();

  it('exports every live species, policy, and promotion with provides/needs tags conforming to build-pack.v1', () => {
    const liveSpecies = Object.keys(contentFor({ expansionVersion: 1, gameplayVersion: LATEST_GAMEPLAY_VERSION }).species);
    const counts = civPoolCounts(pool);

    expect(pool.schema_version).toBe(1);
    expect(pool.kind).toBe('build_pool');
    expect(pool.game).toBe('pokemon_civilization');
    expect(counts.species).toBe(liveSpecies.length);
    expect(counts.policies).toBe(POLICY_IDS.length);
    expect(counts.promotions).toBe(PROMOTION_TRAIT_IDS.length);
    expect(counts.total).toBe(liveSpecies.length + POLICY_IDS.length + PROMOTION_TRAIT_IDS.length);

    for (const piece of pool.pieces) {
      expect(piece.ref).toMatch(/^(species|policy|promotion):[A-Za-z0-9_.:-]+$/);
      expect(piece.name.length).toBeGreaterThan(0);
      expect(piece.provides.length + piece.needs.length).toBeGreaterThan(0);
    }
  });

  it('produces deterministic reports, activates reactions, detects missing-link candidates, and renders 3-column SVG', () => {
    const siege = CIV_BUILD_PRESETS.find(p => p.id === 'siege_breach')!;
    const r1 = analyzeBuildGraph(siege.pack, pool);
    const r2 = analyzeBuildGraph(siege.pack, pool);
    expect(r1).toEqual(r2);
    expect(r1.diagnostics.core).not.toBeNull();
    expect(r1.diagnostics.buildType.kind).toBe('engine');
    expect(r1.layout.reactions.some(rx => rx.id === 'siege_breach' && rx.status === 'active')).toBe(true);

    const svg = renderBuildGraphSvgMarkup(r1);
    expect(svg).toContain('<svg');
    expect(svg).toContain('制造者');
    expect(svg).toContain('资源 / 条件');
    expect(svg).toContain('兑现者');
    expect(svg).toContain('隆隆岩');

    const missingPreset = CIV_BUILD_PRESETS.find(p => p.id === 'missing_link_demo')!;
    const rMiss = analyzeBuildGraph(missingPreset.pack, pool);
    expect(rMiss.diagnostics.missingLinks.length).toBeGreaterThan(0);
    expect(rMiss.diagnostics.missingLinks.some(m => m.candidates.length > 0)).toBe(true);
  });
});
