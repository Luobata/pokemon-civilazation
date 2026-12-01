// docs/design/fullscreen-map.md phase 3: the unexplored map under the 绘卷 theme is a bank of low cloud instead of a flat dark
// hex field. The unknown tiles' ground carries a low-contrast cloud texture (faint lighter wisps, on some tiles a curled cloud
// scroll), and every unknown tile next to explored land carries a baked cloud puff: opaque over its own hex, its rim fading out
// about one tile into the explored land (lumpy, never a hex outline). The base painter (terrain.ts) bakes both into the terrain
// chunks, the fog layer (fog.ts) softens the parchment's edge against it with a band of the same colour, and the reveal fade
// draws a fading puff over a tile that has just been explored.
import type { Point } from '../../camera.ts';
import { alpha, makeCanvas, spriteCache, stream } from './kit.ts';

const BODY = '#211710', WISP = '#3A2B1E', SCROLL = '#4A3726';
/** The cloud's body colour (fog.ts softens the parchment's edge against it). */
export const MIST = BODY;
/**
 * Radii (of the tile radius): solid cloud out to SOLID, gone by OUTER. Neighbouring puffs overlap, so an unknown area stays
 * opaque; at the edge the fade runs from inside the unknown hex to about the explored neighbour's centre (≈ one tile across, with
 * the lumps), so the outer ring of explored tiles keeps its content and only its far half sinks into the cloud.
 */
const SOLID = .72, OUTER = 1.78;
export const MIST_VARIANTS = 6;

const puffs = spriteCache<HTMLCanvasElement>(64);
/** The cloud puff for a device-pixel radius bucket `R`; its centre is the canvas centre. */
export function mistSprite(variant: number, R: number, sq: number): HTMLCanvasElement {
  return puffs.get(`${variant}|${R}|${sq}`, () => {
    const reach = R * (OUTER + .1), w = reach * 2, h = reach * 2 * sq + 4, { canvas, context: g } = makeCanvas(w, h);
    const cx = canvas.width / 2, cy = canvas.height / 2, rnd = stream(7717 + variant * 6151);
    const blob = (x: number, y: number, solid: number, outer: number, a: number) => {
      g.save(); g.translate(x, y); g.scale(1, sq);
      const gradient = g.createRadialGradient(0, 0, 0, 0, 0, outer);
      gradient.addColorStop(0, alpha(BODY, a));
      gradient.addColorStop(solid / outer, alpha(BODY, a));
      // Smoothstep falloff.
      for (const t of [.25, .5, .75]) { const s = t * t * (3 - 2 * t); gradient.addColorStop(solid / outer + (1 - solid / outer) * t, alpha(BODY, a * (1 - s))); }
      gradient.addColorStop(1, alpha(BODY, 0));
      g.fillStyle = gradient; g.beginPath(); g.arc(0, 0, outer, 0, Math.PI * 2); g.fill();
      g.restore();
    };
    // The body, then lumps around the rim so the outline billows instead of tracing a circle.
    blob(cx, cy, R * SOLID, R * OUTER, 1);
    const lumps = 5 + variant % 3;
    for (let k = 0; k < lumps; k++) {
      const angle = (k / lumps + rnd() * .12) * Math.PI * 2, distance = R * (.72 + rnd() * .22), size = R * (.42 + rnd() * .22);
      blob(cx + Math.cos(angle) * distance, cy + Math.sin(angle) * distance * sq, size * .3, size * 1.2, .5 + rnd() * .2);
    }
    // Texture inside the cloud only (source-atop).
    g.save(); g.globalCompositeOperation = 'source-atop';
    cloudTexture(g, cx, cy, R, sq, rnd, variant % 3 === 0);
    g.restore();
    return canvas;
  });
}
/**
 * Low-contrast cloud texture centred at (cx, cy): broad lighter wisps and, with `scroll`, a small curled cloud scroll (云纹).
 * Drawn inside the puffs and baked into the unknown tiles' ground sprite (terrain.ts), so the whole unexplored area shares it.
 */
export function cloudTexture(g: CanvasRenderingContext2D, cx: number, cy: number, R: number, sq: number, rnd: () => number, scroll: boolean): void {
  g.save();
  g.lineCap = 'round';
  for (let k = 0; k < 4; k++) {
    const x = cx + (rnd() - .5) * R * 1.8, y = cy + (rnd() - .5) * R * 1.4 * sq, length = R * (.7 + rnd() * .8), bend = (rnd() - .5) * .9;
    g.beginPath(); g.moveTo(x - length / 2, y); g.quadraticCurveTo(x, y - length * bend * sq, x + length / 2, y + (rnd() - .5) * R * .2 * sq);
    g.strokeStyle = WISP; g.globalAlpha = .22 + rnd() * .16; g.lineWidth = R * (.05 + rnd() * .07); g.stroke();
  }
  if (scroll) {
    const x = cx + (rnd() - .5) * R * .9, y = cy + (rnd() - .5) * R * .6 * sq, size = R * (.22 + rnd() * .1), dir = rnd() < .5 ? 1 : -1;
    g.beginPath();
    for (let t = 0; t <= 1; t += .04) { const a = dir * t * Math.PI * 3.2, r = size * (1 - t * .85); const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r * sq; if (t === 0) g.moveTo(px, py); else g.lineTo(px, py); }
    g.moveTo(x + size, y); g.quadraticCurveTo(x + size * 2.2 * dir, y + size * .9 * sq, x + size * 3.4 * dir, y + size * .3 * sq);
    g.strokeStyle = SCROLL; g.globalAlpha = .4; g.lineWidth = Math.max(1, R * .045); g.stroke();
  }
  g.restore();
}
export const mistVariant = (index: number) => ((index * 2654435761) >>> 0) % MIST_VARIANTS;

/**
 * Draws the cloud puff of each listed unknown tile (`p`: its screen centre; `k`: CSS px per bucket px). The puff is all soft
 * gradients, so it is scaled with the cheap filter (high-quality downscaling of these large sprites costs a lot and shows nothing).
 */
export function drawMist(g: CanvasRenderingContext2D, tiles: readonly { index: number; p: Point }[], R: number, k: number, sq: number): void {
  if (!tiles.length) return;
  const quality = g.imageSmoothingQuality;
  g.imageSmoothingQuality = 'low';
  for (const { index, p } of tiles) {
    const sprite = mistSprite(mistVariant(index), R, sq);
    g.drawImage(sprite, p.x - sprite.width * k / 2, p.y - sprite.height * k / 2, sprite.width * k, sprite.height * k);
  }
  g.imageSmoothingQuality = quality;
}
