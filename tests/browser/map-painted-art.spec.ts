import { expect, test } from '@playwright/test';

// docs/design/art-gameplay-next.md phase 2: every improvement & district painted on the ground, textured roads, painted disasters,
// towns evolving with population / era / capital / damage, and the animated 绘卷 ambient layer (never rebuilding terrain/fog caches).

test('painted phase 2: all 10 improvements & 5 districts paint live and ink-memory sprites; towns vary by pop, era, capital and HP', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=24x16');
  await page.locator('#animate').uncheck();
  const result = await page.evaluate(async () => {
    const { IMPROVEMENT_IDS } = await import('/src/content/improvements.ts' as string);
    const { DISTRICT_IDS } = await import('/src/content/districts.ts' as string);
    const { DISTRICT_COLORS } = await import('/src/browser/render/overlays.ts' as string);
    const { improvementArt, districtArt, PAINTED_IMPROVEMENTS, PAINTED_DISTRICTS } = await import('/src/browser/render/painted/works.ts' as string);
    const { loadMapArt } = await import('/src/browser/render/painted/map-art.ts' as string);
    const { townSprite, rememberedTownSprite } = await import('/src/browser/render/painted/tokens.ts' as string);
    await loadMapArt();
    const inkCount = (canvas: HTMLCanvasElement) => {
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let n = 0; for (let i = 3; i < data.length; i += 4) if (data[i] > 20) n++;
      return n;
    };
    const diffRatio = (a: HTMLCanvasElement, b: HTMLCanvasElement) => {
      const da = a.getContext('2d')!.getImageData(0, 0, a.width, a.height).data;
      const db = b.getContext('2d')!.getImageData(0, 0, b.width, b.height).data;
      let diff = 0;
      for (let i = 0; i < da.length; i += 4) {
        if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) + Math.abs(da[i + 3] - db[i + 3]) > 24) diff++;
      }
      return diff / (da.length / 4);
    };
    const improvements = IMPROVEMENT_IDS.map((id: string) => {
      const live = improvementArt(id, 0, 52, .8, false), mem = improvementArt(id, 0, 52, .8, true);
      return { id, live: inkCount(live.canvas), mem: inkCount(mem.canvas), diff: diffRatio(live.canvas, mem.canvas) };
    });
    const districts = DISTRICT_IDS.map((id: string) => {
      const live = districtArt(id, DISTRICT_COLORS[id], 52, .8, false), mem = districtArt(id, DISTRICT_COLORS[id], 52, .8, true);
      return { id, live: inkCount(live.canvas), mem: inkCount(mem.canvas), diff: diffRatio(live.canvas, mem.canvas) };
    });
    const tHamlet = townSprite({ color: '#3BA68A', population: 2, capital: false, wonders: 0, era: 'early', damage: 0 }, 52, .8).town;
    const tTown = townSprite({ color: '#3BA68A', population: 5, capital: false, wonders: 0, era: 'early', damage: 0 }, 52, .8).town;
    const tCity = townSprite({ color: '#3BA68A', population: 9, capital: false, wonders: 0, era: 'early', damage: 0 }, 52, .8).town;
    const tMetro = townSprite({ color: '#3BA68A', population: 14, capital: false, wonders: 0, era: 'early', damage: 0 }, 52, .8).town;
    const tLate = townSprite({ color: '#3BA68A', population: 9, capital: false, wonders: 0, era: 'late', damage: 0 }, 52, .8).town;
    const tCap = townSprite({ color: '#3BA68A', population: 2, capital: true, wonders: 0, era: 'early', damage: 0 }, 52, .8).town;
    const tDmg = townSprite({ color: '#3BA68A', population: 9, capital: false, wonders: 0, era: 'early', damage: .6 }, 52, .8).town;
    const tMem = rememberedTownSprite({ color: '#3BA68A', population: 9, capital: false, wonders: 0, era: 'early' }, 52, .8);
    return {
      impCount: PAINTED_IMPROVEMENTS.size, disCount: PAINTED_DISTRICTS.size, improvements, districts,
      townDiffs: {
        hamletVsTown: diffRatio(tHamlet, tTown), townVsCity: diffRatio(tTown, tCity), cityVsMetro: diffRatio(tCity, tMetro),
        earlyVsLate: diffRatio(tCity, tLate), capitalVsNormal: diffRatio(tHamlet, tCap), intactVsDamaged: diffRatio(tCity, tDmg),
        liveVsMemory: diffRatio(tCity, tMem),
      },
    };
  });
  expect(result.impCount).toBe(10);
  expect(result.disCount).toBe(5);
  for (const item of result.improvements) { expect(item.live).toBeGreaterThan(200); expect(item.mem).toBeGreaterThan(200); expect(item.diff).toBeGreaterThan(.01); }
  for (const item of result.districts) { expect(item.live).toBeGreaterThan(400); expect(item.mem).toBeGreaterThan(400); expect(item.diff).toBeGreaterThan(.02); }
  for (const [, ratio] of Object.entries(result.townDiffs)) expect(ratio).toBeGreaterThan(.015);
  expect(errors).toEqual([]);
});

test('painted phase 2: animated map moves pixels without rebuilding terrain or fog caches, and stops when 移动动画 or reduced-motion disables it', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&gameplay=28&seed=31&size=24x16');
  await page.locator('#animate').uncheck();
  const result = await page.evaluate(async () => {
    const { createGame } = await import('/src/core/game.ts' as string), { GAME_CONTENT } = await import('/src/content/units.ts' as string);
    const { observe, refreshKnowledge } = await import('/src/core/vision.ts' as string), { hexToIndex } = await import('/src/core/hex.ts' as string);
    const { layRoad } = await import('/src/core/roads.ts' as string), { disasterArea } = await import('/src/core/disasters.ts' as string);
    const { createMapRenderer } = await import('/src/browser/render/index.ts' as string), { hexToWorld } = await import('/src/browser/camera.ts' as string);
    const state = createGame({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion: 28,
      players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] }, GAME_CONTENT);
    const at = (q: number, r: number) => hexToIndex({ q, r }, state.map)!;
    state.map.tiles[at(6, 5)] = 'ocean'; state.map.tiles[at(7, 5)] = 'volcano'; state.map.tiles[at(8, 5)] = 'grassland'; state.map.tiles[at(9, 5)] = 'grassland';
    state.cities[state.players[0].headquartersCityId].position = { q: 8, r: 6 };
    layRoad(state, 0, [at(8, 5), at(9, 5)]);
    state.expansion!.disasters!.soil[at(9, 5)] = { food: 2, source: 'silt' };
    state.expansion!.disasters!.pending.push({ id: 1, kind: 'eruption', center: at(7, 5), tiles: disasterArea(state, 'eruption', at(7, 5)), strikeRound: 2 });
    refreshKnowledge(state);
    const view = observe(state, 0);
    const canvas = document.createElement('canvas'); canvas.style.width = '640px'; canvas.style.height = '480px'; document.body.append(canvas);
    const renderer = createMapRenderer(canvas, { mode: 'painted', cacheLayers: true });
    const centre = hexToWorld({ q: 8, r: 6 }), cam = { x: 320 - centre.x * 1.4, y: 240 - centre.y * 1.4, zoom: 1.4 };
    const snap = (ambient?: number, strikes?: { kind: 'eruption' | 'flood'; center: number; tiles: number[] }[]) => {
      const stats = renderer.render({ view, camera: cam, animation: ambient === undefined ? undefined : { poses: [], effects: [], ambient }, recentDisasters: strikes });
      return { stats, pixels: new Uint8ClampedArray(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data) };
    };
    snap(); snap(); // settle caches
    const t0 = snap(0), t1 = snap(2400);
    const strike = snap(0, [{ kind: 'flood', center: at(8, 5), tiles: [at(8, 5), at(9, 5)] }]);
    let moved = 0, strikeChanged = 0;
    for (let i = 0; i < t0.pixels.length; i += 4) {
      if (Math.abs(t0.pixels[i] - t1.pixels[i]) + Math.abs(t0.pixels[i + 1] - t1.pixels[i + 1]) + Math.abs(t0.pixels[i + 2] - t1.pixels[i + 2]) > 4) moved++;
      if (Math.abs(t0.pixels[i] - strike.pixels[i]) + Math.abs(t0.pixels[i + 1] - strike.pixels[i + 1]) + Math.abs(t0.pixels[i + 2] - strike.pixels[i + 2]) > 8) strikeChanged++;
    }
    canvas.remove();
    return { t0: t0.stats, t1: t1.stats, moved, strikeChanged };
  });
  // Ambient frames must reuse cached terrain and fog layers while still animating pixels on screen.
  expect(result.t1.base).toBe('hit');
  expect(['hit', 'none']).toContain(result.t1.fog);
  expect(result.moved).toBeGreaterThan(400);
  expect(result.strikeChanged).toBeGreaterThan(200);
  // Motion preference & #animate toggle: animated loop runs when painted + #animate + no reduced-motion, and stops otherwise.
  const countFrames = async (ms: number) => page.evaluate(ms => new Promise<number>(resolve => {
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!, ctx = canvas.getContext('2d')!;
    const orig = ctx.clearRect.bind(ctx);
    let calls = 0;
    ctx.clearRect = (...args: Parameters<CanvasRenderingContext2D['clearRect']>) => { calls++; return orig(...args); };
    setTimeout(() => { ctx.clearRect = orig; resolve(calls); }, ms);
  }), ms);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('#animate').check();
  await page.waitForTimeout(80);
  // Ambient ticks must repaint the canvas without detaching or rebuilding HUD controls DOM.
  const domStable = await page.evaluate(() => new Promise<{ frames: number; stillAttached: boolean }>(resolve => {
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!, ctx = canvas.getContext('2d')!;
    const reminder = document.querySelector('#turn-reminders button');
    const orig = ctx.clearRect.bind(ctx);
    let frames = 0;
    ctx.clearRect = (...args: Parameters<CanvasRenderingContext2D['clearRect']>) => { frames++; return orig(...args); };
    setTimeout(() => { ctx.clearRect = orig; resolve({ frames, stillAttached: reminder ? reminder.isConnected : true }); }, 220);
  }));
  expect(domStable.frames).toBeGreaterThanOrEqual(2);
  expect(domStable.stillAttached).toBe(true);
  await page.locator('#animate').uncheck();
  await page.waitForTimeout(80);
  const unchecked = await countFrames(180);
  expect(unchecked).toBe(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#animate').check();
  await page.waitForTimeout(80);
  const reduced = await countFrames(180);
  expect(reduced).toBe(0);
  expect(errors).toEqual([]);
});
