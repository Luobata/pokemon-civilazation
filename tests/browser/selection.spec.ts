import { showDetails } from './ui.ts';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { GameState } from '../../src/core/model.ts';
import type { Hex } from '../../src/core/hex.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { GameSession, replay } from '../../src/app/session.ts';
import type { TechId } from '../../src/content/economy.ts';
import { SPECIES } from '../../src/content/species.ts';
import type { SpeciesId } from '../../src/content/species.ts';
import { pokemonSpritePath } from '../../src/browser/sprites.ts';
import { openScreen, closeScreen } from './ui.ts';

async function state(page: Page): Promise<GameState> {
  return page.evaluate(async () => {
    const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getState();
  });
}
async function clickHex(page: Page, position: Hex) {
  await page.locator('#map').scrollIntoViewIfNeeded();
  const point = await page.evaluate(async hex => {
    const main = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera } = await import(main), { hexToWorld, toScreen } = await import(cameraPath);
    const rect = document.querySelector('#map')!.getBoundingClientRect();
    const p = toScreen(hexToWorld(hex), camera);
    return { x: rect.x + p.x, y: rect.y + p.y };
  }, position);
  await page.mouse.click(point.x, point.y);
}

test('unit and city selection expose only the actions of the selected object', async ({ page }) => {
  // Checks the pixel theme's portrait sprite path (the 绘卷 portrait uses the painted art file): pixel theme.
  await page.goto('/?seed=12345&theme=pixel');
  await page.locator('#animate').uncheck();
  const initial = await state(page);
  const settler = Object.values(initial.units).find(unit => unit.ownerId === 0 && unit.kind === 'logistics')!;
  const pokemon = Object.values(initial.units).find(unit => unit.ownerId === 0 && unit.kind === 'pokemon')!;
  const city = initial.cities[initial.players[0].headquartersCityId];
  await page.locator('#unit-select').selectOption(String(settler.id));
  await expect(page.locator('#economy')).toBeHidden();
  await expect(page.locator('#found-city')).toBeDisabled();
  await expect(page.locator('#founding-status')).toContainText('至少需要 4 格');
  await expect(page.locator('#attack-unit')).toHaveCount(0);
  await expect(page.locator('#city-select')).toHaveValue('');
  await openScreen(page, 'research');
  await expect(page.locator('#research-panel')).toBeVisible();
  await closeScreen(page);
  await page.locator('#unit-select').selectOption(String(pokemon.id));
  await expect(page.locator('#attack-unit')).toBeEnabled();
  await expect(page.locator('#capture-unit')).toBeDisabled();
  await expect(page.locator('#evolve-unit')).toBeDisabled();
  await expect(page.locator('#found-city')).toHaveCount(0);
  await expect(page.locator('#unit-panel .unit-portrait img')).toHaveAttribute('src', pokemonSpritePath('bulbasaur'));
  await expect.poll(() => page.locator('#unit-panel .unit-portrait img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(64);
  await page.screenshot({ path: 'test-results/screenshots/context-pokemon.png', fullPage: false });
  // The city picker always opens the panel without issuing a move, even for a reachable city.
  await page.locator('#city-select').selectOption(String(city.id));
  await expect(page.locator('#unit-panel')).toBeEmpty();
  await expect(page.locator('#city-select')).toHaveValue(String(city.id));
  await expect(page.locator('#unit-select')).toHaveValue('');
  await expect(page.locator('#production-list')).toBeVisible();
  expect(canonicalSerialize(await state(page))).toBe(canonicalSerialize(initial));
  await page.locator('#clear-selection').click();
  await expect(page.locator('#economy')).toBeHidden();
  // Nothing selected: the desktop drawer collapses to the floating pickers (docs/design/fullscreen-map.md).
  await expect(page.locator('#selection-empty')).toBeHidden();
  await expect(page.locator('.stage')).toHaveClass(/drawer-collapsed/);
  await expect(page.locator('#city-select')).toBeVisible();
  await openScreen(page, 'research');
  await expect(page.locator('#research-panel')).toBeVisible();
});

test('city production trains a new settler with a replayable command history', async ({ page }) => {
  await page.goto('/?seed=12345');
  await page.locator('#animate').uncheck();
  const before = await state(page);
  await page.locator('[data-production-kind="logistics"]').click();
  // v18: the logistics tab offers 开拓队 and 工匠; pick the settler.
  await expect(page.locator('#production-list [data-production-option]')).toHaveText([/^开拓队/, /^工匠/]);
  await page.locator('[data-production-option="logistics:settler"]').click();
  await expect(page.locator('#production-queue')).toContainText('开拓队');
  let trained: GameState['units'][number] | undefined;
  for (let turn = 0; turn < 20 && !trained; turn++) {
    await page.locator('#end-turn').click({ modifiers: ['Shift'] });
    trained = Object.values((await state(page)).units).find(unit => unit.ownerId === 0 && unit.kind === 'logistics' && unit.role === 'settler' && !before.units[unit.id]);
  }
  expect(trained).toBeDefined();
  await page.locator('#unit-select').selectOption(String(trained!.id));
  await expect(page.locator('#unit-panel')).toContainText('开拓队');
  await expect(page.locator('#found-city')).toBeDisabled();
  const log = await page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.exportLog(); });
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(await state(page)));
});

for (const theme of ['painted', 'pixel']) test(`a completed training ground opens unit production in its own city (${theme})`, async ({ page }) => {
  test.setTimeout(120_000);
  const session = new GameSession({ seed: 1, width: 24, height: 16, roundLimit: 200, expansionVersion: 1,
    players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'ai', personality: 'conservative', leaderId: 'lance' }] });
  for (const techId of ['berryCultivation', 'fieldObservation', 'medicine'] as TechId[]) {
    const res = session.issue({ type: 'SetResearch', techId });
    if (!res.ok) throw new Error(res.reason);
    while (!session.getState().players[0].research.unlockedIds.includes(techId)) {
      const stepRes = session.issue({ type: 'EndTurn' });
      if (!stepRes.ok) throw new Error(stepRes.reason);
    }
  }
  await page.goto('/?seed=12345&theme=' + theme);
  const badge = theme === 'painted' ? /^\/buildings\/painted\/trainingGround\.webp\?v=[a-f0-9]{8}$/ : '/buildings/trainingGround.svg';
  await page.locator('#import-save').setInputFiles({ name: 'medicine.json', mimeType: 'application/json', buffer: Buffer.from(session.save()) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });
  await page.locator('#animate').uncheck();
  const initial = await state(page), cityId = initial.players[0].headquartersCityId;
  await page.locator('#city-select').selectOption(String(cityId));
  await page.locator('[data-production-kind="building"]').click();
  const trainingGround = page.locator('[data-production-option="building:trainingGround"]');
  await expect(trainingGround).toContainText('宝可梦中心');
  await expect(trainingGround.locator('.production-option-cost b')).toHaveText('60');
  await expect(trainingGround.locator('img.production-icon')).toHaveAttribute('src', badge);
  const toggle = (value: string) => page.locator('#theme-settings input[value="' + value + '"]').evaluate(el => (el as HTMLInputElement).click());
  await toggle(theme === 'painted' ? 'pixel' : 'painted');
  await expect(trainingGround.locator('img.production-icon')).toHaveAttribute('src',
    theme === 'painted' ? '/buildings/trainingGround.svg' : /^\/buildings\/painted\/trainingGround\.webp\?v=[a-f0-9]{8}$/);
  await toggle(theme);
  await expect(trainingGround.locator('img.production-icon')).toHaveAttribute('src', badge);
  await trainingGround.click();
  for (let turn = 0; turn < 35 && !(await state(page)).cities[cityId].buildingIds.includes('trainingGround'); turn++) {
    await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  }
  // P0-1: the building strip lives in the city's 详情 tab.
  await page.locator('[data-city-section="details"]').click();
  await expect(page.locator('[data-building="trainingGround"]')).toBeVisible();
  await expect(page.locator('[data-building="trainingGround"] img')).toHaveAttribute('src', badge);
  await page.locator('[data-building="trainingGround"]').click();
  await expect(page.locator('[data-production-kind="pokemon"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.building-detail-head img')).toHaveAttribute('src', badge);
  await expect(page.locator('#building-detail')).toContainText('经验 +20');
  await expect(page.locator('[data-production-option="pokemon:bulbasaur"] img.production-icon')).toHaveAttribute('src', pokemonSpritePath('bulbasaur'));
  await page.screenshot({ path: 'test-results/screenshots/context-training-ground.png', fullPage: false });
  await page.locator('[data-production-option="pokemon:bulbasaur"]').click();
  const queued = await state(page);
  expect(queued.cities[cityId].queue[0].item).toEqual({ kind: 'pokemon', defId: 'bulbasaur' });
  const log = await page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.exportLog(); });
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(queued));
});

for (const explicit of [true, false]) test(`${explicit ? 'explicit' : 'direct'} movement can enter a friendly city and its occupant can be selected again`, async ({ page }) => {
  await page.goto('/?seed=12345'); await page.locator('#animate').uncheck();
  const initial = await state(page), city = initial.cities[initial.players[0].headquartersCityId];
  const unit = Object.values(initial.units).find(unit => unit.ownerId === 0 && unit.kind === 'pokemon')!;
  // The initial settler occupies the city tile. Move it out through a legal UI command first.
  const departure = await page.evaluate(async () => {
    const main = '/src/browser/main.ts', movement = '/src/core/movement.ts', hexPath = '/src/core/hex.ts';
    const { session } = await import(main), { reachablePaths } = await import(movement), { indexToHex } = await import(hexPath);
    const view = session.getView(), settler = view.units.find((unit: { ownerId: number; kind: string }) => unit.ownerId === 0 && unit.kind === 'logistics');
    const destination = Object.keys(reachablePaths(view, settler.id))[0];
    if (destination === undefined) throw new Error('No legal settler departure');
    return { id: settler.id, position: indexToHex(Number(destination), view.map) };
  });
  await page.locator('#unit-select').selectOption(String(departure.id));
  await clickHex(page, departure.position);
  await page.locator('#unit-select').selectOption(String(unit.id));
  if (explicit) await page.locator('#move-unit').click();
  await clickHex(page, city.position);
  expect((await state(page)).units[unit.id].position).toEqual(city.position);
  await clickHex(page, city.position);
  await expect(page.locator('#city-select')).toHaveValue(String(city.id));
  await clickHex(page, city.position);
  await expect(page.locator('#unit-select')).toHaveValue(String(unit.id));
  await expect(page.locator('#economy')).toBeHidden();
});

test('all current species have locally served generation-three sprites', async ({ request }) => {
  for (const speciesId of Object.keys(SPECIES) as SpeciesId[]) {
    const response = await request.get(pokemonSpritePath(speciesId));
    expect(response.ok(), speciesId).toBe(true);
    expect(response.headers()['content-type']).toContain('image/png');
    expect((await response.body()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  }
});

for (const width of [390, 768, 1280]) test(`selected unit controls fit a ${width}px viewport`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 }); await page.goto('/?seed=12345');
  const initial = await state(page);
  const unit = Object.values(initial.units).find(unit => unit.ownerId === 0 && unit.kind === 'logistics')!;
  await showDetails(page);
  await page.locator('#unit-select').selectOption(String(unit.id));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const map = (await page.locator('#map').boundingBox())!, panel = (await page.locator('#unit-panel').boundingBox())!;
  expect(map).toEqual({ x: 0, y: 0, width, height: 900 });
  if (width <= 860) expect(panel.y).toBeGreaterThan(map.height / 2);
  else expect(panel.x).toBeGreaterThan(map.width / 2);
  expect(panel.x + panel.width).toBeLessThanOrEqual(width);
});

test('PT-14: a zoomed-out painted portrait wins over the ground behind it, outside the disk the ground wins', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/?theme=painted&seed=12345');
  await page.locator('#animate').uncheck();
  const sample = await page.evaluate(async () => {
    const { session, camera, developerAdapter } = await import('/src/browser/main.ts' as string);
    const { HEX_RADIUS, hexToWorld } = await import('/src/browser/camera.ts' as string);
    const { hexToIndex } = await import('/src/core/hex.ts' as string);
    const { portraitAt } = await import('/src/browser/shell/input.ts' as string);
    const view = session.getView();
    const unit = view.units.find((u: { ownerId: number; kind: string }) => u.ownerId === view.playerId && u.kind === 'pokemon');
    const origin = hexToWorld(unit.position), canvas = document.querySelector('#map')!;
    const rect = canvas.getBoundingClientRect(), x = 450, y = 380;
    Object.assign(camera, { zoom: 1, x: x - origin.x, y: y - origin.y });
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 1000, clientX: rect.x + x, clientY: rect.y + y }));
    const cy = y - HEX_RADIUS * camera.zoom * .28;
    const index = hexToIndex(unit.position, view.map);
    const inside = { x: x + 3, y: cy - 9 };
    const outside = [{ x, y: cy - 13 }, { x: x - 13, y: cy }, { x: x + 13, y: cy }]
      .find(p => !portraitAt(p, view, camera) && developerAdapter.pickTile(p.x, p.y) !== index);
    if (!outside) throw new Error('Need an exposed terrain edge');
    const screen = (p: { x: number; y: number }) => ({ x: rect.x + p.x, y: rect.y + p.y });
    return { id: unit.id, index, inside: screen(inside), outside: screen(outside), base: screen({ x, y }),
      behind: developerAdapter.pickTile(inside.x, inside.y), edge: developerAdapter.pickTile(outside.x, outside.y) };
  });
  expect(sample.behind).not.toBe(sample.index);
  await page.mouse.click(sample.inside.x, sample.inside.y);
  await expect(page.locator('#unit-select')).toHaveValue(String(sample.id));
  await page.locator('#clear-selection').click();
  await page.mouse.click(sample.outside.x, sample.outside.y);
  await expect(page.locator('#tile-info')).toBeVisible();
  const expected = await page.evaluate(async index => {
    const { session } = await import('/src/browser/main.ts' as string);
    return (await import('/src/browser/tile-coords.ts' as string)).tileCoords(index, session.getView().map);
  }, sample.edge);
  await expect(page.locator('#tile-info .tile-coords')).toHaveText(expected);
  await page.mouse.click(sample.base.x, sample.base.y);
  await expect(page.locator('#unit-select')).toHaveValue(String(sample.id));
});

test('repeat clicks cycle the escort and settler on one tile without moving them', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?theme=painted&seed=12345');
  await page.locator('#animate').uncheck();
  const initial = await state(page), own = Object.values(initial.units).filter(unit => unit.ownerId === 0);
  const escort = own.find(unit => unit.kind === 'pokemon')!, settler = own.find(unit => unit.kind === 'logistics')!;
  if (!settler.position) throw new Error('Expected a deployed settler');
  await page.locator('#unit-select').selectOption(String(escort.id));
  await clickHex(page, settler.position);
  const joined = await state(page);
  expect(joined.units[escort.id].position).toEqual(settler.position);
  for (const id of [settler.id, escort.id]) {
    await clickHex(page, settler.position);
    await expect(page.locator('#unit-select')).toHaveValue(String(id));
  }
  expect(canonicalSerialize(await state(page))).toBe(canonicalSerialize(joined));
});
