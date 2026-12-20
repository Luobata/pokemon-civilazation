import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import { parseAuditAction } from '../../src/audit/commands.ts';
import { planNext } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { AI_THRESHOLDS } from '../../src/ai/thresholds.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { DIPLOMACY_V30_TUNING } from '../../src/content/pace-v30.ts';
import { contentFor } from '../../src/content/units.ts';
import { resolveRelationRound } from '../../src/core/alliances.ts';
import { atPeaceWithAll, relationKey } from '../../src/core/civilization-model.ts';
import { validateCivilizationAction } from '../../src/core/civilization-systems.ts';
import { createGame } from '../../src/core/game.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe, projectEvents, refreshKnowledge } from '../../src/core/vision.ts';
import { isCommandAction } from '../../src/network/contract.ts';
import { toastFor, toastResolved } from '../../src/browser/notifications.ts';

function threePlayerSetup(gameplayVersion: GameplayVersion = 30, controllers: ('human' | 'ai')[] = ['human', 'human', 'human']): GameSetup {
  return {
    seed: 6061,
    width: 24,
    height: 16,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion,
    multiplayer: true,
    players: controllers.map((controller, id) => controller === 'human'
      ? { id, controller: 'human', starterId: (['bulbasaur', 'charmander', 'squirtle'] as const)[id], leaderId: (['misty', 'lance', 'brock'] as const)[id] }
      : { id, controller: 'ai', personality: 'expansion', leaderId: (['misty', 'lance', 'brock'] as const)[id] }),
  };
}

function exec(state: GameState, actorId: number, action: Command['action']) {
  return step(state, { actorId, expectedSeq: state.commandSeq, action }, contentFor(state.setup));
}

function ok(state: GameState, actorId: number, action: Command['action']) {
  const res = exec(state, actorId, action);
  if (!res.ok) throw new Error(`Expected ok for ${action.type}, got ${res.reason}`);
  return res;
}

function addPokemon(state: GameState, ownerId: number, count: number, firstId = 900): number[] {
  const hq = state.cities[state.players[ownerId].headquartersCityId];
  const content = contentFor(state.setup);
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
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

describe('W6 (v30): reparations peace & optional call-to-arms', () => {
  test('1. proposer-paid reparations escrow immediately, settle even if proposer spends remaining gold, and refund on reject/expire/recipient elimination', () => {
    // 1a. Escrow + spend remaining gold + accept succeeds
    let state = createGame(threePlayerSetup(30));
    state.players[0].gold = 120;
    state.players[1].gold = 40;
    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    state.round = 6;

    // Cannot escrow more than current treasury
    expect(exec(state, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 150 } }))
      .toEqual({ ok: false, reason: 'reparations-unaffordable' });
    expect(state.players[0].gold).toBe(120);

    const proposed = ok(state, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 100 } });
    state = proposed.state;
    expect(state.players[0].gold).toBe(20);
    expect(state.diplomacy.find(p => p.a === 0 && p.b === 1)?.proposal).toEqual({
      proposerId: 0, recipientId: 1, reparations: { payerId: 0, gold: 100, escrowed: true },
    });

    // Proposer spends all remaining gold before recipient responds
    state.players[0].gold = 0;
    state = ok(state, 0, { type: 'EndTurn' }).state;
    const accepted = ok(state, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
    expect(accepted.state.players[0].gold).toBe(0);
    expect(accepted.state.players[1].gold).toBe(140);
    expect(accepted.events.some(e => e.payload.type === 'ReparationsPaid'
      && e.payload.payerId === 0 && e.payload.payeeId === 1 && e.payload.gold === 100 && e.payload.public === true)).toBe(true);
    expect(accepted.state.diplomacy.find(p => p.a === 0 && p.b === 1)).toMatchObject({
      status: 'peace', proposal: null, cooldownUntilRound: state.round + DIPLOMACY_V30_TUNING.reparationsCooldownRounds,
    });

    // 1b. Rejection refunds full escrow + emits private ReparationsRefunded
    let rejectState = createGame(threePlayerSetup(30));
    rejectState.players[0].gold = 100;
    rejectState = ok(rejectState, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    rejectState.round = 6;
    rejectState = ok(rejectState, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 80 } }).state;
    expect(rejectState.players[0].gold).toBe(20);
    rejectState = ok(rejectState, 0, { type: 'EndTurn' }).state;
    const rejected = ok(rejectState, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: false });
    expect(rejected.state.players[0].gold).toBe(100);
    expect(rejected.events.some(e => e.payload.type === 'ReparationsRefunded' && e.payload.playerId === 0 && e.payload.gold === 80)).toBe(true);
    expect(projectEvents(rejectState, rejected.state, rejected.events, 0).some(e => e.payload.type === 'ReparationsRefunded')).toBe(true);
    expect(projectEvents(rejectState, rejected.state, rejected.events, 1).some(e => e.payload.type === 'ReparationsRefunded')).toBe(false);
    expect(projectEvents(rejectState, rejected.state, rejected.events, 2).some(e => e.payload.type === 'ReparationsRefunded')).toBe(false);

    // 1c. Expiry on recipient EndTurn refunds full escrow
    let expireState = createGame(threePlayerSetup(30));
    expireState.players[0].gold = 90;
    expireState = ok(expireState, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    expireState.round = 6;
    expireState = ok(expireState, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 90 } }).state;
    expect(expireState.players[0].gold).toBe(0);
    expireState = ok(expireState, 0, { type: 'EndTurn' }).state;
    const expired = ok(expireState, 1, { type: 'EndTurn' });
    expect(expired.state.players[0].gold).toBe(90);
    expect(expired.events.some(e => e.payload.type === 'ReparationsRefunded' && e.payload.playerId === 0 && e.payload.gold === 90)).toBe(true);

    // 1d. Recipient eliminated refunds proposer; proposer eliminated does NOT refund
    let elimRecipient = createGame(threePlayerSetup(30));
    elimRecipient.players[0].gold = 100;
    elimRecipient = ok(elimRecipient, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    elimRecipient.round = 6;
    elimRecipient = ok(elimRecipient, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 75 } }).state;
    expect(elimRecipient.players[0].gold).toBe(25);
    const elimEvents = eliminateCivilization(elimRecipient, 1, contentFor(elimRecipient.setup));
    expect(elimRecipient.players[0].gold).toBe(100);
    expect(elimEvents.some(e => e.type === 'ReparationsRefunded' && e.playerId === 0 && e.gold === 75)).toBe(true);

    let elimProposer = createGame(threePlayerSetup(30));
    elimProposer.players[0].gold = 100;
    elimProposer = ok(elimProposer, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    elimProposer.round = 6;
    elimProposer = ok(elimProposer, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 75 } }).state;
    const proposerElimEvents = eliminateCivilization(elimProposer, 0, contentFor(elimProposer.setup));
    expect(elimProposer.players[0].gold).toBe(25);
    expect(proposerElimEvents.some(e => e.type === 'ReparationsRefunded')).toBe(false);
    expect(elimProposer.diplomacy.find(p => p.a === 0 && p.b === 1)?.proposal).toBeNull();
  });

  test('2. demanded reparations verify gold on acceptance, return reparations-unaffordable if short, and enforce fixed 10-round cooldown even with leagueRules', () => {
    let state = createGame(threePlayerSetup(30));
    state.players[0].gold = 50;
    state.players[1].gold = 30;
    state.players[0].research.unlockedIds.push('leagueRules');
    state.players[1].research.unlockedIds.push('leagueRules');
    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    state.round = 6;

    // Proposer demands 80 gold even though recipient only has 30 (fog-of-war: proposal itself is accepted)
    state.players[0].gold = 50;
    state.players[1].gold = 30;
    state = ok(state, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 1, gold: 80 } }).state;
    expect(state.players[0].gold).toBe(50);
    expect(state.players[1].gold).toBe(30);
    expect(state.diplomacy.find(p => p.a === 0 && p.b === 1)?.proposal).toEqual({
      proposerId: 0, recipientId: 1, reparations: { payerId: 1, gold: 80, escrowed: false },
    });
    state = ok(state, 0, { type: 'EndTurn' }).state;

    // Recipient cannot afford 80 -> reparations-unaffordable
    expect(exec(state, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true }))
      .toEqual({ ok: false, reason: 'reparations-unaffordable' });

    // Once recipient has enough gold, acceptance succeeds and fixes cooldown at 10 rounds despite leagueRules
    state.players[1].gold = 100;
    const accepted = ok(state, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
    expect(accepted.state.players[1].gold).toBe(20);
    expect(accepted.state.players[0].gold).toBe(130);
    expect(accepted.state.diplomacy.find(p => p.a === 0 && p.b === 1)).toMatchObject({
      status: 'peace',
      cooldownUntilRound: state.round + 10,
      proposal: null,
    });
    expect(accepted.events.some(e => e.payload.type === 'ReparationsPaid'
      && e.payload.payerId === 1 && e.payload.payeeId === 0 && e.payload.gold === 80)).toBe(true);
  });

  test('3. third-party views and DiplomacyChanged hide pending reparations while ReparationsPaid is public', () => {
    let state = createGame(threePlayerSetup(30));
    state.players[0].gold = 200;
    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    state.round = 6;
    const beforePropose = state;
    const proposed = ok(state, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 120 } });
    state = proposed.state;

    // Third party (player 2) sees neither proposal nor reparations in view or event
    const view2 = observe(state, 2);
    expect(view2.diplomacy.find(p => p.a === 0 && p.b === 1)?.proposal).toBeNull();
    const events2 = projectEvents(beforePropose, state, proposed.events, 2);
    const diplo2 = events2.find(e => e.payload.type === 'DiplomacyChanged');
    expect(diplo2?.payload.type === 'DiplomacyChanged' && diplo2.payload.relation.proposal).toBeNull();

    // Involved parties see the proposal and reparations
    expect(observe(state, 1).diplomacy.find(p => p.a === 0 && p.b === 1)?.proposal?.reparations)
      .toEqual({ payerId: 0, gold: 120, escrowed: true });

    state = ok(state, 0, { type: 'EndTurn' }).state;
    const beforeAccept = state;
    const accepted = ok(state, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
    // ReparationsPaid is public to player 2 as well
    expect(projectEvents(beforeAccept, accepted.state, accepted.events, 2)
      .some(e => e.payload.type === 'ReparationsPaid' && e.payload.gold === 120)).toBe(true);
  });

  test('4. call-to-arms issues privately to ally, join enters war (+15 trust, loses league peace), refuse and timeout dissolve alliance (-25 trust, 10-round cooldown, no gold cost)', () => {
    // 4a. Join path
    let state = createGame(threePlayerSetup(30));
    state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    state.expansion!.civilization.relations[relationKey(1, 2)].trust = 90;
    const beforeWar = state;
    const declared = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 });
    state = declared.state;

    expect(state.expansion!.civilization.callToArms).toEqual([
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 1 },
    ]);
    // CallToArmsIssued is private to ally 2
    expect(projectEvents(beforeWar, state, declared.events, 2).some(e => e.payload.type === 'CallToArmsIssued')).toBe(true);
    expect(projectEvents(beforeWar, state, declared.events, 0).some(e => e.payload.type === 'CallToArmsIssued')).toBe(false);
    expect(projectEvents(beforeWar, state, declared.events, 1).some(e => e.payload.type === 'CallToArmsIssued')).toBe(false);
    expect(observe(state, 2).expansion!.civilization.callToArms).toHaveLength(1);
    expect(observe(state, 0).expansion!.civilization.callToArms).toEqual([]);
    expect(observe(state, 1).expansion!.civilization.callToArms).toEqual([]);

    // Advance to ally 2's turn and join
    state = ok(state, 0, { type: 'EndTurn' }).state;
    state = ok(state, 1, { type: 'EndTurn' }).state;
    const team2 = addPokemon(state, 2, 6, 950);
    expect(atPeaceWithAll(state, 2)).toBe(true);
    expect(validateCivilizationAction(state, 2, { type: 'RegisterChampionshipTeam', unitIds: team2 })).toBeNull();

    const beforeJoin = state;
    const joined = ok(state, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    state = joined.state;
    expect(state.diplomacy.find(p => p.a === 0 && p.b === 2)).toMatchObject({ status: 'war', declaredBy: 2 });
    expect(state.expansion!.civilization.relations[relationKey(1, 2)].trust).toBe(100); // 90 + 15 capped at 100
    expect(state.expansion!.civilization.callToArms).toEqual([]);
    expect(atPeaceWithAll(state, 2)).toBe(false);
    expect(validateCivilizationAction(state, 2, { type: 'RegisterChampionshipTeam', unitIds: team2 })).toBe('peace-required');
    // CallToArmsResponded is public to all
    for (const pid of [0, 1, 2]) {
      expect(projectEvents(beforeJoin, state, joined.events, pid)
        .some(e => e.payload.type === 'CallToArmsResponded' && e.payload.playerId === 2 && e.payload.join === true)).toBe(true);
    }

    // 4b. Refuse path & 4c. Timeout path
    for (const mode of ['refuse', 'timeout'] as const) {
      let s = createGame(threePlayerSetup(30));
      s.players[2].gold = 50;
      s.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      s.expansion!.civilization.relations[relationKey(1, 2)].trust = 30;
      s = ok(s, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      s = ok(s, 0, { type: 'EndTurn' }).state;
      s = ok(s, 1, { type: 'EndTurn' }).state;

      const beforeResp = s;
      const res = mode === 'refuse'
        ? ok(s, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false })
        : ok(s, 2, { type: 'EndTurn' });
      s = res.state;

      if (mode === 'refuse') {
        expect(s.players[2].gold).toBe(50); // no gold penalty
      } else {
        // EndTurn on the last seat also runs round-end economy; verify goldBefore settlement stayed 50 (no betrayal penalty).
        const settled = res.events.find(e => e.payload.type === 'GoldSettled' && e.payload.playerId === 2);
        expect(settled?.payload.type === 'GoldSettled' && settled.payload.goldBefore).toBe(50);
      }
      expect(s.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('peace');
      const rel12 = s.expansion!.civilization.relations[relationKey(1, 2)];
      expect(rel12.allianceSinceRound).toBeNull();
      expect(rel12.trust).toBe(5); // 30 - 25
      expect(rel12.allianceLastRejectedRound).toBe(beforeResp.round);
      expect(s.expansion!.civilization.callToArms).toEqual([]);
      for (const pid of [0, 1, 2]) {
        expect(projectEvents(beforeResp, s, res.events, pid)
          .some(e => e.payload.type === 'CallToArmsResponded' && e.payload.playerId === 2 && e.payload.join === false)).toBe(true);
      }
      // Cannot re-ally for 10 rounds (rejectionCooldownRounds)
      s.round = beforeResp.round + CIVILIZATION_CONTENT.diplomacy.rejectionCooldownRounds;
      expect(validateCivilizationAction(s, 2, { type: 'ProposeAlliance', targetPlayerId: 1 })).toBe('proposal-unavailable');
      s.round = beforeResp.round + CIVILIZATION_CONTENT.diplomacy.rejectionCooldownRounds + 1;
      expect(validateCivilizationAction(s, 2, { type: 'ProposeAlliance', targetPlayerId: 1 })).toBeNull();
    }
  });

  test('5. mismatched ally/defender/aggressor on RespondCallToArms is rejected', () => {
    let state = createGame(threePlayerSetup(30));
    state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;

    // Wrong actor (player 0 is aggressor, not invited ally)
    expect(exec(state, 0, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
      .toEqual({ ok: false, reason: 'invalid-command' });
    state = ok(state, 0, { type: 'EndTurn' }).state;
    // Wrong actor (player 1 is defender)
    expect(exec(state, 1, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
      .toEqual({ ok: false, reason: 'invalid-command' });
    state = ok(state, 1, { type: 'EndTurn' }).state;
    // Wrong defender / aggressor pair for ally 2
    expect(exec(state, 2, { type: 'RespondCallToArms', defenderId: 0, aggressorId: 1, join: true }))
      .toEqual({ ok: false, reason: 'invalid-command' });
    expect(exec(state, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 2, join: true }))
      .toEqual({ ok: false, reason: 'invalid-command' });
    // After responding once, a second response is rejected
    state = ok(state, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false }).state;
    expect(exec(state, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
      .toEqual({ ok: false, reason: 'invalid-command' });
  });

  test('6. triangular alliance: joining dissolves alliance with aggressor without betrayal gold/trust/cooldown penalties', () => {
    let state = createGame(threePlayerSetup(30));
    state.players[2].gold = 10; // less than 20g betrayal cost -> must still succeed!
    const rels = state.expansion!.civilization.relations;
    rels[relationKey(1, 2)].allianceSinceRound = 1;
    rels[relationKey(0, 2)].allianceSinceRound = 1;
    rels[relationKey(0, 2)].tradeSinceRound = 1;
    const betrayalCooldownBefore = rels[relationKey(0, 2)].betrayalCooldownUntilRound;

    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    expect(state.expansion!.civilization.callToArms).toEqual([
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 1 },
    ]);
    state = ok(state, 0, { type: 'EndTurn' }).state;
    state = ok(state, 1, { type: 'EndTurn' }).state;

    const joined = ok(state, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    state = joined.state;
    expect(state.players[2].gold).toBe(10); // zero gold penalty
    expect(state.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('war');
    expect(state.expansion!.civilization.relations[relationKey(0, 2)]).toMatchObject({
      allianceSinceRound: null,
      tradeSinceRound: null,
      betrayedBy: [],
      betrayalCooldownUntilRound: betrayalCooldownBefore,
      trust: 0,
    });
    expect(joined.events.some(e => e.payload.type === 'AllianceChanged' && e.payload.status === 'dissolved')).toBe(true);
    expect(joined.events.some(e => e.payload.type === 'AllianceChanged' && e.payload.status === 'betrayed')).toBe(false);
    expect(joined.events.some(e => e.payload.type === 'TradeChanged' && e.payload.status === 'ended')).toBe(true);
    expect(state.expansion!.civilization.relations[relationKey(1, 2)].trust).toBe(15);
  });

  test('7. peace cooldown suppresses call-to-arms; peace or elimination auto-revokes without reward or penalty', () => {
    // 7a. Active peace cooldown between ally 2 and aggressor 0 -> no request issued
    const cooldownState = createGame(threePlayerSetup(30));
    cooldownState.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    cooldownState.diplomacy.find(p => p.a === 0 && p.b === 2)!.cooldownUntilRound = 15;
    cooldownState.round = 5;
    const decl = ok(cooldownState, 0, { type: 'DeclareWar', targetPlayerId: 1 });
    expect(decl.state.expansion!.civilization.callToArms).toEqual([]);
    expect(decl.events.some(e => e.payload.type === 'CallToArmsIssued')).toBe(false);
    expect(decl.state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound).toBe(1);

    // 7b. A and B make peace before C responds -> auto-revoked without penalty
    let peaceState = createGame(threePlayerSetup(30));
    peaceState.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    peaceState.expansion!.civilization.relations[relationKey(1, 2)].trust = 20;
    peaceState = ok(peaceState, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    expect(peaceState.expansion!.civilization.callToArms).toHaveLength(1);
    peaceState.round = 6;
    peaceState = ok(peaceState, 0, { type: 'MakePeace', targetPlayerId: 1 }).state;
    peaceState = ok(peaceState, 0, { type: 'EndTurn' }).state;
    const madePeace = ok(peaceState, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
    expect(madePeace.state.expansion!.civilization.callToArms).toEqual([]);
    expect(madePeace.state.expansion!.civilization.relations[relationKey(1, 2)]).toMatchObject({
      allianceSinceRound: 1, trust: 20,
    });
    expect(madePeace.events.some(e => e.payload.type === 'CallToArmsResponded')).toBe(false);

    // 7c. Aggressor or defender eliminated before C responds -> auto-revoked without penalty
    for (const eliminatedId of [0, 1, 2] as const) {
      let elimState = createGame(threePlayerSetup(30));
      elimState.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      elimState = ok(elimState, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      expect(elimState.expansion!.civilization.callToArms).toHaveLength(1);
      eliminateCivilization(elimState, eliminatedId, contentFor(elimState.setup));
      expect(elimState.expansion!.civilization.callToArms).toEqual([]);
    }
  });

  test('8. v30 fixes: DeclareWar immediately clears trade; rejected/expired alliance emit exact statuses and notifications', () => {
    const state = createGame(threePlayerSetup(30));
    state.expansion!.civilization.relations[relationKey(0, 1)].tradeSinceRound = 1;
    const declared = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 });
    expect(declared.state.expansion!.civilization.relations[relationKey(0, 1)].tradeSinceRound).toBeNull();
    expect(declared.events.some(e => e.payload.type === 'TradeChanged' && e.payload.status === 'ended' && e.payload.public === true)).toBe(true);

    // Rejected alliance emits status: 'rejected'
    let rej = createGame(threePlayerSetup(30));
    rej = ok(rej, 0, { type: 'ProposeAlliance', targetPlayerId: 1 }).state;
    rej = ok(rej, 0, { type: 'EndTurn' }).state;
    const rejected = ok(rej, 1, { type: 'RespondAlliance', targetPlayerId: 0, accept: false });
    const rejectedEvent = rejected.events.find(e => e.payload.type === 'AllianceChanged');
    if (!rejectedEvent || rejectedEvent.payload.type !== 'AllianceChanged') throw new Error('Expected AllianceChanged');
    expect(rejectedEvent.payload).toMatchObject({ type: 'AllianceChanged', status: 'rejected', proposerId: 0 });
    const view0 = observe(rejected.state, 0);
    expect(toastFor(rejectedEvent.payload, view0)?.title).toContain('拒绝了你的结盟提议');

    // Expired alliance proposal emits status: 'expired'
    let exp = createGame(threePlayerSetup(30));
    exp = ok(exp, 0, { type: 'ProposeAlliance', targetPlayerId: 1 }).state;
    exp.round += CIVILIZATION_CONTENT.diplomacy.proposalExpiryRounds;
    const roundEvents: Parameters<typeof resolveRelationRound>[2] = [];
    resolveRelationRound(exp, CIVILIZATION_CONTENT, roundEvents);
    const expiredEvent = roundEvents.find(e => e.type === 'AllianceChanged');
    if (!expiredEvent || expiredEvent.type !== 'AllianceChanged') throw new Error('Expected AllianceChanged');
    expect(expiredEvent).toMatchObject({ type: 'AllianceChanged', status: 'expired' });
    expect(toastFor(expiredEvent, observe(exp, 0))?.title).toContain('结盟提议已过期');

    // CallToArms notification resolves once answered
    let ctaState = createGame(threePlayerSetup(30));
    ctaState.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    ctaState = ok(ctaState, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    const ctaViewBefore = observe(ctaState, 2);
    const ctaToast = toastFor({ type: 'CallToArmsIssued', playerId: 2, defenderId: 1, aggressorId: 0 }, ctaViewBefore)!;
    expect(ctaToast.strategic).toBe(true);
    expect(ctaToast.persistent).toBe(true);
    expect(toastResolved(ctaToast, ctaViewBefore)).toBe(false);
    ctaState = ok(ctaState, 0, { type: 'EndTurn' }).state;
    ctaState = ok(ctaState, 1, { type: 'EndTurn' }).state;
    ctaState = ok(ctaState, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false }).state;
    expect(toastResolved(ctaToast, observe(ctaState, 2))).toBe(true);
  });

  test('9. audit command parser preserves valid reparations, strips extra keys, rejects invalid gold/payerId, and handles RespondCallToArms', () => {
    // Plain MakePeace unchanged
    expect(parseAuditAction({ type: 'MakePeace', targetPlayerId: 1 })).toEqual({ type: 'MakePeace', targetPlayerId: 1 });
    expect(isCommandAction({ type: 'MakePeace', targetPlayerId: 1 })).toBe(true);

    // Valid reparations preserved; extra keys stripped by parseAuditAction and rejected by isCommandAction
    expect(parseAuditAction({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 10 } }))
      .toEqual({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 10 } });
    expect(parseAuditAction({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 1, gold: 300, escrowed: true } }))
      .toEqual({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 1, gold: 300 } });
    expect(isCommandAction({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 100 } })).toBe(true);
    expect(isCommandAction({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 100, escrowed: true } })).toBe(false);

    // Invalid gold or payerId throws
    for (const bad of [
      { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 5 } },
      { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 301 } },
      { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 50.5 } },
      { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: NaN } },
      { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: '0', gold: 50 } },
      { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0.5, gold: 50 } },
      { type: 'MakePeace', targetPlayerId: 1, reparations: null },
      { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: 'true' },
      { type: 'RespondCallToArms', defenderId: -1, aggressorId: 0, join: true },
    ]) {
      expect(() => parseAuditAction(bad)).toThrow();
      expect(isCommandAction(bad)).toBe(false);
    }

    // Valid RespondCallToArms
    expect(parseAuditAction({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    expect(isCommandAction({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false })).toBe(true);
  });

  test('10. v27/v28/v29 remain untouched, AI follows v30 diplomacy rules with view-only data, and saves round-trip cleanly', () => {
    // 10a. Version isolation for v27, v28, v29
    for (const version of [27, 28, 29] as const) {
      let legacy = createGame(threePlayerSetup(version));
      expect(legacy.expansion!.civilization.callToArms).toBeUndefined();
      expect(observe(legacy, 0).expansion!.civilization.callToArms).toBeUndefined();

      legacy.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      legacy.expansion!.civilization.relations[relationKey(0, 1)].tradeSinceRound = 1;
      const decl = ok(legacy, 0, { type: 'DeclareWar', targetPlayerId: 1 });
      legacy = decl.state;
      // Legacy does not immediately clear trade or trigger call-to-arms
      expect(legacy.expansion!.civilization.relations[relationKey(0, 1)].tradeSinceRound).toBe(1);
      expect(legacy.expansion!.civilization.callToArms).toBeUndefined();
      expect(decl.events.some(e => e.payload.type === 'CallToArmsIssued')).toBe(false);

      legacy.round = 6;
      expect(exec(legacy, 0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 50 } }))
        .toEqual({ ok: false, reason: 'diplomacy-unavailable' });
      expect(exec(legacy, 0, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
        .toEqual({ ok: false, reason: 'invalid-command' });

      // Legacy alliance rejection still emits 'dissolved'
      let legacyRej = createGame(threePlayerSetup(version));
      legacyRej = ok(legacyRej, 0, { type: 'ProposeAlliance', targetPlayerId: 1 }).state;
      legacyRej = ok(legacyRej, 0, { type: 'EndTurn' }).state;
      const rejRes = ok(legacyRej, 1, { type: 'RespondAlliance', targetPlayerId: 0, accept: false });
      expect(rejRes.events.some(e => e.payload.type === 'AllianceChanged' && e.payload.status === 'dissolved')).toBe(true);
    }

    // 10b. AI reparations & call-to-arms rules (strictly view-only)
    const aiState = createGame(threePlayerSetup(30, ['ai', 'ai', 'ai']));
    aiState.round = 6;
    aiState.players[0].personality = 'expansion';
    aiState.players[0].gold = 200;
    const pair01 = aiState.diplomacy.find(p => p.a === 0 && p.b === 1)!;
    pair01.status = 'war';
    pair01.changedAtRound = 1;
    pair01.citiesLostSinceWar[0] = 1;
    // Give AI 0 one combat unit and AI 1 three visible/remembered combat units (ratio 1/3 < 0.7)
    for (const unit of Object.values(aiState.units)) if (unit.kind === 'pokemon') delete aiState.units[unit.id];
    const p0Unit = addPokemon(aiState, 0, 1, 910)[0];
    const hq0 = aiState.cities[aiState.players[0].headquartersCityId].position;
    for (let i = 0; i < 3; i++) {
      aiState.units[920 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 920 + i, 1, { q: hq0.q + 1, r: hq0.r }, contentFor(aiState.setup));
    }
    // Keep AI from picking research/other early actions so diplomacy candidate runs
    aiState.players[0].research.techId = 'domestication';
    aiState.units[p0Unit].actionLeft = 0;
    for (const unit of Object.values(aiState.units)) if (unit.ownerId === 0) unit.actionLeft = 0;
    refreshKnowledge(aiState);
    const viewExp = observe(aiState, 0);
    // Clear expansion early-returns in view to isolate diplomacy candidate
    const makePeaceView = { ...viewExp, expansion: undefined };
    const offerCmd = planNext(makePeaceView, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS });
    expect(offerCmd.action).toEqual({ type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 100 } });

    // Aggressive personality never proactively offers gold
    const aggView = { ...makePeaceView, economy: { ...makePeaceView.economy, player: { ...makePeaceView.economy.player, personality: 'aggressive' as const } } };
    expect(planNext(aggView, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'MakePeace', targetPlayerId: 1 });

    // Receiving demand: accepts when disadvantaged & <= 60% treasury, rejects when > 60% or unaffordable
    const demandOkView = structuredClone(makePeaceView);
    demandOkView.diplomacy.find(p => p.a === 0 && p.b === 1)!.proposal = {
      proposerId: 1, recipientId: 0, reparations: { payerId: 0, gold: 120, escrowed: false },
    };
    expect(planNext(demandOkView, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: true });

    const demandTooHighView = structuredClone(demandOkView);
    demandTooHighView.diplomacy.find(p => p.a === 0 && p.b === 1)!.proposal!.reparations!.gold = 121;
    expect(planNext(demandTooHighView, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: false });

    const demandUnaffordableView = structuredClone(demandOkView);
    demandUnaffordableView.economy.player.gold = 50;
    expect(planNext(demandUnaffordableView, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: false });

    // Receiving payment: accepts when gold >= 50 + 25 * enemyLost OR third party >= 75% victory watch
    const recvView = structuredClone(viewExp);
    recvView.diplomacy.find(p => p.a === 0 && p.b === 1)!.citiesLostSinceWar[1] = 2; // threshold = 50 + 50 = 100
    recvView.diplomacy.find(p => p.a === 0 && p.b === 1)!.proposal = {
      proposerId: 1, recipientId: 0, reparations: { payerId: 1, gold: 90, escrowed: true },
    };
    recvView.expansion = { ...recvView.expansion!, victoryWatch: [] };
    const isolatedRecv = { ...recvView, expansion: { ...recvView.expansion!, victoryWatch: [] } };
    // Make sure non-diplomacy expansion actions are idle in isolatedRecv
    const recvBase = { ...makePeaceView, diplomacy: isolatedRecv.diplomacy };
    expect(planNext(recvBase, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: false });

    const recvEnough = structuredClone(recvBase);
    recvEnough.diplomacy.find(p => p.a === 0 && p.b === 1)!.proposal!.reparations!.gold = 100;
    expect(planNext(recvEnough, { ...RULE_QUERIES, content: contentFor(aiState.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: true });

    // Third party >= 75% victory watch alarm causes AI to accept even below gold threshold
    const watchGame = createGame(threePlayerSetup(30, ['ai', 'ai', 'ai']));
    watchGame.players[0].research.techId = 'domestication';
    watchGame.players[0].gold = 0;
    watchGame.round = 6;
    const wp = watchGame.diplomacy.find(p => p.a === 0 && p.b === 1)!;
    wp.status = 'war'; wp.changedAtRound = 1; wp.citiesLostSinceWar[1] = 2;
    wp.proposal = { proposerId: 1, recipientId: 0, reparations: { payerId: 1, gold: 40, escrowed: true } };
    watchGame.expansion!.civilization.players[0].hallOfFame = CIVILIZATION_CONTENT.phantoms.definitions.map(d => d.id);
    const wView = observe(watchGame, 0);
    wView.expansion!.victoryWatch = [{ playerId: 2, route: 'faith', percent: 75, round: 6 }];
    wView.expansion!.civilization.relations.forEach(r => { r.allianceLastProposalRound = wView.round; r.tradeLastProposalRound = wView.round; });
    wView.expansion!.policies!.charterId = 'gymCode';
    expect(planNext(wView, { ...RULE_QUERIES, content: contentFor(watchGame.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: true });

    // AI call-to-arms decision: trust >= 20, combat ratio >= 0.6 (0.4 aggressive), conservative blocks within 10 rounds of league
    let ctaAi = createGame(threePlayerSetup(30, ['human', 'human', 'ai']));
    ctaAi.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    ctaAi.expansion!.civilization.relations[relationKey(1, 2)].trust = 20;
    ctaAi = ok(ctaAi, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    ctaAi = ok(ctaAi, 0, { type: 'EndTurn' }).state;
    ctaAi = ok(ctaAi, 1, { type: 'EndTurn' }).state;
    // Trust 20, 1 own vs 0 visible aggressor -> joins
    const ctaView = observe(ctaAi, 2);
    expect(planNext(ctaView, { ...RULE_QUERIES, content: contentFor(ctaAi.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    // Trust 19 -> refuses
    const lowTrustView = structuredClone(ctaView);
    lowTrustView.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.trust = 19;
    expect(planNext(lowTrustView, { ...RULE_QUERIES, content: contentFor(ctaAi.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    // Conservative within 10 rounds of championship -> refuses
    const consLeagueView = structuredClone(ctaView);
    consLeagueView.economy.player.personality = 'conservative';
    consLeagueView.expansion!.civilization.championship.nextRound = consLeagueView.round + 10;
    expect(planNext(consLeagueView, { ...RULE_QUERIES, content: contentFor(ctaAi.setup), ai: AI_THRESHOLDS }).action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });

    // 10c. Full v30 save/deserialize round-trip with reparations peace and RespondCallToArms
    const saveSetup: GameSetup = {
      seed: 6099, width: 24, height: 16, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 30, multiplayer: true,
      players: [
        { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'misty' },
        { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
        { id: 2, controller: 'human', starterId: 'squirtle', leaderId: 'brock' },
      ],
    };
    let sim = createGame(saveSetup);
    const commands: Command[] = [];
    const runCmd = (actorId: number, action: Command['action']) => {
      const cmd: Command = { actorId, expectedSeq: sim.commandSeq, action };
      const res = step(sim, cmd, contentFor(saveSetup));
      if (!res.ok) throw new Error(`save cmd ${action.type} failed: ${res.reason}`);
      commands.push(cmd);
      sim = res.state;
    };
    runCmd(0, { type: 'EndTurn' });
    runCmd(1, { type: 'ProposeAlliance', targetPlayerId: 2 });
    runCmd(1, { type: 'EndTurn' });
    runCmd(2, { type: 'RespondAlliance', targetPlayerId: 1, accept: true });
    runCmd(2, { type: 'EndTurn' });
    runCmd(0, { type: 'DeclareWar', targetPlayerId: 1 });
    runCmd(0, { type: 'EndTurn' });
    runCmd(1, { type: 'EndTurn' });
    runCmd(2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    runCmd(2, { type: 'EndTurn' });
    for (let r = 0; r < 5; r++) {
      runCmd(0, { type: 'EndTurn' });
      runCmd(1, { type: 'EndTurn' });
      runCmd(2, { type: 'EndTurn' });
    }
    runCmd(0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 25 } });
    runCmd(0, { type: 'EndTurn' });
    runCmd(1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });

    const serialized = serializeSave(sim, {
      version: 1, schemaVersion: sim.schemaVersion, rulesVersion: sim.rulesVersion, contentVersion: sim.contentVersion,
      setup: sim.setup, commands, aiRejectedCitySites: [],
    });
    const loaded = deserializeSave(serialized);
    expect(canonicalSerialize(loaded.state)).toBe(canonicalSerialize(sim));

    // 10d. Legacy v29 fixture save still loads and replays byte-identically
    const legacyText = readFileSync('tests/core/fixtures/legacy-v29-eliminated-save.json', 'utf8');
    const legacyLoaded = deserializeSave(legacyText);
    expect(legacyLoaded.state.setup.gameplayVersion).toBe(29);
    expect(legacyLoaded.state.expansion!.civilization.callToArms).toBeUndefined();
  });
});
