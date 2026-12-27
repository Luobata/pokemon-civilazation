import { texture } from './atlas.ts';
import { style, usesAtlas } from './map-art.ts';
// docs/design/fullscreen-map.md phase 6: the unexplored map under the 绘卷 theme is blank old paper — the part of the chart the
// cartographer has not drawn yet. One continuous sheet (a world-anchored pattern, never a per-tile sprite, so no hex shows), quiet
// and a little darker than the land in sight, with sparse ink decorations on it (chart-decor.ts). Where explored land meets it, the
// paper laps over the land's edge with a soft, lumpy rim (the colour reads as if washed into the sheet); the remembered chart
// (fog.ts) fades its ink back into the same sheet. Everything here is original procedural drawing.
import type { Point } from '../../camera.ts';
import type { MapScene } from '../scene.ts';
import { alpha, dab, darken, lighten, makeCanvas, spriteCache, stream, stroke } from './kit.ts';

/** Blank paper: warm, aged, kept below the land in sight in brightness. */
export const PAPER = '#968059';
export const activePaperColor = (mode = style) => mode === 'blender' ? '#A48C62' : PAPER;
const PAPER_TILE = 512;

let tile: HTMLCanvasElement | null = null;
/** A seamless 512 px sheet: very soft mottling, fibres and grain (low contrast, so its repeat does not show). */
function paperTile(): HTMLCanvasElement {
  if (tile) return tile;
  const size = PAPER_TILE, { canvas, context: g } = makeCanvas(size, size), rnd = stream(90317);
  g.fillStyle = PAPER; g.fillRect(0, 0, size, size);
  const wrapped = (x: number, y: number, reach: number, paint: (x: number, y: number) => void) => {
    for (const dx of [-size, 0, size]) for (const dy of [-size, 0, size]) {
      if (x + dx < -reach || x + dx > size + reach || y + dy < -reach || y + dy > size + reach) continue;
      paint(x + dx, y + dy);
    }
  };
  for (let k = 0; k < 70; k++) {
    const x = rnd() * size, y = rnd() * size, r = 30 + rnd() * 90, tone = [darken(PAPER, .08), lighten(PAPER, .07), darken(PAPER, .04), lighten(PAPER, .04), darken(PAPER, .11)][k % 5];
    wrapped(x, y, r, (px, py) => dab(g, px, py, r, r * (.55 + rnd() * .5), tone, .16 + rnd() * .1));
  }
  for (let k = 0; k < 260; k++) {
    const x = rnd() * size, y = rnd() * size, length = 6 + rnd() * 26, angle = (rnd() - .5) * .9;
    wrapped(x, y, length, (px, py) => stroke(g, px, py, length, angle, .15, .7, alpha(k % 3 ? darken(PAPER, .25) : lighten(PAPER, .25), .14)));
  }
  for (let k = 0; k < 900; k++) { const x = rnd() * size, y = rnd() * size; g.fillStyle = alpha(rnd() < .5 ? darken(PAPER, .4) : lighten(PAPER, .35), .08 + rnd() * .12); g.fillRect(x, y, 1, 1); }
  tile = canvas;
  return canvas;
}

/**
 * The sheet's scale at this tile radius. On a wrapping map one turn of the world is a whole number of sheet repeats, so the paper is
 * continuous across the seam and across every wrapped copy.
 */
export function paperScale(scene: Pick<MapScene, 'width' | 'wrap'>, radius: number): number {
  const base = .55 + .45 * Math.min(2, radius / 22);
  if (!scene.wrap) return base;
  const span = Math.sqrt(3) * radius * scene.width, repeats = Math.max(1, Math.round(span / (PAPER_TILE * base)));
  return span / (PAPER_TILE * repeats);
}
const scaled = spriteCache<HTMLCanvasElement>(1);
/**
 * The sheet resampled once to `scale` × the device-pixel ratio, so filling with it is a plain copy (a scaled pattern is resampled for
 * every pixel, which on a software renderer costs more than all the terrain).
 */
function scaledTile(scale: number, dpr: number): HTMLCanvasElement {
  const size = Math.max(16, Math.round(PAPER_TILE * scale * dpr));
  return scaled.get(`${size}|${usesAtlas()}`, () => {
    const { canvas, context } = makeCanvas(size, size);
    const source = usesAtlas() && texture('paper-tile');

    context.drawImage(source || paperTile(), 0, 0, size, size);
    return canvas;
  });
}
/** One pattern per pre-scaled tile, shared by every context (a pattern is not bound to the context that made it; creating one per
 * terrain chunk would snapshot the tile each time). Its transform is set right before every use. */
const patterns = new WeakMap<HTMLCanvasElement, CanvasPattern>();
/**
 * The blank-paper pattern for `g`, anchored on `origin` (the first copy's tile 0, CSS px): it moves with the map. The tile is
 * pre-scaled to `g`'s device pixels; the transform only undoes the DPR and translates (rounded to device pixels).
 */
export function paperPattern(g: CanvasRenderingContext2D, scene: Pick<MapScene, 'width' | 'wrap'>, radius: number, origin: Point): CanvasPattern {
  const dpr = Math.abs(g.getTransform().a) || 1, scale = paperScale(scene, radius), tile = scaledTile(scale, dpr), size = tile.width;
  let pattern = patterns.get(tile);
  if (!pattern) { pattern = g.createPattern(tile, 'repeat')!; patterns.set(tile, pattern); }
  // The tile's size is rounded to whole device pixels: stretch by the rounding so a wrapped map still holds whole repeats.
  const exact = PAPER_TILE * scale * dpr / size;
  pattern.setTransform(new DOMMatrix().translate(Math.round(origin.x * dpr) / dpr, Math.round(origin.y * dpr) / dpr).scale(exact / dpr));
  return pattern;
}
/** Blank paper over the given hex centres (one fill, current globalAlpha): the reveal fade's ghost of tiles just explored. */
export function fillPaper(g: CanvasRenderingContext2D, scene: Pick<MapScene, 'width' | 'wrap'>, hexes: readonly Point[], radius: number, sq: number, origin: Point): void {
  g.beginPath();
  for (const p of hexes) for (let k = 0; k < 6; k++) {
    const angle = (k * 60 - 30) * Math.PI / 180, x = p.x + (radius + .6) * Math.cos(angle), y = p.y + (radius + .6) * Math.sin(angle) * sq;
    if (k === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.fillStyle = paperPattern(g, scene, radius, origin); g.fill();
}

const RIM_VARIANTS = 6;
const rims = spriteCache<HTMLCanvasElement>(64);
/**
 * Alpha mask of the paper's lapping rim around one unknown tile next to explored land (bucket radius `R`, centre = canvas centre):
 * opaque over the tile's own hex, fading out to about the explored neighbour's middle, with lumps so the edge is never a hex.
 */
function rimSprite(variant: number, R: number, sq: number): HTMLCanvasElement {
  return rims.get(`${usesAtlas()}|${variant}|${R}|${sq}`, () => {
    const outer = R * 1.62, reach = outer + R * .1, { canvas, context: g } = makeCanvas(reach * 2, reach * 2 * sq + 4);
    const cx = canvas.width / 2, cy = canvas.height / 2, rnd = stream(5531 + variant * 7907);
    if (usesAtlas()) {
      for (let band = 0; band < 9; band++) {
        g.beginPath();
        for (let i = 0; i < 144; i++) {
          const a = i * Math.PI / 72;
          const edge = .092*Math.sin(5*a+variant) + .057*Math.cos(13*a-variant) + .041*Math.sin(39*a+variant);
          const r = R * (1.47 - band*.052 + edge);
          g.lineTo(cx + r*Math.cos(a), cy + r*Math.sin(a)*sq);
        }
        g.closePath(); g.globalAlpha = band === 8 ? 1 : .044 + .038*band; g.fill();
      }
      return canvas;
    }
    const blob = (x: number, y: number, solid: number, out: number, a: number) => {
      g.save(); g.translate(x, y); g.scale(1, sq);
      const gradient = g.createRadialGradient(0, 0, 0, 0, 0, out);
      gradient.addColorStop(0, `rgba(0,0,0,${a})`); gradient.addColorStop(solid / out, `rgba(0,0,0,${a})`);
      for (const t of [.25, .5, .75]) { const s = t * t * (3 - 2 * t); gradient.addColorStop(solid / out + (1 - solid / out) * t, `rgba(0,0,0,${(a * (1 - s)).toFixed(3)})`); }
      gradient.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gradient; g.beginPath(); g.arc(0, 0, out, 0, Math.PI * 2); g.fill();
      g.restore();
    };
    blob(cx, cy, R * .78, outer, 1);
    const lumps = 5 + variant % 3;
    for (let k = 0; k < lumps; k++) {
      const angle = (k / lumps + rnd() * .14) * Math.PI * 2, distance = R * (.7 + rnd() * .2), size = R * (.36 + rnd() * .2);
      blob(cx + Math.cos(angle) * distance, cy + Math.sin(angle) * distance * sq, size * .3, size * 1.2, .55 + rnd() * .25);
    }
    return canvas;
  });
}
const rimVariant = (index: number) => ((index * 2654435761) >>> 0) % RIM_VARIANTS;
/** Half-size (CSS px) of a rim sprite at bucket `R` drawn at scale `k`. */
export function rimReach(R: number, k: number, sq: number): { hx: number; hy: number } {
  const sprite = rimSprite(0, R, sq);
  return { hx: sprite.width * k / 2, hy: sprite.height * k / 2 };
}

/**
 * A scratch canvas of exactly this size: drawing a canvas onto another snapshots the whole source, so a shared canvas that has grown
 * larger than the region in use makes every composite copy far more than it needs.
 */
function scratchFor(width: number, height: number): CanvasRenderingContext2D {
  return makeCanvas(width, height).context;
}

export type BlankPaperArgs = {
  scene: MapScene; radius: number; squash: number; R: number; k: number;
  /** The first copy's tile 0 in this context's CSS px: the sheet's anchor. */
  origin: Point;
  /** Unknown tiles to cover (screen centres) and those of them next to explored land (they get a lapping rim). */
  unknown: readonly Point[]; rimmed: readonly { index: number; p: Point }[];
  /** The map's rows (and, on a map that does not wrap, columns) in this context's CSS px, centre of the first and last: the sheet
   * never covers the margin's deckle. */
  rows: readonly [number, number]; cols?: readonly [number, number];
  /** Ink on the paper (chart-decor.ts). */
  decorate?: (g: CanvasRenderingContext2D) => void;
  /** Bake the night's out-of-sight shade into the paper (backend.ts bakes it once the night has faded in). */
  night?: boolean;
};
/** The box (CSS px) around a set of tile centres plus `pad`, clamped to the map's rows (and columns): null when empty. */
function paperBox(points: readonly Point[], pad: number, args: BlankPaperArgs) {
  if (!points.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  const half = Math.sqrt(3) / 2 * args.radius, edge = args.radius * args.squash;
  const left = args.cols ? Math.max(minX - pad, args.cols[0] - half) : minX - pad, right = args.cols ? Math.min(maxX + pad, args.cols[1] + half) : maxX + pad;
  const top = Math.max(minY - pad, args.rows[0] - edge), bottom = Math.min(maxY + pad, args.rows[1] + edge);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}
/**
 * The sheet, its ink and (at night) its shade over a box of `g`, clipped to it. `masked`: `g` holds an alpha mask — the sheet replaces
 * it (`source-in`) and the ink and shade stay inside it (`source-atop`).
 */
function paintSheet(g: CanvasRenderingContext2D, args: BlankPaperArgs, box: { left: number; top: number; right: number; bottom: number }, masked = false) {
  g.save();
  g.beginPath(); g.rect(box.left, box.top, box.right - box.left, box.bottom - box.top); g.clip();
  if (masked) g.globalCompositeOperation = 'source-in';
  g.fillStyle = paperPattern(g, args.scene, args.radius, args.origin); g.fillRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
  if (masked) g.globalCompositeOperation = 'source-atop';
  args.decorate?.(g);
  if (args.night) { g.fillStyle = NIGHT_PAPER_SHADE; g.fillRect(box.left, box.top, box.right - box.left, box.bottom - box.top); }
  g.restore();
}
/**
 * Step 1, before the explored land: the sheet over the box around the unknown tiles (plain fills, no mask). The explored tiles drawn
 * next cover their own hexes, and their feathered edges bleed over the paper like colour washed into it.
 */
export function drawPaperUnder(g: CanvasRenderingContext2D, args: BlankPaperArgs): void {
  const box = paperBox(args.unknown, args.radius * 1.2, args);
  if (box) paintSheet(g, args, box);
}
/**
 * Step 2, after the explored land: the paper laps back over the land's edge with soft, lumpy rims around the unknown tiles at the
 * frontier. Only the rims need a mask: they are drawn on a scratch canvas with `g`'s transform, filled with the same world-anchored
 * sheet and ink, and composited in one blit (so `g`'s clip, a chunk's own hexes, still applies).
 */
export function drawPaperRims(g: CanvasRenderingContext2D, args: BlankPaperArgs): void {
  const { radius, squash: sq, R, k } = args, box = paperBox(args.rimmed.map(item => item.p), radius * 1.8, args);
  if (!box) return;
  const m = g.getTransform();
  const bx = Math.max(0, Math.floor(box.left * m.a + m.e)), by = Math.max(0, Math.floor(box.top * m.d + m.f));
  const bw = Math.min(g.canvas.width, Math.ceil(box.right * m.a + m.e)) - bx, bh = Math.min(g.canvas.height, Math.ceil(box.bottom * m.d + m.f)) - by;
  if (bw <= 0 || bh <= 0) return;
  const s = scratchFor(bw, bh);
  s.setTransform(m.translate(-bx / m.a, -by / m.d));
  s.imageSmoothingEnabled = true; s.imageSmoothingQuality = 'low';
  // The masks stay inside the box the sheet will fill (beyond it they would keep the mask's black).
  s.save();
  s.beginPath(); s.rect(box.left, box.top, box.right - box.left, box.bottom - box.top); s.clip();
  for (const { index, p } of args.rimmed) {
    const sprite = rimSprite(rimVariant(index), R, sq);
    s.drawImage(sprite, p.x - sprite.width * k / 2, p.y - sprite.height * k / 2, sprite.width * k, sprite.height * k);
  }
  s.restore();
  paintSheet(s, args, box, true);
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.drawImage(s.canvas, 0, 0, bw, bh, bx, by, bw, bh);
  g.restore();
}

/** Night shade baked into the blank paper and the sheet's margins (the same cool tone fog.ts uses for the remembered chart). */
export const NIGHT_PAPER_SHADE = 'rgba(10,16,46,.23)';
/**
 * The sheet's own edge (phase 6, "the paper ends here"): beyond the first and last rows — and beyond the first and last columns on a
 * map that does not wrap — the chart has a blank margin that ends in a deckled edge over the dark desk, with a soft shadow under it.
 * Drawn first in the base, so the tiles cover their hexes and the margin fills the zig-zag between the outer hexes. Each band is drawn
 * only where it meets `area`; the deckle is a function of the world position only (periodic around a wrapping map), so terrain
 * chunks join without a seam. `night`: the band also gets the night's out-of-sight shade.
 */
export function drawSheetEdge(g: CanvasRenderingContext2D, scene: Pick<MapScene, 'width' | 'height' | 'wrap'>, origin: Point, radius: number, sq: number,
  area: { left: number; right: number; top: number; bottom: number }, night = false) {
  const unitsX = Math.sqrt(3) * scene.width, period = (cycles: number) => scene.wrap ? Math.max(1, Math.round(unitsX * cycles / (Math.PI * 2))) * Math.PI * 2 / unitsX : cycles;
  const f1 = period(1.3), f2 = period(3.7), f3 = period(8.9);
  const deckle = (u: number, phase: number) => .5 * Math.sin(u * f1 + phase) + .3 * Math.sin(u * f2 + phase * 2.3) + .2 * Math.sin(u * f3 + phase * 4.1);
  const y0 = origin.y, y1 = origin.y + 1.5 * (scene.height - 1) * radius * sq;
  const x0 = origin.x, x1 = origin.x + Math.sqrt(3) * radius * (scene.width - .5);
  const margin = radius * sq * 1.45, rag = radius * sq * .16, step = Math.max(3, radius * .3), reach = margin + rag + radius;
  const left = scene.wrap ? area.left - radius : x0 - margin * 1.2, right = scene.wrap ? area.right + radius : x1 + margin * 1.2;
  const from = Math.max(left, area.left - step), to = Math.min(right, area.right + step);
  // Each band: `fill` closes it along the row (or column) line; `edge` is the deckled side alone (only it gets the shadow and rim).
  const bands: { fill: Path2D; edge: Path2D }[] = [];
  /** A horizontal band from the row line `y` out to the deckled edge (`out` = −1 up, +1 down). */
  const horizontal = (y: number, out: number, phase: number) => {
    if (from >= to || (out < 0 ? y - reach > area.bottom || y < area.top : y + reach < area.top || y > area.bottom)) return;
    const fill = new Path2D(), edge = new Path2D();
    fill.moveTo(from, y);
    for (let x = from, first = true; x < to + step; x += step, first = false) {
      const xx = Math.min(x, to), yy = y + out * (margin + rag * deckle((xx - origin.x) / radius, phase));
      fill.lineTo(xx, yy); if (first) edge.moveTo(xx, yy); else edge.lineTo(xx, yy);
    }
    fill.lineTo(to, y); fill.closePath();
    bands.push({ fill, edge });
  };
  /** A vertical band (maps that do not wrap) from the column line `x` out to the deckled edge. */
  const vertical = (x: number, out: number, phase: number) => {
    // Alternating rows start half a tile further in. Cover the entire zigzag, not
    // just the furthest corners. Keep the deckled outside edge in world space.
    const inner = usesAtlas() ? x - out * (.5 * Math.sqrt(3) * radius + 1) : x;
    const top = Math.max(y0 - margin - rag, area.top - step), bottom = Math.min(y1 + margin + rag, area.bottom + step);
    if (top >= bottom || (out < 0 ? x - reach > area.right || x < area.left : x + reach < area.left || x > area.right)) return;
    const fill = new Path2D(), edge = new Path2D();
    fill.moveTo(inner, top);
    for (let y = top, first = true; y < bottom + step; y += step, first = false) {
      const yy = Math.min(y, bottom), xx = x + out * (margin + rag * deckle((yy - origin.y) / radius, phase)) * 1.2;
      fill.lineTo(xx, yy); if (first) edge.moveTo(xx, yy); else edge.lineTo(xx, yy);
    }
    fill.lineTo(inner, bottom); fill.closePath();
    bands.push({ fill, edge });
  };
  horizontal(y0, -1, 1.1); horizontal(y1, 1, 5.3);
  if (!scene.wrap) { vertical(x0 - Math.sqrt(3) * radius * .5, -1, 7.9); vertical(x1 + Math.sqrt(3) * radius * .5, 1, 2.7); }
  if (!bands.length) return;
  g.save();
  g.lineJoin = 'round';
  const sheet = paperPattern(g, scene, radius, origin);
  g.lineCap = 'round';
  for (const { fill, edge } of bands) {
    // A soft shadow on the desk, the margin over it (its fill covers the shadow's inner half), then a worn, slightly darker deckle.
    for (const [width, a] of [[radius * .9, .12], [radius * .5, .18], [radius * .22, .26]] as const) { g.strokeStyle = `rgba(8,5,2,${a})`; g.lineWidth = width; g.stroke(edge); }
    g.fillStyle = sheet; g.fill(fill);
    g.strokeStyle = 'rgba(92,70,42,.55)'; g.lineWidth = Math.max(1, radius * .05); g.stroke(edge);
    if (night) { g.fillStyle = NIGHT_PAPER_SHADE; g.fill(fill); }
  }
  g.restore();
}
