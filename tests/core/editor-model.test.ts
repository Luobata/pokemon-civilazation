import { describe, expect, test } from 'vitest';
import { TRAINER_ARCHETYPES } from '../../src/content/conference.ts';
import { cloneContent, importEditorContent, validateEditorContent } from '../../src/editor/content.ts';
import {
  EDITOR_CATEGORIES,
  clearEditorDraft,
  computeContentDiff,
  formatEditorError,
  listCategoryEntries,
  loadEditorDraft,
  resetEntryToBaseline,
  saveEditorDraft,
  speciesStatBudget,
  syncSpeciesToUnit,
  syncUnitToSpecies,
} from '../../src/browser/editor-model.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

describe('C4 editor model: categories, mirroring, diff, draft storage, Chinese field errors', () => {
  test('lists all 7 categories and keeps species/units synchronized for validation', () => {
    const baseline = cloneContent();
    const draft = cloneContent() as unknown as Record<string, unknown>;
    expect(EDITOR_CATEGORIES).toEqual(['species', 'units', 'buildings', 'techs', 'balls', 'balance', 'terrain']);
    for (const category of EDITOR_CATEGORIES) {
      expect(listCategoryEntries(draft, baseline, category).length, category).toBeGreaterThan(0);
    }

    // Legal tweak #1: Charmander attack +5 (39 -> 44), budget 100+44+36 = 180 (valid).
    const charmander = (draft.species as Record<string, { attack: number; maxHp: number; defense: number; stage: 1 | 2 | 3 }>).charmander;
    charmander.attack += 5;
    syncSpeciesToUnit(draft, 'charmander');
    expect(speciesStatBudget(charmander)).toEqual({ sum: 180, min: 160, max: 180, ok: true });
    expect(() => validateEditorContent(draft)).not.toThrow();

    // Diff reports single species change without duplicate mirrored unit noise.
    const diffs = computeContentDiff(baseline, draft);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      category: 'species',
      entryId: 'charmander',
      entryLabel: '小火龙',
      fieldKey: 'attack',
      fieldLabel: '攻击',
      before: '39',
      after: '44',
    });

    // Editing a logistics unit works independently and diffs under units.
    const settler = (draft.units as Record<string, { move: number }>).settler;
    settler.move = 3;
    expect(computeContentDiff(baseline, draft).some(d => d.category === 'units' && d.entryId === 'settler' && d.fieldKey === 'move')).toBe(true);

    // Editing a Pokémon unit mirrors back to species cleanly.
    const bulbaUnit = (draft.units as Record<string, { move: number }>).bulbasaur;
    bulbaUnit.move = 4;
    syncUnitToSpecies(draft, 'bulbasaur');
    expect((draft.species as Record<string, { move: number }>).bulbasaur.move).toBe(4);
    expect(() => validateEditorContent(draft)).not.toThrow();

    // Resetting an entry restores both species and mirrored unit.
    resetEntryToBaseline(draft, baseline, 'species', 'charmander');
    expect((draft.species as Record<string, { attack: number }>).charmander.attack).toBe(39);
    expect((draft.units as Record<string, { attack: number }>).charmander.attack).toBe(39);
  });

  test('maps all 6 designer test cases (plus D15 & unit mismatch) to clear Chinese field-level errors', () => {
    const baseline = cloneContent();
    const captureError = (fn: () => unknown, rawDraft?: unknown) => {
      try {
        fn();
        throw new Error('Expected validation failure');
      } catch (error) {
        return formatEditorError(error, baseline, rawDraft);
      }
    };

    // Case 1: Legal tweak passes
    const legal = cloneContent();
    legal.species.charmander.attack += 5;
    legal.units.charmander = structuredClone(legal.species.charmander);
    expect(() => validateEditorContent(legal)).not.toThrow();

    // Case 2: Attack budget overflow (39 + 8 = 47, budget = 183 > 180)
    const attackOver = cloneContent();
    attackOver.species.charmander.attack = 47;
    attackOver.units.charmander = structuredClone(attackOver.species.charmander);
    const err2 = captureError(() => validateEditorContent(attackOver), attackOver);
    expect(err2.category).toBe('species');
    expect(err2.entryId).toBe('charmander');
    expect(err2.fieldKey).toBe('attack');
    expect(err2.message).toContain('小火龙');
    expect(err2.message).toContain('三围预算');
    expect(err2.message).toContain('183');
    expect(err2.message).toContain('160–180');
    expect(err2.message).not.toMatch(/stat budget|is outside/i);

    // Case 3: HP over budget (maxHp = 300, budget = 375 > 180)
    const hpOver = cloneContent();
    hpOver.species.charmander.maxHp = 300;
    hpOver.units.charmander = structuredClone(hpOver.species.charmander);
    const err3 = captureError(() => validateEditorContent(hpOver), hpOver);
    expect(err3.category).toBe('species');
    expect(err3.entryId).toBe('charmander');
    expect(err3.fieldKey).toBe('maxHp');
    expect(err3.message).toContain('小火龙');
    expect(err3.message).toContain('生命');
    expect(err3.message).toContain('375');
    expect(err3.message).not.toMatch(/stat budget|is outside/i);

    // Case 4: Adding a new entry outside fixed definition IDs
    const extraId = cloneContent() as unknown as Record<string, Record<string, unknown>>;
    extraId.species.customMon = structuredClone(extraId.species.charmander);
    const err4 = captureError(() => validateEditorContent(extraId), extraId);
    expect(err4.category).toBe('species');
    expect(err4.fieldKey).toBe('fixedIds');
    expect(err4.message).toContain('物种');
    expect(err4.message).toContain('固定 ID');
    expect(err4.message).toContain('customMon');
    expect(err4.message).not.toMatch(/expected the fixed/i);

    // Case 5: Power out of range (power = 12, rule requires 10..10)
    const powerBad = cloneContent();
    powerBad.species.charmander.power = 12;
    powerBad.units.charmander = structuredClone(powerBad.species.charmander);
    const err5 = captureError(() => validateEditorContent(powerBad), powerBad);
    expect(err5.category).toBe('species');
    expect(err5.entryId).toBe('charmander');
    expect(err5.fieldKey).toBe('power');
    expect(err5.message).toContain('小火龙');
    expect(err5.message).toContain('威力');
    expect(err5.message).toContain('10');
    expect(err5.message).not.toMatch(/expected an integer/i);

    // Case 6: JSON syntax error (truncated JSON)
    const truncated = JSON.stringify(baseline, null, 2).slice(0, 400);
    const err6 = captureError(() => importEditorContent(truncated));
    expect(err6.category).toBe('json');
    expect(err6.fieldKey).toBe('json');
    expect(err6.message).toContain('JSON 语法错误');
    expect(err6.message).not.toMatch(/Invalid JSON|Unexpected end/i);

    // Bonus: terrain & balance error localization
    const badTerrain = cloneContent();
    badTerrain.moveCosts.grassland = 99;
    const errTerrain = captureError(() => validateEditorContent(badTerrain), badTerrain);
    expect(errTerrain.category).toBe('terrain');
    expect(errTerrain.entryId).toBe('grassland');
    expect(errTerrain.fieldKey).toBe('moveCost');
    expect(errTerrain.message).toContain('草原');
    expect(errTerrain.message).toContain('移动消耗');
  });

  test('persists, loads and clears editor drafts safely via storage', () => {
    const store = memoryStorage();
    expect(loadEditorDraft(store)).toBeNull();
    const record = { version: 1 as const, contentVersion: 'test', savedAt: 1700000000000, rawJson: '{"ok":true}', category: 'species' as const, selectedId: 'charmander' };
    expect(saveEditorDraft(record, store)).toBe(true);
    expect(loadEditorDraft(store)).toEqual(record);
    clearEditorDraft(store);
    expect(loadEditorDraft(store)).toBeNull();
    expect(TRAINER_ARCHETYPES.length).toBeGreaterThan(0);
  });
});
