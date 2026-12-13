import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

// Inspect the composited screenshot, not just the image request or an offscreen canvas.
// Replay the renderer's blit from the checked-in PNG, so a same-URL substitute cannot pass.
export async function verifyArt(url, root, output) {
  const path = '/sprites/gen3/1.png';
  const reference = readFileSync(join(root, 'public', path));
  const browser = await chromium.launch();
  const results = [];
  try {
    mkdirSync(output, { recursive: true });
    for (const [width, height] of [[390, 844], [1280, 800]]) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1,
        isMobile: width === 390, hasTouch: width === 390 });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.addInitScript(path => {
        const proto = globalThis.CanvasRenderingContext2D.prototype, draw = proto.drawImage;
        proto.drawImage = function (image, ...args) {
          if (this.canvas.id === 'map' && image.src === globalThis.location.origin + path && args.length === 4) {
            const rect = this.canvas.getBoundingClientRect();
            globalThis.spriteBlit = { args, left: Math.round(rect.left), top: Math.round(rect.top),
              smoothing: this.imageSmoothingEnabled, quality: this.imageSmoothingQuality };
          }
          return draw.call(this, image, ...args);
        };
      }, path);
      await page.goto(new URL('/?seed=31&size=24x16&gameplay=28&theme=painted', url).href, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => globalThis.spriteBlit, null, { timeout: 10000 });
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
      results.push({ width, height, path, sameFile, ...sample, errors });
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
