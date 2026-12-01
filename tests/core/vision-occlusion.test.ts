import { expect, test } from 'vitest';
import type { BiomeId } from '../../src/content/rules.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import type { GameSetup, PlayerView } from '../../src/core/model.ts';
import type { MapFeatures } from '../../src/core/terrain.ts';
import { observe } from '../../src/core/vision.ts';
import { sightFrom, standsHigh, visibleTiles } from '../../src/core/vision-query.ts';
import { contentFor } from '../../src/content/units.ts';
import { discTiles, sightTiles, sightRadius } from '../../src/browser/fog-memory.ts';
import { buildScene } from '../../src/browser/render/scene.ts';

// docs/design/fullscreen-map.md phase 5: the per-game sight-blocking rule (GameSetup.visionOcclusion).
const W = 20, H = 14;
function makeMap(paint: Record<number, BiomeId> = {}, features: Partial<MapFeatures> = {}, wrap = false) {
  const tiles: (BiomeId | null)[] = Array.from({ length: W * H }, (_, index) => paint[index] ?? 'grassland');
  return { width: W, height: H, ...(wrap ? { wrap: true as const } : {}), tiles,
    features: { hills: [], peaks: [], rivers: [], lakes: [], deep: [], landmarks: [], ...features } };
}
const at = (map: { width: number; height: number }, hex: Hex) => hexToIndex(hex, map)!;
const centre: Hex = indexToHex(7 * W + 9, { width: W, height: H });
/** The hex `steps` tiles east of `from` (same row). */
const east = (from: Hex, steps: number): Hex => ({ q: from.q + steps, r: from.r });

test('open ground: the blocking rules see the full disc', () => {
  const map = makeMap();
  for (const rule of ['peaks', 'forest'] as const) for (const radius of [1, 2, 3]) {
    const seen = sightFrom(map, centre, radius, rule);
    expect(seen.length).toBe(1 + 3 * radius * (radius + 1));
    expect(seen.every(index => hexDistance(indexToHex(index, map), centre, map) <= radius)).toBe(true);
  }
});

test('peaks and volcanoes block what lies behind them (themselves visible); forests only under the forest rule', () => {
  const wall = at(makeMap(), east(centre, 1)), behind = at(makeMap(), east(centre, 2)), far = at(makeMap(), east(centre, 3));
  const peak = makeMap({}, { peaks: [behind] }), volcano = makeMap({ [behind]: 'volcano' }), forest = makeMap({ [behind]: 'forest' });
  for (const map of [peak, volcano]) for (const rule of ['peaks', 'forest'] as const) {
    const seen = new Set(sightFrom(map, centre, 3, rule));
    expect(seen.has(behind)).toBe(true);
    expect(seen.has(far)).toBe(false);
  }
  expect(new Set(sightFrom(forest, centre, 3, 'peaks')).has(far)).toBe(true);
  const forested = new Set(sightFrom(forest, centre, 3, 'forest'));
  expect(forested.has(behind)).toBe(true);
  expect(forested.has(far)).toBe(false);
  // Adjacent tiles are always seen, even behind nothing at all and even when they block.
  const ring = makeMap({ [wall]: 'volcano' });
  expect(new Set(sightFrom(ring, centre, 3, 'forest')).has(wall)).toBe(true);
});

test('standing high (a mountain tile or a hill) sees over forests but not over peaks or volcanoes', () => {
  const origin = at(makeMap(), centre), behind = at(makeMap(), east(centre, 2)), far = at(makeMap(), east(centre, 3));
  const onMountain = makeMap({ [origin]: 'mountain', [behind]: 'forest' }), onHill = makeMap({ [behind]: 'forest' }, { hills: [origin] });
  for (const map of [onMountain, onHill]) {
    expect(standsHigh(map, origin)).toBe(true);
    expect(new Set(sightFrom(map, centre, 3, 'forest')).has(far)).toBe(true);
  }
  const overPeak = makeMap({ [origin]: 'mountain' }, { peaks: [behind] }), overVolcano = makeMap({ [behind]: 'volcano' }, { hills: [origin] });
  for (const map of [overPeak, overVolcano]) expect(new Set(sightFrom(map, centre, 3, 'forest')).has(far)).toBe(false);
});

test('two viewers on the same footing see each other or not, symmetrically, on a cluttered map', () => {
  // A deterministic scatter of forests, volcanoes and peaks (never on the tested tiles' own footing rule: both on grassland).
  const paint: Record<number, BiomeId> = {}, peaks: number[] = [];
  for (let index = 0; index < W * H; index++) {
    const roll = (index * 2654435761 >>> 0) % 100;
    if (roll < 22) paint[index] = 'forest'; else if (roll < 26) paint[index] = 'volcano'; else if (roll < 30) peaks.push(index);
  }
  const map = makeMap(paint, { peaks });
  const ground = Array.from({ length: W * H }, (_, index) => index).filter(index => !paint[index] && !peaks.includes(index));
  let pairs = 0, hidden = 0;
  for (const rule of ['peaks', 'forest'] as const) for (const a of ground) {
    const from = indexToHex(a, map), seen = new Set(sightFrom(map, from, 4, rule));
    for (const b of ground) {
      if (b === a || hexDistance(from, indexToHex(b, map), map) > 4) continue;
      pairs++;
      const back = new Set(sightFrom(map, indexToHex(b, map), 4, rule)).has(a);
      expect(back, `${rule}: ${a} ↔ ${b}`).toBe(seen.has(b));
      if (!seen.has(b)) hidden++;
    }
  }
  expect(pairs).toBeGreaterThan(1000);
  expect(hidden).toBeGreaterThan(50);
});

test('a wrapping map is traced across the seam; the poles clip the disc', () => {
  const edge: Hex = indexToHex(7 * W + (W - 1), { width: W, height: H });
  // The volcano stands two columns east of the last column, i.e. on the far side of the seam (column 1).
  const wrapped = { width: W, height: H, wrap: true as const }, wall = at(wrapped, east(edge, 2));
  expect(wall % W).toBe(1);
  const map = makeMap({ [wall]: 'volcano' }, {}, true);
  const seen = new Set(sightFrom(map, edge, 3, 'peaks'));
  expect(seen.has(at(map, east(edge, 1)))).toBe(true);
  expect(seen.has(wall)).toBe(true);
  expect(seen.has(at(map, east(edge, 3)))).toBe(false);
  // Westward (no seam, no blocker) the line stays open.
  expect(seen.has(at(map, east(edge, -3)))).toBe(true);
  const pole = indexToHex(0 * W + 5, map);
  expect(sightFrom(map, pole, 2, 'forest').every(index => index >= 0 && index < W * H)).toBe(true);
});

test('the authority uses the rule only when the setup asks; off / absent keeps the plain radius', () => {
  const base: GameSetup = { seed: 5, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 27,
    players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' }] };
  const plain = createGame(base), off = createGame({ ...base, visionOcclusion: 'off' }), forest = createGame({ ...base, visionOcclusion: 'forest' });
  expect([...visibleTiles(off, 0)]).toEqual([...visibleTiles(plain, 0)]);
  expect(observe(plain, 0).visionOcclusion).toBeUndefined();
  expect(observe(off, 0).visionOcclusion).toBeUndefined();
  expect(observe(forest, 0).visionOcclusion).toBe('forest');
  expect([...visibleTiles(forest, 0)].every(index => visibleTiles(plain, 0).has(index))).toBe(true);
  expect(() => createGame({ ...base, visionOcclusion: 'fog' as never })).toThrow(/visionOcclusion/);
});

test('the client\'s sight prediction never shows more than the authority sees (no leak), and follows the rule', () => {
  for (const seed of [3, 7, 11]) {
    const setup: GameSetup = { seed, width: 30, height: 20, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 27, visionOcclusion: 'forest',
      players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' }] };
    const state = createGame(setup), view: PlayerView = observe(state, 0, contentFor(setup)), visible = new Set(view.visibleTileIds);
    for (const unit of view.units.filter(item => item.ownerId === 0)) {
      const predicted = sightTiles(view, unit.position, sightRadius(view, unit));
      expect(predicted.every(index => visible.has(index))).toBe(true);
      // On the view's map the prediction is exactly the authority's rule (the unit's surroundings are all in sight).
      expect(predicted).toEqual([...sightFrom(state.map, unit.position, sightRadius(view, unit), 'forest')]);
    }
  }
});

test('the scene shades the part of a selected unit\'s sight disc hidden by blockers, only under a rule', () => {
  let shaded = 0;
  for (const seed of [3, 7, 11, 13, 17]) {
    const setup: GameSetup = { seed, width: 30, height: 20, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 27, visionOcclusion: 'forest',
      players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' }] };
    const view = observe(createGame(setup), 0, contentFor(setup));
    for (const unit of view.units.filter(item => item.ownerId === 0)) {
      const radius = sightRadius(view, unit), seen = new Set(sightTiles(view, unit.position, radius));
      const scene = buildScene({ view, selected: unit.id });
      expect(scene.sightShadow).toEqual(discTiles(view, unit.position, radius).filter(index => !seen.has(index)));
      shaded += scene.sightShadow.length;
      const { visionOcclusion: _rule, ...plain } = view;
      void _rule;
      expect(buildScene({ view: plain as PlayerView, selected: unit.id }).sightShadow).toEqual([]);
    }
  }
  expect(shaded).toBeGreaterThan(0);
});
