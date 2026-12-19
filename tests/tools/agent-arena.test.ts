import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { deserializeSave } from '../../src/app/save.ts';
import { isLeaderId } from '../../src/content/leaders.ts';
import { contentFor, STARTER_IDS } from '../../src/content/units.ts';
import type { Command } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { runBotLoop } from '../../tools/agent-arena/bot.ts';
import { runCli } from '../../tools/agent-arena/cli.ts';
import { createArenaHttpServer } from '../../tools/agent-arena/http-server.ts';
import {
  createMatch,
  generateMatchSummary,
  getMatchStatus,
  getSeatAsciiMap,
  getSeatState,
  pauseMatch,
  resumeMatch,
  settleMatch,
  submitSeatAction,
  verifyMatchReplay,
  waitForTurn,
} from '../../tools/agent-arena/match-store.ts';
import { ARENA_STYLE_IDS, loadAllStyles, parseSeatSpecs } from '../../tools/agent-arena/styles.ts';
import type { DecisionLogEntry, LegalActionCatalog, MatchSummary, TimelineEntry } from '../../tools/agent-arena/types.ts';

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

    const { packet, view } = await getSeatState(dir, 0);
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
    const ascii = await getSeatAsciiMap(dir, 0);
    expect(ascii).toContain('?');
    expect(ascii).toContain('C');
  });

  test('every generated legalAction is accepted by core step() (except intentional fog-hidden city sites)', async () => {
    const dir = path.join(workDir, 'legal-check');
    await createMatch(dir, {
      seed: 108,
      seats: parseSeatSpecs('agent:economy,ai:conservative'),
      gameplayVersion: 29,
      roundCap: 20,
    });

    // Check round 1 and after advancing 4 rounds
    for (let roundStep = 0; roundStep < 4; roundStep++) {
      const { packet } = await getSeatState(dir, 0);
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
      const ended = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { reason: `结束第 ${packet.match.round} 轮` });
      expect(ended.ok).toBe(true);
    }
  });

  test('invalid, malformed, stale, and wrong-seat actions return clear errors without crashing or corrupting state', async () => {
    const dir = path.join(workDir, 'error-check');
    await createMatch(dir, {
      seed: 19,
      seats: parseSeatSpecs('agent:conquest,agent:diplomacy'),
      gameplayVersion: 29,
      roundCap: 20,
    });

    const wrongSeat = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { reason: '抢跑测试' });
    expect(wrongSeat).toMatchObject({ ok: false, code: 'wrong-seat', expectedSeq: 0, activePlayerId: 0 });

    const extraField = await submitSeatAction(dir, 0, { type: 'EndTurn', cheat: true }, { reason: '多余字段测试' });
    expect(extraField).toMatchObject({ ok: false, code: 'invalid-command', expectedSeq: 0 });

    const futureSeq = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { expectedSeq: 99, reason: '超前序号测试' });
    expect(futureSeq).toMatchObject({ ok: false, code: 'future-command', expectedSeq: 0 });

    const unreachable = await submitSeatAction(dir, 0, { type: 'Move', unitId: 99999, to: { q: 0, r: 0 } }, { reason: '不存在单位' });
    expect(unreachable).toMatchObject({ ok: false, code: 'unit-unavailable', expectedSeq: 0 });

    // State must still be intact at seq 0 and accept a valid action
    const okTurn = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { expectedSeq: 0, reason: '正常结束回合' });
    expect(okTurn).toMatchObject({ ok: true, seq: 1, activePlayerId: 1 });

    // Stale seq check on seat 1
    const stale = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { expectedSeq: 0, reason: '过期序号' });
    expect(stale).toMatchObject({ ok: false, code: 'stale-command', expectedSeq: 1 });

    // Rejected attempts are recorded in seat 0's decision log
    const rawLog = await readFile(path.join(dir, 'decisions', 'seat-0.jsonl'), 'utf8');
    const entries = rawLog.trim().split('\n').map(line => JSON.parse(line) as DecisionLogEntry);
    expect(entries.filter(e => !e.ok).length).toBeGreaterThanOrEqual(3);
    expect(entries.filter(e => e.ok).length).toBe(1);
  });
});

describe('agent-arena wait, pause/resume, settlement, and HTTP server', () => {
  test('waitForTurn wakes via fs.watch without busy polling, and pause/resume/settle/verify all work', async () => {
    const dir = path.join(workDir, 'wait-lifecycle');
    await createMatch(dir, {
      seed: 51,
      seats: parseSeatSpecs('agent:conquest,agent:faith'),
      gameplayVersion: 29,
      roundCap: 10,
    });

    // Seat 1 waits while Seat 0 submits EndTurn after 120ms
    const waitPromise = waitForTurn(dir, 1, { timeoutMs: 5000, includeState: true });
    await new Promise<void>(resolve => setTimeout(resolve, 120));
    const end0 = await submitSeatAction(dir, 0, { type: 'EndTurn' }, { reason: '交出第1轮回合' });
    expect(end0.ok).toBe(true);

    const woken = await waitPromise;
    expect(woken.event).toBe('your_turn');
    expect(woken.activePlayerId).toBe(1);
    expect(woken.waitedMs).toBeLessThan(2000);
    expect(woken.state?.match.isYourTurn).toBe(true);

    // Timeout returns cleanly
    const timedOut = await waitForTurn(dir, 0, { timeoutMs: 80, includeState: false });
    expect(timedOut.event).toBe('timeout');

    // Pause wakes waiters and blocks actions
    const pausedWait = waitForTurn(dir, 0, { timeoutMs: 5000, includeState: false });
    await new Promise<void>(resolve => setTimeout(resolve, 80));
    await pauseMatch(dir, '中场暂停复盘');
    const pausedWake = await pausedWait;
    expect(pausedWake.event).toBe('paused');

    const blocked = await submitSeatAction(dir, 1, { type: 'EndTurn' }, { reason: '暂停时提交' });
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

  test('round-cap match can be extended via resumeMatch and late-game legalActions remain valid against core step()', async () => {
    const dir = path.join(workDir, 'extend-and-late-legal');
    await createMatch(dir, {
      seed: 131,
      seats: parseSeatSpecs('agent:science,ai:expansion,ai:aggressive'),
      gameplayVersion: 29,
      roundCap: 15,
    });
    const firstLeg = await runBotLoop({ matchDir: dir, seatId: 0, mode: 'heuristic', seed: 404 });
    expect(firstLeg.finalStatus).toBe('finished');
    const afterFirst = await getMatchStatus(dir);
    expect(afterFirst.meta.settlement?.endedBy).toBe('round_cap');

    // Extend round cap from 15 -> 20 and resume!
    const resumed = await resumeMatch(dir, { extendRoundCap: 20 });
    expect(resumed.meta.status).toBe('running');
    expect(resumed.meta.roundCap).toBe(20);
    expect(resumed.meta.settlement).toBeNull();

    // At round 16 (mid-game with techs, buildings, charters, diplomacy, districts, units), validate every generated legal action!
    const { packet } = await getSeatState(dir, 0);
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
  });

  test('HTTP arena server enforces Bearer tokens, supports long-poll /wait, and mounts server/server.ts /api/rooms', async () => {
    const dir = path.join(workDir, 'http-arena');
    const created = await createMatch(dir, {
      matchId: 'http-pvp',
      seed: 63,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 15,
    });
    const { server } = createArenaHttpServer({ rootDir: dir, singleMatchDir: true });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthorized state call rejected
      const unauth = await fetch(`${base}/api/arena/matches/http-pvp/state`);
      expect(unauth.status).toBe(401);

      // Seat 1 starts long-poll /wait; Seat 0 ends turn via HTTP /act
      const waitReq = fetch(`${base}/api/arena/matches/http-pvp/wait?timeoutMs=5000&includeState=1`, {
        headers: { authorization: `Bearer ${created.tokens.seats[1]}` },
      });
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      const actReq = await fetch(`${base}/api/arena/matches/http-pvp/act`, {
        method: 'POST',
        headers: { authorization: `Bearer ${created.tokens.seats[0]}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: { type: 'EndTurn' }, reason: 'HTTP 结束回合' }),
      });
      expect(actReq.status).toBe(200);

      const waitRes = await waitReq;
      expect(waitRes.status).toBe(200);
      const waitData = await waitRes.json() as { event: string; seatId: number; state?: { match: { isYourTurn: boolean } } };
      expect(waitData.event).toBe('your_turn');
      expect(waitData.seatId).toBe(1);
      expect(waitData.state?.match.isYourTurn).toBe(true);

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

describe('agent-arena end-to-end scripted fake-agent PvP, PvE, and CLI', () => {
  test('2-agent PvP completes cleanly to roundCap with replayable save, decision logs, and summary curves', async () => {
    const dir = path.join(workDir, 'e2e-pvp');
    await createMatch(dir, {
      matchId: 'test-pvp-e2e',
      seed: 42,
      seats: parseSeatSpecs('agent:conquest,agent:science'),
      gameplayVersion: 29,
      roundCap: 6,
    });

    const [bot0, bot1] = await Promise.all([
      runBotLoop({ matchDir: dir, seatId: 0, mode: 'heuristic', seed: 101 }),
      runBotLoop({ matchDir: dir, seatId: 1, mode: 'heuristic', seed: 202 }),
    ]);

    expect(bot0.actionsAccepted).toBeGreaterThan(0);
    expect(bot1.actionsAccepted).toBeGreaterThan(0);
    const { meta } = await getMatchStatus(dir);
    expect(meta.status).toBe('finished');
    expect(meta.settlement?.endedBy ?? (meta.status === 'finished' ? 'core' : null)).toBeTruthy();

    const verified = await verifyMatchReplay(dir);
    expect(verified.ok).toBe(true);

    const summary = await generateMatchSummary(dir);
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
  });

  test('1-agent vs built-in AI PvE completes cleanly with auto-advanced AI turns and replay verification', async () => {
    const dir = path.join(workDir, 'e2e-pve');
    await createMatch(dir, {
      matchId: 'test-pve-e2e',
      seed: 42,
      seats: parseSeatSpecs('agent:faith,ai:aggressive'),
      gameplayVersion: 29,
      roundCap: 6,
    });

    const bot0 = await runBotLoop({ matchDir: dir, seatId: 0, mode: 'heuristic', seed: 303 });
    expect(bot0.actionsAccepted).toBeGreaterThan(0);

    const { meta } = await getMatchStatus(dir);
    expect(meta.status).toBe('finished');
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

  test('CLI subcommands execute end-to-end without error', async () => {
    const dir = path.join(workDir, 'cli-smoke');
    expect(await runCli(['styles'])).toBe(0);
    expect(await runCli(['create', '--dir', dir, '--seats', 'agent:economy,ai:expansion', '--seed', '9', '--round-cap', '5', '--compact'])).toBe(0);
    expect(await runCli(['state', '--match', dir, '--seat', '0', '--compact'])).toBe(0);
    expect(await runCli(['map', '--match', dir, '--seat', '0'])).toBe(0);
    expect(await runCli(['act', '--match', dir, '--seat', '0', '--action', '{"type":"SetResearch","techId":"berryCultivation"}', '--reason', 'CLI 测试选科技', '--compact'])).toBe(0);
    expect(await runCli(['act', '--match', dir, '--seat', '0', '--action', '{bad json', '--compact'])).toBe(2);
    expect(await runCli(['end-turn', '--match', dir, '--seat', '0', '--reason', 'CLI 结束回合', '--compact'])).toBe(0);
    expect(await runCli(['pause', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['resume', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['settle', '--match', dir, '--reason', 'CLI 提前结算', '--compact'])).toBe(0);
    expect(await runCli(['verify', '--match', dir, '--compact'])).toBe(0);
    expect(await runCli(['summary', '--match', dir, '--compact'])).toBe(0);
  });
});
