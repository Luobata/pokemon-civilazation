// docs/design/fullscreen-map.md phase 6: the cartographer's ornaments on the blank paper of the unexplored map — faint rhumb lines
// from one or two compass roses, a few small vignettes (wave curls, cloud scrolls, a little ship, hill marks, a capture-ball seal,
// star sparks), soft age stains and the sheet's fold lines. All original procedural ink drawing.
//
// Where they go depends only on the game's seed and the map's size (`chartDecor`): never on the terrain, which would tell the player
// what the unexplored tiles hold (a ship drawn only on hidden sea). They are drawn on the paper only (paper.ts composites them
// `source-atop`), so explored land simply covers them.
import { bucket, makeCanvas, spriteCache, stream } from './kit.ts';
import type { Point } from '../../camera.ts';

/** Positions in flat world units (one unit = one tile radius; tile 0's centre is the origin, rows go down 1.5 units). */
export type DecorItem =
  | { kind: 'rose'; x: number; y: number; size: number; turn: number }
  | { kind: 'wave' | 'cloud' | 'ship' | 'hills' | 'seal' | 'sparks'; x: number; y: number; size: number; flip: boolean }
  | { kind: 'stain'; x: number; y: number; rx: number; ry: number; strength: number }
  | { kind: 'fold'; axis: 'x' | 'y'; at: number };
export type ChartDecor = { width: number; height: number; wrap: boolean; items: DecorItem[] };

const VIGNETTES = ['wave', 'cloud', 'ship', 'hills', 'seal', 'sparks', 'wave', 'cloud'] as const;
/**
 * The ornaments of one map. Pure: a function of the seed and the map's size only (the leak rule above). Density is kept low — on
 * the standard 30 × 20 map about a dozen vignettes, so a full-screen opening shows only a few.
 */
export function chartDecor(seed: number, width: number, height: number, wrap = false): ChartDecor {
  const rnd = stream(((Math.imul(seed | 0, 2654435761) ^ Math.imul(width, 97) ^ Math.imul(height, 7919)) >>> 0) || 1);
  const extentX = Math.sqrt(3) * width, extentY = 1.5 * Math.max(1, height - 1), items: DecorItem[] = [];
  const dx = (a: number, b: number) => { const d = Math.abs(a - b); return wrap ? Math.min(d, extentX - d) : d; };
  const placed: { x: number; y: number; r: number }[] = [];
  const free = (x: number, y: number, r: number) => placed.every(item => Math.hypot(dx(x, item.x), y - item.y) >= r + item.r);
  // Folds: the sheet was folded in thirds across and in half down.
  for (const at of [1 / 3, 2 / 3]) items.push({ kind: 'fold', axis: 'x', at: extentX * (at + (rnd() - .5) * .04) });
  items.push({ kind: 'fold', axis: 'y', at: extentY * (.5 + (rnd() - .5) * .06) });
  // Compass roses: one per ~600 tiles, at least one, away from the poles.
  const roses = Math.max(1, Math.round(width * height / 600));
  for (let k = 0; k < roses; k++) for (let attempt = 0; attempt < 40; attempt++) {
    const x = extentX * ((k + .2 + rnd() * .6) / roses), y = extentY * (.25 + rnd() * .5), size = 2.6 + rnd() * .8;
    if (!free(x, y, size * 2.5)) continue;
    placed.push({ x, y, r: size * 1.6 }); items.push({ kind: 'rose', x, y, size, turn: (rnd() - .5) * .3 });
    break;
  }
  // Age stains: soft, about one per 70 tiles.
  const stains = Math.round(width * height / 70);
  for (let k = 0; k < stains; k++) {
    const r = 1.5 + rnd() * 3;
    items.push({ kind: 'stain', x: rnd() * extentX, y: rnd() * extentY, rx: r, ry: r * (.55 + rnd() * .4), strength: .5 + rnd() * .5 });
  }
  // Vignettes: about one per 55 tiles, spread out (dart throwing with a minimum gap).
  const vignettes = Math.max(3, Math.round(width * height / 55));
  for (let k = 0, attempts = 0; k < vignettes && attempts < vignettes * 40; attempts++) {
    const x = rnd() * extentX, y = extentY * (.04 + rnd() * .92), size = 1.25 + rnd() * .6;
    if (!free(x, y, 6)) continue;
    placed.push({ x, y, r: size }); items.push({ kind: VIGNETTES[Math.floor(rnd() * VIGNETTES.length)], x, y, size, flip: rnd() < .5 });
    k++;
  }
  return { width, height, wrap, items };
}

/** Brown ink (the remembered chart's INK, fog.ts) at an opacity. */
const ink = (a: number) => `rgba(74,52,32,${a.toFixed(3)})`;
/**
 * Draws the ornaments onto `g`. `origin`: tile 0's centre in `g`'s CSS px; `radius`: the tile radius (CSS px); `sq`: the plane's
 * squash. On a wrapping map each ornament is also drawn one turn east and west (the caller's clip keeps what lands on its area).
 */
type Box = { left: number; right: number; top: number; bottom: number };
/** Whether the segment a–b touches the box (Liang–Barsky clip). */
function segmentMeets(ax: number, ay: number, bx: number, by: number, box: Box): boolean {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  for (const [p, q] of [[-dx, ax - box.left], [dx, box.right - ax], [-dy, ay - box.top], [dy, box.bottom - ay]] as const) {
    if (p === 0) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return true;
}
export function drawChartDecor(g: CanvasRenderingContext2D, decor: ChartDecor, origin: Point, radius: number, sq: number, area?: Box): void {
  const extentX = Math.sqrt(3) * decor.width, shifts = decor.wrap ? [-extentX, 0, extentX] : [0];
  /** Whether an ornament around (x, y) with reach `r` (CSS px) can touch `area` (always true without one). */
  const near = (x: number, y: number, r: number) => !area || (x + r >= area.left && x - r <= area.right && y + r * sq >= area.top && y - r * sq <= area.bottom);
  const top = origin.y - radius * 4 * sq, bottom = origin.y + (1.5 * decor.height + 4) * radius * sq;
  const line = Math.max(.7, radius * .035);
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const item of decor.items) for (const shift of shifts) {
    if (item.kind === 'fold') {
      if (shift !== 0 && item.axis === 'y') continue;
      g.beginPath();
      if (item.axis === 'x') { const x = origin.x + (item.at + shift) * radius; g.moveTo(x, top); g.lineTo(x, bottom); }
      else { const y = origin.y + item.at * radius * sq; g.moveTo(origin.x - (extentX + 4) * radius, y); g.lineTo(origin.x + (2 * extentX + 4) * radius, y); }
      // A fold: a faint dark crease with a lighter ridge beside it.
      g.strokeStyle = ink(.13); g.lineWidth = Math.max(1, radius * .05); g.stroke();
      g.save(); g.translate(radius * .06, radius * .06 * sq); g.strokeStyle = 'rgba(232,218,186,.18)'; g.lineWidth = Math.max(.8, radius * .035); g.stroke(); g.restore();
      continue;
    }
    const x = origin.x + (item.x + shift) * radius, y = origin.y + item.y * radius * sq;
    // Roses carry rhumb lines across the sheet (culled line by line in rose()); everything else only where it can show.
    if (item.kind !== 'rose' && !near(x, y, (item.kind === 'stain' ? item.rx : item.size * 1.2) * radius)) continue;
    if (item.kind === 'stain') {
      // A cached soft disc (a gradient fill per chunk costs far more), stretched to the stain's ellipse.
      const rx = item.rx * radius, ry = item.ry * radius * sq, sprite = stainSprite();
      const before = g.globalAlpha, quality = g.imageSmoothingQuality;
      g.globalAlpha = before * item.strength; g.imageSmoothingQuality = 'low';
      g.drawImage(sprite, x - rx, y - ry, rx * 2, ry * 2);
      g.globalAlpha = before; g.imageSmoothingQuality = quality;
      continue;
    }
    if (item.kind === 'rose') { rose(g, x, y, item.size * radius, item.turn, sq, line, Math.sqrt(3) * decor.width * radius * 1.2, radius, area); continue; }
    g.save(); g.translate(x, y); g.scale(item.size * radius * (item.flip ? -1 : 1), item.size * radius * sq);
    g.lineWidth = line / (item.size * radius); g.strokeStyle = ink(.34); g.fillStyle = ink(.12);
    VIGNETTE_PAINTERS[item.kind](g);
    g.restore();
  }
  g.restore();
}

/** A compass rose and its sixteen rhumb lines (faint, running across the sheet). */
function rose(g: CanvasRenderingContext2D, x: number, y: number, size: number, turn: number, sq: number, line: number, reach: number, radius: number,
  area?: Box) {
  g.save();
  g.beginPath();
  let lines = 0;
  for (let k = 0; k < 16; k++) {
    const a = turn + k * Math.PI / 8, ax = x + Math.cos(a) * size * 1.15, ay = y + Math.sin(a) * size * 1.15 * sq, bx = x + Math.cos(a) * reach, by = y + Math.sin(a) * reach * sq;
    if (area && !segmentMeets(ax, ay, bx, by, area)) continue;
    g.moveTo(ax, ay); g.lineTo(bx, by); lines++;
  }
  if (lines) { g.strokeStyle = ink(.1); g.lineWidth = Math.max(.6, radius * .022); g.stroke(); }
  g.restore();
  if (area && (x + size * 1.2 < area.left || x - size * 1.2 > area.right || y + size * 1.2 * sq < area.top || y - size * 1.2 * sq > area.bottom)) return;
  // The rose itself, from a sprite baked at this size bucket.
  const dpr = Math.abs(g.getTransform().a) || 1, B = bucket(size * dpr), sprite = roseSprite(B, line * dpr * B / (size * dpr), turn), k = size / B;
  g.drawImage(sprite, x - sprite.width * k / 2, y - sprite.height * k / 2 * sq, sprite.width * k, sprite.height * k * sq);
}
const roses = spriteCache<HTMLCanvasElement>(8);
/** A compass rose of radius `B` px (canvas centre = rose centre), line width `w` px, turned by `turn`. */
function roseSprite(B: number, w: number, turn: number): HTMLCanvasElement {
  return roses.get(`${B}|${w.toFixed(2)}|${turn.toFixed(3)}`, () => {
    const { canvas, context: g } = makeCanvas(B * 2.6, B * 2.6);
    g.translate(canvas.width / 2, canvas.height / 2); g.scale(B, B);
    roseBody(g, turn, w / B);
    return canvas;
  });
}
/** The rose drawn in a unit box (radius 1), line width `w` in those units. */
function roseBody(g: CanvasRenderingContext2D, turn: number, w: number) {
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.rotate(turn);
  // Rings.
  g.lineWidth = w; g.strokeStyle = ink(.42);
  for (const r of [1, .9]) { g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.stroke(); }
  g.lineWidth = w * .6;
  for (let k = 0; k < 32; k++) { const a = k * Math.PI / 16, r1 = k % 4 ? .93 : .88; g.beginPath(); g.moveTo(Math.cos(a) * r1, Math.sin(a) * r1); g.lineTo(Math.cos(a) * .99, Math.sin(a) * .99); g.stroke(); }
  // Star: four long points and four short ones, each half shaded.
  const point = (a: number, long: number, wide: number) => {
    const tip = { x: Math.cos(a) * long, y: Math.sin(a) * long }, l = { x: Math.cos(a - Math.PI / 2) * wide, y: Math.sin(a - Math.PI / 2) * wide }, r = { x: -l.x, y: -l.y };
    g.beginPath(); g.moveTo(0, 0); g.lineTo(l.x, l.y); g.lineTo(tip.x, tip.y); g.closePath(); g.fillStyle = ink(.32); g.fill();
    g.beginPath(); g.moveTo(0, 0); g.lineTo(r.x, r.y); g.lineTo(tip.x, tip.y); g.closePath(); g.fillStyle = 'rgba(236,222,190,.22)'; g.fill();
    g.beginPath(); g.moveTo(l.x, l.y); g.lineTo(tip.x, tip.y); g.lineTo(r.x, r.y); g.lineWidth = w * .8; g.strokeStyle = ink(.45); g.stroke();
  };
  for (let k = 0; k < 4; k++) point(Math.PI / 4 + k * Math.PI / 2, .55, .1);
  for (let k = 0; k < 4; k++) point(-Math.PI / 2 + k * Math.PI / 2, .86, .14);
  // North: a small fleur of three strokes past the north point.
  g.beginPath(); g.moveTo(0, -.9); g.lineTo(0, -1.12); g.moveTo(-.06, -1.02); g.quadraticCurveTo(0, -1.16, .06, -1.02);
  g.lineWidth = w; g.strokeStyle = ink(.42); g.stroke();
  // Centre: a capture-ball boss (this world's own motif).
  g.beginPath(); g.arc(0, 0, .13, 0, Math.PI * 2); g.fillStyle = 'rgba(236,222,190,.5)'; g.fill(); g.lineWidth = w * .9; g.strokeStyle = ink(.5); g.stroke();
  g.beginPath(); g.moveTo(-.13, 0); g.lineTo(.13, 0); g.stroke();
  g.beginPath(); g.arc(0, 0, .045, 0, Math.PI * 2); g.fillStyle = ink(.5); g.fill();
  g.restore();
}

let stain: HTMLCanvasElement | null = null;
/** A soft age stain: a faint wash with a slightly darker tide line near its rim (128 px, scaled to each stain). */
function stainSprite(): HTMLCanvasElement {
  if (stain) return stain;
  const { canvas, context: g } = makeCanvas(128, 128), gradient = g.createRadialGradient(64, 64, 13, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(120,88,48,.07)'); gradient.addColorStop(.75, 'rgba(120,88,48,.05)');
  gradient.addColorStop(.92, 'rgba(104,74,40,.09)'); gradient.addColorStop(1, 'rgba(104,74,40,0)');
  g.fillStyle = gradient; g.fillRect(0, 0, 128, 128);
  stain = canvas;
  return canvas;
}
/** Vignettes in a unit box centred on the origin (about −1..1 across). */
const VIGNETTE_PAINTERS: Record<'wave' | 'cloud' | 'ship' | 'hills' | 'seal' | 'sparks', (g: CanvasRenderingContext2D) => void> = {
  // Three curling crests.
  wave(g) {
    for (const [ox, oy, s] of [[-.45, .05, .55], [.15, -.12, .6], [.6, .12, .45]] as const) {
      g.beginPath(); g.moveTo(ox - s, oy + .1);
      g.quadraticCurveTo(ox - s * .2, oy - s * .7, ox + s * .35, oy - s * .25);
      g.quadraticCurveTo(ox + s * .1, oy - s * .05, ox + s * .05, oy + s * .12);
      g.stroke();
      g.beginPath(); g.moveTo(ox - s * .8, oy + .22); g.quadraticCurveTo(ox, oy + .12, ox + s * .7, oy + .2); g.stroke();
    }
  },
  // A cloud scroll: two curls and a trailing line.
  cloud(g) {
    const curl = (cx: number, cy: number, r: number, dir: number) => {
      g.beginPath();
      for (let t = 0; t <= 1; t += .05) { const a = dir * t * Math.PI * 2.6, rr = r * (1 - t * .8); const px = cx + Math.cos(a) * rr, py = cy + Math.sin(a) * rr; if (t === 0) g.moveTo(px, py); else g.lineTo(px, py); }
      g.stroke();
    };
    curl(-.35, 0, .32, 1); curl(.28, -.08, .26, -1);
    g.beginPath(); g.moveTo(-.9, .3); g.bezierCurveTo(-.4, .45, .2, .2, .95, .32); g.stroke();
    g.beginPath(); g.moveTo(-.6, .5); g.quadraticCurveTo(0, .58, .6, .48); g.stroke();
  },
  // A small sailing ship.
  ship(g) {
    g.beginPath(); g.moveTo(-.7, .2); g.quadraticCurveTo(0, .55, .75, .2); g.lineTo(.55, .2); g.lineTo(-.55, .2); g.closePath(); g.fill(); g.stroke();
    g.beginPath(); g.moveTo(-.02, .2); g.lineTo(-.02, -.85); g.stroke();
    g.beginPath(); g.moveTo(-.02, -.78); g.quadraticCurveTo(.5, -.45, -.02, -.05); g.closePath(); g.fill(); g.stroke();
    g.beginPath(); g.moveTo(-.08, -.7); g.quadraticCurveTo(-.45, -.4, -.08, -.1); g.closePath(); g.fill(); g.stroke();
    g.beginPath(); g.moveTo(-.02, -.85); g.lineTo(.22, -.78); g.lineTo(-.02, -.72); g.stroke();
    g.beginPath(); g.moveTo(-.9, .45); g.quadraticCurveTo(-.5, .38, -.2, .48); g.moveTo(.2, .48); g.quadraticCurveTo(.55, .4, .9, .46); g.stroke();
  },
  // A row of hill marks, the shaded side hatched.
  hills(g) {
    for (const [ox, h, w] of [[-.5, .55, .4], [.05, .8, .5], [.6, .5, .38]] as const) {
      g.beginPath(); g.moveTo(ox - w, .35); g.quadraticCurveTo(ox - w * .3, .35 - h * 1.15, ox, .35 - h); g.quadraticCurveTo(ox + w * .3, .35 - h * 1.15, ox + w, .35); g.stroke();
      for (let k = 1; k <= 3; k++) { const t = k / 4; g.beginPath(); g.moveTo(ox + w * t * .9, .35 - h * (1 - t) * .9); g.lineTo(ox + w * t * .6, .35); g.stroke(); }
    }
    g.beginPath(); g.moveTo(-.95, .38); g.lineTo(.95, .38); g.stroke();
  },
  // A capture-ball seal in a double ring.
  seal(g) {
    for (const r of [.62, .52]) { g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.stroke(); }
    g.beginPath(); g.arc(0, 0, .36, Math.PI, 0); g.closePath(); g.fill(); g.stroke();
    g.beginPath(); g.arc(0, 0, .36, 0, Math.PI); g.stroke();
    g.beginPath(); g.moveTo(-.36, 0); g.lineTo(-.1, 0); g.moveTo(.1, 0); g.lineTo(.36, 0); g.stroke();
    g.beginPath(); g.arc(0, 0, .1, 0, Math.PI * 2); g.stroke();
    for (let k = 0; k < 12; k++) { const a = k * Math.PI / 6; g.beginPath(); g.arc(Math.cos(a) * .57, Math.sin(a) * .57, .015, 0, Math.PI * 2); g.fill(); }
  },
  // A small cluster of four-pointed sparks.
  sparks(g) {
    const spark = (cx: number, cy: number, s: number) => {
      g.beginPath();
      g.moveTo(cx, cy - s); g.quadraticCurveTo(cx, cy, cx + s, cy); g.quadraticCurveTo(cx, cy, cx, cy + s); g.quadraticCurveTo(cx, cy, cx - s, cy); g.quadraticCurveTo(cx, cy, cx, cy - s);
      g.fill(); g.stroke();
    };
    spark(-.3, -.2, .38); spark(.38, .1, .26); spark(-.05, .5, .18); spark(.55, -.5, .14);
  },
};
