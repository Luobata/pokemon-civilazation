import process from 'node:process';
import console from 'node:console';
// Long tests run once, outside game-kit's 300 s per-stage process. The stage command is read-only.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const stages = Object.keys(json(join(root, 'game-factory.json')).commands);
function revision() {
  if (git('status', '--porcelain', '--untracked-files=all')) throw Error('Use a clean worktree for factory checks');
  return { commit: git('rev-parse', 'HEAD'), lock: hash(join(root, 'package-lock.json')), node: process.version };
}
function checkedPath(dir, name) {
  const path = resolve(dir, name);
  if (!path.startsWith(dir + sep) || realpathSync(path) !== path || !lstatSync(path).isFile() || !lstatSync(path).size)
    throw Error('Missing or unsafe evidence file: ' + name);
  return path;
}
function same(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error('Revision or evidence digest mismatch');
}
function record(dir, stage) {
  const filename = stage + '.json';
  const data = json(checkedPath(dir, filename));
  if (data.pass !== true || !data.files?.length || !Array.isArray(data.files)) throw Error('Missing stage evidence');
  return { ...revision(), stage, hashes: Object.fromEntries([filename, ...data.files].map(name => [name, hash(checkedPath(dir, name))])) };
}
function prepare(output) {
  const before = revision();
  mkdirSync(output, { recursive: true });
  const log = join(output, 'full.log');
  const fd = openSync(log, 'wx', 0o600);
  const command = ['run', 'check:full', '--', '--pw-workers', '3', '--smoke-workers', '5'];
  const result = spawnSync('npm', command, { cwd: root, stdio: ['ignore', fd, fd],
    env: { ...process.env, VITEST_MAX_WORKERS: '5' } });
  closeSync(fd);
  if (result.error || result.status !== 0) throw result.error ?? Error('Full gate failed. See ' + log);
  same(revision(), before);
  writeFileSync(join(output, 'full.json'), JSON.stringify({ ...before, gate: 'check:full', exit: 0, sha256: hash(log) }) + '\n', { flag: 'wx' });
}
const [action, arg] = process.argv.slice(2);
if (action === 'prepare') {
  if (!arg || resolve(arg) === root || resolve(arg).startsWith(root + sep)) throw Error('Supply an external output directory');
  prepare(resolve(arg));
} else {
  const stage = action === 'bind' ? arg : action;
  if (!stages.includes(stage) || (action !== 'bind' && stage !== process.env.GAME_STAGE)) throw Error('Wrong stage');
  const dir = realpathSync(join(process.env.GAME_ORDER_DIR, 'evidence'));
  const receipt = join(dir, stage + '.sha256.json');
  const data = record(dir, stage);
  if (stage === 'qa') {
    if (!data.hashes['full.log'] || !data.hashes['full.json']) throw Error('Missing QA gate receipts');
    same(json(join(dir, 'full.json')), { ...revision(), gate: 'check:full', exit: 0, sha256: data.hashes['full.log'] });
  }
  if (action === 'bind') writeFileSync(receipt, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  else same(json(checkedPath(dir, stage + '.sha256.json')), data);
  console.log(stage, data.commit, Object.keys(data.hashes).length, 'files verified');
}
