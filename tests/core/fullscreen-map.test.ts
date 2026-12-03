import { expect, test } from 'vitest';
import { GameSession } from '../../src/app/session.ts';
import type { GameSetup, PlayerView } from '../../src/core/model.ts';
import { AmbientTransitions } from '../../src/browser/ambient-transitions.ts';
import { REVEAL_FADE_MS } from '../../src/browser/render/animation.ts';
import { rememberedCities, rememberedUnits, revealCount, sightRadius, sightTiles } from '../../src/browser/fog-memory.ts';
import { buildScene } from '../../src/browser/render/scene.ts';
import { chartDecor } from '../../src/browser/render/painted/chart-decor.ts';
import { describeTile } from '../../src/browser/tile-info.ts';
import { hexDistance, indexToHex } from '../../src/core/hex.ts';
import { unitDefinition, contentForView } from '../../src/content/units.ts';
import type { AnimationFrame, Track } from '../../src/browser/render/animation.ts';

// docs/design/fullscreen-map.md: the pure parts of the desktop map's readability and memory work, on a real game's PlayerView.
const setup: GameSetup = { seed: 3, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 27,
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' }] };
const sample = (track: Track, elapsed: number) => {
  const frame: AnimationFrame = { poses: [], effects: [] };
  track.sample(elapsed, { unitPosition: () => undefined }, frame);
  return frame;
};

test('phase 3: tiles explored or come back into sight between two views fade in (only when the renderer draws it, never on a jump)', () => {
  const view = new GameSession(setup).getView();
  const unknown = view.map.tiles.findIndex(biome => biome === null), visible = view.visibleTileIds[0];
  expect(unknown).toBeGreaterThanOrEqual(0);
  // Before: one visible tile was remembered only; after: it is in sight again and an unknown tile has been explored.
  const before = { ...view, visibleTileIds: view.visibleTileIds.filter(index => index !== visible) } as PlayerView;
  const tiles = [...view.map.tiles]; tiles[unknown] = 'grassland';
  const after = { ...view, commandSeq: view.commandSeq + 1, map: { ...view.map, tiles } } as PlayerView;
  const ambient = new AmbientTransitions();
  expect(ambient.update(before, true)).toEqual([]);
  const tracks = ambient.update(after, true);
  expect(tracks).toHaveLength(1);
  const [reveal] = tracks;
  expect(reveal.blocking).toBe(false);
  expect(reveal.duration).toBe(REVEAL_FADE_MS);
  expect(REVEAL_FADE_MS).toBeGreaterThanOrEqual(200);
  expect(REVEAL_FADE_MS).toBeLessThanOrEqual(300);
  expect(sample(reveal, 0).reveal).toEqual([{ explored: [unknown], visible: [visible], alpha: 1 }]);
  const middle = sample(reveal, REVEAL_FADE_MS / 2).reveal![0].alpha;
  expect(middle).toBeGreaterThan(0); expect(middle).toBeLessThan(.5);
  expect(sample(reveal, REVEAL_FADE_MS).reveal![0].alpha).toBe(0);
  // The same change with the reveal off (pixel renderers): no track. A jump (load: commandSeq going back): none either.
  const off = new AmbientTransitions();
  off.update(before, false);
  expect(off.update(after, false)).toEqual([]);
  const jump = new AmbientTransitions();
  jump.update(after, true);
  expect(jump.update({ ...before, commandSeq: before.commandSeq - 1 } as PlayerView, true)).toEqual([]);
  // Nothing changed in sight: no reveal.
  const still = new AmbientTransitions();
  still.update(view, true);
  expect(still.update({ ...view, commandSeq: view.commandSeq + 1 } as PlayerView, true)).toEqual([]);
});

test('phase 4: an own unit\'s sight ring is the authority\'s rule on the viewer\'s map, and lies inside what the viewer sees', () => {
  const view = new GameSession(setup).getView(), visible = new Set(view.visibleTileIds);
  const own = view.units.filter(unit => unit.ownerId === view.playerId);
  expect(own.length).toBeGreaterThan(0);
  for (const unit of own) {
    const radius = sightRadius(view, unit), tiles = sightTiles(view, unit.position, radius);
    expect(radius).toBeGreaterThanOrEqual(unitDefinition(unit, contentForView(view)).vision);
    expect(tiles.every(index => visible.has(index))).toBe(true);
    expect(tiles.every(index => hexDistance(indexToHex(index, view.map), unit.position, view.map) <= radius)).toBe(true);
    expect(tiles.length).toBe(1 + 3 * radius * (radius + 1));
  }
  // Selecting the unit outlines exactly that disc in the scene.
  const scene = buildScene({ view, selected: own[0].id });
  const disc = new Set(sightTiles(view, own[0].position, sightRadius(view, own[0])));
  expect(scene.sightEdges.length).toBeGreaterThan(0);
  expect(scene.sightEdges.every(edge => disc.has(edge.index))).toBe(true);
  expect(buildScene({ view }).sightEdges).toEqual([]);
  // The move preview counts the unexplored tiles in sight from a destination.
  // From the edge of what is known, moving out reveals unexplored tiles; from the unit's own tile it reveals none.
  const unit = own.find(item => item.kind === 'pokemon') ?? own[0];
  const unknownAround = (index: number) => sightTiles(view, indexToHex(index, view.map), sightRadius(view, unit, indexToHex(index, view.map))).filter(tile => !view.map.tiles[tile]).length;
  const edge = view.visibleTileIds.reduce((best, index) => unknownAround(index) > unknownAround(best) ? index : best, view.visibleTileIds[0]);
  expect(unknownAround(edge)).toBeGreaterThan(0);
  expect(revealCount(view, unit.id, edge)).toBe(unknownAround(edge));
  expect(revealCount(view, unit.id, view.visibleTileIds.find(index => indexToHex(index, view.map).q === unit.position.q && indexToHex(index, view.map).r === unit.position.r)!)).toBe(0);
  expect(revealCount(view, -1, edge)).toBe(0);
});

test('phase 4: remembered units and cities come only from the viewer\'s memory, out of sight, other civilizations\' units only', () => {
  const base = new GameSession(setup).getView(), at = (index: number) => indexToHex(index, base.map);
  const occupied = new Set([...base.units, ...base.cities].map(item => `${item.position.q},${item.position.r}`));
  // One explored tile leaves sight (remembered terrain: the fog), another stays in sight.
  const fogTile = base.visibleTileIds.find(index => !occupied.has(`${at(index).q},${at(index).r}`))!;
  const seenTile = base.visibleTileIds.find(index => index !== fogTile && !occupied.has(`${at(index).q},${at(index).r}`))!;
  const view = { ...base, visibleTileIds: base.visibleTileIds.filter(index => index !== fogTile) } as PlayerView;
  const ownUnit = view.units.find(unit => unit.ownerId === view.playerId)!;
  const memory: PlayerView = { ...view, knowledge: { ...view.knowledge,
    lastKnownUnits: {
      900: { kind: 'pokemon', speciesId: 'bulbasaur', ownerId: 1, position: at(fogTile), lastSeenRound: 3 },
      901: { kind: 'pokemon', speciesId: 'charmander', ownerId: 1, position: at(fogTile), lastSeenRound: 7 },
      902: { kind: 'pokemon', speciesId: 'pidgey', ownerId: null, position: at(fogTile), lastSeenRound: 7 },
      903: { kind: 'pokemon', speciesId: 'squirtle', ownerId: 1, position: at(seenTile), lastSeenRound: 7 },
      [ownUnit.id]: { ...(ownUnit.kind === 'pokemon' ? { kind: 'pokemon', speciesId: ownUnit.speciesId } : { kind: 'logistics', role: ownUnit.role }), ownerId: view.playerId, position: at(fogTile), lastSeenRound: 7 },
    } as PlayerView['knowledge']['lastKnownUnits'],
    lastKnownCities: { 77: { ownerId: 1, position: at(fogTile), lastSeenRound: 5, headquartersOf: 1 }, 78: { ownerId: 1, position: at(seenTile), lastSeenRound: 5 } } } };
  // Other civilizations only (no wild, no own), out of sight only, newest first.
  expect(rememberedUnits(memory).map(item => [item.unitId, item.round])).toEqual([[901, 7], [900, 3]]);
  expect(rememberedCities(memory)).toEqual([{ cityId: 77, ownerId: 1, index: fogTile, round: 5, capital: true }]);
  // The scene draws one ghost per tile (the newest) and the remembered city with its round; nothing else reaches it.
  const scene = buildScene({ view: memory });
  expect(scene.ghosts).toEqual([{ index: fogTile, unit: { kind: 'pokemon', speciesId: 'charmander', id: 901, ownerId: 1 }, round: 7 }]);
  expect(scene.rememberedCities.map(city => [city.id, city.index, city.round, city.capital])).toEqual([[77, fogTile, 5, true]]);
  expect(buildScene({ view }).ghosts).toEqual([]);
  // The tile inspector names them with the round they were seen (the fog tile is explored terrain).
  expect(memory.map.tiles[fogTile]).toBeTruthy();
  const tile = describeTile(memory, fogTile);
  expect(tile.visible).toBe(false);
  expect(tile.entities.map(entity => entity.subtitle)).toEqual(expect.arrayContaining([expect.stringContaining('第 5 轮所见'), expect.stringContaining('第 7 轮在这里见过')]));
  expect(tile.entities.filter(entity => entity.title.includes('残影'))).toHaveLength(2);
  // In sight, nothing is remembered: the inspector shows only what is there.
  expect(describeTile(memory, seenTile).entities.some(entity => entity.title.includes('残影') || entity.subtitle.includes('所见'))).toBe(false);
});

test('phase 6: the blank paper\'s ornaments are placed from the seed and the map size only (no terrain reaches them)', () => {
  const a = chartDecor(31, 30, 20, true), b = chartDecor(31, 30, 20, true);
  expect(a).toEqual(b);
  expect(chartDecor(32, 30, 20, true)).not.toEqual(a);
  expect(chartDecor(31, 40, 26, true)).not.toEqual(a);
  // The function cannot see terrain at all: its only inputs are numbers.
  expect(chartDecor.length).toBeLessThanOrEqual(4);
  // The scene hands the renderer the seed, the same for two views of one game whatever they know.
  const view = new GameSession(setup).getView(), known = { ...view, map: { ...view.map, tiles: view.map.tiles.map(biome => biome && 'desert') } } as PlayerView;
  expect(buildScene({ view: known }).seed).toBe(buildScene({ view }).seed);
  // Density: ornaments are a sprinkle, not wallpaper; all lie on the sheet.
  const counts = (decor: ReturnType<typeof chartDecor>) => ({ roses: decor.items.filter(item => item.kind === 'rose').length,
    vignettes: decor.items.filter(item => !['rose', 'stain', 'fold'].includes(item.kind)).length });
  expect(counts(a).roses).toBe(1);
  expect(counts(a).vignettes).toBeGreaterThanOrEqual(8);
  expect(counts(a).vignettes).toBeLessThanOrEqual(14);
  expect(counts(chartDecor(31, 40, 26, true)).roses).toBe(2);
  for (const item of a.items) if ('x' in item) {
    expect(item.x).toBeGreaterThanOrEqual(0); expect(item.x).toBeLessThanOrEqual(Math.sqrt(3) * 30);
    expect(item.y).toBeGreaterThanOrEqual(0); expect(item.y).toBeLessThanOrEqual(1.5 * 19);
  }
});
