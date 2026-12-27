import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

// Inspect the composited screenshot, not just the image request or an offscreen canvas.
// Replay the renderer's blit from the checked-in PNG, so a same-URL substitute cannot pass.
export async function verifyArt(url, root, output, fault = '') {
  const path = '/sprites/gen3/1.png';
  const reference = readFileSync(join(root, 'public', path));
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const results = [];
  try {
    mkdirSync(output, { recursive: true });
    for (const [width, height] of [[390, 844], [1280, 800]]) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1,
        isMobile: width === 390, hasTouch: width === 390 });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      const atlas = '/map-art/blender/flora-atlas.webp';
      const cells = JSON.parse(readFileSync(join(root, 'public/map-art/blender/atlas-manifest.json')));
      const flora = cells.filter(cell => cell.atlas === 'flora-atlas');
      if (fault === 'missing') await page.route('**/flora-atlas.webp*', route => route.abort());
      if (fault === 'wrong') await page.route('**/flora-atlas.webp*', route => route.fulfill({ path: join(root, 'public/map-art/blender/relief-atlas.webp') }));
      await page.addInitScript(({ path, atlas, fault }) => {
        const used = new WeakMap();
        globalThis.slices = [];
        globalThis.ground = [];
        const ctx = globalThis.CanvasRenderingContext2D.prototype;
        const pattern = ctx.createPattern;
        ctx.createPattern = function (image, repeat) {
          if (image.src?.includes('/map-art/blender/ground/')) globalThis.ground.push(image.src);
          return pattern.call(this, image, repeat);
        };
        const proto = globalThis.CanvasRenderingContext2D.prototype, draw = proto.drawImage;
        proto.drawImage = function (image, ...args) {
          if (this.canvas.id === 'map' && image.src === globalThis.location.origin + path && args.length === 4) {
            const rect = this.canvas.getBoundingClientRect();
            globalThis.spriteBlit = { args, left: Math.round(rect.left), top: Math.round(rect.top),
              smoothing: this.imageSmoothingEnabled, quality: this.imageSmoothingQuality };
          }
          // Follow actual atlas -> prop -> chunk -> composite -> map blits.
          if (image.src?.startsWith(globalThis.location.origin + atlas + '?v=')) {
            if (fault === 'slice') args[0] += 17;
            const [x,y,w,h] = args, sample = globalThis.document.createElement('canvas');
            sample.width = sample.height = 48;
            const g = sample.getContext('2d');
            draw.call(g, image, x,y,w,h, 0,0,48,48);
            used.set(this.canvas, { x,y,w,h, src: image.src, pixels: sample.toDataURL() });
          }
          const slice = used.get(image);
          if (slice) {
            used.set(this.canvas, slice);
            if (this.canvas.id === 'map' && globalThis.slices.length < 12) globalThis.slices.push(slice);
          }
          return draw.call(this, image, ...args);
        };
      }, { path, atlas, fault });
      await page.goto(new URL('/?seed=31&size=24x16&gameplay=30&theme=painted&mapart=blender', url).href, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => globalThis.spriteBlit, null, { timeout: 10000 });
      // Gameplay is no longer a visible HUD label. Check the actual game and replay together.
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#export-save').evaluate(button => button.click()),
      ]);
      const save = JSON.parse(readFileSync(await download.path(), 'utf8'));
      assert.equal(save.state.setup.gameplayVersion, 30);
      assert.equal(save.log.setup.gameplayVersion, 30);
      const replay = await page.evaluate(async ({ flora, data }) => {
        const reference = new globalThis.Image();
        reference.src = 'data:image/webp;base64,' + data;
        await reference.decode();
        const sample = globalThis.document.createElement('canvas');
        sample.width = sample.height = 48;
        const g = sample.getContext('2d');
        const verified = globalThis.slices.map(s => {
          const cell = flora.find(c => c.x === s.x && c.y === s.y && c.w === s.w && c.h === s.h);
          if (!cell) return false;
          g.clearRect(0,0,48,48);
          g.drawImage(reference, cell.x,cell.y,cell.w,cell.h, 0,0,48,48);
          return sample.toDataURL() === s.pixels && cell.id;
        });
        return { verified, ground: [...new Set(globalThis.ground)] };
      }, { flora, data: readFileSync(join(root, 'public', atlas)).toString('base64') });
      assert(replay.verified.length && replay.verified.every(Boolean), 'Blender atlas pixel/slice mismatch');
      assert(replay.ground.length > 0, 'No world texture reached the painter');
      for (const source of replay.ground) {
        const target = new URL(source);
        assert.match(target.search, /^\?v=[0-9a-f]{8}$/);
        assert((await (await page.request.get(source)).body()).equals(readFileSync(join(root, 'public', target.pathname))), 'Ground bytes differ');
      }
      const shot = await page.screenshot({ path: join(output, 'map-' + width + '.png') });
      const sample = await page.evaluate(async ({ png, shot }) => {
        const load = async data => {
          const image = new globalThis.Image();
          image.src = 'data:image/png;base64,' + data;
          await image.decode();
          return image;
        };
        const { args: [x, y, w, h], left, top, smoothing, quality } = globalThis.spriteBlit;
        const canvas = globalThis.document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = smoothing;
        ctx.imageSmoothingQuality = quality;
        ctx.drawImage(await load(png), 0, 0, w, h);
        const expected = ctx.getImageData(0, 0, w, h).data;
        ctx.drawImage(await load(shot), -x - left, -y - top);
        const actual = ctx.getImageData(0, 0, w, h).data;
        let opaque = 0, matched = 0;
        for (let i = 0; i < expected.length; i += 4) {
          if (expected[i + 3] < 245) continue;
          opaque++;
          if ([0, 1, 2].every(c => Math.abs(expected[i + c] - actual[i + c]) <= 12)) matched++;
        }
        return { box: [x + left, y + top, w, h], opaque, matched };
      }, { png: reference.toString('base64'), shot: shot.toString('base64') });
      const sameFile = (await (await page.request.get(new URL(path, url).href)).body()).equals(reference);
      results.push({ width, height, path, sameFile, ...sample, ...replay, errors });
      await page.close();
    }
    writeFileSync(join(output, 'pixels.json'), JSON.stringify(results, null, 2));
    for (const row of results) {
      assert.deepEqual(row.errors, []);
      // The city banner may overlap the feet. A majority of the opaque body must remain visible.
      assert(row.sameFile && row.matched >= 30 && row.matched > row.opaque * .5, JSON.stringify(row));
    }
    return results;
  } finally { await browser.close(); }
}
