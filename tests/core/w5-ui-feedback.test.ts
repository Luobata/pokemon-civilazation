import { describe, expect, test } from 'vitest';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe } from '../../src/core/vision.ts';
import { hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import type { GameSetup, GameState, MapUnit } from '../../src/core/model.ts';
import type { TechId } from '../../src/content/economy.ts';
import { contentFor } from '../../src/content/units.ts';
import { ERA_DEFINITIONS } from '../../src/content/eras.ts';
import { TREE_TECHS } from '../../src/content/tech-tree.ts';
import { WORLD_DEFINITIONS } from '../../src/content/world-systems.ts';
import { deficitWarningToast, overlordTierReached, toastFor, toastResolved } from '../../src/browser/notifications.ts';
import { ChronicleLog } from '../../src/browser/chronicle.ts';
import { chronicleArtUrl } from '../../src/browser/chronicle-art.ts';
import { previewWinRateTier, winRateTier } from '../../src/browser/lineup-picker.ts';
import { nestClearPreview } from '../../src/browser/expansion-panel.ts';
import { evolutionCards, stoneAlternativeEvaluations } from '../../src/browser/evolution-panel.ts';
import { worldCards } from '../../src/browser/world-cards.ts';
import { OVERVIEW_SECTIONS, SYSTEM_SECTIONS } from '../../src/guide/systems.ts';

type PokemonUnit = Extract<MapUnit, { kind: 'pokemon' }>;
const isPokemon = (u: MapUnit): u is PokemonUnit => u.kind === 'pokemon';

function v30Setup(eraProgression: 'simple-v1' | 'full-v1' = 'simple-v1'): GameSetup {
  return {
    seed: 11,
    width: 24,
    height: 16,
    roundLimit: 200,
    expansionVersion: 1,
    eraProgression,
    gameplayVersion: 30,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'ai', personality: 'aggressive' },
    ],
  };
}

function makeState(eraProgression: 'simple-v1' | 'full-v1' = 'simple-v1'): { state: GameState; content: ReturnType<typeof contentFor> } {
  const setup = v30Setup(eraProgression);
  const content = contentFor(setup);
  return { state: createGame(setup, content), content };
}

describe('W5 UI hints & feedback', () => {
  test('U1: deficit warning toast, GoldDeficit & UnitRemoved toasts, and chronicle deficit entries', () => {
    const { state, content } = makeState();
    const normalView = observe(state, 0, content);
    expect(deficitWarningToast(normalView)).toBeNull();

    // Projected negative gold at round end triggers persistent deficit warning toast
    const deficitState = structuredClone(state);
    deficitState.players[0].gold = 0;
    const hq = deficitState.cities[deficitState.players[0].headquartersCityId];
    for (let i = 0; i < 6; i++) {
      const id = deficitState.nextEntityId++;
      deficitState.units[id] = createMapUnit({ kind: 'pokemon', speciesId: 'charizard' }, id, 0, hq.position, content);
    }
    const deficitView = observe(deficitState, 0, content);
    expect(deficitView.economy.projectedNextGold).toBeLessThan(0);
    const warn = deficitWarningToast(deficitView);
    expect(warn).not.toBeNull();
    expect(warn!.strategic).toBe(true);
    expect(warn!.persistent).toBe(true);
    expect(warn!.title).toContain('赤字预警');
    expect(toastResolved(warn!, deficitView)).toBe(false);
    expect(toastResolved(warn!, normalView)).toBe(true);

    // GoldDeficit & UnitRemoved(deficitDisbanded) events produce toasts and chronicle entries
    const disbandUnit = deficitView.units.find((u): u is PokemonUnit => u.ownerId === 0 && isPokemon(u))!;
    const gToast = toastFor({ type: 'GoldDeficit', playerId: 0, gold: -5, deficitRounds: 1 }, deficitView);
    expect(gToast?.title).toContain('国库赤字');
    expect(gToast?.detail).toContain('破产');
    expect(toastFor({ type: 'GoldDeficit', playerId: 1, gold: -5, deficitRounds: 1 }, deficitView)).toBeNull();

    const uToast = toastFor(
      { type: 'UnitRemoved', playerId: 0, unitId: disbandUnit.id, reason: 'deficitDisbanded' },
      deficitView,
      { unitName: id => id === disbandUnit.id ? '喷火龙' : undefined },
    );
    expect(uToast?.title).toContain('赤字遣散：喷火龙');
    expect(uToast?.strategic).toBe(true);

    const log = new ChronicleLog();
    log.reset(deficitView);
    const added = log.observe(deficitView, deficitView, [
      { seq: 1, payload: { type: 'GoldDeficit', playerId: 0, gold: -5, deficitRounds: 2 } },
      { seq: 2, payload: { type: 'UnitRemoved', playerId: 0, unitId: disbandUnit.id, reason: 'deficitDisbanded' } },
    ]);
    expect(added.map(e => e.kind)).toEqual(['deficit', 'deficit']);
    expect(added[0].title).toContain('国库赤字');
    expect(added[1].title).toContain('赤字遣散');
    expect(chronicleArtUrl('deficit')).toMatch(/^data:image\//);
  });

  test('U3 / C4: winRateTier thresholds, same-source previewWinRateTier, and ClearNest preview math', () => {
    expect(winRateTier(100)).toEqual({ label: '占优', tone: 'favored', percent: 100 });
    expect(winRateTier(65)).toEqual({ label: '占优', tone: 'favored', percent: 65 });
    expect(winRateTier(64)).toEqual({ label: '均势', tone: 'even', percent: 64 });
    expect(winRateTier(35)).toEqual({ label: '均势', tone: 'even', percent: 35 });
    expect(winRateTier(34)).toEqual({ label: '劣势', tone: 'unfavored', percent: 34 });
    expect(winRateTier(0)).toEqual({ label: '劣势', tone: 'unfavored', percent: 0 });

    const { state, content } = makeState();
    const view = observe(state, 0, content);
    // Championship opponents aren't announced on round 1 -> must return null (never infer)
    expect(previewWinRateTier(view, { kind: 'championship', key: '' }, content)).toBeNull();

    // Place own Pokémon on a discovered gym so previewWinRateTier computes a valid same-source tier
    const gym = state.expansion!.gymCircuit!.gyms[0];
    if (!state.knowledge[0].exploredTileIds.includes(gym.tileIndex)) state.knowledge[0].exploredTileIds.push(gym.tileIndex);
    const unit = Object.values(state.units).find(u => u.ownerId === 0 && u.kind === 'pokemon')!;
    if (unit.location === 'map') unit.position = indexToHex(gym.tileIndex, state.map);
    const gymView = observe(state, 0, content);
    const tier = previewWinRateTier(gymView, { kind: 'gym', key: String(gym.id) }, content);
    expect(tier).not.toBeNull();
    expect(['占优', '均势', '劣势']).toContain(tier!.label);

    // ClearNest preview matches core/nests.ts formula and never drops unit below 1 HP
    const pokemon = gymView.units.find((u): u is PokemonUnit => u.id === unit.id && isPokemon(u))!;
    const previewFull = nestClearPreview({ ...pokemon, hp: 50 }, { hp: 20, maxHp: 52 }, content);
    expect(previewFull.damage).toBe(Math.max(3, Math.floor(content.species[pokemon.speciesId].attack / 3)));
    expect(previewFull.counter).toBe(WORLD_DEFINITIONS.nests.damage);
    expect(previewFull.unitHpAfter).toBe(50 - WORLD_DEFINITIONS.nests.damage);
    expect(previewFull.clears).toBe(false);

    const previewLowHp = nestClearPreview({ ...pokemon, hp: 5 }, { hp: 3, maxHp: 52 }, content);
    expect(previewLowHp.counter).toBe(4);
    expect(previewLowHp.unitHpAfter).toBe(1);
    expect(previewLowHp.clears).toBe(true);
  });

  test('U5: overlordTierReached thresholds (15/40/75) and tier-up toast', () => {
    expect(overlordTierReached(10, 15)).toBe(1);
    expect(overlordTierReached(15, 20)).toBeNull();
    expect(overlordTierReached(35, 40)).toBe(2);
    expect(overlordTierReached(70, 75)).toBe(3);
    expect(overlordTierReached(75, 80)).toBeNull();

    const { state, content } = makeState();
    const overlord = Object.values(state.expansion!.world.overlords)[0];
    const view = observe(state, 0, content);
    expect(toastFor({ type: 'WorldOverlordOffered', playerId: 0, overlordId: overlord.id, cityId: 1, currency: 'gold', bondBefore: 15, bondAfter: 20 }, view)).toBeNull();
    const t2 = toastFor({ type: 'WorldOverlordOffered', playerId: 0, overlordId: overlord.id, cityId: 1, currency: 'gold', bondBefore: 35, bondAfter: 40 }, view);
    expect(t2?.title).toContain('第 2 档');
    expect(t2?.detail).toContain('40');
    const t3 = toastFor({ type: 'WorldOverlordOffered', playerId: 0, overlordId: overlord.id, cityId: 1, currency: 'food', bondBefore: 70, bondAfter: 75 }, view);
    expect(t3?.title).toContain('第 3 档');
    expect(t3?.detail).toContain('最高档');
  });

  test('U6 / P2: unreachable Gen 4 Leafeon stone alternative is omitted in simple-v1, kept in full-v1', () => {
    // 1. simple-v1 (maxGeneration = 3): Leafeon requires Gen 4 -> omitted from stoneAlternativeEvaluations
    const simple = makeState('simple-v1');
    const hq1 = simple.state.cities[simple.state.players[0].headquartersCityId];
    simple.state.players[0].gold = 300;
    simple.state.players[0].research.unlockedIds = ['domestication', 'berryCultivation', 'stoneCraft', 'typeResearch', 'fieldObservation', 'medicine', 'training'];
    simple.state.expansion!.world.players[0].stoneInventory.leafStone = 2;
    simple.state.expansion!.world.players[0].stoneInventory.moonStone = 2;
    const eeveeId1 = simple.state.nextEntityId++;
    const tile1 = neighbors(hq1.position, simple.state.map)[0];
    simple.state.map.tiles[hexToIndex(tile1, simple.state.map)!] = 'grassland';
    const eevee1 = createMapUnit({ kind: 'pokemon', speciesId: 'eevee' }, eeveeId1, 0, tile1, simple.content, 300);
    eevee1.actionLeft = 1;
    simple.state.units[eeveeId1] = eevee1;
    const simpleView = observe(simple.state, 0, simple.content);
    const simpleEevee = simpleView.units.find((u): u is PokemonUnit => u.id === eeveeId1 && isPokemon(u))!;
    const simpleAlts = stoneAlternativeEvaluations(simpleView, simpleEevee, simple.content);
    expect(simpleAlts.map(a => a.speciesId)).toContain('umbreon');
    expect(simpleAlts.map(a => a.speciesId)).not.toContain('leafeon');
    const simpleCards = evolutionCards(simpleView, simpleEevee, simple.content, null);
    const simpleLeafeon = simpleCards.find(c => c.speciesId === 'leafeon');
    expect(simpleLeafeon).toBeDefined();
    expect(simpleLeafeon!.stoneAltNote).toBeUndefined();
    expect(simpleLeafeon!.stoneId).toBeUndefined();
    expect(simpleLeafeon!.ready).toBe(false);

    // 2. full-v1 (maxGeneration = 9): Gen 3 shows disabled Leafeon with era reason; Gen 4 non-forest is ready; forest is natural (no stoneId)
    const full = makeState('full-v1');
    const hq2 = full.state.cities[full.state.players[0].headquartersCityId];
    const allTechs = Object.keys(TREE_TECHS) as TechId[];
    const trainingFirst: TechId[] = ['training', ...allTechs.filter(id => id !== 'training')];
    const gen3Count = ERA_DEFINITIONS['full-v1'][2].threshold;
    const gen4Count = ERA_DEFINITIONS['full-v1'][3].threshold;
    full.state.players[0].gold = 300;
    full.state.players[0].research.unlockedIds = trainingFirst.slice(0, gen3Count);
    full.state.expansion!.world.players[0].stoneInventory.leafStone = 2;
    const eeveeId2 = full.state.nextEntityId++;
    const tile2 = neighbors(hq2.position, full.state.map)[0];
    const tile2Idx = hexToIndex(tile2, full.state.map)!;
    full.state.map.tiles[tile2Idx] = 'grassland';
    const eevee2 = createMapUnit({ kind: 'pokemon', speciesId: 'eevee' }, eeveeId2, 0, tile2, full.content, 300);
    eevee2.actionLeft = 1;
    full.state.units[eeveeId2] = eevee2;
    const fullGen3View = observe(full.state, 0, full.content);
    const gen3Eevee = fullGen3View.units.find((u): u is PokemonUnit => u.id === eeveeId2 && isPokemon(u))!;
    const gen3Leafeon = stoneAlternativeEvaluations(fullGen3View, gen3Eevee, full.content).find(a => a.speciesId === 'leafeon');
    expect(gen3Leafeon).toBeDefined();
    expect(gen3Leafeon!.ready).toBe(false);
    expect(gen3Leafeon!.missing.some(m => m.includes('世代'))).toBe(true);

    // Advance to Gen 4 by unlocking enough techs
    full.state.players[0].research.unlockedIds = trainingFirst.slice(0, gen4Count);
    const fullGen4View = observe(full.state, 0, full.content);
    const gen4Eevee = fullGen4View.units.find((u): u is PokemonUnit => u.id === eeveeId2 && isPokemon(u))!;
    const gen4Alt = stoneAlternativeEvaluations(fullGen4View, gen4Eevee, full.content).find(a => a.speciesId === 'leafeon')!;
    expect(gen4Alt.naturalConditionMet).toBe(false);
    expect(gen4Alt.ready).toBe(true);
    expect(evolutionCards(fullGen4View, gen4Eevee, full.content, null).find(c => c.speciesId === 'leafeon')?.stoneId).toBe('leafStone');

    // On forest tile in Gen 4: natural condition met -> stoneId omitted so stone isn't wasted
    full.state.map.tiles[tile2Idx] = 'forest';
    const forestView = observe(full.state, 0, full.content);
    const forestEevee = forestView.units.find((u): u is PokemonUnit => u.id === eeveeId2 && isPokemon(u))!;
    const forestAlt = stoneAlternativeEvaluations(forestView, forestEevee, full.content).find(a => a.speciesId === 'leafeon')!;
    expect(forestAlt.naturalConditionMet).toBe(true);
    expect(evolutionCards(forestView, forestEevee, full.content, null).find(c => c.speciesId === 'leafeon')?.stoneId).toBeUndefined();
  });

  test('U8: v30 fogged sanctuary card shows unknown status without leaking owner/guardian/tablet, prioritizes visible sanctuary', () => {
    const { state, content } = makeState();
    const visible = new Set(observe(state, 0, content).visibleTileIds);
    const sanctuaries = Object.values(state.expansion!.civilization.sanctuaries);
    const fogged = sanctuaries.filter(s => !visible.has(hexToIndex(s.position, state.map)!));
    expect(fogged.length).toBeGreaterThan(0);

    // Force all sanctuaries into explored-but-fogged tiles with different hidden states A vs B
    const fogOnlyA = structuredClone(state);
    const fogOnlyB = structuredClone(state);
    const hiddenTiles = state.map.tiles.map((_, idx) => idx).filter(idx => !visible.has(idx));
    Object.values(fogOnlyA.expansion!.civilization.sanctuaries).forEach((s, i) => {
      const idx = hiddenTiles[i * 5 % hiddenTiles.length];
      s.position = indexToHex(idx, state.map);
      s.ownerId = null;
      s.guardianDefeated = false;
      if (!fogOnlyA.knowledge[0].exploredTileIds.includes(idx)) fogOnlyA.knowledge[0].exploredTileIds.push(idx);
    });
    Object.values(fogOnlyB.expansion!.civilization.sanctuaries).forEach((s, i) => {
      const idx = hiddenTiles[i * 5 % hiddenTiles.length];
      s.position = indexToHex(idx, state.map);
      s.ownerId = 1;
      s.guardianDefeated = true;
      if (!fogOnlyB.knowledge[0].exploredTileIds.includes(idx)) fogOnlyB.knowledge[0].exploredTileIds.push(idx);
    });

    const cardA = worldCards(observe(fogOnlyA, 0, content), content).find(c => c.id === 'sanctuary');
    const cardB = worldCards(observe(fogOnlyB, 0, content), content).find(c => c.id === 'sanctuary');
    expect(cardA).toBeDefined();
    expect(cardA!.status).toBe('迷雾中 · 状态未知');
    expect(cardA!.tileIndex).toBeTypeOf('number');
    expect(cardA!.tip).not.toContain('未控制 · 建立 80 金');
    expect(cardA).toEqual(cardB);

    // When one sanctuary IS visible, worldCards prioritizes it over a fogged sanctuary
    const mixed = structuredClone(fogOnlyA);
    const visTile = [...visible][0];
    const [firstSanc] = Object.values(mixed.expansion!.civilization.sanctuaries);
    firstSanc.position = indexToHex(visTile, state.map);
    firstSanc.ownerId = null;
    const mixedCard = worldCards(observe(mixed, 0, content), content).find(c => c.id === 'sanctuary');
    expect(mixedCard?.title).toBe(firstSanc.name);
    expect(mixedCard?.status).toBe('未控制 · 建立 80 金');
  });

  test('W4 suggestion 7: handbook victory formula reflects v30 default × 1.08 and v30 Pokédex wording', () => {
    const victory = OVERVIEW_SECTIONS.find(s => s.id === 'victory')!;
    expect(victory.html).toContain('× 1.08');
    expect(victory.html).toContain('v29 及更早为 × 1.2');
    expect(victory.html).toContain('训练或进化');

    const world = SYSTEM_SECTIONS.find(s => s.id === 'world')!;
    expect(world.html).toContain('v30 起');
    expect(world.html).toContain('训练或普通经验进化');
  });
});
