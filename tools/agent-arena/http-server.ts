import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createNetworkServer } from '../../server/server.ts';
import type { NetworkGameServer } from '../../server/server.ts';
import {
  createMatch,
  generateMatchSummary,
  getMatchStatus,
  getSeatAsciiMap,
  getSeatState,
  pauseMatch,
  readTokens,
  resumeMatch,
  sameToken,
  settleMatch,
  submitSeatAction,
  verifyMatchReplay,
} from './match-store.ts';
import type { MatchConfigInput, WaitResult } from './types.ts';

const MAX_BODY_BYTES = 1024 * 1024;

type Waiter = {
  matchId: string;
  seatId: number;
  includeState: boolean;
  startedAt: number;
  resolve: (result: WaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type ArenaHttpServerOptions = {
  /** Root directory containing one or more match directories (`<rootDir>/<matchId>`), or a single match directory when `singleMatchDir` is true. */
  rootDir: string;
  /** When true, `rootDir` itself is the match directory and requests may use `default` or its `matchId`. */
  singleMatchDir?: boolean;
  /** Optional admin token for creating new matches; defaults to open on localhost when omitted. */
  serverAdminToken?: string;
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body exceeds 1 MiB.'), { statusCode: 413 });
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 });
  }
}

export class ArenaHttpController {
  private readonly rootDir: string;
  private readonly singleMatchDir: boolean;
  private readonly serverAdminToken: string | null;
  private readonly waiters = new Set<Waiter>();
  /** Embedded authoritative multiplayer server (`server/server.ts`) for `/api/rooms/*` compatibility. */
  readonly multiplayerServer: NetworkGameServer;

  constructor(options: ArenaHttpServerOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.singleMatchDir = options.singleMatchDir ?? false;
    this.serverAdminToken = options.serverAdminToken ?? null;
    this.multiplayerServer = createNetworkServer({ persistenceDirectory: null });
  }

  private resolveMatchDir(matchId: string): string | null {
    if (this.singleMatchDir) return this.rootDir;
    if (!/^[a-zA-Z0-9._-]{1,80}$/u.test(matchId) || matchId === '.' || matchId === '..') return null;
    return path.join(this.rootDir, matchId);
  }

  private async authenticateSeat(dir: string, token: string | null): Promise<number | null> {
    if (!token) return null;
    const tokens = await readTokens(dir);
    for (const [seatKey, expected] of Object.entries(tokens.seats)) {
      if (sameToken(expected, token)) return Number(seatKey);
    }
    return null;
  }

  private async authenticateAdmin(dir: string, token: string | null): Promise<boolean> {
    if (!token) return false;
    if (this.serverAdminToken && sameToken(this.serverAdminToken, token)) return true;
    const tokens = await readTokens(dir);
    return sameToken(tokens.adminToken, token);
  }

  private async notifyWaiters(matchId: string, dir: string): Promise<void> {
    const activeWaiters = [...this.waiters].filter(w => w.matchId === matchId);
    if (!activeWaiters.length) return;
    let meta;
    try {
      ({ meta } = await getMatchStatus(dir));
    } catch {
      return;
    }
    for (const waiter of activeWaiters) {
      let event: WaitResult['event'] | null = null;
      if (meta.status === 'finished') event = 'finished';
      else if (meta.status === 'paused') event = 'paused';
      else if (meta.activePlayerId === waiter.seatId) event = 'your_turn';
      if (!event) continue;
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      let statePacket;
      if (waiter.includeState) {
        try {
          ({ packet: statePacket } = await getSeatState(dir, waiter.seatId));
        } catch {
          /* omit state on unexpected error */
        }
      }
      waiter.resolve({
        ok: true,
        event,
        seatId: waiter.seatId,
        round: meta.round,
        commandSeq: meta.commandSeq,
        activePlayerId: meta.activePlayerId,
        status: meta.status,
        waitedMs: Date.now() - waiter.startedAt,
        ...(statePacket ? { state: statePacket } : {}),
      });
    }
  }

  closeAllWaiters(): void {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve({
        ok: true,
        event: 'timeout',
        seatId: waiter.seatId,
        round: 0,
        commandSeq: 0,
        activePlayerId: -1,
        status: 'paused',
        waitedMs: Date.now() - waiter.startedAt,
      });
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);

      // Delegate standard multiplayer `/api/rooms/*` directly to `server/server.ts`
      if (parts[0] === 'api' && parts[1] === 'rooms') {
        const body = ['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET') ? undefined : JSON.stringify(await readJsonBody(req));
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
        }
        const request = new Request(url.toString(), { method: req.method, headers, ...(body ? { body } : {}) });
        const response = await this.multiplayerServer.handle(request);
        const buf = Buffer.from(await response.arrayBuffer());
        const outHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => { outHeaders[key] = value; });
        res.writeHead(response.status, outHeaders);
        res.end(buf);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/arena/health') {
        sendJson(res, 200, { ok: true, singleMatchDir: this.singleMatchDir });
        return;
      }

      if (parts[0] !== 'api' || parts[1] !== 'arena' || parts[2] !== 'matches') {
        sendJson(res, 404, { ok: false, code: 'not-found', reason: 'Unknown arena endpoint.' });
        return;
      }

      // List or create matches
      if (parts.length === 3) {
        if (req.method === 'GET') {
          if (this.singleMatchDir) {
            const { meta } = await getMatchStatus(this.rootDir);
            sendJson(res, 200, { ok: true, matches: [{ matchId: meta.matchId, mode: meta.mode, status: meta.status, round: meta.round }] });
            return;
          }
          const entries = await readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
          const matches = [];
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            try {
              const { meta } = await getMatchStatus(path.join(this.rootDir, entry.name));
              matches.push({ matchId: meta.matchId, dirName: entry.name, mode: meta.mode, status: meta.status, round: meta.round });
            } catch { /* skip non-match folders */ }
          }
          sendJson(res, 200, { ok: true, matches });
          return;
        }
        if (req.method === 'POST') {
          if (this.serverAdminToken) {
            const token = bearerToken(req);
            if (!token || !sameToken(this.serverAdminToken, token)) {
              sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Admin token required.' });
              return;
            }
          }
          const body = await readJsonBody(req) as MatchConfigInput;
          const id = body.matchId || `match-${Date.now().toString(36)}`;
          const dir = this.resolveMatchDir(id);
          if (!dir) {
            sendJson(res, 400, { ok: false, code: 'invalid-match-id', reason: 'Invalid matchId.' });
            return;
          }
          const created = await createMatch(dir, { ...body, matchId: id });
          sendJson(res, 201, { ok: true, ...created });
          return;
        }
      }

      const matchId = parts[3]!;
      const action = parts.slice(4).join('/');
      const dir = this.resolveMatchDir(matchId);
      if (!dir) {
        sendJson(res, 400, { ok: false, code: 'invalid-match-id', reason: 'Invalid matchId.' });
        return;
      }

      if (req.method === 'GET' && action === 'status') {
        const status = await getMatchStatus(dir);
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (req.method === 'GET' && action === 'summary') {
        const summary = await generateMatchSummary(dir);
        sendJson(res, 200, { ok: true, summary });
        return;
      }

      if (req.method === 'GET' && action === 'state') {
        const seatId = await this.authenticateSeat(dir, bearerToken(req));
        if (seatId === null) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const { packet } = await getSeatState(dir, seatId);
        sendJson(res, 200, { ok: true, state: packet });
        return;
      }

      if (req.method === 'GET' && action === 'map') {
        const seatId = await this.authenticateSeat(dir, bearerToken(req));
        if (seatId === null) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const map = await getSeatAsciiMap(dir, seatId);
        sendJson(res, 200, { ok: true, map });
        return;
      }

      if (req.method === 'POST' && action === 'act') {
        const seatId = await this.authenticateSeat(dir, bearerToken(req));
        if (seatId === null) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const body = await readJsonBody(req) as { action?: unknown; expectedSeq?: number; reason?: string; includeState?: boolean };
        const result = await submitSeatAction(dir, seatId, body.action, {
          expectedSeq: body.expectedSeq,
          reason: body.reason,
          includeState: body.includeState,
        });
        if (result.ok) await this.notifyWaiters(matchId, dir);
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (req.method === 'GET' && action === 'wait') {
        const seatId = await this.authenticateSeat(dir, bearerToken(req));
        if (seatId === null) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const timeoutMs = Math.min(300_000, Math.max(0, Number(url.searchParams.get('timeoutMs') ?? 60_000) || 60_000));
        const includeState = url.searchParams.get('includeState') !== '0';
        const startedAt = Date.now();
        const { meta } = await getMatchStatus(dir);
        let immediateEvent: WaitResult['event'] | null = null;
        if (meta.status === 'finished') immediateEvent = 'finished';
        else if (meta.status === 'paused') immediateEvent = 'paused';
        else if (meta.activePlayerId === seatId) immediateEvent = 'your_turn';
        if (immediateEvent || timeoutMs === 0) {
          const statePacket = immediateEvent && includeState ? (await getSeatState(dir, seatId)).packet : undefined;
          sendJson(res, 200, {
            ok: true,
            event: immediateEvent ?? 'timeout',
            seatId,
            round: meta.round,
            commandSeq: meta.commandSeq,
            activePlayerId: meta.activePlayerId,
            status: meta.status,
            waitedMs: Date.now() - startedAt,
            ...(statePacket ? { state: statePacket } : {}),
          } satisfies WaitResult);
          return;
        }

        const waitResult = await new Promise<WaitResult>(resolve => {
          const waiter: Waiter = {
            matchId,
            seatId,
            includeState,
            startedAt,
            resolve,
            timer: setTimeout(() => {
              this.waiters.delete(waiter);
              void getMatchStatus(dir).then(
                ({ meta: latest }) => resolve({
                  ok: true,
                  event: 'timeout',
                  seatId,
                  round: latest.round,
                  commandSeq: latest.commandSeq,
                  activePlayerId: latest.activePlayerId,
                  status: latest.status,
                  waitedMs: Date.now() - startedAt,
                }),
                () => resolve({
                  ok: true,
                  event: 'timeout',
                  seatId,
                  round: meta.round,
                  commandSeq: meta.commandSeq,
                  activePlayerId: meta.activePlayerId,
                  status: meta.status,
                  waitedMs: Date.now() - startedAt,
                }),
              );
            }, timeoutMs),
          };
          this.waiters.add(waiter);
          req.on('close', () => {
            if (this.waiters.delete(waiter)) {
              clearTimeout(waiter.timer);
              resolve({
                ok: true,
                event: 'timeout',
                seatId,
                round: meta.round,
                commandSeq: meta.commandSeq,
                activePlayerId: meta.activePlayerId,
                status: meta.status,
                waitedMs: Date.now() - startedAt,
              });
            }
          });
        });
        sendJson(res, 200, waitResult);
        return;
      }

      if (req.method === 'POST' && ['pause', 'resume', 'settle', 'verify'].includes(action)) {
        const isAdmin = await this.authenticateAdmin(dir, bearerToken(req));
        if (!isAdmin) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer admin token required.' });
          return;
        }
        const body = await readJsonBody(req) as { reason?: string; extendRoundCap?: number };
        if (action === 'pause') {
          const meta = await pauseMatch(dir, body.reason);
          await this.notifyWaiters(matchId, dir);
          sendJson(res, 200, { ok: true, meta });
          return;
        }
        if (action === 'resume') {
          const resumed = await resumeMatch(dir, { extendRoundCap: body.extendRoundCap });
          await this.notifyWaiters(matchId, dir);
          sendJson(res, 200, { ok: true, ...resumed });
          return;
        }
        if (action === 'settle') {
          const settled = await settleMatch(dir, body.reason);
          await this.notifyWaiters(matchId, dir);
          sendJson(res, 200, { ok: true, ...settled });
          return;
        }
        const verified = await verifyMatchReplay(dir);
        sendJson(res, 200, verified);
        return;
      }

      sendJson(res, 404, { ok: false, code: 'not-found', reason: 'Unknown arena endpoint.' });
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'statusCode' in error && typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
      sendJson(res, status, {
        ok: false,
        code: status === 413 ? 'body-too-large' : status === 400 ? 'bad-request' : 'server-error',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function createArenaHttpServer(options: ArenaHttpServerOptions): { server: Server; controller: ArenaHttpController } {
  const controller = new ArenaHttpController(options);
  const server = createServer((req, res) => {
    void controller.handle(req, res);
  });
  const originalClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    controller.closeAllWaiters();
    return originalClose(callback);
  }) as Server['close'];
  return { server, controller };
}
