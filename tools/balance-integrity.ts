/** File-level checks shared by the resumable runner and the read-only report. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalSerialize } from '../src/core/snapshot.ts';
import type { JsonValue } from '../src/core/snapshot.ts';
import { balanceCases, CURVE_INTERVAL, formatSeeds } from './balance-run.ts';
import type { BalanceCase, BalanceGameRecord, BalanceManifest } from './balance-run.ts';
import { gameCurveRows, gameMetrics } from './balance-metrics.ts';

export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export function regular(file: string): string {
  if (!lstatSync(file).isFile()) throw new Error(`not a regular file: ${file}`);
  return readFileSync(file, 'utf8');
}
export function checkDirectory(dir: string, ids: string[]): void {
  if (!lstatSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
  const expected = new Set(ids.map(id => id + '.json'));
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !expected.has(entry.name)) throw new Error(`unexpected or conflicting file: ${join(dir, entry.name)}`);
  }
}
export function checkRecord(record: BalanceGameRecord, item: BalanceCase): void {
  const { result, samples, curves } = record;
  if (!equal(record.case, item) || !result || result.id !== item.id || result.seed !== item.seed ||
      result.rotation !== item.rotation || result.personality !== item.personality || !equal(result.leaderBySeat, item.leaderBySeat)) {
    throw new Error(`case conflict: ${item.id}`);
  }
  const n = item.setup.players.length;
  if (result.eraProgression !== item.setup.eraProgression ||
      result.startingBySeat?.some((row, seat) => row.seat !== seat || row.leaderId !== item.leaderBySeat[seat]) ||
      result.progressionBySeat?.some((row, seat) => row.seat !== seat || row.leaderId !== item.leaderBySeat[seat])) {
    throw new Error(`seat or era conflict: ${item.id}`);
  }
  if (record.schemaVersion !== 1 || result.status !== 'completed' || result.exception !== null || result.rejections?.defect !== 0 ||
      !result.outcomeKind || !Number.isInteger(result.round) || result.round < 1 || result.round > item.setup.roundLimit! ||
      result.startingBySeat?.length !== n || result.progressionBySeat?.length !== n || result.ranking?.length !== n || samples?.length !== result.round ||
      !samples.at(-1)?.final || samples.some((row, i) => row.r !== i + 1 || [row.c, row.s, row.t, row.e].some(a => a?.length !== n)) ||
      curves?.length !== Math.floor(result.round / CURVE_INTERVAL) ||
      curves.some((row, i) => row.round !== (i + 1) * CURVE_INTERVAL || row.seats.length !== n)) {
    throw new Error(`invalid or unfinished game: ${item.id} (${result.status}, ${result.exception})`);
  }
}

export type Receipt = { fingerprint: string; id: string; sha256: string; ms: number };
export function checkReceipt(root: string, id: string, fingerprint: string, raw: string): Receipt {
  const receipt: Receipt = JSON.parse(regular(join(root, 'receipts', id + '.json')));
  if (receipt.fingerprint !== fingerprint || receipt.id !== id || receipt.sha256 !== digest(raw) ||
      !Number.isSafeInteger(receipt.ms) || receipt.ms < 0) throw new Error(`receipt conflict: ${id}`);
  return receipt;
}

/** Verify historical directories against their own declared schedule, never the reporter's HEAD. */
export function verifiedRows(root: string, allowSample = false) {
  const manifest: BalanceManifest = JSON.parse(regular(join(root, 'manifest.json')));
  const { config, checkpoint } = manifest;
  if (!checkpoint && (manifest.command.includes('tools/balance-batch.ts') || readdirSync(root).includes('plan.json'))) {
    throw new Error('missing checkpoint identity');
  }
  const selection = checkpoint?.selection;
  if (selection && !allowSample) throw new Error('diagnostic sample only: no balance acceptance report');
  const cases = balanceCases(config).filter(item => !selection || selection.includes(item.id));
  const ids = cases.map(item => item.id);
  const schedule = digest(canonicalSerialize(JSON.parse(JSON.stringify(cases)) as JsonValue));
  if (!manifest.finished || manifest.schemaVersion !== 1 || !ids.length || new Set(ids).size !== ids.length ||
      manifest.games !== ids.length || manifest.scheduleSha256 !== schedule || manifest.seedsText !== formatSeeds(config.seeds) ||
      !equal(manifest.statuses, { completed: ids.length }) || !equal(Object.keys(manifest.gameMs ?? {}).sort(), [...ids].sort())) {
    throw new Error('incomplete or conflicting run manifest');
  }
  checkDirectory(join(root, 'games'), ids);
  if (checkpoint) {
    checkDirectory(join(root, 'receipts'), ids);
    const plan = JSON.parse(regular(join(root, 'plan.json')));
    if (digest(JSON.stringify(plan.identity)) !== checkpoint.fingerprint || !equal(plan.manifest, initialManifest(manifest))) {
      throw new Error('checkpoint manifest conflict');
    }
  }
  const games = [], curves = [];
  for (const item of cases) {
    const raw = regular(join(root, 'games', item.id + '.json'));
    const record: BalanceGameRecord = JSON.parse(raw);
    checkRecord(record, item);
    if (checkpoint && checkReceipt(root, item.id, checkpoint.fingerprint, raw).ms !== manifest.gameMs![item.id]) {
      throw new Error(`timing conflict: ${item.id}`);
    }
    games.push(gameMetrics(record));
    curves.push(...gameCurveRows(record));
  }
  for (const [file, rows] of [['metrics.jsonl', games], ['curves.jsonl', curves]] as const) {
    if (regular(join(root, file)) !== rows.map(row => JSON.stringify(row) + '\n').join('')) throw new Error(`incomplete or conflicting ${file}`);
  }
  return { directory: root, manifest, games, curves };
}
export function initialManifest(manifest: BalanceManifest): BalanceManifest {
  return { ...manifest, finished: null, statuses: null, gameMs: null, wallSeconds: null, cpuSeconds: null };
}
