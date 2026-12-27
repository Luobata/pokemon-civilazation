import type { Point } from '../../camera.ts';
import type { MapScene } from '../scene.ts';
import { neighbourIndexOf } from '../projection.ts';
import { DIRECTION_ANGLES, addHex, dab, noise } from './kit.ts';
import { texture } from './atlas.ts';
import { paperScale } from './paper.ts';
import { eastBridge } from './citadel.ts';

type Item = { index: number; p: Point };
type Context = CanvasRenderingContext2D;
const washes = {
  grass: '#c7cb9c', forest: '#9ba982', water: '#73a6aa', desert: '#d8c299', snow: '#e8e9e5', rock: '#b6ac97',
};
type Dye = keyof typeof washes;
const feather = new Map<number, Path2D>();
function mask(seed: number, pass: number) {
  const key = seed * 4 + pass;
  if (!feather.has(key)) {
    const path = new Path2D();
    for (let i = 0; i < 42; i++) {
      const a = Math.PI * i / 21;
      const r = .96 + .14 * pass + .052 * Math.cos(5 * a + seed) + .034 * Math.sin(9 * a - seed) + .028 * noise(seed, i);
      path.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    path.closePath(); feather.set(key, path);
  }
  return feather.get(key)!;
}

/** The same pattern phase on every copy and every chunk. Group the four feather passes by pigment. */
export function ground(g: Context, scene: MapScene, items: Item[], origin: Point, r: number, sq: number) {
  const batches = new Map<Dye, Path2D[]>(), scale = paperScale(scene, r) * .5;
  for (const { index, p } of items) {
    const biome = scene.tiles[index].biome;
    if (!biome) continue;
    const kind = biome === 'grassland' ? 'grass' : biome === 'mountain' || biome === 'volcano' ? 'rock' : biome === 'ocean' ? 'water' : biome;
    let paths = batches.get(kind);
    if (!paths) { paths = Array.from({ length: 5 }, () => new Path2D()); batches.set(kind, paths); }
    addHex(paths[0], p.x, p.y, r * 1.025 + .45, sq);
    const m = new DOMMatrix([r, 0, 0, r * sq, p.x, p.y]);
    for (let i = 0; i < 4; i++) paths[4-i].addPath(mask(index % 6, i), m);
  }
  g.save();
  const transform = new DOMMatrix().translate(origin.x, origin.y).scale(scale);
  const patterns = new Map<Dye, CanvasPattern | string>();
  for (const kind of batches.keys()) {
    const image = texture('ground/' + kind);
    const pattern = image && g.createPattern(image, 'repeat');
    pattern?.setTransform(transform);
    patterns.set(kind, pattern || washes[kind]);
  }
  for (const pass of [0, 1, 2, 3, 4]) for (const [kind, paths] of batches) {
    g.globalAlpha = [1, .13, .26, .45, .66][pass];
    g.fillStyle = patterns.get(kind)!; g.fill(paths[pass]);
  }
  g.restore();
  const slopes = new Set([...(scene.terrain?.hills ?? []), ...(scene.terrain?.peaks ?? [])]);
  const deep = new Set(scene.terrain?.deep), lakes = new Set(scene.terrain?.lakes);
  for (const { index, p } of items) {
    if (slopes.has(index) || scene.tiles[index].biome === 'mountain') {
      dab(g, p.x - .3*r, p.y - .24*r, r, .72*r, '#fff3b2', .28);
      dab(g, p.x + .37*r, p.y + .29*r, r, .67*r, '#49362c', .26);
    } else if (deep.has(index) || lakes.has(index)) dab(g, p.x, p.y, 1.3*r, r, deep.has(index) ? '#10426f' : '#87efd4', .5);
  }
}

function smooth(points: Point[]) {
  for (let n = 0; n < 2; n++) {
    const next = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const a = points[i-1], b = points[i];
      for (const t of [.25, .75]) next.push({ x: a.x + (b.x-a.x)*t, y: a.y + (b.y-a.y)*t });
    }
    next.push(points.at(-1)!); points = next;
  }
  return points;
}
export function sharedEdge(a: number, b: number) { return Math.min(a,b) * 65536 + Math.max(a,b); }

/** Each river owns the half from its centre up to the canonical crossing. Flat tangent at both sides of the crossing. */
export function rivers(g: Context, scene: MapScene, items: Item[], r: number, sq: number, links: Map<number, number[]>) {
  const paths = new Map<string, Path2D>(), mouths = new Path2D();
  const springs: { point: Point; water: string; fade: boolean }[] = [];
  const lakes = new Set(scene.terrain?.lakes);
  for (const { index, p } of items) {
    const dirs = links.get(index);
    if (!dirs) continue;
    const biome = scene.tiles[index].biome;
    const sand = biome === 'snow' ? '#e6f0f2' : biome === 'volcano' ? '#6a5951' : '#edce8a';
    const neighbours = DIRECTION_ANGLES.map((_, d) => neighbourIndexOf(scene, index, d));
    const water = neighbours.some(i => lakes.has(i)) ? '#5ac5b3'
      : neighbours.some(i => scene.tiles[i]?.biome === 'ocean') ? '#369fa3' : '#1b7990';
    const key = sand + water;
    let path = paths.get(key);
    if (!path) { path = new Path2D(); paths.set(key, path); }
    // A clipped river never invents a continuation in an unscouted neighbour.
    // Even a solitary source has a tapered head, not a segment pointing into fog.
    if (!dirs.length) {
      springs.push({ point: p, water, fade: neighbours.some(i => i >= 0 && !scene.tiles[i].biome) });
      continue;
    }
    for (const d of dirs) {
      const other = neighbourIndexOf(scene, index, d);
      const a = DIRECTION_ANGLES[d], u = Math.cos(a), v = Math.sin(a);
      const bend = (noise(sharedEdge(index, other), 7) - .5) * (index < other ? .4 : -.4);
      const at = (t: number, k: number) => ({ x: p.x+r*(u*t-v*k), y: p.y+r*sq*(v*t+u*k) });
      const sea = scene.tiles[other]?.biome === 'ocean';
      const extent = sea ? 1.04 : Math.sqrt(3)/2;
      const pts = smooth([p, at(.39*extent, bend), at(.76*extent, 0), at(extent, 0)]);
      path.moveTo(p.x, p.y);
      for (const pt of pts) path.lineTo(pt.x, pt.y);
      if (sea) {
        const l = at(1.16, -.23), b = at(.61, 0), h = at(1.16, .23);
        mouths.moveTo(b.x, b.y); mouths.lineTo(l.x, l.y); mouths.lineTo(h.x, h.y); mouths.closePath();
      }
    }
  }
  g.save(); g.lineJoin = 'round'; g.lineCap = 'round';
  const layers = [[.56, '#617e40', .36], [.34, '', .78], [.24, '#1a3e4c', .45], [.19, '', 1], [.05, '#d8f7dc', .85]] as const;
  for (const [i, [width, color, opacity]] of layers.entries()) {
    g.save(); if (i === 2) g.translate(.03*r, .03*r*sq);
    g.lineWidth = width*r; g.globalAlpha = opacity;
    for (const [key, path] of paths) {
      g.strokeStyle = color || (i === 1 ? key.slice(0, 7) : key.slice(7)); g.stroke(path);
    }
    g.restore();
  }
  g.fillStyle = '#45b6ae'; g.fill(mouths);
  for (const { point: p, water, fade } of springs) {
    dab(g, p.x, p.y, .46*r, .34*r*sq, '#617e40', .36);
    dab(g, p.x, p.y, .34*r, .24*r*sq, '#edce8a', .78);
    dab(g, p.x+.03*r, p.y+.03*r, .24*r, .17*r*sq, '#1a3e4c', .65);
    dab(g, p.x, p.y, .22*r, .15*r*sq, water, fade ? .68 : 1);
    dab(g, p.x-.04*r, p.y-.04*r, .10*r, .027*r, '#d8f7dc', .86);
  }
  g.restore();
}

export function roadLinks(scene: MapScene) {
  const roads = new Map<number, number[]>();
  const works = new Set(scene.improvements.map(it => it.index));
  for (const city of scene.cities) {
    if (city.ownerId === null || !scene.tiles[city.index].visible) continue;
    const dirs: number[] = [];
    for (let d = 0; d < 6; d++) {
      const other = neighbourIndexOf(scene, city.index, d), tile = scene.tiles[other];
      if (!tile?.visible || !tile.biome || tile.biome === 'ocean' || scene.terrain?.peaks.includes(other)) continue;
      if (scene.territoryEdges.some(e => e.index === city.index && e.direction === d && e.ownerId === city.ownerId)) continue;
      if (works.has(other) || scene.districts.some(it => it.index === other && it.ownerId === city.ownerId && it.progress === undefined)) dirs.push(d);
    }
    if (eastBridge(scene, city.index)) dirs.push(6);
    if (dirs.length) roads.set(city.index, dirs);
  }
  return roads;
}
export function roads(g: Context, scene: MapScene, items: Item[], r: number, sq: number) {
  const path = new Path2D(), links = roadLinks(scene);
  for (const { index, p } of items) for (const d of links.get(index) ?? []) {
    const a = DIRECTION_ANGLES[d] ?? 0, x = Math.cos(a)*r, y = Math.sin(a)*r;
    path.moveTo(p.x, p.y);
    if (d === 6) path.quadraticCurveTo(p.x + r*.72, p.y + r*.4, p.x + r*1.12, p.y + r*.46);
    else path.bezierCurveTo(p.x + x*.66 - y*.25, p.y + (y*.66+x*.25)*sq, p.x+x*1.22+y*.2, p.y+(y*1.22-x*.2)*sq, p.x+x*1.73, p.y+y*1.73*sq);
  }
  g.save(); g.lineCap = 'round';
  for (const [width, color] of [[.26, '#75502652'], [.18, '#936135cf'], [.13, '#dbb274'], [.048, '#f5d494']] as const) {
    g.strokeStyle = color; g.lineWidth = r*width; g.stroke(path);
  }
  g.restore();
}
