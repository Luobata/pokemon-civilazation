import process from 'node:process';
import console from 'node:console';
// Run on the build host, never in the update timer. No developer files, secrets, room saves or certificates enter a package.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createPreviewHandler, nodeListener } from './server.ts';
import { fieldArt } from './field-art.mjs';
import { verifyArt } from './verify-art.mjs';

const [source, output] = process.argv.slice(2);
if (!source || !output) throw Error('Usage: node tools/preview/package.mjs <clean checkout> <new zip>');
const root = resolve(source), archive = resolve(output);
if (existsSync(archive)) throw Error('Refusing to replace an existing bundle');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
function revision() {
  if (git('status', '--porcelain', '--untracked-files=all')) throw Error('Package requires a clean checkout');
  return git('rev-parse', 'HEAD');
}
const commit = revision();
const dir = mkdtempSync(join(tmpdir(), 'civ-bundle-')), www = join(dir, 'www');
mkdirSync(www);
const sources = ['package.json', 'package-lock.json', 'server', 'src/ai', 'src/app', 'src/network',
  'src/content', 'src/core', 'src/audit/commands.ts', 'tools/preview/server.ts', 'LICENSE', 'ASSETS-LICENSE.md'];
const tar = execFileSync('git', ['-C', root, 'archive', commit, '--', ...sources], { maxBuffer: 64 * 1024 ** 2 });
execFileSync('tar', ['-x', '-C', dir], { input: tar });
// Resolve the entire multiplayer import graph from the packaged files, without the checkout.
execFileSync(process.execPath, ['--input-type=module', '-e', "await import('./server/server.ts')"], { cwd: dir });
await build({ root, publicDir: false, envDir: false, build: { outDir: www, emptyOutDir: false }, logLevel: 'warn' });
const art = fieldArt(root, www, commit);
const server = createServer(nodeListener(createPreviewHandler({ root: www }), 'http'));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const evidence = archive + '.screens';
  const pixels = await verifyArt('http://127.0.0.1:' + server.address().port, root, evidence);
  console.log(JSON.stringify({ evidence, pixels }));
} finally { server.close(); }
if (revision() !== commit) throw Error('Source changed during build');
const metadata = { commit, node: process.version, art, lock: createHash('sha256').update(readFileSync(join(dir, 'package-lock.json'))).digest('hex') };
writeFileSync(join(www, '.build-info.json'), JSON.stringify(metadata) + '\n');
writeFileSync(join(dir, 'release.json'), JSON.stringify({ ...metadata,
  restore: 'Verify the external SHA-256, then use release.mjs restore with the bundle, digest and service data directory. Node 22.18+ and unzip required. Saves, app and TLS remain external.' }, null, 2));
execFileSync('zip', ['-qr', archive, '.'], { cwd: dir });
console.log(JSON.stringify({ ...metadata, archive, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex') }));
