import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { deserializeSave } from '../../src/app/save.ts';
import { isLeaderId } from '../../src/content/leaders.ts';
import { contentFor, STARTER_IDS } from '../../src/content/units.ts';
import type { Command, PlayerView } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { runBotLoop } from '../../tools/agent-arena/bot.ts';
import { runCli } from '../../tools/agent-arena/cli.ts';
import { createArenaHttpServer } from '../../tools/agent-arena/http-server.ts';
import { buildLegalActions } from '../../tools/agent-arena/legal-actions.ts';
import {
  ArenaError,
  createMatch,
  formatEventLine,
  generateMatchSummary,
  getMatchStatus,
  getSeatAsciiMap,
  getSeatState,
  MAX_AI_STEPS_PER_TURN,
  pauseMatch,
  readTokens,
  resumeMatch,
  settleMatch,
  submitSeatAction,
  submitSeatActionBatch,
  verifyMatchReplay,
  waitForTurn,
} from '../../tools/agent-arena/match-store.ts';
import { buildAgentStatePacket } from '../../tools/agent-arena/observe-compact.ts';
import { ARENA_STYLE_IDS, loadAllStyles, parseSeatSpecs } from '../../tools/agent-arena/styles.ts';
import type { DecisionLogEntry, LegalActionCatalog, MatchSummary, ProjectedMatchSummary, TimelineEntry } from '../../tools/agent-arena/types.ts';

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'civ-agent-arena-test-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function collectCatalogActions(catalog: LegalActionCatalog): Command['action'][] {
  const out: Command['action'][] = [];
  for (const e of catalog.urgent) out.push(e.action);
  for (const e of catalog.research) out.push(e.action);
  for (const e of catalog.governance.charters) out.push(e.action);
  for (const e of catalog.governance.governments) out.push(e.action);
  for (const e of catalog.governance.policyPresets) out.push(e.action);
  for (const u of catalog.units) {
    for (const e of [...u.attacks, ...u.captures, ...u.evolutions, ...u.improvements, ...u.repairs, ...u.tradeRoutes,
      ...u.nests, ...u.harvests, ...u.promotions, ...u.eraAbilities, ...u.goldSinks, ...u.stances]) {
      out.push(e.action);
    }
    if (u.foundCity) out.push(u.foundCity.action);
    if (u.pillage) out.push(u.pillage.action);
    if (u.sanctuaryEstablish) out.push(u.sanctuaryEstablish.action);
    if (u.move) {
      for (const dest of u.move.destinations) out.push({ type: 'Move', unitId: u.unitId, to: dest.to });
    }
  }
  for (const c of catalog.cities) {
    for (const p of c.productionOptions) out.push(p.sampleAction);
    for (const e of [...c.buyBalls, ...c.buildGyms, ...c.offerings, ...c.overlordOfferings, ...c.weather, ...c.governors, ...c.leaderCityActions]) {
      out.push(e.action);
    }
    if (c.buildContestHall) out.push(c.buildContestHall.action);
    if (c.rushProduction) out.push(c.rushProduction.action);
    if (c.reclaim) out.push(c.reclaim.action);
  }
  for (const e of catalog.diplomacy) out.push(e.action);
  for (const e of catalog.global) out.push(e.action);
  out.push(catalog.endTurn);
  return out;
}

describe('agent-arena styles and seat specs', () => {
  test('all 5 style configs load cleanly and reference valid v29 content IDs', () => {
    const styles = loadAllStyles();
    const content = contentFor({
      seed: 1, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 29,
      players: [{}, {}],
    });
    expect(ARENA_STYLE_IDS).toEqual(['conquest', 'science', 'faith', 'economy', 'diplomacy']);
    for (const id of ARENA_STYLE_IDS) {
      const cfg = styles[id];
      expect(cfg.id).toBe(id);
      expect(cfg.priorities.length).toBeGreaterThanOrEqual(5);
      expect(cfg.taboos.length).toBeGreaterThanOrEqual(4);
      expect(cfg.recommendedLeaders.every(isLeaderId)).toBe(true);
      expect(cfg.recommendedStarters.every(s => (STARTER_IDS as readonly string[]).includes(s))).toBe(true);
      for (const techId of cfg.techPath) expect(Object.hasOwn(content.techs, techId), `${id}:${techId}`).toBe(true);
      for (const bId of cfg.buildingsAndDistricts.buildings) expect(Object.hasOwn(content.buildings, bId), `${id}:${bId}`).toBe(true);
    }
  });

  test('parseSeatSpecs builds valid PvP, PvE, and mixed rosters and rejects invalid specs', () => {
    const pvp = parseSeatSpecs('agent:conquest,agent:science');
    expect(pvp).toHaveLength(2);
    expect(pvp[0]).toMatchObject({ seatId: 0, name: 'Agent-0', controller: 'agent', style: 'conquest', leaderId: 'lance' });
    expect(pvp[1]).toMatchObject({ seatId: 1, name: 'Agent-1', controller: 'agent', style: 'science', leaderId: 'oak' });

    const pve = parseSeatSpecs('agent:faith:joy:bulbasaur,ai:aggressive:lance,ai:expansion');
    expect(pve).toHaveLength(3);
    expect(pve[0]).toMatchObject({ name: 'Agent-0', controller: 'agent', style: 'faith', leaderId: 'joy', starterId: 'bulbasaur' });
    expect(pve[1]).toMatchObject({ name: 'AI-1', controller: 'ai', personality: 'aggressive', leaderId: 'lance' });
    expect(pve[2]).toMatchObject({ name: 'AI-2', controller: 'ai', personality: 'expansion' });

    expect(() => parseSeatSpecs('agent:conquest')).toThrow();
    expect(() => parseSeatSpecs('agent:unknown,ai:aggressive')).toThrow();
    expect(() => parseSeatSpecs('human,ai')).toThrow();
  });
});

describe('agent-arena fog-of-war, legal actions, and error handling', () => {
  test('state packet preserves strict fog-of-war and never leaks authoritative internals', async () => {
    const dir = path.join(workDir, 'fog-check');
    const created = await createMatch(dir, {
      seed: 77,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 30,
    });
    expect(created.meta.mode).toBe('pvp');
    expect(created.meta.gameplayVersion).toBe(29);

    const { packet, view } = await getSeatState(dir, 0, { token: created.tokens.seats[0] });
    const serialized = JSON.stringify(packet);
    expect(serialized).not.toContain('"rng"');
    expect(serialized).not.toContain('"nextEntityId"');
    expect(serialized).not.toContain('"schemaVersion"');
    // At round 1 on 24x16 map, Seat 1's HQ is hidden in fog
    const save = deserializeSave(await readFile(path.join(dir, 'save.json'), 'utf8'));
    const seat1HqId = save.state.players[1]!.headquartersCityId;
    const seat1HqVisible = view.cities.some(c => c.id === seat1HqId);
    if (!seat1HqVisible) {
      expect(packet.knownForeignCities.some(c => c.id === seat1HqId)).toBe(false);
    }
    const ascii = await getSeatAsciiMap(dir, 0, created.tokens.seats[0]);
    expect(ascii).toContain('?');
    expect(ascii).toContain('C');
  });

  test('every generated legalAction is accepted by core step() (except intentional fog-hidden city sites)', async () => {
    const dir = path.join(workDir, 'legal-check');
    const created = await createMatch(dir, {
      seed: 108,
      seats: parseSeatSpecs('agent:economy,ai:conservative'),
      gameplayVersion: 29,
      roundCap: 20,
    });
    const tok0 = created.tokens.seats[0]!;

    // Check round 1 and after advancing 4 rounds
    for (let roundStep = 0; roundStep < 4; roundStep++) {
      const { packet } = await getSeatState(dir, 0, { token: tok0 });
      expect(packet.legalActions).not.toBeNull();
      const save = deserializeSave(await readFile(path.join(dir, 'save.json'), 'utf8'));
      const content = contentFor(save.state.setup);
      const actions = collectCatalogActions(packet.legalActions!);
      expect(actions.length).toBeGreaterThan(2);

      for (const action of actions) {
        const res = step(save.state, { actorId: 0, expectedSeq: save.state.commandSeq, action }, content);
        if (!res.ok) {
          // Fog-hidden enemy city within ring 3 is the only legitimate view-vs-authority divergence for FoundCity
          expect(action.type === 'FoundCity' && res.reason === 'invalid-city-site',
            `Unexpected legal action failure for ${JSON.stringify(action)}: ${res.reason}`).toBe(true);
        }
      }

      // End turn to advance to next round (AI plays automatically)
      const ended = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, reason: `结束第 ${packet.match.round} 轮` });
      expect(ended.ok).toBe(true);
    }
  });

  test('S3①: ChallengeRival is omitted when rival lineup is partially hidden in fog', async () => {
    const dir = path.join(workDir, 'rival-fog-check');
    const created = await createMatch(dir, {
      seed: 42,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 20,
    });
    const { view } = await getSeatState(dir, 0, { token: created.tokens.seats[0] });
    const save = deserializeSave(await readFile(path.join(dir, 'save.json'), 'utf8'));
    const content = contentFor(save.state.setup);
    const ownPoke = view.units.find(u => u.ownerId === 0 && u.kind === 'pokemon');
    if (!ownPoke || ownPoke.kind !== 'pokemon') throw new Error('Expected own pokemon unit.');
    const adjPos = { q: ownPoke.position.q + 1, r: ownPoke.position.r };
    const makeRivalView = (activeUnitIds: number[]): PlayerView => ({
      ...view,
      units: [
        ...view.units,
        {
          ...ownPoke,
          id: 901,
          ownerId: null,
          speciesId: 'squirtle',
          position: adjPos,
          hp: 20,
          xp: 0,
          actionLeft: 1,
        },
      ],
      combat: {
        ...view.combat,
        units: {
          ...view.combat.units,
          901: { typeResearch: false },
        },
      },
      expansion: {
        ...view.expansion!,
        rivals: {
          ...view.expansion!.rivals!,
          name: '劲敌测试',
          encounter: 2,
          activeUnitIds,
          sightings: [{ unitId: 901, targetPlayerId: 0, name: '劲敌测试', spirit: 0 }],
          duelRound: 0,
        },
      },
    });
    // Full lineup visible ([901]): ChallengeRival IS offered
    const fullCatalog = buildLegalActions(makeRivalView([901]), content);
    expect(fullCatalog).not.toBeNull();
    expect(fullCatalog!.global.some(e => e.action.type === 'ChallengeRival')).toBe(true);
    // Partial lineup visible ([901, 902], 902 in fog): ChallengeRival is omitted (no invalid-team false positive)
    const partialCatalog = buildLegalActions(makeRivalView([901, 902]), content);
    expect(partialCatalog).not.toBeNull();
    expect(partialCatalog!.global.some(e => e.action.type === 'ChallengeRival')).toBe(false);
  });

  test('invalid, malformed, stale, and wrong-seat actions return clear errors without crashing or corrupting state', async () => {
    const dir = path.join(workDir, 'error-check');
    const created = await createMatch(dir, {
      seed: 19,
      seats: parseSeatSpecs('agent:conquest,agent:diplomacy'),
      gameplayVersion: 29,
      roundCap: 20,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;

    const wrongSeat = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { token: tok1, reason: '抢跑测试' });
    expect(wrongSeat).toMatchObject({ ok: false, code: 'wrong-seat', expectedSeq: 0, activePlayerId: 0 });

    const extraField = await submitSeatAction(dir, 0, { type: 'EndTurn', cheat: true }, { token: tok0, reason: '多余字段测试' });
    expect(extraField).toMatchObject({ ok: false, code: 'invalid-command', expectedSeq: 0 });

    const futureSeq = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, expectedSeq: 99, reason: '超前序号测试' });
    expect(futureSeq).toMatchObject({ ok: false, code: 'future-command', expectedSeq: 0 });

    const unreachable = await submitSeatAction(dir, 0, { type: 'Move', unitId: 99999, to: { q: 0, r: 0 } }, { token: tok0, reason: '不存在单位' });
    expect(unreachable).toMatchObject({ ok: false, code: 'unit-unavailable', expectedSeq: 0 });

    // State must still be intact at seq 0 and accept a valid action
    const okTurn = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, expectedSeq: 0, reason: '正常结束回合' });
    expect(okTurn).toMatchObject({ ok: true, seq: 1, activePlayerId: 1 });

    // Stale seq check on seat 1
    const stale = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { token: tok1, expectedSeq: 0, reason: '过期序号' });
    expect(stale).toMatchObject({ ok: false, code: 'stale-command', expectedSeq: 1 });

    // Rejected attempts are recorded in seat 0's decision log
    const rawLog = await readFile(path.join(dir, 'decisions', 'seat-0.jsonl'), 'utf8');
    const entries = rawLog.trim().split('\n').map(line => JSON.parse(line) as DecisionLogEntry);
    expect(entries.filter(e => !e.ok).length).toBeGreaterThanOrEqual(3);
    expect(entries.filter(e => e.ok).length).toBe(1);
  });

  test('M3: local directory mode enforces seat tokens on state/map/act/wait/bot when tokens.json exists', async () => {
    const dir = path.join(workDir, 'm3-local-tokens');
    const created = await createMatch(dir, {
      seed: 23,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 15,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;

    // Missing token rejected with ArenaError('unauthorized', 401)
    await expect(getSeatState(dir, 0)).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    await expect(getSeatAsciiMap(dir, 0)).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    await expect(submitSeatAction(dir, 0, { type: 'EndTurn' })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    await expect(waitForTurn(dir, 0, { timeoutMs: 50 })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });

    // Cross-seat token rejected
    await expect(getSeatState(dir, 0, { token: tok1 })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    await expect(submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok1 })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });

    // CLI without --token returns exit code 2 (unauthorized)
    expect(await runCli(['state', '--match', dir, '--seat', '0', '--compact'])).toBe(2);
    expect(await runCli(['end-turn', '--match', dir, '--seat', '0', '--compact'])).toBe(2);
    expect(await runCli(['wait', '--match', dir, '--seat', '0', '--timeout', '0', '--compact'])).toBe(2);

    // Correct token succeeds
    const okState = await getSeatState(dir, 0, { token: tok0 });
    expect(okState.packet.self.seatId).toBe(0);
    expect(await runCli(['state', '--match', dir, '--seat', '0', '--token', tok0, '--compact'])).toBe(0);
  });
});

describe('agent-arena M1/M2/S1/S2/S4/S6/S7 security, concurrency, lifecycle, and HTTP server', () => {
  test('M1: createMatch refuses overwrite without force; HTTP create requires server admin token, blocks --single, and returns 409 on existing match', async () => {
    // 1. Local createMatch & CLI create overwrite protection
    const localDir = path.join(workDir, 'm1-local-overwrite');
    const first = await createMatch(localDir, {
      matchId: 'protected-match',
      seed: 31,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 15,
    });
    const origTokensRaw = await readFile(path.join(localDir, 'tokens.json'), 'utf8');
    const origSaveRaw = await readFile(path.join(localDir, 'save.json'), 'utf8');

    await expect(createMatch(localDir, {
      matchId: 'hijack',
      seed: 99,
      seats: parseSeatSpecs('agent:faith,agent:economy'),
    })).rejects.toMatchObject({ name: 'ArenaError', code: 'match-exists', statusCode: 409 });
    expect(await readFile(path.join(localDir, 'tokens.json'), 'utf8')).toBe(origTokensRaw);
    expect(await readFile(path.join(localDir, 'save.json'), 'utf8')).toBe(origSaveRaw);

    // CLI without --force fails with code 2 and leaves files intact
    expect(await runCli(['create', '--dir', localDir, '--seats', 'agent:faith,agent:economy', '--compact'])).toBe(2);
    expect(await readFile(path.join(localDir, 'tokens.json'), 'utf8')).toBe(origTokensRaw);

    // Explicit --force succeeds and N5 cleans up stale files from a match with more seats
    expect(await runCli(['create', '--dir', localDir, '--seats', 'agent:faith,agent:economy,agent:diplomacy', '--force', '--compact'])).toBe(0);
    expect(await readdir(path.join(localDir, 'decisions'))).toContain('seat-2.jsonl');
    expect(await readdir(path.join(localDir, 'events'))).toContain('seat-2.jsonl');
    expect(await runCli(['create', '--dir', localDir, '--seats', 'agent:faith,agent:economy', '--force', '--compact'])).toBe(0);
    expect(await readFile(path.join(localDir, 'tokens.json'), 'utf8')).not.toBe(origTokensRaw);
    expect(await readdir(path.join(localDir, 'decisions'))).not.toContain('seat-2.jsonl');
    expect(await readdir(path.join(localDir, 'events'))).not.toContain('seat-2.jsonl');

    // 2. HTTP --single mode: auto-generated admin token required, POST create disabled (401 without token, 405 with token), files untouched
    const singleDir = path.join(workDir, 'm1-http-single');
    await createMatch(singleDir, {
      matchId: 'single-live',
      seed: 44,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 15,
    });
    const singleOrigTokens = await readFile(path.join(singleDir, 'tokens.json'), 'utf8');
    const { server: singleServer, controller: singleCtrl } = createArenaHttpServer({ rootDir: singleDir, singleMatchDir: true });
    expect(singleCtrl.serverAdminToken.length).toBeGreaterThanOrEqual(32);
    await new Promise<void>(resolve => singleServer.listen(0, '127.0.0.1', resolve));
    const singleBase = `http://127.0.0.1:${(singleServer.address() as AddressInfo).port}`;
    try {
      const noTok = await fetch(`${singleBase}/api/arena/matches`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ matchId: 'anything', seed: 1, seats: first.meta.seats }),
      });
      expect(noTok.status).toBe(401);

      const withAdmin = await fetch(`${singleBase}/api/arena/matches`, {
        method: 'POST',
        headers: { authorization: `Bearer ${singleCtrl.serverAdminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ matchId: 'anything', seed: 1, seats: first.meta.seats }),
      });
      expect(withAdmin.status).toBe(405);
      expect(await readFile(path.join(singleDir, 'tokens.json'), 'utf8')).toBe(singleOrigTokens);
    } finally {
      await new Promise<void>((resolve, reject) => singleServer.close(err => err ? reject(err) : resolve()));
    }

    // 3. HTTP multi-match mode: 401 without admin token, 201 with admin token, 409 on duplicate matchId with files untouched
    const multiRoot = path.join(workDir, 'm1-http-multi');
    const { server: multiServer, controller: multiCtrl } = createArenaHttpServer({ rootDir: multiRoot, singleMatchDir: false });
    await new Promise<void>(resolve => multiServer.listen(0, '127.0.0.1', resolve));
    const multiBase = `http://127.0.0.1:${(multiServer.address() as AddressInfo).port}`;
    try {
      const unauth = await fetch(`${multiBase}/api/arena/matches`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ matchId: 'arena-1', seed: 11, seats: parseSeatSpecs('agent:conquest,agent:science') }),
      });
      expect(unauth.status).toBe(401);

      const okCreate = await fetch(`${multiBase}/api/arena/matches`, {
        method: 'POST',
        headers: { authorization: `Bearer ${multiCtrl.serverAdminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ matchId: 'arena-1', seed: 11, seats: parseSeatSpecs('agent:conquest,agent:science') }),
      });
      expect(okCreate.status).toBe(201);
      const matchTokensBefore = await readFile(path.join(multiRoot, 'arena-1', 'tokens.json'), 'utf8');

      const dupCreate = await fetch(`${multiBase}/api/arena/matches`, {
        method: 'POST',
        headers: { authorization: `Bearer ${multiCtrl.serverAdminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ matchId: 'arena-1', seed: 99, seats: parseSeatSpecs('agent:faith,agent:economy') }),
      });
      expect(dupCreate.status).toBe(409);
      const dupBody = await dupCreate.json() as { ok: boolean; code: string };
      expect(dupBody).toMatchObject({ ok: false, code: 'match-exists' });
      expect(await readFile(path.join(multiRoot, 'arena-1', 'tokens.json'), 'utf8')).toBe(matchTokensBefore);
    } finally {
      await new Promise<void>((resolve, reject) => multiServer.close(err => err ? reject(err) : resolve()));
    }
  });

  test('M2: in-progress /status and /summary enforce auth and fog projection, and unlock full summary after finish', async () => {
    const dir = path.join(workDir, 'm2-fog-summary');
    const created = await createMatch(dir, {
      matchId: 'm2-match',
      seed: 42,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 20,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;
    const adminTok = created.tokens.adminToken;

    // Advance 1 full round + let Seat 1 do a research & end turn so both seats have actions & timeline points
    await submitSeatAction(dir, 0, { type: 'SetResearch', techId: 'domestication' }, { token: tok0, expectedSeq: 0, reason: 'r1' });
    await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, expectedSeq: 1, reason: 'end0' });
    await submitSeatAction(dir, 1, { type: 'SetResearch', techId: 'berryCultivation' }, { token: tok1, expectedSeq: 2, reason: 'r1-s1' });
    // Also inject a fog-hidden milestone for Seat 1 in authoritative milestones.jsonl (not in seat-0 events)
    await writeFile(
      path.join(dir, 'milestones.jsonl'),
      JSON.stringify({ round: 1, seq: 3, type: 'CityFounded', actorId: 1, summary: '文明 1 在 (14,6) 建立城市 #99' }) + '\n',
      { flag: 'a' },
    );
    await submitSeatAction(dir, 1, { type: 'EndTurn' }, { token: tok1, expectedSeq: 3, reason: 'end1' });

    // Local API checks while running
    await expect(getMatchStatus(dir)).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    await expect(generateMatchSummary(dir)).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    expect(await runCli(['status', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['summary', '--match', dir, '--compact'])).toBe(2);

    const seat0Summary = await generateMatchSummary(dir, { token: tok0 }) as ProjectedMatchSummary;
    expect(seat0Summary.scope).toBe('seat');
    expect(seat0Summary.viewerSeatId).toBe(0);
    expect(Object.keys(seat0Summary.curves.bySeat)).toEqual(['0']);
    expect(seat0Summary.curves.bySeat[1]).toBeUndefined();
    expect(seat0Summary.result.ranking.map(r => r.playerId)).toEqual([0]);
    const ownSeatEntry = seat0Summary.seats.find(s => s.seatId === 0)!;
    expect(ownSeatEntry).toMatchObject({ seatId: 0, name: 'Agent-0', style: 'conquest' });
    const oppSeatEntry = seat0Summary.seats.find(s => s.seatId === 1)!;
    expect(oppSeatEntry).toEqual({
      seatId: 1,
      name: 'Agent-1',
      controller: 'agent',
      leaderId: 'oak',
      eliminated: false,
    });
    expect('topActionTypes' in oppSeatEntry).toBe(false);
    expect('finalScore' in oppSeatEntry).toBe(false);
    expect('style' in oppSeatEntry).toBe(false);
    // Unprojected opponent milestone must NOT leak to Seat 0
    expect(seat0Summary.milestones.some(m => m.summary.includes('(14,6)'))).toBe(false);

    // HTTP checks while running & paused
    const { server } = createArenaHttpServer({ rootDir: dir, singleMatchDir: true });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await fetch(`${base}/api/arena/matches/m2-match/status`)).status).toBe(401);
      expect((await fetch(`${base}/api/arena/matches/m2-match/summary`)).status).toBe(401);

      const httpSeatStatus = await fetch(`${base}/api/arena/matches/m2-match/status`, {
        headers: { authorization: `Bearer ${tok0}` },
      });
      expect(httpSeatStatus.status).toBe(200);
      const httpSeatStatusJson = await httpSeatStatus.json() as { scope: string; meta: { seats: Record<string, unknown>[] }; summary: ProjectedMatchSummary };
      expect(httpSeatStatusJson.scope).toBe('seat');
      expect(Object.keys(httpSeatStatusJson.summary.curves.bySeat)).toEqual(['0']);
      expect(httpSeatStatusJson.summary.milestones.some(m => m.summary.includes('(14,6)'))).toBe(false);
      expect(httpSeatStatusJson.meta.seats[1]?.name).toBe('Agent-1');
      expect('style' in httpSeatStatusJson.meta.seats[1]!).toBe(false);

      // Admin token gets full view
      const httpAdminSummary = await fetch(`${base}/api/arena/matches/m2-match/summary`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      expect(httpAdminSummary.status).toBe(200);
      const httpAdminJson = await httpAdminSummary.json() as { summary: MatchSummary };
      expect(Object.keys(httpAdminJson.summary.curves.bySeat).sort()).toEqual(['0', '1']);
      expect(httpAdminJson.summary.milestones.some(m => m.summary.includes('(14,6)'))).toBe(true);

      // After match finishes, summary & status unlock full view publicly
      await settleMatch(dir, '结束公开测试', { token: adminTok });
      const publicSummary = await fetch(`${base}/api/arena/matches/m2-match/summary`);
      expect(publicSummary.status).toBe(200);
      const publicJson = await publicSummary.json() as { summary: MatchSummary };
      expect(Object.keys(publicJson.summary.curves.bySeat).sort()).toEqual(['0', '1']);
      expect(publicJson.summary.result.ranking).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  test('S2: lock trusts live same-host PID (never steals) and returns structured busy error; dead PID lock is cleaned immediately', async () => {
    const dir = path.join(workDir, 's2-lock-liveness');
    const created = await createMatch(dir, {
      seed: 17,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 10,
    });
    const tok0 = created.tokens.seats[0]!;
    const lockPath = path.join(dir, '.lock');

    // 1. Live PID lock whose mtime is 60s old MUST NOT be stolen, and times out with ArenaError('busy', 503)
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, hostname: hostname(), ts: Date.now() - 60_000 }), 'utf8');
    const oldDate = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldDate, oldDate);

    let caught: unknown = null;
    try {
      await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, expectedSeq: 0, lockWaitMs: 120 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ArenaError);
    expect(caught).toMatchObject({ code: 'busy', statusCode: 503 });
    // Lock file must still exist (not stolen from live PID!)
    expect(await readFile(lockPath, 'utf8')).toContain(String(process.pid));

    // 2. Dead PID lock on same host is safely reclaimed atomically even under concurrent contenders (S2 + N6)
    await writeFile(lockPath, JSON.stringify({ pid: 999_999_999, hostname: hostname(), ts: Date.now() }), 'utf8');
    const raceResults = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, expectedSeq: 0, lockWaitMs: 3000, reason: `并发清理死锁#${idx}` }),
      ),
    );
    expect(raceResults.filter(r => r.ok)).toHaveLength(1);
    expect(raceResults.filter(r => !r.ok)).toHaveLength(5);
    const dirEntries = await readdir(dir);
    expect(dirEntries.some(name => name.startsWith('.lock'))).toBe(false);
    expect((await verifyMatchReplay(dir)).commandSeq).toBe(1);
  });

  test('N1: local pause/resume/settle enforce adminToken when tokens.json exists, while verify remains public', async () => {
    const dir = path.join(workDir, 'n1-local-admin-auth');
    const created = await createMatch(dir, {
      seed: 88,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 10,
    });
    const tok0 = created.tokens.seats[0]!;
    const adminTok = created.tokens.adminToken;

    // Missing token / seat token / invalid token all rejected with 401
    for (const badToken of [undefined, tok0, 'not-a-valid-token']) {
      await expect(pauseMatch(dir, '未授权暂停', { token: badToken })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
      await expect(resumeMatch(dir, { token: badToken })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
      await expect(settleMatch(dir, '未授权结算', { token: badToken })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
    }
    expect(await runCli(['pause', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['pause', '--match', dir, '--token', tok0, '--compact'])).toBe(2);
    expect(await runCli(['settle', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['settle', '--match', dir, '--token', tok0, '--compact'])).toBe(2);
    expect(await runCli(['resume', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['resume', '--match', dir, '--token', tok0, '--compact'])).toBe(2);

    // Match must still be running, and public verify still succeeds without token
    expect((await getMatchStatus(dir, { token: adminTok })).meta.status).toBe('running');
    expect(await runCli(['verify', '--match', dir, '--compact'])).toBe(0);

    // Admin token succeeds for pause, resume, settle
    expect(await runCli(['pause', '--match', dir, '--token', adminTok, '--reason', '管理员暂停', '--compact'])).toBe(0);
    expect((await getMatchStatus(dir, { token: adminTok })).meta.status).toBe('paused');
    expect(await runCli(['resume', '--match', dir, '--token', adminTok, '--compact'])).toBe(0);
    expect((await getMatchStatus(dir, { token: adminTok })).meta.status).toBe('running');
    expect(await runCli(['settle', '--match', dir, '--token', adminTok, '--reason', '管理员结算', '--compact'])).toBe(0);
    expect((await getMatchStatus(dir)).meta.status).toBe('finished');
    // Even after finished, resume still requires admin token
    await expect(resumeMatch(dir, { token: tok0 })).rejects.toMatchObject({ name: 'ArenaError', code: 'unauthorized', statusCode: 401 });
  });

  test('waitForTurn wakes via fs.watch, blocks while paused (N2), prioritizes eliminated over paused (N2/S7), and pause/resume/settle/verify work', async () => {
    const dir = path.join(workDir, 'wait-lifecycle');
    const created = await createMatch(dir, {
      seed: 51,
      seats: parseSeatSpecs('agent:conquest,agent:faith'),
      gameplayVersion: 29,
      roundCap: 10,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;
    const adminTok = created.tokens.adminToken;

    // Seat 1 waits while Seat 0 submits EndTurn after 120ms
    const waitPromise = waitForTurn(dir, 1, { timeoutMs: 5000, token: tok1, includeState: true });
    await new Promise<void>(resolve => setTimeout(resolve, 120));
    const end0 = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, reason: '交出第1轮回合' });
    expect(end0.ok).toBe(true);

    const woken = await waitPromise;
    expect(woken.event).toBe('your_turn');
    expect(woken.activePlayerId).toBe(1);
    expect(woken.waitedMs).toBeLessThan(2000);
    expect(woken.state?.match.isYourTurn).toBe(true);

    // Timeout returns cleanly when it is not seat 0's turn
    const timedOut = await waitForTurn(dir, 0, { timeoutMs: 80, token: tok0, includeState: false });
    expect(timedOut.event).toBe('timeout');

    // Pause blocks actions; N2: wait while paused blocks until timeout (no 0ms busy spin)
    await pauseMatch(dir, '中场暂停复盘', { token: adminTok });
    const blocked = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { token: tok1, reason: '暂停时提交' });
    expect(blocked).toMatchObject({ ok: false, code: 'match-paused' });

    const pausedTimeoutWait = await waitForTurn(dir, 1, { timeoutMs: 220, token: tok1, includeState: false });
    expect(pausedTimeoutWait.event).toBe('paused');
    expect(pausedTimeoutWait.status).toBe('paused');
    expect(pausedTimeoutWait.waitedMs).toBeGreaterThanOrEqual(160);

    // N2 + S7: eliminated is checked BEFORE paused, so an eliminated seat receives 'eliminated' immediately even while paused!
    const metaPath = path.join(dir, 'match.json');
    const metaBefore = await readFile(metaPath, 'utf8');
    const parsedMeta = JSON.parse(metaBefore) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify({ ...parsedMeta, eliminatedSeatIds: [0] }, null, 2), 'utf8');
    const elimWhilePaused = await waitForTurn(dir, 0, { timeoutMs: 2000, token: tok0, includeState: false });
    expect(elimWhilePaused.event).toBe('eliminated');
    expect(elimWhilePaused.waitedMs).toBeLessThan(500);
    await writeFile(metaPath, metaBefore, 'utf8');

    // N2: waiter blocked during pause wakes immediately with 'your_turn' when host calls resumeMatch
    const resumeWait = waitForTurn(dir, 1, { timeoutMs: 5000, token: tok1, includeState: true });
    await new Promise<void>(resolve => setTimeout(resolve, 100));
    const resumed = await resumeMatch(dir, { token: adminTok });
    expect(resumed.meta.status).toBe('running');
    expect(resumed.verifiedCommands).toBe(1);

    const wokenOnResume = await resumeWait;
    expect(wokenOnResume.event).toBe('your_turn');
    expect(wokenOnResume.status).toBe('running');
    expect(wokenOnResume.waitedMs).toBeLessThan(2000);
    expect(wokenOnResume.state?.match.isYourTurn).toBe(true);

    // Manual early settlement
    const settled = await settleMatch(dir, '测试提前计分结算', { token: adminTok });
    expect(settled.meta.status).toBe('finished');
    expect(settled.meta.settlement?.endedBy).toBe('manual_settle');
    expect(settled.summary.result.winners.length).toBeGreaterThanOrEqual(1);

    // Full deterministic replay check still passes
    const verified = await verifyMatchReplay(dir);
    expect(verified).toMatchObject({ ok: true, commandSeq: 1 });
  });

  test('N4: MAX_AI_STEPS_PER_TURN is 1000 and triggering the AI turn-step guard logs both decision reason and milestone', async () => {
    expect(MAX_AI_STEPS_PER_TURN).toBe(1000);
    const dir = path.join(workDir, 'n4-ai-step-guard');
    const created = await createMatch(dir, {
      seed: 42,
      seats: parseSeatSpecs('agent:conquest,ai:aggressive'),
      gameplayVersion: 29,
      roundCap: 10,
    });
    const tok0 = created.tokens.seats[0]!;
    const adminTok = created.tokens.adminToken;

    // Force a tiny per-turn cap (1) so AI takes 1 action and hits the guard on step 2
    const ended = await submitSeatAction(dir, 0, { type: 'EndTurn' }, {
      token: tok0,
      expectedSeq: 0,
      reason: '触发 AI 单回合步数保护测试',
      maxAiStepsPerTurn: 1,
    });
    expect(ended.ok).toBe(true);
    expect(ended.round).toBe(2);
    expect(ended.activePlayerId).toBe(0);

    const aiDecisions = (await readFile(path.join(dir, 'decisions', 'seat-1.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as DecisionLogEntry);
    expect(aiDecisions.some(d => d.ok && d.reason.includes('单回合步数上限保护（1 步）'))).toBe(true);

    const adminSummary = await generateMatchSummary(dir, { token: adminTok }) as MatchSummary;
    expect(adminSummary.milestones.some(m => m.type === 'ArenaAiTurnStepCap' && m.actorId === 1)).toBe(true);

    // Seat-projected summary must NOT leak AI internal step-cap milestones
    const seatSummary = await generateMatchSummary(dir, { token: tok0 }) as ProjectedMatchSummary;
    expect(seatSummary.milestones.some(m => m.type === 'ArenaAiTurnStepCap')).toBe(false);

    // Replay verification still passes cleanly
    expect((await verifyMatchReplay(dir)).ok).toBe(true);
  });

  test('S4: round-cap extension filters superseded ArenaRoundCapSettled milestones and late-game legalActions remain valid', async () => {
    const dir = path.join(workDir, 'extend-and-late-legal');
    const created = await createMatch(dir, {
      seed: 131,
      seats: parseSeatSpecs('agent:science,ai:expansion,ai:aggressive'),
      gameplayVersion: 29,
      roundCap: 12,
    });
    const tok0 = created.tokens.seats[0]!;
    const adminTok = created.tokens.adminToken;

    const firstLeg = await runBotLoop({ matchDir: dir, seatId: 0, token: tok0, mode: 'heuristic', seed: 404 });
    expect(firstLeg.finalStatus).toBe('finished');
    const afterFirst = await getMatchStatus(dir, { token: adminTok });
    expect(afterFirst.scope).toBe('full');
    if (afterFirst.scope === 'full') expect(afterFirst.meta.settlement?.endedBy).toBe('round_cap');

    // Extend round cap from 12 -> 15 and resume!
    const resumed = await resumeMatch(dir, { extendRoundCap: 15, token: adminTok });
    expect(resumed.meta.status).toBe('running');
    expect(resumed.meta.roundCap).toBe(15);
    expect(resumed.meta.settlement).toBeNull();

    // At round 13, validate every generated legal action against core step()
    const { packet } = await getSeatState(dir, 0, { token: tok0 });
    expect(packet.legalActions).not.toBeNull();
    const save = deserializeSave(await readFile(path.join(dir, 'save.json'), 'utf8'));
    const content = contentFor(save.state.setup);
    const actions = collectCatalogActions(packet.legalActions!);
    expect(actions.length).toBeGreaterThan(5);
    for (const action of actions) {
      const res = step(save.state, { actorId: 0, expectedSeq: save.state.commandSeq, action }, content);
      if (!res.ok) {
        expect(action.type === 'FoundCity' && res.reason === 'invalid-city-site',
          `Late-game legal action rejected for ${JSON.stringify(action)}: ${res.reason}`).toBe(true);
      }
    }

    // Play to the new round cap 15 and check S4: only ONE ArenaRoundCapSettled (round 15) + ArenaRoundCapExtended!
    const secondLeg = await runBotLoop({ matchDir: dir, seatId: 0, token: tok0, mode: 'heuristic', seed: 405 });
    expect(secondLeg.finalStatus).toBe('finished');
    const finalSummary = await generateMatchSummary(dir) as MatchSummary;
    const settledMilestones = finalSummary.milestones.filter(m => m.type === 'ArenaRoundCapSettled');
    const extendedMilestones = finalSummary.milestones.filter(m => m.type === 'ArenaRoundCapExtended');
    expect(extendedMilestones).toHaveLength(1);
    expect(settledMilestones).toHaveLength(1);
    expect(settledMilestones[0]!.round).toBe(15);
  });

  test('S1 & S6: HTTP /act requires expectedSeq, HTTP /wait wakes from BOTH HTTP and local writes, and /api/rooms mounts cleanly', async () => {
    const dir = path.join(workDir, 'http-arena');
    const created = await createMatch(dir, {
      matchId: 'http-pvp',
      seed: 63,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 15,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;
    const { server, controller } = createArenaHttpServer({ rootDir: dir, singleMatchDir: true });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthorized state call rejected
      const unauth = await fetch(`${base}/api/arena/matches/http-pvp/state`);
      expect(unauth.status).toBe(401);

      // S6: HTTP /act WITHOUT expectedSeq is rejected with 400 missing-expected-seq
      const missingSeq = await fetch(`${base}/api/arena/matches/http-pvp/act`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok0}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: { type: 'EndTurn' }, reason: '缺少 expectedSeq 测试' }),
      });
      expect(missingSeq.status).toBe(400);
      expect(await missingSeq.json()).toMatchObject({ ok: false, code: 'missing-expected-seq' });

      // Seat 1 starts long-poll /wait; Seat 0 ends turn via HTTP /act (with expectedSeq)
      const waitReq = fetch(`${base}/api/arena/matches/http-pvp/wait?timeoutMs=5000&includeState=1`, {
        headers: { authorization: `Bearer ${tok1}` },
      });
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      const actReq = await fetch(`${base}/api/arena/matches/http-pvp/act`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok0}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: { type: 'EndTurn' }, expectedSeq: 0, reason: 'HTTP 结束回合' }),
      });
      expect(actReq.status).toBe(200);

      const waitRes = await waitReq;
      expect(waitRes.status).toBe(200);
      const waitData = await waitRes.json() as { event: string; seatId: number; state?: { match: { isYourTurn: boolean } } };
      expect(waitData.event).toBe('your_turn');
      expect(waitData.seatId).toBe(1);
      expect(waitData.state?.match.isYourTurn).toBe(true);

      // S1: HTTP long-poll /wait for Seat 0 wakes IMMEDIATELY when Seat 1 submits via LOCAL directory API!
      const t0 = Date.now();
      const waitSeat0 = fetch(`${base}/api/arena/matches/http-pvp/wait?timeoutMs=8000&includeState=1`, {
        headers: { authorization: `Bearer ${tok0}` },
      });
      await new Promise<void>(resolve => setTimeout(resolve, 120));
      const localEnd1 = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { token: tok1, expectedSeq: 1, reason: '本地模式结束回合唤醒 HTTP wait' });
      expect(localEnd1.ok).toBe(true);

      const seat0Res = await waitSeat0;
      const elapsed = Date.now() - t0;
      expect(seat0Res.status).toBe(200);
      const seat0Data = await seat0Res.json() as { event: string; seatId: number; activePlayerId: number };
      expect(seat0Data.event).toBe('your_turn');
      expect(seat0Data.seatId).toBe(0);
      expect(seat0Data.activePlayerId).toBe(0);
      expect(elapsed).toBeLessThan(3000);

      // S1: timeoutMs=0 still returns your_turn when it is already your turn
      const zeroWait = await fetch(`${base}/api/arena/matches/http-pvp/wait?timeoutMs=0&includeState=0`, {
        headers: { authorization: `Bearer ${tok0}` },
      });
      expect(await zeroWait.json()).toMatchObject({ ok: true, event: 'your_turn', seatId: 0 });

      // N1 + N2 over HTTP: serverAdminToken pauses/resumes; /wait while paused blocks until resumed and wakes immediately
      const httpPause = await fetch(`${base}/api/arena/matches/http-pvp/pause`, {
        method: 'POST',
        headers: { authorization: `Bearer ${controller.serverAdminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'HTTP 暂停阻塞测试' }),
      });
      expect(httpPause.status).toBe(200);

      const pausedWaitShort = await fetch(`${base}/api/arena/matches/http-pvp/wait?timeoutMs=200&includeState=0`, {
        headers: { authorization: `Bearer ${tok0}` },
      });
      expect(pausedWaitShort.status).toBe(200);
      const pausedWaitJson = await pausedWaitShort.json() as { event: string; status: string; waitedMs: number };
      expect(pausedWaitJson).toMatchObject({ event: 'paused', status: 'paused' });
      expect(pausedWaitJson.waitedMs).toBeGreaterThanOrEqual(150);

      const waitAcrossResume = fetch(`${base}/api/arena/matches/http-pvp/wait?timeoutMs=5000&includeState=0`, {
        headers: { authorization: `Bearer ${tok0}` },
      });
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      const httpResume = await fetch(`${base}/api/arena/matches/http-pvp/resume`, {
        method: 'POST',
        headers: { authorization: `Bearer ${controller.serverAdminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(httpResume.status).toBe(200);
      const resumedWake = await waitAcrossResume;
      expect(resumedWake.status).toBe(200);
      expect(await resumedWake.json()).toMatchObject({ ok: true, event: 'your_turn', status: 'running', seatId: 0 });

      // Verify embedded multiplayer server `/api/rooms` (`server/server.ts`) responds directly
      const roomRes = await fetch(`${base}/api/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ seed: 123, seats: 2 }),
      });
      expect(roomRes.status).toBe(201);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });
});

describe('agent-arena end-to-end scripted fake-agent PvP (HTTP & local), PvE, and CLI', () => {
  test('2-agent HTTP PvP with Bearer tokens and required expectedSeq completes cleanly with replayable save and summary', async () => {
    const dir = path.join(workDir, 'e2e-http-pvp');
    const created = await createMatch(dir, {
      matchId: 'test-http-pvp',
      seed: 42,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 6,
    });
    const { server } = createArenaHttpServer({ rootDir: dir, singleMatchDir: true });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const [bot0, bot1] = await Promise.all([
        runBotLoop({ url: base, matchId: 'test-http-pvp', token: created.tokens.seats[0]!, mode: 'heuristic', seed: 101 }),
        runBotLoop({ url: base, matchId: 'test-http-pvp', token: created.tokens.seats[1]!, mode: 'heuristic', seed: 202 }),
      ]);

      expect(bot0.transport).toBe('http');
      expect(bot1.transport).toBe('http');
      expect(bot0.actionsAccepted).toBeGreaterThan(0);
      expect(bot1.actionsAccepted).toBeGreaterThan(0);
      expect(bot0.actionsRejected).toBe(0);
      expect(bot1.actionsRejected).toBe(0);

      const status = await getMatchStatus(dir);
      expect(status.scope).toBe('full');
      expect(status.meta.status).toBe('finished');

      const verified = await verifyMatchReplay(dir);
      expect(verified.ok).toBe(true);

      const summary = await generateMatchSummary(dir) as MatchSummary;
      expect(summary.mode).toBe('pvp');
      expect(summary.result.winners.length).toBeGreaterThanOrEqual(1);
      expect(summary.curves.rounds.length).toBeGreaterThanOrEqual(6);
      expect(summary.seats).toHaveLength(2);
      for (const seat of summary.seats) {
        expect(seat.acceptedDecisions).toBeGreaterThan(0);
        const lines = (await readFile(path.join(dir, 'decisions', `seat-${seat.seatId}.jsonl`), 'utf8')).trim().split('\n');
        expect(lines.length).toBeGreaterThan(0);
        const first = JSON.parse(lines[0]!) as DecisionLogEntry;
        expect(first.reason.length).toBeGreaterThan(0);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  test('1-agent vs built-in AI local PvE (with seat token) completes cleanly with auto-advanced AI turns and replay verification', async () => {
    const dir = path.join(workDir, 'e2e-pve');
    const created = await createMatch(dir, {
      matchId: 'test-pve-e2e',
      seed: 42,
      seats: parseSeatSpecs('agent:faith,ai:aggressive'),
      gameplayVersion: 29,
      roundCap: 6,
    });

    const bot0 = await runBotLoop({ matchDir: dir, seatId: 0, token: created.tokens.seats[0]!, mode: 'heuristic', seed: 303 });
    expect(bot0.actionsAccepted).toBeGreaterThan(0);

    const status = await getMatchStatus(dir);
    expect(status.meta.status).toBe('finished');
    const verified = await verifyMatchReplay(dir);
    expect(verified.ok).toBe(true);

    const summary = JSON.parse(await readFile(path.join(dir, 'summary.json'), 'utf8')) as MatchSummary;
    expect(summary.mode).toBe('pve');
    expect(summary.seats[0]!.controller).toBe('agent');
    expect(summary.seats[1]!.controller).toBe('ai');
    expect(summary.seats[1]!.acceptedDecisions).toBeGreaterThan(0);

    const timeline = (await readFile(path.join(dir, 'timeline.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l) as TimelineEntry);
    expect(timeline.length).toBeGreaterThanOrEqual(6);
  });

  test('CLI subcommands execute end-to-end with mandatory tokens', async () => {
    const dir = path.join(workDir, 'cli-smoke');
    expect(await runCli(['styles'])).toBe(0);
    expect(await runCli(['create', '--dir', dir, '--seats', 'agent:economy,ai:expansion', '--seed', '9', '--round-cap', '5', '--compact'])).toBe(0);
    const tokens = await readTokens(dir);
    const tok0 = tokens.seats[0]!;
    const adminTok = tokens.adminToken;

    // Missing token rejected while in-progress
    expect(await runCli(['state', '--match', dir, '--seat', '0', '--compact'])).toBe(2);
    expect(await runCli(['status', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['summary', '--match', dir, '--compact'])).toBe(2);

    // Valid tokens succeed
    expect(await runCli(['state', '--match', dir, '--seat', '0', '--token', tok0, '--compact'])).toBe(0);
    expect(await runCli(['map', '--match', dir, '--seat', '0', '--token', tok0])).toBe(0);
    expect(await runCli(['status', '--match', dir, '--token', tok0, '--compact'])).toBe(0);
    expect(await runCli(['status', '--match', dir, '--token', adminTok, '--compact'])).toBe(0);
    expect(await runCli(['act', '--match', dir, '--seat', '0', '--token', tok0, '--action', '{"type":"SetResearch","techId":"berryCultivation"}', '--reason', 'CLI 测试选科技', '--compact'])).toBe(0);
    expect(await runCli(['act', '--match', dir, '--seat', '0', '--token', tok0, '--action', '{bad json', '--compact'])).toBe(2);
    expect(await runCli(['end-turn', '--match', dir, '--seat', '0', '--token', tok0, '--reason', 'CLI 结束回合', '--compact'])).toBe(0);
    expect(await runCli(['pause', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['pause', '--match', dir, '--token', adminTok, '--compact'])).toBe(0);
    expect(await runCli(['resume', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['resume', '--match', dir, '--token', adminTok, '--compact'])).toBe(0);
    expect(await runCli(['settle', '--match', dir, '--compact'])).toBe(2);
    expect(await runCli(['settle', '--match', dir, '--token', adminTok, '--reason', 'CLI 提前结算', '--compact'])).toBe(0);
    expect(await runCli(['verify', '--match', dir, '--compact'])).toBe(0);
    // After finish, summary & status work without token
    expect(await runCli(['summary', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['status', '--match', dir, '--compact'])).toBe(0);
  });
});

describe('agent-arena swarm-r1 fixes (events, championship filter, context, rejection diagnostics, compact view, batch act)', () => {
  test('Swarm Bug 1 & Economy #4: formatEventLine formats UnitRemoved, GoldSettled alerts, WorldStoneEvolution, RivalDuel, and contest events', () => {
    expect(formatEventLine({ type: 'UnitRemoved', playerId: 0, unitId: 81, reason: 'deficitDisbanded' }))
      .toContain('赤字解散');
    expect(formatEventLine({ type: 'GoldSettled', playerId: 0, income: 6, upkeep: 10, refundedUpkeep: 4, goldBefore: 0, goldAfter: 0 }))
      .toContain('赤字结算');
    expect(formatEventLine({ type: 'GoldSettled', playerId: 0, income: 6, upkeep: 10, refundedUpkeep: 0, goldBefore: 8, goldAfter: 4 }))
      .toContain('低金预警');
    expect(formatEventLine({ type: 'GoldSettled', playerId: 0, income: 12, upkeep: 4, refundedUpkeep: 0, goldBefore: 50, goldAfter: 58 }))
      .toBeNull();
    expect(formatEventLine({ type: 'WorldStoneEvolution', playerId: 0, unitId: 12, fromSpeciesId: 'ivysaur', intoSpeciesId: 'venusaur', stoneId: 'leafStone' }))
      .toContain('leafStone');
    expect(formatEventLine({
      type: 'RivalDuel',
      playerId: 1,
      encounter: 1,
      stake: 'spar',
      victory: false,
      unitIds: [8],
      gold: 0,
      pokeBalls: 0,
      research: 0,
      prize: 0,
      battle: {
        seed: 1,
        format: 'relay',
        lineups: { home: ['bulbasaur'], away: ['meowth'] },
        turns: [{
          turn: 1,
          acts: [
            { kind: 'strike', side: 'home', attackerId: 'h0', defenderId: 'a0', typeId: 'grass', effectiveness: 100, damage: 18, roll: 100, hpAfter: 30 },
            { kind: 'strike', side: 'away', attackerId: 'a0', defenderId: 'h0', typeId: 'normal', effectiveness: 100, damage: 98, roll: 100, hpAfter: 1 },
          ],
        }],
        winnerSide: 'away',
      },
    })).toContain('输出 18/承伤 98');
    expect(formatEventLine({ type: 'ContestHallBuilt', playerId: 0, cityId: 1 })).toContain('华丽大赛馆竣工');
    expect(formatEventLine({ type: 'ContestHeld', playerId: 0, appeal: 12, public: true })).toContain('+12');
    expect(formatEventLine({ type: 'ContestSeasonEntered', public: true, playerId: 0, unitId: 7, speciesId: 'bulbasaur' })).toContain('华丽大赛季');
    expect(formatEventLine({ type: 'UnitRecovering', playerId: 0, unitId: 11, cityId: 1, roundsLeft: 2 })).toContain('休养');
  });

  test('Swarm Bug 2: legal-actions filters eliminated civs in atPeaceAll and surfaces blockedByEliminatedWar when core gate is still false', async () => {
    const dir = path.join(workDir, 'swarm-bug2-champ');
    const created = await createMatch(dir, {
      seed: 42,
      seats: parseSeatSpecs('agent:science,agent:economy,ai:expansion'),
      gameplayVersion: 29,
      roundCap: 40,
    });
    const { view, meta } = await getSeatState(dir, 0, { token: created.tokens.seats[0] });
    const save = deserializeSave(await readFile(path.join(dir, 'save.json'), 'utf8'));
    const content = contentFor(save.state.setup);
    const basePoke = view.units.find(u => u.ownerId === 0 && u.kind === 'pokemon');
    if (!basePoke || basePoke.kind !== 'pokemon') throw new Error('Expected own pokemon.');

    // Build 6 own pokemon so team size requirement (6) is satisfied
    const sixPokemon = Array.from({ length: 6 }, (_, i) => ({
      ...basePoke,
      id: 800 + i,
      position: { q: basePoke.position.q + i, r: basePoke.position.r },
    }));
    const makeElimWarView = (coreAtPeace: boolean, civ1War = false): PlayerView => ({
      ...view,
      units: [...view.units.filter(u => u.ownerId !== 0), ...sixPokemon],
      civilizations: view.civilizations.map(c => c.id === 2 ? { ...c, eliminated: true } : c),
      diplomacy: view.diplomacy.map(pair => {
        if ((pair.a === 0 && pair.b === 2) || (pair.a === 2 && pair.b === 0)) return { ...pair, status: 'war' as const };
        if (civ1War && ((pair.a === 0 && pair.b === 1) || (pair.a === 1 && pair.b === 0))) return { ...pair, status: 'war' as const };
        return pair;
      }),
      expansion: {
        ...view.expansion!,
        civilization: {
          ...view.expansion!.civilization,
          planning: {
            ...view.expansion!.civilization.planning,
            atPeaceWithAll: coreAtPeace,
          },
        },
      },
    });

    // 1. Eliminated civ 2 still has war record, core atPeaceWithAll = true (post-core-fix): arena MUST emit RegisterChampionshipTeam!
    const fixedCoreCatalog = buildLegalActions(makeElimWarView(true, false), content);
    expect(fixedCoreCatalog?.global.some(e => e.action.type === 'RegisterChampionshipTeam')).toBe(true);

    // 2. Eliminated civ 2 has war record, unfixed core atPeaceWithAll = false: arena avoids false rejection AND exposes diagnostic flag
    const unfixedView = makeElimWarView(false, false);
    const unfixedCatalog = buildLegalActions(unfixedView, content);
    expect(unfixedCatalog?.global.some(e => e.action.type === 'RegisterChampionshipTeam')).toBe(false);
    const unfixedPacket = buildAgentStatePacket(unfixedView, meta, [], content);
    expect(unfixedPacket.self.victory.routes.championship.blockedByEliminatedWar).toBe(true);
    expect(unfixedPacket.briefing.some(b => b.includes('联盟大会提示'))).toBe(true);

    // 3. Alive civ 1 is at war: NEVER emit RegisterChampionshipTeam even if core flag were true
    const aliveWarCatalog = buildLegalActions(makeElimWarView(true, true), content);
    expect(aliveWarCatalog?.global.some(e => e.action.type === 'RegisterChampionshipTeam')).toBe(false);
  });

  test('Economy #1/#2 & Science Inconvenience 2: contestHall construction, goldBreakdown, charter-idle briefing, and tech/building/gym context', async () => {
    const dir = path.join(workDir, 'swarm-context');
    const created = await createMatch(dir, {
      seed: 42,
      seats: parseSeatSpecs('agent:economy,agent:science'),
      gameplayVersion: 29,
      roundCap: 40,
    });
    const { packet, view, meta } = await getSeatState(dir, 0, { token: created.tokens.seats[0] });
    const save = deserializeSave(await readFile(path.join(dir, 'save.json'), 'utf8'));
    const content = contentFor(save.state.setup);

    // Gold breakdown & charter-idle briefing
    expect(packet.self.goldBreakdown).toEqual({
      income: expect.any(Number),
      upkeep: expect.any(Number),
      netPerRound: packet.self.goldBreakdown.income - packet.self.goldBreakdown.upkeep,
    });
    expect(packet.briefing.some(b => b.includes('待选规章'))).toBe(true);
    expect(packet.self.research.availableTechs.every(t => typeof t.effect === 'string' && t.effect.length > 0)).toBe(true);
    expect(packet.legalActions!.cities[0]!.productionOptions.some(p => typeof p.effect === 'string' && p.effect.length > 0)).toBe(true);

    // Synthetic in-progress ContestHall in City #1 (progress 10/50, city prod 12 -> 6 diverted/turn -> 7 turns left)
    const city0 = view.economy.cities[0]!;
    const buildingView: PlayerView = {
      ...view,
      economy: {
        ...view.economy,
        cities: [{ ...city0, yields: { ...city0.yields, production: 12 } }, ...view.economy.cities.slice(1)],
      },
      expansion: {
        ...view.expansion!,
        contests: {
          ...view.expansion!.contests!,
          own: {
            ...view.expansion!.contests!.own,
            building: { [city0.id]: 10 },
          },
        },
      },
    };
    const buildingPacket = buildAgentStatePacket(buildingView, meta, [], content);
    expect(buildingPacket.ownCities[0]!.contestHall).toEqual({
      status: 'building',
      progress: 10,
      cost: 50,
      prodDivertedPerRound: 6,
      turnsLeft: 7,
    });
    expect(buildingPacket.self.victory.routes.contest?.building).toEqual([
      { cityId: city0.id, progress: 10, cost: 50, turnsLeft: 7 },
    ]);
    expect(buildingPacket.briefing.some(b => b.includes('华丽大赛馆建设中') && b.includes('约7轮'))).toBe(true);
  });

  test('Economy #3: act surfaces specific core rejection codes and schema field diagnostics instead of generic invalid-command', async () => {
    const dir = path.join(workDir, 'swarm-rejection-diag');
    const created = await createMatch(dir, {
      seed: 42,
      seats: parseSeatSpecs('agent:economy,agent:science'),
      gameplayVersion: 29,
      roundCap: 20,
    });
    const tok0 = created.tokens.seats[0]!;
    const { packet } = await getSeatState(dir, 0, { token: tok0 });
    const cityId = packet.ownCities[0]!.id;
    const unitId = packet.ownUnits.find(u => u.kind === 'pokemon')!.id;

    // 1. BuildContestHall without contestArts tech -> hall-tech-locked
    const hallRes = await submitSeatAction(dir, 0, { type: 'BuildContestHall', cityId }, { token: tok0, expectedSeq: 0 });
    expect(hallRes).toMatchObject({ ok: false, code: 'hall-tech-locked' });

    // 2. EnterContest outside season window -> season-closed
    const contestRes = await submitSeatAction(dir, 0, { type: 'EnterContest', unitId }, { token: tok0, expectedSeq: 0 });
    expect(contestRes).toMatchObject({ ok: false, code: 'season-closed' });

    // 3. MakeOffering without shrine -> sanctuary-not-owned
    const offerRes = await submitSeatAction(dir, 0, { type: 'MakeOffering', cityId, resource: 'gold' }, { token: tok0, expectedSeq: 0 });
    expect(offerRes).toMatchObject({ ok: false, code: 'sanctuary-not-owned' });

    // 4. Schema mistake: queue instead of orders -> mentions orders & queue specifically
    const badQueue = await submitSeatAction(dir, 0, { type: 'SetProductionQueue', cityId, queue: [] }, { token: tok0, expectedSeq: 0 });
    expect(badQueue.ok).toBe(false);
    if (!badQueue.ok) {
      expect(badQueue.hint).toContain('orders');
      expect(badQueue.hint).toContain('queue');
    }
  });

  test('Science Inconvenience 1/3 & Economy #3/#5: --compact semantically slims state and --actions-file / HTTP batch validates seq per item', async () => {
    const dir = path.join(workDir, 'swarm-compact-batch');
    const created = await createMatch(dir, {
      matchId: 'compact-batch',
      seed: 42,
      seats: parseSeatSpecs('agent:economy,agent:science'),
      gameplayVersion: 29,
      roundCap: 20,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;

    // 1. Local batch via submitSeatActionBatch: partial failure commits prefix, skips tail, logs specific code
    const { packet: p0 } = await getSeatState(dir, 0, { token: tok0 });
    const city0Id = p0.ownCities[0]!.id;
    const firstProdAction = p0.legalActions!.cities[0]!.productionOptions[0]!.sampleAction;

    const partialRes = await submitSeatActionBatch(dir, 0, [
      { action: { type: 'SetResearch', techId: 'domestication' }, reason: '批量第1步：选驯化' },
      { action: firstProdAction, reason: '批量第2步：排产' },
      { action: { type: 'BuildContestHall', cityId: city0Id }, reason: '批量第3步：故意触发未解锁科技报错' },
      { action: { type: 'EndTurn' }, reason: '批量第4步：应被跳过' },
    ], { token: tok0, expectedSeq: 0, includeState: true, compact: true });

    expect(partialRes.ok).toBe(false);
    expect(partialRes.partial).toBe(true);
    expect(partialRes.accepted).toBe(2);
    expect(partialRes.failedIndex).toBe(2);
    expect(partialRes.skipped).toBe(1);
    expect(partialRes.seq).toBe(2);
    expect(partialRes.results[2]).toMatchObject({ ok: false, code: 'hall-tech-locked', expectedSeq: 2 });

    // 2. Compare full vs compact state now that City #1 has a production queue!
    const { packet: fullPacket } = await getSeatState(dir, 0, { token: tok0, compact: false });
    const { packet: compactPacket } = await getSeatState(dir, 0, { token: tok0, compact: true });
    expect(compactPacket.match.compact).toBe(true);
    expect(fullPacket.legalActions!.cities[0]!.productionOptions.length).toBeGreaterThan(0);
    expect(compactPacket.legalActions!.cities[0]!.productionOptions).toEqual([]);
    expect(compactPacket.legalActions!.cities[0]!.productionOptionsOmitted).toBe(fullPacket.legalActions!.cities[0]!.productionOptions.length);
    for (const u of compactPacket.legalActions!.units) {
      if (u.move) expect(u.move.destinations.length).toBeLessThanOrEqual(4);
    }
    expect(JSON.stringify(compactPacket).length).toBeLessThan(JSON.stringify(fullPacket).length);

    // 3. Per-item expectedSeq mismatch in batch is caught immediately
    const badSeqBatch = await submitSeatActionBatch(dir, 0, [
      { action: { type: 'SetCharter', charterId: 'gymCode' }, expectedSeq: 2, reason: 'ok seq 2' },
      { action: { type: 'EndTurn' }, expectedSeq: 99, reason: 'bad future seq' },
    ], { token: tok0, expectedSeq: 2 });
    expect(badSeqBatch.ok).toBe(false);
    expect(badSeqBatch.accepted).toBe(1);
    expect(badSeqBatch.failedIndex).toBe(1);
    expect(badSeqBatch.results[1]).toMatchObject({ ok: false, code: 'future-command' });
    expect(badSeqBatch.seq).toBe(3);

    // 4. CLI `act --actions-file` succeeds end-to-end
    const actionsFile = path.join(workDir, 'batch-seat0.json');
    await writeFile(actionsFile, JSON.stringify([
      { action: { type: 'EndTurn' }, reason: 'CLI 批量文件结束回合' },
    ]), 'utf8');
    expect(await runCli(['act', '--match', dir, '--seat', '0', '--token', tok0, '--expected-seq', '3', '--actions-file', actionsFile, '--with-state', '--compact'])).toBe(0);

    // 5. HTTP ?compact=1 + HTTP POST /act batch (with required expectedSeq)
    const { server } = createArenaHttpServer({ rootDir: dir, singleMatchDir: true });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const compactStateRes = await fetch(`${base}/api/arena/matches/compact-batch/state?compact=1`, {
        headers: { authorization: `Bearer ${tok1}` },
      });
      expect(compactStateRes.status).toBe(200);
      const compactStateJson = await compactStateRes.json() as { state: { match: { compact?: boolean } } };
      expect(compactStateJson.state.match.compact).toBe(true);

      // Missing expectedSeq rejected with 400
      const noSeqBatch = await fetch(`${base}/api/arena/matches/compact-batch/act`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok1}`, 'content-type': 'application/json' },
        body: JSON.stringify({ actions: [{ type: 'EndTurn' }] }),
      });
      expect(noSeqBatch.status).toBe(400);

      // Valid HTTP batch executes sequentially and returns compact state
      const okHttpBatch = await fetch(`${base}/api/arena/matches/compact-batch/act`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok1}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedSeq: 4,
          actions: [
            { action: { type: 'SetResearch', techId: 'berryCultivation' }, reason: 'HTTP批量1' },
            { action: { type: 'SetCharter', charterId: 'gymCode' }, reason: 'HTTP批量2' },
            { action: { type: 'EndTurn' }, reason: 'HTTP批量3' },
          ],
          includeState: true,
          compact: true,
        }),
      });
      expect(okHttpBatch.status).toBe(200);
      const okHttpJson = await okHttpBatch.json() as { ok: boolean; accepted: number; seq: number; state?: { match: { compact?: boolean } } };
      expect(okHttpJson).toMatchObject({ ok: true, accepted: 3, seq: 7 });
      expect(okHttpJson.state?.match.compact).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }

    // Full deterministic replay check passes across all batched actions
    expect((await verifyMatchReplay(dir)).commandSeq).toBe(7);
  });
});
