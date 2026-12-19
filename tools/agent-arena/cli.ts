#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EraProgression, GameplayVersion } from '../../src/content/eras.ts';
import type { DisasterFrequency, VisionOcclusion } from '../../src/core/model.ts';
import { createArenaHttpServer } from './http-server.ts';
import { runBotLoop } from './bot.ts';
import type { BotMode } from './bot.ts';
import {
  createMatch,
  generateMatchSummary,
  getMatchStatus,
  getSeatAsciiMap,
  getSeatState,
  isArenaError,
  normalizeBatchItems,
  pauseMatch,
  resumeMatch,
  settleMatch,
  submitSeatAction,
  submitSeatActionBatch,
  verifyMatchReplay,
  waitForTurn,
} from './match-store.ts';
import { ARENA_STYLE_IDS, isArenaStyleId, loadAllStyles, loadStyle, parseSeatSpecs, styleFilePath } from './styles.ts';

const MAP_PRESETS: Record<string, { width: number; height: number }> = {
  small: { width: 24, height: 16 },
  standard: { width: 30, height: 20 },
  large: { width: 40, height: 26 },
  huge: { width: 56, height: 36 },
};

type ParsedFlags = {
  flags: Record<string, string | boolean>;
  positionals: string[];
};

function parseFlags(argv: string[]): ParsedFlags {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { flags, positionals };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function intFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = strFlag(flags, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) throw new Error(`--${name} must be an integer, got "${raw}".`);
  return num;
}

function requireStr(flags: Record<string, string | boolean>, name: string): string {
  const value = strFlag(flags, name);
  if (!value) throw new Error(`Missing required option --${name}.`);
  return value;
}

function requireInt(flags: Record<string, string | boolean>, name: string): number {
  const value = intFlag(flags, name);
  if (value === undefined) throw new Error(`Missing required integer option --${name}.`);
  return value;
}

function printJson(value: unknown, compact = false): void {
  process.stdout.write(`${JSON.stringify(value, null, compact ? 0 : 2)}\n`);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function httpRequestJson(
  baseUrl: string,
  pathname: string,
  options: { method?: 'GET' | 'POST'; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const url = `${baseUrl.replace(/\/+$/, '')}${pathname}`;
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, data: JSON.parse(text) as Record<string, unknown> };
}

function usage(): string {
  return [
    'Pokemon Civilization Agent Arena CLI',
    '',
    'Usage: node tools/agent-arena/arena.mjs <command> [options]',
    '',
    'Commands:',
    '  create    --dir <path> --seats <spec> [--seed 42] [--map small|standard|large|huge] [--width N --height N]',
    '            [--gameplay 29] [--era simple-v1|full-v1] [--round-limit 100|200|300] [--round-cap N] [--match-id ID] [--force]',
    '  state     (--match <dir> --seat <id> --token <seatToken> | --url <http://...> --match-id <id> --token <seatToken>) [--recent 15] [--compact]',
    '  map       (--match <dir> --seat <id> --token <seatToken> | --url <http://...> --match-id <id> --token <seatToken>)',
    '  act       (--match <dir> --seat <id> --token <seatToken> [--expected-seq <n>] | --url <http://...> --match-id <id> --token <seatToken> --expected-seq <n>)',
    '            (--action <json> | --action-file <path> | --actions <json-array> | --actions-file <path|->) [--reason <text>] [--with-state] [--compact]',
    '  end-turn  (--match <dir> --seat <id> --token <seatToken> [--expected-seq <n>] | --url <http://...> --match-id <id> --token <seatToken> --expected-seq <n>) [--reason <text>] [--force] [--with-state] [--compact]',
    '  wait      (--match <dir> --seat <id> --token <seatToken> | --url <http://...> --match-id <id> --token <seatToken>) [--timeout <sec>] [--no-state] [--compact]',
    '  status    (--match <dir> [--token <adminOrSeatToken>] [--seat <id>] | --url <http://...> --match-id <id> [--token <adminOrSeatToken>])',
    '  summary   (--match <dir> [--token <adminOrSeatToken>] [--seat <id>] | --url <http://...> --match-id <id> [--token <adminOrSeatToken>])',
    '  pause     (--match <dir> --token <adminToken> | --url <http://...> --match-id <id> --token <adminToken>) [--reason <text>]',
    '  resume    (--match <dir> --token <adminToken> | --url <http://...> --match-id <id> --token <adminToken>) [--extend-round-cap <n>]',
    '  settle    (--match <dir> --token <adminToken> | --url <http://...> --match-id <id> --token <adminToken>) [--reason <text>]',
    '  verify    --match <dir>',
    '  styles    [--id conquest|science|faith|economy|diplomacy]',
    '  bot       (--match <dir> --seat <id> --token <seatToken> | --url <http://...> --match-id <id> --token <seatToken>) [--mode heuristic|random] [--seed N] [--timeout 60]',
    '  serve     --dir <path> [--single] [--port 8790] [--host 127.0.0.1] [--admin-token <token>]',
    '',
    'Seat spec examples:',
    '  PvP:   --seats agent:conquest,agent:science',
    '  PvE:   --seats agent:faith,ai:aggressive,ai:expansion',
    '  Full:  --seats agent:conquest:lance:charmander,agent:diplomacy:jasmine:squirtle,ai:conservative:jenny',
  ].join('\n');
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const { flags } = parseFlags(rest);
  const compact = Boolean(flags.compact);
  const url = strFlag(flags, 'url');
  const matchDir = strFlag(flags, 'match') ? path.resolve(strFlag(flags, 'match')!) : undefined;
  const matchId = strFlag(flags, 'match-id') ?? 'default';
  const token = strFlag(flags, 'token');

  try {
    if (command === 'styles') {
      const id = strFlag(flags, 'id');
      if (id) {
        if (!isArenaStyleId(id)) throw new Error(`Unknown style "${id}". Valid: ${ARENA_STYLE_IDS.join(', ')}.`);
        printJson({ ok: true, file: styleFilePath(id), style: loadStyle(id) }, compact);
      } else {
        const all = loadAllStyles();
        printJson({
          ok: true,
          styles: ARENA_STYLE_IDS.map(styleId => ({
            id: styleId,
            name: all[styleId].name,
            tagline: all[styleId].tagline,
            file: styleFilePath(styleId),
            recommendedLeaders: all[styleId].recommendedLeaders,
            primaryVictoryRoutes: all[styleId].primaryVictoryRoutes,
          })),
        }, compact);
      }
      return 0;
    }

    if (command === 'create') {
      const dir = path.resolve(requireStr(flags, 'dir'));
      const seed = intFlag(flags, 'seed') ?? 42;
      const seats = parseSeatSpecs(requireStr(flags, 'seats'), { seed });
      const presetName = strFlag(flags, 'map');
      const preset = presetName ? MAP_PRESETS[presetName] : undefined;
      if (presetName && !preset) throw new Error(`Unknown --map "${presetName}". Valid: ${Object.keys(MAP_PRESETS).join(', ')}.`);
      const width = intFlag(flags, 'width') ?? preset?.width ?? 24;
      const height = intFlag(flags, 'height') ?? preset?.height ?? 16;
      const gameplayVersion = (intFlag(flags, 'gameplay') ?? 29) as GameplayVersion;
      const eraProgression = (strFlag(flags, 'era') ?? 'simple-v1') as EraProgression;
      const roundLimit = (intFlag(flags, 'round-limit') ?? 100) as 100 | 200 | 300;
      const roundCap = intFlag(flags, 'round-cap') ?? roundLimit;
      const visionOcclusion = strFlag(flags, 'vision') as VisionOcclusion | undefined;
      const disasters = strFlag(flags, 'disasters') as DisasterFrequency | undefined;
      const force = Boolean(flags.force);
      const created = await createMatch(dir, {
        matchId: strFlag(flags, 'match-id'),
        seed,
        width,
        height,
        gameplayVersion,
        eraProgression,
        roundLimit,
        roundCap,
        visionOcclusion,
        disasters,
        seats,
      }, { force });
      printJson({
        ok: true,
        matchDir: dir,
        meta: created.meta,
        tokens: created.tokens,
        notice: '请仅由主持人保存上述 tokens；向每位 Agent 只单独分发其对应座位的 token，切勿泄露 adminToken 或他人令牌。',
        files: {
          save: path.join(dir, 'save.json'),
          summary: path.join(dir, 'summary.json'),
          timeline: path.join(dir, 'timeline.jsonl'),
          decisionsDir: path.join(dir, 'decisions'),
        },
      }, compact);
      return 0;
    }

    if (command === 'state') {
      if (url) {
        const res = await httpRequestJson(
          url,
          `/api/arena/matches/${encodeURIComponent(matchId)}/state${compact ? '?compact=1' : ''}`,
          { token: requireStr(flags, 'token') },
        );
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const seatId = requireInt(flags, 'seat');
      const recentLimit = intFlag(flags, 'recent') ?? 15;
      const { packet } = await getSeatState(matchDir, seatId, { token, recentLimit, compact });
      printJson({ ok: true, state: packet }, compact);
      return 0;
    }

    if (command === 'map') {
      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/map`, { token: requireStr(flags, 'token') });
        if (flags.json || res.status !== 200) printJson(res.data, compact);
        else process.stdout.write(`${String(res.data.map ?? '')}\n`);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const seatId = requireInt(flags, 'seat');
      const ascii = await getSeatAsciiMap(matchDir, seatId, token);
      if (flags.json) printJson({ ok: true, map: ascii }, compact);
      else process.stdout.write(`${ascii}\n`);
      return 0;
    }

    if (command === 'act' || command === 'act-batch' || command === 'end-turn') {
      const reason = strFlag(flags, 'reason') ?? '';
      const expectedSeq = intFlag(flags, 'expected-seq');
      const includeState = Boolean(flags['with-state']);
      const force = Boolean(flags.force);
      const actionsFile = strFlag(flags, 'actions-file');
      const actionsInline = strFlag(flags, 'actions');
      const isBatch = command === 'act-batch' || actionsFile !== undefined || actionsInline !== undefined;

      if (isBatch) {
        let batchText: string;
        if (actionsFile !== undefined) {
          batchText = actionsFile === '-' ? await readStdinText() : await readFile(path.resolve(actionsFile), 'utf8');
        } else {
          batchText = requireStr(flags, 'actions');
        }
        let rawBatch: unknown;
        try {
          rawBatch = JSON.parse(batchText) as unknown;
        } catch (error) {
          printJson({
            ok: false,
            code: 'invalid-json',
            reason: `无法解析批量动作 JSON：${error instanceof Error ? error.message : String(error)}`,
            hint: '请传入合法 JSON 数组，例如 [{"action":{"type":"SetResearch","techId":"domestication"},"reason":"..."}]。',
          }, compact);
          return 2;
        }
        const items = normalizeBatchItems(rawBatch);
        if (url) {
          const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/act`, {
            method: 'POST',
            token: requireStr(flags, 'token'),
            body: {
              actions: items,
              reason,
              ...(expectedSeq === undefined ? {} : { expectedSeq }),
              includeState,
              compact,
              ...(force ? { force: true } : {}),
            },
          });
          printJson(res.data, compact);
          return res.data.ok === true ? 0 : 2;
        }
        if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
        const seatId = requireInt(flags, 'seat');
        const result = await submitSeatActionBatch(matchDir, seatId, items, {
          expectedSeq,
          defaultReason: reason,
          token,
          includeState,
          compact,
          force,
        });
        printJson(result, compact);
        return result.ok ? 0 : 2;
      }

      let rawAction: unknown;
      if (command === 'end-turn') {
        rawAction = { type: 'EndTurn' };
      } else {
        const actionFile = strFlag(flags, 'action-file');
        const actionText = actionFile ? await readFile(path.resolve(actionFile), 'utf8') : requireStr(flags, 'action');
        try {
          rawAction = JSON.parse(actionText) as unknown;
        } catch (error) {
          printJson({
            ok: false,
            code: 'invalid-json',
            reason: `无法解析 --action JSON：${error instanceof Error ? error.message : String(error)}`,
            hint: '请传入合法 JSON 字符串，例如 --action \'{"type":"EndTurn"}\'。',
          }, compact);
          return 2;
        }
      }

      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/act`, {
          method: 'POST',
          token: requireStr(flags, 'token'),
          body: {
            action: rawAction,
            reason,
            ...(expectedSeq === undefined ? {} : { expectedSeq }),
            includeState,
            compact,
            ...(force ? { force: true } : {}),
          },
        });
        printJson(res.data, compact);
        return res.data.ok === true ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const seatId = requireInt(flags, 'seat');
      const result = await submitSeatAction(matchDir, seatId, rawAction, { expectedSeq, reason, token, includeState, compact, force });
      printJson(result, compact);
      return result.ok ? 0 : 2;
    }

    if (command === 'wait') {
      const timeoutSec = Number(strFlag(flags, 'timeout') ?? '120');
      if (!Number.isFinite(timeoutSec) || timeoutSec < 0) throw new Error('--timeout must be a non-negative number of seconds.');
      const timeoutMs = Math.round(timeoutSec * 1000);
      const includeState = !flags['no-state'];
      if (url) {
        const res = await httpRequestJson(
          url,
          `/api/arena/matches/${encodeURIComponent(matchId)}/wait?timeoutMs=${timeoutMs}&includeState=${includeState ? '1' : '0'}${compact ? '&compact=1' : ''}`,
          { token: requireStr(flags, 'token') },
        );
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const seatId = requireInt(flags, 'seat');
      const result = await waitForTurn(matchDir, seatId, { timeoutMs, token, includeState, compact });
      printJson(result, compact);
      return 0;
    }

    if (command === 'status') {
      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/status`, { token });
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const status = await getMatchStatus(matchDir, { token, seatId: intFlag(flags, 'seat') });
      printJson({ ok: true, ...status }, compact);
      return 0;
    }

    if (command === 'summary') {
      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/summary`, { token });
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const summary = await generateMatchSummary(matchDir, { token, seatId: intFlag(flags, 'seat') });
      printJson({ ok: true, summary }, compact);
      return 0;
    }

    if (command === 'pause') {
      const reason = strFlag(flags, 'reason') ?? '主持人暂停对局';
      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/pause`, {
          method: 'POST',
          token: requireStr(flags, 'token'),
          body: { reason },
        });
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const meta = await pauseMatch(matchDir, reason, { token });
      printJson({ ok: true, meta }, compact);
      return 0;
    }

    if (command === 'resume') {
      const extendRoundCap = intFlag(flags, 'extend-round-cap');
      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/resume`, {
          method: 'POST',
          token: requireStr(flags, 'token'),
          body: extendRoundCap === undefined ? {} : { extendRoundCap },
        });
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const resumed = await resumeMatch(matchDir, { extendRoundCap, token });
      printJson({ ok: true, ...resumed }, compact);
      return 0;
    }

    if (command === 'settle') {
      const reason = strFlag(flags, 'reason') ?? '主持人手动提前结算';
      if (url) {
        const res = await httpRequestJson(url, `/api/arena/matches/${encodeURIComponent(matchId)}/settle`, {
          method: 'POST',
          token: requireStr(flags, 'token'),
          body: { reason },
        });
        printJson(res.data, compact);
        return res.status === 200 ? 0 : 2;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const settled = await settleMatch(matchDir, reason, { token });
      printJson({ ok: true, ...settled }, compact);
      return 0;
    }

    if (command === 'verify') {
      if (!matchDir) throw new Error('Specify --match <dir>.');
      const verified = await verifyMatchReplay(matchDir);
      printJson(verified, compact);
      return 0;
    }

    if (command === 'bot') {
      const mode = (strFlag(flags, 'mode') ?? 'heuristic') as BotMode;
      if (mode !== 'heuristic' && mode !== 'random') throw new Error('--mode must be heuristic or random.');
      const seed = intFlag(flags, 'seed');
      const timeoutSec = Number(strFlag(flags, 'timeout') ?? '60');
      if (url) {
        const result = await runBotLoop({
          url,
          matchId,
          seatId: intFlag(flags, 'seat'),
          mode,
          seed,
          token: requireStr(flags, 'token'),
          waitTimeoutMs: Math.round(timeoutSec * 1000),
        });
        printJson({ ok: true, bot: result }, compact);
        return 0;
      }
      if (!matchDir) throw new Error('Specify --match <dir> or --url <http://...>.');
      const seatId = requireInt(flags, 'seat');
      const result = await runBotLoop({
        matchDir,
        seatId,
        mode,
        seed,
        token,
        waitTimeoutMs: Math.round(timeoutSec * 1000),
      });
      printJson({ ok: true, bot: result }, compact);
      return 0;
    }

    if (command === 'serve') {
      const dir = path.resolve(requireStr(flags, 'dir'));
      const port = intFlag(flags, 'port') ?? 8790;
      const host = strFlag(flags, 'host') ?? '127.0.0.1';
      const singleMatchDir = Boolean(flags.single);
      const serverAdminToken = strFlag(flags, 'admin-token');
      const { server, controller } = createArenaHttpServer({ rootDir: dir, singleMatchDir, serverAdminToken });
      await new Promise<void>(resolve => server.listen(port, host, resolve));
      printJson({
        ok: true,
        listening: `http://${host}:${port}`,
        rootDir: dir,
        singleMatchDir,
        serverAdminToken: controller.serverAdminToken,
        notice: 'serverAdminToken 仅限主持人用于建局和管理接口，切勿发放给参赛 Agent。',
      }, compact);
      const shutdown = () => {
        server.close(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return await new Promise<number>(() => { /* keep running until SIGINT/SIGTERM */ });
    }

    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  } catch (error) {
    if (isArenaError(error)) {
      printJson({
        ok: false,
        code: error.code,
        reason: error.message,
      }, compact);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    error => {
      printJson({
        ok: false,
        code: 'cli-error',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    },
  );
}
