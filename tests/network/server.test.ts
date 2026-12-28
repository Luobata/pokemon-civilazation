import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect as socketConnect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createNetworkServer, createNodeServer, projectRoomEvents } from '../../server/server.ts';
import type { CommandAccepted, CommandResponse, JoinResponse, RoomCreateResponse, StateResponse } from '../../src/network/contract.ts';
import type { SaveFile } from '../../src/app/save.ts';
import type { Command, EventPayload, GameState } from '../../src/core/model.ts';
import { contentFor } from '../../src/content/units.ts';
import { indexToHex } from '../../src/core/hex.ts';

let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'pokemon-network-'));
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function post(server: ReturnType<typeof createNetworkServer>, url: string, body: unknown, token?: string): Promise<Response> {
  return server.handle(new Request(`http://local.test${url}`, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}`, 'content-type': 'application/json' } : { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}
async function get(server: ReturnType<typeof createNetworkServer>, url: string, token?: string): Promise<Response> {
  return server.handle(new Request(`http://local.test${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }));
}
async function payload(response: Response): Promise<Record<string, unknown>> {
  return JSON.parse(await response.text()) as Record<string, unknown>;
}

describe('authoritative local multiplayer rooms', () => {
  test('room eras and per-seat leaders survive join, refresh, save and load', async () => {
    const server = createNetworkServer({ persistenceDirectory: directory });
    for (const eraProgression of ['simple-v1', 'full-v1'] as const) {
      const created = await payload(await post(server, '/api/rooms', {
        seed: 23456, seats: 2, eraProgression, leaderIds: ['joy', 'lance'],
      })) as unknown as RoomCreateResponse;
      const joined = await payload(await post(server, `/api/rooms/${created.roomId}/join`, {
        seatId: 0, joinToken: created.seats[0].joinToken,
      })) as unknown as JoinResponse;
      expect(joined.view.eraProgression).toBe(eraProgression);
      expect(joined.view.gameplayVersion).toBe(30);
      expect(joined.view.economy.player.leaderId).toBe('joy');
      expect((await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
      expect((await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, joined.seatToken)).status).toBe(200);
      expect((await post(server, `/api/rooms/${created.roomId}/owner/load`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
      const refreshed = await payload(await get(server, `/api/rooms/${created.roomId}/state`, joined.seatToken)) as unknown as StateResponse;
      expect(refreshed.view).toMatchObject({ eraProgression, gameplayVersion: 30, commandSeq: 0, economy: { player: { leaderId: 'joy' } } });
      const exported = await payload(await post(server, `/api/rooms/${created.roomId}/owner/export`, {}, created.ownerToken)) as unknown as SaveFile;
      expect(exported.state.setup).toMatchObject({ eraProgression, gameplayVersion: 30, roundLimit: 100 });
      expect(exported.log.setup.gameplayVersion).toBe(30);
      expect(exported.state.setup.players.map(player => player.leaderId)).toEqual(['joy', 'lance']);
    }
    for (const bad of [{ eraProgression: 'unknown' }, { leaderIds: ['joy'] }, { leaderIds: ['joy', 'unknown'] }]) {
      expect((await post(server, '/api/rooms', { seed: 23456, seats: 2, ...bad })).status).toBe(400);
    }
  });

  test('default rooms derive content from their gameplay setup and match client contentForView', async () => {
    const server = createNetworkServer({ persistenceDirectory: directory });
    const created = await payload(await post(server, '/api/rooms', { seed: 12345, seats: 2 })) as unknown as RoomCreateResponse;
    const joined = await payload(await post(server, `/api/rooms/${created.roomId}/join`, {
      seatId: 0, joinToken: created.seats[0].joinToken,
    })) as unknown as JoinResponse;
    expect(joined.view.map.features).toBeDefined();
    expect(joined.view.economy.player.research.tree).toBe(true);
    expect(Object.keys(joined.view.economy.player.research.progressByTech).length).toBe(30);
    const research = await post(server, `/api/rooms/${created.roomId}/commands`, {
      expectedSeq: 0, action: { type: 'SetResearch', techId: 'seafaring' },
    }, joined.seatToken);
    expect(research.status).toBe(200);
    expect(await payload(research)).toMatchObject({ ok: true, seq: 1 });
    expect((await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
    expect((await post(server, `/api/rooms/${created.roomId}/owner/load`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
  });

  test('explicit v30 rooms preserve their district envelope through save/export/load and reject legacy versions', async () => {
    const server = createNetworkServer({ persistenceDirectory: directory });
    expect((await post(server, '/api/rooms', { seed: 31, seats: 2, gameplayVersion: 10 })).status).toBe(400);
    const created = await payload(await post(server, '/api/rooms', { seed: 31, seats: 2, gameplayVersion: 30 })) as unknown as RoomCreateResponse;
    const joined = await payload(await post(server, `/api/rooms/${created.roomId}/join`, {
      seatId: 0, joinToken: created.seats[0].joinToken,
    })) as unknown as JoinResponse;
    expect(joined.view.gameplayVersion).toBe(30);
    expect(joined.view.expansion?.districts).toEqual({ tiles: [], projects: [], constructionSites: [] });
    expect((await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
    expect((await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, joined.seatToken)).status).toBe(200);
    expect((await post(server, `/api/rooms/${created.roomId}/owner/load`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
    const exported = await payload(await post(server, `/api/rooms/${created.roomId}/owner/export`, {}, created.ownerToken)) as unknown as SaveFile;
    expect(exported).toMatchObject({ schemaVersion: 22, rulesVersion: 'pace-v27', state: { commandSeq: 0 }, log: { schemaVersion: 22, rulesVersion: 'pace-v27' } });
    const slot = path.join(directory, `${created.roomId}-slot-1.json`);
    for (const part of ['state', 'log'] as const) {
      const obsolete = JSON.parse(JSON.stringify(exported));
      obsolete[part].setup.gameplayVersion = 29;
      await writeFile(slot, JSON.stringify(obsolete));
      const result = await post(server, `/api/rooms/${created.roomId}/owner/load`, { slot: 'slot-1' }, created.ownerToken);
      expect(result.status).toBe(400);
      expect(await payload(result)).toMatchObject({ code: 'save-invalid', reason: expect.stringContaining('仅支持 v30 存档') });
      expect(await payload(await post(server, `/api/rooms/${created.roomId}/owner/export`, {}, created.ownerToken))).toEqual(exported);
    }
  });

  test('two clients authenticate, reject wrong seat and stale sequence, and receive only PlayerView', async () => {
    const server = createNetworkServer({ persistenceDirectory: null, now: () => 1700000000000 });
    const createdResponse = await post(server, '/api/rooms', { seed: 12345, seats: 2, ownerName: 'host' });
    expect(createdResponse.status).toBe(201);
    const created = await payload(createdResponse) as unknown as RoomCreateResponse;
    expect(created.ownerToken).toHaveLength(64);
    expect(created.seats).toHaveLength(2);
    expect(created.seats.map(seat => seat.joinToken)).toEqual(expect.arrayContaining([expect.any(String)]));

    const wrongJoin = await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 1, name: 'thief', joinToken: created.seats[0].joinToken });
    expect(wrongJoin.status).toBe(401);
    const first = await payload(await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 0, name: 'host', joinToken: created.seats[0].joinToken })) as unknown as JoinResponse;
    const second = await payload(await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 1, name: 'guest', joinToken: created.seats[1].joinToken })) as unknown as JoinResponse;
    expect(first.seatToken).not.toBe(second.seatToken);
    const replayJoin = await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 1, joinToken: created.seats[1].joinToken });
    expect(replayJoin.status).toBe(409);

    const wrongSeat = await payload(await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, second.seatToken)) as unknown as CommandResponse;
    expect(wrongSeat).toMatchObject({ ok: false, code: 'wrong-seat' });
    expect(wrongSeat.view.playerId).toBe(1);

    const accepted = await payload(await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, first.seatToken)) as unknown as CommandResponse;
    expect(accepted).toMatchObject({ ok: true, seq: 1 });
    expect((accepted.view as { activePlayerId: number }).activePlayerId).toBe(1);

    const stale = await payload(await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, second.seatToken)) as unknown as CommandResponse;
    expect(stale).toMatchObject({ ok: false, code: 'stale-command' });
    const future = await payload(await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 2, action: { type: 'EndTurn' } }, second.seatToken)) as unknown as CommandResponse;
    expect(future).toMatchObject({ ok: false, code: 'future-command' });

    const state = await payload(await get(server, `/api/rooms/${created.roomId}/state?seq=1`, second.seatToken)) as unknown as StateResponse;
    expect(state).toMatchObject({ seq: 1, you: 1, serverTime: 1700000000000 });
    const exported = await state.view;
    expect(JSON.stringify(Object.keys(exported).sort())).not.toContain('rng');
    expect(exported).toEqual(expect.objectContaining({ playerId: 1, commandSeq: 1 }));
    expect(JSON.stringify(state)).not.toContain('"schemaVersion"');
    expect(JSON.stringify(state)).not.toContain('"rng"');
    expect(JSON.stringify(state)).not.toContain('"nextEntityId"');

    const malformed = await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 1, action: { type: 'Move', unitId: 1, to: { q: 0, r: 0 }, extra: true } }, second.seatToken);
    expect(malformed.status).toBe(400);
  });


  test('rejects malformed transport bodies and expires only idle rooms', async () => {
    let now = 1700000000000;
    const server = createNetworkServer({ persistenceDirectory: null, now: () => now, roomTtlMs: 10_000 });
    const malformed = await server.handle(new Request('http://local.test/api/rooms', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
    }));
    expect(malformed.status).toBe(400);
    expect(await payload(malformed)).toMatchObject({ code: 'invalid-body' });

    const created = await payload(await post(server, '/api/rooms', { seed: 999, seats: 2 })) as unknown as RoomCreateResponse;
    now += 9_999;
    const stillActive = await post(server, `/api/rooms/${created.roomId}/join`, {
      seatId: 0, joinToken: created.seats[0].joinToken, name: 'host',
    });
    expect(stillActive.status).toBe(200);
    now += 10_001;
    const expired = await post(server, `/api/rooms/${created.roomId}/join`, {
      seatId: 1, joinToken: created.seats[1].joinToken, name: 'late',
    });
    expect(expired.status).toBe(404);
    const replacement = await payload(await post(server, '/api/rooms', { seed: 1000, seats: 2 })) as unknown as RoomCreateResponse;
    expect(replacement.roomId).not.toBe(created.roomId);
  });

  test('the real Node adapter bounds streamed request bodies', async () => {
    const server = createNodeServer({ persistenceDirectory: null });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    try {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpRequest({
          hostname: '127.0.0.1',
          port: address.port,
          path: '/api/rooms',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024 + 1) },
        }, outgoing => {
          let body = '';
          outgoing.on('data', chunk => { body += chunk; });
          outgoing.on('end', () => resolve({ status: outgoing.statusCode ?? 0, body }));
        });
        request.on('error', reject);
        request.end(Buffer.alloc(1024 * 1024 + 1, 0x78));
      });
      expect(response.status).toBe(413);
      expect(JSON.parse(response.body)).toMatchObject({ code: 'invalid-body-size' });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  test('the real Node adapter supports no-body owner export and room status', async () => {
    const server = createNodeServer({ persistenceDirectory: null });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const requestJson = (path: string, method: string, body: unknown, token?: string) => new Promise<unknown>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = httpRequest({
        hostname: '127.0.0.1', port: address.port, path, method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : { 'content-length': '0' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      }, outgoing => {
        let text = '';
        outgoing.on('data', chunk => { text += chunk; });
        outgoing.on('end', () => resolve(JSON.parse(text) as unknown));
      });
      request.on('error', reject);
      request.end(payload);
    });
    try {
      const created = await requestJson('/api/rooms', 'POST', { seed: 2468, seats: 2 }) as unknown as { roomId: string; ownerToken: string; seats: { seatId: number; joinToken: string }[] };
      await requestJson(`/api/rooms/${created.roomId}/join`, 'POST', { seatId: 0, joinToken: created.seats[0].joinToken, name: 'host' });
      const room = await requestJson(`/api/rooms/${created.roomId}/owner/room`, 'GET', undefined, created.ownerToken) as unknown as { seats: { seatId: number; joined: boolean; joinToken: string | null }[] };
      expect(room.seats).toEqual([
        expect.objectContaining({ seatId: 0, joined: true, joinToken: null }),
        expect.objectContaining({ seatId: 1, joined: false, joinToken: expect.any(String) }),
      ]);
      const exported = await requestJson(`/api/rooms/${created.roomId}/owner/export`, 'POST', undefined, created.ownerToken) as unknown as { formatVersion: number };
      expect(exported.formatVersion).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  test('the real Node adapter bounds malformed request-target failures', async () => {
    const server = createNodeServer({ persistenceDirectory: null });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    try {
      const response = await new Promise<string>((resolve, reject) => {
        const socket = socketConnect({ host: '127.0.0.1', port: address.port }, () => {
          socket.end('GET http://[::1 HTTP/1.1\r\nHost: ignored\r\nConnection: close\r\n\r\n');
        });
        let text = '';
        socket.on('data', chunk => { text += chunk; });
        socket.on('end', () => resolve(text));
        socket.on('error', reject);
      });
      expect(response).toMatch(/^HTTP\/1\.1 400 /u);
      expect(response).toContain('"code":"invalid-request"');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  test('the persisted-room bound survives restarts and removes whole room groups only', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pokemon-network-bound-'));
    const createRooms = async (server: ReturnType<typeof createNetworkServer>, count: number) => {
      const rooms: { roomId: string; ownerToken: string }[] = [];
      for (let index = 0; index < count; index++) {
        const created = await payload(await post(server, '/api/rooms', { seed: 20_000 + index, seats: 2 })) as unknown as RoomCreateResponse;
        rooms.push({ roomId: created.roomId, ownerToken: created.ownerToken });
        for (const slot of ['slot-1', 'slot-2']) {
          const saved = await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot }, created.ownerToken);
          expect(saved.status).toBe(200);
        }
      }
      return rooms;
    };
    try {
      const first = createNetworkServer({ persistenceDirectory: directory });
      const oldRooms = await createRooms(first, 20);
      const ancient = oldRooms[0], retained = oldRooms[19];
      for (const room of oldRooms) {
        for (const slot of ['slot-1', 'slot-2']) await utimes(path.join(directory, `${room.roomId}-${slot}.json`), new Date(1000), new Date(1000));
      }
      for (const slot of ['slot-1', 'slot-2']) await utimes(path.join(directory, `${ancient.roomId}-${slot}.json`), new Date(500), new Date(500));
      for (const slot of ['slot-1', 'slot-2']) await utimes(path.join(directory, `${retained.roomId}-${slot}.json`), new Date(2000), new Date(2000));
      await writeFile(path.join(directory, 'unrelated.json'), '{}', 'utf8');
      await writeFile(path.join(directory, 'not-a-room-slot-1.json'), '{}', 'utf8');

      // A fresh server proves the bound is reconstructed from disk, not memory.
      const restarted = createNetworkServer({ persistenceDirectory: directory });
      const incoming = await createRooms(restarted, 1);
      const names = await readdir(directory);
      expect(names.filter(name => name.startsWith(`${ancient.roomId}-slot-`))).toEqual([]);
      for (const room of [...oldRooms.slice(1), ...incoming]) {
        expect(names.filter(name => name.startsWith(`${room.roomId}-slot-`))).toEqual([`${room.roomId}-slot-1.json`, `${room.roomId}-slot-2.json`].sort());
      }
      expect(names).toContain('unrelated.json');
      expect(names).toContain('not-a-room-slot-1.json');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('a disk-backed load and a concurrent seat command resolve in room order', async () => {
    const server = createNetworkServer({ persistenceDirectory: directory });
    const created = await payload(await post(server, '/api/rooms', { seed: 555, seats: 2 })) as unknown as RoomCreateResponse;
    const host = await payload(await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 0, joinToken: created.seats[0].joinToken })) as unknown as JoinResponse;
    expect((await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot: 'slot-1' }, created.ownerToken)).status).toBe(200);
    const [loaded, commanded] = await Promise.all([
      post(server, `/api/rooms/${created.roomId}/owner/load`, { slot: 'slot-1' }, created.ownerToken),
      post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, host.seatToken),
    ]);
    expect(loaded.status).toBe(200);
    expect(await payload(commanded)).toMatchObject({ ok: true, seq: 1 });
    const final = await payload(await get(server, `/api/rooms/${created.roomId}/state`, host.seatToken)) as unknown as StateResponse;
    expect(final.seq).toBe(1);
    expect(final.view.activePlayerId).toBe(1);
    const exported = await payload(await post(server, `/api/rooms/${created.roomId}/owner/export`, {}, created.ownerToken)) as unknown as SaveFile;
    expect(exported.log.commands).toHaveLength(1);
    expect(exported.state.commandSeq).toBe(1);
  });

  test('owner-only persistence is bounded, validates replay, and remains room-scoped', async () => {
    const ticks = [1700000000000];
    const server = createNetworkServer({ persistenceDirectory: directory, now: () => ticks.at(-1)! });
    const created = await payload(await post(server, '/api/rooms', { seed: 54321, seats: 2 })) as unknown as RoomCreateResponse;
    const host = await payload(await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 0, joinToken: created.seats[0].joinToken })) as unknown as JoinResponse;
    await post(server, `/api/rooms/${created.roomId}/join`, { seatId: 1, joinToken: created.seats[1].joinToken });
    const accepted = await payload(await post(server, `/api/rooms/${created.roomId}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' } }, host.seatToken)) as unknown as CommandResponse;
    expect(accepted.ok).toBe(true);

    const forbidden = await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot: 'slot-1' }, host.seatToken);
    expect(forbidden.status).toBe(401);
    const saved = await payload(await post(server, `/api/rooms/${created.roomId}/owner/save`, { slot: 'slot-1' }, created.ownerToken));
    expect(saved).toMatchObject({ slot: 'slot-1', commandSeq: 1 });

    const file = path.join(directory, `${created.roomId}-slot-1.json`);
    expect((await stat(file)).size).toBeGreaterThan(1000);
    const disk = JSON.parse(await readFile(file, 'utf8')) as SaveFile;
    expect(disk.state.commandSeq).toBe(1);
    // Tampering with either state or command history must make owner load fail.
    disk.state.round = 99;
    await writeFile(file, JSON.stringify(disk), 'utf8');
    const invalid = await post(server, `/api/rooms/${created.roomId}/owner/load`, { slot: 'slot-1' }, created.ownerToken);
    expect(invalid.status).toBe(400);

    // The endpoint returns projected state to ordinary clients even after export.
    const state = await payload(await get(server, `/api/rooms/${created.roomId}/state`, host.seatToken)) as unknown as StateResponse;
    expect(state.view.round).toBe(1);
  });
});

async function eventRoom(seats = 2) {
  const server = createNetworkServer({ persistenceDirectory: directory });
  const created: RoomCreateResponse = await (await post(server, '/api/rooms', { seed: 1, seats })).json();
  const url = `/api/rooms/${created.roomId}`;
  const players: JoinResponse[] = [];
  for (const { seatId, joinToken } of created.seats) {
    players.push(await (await post(server, `${url}/join`, { seatId, joinToken })).json());
  }
  let seq = 0;
  const send = async (seat: number, action: Command['action']): Promise<CommandAccepted> => {
    const response = await post(server, `${url}/commands`, { expectedSeq: seq, action }, players[seat].seatToken);
    const result = await response.json();
    expect(result).toMatchObject({ ok: true, seq: ++seq });
    return result;
  };
  const state = async (seat: number, query = ''): Promise<StateResponse> =>
    (await get(server, `${url}/state${query}`, players[seat].seatToken)).json();
  const owner = (action: string, slot = 'slot-1') => post(server, `${url}/owner/${action}`, { slot }, created.ownerToken);
  return { server, url, players, send, state, owner };
}

async function projectionFixture() {
  const { owner, players } = await eventRoom(3);
  const before: GameState = (await (await owner('export')).json()).state;
  const after = structuredClone(before);
  after.commandSeq++;
  const content = contentFor(before.setup);
  const project = (seat: number, payloads: EventPayload[]) => projectRoomEvents(before, after,
    payloads.map((payload, index) => ({ payload, index, seq: after.commandSeq })), seat, content).map(e => e.payload);
  return { before, after, players, project };
}

describe('seat-scoped command history', () => {
  test.each([2, 3])('%i seats retain war, peace proposal and refund across a single polling interval', async seats => {
    const { send, state } = await eventRoom(seats);
    const declaration = await send(0, { type: 'DeclareWar', targetPlayerId: 1 });
    expect(declaration).toMatchObject({ roomEpoch: 1, events: [{ seq: 1, index: 0, payload: { type: 'DiplomacyChanged', relation: { status: 'war' } } }] });
    for (let i = 0; i < seats * 5; i++) await send(i % seats, { type: 'EndTurn' });
    const offer = await send(0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 17 } });
    await send(0, { type: 'EndTurn' });
    const rejection = await send(1, { type: 'RespondPeace', targetPlayerId: 0, accept: false });
    expect(rejection.events.map(e => e.payload.type)).toEqual(['DiplomacyChanged']);
    const payer = await state(0, '?seq=0&epoch=1');
    expect(payer.events.map(step => step.seq)).toEqual(Array.from({ length: rejection.seq }, (_, i) => i + 1));
    expect(payer.events.at(-1)?.events.map(e => e.payload)).toEqual([
      expect.objectContaining({ type: 'DiplomacyChanged', relation: expect.objectContaining({ proposal: null }) }),
      { type: 'ReparationsRefunded', playerId: 0, gold: 17 },
    ]);
    const recipient = await state(1, '?seq=0');
    expect(recipient.view.diplomacy[0].proposal).toBeNull();
    expect(recipient.events[offer.seq - 1].events[0].payload).toMatchObject({
      type: 'DiplomacyChanged', relation: { proposal: { reparations: { gold: 17, escrowed: true } } },
    });
    expect(recipient.events.at(-1)?.events).toEqual(rejection.events);
    if (seats === 3) {
      const observer = await state(2, '?seq=0&epoch=1');
      const diplomatic = observer.events.flatMap(step => step.events).map(e => e.payload)
        .filter(e => ['DiplomacyChanged', 'ReparationsRefunded', 'ReparationsPaid'].includes(e.type));
      expect(diplomatic).toEqual([{ type: 'DiplomacyChanged', relation: observer.view.diplomacy[0] }]);
      expect(observer.events[offer.seq - 1].events).toEqual([]);
      expect(observer.events.at(-1)?.events).toEqual([]);
      expect(observer.view.diplomacy[0]).toMatchObject({ proposal: null, rejectedAtRound: {}, citiesLostSinceWar: {} });
    }
  });

  test('accepted peace is public while the offer and payment details stay bilateral', async () => {
    const { send, state } = await eventRoom(3);
    await send(0, { type: 'DeclareWar', targetPlayerId: 1 });
    for (let i = 0; i < 15; i++) await send(i % 3, { type: 'EndTurn' });
    await send(0, { type: 'MakePeace', targetPlayerId: 1, reparations: { payerId: 0, gold: 19 } });
    await send(0, { type: 'EndTurn' });
    const accepted = await send(1, { type: 'RespondPeace', targetPlayerId: 0, accept: true });
    expect(accepted.events.at(-1)?.payload).toMatchObject({ type: 'ReparationsPaid', gold: 19 });
    const observer = await state(2, '?seq=0');
    const notices = observer.events.flatMap(s => s.events).map(e => e.payload)
      .filter(e => e.type === 'DiplomacyChanged' || e.type === 'ReparationsPaid');
    expect(notices).toMatchObject([{ relation: { status: 'war' } }, { relation: { status: 'peace', proposal: null, citiesLostSinceWar: {} } }]);
  });

  test('a real move and battle are invisible to a third seat outside the fog boundary', async () => {
    const { send, state } = await eventRoom(3);
    const move = await send(0, { type: 'Move', unitId: 7, to: { q: 5, r: 9 } });
    const hit = await send(0, { type: 'Attack', unitId: 7, target: { kind: 'unit', id: 12 } });
    expect(move.events[0].payload.type).toBe('Moved');
    expect(hit.events[0].payload).toMatchObject({ type: 'BattleResolved', damage: 13 });
    expect((await state(0, '?seq=0')).events).toEqual([{ seq: 1, events: move.events }, { seq: 2, events: hit.events }]);
    // Initial exploration can also settle the observer's *own* research on this step.
    const observer = await state(2, '?seq=0');
    expect(observer.events.flatMap(s => s.events)).toMatchObject([
      { index: 0, payload: { type: 'WorldPokedexUpdated', playerId: 2 } },
      { index: 1, payload: { type: 'ResearchTaskCompleted', playerId: 2 } },
    ]);
    expect(observer.events[1]).toEqual({ seq: 2, events: [] });
  });

  test('lost sight, partial paths, private milestones and public notices use event-time permissions', async () => {
    const { before, after, players, project } = await projectionFixture();
    const [a, b] = players[2].view.visibleTileIds.map(id => indexToHex(id, before.map));
    const hidden = before.cities[1].position;
    const battle: Extract<EventPayload, { type: 'BattleResolved' }> = { type: 'BattleResolved', attackerId: 7, target: { kind: 'unit', id: 8 }, positions: [hidden, before.cities[3].position],
      damage: 21, counterDamage: 3, capturedCity: false, knockedDownUnitIds: [8] };
    delete after.units[8];
    const payloads: EventPayload[] = [
      { type: 'Moved', unitId: 7, path: [a, hidden, b] },
      battle,
      { ...battle, positions: [a, b], knockedDownUnitIds: [] },
      { type: 'Captured', playerId: 0, unitId: 7, targetUnitId: 12, success: true, probability: 1 },
      { type: 'Evolved', playerId: 0, unitId: 7, speciesId: 'ivysaur' },
      { type: 'WorldStoneEvolution', playerId: 0, unitId: 7, fromSpeciesId: 'pikachu', intoSpeciesId: 'raichu', stoneId: 'thunderStone' },
      { type: 'EliteFourChallenged', public: true, playerId: 0, victory: true, reached: 4, battles: [] },
      { type: 'AllianceChanged', public: false, playerIds: [0, 1], status: 'rejected' },
      { type: 'AllianceChanged', public: true, playerIds: [0, 1], status: 'active' },
      { type: 'CivilizationEliminated', eliminatedPlayerId: 1 },
      { type: 'GymChallenged', public: true, playerId: 0, gymId: 1, victory: true, badges: 1,
        teamPower: 12, leaderPower: 10, battle: { seed: 1, rounds: [], winnerSide: 'challenger' } },
      { type: 'LegendClueFound', playerId: 0, legendId: 'mew' },
      { type: 'LegendWonderCompleted', playerId: 0, public: true, legendId: 'mew' },
      { type: 'VictoryWatchAlarm', playerId: 0, public: true, route: 'pokedex', percent: 90 },
    ];
    expect(project(2, payloads)).toEqual([
      { type: 'Moved', unitId: 7, path: [a] }, { type: 'Moved', unitId: 7, path: [b] },
      payloads[2], payloads[8], payloads[9], ...payloads.slice(12),
    ]);
    expect(project(1, payloads)).toContainEqual(battle);
    expect(project(0, payloads)).toEqual(payloads);
  });

  test('era changes and their score, age and dedication ledger are private to the advancing seat', async () => {
    const { project } = await projectionFixture();
    const era: EventPayload = { type: 'EraAgeBegan', playerId: 0, eraIndex: 1, age: 'golden',
      previousScore: 8, previousRounds: 5, heroic: true, dedicationPicks: 2 };
    expect(project(0, [era])).toEqual([era]);
    expect(project(1, [era])).toEqual([]);
    expect(project(2, [era])).toEqual([]);
  });

  test.each([1, null])('fogged capture reveals only an actual loss, previous owner %s', async previousOwnerId => {
    const { before, after, players, project } = await projectionFixture();
    expect(players[2].view.cities.some(city => city.id === 3)).toBe(false);
    before.cities[3].ownerId = previousOwnerId;
    after.cities[3].ownerId = 0;
    const capture: EventPayload = { type: 'BattleResolved', attackerId: 7, target: { kind: 'city', id: 3 },
      positions: [before.units[7].position!, before.cities[3].position], damage: 21, counterDamage: 0,
      capturedCity: true, knockedDownUnitIds: [] };
    expect(project(0, [capture])).toEqual([capture]);
    if (previousOwnerId !== null) expect(project(previousOwnerId, [capture])).toEqual([capture]);
    expect(project(2, [capture])).toStrictEqual(previousOwnerId === null ? [] : [{ type: 'CityLost', previousOwnerId }]);
  });

  test('a fogged defection gives the former owner details and others only a loss notice', async () => {
    const { before, after, project } = await projectionFixture();
    after.cities[3].ownerId = null;
    const defection: EventPayload = { type: 'CityDefected', public: true, playerId: 1, cityId: 3, position: before.cities[3].position };
    expect(project(1, [defection])).toEqual([defection]);
    expect(project(2, [defection])).toStrictEqual([{ type: 'CityLost', previousOwnerId: 1 }]);
  });

  test('a visible unit reveals transformations but never another seat’s primed Z-Move', async () => {
    const { after, project } = await projectionFixture();
    const primed: EventPayload = { type: 'EraAbilityUsed', public: true, playerId: 0, unitId: 7, ability: 'zMove' };
    const transformations: EventPayload[] = [
      { ...primed, ability: 'mega' }, { ...primed, ability: 'dynamax' }, { ...primed, ability: 'tera' },
      { type: 'RaidDynamaxed', public: true, playerId: 0, unitId: 7, untilRound: 8 },
    ];
    const abilities = [primed, ...transformations];
    expect(project(2, abilities)).toEqual([]);
    after.units[7].position = after.cities[5].position;
    expect(project(0, abilities)).toEqual(abilities);
    expect(project(2, abilities)).toEqual(transformations);
  });

  test('a visible rival strike only alerts its target, unlike a world rampage', async () => {
    const { after, project } = await projectionFixture();
    after.units[9].position = after.cities[3].position;
    const strike = { cityId: 3, unitId: 12, position: after.cities[3].position, damage: 5, cityHpBefore: 80, cityHpAfter: 75 };
    const rival: EventPayload = { type: 'RivalStruckCity', playerId: 1, ...strike };
    const rampage: EventPayload = { type: 'WorldRampageStruckCity', ...strike };
    expect(project(1, [rival, rampage])).toEqual([rival, rampage]);
    expect(project(2, [rival, rampage])).toEqual([rampage]);
  });

  test('loads invalidate a same-sequence branch, clear history and reject old epoch commands', async () => {
    const { server, url, players, send, state, owner } = await eventRoom();
    expect(players.map(p => p.roomEpoch)).toEqual([1, 1]);
    await send(0, { type: 'SetResearch', techId: 'seafaring' });
    expect((await owner('save')).status).toBe(200);
    expect((await owner('load', 'slot-2')).status).toBe(404);
    expect((await state(0, '?seq=0')).roomEpoch).toBe(1);
    expect(await (await owner('load')).json()).toMatchObject({ seq: 1, roomEpoch: 2 });
    const stale = await post(server, `${url}/commands`, { expectedSeq: 1, expectedEpoch: 1, action: { type: 'EndTurn' } }, players[0].seatToken);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale-epoch' });
    await send(0, { type: 'DeclareWar', targetPlayerId: 1 });
    expect(await state(1, '?seq=1&epoch=1')).toMatchObject({ roomEpoch: 2, seq: 2, events: [], eventsTruncated: true });
    expect(await state(1, '?seq=0&epoch=2')).toMatchObject({ eventsFromSeq: 2, eventsTruncated: true, events: [{ seq: 2 }] });
    expect(await (await owner('load')).json()).toMatchObject({ seq: 1, roomEpoch: 3 });
    expect(await state(1, '?seq=2&epoch=2')).toMatchObject({ seq: 1, roomEpoch: 3, events: [], eventsTruncated: true });
    expect(await state(1, '?seq=1&epoch=3')).toMatchObject({ eventsTruncated: false, events: [] });
    expect((await (await owner('export')).json()).state).not.toHaveProperty('roomEpoch');
  });

  test.each([0, 3])('ring keeps exactly 256 steps after wraparound from base %i', async base => {
    const { send, state, owner } = await eventRoom();
    const research = () => send(0, { type: 'SetResearch', techId: 'seafaring' });
    const epoch = base ? 2 : 1;
    if (base) {
      for (let i = 0; i < base; i++) await research();
      expect((await owner('save')).status).toBe(200);
      expect(await (await owner('load')).json()).toMatchObject({ roomEpoch: epoch, seq: base });
    }
    for (let i = 0; i < 258; i++) await research();
    const truncated = await state(0, `?seq=${base + 1}&epoch=${epoch}`);
    expect(truncated).toMatchObject({ roomEpoch: epoch, seq: base + 258, eventsTruncated: true, eventsFromSeq: base + 3 });
    expect(truncated.events.map(s => s.seq)).toEqual(Array.from({ length: 256 }, (_, i) => base + i + 3));
    expect(truncated.events.every(s => s.events[0].seq === s.seq)).toBe(true);
    const boundary = await state(0, `?seq=${base + 2}`);
    expect(boundary.eventsTruncated).toBe(false);
    expect(boundary.events).toEqual(truncated.events);
    expect(await state(0, `?seq=${base + 258}`)).toMatchObject({ events: [], eventsTruncated: false });
  }, 30_000);

  test('invalid command epochs and extra fields return 400 without consuming a step', async () => {
    const { server, url, players, state } = await eventRoom();
    const invalid = [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1].map(expectedEpoch => ({ expectedEpoch }));
    for (const fields of [...invalid, { expectedEpoch: 1, extra: true }]) {
      const response = await post(server, `${url}/commands`, { expectedSeq: 0, action: { type: 'EndTurn' }, ...fields }, players[0].seatToken);
      expect(response.status, JSON.stringify(fields)).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: 'invalid-command' });
    }
    expect(await state(0, '?seq=0&epoch=1')).toMatchObject({ seq: 0, events: [], roomEpoch: 1 });
  });

  test('legacy snapshots omit history, seq alone resumes, and malformed cursors fail', async () => {
    const { server, url, players, send, state } = await eventRoom();
    await send(0, { type: 'EndTurn' });
    expect(await state(1)).toMatchObject({ seq: 1, you: 1, view: { commandSeq: 1 }, roomEpoch: 1, events: [], eventsTruncated: false });
    expect(await state(1, '?epoch=2')).toMatchObject({ events: [], eventsTruncated: true });
    expect((await state(1, '?seq=0')).events[0].events[0].payload.type).toBe('TurnChanged');
    for (const query of ['epoch=', 'epoch=0', 'epoch=-1', 'epoch=1.5', 'epoch=abc', 'epoch=1e2', 'epoch=9007199254740992',
      'epoch=1&epoch=2', 'seq=-1', 'seq=1.1', 'seq=', 'seq=NaN']) {
      expect((await get(server, `${url}/state?${query}`, players[1].seatToken)).status, query).toBe(400);
    }
  });
});
