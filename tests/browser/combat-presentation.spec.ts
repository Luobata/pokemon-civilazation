import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { aiBattleFixture, aiCaptureFixture, attackFixture } from './fixtures/combat-presentation.ts';
import type { AttackFixture } from './fixtures/combat-presentation.ts';
import { verifyImportedReplay } from './fixtures/reachable.ts';
import type { Hex } from '../../src/core/hex.ts';
import type { GameState } from '../../src/core/model.ts';
import type { TypeId } from '../../src/content/species.ts';
import { contentFor } from '../../src/content/units.ts';
import { TYPE_COLORS } from '../../src/content/type-colors.ts';
import { ATTACK_FAMILIES } from '../../src/browser/audio/sfx.ts';

// Combat presentation (docs/design/handoff-combat-presentation.md): real games on the wrapping map, real input.
// Effect screenshots go to the usual test output; the reference copies in docs/design/review-2026-11/shots-combat/
// were taken this way and are not overwritten by test runs.
const shots = `${process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots'}/combat`;
mkdirSync(shots, { recursive: true });
// DPR 2, like the performance budget (and crisp effect screenshots).
test.use({ deviceScaleFactor: 2 });
const CAPTURE_DIAG_RESERVE_MS = 5_000;
let testStartedAt = 0;
test.beforeEach(() => { testStartedAt = Date.now(); });
function captureBudgetMs(requestedMs: number): number {
  const testTimeout = test.info().timeout;
  if (testTimeout <= 0) return requestedMs;
  const elapsed = testStartedAt ? Math.max(0, Date.now() - testStartedAt) : 0;
  return Math.min(requestedMs, Math.max(1_000, testTimeout - elapsed - CAPTURE_DIAG_RESERVE_MS));
}

type CanvasCall = { op: string; text?: string; x: number; y: number; w?: number; h?: number; lineWidth?: number; strokeStyle?: string; fillStyle?: string };
/** Records text and rect draws on the map canvas; the rect list is reset at the start of every map frame. */
async function spyCanvas(page: Page) {
  await page.addInitScript(() => {
    const log = window as unknown as { __text: CanvasCall[]; __rects: CanvasCall[] };
    log.__text = []; log.__rects = [];
    const proto = CanvasRenderingContext2D.prototype;
    for (const op of ['strokeText', 'fillText'] as const) {
      const original = proto[op];
      proto[op] = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth?: number) {
        if (this.canvas.id === 'map' && /−/.test(text)) log.__text.push({ op, text, x, y, lineWidth: this.lineWidth, strokeStyle: String(this.strokeStyle), fillStyle: String(this.fillStyle) });
        return maxWidth === undefined ? original.call(this, text, x, y) : original.call(this, text, x, y, maxWidth);
      };
    }
    const clear = proto.clearRect, rect = proto.fillRect;
    proto.clearRect = function (this: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
      if (this.canvas.id === 'map') log.__rects = [];
      return clear.call(this, x, y, w, h);
    };
    proto.fillRect = function (this: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
      if (this.canvas.id === 'map') log.__rects.push({ op: 'fillRect', x, y, w, h, fillStyle: String(this.fillStyle) });
      return rect.call(this, x, y, w, h);
    };
  });
}
/** Spies on `audio.play` (same module instance the game uses). */
async function spyAudio(page: Page) {
  await page.evaluate(async () => {
    const path = '/src/browser/audio/index.ts';
    const { audio } = await import(path);
    const calls: string[] = [];
    (window as unknown as { __sounds: string[] }).__sounds = calls;
    const play = audio.play.bind(audio);
    audio.play = (id: string) => { calls.push(id); play(id); };
  });
}
const sounds = (page: Page) => page.evaluate(() => [...(window as unknown as { __sounds: string[] }).__sounds]);
/** `query`: extra URL parameters, e.g. `&theme=pixel` for a test of the pixel renderer (the default theme is 绘卷). */
async function importSave(page: Page, save: string, query = '') {
  await page.goto(`/?seed=1${query}`);
  await page.locator('#import-save').setInputFiles({ name: 'combat-presentation.json', mimeType: 'application/json', buffer: Buffer.from(save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await verifyImportedReplay(page, save);
}
const state = (page: Page): Promise<GameState> => page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getState(); });
/** Screen position (CSS px inside the map canvas) of the visible copy of a tile, and the hex radius. */
async function screenOf(page: Page, hex: Hex) {
  return page.evaluate(async hex => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera, session } = await import(mainPath), { HEX_RADIUS, tileToScreen } = await import(cameraPath);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    return { ...tileToScreen(hex, camera, session.getView().map, canvas.clientWidth), radius: HEX_RADIUS * camera.zoom, width: canvas.clientWidth, height: canvas.clientHeight };
  }, hex);
}
async function clickHex(page: Page, hex: Hex) {
  const p = await screenOf(page, hex), box = (await page.locator('#map').boundingBox())!;
  await page.mouse.click(box.x + p.x, box.y + p.y);
}
/** Real drag that brings `hex` to the middle of the map, after `zoom` presses of "+". */
async function focusOn(page: Page, hex: Hex, zoom = 0) {
  await page.locator('#map').focus();
  for (let i = 0; i < zoom; i++) await page.keyboard.press('+');
  const p = await screenOf(page, hex), box = (await page.locator('#map').boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + (box.width / 2 - p.x), y + (box.height / 2 - p.y), { steps: 10 });
  await page.mouse.up();
}
const idle = (page: Page) => expect(page.locator('#skip')).toBeDisabled();
/** Selects the fixture's attacker (the camera centres on it) and chooses the target: the floating combat card opens. */
async function aim(page: Page, fixture: AttackFixture) {
  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await page.locator('#attack-unit').click();
  await clickHex(page, fixture.targetPosition);
  await expect(page.locator('#combat-card')).toBeVisible();
}
/** Aims, then confirms with a second click on the target (real input). */
async function attack(page: Page, fixture: AttackFixture) {
  await aim(page, fixture);
  await clickHex(page, fixture.targetPosition);
}
type FrameEffect = { kind: string; color?: string; text?: string; tone?: string; ownerId?: number | null; progress: number };
type FrameSample = { base: string; fog: string; shake: { x: number; y: number }; camera: string;
  frame: { effects: FrameEffect[]; poses: { id: number; alpha?: number; grey?: boolean }[] } };
/** Records the renderer's stats and the camera on every animation frame, `count` frames. */
async function sampleFrames(page: Page, count: number) {
  await page.evaluate(async count => {
    const path = '/src/browser/main.ts';
    const main = await import(path);
    const frames: unknown[] = [];
    (window as unknown as { __frames: unknown[] }).__frames = frames;
    const loop = () => {
      const { render, frame } = main.developerAdapter.getPresentation();
      if (render) frames.push({ ...render, camera: JSON.stringify(main.camera), frame });
      if (frames.length < count) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }, count);
  return async () => page.evaluate(() => (window as unknown as { __frames: FrameSample[] }).__frames);
}
/** Waits two animation frames (the cache is rebuilt on the first still frame). */
const settle = (page: Page) => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));

test('V1: damage numbers are outlined and pop on the target; the counter-attack number sits on the attacker', async ({ page }) => {
  const fixture = attackFixture('counter');
  await spyCanvas(page);
  await importSave(page, fixture.save);
  await focusOn(page, fixture.targetPosition, 9);
  const before = await state(page);
  await aim(page, fixture);
  // The camera holds still while the battle plays; it moves on to the next unit afterwards.
  const target = await screenOf(page, fixture.targetPosition), attacker = await screenOf(page, fixture.attacker);
  const clip = await prepareShot(page, fixture.targetPosition);
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [{ moment: { effect: 'number', tone: 'counter', progress: .2 }, name: 'v1-counter-number' }],
    { maxStepMs: 25, timeoutMs: 10_000, settleMode: 'busy' },
  );
  await clickHex(page, fixture.targetPosition);
  await finishCapture();
  await idle(page);
  const after = await state(page);
  const unitHp = (game: GameState, id: number) => { const unit = game.units[id]; return unit && 'hp' in unit ? unit.hp : 0; };
  const damage = unitHp(before, fixture.target.id) - unitHp(after, fixture.target.id), counter = unitHp(before, fixture.unitId) - unitHp(after, fixture.unitId);
  expect(damage).toBeGreaterThan(0);
  expect(counter).toBeGreaterThan(0);
  const calls = await page.evaluate(() => (window as unknown as { __text: CanvasCall[] }).__text);
  const strokes = (text: string) => calls.filter(call => call.op === 'strokeText' && call.text === text);
  const hit = strokes(`−${damage}`), back = strokes(`反击 −${counter}`);
  expect(hit.length).toBeGreaterThan(0);
  expect(back.length).toBeGreaterThan(0);
  // Outline: a dark stroke at least 2.5 px wide, under a light fill of the same text.
  for (const call of [...hit, ...back]) { expect(call.lineWidth).toBeGreaterThanOrEqual(2.5); expect(call.strokeStyle!.toLowerCase()).toBe('#10191b'); }
  expect(calls.some(call => call.op === 'fillText' && call.text === `−${damage}`)).toBe(true);
  // The hit is drawn above the target, the counter above the attacker (not on the target tile any more).
  expect(hit.some(call => Math.abs(call.x - target.x) < 1 && call.y < target.y)).toBe(true);
  expect(back.some(call => Math.abs(call.x - attacker.x) < 1 && call.y < attacker.y)).toBe(true);
  expect(back.some(call => Math.abs(call.x - target.x) < 1 && Math.abs(call.y - target.y) < target.radius)).toBe(false);
  // It floats: later draws of the hit sit higher than the first.
  expect(Math.min(...hit.map(call => call.y))).toBeLessThan(hit[0].y - 2);
});

test('V2: damaged visible units carry an HP bar on the map, full-health units none', async ({ page }) => {
  // The flat pixel map's HP bar rectangles (the painted map draws an arc on the medallion): pixel theme.
  const fixture = attackFixture('counter');
  await spyCanvas(page);
  await importSave(page, fixture.save, '&theme=pixel');
  await attack(page, fixture);
  await idle(page);
  // Back to the fight (the camera moved on to the next unit), so the last frame shows both combatants.
  await focusOn(page, fixture.targetPosition, 7);
  await settle(page);
  const after = await state(page);
  const scene = await page.evaluate(async () => {
    const mainPath = '/src/browser/main.ts', scenePath = '/src/browser/render/scene.ts';
    const { session } = await import(mainPath), { buildScene } = await import(scenePath);
    const view = session.getView();
    return { units: buildScene({ view }).units.map((item: { unit: { id: number }; hp?: { current: number; max: number } }) => ({ id: item.unit.id, hp: item.hp })),
      visible: view.units.map((unit: { id: number }) => unit.id) as number[] } as { units: { id: number; hp?: { current: number; max: number } }[]; visible: number[] };
  });
  // Bars come from the PlayerView only: every scene unit is a visible unit.
  expect(scene.units.map(item => item.id).sort()).toEqual([...scene.visible].sort());
  for (const id of [fixture.unitId, fixture.target.id]) {
    const unit = after.units[id];
    if (!unit || unit.location !== 'map') continue;
    expect(scene.units.find(item => item.id === id)?.hp?.current).toBe(unit.hp);
  }
  // Last frame's rects: a bar is a dark 3 px track with an HP-coloured fill starting at the same corner.
  const rects = await page.evaluate(() => (window as unknown as { __rects: CanvasCall[] }).__rects);
  const tracks = rects.filter(rect => rect.h === 3 && rect.fillStyle === '#3a2a28');
  const barUnder = (p: { x: number; y: number; radius: number }) => tracks.find(track => Math.abs(track.x + track.w! / 2 - p.x) < 2 && track.y > p.y && track.y < p.y + p.radius * 1.3);
  for (const id of [fixture.unitId, fixture.target.id]) {
    const unit = after.units[id];
    if (!unit || unit.location !== 'map') continue;
    const p = await screenOf(page, unit.position), track = barUnder(p);
    expect(track, `HP bar under unit ${id}`).toBeDefined();
    const fill = rects.find(rect => rect.x === track!.x && rect.y === track!.y && ['#72c99e', '#e07a6d'].includes(rect.fillStyle!));
    expect(fill!.w! / track!.w!).toBeCloseTo(unit.hp / scene.units.find(item => item.id === id)!.hp!.max, 1);
  }
  const healthy = scene.units.filter(item => !item.hp).map(item => after.units[item.id]).filter(unit => unit?.location === 'map');
  for (const unit of healthy.slice(0, 6)) {
    const p = await screenOf(page, unit.position!);
    if (p.x < 0 || p.x > p.width || p.y < 0 || p.y > p.height) continue;
    expect(barUnder(p), `no bar under healthy unit ${unit.id}`).toBeUndefined();
  }
  await page.screenshot({ path: `${shots}/v2-hp-bars.png`, clip: await clipAround(page, fixture.targetPosition) });
});

test('V4: a hit shakes the whole frame without moving the camera, and the layer caches keep hitting', async ({ page }) => {
  const fixture = attackFixture('counter');
  await importSave(page, fixture.save);
  await aim(page, fixture);
  await settle(page);
  const frames = await sampleFrames(page, 70);
  await clickHex(page, fixture.targetPosition);
  await idle(page);
  const sampled = await frames();
  const shaking = sampled.filter(frame => frame.shake.x || frame.shake.y);
  expect(shaking.length).toBeGreaterThan(0); // frame-rate independent: the shake lasts 200 ms per hit
  expect(Math.max(...shaking.map(frame => Math.hypot(frame.shake.x, frame.shake.y)))).toBeLessThanOrEqual(6 * 2 * 1.5); // device px (DPR ≤ 2)
  // The camera never moves during the battle (it moves on to the next unit only afterwards), and both cached layers
  // are reused in every shaking frame.
  const lastShake = sampled.length - 1 - [...sampled].reverse().findIndex(frame => frame.shake.x || frame.shake.y);
  expect(new Set(sampled.slice(0, lastShake + 1).map(frame => frame.camera)).size).toBe(1);
  expect(shaking.every(frame => frame.base === 'hit' && frame.fog !== 'direct' && frame.fog !== 'miss')).toBe(true);
  expect(sampled.at(-1)!.shake).toEqual({ x: 0, y: 0 });

  // prefers-reduced-motion: the battle still plays its numbers, but nothing shakes.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const still = attackFixture('ranged');
  await importSave(page, still.save);
  await aim(page, still);
  const calmFrames = await sampleFrames(page, 50);
  await clickHex(page, still.targetPosition);
  await idle(page);
  const calm = await calmFrames();
  expect(calm.length).toBeGreaterThan(10);
  expect(calm.every(frame => !frame.shake.x && !frame.shake.y)).toBe(true);
  const events = await page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getPresentation().events as { type: string; animated: boolean }[]; });
  expect(events.filter(event => event.type === 'BattleResolved').at(-1)!.animated).toBe(true);
});

test('V7: spectator AI battles outside the viewport take no playing time; on screen they still animate', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = aiBattleFixture();
  const endTurn = async () => {
    await page.locator('#end-turn').click({ modifiers: ['Shift'] });
    await expect(page.locator('#end-turn')).toBeEnabled({ timeout: 30_000 });
    await idle(page);
    return page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getPresentation().events as { type: string; animated: boolean }[]; });
  };
  // Off screen: zoom in and pan half a map away from the first battle.
  await importSave(page, fixture.save);
  await focusOn(page, fixture.battles[0][1], 6);
  const box = (await page.locator('#map').boundingBox())!;
  const span = await page.evaluate(async () => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera, session } = await import(mainPath), { mapSpan } = await import(cameraPath);
    return mapSpan(session.getView().map) * camera.zoom;
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - span / 2, box.y + box.height / 2, { steps: 12 }); await page.mouse.up();
  for (const positions of fixture.battles) for (const hex of positions) {
    const p = await screenOf(page, hex);
    expect(p.x < -p.radius || p.x > p.width + p.radius || p.y < -p.radius || p.y > p.height + p.radius, 'battle tiles are off screen').toBe(true);
  }
  const started = Date.now();
  const offscreen = (await endTurn()).filter(event => event.type === 'BattleResolved');
  const elapsed = Date.now() - started;
  expect(offscreen.length).toBe(fixture.battles.length);
  expect(offscreen.every(event => !event.animated)).toBe(true);
  // The battles are still reported (activity log), they just do not block the queue.
  await page.locator('#field-book').click();
  await page.locator('[data-open-screen="log"]').click();
  await expect(page.locator('#screen-log')).toContainText('攻击了');
  await page.locator('#screen-log .screen-close').click();

  // On screen (whole map fitted): the same AI battles animate.
  await importSave(page, fixture.save);
  await page.locator('#fit').click();
  const onscreen = (await endTurn()).filter(event => event.type === 'BattleResolved');
  expect(onscreen.length).toBe(fixture.battles.length);
  expect(onscreen.some(event => event.animated)).toBe(true);
  test.info().annotations.push({ type: 'v7', description: `off-screen end turn ${elapsed} ms for ${fixture.battles.length} AI battles` });
});

test('A1: end turn and losing a city play their cues through audio.play; the other new cues and promotions only for the viewer', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = aiCaptureFixture();
  expect(fixture.previousOwner).toBe(0);
  await importSave(page, fixture.save);
  await spyAudio(page);
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect(page.locator('#end-turn')).toBeEnabled({ timeout: 30_000 });
  await idle(page);
  expect((await state(page)).cities[fixture.cityId].ownerId).toBe(fixture.ownerId);
  const played = await sounds(page);
  expect(played[0]).toBe('endTurn');
  expect(played).toContain('cityLost');
  expect(played).not.toContain('cityCaptured');
  // The mapping for events this fixture does not reach, through the same function the game uses.
  const mapped = await page.evaluate(async () => {
    const path = '/src/browser/main.ts';
    const { session, soundsFor } = await import(path);
    const view = session.getView(), me = view.playerId, other = view.civilizations.find((civ: { id: number }) => civ.id !== me).id;
    const of = (payload: unknown) => soundsFor(payload, view);
    return {
      ownPromotion: of({ type: 'UnitPromoted', playerId: me, unitId: 1, trait: 'assault', rank: 1 }),
      foreignPromotion: of({ type: 'UnitPromoted', playerId: other, unitId: 1, trait: 'assault', rank: 1 }),
      era: of({ type: 'EraAgeBegan', playerId: me, eraIndex: 1, age: 'golden', previousScore: 1, previousRounds: 1 }),
      win: of({ type: 'GameEnded', outcome: { kind: 'score', winners: [me], ranking: [], round: 1 } }),
      lose: of({ type: 'GameEnded', outcome: { kind: 'score', winners: [other], ranking: [], round: 1 } }),
      weather: of({ type: 'WeatherSummoned', playerId: me, public: true, weather: 'rain', center: { q: 0, r: 0 }, untilRound: 3 }),
      form: of({ type: 'EraAbilityUsed', playerId: me, public: true, ability: 'mega', unitId: 1 }),
      route: of({ type: 'TradeRouteEstablished', playerId: me, fromCityId: 1, toCityId: 2 }),
      lost: of({ type: 'LegendWonderLost', playerId: me, legendId: 'x', cityId: 1, refund: 1 }),
      spawn: of({ type: 'WildSpawned', unitId: 1, position: { q: 0, r: 0 } }),
    };
  });
  expect(mapped).toEqual({ ownPromotion: ['promotion'], foreignPromotion: [], era: ['eraChange'], win: ['victory'], lose: ['defeat'],
    weather: ['weather'], form: ['formChange'], route: ['tradeRoute'], lost: ['legendLost'], spawn: ['alarm'] });
});

/** A 520×360 crop of the page around a tile (for screenshots). */
async function clipAround(page: Page, hex: Hex) {
  const p = await screenOf(page, hex), box = (await page.locator('#map').boundingBox())!;
  const x = Math.max(box.x, Math.min(box.x + box.width - 520, box.x + p.x - 260)), y = Math.max(box.y, Math.min(box.y + box.height - 360, box.y + p.y - 200));
  return { x, y, width: 520, height: 360 };
}

// ---------- Batch 2: V3, V5, V6, A2 ----------
type Presented = { type: string; animated: boolean; effectiveness?: number | null; recorded?: number };
const presented = (page: Page) => page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getPresentation().events as Presented[]; });
/** The attack type of a unit in the fixture's saved state. */
function typeOf(fixture: AttackFixture, unitId: number): TypeId {
  const save = JSON.parse(fixture.save) as { state: GameState }, unit = save.state.units[unitId];
  if (!unit || unit.kind !== 'pokemon') throw new Error('Expected a Pokémon');
  return contentFor(save.state.setup).species[unit.speciesId].typeId;
}
type MapFrame = { effects: { kind: string; progress: number }[]; poses: { id: number; alpha?: number }[] };
type ExposedMain = { __main: { developerAdapter: { getPresentation(): { frame: MapFrame } } } };
/** Exposes the game module on `window` so frames can be polled synchronously (an async predicate would resolve at once). */
const exposeMain = (page: Page) => page.evaluate(async () => { const path = '/src/browser/main.ts'; (window as unknown as { __main: unknown }).__main = await import(path); });
type Moment = { effect: string; progress: number; tone?: string } | { pose: number; alphaBelow: number };
/** Call before starting the animation: the crop (map-canvas pixels) around `hex`, and the module exposed for polling. */
async function prepareShot(page: Page, hex: Hex) {
  await exposeMain(page);
  const p = await screenOf(page, hex);
  return { x: Math.max(0, Math.min(p.width - 520, p.x - 260)), y: Math.max(0, Math.min(p.height - 360, p.y - 200)), width: 520, height: 360 };
}
type CaptureTarget = { moment: Moment; name: string };
type CapturedMomentMeta = { frame: number; progress?: number; alpha?: number };
type CaptureDiag = {
  frames: number;
  missing: string[];
  captured: Record<string, CapturedMomentMeta>;
  seenEffects: Record<string, number>;
  seenPoses: Record<number, number>;
  reason: string | null;
};
type CaptureHandle = {
  done: boolean;
  failed: string | null;
  stop(): void;
  encode(): Record<string, string>;
  diag(): CaptureDiag;
};
type CaptureOptions = {
  /** Cap per-frame timeline step (ms) while presentation is active so slow software frames never skip narrow windows. */
  maxStepMs?: number;
  /** Default wait timeout (ms), always clamped inside the test's remaining Playwright timeout budget. */
  timeoutMs?: number;
  /** Fail fast once a blocking presentation has started and returned to idle without hitting all moments. */
  settleMode?: 'busy' | 'none';
};
/**
 * Arms a deterministic in-page animation-frame watcher BEFORE the trigger click:
 * - Intercepts `requestAnimationFrame` while armed so each rendered frame is inspected synchronously right after
 *   `main.ts` paints `#map` (eliminating rAF ordering races with `sampleFrames` or subsequent frames).
 * - Caps per-frame timeline advance (`maxStepMs`) only while a presentation is active, so slow DPR=2 software frames
 *   under concurrent workers cannot leap past narrow effect windows (e.g. the 85 ms mid-late ranged projectile window).
 * - Blits matched crops to offscreen canvases (<1 ms) and defers PNG encoding until all targets finish.
 * - Fails fast on presentation settle or strictly inside the remaining Playwright test timeout budget so `diag` is
 *   never swallowed by an outer test timeout, and always restores native `requestAnimationFrame` on exit.
 */
async function armCaptureMoments(
  page: Page,
  clip: Awaited<ReturnType<typeof prepareShot>>,
  targets: readonly CaptureTarget[],
  options: CaptureOptions = {},
) {
  const maxStepMs = options.maxStepMs ?? 25;
  const defaultTimeoutMs = options.timeoutMs ?? 10_000;
  const settleMode = options.settleMode ?? 'busy';
  await page.evaluate(({ clip, targets, maxStepMs, settleMode }) => {
    const win = window as unknown as ExposedMain & { __capture?: CaptureHandle };
    win.__capture?.stop();
    const pending = [...targets];
    const canvases: Record<string, HTMLCanvasElement> = {};
    const captured: Record<string, CapturedMomentMeta> = {};
    const seenEffects: Record<string, number> = {};
    const seenPoses: Record<number, number> = {};
    let frames = 0, active = true, restored = false;
    let sawBusy = false, idleAfterBusy = 0;

    const origRAF = window.requestAnimationFrame;
    const nativeRAF = origRAF.bind(window);
    const nativeCAF = window.cancelAnimationFrame.bind(window);
    let watcherId = 0;
    let lastRawNow: number | null = null, virtualNow: number | null = null, wasPacing = false;

    const isSkipBusy = () => {
      const skip = document.querySelector<HTMLButtonElement>('#skip');
      return Boolean(skip && !skip.disabled);
    };
    const hasPresentationActivity = () => {
      const frame = win.__main.developerAdapter.getPresentation().frame;
      return isSkipBusy() || frame.effects.some(effect => effect.kind !== 'tap') || frame.poses.length > 0;
    };
    const restoreRAF = () => {
      if (restored) return;
      restored = true;
      window.requestAnimationFrame = origRAF;
      if (watcherId) { nativeCAF(watcherId); watcherId = 0; }
    };
    const handle: CaptureHandle = {
      done: pending.length === 0,
      failed: null,
      stop() { active = false; restoreRAF(); },
      encode() {
        const out: Record<string, string> = {};
        for (const [name, canvas] of Object.entries(canvases)) out[name] = canvas.toDataURL('image/png');
        return out;
      },
      diag() {
        return {
          frames,
          missing: pending.map(t => t.name),
          captured: { ...captured },
          seenEffects: { ...seenEffects },
          seenPoses: { ...seenPoses },
          reason: handle.failed,
        };
      },
    };
    const stepClock = (rawNow: number): number => {
      if (rawNow !== lastRawNow) {
        if (virtualNow === null || lastRawNow === null || !wasPacing || maxStepMs <= 0) {
          virtualNow = rawNow;
        } else {
          const realDt = Math.max(0, rawNow - lastRawNow);
          virtualNow += Math.min(realDt, maxStepMs);
        }
        lastRawNow = rawNow;
        frames++;
      }
      return virtualNow!;
    };
    const inspect = () => {
      if (!active) return;
      const frame = win.__main.developerAdapter.getPresentation().frame;
      for (const effect of frame.effects) seenEffects[effect.kind] = Math.max(seenEffects[effect.kind] ?? -1, effect.progress);
      for (const pose of frame.poses) if (pose.alpha !== undefined) seenPoses[pose.id] = Math.min(seenPoses[pose.id] ?? 2, pose.alpha);
      for (let i = pending.length - 1; i >= 0; i--) {
        const { moment, name } = pending[i]!;
        let matched: CapturedMomentMeta | null = null;
        if ('effect' in moment) {
          const hit = frame.effects.find(effect => effect.kind === moment.effect && effect.progress >= moment.progress && (!moment.tone || (effect as { tone?: string }).tone === moment.tone));
          if (hit) matched = { frame: frames, progress: hit.progress };
        } else {
          const hit = frame.poses.find(pose => pose.id === moment.pose && pose.alpha !== undefined && pose.alpha < moment.alphaBelow);
          if (hit) matched = { frame: frames, alpha: hit.alpha };
        }
        if (!matched) continue;
        const map = document.querySelector<HTMLCanvasElement>('#map')!, ratio = map.width / map.clientWidth, crop = document.createElement('canvas');
        crop.width = Math.round(clip.width * ratio); crop.height = Math.round(clip.height * ratio);
        crop.getContext('2d')!.drawImage(map, clip.x * ratio, clip.y * ratio, clip.width * ratio, clip.height * ratio, 0, 0, crop.width, crop.height);
        canvases[name] = crop;
        captured[name] = matched;
        pending.splice(i, 1);
      }
      if (!pending.length) { handle.done = true; handle.stop(); }
    };
    const watch: FrameRequestCallback = rawNow => {
      watcherId = 0;
      if (!active) return;
      stepClock(rawNow);
      inspect();
      if (!active) return;
      const busyNow = isSkipBusy();
      const activeNow = hasPresentationActivity();
      wasPacing = activeNow;
      if (settleMode === 'busy') {
        if (busyNow) { sawBusy = true; idleAfterBusy = 0; }
        else if (sawBusy && !activeNow) {
          idleAfterBusy++;
          if (idleAfterBusy >= 6) {
            handle.failed = 'presentation settled to idle before capturing all moments';
            handle.stop();
            return;
          }
        }
      }
      if (active) watcherId = nativeRAF(watch);
    };
    win.__capture = handle;
    if (!handle.done) {
      window.requestAnimationFrame = (cb: FrameRequestCallback) => nativeRAF(rawNow => {
        if (!active) { cb(rawNow); return; }
        const now = stepClock(rawNow);
        try {
          cb(now);
        } finally {
          if (active) {
            inspect();
            if (active && hasPresentationActivity()) wasPacing = true;
          }
        }
      });
      watcherId = nativeRAF(watch);
    }
  }, { clip, targets, maxStepMs, settleMode });

  return async (timeout?: number) => {
    const effectiveTimeout = captureBudgetMs(timeout ?? defaultTimeoutMs);
    let state: { done: boolean; failed: string | null } | undefined;
    try {
      await page.waitForFunction(
        () => {
          const cap = (window as unknown as { __capture?: CaptureHandle }).__capture;
          return Boolean(cap && (cap.done || cap.failed));
        },
        undefined,
        { polling: 'raf', timeout: effectiveTimeout },
      );
      state = await page.evaluate(() => {
        const cap = (window as unknown as { __capture?: CaptureHandle }).__capture;
        return cap ? { done: cap.done, failed: cap.failed } : undefined;
      });
    } catch (error) {
      const diag = await page.evaluate(() => {
        const cap = (window as unknown as { __capture?: CaptureHandle }).__capture;
        const info = cap?.diag();
        cap?.stop();
        return info;
      }).catch(() => undefined);
      throw new Error(
        `captureMoment timed out after ${effectiveTimeout}ms (diag=${JSON.stringify(diag)}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!state?.done) {
      const diag = await page.evaluate(() => {
        const cap = (window as unknown as { __capture?: CaptureHandle }).__capture;
        const info = cap?.diag();
        cap?.stop();
        return info;
      });
      throw new Error(`captureMoment failed fast (${state?.failed ?? 'incomplete'}): diag=${JSON.stringify(diag)}`);
    }
    const result = await page.evaluate(() => {
      const cap = (window as unknown as { __capture?: CaptureHandle }).__capture!;
      cap.stop();
      return { encoded: cap.encode(), captured: cap.diag().captured };
    });
    for (const [name, data] of Object.entries(result.encoded)) {
      writeFileSync(`${shots}/${name}.png`, Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'));
    }
    return result.captured;
  };
}

test('V3: the attacker lunges, a ranged hit flies in its type colour, lands with type-coloured particles and a flash, then the numbers', async ({ page }) => {
  const fixture = attackFixture('ranged');
  const color = TYPE_COLORS[typeOf(fixture, fixture.unitId)], counterColor = TYPE_COLORS[typeOf(fixture, fixture.target.id)];
  await importSave(page, fixture.save);
  await focusOn(page, fixture.targetPosition, 8);
  await aim(page, fixture);
  const clip = await prepareShot(page, fixture.targetPosition);
  await settle(page);
  const frames = await sampleFrames(page, 75);
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [
      { moment: { effect: 'projectile', progress: .5 }, name: 'v3-projectile' },
      { moment: { effect: 'impact', progress: .15 }, name: 'v3-impact' },
    ],
    { maxStepMs: 25, timeoutMs: 10_000, settleMode: 'busy' },
  );
  await clickHex(page, fixture.targetPosition);
  await finishCapture();
  await idle(page);
  const sampled = await frames();
  const effects = sampled.flatMap(frame => frame.frame.effects);
  const index = (kind: string) => sampled.findIndex(frame => frame.frame.effects.some(effect => effect.kind === kind));
  // Order: lunge, projectile, impact (type colour); the counter-attack flies back in the defender's colour.
  const lunge = sampled.findIndex(frame => frame.frame.poses.some(pose => pose.id === fixture.unitId));
  expect(lunge).toBeGreaterThanOrEqual(0);
  expect(index('projectile')).toBeGreaterThanOrEqual(lunge);
  expect(index('impact')).toBeGreaterThan(index('projectile'));
  expect(effects.filter(effect => effect.kind === 'projectile').map(effect => effect.color)).toContain(color);
  expect(effects.filter(effect => effect.kind === 'impact').map(effect => effect.color)).toContain(color);
  if (fixture.preview.counter.damage) expect(effects.filter(effect => effect.kind === 'projectile').map(effect => effect.color)).toContain(counterColor);
  expect(effects.some(effect => effect.kind === 'number' && effect.tone === 'damage')).toBe(true);
  // The matchup hint is shown exactly when the matchup is not neutral.
  const battle = (await presented(page)).filter(event => event.type === 'BattleResolved').at(-1)!;
  const hint = effects.some(effect => effect.tone === 'super' || effect.tone === 'weak');
  expect(hint).toBe(battle.effectiveness !== null && battle.effectiveness !== undefined && battle.effectiveness !== 100);
  // The whole battle (lunge to last number) stays within about 900 ms of frames.
  const active = sampled.filter(frame => frame.frame.effects.length || frame.frame.poses.length);
  expect(active.length).toBeLessThanOrEqual(Math.ceil(.9 * 60) + 6);
});

test('V5: a knocked-down Pokémon sinks, turns grey and fades with a 休养 tag instead of vanishing', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = attackFixture('knockdown');
  await importSave(page, fixture.save);
  await focusOn(page, fixture.targetPosition, 8);
  await aim(page, fixture);
  const clip = await prepareShot(page, fixture.targetPosition);
  await settle(page);
  const frames = await sampleFrames(page, 70);
  // Early in the fade, so the grey afterimage and its tag are both in the shot.
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [{ moment: { pose: fixture.target.id, alphaBelow: .62 }, name: 'v5-knockdown' }],
    { maxStepMs: 25, timeoutMs: 30_000, settleMode: 'busy' },
  );
  await clickHex(page, fixture.targetPosition);
  await finishCapture();
  await idle(page);
  const after = await state(page);
  expect(after.units[fixture.target.id]?.location ?? 'gone').not.toBe('map');
  const sampled = await frames();
  const ghost = sampled.flatMap(frame => frame.frame.poses).filter(pose => pose.id === fixture.target.id);
  // Drawn at full strength until the hit (it is no longer in the scene), then grey and fading.
  expect(ghost.some(pose => pose.alpha === undefined)).toBe(true);
  const fading = ghost.filter(pose => pose.grey);
  // Frame-rate independent: at least one sampled frame inside the 450 ms fade, each one grey and partly transparent, never brightening.
  expect(fading.length).toBeGreaterThan(0);
  expect(fading.every(pose => pose.alpha! > 0 && pose.alpha! < 1)).toBe(true);
  expect(fading.map(pose => pose.alpha!)).toEqual([...fading.map(pose => pose.alpha!)].sort((a, b) => b - a));
  expect(sampled.flatMap(frame => frame.frame.effects).some(effect => effect.tone === 'tag' && effect.text === '休养')).toBe(true);
  // The presentation's type matchup agrees with the authority's knockdown record.
  const battle = (await presented(page)).filter(event => event.type === 'BattleResolved').at(-1)!;
  expect(battle.recorded).toBeDefined();
  expect(battle.effectiveness).toBe(battle.recorded);
});

test('V6: an AI takes our city — the old banner tears off and the new colour sweeps over the territory, with the city-lost cue', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = aiCaptureFixture();
  await importSave(page, fixture.save);
  await spyAudio(page);
  await focusOn(page, fixture.city, 8);
  const clip = await prepareShot(page, fixture.city);
  const frames = await sampleFrames(page, 2400);
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [{ moment: { effect: 'sweep', progress: .28 }, name: 'v6-city-capture' }],
    { maxStepMs: 80, timeoutMs: 30_000, settleMode: 'busy' },
  );
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await finishCapture();
  await expect(page.locator('#end-turn')).toBeEnabled({ timeout: 30_000 });
  await idle(page);
  const sampled = await frames();
  const effects = sampled.flatMap(frame => frame.frame.effects);
  expect(effects.some(effect => effect.kind === 'banner' && effect.ownerId === fixture.previousOwner)).toBe(true);
  expect(effects.some(effect => effect.kind === 'sweep' && effect.ownerId === fixture.ownerId)).toBe(true);
  // The capture is part of the battle track, so the sweep fits in the 900 ms budget.
  const sweeping = sampled.filter(frame => frame.frame.effects.some(effect => effect.kind === 'sweep'));
  expect(sweeping.length).toBeLessThanOrEqual(Math.ceil(.6 * 60) + 6);
  expect(await sounds(page)).toContain('cityLost');
});

test('A2: attacks sound by type family on launch, hits and knockdowns on impact, with an arpeggio when super effective', async ({ page }) => {
  test.setTimeout(120_000);
  const counter = attackFixture('counter');
  await importSave(page, counter.save);
  await spyAudio(page);
  await attack(page, counter);
  await idle(page);
  const family = `attack:${ATTACK_FAMILIES[typeOf(counter, counter.unitId)]}`;
  let played = await sounds(page);
  expect(played).toContain(family);
  // Launch first, then one hit when the strike lands and one when the counter lands.
  expect(played.indexOf(family)).toBeLessThan(played.indexOf('hit'));
  expect(played.filter(id => id === 'hit').length).toBe(2);
  expect(played).not.toContain('attack');
  let battle = (await presented(page)).filter(event => event.type === 'BattleResolved').at(-1)!;
  expect(played.includes('superEffective')).toBe((battle.effectiveness ?? 100) > 100);

  const knockdown = attackFixture('knockdown');
  await importSave(page, knockdown.save);
  await spyAudio(page);
  await attack(page, knockdown);
  await idle(page);
  played = await sounds(page);
  expect(played).toContain(`attack:${ATTACK_FAMILIES[typeOf(knockdown, knockdown.unitId)]}`);
  expect(played).toContain('knockdown');
  battle = (await presented(page)).filter(event => event.type === 'BattleResolved').at(-1)!;
  expect(played.includes('superEffective')).toBe((battle.effectiveness ?? 100) > 100);
  // Every type maps to one of the six families, and each family is a registered sound.
  const ids = await page.evaluate(async () => { const path = '/src/browser/audio/index.ts'; return (await import(path)).SOUND_IDS as string[]; });
  for (const name of new Set(Object.values(ATTACK_FAMILIES))) expect(ids).toContain(`attack:${name}`);
  expect(ids).toContain('superEffective');
});

test('PT-13: an off-screen enemy siege frames the defending city and reports its pre-capture name', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = aiCaptureFixture();
  await importSave(page, fixture.save);
  const name = await page.evaluate(async cityId => {
    const { session, camera } = await import('/src/browser/main.ts' as string);
    const { cityName } = await import('/src/browser/city-names.ts' as string);
    camera.y -= 3000;
    document.querySelector('#map')!.dispatchEvent(new WheelEvent('wheel', { deltaY: 0 }));
    return cityName(session.getView(), cityId);
  }, fixture.cityId);
  expect((await screenOf(page, fixture.city)).y).toBeLessThan(0);
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await page.waitForFunction(async city => {
    const { developerAdapter, camera, session } = await import('/src/browser/main.ts' as string);
    const { tileToScreen } = await import('/src/browser/camera.ts' as string);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    const p = tileToScreen(city, camera, session.getView().map, canvas.clientWidth);
    return Math.abs(p.x - canvas.clientWidth / 2) < 1 && Math.abs(p.y - canvas.clientHeight / 2) < 1
      && developerAdapter.getPresentation().frame.effects.some((e: { label?: string }) => e.label === '受击');
  }, fixture.city, { timeout: 40_000 });
  await page.screenshot({ path: `${shots}/incoming-siege.png` });
  await expect(page.locator('#activity-list')).toContainText(`攻击了 ${name}`, { timeout: 30_000 });
  await expect(page.locator('#activity-list')).not.toContainText(/未知城市|文明\s*\d+/);
});
