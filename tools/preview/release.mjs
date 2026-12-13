import process from 'node:process';
import console from 'node:console';
// Installed outside the tracked checkout. Only operator-approved hashes may become active.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, symlinkSync, writeFileSync, copyFileSync, constants } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const requireValue = (ok, message) => { if (!ok) throw Error(message); };
function verifyFile(file, hash) {
  requireValue(/^[a-f0-9]{64}$/.test(hash) && lstatSync(file).isFile() && sha(file) === hash, 'Digest mismatch: ' + file);
}
function manifest(root) {
  const files = readdirSync(root, { recursive: true }).sort();
  return files.flatMap(name => {
    const file = join(root, name), info = lstatSync(file);
    requireValue(info.isDirectory() || info.isFile(), 'Unexpected file type');
    return info.isFile() ? [[name, sha(file)]] : [];
  });
}
function extract(zip, hash, data) {
  verifyFile(zip, hash);
  const dir = mkdtempSync(join(data, 'releases', 'version-'));
  const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
  requireValue(names.every(name => !name.startsWith('/') && !name.split('/').includes('..')), 'Invalid archive path');
  execFileSync('unzip', ['-q', zip, '-d', dir]);
  verifyFile(zip, hash);
  const meta = read(join(dir, 'release.json')), web = read(join(dir, 'www/.build-info.json'));
  requireValue(/^[0-9a-f]{40}$/.test(meta.commit) && web.commit === meta.commit && meta.lock === web.lock, 'Mixed bundle');
  verifyFile(join(dir, 'package-lock.json'), meta.lock);
  for (const name of ['www/index.html', 'www/guide.html', 'www/editor.html', 'www/multiplayer.html',
    'server/server.ts', 'tools/preview/server.ts', 'src/core/game.ts', 'package.json']) {
    requireValue(lstatSync(join(dir, name)).isFile(), 'Missing ' + name);
  }
  return { dir, commit: meta.commit, lock: meta.lock, files: manifest(dir) };
}
function switchTo(data, dir) {
  const next = join(data, '.next-' + randomUUID());
  symlinkSync(relative(data, dir), next);
  renameSync(next, join(data, 'current'));
}
function saveArchive(data, zip, hash) {
  const archive = join(data, 'archives', hash + '.zip');
  if (!existsSync(archive)) copyFileSync(zip, archive, constants.COPYFILE_EXCL);
  verifyFile(archive, hash);
}
function install(data, bundle, hash, version) {
  saveArchive(data, bundle, hash);
  writeFileSync(join(version.dir, '.archive-sha256'), hash + '\n', { flag: 'wx' });
  switchTo(data, version.dir);
  console.log('activated', version.commit, hash);
}
function update(data, approval, target, branch) {
  const ticket = read(approval);
  requireValue(ticket.approved === true && ticket.commit === target && ticket.branch === branch, 'No approval for this remote revision');
  const inbox = dirname(approval), bundle = join(inbox, 'candidate.zip'), qaPath = join(inbox, 'full.json');
  verifyFile(qaPath, ticket.qa);
  const qa = read(qaPath);
  requireValue(qa.commit === target && qa.gate === 'check:full' && qa.exit === 0, 'Missing passing QA for target');
  verifyFile(join(inbox, 'full.log'), qa.sha256);
  const current = realpathSync(join(data, 'current'));
  const previous = readFileSync(join(current, '.archive-sha256'), 'utf8').trim();
  if (previous === ticket.bundle) { console.log('unchanged'); return; }
  const backup = join(inbox, 'rollback.zip');
  requireValue(previous === ticket.rollback, 'Wrong rollback version');
  verifyFile(backup, ticket.rollback);
  const candidate = extract(bundle, ticket.bundle, data);
  requireValue(candidate.commit === target && candidate.lock === qa.lock, 'Build did not match QA');
  const old = extract(backup, ticket.rollback, data);
  const actual = manifest(current).filter(([name]) => name !== '.archive-sha256');
  requireValue(JSON.stringify(actual) === JSON.stringify(old.files), 'Rollback differs from live files');
  saveArchive(data, backup, ticket.rollback);
  install(data, bundle, ticket.bundle, candidate);
}
const [action, directory, file, value, branch] = process.argv.slice(2);
if (!directory || !file || !value) throw Error('Use update <data> <approval.json> <remote commit> <branch> or restore <data> <zip> <trusted sha256>');
const data = resolve(directory);
for (const sub of ['releases', 'archives']) mkdirSync(join(data, sub), { recursive: true });
if (action === 'restore') install(data, file, value, extract(file, value, data));
else if (action === 'update') update(data, file, value, branch);
else throw Error('Unsupported operation');
