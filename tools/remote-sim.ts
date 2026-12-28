/** Opt-in SSH simulation transport. No remote checkout, npm install or persistent agent. */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Receipt, Task } from './remote-shard.ts';
import type { JsonValue } from '../src/core/snapshot.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SSH = ['-T', '-oBatchMode=yes', '-oConnectTimeout=8', '-oServerAliveInterval=10', '-oServerAliveCountMax=2'];
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
type Host = { name: string; node: string };
export type RemoteOptions = { hosts: string; fallbackLocal?: boolean; timeout?: number; remoteWorkers?: number };

export function parseHosts(hosts: string): Host[] {
  const seen = new Set<string>();
  return hosts.split(',').map(entry => {
    const [name, node = 'node', ...other] = entry.split('=');
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(name) || (node !== 'node' && !/^\/[\w./+@-]+$/.test(node)) || other.length || seen.has(name)) {
      throw new Error(`invalid or duplicate SSH host (alias[=/absolute/node]): ${entry}`);
    }
    seen.add(name);
    return { name, node };
  });
}

export function partition<T>(items: T[], count: number): T[][] {
  return Array.from({ length: Math.min(count, items.length) }, (_, i) => items.filter((_, j) => j % count === i));
}

// Only ship engine inputs, including uncommitted rules when checking the working tree.
function archive(tree: string, balance: boolean): Buffer {
  const files = ['src/core', 'src/content', 'src/ai'].flatMap(dir =>
    readdirSync(join(tree, dir), { recursive: true, withFileTypes: true })
      .filter(file => file.isFile() && file.name.endsWith('.ts'))
      .map(file => relative(tree, join(file.parentPath, file.name))));
  const modules = ['leader-balance', 'rejections', 'statistics', 'telemetry', ...(balance ? ['balance-run', 'balance-metrics', 'patch'] : [])];
  return execFileSync('tar', ['-czf', '-', '-C', tree, 'package.json', ...files, ...modules.map(m => `tools/${m}.ts`),
    '-C', ROOT, 'tools/remote-shard.ts'], { maxBuffer: 64 << 20 });
}

async function probe(host: Host, signal: AbortSignal, workers?: number) {
  const { stdout } = await promisify(execFile)('ssh', [...SSH, host.name,
    `${host.node} -e 'const os=require("os");console.log(JSON.stringify({name:os.hostname(),cores:os.availableParallelism(),load:os.loadavg()[0],node:process.version}))'`],
  { timeout: 15000, signal });
  const info = JSON.parse(stdout);
  const capacity = Math.floor(info.cores - info.load);
  if (!Number.isFinite(capacity) || capacity < 1 || !/^v(?:22\.(?:1[89]|[2-9]\d)|2[4-9]|[3-9]\d)\./.test(info.node)) throw new Error(`unavailable: ${stdout.trim()}`);
  const limit = Math.min(capacity, workers ?? Math.max(1, Math.floor(info.cores / 2)));
  console.log(`probe ${host.name}: ${stdout.trim()} workers=${limit}`);
  return { ...host, workers: limit, info };
}

export function verifyReceipt(receipt: Receipt, task: Task | undefined): string {
  const { id, data, ms, sha256 } = receipt;
  if (!task || task.match.id !== id || !Number.isFinite(ms) || ms < 0 || sha(data) !== sha256) throw new Error(`unexpected case or checksum mismatch: ${id}`);
  const parsed = JSON.parse(data);
  if (task.kind === 'smoke') {
    if (parsed.id !== id || parsed.status !== 'completed') throw new Error(`wrong or incomplete smoke result: ${id}`);
    return parsed.status;
  }
  if (JSON.stringify(parsed.case) !== JSON.stringify(task.match) || parsed.result?.id !== id || typeof parsed.result.status !== 'string') throw new Error(`wrong balance result: ${id}`);
  return parsed.result.status;
}

async function shard(host: Awaited<ReturnType<typeof probe>>, bundle: Buffer, tasks: Task[], timeout: number, signal: AbortSignal) {
  const { name, node, workers } = host;
  const input = Buffer.from(JSON.stringify({ workers, tasks }));
  // Exact-length reads keep the channel open as a disconnect watchdog. Never interpolate user paths or flags.
  const command = `set -eu; d=$(mktemp -d /tmp/civ-remote-sim.XXXXXXXX); trap 'rm -rf -- "$d"' EXIT; cd "$d";
    head -c ${bundle.length} > src.tgz; head -c ${input.length} > tasks.json;
    echo '${sha(bundle)}  src.tgz' | sha256sum -c - >&2; echo '${sha(input)}  tasks.json' | sha256sum -c - >&2;
    tar -xzf src.tgz; timeout -k 5 ${timeout} ${node} tools/remote-shard.ts`;
  console.log(`dispatch ${name}: ${tasks.length} cases, ${workers} workers, timeout ${timeout}s`);
  const child = spawn('ssh', [...SSH, name, command], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise<number | null>(done => child.on('close', done));
  let error: Error | undefined;
  child.on('error', e => { error = e; });
  child.stdin.on('error', e => { error = e; });
  const stop = () => child.stdin.end();
  signal.addEventListener('abort', stop, { once: true });
  const deadline = setTimeout(() => { error = new Error('SSH timeout'); child.kill(); }, (timeout + 30) * 1000);
  const pending = new Map(tasks.map(task => [task.match.id, task]));
  const results = new Map<string, Receipt & { status: string }>();
  try {
    child.stdin.write(bundle);
    child.stdin.write(input);
    for await (const line of createInterface({ input: child.stdout })) {
      const receipt = JSON.parse(line) as Receipt;
      const status = verifyReceipt(receipt, pending.get(receipt.id));
      pending.delete(receipt.id);
      results.set(receipt.id, { ...receipt, status });
      console.log(`[${name} ${results.size}/${tasks.length}] ${receipt.id} ${status} ${receipt.ms}ms ${receipt.sha256}`);
    }
    const code = await closed;
    signal.throwIfAborted();
    if (error || code !== 0 || pending.size) throw error ?? new Error(`SSH exit ${code}${code === 124 ? ' (timeout)' : ''}, ${pending.size} missing`);
    return results;
  } catch (cause) {
    throw new Error(`${name}: ${cause}`, { cause });
  } finally {
    stop();
    await closed;
    clearTimeout(deadline);
    signal.removeEventListener('abort', stop);
  }
}

export async function distribute(tree: string, tasks: Task[], options: RemoteOptions, signal: AbortSignal) {
  const timeout = options.timeout ?? 3600;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || (options.remoteWorkers !== undefined &&
    (!Number.isSafeInteger(options.remoteWorkers) || options.remoteWorkers < 1))) throw new Error('positive timeout and workers required');
  if (!tasks.length || new Set(tasks.map(t => t.match.id)).size !== tasks.length) throw new Error('empty or duplicate schedule');
  const hosts = parseHosts(options.hosts);
  const probes = await Promise.allSettled(hosts.map(host => probe(host, signal, options.remoteWorkers)));
  const live = probes.flatMap((result, index) => {
    if (result.status === 'fulfilled') return [result.value];
    console.error(`probe failed ${hosts[index].name}: ${result.reason}`);
    return [];
  });
  signal.throwIfAborted();
  if (!live.length) throw new Error('no remote hosts available');
  const bundle = archive(tree, tasks[0].kind === 'balance');
  console.log(`archive ${bundle.length} bytes sha256=${sha(bundle)}`);
  const abort = new AbortController();
  const lease = AbortSignal.any([signal, abort.signal]);
  const parts = partition(tasks, live.length);
  const runs = parts.map((part, i) => shard(live[i], bundle, part, timeout, lease));
  try {
    const results = new Map((await Promise.all(runs)).flatMap(map => [...map]));
    return { results, hosts: parts.map((part, i) => ({ ...live[i], cases: part.map(t => t.match.id) })) };
  } catch (error) {
    abort.abort();
    await Promise.allSettled(runs);
    signal.throwIfAborted();
    throw error;
  }
}

export function checksums(dir: string, names: string[]): void {
  writeFileSync(join(dir, 'SHA256SUMS'), names.sort().map(name => `${sha(readFileSync(join(dir, name)))}  ${name}\n`).join(''));
}

async function balance(args: string[], options: RemoteOptions) {
  const { parseBalanceArgs, prepareRun, finalizeRun, runJobs, runWorkerCli } = await import('./balance-run.ts');
  if (!args.includes('--preset')) throw new Error('explicit --preset required; gate needs separate authorization');
  parseHosts(options.hosts);
  const flags = parseBalanceArgs(args);
  const { out, preset, config } = flags;
  const workers = args.includes('--workers') ? flags.workers : Math.min(16, Math.ceil(availableParallelism() / 4));
  const patch = flags.patch ? { file: resolve(flags.patch), value: JSON.parse(readFileSync(flags.patch, 'utf8')) as Record<string, JsonValue> } : null;
  await runWorkerCli(async signal => {
    const start = Date.now();
    const { manifest, jobs } = prepareRun(out, { preset, config, workers, patch, command: process.argv.slice(1) });
    const tasks: Task[] = jobs.map(job => ({ kind: 'balance', match: job.case, patch: job.patch }));
    let timings;
    const run = await distribute(ROOT, tasks, { ...options, remoteWorkers: workers }, signal).catch(error => {
      if (signal.aborted || !options.fallbackLocal) throw error;
      console.warn(`remote failed, falling back locally: ${error}`);
    });
    if (run) {
      timings = jobs.map(job => {
        const receipt = run.results.get(job.case.id)!;
        writeFileSync(job.file, receipt.data);
        return { status: receipt.status, ms: receipt.ms };
      });
    } else timings = await runJobs(jobs, workers, undefined, signal);
    writeFileSync(join(out, 'remote.json'), JSON.stringify(run?.hosts ?? [], null, 2));
    const done = finalizeRun(out, manifest, jobs, timings, Date.now() - start);
    checksums(out, ['manifest.json', 'remote.json', 'metrics.jsonl', 'curves.jsonl', ...jobs.map(j => `games/${j.case.id}.json`)]);
    console.log(JSON.stringify({ out, games: done.games, statuses: done.statuses, wallSeconds: done.wallSeconds }));
    if (done.statuses?.completed !== jobs.length) process.exitCode = 1;
  });
}

async function cli() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'smoke') {
    const { runSmoke, parseSmokeArgs } = await import('./smoke-parallel.ts');
    const parsed = parseSmokeArgs(args);
    if (!parsed.hosts) throw new Error('--hosts required');
    process.exitCode = await runSmoke(parsed);
  } else if (mode === 'balance-run') {
    const options: RemoteOptions = { hosts: process.env.CIV_REMOTE_SIM_HOSTS ?? '' };
    const forwarded: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--hosts') options.hosts = args[++i];
      else if (args[i] === '--fallback-local') options.fallbackLocal = true;
      else if (args[i] === '--timeout') options.timeout = Number(args[++i]);
      else forwarded.push(args[i]);
    }
    if (!options.hosts) throw new Error('--hosts required');
    await balance(forwarded, options);
  } else throw new Error('use smoke or balance-run --hosts alias[,alias] ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) cli().catch(error => { console.error(error); process.exitCode = 1; });
