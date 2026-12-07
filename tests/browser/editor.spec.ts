import { expect, test } from '@playwright/test';
import { openScreen } from './ui.ts';

test('C4: editor is reachable from regular game menu without ?dev=1', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  await page.goto('/?seed=12345');
  await expect(page.locator('#dev-drawer')).toBeHidden();
  await openScreen(page, 'menu');
  const link = page.locator('#screen-menu .menu-links a[href="/editor.html"]');
  await expect(link).toBeVisible();
  await expect(link).toContainText('内容编辑器');
  expect(errors).toEqual([]);
});

test('C4: structured form edits species without JSON, persists draft across reload, shows diff, and maps all 6 error classes to Chinese fields', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  await page.goto('/editor.html');
  await expect(page.locator('#startup-notice')).toBeHidden();

  // Form view is default with all 7 categories visible.
  await expect(page.locator('#panel-form')).toBeVisible();
  await expect(page.locator('#panel-json')).toBeHidden();
  for (const cat of ['species', 'units', 'buildings', 'techs', 'balls', 'balance', 'terrain']) {
    await expect(page.locator(`#category-tabs [data-category="${cat}"]`)).toBeVisible();
  }

  // Case 1: Legal tweak — modify Charmander attack 39 -> 44 purely in Form View (never touching JSON).
  await page.locator('#entry-search').fill('小火龙');
  await page.locator('#entry-list [data-entry-id="charmander"]').click();
  const attackInput = page.locator('#form-root [data-field="attack"]');
  await expect(attackInput).toHaveValue('39');
  await attackInput.fill('44');
  await page.locator('#validate-content').click();
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'ok');
  await expect(page.locator('#editor-notice')).toContainText('校验通过');
  await expect(page.locator('#diff-count')).toHaveText('1');

  // Reload page: draft persists automatically in localStorage!
  await page.reload();
  await expect(page.locator('#startup-notice')).toBeHidden();
  await expect(page.locator('#editor-notice')).toContainText('已自动恢复上次草稿');
  await expect(page.locator('#diff-count')).toHaveText('1');
  await expect(page.locator('#form-root [data-field="attack"]')).toHaveValue('44');

  // Baseline Diff view shows exact field change (39 -> 44).
  await page.locator('#mode-diff').click();
  await expect(page.locator('#panel-diff')).toBeVisible();
  const diffRow = page.locator('#diff-root tr[data-diff-entry="charmander"][data-diff-field="attack"]');
  await expect(diffRow).toBeVisible();
  await expect(diffRow).toContainText('小火龙');
  await expect(diffRow).toContainText('攻击');
  await expect(diffRow.locator('.diff-before')).toHaveText('39');
  await expect(diffRow.locator('.diff-after')).toHaveText('44');

  // Jump back to form from diff row.
  await diffRow.locator('[data-diff-jump]').click();
  await expect(page.locator('#panel-form')).toBeVisible();

  // Case 2: Stat budget exceeded (44 -> 47, budget = 183 > 180) — clear Chinese field error.
  await page.locator('#form-root [data-field="attack"]').fill('47');
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('#editor-notice')).toContainText('小火龙');
  await expect(page.locator('#editor-notice')).toContainText('三围预算');
  await expect(page.locator('#editor-notice')).toContainText('183');
  await expect(page.locator('#form-root [data-field-wrap="attack"]')).toHaveClass(/has-error/);
  await expect(page.locator('#editor-error-field')).toContainText('小火龙');

  // Case 3: HP over budget (attack back to 39, maxHp -> 300, budget = 375 > 180) — Chinese error pointing to 生命.
  await page.locator('#form-root [data-field="attack"]').fill('39');
  await page.locator('#form-root [data-field="maxHp"]').fill('300');
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('#editor-notice')).toContainText('生命');
  await expect(page.locator('#editor-notice')).toContainText('375');
  await expect(page.locator('#form-root [data-field-wrap="maxHp"]')).toHaveClass(/has-error/);

  // Case 5: Power out of range (maxHp back to 100, power -> 12) — Chinese error pointing to 威力.
  await page.locator('#form-root [data-field="maxHp"]').fill('100');
  await page.locator('#form-root [data-field="power"]').fill('12');
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('#editor-notice')).toContainText('威力');
  await expect(page.locator('#editor-notice')).toContainText('10');
  await expect(page.locator('#form-root [data-field-wrap="power"]')).toHaveClass(/has-error/);

  // Reset power back to 10, then test Case 4 & Case 6 via Advanced JSON view.
  await page.locator('#form-root [data-field="power"]').fill('10');
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'ok');

  // Case 4: Adding a new species ID outside fixed IDs.
  await page.locator('#mode-json').click();
  await expect(page.locator('#panel-json')).toBeVisible();
  const baseJson = JSON.parse(await page.locator('#content-editor').inputValue());
  baseJson.species.customMon = structuredClone(baseJson.species.charmander);
  await page.locator('#content-editor').fill(JSON.stringify(baseJson));
  await page.locator('#validate-content').click();
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('#editor-notice')).toContainText('固定 ID');
  await expect(page.locator('#editor-notice')).toContainText('customMon');

  // Case 6: Truncated JSON syntax error.
  const truncated = JSON.stringify(baseJson).slice(0, 350);
  await page.locator('#content-editor').fill(truncated);
  await page.locator('#validate-content').click();
  await expect(page.locator('#editor-notice')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('#editor-notice')).toContainText('JSON 语法错误');

  // One-click baseline reset clears draft and allows one-click restore.
  await page.locator('#load-baseline').click();
  await expect(page.locator('#editor-notice')).toContainText('已载入生产内容基线');
  await expect(page.locator('#diff-count')).toHaveText('0');
  await expect(page.locator('#restore-draft')).toBeEnabled();

  // Verify non-species category form editing (terrain).
  await page.locator('#mode-form').click();
  await page.locator('#category-tabs [data-category="terrain"]').click();
  await page.locator('#entry-list [data-entry-id="grassland"]').click();
  await page.locator('#form-root [data-field="moveCost"]').fill('2');
  await expect(page.locator('#diff-count')).toHaveText('1');
  await page.locator('#validate-content').click();
  await expect(page.locator('#editor-notice')).toContainText('校验通过');

  expect(errors).toEqual([]);
});
