import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { verifyImportedReplay } from './fixtures/reachable.ts';
import { generateRealGame, realGameLog, realGameSave } from './fixtures/real-game.ts';
import type { Command } from '../../src/core/model.ts';
import type { GameSession as BrowserSession } from '../../src/app/session.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { createGame } from '../../src/core/game.ts';
import { contentFor } from '../../src/content/units.ts';
import { serializeSave } from '../../src/app/save.ts';
import { openScreen, closeScreen, startNewGame, stopAnimation } from './ui.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const screenshots = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';
const acceptance = process.env.M6_UI_REPORT_DIR ?? screenshots;

test('default seed 10: the human loses the capital and the same commands replay to the identical defeat', async ({ page }) => {
  test.setTimeout(120_000);
  const game = generateRealGame({ seed: 10, width: 24, height: 16, personalities: ['conservative', 'aggressive'], leaderIds: ['oak', 'lance'] });
  expect(game.finalState.setup.gameplayVersion).toBe(30);
  expect(game.invalid).toBe(0);
  expect(game.finalState.round).toBe(54);
  expect(game.finalState.commandSeq).toBe(685);
  expect(game.finalState.outcome?.kind).toBe('playerDefeat');
  expect(game.finalState.players[0].eliminated).toBe(true);
  const capital = game.finalState.players[0].headquartersCityId;
  expect(game.finalState.cities[capital].ownerId).not.toBe(0);
  const saved = realGameSave(game);
  await page.goto('/?seed=10&size=24x16');
  await page.locator('#import-save').setInputFiles({ name: 'v30-seed-10.json', mimeType: 'application/json', buffer: Buffer.from(saved) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await verifyImportedReplay(page, saved);
  await expect(page.locator('#gameover-dialog')).toBeVisible();
  await expect(page.locator('#outcome-title')).toHaveText('失败出局');
  await expect(page.locator('#end-turn')).toBeDisabled();
});

for (const version of [29, 30] as const) test(`v${version} complete small-map game with milestone screenshots and identical command replay`, async ({ page }) => {
  test.setTimeout(180_000);
  await mkdir(screenshots, { recursive: true });
  await mkdir(acceptance, { recursive: true });
  // Seed 10 remains the historical score and default defeat regression.
  // The current score fixture uses the leader assigned by the actual menu for seed 5.
  const game = generateRealGame({ width: 24, height: 16, roundLimit: 100, personalities: ['conservative', 'aggressive'],
    seed: version === 29 ? 10 : 5, leaderIds: ['oak', version === 29 ? 'lance' : 'giovanni'],
    ...(version === 29 ? { gameplayVersion: 29 as const } : {}) });
  expect(game.finalState.setup.gameplayVersion).toBe(version);
  expect(game.finalState.round).toBe(100);
  expect(game.finalState.outcome?.round).toBe(100);
  expect(game.rejections).toEqual([]);
  if (version === 30) {
    expect(game.milestones).toEqual({ battle: 7, city: 41, capture: 64, war: 388, peace: 476, outcome: 2414 });
    expect(game.commands.filter(c => c.action.type === 'MakePeace')).toHaveLength(14);
    const replies = game.commands.filter(c => c.action.type === 'RespondPeace');
    expect(replies).toHaveLength(14);
    expect(replies.every(c => c.action.type === 'RespondPeace' && !c.action.accept)).toBe(true);
    expect(sha(canonicalSerialize(game.commands))).toBe('da39d669f8417bfa79386f1aab33f636c1bd3af92b68b07b070f8950e0a77d38');
    expect(sha(canonicalSerialize(game.finalState))).toBe('28c1fec595043f45e4de80a87aa7e54d272b85f41f05044283c47cc672df84d3');
  }
  const prefix = version === 29 ? 'm6ui-v29' : 'm6ui';
  expect(game.finalState.outcome?.kind).toBe('score');
  expect(game.invalid).toBe(0);
  for (const milestone of ['city', 'battle', 'capture', 'war', 'peace', 'outcome']) expect(game.milestones[milestone]).not.toBeUndefined();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(version === 29 ? '/?seed=10&gameplay=29' : '/?seed=5');
  await openScreen(page, 'menu');
  await expect(page.locator('#gameplay-version')).toHaveValue(String(version));
  await page.locator('input[name="leader"][value="oak"]').check();
  for (const [id, value] of Object.entries({
    starter: 'bulbasaur', 'map-size': '24x16', 'round-limit': '100', 'ai-count': '1',
    'ai-personality': 'aggressive', 'era-progression': 'simple-v1', 'vision-occlusion': 'off',
  })) {
    await openScreen(page, 'menu');
    await page.locator('#' + id).selectOption(value);
    await expect(page.locator('#' + id)).toHaveValue(value);
  }
  await startNewGame(page);
  if (version === 29) {
    // Only this historical fixture predates the menu's deterministic opponent choice.
    const opening = serializeSave(createGame(game.finalState.setup, contentFor(game.finalState.setup)), realGameLog(game, []));
    await page.locator('#import-save').setInputFiles({ name: 'classic-opening.json', mimeType: 'application/json', buffer: Buffer.from(opening) });
    await expect(page.locator('#action-notice')).toContainText('读档完成');
  }
  const initial = await page.evaluate(async () => {
    const path = '/src/browser/main.ts';
    const { developerAdapter, session }: typeof import('../../src/browser/main.ts') = await import(path);
    return { state: developerAdapter.getState(), log: developerAdapter.exportLog(), dex: session.getView().regionalDex };
  });
  await writeFile(acceptance + '/' + prefix + '-opening.canonical', canonicalSerialize(initial.state));
  await writeFile(acceptance + '/' + prefix + '-opening.json', JSON.stringify({ log: initial.log, dex: initial.dex }));
  expect(initial.log).toEqual({ ...realGameLog(game, []), aiRejectedCitySites: [] });
  expect(initial.state.commandSeq).toBe(0);
  expect(initial.state.setup).toEqual(game.finalState.setup);
  const openingHash = sha(canonicalSerialize(initial.state));
  const dexHash = sha(canonicalSerialize(initial.dex!));
  if (version === 30) {
    expect(new URL(page.url()).searchParams.has('gameplay')).toBe(false);
    expect(initial.state.setup.players.map(p => p.leaderId)).toEqual(['oak', 'giovanni']);
    expect(openingHash).toBe('925c4e6e4b8fb6e082d5d7b6fdd7e1146e8b1a4b029c4e0dad1fb078eb107553');
    expect(dexHash).toBe('64f20172fc59a65eed4129c7f8a09003c89f13dabaaf08283e18b8fbf17567a5');
  }
  await stopAnimation(page);
  await expect(page.locator('#animate')).not.toBeChecked();
  // Compare every complete prefix in Chromium. Only the human actions go to issue().
  const advance = await page.evaluateHandle(async text => {
    const mainPath = '/src/browser/main.ts', sessionPath = '/src/app/session.ts', snapshotPath = '/src/core/snapshot.ts';
    const { session, developerAdapter }: typeof import('../../src/browser/main.ts') = await import(mainPath);
    const { GameSession }: typeof import('../../src/app/session.ts') = await import(sessionPath);
    const { canonicalSerialize }: typeof import('../../src/core/snapshot.ts') = await import(snapshotPath);
    // Observe the live session's rejection journal. Restore exportLog before issuing any action.
    const original = GameSession.prototype.exportLog;
    let readJournal!: () => Pick<BrowserSession, 'lastRejected' | 'aiInvalidCommands'>;
    try {
      GameSession.prototype.exportLog = function () {
        readJournal = () => ({ lastRejected: this.lastRejected, aiInvalidCommands: this.aiInvalidCommands });
        return original.call(this);
      };
      developerAdapter.exportLog();
    } finally { GameSession.prototype.exportLog = original; }
    if (typeof readJournal !== 'function') throw new Error('Missing live rejection observer');
    const initialJournal = readJournal();
    if (initialJournal.lastRejected || initialJournal.aiInvalidCommands.length) throw new Error('Unexpected initial rejection journal');
    const expected: Command[] = JSON.parse(text);
    const serialized = expected.map(c => canonicalSerialize(c));
    let next = 0;
    return (through: number) => {
      const checked: number[][] = [];
      // Schedule the normal animation-off drain before this synchronous burst. No background click after showModal.
      const animation = document.querySelector<HTMLInputElement>('#animate')!;
      if (animation.checked) throw new Error('Animations unexpectedly enabled');
      animation.dispatchEvent(new Event('change'));
      while (next <= through) {
        const start = next, cmd = expected[start];
        if (cmd.actorId !== 0 || cmd.expectedSeq !== start) throw new Error('Unexpected human turn at ' + start);
        const result = session.issue(structuredClone(cmd.action));
        const log = developerAdapter.exportLog();
        const live = readJournal();
        if (result.ok !== true || Object.keys(result).length !== 1 || live.lastRejected || live.aiInvalidCommands.length || log.aiRejectedCitySites?.length !== 0) {
          throw new Error(JSON.stringify({ start, result, last: live.lastRejected, invalid: live.aiInvalidCommands, sites: log.aiRejectedCitySites }));
        }
        next = log.commands.length;
        if (next <= start || next > expected.length || (next < expected.length && expected[next].actorId !== 0)) {
          throw new Error('Unexpected command range ' + start + '..' + next);
        }
        for (let i = 0; i < next; i++) {
          if (canonicalSerialize(log.commands[i]) !== serialized[i]) throw new Error('Prefix divergence at ' + i + ' after ' + start);
        }
        checked.push([start, next]);
      }
      return checked;
    };
  }, JSON.stringify(game.commands));
  const prefixes: number[][] = [];
  const taken = new Set<string>();
  const visualChecks: unknown[] = [];
  let sawBattleActivity = false;
  async function capture(name: string) {
    if (taken.has(name)) return;
    taken.add(name);
    if (name === 'opening') await page.locator('#fit').click();
    if (name === 'outcome') await expect(page.locator('#gameover-dialog')).toBeVisible();
    await page.screenshot({ path: `${screenshots}/${prefix}-${name}.png`, fullPage: true });
    await page.screenshot({ path: `${acceptance}/${prefix}-${name}.png`, fullPage: true });
    const activity = await page.locator('#activity-list').innerText();
    sawBattleActivity ||= activity.includes('攻击了');
    expect(activity).not.toContain('文明 27');
    expect(activity).not.toContain('文明 32');
    const check = await page.evaluate(() => ({
      activityCount: document.querySelectorAll('#activity-list li:not(.activity-round)').length,
      legend: document.querySelector('.legend-arrival-card h2')?.textContent ?? null,
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      outcomeOpen: document.querySelector<HTMLDialogElement>('#gameover-dialog')!.open,
      endTurnDisabled: document.querySelector<HTMLButtonElement>('#end-turn')!.disabled,
      newGameDisabled: document.querySelector<HTMLButtonElement>('#new-game')!.disabled,
    }));
    visualChecks.push({ name, ...check, activity });
    await writeFile(acceptance + '/' + prefix + '-visual.json', JSON.stringify(visualChecks));
    expect(check.documentWidth).toBeLessThanOrEqual(check.viewportWidth);
    expect(check.activityCount).toBeLessThanOrEqual(40);
    if (version === 30 && name === 'battle') {
      await openScreen(page, 'log');
      const attack = page.locator('#activity-list li').filter({ hasText: '攻击了' }).first();
      await attack.scrollIntoViewIfNeeded();
      await expect(attack).toBeVisible();
      await expect(attack).toBeInViewport();
      await page.screenshot({ path: screenshots + '/m6ui-battle-activity.png', fullPage: true });
      await closeScreen(page);
    }
  }

  await capture('opening');
  for (const [name, milestone] of Object.entries(game.milestones).sort((a, b) => a[1] - b[1])) {
    const ranges = await advance.evaluate((issueThrough, end) => issueThrough(end), milestone);
    prefixes.push(...ranges);
    await writeFile(acceptance + '/' + prefix + '-prefixes.json', JSON.stringify(prefixes));
    await expect(page.locator('#sequence')).toHaveAttribute('max', String(prefixes.at(-1)![1]));
    await capture(name);
  }
  await advance.dispose();
  expect(taken.size).toBe(7);
  expect(prefixes.map(([i]) => i)).toEqual(game.commands.filter(c => c.actorId === 0).map(c => c.expectedSeq));
  expect(prefixes.at(-1)![1]).toBe(game.commands.length);
  await expect(page.locator('#gameover-dialog')).toBeVisible();
  await expect(page.locator('#outcome-ranking')).toContainText('×80');
  await expect(page.locator('#end-turn')).toBeDisabled();
  await expect(page.locator('#new-game')).toBeEnabled();
  // The 40-entry log can legitimately evict earlier battles before round 100.
  expect(sawBattleActivity).toBe(true);
  await expect(page.locator('#activity-list')).not.toContainText('文明 27');
  await expect(page.locator('#activity-list')).not.toContainText('文明 32');
  const dialog = page.locator('#gameover-dialog');
  await expect(dialog.locator('#outcome-title')).toHaveText('轮上限计分');
  if (version === 30) {
    expect([prefixes.length, game.commands.length - prefixes.length]).toEqual([1033, 1382]);
    await expect(dialog.locator('#outcome-summary')).toHaveText('获胜：文明 1 · 第 100 轮');
    await expect(dialog.locator('#outcome-ranking tr td:nth-child(3)')).toHaveText(['1535', '1220']);
    await expect(dialog.locator('#outcome-ranking tr td:nth-child(4)')).toHaveText(['3×80', '3×80']);
    await expect(page.locator('#legend-arrival-root .legend-arrival')).toHaveCount(1);
  }
  for (const id of ['gameover-close', 'gameover-new']) {
    const button = dialog.locator('#' + id);
    await expect(button).toBeEnabled();
    await button.click({ trial: true });
    expect(await button.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.closest('dialog')?.matches(':modal') && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
  }
  const saved = await page.evaluate(async () => {
    const path = '/src/browser/main.ts';
    return (await import(path)).developerAdapter.save() as string;
  });
  const { log: finalLog, state } = JSON.parse(saved) as import('../../src/app/save.ts').SaveFile;
  await writeFile(acceptance + '/' + prefix + '-browser-log.json', JSON.stringify(finalLog));
  await writeFile(acceptance + '/' + prefix + '-final.canonical', canonicalSerialize(state));
  expect(finalLog.commands).toEqual(game.commands);
  expect(finalLog).toEqual({ ...realGameLog(game), aiRejectedCitySites: [] });
  expect(canonicalSerialize(state)).toBe(canonicalSerialize(game.finalState));
  const logHash = sha(canonicalSerialize(finalLog)), endHash = sha(canonicalSerialize(state));
  if (version === 30) expect(logHash).toBe('77fd9a0811b15b9f4d1c8b285358d602834a6f30c19d9946a65dadb2b6874aa3');
  expect(errors).toEqual([]);
  await verifyImportedReplay(page, realGameSave(game));
  // Read back the actual browser export independently, without replacing the live game.
  const reloaded = await page.evaluate(async text => {
    const path = '/src/app/save.ts', snapshotPath = '/src/core/snapshot.ts';
    const { deserializeSave } = await import(path);
    const { canonicalSerialize } = await import(snapshotPath);
    const result = deserializeSave(text);
    return { state: canonicalSerialize(result.state) as string, log: canonicalSerialize(result.log) as string };
  }, saved);
  expect(reloaded.state).toBe(canonicalSerialize(game.finalState));
  expect(reloaded.log).toBe(canonicalSerialize(finalLog));
  expect(errors).toEqual([]);
  const uiOut = version === 29 ? `${acceptance}/m6ui-v29-results.json` : process.env.M6_UI_OUTPUT ?? 'test-results/m6-ui-results.json';
  await mkdir(dirname(uiOut), { recursive: true });
  await writeFile(uiOut, JSON.stringify({
    version, invalid: game.invalid, seed: game.setup.seed, commands: game.commands.length, round: game.finalState.round,
    outcome: game.finalState.outcome, milestones: game.milestones, openingHash, dexHash, logHash, endHash,
    setup: initial.state.setup, human: prefixes.length, computer: game.commands.length - prefixes.length,
    commandsHash: sha(canonicalSerialize(finalLog.commands)), sawBattleActivity, errors, replayAndReload: true,
    rejectedPeaceOffers: game.commands.filter(c => c.action.type === 'RespondPeace' && !c.action.accept).length,
    screenshots: [...taken].map(name => `${acceptance}/${prefix}-${name}.png`), visualChecks,
  }, null, 2));
});
