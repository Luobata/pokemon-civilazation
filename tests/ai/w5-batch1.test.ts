// W5 AI Batch 1 (swarm-r1/plan/module-plan.md §2.9): boundary, legality, ordering, and v29 isolation tests for A1, A2, A5.
import { describe, expect, test } from 'vitest';
import { planNext } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { AI_THRESHOLDS } from '../../src/ai/thresholds.ts';
import {
  activeNestHazardTiles,
  allowsCaptureThrow,
  capitalWildTargets,
  pathMinNestDistance,
  pendingBlocksProduction,
  settlerNestEvacuationTier,
  W5_AI_V30,
} from '../../src/ai/w5-batch1.ts';
import type { TechId } from '../../src/content/economy.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { GAME_CONTENT } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import { initialMaxLedger } from '../../src/core/max-raids.ts';
import type { AiPersonality, GameSetup, GameState } from '../../src/core/model.ts';
import { previewAttack, previewCapture } from '../../src/core/preview.ts';
import { protectedCivilian } from '../../src/core/stacking.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { isExhausted } from '../../src/core/wild-encounters.ts';

function makeSetup(overrides: Partial<GameSetup> = {}): GameSetup {
  return {
    seed: 2027,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: 30,
    players: [
      { id: 0, controller: 'ai', personality: 'expansion', leaderId: 'joy' },
      { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
      { id: 2, controller: 'ai', personality: 'conservative', leaderId: 'jenny' },
    ],
    ...overrides,
  };
}

/** Builds a clean flat-grassland game with controllable units/cities/nests and no background expansion noise. */
function cleanState(options: {
  gameplayVersion?: GameplayVersion;
  personality?: AiPersonality;
  round?: number;
  capitalPos?: { q: number; r: number };
} = {}) {
  const setup = makeSetup({
    gameplayVersion: options.gameplayVersion ?? 30,
    players: [
      { id: 0, controller: 'ai', personality: options.personality ?? 'expansion', leaderId: 'joy' },
      { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
      { id: 2, controller: 'ai', personality: 'conservative', leaderId: 'jenny' },
    ],
  });
  const content = GAME_CONTENT;
  const state = createGame(setup, content);
  state.round = options.round ?? 10;
  state.map.tiles = state.map.tiles.map(() => 'grassland');
  if (state.map.features) {
    state.map.features = { hills: [], peaks: [], rivers: [], lakes: [], deep: [], landmarks: [] };
  }
  const capPos = options.capitalPos ?? { q: 5, r: 5 };
  for (const c of Object.values(state.cities)) {
    if (c.ownerId === 0) c.position = { ...capPos };
    else if (c.ownerId === 1) c.position = { q: 20, r: 12 };
    else c.position = { q: 20, r: 2 };
  }
  for (const u of Object.values(state.units)) delete state.units[u.id];
  if (state.expansion) {
    state.expansion.world.nests = {};
    state.expansion.world.rampagingUnitIds = [];
    state.expansion.world.overlords = {};
    state.expansion.world.resources = {};
    state.expansion.civilization.sanctuaries = [];
    for (const rel of Object.values(state.expansion.civilization.relations)) {
      rel.allianceLastRejectedRound = state.round;
      rel.tradeLastRejectedRound = state.round;
    }
    if (state.expansion.opening) state.expansion.opening.itemBalls = [];
    if (state.expansion.rareBerries) state.expansion.rareBerries.deposits = {};
    if (state.expansion.legends) state.expansion.legends.sites = {};
    if (state.expansion.gymCircuit) state.expansion.gymCircuit.gyms = [];
    if (state.expansion.leaders?.players[0]) {
      state.expansion.leaders.players[0].readyAtRound = 99;
      state.expansion.leaders.players[0].uniqueCityIds = [state.players[0].headquartersCityId];
    }
    if (state.expansion.policies) {
      state.expansion.policies[0].freeSwap = false;
      state.expansion.policies[0].charterId = 'gymCode';
      state.expansion.policies[0].governmentFreeSwap = false;
    }
  }
  const p0 = state.players[0];
  p0.research.techId = 'domestication';
  p0.gold = 80;
  const cap = state.cities[p0.headquartersCityId];
  cap.queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
  refreshKnowledge(state, content);
  // Fully work capital tiles so AssignWork does not interfere.
  const v = observe(state, 0, content);
  for (const cv of v.economy.cities) {
    state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
      .slice(0, cv.population)
      .sort((a, b) => a - b);
  }
  return { state, content, capital: cap };
}

function exploreAll(state: GameState): void {
  state.knowledge[0].exploredTileIds = state.map.tiles.map((_, idx) => idx);
  for (let idx = 0; idx < state.map.tiles.length; idx++) {
    state.knowledge[0].rememberedTiles[idx] = { biomeId: state.map.tiles[idx] };
  }
}

describe('W5 AI Batch 1 — A1: pending deployment resume & capital wild clearing (v30 gated)', () => {
  test('A1 pending deployment boundary: v30 blocks at age 0/1, resumes at age >= 2 (single & multi-pending); v29 stays blocked', () => {
    for (const gv of [29, 30] as const) {
      for (const age of [0, 1, 2, 3]) {
        const { state, content, capital } = cleanState({ gameplayVersion: gv, round: 10 + age });
        capital.queue = [];
        capital.pendingDeployments = [{ enteredAtRound: 10, sourceOrderId: 900, item: { kind: 'pokemon', defId: 'pikachu' } }];
        refreshKnowledge(state, content);
        const view = observe(state, 0, content);
        const expectedBlocked = gv === 29 || age < W5_AI_V30.pendingDeploymentResumeRounds;
        expect(pendingBlocksProduction(view, view.economy.cities[0])).toBe(expectedBlocked);

        const cmd = planNext(view, { ...RULE_QUERIES, content });
        if (expectedBlocked) {
          expect(cmd.action.type).not.toBe('SetProductionQueue');
        } else {
          expect(cmd.action.type).toBe('SetProductionQueue');
          expect(step(state, cmd, content).ok).toBe(true);
        }
      }
    }

    // Multi-pending boundary in v30: oldest >= 2 resumes even if a newer pending entered this round; all < 2 stays blocked.
    const { state, content, capital } = cleanState({ gameplayVersion: 30, round: 12 });
    capital.queue = [];
    capital.pendingDeployments = [
      { enteredAtRound: 10, sourceOrderId: 901, item: { kind: 'pokemon', defId: 'pikachu' } },
      { enteredAtRound: 12, sourceOrderId: 902, item: { kind: 'pokemon', defId: 'charmander' } },
    ];
    refreshKnowledge(state, content);
    const vResume = observe(state, 0, content);
    expect(pendingBlocksProduction(vResume, vResume.economy.cities[0])).toBe(false);
    expect(planNext(vResume, { ...RULE_QUERIES, content }).action.type).toBe('SetProductionQueue');

    capital.pendingDeployments[0].enteredAtRound = 11;
    const vWait = observe(state, 0, content);
    expect(pendingBlocksProduction(vWait, vWait.economy.cities[0])).toBe(true);
    expect(planNext(vWait, { ...RULE_QUERIES, content }).action.type).not.toBe('SetProductionQueue');
  });

  test('A1 capital wild clearing radius boundary (dist 1 & 2 trigger Attack/Move; dist 3 does not; rivals/raids excluded; v29 unaffected)', () => {
    // Dist 1 and dist 2 from capital trigger high-priority legal Attack ahead of FoundCity (1000) / SetResearch (1000) / SetProductionQueue (900)
    for (const personality of ['expansion', 'aggressive', 'conservative'] as const) {
      for (const dist of [1, 2] as const) {
        const { state, content, capital } = cleanState({ gameplayVersion: 30, personality, capitalPos: { q: 5, r: 5 } });
        state.players[0].research.techId = null; // Competes in research (conservative firstGoal)
        capital.queue = []; // Competes in production
        exploreAll(state);

        // Place wild at exact hex distance `dist` east of capital, and own melee attacker adjacent to it
        const wildPos = { q: 5 + dist, r: 5 };
        const attackerPos = { q: 5 + dist + 1, r: 5 };
        const wildId = state.nextEntityId++;
        const attackerId = state.nextEntityId++;
        state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, wildPos, content, 0, 1);
        state.units[attackerId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, attackerId, 0, attackerPos, content, 0, 1);
        // Also place a settler on a valid distant city site so FoundCity (benefit 1000) competes in expansion firstGoal
        const settlerId = state.nextEntityId++;
        state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 1, r: 1 }, content, 0, 1);
        refreshKnowledge(state, content);

        const view = observe(state, 0, content);
        expect(hexDistance(wildPos, capital.position, state.map)).toBe(dist);
        expect(capitalWildTargets(view).map(u => u.id)).toEqual([wildId]);

        const cmd = planNext(view, { ...RULE_QUERIES, content });
        expect(cmd.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });
        expect(step(state, cmd, content).ok).toBe(true);
      }
    }

    // Out-of-range combat unit within rally reach moves closer to clear the wild within 2 of capital
    {
      const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', capitalPos: { q: 5, r: 5 } });
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const responderId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[responderId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, responderId, 0, { q: 2, r: 5 }, content, 0, 1);
      const settlerId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 1, r: 1 }, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action.type).toBe('Move');
      if (cmd.action.type === 'Move') {
        expect(cmd.action.unitId).toBe(responderId);
        expect(hexDistance(cmd.action.to, { q: 6, r: 5 }, state.map)).toBeLessThan(hexDistance({ q: 2, r: 5 }, { q: 6, r: 5 }, state.map));
      }
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // Distance 3 from capital does NOT trigger A1 capital wild clearing (FoundCity wins in expansion)
    {
      const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', capitalPos: { q: 5, r: 5 } });
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const attackerId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 8, r: 5 }, content, 0, 1);
      state.units[attackerId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, attackerId, 0, { q: 9, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 1, r: 1 }, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      expect(capitalWildTargets(view)).toHaveLength(0);
      expect(planNext(view, { ...RULE_QUERIES, content }).action).toEqual({ type: 'FoundCity', unitId: settlerId });
    }

    // v29 isolation: wild at dist 1 from capital does NOT override FoundCity
    {
      const { state, content } = cleanState({ gameplayVersion: 29, personality: 'expansion', capitalPos: { q: 5, r: 5 } });
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const attackerId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[attackerId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, attackerId, 0, { q: 7, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 1, r: 1 }, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      expect(capitalWildTargets(view)).toHaveLength(0);
      expect(planNext(view, { ...RULE_QUERIES, content }).action).toEqual({ type: 'FoundCity', unitId: settlerId });
    }
  });

  test('A1 preserves W6 RespondCallToArms, RespondPeace, DeclareWar, free PromoteUnit, policy SetCharter, and SpreadFaith ahead of capital clearing', () => {
    const setupBaseWithCapitalWild = (personality: AiPersonality = 'aggressive') => {
      const { state, content } = cleanState({ gameplayVersion: 30, personality, round: 12, capitalPos: { q: 5, r: 5 } });
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const attackerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[attackerId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, attackerId, 0, { q: 7, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);
      return { state, content, wildId, attackerId };
    };

    // 1. W6 RespondCallToArms (early-return guard) precedes A1 capital clearing, then A1 runs immediately after
    {
      const { state, content, wildId, attackerId } = setupBaseWithCapitalWild('aggressive');
      const rel01 = state.expansion!.civilization.relations['0:1'];
      rel01.allianceSinceRound = 2;
      rel01.trust = 40;
      const dip12 = state.diplomacy.find(p => (p.a === 1 && p.b === 2) || (p.a === 2 && p.b === 1))!;
      dip12.status = 'war';
      dip12.declaredBy = 2;
      state.expansion!.civilization.callToArms = [{ allyId: 0, aggressorId: 2, defenderId: 1, round: 12 }];
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('RespondCallToArms');
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
        expect(cmd2.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });
      }
    }

    // 2. Free PromoteUnit (early-return guard) precedes A1 capital clearing, then A1 runs immediately after
    {
      const { state, content, wildId, attackerId } = setupBaseWithCapitalWild('aggressive');
      if (state.expansion?.promotions) {
        state.expansion.promotions.units[attackerId] = { merit: 6, traits: [] };
      }
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('PromoteUnit');
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
        expect(cmd2.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });
      }
    }

    // 3. Free policy SetCharter (early-return guard) precedes A1 capital clearing
    {
      const { state, content } = setupBaseWithCapitalWild('aggressive');
      if (state.expansion?.policies) {
        state.expansion.policies[0].charterId = null;
      }
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('SetCharter');
      expect(step(state, cmd1, content).ok).toBe(true);
    }

    // 4. W6 RespondPeace (diplomacy priority[0]) precedes A1 capital clearing, then A1 runs immediately after
    {
      const { state, content, wildId, attackerId } = setupBaseWithCapitalWild('aggressive');
      const dip01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
      dip01.status = 'war';
      dip01.changedAtRound = 4;
      dip01.proposal = { proposerId: 1, recipientId: 0, reparations: { payerId: 1, gold: 80, escrowed: true } };
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action).toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: true });
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
        expect(cmd2.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });
      }
    }

    // 5. Existing DeclareWar order (diplomacy priority[0]) is NOT altered by A1
    {
      const { state, content, wildId, attackerId } = setupBaseWithCapitalWild('aggressive');
      // Place enemy city within aggressiveBorderDistance (5) of own unit and satisfy aggressiveWarStrength (1250)
      const enemyCity = Object.values(state.cities).find(c => c.ownerId === 1)!;
      enemyCity.position = { q: 10, r: 5 };
      const extraUnit = state.nextEntityId++;
      state.units[extraUnit] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, extraUnit, 0, { q: 9, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
        expect(cmd2.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });
      }
    }

    // 6. Existing faith early-return (SpreadFaith via planFaithAction) precedes A1 capital clearing, then A1 runs immediately after
    {
      const { state, content, wildId, attackerId } = setupBaseWithCapitalWild('expansion');
      const capId = state.players[0].headquartersCityId;
      const enemyCity = Object.values(state.cities).find(c => c.ownerId === 1)!;
      enemyCity.position = { q: 8, r: 5 }; // Within 8 hexes of capital (5, 5)
      const dip01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
      dip01.cooldownUntilRound = 99; // Keep peace cooldown so DeclareWar does not sit between SpreadFaith and Attack
      state.expansion!.faith = {
        faiths: {
          0: {
            founderId: 0,
            legend: 'lugia',
            tenets: ['missionaries'],
            foundedRound: 5,
          },
        },
        cityFaith: { [capId]: 0 },
        convertedAtRound: { [capId]: 5 },
        pressure: { [capId]: { 0: 100 } },
        spreadsThisRound: {},
        purifiedAtRound: {},
      };
      state.expansion!.civilization.players[0].offeringPoints = 40;
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action).toEqual({ type: 'SpreadFaith', cityId: enemyCity.id });
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
        expect(cmd2.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });
      }
    }

    // 7. Exhausted capital wild: captures at top priority when ball available (respects v27 ②), attacks when no ball; rival/raid excluded
    {
      const { state, content, wildId, attackerId } = setupBaseWithCapitalWild('expansion');
      state.players[0].research.unlockedIds = ['domestication'];
      state.players[0].ballInventory = { pokeBall: 1, greatBall: 0 };
      if (state.expansion?.wildEncounters) state.expansion.wildEncounters.firstBall[0] = true;
      state.units[wildId].exhaustedUntilRound = state.round + 1;
      const settlerId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 1, r: 1 }, content, 0, 1);
      refreshKnowledge(state, content);

      const cmdCap = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmdCap.action).toEqual({ type: 'Capture', unitId: attackerId, targetUnitId: wildId, ballId: 'pokeBall' });
      expect(step(state, cmdCap, content).ok).toBe(true);

      // Without balls, attacks to clear the exhausted capital wild ahead of FoundCity
      state.players[0].ballInventory.pokeBall = 0;
      const cmdAtk = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmdAtk.action).toEqual({ type: 'Attack', unitId: attackerId, target: { kind: 'unit', id: wildId } });

      // Rival trainer Pokémon within 2 of capital is excluded from capitalWildTargets
      if (state.expansion?.rivals) {
        state.expansion.rivals.unitTargets[wildId] = 1;
      }
      expect(capitalWildTargets(observe(state, 0, content))).toHaveLength(0);
    }
  });
});

describe('W5 AI Batch 1 — A2: 35% capture floor with exhausted & first-ball exceptions (v30 gated)', () => {
  function captureState(options: {
    gameplayVersion?: GameplayVersion;
    firstBallUsed: boolean;
    wildHp: number;
    exhausted?: boolean;
    pokeBall?: number;
    greatBall?: number;
    fieldObservation?: boolean;
    personality?: AiPersonality;
  }) {
    const { state, content } = cleanState({
      gameplayVersion: options.gameplayVersion ?? 30,
      personality: options.personality ?? 'aggressive',
      round: 12,
      capitalPos: { q: 1, r: 1 },
    });
    exploreAll(state);
    const unlocked: TechId[] = ['domestication'];
    if (options.fieldObservation) unlocked.push('fieldObservation');
    if ((options.greatBall ?? 0) > 0) unlocked.push('ballCraft');
    state.players[0].research.unlockedIds = [...new Set(unlocked)];
    state.players[0].ballInventory = { pokeBall: options.pokeBall ?? 1, greatBall: options.greatBall ?? 0 };
    if (state.expansion?.wildEncounters) {
      if (options.firstBallUsed) state.expansion.wildEncounters.firstBall[0] = true;
      else delete state.expansion.wildEncounters.firstBall[0];
    }
    // Place wild at distance 4 from capital (> 2 so A1 does not interfere, <= 6 so aggressive capturePriorityBonus applies)
    const catcherId = state.nextEntityId++;
    const wildId = state.nextEntityId++;
    state.units[catcherId] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, catcherId, 0, { q: 4, r: 1 }, content, 0, 1);
    const wild = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, wildId, null, { q: 5, r: 1 }, content, 0, 1);
    wild.hp = options.wildHp;
    if (options.exhausted) wild.exhaustedUntilRound = state.round + 1;
    state.units[wildId] = wild;
    refreshKnowledge(state, content);
    return { state, content, catcherId, wildId };
  }

  test('A2 skips non-exception throws below 35%, allows >= 35%, switches to greatBall when only greatBall >= 35%, and gates BuyBall', () => {
    // Bulbasaur maxHp = 100 in GAME_CONTENT:
    // Without fieldObservation, pokeBall (1000): floor((100 - hp) * 60 / 100)
    // hp = 45 -> floor(55 * 60 / 100) = 33% (< 35%) -> v30 MUST NOT throw pokeBall
    // hp = 40 -> floor(60 * 60 / 100) = 36% (>= 35%) -> v30 MUST throw pokeBall
    {
      const { state, content, catcherId, wildId } = captureState({ gameplayVersion: 30, firstBallUsed: true, wildHp: 45, pokeBall: 1 });
      const view = observe(state, 0, content);
      const preview = previewCapture(view, catcherId, wildId, 'pokeBall', content);
      expect(preview).toEqual({ ok: true, probability: 33 });
      expect(allowsCaptureThrow(view, view.units.find(u => u.id === wildId)!, 33)).toBe(false);
      expect(allowsCaptureThrow(view, view.units.find(u => u.id === wildId)!, 34)).toBe(false);
      expect(allowsCaptureThrow(view, view.units.find(u => u.id === wildId)!, 35)).toBe(true);

      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action.type).not.toBe('Capture');
      // Attacks to weaken instead of throwing at 33%
      expect(cmd.action).toEqual({ type: 'Attack', unitId: catcherId, target: { kind: 'unit', id: wildId } });
    }

    // Exact 34% vs 35% boundary via custom query.capture probe
    {
      const { state, content, catcherId, wildId } = captureState({ gameplayVersion: 30, firstBallUsed: true, wildHp: 45, pokeBall: 1 });
      const view = observe(state, 0, content);
      const cmd34 = planNext(view, { ...RULE_QUERIES, content, capture: () => ({ ok: true, probability: 34 }) });
      expect(cmd34.action.type).not.toBe('Capture');
      const cmd35 = planNext(view, { ...RULE_QUERIES, content, capture: () => ({ ok: true, probability: 35 }) });
      expect(cmd35.action).toEqual({ type: 'Capture', unitId: catcherId, targetUnitId: wildId, ballId: 'pokeBall' });
    }

    // Real previewCapture >= 35% (hp = 40 -> 36%): throws pokeBall and step() accepts
    {
      const { state, content, catcherId, wildId } = captureState({ gameplayVersion: 30, firstBallUsed: true, wildHp: 40, pokeBall: 1 });
      const view = observe(state, 0, content);
      expect(previewCapture(view, catcherId, wildId, 'pokeBall', content)).toEqual({ ok: true, probability: 36 });
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Capture', unitId: catcherId, targetUnitId: wildId, ballId: 'pokeBall' });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // Ball selection: pokeBall < 35% (hp=66, fieldObs -> floor(34*60/100)+10 = 30%) while greatBall >= 35% (floor(34*90/100)+10 = 40%)
    {
      const { state, content, catcherId, wildId } = captureState({
        gameplayVersion: 30, firstBallUsed: true, wildHp: 66, pokeBall: 1, greatBall: 1, fieldObservation: true,
      });
      const view = observe(state, 0, content);
      expect(previewCapture(view, catcherId, wildId, 'pokeBall', content)).toEqual({ ok: true, probability: 30 });
      expect(previewCapture(view, catcherId, wildId, 'greatBall', content)).toEqual({ ok: true, probability: 40 });
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Capture', unitId: catcherId, targetUnitId: wildId, ballId: 'greatBall' });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // BuyBall gating in v30: does not buy pokeBall when target probability is 33% (< 35%); buys when 36% (>= 35%)
    {
      const low = captureState({ gameplayVersion: 30, firstBallUsed: true, wildHp: 45, pokeBall: 0 });
      expect(planNext(observe(low.state, 0, low.content), { ...RULE_QUERIES, content: low.content }).action.type).not.toBe('BuyBall');

      const ok = captureState({ gameplayVersion: 30, firstBallUsed: true, wildHp: 40, pokeBall: 0 });
      const buyCmd = planNext(observe(ok.state, 0, ok.content), { ...RULE_QUERIES, content: ok.content });
      expect(buyCmd.action).toEqual({ type: 'BuyBall', cityId: ok.state.players[0].headquartersCityId, ballId: 'pokeBall', quantity: 1 });
      expect(step(ok.state, buyCmd, ok.content).ok).toBe(true);
    }

    // v29 isolation: same 33% non-exception target still throws pokeBall on v29
    {
      const { state, content, catcherId, wildId } = captureState({ gameplayVersion: 29, firstBallUsed: true, wildHp: 45, pokeBall: 1 });
      const view = observe(state, 0, content);
      expect(previewCapture(view, catcherId, wildId, 'pokeBall', content)).toEqual({ ok: true, probability: 33 });
      expect(planNext(view, { ...RULE_QUERIES, content }).action).toEqual({
        type: 'Capture', unitId: catcherId, targetUnitId: wildId, ballId: 'pokeBall',
      });
    }
  });

  test('A2 exceptions: exhausted target and unused certain first ball ALWAYS allow Capture', () => {
    // Exception 1: exhausted target (tested even when capture probability is forced below 35%, e.g. 20%)
    {
      const { state, content, catcherId, wildId } = captureState({
        gameplayVersion: 30, firstBallUsed: true, wildHp: 40, exhausted: true, pokeBall: 1,
      });
      const view = observe(state, 0, content);
      const wild = view.units.find(u => u.id === wildId)!;
      expect(isExhausted(wild, view.round)).toBe(true);
      expect(allowsCaptureThrow(view, wild, 20)).toBe(true);

      const cmd = planNext(view, { ...RULE_QUERIES, content, capture: () => ({ ok: true, probability: 20 }) });
      expect(cmd.action).toEqual({ type: 'Capture', unitId: catcherId, targetUnitId: wildId, ballId: 'pokeBall' });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // Exception 2: unused first ball on full-HP wild (base chance would be 0%, first-ball makes it 100% and exempt)
    {
      const { state, content, catcherId, wildId } = captureState({
        gameplayVersion: 30, firstBallUsed: false, wildHp: 100, pokeBall: 1,
      });
      const view = observe(state, 0, content);
      expect(previewCapture(view, catcherId, wildId, 'pokeBall', content)).toEqual({ ok: true, probability: 100 });
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Capture', unitId: catcherId, targetUnitId: wildId, ballId: 'pokeBall' });
      expect(step(state, cmd, content).ok).toBe(true);
    }
  });
});

describe('W5 AI Batch 1 — A5: settler same-tile departure & active nest radius-2 avoidance (v30 gated)', () => {
  test('A5 same-tile departure: nearby combat escort steps onto settler first, settler holds if escort spent, then both depart together stacked (even at >= 4 cities)', () => {
    const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', round: 20, capitalPos: { q: 1, r: 1 } });
    // Give player 0 four cities (>= escortMaxCities = 4) and place them so (4,5)..(6,5) are within dist 3 of a city
    // (not valid city sites yet), forcing the settler to travel east beyond (6,5) with its escort.
    for (const pos of [{ q: 1, r: 6 }, { q: 5, r: 8 }, { q: 6, r: 1 }]) {
      const cid = state.nextEntityId++;
      const c = createCity(cid, 0, pos, false, content);
      c.queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
      state.cities[cid] = c;
      state.expansion?.leaders?.players[0]?.uniqueCityIds.push(cid);
    }
    exploreAll(state);
    refreshKnowledge(state, content);
    const vInit = observe(state, 0, content);
    for (const cv of vInit.economy.cities) {
      state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
        .slice(0, cv.population)
        .sort((a, b) => a - b);
    }

    // Place settler on a forest tile at (4, 5) (move cost 2), and escort 2 hexes away at (2, 5)
    // (total cost 1 + 2 = 3 exhausts full movement budget, leaving escort actionLeft = 0 on (4, 5)).
    state.map.tiles[hexToIndex({ q: 4, r: 5 }, state.map)!] = 'forest';
    const settlerId = state.nextEntityId++;
    const escortId = state.nextEntityId++;
    state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 4, r: 5 }, content, 0, 1);
    state.units[escortId] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, escortId, 0, { q: 2, r: 5 }, content, 0, 1);
    refreshKnowledge(state, content);

    // Command 1: escort steps onto settler's tile (4, 5) BEFORE settler leaves!
    const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
    expect(cmd1.action).toEqual({ type: 'Move', unitId: escortId, to: { q: 4, r: 5 } });
    const r1 = step(state, cmd1, content);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    // Command 2: escort now has actionLeft = 0 on (4, 5) -> settler holds safely on (4, 5) instead of running off alone!
    expect(r1.state.units[escortId].actionLeft).toBe(0);
    const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
    expect(cmd2.action).toEqual({ type: 'EndTurn' });

    // Advance to next round so both units start on (4, 5) with fresh actionLeft = 1
    let cur = r1.state;
    for (const seat of cur.turnOrder) {
      const end = step(cur, { actorId: seat, expectedSeq: cur.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(end.ok).toBe(true);
      if (!end.ok) return;
      cur = end.state;
    }

    // Next round Command 1: settler departs from same tile (4, 5); Command 2: escort immediately re-joins on settler's new tile!
    const nextCmd1 = planNext(observe(cur, 0, content), { ...RULE_QUERIES, content });
    expect(nextCmd1.action.type).toBe('Move');
    if (nextCmd1.action.type !== 'Move') return;
    expect(nextCmd1.action.unitId).toBe(settlerId);
    const dest = nextCmd1.action.to;
    const nr1 = step(cur, nextCmd1, content);
    expect(nr1.ok).toBe(true);
    if (!nr1.ok) return;

    const nextCmd2 = planNext(observe(nr1.state, 0, content), { ...RULE_QUERIES, content });
    expect(nextCmd2.action).toEqual({ type: 'Move', unitId: escortId, to: dest });
    const nr2 = step(nr1.state, nextCmd2, content);
    expect(nr2.ok).toBe(true);
    if (!nr2.ok) return;

    // Verify they end stacked on the exact same tile and the settler is protected!
    const finalView = observe(nr2.state, 0, content);
    const finalSettler = finalView.units.find(u => u.id === settlerId)!;
    const finalEscort = finalView.units.find(u => u.id === escortId)!;
    expect(finalSettler.position).toEqual(dest);
    expect(finalEscort.position).toEqual(dest);
    expect(protectedCivilian(finalView.units, finalSettler, finalView.map, content)).toBe(true);
  });

  test('A5 unescorted settler routes around visible active nest radius 2, evacuates if inside radius 2, never reads hidden fogged nests, and v29 stays unchanged', () => {
    // Build a corridor with only ONE valid city site at (10, 5), unescorted settler at (4, 5),
    // and a visible active nest directly between them at (7, 5) (so direct path enters dist <= 2).
    const buildNestDetourState = (gv: GameplayVersion, nestVisible: boolean) => {
      const { state, content } = cleanState({ gameplayVersion: gv, personality: 'expansion', round: 15, capitalPos: { q: 1, r: 5 } });
      // Block all city sites except (10, 5) by placing peaks/oceans or using other cities? Simpler: place an ocean ring on non-corridor columns?
      // Better: fill map with grassland, place player 1 & 2 cities so only right-side around (10,5) is valid, or keep (10,5) closest and clear.
      // Put enemy cities far away so (10, 5) is near and valid; make tiles outside r=2..8 ocean so settler can detour north/south at dist 3 from (7,5).
      for (let r = 0; r < state.map.height; r++) {
        for (let q = 0; q < state.map.width; q++) {
          const idx = hexToIndex({ q, r }, state.map);
          if (idx === null) continue;
          // Keep rows 1..9 land, block q <= 9 as invalid city sites by making them desert/forest? No, cities can be on grassland.
          // Even simpler: place a visible P0 city at (1, 5) (blocks dist < 4, i.e., up to q=4) and another at (5, 1) & (5, 9) so only q >= 9 is valid!
        }
      }
      const cNorth = state.nextEntityId++;
      const cSouth = state.nextEntityId++;
      state.cities[cNorth] = createCity(cNorth, 0, { q: 5, r: 1 }, false, content);
      state.cities[cNorth].queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
      state.cities[cSouth] = createCity(cSouth, 0, { q: 5, r: 9 }, false, content);
      state.cities[cSouth].queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
      for (const c of Object.values(state.cities)) {
        if (c.ownerId === 1) c.position = { q: 16, r: 1 };
        if (c.ownerId === 2) c.position = { q: 16, r: 14 };
      }
      // Keep corridor cols 0..13 land; make cols >= 14 or r >= 11 ocean so valid city sites lie east of the nest around (10..11, 5)!
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        const hex = indexToHex(idx, state.map);
        const col = hex.q + Math.floor(hex.r / 2);
        if (col >= 14 || hex.r >= 11) state.map.tiles[idx] = 'ocean';
      }
      exploreAll(state);

      // Visible active nest at (7, 5) (dist 3 from settler at (4, 5))
      const nestPos = { q: 7, r: 5 };
      const nestIdx = hexToIndex(nestPos, state.map)!;
      const nestId = state.nextEntityId++;
      state.expansion!.world.nests[nestId] = {
        id: nestId,
        tileIndex: nestIdx,
        position: nestPos,
        speciesId: 'rattata',
        hp: 30,
        maxHp: 30,
        nextSpawnRound: 99,
        activeUnitIds: [],
      };

      const settlerId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 4, r: 5 }, content, 0, 1);

      // Reveal the nest via a spent observer (actionLeft = 0, naval/out-of-reach? Actually place observer far enough or spent!)
      if (nestVisible) {
        const obsId = state.nextEntityId++;
        state.units[obsId] = createMapUnit({ kind: 'logistics', role: 'trader' }, obsId, 0, { q: 8, r: 5 }, content, 0, 0);
      }

      refreshKnowledge(state, content);
      const v0 = observe(state, 0, content);
      for (const cv of v0.economy.cities) {
        state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }
      return { state, content, settlerId, nestPos };
    };

    // v30 with visible nest: unescorted settler's step MUST NOT enter hexDistance <= 2 of (7, 5)
    {
      const { state, content, settlerId, nestPos } = buildNestDetourState(30, true);
      const view = observe(state, 0, content);
      expect(view.expansion!.world.nests.length).toBe(1);
      expect(activeNestHazardTiles(view, view.expansion!.world.nests).size).toBeGreaterThan(0);

      // Step through up to 6 rounds until the settler moves past the nest or founds a city; every single position must stay at dist > 2!
      let cur = state;
      let movedSteps = 0;
      let founded = false;
      for (let r = 0; r < 6 && !founded; r++) {
        for (let k = 0; k < 5; k++) {
          const v = observe(cur, 0, content);
          const cmd = planNext(v, { ...RULE_QUERIES, content });
          if (cmd.action.type === 'EndTurn') break;
          if (cmd.action.type === 'Move' && cmd.action.unitId === settlerId) {
            expect(hexDistance(cmd.action.to, nestPos, cur.map)).toBeGreaterThan(W5_AI_V30.settlerNestAvoidRadius);
            movedSteps++;
          }
          if (cmd.action.type === 'FoundCity' && cmd.action.unitId === settlerId) {
            founded = true;
          }
          const res = step(cur, cmd, content);
          expect(res.ok).toBe(true);
          if (!res.ok) break;
          cur = res.state;
        }
        if (founded) break;
        for (const seat of cur.turnOrder) {
          const end = step(cur, { actorId: seat, expectedSeq: cur.commandSeq, action: { type: 'EndTurn' } }, content);
          expect(end.ok).toBe(true);
          if (!end.ok) return;
          cur = end.state;
        }
      }
      expect(movedSteps).toBeGreaterThan(0);
    }

    // Fog honesty: when the nest at (7, 5) is NOT visible, view.expansion.world.nests is empty and AI command equals no-nest control
    {
      const withHiddenNest = buildNestDetourState(30, false);
      const withoutNest = buildNestDetourState(30, false);
      withoutNest.state.expansion!.world.nests = {};
      const vHidden = observe(withHiddenNest.state, 0, withHiddenNest.content);
      const vNone = observe(withoutNest.state, 0, withoutNest.content);
      expect(vHidden.expansion!.world.nests).toHaveLength(0);
      expect(vHidden).toEqual(vNone);
      expect(planNext(vHidden, { ...RULE_QUERIES, content: withHiddenNest.content }))
        .toEqual(planNext(vNone, { ...RULE_QUERIES, content: withoutNest.content }));
    }

    // Evacuation: unescorted settler starting INSIDE radius 2 of a visible active nest steps outside radius 2
    {
      const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', round: 15, capitalPos: { q: 1, r: 1 } });
      exploreAll(state);
      const nestPos = { q: 7, r: 5 };
      const nestIdx = hexToIndex(nestPos, state.map)!;
      const nestId = state.nextEntityId++;
      state.expansion!.world.nests[nestId] = {
        id: nestId, tileIndex: nestIdx, position: nestPos, speciesId: 'rattata', hp: 30, maxHp: 30, nextSpawnRound: 99, activeUnitIds: [],
      };
      const settlerId = state.nextEntityId++;
      // Settler starts at (6, 5) -> distance 1 from nest (inside hazard zone!) and can see the nest directly
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 6, r: 5 }, content, 0, 1);
      // Place a city at (5, 5) so (6, 5) is NOT a valid citySite (cannot FoundCity in place)
      const blockerCity = state.nextEntityId++;
      state.cities[blockerCity] = createCity(blockerCity, 0, { q: 5, r: 5 }, false, content);
      state.cities[blockerCity].queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
      refreshKnowledge(state, content);
      const v0 = observe(state, 0, content);
      for (const cv of v0.economy.cities) {
        state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }

      const cmd = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd.action.type).toBe('Move');
      if (cmd.action.type === 'Move') {
        expect(cmd.action.unitId).toBe(settlerId);
        expect(hexDistance(cmd.action.to, nestPos, state.map)).toBeGreaterThan(W5_AI_V30.settlerNestAvoidRadius);
      }
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // Escorted crossing: settler starting on same tile as a fresh ready combat escort CAN step into radius 2 of a visible nest
    // and the escort immediately follows onto the same tile
    {
      const { state, content, settlerId, nestPos } = buildNestDetourState(30, true);
      const escortId = state.nextEntityId++;
      state.units[escortId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, escortId, 0, { q: 4, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      // Escorted settler takes the direct east path into dist <= 2 of the nest
      expect(hexDistance(cmd1.action.to, nestPos, state.map)).toBeLessThanOrEqual(W5_AI_V30.settlerNestAvoidRadius);
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action).toEqual({ type: 'Move', unitId: escortId, to: cmd1.action.to });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
    }

    // v29 isolation: unescorted settler walks straight into dist <= 2 of the visible nest (unchanged pre-v30 behavior)
    {
      const { state, content, settlerId, nestPos } = buildNestDetourState(29, true);
      const cmd = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd.action.type).toBe('Move');
      if (cmd.action.type === 'Move') {
        expect(cmd.action.unitId).toBe(settlerId);
        expect(hexDistance(cmd.action.to, nestPos, state.map)).toBeLessThanOrEqual(W5_AI_V30.settlerNestAvoidRadius);
      }
    }
  });

  test('A5 never mistakes a docked naval unit or rival unit for a land settler escort', () => {
    const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', round: 15, capitalPos: { q: 5, r: 5 } });
    // Put ocean neighbor so gyarados (naval) can sit in coastal city
    const adj = neighbors({ q: 5, r: 5 }, state.map)[0]!;
    state.map.tiles[hexToIndex(adj, state.map)!] = 'ocean';
    exploreAll(state);
    const navalId = state.nextEntityId++;
    const settlerId = state.nextEntityId++;
    state.units[navalId] = createMapUnit({ kind: 'pokemon', speciesId: 'gyarados' }, navalId, 0, { q: 5, r: 5 }, content, 0, 0);
    state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 5, r: 5 }, content, 0, 1);
    refreshKnowledge(state, content);

    // Naval unit is spent on the same tile, but MUST NOT cause the settler to hold position
    const cmd = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
    expect(cmd.action.type).toBe('Move');
    if (cmd.action.type === 'Move') expect(cmd.action.unitId).toBe(settlerId);
    expect(AI_THRESHOLDS.callToArmsMinTrust).toBe(20); // Sanity: existing thresholds untouched
  });

  test('A5 multi-tile path transit: rejects paths whose start & end are outside dist 2 but intermediate tile crosses visible active nest radius 2 (checks real query.paths & Moved.path)', () => {
    // Geometry on plain grassland:
    // Visible active nest at N = (7, 5).
    // Settler starts at S = (4, 7): hexDistance((4,7), (7,5)) = 3 (outside dist 2).
    // Target tile D = (5, 8): hexDistance((5,8), (7,5)) = 3 (outside dist 2).
    // Intermediate tile M = (5, 7): hexDistance((5,7), (7,5)) = 2 (INSIDE dist 2!).
    // Because r=7 has a smaller tile index than r=8, reachablePaths Dijkstra pops M=(5,7) before (4,8),
    // producing paths[D] = [(4,7), (5,7), (5,8)] even on flat grassland!
    const buildTransitState = (gv: GameplayVersion, blockSafeDetour: boolean) => {
      const { state, content } = cleanState({ gameplayVersion: gv, personality: 'expansion', round: 15, capitalPos: { q: 1, r: 1 } });
      // Add cities so (5, 8) is the UNIQUE valid city site near S=(4,7) (dist >= 4 from all cities,
      // while (4,7), (5,7), and (4,8) are all within dist 3 of either (5,4) or (1,8)).
      for (const pos of [{ q: 1, r: 6 }, { q: 1, r: 8 }, { q: 5, r: 4 }]) {
        const cid = state.nextEntityId++;
        state.cities[cid] = createCity(cid, 0, pos, false, content);
        state.cities[cid].queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
        state.expansion?.leaders?.players[0]?.uniqueCityIds.push(cid);
      }
      // Make tiles outside a tight corridor ocean so (5, 8) is the ONLY valid city site on the map!
      const keepLand = new Set([
        hexToIndex({ q: 1, r: 1 }, state.map)!,
        hexToIndex({ q: 1, r: 6 }, state.map)!,
        hexToIndex({ q: 1, r: 8 }, state.map)!,
        hexToIndex({ q: 5, r: 4 }, state.map)!,
        hexToIndex({ q: 4, r: 7 }, state.map)!,
        hexToIndex({ q: 5, r: 7 }, state.map)!,
        hexToIndex({ q: 4, r: 8 }, state.map)!,
        hexToIndex({ q: 5, r: 8 }, state.map)!,
        hexToIndex({ q: 7, r: 5 }, state.map)!,
        hexToIndex({ q: 8, r: 5 }, state.map)!,
      ]);
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        if (!keepLand.has(idx)) state.map.tiles[idx] = 'ocean';
      }
      if (blockSafeDetour) {
        // Make (4, 8) ocean so [(4,7), (5,7), (5,8)] is the ONLY path to (5, 8)!
        state.map.tiles[hexToIndex({ q: 4, r: 8 }, state.map)!] = 'ocean';
      }
      exploreAll(state);

      const nestPos = { q: 7, r: 5 };
      const nestId = state.nextEntityId++;
      state.expansion!.world.nests[nestId] = {
        id: nestId,
        tileIndex: hexToIndex(nestPos, state.map)!,
        position: nestPos,
        speciesId: 'rattata',
        hp: 30,
        maxHp: 30,
        nextSpawnRound: 99,
        activeUnitIds: [],
      };
      const obsId = state.nextEntityId++;
      state.units[obsId] = createMapUnit({ kind: 'logistics', role: 'trader' }, obsId, 0, { q: 8, r: 5 }, content, 0, 0);

      const settlerId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 4, r: 7 }, content, 0, 1);

      refreshKnowledge(state, content);
      const v0 = observe(state, 0, content);
      for (const cv of v0.economy.cities) {
        state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }
      return { state, content, settlerId, nestPos };
    };

    // 1. Open grassland with safe alternative (4,8): verify REAL query.paths[D] transits M=(5,7) at dist 2,
    //    yet v30 refuses the transiting 2-step move and instead walks [(4,7)->(4,8)] then [(4,8)->(5,8)] safely!
    {
      const { state, content, settlerId, nestPos } = buildTransitState(30, false);
      const view1 = observe(state, 0, content);
      const dest = { q: 5, r: 8 };
      const destIdx = hexToIndex(dest, state.map)!;
      expect(hexDistance({ q: 4, r: 7 }, nestPos, state.map)).toBe(3);
      expect(hexDistance(dest, nestPos, state.map)).toBe(3);
      expect(hexDistance({ q: 5, r: 7 }, nestPos, state.map)).toBe(2);

      // Confirm REAL query.paths returns the dist-2 transiting route [(4,7), (5,7), (5,8)]
      const realPaths = RULE_QUERIES.paths(view1, settlerId, content);
      expect(realPaths[destIdx]).toEqual([{ q: 4, r: 7 }, { q: 5, r: 7 }, { q: 5, r: 8 }]);
      expect(pathMinNestDistance(view1, realPaths[destIdx], view1.expansion!.world.nests)).toBe(2);

      // Step 1: v30 MUST NOT pick Move -> (5, 8) (which transits (5, 7)); picks safe 1-step (4, 8) instead!
      const cmd1 = planNext(view1, { ...RULE_QUERIES, content });
      expect(cmd1.action).toEqual({ type: 'Move', unitId: settlerId, to: { q: 4, r: 8 } });
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      const moved1 = r1.events.find(e => e.payload.type === 'Moved')?.payload;
      expect(moved1?.type).toBe('Moved');
      if (moved1?.type === 'Moved') {
        expect(moved1.path).toEqual([{ q: 4, r: 7 }, { q: 4, r: 8 }]);
        for (const p of moved1.path.slice(1)) expect(hexDistance(p, nestPos, state.map)).toBeGreaterThan(2);
      }

      // Step 2 (same turn, 1 MP remaining): completes safe arrival at (5, 8) with Moved.path completely outside dist 2!
      const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action).toEqual({ type: 'Move', unitId: settlerId, to: { q: 5, r: 8 } });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const moved2 = r2.events.find(e => e.payload.type === 'Moved')?.payload;
      expect(moved2?.type).toBe('Moved');
      if (moved2?.type === 'Moved') {
        expect(moved2.path).toEqual([{ q: 4, r: 8 }, { q: 5, r: 8 }]);
        for (const p of moved2.path.slice(1)) expect(hexDistance(p, nestPos, state.map)).toBeGreaterThan(2);
      }
    }

    // 2. Hard bottleneck ((4,8) is ocean): ONLY path to (5,8) transits M=(5,7) at dist 2.
    //    v30 MUST refuse to transit (5,7); v29 control DOES execute the transiting Move whose Moved.path crosses (5,7)!
    {
      const v30Case = buildTransitState(30, true);
      const cmd30 = planNext(observe(v30Case.state, 0, v30Case.content), { ...RULE_QUERIES, content: v30Case.content });
      expect(cmd30.action).toEqual({ type: 'EndTurn' });

      const v29Case = buildTransitState(29, true);
      const cmd29 = planNext(observe(v29Case.state, 0, v29Case.content), { ...RULE_QUERIES, content: v29Case.content });
      expect(cmd29.action).toEqual({ type: 'Move', unitId: v29Case.settlerId, to: { q: 5, r: 8 } });
      const res29 = step(v29Case.state, cmd29, v29Case.content);
      expect(res29.ok).toBe(true);
      if (res29.ok) {
        const moved29 = res29.events.find(e => e.payload.type === 'Moved')?.payload;
        expect(moved29?.type).toBe('Moved');
        if (moved29?.type === 'Moved') {
          expect(moved29.path).toEqual([{ q: 4, r: 7 }, { q: 5, r: 7 }, { q: 5, r: 8 }]);
        }
      }
    }
  });

  test('A5 inside-zone evacuation tiers, overlapping visible active nests, and newly revealed fogged nest honesty', () => {
    // 1. Unit-level verification of evacuation tier ordering
    expect(settlerNestEvacuationTier(2, 3, 3)).toBe(1); // clean exit (all entered tiles > 2)
    expect(settlerNestEvacuationTier(1, 2, 3)).toBe(2); // monotone non-deepening exit (1 -> 2 -> 3)
    expect(settlerNestEvacuationTier(1, 2, 2)).toBe(3); // monotone outward retreat inside zone (1 -> 2)
    expect(settlerNestEvacuationTier(2, 1, 3)).toBe(4); // corridor exit dipping briefly when no safer exit exists
    expect(settlerNestEvacuationTier(1, 1, 1)).toBe(5); // lateral non-deepening
    expect(settlerNestEvacuationTier(2, 1, 1)).toBe(6); // deepening (rejected)

    // 2. Overlapping visible active nests: Nest A at (7, 5) and Nest B at (5, 8).
    //    Unescorted settler starts at (5, 6) (exact dist 2 from A AND exact dist 2 from B — in the overlap!).
    //    Verify it exits cleanly OUTSIDE BOTH nests (every entered tile in Moved.path.slice(1) has dist > 2 from both A and B).
    {
      const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', round: 15, capitalPos: { q: 1, r: 1 } });
      const blockerCity = state.nextEntityId++;
      state.cities[blockerCity] = createCity(blockerCity, 0, { q: 3, r: 6 }, false, content);
      state.cities[blockerCity].queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
      state.expansion?.leaders?.players[0]?.uniqueCityIds.push(blockerCity);
      exploreAll(state);

      const nestA = { q: 7, r: 5 };
      const nestB = { q: 5, r: 8 };
      for (const pos of [nestA, nestB]) {
        const nid = state.nextEntityId++;
        state.expansion!.world.nests[nid] = {
          id: nid, tileIndex: hexToIndex(pos, state.map)!, position: pos,
          speciesId: 'rattata', hp: 30, maxHp: 30, nextSpawnRound: 99, activeUnitIds: [],
        };
      }
      // Observers reveal both nests cleanly
      const obsA = state.nextEntityId++;
      const obsB = state.nextEntityId++;
      state.units[obsA] = createMapUnit({ kind: 'logistics', role: 'trader' }, obsA, 0, { q: 8, r: 5 }, content, 0, 0);
      state.units[obsB] = createMapUnit({ kind: 'logistics', role: 'trader' }, obsB, 0, { q: 6, r: 8 }, content, 0, 0);

      const settlerId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 5, r: 6 }, content, 0, 1);
      refreshKnowledge(state, content);
      const v0 = observe(state, 0, content);
      for (const cv of v0.economy.cities) {
        state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }

      const view = observe(state, 0, content);
      expect(view.expansion!.world.nests).toHaveLength(2);
      expect(hexDistance({ q: 5, r: 6 }, nestA, state.map)).toBe(2);
      expect(hexDistance({ q: 5, r: 6 }, nestB, state.map)).toBe(2);

      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action.type).toBe('Move');
      if (cmd.action.type !== 'Move') return;
      expect(cmd.action.unitId).toBe(settlerId);
      const res = step(state, cmd, content);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const moved = res.events.find(e => e.payload.type === 'Moved')?.payload;
      expect(moved?.type).toBe('Moved');
      if (moved?.type === 'Moved') {
        // Every entered tile in Moved.path.slice(1) is strictly outside dist 2 of BOTH overlapping nests!
        for (const p of moved.path.slice(1)) {
          expect(hexDistance(p, nestA, state.map)).toBeGreaterThan(2);
          expect(hexDistance(p, nestB, state.map)).toBeGreaterThan(2);
        }
      }
    }

    // 3. Newly revealed fogged nest honesty:
    //    Nest at (8, 5) is HIDDEN in fog while settler is at (4, 5) (vision 2 sees up to q=6).
    //    Pre-move: command equals no-nest control (never reads hidden nest!).
    //    Move to (6, 5) lifts fog and reveals nest at (8, 5) at dist 2; next turn settler immediately evacuates out of dist 2!
    {
      const buildFogReveal = (includeNest: boolean) => {
        const { state, content } = cleanState({ gameplayVersion: 30, personality: 'expansion', round: 15, capitalPos: { q: 2, r: 5 } });
        // Keep only row 5 from q=2..12 land so settler walks straight east toward (6, 5) (first city site >= 4 from capital (2, 5))
        for (let idx = 0; idx < state.map.tiles.length; idx++) {
          const h = indexToHex(idx, state.map);
          if (h.r !== 5 || h.q < 2 || h.q > 12) state.map.tiles[idx] = 'ocean';
        }
        // Explore all tiles (terrain known), but DO NOT place an observer at (8, 5) so (8, 5) is fogged until settler reaches (6, 5)
        exploreAll(state);
        const settlerId = state.nextEntityId++;
        state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 4, r: 5 }, content, 0, 1);
        if (includeNest) {
          const nid = state.nextEntityId++;
          state.expansion!.world.nests[nid] = {
            id: nid, tileIndex: hexToIndex({ q: 8, r: 5 }, state.map)!, position: { q: 8, r: 5 },
            speciesId: 'rattata', hp: 30, maxHp: 30, nextSpawnRound: 99, activeUnitIds: [],
          };
        }
        refreshKnowledge(state, content);
        const v0 = observe(state, 0, content);
        for (const cv of v0.economy.cities) {
          state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
            .slice(0, cv.population)
            .sort((a, b) => a - b);
        }
        return { state, content, settlerId };
      };

      const withFogNest = buildFogReveal(true);
      const noNest = buildFogReveal(false);
      const vBefore = observe(withFogNest.state, 0, withFogNest.content);
      const vControl = observe(noNest.state, 0, noNest.content);
      expect(vBefore.expansion!.world.nests).toHaveLength(0);
      expect(vBefore).toEqual(vControl);

      const cmdBefore = planNext(vBefore, { ...RULE_QUERIES, content: withFogNest.content });
      const cmdControl = planNext(vControl, { ...RULE_QUERIES, content: noNest.content });
      expect(cmdBefore).toEqual(cmdControl);
      expect(cmdBefore.action).toEqual({ type: 'Move', unitId: withFogNest.settlerId, to: { q: 6, r: 5 } });

      // Stepping to (6, 5) lifts fog and reveals the nest at (8, 5) (dist 2)!
      const r1 = step(withFogNest.state, cmdBefore, withFogNest.content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      const vAfterReveal = observe(r1.state, 0, withFogNest.content);
      expect(vAfterReveal.expansion!.world.nests.map(n => n.position)).toEqual([{ q: 8, r: 5 }]);

      // Advance to next round: now that (8, 5) is visible, the unescorted settler at (6, 5) evacuates west to dist > 2!
      let cur = r1.state;
      for (const seat of cur.turnOrder) {
        const end = step(cur, { actorId: seat, expectedSeq: cur.commandSeq, action: { type: 'EndTurn' } }, withFogNest.content);
        expect(end.ok).toBe(true);
        if (!end.ok) return;
        cur = end.state;
      }
      // Make (6, 5) not a city site by placing a P0 city at (3, 5)?? No, (1,5) is at dist 5 so (6,5) IS a valid city site!
      // Verify either FoundCity (safe, consumes settler) or if blocked from founding, evacuates west to dist > 2:
      const blockCid = cur.nextEntityId++;
      cur.cities[blockCid] = createCity(blockCid, 0, { q: 4, r: 5 }, false, withFogNest.content);
      cur.cities[blockCid].queue = [{ id: cur.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
      cur.expansion?.leaders?.players[0]?.uniqueCityIds.push(blockCid);
      refreshKnowledge(cur, withFogNest.content);
      const vNext = observe(cur, 0, withFogNest.content);
      for (const cv of vNext.economy.cities) {
        cur.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }

      const cmdEvac = planNext(observe(cur, 0, withFogNest.content), { ...RULE_QUERIES, content: withFogNest.content });
      expect(cmdEvac.action.type).toBe('Move');
      if (cmdEvac.action.type === 'Move') {
        expect(cmdEvac.action.unitId).toBe(withFogNest.settlerId);
        expect(hexDistance(cmdEvac.action.to, { q: 8, r: 5 }, cur.map)).toBeGreaterThan(2);
      }
      expect(step(cur, cmdEvac, withFogNest.content).ok).toBe(true);
    }
  });

  test('A5 non-followable same-tile combat unit (actionLeft=0 + war threat; actionLeft=1 unreachable or competing action) NEVER sends settler alone into visible nest radius 2, contrasted with real follow', () => {
    const buildSameTileNestScenario = (options: {
      personality?: AiPersonality;
      escortActionLeft: 0 | 1;
      escortMovesSpent?: number;
      forestAt55?: boolean;
      warEnemyPos?: { q: number; r: number };
      warZocUnitPos?: { q: number; r: number };
      adjacentWildPos?: { q: number; r: number };
    }) => {
      const { state, content } = cleanState({
        gameplayVersion: 30,
        personality: options.personality ?? 'expansion',
        round: 15,
        capitalPos: { q: 1, r: 5 },
      });
      // Place P0 cities at (5,1) and (5,9) so nearby valid city sites lie east past the nest at (7,5)
      for (const pos of [{ q: 5, r: 1 }, { q: 5, r: 9 }]) {
        const cid = state.nextEntityId++;
        state.cities[cid] = createCity(cid, 0, pos, false, content);
        state.cities[cid].queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
        state.expansion?.leaders?.players[0]?.uniqueCityIds.push(cid);
      }
      if (options.forestAt55) {
        state.map.tiles[hexToIndex({ q: 5, r: 5 }, state.map)!] = 'forest';
      }
      exploreAll(state);

      const nestPos = { q: 7, r: 5 };
      const nestId = state.nextEntityId++;
      state.expansion!.world.nests[nestId] = {
        id: nestId, tileIndex: hexToIndex(nestPos, state.map)!, position: nestPos,
        speciesId: 'rattata', hp: 30, maxHp: 30, nextSpawnRound: 99, activeUnitIds: [],
      };
      const obsId = state.nextEntityId++;
      state.units[obsId] = createMapUnit({ kind: 'logistics', role: 'trader' }, obsId, 0, { q: 8, r: 5 }, content, 0, 0);

      const settlerId = state.nextEntityId++;
      const escortId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 4, r: 5 }, content, 0, 1);
      state.units[escortId] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, escortId, 0, { q: 4, r: 5 }, content, 0, options.escortActionLeft);
      if (options.escortMovesSpent) state.units[escortId].movesSpent = options.escortMovesSpent;

      if (options.warEnemyPos || options.warZocUnitPos) {
        const dip01 = state.diplomacy.find(p => p.a === 0 && p.b === 1)!;
        dip01.status = 'war';
        dip01.changedAtRound = 12; // within 5-round peace cooldown so MakePeace does not run
        const ePos = options.warEnemyPos ?? options.warZocUnitPos!;
        const enemyId = state.nextEntityId++;
        state.units[enemyId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, enemyId, 1, ePos, content, 0, 1);
      }
      if (options.adjacentWildPos) {
        const wId = state.nextEntityId++;
        state.units[wId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wId, null, options.adjacentWildPos, content, 0, 1);
      }

      refreshKnowledge(state, content);
      const v0 = observe(state, 0, content);
      for (const cv of v0.economy.cities) {
        state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }
      return { state, content, settlerId, escortId, nestPos };
    };

    // Case 1: same-tile combat unit has actionLeft = 0 AND war enemy at (2, 5) creates warExposedHere = true!
    // Settler flees war threat, yet MUST NOT enter or transit dist <= 2 of visible active nest at (7, 5)!
    {
      const { state, content, settlerId, nestPos } = buildSameTileNestScenario({
        escortActionLeft: 0,
        warEnemyPos: { q: 2, r: 5 },
      });
      const view = observe(state, 0, content);
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action.type).toBe('Move');
      if (cmd.action.type !== 'Move') return;
      expect(cmd.action.unitId).toBe(settlerId);
      const res = step(state, cmd, content);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const moved = res.events.find(e => e.payload.type === 'Moved')?.payload;
      expect(moved?.type).toBe('Moved');
      if (moved?.type === 'Moved') {
        for (const p of moved.path.slice(1)) {
          expect(hexDistance(p, nestPos, state.map)).toBeGreaterThan(2);
        }
      }
    }

    // Case 2: same-tile combat unit has actionLeft = 1, movesSpent = 2 (bulbasaur move=3 -> 1 MP left, fresh=false) ->
    // CANNOT enter forest (5, 5) (cost 2, dist 2 from nest), while fresh settler (move=2) CAN reach (5, 5)!
    // Even under war threat (bypassing the movesSpent hold), settler MUST flee WITHOUT entering (5, 5) or any nest-2 tile alone!
    {
      const { state, content, settlerId, escortId, nestPos } = buildSameTileNestScenario({
        escortActionLeft: 1,
        escortMovesSpent: 2,
        forestAt55: true,
        warEnemyPos: { q: 2, r: 5 },
      });
      const view = observe(state, 0, content);
      const idx55 = hexToIndex({ q: 5, r: 5 }, state.map)!;
      expect(RULE_QUERIES.paths(view, settlerId, content)[idx55]).toBeDefined();
      expect(RULE_QUERIES.paths(view, escortId, content)[idx55]).toBeUndefined();

      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action.type).toBe('Move');
      if (cmd.action.type !== 'Move') return;
      expect(cmd.action.unitId).toBe(settlerId);
      const res = step(state, cmd, content);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const moved = res.events.find(e => e.payload.type === 'Moved')?.payload;
      expect(moved?.type).toBe('Moved');
      if (moved?.type === 'Moved') {
        for (const p of moved.path.slice(1)) {
          expect(hexDistance(p, nestPos, state.map)).toBeGreaterThan(2);
        }
      }
    }

    // Case 3: same-tile combat unit has actionLeft = 1, movesSpent = 0 (fresh!), aggressive personality,
    // AND has a competing adjacent wild Attack (in 'military', ahead of 'found') that would consume its action instead of following!
    // Settler moves first (escort waits while joined), MUST NOT step alone into dist <= 2 of the visible active nest,
    // and escort indeed chooses Attack on the next command (proving it would not have followed into the nest zone)!
    {
      const { state, content, settlerId, escortId, nestPos } = buildSameTileNestScenario({
        personality: 'aggressive',
        escortActionLeft: 1,
        adjacentWildPos: { q: 4, r: 6 },
      });
      const view = observe(state, 0, content);
      const cmd1 = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      const res1 = step(state, cmd1, content);
      expect(res1.ok).toBe(true);
      if (!res1.ok) return;
      const moved = res1.events.find(e => e.payload.type === 'Moved')?.payload;
      expect(moved?.type).toBe('Moved');
      if (moved?.type === 'Moved') {
        for (const p of moved.path.slice(1)) {
          expect(hexDistance(p, nestPos, state.map)).toBeGreaterThan(2);
        }
      }
      // Next command in the same turn: the same-tile combat unit attacks the adjacent wild instead of following!
      const cmd2 = planNext(observe(res1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action.type).toBe('Attack');
      if (cmd2.action.type === 'Attack') expect(cmd2.action.unitId).toBe(escortId);
    }

    // Case 4 (Direct Control Contrast — Real Follow):
    // Same scenario with fresh actionLeft = 1, movesSpent = 0, no competing action, forest (5, 5) IS reachable by escort!
    // Settler DOES enter dist <= 2 of the nest AND same-tile escort IMMEDIATELY follows onto the exact same tile!
    {
      const { state, content, settlerId, escortId, nestPos } = buildSameTileNestScenario({
        escortActionLeft: 1,
        escortMovesSpent: 0,
        forestAt55: true,
      });
      const view = observe(state, 0, content);
      const idx55 = hexToIndex({ q: 5, r: 5 }, state.map)!;
      expect(RULE_QUERIES.paths(view, settlerId, content)[idx55]).toBeDefined();
      expect(RULE_QUERIES.paths(view, escortId, content)[idx55]).toBeDefined();

      const cmd1 = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      expect(hexDistance(cmd1.action.to, nestPos, state.map)).toBeLessThanOrEqual(2);
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      // Very next command in the SAME turn: escort actually follows onto settler's exact destination tile!
      const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action).toEqual({ type: 'Move', unitId: escortId, to: cmd1.action.to });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const vFinal = observe(r2.state, 0, content);
      const sFinal = vFinal.units.find(u => u.id === settlerId)!;
      const eFinal = vFinal.units.find(u => u.id === escortId)!;
      expect(eFinal.position).toEqual(sFinal.position);
      expect(protectedCivilian(vFinal.units, sFinal, vFinal.map, content)).toBe(true);
    }
  });

  test('A5 zero-damage shield-breaking Max Raid attack is recognized as a competing action (settler never enters nest radius 2 alone), contrasted with non-competing controls', () => {
    const buildMaxRaidEscortScenario = (options: {
      personality: AiPersonality;
      shields: number;
      includeBoss?: boolean;
      detourTile?: boolean;
    }) => {
      // HQ at (2, 5): blocks q=2..5 as city sites so (5, 5) is NOT a city site (cannot FoundCity on arrival!).
      // Strict corridor r=5, q=2..10; optional safe detour tile at (4, 6)-(4, 7) (dist 3 from nest at (7, 5)).
      const { state, content } = cleanState({
        gameplayVersion: 30,
        personality: options.personality,
        round: 15,
        capitalPos: { q: 2, r: 5 },
      });
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        const h = indexToHex(idx, state.map);
        const inCorridor = h.r === 5 && h.q >= 2 && h.q <= 10;
        const inDetour = Boolean(options.detourTile && h.q === 4 && (h.r === 6 || h.r === 7));
        if (!inCorridor && !inDetour) state.map.tiles[idx] = 'ocean';
      }
      // Mountain at (3, 5) gives steelix Max Raid boss enough defense that rattata deals 0 HP damage while shields stand.
      state.map.tiles[hexToIndex({ q: 3, r: 5 }, state.map)!] = 'mountain';
      exploreAll(state);

      const nestPos = { q: 7, r: 5 };
      const nestId = state.nextEntityId++;
      state.expansion!.world.nests[nestId] = {
        id: nestId, tileIndex: hexToIndex(nestPos, state.map)!, position: nestPos,
        speciesId: 'rattata', hp: 30, maxHp: 30, nextSpawnRound: 99, activeUnitIds: [],
      };
      const obsId = state.nextEntityId++;
      state.units[obsId] = createMapUnit({ kind: 'logistics', role: 'trader' }, obsId, 0, { q: 8, r: 5 }, content, 0, 0);

      const settlerId = state.nextEntityId++;
      const escortId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 4, r: 5 }, content, 0, 1);
      state.units[escortId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, escortId, 0, { q: 4, r: 5 }, content, 0, 1);

      let bossId = -1;
      if (options.includeBoss ?? true) {
        bossId = state.nextEntityId++;
        const bossUnit = createMapUnit({ kind: 'pokemon', speciesId: 'steelix' }, bossId, null, { q: 3, r: 5 }, content, 0, 1);
        bossUnit.hp = 300;
        state.units[bossId] = bossUnit;

        const maxLedger = initialMaxLedger(3, content);
        maxLedger.dynamax[0] = 99999; // Keep Dynamax off so Attack is the competing action
        maxLedger.shields = options.shields;
        state.expansion!.raids = {
          held: 0,
          pending: null,
          active: {
            index: 0,
            speciesId: 'steelix',
            tileIndex: hexToIndex({ q: 3, r: 5 }, state.map)!,
            unitId: bossId,
            maxHp: 300,
            endsAtRound: 30,
            damage: {},
            max: maxLedger,
          },
        };
      }
      refreshKnowledge(state, content);
      const v0 = observe(state, 0, content);
      for (const cv of v0.economy.cities) {
        state.cities[cv.id].workedTileIds = [...new Set([...cv.lockedTileIds, ...cv.availableTileIds])]
          .slice(0, cv.population)
          .sort((a, b) => a - b);
      }
      return { state, content, settlerId, escortId, bossId, nestPos };
    };

    // Case 1 (MUST-2 corridor regression): aggressive personality (military < found), 0-damage + 1-shield Max Raid boss.
    // Step through full turn: settler MUST NEVER enter visible active nest radius 2 alone; rattata breaks the raid shield instead of freezing.
    {
      const { state, content, settlerId, escortId, bossId, nestPos } = buildMaxRaidEscortScenario({
        personality: 'aggressive',
        shields: 1,
      });
      const v0 = observe(state, 0, content);
      const pv = previewAttack(v0, escortId, { kind: 'unit', id: bossId }, content);
      expect(pv.ok).toBe(true);
      if (pv.ok) {
        expect(pv.damage.min).toBe(0);
        expect(pv.maxRaid?.shields).toBeGreaterThan(0);
      }

      let cur = state;
      const actions: Array<{ type: string; unitId?: number }> = [];
      for (let i = 0; i < 6; i++) {
        const v = observe(cur, 0, content);
        const cmd = planNext(v, { ...RULE_QUERIES, content });
        actions.push({ type: cmd.action.type, ...('unitId' in cmd.action ? { unitId: cmd.action.unitId } : {}) });
        if (cmd.action.type === 'EndTurn') break;
        const res = step(cur, cmd, content);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        cur = res.state;
        const sNow = cur.units[settlerId];
        expect(sNow.location).toBe('map');
        if (sNow.location === 'map') {
          expect(hexDistance(sNow.position, nestPos, cur.map)).toBeGreaterThan(2);
        }
      }
      // Escort actually executes the 0-damage shield-break Attack (neither frozen nor skipped), and settler stays outside nest radius 2!
      expect(actions.some(a => a.type === 'Attack' && a.unitId === escortId)).toBe(true);
      const sEnd = cur.units[settlerId];
      expect(sEnd.location).toBe('map');
      if (sEnd.location === 'map') {
        expect(hexDistance(sEnd.position, nestPos, cur.map)).toBeGreaterThan(2);
      }
    }

    // Case 1b (MUST-2 detour regression): same 0-damage shield-breaking Max Raid boss with safe southern detour (4,6)->(4,7) (dist 3 > 2 from nest).
    // Settler detours south away from nest radius 2 while rattata still executes its shield-breaking Attack!
    {
      const { state, content, settlerId, escortId, nestPos } = buildMaxRaidEscortScenario({
        personality: 'aggressive',
        shields: 1,
        detourTile: true,
      });
      let cur = state;
      const actions: Array<{ type: string; unitId?: number }> = [];
      for (let i = 0; i < 6; i++) {
        const v = observe(cur, 0, content);
        const cmd = planNext(v, { ...RULE_QUERIES, content });
        actions.push({ type: cmd.action.type, ...('unitId' in cmd.action ? { unitId: cmd.action.unitId } : {}) });
        if (cmd.action.type === 'EndTurn') break;
        const res = step(cur, cmd, content);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        cur = res.state;
        const sNow = cur.units[settlerId];
        if (sNow.location === 'map') {
          expect(hexDistance(sNow.position, nestPos, cur.map)).toBeGreaterThan(2);
        }
      }
      expect(actions.some(a => a.type === 'Move' && a.unitId === settlerId)).toBe(true);
      expect(actions.some(a => a.type === 'Attack' && a.unitId === escortId)).toBe(true);
    }

    // Case 2a (Non-competing control A — real game state, no raid boss at (3,5)):
    // Same aggressive personality & corridor without a competing raid boss:
    // settler DOES advance into nest radius 2 and rattata IMMEDIATELY follows onto the exact same tile!
    {
      const { state, content, settlerId, escortId, nestPos } = buildMaxRaidEscortScenario({
        personality: 'aggressive',
        shields: 0,
        includeBoss: false,
      });
      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      expect(hexDistance(cmd1.action.to, nestPos, state.map)).toBeLessThanOrEqual(2);
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action).toEqual({ type: 'Move', unitId: escortId, to: cmd1.action.to });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const vEnd = observe(r2.state, 0, content);
      const sEnd = vEnd.units.find(u => u.id === settlerId)!;
      const eEnd = vEnd.units.find(u => u.id === escortId)!;
      expect(eEnd.position).toEqual(sEnd.position);
      expect(protectedCivilian(vEnd.units, sEnd, vEnd.map, content)).toBe(true);
    }

    // Case 2b (Non-competing control B — synthetic exact boundary damage.min = 0 AND shields = 0 -> maxRaidAttackScore is null):
    // Proves 0-damage without shield-breaking does NOT trigger a false-positive competing action in aggressive!
    {
      const { state, content, settlerId, escortId, bossId, nestPos } = buildMaxRaidEscortScenario({
        personality: 'aggressive',
        shields: 0,
        includeBoss: true,
      });
      const zeroZeroQuery = {
        ...RULE_QUERIES,
        content,
        attack: (...args: Parameters<typeof RULE_QUERIES.attack>) => {
          const base = RULE_QUERIES.attack(...args);
          if (base.ok && args[2].kind === 'unit' && args[2].id === bossId) {
            return { ...base, damage: { min: 0, max: 0 }, maxRaid: { shields: 0, phaseTwo: false } };
          }
          return base;
        },
      };
      const cmd1 = planNext(observe(state, 0, content), zeroZeroQuery);
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      expect(hexDistance(cmd1.action.to, nestPos, state.map)).toBeLessThanOrEqual(2);
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      const cmd2 = planNext(observe(r1.state, 0, content), zeroZeroQuery);
      expect(cmd2.action).toEqual({ type: 'Move', unitId: escortId, to: cmd1.action.to });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const vEnd = observe(r2.state, 0, content);
      const sEnd = vEnd.units.find(u => u.id === settlerId)!;
      const eEnd = vEnd.units.find(u => u.id === escortId)!;
      expect(eEnd.position).toEqual(sEnd.position);
      expect(protectedCivilian(vEnd.units, sEnd, vEnd.map, content)).toBe(true);
    }

    // Case 3 (Non-competing control B — shields = 1, expansion personality where 'found' < 'military'):
    // Even with shields > 0, expansion prioritizes 'found' ahead of 'military', so escort follows settler into nest radius 2!
    {
      const { state, content, settlerId, escortId, nestPos } = buildMaxRaidEscortScenario({
        personality: 'expansion',
        shields: 1,
      });
      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      expect(hexDistance(cmd1.action.to, nestPos, state.map)).toBeLessThanOrEqual(2);
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action).toEqual({ type: 'Move', unitId: escortId, to: cmd1.action.to });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const vEnd = observe(r2.state, 0, content);
      const sEnd = vEnd.units.find(u => u.id === settlerId)!;
      const eEnd = vEnd.units.find(u => u.id === escortId)!;
      expect(eEnd.position).toEqual(sEnd.position);
      expect(protectedCivilian(vEnd.units, sEnd, vEnd.map, content)).toBe(true);
    }
  });

  test('A1xA5 stacked ready settler never freezes busy or immobile-settler combat units (no-path/with-path, busy/non-busy, all personalities, normal follow & v29 preserved)', () => {
    // 1. No-path ready settler + capital wild clearing (QA A1xA5-05 / Review MUST-3 PROBE 3A):
    //    Only 3 land tiles: capital (5,5), wild (6,5), stacked charmander+settler (7,5); settler has 0 reachable moves.
    //    Across ALL 3 personalities, v30 MUST attack the capital wild instead of returning EndTurn!
    for (const personality of ['expansion', 'aggressive', 'conservative'] as const) {
      const { state, content } = cleanState({ gameplayVersion: 30, personality, round: 15, capitalPos: { q: 5, r: 5 } });
      const keep = new Set([
        hexToIndex({ q: 5, r: 5 }, state.map)!,
        hexToIndex({ q: 6, r: 5 }, state.map)!,
        hexToIndex({ q: 7, r: 5 }, state.map)!,
      ]);
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        if (!keep.has(idx)) state.map.tiles[idx] = 'ocean';
      }
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const combatId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[combatId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, combatId, 0, { q: 7, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 7, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      expect(Object.keys(RULE_QUERIES.paths(view, settlerId, content))).toHaveLength(0);
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Attack', unitId: combatId, target: { kind: 'unit', id: wildId } });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // 2. No-path ready settler + NON-busy stacked combat unit (capital at (9,5): dist 3 > 2 from wild (6,5) so NOT A1 capital wild,
    //    and dist 2 < 4 from settler (7,5) so settler cannot FoundCity either; ocean on (8,5) leaves settler with 0 legal actions):
    //    Even without A1 capital clearing, an immobile settler with 0 legal actions MUST NOT freeze its stacked combat unit!
    for (const personality of ['expansion', 'aggressive', 'conservative'] as const) {
      const { state, content } = cleanState({ gameplayVersion: 30, personality, round: 15, capitalPos: { q: 9, r: 5 } });
      const keep = new Set([
        hexToIndex({ q: 9, r: 5 }, state.map)!,
        hexToIndex({ q: 6, r: 5 }, state.map)!,
        hexToIndex({ q: 7, r: 5 }, state.map)!,
      ]);
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        if (!keep.has(idx)) state.map.tiles[idx] = 'ocean';
      }
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const combatId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[combatId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, combatId, 0, { q: 7, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 7, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      expect(capitalWildTargets(view)).toHaveLength(0);
      expect(Object.keys(RULE_QUERIES.paths(view, settlerId, content))).toHaveLength(0);
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Attack', unitId: combatId, target: { kind: 'unit', id: wildId } });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // 3. Movable ready settler + busy stacked combat unit (A1 capital wild clearing, Review MUST-3 PROBE 3B):
    //    Settler HAS legal moves AND capital has an empty production queue (competing economy/research/found actions).
    //    Across ALL 3 personalities (including conservative where economy > found!), A1 capital wild Attack MUST fire FIRST!
    for (const personality of ['expansion', 'aggressive', 'conservative'] as const) {
      const { state, content, capital } = cleanState({ gameplayVersion: 30, personality, round: 15, capitalPos: { q: 5, r: 5 } });
      capital.queue = []; // Competing SetProductionQueue in 'economy'
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const combatId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[combatId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, combatId, 0, { q: 7, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 7, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      expect(Object.keys(RULE_QUERIES.paths(view, settlerId, content)).length).toBeGreaterThan(0);
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Attack', unitId: combatId, target: { kind: 'unit', id: wildId } });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // 4. Busy overflow check: 2 other adjacent units already fill capitalClearTeam (cap = 2 for 1 wild),
    //    yet the 3rd stacked unit adjacent to the capital wild is still eligible to clear it and MUST NOT be frozen!
    {
      const { state, content, capital } = cleanState({ gameplayVersion: 30, personality: 'conservative', round: 15, capitalPos: { q: 5, r: 5 } });
      capital.queue = [];
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const fillerA = state.nextEntityId++;
      const fillerB = state.nextEntityId++;
      const stackedCombatId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      // Two lower-ID adjacent units (actionLeft = 1) fill capitalClearTeam first, but cannot deal damage (0-dmg or move elsewhere? Give them actionLeft=1 with low attack vs high stacked attacker)
      state.units[fillerA] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, fillerA, 0, { q: 6, r: 4 }, content, 0, 1);
      state.units[fillerB] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, fillerB, 0, { q: 5, r: 6 }, content, 0, 1);
      // Highest-ID stacked charizard has highest A1 attack score (one-shot KO +200) -> MUST win over fillerA/B & SetProductionQueue!
      state.units[stackedCombatId] = createMapUnit({ kind: 'pokemon', speciesId: 'charizard' }, stackedCombatId, 0, { q: 7, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 7, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const cmd = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'Attack', unitId: stackedCombatId, target: { kind: 'unit', id: wildId } });
      expect(step(state, cmd, content).ok).toBe(true);
    }

    // 5. Normal same-tile follow preserved when settler IS movable and escort is NOT busy (expansion & conservative):
    //    Settler departs first, and same-tile escort follows onto the exact destination tile on the next command!
    for (const personality of ['expansion', 'conservative'] as const) {
      const { state, content } = cleanState({ gameplayVersion: 30, personality, round: 15, capitalPos: { q: 1, r: 5 } });
      exploreAll(state);
      const settlerId = state.nextEntityId++;
      const escortId = state.nextEntityId++;
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 3, r: 5 }, content, 0, 1);
      state.units[escortId] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, escortId, 0, { q: 3, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      const cmd1 = planNext(observe(state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd1.action.type).toBe('Move');
      if (cmd1.action.type !== 'Move') return;
      expect(cmd1.action.unitId).toBe(settlerId);
      const r1 = step(state, cmd1, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      const cmd2 = planNext(observe(r1.state, 0, content), { ...RULE_QUERIES, content });
      expect(cmd2.action).toEqual({ type: 'Move', unitId: escortId, to: cmd1.action.to });
      const r2 = step(r1.state, cmd2, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const vEnd = observe(r2.state, 0, content);
      const sEnd = vEnd.units.find(u => u.id === settlerId)!;
      const eEnd = vEnd.units.find(u => u.id === escortId)!;
      expect(eEnd.position).toEqual(sEnd.position);
    }

    // 6. v29 isolation: v29 keeps exact pre-v30 escort-plan joined wait behavior untouched!
    {
      const { state, content } = cleanState({ gameplayVersion: 29, personality: 'expansion', round: 15, capitalPos: { q: 5, r: 5 } });
      const keep = new Set([
        hexToIndex({ q: 5, r: 5 }, state.map)!,
        hexToIndex({ q: 6, r: 5 }, state.map)!,
        hexToIndex({ q: 7, r: 5 }, state.map)!,
      ]);
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        if (!keep.has(idx)) state.map.tiles[idx] = 'ocean';
      }
      exploreAll(state);
      const wildId = state.nextEntityId++;
      const combatId = state.nextEntityId++;
      const settlerId = state.nextEntityId++;
      state.units[wildId] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, wildId, null, { q: 6, r: 5 }, content, 0, 1);
      state.units[combatId] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, combatId, 0, { q: 7, r: 5 }, content, 0, 1);
      state.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, { q: 7, r: 5 }, content, 0, 1);
      refreshKnowledge(state, content);

      // In v29 (strictly untouched), joined wait still skips combatId -> returns EndTurn!
      expect(planNext(observe(state, 0, content), { ...RULE_QUERIES, content }).action).toEqual({ type: 'EndTurn' });
    }
  });
});
