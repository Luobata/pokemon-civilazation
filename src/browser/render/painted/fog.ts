import { texture } from './atlas.ts';
import { usesAtlas } from './map-art.ts';
// ui-painted §2.8: explored-but-not-visible tiles become a cartographer's chart — warm parchment over the terrain, the land drawn
// back in brown ink (wave lines on the sea, little peaks, tree lollipops, dune stipple), an inked coastline with ripple lines, a
// scorched rim where the chart meets the living map, and dashed civ-coloured borders. Painted into the cached fog layer.
import type { Point } from '../../camera.ts';
import { neighbourIndexOf } from '../projection.ts';
import type { MapScene } from '../scene.ts';
import { DIRECTION_ANGLES, EDGE_CORNERS, addHex, alpha, bucket, corner, dab, darken, lighten, makeCanvas, spriteCache, stream, stroke } from './kit.ts';
import { paperPattern, paperScale } from './paper.ts';
import { flagsFor, groundKind, inkedProp, variantOf } from './terrain.ts';
import type { GroundKind } from './terrain.ts';

export const INK = '#4A3420';
/**
 * The remembered chart's paper (phase 6): a shade deeper than the blank paper of the unexplored map (paper.ts), so a drawn chart and
 * an undrawn sheet tell apart at a glance; the terrain washes and firmer ink do the rest.
 */
const PARCHMENT = '#B39C70';

let parchmentTile: HTMLCanvasElement | null = null;
/** A seamless-enough 256 px parchment texture (blotches, fibres, speckles), baked once. */
function parchment(): HTMLCanvasElement {
  if (parchmentTile) return parchmentTile;
  const size = 256, { canvas, context: g } = makeCanvas(size, size), rnd = stream(4421);
  g.fillStyle = PARCHMENT; g.fillRect(0, 0, size, size);
  // Wrap every mark at the tile edges so the pattern repeats without seams.
  const wrapped = (x: number, y: number, reach: number, paint: (x: number, y: number) => void) => {
    for (const dx of [-size, 0, size]) for (const dy of [-size, 0, size]) {
      if (x + dx < -reach || x + dx > size + reach || y + dy < -reach || y + dy > size + reach) continue;
      paint(x + dx, y + dy);
    }
  };
  for (let k = 0; k < 40; k++) {
    const x = rnd() * size, y = rnd() * size, r = 18 + rnd() * 46, tone = [darken(PARCHMENT, .1), lighten(PARCHMENT, .1), darken(PARCHMENT, .05), darken(PARCHMENT, .15)][k % 4];
    wrapped(x, y, r, (px, py) => dab(g, px, py, r, r * (.6 + rnd() * .5), tone, .28));
  }
  for (let k = 0; k < 140; k++) {
    const x = rnd() * size, y = rnd() * size, length = 6 + rnd() * 22, angle = (rnd() - .5) * .8;
    wrapped(x, y, length, (px, py) => stroke(g, px, py, length, angle, .15, .7, alpha(k % 3 ? darken(PARCHMENT, .25) : lighten(PARCHMENT, .3), .3)));
  }
  for (let k = 0; k < 260; k++) { const x = rnd() * size, y = rnd() * size; g.fillStyle = alpha('#5E4626', .12 + rnd() * .18); g.fillRect(x, y, 1, 1); }
  parchmentTile = canvas;
  return canvas;
}
const patterns = new WeakMap<HTMLCanvasElement, CanvasPattern>();
const papers = spriteCache<HTMLCanvasElement>(2);
function memoryPaper() {
  const image = usesAtlas() && texture('paper-tile');
  if (!image) return parchment();
  return papers.get('warm', () => {
    const { canvas, context } = makeCanvas(512, 512);
    context.fillStyle = '#C4AC80'; context.fillRect(0, 0, 512, 512);
    context.globalCompositeOperation = 'luminosity';
    context.globalAlpha = .25;
    context.drawImage(image, 0, 0);
    return canvas;
  });
}

const glyphs = spriteCache<HTMLCanvasElement | null>(120);
/** Ink drawing for a fogged tile (centre = canvas centre), or null for plain parchment. */
function inkGlyph(kind: GroundKind, hill: boolean, peak: boolean, variant: number, R: number, sq: number): HTMLCanvasElement | null {
  return glyphs.get(`${kind}|${hill ? 1 : 0}${peak ? 1 : 0}|${variant}|${R}|${sq}`, () => {
    const w = R * 2, h = R * 2.4, { canvas, context: g } = makeCanvas(w, h), cx = w / 2, cy = h * .58, rnd = stream(kind.length * 131 + variant * 977 + (hill ? 7 : 0) + (peak ? 11 : 0));
    const line = Math.max(1, R * .043), ink = alpha(INK, .92), soft = alpha(INK, .62);
    g.lineCap = 'round'; g.lineJoin = 'round';
    const wave = (x: number, y: number, size: number, color = ink) => {
      g.beginPath(); g.moveTo(x - size, y);
      g.quadraticCurveTo(x - size / 2, y - size * .45, x, y); g.quadraticCurveTo(x + size / 2, y + size * .45, x + size, y);
      g.strokeStyle = color; g.lineWidth = line; g.stroke();
    };
    const peakGlyph = (x: number, y: number, size: number, snow: boolean) => {
      g.beginPath(); g.moveTo(x - size * .7, y); g.lineTo(x - size * .05, y - size); g.lineTo(x + size * .7, y);
      g.strokeStyle = ink; g.lineWidth = line * 1.2; g.stroke();
      // Hatching on the shaded east face.
      for (let k = 1; k <= 4; k++) { const t = k / 5; g.beginPath(); g.moveTo(x - size * .05 + size * .75 * t * .9, y - size + size * t); g.lineTo(x - size * .02 + size * .1 * t, y - size * .1 * (1 - t)); g.strokeStyle = soft; g.lineWidth = line * .7; g.stroke(); }
      if (snow) { g.beginPath(); g.moveTo(x - size * .28, y - size * .6); g.lineTo(x - size * .12, y - size * .5); g.lineTo(x, y - size * .62); g.lineTo(x + size * .18, y - size * .52); g.strokeStyle = ink; g.lineWidth = line * .8; g.stroke(); }
    };
    const tree = (x: number, y: number, size: number) => {
      g.beginPath(); g.moveTo(x, y); g.lineTo(x, y - size * .5); g.strokeStyle = ink; g.lineWidth = line; g.stroke();
      g.beginPath(); g.arc(x, y - size * .85, size * .38, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.arc(x + size * .1, y - size * .8, size * .2, -.3, 1.6); g.strokeStyle = soft; g.stroke();
    };
    const pine = (x: number, y: number, size: number) => {
      g.beginPath(); g.moveTo(x, y - size * 1.2); g.lineTo(x - size * .38, y - size * .15); g.lineTo(x + size * .38, y - size * .15); g.closePath();
      g.strokeStyle = ink; g.lineWidth = line; g.stroke(); g.beginPath(); g.moveTo(x, y - size * .15); g.lineTo(x, y + size * .05); g.stroke();
    };
    const at = (spread = .55) => ({ x: cx + (rnd() - .5) * 2 * spread * R, y: cy + (rnd() - .5) * 2 * spread * R * sq });
    let drew = true;
    if (kind === 'ocean' || kind === 'shallow' || kind === 'deep' || kind === 'lake') {
      const count = kind === 'deep' ? 3 : kind === 'lake' ? 1 : 2;
      for (let k = 0; k < count; k++) wave(cx + (rnd() - .5) * R * .7, cy + (k - (count - 1) / 2) * R * .36 * sq, R * .16, kind === 'deep' ? ink : soft);
    } else if (kind === 'grassland') {
      for (let k = 0; k < 4; k++) { const { x, y } = at(); g.beginPath(); g.moveTo(x - R * .05, y - R * .07); g.lineTo(x, y); g.lineTo(x + R * .06, y - R * .09); g.strokeStyle = soft; g.lineWidth = line; g.stroke(); }
    } else if (kind === 'forest') {
      const spots = [[-.32, -.1], [.25, -.18], [-.02, .22], [.4, .2], [-.42, .26]].slice(0, 3 + variant % 3);
      for (const [dx, dy] of spots.sort((a, b) => a[1] - b[1])) tree(cx + dx * R, cy + dy * R * sq + R * .2, R * .32);
    } else if (kind === 'snow') {
      for (const [dx, dy] of [[-.25, 0], [.22, .15]]) pine(cx + dx * R, cy + dy * R * sq + R * .15, R * .32);
      for (let k = 0; k < 6; k++) { const { x, y } = at(); g.fillStyle = soft; g.fillRect(x, y, line, line); }
    } else if (kind === 'desert') {
      for (let k = 0; k < 2; k++) { const y = cy + (k - .5) * R * .4 * sq; g.beginPath(); g.moveTo(cx - R * .4, y); g.quadraticCurveTo(cx, y - R * .16, cx + R * .4, y); g.strokeStyle = soft; g.lineWidth = line; g.stroke(); }
      for (let k = 0; k < 18; k++) { const { x, y } = at(); g.fillStyle = soft; g.fillRect(x, y, line * .9, line * .9); }
    } else if (kind === 'mountain') {
      peakGlyph(cx + R * .28, cy + R * .1, R * .42, false);
      peakGlyph(cx - R * .12, cy + R * .25, R * (peak ? .78 : .6), peak);
    } else if (kind === 'volcano') {
      g.beginPath(); g.moveTo(cx - R * .45, cy + R * .25); g.lineTo(cx - R * .1, cy - R * .32); g.lineTo(cx + R * .1, cy - R * .32); g.lineTo(cx + R * .45, cy + R * .25);
      g.strokeStyle = ink; g.lineWidth = line * 1.2; g.stroke();
      g.beginPath(); g.moveTo(cx, cy - R * .36); g.bezierCurveTo(cx - R * .2, cy - R * .55, cx + R * .2, cy - R * .65, cx + R * .05, cy - R * .85); g.strokeStyle = soft; g.lineWidth = line; g.stroke();
    } else drew = false;
    if (hill && kind !== 'mountain' && kind !== 'volcano') {
      for (const [dx, size] of [[-.15, .32], [.25, .22]] as const) { g.beginPath(); g.arc(cx + dx * R, cy + R * .32, R * size, Math.PI * 1.1, Math.PI * 1.9); g.strokeStyle = ink; g.lineWidth = line; g.stroke(); }
      drew = true;
    }
    if (peak && kind !== 'mountain') { peakGlyph(cx, cy + R * .2, R * .7, true); drew = true; }
    return drew ? canvas : null;
  });
}

export type FogArgs = {
  context: CanvasRenderingContext2D; scene: MapScene; radius: number; squash: number;
  /** Screen centres, one array per wrapped copy. */
  copies: readonly Point[][];
  onscreen(p: Point): boolean;
  ownerColor(ownerId: number | null): string;
  /** Night level 0..1 (drawNightShade): everything out of sight darkens under the night sky more than the land in sight. */
  night?: number;
};
/** Night: the extra cool darkening of everything out of sight (on top of backend.ts drawNight's light wash over everything). */
const NIGHT_SHADE = 'rgba(10,16,46,';
export const NIGHT_SHADE_ALPHA = .23;
/**
 * Night (phase 6): one cool darkening over everything out of sight — the remembered chart, the blank paper of the unexplored map and
 * the sheet's margins beyond the outer rows — so in sight > remembered > blank stays in that order (the blank paper is a shade darker
 * than the chart by day) and the night never turns into one black block. Part of the cached fog layer.
 */
/**
 * `unknown`: also shade the blank paper and the sheet's margins (while the night fades in or out); once the night has fully fallen,
 * backend.ts bakes that part into the terrain chunks and only the remembered chart is shaded here.
 */
export function drawNightShade(f: FogArgs, unknown = true): void {
  if (!f.night) return;
  const { context: g, scene, radius, squash: sq } = f;
  g.save();
  g.beginPath();
  const far = radius * 6;
  for (const centres of f.copies) for (const tile of scene.tiles) {
    const p = centres[tile.index];
    if (!f.onscreen(p)) continue;
    if (!tile.visible && (unknown || tile.biome)) addHex(g, p.x, p.y, radius + .6, sq);
    if (!unknown) continue;
    // Outer rows: the margin beyond them, from the hexes' outer corners out past the sheet's edge.
    const row = Math.floor(tile.index / scene.width);
    if (row === 0) { const a = corner(p, radius + .6, sq, 4), b = corner(p, radius + .6, sq, 0), top = corner(p, radius + .6, sq, 5); g.moveTo(a.x, p.y - far); g.lineTo(b.x, p.y - far); g.lineTo(b.x, b.y); g.lineTo(top.x, top.y); g.lineTo(a.x, a.y); g.closePath(); }
    if (row === scene.height - 1) { const a = corner(p, radius + .6, sq, 3), b = corner(p, radius + .6, sq, 1), bottom = corner(p, radius + .6, sq, 2); g.moveTo(a.x, a.y); g.lineTo(bottom.x, bottom.y); g.lineTo(b.x, b.y); g.lineTo(b.x, p.y + far); g.lineTo(a.x, p.y + far); g.closePath(); }
  }
  g.fillStyle = `${NIGHT_SHADE}${(NIGHT_SHADE_ALPHA * f.night).toFixed(3)})`; g.fill('nonzero');
  g.restore();
}

/**
 * Parchment over the given hex centres (one fill). The paper moves with the map: the pattern is anchored on `origin`, the first
 * copy's tile 0 (CSS px; the context carries the DPR scale). Also the reveal fade's ghost of tiles that just came into sight.
 */
export function fillChart(g: CanvasRenderingContext2D, hexes: readonly Point[], radius: number, sq: number, origin: Point, scene: MapScene, opacity = .94): void {
  const sheet = memoryPaper();
  let pattern = patterns.get(sheet);
  if (!pattern) { pattern = g.createPattern(sheet, 'repeat')!; patterns.set(sheet, pattern); }
  pattern.setTransform(new DOMMatrix().translate(origin.x, origin.y).scale(paperScale(scene, radius)));
  g.beginPath();
  for (const p of hexes) addHex(g, p.x, p.y, radius + .6, sq);
  const before = g.globalAlpha;
  g.fillStyle = pattern; g.globalAlpha = before * opacity; g.fill(); g.globalAlpha = before;
}

/** The parchment chart over every fogged tile (all wrapped copies). */
export function drawFogPainted(f: FogArgs): void {
  const { context: g, scene, radius, squash: sq } = f;
  if (!scene.fog.length) return;
  const dpr = g.getTransform().a || 1, R = bucket(radius * dpr), k = radius / R, flags = flagsFor(scene), fog = flags.fog;
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round';
  const shown: { index: number; p: Point }[] = [];
  for (const centres of f.copies) for (const index of scene.fog) if (f.onscreen(centres[index])) shown.push({ index, p: centres[index] });
  // 1. Parchment over the fogged hexes (one fill), with a faint tint by terrain so sea and land still read.
  fillChart(g, shown.map(item => item.p), radius, sq, f.copies[0][0], scene);
  // Soft watercolour washes (overlapping dabs, no hex edges), warm and clear so the chart reads as a coloured sketch, never a grey
  // haze (phase 6): the sea a light teal-blue, grass a pale green, forests olive, desert ochre, mountains umber, snow a warm white.
  const washes: Partial<Record<string, readonly [string, number]>> = {
    ocean: ['#2F86B8', .4], shallow: ['#3A9CB4', .36], deep: ['#245E98', .48], lake: ['#3A9CB4', .4], grassland: ['#8AA23A', .2],
    forest: ['#62862A', .34], desert: ['#D09A3C', .22], mountain: ['#8A5A2A', .26], volcano: ['#7A3A24', .3], snow: ['#F4EEDC', .22] };
  g.save();
  g.beginPath(); for (const { p } of shown) addHex(g, p.x, p.y, radius + .6, sq); g.clip();
  for (const { index, p } of shown) {
    const wash = washes[groundKind(scene, flags, index)];
    if (wash) dab(g, p.x, p.y, radius * 1.25, radius * 1.25 * sq, wash[0], wash[1]);
  }
  g.restore();
  // 2. The land in ink: the map art's own props redrawn in brown ink when it covers the tile, else the procedural ink glyph.
  // Built tiles suppress standing terrain ink because their painted improvement, district or town draws its own ink version above.
  for (const { index, p } of shown) {
    const biome = scene.tiles[index].biome;
    if (!biome || (flags.built[index] && !flags.landmarks.has(index))) continue;
    const inked = inkedProp(scene, flags, index, R, sq);
    if (inked) { g.drawImage(inked.canvas, p.x - inked.ox * k, p.y - inked.oy * k, inked.canvas.width * k, inked.canvas.height * k); continue; }
    const glyph = inkGlyph(groundKind(scene, flags, index), Boolean(flags.hill[index]), Boolean(flags.peak[index]), variantOf(index), R, sq);
    if (glyph) g.drawImage(glyph, p.x - glyph.width * k / 2, p.y - glyph.height * .58 * k, glyph.width * k, glyph.height * k);
  }
  const edge = (p: Point, direction: number, offset: number, inset = 0): [Point, Point] => {
    const [a, b] = EDGE_CORNERS[direction], angle = DIRECTION_ANGLES[direction];
    const pa = corner(p, radius, sq, a), pb = corner(p, radius, sq, b), nx = Math.cos(angle) * offset * radius, ny = Math.sin(angle) * sq * offset * radius;
    return [{ x: pa.x + (pb.x - pa.x) * inset + nx, y: pa.y + (pb.y - pa.y) * inset + ny }, { x: pb.x + (pa.x - pb.x) * inset + nx, y: pb.y + (pa.y - pb.y) * inset + ny }];
  };
  const strokeSegments = (segments: [Point, Point][], color: string | CanvasPattern, width: number, dash: number[] = [], opacity = 1) => {
    if (!segments.length) return;
    g.beginPath(); for (const [a, b] of segments) { g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); }
    const before = g.globalAlpha;
    g.globalAlpha = before * opacity;
    g.setLineDash(dash); g.strokeStyle = color; g.lineWidth = width; g.stroke(); g.setLineDash([]);
    g.globalAlpha = before;
  };
  // 3. Inked coastline with two ripple lines on the water side; rivers as single ink lines.
  const coast: [Point, Point][] = [], ripple1: [Point, Point][] = [], ripple2: [Point, Point][] = [];
  for (const { index, p } of shown) {
    if (!flags.coast.has(index)) continue;
    for (const direction of flags.coast.get(index)!) { coast.push(edge(p, direction, .02)); ripple1.push(edge(p, direction, -.13, .1)); ripple2.push(edge(p, direction, -.25, .2)); }
  }
  for (const centres of f.copies) for (const [index, directions] of flags.coast) {
    // Land side fogged while the water tile is visible: ink that shore too.
    if (fog[index]) continue;
    const p = centres[index];
    if (!f.onscreen(p)) continue;
    for (const direction of directions) { const other = neighbourIndexOf(scene, index, direction); if (other >= 0 && fog[other]) coast.push(edge(p, direction, .02)); }
  }
  strokeSegments(ripple2, alpha(INK, .28), Math.max(.8, radius * .025));
  strokeSegments(ripple1, alpha(INK, .45), Math.max(.8, radius * .03));
  strokeSegments(coast, alpha(INK, .85), Math.max(1.2, radius * .065));
  g.beginPath();
  for (const { index, p } of shown) for (const direction of flags.rivers.get(index) ?? []) {
    const angle = DIRECTION_ANGLES[direction];
    g.moveTo(p.x, p.y); g.lineTo(p.x + Math.cos(angle) * radius * .87, p.y + Math.sin(angle) * radius * .87 * sq);
  }
  g.strokeStyle = alpha(INK, .7); g.lineWidth = Math.max(1, radius * .05); g.stroke();
  // 4. Borders in fog: dashed ink in the civ's colour.
  const byOwner = new Map<number, [Point, Point][]>(), fogAt = new Map<number, Point[]>();
  for (const { index, p } of shown) { const list = fogAt.get(index); if (list) list.push(p); else fogAt.set(index, [p]); }
  for (const item of scene.territoryEdges) for (const p of fogAt.get(item.index) ?? []) {
    const list = byOwner.get(item.ownerId ?? -1), segment = edge(p, item.direction, -.08);
    if (list) list.push(segment); else byOwner.set(item.ownerId ?? -1, [segment]);
  }
  for (const [owner, segments] of byOwner) strokeSegments(segments, darken(f.ownerColor(owner < 0 ? null : owner), .15), Math.max(1.4, radius * .07), [radius * .22, radius * .14]);
  // 5. Where the chart meets the living map: a scorched rim and a fine ink edge.
  const rim: [Point, Point][] = [];
  for (const { index, p } of shown) for (let direction = 0; direction < 6; direction++) {
    const other = neighbourIndexOf(scene, index, direction);
    if (other >= 0 && !fog[other] && scene.tiles[other].biome) rim.push(edge(p, direction, -.02));
  }
  strokeSegments(rim, 'rgba(120,80,36,.3)', Math.max(3, radius * .24));
  strokeSegments(rim, alpha(INK, .6), Math.max(.8, radius * .03));
  // 6. Where the chart meets the unexplored map: the remembered chart fades back into the blank paper (stacked strokes of the same
  // world-anchored sheet, widest and faintest first), so its ink thins out over about a tile instead of ending at a hex edge.
  const shore: [Point, Point][] = [];
  for (const { index, p } of shown) for (let direction = 0; direction < 6; direction++) {
    const other = neighbourIndexOf(scene, index, direction);
    if (other >= 0 && !scene.tiles[other].biome) shore.push(edge(p, direction, .0));
  }
  if (shore.length) {
    // Inside the remembered tiles only: their unexplored neighbours are the paper already (and at night carry the baked shade).
    g.save();
    g.beginPath(); for (const { p } of shown) addHex(g, p.x, p.y, radius + .6, sq); g.clip();
    const sheet = paperPattern(g, scene, radius, f.copies[0][0]);
    for (const [width, a] of [[2.3, .3], [1.6, .4], [.96, .55], [.4, .8]] as const) strokeSegments(shore, sheet, Math.max(2, radius * width), [], a);
    g.restore();
  }
  g.restore();
}
