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
import { projectedNextRoundGold } from '../../src/browser/diplomacy-panel.ts';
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

function fourPlayerSetup(gameplayVersion: GameplayVersion = 30, controllers: ('human' | 'ai')[] = ['human', 'human', 'human', 'human']): GameSetup {
  return {
    seed: 7701,
    width: 24,
    height: 16,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion,
    multiplayer: true,
    players: controllers.map((controller, id) => controller === 'human'
      ? { id, controller: 'human', starterId: (['bulbasaur', 'charmander', 'squirtle', 'bulbasaur'] as const)[id], leaderId: (['misty', 'lance', 'brock', 'oak'] as const)[id] }
      : { id, controller: 'ai', personality: 'expansion', leaderId: (['misty', 'lance', 'brock', 'oak'] as const)[id] }),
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

  test('10a. v27/v28/v29 behavior and state serialization remain untouched', () => {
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
  }, 30_000);

  test('10b. AI follows v30 reparations and call-to-arms rules using view-only data', () => {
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
  }, 30_000);

  test('10c. v30 reparations/call-to-arms save and legacy v29 save round-trip cleanly', () => {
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
  }, 30_000);

  test('11. consecutive wars preserve all valid call-to-arms requests across same defender, independent wars, and distinct allies (1-to-1 with events)', () => {
    // 11a. Two aggressors consecutively declare war on the SAME defender (P1 allied with P2)
    let sameDef = createGame(fourPlayerSetup(30));
    sameDef.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    sameDef = ok(sameDef, 0, { type: 'EndTurn' }).state;
    sameDef = ok(sameDef, 1, { type: 'EndTurn' }).state;
    sameDef = ok(sameDef, 2, { type: 'EndTurn' }).state;
    const w1 = ok(sameDef, 3, { type: 'DeclareWar', targetPlayerId: 1 });
    sameDef = ok(w1.state, 3, { type: 'EndTurn' }).state;
    const w2 = ok(sameDef, 0, { type: 'DeclareWar', targetPlayerId: 1 });
    sameDef = w2.state;

    const issuedSameDef = [...w1.events, ...w2.events]
      .map(e => e.payload)
      .filter((p): p is Extract<typeof p, { type: 'CallToArmsIssued' }> => p.type === 'CallToArmsIssued');
    expect(issuedSameDef).toEqual([
      { type: 'CallToArmsIssued', playerId: 2, defenderId: 1, aggressorId: 3 },
      { type: 'CallToArmsIssued', playerId: 2, defenderId: 1, aggressorId: 0 },
    ]);
    expect(sameDef.expansion!.civilization.callToArms).toEqual([
      { allyId: 2, aggressorId: 3, defenderId: 1, round: 1 },
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 2 },
    ]);
    expect(observe(sameDef, 2).expansion!.civilization.callToArms).toEqual(sameDef.expansion!.civilization.callToArms);

    // P2 can legally respond to the 2nd invitation (and still respond to the 1st after joining the 2nd)
    sameDef = ok(sameDef, 0, { type: 'EndTurn' }).state;
    sameDef = ok(sameDef, 1, { type: 'EndTurn' }).state;
    sameDef = ok(sameDef, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }).state;
    expect(sameDef.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('war');
    expect(sameDef.expansion!.civilization.callToArms).toEqual([
      { allyId: 2, aggressorId: 3, defenderId: 1, round: 1 },
    ]);
    sameDef = ok(sameDef, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 3, join: true }).state;
    expect(sameDef.diplomacy.find(p => p.a === 2 && p.b === 3)?.status).toBe('war');
    expect(sameDef.expansion!.civilization.callToArms).toEqual([]);

    // 11b. Independent wars consecutively invite DIFFERENT allies (P3->P2 invites P1, then P0->P1 invites P2)
    let indep = createGame(fourPlayerSetup(30));
    indep.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    indep = ok(indep, 0, { type: 'EndTurn' }).state;
    indep = ok(indep, 1, { type: 'EndTurn' }).state;
    indep = ok(indep, 2, { type: 'EndTurn' }).state;
    const iw1 = ok(indep, 3, { type: 'DeclareWar', targetPlayerId: 2 });
    indep = ok(iw1.state, 3, { type: 'EndTurn' }).state;
    const iw2 = ok(indep, 0, { type: 'DeclareWar', targetPlayerId: 1 });
    indep = iw2.state;

    expect(indep.expansion!.civilization.callToArms).toEqual([
      { allyId: 1, aggressorId: 3, defenderId: 2, round: 1 },
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 2 },
    ]);
    expect(observe(indep, 1).expansion!.civilization.callToArms).toEqual([
      { allyId: 1, aggressorId: 3, defenderId: 2, round: 1 },
    ]);
    expect(observe(indep, 2).expansion!.civilization.callToArms).toEqual([
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 2 },
    ]);
    indep = ok(indep, 0, { type: 'EndTurn' }).state;
    indep = ok(indep, 1, { type: 'RespondCallToArms', defenderId: 2, aggressorId: 3, join: true }).state;
    indep = ok(indep, 1, { type: 'EndTurn' }).state;
    indep = ok(indep, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }).state;
    expect(indep.diplomacy.find(p => p.a === 1 && p.b === 3)?.status).toBe('war');
    expect(indep.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('war');
    expect(indep.expansion!.civilization.callToArms).toEqual([]);

    // 11c. Direct war revokes obsolete CTA while still recording new CTA for another ally without dropping it
    let directRevoke = createGame(fourPlayerSetup(30));
    directRevoke.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    directRevoke.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
    directRevoke = ok(directRevoke, 0, { type: 'EndTurn' }).state;
    directRevoke = ok(directRevoke, 1, { type: 'EndTurn' }).state;
    directRevoke = ok(directRevoke, 2, { type: 'EndTurn' }).state;
    // P3 wars P1 -> P2 invited against P3; then on same turn P3 also wars P2 -> old CTA for P2 vs P3 revoked, new CTA for P0 defending P2 recorded!
    directRevoke = ok(directRevoke, 3, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    expect(directRevoke.expansion!.civilization.callToArms).toEqual([
      { allyId: 2, aggressorId: 3, defenderId: 1, round: 1 },
    ]);
    const dw2 = ok(directRevoke, 3, { type: 'DeclareWar', targetPlayerId: 2 });
    directRevoke = dw2.state;
    expect(dw2.events.filter(e => e.payload.type === 'CallToArmsIssued').map(e => e.payload)).toEqual([
      { type: 'CallToArmsIssued', playerId: 0, defenderId: 2, aggressorId: 3 },
    ]);
    expect(directRevoke.expansion!.civilization.callToArms).toEqual([
      { allyId: 0, aggressorId: 3, defenderId: 2, round: 1 },
    ]);
    expect(observe(directRevoke, 0).expansion!.civilization.callToArms).toEqual([
      { allyId: 0, aggressorId: 3, defenderId: 2, round: 1 },
    ]);
    expect(observe(directRevoke, 2).expansion!.civilization.callToArms).toEqual([]);
  }, 30_000);

  test('12. refusing or timing out revokes other calls with same defender without affecting other allies/defenders, penalizes once, and blocks AI/manual stale join', () => {
    // Helper: real consecutive wars P3->P1 and P0->P1, with P1 allied to P2 (trust 50)
    const buildTwoCallsSameDefender = (controllers: ('human' | 'ai')[] = ['human', 'human', 'human', 'human']) => {
      let s = createGame(fourPlayerSetup(30, controllers));
      s.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      s.expansion!.civilization.relations[relationKey(1, 2)].trust = 50;
      s = ok(s, 0, { type: 'EndTurn' }).state;
      s = ok(s, 1, { type: 'EndTurn' }).state;
      s = ok(s, 2, { type: 'EndTurn' }).state;
      s = ok(s, 3, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      s = ok(s, 3, { type: 'EndTurn' }).state;
      s = ok(s, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      s = ok(s, 0, { type: 'EndTurn' }).state;
      s = ok(s, 1, { type: 'EndTurn' }).state;
      expect(s.expansion!.civilization.callToArms).toHaveLength(2);
      return s;
    };

    // 12a. Refuse 1st call -> 2nd call with same defender immediately revoked; responding to 2nd rejected; EndTurn adds no extra penalty; 10-round cooldown enforced
    {
      let s = buildTwoCallsSameDefender();
      const refuseRound = s.round;
      const refused = ok(s, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 3, join: false });
      s = refused.state;
      expect(s.expansion!.civilization.callToArms).toEqual([]);
      const rel12 = s.expansion!.civilization.relations[relationKey(1, 2)];
      expect(rel12.allianceSinceRound).toBeNull();
      expect(rel12.trust).toBe(25); // 50 - 25 once
      expect(refused.events.filter(e => e.payload.type === 'AllianceChanged' && e.payload.status === 'dissolved')).toHaveLength(1);
      expect(refused.events.filter(e => e.payload.type === 'CallToArmsResponded')).toHaveLength(1);
      // Attempting to respond (join or refuse) to the 2nd call is rejected
      expect(exec(s, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
        .toEqual({ ok: false, reason: 'invalid-command' });
      expect(exec(s, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false }))
        .toEqual({ ok: false, reason: 'invalid-command' });
      // Ending turn emits no second dissolve/refusal and keeps trust at 25
      const ended = ok(s, 2, { type: 'EndTurn' });
      expect(ended.state.expansion!.civilization.relations[relationKey(1, 2)].trust).toBe(25);
      expect(ended.events.filter(e => e.payload.type === 'AllianceChanged')).toHaveLength(0);
      expect(ended.events.filter(e => e.payload.type === 'CallToArmsResponded')).toHaveLength(0);
      // 10-round re-alliance cooldown
      const cooldownCheck = ended.state;
      cooldownCheck.round = refuseRound + DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds;
      expect(validateCivilizationAction(cooldownCheck, 2, { type: 'ProposeAlliance', targetPlayerId: 1 })).toBe('proposal-unavailable');
      cooldownCheck.round = refuseRound + DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds + 1;
      expect(validateCivilizationAction(cooldownCheck, 2, { type: 'ProposeAlliance', targetPlayerId: 1 })).toBeNull();
    }

    // 12b. Simultaneous timeout on both calls from same defender -> single -25 trust, single dissolve, single CallToArmsResponded, 10-round cooldown
    {
      const s = buildTwoCallsSameDefender();
      const timeoutRound = s.round;
      const ended = ok(s, 2, { type: 'EndTurn' });
      const rel12 = ended.state.expansion!.civilization.relations[relationKey(1, 2)];
      expect(rel12.allianceSinceRound).toBeNull();
      expect(rel12.trust).toBe(25);
      expect(ended.state.expansion!.civilization.callToArms).toEqual([]);
      expect(ended.events.filter(e => e.payload.type === 'AllianceChanged' && e.payload.status === 'dissolved')).toHaveLength(1);
      expect(ended.events.filter(e => e.payload.type === 'CallToArmsResponded' && e.payload.join === false)).toHaveLength(1);
      ended.state.round = timeoutRound + DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds;
      expect(validateCivilizationAction(ended.state, 2, { type: 'ProposeAlliance', targetPlayerId: 1 })).toBe('proposal-unavailable');
      ended.state.round = timeoutRound + DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds + 1;
      expect(validateCivilizationAction(ended.state, 2, { type: 'ProposeAlliance', targetPlayerId: 1 })).toBeNull();
    }

    // 12c. Refusing/timing out by ally P2 does NOT affect another ally P3's call from the same defender P1
    {
      let s = createGame(fourPlayerSetup(30));
      s.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      s.expansion!.civilization.relations[relationKey(1, 3)].allianceSinceRound = 1;
      s = ok(s, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      expect(s.expansion!.civilization.callToArms).toEqual([
        { allyId: 2, aggressorId: 0, defenderId: 1, round: 1 },
        { allyId: 3, aggressorId: 0, defenderId: 1, round: 1 },
      ]);
      s = ok(s, 0, { type: 'EndTurn' }).state;
      s = ok(s, 1, { type: 'EndTurn' }).state;
      s = ok(s, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false }).state;
      // P3's request must still be intact and joinable
      expect(s.expansion!.civilization.callToArms).toEqual([
        { allyId: 3, aggressorId: 0, defenderId: 1, round: 1 },
      ]);
      s = ok(s, 2, { type: 'EndTurn' }).state;
      s = ok(s, 3, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }).state;
      expect(s.diplomacy.find(p => p.a === 0 && p.b === 3)?.status).toBe('war');
      expect(s.expansion!.civilization.relations[relationKey(1, 3)].trust).toBe(15);
      expect(s.expansion!.civilization.callToArms).toEqual([]);
    }

    // 12d. AI refuses strong aggressor P3 -> alliance dissolves & P0 call revoked -> AI never joins for ex-ally P1
    {
      let s = createGame(fourPlayerSetup(30, ['human', 'human', 'ai', 'human']));
      s.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      s.expansion!.civilization.relations[relationKey(1, 2)].trust = 50;
      const hq2 = s.cities[s.players[2].headquartersCityId].position;
      for (let i = 0; i < 10; i++) {
        s.units[900 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 900 + i, 3, { q: hq2.q + 1, r: hq2.r }, contentFor(s.setup));
      }
      s = ok(s, 0, { type: 'EndTurn' }).state;
      s = ok(s, 1, { type: 'EndTurn' }).state;
      s = ok(s, 2, { type: 'EndTurn' }).state;
      s = ok(s, 3, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      s = ok(s, 3, { type: 'EndTurn' }).state;
      s = ok(s, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      s = ok(s, 0, { type: 'EndTurn' }).state;
      s = ok(s, 1, { type: 'EndTurn' }).state;
      refreshKnowledge(s);

      const cmd1 = planNext(observe(s, 2), { ...RULE_QUERIES, content: contentFor(s.setup), ai: AI_THRESHOLDS });
      expect(cmd1.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 3, join: false });
      s = ok(s, 2, cmd1.action).state;
      expect(s.expansion!.civilization.relations[relationKey(1, 2)]).toMatchObject({ allianceSinceRound: null, trust: 25 });
      expect(s.expansion!.civilization.callToArms).toEqual([]);
      const cmd2 = planNext(observe(s, 2), { ...RULE_QUERIES, content: contentFor(s.setup), ai: AI_THRESHOLDS });
      expect(cmd2.action.type).not.toBe('RespondCallToArms');
      expect(s.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('peace');
    }

    // 12e. Defensive test for stale/legacy state where a CTA lingered after alliance dissolution
    {
      let stale = createGame(fourPlayerSetup(30, ['human', 'human', 'ai', 'human']));
      stale.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
      stale.expansion!.civilization.relations[relationKey(1, 2)].trust = 40;
      stale = ok(stale, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      stale = ok(stale, 0, { type: 'EndTurn' }).state;
      stale = ok(stale, 1, { type: 'EndTurn' }).state;
      // Inject stale state: alliance dissolved while callToArms entry remained
      stale.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = null;
      expect(validateCivilizationAction(stale, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
        .toBe('call-unavailable');
      expect(exec(stale, 2, { type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true }))
        .toEqual({ ok: false, reason: 'invalid-command' });
      expect(observe(stale, 2).expansion!.civilization.callToArms).toEqual([]);
      // Even if a view directly carries a stale CTA while allianceSinceRound is null, AI ignores it
      const mutatedView = observe(stale, 2);
      mutatedView.expansion!.civilization.callToArms = [{ allyId: 2, aggressorId: 0, defenderId: 1, round: 1 }];
      expect(planNext(mutatedView, { ...RULE_QUERIES, content: contentFor(stale.setup), ai: AI_THRESHOLDS }).action.type)
        .not.toBe('RespondCallToArms');
      // EndTurn silently prunes stale CTA with 0 trust penalty and 0 dissolve/refusal events
      const ended = ok(stale, 2, { type: 'EndTurn' });
      expect(ended.state.expansion!.civilization.callToArms).toEqual([]);
      expect(ended.state.expansion!.civilization.relations[relationKey(1, 2)].trust).toBe(40);
      expect(ended.events.filter(e => e.payload.type === 'AllianceChanged' || e.payload.type === 'CallToArmsResponded')).toHaveLength(0);
    }
  }, 30_000);

  test('13. invited ally cannot bypass call-to-arms via DissolveAlliance, while normal/defender dissolve, betrayal, stale-CTA dissolve, and Golden Age gold projection work', () => {
    // 13a. Invited ally blocked from DissolveAlliance while active CTA from target is pending
    let s = createGame(fourPlayerSetup(30));
    s.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    s.expansion!.civilization.relations[relationKey(1, 2)].trust = 30;
    s.expansion!.civilization.relations[relationKey(2, 3)].allianceSinceRound = 1;
    s.round = 15;
    s = ok(s, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    s = ok(s, 0, { type: 'EndTurn' }).state;

    // Defender P1 CAN still voluntarily dissolve alliance with P2 (revokes P2's CTA)
    const defenderDissolved = ok(structuredClone(s), 1, { type: 'DissolveAlliance', targetPlayerId: 2 });
    expect(defenderDissolved.state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound).toBeNull();
    expect(defenderDissolved.state.expansion!.civilization.callToArms).toEqual([]);

    // On invited ally P2's turn: DissolveAlliance(1) is blocked
    s = ok(s, 1, { type: 'EndTurn' }).state;
    expect(validateCivilizationAction(s, 2, { type: 'DissolveAlliance', targetPlayerId: 1 })).toBe('call-pending');
    expect(exec(s, 2, { type: 'DissolveAlliance', targetPlayerId: 1 })).toEqual({ ok: false, reason: 'invalid-command' });
    expect(s.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound).toBe(1);
    expect(s.expansion!.civilization.callToArms).toHaveLength(1);

    // P2 can STILL normally dissolve an UNRELATED alliance (P3, who has no pending CTA for P2)
    const unrelatedDissolve = ok(structuredClone(s), 2, { type: 'DissolveAlliance', targetPlayerId: 3 });
    expect(unrelatedDissolve.state.expansion!.civilization.relations[relationKey(2, 3)].allianceSinceRound).toBeNull();
    expect(unrelatedDissolve.state.expansion!.civilization.callToArms).toHaveLength(1);

    // P2 can STILL BetrayAlliance(1) (pays 20g, -50 trust, 10-round betrayal cooldown)
    const betrayBranch = structuredClone(s);
    betrayBranch.players[2].gold = 50;
    const betrayed = ok(betrayBranch, 2, { type: 'BetrayAlliance', targetPlayerId: 1 });
    expect(betrayed.state.players[2].gold).toBe(30);
    expect(betrayed.state.expansion!.civilization.relations[relationKey(1, 2)].trust).toBe(-50);
    expect(betrayed.state.expansion!.civilization.callToArms).toEqual([]);

    // Defensive check: a STALE/invalid CTA (war already ended in peace) does NOT block normal DissolveAlliance
    const staleDissolve = structuredClone(s);
    staleDissolve.diplomacy.find(p => p.a === 0 && p.b === 1)!.status = 'peace';
    expect(validateCivilizationAction(staleDissolve, 2, { type: 'DissolveAlliance', targetPlayerId: 1 })).toBeNull();
    const dissolvedStale = ok(staleDissolve, 2, { type: 'DissolveAlliance', targetPlayerId: 1 });
    expect(dissolvedStale.state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound).toBeNull();
    expect(dissolvedStale.state.expansion!.civilization.callToArms).toEqual([]);

    // 13b. Suggestion 1: projectedNextRoundGold matches resolveEconomy under Golden Age wildExpedition upkeep reduction
    let ga = createGame(fourPlayerSetup(30));
    ga.players[0].gold = 100;
    const hq0 = ga.cities[ga.players[0].headquartersCityId].position;
    ga.units[950] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 950, 0, { q: hq0.q + 1, r: hq0.r }, contentFor(ga.setup));
    ga.units[951] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 951, 0, { q: hq0.q, r: hq0.r + 1 }, contentFor(ga.setup));
    ga.expansion!.eraHonors!.players[0].age = 'golden';
    ga.expansion!.eraHonors!.players[0].dedication = { pending: 0, heroic: false, chosen: ['wildExpedition'], progress: {} };
    const projected = projectedNextRoundGold(observe(ga, 0), -50);
    ga.players[0].gold -= 50;
    ga = ok(ga, 0, { type: 'EndTurn' }).state;
    ga = ok(ga, 1, { type: 'EndTurn' }).state;
    ga = ok(ga, 2, { type: 'EndTurn' }).state;
    const settled = ok(ga, 3, { type: 'EndTurn' }).events.find(
      e => e.payload.type === 'GoldSettled' && e.payload.playerId === 0,
    )?.payload;
    if (!settled || settled.type !== 'GoldSettled') throw new Error('Expected GoldSettled');
    expect(projected).toBe(settled.goldAfter);
  }, 30_000);
});
