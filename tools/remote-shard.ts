/** Runs inside a private, ephemeral SSH directory. Threads never outlive this process. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import type { BalanceJob } from './balance-run.ts';
import type { LeaderBalanceCase } from './leader-balance.ts';

export type Task = { kind: 'smoke'; match: LeaderBalanceCase } | { kind: 'balance'; match: BalanceJob['case']; patch: BalanceJob['patch'] };
export type Receipt = { id: string; ms: number; sha256: string; data: string };

if (isMainThread) {
  // SSH holds stdin open as a lease after sending the exact number of archive bytes.
  process.stdin.on('end', () => process.exit(1)).resume();
  const { tasks, workers } = JSON.parse(readFileSync('tasks.json', 'utf8')) as { tasks: Task[]; workers: number };
  let next = 0;
  for (let i = 0; i < Math.min(tasks.length, workers); i++) {
    const worker = new Worker(new URL(import.meta.url));
    const dispatch = () => worker.postMessage(tasks[next++] ?? null);
    worker.on('message', (receipt: Receipt) => {
      console.log(JSON.stringify(receipt));
      dispatch();
    });
    worker.on('exit', code => { if (code) process.exit(code); });
    dispatch();
  }
  process.stdin.unref();
} else {
  parentPort!.on('message', async (task: Task | null) => {
    if (!task) return parentPort!.close();
    const start = Date.now(), id = task.match.id;
    let data: string;
    if (task.kind === 'smoke') {
      const { simulateLeaderCase } = await import('./leader-balance.ts');
      data = JSON.stringify(simulateLeaderCase(task.match), null, 2);
    } else {
      const { playJob } = await import('./balance-run.ts');
      const file = `${id}.json`;
      playJob({ case: task.match, patch: task.patch, file });
      data = readFileSync(file, 'utf8');
    }
    parentPort!.postMessage({ id, ms: Date.now() - start, sha256: createHash('sha256').update(data).digest('hex'), data });
  });
}
