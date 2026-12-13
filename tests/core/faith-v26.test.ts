// Gameplay v26 faith victory (docs/design/balance/gate-v25.md, fix 3 follow-up): every original rival must follow the faith — a living one in
// one of its cities, an eliminated one in its former capital — so eliminating a non-follower no longer clears the condition. v25 unchanged.
import { expect, test } from 'vitest';
import { contentFor } from '../../src/content/units.ts';
import { FAITH_RULES } from '../../src/content/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import { createCity } from '../../src/core/city.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe } from '../../src/core/vision.ts';
import { resolveVictoryWatchRound, victoryProgress } from '../../src/core/victory-watch.ts';
import { step } from '../../src/core/step.ts';
import { resolveFaithRound } from '../../src/core/faith-legends.ts';
import type { GameSetup, GameState } from '../../src/core/model.ts';

const setup = (gameplayVersion: 27 | 28 | 29): GameSetup => ({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1',
  gameplayVersion, players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'misty' },
    { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
    { id: 2, controller: 'human', starterId: 'squirtle', leaderId: 'brock' },
  ] });
/** Civilization 0's faith holds most cities and one of civilization 1's; civilization 2 is eliminated and its former capital is held by 0. */
function table(version: 27 | 28 | 29, capitalFollows: boolean, legacyFixture = false): GameState {
  const state = createGame(setup(version)), content = contentFor(state.setup);
  const civ = state.expansion!.civilization.players[0];
  civ.lifetimeOfferings = FAITH_RULES.foundLifetime; civ.offeringPoints = FAITH_RULES.foundCost + 100;
  const result = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'FoundFaith', legend: 'lugia', tenets: ['missionaries', 'shrineGold'] } }, content);
  if (!result.ok) throw new Error(result.reason);
  const next = result.state, hq = next.cities[next.players[0].headquartersCityId], faith = next.expansion!.faith!;
  for (let i = 0; i < 6; i++) { next.cities[960 + i] = createCity(960 + i, i < 5 ? 0 : 1, { q: hq.position.q + 2 + i, r: hq.position.r + 4 }, false); faith.cityFaith[960 + i] = 0; }
  const fallen = next.players[2];
  next.cities[fallen.headquartersCityId].ownerId = 0;
  if (legacyFixture) fallen.eliminated = true;
  else eliminateCivilization(next, 2, content);
  if (capitalFollows) faith.cityFaith[fallen.headquartersCityId] = 0;
  else delete faith.cityFaith[fallen.headquartersCityId];
  return next;
}

test('v26+: an eliminated non-follower still blocks the faith victory until its former capital follows', () => {
  const blocked = table(27, false, true), follows = table(27, true, true);
  resolveFaithRound(blocked, contentFor(blocked.setup));
  resolveFaithRound(follows, contentFor(follows.setup));
  expect(blocked.outcome).toBeNull();
  expect(follows.outcome).toMatchObject({ kind: 'faith', winners: [0] });
});

test.each([27, 28, 29] as const)('v%i real elimination keeps the original seats and versioned faith rules', version => {
  const state = table(version, false);
  const content = contentFor(state.setup);
  expect(state.turnOrder).toEqual([0, 1]);
  const view = observe(state, 0);
  expect(view.civilizations.find(c => c.id === 2)?.eliminated).toBe(true);
  const progress = view.expansion!.faith!.victory;
  if (version === 29) {
    expect(progress.opponents).toEqual([{ id: 1, eliminated: false, converted: true }, { id: 2, eliminated: true, converted: false }]);
    expect(progress).toMatchObject({ won: false, blocked: true, percent: 99 });
    expect(victoryProgress(state, 0)).toMatchObject({ conquest: 50, faith: 99 });
    expect(resolveVictoryWatchRound(state, content)).toContainEqual(expect.objectContaining({ route: 'faith', percent: 99 }));
    resolveFaithRound(state, content);
    expect(state.outcome).toBeNull();
    state.expansion!.faith!.cityFaith[state.players[2].headquartersCityId] = 0;
    expect(observe(state, 0).expansion!.faith!.victory.won).toBe(true);
    expect(victoryProgress(state, 0).faith).toBe(100);
  } else {
    expect(progress.opponents.map(opponent => opponent.id)).toEqual([1]);
    expect(victoryProgress(state, 0)).toMatchObject({ conquest: 0, faith: 100 });
  }
  resolveFaithRound(state, content);
  expect(state.outcome).toMatchObject({ kind: 'faith', winners: [0] });
});

test('v29 counts neutral towns, separates the city minimum and requires a living rival to follow', () => {
  const state = table(29, true), faith = state.expansion!.faith!;
  const neutral = state.cities[960];
  neutral.ownerId = null;
  expect(observe(state, 0).expansion!.faith!.victory.followers).toBe(8);
  state.setup.roundLimit = 300;
  expect(observe(state, 0).expansion!.faith!.victory).toMatchObject({ minimum: 10, target: 6, won: false, percent: 99 });
  state.setup.roundLimit = 100;
  delete state.cities[961];
  delete faith.cityFaith[962];
  expect(observe(state, 0).expansion!.faith!.victory).toMatchObject({ target: 6, followers: 6, won: true, percent: 100 });
  delete faith.cityFaith[965];
  expect(observe(state, 0).expansion!.faith!.victory).toMatchObject({ blocked: true, won: false });
});
