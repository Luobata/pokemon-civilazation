import { EventEmitter, getEventListeners } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';
import { runJobs, runWorkerCli } from '../../tools/balance-run.ts';
import type { BalanceJob } from '../../tools/balance-run.ts';

const fork = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), fork }));

class Worker extends EventEmitter {
  connected = true;
  kill = vi.fn();
  send = vi.fn();
  finish(index = 0) { this.emit('message', { type: 'done', index, status: 'completed', ms: 5 }); }
}

const jobs = [{ case: { id: 'first' } }, { case: { id: 'second' } }] as BalanceJob[];
afterEach(() => { fork.mockReset(); vi.useRealTimers(); });

test('the batch drains all workers before resolving and unregisters cancellation', async () => {
  const a = new Worker(), b = new Worker(), controller = new AbortController();
  fork.mockReturnValueOnce(a).mockReturnValueOnce(b);
  const settled = vi.fn();
  const run = runJobs(jobs, 2, undefined, controller.signal).then(settled);
  a.finish();
  b.finish(1);
  a.emit('close', 0, null);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  b.emit('close', 0, null);
  await run;
  expect(settled).toHaveBeenCalledWith([{ status: 'completed', ms: 5 }, { status: 'completed', ms: 5 }]);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

test('cancellation stops dispatch, ignores late replies and keeps the first error through escalation', async () => {
  vi.useFakeTimers();
  const child = new Worker(), controller = new AbortController(), onDone = vi.fn();
  fork.mockReturnValue(child);
  const failure = new Error('first failure');
  const run = runJobs(jobs, 1, onDone, controller.signal);
  controller.abort(failure);
  child.finish();
  child.emit('error', new Error('late IPC error'));
  expect(child.send).toHaveBeenCalledTimes(1);
  expect(onDone).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  vi.advanceTimersByTime(250);
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
  child.emit('close', null, 'SIGKILL');
  await expect(run).rejects.toBe(failure);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

test('a failed second fork cleans up the first worker, and a pre-cancelled batch never forks', async () => {
  const child = new Worker(), controller = new AbortController();
  fork.mockReturnValueOnce(child).mockImplementationOnce(() => { throw new Error('fork failed'); });
  const run = runJobs(jobs, 2, undefined, controller.signal);
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  child.emit('close', null, 'SIGTERM');
  await expect(run).rejects.toThrow('fork failed');
  controller.abort(new Error('cancelled before launch'));
  await expect(runJobs(jobs, 2, undefined, controller.signal)).rejects.toThrow('cancelled before launch');
  expect(fork).toHaveBeenCalledTimes(2);
});

test('a batch worker that ignores graceful shutdown cannot retain the slot indefinitely', async () => {
  vi.useFakeTimers();
  const child = new Worker();
  fork.mockReturnValue(child);
  const run = runJobs(jobs.slice(0, 1), 1, undefined, new AbortController().signal);
  child.finish();
  expect(child.send.mock.lastCall?.[0]).toEqual({ type: 'exit' });
  vi.advanceTimersByTime(1250);
  expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  child.emit('close', null, 'SIGKILL');
  await expect(run).rejects.toThrow(/shutdown timed out/);
});

const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
const listeners = () => signals.map(name => process.listeners(name));

test.each(signals)('CLI drains before relaying %s and removes only its own handlers', async name => {
  const before = listeners(), child = new Worker();
  fork.mockReturnValue(child);
  const relay = vi.spyOn(process, 'kill').mockImplementation(() => true);
  try {
    const pending = runWorkerCli(async signal => { await runJobs(jobs, 1, undefined, signal); });
    process.listeners(name).at(-1)!(name);
    process.listeners('SIGINT').at(-1)!('SIGINT');
    child.finish();
    expect(child.send).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(relay).not.toHaveBeenCalled();
    child.emit('close', null, 'SIGTERM');
    await pending;
    expect(listeners()).toEqual(before);
    expect(relay).toHaveBeenCalledExactlyOnceWith(process.pid, name);
  } finally { relay.mockRestore(); }
});

test('CLI keeps an earlier worker failure when interrupted during cleanup', async () => {
  const before = listeners(), child = new Worker();
  fork.mockReturnValue(child);
  const relay = vi.spyOn(process, 'kill').mockImplementation(() => true);
  try {
    const pending = runWorkerCli(async signal => { await runJobs(jobs, 1, undefined, signal); });
    child.emit('error', new Error('first failure'));
    process.listeners('SIGTERM').at(-1)!('SIGTERM');
    child.emit('close', null, 'SIGKILL');
    await expect(pending).rejects.toThrow('first failure');
    expect(relay).not.toHaveBeenCalled();
    expect(listeners()).toEqual(before);
  } finally { relay.mockRestore(); }
});

test('CLI restores listeners on success and before any worker starts', async () => {
  const before = listeners();
  await runWorkerCli(async () => {});
  expect(listeners()).toEqual(before);
  await expect(runWorkerCli(async () => { throw new Error('invalid flags'); })).rejects.toThrow('invalid flags');
  expect(listeners()).toEqual(before);
});
