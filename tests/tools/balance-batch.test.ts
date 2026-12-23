import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { parseBatch, runBatch } from '../../tools/balance-batch.ts';
import { checkRecord, verifiedRows } from '../../tools/balance-integrity.ts';
import { loadBalance } from '../../tools/balance-report.ts';
import { balanceCases, describeRun, finalizeRun, prepareRun, runJobs } from '../../tools/balance-run.ts';
import { leaderBalanceCases, parseLeaderBalanceArgs } from '../../tools/leader-balance.ts';

const scratch = mkdtempSync(join(tmpdir(), 'balance-batch-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const ids = ['s1-aggressive-r0', 's1-aggressive-r8'];
const args = ['--preset', 'sweep', '--gameplay', '29', '--size', '16x12', '--players', '2', '--seeds', '1', '--rounds', '100',
  '--workers', '1', '--cases', ids.join(','), '--batch', '1'];
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

test('explicit bounds, selections and small-map schedule', () => {
  const flags = parseBatch([...args, '--out', scratch]);
  for (const invalid of [[], ['--out', scratch], [...args, '--batch', '2'], [...args, '--resume', 'yes', '--reuse', scratch]]) {
    expect(() => parseBatch([...invalid, '--out', scratch])).toThrow();
  }
  for (const selection of [[], [ids[0], ids[0]], ['s1-mix0-r0'], ['s2-aggressive-r0']]) {
    expect(() => describeRun(scratch, { ...flags, patch: null }, selection)).toThrow();
  }
  for (const version of [29, 30] as const) {
    const leader = parseLeaderBalanceArgs(['--seeds', '2', '--seed-start', '31', '--expansion', 'true', '--eras', 'simple',
      '--gameplay', String(version), '--round-limit', '100']);
    const cases = balanceCases({ ...flags.config, width: 24, height: 16, players: 4, seeds: [31, 32], gameplay: version });
    expect(cases).toHaveLength(54);
    expect(cases.map(item => item.setup)).toEqual(leaderBalanceCases(leader.config).map(item => item.setup));
  }
});

test('real jobs match legacy output, resume and reuse only sealed compatible games', async () => {
  const root = join(scratch, 'batch'), legacy = join(scratch, 'legacy'), copy = join(scratch, 'copy');
  const start = [...args, '--out', root], resume = [...start, '--resume', 'yes'];
  const flags = parseBatch(start);
  const run = prepareRun(legacy, { ...flags, patch: null, command: ['node', 'tools/balance-run.ts'] });
  const jobs = run.jobs.filter(job => ids.includes(job.case.id));
  finalizeRun(legacy, { ...run.manifest, games: jobs.length }, jobs, await runJobs(jobs, 1), 0);
  expect(() => loadBalance(legacy)).toThrow(/incomplete/);
  await expect(runBatch(start)).resolves.toMatchObject({ played: 1, remaining: 1 });
  expect(() => verifiedRows(root, true)).toThrow(/incomplete/);
  await expect(runBatch(resume)).resolves.toMatchObject({ played: 1, reused: 1, remaining: 0 });
  expect(() => loadBalance(root)).toThrow(/diagnostic sample/);
  const file = 'games/' + ids[0] + '.json';
  for (const name of [file, 'games/' + ids[1] + '.json', 'metrics.jsonl', 'curves.jsonl']) {
    expect(read(root, name)).toBe(read(legacy, name));
  }
  await expect(runBatch([...args, '--out', copy, '--reuse', root])).resolves.toMatchObject({ played: 0, reused: 2 });
  await expect(runBatch([...args, '--out', join(scratch, 'old'), '--reuse', legacy])).rejects.toThrow();
  const original = read(root, file), record = JSON.parse(original);
  for (const change of [{ status: 'defect' }, { exception: 'bad' }, { rejections: { defect: 1 } }, { rotation: 1 }, { seed: 2 }]) {
    expect(() => checkRecord({ ...record, result: { ...record.result, ...change } }, jobs[0].case)).toThrow();
  }
  for (const extra of [['--eras', 'full'], ['--dex-mode', 'rotation'], ['--vision-occlusion', 'peaks']]) {
    await expect(runBatch([...resume, ...extra])).rejects.toThrow(/drift/);
  }
  const firstError = read(root, 'first-error.json');
  writeFileSync(join(root, file), read(root, 'games/' + ids[1] + '.json'));
  await expect(runBatch(resume)).rejects.toThrow(/case conflict/);
  writeFileSync(join(root, file), original + ' ');
  await expect(runBatch(resume)).rejects.toThrow(/receipt conflict/);
  writeFileSync(join(root, file), original.slice(0, 100));
  await expect(runBatch(resume)).resolves.toMatchObject({ played: 1, reused: 1 });
  expect(read(root, file)).toBe(original);
  renameSync(join(root, file), join(scratch, 'lost.json'));
  await expect(runBatch(resume)).resolves.toMatchObject({ played: 1, reused: 1 });
  expect(read(root, file)).toBe(original);
  expect(read(root, 'first-error.json')).toBe(firstError);
  writeFileSync(join(copy, 'metrics.jsonl'), '');
  await expect(runBatch([...args, '--out', copy, '--resume', 'yes'])).rejects.toThrow(/metrics.jsonl/);
  expect(verifiedRows(root, true).games).toHaveLength(2);
}, 120_000);
