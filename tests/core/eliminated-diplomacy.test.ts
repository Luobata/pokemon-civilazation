import { describe, expect, test } from 'vitest';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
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
import { conferenceDue } from '../../src/browser/client-plans.ts';
import { pickerBlocker, pickerSpec } from '../../src/browser/lineup-picker.ts';
import { musicMood } from '../../src/browser/music-director.ts';
import { worldCards } from '../../src/browser/world-cards.ts';

function threePlayerSetup(): GameSetup {
  return {
    seed: 4201,
    width: 24,
    height: 16,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: 30 as const,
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

describe('W1: eliminated civilization diplomacy and relation cleanup (v30)', () => {
  test('v30 new-game elimination ends wars, clears alliances/trades/proposals, and unblocks championship registration', () => {
    const state = createGame(threePlayerSetup());
    const content = contentFor(state.setup);
    state.round = state.expansion!.civilization.championship.nextRound - 2;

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
    expect(pair01.changedAtRound).toBe(state.round);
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
    expect(worldCards(view0, content).find(c => c.id === 'conference')?.lineup?.available).toBe(true);
    expect(conferenceDue(view0)).toBe(2);
    expect(musicMood(view0, false)).toBe('peace');

    const result = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'RegisterChampionshipTeam', unitIds: team } }, content);
    expect(result.ok).toBe(true);
  });

  test('resolveRelationRound skips eliminated trade & proposal expiry', () => {
    const expiry = CIVILIZATION_CONTENT.diplomacy.proposalExpiryRounds;
    const interval = CIVILIZATION_CONTENT.diplomacy.tradeIntervalRounds;

    const cleaned = createGame(threePlayerSetup());
    const content = contentFor(cleaned.setup);
    cleaned.round = 10;
    cleaned.players[1].eliminated = true;
    cleaned.turnOrder = [0, 2];
    const cleanRels = cleaned.expansion!.civilization.relations;
    cleanRels[relationKey(1, 2)].tradeSinceRound = 10 - interval;
    cleanRels[relationKey(1, 2)].allianceProposal = { proposerId: 2, proposedRound: 10 - expiry };
    cleanRels[relationKey(1, 2)].tradeProposal = { proposerId: 2, proposedRound: 10 - expiry };
    cleanRels[relationKey(0, 2)].tradeSinceRound = 10 - interval;
    const gold0Before = cleaned.players[0].gold;
    const gold1Before = cleaned.players[1].gold;
    const gold2Before = cleaned.players[2].gold;

    const cleanEvents: EventPayload[] = [];
    resolveRelationRound(cleaned, { ...CIVILIZATION_CONTENT, world: content }, cleanEvents);
    const cleanSettled = cleanEvents.filter(e => e.type === 'TradeSettled');
    expect(cleanSettled).toHaveLength(2);
    expect(cleanSettled.every(e => e.playerId !== 1 && e.targetPlayerId !== 1)).toBe(true);
    expect(cleanEvents.some(e => (e.type === 'AllianceChanged' || e.type === 'TradeChanged') && e.playerIds.includes(1))).toBe(false);
    expect(cleanRels[relationKey(1, 2)].allianceProposal).toEqual({ proposerId: 2, proposedRound: 10 - expiry });
    expect(cleanRels[relationKey(1, 2)].tradeProposal).toEqual({ proposerId: 2, proposedRound: 10 - expiry });
    expect(cleaned.players[1].gold).toBe(gold1Before);
    expect(cleaned.players[0].gold).toBe(gold0Before + CIVILIZATION_CONTENT.diplomacy.tradeIncome);
    expect(cleaned.players[2].gold).toBe(gold2Before + CIVILIZATION_CONTENT.diplomacy.tradeIncome);

  });

  test('v30 gold-sink atWarWith ignores eliminated rivals on both authority and view sides', () => {
    const setup = threePlayerSetup();
    const base = contentFor(setup);
    // Patch rushWarPercent to 150 so the atWarWith branch produces a measurable price difference.
    const patched = { ...base, depth26: { ...base.depth26, late: { ...base.depth26.late, rushWarPercent: 150 } } };

    const state = createGame(setup, patched);
    state.players[0].gold = 500;
    const city = state.cities[state.players[0].headquartersCityId];
    city.queue = [{ id: 1, progress: 0, item: { kind: 'building', defId: 'meetingHall' } }];

    const peaceQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);
    expect(peaceQuote.ok).toBe(true);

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

});
