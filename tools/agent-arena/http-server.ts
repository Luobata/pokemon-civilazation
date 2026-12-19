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
  isArenaError,
  normalizeBatchItems,
  pauseMatch,
  randomToken,
  readMatchMeta,
  readTokens,
  resumeMatch,
  sameToken,
  settleMatch,
  submitSeatAction,
  submitSeatActionBatch,
  verifyMatchReplay,
  waitForTurn,
} from './match-store.ts';
import type { MatchConfigInput } from './types.ts';

const MAX_BODY_BYTES = 1024 * 1024;

export type ArenaHttpServerOptions = {
  /** Root directory containing one or more match directories (`<rootDir>/<matchId>`), or a single match directory when `singleMatchDir` is true. */
  rootDir: string;
  /** When true, `rootDir` itself is the match directory and requests may use `default` or its `matchId`. */
  singleMatchDir?: boolean;
  /** Server-level admin token for creating matches (and managing any match); auto-generated if omitted. */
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
  readonly serverAdminToken: string;
  private readonly activeWaitAborts = new Set<AbortController>();
  /** Embedded authoritative multiplayer server (`server/server.ts`) for `/api/rooms/*` compatibility. */
  readonly multiplayerServer: NetworkGameServer;

  constructor(options: ArenaHttpServerOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.singleMatchDir = options.singleMatchDir ?? false;
    this.serverAdminToken = options.serverAdminToken?.trim() || randomToken();
    this.multiplayerServer = createNetworkServer({ persistenceDirectory: null });
  }

  private resolveMatchDir(matchId: string): string | null {
    if (this.singleMatchDir) return this.rootDir;
    if (!/^[a-zA-Z0-9._-]{1,80}$/u.test(matchId) || matchId === '.' || matchId === '..') return null;
    return path.join(this.rootDir, matchId);
  }

  private async authenticateSeat(dir: string, token: string | null): Promise<{ seatId: number; token: string } | null> {
    if (!token) return null;
    const tokens = await readTokens(dir);
    for (const [seatKey, expected] of Object.entries(tokens.seats)) {
      if (sameToken(expected, token)) return { seatId: Number(seatKey), token };
    }
    return null;
  }

  private async authenticateAdmin(dir: string, token: string | null): Promise<boolean> {
    if (!token) return false;
    if (sameToken(this.serverAdminToken, token)) return true;
    const tokens = await readTokens(dir);
    return sameToken(tokens.adminToken, token);
  }

  closeAllWaiters(): void {
    for (const controller of [...this.activeWaitAborts]) {
      this.activeWaitAborts.delete(controller);
      controller.abort();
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
            const meta = await readMatchMeta(this.rootDir);
            sendJson(res, 200, { ok: true, matches: [{ matchId: meta.matchId, mode: meta.mode, status: meta.status, round: meta.round }] });
            return;
          }
          const entries = await readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
          const matches = [];
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            try {
              const meta = await readMatchMeta(path.join(this.rootDir, entry.name));
              matches.push({ matchId: meta.matchId, dirName: entry.name, mode: meta.mode, status: meta.status, round: meta.round });
            } catch { /* skip non-match folders */ }
          }
          sendJson(res, 200, { ok: true, matches });
          return;
        }
        if (req.method === 'POST') {
          const token = bearerToken(req);
          if (!token || !sameToken(this.serverAdminToken, token)) {
            sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer server admin token required.' });
            return;
          }
          if (this.singleMatchDir) {
            sendJson(res, 405, { ok: false, code: 'create-disabled', reason: 'POST /api/arena/matches is disabled in --single mode.' });
            return;
          }
          const body = await readJsonBody(req) as MatchConfigInput;
          const id = body.matchId || `match-${Date.now().toString(36)}`;
          const dir = this.resolveMatchDir(id);
          if (!dir) {
            sendJson(res, 400, { ok: false, code: 'invalid-match-id', reason: 'Invalid matchId.' });
            return;
          }
          const created = await createMatch(dir, { ...body, matchId: id }, { force: false });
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
        const status = await getMatchStatus(dir, {
          token: bearerToken(req) ?? undefined,
          serverAdminToken: this.serverAdminToken,
        });
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (req.method === 'GET' && action === 'summary') {
        const summary = await generateMatchSummary(dir, {
          token: bearerToken(req) ?? undefined,
          serverAdminToken: this.serverAdminToken,
        });
        sendJson(res, 200, { ok: true, summary });
        return;
      }

      if (req.method === 'GET' && action === 'state') {
        const auth = await this.authenticateSeat(dir, bearerToken(req));
        if (!auth) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const compact = url.searchParams.get('compact') === '1' || url.searchParams.get('compact') === 'true';
        const { packet } = await getSeatState(dir, auth.seatId, { token: auth.token, compact });
        sendJson(res, 200, { ok: true, state: packet });
        return;
      }

      if (req.method === 'GET' && action === 'map') {
        const auth = await this.authenticateSeat(dir, bearerToken(req));
        if (!auth) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const map = await getSeatAsciiMap(dir, auth.seatId, auth.token);
        sendJson(res, 200, { ok: true, map });
        return;
      }

      if (req.method === 'POST' && (action === 'act' || action === 'act-batch')) {
        const auth = await this.authenticateSeat(dir, bearerToken(req));
        if (!auth) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const body = await readJsonBody(req) as {
          action?: unknown;
          actions?: unknown;
          expectedSeq?: unknown;
          reason?: string;
          includeState?: boolean;
          compact?: boolean;
          force?: boolean;
        };
        if (typeof body.expectedSeq !== 'number' || !Number.isSafeInteger(body.expectedSeq) || body.expectedSeq < 0) {
          sendJson(res, 400, {
            ok: false,
            code: 'missing-expected-seq',
            reason: 'HTTP /act 必须提供非负整数 expectedSeq（来自最新 state.match.commandSeq），以防超时重试造成重复执行。',
          });
          return;
        }
        if (action === 'act-batch' || body.actions !== undefined) {
          const items = normalizeBatchItems(body.actions);
          const result = await submitSeatActionBatch(dir, auth.seatId, items, {
            expectedSeq: body.expectedSeq,
            defaultReason: body.reason,
            token: auth.token,
            includeState: body.includeState,
            compact: Boolean(body.compact),
            force: Boolean(body.force),
          });
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }
        const result = await submitSeatAction(dir, auth.seatId, body.action, {
          expectedSeq: body.expectedSeq,
          reason: body.reason,
          token: auth.token,
          includeState: body.includeState,
          compact: Boolean(body.compact),
          force: Boolean(body.force),
        });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (req.method === 'GET' && action === 'wait') {
        const auth = await this.authenticateSeat(dir, bearerToken(req));
        if (!auth) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer seat token required.' });
          return;
        }
        const rawTimeout = url.searchParams.get('timeoutMs');
        const parsedTimeout = rawTimeout === null ? 60_000 : Number(rawTimeout);
        const timeoutMs = Number.isFinite(parsedTimeout) ? Math.min(300_000, Math.max(0, parsedTimeout)) : 60_000;
        const includeState = url.searchParams.get('includeState') !== '0';
        const compact = url.searchParams.get('compact') === '1' || url.searchParams.get('compact') === 'true';

        const abortController = new AbortController();
        this.activeWaitAborts.add(abortController);
        const onResClose = () => {
          if (!res.writableEnded) abortController.abort();
        };
        res.on('close', onResClose);
        try {
          const waitResult = await waitForTurn(dir, auth.seatId, {
            timeoutMs,
            token: auth.token,
            includeState,
            compact,
            signal: abortController.signal,
          });
          sendJson(res, 200, waitResult);
        } finally {
          this.activeWaitAborts.delete(abortController);
          res.off('close', onResClose);
        }
        return;
      }

      if (req.method === 'POST' && ['pause', 'resume', 'settle', 'verify'].includes(action)) {
        const token = bearerToken(req);
        const isAdmin = await this.authenticateAdmin(dir, token);
        if (!isAdmin) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', reason: 'Valid Bearer admin token required.' });
          return;
        }
        const adminAuth = { token: token ?? undefined, serverAdminToken: this.serverAdminToken };
        const body = await readJsonBody(req) as { reason?: string; extendRoundCap?: number };
        if (action === 'pause') {
          const meta = await pauseMatch(dir, body.reason, adminAuth);
          sendJson(res, 200, { ok: true, meta });
          return;
        }
        if (action === 'resume') {
          const resumed = await resumeMatch(dir, { extendRoundCap: body.extendRoundCap, ...adminAuth });
          sendJson(res, 200, { ok: true, ...resumed });
          return;
        }
        if (action === 'settle') {
          const settled = await settleMatch(dir, body.reason, adminAuth);
          sendJson(res, 200, { ok: true, ...settled });
          return;
        }
        const verified = await verifyMatchReplay(dir);
        sendJson(res, 200, verified);
        return;
      }

      sendJson(res, 404, { ok: false, code: 'not-found', reason: 'Unknown arena endpoint.' });
    } catch (error) {
      if (isArenaError(error)) {
        sendJson(res, error.statusCode, {
          ok: false,
          code: error.code,
          reason: error.message,
        });
        return;
      }
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        sendJson(res, 404, {
          ok: false,
          code: 'match-not-found',
          reason: 'Target match directory or file was not found.',
        });
        return;
      }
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
