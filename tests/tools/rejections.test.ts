import { AssertionError } from 'node:assert';
import { beforeAll, describe, expect, test } from 'vitest';
import { replay } from '../../src/app/session.ts';
import type { GameState } from '../../src/core/model.ts';
import { reachablePaths } from '../../src/core/movement.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { checkTrainingRoute, digest, trainedRoute, trainingRefusal } from '../browser/fixtures/magnemite.ts';
import type { Training } from '../browser/fixtures/magnemite.ts';
import { auditTraining, checkContinuation, checkTrainingSite, requireFog } from './training-audit.ts';
import { contentFor } from '../../src/content/units.ts';
import { combatFixture } from '../core/combat-fixture.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { hexDistance, hexToIndex } from '../../src/core/hex.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { generateRealGame } from '../browser/fixtures/real-game.ts';
import type { RealGame, RealGameOptions } from '../browser/fixtures/real-game.ts';
import { auditLargeGame, checkLargeBatch, checkLargeSoleBlocker } from './large-audit.ts';
import { auditStandardGame, checkJournal, checkSoleBlocker, largeRefusal } from '../browser/fixtures/performance-rejections.ts';
import { classifyRejection } from '../../tools/rejections.ts';

test('offline classification separates unknown hidden city from known city, ocean and other defects', () => {
  const state = combatFixture();
  state.units[10] = createMapUnit({ kind: 'logistics', role: 'settler' }, 10, 0, { q: 6, r: 2 }, undefined, 0, 1);
  state.cities[2].position = { q: 9, r: 2 }; refreshKnowledge(state);
  const command = { actorId: 0, expectedSeq: 0, action: { type: 'FoundCity' as const, unitId: 10 } };
  expect(classifyRejection(state, command, 'invalid-city-site')).toBe('fog');
  expect(classifyRejection(state, command, 'no-action')).toBe('defect');
  state.map.tiles[hexToIndex(state.units[10].position!, state.map)!] = 'ocean';
  expect(classifyRejection(state, command, 'invalid-city-site')).toBe('defect');
  state.map.tiles[hexToIndex(state.units[10].position!, state.map)!] = 'grassland';
  state.knowledge[0].lastKnownCities[2] = { ownerId: 1, position: { q: 9, r: 2 }, lastSeenRound: 1 };
  expect(classifyRejection(state, command, 'invalid-city-site')).toBe('defect');
});

const expansion: Pick<RealGameOptions, 'expansionVersion' | 'leaderIds' | 'personalities'> = {
  expansionVersion: 1, leaderIds: ['oak', 'lance', 'jenny', 'joy'],
  personalities: ['expansion', 'expansion', 'expansion', 'expansion'],
};
const standard = { seed: 8, width: 30, height: 20 } as const;

test.each([{ seed: 7, width: 24, height: 16 }, standard, { seed: 9, width: 40, height: 26 }] as const)(
  'v29 strict performance control seed $seed rejects no commands', scenario => {
    const old = generateRealGame({ ...scenario, ...expansion, gameplayVersion: 29 });
    expect(old.finalState.setup.gameplayVersion).toBe(29);
    expect(old.finalState.outcome).not.toBeNull();
    expect(old.maxUnits).toBeGreaterThanOrEqual(40);
    expect(old.invalid).toBe(0);
    expect(old.rejections).toEqual([]);
  }, 300_000);

test('D38 standard-600 audits one exact v30 fog refusal and rejects ambiguous evidence', () => {
  const game = generateRealGame({ ...standard, ...expansion });
  const before = auditStandardGame(game);
  const [entry] = game.rejections;
  for (const rejections of [[], [entry, entry], [{ ...entry, reason: 'no-action' }], [{ ...entry, round: 20 }]]) {
    expect(() => checkJournal('standard-600', { ...game, rejections, invalid: rejections.length })).toThrow();
  }
  expect(() => checkJournal('large-1040', game)).toThrow();
  const known = structuredClone(before);
  known.knowledge[2].lastKnownCities[95] = { ownerId: 3, position: { q: 5, r: 9 }, lastSeenRound: 18 };
  expect(classifyRejection(known, entry.command, entry.reason, contentFor(before.setup))).toBe('defect');
  expect(() => checkSoleBlocker(known)).toThrow();
  const visible = structuredClone(before);
  visible.cities[95].position = { q: 7, r: 7 };
  refreshKnowledge(visible);
  expect(observe(visible, 2).cities.some(c => c.id === 95)).toBe(true);
  expect(classifyRejection(visible, entry.command, entry.reason, contentFor(before.setup))).toBe('defect');
  expect(() => checkSoleBlocker(visible)).toThrow();
  const ocean = structuredClone(before);
  ocean.map.tiles[hexToIndex({ q: 7, r: 6 }, ocean.map)!] = 'ocean';
  expect(() => checkSoleBlocker(ocean)).toThrow();
  const extra = structuredClone(before);
  extra.expansion!.civilization.sanctuaries.push({ ...extra.expansion!.civilization.sanctuaries[0], position: { q: 7, r: 6 } });
  expect(() => checkSoleBlocker(extra)).toThrow();
  const missing = structuredClone(before);
  delete missing.cities[95];
  expect(() => checkSoleBlocker(missing)).toThrow();
}, 300_000);

function checkRecruit(state: GameState, id: number) {
  expect(state.units[id]).toMatchObject({ ownerId: 0, speciesId: 'magnemite', actionLeft: 1, location: 'map', position: { q: 21, r: 2 } });
  const destination = hexToIndex({ q: 20, r: 2 }, state.map)!;
  expect(reachablePaths(observe(state, 0, contentFor(state.setup)), id)[destination]).toBeDefined();
}

test('seed 11 v29 trained route has zero refusals through recruit 118', () => {
  const { state, log, raw } = trainedRoute(29);
  expect(raw).toEqual([]);
  expect(log.aiRejectedCitySites).toEqual([]);
  expect([state.round, state.commandSeq, log.commands.length]).toEqual([28, 582, 582]);
  checkRecruit(state, 118);
  expect(digest(JSON.stringify(log.commands))).toBe('dc76009d4a89beb167ea7b02b8a8c4f697245dd6e4124342b26aaf00cc8bde68');
  expect(digest(canonicalSerialize(state))).toBe('a3fb8d661b5ca538382773948a4b49e5c2add6f3205ea8ef8e13326a7ebd36d4');
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(state));
}, 120_000);

describe('seed 11 default training through command count 578', () => {
  let route: Training, audit: ReturnType<typeof auditTraining>;
  beforeAll(() => {
    route = trainedRoute();
    audit = auditTraining(route);
  }, 120_000);

  test('one raw refusal at 526, formal fallback, scoped memory and exact replay', () => {
    expect(route.raw).toEqual([trainingRefusal]);
    checkRecruit(route.state, 116);
    expect(audit.resumed.commands).toHaveLength(548);
  });

  const sites: Record<string, (s: GameState) => void> = {
    known: s => { s.knowledge[1].lastKnownCities[1] = { ownerId: 0, position: { q: 21, r: 3 }, lastSeenRound: 24 }; },
    visible: s => { s.cities[1].position = { q: 0, r: 4 }; },
    ocean: s => { s.map.tiles[73] = 'ocean'; },
    peak: s => s.map.features!.peaks.push(73),
    landmark: s => s.map.features!.landmarks.push({ tileIndex: 73, id: 'elderCanopy' }),
    gym: s => {
      const gyms = s.expansion!.gymCircuit!.gyms;
      gyms.push({ ...gyms[0], id: 999, tileIndex: 73, position: { q: 0, r: 3 } });
    },
    nest: s => {
      const nests = s.expansion!.world.nests;
      nests[999] = { ...Object.values(nests)[0], id: 999, tileIndex: 73, position: { q: 0, r: 3 }, hp: 10, activeUnitIds: [] };
    },
    sanctuary: s => {
      const sites = s.expansion!.civilization.sanctuaries;
      sites.push({ ...sites[0], position: { q: 0, r: 3 }, ownerId: null });
    },
    missingCity: s => { delete s.cities[1]; },
    twoHidden: s => { s.cities[999] = { ...s.cities[1], id: 999, position: { q: 22, r: 2 } }; },
    noWrap: s => { s.map.wrap = false; },
    noAction: s => { s.units[76].actionLeft = 0; },
    endedGameOutcome: s => { s.outcome = { kind: 'faith', winners: [1], ranking: [], round: s.round }; },
    nonSettlerBuilder: s => { const u = s.units[76]; if (u.kind === 'logistics') u.role = 'builder'; },
    polarIceRow0: s => { s.units[76].position = { q: 0, r: 0 }; s.map.tiles[0] = 'forest'; },
  };
  for (const [name, change] of Object.entries(sites)) test('rejects site counterexample: ' + name, () => {
    const state = structuredClone(audit.before);
    change(state);
    const { command, reason } = trainingRefusal;
    if (name === 'endedGameOutcome') expect(step(state, command)).toEqual({ ok: false, reason: 'game-ended' });
    if (name === 'visible') expect(observe(state, 1).cities.some(c => c.id === 1)).toBe(true);
    if (['peak', 'landmark', 'gym', 'nest', 'sanctuary', 'twoHidden'].includes(name)) {
      expect(classifyRejection(state, command, reason, contentFor(state.setup))).toBe('fog');
    }
    expect(() => checkTrainingSite(state)).toThrow(AssertionError);
  });

  const journals: Record<string, (x: Training) => void> = {
    missing: x => x.raw.pop(),
    duplicate: x => x.raw.push(x.raw[0]),
    wrongReason: x => { x.raw[0].reason = 'no-action'; },
    wrongActor: x => { x.raw[0].command.actorId = 2; },
    wrongUnit: x => { x.raw[0].command.action = { type: 'FoundCity', unitId: 77 }; },
    wrongSeq: x => { x.raw[0].command.expectedSeq++; },
    preMemory: x => { x.log.aiRejectedCitySites![0].seq--; },
    badFallback: x => { x.log.commands[526].action = trainingRefusal.command.action; },
    prefix: x => { x.log.commands[0].action = { type: 'EndTurn' }; },
    endpoint: x => { x.state.round++; },
    differentReplay: x => { x.log.commands[577].actorId++; },
  };
  for (const [name, change] of Object.entries(journals)) test('rejects journal counterexample: ' + name, () => {
    const copy = structuredClone(route);
    change(copy);
    expect(() => checkTrainingRoute(copy)).toThrow(AssertionError);
  });

  test('rejects unknown classification', () => expect(() => requireFog('unknown')).toThrow(AssertionError));
  test('rejects missing formal refusal', () => {
    expect(() => checkContinuation(route.log, audit.view, [], audit.resumed)).toThrow(AssertionError);
  });
  test('rejects leaked memory in the resumed session', () => {
    const leaked = structuredClone(audit.resumed);
    leaked.aiRejectedCitySites!.push({ playerId: 3, seq: 526, position: { q: 0, r: 3 } });
    expect(() => checkContinuation(route.log, audit.view, route.raw, leaked)).toThrow(AssertionError);
  });
});

// Require the exact failed invariant. A later digest error or an unrelated exception cannot pass.
function failsAt(tag: string, run: () => void) {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(AssertionError);
    expect((error as Error).message.split('\n')[0]).toBe(tag);
    return;
  }
  throw new Error('Missing rejection at ' + tag);
}

describe('D38 large-1040: one specific seam refusal, separate from standard-600', () => {
  const options = { name: 'large-1040', seed: 9, width: 40 as const, height: 26 as const, ...expansion };
  let game: RealGame, audit: ReturnType<typeof auditLargeGame>;
  beforeAll(() => {
    game = generateRealGame(options);
    audit = auditLargeGame(game, options);
  }, 600_000);

  test('full native journal, one hidden blocker, formal continuation and terminal replay', () => {
    expect(game.invalid).toBe(1);
    expect(game.rejections).toEqual([largeRefusal]);
    expect(game.maxUnits).toBeGreaterThanOrEqual(40);
    expect(game.finalState.outcome).toMatchObject({ kind: 'championship', round: 100, winners: [0] });
    expect(audit.batch.resumed.commands.slice(232)).toHaveLength(9);
  });

  const journals: Record<string, [string, (g: RealGame) => void]> = {
    missing: ['count', g => { g.rejections = []; g.invalid = 0; }],
    duplicate: ['count', g => { g.rejections.push(g.rejections[0]); g.invalid++; }],
    wrongReason: ['entry', g => { g.rejections[0].reason = 'no-action'; }],
    wrongRound: ['entry', g => { g.rejections[0].round = 9; }],
    wrongSeq: ['entry', g => { g.rejections[0].command.expectedSeq = 233; }],
    wrongActor: ['entry', g => { g.rejections[0].command.actorId = 2; }],
    wrongUnit: ['entry', g => { g.rejections[0].command.action = { type: 'FoundCity', unitId: 83 }; }],
    wrongFallback: ['fallback', g => { g.commands[232].action = largeRefusal.command.action; }],
    alteredPrefix: ['prefix', g => { g.commands[0].action = { type: 'EndTurn' }; }],
    alteredSuffix: ['commands', g => { g.commands[241].actorId++; }],
    alteredTerminal: ['terminal', g => { g.finalState.round--; }],
    wrongLeader: ['raw', g => { g.setup.players[1].leaderId = 'joy'; }],
    wrongLimit: ['effective', g => { g.finalState.setup.roundLimit = 200; }],
  };
  for (const [name, [tag, change]] of Object.entries(journals)) test('journal: ' + name, () => {
    const copy = structuredClone(game);
    change(copy);
    failsAt('large:' + tag, () => checkJournal('large-1040', copy, options));
  });
  test('raw invalid was not filtered', () => {
    failsAt('journal:raw', () => checkJournal('large-1040', { ...game, invalid: 0 }, options));
  });
  test('an ignored seat-zero personality change must still fail input identity', () => {
    const changed = structuredClone(options);
    changed.personalities[0] = 'conservative';
    failsAt('large:options', () => checkJournal('large-1040', game, changed));
  });
  for (const name of ['default-384', 'unknown']) test('strict zero outside scenario: ' + name, () => {
    failsAt(JSON.stringify(game.rejections), () => checkJournal(name, game));
  });

  const sites: Record<string, [string, (s: GameState) => void]> = {
    known: ['known', s => { s.knowledge[1].lastKnownCities[100] = { ownerId: 3, position: { q: 34, r: 11 }, lastSeenRound: 9 }; }],
    visible: ['visible', s => { s.cities[100].position = { q: -4, r: 9 }; }],
    exploredTile: ['explored', s => { s.knowledge[1].exploredTileIds.push(479);
      s.knowledge[1].rememberedTiles[479] = { biomeId: s.map.tiles[479] }; }],
    ocean: ['terrain', s => { s.map.tiles[320] = 'ocean'; }],
    peak: ['peak', s => s.map.features!.peaks.push(320)],
    landmark: ['landmark', s => s.map.features!.landmarks.push({ tileIndex: 320, id: 'elderCanopy' })],
    gym: ['gym', s => {
      const gyms = s.expansion!.gymCircuit!.gyms;
      gyms.push({ ...gyms[0], id: 999, tileIndex: 320, position: { q: -4, r: 8 } });
    }],
    nest: ['nest', s => {
      const nests = s.expansion!.world.nests;
      nests[999] = { ...Object.values(nests)[0], id: 999, tileIndex: 320, position: { q: -4, r: 8 }, hp: 10, activeUnitIds: [] };
    }],
    sanctuary: ['sanctuary', s => {
      const sites = s.expansion!.civilization.sanctuaries;
      sites.push({ ...sites[0], position: { q: -4, r: 8 }, ownerId: null });
    }],
    twoHidden: ['multiplicity', s => { s.cities[999] = { ...s.cities[100], id: 999, position: { q: -4, r: 11 } }; }],
    missingCity: ['multiplicity', s => { delete s.cities[100]; }],
    noWrap: ['wrap', s => { s.map.wrap = false; }],
    polarIceRow0: ['polar', s => { s.units[82].position = { q: 0, r: 0 }; s.map.tiles[0] = 'forest'; }],
    noAction: ['action', s => { s.units[82].actionLeft = 0; }],
    nonSettlerBuilder: ['settler', s => { const u = s.units[82]; if (u.kind === 'logistics') u.role = 'builder'; }],
    endedGameOutcome: ['ended', s => { s.outcome = { kind: 'faith', winners: [1], ranking: [], round: s.round }; }],
  };
  for (const [name, [tag, change]] of Object.entries(sites)) test('site: ' + name, () => {
    const s = structuredClone(audit.before);
    change(s);
    const { command, reason } = largeRefusal;
    const content = contentFor(s.setup);
    if (name === 'endedGameOutcome') expect(step(s, command, content)).toEqual({ ok: false, reason: 'game-ended' });
    if (name === 'visible') expect(observe(s, 1, content).cities.some(c => c.id === 100)).toBe(true);
    if (name === 'known' || name === 'visible') expect(classifyRejection(s, command, reason, content)).toBe('defect');
    if (name === 'twoHidden') {
      const view = observe(s, 1, content);
      expect(hexDistance({ q: -4, r: 8 }, s.cities[999].position, s.map)).toBe(3);
      expect(view.visibleTileIds).not.toContain(441);
      expect(view.knowledge.exploredTileIds).not.toContain(441);
    }
    if (name === 'noWrap') expect(hexDistance({ q: -4, r: 8 }, s.cities[100].position, s.map)).toBe(41);
    if (name === 'missingCity' || name === 'noWrap') expect(step(s, command, content).ok).toBe(true);
    if (['peak', 'landmark', 'gym', 'nest', 'sanctuary', 'twoHidden'].includes(name)) {
      expect(classifyRejection(s, command, reason, content)).toBe('fog');
      const without = structuredClone(s);
      delete without.cities[100];
      expect(step(without, command, content)).toEqual({ ok: false, reason });
    }
    failsAt('site:' + tag, () => checkLargeSoleBlocker(s));
  });

  type Batch = ReturnType<typeof auditLargeGame>['batch'];
  const batches: Record<string, [string, (b: Batch) => void]> = {
    badFallback: ['fallback', b => { b.resumed.commands[232].action = largeRefusal.command.action; }],
    preMemory: ['backflow', b => { b.resumed.aiRejectedCitySites![0].seq = 231; }],
    missingFormalRefusal: ['refusal', b => { b.invalid = []; }],
    wrongLast: ['last', b => { b.last = null; }],
    badBatch: ['batch', b => { b.resumed.commands[240].actorId++; }],
  };
  for (const playerId of [0, 2, 3]) {
    batches['leakedCrossSeatMemory-' + playerId] = ['seat', b => {
      b.resumed.aiRejectedCitySites!.push({ playerId, position: { q: -4, r: 8 }, seq: 232 });
    }];
  }
  for (const [name, [tag, change]] of Object.entries(batches)) test('formal: ' + name, () => {
    const copy = structuredClone(audit.batch);
    change(copy);
    failsAt('formal:' + tag, () => checkLargeBatch(game, audit.view, audit.after, copy));
  });
});
