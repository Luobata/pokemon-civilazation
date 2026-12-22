import { describe, expect, test } from 'vitest';
import { parseAuditAction } from '../../src/audit/commands.ts';
import { isCitySite, RULE_QUERIES } from '../../src/ai/query.ts';
import { planNext } from '../../src/ai/plan.ts';
import { rejectedCitySite, rememberCityRejection, type RejectedCitySite } from '../../src/ai/memory.ts';
import { buildScene } from '../../src/browser/render/scene.ts';
import { techUnlocks } from '../../src/browser/tech-info.ts';
import { BALANCE } from '../../src/content/balance.ts';
import type { TechId } from '../../src/content/economy.ts';
import { isNight } from '../../src/content/era-abilities.ts';
import type { EraProgression, GameplayVersion } from '../../src/content/eras.ts';
import type { SpeciesId } from '../../src/content/species.ts';
import { WORLD_V30_TUNING } from '../../src/content/pace-v30.ts';
import { contentFor, GAME_CONTENT } from '../../src/content/units.ts';
import type { Content } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';
import { deploymentBlocker, deploymentTileExists } from '../../src/core/movement.ts';
import { validateOfferToOverlord } from '../../src/core/overlords.ts';
import { step } from '../../src/core/step.ts';
import { isLake } from '../../src/core/terrain.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { scorePlayer } from '../../src/core/victory.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { documented } from '../../src/core/world-model.ts';
import { isCommandAction } from '../../src/network/contract.ts';

function makeSetup(overrides: Partial<GameSetup> = {}): GameSetup {
  return {
    seed: 2027,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    multiplayer: true,
    eraProgression: 'simple-v1',
    gameplayVersion: 30,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'joy' },
      { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
      { id: 2, controller: 'ai', personality: 'expansion', leaderId: 'jenny' },
    ],
    ...overrides,
  };
}

function unlockTechs(state: GameState, playerId: number, count: number, content: Content): void {
  const player = state.players[playerId];
  const techs = Object.keys(content.techs) as TechId[];
  const chosen = new Set<TechId>(['training', ...techs.slice(0, Math.max(count, 1))]);
  for (const tech of techs) {
    if (chosen.size >= count) break;
    chosen.add(tech);
  }
  player.research.unlockedIds = [...chosen].sort();
}

function setupEeveeGame(options: {
  gameplayVersion: GameplayVersion;
  eraProgression?: EraProgression;
  expansionVersion?: 1 | undefined;
  round: number;
  techCount: number;
  biome?: 'grassland' | 'forest';
  xp?: number;
  gold?: number;
  moonStone?: number;
  leafStone?: number;
}): { state: GameState; content: Content; unitId: number } {
  const setup = makeSetup({
    gameplayVersion: options.gameplayVersion,
    eraProgression: options.eraProgression ?? 'simple-v1',
    ...(options.expansionVersion === undefined ? { expansionVersion: undefined } : { expansionVersion: 1 }),
  });
  // Use GAME_CONTENT directly so Eevee and its branches are guaranteed present without regional-dex filtering.
  const content = GAME_CONTENT;
  const state = createGame(setup, content);
  state.round = options.round;
  unlockTechs(state, 0, options.techCount, content);
  state.players[0].gold = options.gold ?? 200;
  if (state.expansion?.world) {
    state.expansion.world.players[0].stoneInventory.moonStone = options.moonStone ?? 0;
    state.expansion.world.players[0].stoneInventory.leafStone = options.leafStone ?? 0;
  }
  const hq = state.cities[state.players[0].headquartersCityId];
  const tileIdx = neighbors(hq.position, state.map)
    .map(hex => hexToIndex(hex, state.map))
    .find((idx): idx is number => idx !== null && !Object.values(state.units).some(u => u.location === 'map' && hexToIndex(u.position, state.map) === idx))!;
  if (options.biome) state.map.tiles[tileIdx] = options.biome;
  const unitId = state.nextEntityId++;
  state.units[unitId] = createMapUnit({ kind: 'pokemon', speciesId: 'eevee' }, unitId, 0, indexToHex(tileIdx, state.map), content, options.xp ?? 250, 1);
  if (!state.players[0].registeredSpeciesIds.includes('eevee')) state.players[0].registeredSpeciesIds.push('eevee');
  refreshKnowledge(state, content);
  return { state, content, unitId };
}

describe('W4 §2.3: leagueRules score multiplier', () => {
  test('scorePlayer applies 1080 in v30 and 1200 in v29 without changing BALANCE', () => {
    expect(BALANCE.effects.leagueScoreMultiplier).toBe(1200);
    expect(WORLD_V30_TUNING.leagueScoreMultiplier).toBe(1080);

    const state29 = createGame(makeSetup({ gameplayVersion: 29 }), GAME_CONTENT);
    const state30 = createGame(makeSetup({ gameplayVersion: 30 }), GAME_CONTENT);
    for (const s of [state29, state30]) {
      s.players[0].knockdownCount = 7;
      s.players[0].research.unlockedIds = ['leagueRules'];
    }
    const score29 = scorePlayer(state29, 0, GAME_CONTENT);
    const score30 = scorePlayer(state30, 0, GAME_CONTENT);
    const base = score29.cities * BALANCE.score.cities + score29.population * BALANCE.score.population
      + score29.species * BALANCE.score.species + score29.techs * BALANCE.score.techs + score29.knockdowns * BALANCE.score.knockdowns;
    expect(score29.total).toBe(Math.floor(base * 1200 / 1000));
    expect(score30.total).toBe(Math.floor(base * 1080 / 1000));
    expect(score30.total).toBeLessThan(score29.total);
  });

  test('techUnlocks displays ×1.08 in v30 and ×1.2 in v29', () => {
    const text30 = techUnlocks('leagueRules', GAME_CONTENT, 30).map(u => u.text).join(' ');
    const text29 = techUnlocks('leagueRules', GAME_CONTENT, 29).map(u => u.text).join(' ');
    expect(text30).toContain('计分 ×1.08');
    expect(text29).toContain('计分 ×1.2');
    expect(text29).not.toContain('×1.08');
  });
});

describe('W4 §2.7 P1/P3: Eevee stone alternative, audit whitelist, and Pokédex documentation', () => {
  test('v30 daytime Gen 2+ Eevee evolves into Umbreon with moonStone and consumes 1 stone', () => {
    const dayRound = 1;
    expect(isNight(dayRound)).toBe(false);
    const { state, content, unitId } = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: 1,
      round: dayRound, techCount: 7, xp: 250, gold: 80, moonStone: 2,
    });
    // 79 gold is insufficient; 80 gold succeeds and consumes 1 moonStone
    state.players[0].gold = 79;
    expect(step(state, {
      actorId: 0, expectedSeq: state.commandSeq,
      action: { type: 'Evolve', unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, content)).toEqual({ ok: false, reason: 'evolution-unavailable' });
    state.players[0].gold = 80;
    const res = step(state, {
      actorId: 0, expectedSeq: state.commandSeq,
      action: { type: 'Evolve', unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, content);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const evolved = res.state.units[unitId];
    expect(evolved.kind === 'pokemon' && evolved.speciesId).toBe('umbreon');
    expect(res.state.expansion!.world.players[0].stoneInventory.moonStone).toBe(1);
  });

  test('same daytime moonStone evolution is rejected in v29', () => {
    const { state, content, unitId } = setupEeveeGame({
      gameplayVersion: 29, eraProgression: 'simple-v1', expansionVersion: 1,
      round: 1, techCount: 7, xp: 250, gold: 80, moonStone: 2,
    });
    const res = step(state, {
      actorId: 0, expectedSeq: state.commandSeq,
      action: { type: 'Evolve', unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, content);
    expect(res).toEqual({ ok: false, reason: 'evolution-unavailable' });
  });

  test('nighttime normal evolution without stoneId works in both v29 and v30 without consuming stones', () => {
    const nightRound = 3;
    expect(isNight(nightRound)).toBe(true);
    for (const gv of [29, 30] as const) {
      const { state, content, unitId } = setupEeveeGame({
        gameplayVersion: gv, eraProgression: 'simple-v1', expansionVersion: 1,
        round: nightRound, techCount: 7, xp: 250, gold: 80, moonStone: 2,
      });
      const res = step(state, {
        actorId: 0, expectedSeq: state.commandSeq,
        action: { type: 'Evolve', unitId, intoSpeciesId: 'umbreon' },
      }, content);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.state.units[unitId].kind === 'pokemon' && res.state.units[unitId].speciesId).toBe('umbreon');
      expect(res.state.expansion!.world.players[0].stoneInventory.moonStone).toBe(2);
    }
  });

  test('nighttime explicit stoneId consumes 1 stone in v30', () => {
    const nightRound = 3;
    expect(isNight(nightRound)).toBe(true);
    const { state, content, unitId } = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: 1,
      round: nightRound, techCount: 7, xp: 250, gold: 80, moonStone: 2,
    });
    const res = step(state, {
      actorId: 0, expectedSeq: state.commandSeq,
      action: { type: 'Evolve', unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, content);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.units[unitId].kind === 'pokemon' && res.state.units[unitId].speciesId).toBe('umbreon');
    expect(res.state.expansion!.world.players[0].stoneInventory.moonStone).toBe(1);
  });

  test('simple-v1 blocks leafStone -> Leafeon by generation lock; full-v1 Gen 4+ succeeds on non-forest tile', () => {
    // simple-v1 maxes out at Gen 3 (even with all 20+ techs unlocked)
    const simple = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: 1,
      round: 1, techCount: 25, biome: 'grassland', xp: 250, gold: 80, leafStone: 1,
    });
    const simpleRes = step(simple.state, {
      actorId: 0, expectedSeq: simple.state.commandSeq,
      action: { type: 'Evolve', unitId: simple.unitId, intoSpeciesId: 'leafeon', stoneId: 'leafStone' },
    }, simple.content);
    expect(simpleRes).toEqual({ ok: false, reason: 'evolution-unavailable' });

    // full-v1 Gen 4 (7 techs), standing on grassland (not forest), leafStone -> Leafeon succeeds
    const full = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'full-v1', expansionVersion: 1,
      round: 1, techCount: 7, biome: 'grassland', xp: 250, gold: 80, leafStone: 2,
    });
    const fullRes = step(full.state, {
      actorId: 0, expectedSeq: full.state.commandSeq,
      action: { type: 'Evolve', unitId: full.unitId, intoSpeciesId: 'leafeon', stoneId: 'leafStone' },
    }, full.content);
    expect(fullRes.ok).toBe(true);
    if (!fullRes.ok) return;
    const evolvedFull = fullRes.state.units[full.unitId];
    expect(evolvedFull.kind === 'pokemon' ? evolvedFull.speciesId : null).toBe('leafeon');
    expect(fullRes.state.expansion!.world.players[0].stoneInventory.leafStone).toBe(1);
  });

  test('stone alternative rejects classic mode, mismatched stones, missing stock, and composes cleanly with Rare Candy', () => {
    // Classic mode without world expansion
    const classic = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: undefined,
      round: 1, techCount: 7, xp: 250, gold: 80,
    });
    expect(step(classic.state, {
      actorId: 0, expectedSeq: classic.state.commandSeq,
      action: { type: 'Evolve', unitId: classic.unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, classic.content)).toEqual({ ok: false, reason: 'evolution-unavailable' });

    // Mismatched stoneId
    const mismatch = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: 1,
      round: 1, techCount: 7, xp: 250, gold: 80, moonStone: 1, leafStone: 1,
    });
    expect(step(mismatch.state, {
      actorId: 0, expectedSeq: mismatch.state.commandSeq,
      action: { type: 'Evolve', unitId: mismatch.unitId, intoSpeciesId: 'umbreon', stoneId: 'leafStone' },
    }, mismatch.content)).toEqual({ ok: false, reason: 'evolution-unavailable' });
    expect(step(mismatch.state, {
      actorId: 0, expectedSeq: mismatch.state.commandSeq,
      action: { type: 'Evolve', unitId: mismatch.unitId, intoSpeciesId: 'espeon', stoneId: 'moonStone' },
    }, mismatch.content)).toEqual({ ok: false, reason: 'evolution-unavailable' });

    // Missing stone inventory
    const noStock = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: 1,
      round: 1, techCount: 7, xp: 250, gold: 80, moonStone: 0,
    });
    expect(step(noStock.state, {
      actorId: 0, expectedSeq: noStock.state.commandSeq,
      action: { type: 'Evolve', unitId: noStock.unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, noStock.content)).toEqual({ ok: false, reason: 'evolution-unavailable' });

    // Composes with Rare Candy when XP < 250 (pays 3x gold = 240 + 1 moonStone)
    const candy = setupEeveeGame({
      gameplayVersion: 30, eraProgression: 'simple-v1', expansionVersion: 1,
      round: 1, techCount: 7, xp: 0, gold: 240, moonStone: 1,
    });
    const candyRes = step(candy.state, {
      actorId: 0, expectedSeq: candy.state.commandSeq,
      action: { type: 'Evolve', unitId: candy.unitId, intoSpeciesId: 'umbreon', stoneId: 'moonStone' },
    }, candy.content);
    expect(candyRes.ok).toBe(true);
    if (!candyRes.ok) return;
    const evolvedCandy = candyRes.state.units[candy.unitId];
    expect(evolvedCandy.kind === 'pokemon' ? evolvedCandy.speciesId : null).toBe('umbreon');
    expect(candyRes.state.expansion!.world.players[0].stoneInventory.moonStone).toBe(0);
  });

  test('parseAuditAction and network contract preserve valid stoneId, reject invalid stoneId, and leave legacy Evolve unchanged', () => {
    const withStone = parseAuditAction({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon', stoneId: 'moonStone' }, GAME_CONTENT);
    expect(withStone).toEqual({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon', stoneId: 'moonStone' });
    expect(isCommandAction(withStone, GAME_CONTENT)).toBe(true);

    const legacy = parseAuditAction({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon' }, GAME_CONTENT);
    expect(legacy).toEqual({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon' });
    expect('stoneId' in legacy).toBe(false);
    expect(isCommandAction(legacy, GAME_CONTENT)).toBe(true);

    expect(() => parseAuditAction({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon', stoneId: 'badStone' }, GAME_CONTENT)).toThrow();
    expect(() => parseAuditAction({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon', stoneId: 42 }, GAME_CONTENT)).toThrow();
    expect(isCommandAction({ type: 'Evolve', unitId: 9, intoSpeciesId: 'umbreon', stoneId: 'badStone' }, GAME_CONTENT)).toBe(false);
  });

  test('P3: own evolution and city training count as documented in v30 without changing target; v29 unchanged', () => {
    const setup29 = makeSetup({ gameplayVersion: 29 });
    const setup30 = makeSetup({ gameplayVersion: 30 });
    const content29 = contentFor(setup29);
    const content30 = contentFor(setup30);
    const s29 = createGame(setup29, content29);
    const s30 = createGame(setup30, content30);
    expect(s30.expansion!.world.victory.targetDocumentedSpecies).toBe(s29.expansion!.world.victory.targetDocumentedSpecies);

    // 1. Evolve starter bulbasaur -> ivysaur
    for (const [state, content, expectInc] of [[s29, content29, 0], [s30, content30, 1]] as const) {
      const unit = Object.values(state.units).find(u => u.ownerId === 0 && u.kind === 'pokemon')!;
      unit.xp = 200;
      state.players[0].gold = 200;
      const beforeDoc = Object.values(state.expansion!.world.players[0].pokedex).filter(documented).length;
      const res = step(state, {
        actorId: 0, expectedSeq: state.commandSeq,
        action: { type: 'Evolve', unitId: unit.id, intoSpeciesId: 'ivysaur' },
      }, content);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      const afterDoc = Object.values(res.state.expansion!.world.players[0].pokedex).filter(documented).length;
      expect(afterDoc - beforeDoc).toBe(expectInc);
      expect(documented(res.state.expansion!.world.players[0].pokedex.ivysaur)).toBe(expectInc === 1);
    }

    // 2. City trains a new species (domestication recruit rattata, never battled or captured)
    const trainState = createGame(makeSetup({ gameplayVersion: 30 }), GAME_CONTENT);
    trainState.players[0].research.unlockedIds = ['domestication'];
    const hq = trainState.cities[trainState.players[0].headquartersCityId];
    expect(documented(trainState.expansion!.world.players[0].pokedex.rattata)).toBe(false);
    const qRes = step(trainState, {
      actorId: 0, expectedSeq: trainState.commandSeq,
      action: { type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'pokemon', defId: 'rattata' } }] },
    }, GAME_CONTENT);
    expect(qRes.ok).toBe(true);
    if (!qRes.ok) return;
    // Give the queued order enough progress to finish on round end
    qRes.state.cities[hq.id].queue[0].progress = 200;
    let cur = qRes.state;
    const beforeDoc = Object.values(cur.expansion!.world.players[0].pokedex).filter(documented).length;
    for (const seat of cur.turnOrder) {
      const end = step(cur, { actorId: seat, expectedSeq: cur.commandSeq, action: { type: 'EndTurn' } }, GAME_CONTENT);
      expect(end.ok).toBe(true);
      if (!end.ok) return;
      cur = end.state;
    }
    const afterDoc = Object.values(cur.expansion!.world.players[0].pokedex).filter(documented).length;
    expect(afterDoc).toBeGreaterThanOrEqual(beforeDoc + 1);
    expect(documented(cur.expansion!.world.players[0].pokedex.rattata)).toBe(true);
  });
});

describe('W4 §2.8 & §2.9: sanctuaries, city founding, lake naval, explored sanctuaries, overlord cap, and AI', () => {
  test('seeds 2027–2034 (24x16) place nests, overlords, resources, sanctuaries, and gyms on pairwise disjoint tiles (sanctuaries and gyms off cities); pve-faith sky-shrine no longer overlaps nest #24', () => {
    for (let seed = 2027; seed <= 2034; seed++) {
      const setup = makeSetup({ seed, gameplayVersion: 30 });
      const state = createGame(setup, contentFor(setup));
      const exp = state.expansion!;
      // Four world-site classes (nests, overlords, resources, sanctuaries) + gyms are all pairwise disjoint;
      // sanctuaries also never overlap cities.
      const siteTiles = new Map<number, string>();
      const registerSite = (tileIndex: number, label: string) => {
        expect(siteTiles.has(tileIndex), `seed ${seed}: ${label} overlaps ${siteTiles.get(tileIndex)} at tile ${tileIndex}`).toBe(false);
        siteTiles.set(tileIndex, label);
      };
      const cityTiles = new Set(Object.values(state.cities).map(city => hexToIndex(city.position, state.map)!));
      for (const nest of Object.values(exp.world.nests)) registerSite(nest.tileIndex, `nest:${nest.id}`);
      for (const overlord of Object.values(exp.world.overlords)) registerSite(overlord.tileIndex, `overlord:${overlord.id}`);
      for (const resource of Object.values(exp.world.resources)) registerSite(resource.tileIndex, `resource:${resource.tileIndex}`);
      for (const sanctuary of exp.civilization.sanctuaries) {
        const idx = hexToIndex(sanctuary.position, state.map)!;
        expect(cityTiles.has(idx), `seed ${seed}: sanctuary:${sanctuary.id} overlaps city at tile ${idx}`).toBe(false);
        registerSite(idx, `sanctuary:${sanctuary.id}`);
      }
      for (const gym of exp.gymCircuit?.gyms ?? []) {
        expect(cityTiles.has(gym.tileIndex), `seed ${seed}: gym:${gym.id} overlaps city at tile ${gym.tileIndex}`).toBe(false);
        registerSite(gym.tileIndex, `gym:${gym.id}`);
      }
    }

    // Specific pve-faith seed 2027 check: in v29 sky-shrine overlapped nest #24 at tile 62 (13,2); in v30 they are distinct
    const faith29 = createGame(makeSetup({ seed: 2027, gameplayVersion: 29 }));
    const faith30 = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }));
    const sky29 = faith29.expansion!.civilization.sanctuaries.find(s => s.id === 'sky-shrine')!;
    const sky30 = faith30.expansion!.civilization.sanctuaries.find(s => s.id === 'sky-shrine')!;
    const nest24_29 = Object.values(faith29.expansion!.world.nests).find(n => n.tileIndex === hexToIndex(sky29.position, faith29.map));
    const nestOnSky30 = Object.values(faith30.expansion!.world.nests).find(n => n.tileIndex === hexToIndex(sky30.position, faith30.map));
    expect(nest24_29?.id).toBe(24);
    expect(nestOnSky30).toBeUndefined();
  });

  test('FoundCity rejects active nest and sanctuary tiles with invalid-city-site in v30, AI memory remembers rejection, AI isCitySite skips them', () => {
    const state = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }));
    const content = contentFor(state.setup);
    const exp = state.expansion!;
    const nest = Object.values(exp.world.nests)[0];
    const sanctuary = exp.civilization.sanctuaries[0];

    // Ensure no city is within 4 tiles of the chosen nest/sanctuary (move cities far away if needed)
    for (const [siteKind, pos] of [['nest', nest.position], ['sanctuary', sanctuary.position]] as const) {
      const testState = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }), content);
      const targetPos = siteKind === 'nest'
        ? Object.values(testState.expansion!.world.nests).find(n => Object.values(testState.cities).every(c => hexDistance(c.position, n.position, testState.map) >= 4))!.position
        : testState.expansion!.civilization.sanctuaries.find(s => Object.values(testState.cities).every(c => hexDistance(c.position, s.position, testState.map) >= 4))!.position;
      // Clear any units occupying targetPos
      for (const u of Object.values(testState.units)) {
        if (u.location === 'map' && u.position.q === targetPos.q && u.position.r === targetPos.r) delete testState.units[u.id];
      }
      const settlerId = testState.nextEntityId++;
      testState.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, targetPos, content, 0, 1);
      refreshKnowledge(testState, content);
      const view = observe(testState, 0, content);

      // AI site check excludes nest / sanctuary in v30
      expect(isCitySite(view, targetPos, content)).toBe(false);

      // Authority rejects FoundCity with invalid-city-site
      const cmd: Command = { actorId: 0, expectedSeq: testState.commandSeq, action: { type: 'FoundCity', unitId: settlerId } };
      const res = step(testState, cmd, content);
      expect(res).toEqual({ ok: false, reason: 'invalid-city-site' });

      // AI fog memory records the rejected site
      const memory: RejectedCitySite[] = [];
      rememberCityRejection(memory, view, cmd, 'invalid-city-site');
      const nextView = { ...view, commandSeq: view.commandSeq + 1 };
      expect(rejectedCitySite(memory, nextView, targetPos)).toBe(true);
      void pos;
    }

    // Once an active nest is cleared (removed from world.nests), founding on that tile succeeds in v30
    const clearedState = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }), content);
    const clearedNest = Object.values(clearedState.expansion!.world.nests).find(n => Object.values(clearedState.cities).every(c => hexDistance(c.position, n.position, clearedState.map) >= 4))!;
    const clearPos = { ...clearedNest.position };
    delete clearedState.expansion!.world.nests[clearedNest.id];
    for (const u of Object.values(clearedState.units)) {
      if (u.location === 'map' && u.position.q === clearPos.q && u.position.r === clearPos.r) delete clearedState.units[u.id];
    }
    const settlerId = clearedState.nextEntityId++;
    clearedState.units[settlerId] = createMapUnit({ kind: 'logistics', role: 'settler' }, settlerId, 0, clearPos, content, 0, 1);
    refreshKnowledge(clearedState, content);
    const clearedRes = step(clearedState, {
      actorId: 0, expectedSeq: clearedState.commandSeq, action: { type: 'FoundCity', unitId: settlerId },
    }, content);
    expect(clearedRes.ok).toBe(true);
  });

  test('overlord bond caps at 75 in v30 (70 -> 75 allowed, 75 rejected) while v29 still allows offering at 75', () => {
    for (const gv of [29, 30] as const) {
      const state = createGame(makeSetup({ seed: 2027, gameplayVersion: gv }), GAME_CONTENT);
      const overlord = Object.values(state.expansion!.world.overlords)[0];
      const hq = state.cities[state.players[0].headquartersCityId];
      // Place a city right next to the overlord so reach and visibility are satisfied
      const nearTile = neighbors(overlord.position, state.map)
        .map(h => hexToIndex(h, state.map))
        .find((i): i is number => i !== null && state.map.tiles[i] !== 'ocean')!;
      const nearCityId = state.nextEntityId++;
      state.cities[nearCityId] = createCity(nearCityId, 0, indexToHex(nearTile, state.map), false, GAME_CONTENT);
      state.cities[nearCityId].food = 50;
      state.players[0].gold = 100;
      void hq;
      refreshKnowledge(state, GAME_CONTENT);

      // At bond 70 -> offering raises to 75 in both v29 and v30
      overlord.bondByPlayer[0] = 70;
      expect(validateOfferToOverlord(state, 0, { type: 'OfferToOverlord', overlordId: overlord.id, cityId: nearCityId, currency: 'gold' }, GAME_CONTENT)).toBeNull();
      const step70 = step(state, {
        actorId: 0, expectedSeq: state.commandSeq,
        action: { type: 'OfferToOverlord', overlordId: overlord.id, cityId: nearCityId, currency: 'gold' },
      }, GAME_CONTENT);
      expect(step70.ok).toBe(true);
      if (!step70.ok) continue;
      expect(step70.state.expansion!.world.overlords[overlord.id].bondByPlayer[0]).toBe(75);

      // Next round at bond 75
      step70.state.round += 1;
      const action75 = { type: 'OfferToOverlord' as const, overlordId: overlord.id, cityId: nearCityId, currency: 'gold' as const };
      if (gv === 30) {
        expect(validateOfferToOverlord(step70.state, 0, action75, GAME_CONTENT)).toBe('overlord-bond-max');
        expect(step(step70.state, { actorId: 0, expectedSeq: step70.state.commandSeq, action: action75 }, GAME_CONTENT)).toEqual({ ok: false, reason: 'invalid-command' });
      } else {
        expect(validateOfferToOverlord(step70.state, 0, action75, GAME_CONTENT)).toBeNull();
        const step75 = step(step70.state, { actorId: 0, expectedSeq: step70.state.commandSeq, action: action75 }, GAME_CONTENT);
        expect(step75.ok).toBe(true);
        if (step75.ok) expect(step75.state.expansion!.world.overlords[overlord.id].bondByPlayer[0]).toBe(80);
      }
    }
  });

  test('pve-science lake city rejects naval training in v30 with explicit reason, allows coastal open-water cities, and AI avoids lake naval queues', () => {
    // Seed 2027 24x16 map has single-tile lake at idx 268 ({q:-1, r:11}) adjacent to pve-science city #54 ({q:-1, r:12})
    const state30 = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }), GAME_CONTENT);
    const state29 = createGame(makeSetup({ seed: 2027, gameplayVersion: 29 }), GAME_CONTENT);
    const lakePos = { q: -1, r: 11 };
    const lakeIdx = hexToIndex(lakePos, state30.map)!;
    const cityPos = { q: -1, r: 12 };
    expect(lakeIdx).toBe(268);
    expect(state30.map.tiles[lakeIdx]).toBe('ocean');
    expect(isLake(state30.map, lakeIdx)).toBe(true);

    for (const [gv, state] of [[29, state29], [30, state30]] as const) {
      const cityId = state.nextEntityId++;
      state.cities[cityId] = createCity(cityId, 0, cityPos, false, GAME_CONTENT);
      state.players[0].registeredSpeciesIds = [...new Set<SpeciesId>([...state.players[0].registeredSpeciesIds, 'magikarp', 'gyarados', 'horsea'])];
      state.players[0].research.unlockedIds = ['seafaring', 'meteorology'];
      refreshKnowledge(state, GAME_CONTENT);

      const queueCmd: Command = {
        actorId: 0, expectedSeq: state.commandSeq,
        action: { type: 'SetProductionQueue', cityId, orders: [{ item: { kind: 'pokemon', defId: 'gyarados' } }] },
      };
      const res = step(state, queueCmd, GAME_CONTENT);
      if (gv === 30) {
        expect(res).toEqual({ ok: false, reason: 'invalid-production' });
        expect(deploymentTileExists(state.map, cityPos, { kind: 'pokemon', speciesId: 'gyarados' }, GAME_CONTENT, state)).toBe(false);
        const reason = deploymentBlocker(state.map, cityPos, { kind: 'pokemon', speciesId: 'gyarados' }, GAME_CONTENT, state);
        expect(reason).toContain('湖泊');
      } else {
        expect(res.ok).toBe(true);
      }
    }

    // Coastal city touching BOTH a lake tile (lower index) and open ocean deploys naval unit to open ocean in v30
    const hybrid = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }), GAME_CONTENT);
    const hybridCityId = hybrid.nextEntityId++;
    hybrid.cities[hybridCityId] = createCity(hybridCityId, 0, cityPos, false, GAME_CONTENT);
    hybrid.players[0].registeredSpeciesIds = [...new Set<SpeciesId>([...hybrid.players[0].registeredSpeciesIds, 'gyarados'])];
    hybrid.players[0].research.unlockedIds = ['seafaring'];
    const openOceanHex = neighbors(cityPos, hybrid.map).find(h => hexToIndex(h, hybrid.map)! > lakeIdx)!;
    const openOceanIdx = hexToIndex(openOceanHex, hybrid.map)!;
    hybrid.map.tiles[openOceanIdx] = 'ocean';
    hybrid.map.features!.lakes = hybrid.map.features!.lakes.filter(i => i !== openOceanIdx);
    hybrid.map.features!.peaks = hybrid.map.features!.peaks.filter(i => i !== openOceanIdx);
    hybrid.map.features!.landmarks = hybrid.map.features!.landmarks.filter(l => l.tileIndex !== openOceanIdx);
    refreshKnowledge(hybrid, GAME_CONTENT);

    const hybridQueue = step(hybrid, {
      actorId: 0, expectedSeq: hybrid.commandSeq,
      action: { type: 'SetProductionQueue', cityId: hybridCityId, orders: [{ item: { kind: 'pokemon', defId: 'gyarados' } }] },
    }, GAME_CONTENT);
    expect(hybridQueue.ok).toBe(true);
    if (!hybridQueue.ok) return;
    hybridQueue.state.cities[hybridCityId].queue[0].progress = 200;
    let cur = hybridQueue.state;
    for (const seat of cur.turnOrder) {
      const end = step(cur, { actorId: seat, expectedSeq: cur.commandSeq, action: { type: 'EndTurn' } }, GAME_CONTENT);
      expect(end.ok).toBe(true);
      if (!end.ok) return;
      cur = end.state;
    }
    const deployedGyarados = Object.values(cur.units).find(u => u.ownerId === 0 && u.kind === 'pokemon' && u.speciesId === 'gyarados' && u.location === 'map');
    expect(deployedGyarados).toBeDefined();
    if (deployedGyarados && deployedGyarados.location === 'map') {
      expect(hexToIndex(deployedGyarados.position, cur.map)).toBe(openOceanIdx);
    }

    // AI never queues naval units in a lake-only city on v30
    const aiState = createGame(makeSetup({ seed: 2027, gameplayVersion: 30 }), GAME_CONTENT);
    // Keep only the lake city for player 0 and give them gyarados/seafaring so naval would otherwise score highest
    const lakeOnlyId = aiState.nextEntityId++;
    aiState.cities[lakeOnlyId] = createCity(lakeOnlyId, 0, cityPos, true, GAME_CONTENT);
    delete aiState.cities[aiState.players[0].headquartersCityId];
    aiState.players[0].headquartersCityId = lakeOnlyId;
    aiState.players[0].registeredSpeciesIds = ['gyarados'];
    aiState.players[0].research.unlockedIds = ['seafaring'];
    aiState.players[0].gold = 200;
    refreshKnowledge(aiState, GAME_CONTENT);
    const aiView = observe(aiState, 0, GAME_CONTENT);
    const planned = planNext(aiView, { ...RULE_QUERIES, content: GAME_CONTENT });
    if (planned.action.type === 'SetProductionQueue') {
      expect(planned.action.orders.some(o => o.item.kind === 'pokemon' && o.item.defId === 'gyarados')).toBe(false);
    }
  });

  test('explored-but-fogged sanctuary stays in PlayerView and map scene in v30; unexplored stays hidden; v29 keeps visible-only', () => {
    const setup29 = makeSetup({ seed: 2027, gameplayVersion: 29 });
    const setup30 = makeSetup({ seed: 2027, gameplayVersion: 30 });
    const state29 = createGame(setup29, contentFor(setup29));
    const state30 = createGame(setup30, contentFor(setup30));

    for (const [gv, state] of [[29, state29], [30, state30]] as const) {
      const content = contentFor(state.setup);
      const viewInitial = observe(state, 0, content);
      const visibleSet = new Set(viewInitial.visibleTileIds);
      const fogSanctuaries = state.expansion!.civilization.sanctuaries.filter(s => !visibleSet.has(hexToIndex(s.position, state.map)!));
      expect(fogSanctuaries.length).toBeGreaterThanOrEqual(2);
      const [exploredSite, unexploredSite] = fogSanctuaries;
      const exploredIdx = hexToIndex(exploredSite.position, state.map)!;
      const unexploredIdx = hexToIndex(unexploredSite.position, state.map)!;

      // Mark only exploredSite as explored (not currently visible)
      state.knowledge[0].exploredTileIds = [...new Set([...state.knowledge[0].exploredTileIds, exploredIdx])].sort((a, b) => a - b);
      state.knowledge[0].rememberedTiles[exploredIdx] = { biomeId: state.map.tiles[exploredIdx] };
      // Ensure unexploredSite is truly unexplored
      state.knowledge[0].exploredTileIds = state.knowledge[0].exploredTileIds.filter(i => i !== unexploredIdx);
      delete state.knowledge[0].rememberedTiles[unexploredIdx];

      const view = observe(state, 0, content);
      const seenIds = view.expansion!.civilization.sanctuaries.map(s => s.id);
      expect(seenIds).not.toContain(unexploredSite.id);
      if (gv === 30) {
        expect(seenIds).toContain(exploredSite.id);
        const scene = buildScene({
          view,
          selected: null,
          selectedCity: null,
          reachable: [],
          cursorIndex: null,
          actionMode: null,
          actionTargets: [],
          debugOverlay: 'none',
          layers: { yields: false, lens: null },
        });
        const badge = scene.badges.find(b => b.kind === 'icon' && b.index === exploredIdx && (b.icon === 'sanctuary' || b.icon === 'tablet'));
        expect(badge).toBeDefined();
        expect(badge?.dim).toBe(true);
      } else {
        expect(seenIds).not.toContain(exploredSite.id);
      }
    }
  });

  test('v30 fogged explored sanctuary exposes static fields only and never leaks rival ownerId, guardianDefeated, or tabletOwners', () => {
    for (const gv of [29, 30] as const) {
      const setup = makeSetup({ seed: 2027, gameplayVersion: gv });
      const content = contentFor(setup);
      const state = createGame(setup, content);
      const initialVis = new Set(observe(state, 0, content).visibleTileIds);
      const site = state.expansion!.civilization.sanctuaries.find(s => !initialVis.has(hexToIndex(s.position, state.map)!))!;
      const idx = hexToIndex(site.position, state.map)!;

      // Mark the sanctuary tile as explored-but-fogged for P0
      state.knowledge[0].exploredTileIds = [...new Set([...state.knowledge[0].exploredTileIds, idx])].sort((a, b) => a - b);
      state.knowledge[0].rememberedTiles[idx] = { biomeId: state.map.tiles[idx] };

      const beforeView = observe(state, 0, content);
      const beforeSite = beforeView.expansion!.civilization.sanctuaries.find(s => s.id === site.id);
      expect(beforeView.expansion!.civilization.tabletOwners).toEqual({});

      // Rival P1 establishes the sanctuary and defeats its guardian while P0 cannot see the tile
      site.ownerId = 1;
      site.guardianDefeated = true;
      state.expansion!.civilization.tabletOwners[site.tabletId] = 1;

      const afterView = observe(state, 0, content);
      expect(new Set(afterView.visibleTileIds).has(idx)).toBe(false);
      const afterSite = afterView.expansion!.civilization.sanctuaries.find(s => s.id === site.id);
      expect(afterView.expansion!.civilization.tabletOwners).toEqual({});

      if (gv === 29) {
        expect(beforeSite).toBeUndefined();
        expect(afterSite).toBeUndefined();
        continue;
      }

      // v30: static fields remain present while live ownerId / guardianDefeated / tabletOwners stay unchanged in fog
      expect(beforeSite).toMatchObject({
        id: site.id,
        name: site.name,
        position: site.position,
        guardianSpeciesId: site.guardianSpeciesId,
        challengePower: site.challengePower,
        ownerId: null,
        guardianDefeated: false,
      });
      expect(afterSite).toEqual(beforeSite);

      // Map scene keeps the dimmed 'sanctuary' icon and does NOT switch to 'tablet' in fog
      const fogScene = buildScene({
        view: afterView,
        selected: null,
        selectedCity: null,
        reachable: [],
        cursorIndex: null,
        actionMode: null,
        actionTargets: [],
        debugOverlay: 'none',
        layers: { yields: false, lens: null },
      });
      const fogBadge = fogScene.badges.find(b => b.kind === 'icon' && b.index === idx && (b.icon === 'sanctuary' || b.icon === 'tablet'));
      expect(fogBadge).toMatchObject({ kind: 'icon', index: idx, icon: 'sanctuary', dim: true });

      // Once P0 regains direct vision of the tile, real ownerId, guardianDefeated, tabletOwners, and 'tablet' icon appear
      const scoutId = state.nextEntityId++;
      state.units[scoutId] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, scoutId, 0, site.position, content, 0, 1);
      refreshKnowledge(state, content);
      const seenView = observe(state, 0, content);
      expect(new Set(seenView.visibleTileIds).has(idx)).toBe(true);
      expect(seenView.expansion!.civilization.sanctuaries.find(s => s.id === site.id)).toMatchObject({
        id: site.id,
        ownerId: 1,
        guardianDefeated: true,
      });
      expect(seenView.expansion!.civilization.tabletOwners).toEqual({ [site.tabletId]: 1 });
      const seenScene = buildScene({
        view: seenView,
        selected: null,
        selectedCity: null,
        reachable: [],
        cursorIndex: null,
        actionMode: null,
        actionTargets: [],
        debugOverlay: 'none',
        layers: { yields: false, lens: null },
      });
      const seenBadge = seenScene.badges.find(b => b.kind === 'icon' && b.index === idx && (b.icon === 'sanctuary' || b.icon === 'tablet'));
      expect(seenBadge).toMatchObject({ kind: 'icon', index: idx, icon: 'tablet', dim: false });
    }
  });

  // R2-2 (W5 AI Batch 1): AI fogged-sanctuary isolation regression tests (zero sanctuary mechanic changes).
  describe('R2-2: AI fogged sanctuary isolation (establish, team selection, routing, static city-site block)', () => {
    /**
     * Clears earlier domestic / research / leader / economy / wild actions for player 0 so `planNext`
     * reaches sanctuary establishment (`planCivilizationAction`) and sanctuary team routing.
     */
    function prepareSanctuaryPlanningState(state: GameState, content: Content): void {
      const p0 = state.players[0];
      p0.research.techId = 'domestication';
      p0.gold = 95;
      if (state.expansion?.leaders?.players[0]) {
        state.expansion.leaders.players[0].readyAtRound = 99;
        state.expansion.leaders.players[0].uniqueCityIds = Object.values(state.cities)
          .filter(c => c.ownerId === 0)
          .map(c => c.id);
      }
      if (state.expansion?.civilization) {
        for (const rel of Object.values(state.expansion.civilization.relations)) {
          rel.allianceLastRejectedRound = state.round;
          rel.tradeLastRejectedRound = state.round;
        }
      }
      if (state.expansion?.policies) {
        state.expansion.policies[0].freeSwap = false;
        state.expansion.policies[0].charterId = 'gymCode';
        state.expansion.policies[0].governmentFreeSwap = false;
      }
      if (state.expansion?.opening) {
        state.expansion.opening.itemBalls = [];
      }
      for (const city of Object.values(state.cities)) {
        if (city.ownerId === 0) {
          city.queue = [{ id: state.nextEntityId++, progress: 0, item: { kind: 'building', defId: 'pasture' } }];
          city.workedTileIds = [...city.workedTileIds];
          const maxWork = Math.min(city.population, 1);
          if (city.workedTileIds.length < maxWork) {
            const idx = hexToIndex(city.position, state.map)!;
            city.workedTileIds = [idx];
          }
        }
      }
      // Remove wilds and nests near P0 so A1/capture/world actions do not mask sanctuary planning.
      for (const unit of Object.values(state.units)) {
        if (unit.ownerId === null) delete state.units[unit.id];
      }
      if (state.expansion?.world) {
        state.expansion.world.nests = {};
        state.expansion.world.rampagingUnitIds = [];
        state.expansion.world.overlords = {};
        state.expansion.world.resources = {};
      }
      if (state.expansion?.rareBerries) state.expansion.rareBerries.deposits = {};
      if (state.expansion?.legends) state.expansion.legends.sites = {};
      if (state.expansion?.gymCircuit) state.expansion.gymCircuit.gyms = [];
      refreshKnowledge(state, content);
      // Mark all own cities' available tiles worked so AssignWork never preempts sanctuary movement.
      const v = observe(state, 0, content);
      for (const cityView of v.economy.cities) {
        const city = state.cities[cityView.id];
        city.workedTileIds = [...new Set([...cityView.lockedTileIds, ...cityView.availableTileIds])]
          .slice(0, city.population)
          .sort((a, b) => a - b);
      }
    }

    test('hidden mutation on fogged lake-shrine keeps entire PlayerView & concrete AI command identical; re-sighting separates unowned vs rival-owned; static city-site block preserved', () => {
      const setup = makeSetup({ seed: 2027, gameplayVersion: 30, players: [
        { id: 0, controller: 'ai', personality: 'expansion', leaderId: 'joy' },
        { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
        { id: 2, controller: 'ai', personality: 'conservative', leaderId: 'jenny' },
      ] });
      const content = contentFor(setup);
      const baseState = createGame(setup, content);
      prepareSanctuaryPlanningState(baseState, content);

      const lakeSite = baseState.expansion!.civilization.sanctuaries.find(s => s.id === 'lake-shrine')!;
      expect(lakeSite).toBeDefined();
      const lakeIdx = hexToIndex(lakeSite.position, baseState.map)!;
      expect(lakeIdx).toBe(50);

      // Remove all other sanctuaries so only lake-shrine exists as a potential sanctuary target.
      baseState.expansion!.civilization.sanctuaries = [lakeSite];
      // Ensure lake-shrine is NOT visible to P0.
      const initVis = new Set(observe(baseState, 0, content).visibleTileIds);
      expect(initVis.has(lakeIdx)).toBe(false);

      // Case A: unexplored lake-shrine
      const sUnexp = structuredClone(baseState);
      sUnexp.knowledge[0].exploredTileIds = sUnexp.knowledge[0].exploredTileIds.filter(i => i !== lakeIdx);
      delete sUnexp.knowledge[0].rememberedTiles[lakeIdx];
      const vUnexp = observe(sUnexp, 0, content);
      expect(vUnexp.expansion!.civilization.sanctuaries).toHaveLength(0);
      const cmdUnexp = planNext(vUnexp, { ...RULE_QUERIES, content });

      // Case B: explored-but-fogged unowned lake-shrine
      const sExp = structuredClone(sUnexp);
      sExp.knowledge[0].exploredTileIds = [...new Set([...sExp.knowledge[0].exploredTileIds, lakeIdx])].sort((a, b) => a - b);
      sExp.knowledge[0].rememberedTiles[lakeIdx] = { biomeId: sExp.map.tiles[lakeIdx] };
      const vExp = observe(sExp, 0, content);
      const expEntry = vExp.expansion!.civilization.sanctuaries.find(s => s.id === 'lake-shrine')!;
      expect(expEntry).toMatchObject({ id: 'lake-shrine', position: lakeSite.position, ownerId: null, guardianDefeated: false });
      expect('lastChallengeRound' in expEntry).toBe(false);
      // Static city-site avoidance MUST still block founding a city on the explored fogged sanctuary tile.
      expect(isCitySite(vExp, lakeSite.position, content)).toBe(false);
      const cmdExp = planNext(vExp, { ...RULE_QUERIES, content });

      // Case C: hidden mutation in fog (rival P1 establishes, defeats guardian, claims tablet, writes challenge rounds)
      const sMut = structuredClone(sExp);
      const mutSite = sMut.expansion!.civilization.sanctuaries[0]!;
      mutSite.ownerId = 1;
      mutSite.guardianDefeated = true;
      mutSite.challengeRoundByPlayer = { 0: 3, 1: 4 };
      sMut.expansion!.civilization.tabletOwners[mutSite.tabletId] = 1;
      const vMut = observe(sMut, 0, content);
      const cmdMut = planNext(vMut, { ...RULE_QUERIES, content });

      // Entire PlayerView JSON and concrete AI command MUST be byte-for-byte identical across hidden mutation.
      expect(vMut).toEqual(vExp);
      expect(cmdMut).toEqual(cmdExp);
      // AI also produces the exact same concrete command whether lake-shrine is unexplored, explored unowned, or rival-mutated in fog.
      expect(cmdExp).toEqual(cmdUnexp);
      expect(cmdExp.action.type).toBe('Move');
      // Verify the move is NOT EstablishSanctuary and does not target lake-shrine.
      expect(cmdExp.action.type).not.toBe('EstablishSanctuary');

      // Case D: re-sighting visible UNOWNED lake-shrine with actionable unit on site and sufficient gold -> EstablishSanctuary
      const sVisUnowned = structuredClone(sExp);
      const establisherId = sVisUnowned.nextEntityId++;
      sVisUnowned.units[establisherId] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, establisherId, 0, lakeSite.position, content, 0, 1);
      refreshKnowledge(sVisUnowned, content);
      const vVisUnowned = observe(sVisUnowned, 0, content);
      expect(new Set(vVisUnowned.visibleTileIds).has(lakeIdx)).toBe(true);
      expect(vVisUnowned.expansion!.civilization.sanctuaries[0]).toMatchObject({ id: 'lake-shrine', ownerId: null, guardianDefeated: false });
      const cmdVisUnowned = planNext(vVisUnowned, { ...RULE_QUERIES, content });
      expect(cmdVisUnowned.action).toEqual({ type: 'EstablishSanctuary', siteId: 'lake-shrine', unitId: establisherId });
      const establishStep = step(sVisUnowned, cmdVisUnowned, content);
      expect(establishStep.ok).toBe(true);

      // Case E: re-sighting visible RIVAL-OWNED lake-shrine -> real status exposed, AI does NOT establish
      const sVisRival = structuredClone(sMut);
      const scoutId = sVisRival.nextEntityId++;
      sVisRival.units[scoutId] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, scoutId, 0, lakeSite.position, content, 0, 1);
      refreshKnowledge(sVisRival, content);
      const vVisRival = observe(sVisRival, 0, content);
      expect(new Set(vVisRival.visibleTileIds).has(lakeIdx)).toBe(true);
      expect(vVisRival.expansion!.civilization.sanctuaries[0]).toMatchObject({
        id: 'lake-shrine',
        ownerId: 1,
        guardianDefeated: true,
        lastChallengeRound: 3,
      });
      expect(vVisRival.expansion!.civilization.tabletOwners).toEqual({ 'lake-tablet': 1 });
      const cmdVisRival = planNext(vVisRival, { ...RULE_QUERIES, content });
      expect(cmdVisRival.action.type).not.toBe('EstablishSanctuary');
    });

    test('fogged sanctuary ordered BEFORE visible unowned sanctuary still lets AI establish the visible sanctuary', () => {
      const setup = makeSetup({ seed: 2027, gameplayVersion: 30, players: [
        { id: 0, controller: 'ai', personality: 'expansion', leaderId: 'joy' },
        { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
        { id: 2, controller: 'ai', personality: 'conservative', leaderId: 'jenny' },
      ] });
      const content = contentFor(setup);
      const state = createGame(setup, content);
      prepareSanctuaryPlanningState(state, content);

      const initVis = new Set(observe(state, 0, content).visibleTileIds);
      const foggedCandidates = state.expansion!.civilization.sanctuaries.filter(
        s => !initVis.has(hexToIndex(s.position, state.map)!),
      );
      expect(foggedCandidates.length).toBeGreaterThanOrEqual(2);
      const [fogFirst, visSecond] = foggedCandidates;
      const fogIdx = hexToIndex(fogFirst.position, state.map)!;
      const visIdx = hexToIndex(visSecond.position, state.map)!;

      // Put fogFirst BEFORE visSecond in sanctuaries[], mark fogFirst explored-but-fogged, and mutate its hidden owner to rival.
      fogFirst.ownerId = 1;
      fogFirst.guardianDefeated = true;
      state.expansion!.civilization.tabletOwners[fogFirst.tabletId] = 1;
      state.expansion!.civilization.sanctuaries = [fogFirst, visSecond];
      state.knowledge[0].exploredTileIds = [...new Set([...state.knowledge[0].exploredTileIds, fogIdx])].sort((a, b) => a - b);
      state.knowledge[0].rememberedTiles[fogIdx] = { biomeId: state.map.tiles[fogIdx] };

      // Place an actionable P0 combat unit directly on visSecond so visSecond is visible & unowned while fogFirst stays fogged.
      const unitId = state.nextEntityId++;
      state.units[unitId] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, unitId, 0, visSecond.position, content, 0, 1);
      refreshKnowledge(state, content);

      const view = observe(state, 0, content);
      const visSet = new Set(view.visibleTileIds);
      expect(visSet.has(fogIdx)).toBe(false);
      expect(visSet.has(visIdx)).toBe(true);
      // Confirm raw PlayerView keeps fogFirst BEFORE visSecond with masked ownerId: null.
      expect(view.expansion!.civilization.sanctuaries.map(s => s.id)).toEqual([fogFirst.id, visSecond.id]);
      expect(view.expansion!.civilization.sanctuaries[0]).toMatchObject({ id: fogFirst.id, ownerId: null, guardianDefeated: false });

      // Without dynamic visibility filtering in plan.ts, planSanctuaryAction would stop on fogFirst and return null!
      const cmd = planNext(view, { ...RULE_QUERIES, content });
      expect(cmd.action).toEqual({ type: 'EstablishSanctuary', siteId: visSecond.id, unitId });
      expect(step(state, cmd, content).ok).toBe(true);
    });

    test('near fogged sanctuary vs far visible sanctuary in opposite directions: AI establishment, team selection, and routing match fog-removed control and stay invariant under hidden mutations', () => {
      const setup = makeSetup({ seed: 2027, gameplayVersion: 30, players: [
        { id: 0, controller: 'ai', personality: 'aggressive', leaderId: 'lance' },
        { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'joy' },
        { id: 2, controller: 'ai', personality: 'conservative', leaderId: 'jenny' },
      ] });
      const content = contentFor(setup);
      const state = createGame(setup, content);
      // Flatten map to grassland with a fresh MapFeatures object (avoiding terrain.ts WeakMap cache mismatch).
      state.map.tiles = state.map.tiles.map(() => 'grassland');
      if (state.map.features) {
        state.map.features = { hills: [], peaks: [], rivers: [], lakes: [], deep: [], landmarks: [] };
      }
      // Put P0's HQ at far corner (1, 1) and remove other cities/units so vision is tightly controlled.
      for (const c of Object.values(state.cities)) {
        if (c.ownerId === 0) c.position = { q: 1, r: 1 };
        else if (c.ownerId === 1) c.position = { q: 22, r: 14 };
        else c.position = { q: 20, r: 14 };
      }
      for (const u of Object.values(state.units)) delete state.units[u.id];

      // Place two P0 combat units at (10, 8) and (11, 8) (vision radius 2 -> cannot see q=5..7 or q=17).
      const unitA = state.nextEntityId++;
      const unitB = state.nextEntityId++;
      state.units[unitA] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, unitA, 0, { q: 10, r: 8 }, content, 0, 1);
      state.units[unitB] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, unitB, 0, { q: 11, r: 8 }, content, 0, 1);
      // Place a spent NON-COMBAT observer (trader, actionLeft: 0) at (18, 8) to reveal the FAR visible sanctuary at (17, 8)
      // without entering `combat` distance sorting in plan.ts (a pokemon observer there would pollute minCombatDistFar!).
      const farObserver = state.nextEntityId++;
      state.units[farObserver] = createMapUnit({ kind: 'logistics', role: 'trader' }, farObserver, 0, { q: 18, r: 8 }, content, 0, 0);

      // NEAR fogged sanctuary to the WEST at (7, 8) (hex dist 3 from unitA — strictly outside vision 2!),
      // FAR visible unowned sanctuary in the OPPOSITE direction (EAST) at (17, 8) (hex dist 7 from unitA, 6 from unitB).
      const [nearFogSite, farVisSite] = state.expansion!.civilization.sanctuaries;
      nearFogSite.position = { q: 7, r: 8 };
      nearFogSite.ownerId = null;
      nearFogSite.guardianDefeated = false;
      farVisSite.position = { q: 17, r: 8 };
      farVisSite.ownerId = null;
      farVisSite.guardianDefeated = false;
      state.expansion!.civilization.sanctuaries = [nearFogSite, farVisSite];

      prepareSanctuaryPlanningState(state, content);
      // Explore the whole map so exploration gain = 0 everywhere and movement is driven purely by sanctuary routing.
      state.knowledge[0].exploredTileIds = state.map.tiles.map((_, idx) => idx);
      for (let idx = 0; idx < state.map.tiles.length; idx++) {
        state.knowledge[0].rememberedTiles[idx] = { biomeId: state.map.tiles[idx] };
      }

      const nearIdx = hexToIndex(nearFogSite.position, state.map)!;
      const farIdx = hexToIndex(farVisSite.position, state.map)!;

      // Control state: fogged near sanctuary completely absent from sanctuaries[]
      const sControl = structuredClone(state);
      sControl.expansion!.civilization.sanctuaries = [structuredClone(farVisSite)];

      // Mutated state: near fogged sanctuary hidden-mutated to rival-owned & defeated
      const sMut = structuredClone(state);
      sMut.expansion!.civilization.sanctuaries[0]!.ownerId = 1;
      sMut.expansion!.civilization.sanctuaries[0]!.guardianDefeated = true;
      sMut.expansion!.civilization.tabletOwners[nearFogSite.tabletId] = 1;

      const vBase = observe(state, 0, content);
      const vMut = observe(sMut, 0, content);
      const vControl = observe(sControl, 0, content);
      expect(vControl.expansion!.civilization.sanctuaries.map(s => s.id)).toEqual([farVisSite.id]);

      // Confirm visibility & unpolluted combat-unit distance geometry (min combat distance to near fogged < far visible!)
      expect(new Set(vBase.visibleTileIds).has(nearIdx)).toBe(false);
      expect(new Set(vBase.visibleTileIds).has(farIdx)).toBe(true);
      const ownCombat = vBase.units.filter(u => u.ownerId === 0 && u.kind === 'pokemon');
      const minCombatDistNear = Math.min(...ownCombat.map(u => hexDistance(u.position, nearFogSite.position, state.map)));
      const minCombatDistFar = Math.min(...ownCombat.map(u => hexDistance(u.position, farVisSite.position, state.map)));
      expect(minCombatDistNear).toBe(3);
      expect(minCombatDistFar).toBe(6);
      expect(minCombatDistNear).toBeLessThan(minCombatDistFar);
      expect(vMut).toEqual(vBase);

      // Static city-site block still active on the near fogged sanctuary tile
      expect(isCitySite(vBase, nearFogSite.position, content)).toBe(false);

      // Run 2 sequential commands (covering both team members unitA & unitB) in base, mutated, and fog-removed control.
      const runTwoMoves = (start: GameState) => {
        let cur = structuredClone(start);
        const actions: Command['action'][] = [];
        for (let i = 0; i < 2; i++) {
          const v = observe(cur, 0, content);
          const cmd = planNext(v, { ...RULE_QUERIES, content });
          actions.push(cmd.action);
          const res = step(cur, cmd, content);
          expect(res.ok).toBe(true);
          if (!res.ok) break;
          cur = res.state;
        }
        return actions;
      };

      const movesBase = runTwoMoves(state);
      const movesMut = runTwoMoves(sMut);
      const movesControl = runTwoMoves(sControl);

      // Exact match across base, hidden-mutated, and fog-removed control for both team moves!
      expect(movesMut).toEqual(movesBase);
      expect(movesControl).toEqual(movesBase);

      // Verify both moves strictly approach the FAR visible sanctuary (east) and move AWAY from the NEAR fogged sanctuary (west)!
      for (const action of movesBase) {
        expect(action.type).toBe('Move');
        if (action.type !== 'Move') continue;
        const unitBefore = state.units[action.unitId];
        expect(unitBefore.location).toBe('map');
        if (unitBefore.location !== 'map') continue;
        const distFarBefore = hexDistance(unitBefore.position, farVisSite.position, state.map);
        const distFarAfter = hexDistance(action.to, farVisSite.position, state.map);
        const distNearBefore = hexDistance(unitBefore.position, nearFogSite.position, state.map);
        const distNearAfter = hexDistance(action.to, nearFogSite.position, state.map);
        expect(distFarAfter).toBeLessThan(distFarBefore);
        expect(distNearAfter).toBeGreaterThan(distNearBefore);
      }

      // Establishment under the same opposite-direction geometry: once an actionable unit arrives at farVisSite while
      // nearFogSite remains explored-but-fogged and ordered first, AI establishes farVisSite (matching fog-removed control & hidden mutation).
      const buildEstablishCase = (src: GameState) => {
        const sEst = structuredClone(src);
        const establisherId = sEst.nextEntityId++;
        sEst.units[establisherId] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, establisherId, 0, farVisSite.position, content, 0, 1);
        refreshKnowledge(sEst, content);
        return { sEst, establisherId };
      };
      const estBase = buildEstablishCase(state);
      const estMut = buildEstablishCase(sMut);
      const estControl = buildEstablishCase(sControl);
      const vEstBase = observe(estBase.sEst, 0, content);
      expect(new Set(vEstBase.visibleTileIds).has(nearIdx)).toBe(false);
      expect(new Set(vEstBase.visibleTileIds).has(farIdx)).toBe(true);
      const cmdEstBase = planNext(vEstBase, { ...RULE_QUERIES, content });
      const cmdEstMut = planNext(observe(estMut.sEst, 0, content), { ...RULE_QUERIES, content });
      const cmdEstControl = planNext(observe(estControl.sEst, 0, content), { ...RULE_QUERIES, content });
      expect(cmdEstBase.action).toEqual({ type: 'EstablishSanctuary', siteId: farVisSite.id, unitId: estBase.establisherId });
      expect(cmdEstMut.action).toEqual(cmdEstBase.action);
      expect(cmdEstControl.action).toEqual(cmdEstBase.action);
      expect(step(estBase.sEst, cmdEstBase, content).ok).toBe(true);
    });
  });
});
