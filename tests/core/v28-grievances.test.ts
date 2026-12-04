import { expect, test } from 'vitest';
import { GAME_CONTENT } from '../../src/content/units.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { createGame } from '../../src/core/game.ts';
import { observe } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { GRIEVANCE_RULES, WEARINESS_RULES, casusBelli, recordGrievances, viewCasusBelli } from '../../src/core/grievances.ts';
import { preferredAllies, warStep, wearyOfWar } from '../../src/ai/grievance-plan.ts';
import { clonePlain } from '../../src/core/clone.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';

// docs/design/civ-mechanics-v28.md §1-E: grievances, casus belli and war weariness (v28 only).
const trio = (gameplayVersion: GameplayVersion): GameSetup => ({ seed: 12345, width: 30, height: 20, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion,
  ...(gameplayVersion === 28 ? { disasters: 'off' as const } : {}),
  players: [0, 1, 2].map(id => ({ id, controller: 'human' as const, starterId: 'bulbasaur' as const, leaderId: 'oak' as const })) });
const fresh = (version: GameplayVersion) => { const state = createGame(trio(version), GAME_CONTENT); for (const pair of state.diplomacy) pair.cooldownUntilRound = 0; return state; };
const act = (state: GameState, action: Command['action']) => step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const ok = (state: GameState, action: Command['action']) => { const result = act(state, action); if (!result.ok) throw new Error(result.reason); return result; };
const endRound = (state: GameState) => { let next = state; for (let k = 0; k < next.turnOrder.length; k++) next = ok(next, { type: 'EndTurn' }).state; return next; };
const grievance = (state: GameState, holder: number, target: number) => state.expansion!.grievances!.ledger[`${holder}:${target}`]?.value ?? 0;

test('v27 has no ledger and refuses Denounce', () => {
  const v27 = fresh(27);
  expect(v27.expansion?.grievances).toBeUndefined();
  expect(act(v27, { type: 'Denounce', targetPlayerId: 1 })).toEqual({ ok: false, reason: 'invalid-command' });
});

test('a surprise war: the victim holds 40, a bystander 20; the declaration event names the cause', () => {
  const result = ok(fresh(28), { type: 'DeclareWar', targetPlayerId: 1 });
  expect(grievance(result.state, 1, 0)).toBe(GRIEVANCE_RULES.declare.surprise);
  expect(grievance(result.state, 2, 0)).toBe(GRIEVANCE_RULES.declare.surprise / 2);
  expect(result.events.some(event => event.payload.type === 'WarDeclaredWithCause' && event.payload.cause === 'surprise')).toBe(true);
});

test('denounce, wait 3 rounds, then a formal war costs 15; denouncing is once per 10 rounds and only at peace', () => {
  let state = fresh(28);
  state = ok(state, { type: 'Denounce', targetPlayerId: 1 }).state;
  expect(grievance(state, 1, 0)).toBe(GRIEVANCE_RULES.denounce);
  expect(act(state, { type: 'Denounce', targetPlayerId: 1 }).ok).toBe(false);
  // Too early: still a surprise.
  expect(casusBelli(state, 0, 1)).toBe('surprise');
  for (let k = 0; k < GRIEVANCE_RULES.denounceWait; k++) state = endRound(state);
  expect(casusBelli(state, 0, 1)).toBe('formal');
  expect(viewCasusBelli(observe(state, 0), 1)).toBe('formal');
  const before = grievance(state, 1, 0);
  state = ok(state, { type: 'DeclareWar', targetPlayerId: 1 }).state;
  expect(grievance(state, 1, 0)).toBe(before + GRIEVANCE_RULES.declare.formal);
  expect(act(state, { type: 'Denounce', targetPlayerId: 1 }).ok).toBe(false);
});

test('justified causes: reclaiming a lost city and defending an ally', () => {
  const state = fresh(28);
  const city = state.cities[state.players[1].headquartersCityId];
  state.expansion!.grievances!.captures[city.id] = 0;
  expect(casusBelli(state, 0, 1)).toBe('reclaim');
  expect(viewCasusBelli(observe(state, 0), 1)).toBe('reclaim');
  const allied = fresh(28);
  allied.expansion!.civilization.relations['0:2'] = { ...allied.expansion!.civilization.relations['0:2'], allianceSinceRound: 0 };
  allied.diplomacy.find(pair => pair.a === 1 && pair.b === 2)!.status = 'war';
  expect(casusBelli(allied, 0, 1)).toBe('ally');
  expect(grievance(ok(allied, { type: 'DeclareWar', targetPlayerId: 1 }).state, 1, 0)).toBe(GRIEVANCE_RULES.declare.ally);
});

test('captures and knock-downs: the record hook adds grievance, weariness and remembers the lost city', () => {
  const before = fresh(28), after = clonePlain(before);
  const cityId = before.players[1].headquartersCityId;
  after.cities[cityId].ownerId = 0;
  recordGrievances(before, after, { actorId: 0, expectedSeq: 0, action: { type: 'EndTurn' } },
    [{ type: 'BattleResolved', attackerId: -1, target: { kind: 'city', id: cityId }, positions: [], damage: 0, counterDamage: 0, capturedCity: true, knockedDownUnitIds: [] }]);
  expect(grievance(after, 1, 0)).toBe(GRIEVANCE_RULES.capture);
  expect(after.expansion!.grievances!.captures[cityId]).toBe(1);
  expect(after.expansion!.grievances!.weariness[1]).toBe(WEARINESS_RULES.cityLost);
});

test('grievances fade by 2 per round; weariness grows at war, costs satisfaction, and fades in peace', () => {
  let state = ok(fresh(28), { type: 'DeclareWar', targetPlayerId: 1 }).state;
  state = endRound(state);
  expect(grievance(state, 1, 0)).toBe(GRIEVANCE_RULES.declare.surprise - GRIEVANCE_RULES.decay);
  expect(state.expansion!.grievances!.weariness[0]).toBe(WEARINESS_RULES.perWar);
  expect(state.expansion!.grievances!.weariness[2]).toBe(0);
  state.expansion!.grievances!.weariness[0] = 39;
  state.expansion!.world.players[0].satisfaction = 50;
  const control = clonePlain(state); control.expansion!.grievances!.weariness[0] = 0;
  const next = endRound(state);
  expect(next.expansion!.grievances!.weariness[0]).toBe(41);
  // The weariness cost comes on top of the usual satisfaction changes: compare with the same round without weariness.
  expect(next.expansion!.world.players[0].satisfaction).toBe(endRound(control).expansion!.world.players[0].satisfaction - 2);
  expect(observe(next, 0).expansion!.grievances!.wearinessPenalty).toBe(2);
  // The AI makes peace for weariness from 60 (not at 41).
  expect(wearyOfWar(observe(next, 0))).toBe(false);
  const tired = clonePlain(next); tired.expansion!.grievances!.weariness[0] = WEARINESS_RULES.aiPeace;
  expect(wearyOfWar(observe(tired, 0))).toBe(true);
  // Capped at 100.
  const capped = clonePlain(next); capped.expansion!.grievances!.weariness[0] = 99;
  expect(endRound(capped).expansion!.grievances!.weariness[0]).toBe(WEARINESS_RULES.max);
  next.diplomacy.find(pair => pair.a === 0 && pair.b === 1)!.status = 'peace';
  expect(endRound(next).expansion!.grievances!.weariness[0]).toBe(41 - WEARINESS_RULES.peaceRecovery);
});

test('a peace made while weary (60+) blocks a new declaration between the two for 20 rounds; an ordinary peace keeps the usual cooldown', () => {
  const peaceAfterWar = (weariness: number) => {
    let state = ok(fresh(28), { type: 'DeclareWar', targetPlayerId: 1 }).state;
    for (let k = 0; k < 5; k++) state = endRound(state);
    state.expansion!.grievances!.weariness[0] = weariness;
    state = ok(state, { type: 'MakePeace', targetPlayerId: 1 }).state;
    state = ok(state, { type: 'EndTurn' }).state;
    const result = ok(state, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
    return { state: result.state, events: result.events.map(event => event.payload) };
  };
  const weary = peaceAfterWar(WEARINESS_RULES.truceAt);
  const pair = weary.state.diplomacy.find(item => item.a === 0 && item.b === 1)!;
  expect(pair.cooldownUntilRound).toBe(weary.state.round + WEARINESS_RULES.truceRounds);
  expect(weary.events).toContainEqual({ type: 'WearyTruce', playerIds: [0, 1], untilRound: pair.cooldownUntilRound, public: true });
  const calm = peaceAfterWar(0);
  expect(calm.state.diplomacy.find(item => item.a === 0 && item.b === 1)!.cooldownUntilRound).toBeLessThan(calm.state.round + WEARINESS_RULES.truceRounds);
  expect(calm.events.some(event => event.type === 'WearyTruce')).toBe(false);
});

test('fog: each player sees grievances that involve it, never those between two others', () => {
  const state = ok(fresh(28), { type: 'DeclareWar', targetPlayerId: 1 }).state;
  const view2 = observe(state, 2).expansion!.grievances!;
  expect(view2.yours).toEqual({ 0: expect.objectContaining({ value: GRIEVANCE_RULES.declare.surprise / 2 }) });
  expect(view2.againstYou).toEqual({});
  // Player 1's grievance against player 0 is in player 0's and player 1's views only.
  expect(observe(state, 0).expansion!.grievances!.againstYou[1].value).toBe(GRIEVANCE_RULES.declare.surprise);
  expect(Object.keys(observe(state, 1).expansion!.grievances!.yours)).toEqual(['0']);
});

test('AI: a causeless war is denounced first and declared formally 3 rounds later; v27 declares at once; allies against the hated', () => {
  let state = fresh(28);
  expect(warStep(observe(state, 0), 1)).toEqual({ type: 'Denounce', targetPlayerId: 1 });
  state = ok(state, { type: 'Denounce', targetPlayerId: 1 }).state;
  expect(warStep(observe(state, 0), 1)).toBeNull();
  for (let k = 0; k < GRIEVANCE_RULES.denounceWait; k++) state = endRound(state);
  expect(warStep(observe(state, 0), 1)).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
  expect(warStep(observe(fresh(27), 0), 1)).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
  // Player 1 hates player 0 (surprise war); player 2 at war with player 0 becomes player 1's preferred ally.
  let hate = ok(fresh(28), { type: 'DeclareWar', targetPlayerId: 1 }).state;
  hate.diplomacy.find(pair => pair.a === 0 && pair.b === 2)!.status = 'war';
  hate = { ...hate };
  expect(preferredAllies(observe(hate, 1))).toEqual([2]);
});

test('grievances replay identically from the command log', () => {
  const setup = trio(28), start = createGame(setup);
  const commands: Command[] = [];
  let state = start;
  const push = (action: Command['action']) => { const command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action }; const result = step(state, command); if (!result.ok) throw new Error(result.reason); commands.push(command); state = result.state; };
  push({ type: 'Denounce', targetPlayerId: 2 });
  for (let k = 0; k < 6; k++) push({ type: 'EndTurn' });
  const log: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: start.contentVersion, setup: start.setup, commands };
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(state));
});
