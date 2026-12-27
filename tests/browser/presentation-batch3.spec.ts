import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { endingFixture, foundFixture, formFixture, nightFixture, wonderFixture } from './fixtures/big-events.ts';
import { aiCaptureFixture } from './fixtures/combat-presentation.ts';
import { verifyImportedReplay } from './fixtures/reachable.ts';
import type { Hex } from '../../src/core/hex.ts';

// Presentation batch 3 (docs/design/review-2026-11/3-audio-visual.md V8–V11, A3, A5): real AI games (full era
// progression) and a real v22 city capture, real input (end turn with Shift+click), audio through spies on the audio API.
// Effect screenshots go to the combat screenshot folder of the test output, never into docs/.
const shots = `${process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots'}/combat`;
mkdirSync(shots, { recursive: true });
test.use({ deviceScaleFactor: 2, launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } });
const CAPTURE_DIAG_RESERVE_MS = 5_000;
let testStartedAt = 0;
test.beforeEach(() => { testStartedAt = Date.now(); });
function captureBudgetMs(requestedMs: number): number {
  const testTimeout = test.info().timeout;
  if (testTimeout <= 0) return requestedMs;
  const elapsed = testStartedAt ? Math.max(0, Date.now() - testStartedAt) : 0;
  return Math.min(requestedMs, Math.max(1_000, testTimeout - elapsed - CAPTURE_DIAG_RESERVE_MS));
}

type FrameEffect = { kind: string; color?: string; label?: string; form?: string; progress: number };
type Frame = { effects: FrameEffect[]; poses: { id: number; scale?: number }[]; night?: number; weather?: { key: string; alpha: number }[] };
type Sample = { camera: string; skipDisabled: boolean; frame: Frame; nightRects: number };
type Exposed = { __main: { developerAdapter: { getPresentation(): { frame: Frame } } } };

/** `query`: extra URL parameters, e.g. `&theme=pixel` for a test of the pixel renderer (the default theme is 绘卷). */
async function importSave(page: Page, save: string, query = '') {
  await page.goto(`/?seed=1${query}`);
  await page.locator('#import-save').setInputFiles({ name: 'batch3.json', mimeType: 'application/json', buffer: Buffer.from(save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });
  await verifyImportedReplay(page, save);
}
const idle = (page: Page) => expect(page.locator('#skip')).toBeDisabled({ timeout: 30_000 });
async function endTurn(page: Page) {
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect(page.locator('#end-turn')).toBeEnabled({ timeout: 60_000 });
  await idle(page);
}
async function screenOf(page: Page, hex: Hex) {
  return page.evaluate(async hex => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera, session } = await import(mainPath), { HEX_RADIUS, mapSpan, tileToScreen } = await import(cameraPath);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    return { ...tileToScreen(hex, camera, session.getView().map, canvas.clientWidth), radius: HEX_RADIUS * camera.zoom, width: canvas.clientWidth, height: canvas.clientHeight,
      span: mapSpan(session.getView().map) * camera.zoom };
  }, hex);
}
/** Real drag that brings `hex` to the middle of the map (after `zoom` presses of "+"), optionally offset by `dx` CSS px. */
async function focusOn(page: Page, hex: Hex, zoom = 0, dx = 0) {
  await page.locator('#map').focus();
  for (let i = 0; i < zoom; i++) await page.keyboard.press('+');
  const p = await screenOf(page, hex), box = (await page.locator('#map').boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + (box.width / 2 - p.x) + dx, y + (box.height / 2 - p.y), { steps: 12 });
  await page.mouse.up();
}
const cameraNow = (page: Page) => page.evaluate(async () => { const path = '/src/browser/main.ts'; return JSON.stringify((await import(path)).camera); });
/** Records the camera, the skip button, the frame summary and the night-overlay draws on every animation frame. */
async function sampleFrames(page: Page, count: number) {
  await page.evaluate(async count => {
    const path = '/src/browser/main.ts', main = await import(path), frames: unknown[] = [];
    const log = window as unknown as { __frames: unknown[]; __nightRects?: number };
    log.__frames = frames;
    const loop = () => {
      frames.push({ camera: JSON.stringify(main.camera), skipDisabled: document.querySelector<HTMLButtonElement>('#skip')!.disabled,
        frame: main.developerAdapter.getPresentation().frame, nightRects: log.__nightRects ?? 0 });
      if (frames.length < count) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }, count);
  return async () => page.evaluate(() => (window as unknown as { __frames: Sample[] }).__frames);
}
/** Counts night-overlay fills on the map per frame (reset by the frame's clearRect). */
async function spyNight(page: Page) {
  await page.addInitScript(() => {
    const log = window as unknown as { __nightRects: number };
    log.__nightRects = 0;
    const proto = CanvasRenderingContext2D.prototype, clear = proto.clearRect, rect = proto.fillRect;
    proto.clearRect = function (this: CanvasRenderingContext2D, ...args: [number, number, number, number]) {
      if (this.canvas.id === 'map') log.__nightRects = 0;
      return clear.apply(this, args);
    };
    proto.fillRect = function (this: CanvasRenderingContext2D, ...args: [number, number, number, number]) {
      // The night overlay colour #0A143066, as the canvas reports it back.
      if (this.canvas.id === 'map' && ['#0a143066', 'rgba(10, 20, 48, 0.4)'].includes(String(this.fillStyle).toLowerCase())) log.__nightRects++;
      return rect.apply(this, args);
    };
  });
}
/** Spies on `audio.play`, `audio.setMood` and `audio.setIntensity` (same module instance the game uses). */
async function spyAudio(page: Page) {
  await page.evaluate(async () => {
    const path = '/src/browser/audio/index.ts', { audio } = await import(path);
    const log = window as unknown as { __audio: { play: string[]; mood: (string | null)[]; intensity: number[] } };
    log.__audio = { play: [], mood: [], intensity: [] };
    const play = audio.play.bind(audio), setMood = audio.setMood.bind(audio), setIntensity = audio.setIntensity.bind(audio);
    audio.play = (id: string) => { log.__audio.play.push(id); play(id); };
    audio.setMood = (mood: string | null) => { log.__audio.mood.push(mood); setMood(mood); };
    audio.setIntensity = (level: number) => { log.__audio.intensity.push(level); setIntensity(level); };
  });
}
const audioLog = (page: Page) => page.evaluate(() => (window as unknown as { __audio: { play: string[]; mood: (string | null)[]; intensity: number[] } }).__audio);
const diagnostics = (page: Page) => page.evaluate(async () => { const path = '/src/browser/audio/index.ts'; return (await import(path)).audio.diagnostics(); });
const presented = (page: Page) => page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getPresentation().events as { type: string; animated: boolean }[]; });

/** Crop (map-canvas CSS px) around `hex`; exposes the game module for per-frame polling. */
async function prepareShot(page: Page, hex: Hex) {
  await page.evaluate(async () => { const path = '/src/browser/main.ts'; (window as unknown as { __main: unknown }).__main = await import(path); });
  const p = await screenOf(page, hex);
  return { x: Math.max(0, Math.min(p.width - 520, p.x - 260)), y: Math.max(0, Math.min(p.height - 360, p.y - 220)), width: 520, height: 360 };
}
type Moment = { effect: string; progress: number } | { night: number };
type CaptureTarget = { moment: Moment; name: string };
type CapturedMomentMeta = { frame: number; progress?: number; night?: number };
type CaptureDiag = {
  frames: number;
  missing: string[];
  captured: Record<string, CapturedMomentMeta>;
  seenEffects: Record<string, number>;
  maxNight: number | null;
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
  /** Cap per-frame timeline step (ms) while presentation is active so slow frames do not skip narrow windows. */
  maxStepMs?: number;
  /** Default wait timeout (ms), always clamped inside the test's remaining Playwright timeout budget. */
  timeoutMs?: number;
  /** Fail fast once the triggered presentation finishes without hitting all moments. */
  settleMode?: 'busy' | 'effect' | 'night' | 'none';
};
/**
 * Arms a deterministic in-page animation-frame watcher BEFORE the trigger click:
 * inspects `#map` synchronously right after each animation frame paints, caps active timeline step to `maxStepMs`,
 * blits crops offscreen without mid-animation PNG stalls, and fails fast within the test's remaining timeout budget
 * with full diagnostics and native `requestAnimationFrame` cleanup.
 */
async function armCaptureMoments(
  page: Page,
  clip: Awaited<ReturnType<typeof prepareShot>>,
  targets: readonly CaptureTarget[],
  options: CaptureOptions = {},
) {
  const maxStepMs = options.maxStepMs ?? 60;
  const defaultTimeoutMs = options.timeoutMs ?? 12_000;
  const settleMode = options.settleMode ?? 'none';
  await page.evaluate(({ clip, targets, maxStepMs, settleMode }) => {
    const win = window as unknown as Exposed & { __capture?: CaptureHandle };
    win.__capture?.stop();
    const pending = [...targets];
    const canvases: Record<string, HTMLCanvasElement> = {};
    const captured: Record<string, CapturedMomentMeta> = {};
    const seenEffects: Record<string, number> = {};
    let maxNight: number | null = null, frames = 0, active = true, restored = false;
    let sawActivity = false, idleAfterActivity = 0;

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
      return isSkipBusy() || frame.effects.some(effect => effect.kind !== 'tap') || frame.poses.length > 0 || frame.night !== undefined;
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
          maxNight,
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
      if (frame.night !== undefined) maxNight = Math.max(maxNight ?? -1, frame.night);
      for (let i = pending.length - 1; i >= 0; i--) {
        const { moment, name } = pending[i]!;
        let matched: CapturedMomentMeta | null = null;
        if ('effect' in moment) {
          const hit = frame.effects.find(effect => effect.kind === moment.effect && effect.progress >= moment.progress);
          if (hit) matched = { frame: frames, progress: hit.progress };
        } else if (frame.night !== undefined && frame.night >= moment.night) {
          matched = { frame: frames, night: frame.night };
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
      const frame = win.__main.developerAdapter.getPresentation().frame;
      const busyNow = isSkipBusy();
      const nonTapEffects = frame.effects.some(effect => effect.kind !== 'tap');
      const activeNow = hasPresentationActivity();
      wasPacing = activeNow;
      if (settleMode !== 'none') {
        const running = settleMode === 'busy' ? busyNow : settleMode === 'effect' ? nonTapEffects : frame.night !== undefined;
        const settled = settleMode === 'busy' ? !activeNow : settleMode === 'effect' ? !nonTapEffects && frame.poses.length === 0 : frame.night === undefined && !busyNow;
        if (running) { sawActivity = true; idleAfterActivity = 0; }
        else if (sawActivity && settled) {
          idleAfterActivity++;
          if (idleAfterActivity >= 6) {
            handle.failed = 'presentation settled before capturing all moments';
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

test('V8: founding a city pulses on its tile in the owner colour; the pulse does not hold the event queue', async ({ page }) => {
  const fixture = foundFixture();
  await importSave(page, fixture.save);
  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await focusOn(page, fixture.position, 6);
  // At the centre a zero-distance drag can select the settler's escort.
  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await expect(page.locator('#found-city')).toBeEnabled();
  const clip = await prepareShot(page, fixture.position);
  const frames = await sampleFrames(page, 60);
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [{ moment: { effect: 'pulse', progress: .3 }, name: 'v8-city-founded' }],
    { maxStepMs: 60, timeoutMs: 10_000, settleMode: 'effect' },
  );
  await page.locator('#found-city').click();
  await finishCapture();
  await idle(page);
  const sampled = await frames();
  const pulsing = sampled.filter(sample => sample.frame.effects.some(effect => effect.kind === 'pulse' && effect.label === '建城'));
  expect(pulsing.length).toBeGreaterThan(0);
  expect(pulsing.flatMap(sample => sample.frame.effects).find(effect => effect.label === '建城')!.color!.toLowerCase()).toBe('#3ba68a');
  // Non-blocking: the panels come back (skip disabled, controls enabled) while the pulse is still playing.
  expect(pulsing.some(sample => sample.skipDisabled)).toBe(true);
  expect((await presented(page)).filter(event => event.type === 'CityFounded').at(-1)!.animated).toBe(true);
  // The camera never moves for a pulse.
  expect(new Set(sampled.map(sample => sample.camera)).size).toBe(1);
});

test('V9: an era form plays its own effect on the unit with the form-change cue; the four forms side by side', async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = formFixture();
  await importSave(page, fixture.save);
  await spyAudio(page);
  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await focusOn(page, fixture.position, 6);
  const clip = await prepareShot(page, fixture.position);
  const frames = await sampleFrames(page, 70);
  const form = { MegaEvolve: 'mega', Dynamax: 'dynamax', PrimeZMove: 'zMove', Terastallize: 'tera' }[fixture.action];
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [{ moment: { effect: 'form', progress: .35 }, name: `v9-form-${form}-live` }],
    { maxStepMs: 60, timeoutMs: 30_000, settleMode: 'busy' },
  );
  await page.locator(`button[data-era-action*='"${fixture.action}"']`).click();
  await finishCapture();
  await idle(page);
  const sampled = await frames();
  const effects = sampled.flatMap(sample => sample.frame.effects).filter(effect => effect.kind === 'form');
  expect(effects.length).toBeGreaterThan(0);
  expect(effects.every(effect => effect.form === form)).toBe(true);
  if (form === 'dynamax') expect(Math.max(...sampled.flatMap(sample => sample.frame.poses).map(pose => pose.scale ?? 1))).toBeGreaterThan(1.3);
  expect((await presented(page)).filter(event => event.type === 'EraAbilityUsed').at(-1)!.animated).toBe(true);
  expect((await audioLog(page)).play).toContain('formChange');
  // The whole form change stays under a second of frames.
  expect(sampled.filter(sample => sample.frame.effects.some(effect => effect.kind === 'form')).length).toBeLessThanOrEqual(Math.ceil(.9 * 60) + 6);

  // Reference shots: the real renderer drawing each form on this unit at 35 % (the review's method), on a second canvas.
  const gallery = await page.evaluate(async ({ unitId, clip }) => {
    const mainPath = '/src/browser/main.ts', renderPath = '/src/browser/render/index.ts', animPath = '/src/browser/render/animation.ts', tracksPath = '/src/browser/event-tracks.ts';
    const { camera, session } = await import(mainPath), { createMapRenderer } = await import(renderPath);
    const { formTrack, FORM_MS } = await import(animPath), { FORM_COLORS } = await import(tracksPath);
    const map = document.querySelector<HTMLCanvasElement>('#map')!, canvas = document.createElement('canvas');
    canvas.style.cssText = `position:fixed;left:0;top:0;width:${map.clientWidth}px;height:${map.clientHeight}px;visibility:hidden`;
    document.body.append(canvas);
    const renderer = createMapRenderer(canvas), view = session.getView(), unit = view.units.find((item: { id: number }) => item.id === unitId);
    const shots: Record<string, string> = {};
    for (const form of ['mega', 'dynamax', 'tera', 'zMove']) {
      const frame = { poses: [], effects: [] };
      formTrack(`gallery:${form}`, unit, form, form === 'tera' ? '#6FA5EE' : FORM_COLORS[form]).sample(FORM_MS * .35, { unitPosition: () => unit.position }, frame);
      renderer.render({ view, camera, animation: frame, selected: null });
      const ratio = canvas.width / canvas.clientWidth, crop = document.createElement('canvas');
      crop.width = Math.round(clip.width * ratio); crop.height = Math.round(clip.height * ratio);
      crop.getContext('2d')!.drawImage(canvas, clip.x * ratio, clip.y * ratio, clip.width * ratio, clip.height * ratio, 0, 0, crop.width, crop.height);
      shots[form] = crop.toDataURL('image/png');
    }
    canvas.remove();
    return shots;
  }, { unitId: fixture.unitId, clip });
  for (const [form, data] of Object.entries(gallery)) writeFileSync(`${shots}/v9-form-${form}.png`, Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'));
});

test('V10: an own wonder off screen — the camera glides to the city, the gold pillar rises with the horn, then the card; closing it restores the view', async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = wonderFixture();
  await importSave(page, fixture.save);
  await spyAudio(page);
  // Half a map away from the wonder's city (real drag): the city is off screen. The span is measured at the zoom the drag happens
  // at (a load now frames the explored land, so the starting zoom can be the wrap floor where half a span is half the canvas).
  await focusOn(page, fixture.city, 4);
  const span = (await screenOf(page, fixture.city)).span;
  await focusOn(page, fixture.city, 0, -Math.min(span / 2, 900));
  const city = await screenOf(page, fixture.city);
  expect(city.x < -city.radius || city.x > city.width + city.radius || city.y < -city.radius || city.y > city.height + city.radius, 'the city starts off screen').toBe(true);
  const home = await cameraNow(page);
  await page.evaluate(async () => { const path = '/src/browser/main.ts'; (window as unknown as { __main: unknown }).__main = await import(path); });
  const frames = await sampleFrames(page, 3600);
  // The shot is taken at the city once the camera has arrived (crop centred on the screen middle).
  const box = (await page.locator('#map').boundingBox())!;
  const finishCapture = await armCaptureMoments(
    page,
    { x: box.width / 2 - 260, y: box.height / 2 - 240, width: 520, height: 360 },
    [{ moment: { effect: 'pillar', progress: .3 }, name: 'v10-wonder-pillar' }],
    { maxStepMs: 80, timeoutMs: 45_000, settleMode: 'busy' },
  );
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await finishCapture();
  await expect(page.locator('#legend-arrival-root .legend-arrival')).toBeVisible({ timeout: 60_000 });
  const sampled = await frames();
  const firstPillar = sampled.findIndex(sample => sample.frame.effects.some(effect => effect.kind === 'pillar'));
  expect(firstPillar).toBeGreaterThan(0);
  // The camera moved before the pillar and held still while it played.
  const cameras = sampled.map(sample => sample.camera);
  expect(cameras.slice(0, firstPillar).some(camera => camera !== home)).toBe(true);
  const lastPillar = sampled.length - 1 - [...sampled].reverse().findIndex(sample => sample.frame.effects.some(effect => effect.kind === 'pillar'));
  expect(new Set(cameras.slice(firstPillar, lastPillar + 1)).size).toBe(1);
  const there = await screenOf(page, fixture.city);
  expect(Math.abs(there.x - there.width / 2)).toBeLessThan(4);
  expect(Math.abs(there.y - there.height / 2)).toBeLessThan(4);
  // The pan is quick (400 ms) and the pillar under a second.
  expect(sampled.filter(sample => sample.frame.effects.some(effect => effect.kind === 'pillar')).length).toBeLessThanOrEqual(Math.ceil(.8 * 60) + 6);
  // One horn, with the pillar; the card comes after the pillar.
  expect((await audioLog(page)).play.filter(id => id === 'wonder').length).toBe(1);
  // This wonder finishes on an era boundary. Dismiss the review above its card.
  await page.locator('#era-review-close').click();
  // Closing the card puts the player's view back.
  await page.locator('#legend-arrival-close').click();
  await expect.poll(() => cameraNow(page)).toBe(home);

  // The same turn also contains three hits on two defenders. Reduced motion may
  // locate each defender once, without a tween, flash or extra pan for the wonder.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await importSave(page, fixture.save);
  await spyAudio(page);
  await focusOn(page, fixture.city, 4, -Math.min(span / 2, 900));
  const still = await cameraNow(page);
  const calmFrames = await sampleFrames(page, 600);
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect(page.locator('#legend-arrival-root .legend-arrival')).toBeVisible({ timeout: 60_000 });
  const calm = await calmFrames();
  const changes = calm.filter((sample, i) => sample.camera !== (i ? calm[i - 1].camera : still));
  expect(changes).toHaveLength(2);
  for (const sample of changes) expect(sample.frame.effects).toContainEqual(expect.objectContaining({ label: '受击', progress: .5 }));
  expect(calm.flatMap(sample => sample.frame.effects).some(effect => effect.kind === 'impact')).toBe(false);
  expect((await audioLog(page)).play).toContain('wonder');
});

test('V11: the first night fades in over about a second, drawn as one overlay per frame; reduced motion switches at once', async ({ page }) => {
  const fixture = nightFixture();
  await spyNight(page);
  // Counts the flat pixel map's night overlay fill (the painted map has its own night layer): pixel theme.
  await importSave(page, fixture.save, '&theme=pixel');
  await page.locator('#fit').click();
  const clip = await prepareShot(page, { q: 12, r: 8 });
  const frames = await sampleFrames(page, 150);
  const finishCapture = await armCaptureMoments(
    page,
    clip,
    [{ moment: { night: .45 }, name: 'v11-night-fade' }],
    { maxStepMs: 60, timeoutMs: 12_000, settleMode: 'night' },
  );
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await finishCapture();
  await idle(page);
  await page.waitForFunction(() => (window as unknown as { __frames: unknown[] }).__frames.length >= 150, undefined, { timeout: 30_000 });
  const sampled = await frames();
  const levels = sampled.map(sample => sample.frame.night).filter((level): level is number => level !== undefined);
  expect(levels.filter(level => level > .05 && level < .95).length).toBeGreaterThan(3);
  expect(levels).toEqual([...levels].sort((a, b) => a - b));
  // One night overlay per frame at most (never one per wrapped map copy).
  expect(Math.max(...sampled.map(sample => sample.nightRects))).toBe(1);
  expect(await page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).session.getView().expansion.eraAbilities.night; })).toBe(true);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await importSave(page, fixture.save);
  const calm = await sampleFrames(page, 90);
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await idle(page);
  expect((await calm()).every(sample => sample.frame.night === undefined)).toBe(true);
});

test('A3: an AI attack on our city raises the war music to its top layer; the layers ramp on the playing song', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = aiCaptureFixture();
  await importSave(page, fixture.save);
  await spyAudio(page);
  await endTurn(page);
  const log = await audioLog(page);
  expect(log.mood.at(-1)).toBe('war');
  // One of our cities was attacked (and taken): intensity 3, held through our turn.
  const live = await diagnostics(page);
  expect(live.state).toBe('running');
  expect(live.mood).toBe('war');
  expect(live.intensity).toBe(3);
  const layers = await page.evaluate(async () => { const path = '/src/browser/audio/index.ts'; return (await import(path)).MUSIC_LAYERS.war[3]; });
  expect(live.layers).toEqual(layers);
  // A quiet turn cycle afterwards steps the music down by one layer, not straight to silence.
  await endTurn(page);
  const after = await audioLog(page);
  const next = after.intensity.slice(log.intensity.length);
  if (next.length) expect(Math.min(...next)).toBeGreaterThanOrEqual(1);
});

test('A5: the map-table theme plays from the first gesture through the opening round and on the menu; the game ends on the defeat or victory theme', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/?seed=1');
  await expect(page.locator('#end-turn')).toBeEnabled();
  // Nothing plays before the first gesture.
  const locked = await diagnostics(page);
  expect(locked.state).toBe('locked');
  expect(locked.players).toBe(0);
  await spyAudio(page);
  const box = (await page.locator('#map').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(async () => (await diagnostics(page)).mood).toBe('menu');
  expect((await diagnostics(page)).players).toBeGreaterThan(0);
  await page.locator('[data-open-screen="menu"]').click();
  expect((await diagnostics(page)).mood).toBe('menu');
  await page.locator('#screen-menu .screen-close').click();
  await endTurn(page);
  await expect.poll(async () => (await diagnostics(page)).mood).toBe('peace');
  // Opening the menu (new game, leader choice) brings the theme back; closing it returns to the game's music.
  await page.locator('[data-open-screen="menu"]').click();
  await expect.poll(async () => (await diagnostics(page)).mood).toBe('menu');
  await page.locator('#screen-menu .screen-close').click();
  await expect.poll(async () => (await diagnostics(page)).mood).toBe('peace');

  const fixture = endingFixture();
  await importSave(page, fixture.save);
  await spyAudio(page);
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect(page.locator('#end-turn')).toContainText('对局已结束', { timeout: 60_000 });
  await idle(page);
  const theme = fixture.won ? 'victory' : 'defeat';
  await expect.poll(async () => (await diagnostics(page)).mood).toBe(theme);
  const log = await audioLog(page);
  expect(log.mood).toContain(theme);
  // The theme starts with the presented end of the game, after the final battle's sounds.
  expect(log.play.lastIndexOf('hit')).toBeLessThan(log.play.indexOf(theme));
  expect(log.play).toContain(theme);
});
