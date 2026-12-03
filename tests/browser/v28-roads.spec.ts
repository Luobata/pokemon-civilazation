import { expect, test } from '@playwright/test';

// docs/design/civ-mechanics-v28.md §1-B: roads in the live view, the scene the map draws, the tile inspector and the handbook.
test('v28 roads: the view carries roads (v27 none); the scene links road tiles and marks remembered ones; the tile panel names the road', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?gameplay=28&seed=31&size=24x16');
  const live = await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).session.getView().expansion?.roads ?? null);
  expect(live).toEqual({ tiles: [] });
  // A built fixture through the same modules the client uses: player 0's road line, player 1's road seen once then out of sight.
  const result = await page.evaluate(async () => {
    const { createGame } = await import('/src/core/game.ts' as string), { GAME_CONTENT } = await import('/src/content/units.ts' as string);
    const { observe, refreshKnowledge } = await import('/src/core/vision.ts' as string), { layRoad } = await import('/src/core/roads.ts' as string);
    const { hexToIndex } = await import('/src/core/hex.ts' as string), { createMapUnit } = await import('/src/core/unit.ts' as string);
    const { buildScene } = await import('/src/browser/render/scene.ts' as string), { describeTile } = await import('/src/browser/tile-info.ts' as string);
    const state = createGame({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion: 28,
      players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] }, GAME_CONTENT);
    state.map.tiles.fill('forest'); state.units = {};
    state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
    state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
    const at = (q: number, r: number) => hexToIndex({ q, r }, state.map);
    state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9000, 0, { q: 6, r: 6 }, GAME_CONTENT, 0, 1);
    state.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9001, 0, { q: 16, r: 11 }, GAME_CONTENT, 0, 1);
    layRoad(state, 0, [at(5, 6), at(6, 6), at(7, 6)]);
    layRoad(state, 1, [at(17, 12)]);
    refreshKnowledge(state);
    state.units[9001].position = { q: 8, r: 8 };
    refreshKnowledge(state);
    const view = observe(state, 0), scene = buildScene({ view });
    const tile = (index: number) => describeTile(view, index).entities.find((entity: { title: string }) => entity.title.startsWith('道路'));
    return { roads: scene.roads, middle: at(6, 6), enemy: at(17, 12), own: tile(at(6, 6)), remembered: tile(at(17, 12)) };
  });
  const middle = result.roads.find((road: { index: number }) => road.index === result.middle);
  expect(middle).toMatchObject({ tier: 1, memory: false });
  expect(middle.links).toHaveLength(2);
  expect(result.roads.find((road: { index: number }) => road.index === result.enemy)).toMatchObject({ memory: true });
  expect(result.own.title).toBe('道路（1 级）· 你铺设');
  expect(result.own.lines.join('')).toContain('地形消耗减半');
  expect(result.remembered.title).toContain('· 记忆');
  // v27 games have no roads at all.
  await page.goto('/?seed=31&size=24x16');
  expect(await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).session.getView().expansion?.roads ?? null)).toBeNull();
  expect(errors).toEqual([]);
});

test('v28 roads: the handbook has the roads chapter', async ({ page }) => {
  await page.goto('/guide.html');
  const section = page.locator('#v28-roads');
  await expect(section).toContainText('道路');
  await expect(section).toContainText('2 级');
});
