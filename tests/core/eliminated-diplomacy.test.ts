import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import { replay } from '../../src/app/session.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { contentFor } from '../../src/content/units.ts';
import { resolveRelationRound } from '../../src/core/alliances.ts';
import { atPeaceWithAll, relationKey, viewAtPeaceWithAll } from '../../src/core/civilization-model.ts';
import { validateCivilizationAction } from '../../src/core/civilization-systems.ts';
import { createGame } from '../../src/core/game.ts';
import { goldSinkQuote, viewGoldSinkQuote } from '../../src/core/gold-sinks.ts';
import type { EventPayload, GameSetup, GameState } from '../../src/core/model.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe } from '../../src/core/vision.ts';
import { conferenceDue } from '../../src/browser/client-plans.ts';
import { pickerBlocker, pickerSpec } from '../../src/browser/lineup-picker.ts';
import { musicMood } from '../../src/browser/music-director.ts';
import { worldCards } from '../../src/browser/world-cards.ts';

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
  test('createGame stamps eliminationCleanup on new v29+ games and rejects it on v27/v28', () => {
    const v29 = createGame(threePlayerSetup(29));
    expect(v29.setup.eliminationCleanup).toBe(true);
    expect(observe(v29, 0).eliminationCleanup).toBe(true);

    // Replay mode preserves legacy setups without injecting eliminationCleanup.
    const legacyV29 = createGame(threePlayerSetup(29), undefined, { replay: true });
    expect(legacyV29.setup.eliminationCleanup).toBeUndefined();
    expect(observe(legacyV29, 0).eliminationCleanup).toBeUndefined();

    // Replay mode preserves eliminationCleanup when the recorded setup already carries it.
    const replayedNewV29 = createGame(v29.setup, undefined, { replay: true });
    expect(replayedNewV29.setup.eliminationCleanup).toBe(true);

    for (const version of [27, 28] as const) {
      const legacy = createGame(threePlayerSetup(version));
      expect(legacy.setup.eliminationCleanup).toBeUndefined();
      expect(observe(legacy, 0).eliminationCleanup).toBeUndefined();
      expect(() => createGame({ ...threePlayerSetup(version), eliminationCleanup: true })).toThrow(/eliminationCleanup/);
    }
  });

  test('v29 new-game elimination ends wars, clears alliances/trades/proposals, and unblocks championship registration', () => {
    const state = createGame(threePlayerSetup(29));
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

  test('legacy pre-W1 v29 save generated on origin/main loads via deserializeSave and unblocks conference registration', () => {
    const fixtureUrl = new URL('./fixtures/legacy-v29-eliminated-save.json', import.meta.url);
    const raw = readFileSync(fixtureUrl, 'utf8');
    const loaded = deserializeSave(raw);
    const state = loaded.state;
    const content = contentFor(state.setup);

    // Pre-W1 save lacks setup.eliminationCleanup, has P3 eliminated at R30 with residual 2-3 war.
    expect(state.setup.gameplayVersion).toBe(29);
    expect(state.setup.eliminationCleanup).toBeUndefined();
    expect(state.players[3].eliminated).toBe(true);
    expect(state.diplomacy.find(p => p.a === 2 && p.b === 3)?.status).toBe('war');
    expect(canonicalSerialize(replay(loaded.log))).toBe(canonicalSerialize(state));

    // Read-only fallback unblocks P2 (human) across authority and every browser registration entry point.
    expect(atPeaceWithAll(state, 2)).toBe(true);
    const view2 = observe(state, 2, content);
    expect(view2.eliminationCleanup).toBeUndefined();
    expect(viewAtPeaceWithAll(view2)).toBe(true);
    expect(view2.expansion!.civilization.planning.atPeaceWithAll).toBe(true);

    const card = worldCards(view2, content).find(c => c.id === 'conference');
    expect(card?.lineup?.available).toBe(true);
    expect(conferenceDue(view2)).toBe(5);
    expect(musicMood(view2, false)).toBe('peace');

    const team = view2.units.filter(u => u.ownerId === 2 && u.kind === 'pokemon').slice(0, 6).map(u => u.id);
    expect(team).toHaveLength(6);
    const spec = pickerSpec(view2, { kind: 'championship', key: '' }, content)!;
    expect(pickerBlocker(view2, { kind: 'championship', key: '' }, team, spec)).toBeNull();
    expect(validateCivilizationAction(state, 2, { type: 'RegisterChampionshipTeam', unitIds: team })).toBeNull();

    // Continuing the loaded legacy save with RegisterChampionshipTeam produces a valid re-loadable save.
    const cmd = { actorId: 2, expectedSeq: state.commandSeq, action: { type: 'RegisterChampionshipTeam' as const, unitIds: team } };
    const next = step(state, cmd, content);
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    const continuedLog = { ...loaded.log, commands: [...loaded.log.commands, cmd] };
    const reloaded = deserializeSave(serializeSave(next.state, continuedLog));
    expect(reloaded.state.expansion!.civilization.championship.registrations[2]?.unitIds).toEqual(team);
  }, 30_000);

  test('v29 read-only fallback recovers legacy saves in worldCards, conferenceDue, lineup-picker and musicMood', () => {
    const state = createGame(threePlayerSetup(29), undefined, { replay: true });
    const content = contentFor(state.setup);
    state.round = state.expansion!.civilization.championship.nextRound - 2;

    // Simulate legacy pre-W1 save (no eliminationCleanup): player 1 eliminated, residual war 0-1.
    state.players[1].eliminated = true;
    state.turnOrder = [0, 2];
    state.diplomacy.find(p => p.a === 0 && p.b === 1)!.status = 'war';

    expect(atPeaceWithAll(state, 0)).toBe(true);
    const team = addSixPokemon(state, 0);
    const view0 = observe(state, 0, content);
    expect(viewAtPeaceWithAll(view0)).toBe(true);
    const spec = pickerSpec(view0, { kind: 'championship', key: '' }, content)!;
    expect(pickerBlocker(view0, { kind: 'championship', key: '' }, team, spec)).toBeNull();
    expect(worldCards(view0, content).find(c => c.id === 'conference')?.lineup?.available).toBe(true);
    expect(conferenceDue(view0)).toBe(2);
    expect(musicMood(view0, false)).toBe('peace');

    // Real war with a living civ (player 2) must remain blocked across every entry point.
    const pair02 = state.diplomacy.find(p => p.a === 0 && p.b === 2)!;
    pair02.status = 'war';
    expect(atPeaceWithAll(state, 0)).toBe(false);
    const view0AtWar = observe(state, 0, content);
    expect(viewAtPeaceWithAll(view0AtWar)).toBe(false);
    expect(pickerBlocker(view0AtWar, { kind: 'championship', key: '' }, team, spec)).toBe('交战中不能报名联盟大会。');
    expect(worldCards(view0AtWar, content).find(c => c.id === 'conference')?.lineup?.available).toBe(false);
    expect(conferenceDue(view0AtWar)).toBeNull();
    expect(musicMood(view0AtWar, false)).toBe('war');
  });

  test('resolveRelationRound skips eliminated trade & proposal expiry when eliminationCleanup is set, and preserves legacy replay when absent', () => {
    const expiry = CIVILIZATION_CONTENT.diplomacy.proposalExpiryRounds;
    const interval = CIVILIZATION_CONTENT.diplomacy.tradeIntervalRounds;

    // 1. New v29 game (setup.eliminationCleanup === true): eliminated pair 1:2 is skipped completely.
    const cleaned = createGame(threePlayerSetup(29));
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

    // 2. Legacy pre-W1 v29 save (setup.eliminationCleanup absent): preserves legacy expiry & trade for exact replay.
    const legacy = createGame(threePlayerSetup(29), undefined, { replay: true });
    legacy.round = 10;
    legacy.players[1].eliminated = true;
    legacy.turnOrder = [0, 2];
    const legacyRels = legacy.expansion!.civilization.relations;
    legacyRels[relationKey(1, 2)].tradeSinceRound = 10 - interval;
    legacyRels[relationKey(1, 2)].allianceProposal = { proposerId: 2, proposedRound: 10 - expiry };
    legacyRels[relationKey(1, 2)].tradeProposal = { proposerId: 2, proposedRound: 10 - expiry };

    const legacyEvents: EventPayload[] = [];
    resolveRelationRound(legacy, { ...CIVILIZATION_CONTENT, world: content }, legacyEvents);
    expect(legacyRels[relationKey(1, 2)].allianceProposal).toBeNull();
    expect(legacyRels[relationKey(1, 2)].tradeProposal).toBeNull();
    expect(legacyEvents.some(e => e.type === 'AllianceChanged' && e.status === 'dissolved' && e.playerIds.includes(1))).toBe(true);
    expect(legacyEvents.some(e => e.type === 'TradeChanged' && e.status === 'expired' && e.playerIds.includes(1))).toBe(true);
    expect(legacyEvents.some(e => e.type === 'TradeSettled' && (e.playerId === 1 || e.targetPlayerId === 1))).toBe(true);
  });

  test('v29 gold-sink atWarWith follows eliminationCleanup on both authority and view sides', () => {
    const setup = threePlayerSetup(29);
    const base = contentFor(setup);
    // Patch rushWarPercent to 150 so the atWarWith branch produces a measurable price difference.
    const patched = { ...base, depth26: { ...base.depth26, late: { ...base.depth26.late, rushWarPercent: 150 } } };

    // New v29 game (eliminationCleanup: true): ignores eliminated enemy on both state & view.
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

    // Legacy v29 save (eliminationCleanup absent): preserves legacy war surcharge on both authority and view.
    const legacy = createGame(setup, patched, { replay: true });
    legacy.players[0].gold = 500;
    const legacyCity = legacy.cities[legacy.players[0].headquartersCityId];
    legacyCity.queue = [{ id: 1, progress: 0, item: { kind: 'building', defId: 'meetingHall' } }];
    legacy.players[1].eliminated = true;
    legacy.diplomacy.find(p => p.a === 0 && p.b === 1)!.status = 'war';
    const legacyStateQuote = goldSinkQuote(legacy, 0, { type: 'RushProduction', cityId: legacyCity.id }, patched);
    const legacyViewQuote = viewGoldSinkQuote(observe(legacy, 0, patched), { type: 'RushProduction', cityId: legacyCity.id }, patched);
    expect(legacyStateQuote).toEqual(warStateQuote);
    expect(legacyViewQuote).toEqual(warStateQuote);
  });

  test.each([27, 28] as const)('v%i preserves legacy elimination, peace, trade, gold-sink and UI behaviour', version => {
    const state = createGame(threePlayerSetup(version));
    const base = contentFor(state.setup);
    const patched = { ...base, depth26: { ...base.depth26, late: { ...base.depth26.late, rushWarPercent: 150 } } };
    state.round = state.expansion!.civilization.championship.nextRound - 2;
    state.players[0].gold = 500;
    addSixPokemon(state, 0);
    const city = state.cities[state.players[0].headquartersCityId];
    city.queue = [{ id: 1, progress: 0, item: { kind: 'building', defId: 'meetingHall' } }];
    const peaceQuote = goldSinkQuote(state, 0, { type: 'RushProduction', cityId: city.id }, patched);

    const pair01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
    pair01.status = 'war';
    pair01.changedAtRound = 3;
    pair01.proposal = { proposerId: 1, recipientId: 0 };

    const rels = state.expansion!.civilization.relations;
    rels[relationKey(1, 2)].allianceSinceRound = 2;
    rels[relationKey(1, 2)].tradeSinceRound = state.round - CIVILIZATION_CONTENT.diplomacy.tradeIntervalRounds;

    eliminateCivilization(state, 1, base);

    // v27/v28: war stays active, proposal cleared, civilization relations untouched.
    expect(pair01.status).toBe('war');
    expect(pair01.changedAtRound).toBe(3);
    expect(pair01.proposal).toBeNull();
    expect(rels[relationKey(1, 2)].allianceSinceRound).toBe(2);
    expect(rels[relationKey(1, 2)].tradeSinceRound).toBe(state.round - CIVILIZATION_CONTENT.diplomacy.tradeIntervalRounds);
    expect(atPeaceWithAll(state, 0)).toBe(false);
    const view0 = observe(state, 0, base);
    expect(viewAtPeaceWithAll(view0)).toBe(false);
    expect(worldCards(view0, base).find(c => c.id === 'conference')?.lineup?.available).toBe(false);
    expect(conferenceDue(view0)).toBeNull();
    expect(musicMood(view0, false)).toBe('war');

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
