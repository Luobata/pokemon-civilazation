import { afterEach, describe, expect, test, vi } from 'vitest';
import { createNetworkServer } from '../../server/server.ts';
import { NetworkClient, NetworkError } from '../../src/network/client.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('network client transport failures', () => {
  test('turns fetch transport failures into actionable server-unreachable errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const error = await NetworkClient.createRoom('http://127.0.0.1:8787').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({
      status: 0,
      code: 'server-unreachable',
      message: expect.stringContaining('请先运行 npm run server'),
    });
    expect((error as NetworkError).message).toContain('http://127.0.0.1:8787/api/rooms');
  });

  test('preserves rejection status, code, and reason from the server', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code: 'room-not-found', reason: '房间不存在或已过期。' }),
      { status: 404, headers: { 'content-type': 'application/json' } },
    )));
    const client = new NetworkClient({ baseUrl: 'http://127.0.0.1:8787', roomId: 'missing', seatToken: 'seat-token' });
    const error = await client.getState().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({ status: 404, code: 'room-not-found', message: '房间不存在或已过期。' });
  });

  test('times out one hanging request without retrying and tells the user to refresh first', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new NetworkClient({ baseUrl: 'http://127.0.0.1:8787', roomId: 'room', seatToken: 'seat-token' });
    const pending = client.sendCommand({ type: 'EndTurn' }, 0);
    const rejection = expect(pending).rejects.toMatchObject({
      status: 0,
      code: 'request-timeout',
      message: expect.stringContaining('请刷新房间状态确认后再重新提交'),
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
    await vi.advanceTimersByTimeAsync(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('also bounds a response whose JSON body never finishes', async () => {
    vi.useFakeTimers();
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Deliberately leave the stream open so response.json() never settles.
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      headers: { 'content-type': 'application/json' },
    })));
    const client = new NetworkClient({ baseUrl: 'http://127.0.0.1:8787', roomId: 'room', seatToken: 'seat-token' });
    const pending = client.getState();
    const rejection = expect(pending).rejects.toMatchObject({
      status: 0,
      code: 'request-timeout',
      message: expect.stringContaining('结果可能已经生效'),
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
  });
});

const snapshot = (roomEpoch: number, seq: number) => ({
  roomEpoch, seq, you: 0, view: { commandSeq: seq }, serverTime: 0, events: [], eventsTruncated: false,
});
const event = { seq: 4, index: 0, payload: { type: 'TurnChanged', activePlayerId: 1, round: 2 } };
const newClient = () => new NetworkClient({ roomId: 'test', seatToken: 'seat', ownerToken: 'owner' });

describe('network event cursor', () => {
  test('join anchors the first poll and a command ack is not replayed by a queued poll', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ roomId: 'test', roomEpoch: 2, seatId: 0, seatToken: 'seat', view: { commandSeq: 2 } }))
      .mockResolvedValueOnce(Response.json({ ...snapshot(2, 3), events: [{ seq: 3, events: [] }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, ...snapshot(2, 4), events: [event] }))
      .mockResolvedValueOnce(Response.json(snapshot(2, 4)));
    vi.stubGlobal('fetch', fetchMock);
    const client = newClient();
    await client.join(0, 'invite', 'host');
    expect(await client.poll()).toMatchObject({ epochChanged: false, events: [{ seq: 3, events: [] }] });
    const [ack, next] = await Promise.all([client.sendCommand({ type: 'EndTurn' }, 3), client.getState()]);
    expect(ack).toMatchObject({ roomEpoch: 2, seq: 4, events: [event] });
    expect(next).toMatchObject({ epochChanged: false, events: [], eventsTruncated: false });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/rooms/test/join', '/api/rooms/test/state?seq=2&epoch=2', '/api/rooms/test/commands', '/api/rooms/test/state?seq=4&epoch=2',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ expectedSeq: 3, expectedEpoch: 2, action: { type: 'EndTurn' } });
  });

  test('reconnect starts at the snapshot, reports eviction and resets even on equal-seq loads', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot(3, 2)))
      .mockResolvedValueOnce(Response.json({ ...snapshot(3, 4), events: [{ seq: 4, events: [event] }], eventsFromSeq: 4, eventsTruncated: true }))
      .mockResolvedValueOnce(Response.json({ ...snapshot(4, 4), eventsTruncated: true }))
      .mockResolvedValueOnce(Response.json(snapshot(4, 4)))
      .mockResolvedValueOnce(Response.json({ roomEpoch: 5, seq: 1, slot: 'slot-1', view: { commandSeq: 1 } }))
      .mockResolvedValueOnce(Response.json(snapshot(5, 1)));
    vi.stubGlobal('fetch', fetchMock);
    const client = newClient();
    expect(await client.getState()).toMatchObject({ roomEpoch: 3, epochChanged: false, events: [] });
    expect(await client.poll()).toMatchObject({ epochChanged: false, eventsTruncated: true, eventsFromSeq: 4, events: [{ seq: 4, events: [event] }] });
    expect(await client.poll()).toMatchObject({ roomEpoch: 4, epochChanged: true, eventsTruncated: true, events: [] });
    expect((await client.poll()).epochChanged).toBe(false);
    expect(await client.load()).toMatchObject({ roomEpoch: 5, seq: 1, epochChanged: true, eventsTruncated: true });
    await client.poll();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/rooms/test/state', '/api/rooms/test/state?seq=2&epoch=3', '/api/rooms/test/state?seq=4&epoch=3',
      '/api/rooms/test/state?seq=4&epoch=4', '/api/rooms/test/owner/load', '/api/rooms/test/state?seq=1&epoch=5',
    ]);
  });

  test('commands serialize, keep original intent, refresh once after conflict and expose the missed events', async () => {
    let finish!: (response: Response) => void;
    const waiting = new Promise<Response>(resolve => { finish = resolve; });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot(1, 2)))
      .mockReturnValueOnce(waiting)
      .mockResolvedValueOnce(Response.json({ code: 'stale-command', reason: 'refresh' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...snapshot(1, 4), events: [{ seq: 4, events: [event] }] }))
      .mockResolvedValueOnce(Response.json(snapshot(1, 4)));
    vi.stubGlobal('fetch', fetchMock);
    const client = newClient();
    await client.getState();
    const first = client.sendCommand({ type: 'SetResearch', techId: 'seafaring' }, 2);
    const second = client.sendCommand({ type: 'EndTurn' }, 2);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    finish(Response.json({ ok: true, ...snapshot(1, 3) }));
    expect((await first).seq).toBe(3);
    await expect(second).rejects.toMatchObject({ code: 'stale-command', refreshedState: { seq: 4, events: [{ seq: 4, events: [event] }] } });
    expect((await client.poll()).events).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({ expectedSeq: 2, expectedEpoch: 1 });
    expect(fetchMock.mock.calls[3][0]).toBe('/api/rooms/test/state?seq=3&epoch=1');
    expect(fetchMock.mock.calls[4][0]).toBe('/api/rooms/test/state?seq=4&epoch=1');
  });

  test('a queued action cannot follow an old branch across an equal-seq load', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot(1, 2)))
      .mockResolvedValueOnce(Response.json({ ...snapshot(2, 2), eventsTruncated: true }))
      .mockResolvedValueOnce(Response.json({ code: 'stale-epoch', reason: 'load' }, { status: 409 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json(snapshot(2, 3)));
    vi.stubGlobal('fetch', fetchMock);
    const client = newClient();
    await client.poll();
    const poll = client.poll();
    const command = client.sendCommand({ type: 'EndTurn' }, 2);
    expect((await poll).epochChanged).toBe(true);
    await expect(command).rejects.toMatchObject({ status: 409, code: 'stale-epoch' });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).expectedEpoch).toBe(1);
    await client.poll();
    expect(fetchMock.mock.calls[4][0]).toBe('/api/rooms/test/state?seq=2&epoch=2');
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/commands'))).toHaveLength(1);
  });
});

test('two SDK seats exchange ordered events through the real server and refresh a stale command once', async () => {
  const server = createNetworkServer();
  const fetchMock = vi.fn((url: string, init: RequestInit) => server.handle(new Request(url, init)));
  vi.stubGlobal('fetch', fetchMock);
  const baseUrl = 'http://local.test';
  const room = await NetworkClient.createRoom(baseUrl, { seed: 1 });
  const clients = room.seats.map(() => new NetworkClient({ roomId: room.roomId, baseUrl }));
  for (const { seatId, joinToken } of room.seats) await clients[seatId].join(seatId, joinToken!, 'player');
  const war = await clients[0].sendCommand({ type: 'DeclareWar', targetPlayerId: 1 }, 0);
  await clients[0].sendCommand({ type: 'EndTurn' }, war.seq);
  const conflict = await clients[1].sendCommand({ type: 'EndTurn' }, 0).catch((error: NetworkError) => error);
  expect(conflict).toMatchObject({ code: 'stale-command', refreshedState: { seq: 2, roomEpoch: 1, events: [
    { seq: 1, events: [{ payload: { type: 'DiplomacyChanged', relation: { status: 'war' } } }] },
    { seq: 2, events: [{ payload: { type: 'TurnChanged' } }] },
  ] } });
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/commands'))).toHaveLength(3);
  expect((await clients[1].poll()).events).toEqual([]);
  expect((await clients[0].poll()).events).toEqual([]);
});
