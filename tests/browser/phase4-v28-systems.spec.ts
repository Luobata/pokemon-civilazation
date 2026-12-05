// docs/design/art-gameplay-next.md phase 4 (G5, v28): Named Great People UI with procedural 绘卷 cards,
// 3-tier painted nest art, and v28 handbook chapters (v27 keeps legacy phantom card).
import { expect, test } from '@playwright/test';
import { serializeSave } from '../../src/app/save.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { contentFor } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import type { Command, GameSetup } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { openScreen } from './ui.ts';

function v28ReadySave(): string {
  const setup: GameSetup = {
    seed: 4242, width: 24, height: 16, expansionVersion: 1, multiplayer: true,
    eraProgression: 'simple-v1', gameplayVersion: 28, disasters: 'off',
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
    ],
  };
  const content = contentFor(setup);
  let state = createGame(setup, content);
  const commands: Command[] = [];
  for (let r = 0; r < 40; r++) {
    for (let t = 0; t < 2; t++) {
      const command: Command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } };
      const res = step(state, command, content);
      if (!res.ok) throw new Error(res.reason);
      state = res.state;
      commands.push(command);
    }
  }
  const log: CommandLog = { version: 1, ...gameVersions(state.setup), contentVersion: state.contentVersion, setup: state.setup, commands };
  return serializeSave(state, log);
}

test('phase 4: v28 shows Named Great People pool with 5 illustrated cards, recruit & activate work; v27 keeps legacy phantoms', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  // 1. v27 keeps legacy phantom card (no Great People pool)
  await page.goto('/?seed=32&gameplay=27&size=24x16');
  await page.locator('#animate').uncheck();
  await openScreen(page, 'world');
  await expect(page.locator('#expansion-panel [data-system="s23-faith"]')).toHaveCount(1);
  await expect(page.locator('#expansion-panel [data-system="s23-great-people"]')).toHaveCount(0);

  // 2. v28 imported real 40-round game shows Named Great People competitive pool with 5 original 绘卷 character cards
  await page.goto('/?seed=32&gameplay=28&size=24x16');
  await page.locator('#import-save').setInputFiles({ name: 'v28-p4.json', mimeType: 'application/json', buffer: Buffer.from(v28ReadySave()) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await page.locator('#animate').uncheck();

  await openScreen(page, 'world');
  const gpSection = page.locator('#expansion-panel [data-system="s23-great-people"]');
  await expect(gpSection).toHaveCount(1);
  await gpSection.locator('> summary').click();
  const cards = page.locator('#great-people-grid .gp-card');
  await expect(cards).toHaveCount(5);
  const firstArt = await cards.first().locator('.gp-art img').getAttribute('src');
  expect(firstArt).toMatch(/^data:image\//);

  const merchantCard = page.locator('.gp-card[data-gp-category="merchant"]');
  await expect(merchantCard).toHaveClass(/is-ready/);
  const firstMerchantName = (await merchantCard.locator('.gp-head strong').textContent())?.trim() ?? '';
  expect(firstMerchantName.length).toBeGreaterThan(0);

  // Recruit merchant -> appears in owned section & next merchant enters the pool
  await merchantCard.locator('button', { hasText: `招募 ${firstMerchantName}` }).click();
  await expect(page.locator('.gp-card.is-owned')).toHaveCount(1);
  await expect(merchantCard.locator('.gp-head strong')).not.toHaveText(firstMerchantName);

  // Activate owned merchant -> moves to Hall of Fame
  await page.locator('.gp-card.is-owned button').click();
  await expect(page.locator('.gp-card.is-owned')).toHaveCount(0);
  await expect(page.locator('.gp-hall')).toContainText(firstMerchantName);

  // 3. Painted nest art produces 3 visually distinct canvases across tier 1 / 2 / 3
  const nestDiff = await page.evaluate(async () => {
    const { nestArt } = await import('/src/browser/render/painted/works.ts' as string);
    const a = nestArt(1, 56, 0.88).canvas.toDataURL();
    const b = nestArt(2, 56, 0.88).canvas.toDataURL();
    const c = nestArt(3, 56, 0.88).canvas.toDataURL();
    return { distinct: new Set([a, b, c]).size, nonEmpty: a.length > 500 && b.length > 500 && c.length > 500 };
  });
  expect(nestDiff).toEqual({ distinct: 3, nonEmpty: true });

  // 4. Guide has both v28 chapters
  await page.goto('/guide.html');
  await expect(page.locator('#v28-nests')).toContainText('蔓延棘巢');
  await expect(page.locator('#v28-great-people')).toContainText('具名伟人竞争池');

  expect(errors).toEqual([]);
});
