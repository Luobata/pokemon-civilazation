// docs/design/art-gameplay-next.md phase 1: information lenses and the yields the selection asks for. Both read the PlayerView only.
import { expect, test } from 'vitest';
import { contentFor } from '../../src/content/units.ts';
import type { Content } from '../../src/content/units.ts';
import { RULE_QUERIES, knownCities } from '../../src/ai/query.ts';
import { planNext } from '../../src/ai/plan.ts';
import { rememberCityRejection } from '../../src/ai/memory.ts';
import type { RejectedCitySite } from '../../src/ai/memory.ts';
import { createGame } from '../../src/core/game.ts';
import { observe } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { hexDistance, hexToIndex, indexToHex } from '../../src/core/hex.ts';
import type { GameSetup, GameState, PlayerView } from '../../src/core/model.ts';
import { LENS_IDS, buildLens, cityRegions, lensAvailable } from '../../src/browser/render/lens.ts';
import { buildScene } from '../../src/browser/render/scene.ts';
import { citySiteSurvey, suggestCitySites } from '../../src/browser/city-sites.ts';
import { improvableTiles, tilesNearSites, yieldFocusTiles } from '../../src/browser/yield-focus.ts';

function played(version: 27 | 28, rounds: number, seed = 7): { state: GameState; content: Content } {
  const setup: GameSetup = { seed, width: 30, height: 20, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: version,
    ...(version === 28 ? { disasters: 'medium' as const } : {}), players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'brock' }, { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'misty' },
      { id: 2, controller: 'ai', personality: 'aggressive', leaderId: 'lance' }] };
  const content = contentFor(setup);
  let state = createGame(setup, content);
  const memory: RejectedCitySite[] = [];
  while (!state.outcome && state.round < rounds) {
    const view = observe(state, state.activePlayerId, content);
    let command = planNext(view, { ...RULE_QUERIES, content }, memory);
    let result = step(state, command, content);
    if (!result.ok) {
      rememberCityRejection(memory, view, command, result.reason);
      command = { actorId: view.playerId, expectedSeq: view.commandSeq, action: { type: 'EndTurn' } };
      result = step(state, command, content);
    }
    if (!result.ok) throw new Error(result.reason);
    state = result.state;
  }
  return { state, content };
}
const v27 = played(27, 45), v28 = played(28, 45);
const views = (game: { state: GameState; content: Content }): PlayerView[] => game.state.turnOrder.map(id => observe(game.state, id, game.content));

test('every lens washes and pins only tiles the viewer has explored, and depends on the view alone', () => {
  let washes = 0;
  for (const game of [v27, v28]) for (const view of views(game)) for (const id of LENS_IDS) {
    if (!lensAvailable(view, id)) continue;
    const lens = buildLens(view, id);
    for (const item of [...lens.washes, ...lens.pins]) expect(view.map.tiles[item.index], `${id} on unexplored tile ${item.index} for player ${view.playerId}`).not.toBeNull();
    expect(new Set(lens.washes.map(item => item.index)).size, `${id}: one wash per tile`).toBe(lens.washes.length);
    // A copy of the view (no shared objects, no caches) gives the same lens: nothing else is read.
    const copy = buildLens(JSON.parse(JSON.stringify(view)) as PlayerView, id);
    expect(copy).toEqual(lens);
    washes += lens.washes.length;
  }
  expect(washes).toBeGreaterThan(200);
}, 120_000);

test('the disaster lens exists in v28 games only, and marks volcanoes, rivers and storms of the known map', () => {
  const old = observe(v27.state, 0, v27.content), view = observe(v28.state, 0, v28.content);
  expect(lensAvailable(old, 'disaster')).toBe(false);
  expect(lensAvailable(view, 'disaster')).toBe(true);
  const lens = buildLens(view, 'disaster');
  expect(lens.washes.length).toBeGreaterThan(0);
  for (const item of lens.washes) {
    const biome = view.map.tiles[item.index];
    if (item.tone === 'storm') expect(['snow', 'desert']).toContain(biome);
    if (item.tone === 'flood') expect(view.map.features?.rivers).toContain(item.index);
  }
});

test('the 建城 lens: near tiles are within 4 of a known city, sites keep their distance, and the best three are legal sites', () => {
  const view = observe(v27.state, 0, v27.content), survey = citySiteSurvey(view);
  const cities = knownCities(view).map(city => city.position);
  for (const index of survey.near) expect(cities.some(city => hexDistance(city, indexToHex(index, view.map), view.map) < 4)).toBe(true);
  const sites = new Set(survey.tiles.map(tile => tile.index));
  for (const tile of survey.tiles) expect(cities.every(city => hexDistance(city, indexToHex(tile.index, view.map), view.map) >= 4)).toBe(true);
  expect(survey.best.length).toBeGreaterThan(0);
  for (const site of survey.best) expect(sites.has(site.index)).toBe(true);
  const lens = buildLens(view, 'settle');
  expect(lens.pins.map(pin => pin.text)).toEqual(survey.best.map(site => String(site.rank)));
});

test('territory lens tiles belong to a known city of an owner the tile lists', () => {
  for (const view of views(v28)) {
    const regions = cityRegions(view), known = knownCities(view), owners = new Map(known.map(city => [city.id, city.ownerId]));
    for (const [index, cityId] of regions) {
      const owner = owners.get(cityId);
      expect(owner).not.toBeUndefined();
      const city = known.find(item => item.id === cityId)!;
      if (hexToIndex(city.position, view.map) !== index && owner !== null) expect(view.territoryOwnerIds[index]).toContain(owner);
    }
    const lens = buildLens(view, 'territory');
    for (const item of lens.washes) expect(regions.has(item.index)).toBe(true);
  }
});

test('the yields a selection asks for: around a settler\'s suggested sites, on a builder\'s improvable tiles, nothing for a Pokémon', () => {
  // The opening settler: its suggested sites when it has some, else its own tile stands in for one (the rule is the same).
  const early = played(27, 2, 11), view = observe(early.state, 0, early.content);
  const settler = view.units.find(unit => unit.ownerId === 0 && unit.kind === 'logistics' && unit.role !== 'builder' && unit.role !== 'trader');
  expect(settler).toBeDefined();
  const suggested = suggestCitySites(view, settler!.id).map(site => site.position), sites = suggested.length ? suggested : [settler!.position];
  const focus = yieldFocusTiles(view, settler!.id, sites);
  expect(focus).toEqual(tilesNearSites(view, sites));
  expect(focus.length).toBeGreaterThan(0);
  for (const index of focus) expect(sites.some(site => hexDistance(site, indexToHex(index, view.map), view.map) <= 2)).toBe(true);
  const scene = buildScene({ view, layers: { yields: false }, yieldFocus: focus });
  expect(scene.yields.length).toBeGreaterThan(0);
  expect(scene.yields.every(row => row.inFocus && focus.includes(row.index))).toBe(true);
  const later = observe(v27.state, 0, v27.content), pokemon = later.units.find(unit => unit.ownerId === 0 && unit.kind === 'pokemon');
  if (pokemon) expect(yieldFocusTiles(later, pokemon.id, [])).toEqual([]);
  let builders = 0;
  for (const game of [v27, v28]) for (const own of views(game)) for (const builder of own.units.filter(unit => unit.ownerId === own.playerId && unit.kind === 'logistics' && unit.role === 'builder')) {
    builders++;
    const tiles = improvableTiles(own, builder.id), improved = new Set((own.expansion?.improvements?.tiles ?? []).map(tile => tile.tileIndex));
    for (const index of tiles) {
      expect(own.territoryOwnerIds[index]).toContain(own.playerId);
      expect(improved.has(index)).toBe(false);
      expect(own.economy.cities.some(city => hexToIndex(city.position, own.map) === index)).toBe(false);
    }
    expect(yieldFocusTiles(own, builder.id, [])).toEqual(tiles);
  }
  expect(builders).toBeGreaterThan(0);
}, 60_000);

test('with the yield layer off the 产出 lens still lists every known tile', () => {
  const view = observe(v27.state, 0, v27.content);
  expect(buildScene({ view, layers: { yields: false } }).yields).toEqual([]);
  const lensed = buildScene({ view, layers: { yields: false, lens: 'yields' } });
  expect(lensed.lens?.id).toBe('yields');
  expect(lensed.yields.length).toBe(buildScene({ view, layers: { yields: true } }).yields.length);
});
