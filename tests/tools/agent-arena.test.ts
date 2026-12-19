import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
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
  generateMatchSummary,
  getMatchStatus,
  getSeatAsciiMap,
  getSeatState,
  pauseMatch,
  readTokens,
  resumeMatch,
  settleMatch,
  submitSeatAction,
  verifyMatchReplay,
  waitForTurn,
} from '../../tools/agent-arena/match-store.ts';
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
    expect(pvp[0]).toMatchObject({ seatId: 0, controller: 'agent', style: 'conquest', leaderId: 'lance' });
    expect(pvp[1]).toMatchObject({ seatId: 1, controller: 'agent', style: 'science', leaderId: 'oak' });

    const pve = parseSeatSpecs('agent:faith:joy:bulbasaur,ai:aggressive:lance,ai:expansion');
    expect(pve).toHaveLength(3);
    expect(pve[0]).toMatchObject({ controller: 'agent', style: 'faith', leaderId: 'joy', starterId: 'bulbasaur' });
    expect(pve[1]).toMatchObject({ controller: 'ai', personality: 'aggressive', leaderId: 'lance' });
    expect(pve[2]).toMatchObject({ controller: 'ai', personality: 'expansion' });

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

    // Explicit --force succeeds
    expect(await runCli(['create', '--dir', localDir, '--seats', 'agent:faith,agent:economy', '--force', '--compact'])).toBe(0);
    expect(await readFile(path.join(localDir, 'tokens.json'), 'utf8')).not.toBe(origTokensRaw);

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
    const oppSeatEntry = seat0Summary.seats.find(s => s.seatId === 1)!;
    expect(oppSeatEntry).toEqual({
      seatId: 1,
      name: expect.any(String),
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
      await settleMatch(dir, '结束公开测试');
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

    // 2. Dead PID lock on same host is immediately cleaned even when mtime is fresh
    await writeFile(lockPath, JSON.stringify({ pid: 999_999_999, hostname: hostname(), ts: Date.now() }), 'utf8');
    const okRes = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { token: tok0, expectedSeq: 0, lockWaitMs: 1000, reason: '死锁清理测试' });
    expect(okRes).toMatchObject({ ok: true, seq: 1, activePlayerId: 1 });
  });

  test('waitForTurn wakes via fs.watch, handles S7 eliminated event, and pause/resume/settle/verify all work', async () => {
    const dir = path.join(workDir, 'wait-lifecycle');
    const created = await createMatch(dir, {
      seed: 51,
      seats: parseSeatSpecs('agent:conquest,agent:faith'),
      gameplayVersion: 29,
      roundCap: 10,
    });
    const tok0 = created.tokens.seats[0]!;
    const tok1 = created.tokens.seats[1]!;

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

    // S7: If seat 0 is marked eliminated in running match meta, waitForTurn returns 'eliminated' immediately
    const metaPath = path.join(dir, 'match.json');
    const metaBefore = await readFile(metaPath, 'utf8');
    const parsedMeta = JSON.parse(metaBefore) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify({ ...parsedMeta, eliminatedSeatIds: [0] }, null, 2), 'utf8');
    const elimWait = await waitForTurn(dir, 0, { timeoutMs: 2000, token: tok0, includeState: false });
    expect(elimWait.event).toBe('eliminated');
    await writeFile(metaPath, metaBefore, 'utf8');

    // Pause wakes waiters and blocks actions
    const pausedWait = waitForTurn(dir, 0, { timeoutMs: 5000, token: tok0, includeState: false });
    await new Promise<void>(resolve => setTimeout(resolve, 80));
    await pauseMatch(dir, '中场暂停复盘');
    const pausedWake = await pausedWait;
    expect(pausedWake.event).toBe('paused');

    const blocked = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { token: tok1, reason: '暂停时提交' });
    expect(blocked).toMatchObject({ ok: false, code: 'match-paused' });

    // Resume replays and verifies save.json cleanly
    const resumed = await resumeMatch(dir);
    expect(resumed.meta.status).toBe('running');
    expect(resumed.verifiedCommands).toBe(1);

    // Manual early settlement
    const settled = await settleMatch(dir, '测试提前计分结算');
    expect(settled.meta.status).toBe('finished');
    expect(settled.meta.settlement?.endedBy).toBe('manual_settle');
    expect(settled.summary.result.winners.length).toBeGreaterThanOrEqual(1);

    // Full deterministic replay check still passes
    const verified = await verifyMatchReplay(dir);
    expect(verified).toMatchObject({ ok: true, commandSeq: 1 });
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
    const resumed = await resumeMatch(dir, { extendRoundCap: 15 });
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
    const { server } = createArenaHttpServer({ rootDir: dir, singleMatchDir: true });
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
    expect(await runCli(['pause', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['resume', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['settle', '--match', dir, '--reason', 'CLI 提前结算', '--compact'])).toBe(0);
    expect(await runCli(['verify', '--match', dir, '--compact'])).toBe(0);
    // After finish, summary & status work without token
    expect(await runCli(['summary', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['status', '--match', dir, '--compact'])).toBe(0);
  });
});
