import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNetworkServer } from '../../server/server.ts';
import { APK_MIME, createPreviewHandler, nodeListener, resolveStaticPath } from '../../tools/preview/server.ts';

let dir: string;
let root: string;
let appDir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'preview-server-'));
  root = join(dir, 'www');
  appDir = join(dir, 'app');
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(appDir);
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>game</title>');
  writeFileSync(join(root, 'guide.html'), '<!doctype html><title>guide</title>');
  writeFileSync(join(root, 'assets', 'game-abc123.js'), `console.log(${JSON.stringify('x'.repeat(4000))});`);
  writeFileSync(join(root, '.build-info.json'), JSON.stringify({ commit: 'abc1234' }));
  writeFileSync(join(dir, 'secret.txt'), 'outside the root');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const get = (handler: (request: Request) => Promise<Response>, path: string, init?: RequestInit) =>
  handler(new Request(`http://phone.test${path}`, init));

describe('preview server', () => {
  it('serves the build with page and asset caching rules', async () => {
    const handler = createPreviewHandler({ root });
    const index = await get(handler, '/');
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(index.headers.get('cache-control')).toBe('no-cache');
    expect(await index.text()).toContain('<title>game</title>');
    expect(await (await get(handler, '/guide.html')).text()).toContain('guide');
    const asset = await get(handler, '/assets/game-abc123.js', { headers: { 'accept-encoding': 'gzip, br' } });
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(asset.headers.get('content-encoding')).toBe('gzip');
    const etag = asset.headers.get('etag')!;
    expect((await get(handler, '/assets/game-abc123.js', { headers: { 'if-none-match': etag } })).status).toBe(304);
    expect((await get(handler, '/missing.js')).status).toBe(404);
  });

  it('refuses paths outside the root and dot files', async () => {
    const handler = createPreviewHandler({ root });
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/.build-info.json', '/%00', '/..%5csecret.txt']) {
      expect((await get(handler, path)).status, path).toBe(404);
    }
    expect(resolveStaticPath(root, '/a/../../secret.txt')).toBeNull();
    expect(resolveStaticPath(root, '/')).toBe(join(root, 'index.html'));
  });

  it('reports build info at /healthz', async () => {
    const handler = createPreviewHandler({ root, info: { commit: 'deadbee' } });
    const body = await (await get(handler, '/healthz')).json();
    expect(body).toMatchObject({ ok: true, commit: 'deadbee', build: { commit: 'abc1234' } });
  });

  it('passes /api to the multiplayer server on the same origin', async () => {
    const handler = createPreviewHandler({ root, api: createNetworkServer() });
    const created = await get(handler, '/api/rooms', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seed: 7, seats: 2, ownerName: 'host' }),
    });
    expect(created.status).toBe(201);
    const room = await created.json() as { roomId: string };
    expect(room.roomId).toBeTruthy();
    expect((await get(handler, '/api/rooms/nope/state')).status).toBe(404);
    expect((await get(createPreviewHandler({ root }), '/api/rooms', { method: 'POST', body: '{}' })).status).toBe(503);
  });

  it('serves the Android App only once it is published', async () => {
    const handler = createPreviewHandler({ root, appDir });
    expect((await get(handler, '/app')).status).toBe(404);
    expect((await get(handler, '/app/PokemonCiv.apk')).status).toBe(404);
    writeFileSync(join(appDir, 'PokemonCiv.apk'), 'PK\u0003\u0004fake');
    writeFileSync(join(appDir, 'PokemonCiv.json'), JSON.stringify({ versionName: '1.0.7', versionCode: 7, sha256: 'ab'.repeat(32) }));
    const page = await get(handler, '/app');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('/app/PokemonCiv.apk');
    expect(html).toContain('1.0.7');
    const apk = await get(handler, '/app/PokemonCiv.apk');
    expect(apk.headers.get('content-type')).toBe(APK_MIME);
    expect(apk.headers.get('content-disposition')).toContain('PokemonCiv.apk');
    expect((await get(handler, '/app/../secret.txt')).status).toBe(404);
    expect((await get(handler, '/app/other.apk')).status).toBe(404);
  });

  it('works over node:http', async () => {
    const server = createServer(nodeListener(createPreviewHandler({ root, api: createNetworkServer() }), 'http'));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(`${base}/`)).text()).toContain('game');
      const created = await fetch(`${base}/api/rooms`, { method: 'POST', body: JSON.stringify({ seed: 3, seats: 2, ownerName: 'host' }) });
      expect(created.status).toBe(201);
      expect((await fetch(`${base}/index.html`, { method: 'DELETE' })).status).toBe(405);
    } finally {
      await new Promise(done => server.close(done));
    }
  });
});
