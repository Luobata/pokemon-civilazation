/**
 * LAN phone preview server for 宝可梦文明 (docs/tech/android-client.md).
 *
 *   node tools/preview/server.ts --root <dist> [--host 0.0.0.0] [--port 8860]
 *        [--tls-port 8861 --tls-cert <chain.pem> --tls-key <key.pem>] [--ca-cert <ca.crt>]
 *        [--app-dir <dir>] [--save-dir <dir>] [--api-root <repo>]
 *
 * One origin serves everything a phone needs:
 *   /, /*.html, /assets/*, sprites …   the production build (`vite build`), read per request so an atomic swap of
 *                                      the root (a symlink) takes effect without a restart
 *   /api/*                             the authoritative multiplayer server (server/server.ts) in-process, same origin
 *   /app, /app/PokemonCiv.apk|.json    Android shell download page (tools/android/build.sh publishes into --app-dir)
 *   /ca.crt                            the preview CA's public certificate (phones / curl --cacert)
 *   /healthz                           JSON: commit and build info
 *
 * The multiplayer server is loaded from --api-root (default: this checkout), so a copy of this file can run against
 * the preview worktree and always use the rules of the build it serves. No dependencies beyond Node 22.
 */
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

type ServerModule = typeof import('../../server/server.ts');
type ApiHandler = { handle(request: Request): Promise<Response> };

export type PreviewOptions = {
  /** Directory with the production build (may be a symlink that is swapped atomically). */
  root: string;
  /** Directory with PokemonCiv.apk / PokemonCiv.json / icon.png, or null to disable /app. */
  appDir?: string | null;
  /** Preview CA public certificate served at /ca.crt. */
  caCert?: string | null;
  /** Multiplayer API (`createNetworkServer(...)`), or null to answer /api with 503. */
  api?: ApiHandler | null;
  /** Extra fields for /healthz. */
  info?: Record<string, unknown>;
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.webmanifest', '.txt', '.md']);
export const APK_NAME = 'PokemonCiv.apk';
export const APK_MIME = 'application/vnd.android.package-archive';
const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

function text(status: number, body: string, type = 'text/plain; charset=utf-8'): Response {
  return new Response(body, { status, headers: { ...BASE_HEADERS, 'content-type': type, 'cache-control': 'no-store' } });
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

/**
 * Maps a URL path to a file inside `root`, or null when it escapes the root, names a dot file, or is malformed.
 * "/" → index.html; a trailing "/" → that directory's index.html.
 */
export function resolveStaticPath(root: string, pathname: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some(part => part === '..' || part.startsWith('.'))) return null;
  if (decoded.endsWith('/') || segments.length === 0) segments.push('index.html');
  const base = resolve(root);
  const target = resolve(base, ...segments);
  return target.startsWith(base + sep) ? target : null;
}

type CachedGzip = { key: string; body: Uint8Array };
const gzipCache = new Map<string, CachedGzip>();

async function serveFile(request: Request, file: string, cacheControl: string, extraHeaders: Record<string, string> = {}): Promise<Response | null> {
  let info;
  try { info = await stat(file); } catch { return null; }
  if (info.isDirectory()) return serveFile(request, join(file, 'index.html'), cacheControl, extraHeaders);
  if (!info.isFile()) return null;
  const ext = extname(file).toLowerCase();
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': cacheControl,
    etag,
    'last-modified': info.mtime.toUTCString(),
    ...extraHeaders,
  };
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  const head = request.method === 'HEAD';
  const gzip = COMPRESSIBLE.has(ext) && info.size > 1024 && /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '');
  if (gzip) {
    headers['content-encoding'] = 'gzip';
    headers.vary = 'accept-encoding';
    let cached = gzipCache.get(file);
    if (!cached || cached.key !== etag) {
      cached = { key: etag, body: gzipSync(await readFile(file)) };
      gzipCache.set(file, cached);
      if (gzipCache.size > 400) gzipCache.delete(gzipCache.keys().next().value!);
    }
    headers['content-length'] = String(cached.body.byteLength);
    return new Response(head ? null : cached.body as Uint8Array<ArrayBuffer>, { status: 200, headers });
  }
  headers['content-length'] = String(info.size);
  return new Response(head ? null : new Uint8Array(await readFile(file)), { status: 200, headers });
}

type AppMeta = {
  versionName?: string; versionCode?: number; commit?: string; defaultUrl?: string;
  builtAt?: string; sha256?: string; certSha256?: string; packageName?: string;
};

async function readAppMeta(appDir: string): Promise<AppMeta | null> {
  try {
    await stat(join(appDir, APK_NAME));
  } catch { return null; }
  try { return JSON.parse(await readFile(join(appDir, 'PokemonCiv.json'), 'utf8')) as AppMeta; } catch { return {}; }
}

export function renderDownloadPage(meta: AppMeta, options: { hasIcon: boolean; host: string; webUrl: string }): string {
  const row = (label: string, value: unknown, mono = false) =>
    value === undefined || value === '' ? '' : `<dt>${label}</dt><dd${mono ? ' class="mono"' : ''}>${escapeHtml(value)}</dd>`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>宝可梦文明 · 安卓客户端下载</title><meta name="theme-color" content="#183137">
<style>
:root{color-scheme:light;--ink:#183137;--green:#3D7564;--gold:#E6B85C;--paper:#F1EAD8;--red:#D3655C}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 system-ui,-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif}
main{max-width:640px;margin:0 auto;padding:max(20px,env(safe-area-inset-top)) 18px 40px}
header{display:flex;gap:14px;align-items:center;margin-bottom:16px}header img{width:72px;height:72px;border-radius:18px;box-shadow:0 2px 8px #0003}
h1{font-size:22px;margin:0}header p{margin:2px 0 0;color:#4a5d58;font-size:14px}
.download{display:block;text-align:center;background:var(--green);color:#fff;text-decoration:none;font-weight:700;font-size:18px;padding:16px;border-radius:14px;border:2px solid var(--gold);margin:14px 0}
.secondary{display:inline-block;color:var(--green);font-weight:600}
section{background:#fffaf0;border:1px solid #d9c9a3;border-radius:12px;padding:12px 16px;margin:14px 0}
h2{font-size:17px;margin:4px 0 8px}ol{padding-left:22px;margin:6px 0}li{margin:6px 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:0;font-size:14px}dt{color:#5b6b66}dd{margin:0;word-break:break-all}
.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}.note{font-size:13px;color:#5b6b66}
</style></head><body><main>
<header>${options.hasIcon ? '<img src="/app/icon.png" alt="">' : ''}<div><h1>宝可梦文明 · 安卓客户端</h1><p>横屏全屏游玩 · 返回键不误退 · 局域网预览</p></div></header>
<a class="download" href="/app/${APK_NAME}" download="${APK_NAME}">⇩ 下载 ${APK_NAME}${meta.versionName ? `（${escapeHtml(meta.versionName)}）` : ''}</a>
<section><h2>安装步骤</h2><ol>
<li>手机连公司 Wi-Fi 或 VPN，用 Chrome 打开本页，点上面的「下载」。Chrome 提示「无法安全地下载文件」时点「保留」，「文件可能有害」时点「仍然下载」（内网 http 地址下载 APK 的正常提示）。</li>
<li>下载完成后点「打开」（或通知栏 / Chrome「⋮ → 下载内容」里的 ${APK_NAME}）。</li>
<li>首次安装会提示「不允许安装来自此来源的未知应用」：点「设置」→ 打开「允许来自此来源的应用」→ 返回。</li>
<li>点「安装」。Play 保护机制提示「未知开发者」时点「更多详情 → 仍然安装」。</li>
<li>从桌面「宝可梦文明」图标打开：自动横屏、全屏进入游戏，不需要安装证书。</li>
</ol>
<p class="note">更新：重新下载安装即可覆盖（签名固定）。存档保存在 App 内（本机网页存储），覆盖安装不丢；卸载会清除存档，卸载前可在游戏菜单「导出存档 JSON」。</p></section>
<section><h2>版本信息</h2><dl>
${row('版本', meta.versionName ? `${meta.versionName}（${meta.versionCode ?? '?'}）` : undefined)}
${row('包名', meta.packageName)}
${row('构建时间', meta.builtAt)}
${row('代码提交', meta.commit, true)}
${row('默认地址', meta.defaultUrl, true)}
${row('APK SHA-256', meta.sha256, true)}
${row('签名证书 SHA-256', meta.certSha256, true)}
</dl></section>
<section><h2>其他入口</h2>
<p><a class="secondary" href="${escapeHtml(options.webUrl)}">在浏览器里直接玩（网页版）›</a></p>
<p class="note">连不上时 App 会显示「连不上游戏服务器」，连好网络后点「重试」；地址不对时点「设置地址」，或在游戏中两指同时按住屏幕 2 秒打开隐藏设置。仅限公司内网 / VPN 访问，请勿外传。</p></section>
</main></body></html>`;
}

/** Builds the request handler (exported for tests). */
export function createPreviewHandler(options: PreviewOptions): (request: Request) => Promise<Response> {
  return async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/api' || path.startsWith('/api/')) {
      if (!options.api) return text(503, JSON.stringify({ code: 'no-api', reason: 'Multiplayer server unavailable.' }), 'application/json; charset=utf-8');
      return options.api.handle(request);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method not allowed');
    if (path === '/healthz') {
      let build: unknown = null;
      try { build = JSON.parse(await readFile(join(options.root, '.build-info.json'), 'utf8')); } catch { /* no build info */ }
      return text(200, JSON.stringify({ ok: true, ...options.info, build }), 'application/json; charset=utf-8');
    }
    if (path === '/ca.crt') {
      if (!options.caCert) return text(404, 'No preview CA configured');
      return (await serveFile(request, options.caCert, 'no-cache', {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="Pokemon-Civ-Preview-CA.crt"',
      })) ?? text(404, 'No preview CA');
    }
    if (path === '/app' || path === '/app/' || path.startsWith('/app/')) {
      if (!options.appDir) return text(404, 'Android App download is not configured');
      const meta = await readAppMeta(options.appDir);
      if (path === '/app' || path === '/app/') {
        if (!meta) return text(404, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><p>安卓客户端还没有发布（运行 tools/android/build.sh）。</p>', 'text/html; charset=utf-8');
        const hasIcon = await stat(join(options.appDir, 'icon.png')).then(info => info.isFile(), () => false);
        const html = renderDownloadPage(meta, { hasIcon, host: url.host, webUrl: '/' });
        return new Response(request.method === 'HEAD' ? null : html, { status: 200, headers: { ...BASE_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
      }
      const name = path.slice('/app/'.length);
      if (name === APK_NAME) {
        return (await serveFile(request, join(options.appDir, APK_NAME), 'no-cache', {
          'content-type': APK_MIME,
          'content-disposition': `attachment; filename="${APK_NAME}"`,
        })) ?? text(404, 'APK not published');
      }
      if (name === 'PokemonCiv.json' || name === 'icon.png') {
        return (await serveFile(request, join(options.appDir, name), 'no-cache')) ?? text(404, 'Not found');
      }
      return text(404, 'Not found');
    }
    const file = resolveStaticPath(options.root, path);
    if (!file) return text(404, 'Not found');
    const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable'
      : /\.html?$/.test(file) ? 'no-cache' : 'public, max-age=300';
    return (await serveFile(request, file, cache)) ?? text(404, 'Not found');
  };
}

const MAX_BODY = 4 * 1024 * 1024;

/** Adapts the fetch-style handler to node:http. */
export function nodeListener(handler: (request: Request) => Promise<Response>, scheme: 'http' | 'https') {
  return (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const finish = (status: number, body: string) => {
      if (failed || outgoing.headersSent) return;
      failed = true;
      outgoing.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      outgoing.end(body);
    };
    incoming.on('error', () => finish(400, 'Bad request'));
    outgoing.on('error', () => { failed = true; });
    incoming.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_BODY) { finish(413, 'Request body is too large'); incoming.destroy(); return; }
      chunks.push(chunk);
    });
    incoming.on('end', () => {
      if (failed) return;
      void (async () => {
        try {
          const host = incoming.headers.host ?? 'localhost';
          const method = incoming.method ?? 'GET';
          const body = Buffer.concat(chunks);
          const headers = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (value === undefined || key.startsWith(':')) continue;
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          }
          const request = new Request(`${scheme}://${host}${incoming.url ?? '/'}`, {
            method, headers, body: method === 'GET' || method === 'HEAD' || body.byteLength === 0 ? undefined : body,
          });
          const response = await handler(request);
          const raw: Record<string, string> = {};
          response.headers.forEach((value, key) => { raw[key] = value; });
          outgoing.writeHead(response.status, raw);
          outgoing.end(response.body && method !== 'HEAD' ? Buffer.from(await response.arrayBuffer()) : undefined);
        } catch (error) {
          finish(error instanceof TypeError ? 400 : 500, error instanceof TypeError ? 'Bad request' : 'Server error');
        }
      })();
    });
  };
}

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument ${key}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}`);
    args[key.slice(2)] = value;
    i++;
  }
  return args;
}

function gitInfo(dir: string): Record<string, string> {
  try {
    const run = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return { commit: run('rev-parse', '--short', 'HEAD'), subject: run('log', '-1', '--format=%s') };
  } catch { return {}; }
}

async function main(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(args.root ?? 'dist');
  const apiRoot = resolve(args['api-root'] ?? join(here, '..', '..'));
  const host = args.host ?? '0.0.0.0';
  const port = Number(args.port ?? 8860);
  const release = join(apiRoot, 'release.json');
  const info = existsSync(release) ? { commit: JSON.parse(readFileSync(release, 'utf8')).commit } : gitInfo(apiRoot);
  const mod = await import(pathToFileURL(join(apiRoot, 'server', 'server.ts')).href) as ServerModule;
  const api = mod.createNetworkServer({ persistenceDirectory: args['save-dir'] ? resolve(args['save-dir']) : null });
  const handler = createPreviewHandler({
    root,
    appDir: args['app-dir'] ? resolve(args['app-dir']) : null,
    caCert: args['ca-cert'] ? resolve(args['ca-cert']) : null,
    api,
    info: { ...info, startedAt: new Date().toISOString(), tls: Boolean(args['tls-port']) },
  });
  createHttpServer(nodeListener(handler, 'http')).listen(port, host, () => {
    console.log(`preview http://${host}:${port}/  root=${root}  api=${apiRoot}`);
  });
  if (args['tls-port']) {
    const tls = createHttpsServer({ cert: readFileSync(args['tls-cert']), key: readFileSync(args['tls-key']) }, nodeListener(handler, 'https'));
    tls.on('tlsClientError', () => { /* a phone that does not trust the CA yet: ignore the failed handshake */ });
    tls.listen(Number(args['tls-port']), host, () => console.log(`preview https://${host}:${args['tls-port']}/`));
  }
}

// Node resolves the entry module's real path (e.g. /home → /data00/home), so compare real paths.
const entry = process.argv[1] ? (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })() : null;
if (entry && fileURLToPath(import.meta.url) === entry) {
  main().catch(error => { console.error(error); process.exit(1); });
}
