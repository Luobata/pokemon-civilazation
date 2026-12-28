import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { combatFixture, pokemon } from '../core/combat-fixture.ts';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { hexDistance, indexToHex } from '../../src/core/hex.ts';
import type { EventPayload, GameEvent, GameState } from '../../src/core/model.ts';
import type { LeaderGameResult } from '../../tools/leader-balance.ts';
import { sweepCells, sweepDiagnostics } from '../../tools/balance-sweep.ts';
import { LEADER_IDS } from '../../src/content/leaders.ts';
import { LATEST_GAMEPLAY_VERSION } from '../../src/content/eras.ts';
import { contentFor } from '../../src/content/units.ts';
import { leaderBalanceCases, PERSONALITIES, simulateLeaderCase } from '../../tools/leader-balance.ts';
import { balanceCases, createDiagnosticObserver, createObserver, OBSERVER_VERSION, finalizeRun, formatSeeds, parseBalanceArgs, parseSeeds, playJob, prepareRun, PRESETS, readGameRecord, runJobs } from '../../tools/balance-run.ts';
import type { BalanceConfig, BalanceGameRecord, BalanceManifest } from '../../tools/balance-run.ts';
import { comparable, diagnosticSummary, estimate, gameCurveRows, gameMetrics } from '../../tools/balance-metrics.ts';
import { compareGames } from '../../tools/compare-games.ts';

const scratch = mkdtempSync(join(tmpdir(), 'balance-run-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** 16×12, two players, 100 rounds: the three fastest games of seed 1 (about 3–5 s each). */
const tiny: BalanceConfig = { ...PRESETS.gate, width: 16, height: 12, rounds: 100, players: 2, seeds: [1] };
const TINY_IDS = ['s1-aggressive-r0', 's1-aggressive-r8', 's1-conservative-r5'];

test('arguments: gate preset by default, explicit flags override, bad input is refused', () => {
  const parsed = parseBalanceArgs(['--out', '/tmp/x'], 64);
  expect(parsed).toMatchObject({ preset: 'gate', workers: 32, patch: null, out: '/tmp/x' });
  expect(parsed.config).toEqual({ gameplay: LATEST_GAMEPLAY_VERSION, width: 40, height: 26, rounds: 200, eras: 'simple', seeds: [31, 32, 33, 34, 35, 36, 37, 38], players: 4, mix: 'same' });
  expect(parseBalanceArgs(['--out', '/tmp/x'], 8).workers).toBe(4);
  const custom = parseBalanceArgs(['--preset', 'full-spot', '--gameplay', '30', '--size', '24x16', '--rounds', '100', '--seeds', '1-3,7', '--players', '3',
    '--mix', 'mixed', '--workers', '6', '--patch', 'p.json', '--out', '/tmp/y'], 64);
  expect(custom.config).toEqual({ gameplay: 30, width: 24, height: 16, rounds: 100, eras: 'full', seeds: [1, 2, 3, 7], players: 3, mix: 'mixed' });
  expect(custom).toMatchObject({ preset: 'full-spot', workers: 6, patch: 'p.json' });
  expect(parseSeeds('31-38')).toEqual([31, 32, 33, 34, 35, 36, 37, 38]);
  expect(formatSeeds([1, 2, 3, 7, 9, 10])).toBe('1-3,7,9-10');
  for (const args of [[], ['--seeds', '1'], ['--out', 'a', '--out', 'b'], ['--out', 'a', '--bogus', '1'], ['--out', 'a', '--eras', 'none'],
    ['--out', 'a', '--gameplay', '3'], ['--out', 'a', '--gameplay', '22'], ['--out', 'a', '--gameplay', '99'], ['--out', 'a', '--rounds', '150'], ['--out', 'a', '--players', '5'],
    ['--out', 'a', '--size', '40'], ['--out', 'a', '--seeds', '3-1'], ['--out', 'a', '--seeds', '1,1'], ['--out', 'a', '--workers', '0'],
    ['--out', 'a', '--workers', '65'], ['--out', 'a', '--mix', 'random'], ['--out', 'a', '--preset', 'nope'], ['--out']]) {
    expect(() => parseBalanceArgs(args, 64), args.join(' ')).toThrow();
  }
});

test('gate seating: 216 games, all nine leaders play equally often in every seat and personality', () => {
  const cases = balanceCases(PRESETS.gate);
  expect(cases).toHaveLength(8 * 9 * 3);
  expect(new Set(cases.map(item => item.id)).size).toBe(cases.length);
  for (const leaderId of LEADER_IDS) {
    const seats = cases.flatMap(item => Object.entries(item.leaderBySeat).filter(([, id]) => id === leaderId).map(([seat]) => Number(seat)));
    expect(seats).toHaveLength(96);
    for (const seat of [0, 1, 2, 3]) expect(seats.filter(value => value === seat)).toHaveLength(24);
    for (const personality of PERSONALITIES) expect(cases.filter(item => item.personality === personality && Object.values(item.leaderBySeat).includes(leaderId))).toHaveLength(32);
  }
  for (const item of cases) expect(new Set(Object.values(item.leaderBySeat)).size).toBe(4);
  // Four players, one personality per table: the same setups as leader-balance (district-smoke runs rotations 0–3 of them).
  const legacy = leaderBalanceCases({ seeds: 8, seedStart: 31, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: LATEST_GAMEPLAY_VERSION, roundLimit: 200, width: 40, height: 26 });
  expect(cases.map(item => JSON.stringify(item.setup))).toEqual(legacy.map(item => JSON.stringify(item.setup)));
});

test('mixed and smaller tables keep every leader × personality pairing balanced', () => {
  for (const players of [2, 3, 4] as const) {
    const cases = balanceCases({ ...PRESETS.mixed, players, seeds: [1] });
    expect(cases).toHaveLength(27);
    const pairs = new Map<string, number>();
    for (const item of cases) for (const seat of Object.keys(item.leaderBySeat).map(Number)) {
      const key = `${item.leaderBySeat[seat]}:${item.personalityBySeat[seat]}`;
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
      expect(item.setup.players[seat]).toMatchObject({ personality: item.personalityBySeat[seat], leaderId: item.leaderBySeat[seat] });
    }
    expect(pairs.size).toBe(27);
    expect(new Set(pairs.values())).toEqual(new Set([players]));
  }
});

test('the observer does not change the game, and metrics follow from the record', () => {
  const match = balanceCases(tiny).find(item => item.id === 's1-aggressive-r8')!;
  const content = contentFor(match.setup), observer = createObserver(content), diagnostics = createDiagnosticObserver(content);
  const run = (enabled: boolean) => {
    let final = '';
    const stream: string[] = [];
    const result = simulateLeaderCase(match, state => {
      if (enabled) { observer.onState(state); diagnostics.onState(state); }
      if (state.outcome) final = JSON.stringify(state);
    }, {}, (before, after, events) => {
      if (enabled) diagnostics.onStep(before, after, events);
      stream.push(JSON.stringify(events));
    });
    expect(result.status).toBe('completed');
    expect(final.length).toBeGreaterThan(0);
    expect(stream.length).toBe(result.commandCount);
    return { result, final, stream };
  };
  const off = run(false), on = run(true), plain = off.result, observed = on.result;
  expect(on.final).toBe(off.final);
  expect(on.stream).toEqual(off.stream);
  expect(JSON.stringify(observed)).toBe(JSON.stringify(plain));
  const record = { schemaVersion: 1 as const, case: match, result: observed, samples: observer.samples, curves: observer.curves };
  const metrics = gameMetrics(record);
  expect(metrics).toMatchObject({ id: match.id, endRound: plain.round, outcome: plain.outcomeKind, winners: plain.winners, status: 'completed' });
  expect(observer.samples.map(sample => sample.r)).toEqual(Array.from({ length: plain.round }, (_, index) => index + 1));
  expect(observer.samples.at(-1)!.final).toBe(true);
  expect(observer.curves.map(point => point.round)).toEqual(Array.from({ length: Math.floor(plain.round / 10) }, (_, index) => (index + 1) * 10));
  for (const [index, seat] of metrics.seats.entries()) {
    const firstCity = (count: number) => observer.samples.find(sample => sample.e[index] === 0 && sample.c[index] >= count)?.r ?? null;
    expect([seat.secondCity, seat.thirdCity, seat.fourthCity]).toEqual([firstCity(2), firstCity(3), firstCity(4)]);
    expect(seat.leaderId).toBe(match.leaderBySeat[index]);
    expect(seat.credit).toBe(plain.winners.includes(index) ? 1 / plain.winners.length : 0);
  }
  expect(gameCurveRows(record)).toHaveLength(observer.curves.length * 2);
}, 60_000);

test('per-game files, metrics and curves are byte-identical for 1 and 3 workers', async () => {
  const run = async (name: string, workers: number) => {
    const out = join(scratch, name);
    const { manifest, jobs } = prepareRun(out, { preset: 'gate', config: tiny, workers, command: [] });
    const subset = jobs.filter(job => TINY_IDS.includes(job.case.id));
    finalizeRun(out, { ...manifest, games: subset.length }, subset, await runJobs(subset, workers), 0);
    return out;
  };
  const one = await run('one', 1), three = await run('three', 3);
  expect(compareGames(one, three)).toMatchObject({ games: 3, identical: 3, mismatches: [] });
  for (const file of ['metrics.jsonl', 'curves.jsonl', 'diagnostics.json']) expect(readFileSync(join(three, file))).toEqual(readFileSync(join(one, file)));
  expect(readdirSync(join(one, 'games')).sort()).toEqual(TINY_IDS.map(id => `${id}.json`).sort());
  expect(() => prepareRun(one, { preset: 'gate', config: tiny, workers: 1, command: [] })).toThrow('already exists');
  // A record re-read from disk gives the same metrics as the line written for it.
  const lines = readFileSync(join(one, 'metrics.jsonl'), 'utf8').trim().split('\n');
  expect(JSON.stringify(gameMetrics(readGameRecord(join(one, 'games', `${TINY_IDS[0]}.json`))))).toBe(lines[0]);
}, 120_000);

test('playJob writes a record whose result equals the plain simulation', () => {
  const match = balanceCases(tiny).find(item => item.id === 's1-conservative-r5')!, file = join(scratch, 'single.json');
  expect(playJob({ case: match, patch: null, file }).status).toBe('completed');
  const record = readGameRecord(file);
  expect(JSON.stringify(record.result)).toBe(JSON.stringify(simulateLeaderCase(match)));
  expect(record.diagnostics?.version).toBe(OBSERVER_VERSION);
  for (const opening of record.diagnostics!.seats) {
    expect(opening.firstSettler).not.toBeNull();
    expect(opening.secondCity).toBe(gameMetrics(record).seats[opening.seat].secondCity);
    for (const round of [10, 20, 40]) {
      const sample = record.samples.find(row => row.r === round);
      if (sample?.e[opening.seat] === 0) expect(opening.cities[round]).toBe(sample.c[opening.seat]);
    }
  }
}, 60_000);

// Commands are replayed through the same hooks as playJob. Synthetic steps isolate
// turn boundaries and counterfactual outcomes which a single seed cannot cover.
const event = (payload: EventPayload, index: number): GameEvent => ({ payload, index, seq: 1 });
const endTurn: EventPayload = { type: 'TurnChanged', round: 1, activePlayerId: 1 };
function attack(damage: number, attackerId = 10): EventPayload {
  return { type: 'BattleResolved', attackerId, target: { kind: 'city', id: 2 }, damage, positions: [], counterDamage: 0, capturedCity: false, knockedDownUnitIds: [] };
}
function siegeFixture() {
  const state = combatFixture(30);
  state.diplomacy[0].status = 'war';
  pokemon(state, 10, 'charmander', 0, 8, 2);
  state.cities[2].hp = 20;
  const observer = createDiagnosticObserver(contentFor(state.setup));
  observer.onState(state);
  const step = (payloads: EventPayload[], change?: (after: GameState) => void) => {
    const after = structuredClone(state);
    after.commandSeq++;
    change?.(after);
    observer.onStep(state, after, payloads.map(event));
    Object.assign(state, after);
  };
  return { state, step, data: observer.record() };
}

test('siege entry precedes healing, deduplicates the war and waits for three subsequent attacker turns', () => {
  const { state, step, data } = siegeFixture();
  step([attack(14)], after => { after.cities[2].hp = 6; });
  step([attack(10)], after => { after.cities[2].hp = 1; });
  step([endTurn]);
  expect(data.sieges).toMatchObject([{ hp: 6, turns: 0, outcome: 'censored' }]);
  for (const round of [2, 3, 4]) {
    state.round = round;
    state.activePlayerId = 1;
    step([endTurn]);
    state.activePlayerId = 0;
    step([endTurn]);
    expect(data.sieges[0]).toMatchObject({ turns: round - 1, outcome: round === 4 ? 'stalled' : 'censored' });
  }
  state.cities[2].hp = 20;
  step([attack(30)]);
  expect(data.sieges).toHaveLength(1);
  state.diplomacy[0].changedAtRound = 5;
  state.round = 5;
  step([attack(30)]); // hit clamped to 1 even when the supplied post-step snapshot is healed
  expect(data.sieges[1]).toMatchObject({ hp: 1, warSegment: 5, outcome: 'censored' });
});

test.each(['captured', 'thirdParty', 'peace', 'disengaged', 'relieved'] as const)('siege resolves as %s without counting a stall', outcome => {
  const { step, state, data } = siegeFixture();
  step([attack(19)]);
  state.round++;
  if (outcome === 'relieved') state.activePlayerId = 1;
  step([], after => {
    if (outcome === 'peace') after.diplomacy[0].status = 'peace';
    else if (outcome === 'captured' || outcome === 'thirdParty') after.cities[2].ownerId = outcome === 'captured' ? 0 : 2;
    else delete after.units[10];
  });
  step([endTurn]);
  expect(data.sieges[0].outcome).toBe(outcome);
});

test('only a guaranteed, legal adjacent kill left unused at turn end is skipped once', () => {
  const { step, state, data } = siegeFixture();
  state.cities[2].hp = 1;
  step([endTurn]); // distance two
  pokemon(state, 10, 'charmander', 0, 9, 2).actionLeft = 0;
  step([endTurn]);
  expect(data.skippedKills).toHaveLength(0);
  state.units[10].actionLeft = 1;
  step([]);
  step([], after => { after.units[10].actionLeft = 0; });
  step([endTurn]);
  expect(data.skippedKills).toMatchObject([{ attacker: 0, cityId: 2, unitId: 10 }]);
  state.round++;
  state.units[10].actionLeft = 1;
  step([]);
  const capture = { ...attack(5), capturedCity: true } as EventPayload;
  step([capture], after => { after.cities[2].ownerId = 0; });
  step([endTurn]);
  expect(data.skippedKills).toHaveLength(1);
});

function diagnosticRecord(): BalanceGameRecord {
  const match = balanceCases({ ...PRESETS.sweep, seeds: [31] }).find(item => item.leaderBySeat[0] === 'misty')!;
  const observer = createDiagnosticObserver(contentFor(match.setup));
  observer.onState(createGame(match.setup));
  const result = { status: 'completed', round: 100, exception: null, outcomeKind: 'score', winners: [0],
    ranking: [], cityEvents: [], warEpisodes: [], eliminations: [], eliminatedSeats: [], activityByLeader: {}, scoreByLeader: {}, progressionBySeat: [] } as unknown as LeaderGameResult;
  return { case: match, schemaVersion: 1, result, diagnostics: observer.record(), curves: [],
    samples: [{ r: 40, c: [1, 3, 1, 0], s: [100, 200, 120, 1], t: [1, 1, 1, 1], e: [0, 0, 0, 1] }] };
}

test('T40 isolates exclusion reasons, uses type 7 and pairs only the intersection of matching IDs', () => {
  const record = diagnosticRecord();
  const games = Array.from({ length: 7 }, (_, i) => {
    const row = structuredClone(record);
    row.case.id += '-' + i;
    if (i === 1) row.samples[0].s[1] = 400;
    if (i === 2) row.samples[0].s[0] = 0;
    if (i === 3) row.samples[0].e = [1, 1, 0, 1];
    if (i === 4) row.samples = [];
    if (i === 5) row.result.round = 39;
    if (i === 6) row.result.round = 40;
    return gameMetrics(row);
  });
  expect(diagnosticSummary(games)?.score40).toMatchObject({ n: 2, median: 3, p90: 3.8, zero: 1, missing: 1, endedBefore40: 1, endedAt40: 1, tooFewAlive: 1 });
  expect(estimate(games, 'round40TopToBottomScoreP90')).toMatchObject({ n: 2, value: 3.8 });
  const reference = structuredClone(games).reverse();
  reference[5].diagnostics!.score40 = { reason: 'zero', ratio: null };
  const manifest = { games: games.length, config: PRESETS.sweep, observerVersion: OBSERVER_VERSION, rulesVersion: 'pace-v27', contentVersion: 'test' } as BalanceManifest;
  const run = { games, manifest }, baseline = { games: reference, manifest };
  expect(comparable(run, baseline).paired40).toMatchObject({ ids: [games[0].id], candidate: { n: 1, median: 2, p90: 2 }, reference: { n: 1, p90: 2 } });
  const stock = { ...baseline, curves: [], directory: '/stock' };
  expect(sweepDiagnostics({ ...sweepCells(PRESETS.sweep, [])[0], data: { ...stock, games } }, stock).diagnostics?.score40.n).toBe(2);
  for (const changed of [{ observerVersion: 'other' }, { rulesVersion: 'other' }, { config: { ...PRESETS.sweep, dexMode: 'rotation' as const } }]) {
    expect(comparable(run, { ...baseline, manifest: { ...manifest, ...changed } }).paired40).toBeNull();
  }
  reference[0].seats[0].personality = 'aggressive';
  reference[0].status = 'defect';
  expect(comparable(run, baseline).differences).toEqual(expect.arrayContaining(['cases', 'failed']));
});

test('legacy rows keep the exact JSON shape and never supply zero-valued diagnostics', () => {
  const record = diagnosticRecord();
  const incomplete = structuredClone(record);
  incomplete.diagnostics!.seats.pop();
  expect(diagnosticSummary([gameMetrics(incomplete)])).toBeNull();
  delete record.diagnostics;
  const game = gameMetrics(record);
  expect(game).not.toHaveProperty('diagnostics');
  expect(game.seats[0]).not.toHaveProperty('gold');
  expect(diagnosticSummary([game])).toBeNull();
  for (const id of ['earlyZeroGoldRoundsMedian', 'round40TopToBottomScoreP90', 'siege1HpStallRate']) {
    expect(estimate([game], id)).toMatchObject({ value: null, n: 0 });
  }
});

test('siege rates distinguish games, valid segments, HP bands, no exposure and censoring', () => {
  const record = diagnosticRecord(), empty = gameMetrics(record);
  expect(estimate([empty], 'siege1HpStallRate').value).toBeNull();
  const { data, step } = siegeFixture();
  step([attack(19)]);
  record.diagnostics!.sieges = [data.sieges[0], { ...data.sieges[0], outcome: 'stalled' }, { ...data.sieges[0], hp: 6, outcome: 'peace' },
    { ...data.sieges[0], hp: 3, outcome: 'relieved' }];
  const games = [gameMetrics(record), empty];
  expect(estimate(games, 'siege1HpStallRate')).toMatchObject({ n: 3, successes: 1, value: 1 / 3 });
  expect(estimate(games, 'siege1HpStallGameRate')).toMatchObject({ n: 2, successes: 1, value: 0.5 });
  expect(diagnosticSummary(games)?.siege).toMatchObject({ hp1: { n: 1, censored: 1, stalled: 1 }, hp2to6: { n: 2, relieved: 1, peace: 1 }, perExposedGame: { rate: 1 } });
});

test('T1–30 uses settled net flow, splits early deaths from incomplete survivors and counts disbands separately', () => {
  const record = diagnosticRecord(), state = createGame(record.case.setup);
  const observer = createDiagnosticObserver(contentFor(state.setup));
  observer.onState(state);
  for (let round = 1; round <= 31; round++) {
    state.round = round;
    const events: EventPayload[] = [{ type: 'BallsPurchased', playerId: 0, cityId: 1, ballId: 'pokeBall', quantity: 1, goldBefore: 20, goldAfter: 0, inventoryBefore: 0, inventoryAfter: 1 }];
    for (const id of [0, 1, 2, 3]) {
      if ((id === 2 && round > 3) || (id === 3 && round === 4)) continue;
      events.push({ type: 'GoldSettled', playerId: id, income: id === 1 ? 3 : round <= 2 ? 2 : round === 3 || round === 31 ? 1 : 3,
        upkeep: 2, refundedUpkeep: 1, goldBefore: 0, goldAfter: 0 });
    }
    if (round === 3) events.push({ type: 'GoldDeficit', playerId: 0, gold: -1, deficitRounds: 1 },
      { type: 'UnitRemoved', reason: 'deficitDisbanded', playerId: 0, unitId: 789 });
    observer.onStep(state, state, events.map(event));
  }
  record.result.eliminations.push({ playerId: 2, round: 4, seq: 1 });
  record.diagnostics = observer.record();
  const game = gameMetrics(record);
  expect(game.seats[0].gold).toMatchObject({ complete: true, rounds: 30, longest: 3, zero: 2, negative: 1, nonPositive: 3 });
  expect(estimate([game], 'earlyZeroGoldRoundsMedian')).toMatchObject({ value: 1.5, n: 2 });
  expect(diagnosticSummary([game])?.gold).toMatchObject({ n: 2, p90: 2.7, incomplete: 1, earlyDeath: { seats: 1, count: 3, n: 3, rate: 1 }, bankruptcies: 1, disbands: 1 });
});

test('opening evidence distinguishes unexplored, water, field and production constraints without exposing hidden terrain', () => {
  const state = combatFixture(30);
  const read = () => {
    const observer = createDiagnosticObserver(contentFor(state.setup));
    observer.onState(state);
    return observer.record().seats[0];
  };
  expect(read().bucket).toBe('unseenSite');
  state.map.features = { hills: [], lakes: [], rivers: [], peaks: [], deep: [], landmarks: [] };
  // Cover all land within founding distance of the capital, then surround it with water.
  const reveal = () => {
    state.knowledge[0].exploredTileIds = state.map.tiles.map((_, index) => index);
    state.knowledge[0].rememberedTiles = Object.fromEntries(state.map.tiles.map((biomeId, i) => [i, { biomeId }]));
  };
  state.map.tiles = state.map.tiles.map((_, index) => hexDistance(indexToHex(index, state.map), state.cities[1].position, state.map) === 2 ? 'ocean' : 'grassland');
  reveal();
  expect(read().bucket).toBe('waterBlocked');
  state.players[0].research.unlockedIds.push('seafaring');
  state.cities[1].queue.push({ id: 4, item: { kind: 'logistics', defId: 'settler' }, progress: 0 });
  expect(read().bucket).toBe('resourceShortage');
  state.units[10] = createMapUnit({ kind: 'logistics', role: 'settler' }, 10, 0, state.cities[1].position);
  expect(read().bucket).toBe('settlerBlockedOrKilled');
});

test('Misty and each leader keep separate never/slow buckets, city counts, first settler fate and strict elimination cutoffs', () => {
  const record = diagnosticRecord();
  const games = (['unseenSite', 'waterBlocked', 'settlerBlockedOrKilled', 'resourceShortage'] as const).map((bucket, index) => {
    const row = structuredClone(record), opening = row.diagnostics!.seats[0];
    opening.bucket = bucket;
    opening.secondCity = index < 2 ? null : 16;
    opening.cities = { 10: 1, 20: 2, 40: 4 };
    row.result.eliminations.push({ round: [39, 40, 79, 80][index], playerId: 0, seq: 1 });
    return gameMetrics(row);
  });
  const summary = diagnosticSummary(games)!;
  expect(summary.byLeader.misty).toMatchObject({ n: 4, never: { unseenSite: 1, waterBlocked: 1 }, slow: { settlerBlockedOrKilled: 1, resourceShortage: 1 },
    cities: { 10: { median: 1 }, 20: { median: 2 }, 40: { median: 4 } }, firstSettler: { active: 4 } });
  expect(summary.bySeat[0]).toMatchObject({ eliminatedBefore40: { rate: 0.25 }, eliminatedBefore80: { rate: 0.75 } });
});

test('first settler disappearance distinguishes founding from a combat loss', () => {
  for (const founded of [true, false]) {
    const state = combatFixture(30);
    state.units[10] = createMapUnit({ kind: 'logistics', role: 'settler' }, 10, 0, { q: 5, r: 3 });
    const observer = createDiagnosticObserver(contentFor(state.setup));
    observer.onState(state);
    const after = structuredClone(state);
    delete after.units[10];
    const cause: EventPayload = founded ? { type: 'CityFounded', cityId: 3, unitId: 10, playerId: 0, position: { q: 5, r: 3 } }
      : { type: 'BattleResolved', target: { kind: 'unit', id: 10 }, attackerId: 55, damage: 10, counterDamage: 0,
        capturedCity: false, positions: [], knockedDownUnitIds: [10] };
    observer.onStep(state, after, [event(cause, 0)]);
    expect(observer.record().seats[0].firstSettler).toMatchObject({ id: 10, fate: founded ? 'founded' : 'killed', endRound: 1 });
  }
});
