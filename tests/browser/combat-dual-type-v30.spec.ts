import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { GameSession } from '../../src/app/session.ts';
import { TYPE_COLORS } from '../../src/content/type-colors.ts';
import type { TypeId } from '../../src/content/species.ts';
import type { StarterId } from '../../src/content/units.ts';
import { contentFor } from '../../src/content/units.ts';
import { hexDistance, indexToHex } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, GameSetup } from '../../src/core/model.ts';
import { reachablePaths } from '../../src/core/movement.ts';
import { previewAttack } from '../../src/core/preview.ts';
import { observe } from '../../src/core/vision.ts';
import { verifyImportedReplay } from './fixtures/reachable.ts';

// W3 suggestion 4 (visual/audio presentation only, strictly v30): real replay-verified saves, real clicks,
// real Canvas 2D screenshots, and verifiable event -> VFX -> audio.play + Web Audio AudioContext records.
const shots = `${process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots'}/combat-dual-type-v30`;
mkdirSync(shots, { recursive: true });

test.describe.configure({ mode: 'serial' });
test.use({
  deviceScaleFactor: 2,
  launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] },
});

type DuelFixture = {
  save: string;
  gameplayVersion: 29 | 30;
  seed: number;
  round: number;
  unitId: number;
  targetId: number;
  attacker: Hex;
  target: Hex;
};

const fixtureCache = new Map<string, DuelFixture>();

function buildRealDuelSave(opts: {
  gameplayVersion: 29 | 30;
  starter0: StarterId;
  starter1: StarterId;
  seed: number;
  wantKo?: boolean;
}): DuelFixture {
  const key = JSON.stringify(opts);
  const cached = fixtureCache.get(key);
  if (cached) return cached;

  const setup: GameSetup = {
    seed: opts.seed,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: opts.gameplayVersion,
    multiplayer: true,
    players: [
      { id: 0, controller: 'human', starterId: opts.starter0, leaderId: 'oak' },
      { id: 1, controller: 'human', starterId: opts.starter1, leaderId: 'lance' },
    ],
  };
  const content = contentFor(setup);
  const session = new GameSession(setup, content);
  const submit = (action: Command['action']) => {
    const s = session.getState();
    return session.submit({ actorId: s.activePlayerId, expectedSeq: s.commandSeq, action });
  };
  const u0Id = Object.values(session.getState().units).find(u => u.ownerId === 0 && u.kind === 'pokemon')!.id;
  const u1Id = Object.values(session.getState().units).find(u => u.ownerId === 1 && u.kind === 'pokemon')!.id;
  let war = false;

  const checkReady = (): DuelFixture | null => {
    const st = session.getState();
    const me = st.units[u0Id];
    const foe = st.units[u1Id];
    if (!me || !foe || !isMapUnit(me) || !isMapUnit(foe) || !me.actionLeft) return null;
    const dist = hexDistance(me.position, foe.position, st.map);
    if (dist !== 2) return null;
    const preview = previewAttack(observe(st, 0, content), me.id, { kind: 'unit', id: foe.id }, content);
    if (!preview.ok) return null;
    if (opts.wantKo) {
      if (preview.knockdown !== 'guaranteed') return null;
    } else if (preview.knockdown !== 'none' || preview.counter.damage <= 0) {
      return null;
    }
    return {
      save: session.save(),
      gameplayVersion: opts.gameplayVersion,
      seed: opts.seed,
      round: st.round,
      unitId: me.id,
      targetId: foe.id,
      attacker: { ...me.position },
      target: { ...foe.position },
    };
  };

  for (let round = 0; round < 30; round++) {
    for (const seat of [0, 1] as const) {
      if (!war && seat === 0 && submit({ type: 'DeclareWar', targetPlayerId: 1 }).ok) war = true;
      const st = session.getState();
      if (st.outcome) throw new Error(`Fixture game ended early at R${st.round}`);
      const me = st.units[seat === 0 ? u0Id : u1Id];
      const foe = st.units[seat === 0 ? u1Id : u0Id];
      if (!me || !foe || !isMapUnit(me) || !isMapUnit(foe)) throw new Error(`Fixture unit lost at R${st.round}`);

      if (seat === 0 && war) {
        const ready = checkReady();
        if (ready) {
          fixtureCache.set(key, ready);
          return ready;
        }
        if (opts.wantKo && hexDistance(me.position, foe.position, st.map) === 2) {
          submit({ type: 'Attack', unitId: me.id, target: { kind: 'unit', id: foe.id } });
          submit({ type: 'EndTurn' });
          continue;
        }
      }

      if (me.actionLeft) {
        const view = observe(st, seat, content);
        const paths = reachablePaths(view, me.id, content);
        const best = Object.keys(paths).map(Number).sort((a, b) => {
          const da = hexDistance(indexToHex(a, st.map), foe.position, st.map);
          const db = hexDistance(indexToHex(b, st.map), foe.position, st.map);
          return Math.abs(da - 2) - Math.abs(db - 2) || da - db || a - b;
        })[0];
        if (best !== undefined) {
          const curDist = hexDistance(me.position, foe.position, st.map);
          const nextDist = hexDistance(indexToHex(best, st.map), foe.position, st.map);
          if (Math.abs(nextDist - 2) < Math.abs(curDist - 2)) {
            submit({ type: 'Move', unitId: me.id, to: indexToHex(best, st.map) });
          }
        }
      }

      if (seat === 0 && war) {
        const ready = checkReady();
        if (ready) {
          fixtureCache.set(key, ready);
          return ready;
        }
      }
      submit({ type: 'EndTurn' });
    }
  }
  throw new Error(`Fixture ${key} did not reach expected state`);
}

type FrameEffect = { kind: string; color?: string; typeId?: TypeId | null; text?: string; tone?: string; progress: number };
type FrameSample = { frame: { effects: FrameEffect[]; poses: { id: number; alpha?: number; grey?: boolean }[] } };
type Presented = { type: string; animated: boolean; effectiveness?: number | null; recorded?: number; attackType?: TypeId | null; counterType?: TypeId | null };
type AudioRecord = { id: string; atMs: number; sfxPlayedBefore: number; sfxPlayedAfter: number; audioState: string };

async function importAndPrepare(page: Page, fixture: DuelFixture) {
  await page.goto(`/?seed=${fixture.seed}${fixture.gameplayVersion >= 30 ? '&dev=1&gameplay=30' : ''}`);
  await page.locator('#import-save').setInputFiles({
    name: `dual-type-v${fixture.gameplayVersion}.json`,
    mimeType: 'application/json',
    buffer: Buffer.from(fixture.save),
  });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await verifyImportedReplay(page, fixture.save);
  await page.evaluate(async () => {
    const audioPath = '/src/browser/audio/index.ts';
    const { audio } = await import(audioPath);
    audio.setSettings({ muted: false, sfx: 0.7, music: 0.2 });
    audio.unlock();
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 40 && audio.diagnostics().state !== 'running'; i++) await wait(25);
    const records: AudioRecord[] = [];
    const win = window as unknown as { __audioTrace: AudioRecord[]; __audioT0: number };
    win.__audioTrace = records;
    win.__audioT0 = performance.now();
    const origPlay = audio.play.bind(audio);
    audio.play = (id: string) => {
      const before = audio.diagnostics();
      origPlay(id);
      const after = audio.diagnostics();
      records.push({
        id,
        atMs: Number((performance.now() - win.__audioT0).toFixed(1)),
        sfxPlayedBefore: before.sfxPlayed,
        sfxPlayedAfter: after.sfxPlayed,
        audioState: after.state,
      });
    };
  });
}

async function screenOf(page: Page, hex: Hex) {
  return page.evaluate(async targetHex => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera, session } = await import(mainPath), { HEX_RADIUS, tileToScreen } = await import(cameraPath);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    return { ...tileToScreen(targetHex, camera, session.getView().map, canvas.clientWidth), radius: HEX_RADIUS * camera.zoom, width: canvas.clientWidth, height: canvas.clientHeight };
  }, hex);
}

async function focusBetween(page: Page, a: Hex, b: Hex, zoom = 8) {
  await page.locator('#map').focus();
  for (let i = 0; i < zoom; i++) await page.keyboard.press('+');
  const pa = await screenOf(page, a), pb = await screenOf(page, b);
  const mid = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
  const box = (await page.locator('#map').boundingBox())!;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + (box.width / 2 - mid.x), cy + (box.height / 2 - mid.y), { steps: 10 });
  await page.mouse.up();
}

async function clickHex(page: Page, hex: Hex) {
  const p = await screenOf(page, hex), box = (await page.locator('#map').boundingBox())!;
  await page.mouse.click(box.x + p.x, box.y + p.y);
}

type CaptureTarget = {
  name: string;
  match: { effect: string; progress: number; color?: string; typeId?: TypeId; tone?: string };
};

async function armBattleCapture(page: Page, centerA: Hex, centerB: Hex, targets: readonly CaptureTarget[]) {
  const pa = await screenOf(page, centerA), pb = await screenOf(page, centerB);
  const midX = (pa.x + pb.x) / 2, midY = (pa.y + pb.y) / 2;
  const clip = {
    x: Math.max(0, Math.min(pa.width - 560, midX - 280)),
    y: Math.max(0, Math.min(pa.height - 380, midY - 190)),
    width: 560,
    height: 380,
  };
  await page.evaluate(async ({ clip, targets }) => {
    const mainPath = '/src/browser/main.ts';
    const main = await import(mainPath);
    const pending = [...targets];
    const frames: FrameSample[] = [];
    const canvases: Record<string, HTMLCanvasElement> = {};
    let active = true, restored = false, sawBusy = false, idleCount = 0;
    const origRAF = window.requestAnimationFrame;
    const nativeRAF = origRAF.bind(window);
    const nativeCAF = window.cancelAnimationFrame.bind(window);
    let watcherId = 0, lastRawNow: number | null = null, virtualNow: number | null = null, wasPacing = false;
    const maxStepMs = 20;

    const isSkipBusy = () => {
      const skip = document.querySelector<HTMLButtonElement>('#skip');
      return Boolean(skip && !skip.disabled);
    };
    const hasActivity = () => {
      const frame = main.developerAdapter.getPresentation().frame;
      return isSkipBusy() || frame.effects.some((e: FrameEffect) => e.kind !== 'tap') || frame.poses.length > 0;
    };
    const restore = () => {
      if (restored) return;
      restored = true;
      window.requestAnimationFrame = origRAF;
      if (watcherId) { nativeCAF(watcherId); watcherId = 0; }
    };
    const stepClock = (rawNow: number) => {
      if (rawNow !== lastRawNow) {
        if (virtualNow === null || lastRawNow === null || !wasPacing) virtualNow = rawNow;
        else virtualNow += Math.min(Math.max(0, rawNow - lastRawNow), maxStepMs);
        lastRawNow = rawNow;
      }
      return virtualNow!;
    };
    const inspect = () => {
      if (!active) return;
      const { frame } = main.developerAdapter.getPresentation();
      frames.push({ frame });
      for (let i = pending.length - 1; i >= 0; i--) {
        const target = pending[i]!;
        const hit = frame.effects.find((e: FrameEffect) =>
          e.kind === target.match.effect
          && e.progress >= target.match.progress
          && (!target.match.color || e.color === target.match.color)
          && (!target.match.typeId || e.typeId === target.match.typeId)
          && (!target.match.tone || e.tone === target.match.tone));
        if (!hit) continue;
        const map = document.querySelector<HTMLCanvasElement>('#map')!;
        const ratio = map.width / map.clientWidth;
        const crop = document.createElement('canvas');
        crop.width = Math.round(clip.width * ratio);
        crop.height = Math.round(clip.height * ratio);
        crop.getContext('2d')!.drawImage(map, clip.x * ratio, clip.y * ratio, clip.width * ratio, clip.height * ratio, 0, 0, crop.width, crop.height);
        canvases[target.name] = crop;
        pending.splice(i, 1);
      }
    };
    const handle = {
      done: false,
      failed: null as string | null,
      stop() { active = false; restore(); },
      result() {
        const encoded: Record<string, string> = {};
        for (const [name, canvas] of Object.entries(canvases)) encoded[name] = canvas.toDataURL('image/png');
        return { encoded, frames, missing: pending.map(t => t.name) };
      },
    };
    const watch: FrameRequestCallback = rawNow => {
      watcherId = 0;
      if (!active) return;
      stepClock(rawNow);
      inspect();
      const busyNow = isSkipBusy(), activeNow = hasActivity();
      wasPacing = activeNow;
      if (busyNow) { sawBusy = true; idleCount = 0; }
      else if (sawBusy && !activeNow) {
        idleCount++;
        if (idleCount >= 4) {
          handle.done = pending.length === 0;
          if (!handle.done) handle.failed = `settled before capturing: ${pending.map(t => t.name).join(', ')}`;
          handle.stop();
          return;
        }
      }
      if (active) watcherId = nativeRAF(watch);
    };
    (window as unknown as { __dualCap: typeof handle }).__dualCap = handle;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => nativeRAF(rawNow => {
      if (!active) { cb(rawNow); return; }
      const now = stepClock(rawNow);
      try { cb(now); } finally {
        if (active) {
          inspect();
          if (hasActivity()) wasPacing = true;
        }
      }
    });
    watcherId = nativeRAF(watch);
  }, { clip, targets });

  return async () => {
    await page.waitForFunction(() => {
      const cap = (window as unknown as { __dualCap?: { done: boolean; failed: string | null } }).__dualCap;
      return Boolean(cap && (cap.done || cap.failed));
    }, undefined, { polling: 'raf', timeout: 25_000 });
    const out = await page.evaluate(() => {
      const cap = (window as unknown as { __dualCap: { done: boolean; failed: string | null; stop(): void; result(): { encoded: Record<string, string>; frames: FrameSample[]; missing: string[] } } }).__dualCap;
      cap.stop();
      return { done: cap.done, failed: cap.failed, ...cap.result() };
    });
    expect(out.failed, `missing captures: ${out.missing.join(', ')}`).toBeNull();
    expect(out.done).toBe(true);
    for (const [name, dataUrl] of Object.entries(out.encoded)) {
      writeFileSync(`${shots}/${name}.png`, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
    }
    return out.frames;
  };
}

async function runRealAttackAndRecord(page: Page, fixture: DuelFixture, targets: readonly CaptureTarget[]) {
  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await focusBetween(page, fixture.attacker, fixture.target, 5);
  await page.locator('#attack-unit').click();
  await clickHex(page, fixture.target);
  await expect(page.locator('#combat-card')).toBeVisible();
  const combatCardText = (await page.locator('#combat-card').innerText()).trim();
  const audioBeforeIdx = await page.evaluate(() => {
    const win = window as unknown as { __audioTrace: AudioRecord[]; __audioT0: number };
    win.__audioT0 = performance.now();
    return win.__audioTrace.length;
  });
  const finishCapture = await armBattleCapture(page, fixture.attacker, fixture.target, targets);
  await clickHex(page, fixture.target);
  const frames = await finishCapture();
  await expect(page.locator('#skip')).toBeDisabled();
  const [events, audioTrace] = await page.evaluate(async idx => {
    const mainPath = '/src/browser/main.ts';
    const { developerAdapter } = await import(mainPath);
    const trace = (window as unknown as { __audioTrace: AudioRecord[] }).__audioTrace.slice(idx);
    return [developerAdapter.getPresentation().events as Presented[], trace] as const;
  }, audioBeforeIdx);
  return {
    combatCardText,
    frames,
    battleEvent: events.filter(e => e.type === 'BattleResolved').at(-1)!,
    audioTrace,
  };
}

const traceSummary: Record<string, unknown> = {};

test('v30 vs v29 same scenario: Bulbasaur ranged duel uses poison (#B979C2, attack:water) for main + counter in v30 and preserves grass (#7FCB5C, attack:grass) in v29', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(String(err)));

  // v30
  const f30 = buildRealDuelSave({ gameplayVersion: 30, starter0: 'bulbasaur', starter1: 'bulbasaur', seed: 3 });
  await importAndPrepare(page, f30);
  const r30 = await runRealAttackAndRecord(page, f30, [
    { name: 'v30-bulbasaur-main-poison-projectile', match: { effect: 'projectile', progress: 0.45, color: TYPE_COLORS.poison } },
    { name: 'v30-bulbasaur-main-poison-impact', match: { effect: 'impact', progress: 0.15, typeId: 'poison' } },
    { name: 'v30-bulbasaur-counter-poison-impact', match: { effect: 'number', progress: 0.15, tone: 'counter' } },
  ]);

  expect(r30.battleEvent).toMatchObject({ type: 'BattleResolved', animated: true, attackType: 'poison', counterType: 'poison', effectiveness: 100 });
  const effects30 = r30.frames.flatMap(f => f.frame.effects);
  const proj30 = effects30.filter(e => e.kind === 'projectile');
  const imp30 = effects30.filter(e => e.kind === 'impact');
  expect(proj30.length).toBeGreaterThan(0);
  expect(imp30.length).toBeGreaterThan(0);
  expect(proj30.every(e => e.color === TYPE_COLORS.poison)).toBe(true);
  expect(imp30.every(e => e.color === TYPE_COLORS.poison && e.typeId === 'poison')).toBe(true);
  expect(effects30.some(e => e.tone === 'weak')).toBe(false);
  const battleAudio30 = r30.audioTrace.filter(r => r.id !== 'select');
  expect(battleAudio30.map(r => r.id)).toEqual(['attack:water', 'hit', 'attack:water', 'hit']);
  expect(battleAudio30[2]!.atMs - battleAudio30[0]!.atMs).toBeGreaterThanOrEqual(60);
  expect(battleAudio30[1]!.atMs).toBeLessThanOrEqual(battleAudio30[2]!.atMs);
  expect(battleAudio30[2]!.atMs).toBeLessThanOrEqual(battleAudio30[3]!.atMs);
  for (const rec of battleAudio30) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  // v29 (legacy preserved on exact same seed/setup)
  const f29 = buildRealDuelSave({ gameplayVersion: 29, starter0: 'bulbasaur', starter1: 'bulbasaur', seed: 3 });
  await importAndPrepare(page, f29);
  const r29 = await runRealAttackAndRecord(page, f29, [
    { name: 'v29-bulbasaur-main-grass-projectile', match: { effect: 'projectile', progress: 0.45, color: TYPE_COLORS.grass } },
    { name: 'v29-bulbasaur-main-grass-impact', match: { effect: 'impact', progress: 0.15, typeId: 'grass' } },
  ]);

  expect(r29.battleEvent).toMatchObject({ type: 'BattleResolved', animated: true, attackType: 'grass', counterType: 'grass', effectiveness: 25 });
  const effects29 = r29.frames.flatMap(f => f.frame.effects);
  const proj29 = effects29.filter(e => e.kind === 'projectile');
  const imp29 = effects29.filter(e => e.kind === 'impact');
  expect(proj29.length).toBeGreaterThan(0);
  expect(imp29.length).toBeGreaterThan(0);
  expect(proj29.every(e => e.color === TYPE_COLORS.grass)).toBe(true);
  expect(imp29.every(e => e.color === TYPE_COLORS.grass && e.typeId === 'grass')).toBe(true);
  expect(effects29.some(e => e.tone === 'weak' && e.text === '效果不佳')).toBe(true);
  const battleAudio29 = r29.audioTrace.filter(r => r.id !== 'select');
  expect(battleAudio29.map(r => r.id)).toEqual(['attack:grass', 'hit', 'hit']);
  for (const rec of battleAudio29) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  traceSummary.bulbasaurDuelV30 = { battleEvent: r30.battleEvent, audioTrace: r30.audioTrace, combatCardText: r30.combatCardText };
  traceSummary.bulbasaurDuelV29 = { battleEvent: r29.battleEvent, audioTrace: r29.audioTrace, combatCardText: r29.combatCardText };
  expect(errors).toEqual([]);
});

test('v30 vs v29 counterattack type: Charmander attacks Bulbasaur — counter VFX and audio follow poison (attack:water) in v30 while v29, reduced-motion, mute and animate-off boundaries hold', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(String(err)));

  const f30 = buildRealDuelSave({ gameplayVersion: 30, starter0: 'charmander', starter1: 'bulbasaur', seed: 3 });
  await importAndPrepare(page, f30);
  const r30 = await runRealAttackAndRecord(page, f30, [
    { name: 'v30-charmander-main-fire-impact', match: { effect: 'impact', progress: 0.15, typeId: 'fire' } },
    { name: 'v30-charmander-counter-poison-impact', match: { effect: 'impact', progress: 0.15, typeId: 'poison' } },
  ]);
  expect(r30.battleEvent).toMatchObject({ attackType: 'fire', counterType: 'poison', effectiveness: 200 });
  const projColors30 = new Set(r30.frames.flatMap(f => f.frame.effects).filter(e => e.kind === 'projectile').map(e => e.color));
  expect(projColors30).toEqual(new Set([TYPE_COLORS.fire, TYPE_COLORS.poison]));
  const battleAudio30 = r30.audioTrace.filter(r => r.id !== 'select');
  expect(battleAudio30.map(r => r.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water', 'hit']);
  expect(battleAudio30[0]!.atMs).toBeLessThanOrEqual(battleAudio30[2]!.atMs);
  expect(battleAudio30[2]!.atMs).toBeLessThanOrEqual(battleAudio30[3]!.atMs);
  expect(battleAudio30[3]!.atMs).toBeLessThanOrEqual(battleAudio30[4]!.atMs);
  for (const rec of battleAudio30) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  const f29 = buildRealDuelSave({ gameplayVersion: 29, starter0: 'charmander', starter1: 'bulbasaur', seed: 3 });
  await importAndPrepare(page, f29);
  const r29 = await runRealAttackAndRecord(page, f29, [
    { name: 'v29-charmander-counter-grass-impact', match: { effect: 'impact', progress: 0.15, typeId: 'grass' } },
  ]);
  expect(r29.battleEvent).toMatchObject({ attackType: 'fire', counterType: 'grass', effectiveness: 200 });
  const projColors29 = new Set(r29.frames.flatMap(f => f.frame.effects).filter(e => e.kind === 'projectile').map(e => e.color));
  expect(projColors29).toEqual(new Set([TYPE_COLORS.fire, TYPE_COLORS.grass]));
  const battleAudio29 = r29.audioTrace.filter(r => r.id !== 'select');
  expect(battleAudio29.map(r => r.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'hit']);
  for (const rec of battleAudio29) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  // Reduced-motion boundary (v30): counterattack poison sound still fires once in order
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await importAndPrepare(page, f30);
  const r30Reduced = await runRealAttackAndRecord(page, f30, []);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const reducedAudio = r30Reduced.audioTrace.filter(r => r.id !== 'select');
  expect(reducedAudio.map(r => r.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water', 'hit']);
  for (const rec of reducedAudio) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  // Mute boundary (v30): audio.play respects muted=true so Web Audio sfxPlayed stays strictly flat
  await importAndPrepare(page, f30);
  await page.evaluate(async () => {
    const audioPath = '/src/browser/audio/index.ts';
    (await import(audioPath)).audio.setSettings({ muted: true });
  });
  const r30Muted = await runRealAttackAndRecord(page, f30, []);
  const mutedBattleAudio = r30Muted.audioTrace.filter(r => r.id !== 'select');
  expect(mutedBattleAudio.map(r => r.id)).toEqual(['attack:fire', 'superEffective', 'hit', 'attack:water', 'hit']);
  for (const rec of mutedBattleAudio) {
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore);
  }

  // Animations-off (#animate unchecked) boundary (v30): compressed single-burst cue, no duplicate counter playback
  await importAndPrepare(page, f30);
  await page.locator('#animate').uncheck();
  await page.locator('#unit-select').selectOption(String(f30.unitId));
  await focusBetween(page, f30.attacker, f30.target, 5);
  await page.locator('#attack-unit').click();
  await clickHex(page, f30.target);
  await expect(page.locator('#combat-card')).toBeVisible();
  const offIdx = await page.evaluate(() => {
    const win = window as unknown as { __audioTrace: AudioRecord[]; __audioT0: number };
    win.__audioT0 = performance.now();
    return win.__audioTrace.length;
  });
  await clickHex(page, f30.target);
  await expect(page.locator('#combat-card')).toBeHidden();
  await expect(page.locator('#action-notice')).toContainText('伤害');
  await expect(page.locator('#skip')).toBeDisabled();
  const animateOffTrace = await page.evaluate(idx => (window as unknown as { __audioTrace: AudioRecord[] }).__audioTrace.slice(idx), offIdx);
  expect(animateOffTrace.filter(r => r.id !== 'select').map(r => r.id)).toEqual(['attack:fire', 'superEffective', 'hit']);

  traceSummary.charmanderVsBulbasaurV30 = { battleEvent: r30.battleEvent, audioTrace: r30.audioTrace };
  traceSummary.charmanderVsBulbasaurV29 = { battleEvent: r29.battleEvent, audioTrace: r29.audioTrace };
  traceSummary.charmanderVsBulbasaurV30ReducedMotion = { battleEvent: r30Reduced.battleEvent, audioTrace: r30Reduced.audioTrace };
  traceSummary.charmanderVsBulbasaurV30Muted = { battleEvent: r30Muted.battleEvent, audioTrace: r30Muted.audioTrace };
  traceSummary.charmanderVsBulbasaurV30AnimateOff = { audioTrace: animateOffTrace };
  expect(errors).toEqual([]);
});

test('v30 KO & primary-dominant controls in real browser: poison KO plays attack:water + knockdown; Bulbasaur vs Squirtle keeps grass + superEffective', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(String(err)));

  // Guaranteed secondary-type KO (Bulbasaur KOs low-HP Bulbasaur)
  const fKo = buildRealDuelSave({ gameplayVersion: 30, starter0: 'bulbasaur', starter1: 'bulbasaur', seed: 1, wantKo: true });
  await importAndPrepare(page, fKo);
  const rKo = await runRealAttackAndRecord(page, fKo, [
    { name: 'v30-bulbasaur-ko-poison-impact', match: { effect: 'impact', progress: 0.15, typeId: 'poison' } },
    { name: 'v30-bulbasaur-ko-tag', match: { effect: 'number', progress: 0.15, tone: 'tag' } },
  ]);
  expect(rKo.battleEvent).toMatchObject({ attackType: 'poison', counterType: null, effectiveness: 100, recorded: 100 });
  const koAudio = rKo.audioTrace.filter(r => r.id !== 'select');
  expect(koAudio.map(r => r.id)).toEqual(['attack:water', 'knockdown']);
  expect(koAudio[0]!.atMs).toBeLessThanOrEqual(koAudio[1]!.atMs);
  for (const rec of koAudio) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  // Primary-type dominant control (Bulbasaur vs Squirtle): grass (#7FCB5C) + attack:grass + superEffective + water counter (attack:water)
  const fPrim = buildRealDuelSave({ gameplayVersion: 30, starter0: 'bulbasaur', starter1: 'squirtle', seed: 3 });
  await importAndPrepare(page, fPrim);
  const rPrim = await runRealAttackAndRecord(page, fPrim, [
    { name: 'v30-bulbasaur-primary-grass-impact', match: { effect: 'impact', progress: 0.15, typeId: 'grass' } },
  ]);
  expect(rPrim.battleEvent).toMatchObject({ attackType: 'grass', counterType: 'water', effectiveness: 200 });
  const primAudio = rPrim.audioTrace.filter(r => r.id !== 'select');
  expect(primAudio.map(r => r.id)).toEqual(['attack:grass', 'superEffective', 'hit', 'attack:water', 'hit']);
  for (const rec of primAudio) {
    expect(rec.audioState).toBe('running');
    expect(rec.sfxPlayedAfter).toBe(rec.sfxPlayedBefore + 1);
  }

  // Verify browser-side event -> battleLook -> VFX -> SoundId -> Web Audio graph for Tera KO & fog-negative cases
  const browserMatrix = await page.evaluate(async () => {
    const bpPath = '/src/browser/battle-presentation.ts';
    const sfxPath = '/src/browser/audio/sfx.ts';
    const audioPath = '/src/browser/audio/index.ts';
    const fxPath = '/src/browser/fx/battle-hit.ts';
    const colorsPath = '/src/content/type-colors.ts';
    const { battleLook } = await import(bpPath);
    const { attackSound } = await import(sfxPath);
    const { audio } = await import(audioPath);
    const { evaluateBattleHitFx, toElementType } = await import(fxPath);
    const { TYPE_COLORS: colors } = await import(colorsPath);
    const mainPath = '/src/browser/main.ts';
    const { session } = await import(mainPath);
    const baseView = session.getView();

    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const makeCase = async (
      label: string,
      opts: {
        gv: 29 | 30;
        attacker: { id: number; ownerId: number | null; kind: 'pokemon'; speciesId: string } | null;
        target: { id: number; ownerId: number | null; kind: 'pokemon'; speciesId: string } | null;
        counterDamage: number;
        ko?: { eff: number; sourceType: TypeId; targetType: TypeId };
        preTera?: [number, TypeId][];
        researched?: boolean;
      },
    ) => {
      await wait(80);
      const units = [
        ...(opts.attacker && !opts.ko ? [{ id: opts.attacker.id, ownerId: opts.attacker.ownerId, kind: 'pokemon' as const, speciesId: opts.attacker.speciesId, location: 'map' as const, position: { q: 4, r: 4 }, hp: 50, actionLeft: 1 as const, xp: 0, enraged: false, wildHome: null }] : []),
        ...(opts.target && !opts.ko ? [{ id: opts.target.id, ownerId: opts.target.ownerId, kind: 'pokemon' as const, speciesId: opts.target.speciesId, location: 'map' as const, position: { q: 5, r: 4 }, hp: 50, actionLeft: 1 as const, xp: 0, enraged: false, wildHome: null }] : []),
      ];
      const known = new Map<number, unknown>();
      if (opts.attacker) known.set(opts.attacker.id, opts.attacker);
      if (opts.target) known.set(opts.target.id, opts.target);
      const view = {
        ...baseView,
        gameplayVersion: opts.gv,
        eraProgression: 'full-v1',
        units,
        recoveringUnits: [],
        combat: {
          ...baseView.combat,
          units: Object.fromEntries(units.map((u: { id: number }) => [u.id, { typeResearch: Boolean(opts.researched) }])),
        },
        expansion: baseView.expansion ? {
          ...baseView.expansion,
          eraAbilities: baseView.expansion.eraAbilities
            ? { ...baseView.expansion.eraAbilities, units: {} }
            : { generation: 9, unlocked: ['tera'], night: false, fields: [], units: {}, own: { weatherReadyAtRound: 1, zReadyAtRound: 1, dynamaxReadyAtRound: 1, megaUnitId: null, teraUnitId: null } },
        } : undefined,
      };
      const payload = {
        type: 'BattleResolved',
        attackerId: 9001,
        target: { kind: 'unit', id: 9002 },
        positions: [{ q: 4, r: 4 }, { q: 5, r: 4 }],
        damage: 20,
        counterDamage: opts.counterDamage,
        capturedCity: false,
        knockedDownUnitIds: opts.ko ? [9002] : [],
        knockdowns: opts.ko ? [{
          source: { id: 9001, ownerId: 0, kind: 'pokemon', typeId: opts.ko.sourceType },
          target: { id: 9002, ownerId: 1, kind: 'pokemon', typeId: opts.ko.targetType },
          counter: false,
          effectiveness: opts.ko.eff,
        }] : [],
      };
      const memory = opts.preTera ? { tera: new Map(opts.preTera) } : {};
      const look = battleLook(payload, view, known, new Map(), memory);
      const chosenSound = attackSound(look.attackType);
      const counterSound = opts.gv >= 30 && opts.counterDamage > 0 && look.counterType ? attackSound(look.counterType) : null;
      const fx = evaluateBattleHitFx({ actor: { x: 10, y: 10, footY: 16, scale: 1 }, target: { x: 80, y: 10, footY: 16, scale: 1 }, elapsedMs: 60, typeId: look.attackType, effectiveness: look.effectiveness, ko: look.targetDown });
      const beforeSfx = audio.diagnostics().sfxPlayed;
      audio.play(chosenSound);
      const afterMainSfx = audio.diagnostics().sfxPlayed;
      let afterCounterSfx = afterMainSfx;
      if (counterSound) {
        await wait(80);
        audio.play(counterSound);
        afterCounterSfx = audio.diagnostics().sfxPlayed;
      }
      return {
        label,
        gv: opts.gv,
        attackType: look.attackType,
        counterType: look.counterType,
        effectiveness: look.effectiveness,
        attackColor: look.attackType ? colors[look.attackType] : null,
        counterColor: look.counterType ? colors[look.counterType] : null,
        element: toElementType(look.attackType),
        recipe: fx.recipe,
        chosenSound,
        counterSound,
        superEffective: (look.effectiveness ?? 100) > 100,
        audioState: audio.diagnostics().state,
        sfxPlayedBefore: beforeSfx,
        sfxPlayedAfter: afterMainSfx,
        sfxPlayedAfterCounter: afterCounterSfx,
      };
    };

    return [
      await makeCase('v30-tera-KO-cached', {
        gv: 30,
        attacker: { id: 9001, ownerId: 0, kind: 'pokemon', speciesId: 'piloswine' },
        target: { id: 9002, ownerId: 1, kind: 'pokemon', speciesId: 'dragonite' },
        counterDamage: 0,
        ko: { eff: 200, sourceType: 'ice', targetType: 'dragon' },
        preTera: [[9002, 'steel']],
      }),
      await makeCase('v30-tera-KO-unseen-fallback', {
        gv: 30,
        attacker: { id: 9001, ownerId: 0, kind: 'pokemon', speciesId: 'piloswine' },
        target: { id: 9002, ownerId: 1, kind: 'pokemon', speciesId: 'dragonite' },
        counterDamage: 0,
        ko: { eff: 200, sourceType: 'ice', targetType: 'dragon' },
      }),
      await makeCase('v30-unknown-fog-nonKO-counter-fallback', {
        gv: 30,
        attacker: null,
        target: null,
        counterDamage: 5,
      }),
      await makeCase('v30-immunity-bypass', {
        gv: 30,
        attacker: { id: 9001, ownerId: 0, kind: 'pokemon', speciesId: 'fearow' },
        target: { id: 9002, ownerId: 1, kind: 'pokemon', speciesId: 'gastly' },
        counterDamage: 4,
      }),
    ];
  });

  expect(browserMatrix[0]).toMatchObject({ attackType: 'ground', chosenSound: 'attack:impact', counterSound: null, superEffective: true, element: 'GROUND', recipe: 'cast_burst', audioState: 'running' });
  expect(browserMatrix[0]!.sfxPlayedAfter).toBe(browserMatrix[0]!.sfxPlayedBefore + 1);
  expect(browserMatrix[1]).toMatchObject({ attackType: 'ice', chosenSound: 'attack:water', counterSound: null, superEffective: true, element: 'ICE', recipe: 'cast_burst', audioState: 'running' });
  expect(browserMatrix[1]!.sfxPlayedAfter).toBe(browserMatrix[1]!.sfxPlayedBefore + 1);
  expect(browserMatrix[2]).toMatchObject({ attackType: null, counterType: null, chosenSound: 'attack', counterSound: null, superEffective: false, element: 'NORMAL', audioState: 'running' });
  expect(browserMatrix[2]!.sfxPlayedAfter).toBe(browserMatrix[2]!.sfxPlayedBefore + 1);
  expect(browserMatrix[2]!.sfxPlayedAfterCounter).toBe(browserMatrix[2]!.sfxPlayedAfter);
  expect(browserMatrix[3]).toMatchObject({ attackType: 'flying', counterType: 'poison', chosenSound: 'attack:grass', counterSound: 'attack:water', superEffective: false, element: 'FLYING', audioState: 'running' });
  expect(browserMatrix[3]!.sfxPlayedAfter).toBe(browserMatrix[3]!.sfxPlayedBefore + 1);
  expect(browserMatrix[3]!.sfxPlayedAfterCounter).toBe(browserMatrix[3]!.sfxPlayedAfter + 1);

  traceSummary.bulbasaurKoV30 = { battleEvent: rKo.battleEvent, audioTrace: rKo.audioTrace };
  traceSummary.bulbasaurPrimaryV30 = { battleEvent: rPrim.battleEvent, audioTrace: rPrim.audioTrace };
  traceSummary.browserMatrix = browserMatrix;
  writeFileSync(`${shots}/audio-vfx-trace.json`, JSON.stringify(traceSummary, null, 2));
  expect(errors).toEqual([]);
});
