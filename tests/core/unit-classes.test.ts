import { strengthTotals } from '../../src/browser/strength-panel.ts';
import { combatCard, combatCardMarkup } from '../../src/browser/combat-preview.ts';
import { strengthDamage } from '../../src/core/strength.ts';
import { randomBelow } from '../../src/core/rng.ts';
import { expect, test } from 'vitest';
import { GAME_CONTENT } from '../../src/content/units.ts';
import type { SpeciesId } from '../../src/content/units.ts';
import { CLASS_IDS, CLASS_RULES } from '../../src/content/unit-classes.ts';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { previewAttack } from '../../src/core/preview.ts';
import { resolveAttack } from '../../src/core/combat.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { classCounterPermille, classModifierLabels, classStrikeMultiplier, hasAffinity } from '../../src/core/unit-classes.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';

const duel = (): GameSetup => ({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion: 30 as const,
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'misty' }] });
const act = (state: GameState, action: Command['action']) => step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const hq = (state: GameState) => state.cities[state.players[0].headquartersCityId];
function arena(attacker: SpeciesId, defender: SpeciesId): GameState {
  const state = createGame(duel());
  state.map.tiles.fill('grassland'); state.units = {}; state.diplomacy[0].status = 'war';
  state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
  state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
  state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: attacker }, 9000, 0, { q: 9, r: 6 }, GAME_CONTENT, 0, 1);
  state.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: defender }, 9001, 1, { q: 10, r: 6 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  return state;
}
const preview = (state: GameState) => { const result = previewAttack(observe(state, 0), 9000, { kind: 'unit', id: 9001 }); if (!result.ok) throw new Error(result.reason); return result; };
const pokemon = (speciesId: SpeciesId) => ({ kind: 'pokemon' as const, speciesId });

test('v30 envelope and neutral non-counter, non-affinity matchups stay at 1000', () => {
  expect(gameVersions()).toEqual({ schemaVersion: 22, rulesVersion: 'pace-v27' });
  expect(classStrikeMultiplier(pokemon('sandshrew'), pokemon('rattata'), GAME_CONTENT)).toBe(1000);
  expect(preview(arena('sandshrew', 'rattata')).strength.factors.some(f => f.label === '兵种克制' || f.label === '属性契合')).toBe(false);
});

test('v30: melee counters fast, siege is weak in the field, affinity adds 15%; the authority stays inside the preview', () => {
  // 穿山鼠 (melee, ground: no affinity) against 小火马 (fast).
  expect(hasAffinity(pokemon('sandshrew'), GAME_CONTENT)).toBe(false);
  expect(classStrikeMultiplier(pokemon('sandshrew'), pokemon('ponyta'), GAME_CONTENT)).toBe(CLASS_RULES.counter);
  expect(preview(arena('sandshrew', 'ponyta')).strength.factors).toContainEqual({ side: 'attack', label: '兵种克制', value: 5 });
  // 小拳石 (siege, rock: affinity) striking a Pokémon: ×0.8 × 1.15.
  expect(classStrikeMultiplier(pokemon('geodude'), pokemon('rattata'), GAME_CONTENT)).toBe(CLASS_RULES.siegeVsUnits * CLASS_RULES.affinity / 1000);
  // 腕力 (melee, fighting: affinity) against 小拉达 (scout: no counter).
  expect(hasAffinity(pokemon('machop'), GAME_CONTENT)).toBe(true);
  expect(preview(arena('machop', 'rattata')).strength.factors).toContainEqual({ side: 'attack', label: '属性契合', value: 3 });
  for (const [a, d] of [['sandshrew', 'ponyta'], ['machop', 'rattata'], ['ponyta', 'sandshrew']] as [SpeciesId, SpeciesId][]) {
    const state = arena(a, d), expected = preview(state);
    const hp = state.units[9001].hp, attackerHp = state.units[9000].hp;
    resolveAttack(state, 9000, { kind: 'unit', id: 9001 });
    expect(hp - state.units[9001].hp).toBeGreaterThanOrEqual(expected.damage.min);
    expect(hp - state.units[9001].hp).toBeLessThanOrEqual(expected.damage.max);
    expect(attackerHp - state.units[9000].hp).toBe(expected.counter.trigger === 'never' ? 0 : expected.counter.damage);
  }
});

test('v30: HMs gate classes, final forms need eliteTraining, the Gold/Silver era and the type badge', () => {
  const queue = (state: GameState, speciesId: SpeciesId) => act(state, { type: 'SetProductionQueue', cityId: hq(state).id, orders: [{ item: { kind: 'pokemon', defId: speciesId } }] }).ok;
  const state = createGame(duel()), player = state.players[0];
  player.registeredSpeciesIds.push('golbat', 'venusaur');
  expect(queue(state, 'golbat')).toBe(false); // 飞翔 comes from 飞行训练
  player.research.unlockedIds.push('aviation');
  expect(queue(state, 'golbat')).toBe(true);
  expect(queue(state, 'venusaur')).toBe(false); // missing eliteTraining + generation 2 + badge
  player.research.unlockedIds.push('eliteTraining');
  expect(queue(state, 'venusaur')).toBe(false); // still generation 1 (< 7 techs)
  player.research.unlockedIds.push('domestication', 'berryCultivation', 'stoneCraft', 'seafaring', 'ballCraft');
  expect(queue(state, 'venusaur')).toBe(false); // generation 2 (7 techs), but no 森灵 badge
  state.expansion!.essences!.gyms[hq(state).id] = 'sylvan';
  expect(queue(state, 'venusaur')).toBe(true);
});

test('v30: Rare Candy evolves a stage-1 Pokémon without XP from generation 2, for three times the gold', () => {
  const state = arena('bulbasaur', 'rattata'), player = state.players[0];
  player.gold = 300;
  expect(act(state, { type: 'Evolve', unitId: 9000, intoSpeciesId: 'ivysaur' }).ok).toBe(false); // generation 1
  player.research.unlockedIds.push('domestication', 'berryCultivation', 'stoneCraft', 'seafaring', 'ballCraft', 'riding', 'typeResearch');
  state.expansion!.opening!.objectives[0].push('firstTech'); // avoid +15 opening objective gold mixing with Rare Candy cost
  const evolved = act(state, { type: 'Evolve', unitId: 9000, intoSpeciesId: 'ivysaur' });
  expect(evolved.ok).toBe(true);
  if (!evolved.ok) return;
  expect(evolved.state.units[9000]).toMatchObject({ speciesId: 'ivysaur' });
  expect(player.gold - evolved.state.players[0].gold).toBe(GAME_CONTENT.species.bulbasaur.evolution!.gold * CLASS_RULES.candyGoldMultiplier);
});

test('the seven primary roles match all 49 directed pairs, including the siege penalty', () => {
  const pairs = ['melee-fast', 'fast-ranged', 'fast-siege', 'ranged-air', 'ranged-naval', 'air-siege', 'air-naval', 'naval-melee'];
  const representative = { melee: 'machop', fast: 'ponyta', ranged: 'ivysaur', siege: 'geodude', air: 'pidgeot', naval: 'magikarp', scout: 'rattata' } as const;
  for (const role of CLASS_IDS) for (const target of CLASS_IDS) {
    const a = representative[role], d = representative[target];
    expect(GAME_CONTENT.species[a].role).toBe(role);
    const beats = pairs.includes(`${role}-${target}`);
    expect(classCounterPermille(pokemon(a), pokemon(d), GAME_CONTENT)).toBe(beats ? 1200 : role === 'siege' ? 800 : 1000);
    expect(preview(arena(a, d)).strength.factors.filter(f => f.label === '兵种克制').map(f => f.value)).toEqual(beats ? [5] : []);
  }
});

test.each(['pidgey', 'squirtle', 'pidgeot', 'magikarp', 'gyarados', 'zubat'] as const)(
  'PT-05: Ivysaur gets exactly one visible +5 vs %s, and resolution uses that exact gap', defender => {
    const state = arena('ivysaur', defender);
    delete state.map.features;
    const target = { kind: 'unit', id: 9001 } as const;
    const view = observe(state, 0), card = combatCard(view, 9000, target)!;
    expect(combatCardMarkup(card, false)).toContain('兵种克制</span><b class="pos">+5');
    const expected = preview(state);
    expect(expected.strength.factors.filter(f => f.label === '兵种克制')).toEqual([{ side: 'attack', label: '兵种克制', value: 5 }]);
    expect(classStrikeMultiplier(pokemon('ivysaur'), pokemon(defender), GAME_CONTENT)).toBe(1200);
    expect(classModifierLabels(pokemon('ivysaur'), pokemon(defender), GAME_CONTENT)[0]).toMatch(/兵种克制.*\+5/);
    if (defender === 'pidgey') {
      expect(strengthTotals(expected.strength)).toEqual({ attack: 48, defense: 39 });
      expect(expected.damage).toEqual({ min: 18, max: 21 });
    }
    if (defender === 'squirtle') expect(strengthTotals(expected.strength).attack).toBe(58); // grass +10, ranged +5
    const roll = 85 + randomBelow({ ...state.rng }, 16);
    const damage = strengthDamage(expected.strength, roll, false, 100);
    expect(damage).toBeGreaterThan(strengthDamage({ ...expected.strength, gap: expected.strength.gap - 5 }, roll, false, 100));
    const resolved = act(state, { type: 'Attack', unitId: 9000, target });
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.events[0].payload).toMatchObject({ damage, counterDamage: expected.counter.damage });
    expect(resolved.state.units[9001].hp).toBe(100 - damage);
  });

test.each(['pidgey', 'pidgeot', 'machop', 'ivysaur', 'squirtle', 'scyther'] as const)(
  'PT-05: surviving %s counters at its own range, independent of the attacker’s role', defender => {
    for (const distance of [1, 2]) {
      const state = arena('ivysaur', defender);
      state.units[9001].position = { q: 9 + distance, r: 6 };
      refreshKnowledge(state);
      const expected = preview(state);
      const inRange = distance <= GAME_CONTENT.species[defender].range;
      expect(expected.counter.trigger).toBe(inRange ? 'always' : 'never');
      if (['machop', 'ivysaur', 'scyther'].includes(defender)) expect(expected.strength.factors.some(f => f.label === '兵种克制')).toBe(false);
      resolveAttack(state, 9000, { kind: 'unit', id: 9001 });
      expect(100 - state.units[9000].hp).toBe(expected.counter.damage);
      expect(expected.counter.damage > 0).toBe(inRange);
    }
  });

test('a ranged defender also gets +5 when firing back, but a knocked-out defender cannot fire', () => {
  const state = arena('pidgey', 'ivysaur');
  delete state.map.features;
  const expected = preview(state);
  expect(expected.counter).toEqual({ trigger: 'always', damage: 10 });
  resolveAttack(state, 9000, { kind: 'unit', id: 9001 });
  expect(state.units[9000].hp).toBe(90);
  const lethal = arena('ivysaur', 'pidgey');
  lethal.units[9001].hp = 1;
  expect(preview(lethal).counter).toEqual({ trigger: 'never', damage: 0 });
  resolveAttack(lethal, 9000, { kind: 'unit', id: 9001 });
  expect(lethal.units[9000].hp).toBe(100);
});
