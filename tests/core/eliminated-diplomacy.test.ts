import { describe, expect, test } from 'vitest';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { contentFor } from '../../src/content/units.ts';
import { resolveRelationRound } from '../../src/core/alliances.ts';
import { atPeaceWithAll, relationKey, viewAtPeaceWithAll } from '../../src/core/civilization-model.ts';
import { validateCivilizationAction } from '../../src/core/civilization-systems.ts';
import { createGame } from '../../src/core/game.ts';
import { goldSinkQuote, viewGoldSinkQuote } from '../../src/core/gold-sinks.ts';
import type { EventPayload, GameSetup, GameState } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe } from '../../src/core/vision.ts';
import { pickerBlocker, pickerSpec } from '../../src/browser/lineup-picker.ts';

function threePlayerSetup(gameplayVersion: GameplayVersion): GameSetup {
  return {
    seed: 4201,
    width: 24,
    height: 16,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion,
    multiplayer: true,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'misty' },
      { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
      { id: 2, controller: 'human', starterId: 'squirtle', leaderId: 'brock' },
    ],
  };
}

function addSixPokemon(state: GameState, ownerId: number, firstId = 900): number[] {
  const hq = state.cities[state.players[ownerId].headquartersCityId];
  const content = contentFor(state.setup);
  const ids: number[] = [];
  for (let i = 0; i < 6; i++) {
    const id = firstId + i;
    state.units[id] = createMapUnit(
      { kind: 'pokemon', speciesId: 'pikachu' },
      id,
      ownerId,
      { q: hq.position.q, r: hq.position.r },
      content,
    );
    ids.push(id);
  }
  return ids;
}

describe('W1: eliminated civilization diplomacy and relation cleanup (v29+)', () => {
  test('v29 elimination ends wars, clears alliances/trades/proposals, and unblocks championship registration', () => {
    const state = createGame(threePlayerSetup(29));
    const content = contentFor(state.setup);
    state.round = 12;

    // 0 at war with 1 (with a pending peace proposal); 1 allied and trading with 2; 0 trading with 2.
    const pair01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
    pair01.status = 'war';
    pair01.changedAtRound = 5;
    pair01.proposal = { proposerId: 1, recipientId: 0 };

    const rels = state.expansion!.civilization.relations;
    rels[relationKey(1, 2)].allianceSinceRound = 3;
    rels[relationKey(1, 2)].tradeSinceRound = 4;
    rels[relationKey(1, 2)].allianceProposal = { proposerId: 1, proposedRound: 11 };
    rels[relationKey(1, 2)].tradeProposal = { proposerId: 2, proposedRound: 11 };
    rels[relationKey(0, 2)].tradeSinceRound = 4;

    expect(atPeaceWithAll(state, 0)).toBe(false);
    const team = addSixPokemon(state, 0);
    expect(validateCivilizationAction(state, 0, { type: 'RegisterChampionshipTeam', unitIds: team })).toBe('peace-required');

    // Eliminate player 1.
    eliminateCivilization(state, 1, content);

    expect(pair01.status).toBe('peace');
    expect(pair01.changedAtRound).toBe(12);
    expect(pair01.proposal).toBeNull();

    // Relations with eliminated player 1 are cleared; living 0:2 trade stays intact.
    expect(rels[relationKey(1, 2)]).toMatchObject({
      allianceSinceRound: null,
      allianceProposal: null,
      tradeSinceRound: null,
      tradeProposal: null,
    });
    expect(rels[relationKey(0, 2)].tradeSinceRound).toBe(4);

    expect(atPeaceWithAll(state, 0)).toBe(true);
    const view0 = observe(state, 0, content);
    expect(viewAtPeaceWithAll(view0)).toBe(true);
    expect(view0.expansion!.civilization.planning.atPeaceWithAll).toBe(true);
    expect(validateCivilizationAction(state, 0, { type: 'RegisterChampionshipTeam', unitIds: team })).toBeNull();

    const spec = pickerSpec(view0, { kind: 'championship', key: '' }, content)!;
    expect(pickerBlocker(view0, { kind: 'championship', key: '' }, team, spec)).toBeNull();

    const result = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'RegisterChampionshipTeam', unitIds: team } }, content);
    expect(result.ok).toBe(true);
  });

  test('v29 fallback recovers legacy saves with residual war and active trade on eliminated civs', () => {
    const state = createGame(threePlayerSetup(29));
    const content = contentFor(state.setup);
    state.round = 10;

    // Simulate legacy pre-W1 save: player 1 eliminated, residual war 0-1, residual trade 1-2, living trade 0-2.
    state.players[1].eliminated = true;
    state.turnOrder = [0, 2];
    const pair01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
    pair01.status = 'war';

    const rels = state.expansion!.civilization.relations;
    rels[relationKey(1, 2)].tradeSinceRound = 5;
    rels[relationKey(0, 2)].tradeSinceRound = 5;
    const gold0Before = state.players[0].gold;
    const gold1Before = state.players[1].gold;
    const gold2Before = state.players[2].gold;

    // atPeaceWithAll & viewAtPeaceWithAll ignore eliminated player 1.
    expect(atPeaceWithAll(state, 0)).toBe(true);
    const team = addSixPokemon(state, 0);
    const view0 = observe(state, 0, content);
    expect(viewAtPeaceWithAll(view0)).toBe(true);
    const spec = pickerSpec(view0, { kind: 'championship', key: '' }, content)!;
    expect(pickerBlocker(view0, { kind: 'championship', key: '' }, team, spec)).toBeNull();

    // Still at war with a living civ (player 2) must remain false / blocked.
    const pair02 = state.diplomacy.find(p => p.a === 0 && p.b === 2)!;
    pair02.status = 'war';
    expect(atPeaceWithAll(state, 0)).toBe(false);
    const view0AtWar = observe(state, 0, content);
    expect(viewAtPeaceWithAll(view0AtWar)).toBe(false);
    expect(pickerBlocker(view0AtWar, { kind: 'championship', key: '' }, team, spec)).toBe('交战中不能报名联盟大会。');
    pair02.status = 'peace';

    // Trade settlement skips 1:2 (eliminated party) while still settling 0:2 (both living).
    const events: EventPayload[] = [];
    resolveRelationRound(state, { ...CIVILIZATION_CONTENT, world: content }, events);
    const settled = events.filter(e => e.type === 'TradeSettled');
    expect(settled).toHaveLength(2);
    expect(settled.every(e => e.playerId !== 1 && e.targetPlayerId !== 1)).toBe(true);
    expect(state.players[1].gold).toBe(gold1Before);
    expect(state.players[0].gold).toBe(gold0Before + CIVILIZATION_CONTENT.diplomacy.tradeIncome);
    expect(state.players[2].gold).toBe(gold2Before + CIVILIZATION_CONTENT.diplomacy.tradeIncome);
  });

  test('v29 gold-sink atWarWith ignores eliminated enemies on both authority and view sides', () => {
    const state = createGame(threePlayerSetup(29));
    const base = contentFor(state.setup);
    // Patch rushWarPercent to 150 so the atWarWith branch produces a measurable price difference.
    const patched = { ...base, depth26: { ...base.depth26, late: { ...base.depth26.late, rushWarPercent: 150 } } };
    state.players[0].gold = 500;
    const city = state.cities[state.players[0].headquartersCityId];
    city.queue = [{ id: 1, progress: 0, item: { kind: 'building', defId: 'meetingHall' } }];

    const peaceQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);
    expect(peaceQuote.ok).toBe(true);

    // Residual war with eliminated player 1 should keep peace price on v29.
    state.players[1].eliminated = true;
    state.diplomacy.find(p => p.a === 0 && p.b === 1)!.status = 'war';
    const elimStateQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);
    const elimViewQuote = viewGoldSinkQuote(observe(state, 0, patched), { type: 'RushProduction', cityId: city.id }, patched);
    expect(elimStateQuote).toEqual(peaceQuote);
    expect(elimViewQuote).toEqual(peaceQuote);

    // Real war with living player 2 applies the 150% war rate on both authority and view.
    state.diplomacy.find(p => p.a === 0 && p.b === 2)!.status = 'war';
    const warStateQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);
    const warViewQuote = viewGoldSinkQuote(observe(state, 0, patched), { type: 'RushProduction', cityId: city.id }, patched);
    expect(warStateQuote.ok && peaceQuote.ok && warStateQuote.gold > peaceQuote.gold).toBe(true);
    expect(warViewQuote).toEqual(warStateQuote);
  });

  test.each([27, 28] as const)('v%i preserves legacy elimination, peace, trade and gold-sink behaviour', version => {
    const state = createGame(threePlayerSetup(version));
    const base = contentFor(state.setup);
    const patched = { ...base, depth26: { ...base.depth26, late: { ...base.depth26.late, rushWarPercent: 150 } } };
    state.round = 10;
    state.players[0].gold = 500;
    const city = state.cities[state.players[0].headquartersCityId];
    city.queue = [{ id: 1, progress: 0, item: { kind: 'building', defId: 'meetingHall' } }];
    const peaceQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);

    const pair01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
    pair01.status = 'war';
    pair01.changedAtRound = 3;
    pair01.proposal = { proposerId: 1, recipientId: 0 };

    const rels = state.expansion!.civilization.relations;
    rels[relationKey(1, 2)].allianceSinceRound = 2;
    rels[relationKey(1, 2)].tradeSinceRound = 5;

    eliminateCivilization(state, 1, base);

    // v27/v28: war stays active, proposal cleared, civilization relations untouched.
    expect(pair01.status).toBe('war');
    expect(pair01.changedAtRound).toBe(3);
    expect(pair01.proposal).toBeNull();
    expect(rels[relationKey(1, 2)].allianceSinceRound).toBe(2);
    expect(rels[relationKey(1, 2)].tradeSinceRound).toBe(5);
    expect(atPeaceWithAll(state, 0)).toBe(false);
    expect(viewAtPeaceWithAll(observe(state, 0, base))).toBe(false);

    // Gold sink still treats residual war as atWar on v27/v28.
    const warStateQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);
    const warViewQuote = viewGoldSinkQuote(observe(state, 0, patched), { type: 'RushProduction', cityId: city.id }, patched);
    expect(warStateQuote.ok && peaceQuote.ok && warStateQuote.gold > peaceQuote.gold).toBe(true);
    expect(warViewQuote).toEqual(warStateQuote);

    // Trade with eliminated civ still settles on v27/v28.
    const events: EventPayload[] = [];
    resolveRelationRound(state, { ...CIVILIZATION_CONTENT, world: base }, events);
    expect(events.some(e => e.type === 'TradeSettled' && (e.playerId === 1 || e.targetPlayerId === 1))).toBe(true);
  });
});
