import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { pillageFixture } from '../../tests/browser/fixtures/improvements-v23.ts';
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
      const atlases = ['flora-atlas', 'landmarks-atlas', 'works-districts-atlas'];
      const cells = JSON.parse(readFileSync(join(root, 'public/map-art/blender/atlas-manifest.json')));
      const [failure, target = 'flora-atlas'] = fault.split(':');
      assert(atlases.includes(target));
      if (failure === 'missing') await page.route(`**/${target}.webp*`, route => route.abort());
      if (failure === 'wrong') await page.route(`**/${target}.webp*`, route => route.fulfill({ path: join(root, 'public/map-art/blender/relief-atlas.webp') }));
      await page.addInitScript(({ path, atlases, failure, target }) => {
        const used = new WeakMap();
        globalThis.slices = new Map();
        globalThis.ground = new Set();
        const ctx = globalThis.CanvasRenderingContext2D.prototype;
        const pattern = ctx.createPattern;
        ctx.createPattern = function (image, repeat) {
          if (image.src?.includes('/map-art/blender/ground/') && globalThis.ground.size < 6) globalThis.ground.add(image.src);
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
          const name = image.src && atlases.find(id => image.src.startsWith(globalThis.location.origin + '/map-art/blender/' + id + '.webp?v='));
          const track = (key, slice) => {
            if (!used.has(this.canvas)) used.set(this.canvas, new Map());
            used.get(this.canvas).set(key, slice);
            if (this.canvas.id === 'map') globalThis.slices.set(key, slice);
          };
          if (name) {
            if (failure === 'slice' && target === name) args[0] += 17;
            const [x,y,w,h] = args, sample = globalThis.document.createElement('canvas');
            sample.width = sample.height = 48;
            draw.call(sample.getContext('2d'), image, x,y,w,h, 0,0,48,48);
            track(name, { x,y,w,h, pixels: sample.toDataURL() });
          }
          for (const [key, slice] of used.get(image) ?? []) track(key, slice);
          return draw.call(this, image, ...args);
        };
      }, { path, atlases, failure, target });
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
      const replay = { ground: await page.evaluate(() => [...globalThis.ground]), verified: [] };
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
      // Reach both lazy layers via a real v30 command log, then zoom the narrow overview into work range.
      await page.locator('#import-save').setInputFiles({ name: 'sites.json', mimeType: 'application/json', buffer: Buffer.from(pillageFixture().save) });
      await page.waitForFunction(() => globalThis.document.querySelector('#action-notice').textContent.includes('读档完成'));
      if (width === 390) {
        await page.locator('#map').focus();
        await page.keyboard.press('f');
        for (let i = 0; i < 5; i++) await page.locator('[data-phone-map="in"]').evaluate(button => button.click());
      }
      await page.waitForFunction(() => globalThis.slices.size === 3, null, { timeout: 10000 });
      for (const name of atlases) {
        const data = readFileSync(join(root, 'public/map-art/blender', name + '.webp')).toString('base64');
        const id = await page.evaluate(async ({ name, cells, data }) => {
          const s = globalThis.slices.get(name);
          const cell = cells.find(c => c.atlas === name && c.x === s.x && c.y === s.y && c.w === s.w && c.h === s.h);
          if (!cell) return false;
          const image = new globalThis.Image();
          image.src = 'data:image/webp;base64,' + data;
          await image.decode();
          const sample = globalThis.document.createElement('canvas');
          sample.width = sample.height = 48;
          sample.getContext('2d').drawImage(image, cell.x,cell.y,cell.w,cell.h, 0,0,48,48);
          return sample.toDataURL() === s.pixels && cell.id;
        }, { name, cells, data });
        assert(id, name + ' pixel/slice mismatch');
        replay.verified.push(id);
      }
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
