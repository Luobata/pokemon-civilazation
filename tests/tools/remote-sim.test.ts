import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { balanceCases, PRESETS } from '../../tools/balance-run.ts';
import { parseHosts, partition, verifyReceipt } from '../../tools/remote-sim.ts';
import { leaderBalanceCases } from '../../tools/leader-balance.ts';
import { parseSmokeArgs, smokeConfig } from '../../tools/smoke-parallel.ts';

test('host aliases and pinned Node paths are validated before starting SSH', () => {
  expect(parseHosts('a,b=/opt/node-22/bin/node')).toEqual([{ name: 'a', node: 'node' }, { name: 'b', node: '/opt/node-22/bin/node' }]);
  expect(parseHosts('sg=/opt/node@24/bin/node')[0].node).toBe('/opt/node@24/bin/node');
  for (const host of ['', 'a,', 'a,a', '-oProxyCommand=x', 'a=relative', 'a=/node;id', 'a=/one=/two']) expect(() => parseHosts(host)).toThrow();
  expect(parseSmokeArgs(['--remote-hosts', 'a,b', '--remote-workers', '16', '--timeout', '30', '--fallback-local']))
    .toMatchObject({ hosts: 'a,b', remoteWorkers: 16, timeout: 30, fallbackLocal: true });
});

test('partitions are disjoint and complete, including uneven subsets and both balance schedules', () => {
  for (const size of [1, 7, 8, 48, balanceCases(PRESETS.sweep).length, balanceCases(PRESETS.gate).length]) {
    const items = Array.from({ length: size }, (_, i) => i);
    const parts = partition(items, 2);
    expect(parts.flat().sort((a, b) => a - b)).toEqual(items);
    expect(parts[0]).toHaveLength(Math.ceil(size / 2));
    expect(parts.every(p => p.length)).toBe(true);
  }
});

test('missing, duplicate, mismatched, incomplete and corrupted receipts cannot populate a cache', () => {
  const match = leaderBalanceCases({ ...smokeConfig(30), gameplayVersion: 30 })[0];
  const task = { kind: 'smoke' as const, match };
  const receipt = (value: object) => {
    const data = JSON.stringify(value);
    return { id: match.id, ms: 8, sha256: createHash('sha256').update(data).digest('hex'), data };
  };
  const good = receipt({ id: match.id, status: 'completed' });
  expect(verifyReceipt(good, task)).toBe('completed');
  expect(() => verifyReceipt(good, undefined)).toThrow();
  expect(() => verifyReceipt({ ...good, data: good.data + ' ' }, task)).toThrow(/checksum/);
  expect(() => verifyReceipt(receipt({ id: match.id, status: 'failed' }), task)).toThrow();
  expect(() => verifyReceipt(receipt({ id: 'other', status: 'completed' }), task)).toThrow();
  const balance = balanceCases(PRESETS.sweep)[0];
  const job = { kind: 'balance' as const, match: balance, patch: null };
  const record = { case: balance, result: { id: balance.id, status: 'completed' } };
  const valid = { ...receipt(record), id: balance.id };
  expect(verifyReceipt(valid, job)).toBe('completed');
  expect(() => verifyReceipt(valid, { ...job, match: { ...balance, seed: 99 } })).toThrow();
});
