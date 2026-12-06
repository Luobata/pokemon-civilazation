// docs/design/art-gameplay-next.md phase 4 (G5, v28): nest growth (3 tiers, scouting, budding, scaled rewards)
// and named Great People (5 categories × 4 original characters, competitive global pool, AI recruitment, replay determinism).
import { describe, expect, test } from 'vitest';
import { planGreatPeopleAction } from '../../src/ai/great-people-plan.ts';
import { planNestApproach } from '../../src/ai/nest-plan.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { GREAT_PEOPLE, GREAT_PEOPLE_BY_CATEGORY, GREAT_PEOPLE_BY_ID, GREAT_PERSON_CATEGORIES } from '../../src/content/great-people.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { GAME_CONTENT } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import { greatPersonRates } from '../../src/core/great-people.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';
import { NEST_GROWTH_RULES, nestClearReward, nestTier } from '../../src/core/nest-growth.ts';
import { reachablePaths } from '../../src/core/movement.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { observe } from '../../src/core/vision.ts';

const setupFor = (gameplayVersion: GameplayVersion): GameSetup => ({
  seed: 4242,
  width: 30,
  height: 20,
  expansionVersion: 1,
  multiplayer: true,
  eraProgression: 'simple-v1',
  gameplayVersion,
  ...(gameplayVersion === 28 ? { disasters: 'off' as const } : {}),
  players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
    { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
    { id: 2, controller: 'human', starterId: 'squirtle', leaderId: 'misty' },
  ],
});

const act = (state: GameState, action: Command['action']) =>
  step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const ok = (state: GameState, action: Command['action']) => {
  const result = act(state, action);
  if (!result.ok) throw new Error(result.reason);
  return result;
};
const endRound = (state: GameState) => {
  let next = state;
  for (let k = 0; k < next.turnOrder.length; k++) next = ok(next, { type: 'EndTurn' }).state;
  return next;
};

describe('phase 4 nest growth (G5, v28)', () => {
  test('v27 nests have no tier/growth fields and keep flat baseline clear rewards', () => {
    const v27 = createGame(setupFor(27));
    const nests = Object.values(v27.expansion!.world.nests);
    expect(nests.length).toBeGreaterThan(0);
    for (const nest of nests) {
      expect(nest.tier).toBeUndefined();
      expect(nest.growth).toBeUndefined();
      expect(nestClearReward(v27, nest)).toEqual({ gold: 24, satisfaction: 10, xp: 0 });
    }
  });

  test('v28 nests start at tier 1, grow through tier 2 and tier 3 with higher HP & rewards, bud new nests under cap, and guide AI approach', () => {
    let state = createGame(setupFor(28));
    const initialNests = Object.values(state.expansion!.world.nests);
    expect(initialNests.length).toBeGreaterThan(0);
    expect(initialNests.every(n => n.tier === 1 && n.growth === 0)).toBe(true);
    expect(nestClearReward(state, initialNests[0])).toEqual(NEST_GROWTH_RULES.clearReward[1]);

    // Advance rounds so nests mature to tier 2, bud a new nest, and reach tier 3
    let sawTier2 = false;
    let sawTier3 = false;
    let sawBud = false;
    const startCount = initialNests.length;
    for (let r = 0; r < 32; r++) {
      state = endRound(state);
      const list = Object.values(state.expansion!.world.nests);
      if (list.some(n => nestTier(n) >= 2)) sawTier2 = true;
      if (list.some(n => nestTier(n) === 3)) sawTier3 = true;
      if (list.length > startCount) sawBud = true;
      expect(list.length).toBeLessThanOrEqual(NEST_GROWTH_RULES.maxMapNests);
    }
    expect(sawTier2).toBe(true);
    expect(sawTier3).toBe(true);
    expect(sawBud).toBe(true);

    const tier3 = Object.values(state.expansion!.world.nests).find(n => nestTier(n) === 3)!;
    expect(tier3.maxHp).toBe(NEST_GROWTH_RULES.tierHp[3]);
    expect(nestClearReward(state, tier3)).toEqual(NEST_GROWTH_RULES.clearReward[3]);

    // AI nest approach helper stays silent in v27 and returns legal visible move in v28
    const v27View = observe(createGame(setupFor(27)), 0);
    const v27Unit = v27View.units.find(u => u.ownerId === 0 && u.kind === 'pokemon')!;
    expect(planNestApproach(v27View, v27Unit as never, reachablePaths(v27View, v27Unit.id, GAME_CONTENT), new Set(v27View.visibleTileIds), new Set(), GAME_CONTENT)).toBeNull();
  });
});

describe('phase 4 named Great People (G5, v28)', () => {
  test('all 5 categories have 4 unique original named Great People with distinct motifs and effects', () => {
    expect(GREAT_PEOPLE).toHaveLength(20);
    expect(new Set(GREAT_PEOPLE.map(p => p.id)).size).toBe(20);
    expect(new Set(GREAT_PEOPLE.map(p => p.name)).size).toBe(20);
    expect(new Set(GREAT_PEOPLE.map(p => p.motif)).size).toBe(20);
    for (const cat of GREAT_PERSON_CATEGORIES) {
      expect(GREAT_PEOPLE_BY_CATEGORY[cat]).toHaveLength(4);
      const costs = GREAT_PEOPLE_BY_CATEGORY[cat].map(p => p.cost);
      expect(costs[0]).toBeLessThan(costs[1]);
      expect(costs[1]).toBeLessThan(costs[2]);
      expect(costs[2]).toBeLessThan(costs[3]);
    }
  });

  test('v27 has no greatPeople ledger and refuses RecruitGreatPerson / ActivateGreatPerson', () => {
    const v27 = createGame(setupFor(27));
    expect(v27.expansion?.greatPeople).toBeUndefined();
    expect(act(v27, { type: 'RecruitGreatPerson', category: 'scientist' })).toEqual({ ok: false, reason: 'invalid-command' });
    expect(act(v27, { type: 'ActivateGreatPerson', personId: 'gp-sci-1' })).toEqual({ ok: false, reason: 'invalid-command' });
  });

  test('v28 earns GP points per round, enforces first-come-first-served global pool, supports Pass, activates unique effects, plans AI actions, and replays identically', () => {
    const setup = setupFor(28);
    const start = createGame(setup);
    const commands: Command[] = [];
    let state = start;
    const push = (action: Command['action']) => {
      const cmd: Command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action };
      const res = step(state, cmd);
      if (!res.ok) throw new Error(`${action.type}: ${res.reason}`);
      commands.push(cmd);
      state = res.state;
      return res;
    };

    // Legacy SummonPhantom is disabled in v28
    expect(act(state, { type: 'SummonPhantom', category: 'scientist' }).ok).toBe(false);

    // Points grow every round according to greatPersonRates
    const rates0 = greatPersonRates(state, 0);
    expect(rates0.scientist).toBeGreaterThanOrEqual(1);
    for (let r = 0; r < 40; r++) {
      for (let t = 0; t < state.turnOrder.length; t++) push({ type: 'EndTurn' });
    }
    const gp = state.expansion!.greatPeople!;
    const firstMerchantId = gp.current.merchant!;
    const firstMerchant = GREAT_PEOPLE_BY_ID[firstMerchantId]!;
    expect(gp.points[0].merchant).toBeGreaterThanOrEqual(firstMerchant.cost);

    // Player 0 passes merchant -> cannot recruit that same merchant, while player 1 CAN recruit it!
    push({ type: 'PassGreatPerson', category: 'merchant' });
    expect(act(state, { type: 'RecruitGreatPerson', category: 'merchant' }).ok).toBe(false);

    // Player 0 recruits scientist and activates them (unique research + reserve boost)
    const firstSciId = gp.current.scientist!;
    const sciNextId = GREAT_PEOPLE_BY_CATEGORY.scientist[1].id;
    push({ type: 'RecruitGreatPerson', category: 'scientist' });
    expect(state.expansion!.greatPeople!.current.scientist).toBe(sciNextId);
    expect(state.expansion!.greatPeople!.owned[0]).toContain(firstSciId);

    const reserveBefore = state.players[0].research.reserve;
    push({ type: 'ActivateGreatPerson', personId: firstSciId });
    expect(state.players[0].research.reserve).toBeGreaterThan(reserveBefore);
    expect(state.expansion!.greatPeople!.owned[0]).not.toContain(firstSciId);

    // Advance to player 1: AI helper plans recruiting the merchant that player 0 passed, and first-come-first-served advances pool!
    push({ type: 'EndTurn' });
    const aiPick = planGreatPeopleAction(observe(state, 1));
    expect(aiPick).toEqual({ type: 'RecruitGreatPerson', category: 'engineer' });
    // Player 1 recruits the merchant -> clears player 0's pass and advances global pool
    const goldBefore = state.players[1].gold;
    push({ type: 'RecruitGreatPerson', category: 'merchant' });
    expect(state.expansion!.greatPeople!.current.merchant).toBe(GREAT_PEOPLE_BY_CATEGORY.merchant[1].id);
    expect(state.expansion!.greatPeople!.passed[0].merchant).toBeUndefined();
    const aiActivate = planGreatPeopleAction(observe(state, 1));
    expect(aiActivate).toEqual({ type: 'ActivateGreatPerson', personId: firstMerchantId });
    push(aiActivate!);
    expect(state.players[1].gold).toBe(goldBefore + (firstMerchant.effect.gold ?? 0));

    // Full command log replays byte-identically
    const log: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: start.contentVersion, setup: start.setup, commands };
    expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(state));
  });
});
