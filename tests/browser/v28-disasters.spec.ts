import { expect, test } from '@playwright/test';
import { openScreen, startNewGame } from './ui.ts';

// docs/design/civ-mechanics-v28.md §1-C: the new-game option, the scene the map draws, the tile inspector and the handbook.
test('v28 disasters: the 自然灾害 menu is enabled for v28 only and reaches the setup', async ({ page }) => {
  await page.goto('/?seed=31&size=24x16');
  await openScreen(page, 'menu');
  await expect(page.locator('#disasters')).toBeDisabled();
  await page.locator('#gameplay-version').selectOption('28');
  await expect(page.locator('#disasters')).toBeEnabled();
  await expect(page.locator('#disasters')).toHaveValue('low');
  await page.locator('#disasters').selectOption('medium');
  await startNewGame(page);
  const setup = await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).developerAdapter.getState().setup);
  expect(setup).toMatchObject({ gameplayVersion: 28, disasters: 'medium' });
});

test('v28 disasters: warnings, storms and fertile soil reach the scene and the tile panel', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?gameplay=28&seed=31&size=24x16');
  const result = await page.evaluate(async () => {
    const { createGame } = await import('/src/core/game.ts' as string), { GAME_CONTENT } = await import('/src/content/units.ts' as string);
    const { observe, refreshKnowledge } = await import('/src/core/vision.ts' as string), { disasterArea } = await import('/src/core/disasters.ts' as string);
    const { hexToIndex } = await import('/src/core/hex.ts' as string), { createMapUnit } = await import('/src/core/unit.ts' as string);
    const { buildScene } = await import('/src/browser/render/scene.ts' as string), { describeTile } = await import('/src/browser/tile-info.ts' as string);
    const state = createGame({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion: 28,
      players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] }, GAME_CONTENT);
    state.map.tiles.fill('grassland'); state.units = {};
    const at = (q: number, r: number) => hexToIndex({ q, r }, state.map);
    state.map.tiles[at(8, 6)] = 'volcano';
    for (const [q, r] of [[12, 6], [13, 6], [12, 7], [11, 7]]) state.map.tiles[at(q, r)] = 'desert';
    state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
    state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
    state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9000, 0, { q: 10, r: 6 }, GAME_CONTENT, 0, 1);
    const ledger = state.expansion.disasters;
    ledger.pending.push({ id: 1, kind: 'eruption', center: at(8, 6), tiles: disasterArea(state, 'eruption', at(8, 6)), strikeRound: 2 });
    ledger.storms.push({ id: 2, kind: 'sandstorm', center: at(12, 6), tiles: disasterArea(state, 'sandstorm', at(12, 6)), untilRound: 4 });
    ledger.soil[at(9, 7)] = { food: 1, source: 'silt' };
    refreshKnowledge(state);
    const view = observe(state, 0), scene = buildScene({ view });
    const titles = (index: number) => describeTile(view, index).entities.filter((entity: { kind: string }) => entity.kind === 'disaster').map((entity: { title: string }) => entity.title);
    return { disasters: scene.disasters, centre: at(8, 6), volcano: titles(at(8, 6)), storm: titles(at(12, 6)), soil: titles(at(9, 7)) };
  });
  expect(result.disasters.warnings.find((item: { index: number }) => item.index === result.centre)).toMatchObject({ kind: 'eruption', center: true });
  expect(result.disasters.warnings.length).toBeGreaterThan(1);
  expect(result.disasters.storms.some((item: { kind: string }) => item.kind === 'sandstorm')).toBe(true);
  expect(result.disasters.soil).toEqual([expect.objectContaining({ source: 'silt', food: 1 })]);
  expect(result.volcano).toEqual(['火山喷发预警']);
  expect(result.storm).toEqual(['沙暴']);
  expect(result.soil).toEqual(['河泥沃土 · 食物 +1']);
  // The live v28 game draws its (empty) ledger without errors; v27 has none.
  expect(await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).session.getView().expansion?.disasters?.frequency)).toBe('low');
  expect(errors).toEqual([]);
});

test('v28 disasters: the handbook has the disasters chapter', async ({ page }) => {
  await page.goto('/guide.html');
  await expect(page.locator('#v28-disasters')).toContainText('提前一轮预告');
});
