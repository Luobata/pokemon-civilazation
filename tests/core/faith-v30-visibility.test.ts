import { describe, expect, test } from 'vitest';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import { GameSession, replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { ChronicleLog } from '../../src/browser/chronicle.ts';
import { toastFor } from '../../src/browser/notifications.ts';
import { PresentationController } from '../../src/browser/shell/presentation.ts';
import type { PresentationHost } from '../../src/browser/shell/presentation.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { FAITH_RULES } from '../../src/content/faith-legends.ts';
import type { TenetId } from '../../src/content/faith-legends.ts';
import { FAITH_V30_TUNING } from '../../src/content/pace-v30.ts';
import { contentFor } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { clonePlain } from '../../src/core/clone.ts';
import { dedicationDeeds } from '../../src/core/dedications.ts';
import { relationFor } from '../../src/core/diplomacy.ts';
import {
  cityFaith,
  faithCityEventReaches,
  offeringCap,
  observeFaith,
  resolveFaithRound,
  spreadCost,
  validateFaithAction,
  viewSpreadTargetStatus,
} from '../../src/core/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, GameEvent, GameSetup, GameState, MapUnit, PlayerView, VisibleEvent } from '../../src/core/model.ts';
import { reachablePaths } from '../../src/core/movement.ts';
import { phantomCost, validateOfferingOrPhantom } from '../../src/core/offerings-phantoms.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe, projectEvents, refreshKnowledge, visibleTiles } from '../../src/core/vision.ts';
import { planNext } from '../../src/ai/plan.ts';
import { rememberCityRejection } from '../../src/ai/memory.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { faithV30Fixture } from '../browser/fixtures/faith-v30.ts';

function makeSetup(gameplayVersion: GameplayVersion, players = 4, seed = 2027): GameSetup {
  const starters = ['bulbasaur', 'charmander', 'squirtle'] as const;
  const leaders = ['oak', 'lance', 'brock', 'misty'] as const;
  return {
    seed,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    multiplayer: true,
    eraProgression: 'simple-v1',
    gameplayVersion,
    players: Array.from({ length: players }, (_, id) => ({
      id,
      controller: 'human' as const,
      starterId: starters[id % starters.length],
      leaderId: leaders[id % leaders.length],
    })),
  };
}

function submit(state: GameState, actorId: number, action: Command['action']) {
  const content = contentFor(state.setup);
  return step(state, { actorId, expectedSeq: state.commandSeq, action }, content);
}

function advanceRound(state: GameState): GameState {
  let current = state;
  const startRound = current.round;
  while (current.round === startRound && !current.outcome) {
    const res = submit(current, current.activePlayerId, { type: 'EndTurn' });
    if (!res.ok) throw new Error(`EndTurn failed: ${res.reason}`);
    current = res.state;
  }
  return current;
}

function makeScout(ownerId: number, position: Hex, unitId: number): MapUnit {
  return {
    id: unitId,
    kind: 'pokemon',
    speciesId: 'pikachu',
    ownerId,
    location: 'map',
    position: { ...position },
    hp: 20,
    xp: 0,
    actionLeft: 1,
    enraged: false,
    wildHome: null,
  };
}

function placeScoutNear(state: GameState, ownerId: number, target: Hex, unitId: number): Hex {
  const spot = neighbors(target, state.map).find(pos => {
    const idx = hexToIndex(pos, state.map);
    return idx !== null && state.map.tiles[idx] !== 'ocean';
  }) ?? target;
  state.units[unitId] = makeScout(ownerId, spot, unitId);
  return spot;
}

/** Finds a land tile unseen by `viewerId`, within `[minDist, maxDist]` of `origin`, and > 5 tiles from all non-HQ cities of `viewerId`. */
function findIsolatedFogTile(
  state: GameState,
  viewerId: number,
  origin: Hex,
  minDist: number,
  maxDist: number,
  excludeTiles: readonly Hex[] = [],
  minExcludeDist = 2,
): Hex {
  const content = contentFor(state.setup);
  const vis = visibleTiles(state, viewerId, content);
  const hqId = state.players[viewerId].headquartersCityId;
  const nonHqOwnCities = Object.values(state.cities).filter(c => c.ownerId === viewerId && c.id !== hqId);
  const hqPos = state.cities[hqId].position;
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean' || vis.has(i)) continue;
    const pos = indexToHex(i, state.map);
    const d = hexDistance(origin, pos, state.map);
    if (d < minDist || d > maxDist) continue;
    // Also stay outside P0's HQ territory work radius (3) so territory overlays never change when owner changes.
    if (hexDistance(hqPos, pos, state.map) <= 4) continue;
    if (nonHqOwnCities.some(c => hexDistance(c.position, pos, state.map) <= 5)) continue;
    if (excludeTiles.some(other => hexDistance(other, pos, state.map) < minExcludeDist)) continue;
    return pos;
  }
  throw new Error(`No isolated fog tile found in [${minDist}, ${maxDist}]`);
}

function findMovableFogPair(state: GameState, viewerId: number, excludeTiles: readonly Hex[]): { start: Hex; dest: Hex } {
  const content = contentFor(state.setup);
  const vis = visibleTiles(state, viewerId, content);
  const occupied = new Set([
    ...Object.values(state.cities).map(c => hexToIndex(c.position, state.map)!),
    ...Object.values(state.units).filter(isMapUnit).map(u => hexToIndex(u.position, state.map)!),
  ]);
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean' || vis.has(i) || occupied.has(i) || state.map.features?.peaks?.includes(i)) continue;
    const start = indexToHex(i, state.map);
    if (excludeTiles.some(other => hexDistance(other, start, state.map) < 2)) continue;
    const dest = neighbors(start, state.map).find(pos => {
      const idx = hexToIndex(pos, state.map);
      return idx !== null
        && state.map.tiles[idx] !== 'ocean'
        && !vis.has(idx)
        && !occupied.has(idx)
        && !state.map.features?.peaks?.includes(idx)
        && excludeTiles.every(other => hexDistance(other, pos, state.map) >= 2);
    });
    if (dest) return { start, dest };
  }
  throw new Error('No movable fog tile pair found');
}

function createFoundedV30FourPlayer(tenets: [TenetId, TenetId] = ['shrineGold', 'harmony']): { state: GameState; fogPos: Hex } {
  let state = createGame(makeSetup(30, 4, 2027));
  const civ0 = state.expansion!.civilization.players[0];
  civ0.lifetimeOfferings = FAITH_RULES.foundLifetime;
  civ0.offeringPoints = FAITH_RULES.foundCost + 40;
  const founded = submit(state, 0, { type: 'FoundFaith', legend: 'lugia', tenets });
  if (!founded.ok) throw new Error(`FoundFaith failed: ${founded.reason}`);
  state = advanceRound(founded.state);
  // Diplomacy: P0<->P1 peace, P0<->P2 war, P0<->P3 peace.
  relationFor(state.diplomacy, 0, 2)!.status = 'war';
  const hq0 = state.cities[state.players[0].headquartersCityId];
  const fogPos = findIsolatedFogTile(state, 0, hq0.position, 5, 8);
  return { state, fogPos };
}

function assertViewsByteEqual(a: GameState, b: GameState, viewerId: number, label: string): void {
  const content = contentFor(a.setup);
  const viewA = observe(a, viewerId, content);
  const viewB = observe(b, viewerId, content);
  expect(canonicalSerialize(viewA), `${label} observe(${viewerId}) must be byte-identical`).toBe(canonicalSerialize(viewB));
}

function runPresentationOutputs(view: PlayerView, projected: readonly VisibleEvent[]): { activities: string[]; toasts: string[] } {
  const activityLog: { text: string; round: number; routine?: boolean }[] = [];
  const toasts: string[] = [];
  const host = {
    canvas: {} as HTMLCanvasElement,
    renderer: { mode: 'flat' } as unknown as PresentationHost['renderer'],
    ui: { activityLog, notice: '', camera: { x: 0, y: 0, zoom: 1 } } as unknown as PresentationHost['ui'],
    rail: {
      push: (item: { title: string; detail?: string } | null) => {
        if (item) toasts.push(`${item.title} | ${item.detail ?? ''}`);
      },
    } as unknown as PresentationHost['rail'],
    getSession: () => undefined,
    currentView: () => view,
    onLegendArrival: () => undefined,
    onControls: () => undefined,
    onRequestFrame: () => undefined,
  } satisfies PresentationHost;
  const ctrl = new PresentationController(host);
  for (const ev of projected) {
    ctrl.recordActivity(ev.payload, false);
  }
  return { activities: activityLog.map(entry => entry.text), toasts };
}

function createV30SessionAtState(state: GameState): GameSession {
  const session = new GameSession({
    ...state.setup,
    multiplayer: undefined,
    players: state.setup.players.map((p, idx) => (idx === 0
      ? { id: p.id, controller: 'human' as const, starterId: 'bulbasaur' as const, leaderId: p.leaderId }
      : { id: p.id, controller: 'ai' as const, personality: 'conservative' as const, leaderId: p.leaderId })),
  });
  // Inject exact authoritative state through internal field only for testing PlayerSession receipt projection on synthetic fog fixtures.
  (session as unknown as { state: GameState }).state = clonePlain(state);
  (session as unknown as { observedState: GameState | null }).observedState = null;
  return session;
}

describe('W2 Pack 1 (1-A): v30 active SpreadFaith strictly requires current visibility', () => {
  test('T1-1: G1 (25 pts) & G2 (40 pts) equal public view precondition + 4-way hidden ownership invariance + secret self-conversion in fog', () => {
    const { state: base, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(base.setup);
    const cityId = 930;

    for (const points of [25, 40] as const) {
      const worlds = ([1, 3, 2, null] as const).map(trueOwner => {
        const w = clonePlain(base);
        w.expansion!.civilization.players[0].offeringPoints = points;
        w.cities[cityId] = { ...createCity(cityId, trueOwner ?? 1, fogPos, false), ownerId: trueOwner };
        // P0 remembers #930 as belonging to alive peaceful P1.
        w.knowledge[0].lastKnownCities[cityId] = {
          ownerId: 1,
          position: { ...fogPos },
          lastSeenRound: w.round - 1,
          headquartersOf: null,
        };
        return { trueOwner, state: w };
      });

      // Failable equal-public-view precondition: observe(0) must be byte-identical across all 4 hidden owners!
      for (let i = 1; i < worlds.length; i++) {
        assertViewsByteEqual(worlds[0].state, worlds[i].state, 0, `points=${points} owner=${String(worlds[i].trueOwner)}`);
      }

      for (const { trueOwner, state: w } of worlds) {
        const view0 = observe(w, 0, content);
        const rememberedTarget = { id: cityId, ownerId: 1 as number | null, position: fogPos };
        // Layer 1: view quote -> ok:false, base cost 20, hostile:false, spread-unseen
        expect(viewSpreadTargetStatus(view0, rememberedTarget), `G(pts=${points}, owner=${String(trueOwner)}) view`).toEqual({
          ok: false,
          cost: 20,
          hostile: false,
          reason: 'spread-unseen',
        });
        // Layer 2: authority validator -> spread-unseen
        expect(validateFaithAction(w, 0, { type: 'SpreadFaith', cityId }, content)).toBe('spread-unseen');
        // Layer 3 & 4: direct step() and PlayerSession receipt -> invalid-command, zero deduction/pressure/events
        const beforeSeq = w.commandSeq;
        const stepRes = submit(w, 0, { type: 'SpreadFaith', cityId });
        expect(stepRes).toEqual({ ok: false, reason: 'invalid-command' });
        const playerSession = createV30SessionAtState(w).asPlayerSession();
        const receipt = playerSession.issue({ type: 'SpreadFaith', cityId });
        expect(receipt).toEqual({ ok: false, reason: 'invalid-command' });
        expect(playerSession.getView().expansion!.civilization.player.offeringPoints).toBe(points);
        expect(playerSession.getView().commandSeq).toBe(beforeSeq);
        expect(playerSession.presentationQueue).toEqual([]);
      }
    }

    // Fogged city secretly already following P0's faith still returns spread-unseen (not spread-unavailable).
    const secretFollower = clonePlain(base);
    secretFollower.expansion!.civilization.players[0].offeringPoints = 40;
    secretFollower.cities[cityId] = createCity(cityId, 1, fogPos, false);
    secretFollower.expansion!.faith!.cityFaith[cityId] = 0;
    secretFollower.knowledge[0].lastKnownCities[cityId] = { ownerId: 1, position: { ...fogPos }, lastSeenRound: secretFollower.round - 1, headquartersOf: null };
    expect(validateFaithAction(secretFollower, 0, { type: 'SpreadFaith', cityId }, content)).toBe('spread-unseen');
    expect(viewSpreadTargetStatus(observe(secretFollower, 0, content), { id: cityId, ownerId: 1, position: fogPos })).toEqual({
      ok: false,
      cost: 20,
      hostile: false,
      reason: 'spread-unseen',
    });
  });

  test('T1-2: reverse G3/G4 (remembered war P2), G5a (shared public CityDefected + fog ReclaimCity), and G5b (remembered eliminated P1)', () => {
    const { state: base, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(base.setup);
    const cityId = 930;

    // G3 (25) & G4 (40): remembered as WAR P2 -> no stale war surcharge (hostile:false, cost:20) and uniform spread-unseen.
    for (const points of [25, 40] as const) {
      const worlds = ([1, 3, 2, null] as const).map(trueOwner => {
        const w = clonePlain(base);
        w.expansion!.civilization.players[0].offeringPoints = points;
        w.cities[cityId] = { ...createCity(cityId, trueOwner ?? 1, fogPos, false), ownerId: trueOwner };
        w.knowledge[0].lastKnownCities[cityId] = { ownerId: 2, position: { ...fogPos }, lastSeenRound: w.round - 1, headquartersOf: null };
        return w;
      });
      for (let i = 1; i < worlds.length; i++) assertViewsByteEqual(worlds[0], worlds[i], 0, `G3/G4 pts=${points} #${i}`);
      for (const w of worlds) {
        expect(viewSpreadTargetStatus(observe(w, 0, content), { id: cityId, ownerId: 2, position: fogPos })).toEqual({
          ok: false,
          cost: 20,
          hostile: false,
          reason: 'spread-unseen',
        });
        expect(validateFaithAction(w, 0, { type: 'SpreadFaith', cityId }, content)).toBe('spread-unseen');
        expect(submit(w, 0, { type: 'SpreadFaith', cityId })).toEqual({ ok: false, reason: 'invalid-command' });
      }
    }

    // G5a: Both worlds share the exact same public CityDefected history in fog, then P3 / P2 legally ReclaimCity in fog (80g + near city <= 6) vs stays neutral at equal commandSeq.
    const g5aBase = clonePlain(base);
    g5aBase.expansion!.civilization.players[0].offeringPoints = 40;
    g5aBase.cities[cityId] = createCity(cityId, 1, fogPos, false);
    g5aBase.expansion!.bonds![cityId] = 1;
    // Make #930 lose bond and defect publicly on round resolution (distance > 6 from P1 HQ and low satisfaction).
    g5aBase.expansion!.world.players[1].satisfaction = 0;
    g5aBase.cities[cityId].capturedAtRound = g5aBase.round;
    g5aBase.knowledge[0].lastKnownCities[cityId] = { ownerId: 1, position: { ...fogPos }, lastSeenRound: g5aBase.round - 1, headquartersOf: null };
    // Place legal nearby cities (<= 6 from fogPos, still unseen by P0 and > 5 from non-HQ P0 cities) for P3 and P2 so ReclaimCity is legal.
    const nearFogP3 = findIsolatedFogTile(g5aBase, 0, fogPos, 2, 4, [fogPos]);
    const nearFogP2 = findIsolatedFogTile(g5aBase, 0, fogPos, 2, 4, [fogPos, nearFogP3]);
    g5aBase.cities[934] = createCity(934, 3, nearFogP3, false);
    g5aBase.cities[935] = createCity(935, 2, nearFogP2, false);
    g5aBase.players[3].gold = 120;
    g5aBase.players[2].gold = 120;
    // Also place a fog scout for P3 to perform a no-op move in World A so all 3 worlds share identical commandSeq!
    const { start: p3UnitPos, dest: p3MoveTarget } = findMovableFogPair(g5aBase, 0, [fogPos, nearFogP3, nearFogP2]);
    g5aBase.units[9501] = makeScout(3, p3UnitPos, 9501);

    // Trigger real public CityDefected during round end!
    let defected = g5aBase;
    let sawDefect = false;
    const startR = defected.round;
    while (defected.round === startR) {
      const beforeStep = defected;
      const res = submit(defected, defected.activePlayerId, { type: 'EndTurn' });
      expect(res.ok).toBe(true);
      if (!res.ok) break;
      if (res.events.some(e => e.payload.type === 'CityDefected' && e.payload.cityId === cityId)) {
        const p0Proj = projectEvents(beforeStep, res.state, res.events, 0, content);
        expect(p0Proj.some(e => e.payload.type === 'CityDefected' && e.payload.cityId === cityId)).toBe(true);
        sawDefect = true;
      }
      defected = res.state;
    }
    expect(sawDefect).toBe(true);
    expect(defected.cities[cityId].ownerId).toBeNull();
    // P0 remembers #930 as neutral (ownerId: null) in fog.
    defected.knowledge[0].lastKnownCities[cityId] = { ownerId: null, position: { ...fogPos }, lastSeenRound: defected.round - 1, headquartersOf: null };

    // Advance turn to P3 (for World A no-op fog move vs World B fog ReclaimCity) and P2 (World C fog ReclaimCity), then return to P0 at identical commandSeq!
    const buildG5aWorld = (mode: 'neutral' | 'reclaimP3' | 'reclaimP2'): GameState => {
      let w = clonePlain(defected);
      const runTurn = (actor: number) => {
        if (actor === 2 && mode === 'reclaimP2') {
          const r = submit(w, 2, { type: 'ReclaimCity', cityId });
          expect(r.ok).toBe(true);
          if (r.ok) {
            expect(projectEvents(w, r.state, r.events, 0, content)).toEqual([]);
            w = r.state;
          }
        }
        if (actor === 3 && mode === 'reclaimP3') {
          const r = submit(w, 3, { type: 'ReclaimCity', cityId });
          expect(r.ok).toBe(true);
          if (r.ok) {
            expect(projectEvents(w, r.state, r.events, 0, content)).toEqual([]);
            w = r.state;
          }
        }
        if (actor === 3 && mode === 'neutral') {
          const r = submit(w, 3, { type: 'Move', unitId: 9501, to: p3MoveTarget });
          expect(r.ok).toBe(true);
          if (r.ok) w = r.state;
        }
        const e = submit(w, actor, { type: 'EndTurn' });
        expect(e.ok).toBe(true);
        if (e.ok) w = e.state;
      };
      // P0 -> P1 -> P2 -> P3 -> P0
      for (const actor of [0, 1, 2, 3]) runTurn(actor);
      return w;
    };
    const wG5aNeutral = buildG5aWorld('neutral');
    const wG5aP3 = buildG5aWorld('reclaimP3');
    const wG5aP2 = buildG5aWorld('reclaimP2');
    expect(wG5aNeutral.cities[cityId].ownerId).toBeNull();
    expect(wG5aP3.cities[cityId].ownerId).toBe(3);
    expect(wG5aP2.cities[cityId].ownerId).toBe(2);
    expect(wG5aNeutral.commandSeq).toBe(wG5aP3.commandSeq);
    expect(wG5aNeutral.commandSeq).toBe(wG5aP2.commandSeq);
    assertViewsByteEqual(wG5aNeutral, wG5aP3, 0, 'G5a neutral vs P3 reclaimed');
    assertViewsByteEqual(wG5aNeutral, wG5aP2, 0, 'G5a neutral vs P2 reclaimed');
    for (const w of [wG5aNeutral, wG5aP3, wG5aP2]) {
      expect(viewSpreadTargetStatus(observe(w, 0, content), { id: cityId, ownerId: null, position: fogPos })).toEqual({
        ok: false,
        cost: 20,
        hostile: false,
        reason: 'spread-unseen',
      });
      expect(validateFaithAction(w, 0, { type: 'SpreadFaith', cityId }, content)).toBe('spread-unseen');
      expect(submit(w, 0, { type: 'SpreadFaith', cityId })).toEqual({ ok: false, reason: 'invalid-command' });
    }

    // G5b: P1 is eliminated; P0 still remembers #930 as owned by eliminated P1; hidden owner is neutral vs P3 vs war P2.
    const g5bBase = clonePlain(base);
    g5bBase.expansion!.civilization.players[0].offeringPoints = 40;
    g5bBase.cities[g5bBase.players[1].headquartersCityId].ownerId = 3;
    eliminateCivilization(g5bBase, 1, content);
    const g5bWorlds = ([null, 3, 2] as const).map(trueOwner => {
      const w = clonePlain(g5bBase);
      w.cities[cityId] = { ...createCity(cityId, trueOwner ?? 3, fogPos, false), ownerId: trueOwner };
      w.knowledge[0].lastKnownCities[cityId] = { ownerId: 1, position: { ...fogPos }, lastSeenRound: w.round - 1, headquartersOf: null };
      return w;
    });
    assertViewsByteEqual(g5bWorlds[0], g5bWorlds[1], 0, 'G5b neutral vs P3');
    assertViewsByteEqual(g5bWorlds[0], g5bWorlds[2], 0, 'G5b neutral vs P2');
    for (const w of g5bWorlds) {
      expect(viewSpreadTargetStatus(observe(w, 0, content), { id: cityId, ownerId: 1, position: fogPos })).toEqual({
        ok: false,
        cost: 20,
        hostile: false,
        reason: 'spread-unseen',
      });
      expect(validateFaithAction(w, 0, { type: 'SpreadFaith', cityId }, content)).toBe('spread-unseen');
      expect(submit(w, 0, { type: 'SpreadFaith', cityId })).toEqual({ ok: false, reason: 'invalid-command' });
    }
  });

  test('T1-3: regaining vision aligns preview cost, validation, and actual deduction (19/20, 29/30, 14/15, 22/23 +50, war/peace/W6 call-to-arms, visible neutral)', () => {
    for (const [tenets, peaceCost, warCost, expectedPressure] of [
      [['shrineGold', 'harmony'] as [TenetId, TenetId], 20, 30, 40],
      [['missionaries', 'shrineGold'] as [TenetId, TenetId], 15, 23, 50],
    ] as const) {
      const { state: base, fogPos } = createFoundedV30FourPlayer(tenets);
      const content = contentFor(base.setup);
      const cityId = 930;
      base.cities[cityId] = createCity(cityId, 1, fogPos, false);
      placeScoutNear(base, 0, fogPos, 9601);
      refreshKnowledge(base, content);

      // Peace boundary: peaceCost - 1 rejected, peaceCost accepted with exact deduction and pressure.
      const peaceLow = clonePlain(base);
      peaceLow.expansion!.civilization.players[0].offeringPoints = peaceCost - 1;
      expect(viewSpreadTargetStatus(observe(peaceLow, 0, content), { id: cityId, ownerId: 2, position: fogPos })).toEqual({
        ok: false,
        cost: peaceCost,
        hostile: false,
        reason: 'faith-offering',
      });
      expect(validateFaithAction(peaceLow, 0, { type: 'SpreadFaith', cityId }, content)).toBe('faith-offering');

      const peaceExact = clonePlain(base);
      peaceExact.expansion!.civilization.players[0].offeringPoints = peaceCost;
      const peaceView = observe(peaceExact, 0, content);
      const peaceQuote = viewSpreadTargetStatus(peaceView, { id: cityId, ownerId: 2, position: fogPos }); // even with stale target.ownerId, uses live visibleCity!
      expect(peaceQuote).toEqual({ ok: true, cost: peaceCost, hostile: false, reason: null });
      expect(spreadCost(peaceExact, 0, cityId)).toBe(peaceQuote.cost);
      const peaceBefore = peaceExact.expansion!.civilization.players[0].offeringPoints;
      const peaceRes = submit(peaceExact, 0, { type: 'SpreadFaith', cityId });
      expect(peaceRes.ok).toBe(true);
      if (peaceRes.ok) {
        const peaceAfter = peaceRes.state.expansion!.civilization.players[0].offeringPoints;
        expect(peaceBefore - peaceAfter).toBe(peaceQuote.cost);
        expect(peaceAfter).toBe(0);
        expect(peaceRes.state.expansion!.faith!.pressure[cityId][0]).toBe(expectedPressure);
      }

      // DeclareWar -> immediately switches to warCost (warCost - 1 rejected, warCost accepted).
      let warState = clonePlain(base);
      const decWar = submit(warState, 0, { type: 'DeclareWar', targetPlayerId: 1 });
      expect(decWar.ok).toBe(true);
      if (!decWar.ok) return;
      warState = decWar.state;
      warState.expansion!.civilization.players[0].offeringPoints = warCost - 1;
      expect(viewSpreadTargetStatus(observe(warState, 0, content), { id: cityId, ownerId: 1, position: fogPos })).toEqual({
        ok: false,
        cost: warCost,
        hostile: true,
        reason: 'faith-offering',
      });
      expect(validateFaithAction(warState, 0, { type: 'SpreadFaith', cityId }, content)).toBe('faith-offering');

      warState.expansion!.civilization.players[0].offeringPoints = warCost;
      const warQuote = viewSpreadTargetStatus(observe(warState, 0, content), { id: cityId, ownerId: 1, position: fogPos });
      expect(warQuote).toEqual({ ok: true, cost: warCost, hostile: true, reason: null });
      const warBefore = warState.expansion!.civilization.players[0].offeringPoints;
      const warRes = submit(warState, 0, { type: 'SpreadFaith', cityId });
      expect(warRes.ok).toBe(true);
      if (warRes.ok) {
        const warAfter = warRes.state.expansion!.civilization.players[0].offeringPoints;
        expect(warBefore - warAfter).toBe(warQuote.cost);
        expect(warAfter).toBe(0);
        expect(warRes.state.expansion!.faith!.pressure[cityId][0]).toBe(expectedPressure);
      }

      // Peace restored via MakePeace + RespondPeace (after the 5-round minimum war window) -> immediately drops back to peaceCost!
      let truceState = clonePlain(warState);
      for (let r = 0; r < 5; r++) truceState = advanceRound(truceState);
      const mp = submit(truceState, 0, { type: 'MakePeace', targetPlayerId: 1 });
      expect(mp.ok).toBe(true);
      if (!mp.ok) return;
      truceState = mp.state;
      const e0 = submit(truceState, 0, { type: 'EndTurn' });
      expect(e0.ok).toBe(true);
      if (!e0.ok) return;
      truceState = e0.state;
      const rp = submit(truceState, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
      expect(rp.ok).toBe(true);
      if (!rp.ok) return;
      truceState = advanceRound(rp.state);
      truceState.expansion!.civilization.players[0].offeringPoints = peaceCost;
      const truceQuote = viewSpreadTargetStatus(observe(truceState, 0, content), { id: cityId, ownerId: 1, position: fogPos });
      expect(truceQuote).toEqual({ ok: true, cost: peaceCost, hostile: false, reason: null });
      const truceRes = submit(truceState, 0, { type: 'SpreadFaith', cityId });
      expect(truceRes.ok).toBe(true);
      if (truceRes.ok) {
        expect(peaceCost - truceRes.state.expansion!.civilization.players[0].offeringPoints).toBe(truceQuote.cost);
      }

      // W6 Call-to-Arms war entry: P0 allied with P3; P1 declares war on P3 -> P0 accepts CallToArms -> cost immediately rises to warCost!
      let ctaState = clonePlain(base);
      const rel03 = ctaState.expansion!.civilization.relations['0:3']!;
      rel03.allianceSinceRound = 1;
      // Advance to P1's turn so P1 can declare war on P3.
      const toP1 = submit(ctaState, 0, { type: 'EndTurn' });
      expect(toP1.ok).toBe(true);
      if (!toP1.ok) return;
      ctaState = toP1.state;
      const p1Declares = submit(ctaState, 1, { type: 'DeclareWar', targetPlayerId: 3 });
      expect(p1Declares.ok).toBe(true);
      if (!p1Declares.ok) return;
      ctaState = advanceRound(p1Declares.state);
      expect(ctaState.expansion!.civilization.callToArms?.some(r => r.allyId === 0 && r.defenderId === 3 && r.aggressorId === 1)).toBe(true);
      // Before accepting: still peaceCost.
      ctaState.expansion!.civilization.players[0].offeringPoints = warCost;
      expect(viewSpreadTargetStatus(observe(ctaState, 0, content), { id: cityId, ownerId: 1, position: fogPos }).cost).toBe(peaceCost);
      const joinWar = submit(ctaState, 0, { type: 'RespondCallToArms', defenderId: 3, aggressorId: 1, join: true });
      expect(joinWar.ok).toBe(true);
      if (!joinWar.ok) return;
      ctaState = joinWar.state;
      const ctaQuote = viewSpreadTargetStatus(observe(ctaState, 0, content), { id: cityId, ownerId: 1, position: fogPos });
      expect(ctaQuote).toEqual({ ok: true, cost: warCost, hostile: true, reason: null });
      const ctaSpread = submit(ctaState, 0, { type: 'SpreadFaith', cityId });
      expect(ctaSpread.ok).toBe(true);
      if (ctaSpread.ok) {
        expect(warCost - ctaSpread.state.expansion!.civilization.players[0].offeringPoints).toBe(ctaQuote.cost);
      }
    }

    // Visible neutral city returns spread-unavailable in both view and authority.
    const { state: neutralState, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(neutralState.setup);
    neutralState.cities[930] = { ...createCity(930, 1, fogPos, false), ownerId: null };
    placeScoutNear(neutralState, 0, fogPos, 9602);
    expect(viewSpreadTargetStatus(observe(neutralState, 0, content), { id: 930, ownerId: null, position: fogPos })).toEqual({
      ok: false,
      cost: 20,
      hostile: false,
      reason: 'spread-unavailable',
    });
    expect(validateFaithAction(neutralState, 0, { type: 'SpreadFaith', cityId: 930 }, content)).toBe('spread-unavailable');
  });

  test('T1-4 & T1-5: removing non-last vision source keeps active spread; removing last source blocks it; 4-tile passive spread still ticks in fog; ID oracle defense', () => {
    const { state, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(state.setup);
    const cityId = 930;
    state.cities[cityId] = createCity(cityId, 1, fogPos, false);
    state.expansion!.civilization.players[0].offeringPoints = 40;

    // Two vision sources illuminate #930: scout #9701 + scout #9702.
    placeScoutNear(state, 0, fogPos, 9701);
    placeScoutNear(state, 0, fogPos, 9702);
    refreshKnowledge(state, content);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId }, content)).toBeNull();
    expect(viewSpreadTargetStatus(observe(state, 0, content), { id: cityId, ownerId: 1, position: fogPos }).ok).toBe(true);

    // Remove first scout -> second scout still illuminates #930 -> still allowed!
    delete state.units[9701];
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId }, content)).toBeNull();
    expect(viewSpreadTargetStatus(observe(state, 0, content), { id: cityId, ownerId: 1, position: fogPos }).ok).toBe(true);

    // Remove last scout -> immediately blocked (even though #930 is in lastKnownCities)!
    delete state.units[9702];
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId }, content)).toBe('spread-unseen');
    expect(viewSpreadTargetStatus(observe(state, 0, content), { id: cityId, ownerId: 1, position: fogPos }).reason).toBe('spread-unseen');

    // Passive 4-tile spread still adds +3 pressure to fogged #930 from a nearby faithful city at round end!
    const passiveSourcePos = findIsolatedFogTile(state, 0, fogPos, 2, 4, [fogPos]);
    state.cities[936] = createCity(936, 2, passiveSourcePos, false);
    state.expansion!.faith!.cityFaith[936] = 0;
    resolveFaithRound(state, content);
    expect(state.expansion!.faith!.pressure[cityId]?.[0]).toBe(FAITH_RULES.passivePressure);

    // T1-5: ID enumeration oracle defense — all 5 non-visible categories return identical spread-unseen & invalid-command!
    const hq0 = state.cities[state.players[0].headquartersCityId];
    const unseenIn8Pos = findIsolatedFogTile(state, 0, hq0.position, 5, 8, [fogPos, passiveSourcePos]);
    const unseenOut8Pos = findIsolatedFogTile(state, 0, hq0.position, 10, 14, [fogPos, passiveSourcePos, unseenIn8Pos]);
    const exploredOnlyPos = findIsolatedFogTile(state, 0, hq0.position, 5, 8, [fogPos, passiveSourcePos, unseenIn8Pos, unseenOut8Pos]);
    state.cities[937] = createCity(937, 1, unseenIn8Pos, false);
    state.cities[938] = createCity(938, 1, unseenOut8Pos, false);
    state.cities[939] = createCity(939, 1, exploredOnlyPos, false);
    const expIdx = hexToIndex(exploredOnlyPos, state.map)!;
    state.knowledge[0].exploredTileIds = [...new Set([...state.knowledge[0].exploredTileIds, expIdx])].sort((a, b) => a - b);

    const view0 = observe(state, 0, content);
    for (const [id, pos] of [
      [99999, fogPos],
      [937, unseenIn8Pos],
      [938, unseenOut8Pos],
      [939, exploredOnlyPos],
      [930, fogPos],
    ] as const) {
      expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: id }, content)).toBe('spread-unseen');
      expect(viewSpreadTargetStatus(view0, { id, ownerId: 1, position: pos })).toEqual({
        ok: false,
        cost: 20,
        hostile: false,
        reason: 'spread-unseen',
      });
      expect(submit(state, 0, { type: 'SpreadFaith', cityId: id })).toEqual({ ok: false, reason: 'invalid-command' });
    }
  });
});

describe('W2 Pack 1 (4-A2): v30 FaithView & event projection isolation (no founder exception, after-settlement visibility)', () => {
  test('T4-1: paired-world #990/#991 swap isolates ownPressure & cityFaith while preserving public totals; positive control distinguishes visible 0 vs fogged undefined', () => {
    const { state: base, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(base.setup);
    const hq0 = base.cities[base.players[0].headquartersCityId];
    const pos990 = fogPos;
    const pos991 = findIsolatedFogTile(base, 0, hq0.position, 5, 14, [pos990], 6);

    // Give P1 a founded faith too so foreign pressure/conversion is realistic.
    base.expansion!.faith!.faiths[1] = { founderId: 1, legend: 'hooh', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    base.cities[990] = createCity(990, 2, pos990, false);
    base.cities[991] = createCity(991, 2, pos991, false);

    // Subcase a: pressure key isolation (#990 vs #991 with rival pressure {1: 40}, P0 pressure 0).
    const pressA = clonePlain(base);
    const pressB = clonePlain(base);
    pressA.expansion!.faith!.pressure[990] = { 1: 40 };
    pressB.expansion!.faith!.pressure[991] = { 1: 40 };
    const viewPA = observe(pressA, 0, content);
    const viewPB = observe(pressB, 0, content);
    expect(viewPA.expansion!.faith!.ownPressure[990]).toBeUndefined();
    expect(viewPA.expansion!.faith!.ownPressure[991]).toBeUndefined();
    expect(viewPB.expansion!.faith!.ownPressure[990]).toBeUndefined();
    expect(viewPB.expansion!.faith!.ownPressure[991]).toBeUndefined();
    assertViewsByteEqual(pressA, pressB, 0, 'T4-1a pressure swap');

    // Subcase b: cityFaith key isolation (#990 vs #991 converted to P1; P1 followers & opponents[].converted identical).
    const convA = clonePlain(base);
    const convB = clonePlain(base);
    convA.expansion!.faith!.cityFaith[990] = 1;
    convB.expansion!.faith!.cityFaith[991] = 1;
    const viewCA = observe(convA, 0, content);
    const viewCB = observe(convB, 0, content);
    expect(viewCA.expansion!.faith!.cityFaith[990]).toBeUndefined();
    expect(viewCA.expansion!.faith!.cityFaith[991]).toBeUndefined();
    expect(viewCB.expansion!.faith!.cityFaith[990]).toBeUndefined();
    expect(viewCB.expansion!.faith!.cityFaith[991]).toBeUndefined();
    // Public global progress remains intact!
    expect(viewCA.expansion!.faith!.faiths.find(f => f.founderId === 1)!.followers).toBe(1);
    expect(viewCA.expansion!.faith!.faithProgress![1]).toBeGreaterThan(0);
    assertViewsByteEqual(convA, convB, 0, 'T4-1b cityFaith swap');

    // Positive control: illuminate #990 (while #991 remains in fog) -> visible #990 gets exact 0 pressure & founder 1; fogged #991 stays undefined!
    const visControl = clonePlain(convA);
    visControl.expansion!.faith!.pressure[990] = { 1: 40 };
    placeScoutNear(visControl, 0, pos990, 9801);
    const viewVis = observe(visControl, 0, content);
    expect(viewVis.expansion!.faith!.cityFaith[990]).toBe(1);
    expect(viewVis.expansion!.faith!.ownPressure[990]).toBe(0); // visible legitimate 0 (distinct from fogged undefined!)
    expect(viewVis.expansion!.faith!.cityFaith[991]).toBeUndefined();
    expect(viewVis.expansion!.faith!.ownPressure[991]).toBeUndefined();
    // Same visible #990 WITHOUT any rival pressure entry still returns 0 (does not leak foreign pressure existence on visible enemy cities!).
    const visNoRivalPress = clonePlain(visControl);
    delete visNoRivalPress.expansion!.faith!.pressure[990];
    expect(observe(visNoRivalPress, 0, content).expansion!.faith!.ownPressure[990]).toBe(0);
    // And with own pressure 40 -> returns 40.
    visControl.expansion!.faith!.pressure[990][0] = 40;
    expect(observe(visControl, 0, content).expansion!.faith!.ownPressure[990]).toBe(40);
  });

  test('T4-2: passive conversion of unseen & remembered-fog city removes founder exception while preserving owner delivery, public totals, and dedication deeds', () => {
    const { state, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(state.setup);
    const cityId = 990;
    state.cities[cityId] = createCity(cityId, 2, fogPos, false);
    // Adjacent foreign city within 4 hexes follows P0's faith and passively pushes #990 from 97 -> 100.
    const sourcePos = findIsolatedFogTile(state, 0, fogPos, 2, 4, [fogPos]);
    state.cities[992] = createCity(992, 3, sourcePos, false);
    state.expansion!.faith!.cityFaith[992] = 0;
    state.expansion!.faith!.pressure[cityId] = { 0: 97 };

    for (const remembered of [false, true] as const) {
      const before = clonePlain(state);
      if (remembered) {
        before.knowledge[0].lastKnownCities[cityId] = { ownerId: 2, position: { ...fogPos }, lastSeenRound: before.round - 1, headquartersOf: null };
      }
      const after = clonePlain(before);
      const payloads = resolveFaithRound(after, content);
      const rawEvents: GameEvent[] = payloads.map((payload, idx) => ({ seq: idx + 1, index: idx, payload }));

      expect(payloads).toContainEqual({ type: 'CityConverted', playerId: 0, cityId, legend: 'lugia', public: true });
      expect(cityFaith(after, cityId)).toBe(0);
      // Authoritative dedications STILL award cityConverted to founder P0!
      expect(dedicationDeeds(before, after, payloads, [])).toContainEqual([0, 'cityConverted']);
      // Public global progress reflects conversion!
      const afterView0 = observe(after, 0, content);
      expect(afterView0.expansion!.faith!.faiths.find(f => f.founderId === 0)!.followers).toBeGreaterThanOrEqual(3);
      expect(afterView0.expansion!.faith!.cityFaith[cityId]).toBeUndefined();
      // Founder P0 does NOT receive CityConverted (NO founder exception!).
      expect(projectEvents(before, after, rawEvents, 0, content).some(e => e.payload.type === 'CityConverted' && e.payload.cityId === cityId)).toBe(false);
      // City owner P2 DOES receive CityConverted!
      expect(projectEvents(before, after, rawEvents, 2, content).some(e => e.payload.type === 'CityConverted' && e.payload.cityId === cityId)).toBe(true);
    }
  });

  test('T4-3: purification thresholds (84->49 detach, 85->50 keep, 100->65 cooldown R+3) + real active/passive/purify events across all reachable role×timing cells and all 4 output surfaces (incl. Chronicle replay)', () => {
    const { state: base, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(base.setup);
    const cityId = 990;
    const cityIdx = hexToIndex(fogPos, base.map)!;
    base.expansion!.faith!.faiths[1] = { founderId: 1, legend: 'hooh', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    base.cities[cityId] = createCity(cityId, 2, fogPos, false);
    base.players[2].gold = 200;

    // 1) Purification threshold precision via real step(PurifyCity): 84->49 (detach), 85->50 (keep), 100->65 (keep, cooldown until R+3).
    const testPurifyAt = (initialPressure: number) => {
      const s = clonePlain(base);
      s.activePlayerId = 2;
      s.expansion!.faith!.pressure[cityId] = { 1: initialPressure };
      s.expansion!.faith!.cityFaith[cityId] = 1;
      s.expansion!.faith!.convertedAtRound![cityId] = 1;
      const res = submit(s, 2, { type: 'PurifyCity', cityId });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.reason);
      return { before: s, after: res.state, events: res.events };
    };
    const p84 = testPurifyAt(84);
    expect(p84.after.expansion!.faith!.pressure[cityId][1]).toBe(49);
    expect(cityFaith(p84.after, cityId)).toBeNull();
    expect(p84.events.map(e => e.payload)).toContainEqual({
      type: 'CityPurified', playerId: 2, cityId, detached: true, previousLegend: 'hooh', public: true,
    });

    const p85 = testPurifyAt(85);
    expect(p85.after.expansion!.faith!.pressure[cityId][1]).toBe(50);
    expect(cityFaith(p85.after, cityId)).toBe(1);
    expect(p85.events.map(e => e.payload)).toContainEqual({
      type: 'CityPurified', playerId: 2, cityId, detached: false, public: true,
    });

    const p100 = testPurifyAt(100);
    expect(p100.after.expansion!.faith!.pressure[cityId][1]).toBe(65);
    expect(cityFaith(p100.after, cityId)).toBe(1);
    let cdState = p100.after;
    const purifyRound = p100.before.round;
    for (const delta of [0, 1, 2]) {
      if (delta > 0) cdState = advanceRound(cdState);
      expect(cdState.round).toBe(purifyRound + delta);
      expect(validateFaithAction(cdState, 2, { type: 'PurifyCity', cityId }, content)).toBe('purify-cooldown');
    }
    cdState = advanceRound(cdState);
    expect(cdState.round).toBe(purifyRound + 3);
    expect(validateFaithAction(cdState, 2, { type: 'PurifyCity', cityId }, content)).toBeNull();

    // 2) Real active CityConverted via step(SpreadFaith) (verifying active provenance: offering deducted, spreadsThisRound incremented).
    const activeStart = clonePlain(base);
    activeStart.expansion!.civilization.players[0].offeringPoints = 40;
    activeStart.expansion!.faith!.pressure[cityId] = { 0: 60 };
    placeScoutNear(activeStart, 0, fogPos, 9810);
    refreshKnowledge(activeStart, content);
    const activeRes = submit(activeStart, 0, { type: 'SpreadFaith', cityId });
    expect(activeRes.ok).toBe(true);
    if (!activeRes.ok) throw new Error(activeRes.reason);
    expect(activeRes.state.expansion!.civilization.players[0].offeringPoints).toBe(10); // war surcharge 30 deducted
    expect(activeRes.state.expansion!.faith!.spreadsThisRound?.[0]?.[cityId]).toBe(1);
    const activeEvents = activeRes.events.filter(e => e.payload.type === 'CityConverted' && e.payload.cityId === cityId);
    expect(activeEvents).toHaveLength(1);
    expect(activeEvents[0].payload).toEqual({ type: 'CityConverted', playerId: 0, cityId, legend: 'lugia', public: true });

    // 3) Real passive CityConverted via full round-end step(EndTurn) -> resolveFaithRound (verifying passive provenance: no active spread, round advances, offering unchanged).
    // Source city #992 is owned by P2 (already owner of #990) so neither P0, P1, nor P3 inherits city vision onto #990.
    const passiveStart = clonePlain(base);
    const sourcePos = findIsolatedFogTile(passiveStart, 0, fogPos, 2, 4, [fogPos]);
    passiveStart.cities[992] = createCity(992, 2, sourcePos, false);
    passiveStart.expansion!.faith!.cityFaith[992] = 0;
    passiveStart.expansion!.faith!.pressure[cityId] = { 0: 97 };
    // Advance to the last actor in turnOrder so a single EndTurn triggers round resolution.
    let passiveBefore = passiveStart;
    while (passiveBefore.activePlayerId !== passiveBefore.turnOrder[passiveBefore.turnOrder.length - 1]) {
      const r = submit(passiveBefore, passiveBefore.activePlayerId, { type: 'EndTurn' });
      if (!r.ok) throw new Error(r.reason);
      passiveBefore = r.state;
    }
    const offeringBeforePassive = passiveBefore.expansion!.civilization.players[0].offeringPoints;
    const roundBeforePassive = passiveBefore.round;
    const passiveRes = submit(passiveBefore, passiveBefore.activePlayerId, { type: 'EndTurn' });
    expect(passiveRes.ok).toBe(true);
    if (!passiveRes.ok) throw new Error(passiveRes.reason);
    expect(passiveRes.state.round).toBe(roundBeforePassive + 1);
    expect(passiveRes.state.expansion!.civilization.players[0].offeringPoints).toBe(offeringBeforePassive);
    expect(passiveRes.state.expansion!.faith!.spreadsThisRound).toEqual({});
    const passiveEvents = passiveRes.events.filter(e => e.payload.type === 'CityConverted' && e.payload.cityId === cityId);
    expect(passiveEvents).toHaveLength(1);
    expect(passiveEvents[0].payload).toEqual({ type: 'CityConverted', playerId: 0, cityId, legend: 'lugia', public: true });

    // Helper: verify ALL FOUR output surfaces (raw projectEvents, PresentationController live activity, toastFor rail, and ChronicleLog replay observer with mandatory CityFounded positive control).
    const assertAllFourSurfaces = (
      label: string,
      before: GameState,
      after: GameState,
      faithEvents: readonly GameEvent[],
      viewerId: number,
      expectedHit: boolean,
    ) => {
      const payload = faithEvents[0].payload;
      // Surface 1: raw projectEvents
      const projected = projectEvents(before, after, faithEvents, viewerId, content);
      expect(projected.length, `${label} projectEvents`).toBe(expectedHit ? 1 : 0);
      expect(faithCityEventReaches(after, viewerId, visibleTiles(after, viewerId, content), cityId), `${label} faithCityEventReaches`).toBe(expectedHit);

      // Surfaces 2 & 3: PresentationController live activity + toastFor notification rail
      const afterView = observe(after, viewerId, content);
      const { activities, toasts } = runPresentationOutputs(afterView, projected);
      if (!expectedHit) {
        expect(activities, `${label} activity`).toEqual([]);
        expect(toasts, `${label} toasts`).toEqual([]);
      } else {
        expect(activities.length, `${label} activity`).toBe(1);
        if (payload.type === 'CityPurified' && viewerId === payload.playerId) {
          expect(toasts.length, `${label} owner purify toast`).toBe(1);
          expect(toastFor(projected[0].payload, afterView)).not.toBeNull();
        } else if (payload.type === 'CityPurified' && payload.detached) {
          expect(toasts.length, `${label} detached purify toast`).toBe(1);
          expect(toastFor(projected[0].payload, afterView)).not.toBeNull();
        } else if (payload.type === 'CityPurified' && !payload.detached) {
          // CE-M2b: authorized bystander gets projected event + live activity even when toastFor returns null.
          expect(toastFor(projected[0].payload, afterView)).toBeNull();
        }
      }

      // Surface 4: ChronicleLog.createReplayObserver() (`chronicle.ts:251-276`) with mandatory CityFounded positive control so an empty path can NEVER pass!
      const chronicle = new ChronicleLog();
      const receivedByChronicle: VisibleEvent[] = [];
      const origObserve = chronicle.observe.bind(chronicle);
      chronicle.observe = (b, a, evs, opts) => {
        receivedByChronicle.push(...evs);
        return origObserve(b, a, evs, opts);
      };
      const replayBefore = clonePlain(before);
      const replayAfter = clonePlain(after);
      // Configure viewerId as the sole human controller so ChronicleLog.createReplayObserver tracks humanId === viewerId.
      replayBefore.setup.players = replayBefore.setup.players.map(p => (p.id === viewerId
        ? { id: p.id, controller: 'human' as const, starterId: 'bulbasaur' as const, leaderId: p.leaderId }
        : { id: p.id, controller: 'ai' as const, personality: 'conservative' as const, leaderId: p.leaderId }));
      replayAfter.setup.players = clonePlain(replayBefore.setup.players);
      replayBefore.activePlayerId = viewerId;
      replayAfter.activePlayerId = viewerId;

      const observer = chronicle.createReplayObserver();
      observer.onStart?.(replayBefore, content);
      const entriesBefore = chronicle.entries().length;
      const viewerHqId = replayBefore.players[viewerId].headquartersCityId;
      const triggerEvent: GameEvent = {
        seq: 1,
        index: 0,
        payload: {
          type: 'CityFounded',
          playerId: viewerId,
          cityId: viewerHqId,
          unitId: 1,
          position: replayBefore.cities[viewerHqId].position,
        },
      };
      const stepEvents: GameEvent[] = [triggerEvent, ...faithEvents.map((e, i) => ({ ...e, seq: i + 2, index: i + 1 }))];
      observer.onStep?.(replayBefore, replayAfter, { actorId: viewerId, expectedSeq: replayBefore.commandSeq, action: { type: 'EndTurn' } }, stepEvents, 0, 1, content);

      // Positive-control verification: rebuild path genuinely triggered and recorded the CityFounded entry
      // (after-only timing may also legitimately record a `firstContact` entry when revealing a new foreign civ).
      const newEntries = chronicle.entries().slice(entriesBefore);
      expect(receivedByChronicle.some(e => e.payload.type === 'CityFounded' && e.payload.playerId === viewerId), `${label} chronicle positive trigger`).toBe(true);
      expect(newEntries.some(e => e.kind === 'cityFounded'), `${label} chronicle positive CityFounded entry appended`).toBe(true);

      const faithInChronicle = receivedByChronicle.filter(e => (e.payload.type === 'CityConverted' || e.payload.type === 'CityPurified') && e.payload.cityId === cityId);
      if (expectedHit) {
        expect(faithInChronicle.length, `${label} chronicle must receive authorized faith event`).toBe(1);
        expect(faithInChronicle[0].payload).toEqual(payload);
        expect(activities[0], `${label} visible activity resolves real city name`).not.toContain('城邦');
      } else {
        expect(faithInChronicle, `${label} chronicle must block unauthorized faith event`).toEqual([]);
        expect(JSON.stringify(newEntries), `${label} new chronicle entries no cityId leak`).not.toContain(String(cityId));
        expect(JSON.stringify(chronicle.entries()), `${label} chronicle entries no cityId leak`).not.toContain(String(cityId));
        expect(JSON.stringify(chronicle.entries()), `${label} chronicle entries no fallback name leak`).not.toContain('城邦');
      }
    };

    const prepareViewerVisibility = (srcBefore: GameState, srcAfter: GameState, viewerId: number, remembered: boolean, visBefore: boolean, visAfter: boolean) => {
      const b = clonePlain(srcBefore);
      const a = clonePlain(srcAfter);
      // Clear any pre-existing units of viewerId within 6 hexes of fogPos so visibility is controlled cleanly.
      for (const [uid, u] of Object.entries(b.units)) {
        if (isMapUnit(u) && u.ownerId === viewerId && hexDistance(u.position, fogPos, b.map) <= 6) delete b.units[Number(uid)];
      }
      for (const [uid, u] of Object.entries(a.units)) {
        if (isMapUnit(u) && u.ownerId === viewerId && hexDistance(u.position, fogPos, a.map) <= 6) delete a.units[Number(uid)];
      }
      if (remembered) {
        b.knowledge[viewerId].lastKnownCities[cityId] = { ownerId: 2, position: { ...fogPos }, lastSeenRound: b.round - 1, headquartersOf: null };
        a.knowledge[viewerId].lastKnownCities[cityId] = { ownerId: 2, position: { ...fogPos }, lastSeenRound: a.round - 1, headquartersOf: null };
      } else {
        delete b.knowledge[viewerId].lastKnownCities[cityId];
        delete a.knowledge[viewerId].lastKnownCities[cityId];
      }
      expect(visibleTiles(b, viewerId, content).has(cityIdx)).toBe(false);
      expect(visibleTiles(a, viewerId, content).has(cityIdx)).toBe(false);
      if (visBefore) placeScoutNear(b, viewerId, fogPos, 9850 + viewerId);
      if (visAfter) placeScoutNear(a, viewerId, fogPos, 9860 + viewerId);
      expect(visibleTiles(b, viewerId, content).has(cityIdx)).toBe(visBefore);
      expect(visibleTiles(a, viewerId, content).has(cityIdx)).toBe(visAfter);
      return { before: b, after: a };
    };

    const realEventGroups = [
      { name: 'CityConverted(active-SpreadFaith)', before: activeStart, after: activeRes.state, events: activeEvents, activeFounderOnlyBoth: true },
      { name: 'CityConverted(passive-resolveFaithRound)', before: passiveBefore, after: passiveRes.state, events: passiveEvents, activeFounderOnlyBoth: false },
      { name: 'CityPurified(84->49-detached)', before: p84.before, after: p84.after, events: p84.events.filter(e => e.payload.type === 'CityPurified'), activeFounderOnlyBoth: false },
      { name: 'CityPurified(85->50-not-detached)', before: p85.before, after: p85.after, events: p85.events.filter(e => e.payload.type === 'CityPurified'), activeFounderOnlyBoth: false },
    ] as const;

    const allTimings = [
      { key: 'before-only', visBefore: true, visAfter: false, nonOwnerReceives: false },
      { key: 'after-only', visBefore: false, visAfter: true, nonOwnerReceives: true },
      { key: 'both', visBefore: true, visAfter: true, nonOwnerReceives: true },
      { key: 'neither', visBefore: false, visAfter: false, nonOwnerReceives: false },
    ] as const;

    // Explicitly track ONLY reachable cells (no inflated unreachable owner or active-caster-in-fog repeats):
    // - Owner (P2): own standing city is always visible in both before & after -> 1 reachable timing (`both`) per event group = 4 cells.
    // - Active CityConverted founder (P0): under 1-A active SpreadFaith requires current vision -> 1 reachable timing (`both`) = 1 cell.
    // - All other non-owner roles (founder on passive/purify, remembered-fog P1, never-seen P3): 4 timings each = 44 cells.
    // Total reachable cells = 4 + 1 + (3 * 4) + (4 * 2 * 4) = 49 cells.
    let reachableCellsChecked = 0;

    for (const group of realEventGroups) {
      // A) City owner (P2): standing owned city is always visible in both before & after (`before-only`/`after-only`/`neither` unreachable).
      expect(visibleTiles(group.before, 2, content).has(cityIdx)).toBe(true);
      expect(visibleTiles(group.after, 2, content).has(cityIdx)).toBe(true);
      assertAllFourSurfaces(`${group.name} owner(P2) both`, group.before, group.after, group.events, 2, true);
      reachableCellsChecked++;

      // B) Founder P0: active SpreadFaith requires current vision (`both` only); passive & purify cover all 4 timings.
      if (group.activeFounderOnlyBoth) {
        expect(visibleTiles(group.before, 0, content).has(cityIdx)).toBe(true);
        expect(visibleTiles(group.after, 0, content).has(cityIdx)).toBe(true);
        assertAllFourSurfaces(`${group.name} founder(P0) both`, group.before, group.after, group.events, 0, true);
        reachableCellsChecked++;
      } else {
        for (const timing of allTimings) {
          const pair = prepareViewerVisibility(group.before, group.after, 0, false, timing.visBefore, timing.visAfter);
          assertAllFourSurfaces(`${group.name} founder(P0) ${timing.key}`, pair.before, pair.after, group.events, 0, timing.nonOwnerReceives);
          reachableCellsChecked++;
        }
      }

      // C) Non-owner remembered-in-fog (P1) and never-seen (P3): all 4 timings reachable!
      for (const role of [
        { label: 'remembered-fog(P1)', viewerId: 1, remembered: true },
        { label: 'never-seen(P3)', viewerId: 3, remembered: false },
      ] as const) {
        for (const timing of allTimings) {
          const pair = prepareViewerVisibility(group.before, group.after, role.viewerId, role.remembered, timing.visBefore, timing.visAfter);
          assertAllFourSurfaces(`${group.name} ${role.label} ${timing.key}`, pair.before, pair.after, group.events, role.viewerId, timing.nonOwnerReceives);
          reachableCellsChecked++;
        }
      }
    }
    expect(reachableCellsChecked).toBe(49);

    // 4) End-to-end ChronicleLog replay via both deserializeSave(..., createReplayObserver()) and rebuildFromLog(log)
    // on a genuine command-driven v30 save containing visible SpreadFaith + PurifyCity (positive-control milestones recorded, zero '城邦' leak).
    const fixture = faithV30Fixture();
    const parsedFixture = deserializeSave(fixture.save);
    const fixContent = contentFor(parsedFixture.state.setup);
    const purifyCmd: Command = { actorId: 0, expectedSeq: parsedFixture.state.commandSeq, action: { type: 'PurifyCity', cityId: fixture.ownHqId } };
    const afterPurify = step(parsedFixture.state, purifyCmd, fixContent);
    expect(afterPurify.ok).toBe(true);
    if (!afterPurify.ok) throw new Error(afterPurify.reason);
    const fullLog: CommandLog = { ...parsedFixture.log, commands: [...parsedFixture.log.commands, purifyCmd] };
    const fullSaveText = serializeSave(afterPurify.state, fullLog);

    const loadChronicle = new ChronicleLog();
    const loadObserved: VisibleEvent[] = [];
    const loadOrigObserve = loadChronicle.observe.bind(loadChronicle);
    loadChronicle.observe = (b, a, evs, opts) => {
      loadObserved.push(...evs);
      return loadOrigObserve(b, a, evs, opts);
    };
    deserializeSave(fullSaveText, fixContent, loadChronicle.createReplayObserver());

    const e2eChronicle = new ChronicleLog();
    const e2eObserved: VisibleEvent[] = [];
    const e2eOrigObserve = e2eChronicle.observe.bind(e2eChronicle);
    e2eChronicle.observe = (b, a, evs, opts) => {
      e2eObserved.push(...evs);
      return e2eOrigObserve(b, a, evs, opts);
    };
    e2eChronicle.rebuildFromLog(fullLog, fullLog.commands.length, fixContent);

    expect(loadChronicle.entries().length).toBeGreaterThanOrEqual(2);
    expect(loadChronicle.entries().some(entry => entry.kind === 'cityFounded')).toBe(true);
    expect(loadObserved.length).toBeGreaterThan(0);
    expect(e2eChronicle.entries()).toEqual(loadChronicle.entries());
    expect(e2eObserved.length).toBe(loadObserved.length);
    expect(JSON.stringify(loadChronicle.entries())).not.toContain('城邦');
    expect(JSON.stringify(e2eChronicle.entries())).not.toContain('城邦');
  }, 30_000);

  test('T4-4: fogged remembered city telemetry isolation at equal commandSeq; re-scouting restores live readings', () => {
    const { state: base, fogPos } = createFoundedV30FourPlayer(['shrineGold', 'harmony']);
    const content = contentFor(base.setup);
    const cityId = 930;
    base.expansion!.faith!.faiths[1] = { founderId: 1, legend: 'hooh', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    base.cities[cityId] = createCity(cityId, 2, fogPos, false);
    base.expansion!.faith!.pressure[cityId] = { 1: 85, 0: 40 };
    base.expansion!.faith!.cityFaith[cityId] = 1;
    base.players[2].gold = 100;
    // P0 previously saw #930 and retreated into fog.
    base.knowledge[0].lastKnownCities[cityId] = { ownerId: 2, position: { ...fogPos }, lastSeenRound: base.round - 1, headquartersOf: null };

    // Add a fog scout for P2 to move in World B so both worlds share the exact same commandSeq.
    const { start: p2UnitPos, dest: p2MoveDest } = findMovableFogPair(base, 0, [fogPos]);
    base.units[9880] = makeScout(2, p2UnitPos, 9880);

    // Advance to P2's turn in both worlds.
    const toP2 = (s: GameState) => {
      let cur = s;
      while (cur.activePlayerId !== 2) {
        const r = submit(cur, cur.activePlayerId, { type: 'EndTurn' });
        if (!r.ok) throw new Error(r.reason);
        cur = r.state;
      }
      return cur;
    };

    // World A: P2 purifies #930 (85->50, 40->5 for P0, detached: false -> global followers & opponents[].converted unchanged!).
    const worldA = toP2(clonePlain(base));
    const purRes = submit(worldA, 2, { type: 'PurifyCity', cityId });
    expect(purRes.ok).toBe(true);
    if (!purRes.ok) return;
    const afterA = purRes.state;
    expect(projectEvents(worldA, afterA, purRes.events, 0, content)).toEqual([]);

    // World B: P2 moves an unseen fog unit (same commandSeq, no purification!).
    const worldB = toP2(clonePlain(base));
    const movRes = submit(worldB, 2, { type: 'Move', unitId: 9880, to: p2MoveDest });
    expect(movRes.ok).toBe(true);
    if (!movRes.ok) return;
    const afterB = movRes.state;

    expect(afterA.commandSeq).toBe(afterB.commandSeq);
    const viewA0 = observe(afterA, 0, content);
    const viewB0 = observe(afterB, 0, content);
    expect(viewA0.expansion!.faith!.ownPressure[cityId]).toBeUndefined();
    expect(viewA0.expansion!.faith!.cityFaith[cityId]).toBeUndefined();
    expect(viewB0.expansion!.faith!.ownPressure[cityId]).toBeUndefined();
    expect(viewB0.expansion!.faith!.cityFaith[cityId]).toBeUndefined();
    assertViewsByteEqual(afterA, afterB, 0, 'T4-4 fogged telemetry isolation');

    // Re-scouting #930 immediately restores exact live readings!
    placeScoutNear(afterA, 0, fogPos, 9890);
    const rescoutView = observe(afterA, 0, content);
    expect(rescoutView.expansion!.faith!.cityFaith[cityId]).toBe(1);
    expect(rescoutView.expansion!.faith!.ownPressure[cityId]).toBe(5);
  });
});

describe('W2 Pack 1: legacy v27–v29 isolation, offerings/phantoms invariance, and no new config/view fields', () => {
  test('T1-7 & T4-6: v27, v28, v29 keep legacy viewSpreadTargetStatus (alive & eliminated), fog SpreadFaith, full FaithView dicts, and public CityConverted/CityPurified unchanged; v30 eliminated returns faith-unavailable', () => {
    for (const gv of [27, 28, 29] as const) {
      let state = createGame(makeSetup(gv, 3, 2027));
      const content = contentFor(state.setup);
      const civ0 = state.expansion!.civilization.players[0];
      civ0.lifetimeOfferings = FAITH_RULES.foundLifetime;
      civ0.offeringPoints = FAITH_RULES.foundCost + 60;
      const founded = submit(state, 0, { type: 'FoundFaith', legend: 'lugia', tenets: ['missionaries', 'shrineGold'] });
      expect(founded.ok).toBe(true);
      if (!founded.ok) return;
      state = founded.state;

      const hq0 = state.cities[state.players[0].headquartersCityId];
      const fogPos = findIsolatedFogTile(state, 0, hq0.position, 5, 8);
      const outPos = findIsolatedFogTile(state, 0, hq0.position, 10, 14, [fogPos]);
      state.cities[950] = createCity(950, 1, fogPos, false);
      state.cities[951] = createCity(951, 1, outPos, false);
      state.cities[952] = { ...createCity(952, 1, fogPos, false), ownerId: null };
      state.cities[953] = createCity(953, 2, fogPos, false);
      state.players[2].eliminated = true;

      // Legacy v27–v29 alive viewSpreadTargetStatus: unseen city in range is ok, out-of-range is spread-range, neutral/eliminated remembered owner is spread-unavailable, low points is faith-offering.
      const aliveView0 = observe(state, 0, content);
      expect(viewSpreadTargetStatus(aliveView0, { id: 950, ownerId: 1, position: fogPos })).toEqual({
        ok: true, cost: 15, hostile: false, reason: null,
      });
      expect(viewSpreadTargetStatus(aliveView0, { id: 951, ownerId: 1, position: outPos })).toEqual({
        ok: false, cost: 15, hostile: false, reason: 'spread-range',
      });
      expect(viewSpreadTargetStatus(aliveView0, { id: 952, ownerId: null, position: fogPos })).toEqual({
        ok: false, cost: 15, hostile: false, reason: 'spread-unavailable',
      });
      expect(viewSpreadTargetStatus(aliveView0, { id: 953, ownerId: 2, position: fogPos })).toEqual({
        ok: false, cost: 15, hostile: false, reason: 'spread-unavailable',
      });
      const lowState = clonePlain(state);
      lowState.expansion!.civilization.players[0].offeringPoints = 10;
      expect(viewSpreadTargetStatus(observe(lowState, 0, content), { id: 950, ownerId: 1, position: fogPos })).toEqual({
        ok: false, cost: 15, hostile: false, reason: 'faith-offering',
      });

      // Legacy v27–v29 eliminated actor with faith: viewSpreadTargetStatus preserves exact 3b050cd legacy return (does NOT short-circuit to faith-unavailable!), while authority validateFaithAction remains faith-unavailable.
      const elimNoCity = clonePlain(state);
      elimNoCity.players[0].eliminated = true;
      elimNoCity.cities[hq0.id].ownerId = 1;
      expect(viewSpreadTargetStatus(observe(elimNoCity, 0, content), { id: 950, ownerId: 1, position: fogPos })).toEqual({
        ok: false, cost: 15, hostile: false, reason: 'spread-range',
      });
      expect(validateFaithAction(elimNoCity, 0, { type: 'SpreadFaith', cityId: 950 }, content)).toBe('faith-unavailable');

      const elimWithCity = clonePlain(state);
      elimWithCity.players[0].eliminated = true;
      expect(viewSpreadTargetStatus(observe(elimWithCity, 0, content), { id: 950, ownerId: 1, position: fogPos })).toEqual({
        ok: true, cost: 15, hostile: false, reason: null,
      });
      expect(validateFaithAction(elimWithCity, 0, { type: 'SpreadFaith', cityId: 950 }, content)).toBe('faith-unavailable');

      // Legacy v27–v29 authority SpreadFaith still allows unseen city.
      expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 950 }, content)).toBeNull();
      const s1 = submit(state, 0, { type: 'SpreadFaith', cityId: 950 });
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      const s2 = submit(s1.state, 0, { type: 'SpreadFaith', cityId: 950 });
      expect(s2.ok).toBe(true);
      if (!s2.ok) return;

      // Legacy observeFaith still exposes unseen city keys in cityFaith & ownPressure.
      const view2 = observe(s2.state, 2, content);
      expect(view2.expansion!.faith!.cityFaith[950]).toBe(0);
      expect(view2.expansion!.faith!.ownPressure[950]).toBe(0);
      // Legacy projectEvents still projects CityConverted publicly to unseen seat 2.
      expect(projectEvents(s1.state, s2.state, s2.events, 2, content).some(e => e.payload.type === 'CityConverted' && e.payload.cityId === 950)).toBe(true);
    }

    // v30 eliminated actor aligns viewSpreadTargetStatus with validateFaithAction ('faith-unavailable').
    const { state: v30Base, fogPos: v30Pos } = createFoundedV30FourPlayer(['missionaries', 'shrineGold']);
    const v30Content = contentFor(v30Base.setup);
    v30Base.cities[950] = createCity(950, 1, v30Pos, false);
    placeScoutNear(v30Base, 0, v30Pos, 9895);
    v30Base.players[0].eliminated = true;
    v30Base.cities[v30Base.players[0].headquartersCityId].ownerId = 1;
    expect(viewSpreadTargetStatus(observe(v30Base, 0, v30Content), { id: 950, ownerId: 1, position: v30Pos })).toEqual({
      ok: false, cost: 20, hostile: false, reason: 'faith-unavailable',
    });
    expect(validateFaithAction(v30Base, 0, { type: 'SpreadFaith', cityId: 950 }, v30Content)).toBe('faith-unavailable');
  });

  test('Offerings cap, actual gains (57->+3, 59->+1, 60->cap), phantom prices (30/45/60/75/90), config keys and FaithView keys remain unchanged', () => {
    // No new config keys in FAITH_V30_TUNING.
    expect(Object.keys(FAITH_V30_TUNING).sort()).toEqual([
      'hostileSpreadCostPercent',
      'offeringCapBase',
      'offeringCapPerSanctuary',
      'pressureWarnThreshold',
      'purifyCooldownRounds',
      'purifyDetachBelow',
      'purifyGoldCost',
      'purifyPressureReduction',
      'spreadLimitPerTargetPerRound',
      'spreadSourceMinRounds',
    ]);

    const state = createGame(makeSetup(30, 3, 2027));
    const content = contentFor(state.setup);
    const civContent = { ...CIVILIZATION_CONTENT, world: content };
    const hq0 = state.players[0].headquartersCityId;
    state.expansion!.essences!.gyms[hq0] = 'blaze';
    state.cities[hq0].food = 100;

    // No new FaithView keys.
    expect(Object.keys(observeFaith(state, 0, content)!).sort()).toEqual([
      'cityFaith',
      'faithProgress',
      'faiths',
      'offeringCap',
      'ownCityForeignPressure',
      'ownConvertedAtRound',
      'ownPressure',
      'purifyReadyAtRound',
      'spreadsThisRound',
      'totalCities',
      'victory',
      'winShare',
      'winSharePercent',
    ]);

    // Offerings actual gain: 57->+3, 59->+1, 60->offering-cap; 0/1/2 sanctuaries -> 60/80/100.
    expect(offeringCap(state, 0)).toBe(60);
    const s57 = clonePlain(state);
    s57.expansion!.civilization.players[0].offeringPoints = 57;
    s57.expansion!.civilization.players[0].lifetimeOfferings = 57;
    const r57 = submit(s57, 0, { type: 'MakeOffering', cityId: hq0, resource: 'food' });
    expect(r57.ok).toBe(true);
    if (r57.ok) {
      expect(r57.state.expansion!.civilization.players[0].offeringPoints).toBe(60);
      expect(r57.state.expansion!.civilization.players[0].lifetimeOfferings).toBe(60);
      expect(r57.events.map(e => e.payload)).toContainEqual(expect.objectContaining({ type: 'OfferingMade', points: 3 }));
    }

    const s59 = clonePlain(state);
    s59.expansion!.civilization.players[0].offeringPoints = 59;
    s59.expansion!.civilization.players[0].lifetimeOfferings = 59;
    const r59 = submit(s59, 0, { type: 'MakeOffering', cityId: hq0, resource: 'food' });
    expect(r59.ok).toBe(true);
    if (r59.ok) {
      expect(r59.state.expansion!.civilization.players[0].offeringPoints).toBe(60);
      expect(r59.state.expansion!.civilization.players[0].lifetimeOfferings).toBe(60);
      expect(r59.events.map(e => e.payload)).toContainEqual(expect.objectContaining({ type: 'OfferingMade', points: 1 }));
    }

    const s60 = clonePlain(state);
    s60.expansion!.civilization.players[0].offeringPoints = 60;
    expect(validateOfferingOrPhantom(s60, 0, { type: 'MakeOffering', cityId: hq0, resource: 'food' }, civContent)).toBe('offering-cap');

    // Phantom prices strictly 30/45/60/75/90 by summon order (0..4).
    const pState = clonePlain(state);
    const pPlayer = pState.expansion!.civilization.players[0];
    const order = ['scientist', 'engineer', 'merchant', 'general', 'artist'] as const;
    const expectedCosts = [30, 45, 60, 75, 90];
    for (let k = 0; k < order.length; k++) {
      expect(phantomCost(pPlayer, civContent)).toBe(expectedCosts[k]);
      pPlayer.summonedPhantomIds.push(order[k]);
    }
    pState.expansion!.civilization.sanctuaries[0].ownerId = 0;
    expect(offeringCap(pState, 0)).toBe(80);
    pState.expansion!.civilization.sanctuaries[1].ownerId = 0;
    expect(offeringCap(pState, 0)).toBe(100);
  });
});

describe('W2 Pack 1 (Suggestion 8): 4-class save compatibility matrix', () => {
  /** Builds a genuine command-driven v30 prefix where seat 0 founds faith, scouts seat 1's city, and then retreats into fog (keeping city in lastKnownCities). */
  function buildGenuineV30ScoutAndRetreatLog() {
    const fixture = faithV30Fixture();
    const parsed = deserializeSave(fixture.save);
    const content = contentFor(parsed.state.setup);
    const visibleState = clonePlain(parsed.state);
    const visibleCommands = clonePlain(parsed.log.commands);
    const targetCityId = fixture.enemyCityId;

    // Phase 2: Retreat all seat-0 units away from targetCityId until it enters fog (remaining in lastKnownCities).
    let state = clonePlain(parsed.state);
    const commands = clonePlain(parsed.log.commands);
    const exec = (action: Command['action']): boolean => {
      const cmd: Command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action };
      const res = step(state, cmd, content);
      if (!res.ok) return false;
      commands.push(cmd);
      state = res.state;
      return true;
    };
    const targetPos = state.cities[targetCityId].position;
    const targetIdx = hexToIndex(targetPos, state.map)!;
    for (let tries = 0; tries < 120 && visibleTiles(state, 0, content).has(targetIdx); tries++) {
      if (state.activePlayerId !== 0) {
        exec({ type: 'EndTurn' });
        continue;
      }
      const view0 = observe(state, 0, content);
      let moved = false;
      for (const u of Object.values(state.units)) {
        if (!isMapUnit(u) || u.ownerId !== 0 || u.actionLeft <= 0) continue;
        const dNow = hexDistance(u.position, targetPos, state.map);
        if (dNow > 7) continue;
        let bestPos: Hex | null = null;
        let bestDist = dNow;
        for (const [idxText, path] of Object.entries(reachablePaths(view0, u.id, content))) {
          if (path.length <= 1) continue;
          const pos = indexToHex(Number(idxText), state.map);
          const d = hexDistance(pos, targetPos, state.map);
          if (d > bestDist) { bestDist = d; bestPos = pos; }
        }
        if (bestPos && exec({ type: 'Move', unitId: u.id, to: bestPos })) { moved = true; break; }
      }
      if (!moved) exec({ type: 'EndTurn' });
    }
    while (state.activePlayerId !== 0 && !state.outcome) exec({ type: 'EndTurn' });
    expect(visibleTiles(state, 0, content).has(targetIdx)).toBe(false);
    expect(Object.hasOwn(state.knowledge[0].lastKnownCities, targetCityId)).toBe(true);

    return { content, visibleState, visibleCommands, fogState: state, fogCommands: commands, targetCityId };
  }

  test('Classes 1–3: clean v30 save loads; v30 save with old fog SpreadFaith fails replay; mid-replay (commandSeq < commands.length) loads when fog spread is in tail and fails when before commandSeq', () => {
    const { content, visibleState, visibleCommands, fogState, fogCommands, targetCityId } = buildGenuineV30ScoutAndRetreatLog();

    // Class 1: Clean v30 save (visible SpreadFaith only, zero fogged spreads).
    const visSpreadCmd: Command = { actorId: 0, expectedSeq: visibleState.commandSeq, action: { type: 'SpreadFaith', cityId: targetCityId } };
    const visSpreadRes = step(visibleState, visSpreadCmd, content);
    expect(visSpreadRes.ok).toBe(true);
    if (!visSpreadRes.ok) return;
    const cleanLog: CommandLog = {
      version: 1,
      schemaVersion: visSpreadRes.state.schemaVersion,
      rulesVersion: visSpreadRes.state.rulesVersion,
      contentVersion: visSpreadRes.state.contentVersion,
      setup: visSpreadRes.state.setup,
      commands: [...visibleCommands, visSpreadCmd],
    };
    const cleanSaveJson = serializeSave(visSpreadRes.state, cleanLog);
    const loadedClean = deserializeSave(cleanSaveJson, content);
    expect(canonicalSerialize(loadedClean.state)).toBe(canonicalSerialize(visSpreadRes.state));

    // Class 3 (clean mid-replay: commandSeq < commands.length, all commands valid).
    const midCleanSeq = Math.max(1, visSpreadRes.state.commandSeq - 2);
    const midCleanState = replay(cleanLog, midCleanSeq, undefined, content);
    const midCleanSaveJson = serializeSave(midCleanState, cleanLog);
    const loadedMidClean = deserializeSave(midCleanSaveJson, content);
    expect(loadedMidClean.state.commandSeq).toBe(midCleanSeq);
    expect(loadedMidClean.log.commands.length).toBe(cleanLog.commands.length);
    expect(canonicalSerialize(replay(loadedMidClean.log, loadedMidClean.log.commands.length, undefined, content)))
      .toBe(canonicalSerialize(visSpreadRes.state));

    // Class 2: Old v30 save containing a pre-1-A fog-remembered SpreadFaith command -> rejected during replay!
    const fogSpreadCmd: Command = { actorId: 0, expectedSeq: fogState.commandSeq, action: { type: 'SpreadFaith', cityId: targetCityId } };
    const pre1AFogState = clonePlain(fogState);
    pre1AFogState.commandSeq += 1;
    const fogLog: CommandLog = {
      version: 1,
      schemaVersion: fogState.schemaVersion,
      rulesVersion: fogState.rulesVersion,
      contentVersion: fogState.contentVersion,
      setup: fogState.setup,
      commands: [...fogCommands, fogSpreadCmd],
    };
    const oldFogSaveJson = serializeSave(pre1AFogState, fogLog);
    expect(() => deserializeSave(oldFogSaveJson, content)).toThrow('扩展存档命令无法重放。');

    // Class 3a: Mid-replay save with commandSeq < commands.length where the fogged SpreadFaith sits AFTER commandSeq -> deserializeSave SUCCEEDS, full replay FAILS at fogSpreadCmd!
    const midBeforeFogSaveJson = serializeSave(fogState, fogLog);
    expect(fogState.commandSeq).toBeLessThan(fogLog.commands.length);
    const loadedMidBeforeFog = deserializeSave(midBeforeFogSaveJson, content);
    expect(loadedMidBeforeFog.state.commandSeq).toBe(fogState.commandSeq);
    expect(canonicalSerialize(loadedMidBeforeFog.state)).toBe(canonicalSerialize(fogState));
    expect(() => replay(loadedMidBeforeFog.log, loadedMidBeforeFog.log.commands.length, undefined, content)).toThrow(/Replay rejected/);

    // Class 3c: Mid-replay save with commandSeq < commands.length where the fogged SpreadFaith sits BEFORE commandSeq -> deserializeSave FAILS!
    const extendedFogLog: CommandLog = {
      ...fogLog,
      commands: [...fogLog.commands, { actorId: 0, expectedSeq: fogState.commandSeq + 1, action: { type: 'EndTurn' } }],
    };
    const midAfterFogSaveJson = serializeSave(pre1AFogState, extendedFogLog);
    expect(pre1AFogState.commandSeq).toBeLessThan(extendedFogLog.commands.length);
    expect(() => deserializeSave(midAfterFogSaveJson, content)).toThrow('扩展存档命令无法重放。');
  }, 60_000);

  test('Class 4: official v27, v28, v29 saves (including genuine v29 unseen fog SpreadFaith) remain 100% compatible', () => {
    for (const gv of [27, 28, 29] as const) {
      const setup: GameSetup = {
        seed: 12345,
        width: 24,
        height: 16,
        roundLimit: 100,
        expansionVersion: 1,
        eraProgression: 'simple-v1',
        gameplayVersion: gv,
        players: [
          { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
          { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'joy' },
        ],
      };
      const session = new GameSession(setup);
      const content = contentFor(setup);
      const mem: { playerId: number; position: Hex; seq: number }[] = [];
      for (let i = 0; i < 10; i++) {
        if (session.getState().outcome) break;
        const view = session.getView();
        const planned = planNext(view, { ...RULE_QUERIES, content }, mem);
        const res = session.issue(planned.action);
        if (!res.ok) {
          rememberCityRejection(mem, view, planned, res.reason);
          session.issue({ type: 'EndTurn' });
        }
        session.skipAnimations();
      }
      const saved = session.save();
      const loaded = new GameSession(setup);
      loaded.load(saved);
      expect(loaded.save()).toBe(saved);
      expect(canonicalSerialize(replay(session.exportLog()))).toBe(canonicalSerialize(session.getState()));
    }

    // Genuine command-driven v29 save containing an unseen-in-fog SpreadFaith (seed 4 has HQ0↔HQ1 distance 8).
    const setup29: GameSetup = {
      seed: 4,
      width: 24,
      height: 16,
      roundLimit: 100,
      expansionVersion: 1,
      eraProgression: 'simple-v1',
      gameplayVersion: 29,
      players: [
        { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
        { id: 1, controller: 'ai', personality: 'conservative', leaderId: 'joy' },
      ],
    };
    const content29 = contentFor(setup29);
    const session29 = new GameSession(setup29, content29);
    const hq0 = session29.getState().players[0].headquartersCityId;
    const hq1 = session29.getState().players[1].headquartersCityId;
    const map29 = session29.getState().map;
    const hq1Idx = hexToIndex(session29.getState().cities[hq1].position, map29)!;
    const landDist29 = (from: Hex, to: Hex) => {
      const start = hexToIndex(from, map29), goal = hexToIndex(to, map29);
      if (start === null || goal === null) return Infinity;
      const queue: [number, number][] = [[start, 0]];
      const seen = new Set<number>([start]);
      while (queue.length) {
        const [cur, dist] = queue.shift()!;
        if (cur === goal) return dist;
        for (const n of neighbors(indexToHex(cur, map29), map29)) {
          const idx = hexToIndex(n, map29);
          if (idx !== null && !seen.has(idx) && map29.tiles[idx] !== 'ocean' && !map29.features?.peaks?.includes(idx)) {
            seen.add(idx);
            queue.push([idx, dist + 1]);
          }
        }
      }
      return Infinity;
    };
    const sanctuaries = session29.getState().expansion!.civilization.sanctuaries;
    const goalSite = [...sanctuaries].sort((a, b) =>
      landDist29(session29.getState().cities[hq0].position, a.position)
      - landDist29(session29.getState().cities[hq0].position, b.position))[0]!;
    let didV29FogSpread = false;
    for (let steps = 0; steps < 250 && !session29.getState().outcome && !didV29FogSpread; steps++) {
      const st = session29.getState();
      const civ = st.expansion!.civilization;
      const faith = st.expansion!.faith!;
      const vis0 = visibleTiles(st, 0, content29);
      const mySanctuary = civ.sanctuaries.find(s => s.ownerId === 0);
      if (!mySanctuary) {
        const onSite = Object.values(st.units).find(u => u.ownerId === 0 && isMapUnit(u) && hexDistance(u.position, goalSite.position, st.map) === 0);
        if (onSite && st.players[0].gold >= 80 && session29.issue({ type: 'EstablishSanctuary', siteId: goalSite.id, unitId: onSite.id }).ok) continue;
        const view0 = session29.getView();
        let moved = false;
        for (const u of Object.values(st.units)) {
          if (!isMapUnit(u) || u.ownerId !== 0 || u.kind !== 'pokemon' || u.actionLeft <= 0) continue;
          const dNow = landDist29(u.position, goalSite.position);
          let bestPos: Hex | null = null;
          let bestDist = dNow;
          for (const [idxText, path] of Object.entries(reachablePaths(view0, u.id, content29))) {
            if (path.length <= 1) continue;
            const pos = indexToHex(Number(idxText), st.map);
            const d = landDist29(pos, goalSite.position);
            // Avoid accidentally spotting HQ1 while walking to the sanctuary.
            if (d < bestDist && hexDistance(pos, st.cities[hq1].position, st.map) > 3) { bestDist = d; bestPos = pos; }
          }
          if (bestPos && session29.issue({ type: 'Move', unitId: u.id, to: bestPos }).ok) { moved = true; break; }
        }
        if (moved) continue;
      } else {
        if (session29.issue({ type: 'MakeOffering', cityId: hq0, resource: 'food' }).ok) continue;
        if (st.players[0].gold >= 20 && session29.issue({ type: 'MakeOffering', cityId: hq0, resource: 'gold' }).ok) continue;
        if (!faith.faiths[0] && civ.players[0].lifetimeOfferings >= FAITH_RULES.foundLifetime && civ.players[0].offeringPoints >= FAITH_RULES.foundCost) {
          if (session29.issue({ type: 'FoundFaith', legend: 'lugia', tenets: ['missionaries', 'shrineGold'] }).ok) continue;
        }
        if (faith.faiths[0] && civ.players[0].offeringPoints >= 15 && !vis0.has(hq1Idx)) {
          const res = session29.issue({ type: 'SpreadFaith', cityId: hq1 });
          if (res.ok) { didV29FogSpread = true; break; }
        }
      }
      session29.issue({ type: 'EndTurn' });
      session29.skipAnimations();
    }
    expect(didV29FogSpread).toBe(true);
    const saved29 = session29.save();
    const loaded29 = new GameSession(setup29, content29);
    loaded29.load(saved29);
    expect(loaded29.save()).toBe(saved29);
    expect(canonicalSerialize(replay(session29.exportLog()))).toBe(canonicalSerialize(session29.getState()));
  }, 60_000);
});
