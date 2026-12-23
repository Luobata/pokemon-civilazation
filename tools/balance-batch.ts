/** Opt-in, one bounded batch per invocation. See docs/tech/testing.md. */
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { contentFor } from '../src/content/units.ts';
import { describeRun, finalizeRun, parseBalanceArgs, runJobs } from './balance-run.ts';
import type { BalanceGameRecord, BalanceJob, BalanceManifest } from './balance-run.ts';
import { checkDirectory, checkReceipt, checkRecord, digest, initialManifest, regular, verifiedRows } from './balance-integrity.ts';
import type { Receipt } from './balance-integrity.ts';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const usage = 'node tools/balance-batch.ts --preset sweep --workers 1 --out DIR --batch N [--resume yes | --reuse DIR] [--cases id,id] [balance-run options]';
export function parseBatch(args: string[]) {
  const controls = new Map<string, string>(), run: string[] = [], command = ['node', 'tools/balance-batch.ts'];
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!value || value.startsWith('--') || controls.has(key)) throw new Error(usage);
    if (['--batch', '--resume', '--reuse', '--cases'].includes(key)) controls.set(key, value);
    else run.push(key, value);
    if (!['--batch', '--resume', '--reuse', '--out'].includes(key)) command.push(key, value);
  }
  const batch = Number(controls.get('--batch')), resume = controls.has('--resume'), reuse = controls.get('--reuse');
  if (!Number.isSafeInteger(batch) || batch < 1 || !run.includes('--preset') || !run.includes('--workers') ||
      (resume && (controls.get('--resume') !== 'yes' || reuse))) throw new Error(usage);
  return { ...parseBalanceArgs(run), batch, resume, reuse, selection: controls.get('--cases')?.split(','), command };
}

// Direct Node execution uses no build bundle. Hash the actual inputs, including uncommitted tools and data.
function inputs() {
  const files = ['package.json', 'package-lock.json'];
  for (const dir of ['src', 'tools']) {
    for (const name of readdirSync(join(repo, dir), { recursive: true, encoding: 'utf8' })) {
      const path = join(dir, name);
      if (!lstatSync(join(repo, path)).isDirectory()) files.push(path);
    }
  }
  return Object.fromEntries(files.sort().map(file => {
    const path = join(repo, file);
    if (!lstatSync(path).isFile()) throw new Error(`unexpected input: ${path}`);
    return [file, digest(readFileSync(path))];
  }));
}
let nodeHash: string | undefined;
function makePlan(flags: ReturnType<typeof parseBatch>) {
  const bytes = flags.patch ? regular(flags.patch) : null;
  const patch = flags.patch ? { file: resolve(flags.patch), value: JSON.parse(bytes!) } : null;
  const { manifest, jobs } = describeRun(flags.out, { ...flags, patch }, flags.selection);
  if (!manifest.gitHead || manifest.gitDirty === null) throw new Error('Git identity unavailable');
  const identity = {
    format: 1, ...manifest, started: null, files: inputs(), patchBytes: bytes && digest(bytes),
    trackedChanges: digest(execFileSync('git', ['diff', '--no-ext-diff', '--binary', 'HEAD'], { cwd: repo, maxBuffer: 128 << 20 })),
    content: digest(JSON.stringify(contentFor(jobs[0].case.setup))), selection: flags.selection ?? null,
    runtime: { platform: process.platform, arch: process.arch, kernel: release(), versions: process.versions,
      nodeSha256: nodeHash ??= digest(readFileSync(process.execPath)), flags: digest(JSON.stringify(process.execArgv)),
      options: digest(process.env.NODE_OPTIONS ?? ''),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale },
  };
  manifest.checkpoint = { fingerprint: digest(JSON.stringify(identity)), selection: identity.selection };
  return { plan: { identity, manifest }, jobs };
}
type Plan = ReturnType<typeof makePlan>['plan'];
function requirePlan(root: string, expected: Plan): Plan {
  const plan: Plan = JSON.parse(regular(join(root, 'plan.json')));
  const actual: BalanceManifest = JSON.parse(regular(join(root, 'manifest.json')));
  if (!equal(plan.identity, expected.identity) ||
      !equal(plan.manifest, { ...expected.manifest, started: plan.manifest.started }) ||
      !equal(initialManifest(actual), plan.manifest)) throw new Error('manifest or run identity drift; use a new directory');
  return plan;
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
function archive(file: string, destination: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`not a regular file: ${file}`);
  renameSync(file, destination);
}
function recordFailure(root: string, attempt: string, message: string) {
  const line = JSON.stringify({ at: new Date().toISOString(), attempt, message }) + '\n';
  writeFileSync(join(attempt, 'errors.jsonl'), line, { flag: 'a' });
  if (!existsSync(join(root, 'first-error.json'))) writeFileSync(join(root, 'first-error.json'), line, { flag: 'wx' });
}

/** A missing seal or torn file is a cache miss. A valid but different case or byte stream is a conflict. */
function inspect(root: string, job: BalanceJob, fingerprint: string, attempt: string): Receipt | null {
  const id = job.case.id, receipt = join(root, 'receipts', id + '.json');
  if (!existsSync(job.file) && !existsSync(receipt)) return null;
  try {
    const raw = regular(job.file);
    const record: BalanceGameRecord = JSON.parse(raw);
    checkRecord(record, job.case);
    return checkReceipt(root, id, fingerprint, raw);
  } catch (error) {
    if (/conflict:/.test(String(error))) throw error;
    recordFailure(root, attempt, `${id}: ${String(error)}`);
    archive(job.file, join(attempt, id + '.invalid'));
    archive(receipt, join(attempt, id + '.receipt'));
    return null;
  }
}

class BatchInterrupted extends Error {
  signal: NodeJS.Signals;
  constructor(signal: NodeJS.Signals) {
    super(`batch interrupted by ${signal}`);
    this.signal = signal;
  }
}

export async function runBatch(args: string[]) {
  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => controller.abort(new BatchInterrupted(signal));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.on(name, interrupt);
  try { return await executeBatch(args, controller.signal); }
  finally { for (const name of signals) process.off(name, interrupt); }
}

async function executeBatch(args: string[], signal: AbortSignal) {
  const startedAt = new Date().toISOString(), start = performance.now();
  const timing = () => ({ startedAt, endedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - start) });
  const flags = parseBatch(args), root = resolve(flags.out);
  const { plan, jobs } = makePlan(flags);
  const fingerprint = plan.manifest.checkpoint!.fingerprint;
  const ids = jobs.map(job => job.case.id);
  const unchanged = () => {
    if (makePlan(flags).plan.manifest.checkpoint!.fingerprint !== fingerprint) throw new Error('inputs changed during batch');
  };
  if (flags.reuse) {
    requirePlan(flags.reuse, plan);
    verifiedRows(flags.reuse, true);
  }
  if (!flags.resume) {
    mkdirSync(dirname(root), { recursive: true });
    mkdirSync(root);
  }
  if (!lstatSync(root).isDirectory()) throw new Error('expected a real output directory');
  // Linux flock on an inherited open file description. The parent holds it until close, even on abrupt exit.
  const fd = openSync(root, 'r');
  let attempt: string | undefined;
  let played = 0, playedMs = 0;
  try {
    if (spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] }).status !== 0) {
      throw new Error('output busy or flock unavailable');
    }
    if (!flags.resume) {
      for (const dir of ['games', 'receipts', 'attempts']) mkdirSync(join(root, dir));
      writeFileSync(join(root, 'plan.json'), json(plan), { flag: 'wx' });
      writeFileSync(join(root, 'manifest.json'), json(plan.manifest), { flag: 'wx' });
    }
    if (!lstatSync(join(root, 'attempts')).isDirectory()) throw new Error('invalid attempts directory');
    attempt = mkdtempSync(join(root, 'attempts', Date.now() + '-'));
    const work = attempt;
    writeFileSync(join(work, 'invocation.json'), json({ args, at: startedAt }));
    const { manifest } = requirePlan(root, plan);
    for (const dir of ['games', 'receipts']) checkDirectory(join(root, dir), ids);
    const valid = new Map<string, Receipt>(), pending: BalanceJob[] = [];
    for (const job of jobs) {
      const id = job.case.id;
      if (flags.reuse) {
        const raw = regular(join(flags.reuse, 'games', id + '.json'));
        const receipt = checkReceipt(flags.reuse, id, fingerprint, raw);
        writeFileSync(job.file, raw, { flag: 'wx' });
        writeFileSync(join(root, 'receipts', id + '.json'), json(receipt), { flag: 'wx' });
      }
      const receipt = inspect(root, job, fingerprint, work);
      if (receipt) valid.set(id, receipt);
      else pending.push({ ...job, file: join(work, id + '.json') });
    }
    const batch = pending.slice(0, flags.batch);
    const finish = () => {
      const summary = { out: root, sample: Boolean(flags.selection), planned: jobs.length, completed: valid.size,
        played, playedMs, reused: jobs.length - pending.length, remaining: jobs.length - valid.size, ...timing() };
      writeFileSync(join(work, 'summary.json'), json(summary));
      return summary;
    };
    const current = JSON.parse(regular(join(root, 'manifest.json'))) as BalanceManifest;
    if (current.finished && !pending.length) {
      verifiedRows(root, true);
      return finish();
    }
    for (const file of ['manifest.json', 'metrics.jsonl', 'curves.jsonl']) {
      const path = join(root, file);
      if (file === 'manifest.json') {
        writeFileSync(join(work, 'previous.json'), regular(path));
        writeFileSync(join(work, 'open.json'), json(manifest));
        renameSync(join(work, 'open.json'), path);
      } else archive(path, join(work, file));
    }
    await runJobs(batch, flags.workers, (done, total, job, status, ms) => {
      const id = job.case.id, raw = regular(job.file);
      checkRecord(JSON.parse(raw), job.case);
      unchanged();
      const receipt = { fingerprint, id, sha256: digest(raw), ms };
      writeFileSync(join(root, 'receipts', id + '.json'), json(receipt), { flag: 'wx' });
      renameSync(job.file, join(root, 'games', id + '.json'));
      valid.set(id, receipt);
      played++;
      playedMs += ms;
      console.log(`${done}/${total} ${id} ${status} ${ms}ms`);
    }, signal);
    signal.throwIfAborted();
    unchanged();
    if (valid.size === jobs.length) {
      for (const job of jobs) checkReceipt(root, job.case.id, fingerprint, regular(job.file));
      const timings = ids.map(id => ({ status: 'completed', ms: valid.get(id)!.ms }));
      finalizeRun(work, manifest, jobs, timings, Date.now() - Date.parse(manifest.started));
      for (const file of ['metrics.jsonl', 'curves.jsonl', 'manifest.json']) renameSync(join(work, file), join(root, file));
      verifiedRows(root, true);
    }
    return finish();
  } catch (error) {
    if (attempt) {
      const message = String((error as Error).stack ?? error);
      recordFailure(root, attempt, message);
      writeFileSync(join(attempt, 'summary.json'), json({ ...timing(), played, playedMs, error: message,
        signal: error instanceof BatchInterrupted ? error.signal : null }));
    }
    throw error;
  } finally { closeSync(fd); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const summary = await runBatch(process.argv.slice(2));
    console.log(JSON.stringify(summary));
    if (summary.remaining) process.exitCode = 2;
  } catch (error) {
    if (!(error instanceof BatchInterrupted)) throw error;
    // Preserve the actual signal for the supervising process, after reaping and unlocking.
    process.kill(process.pid, error.signal);
  }
}
