// docs/design/art-gameplay-next.md phase 2 (A4): textured painted roads — tier 1 trodden dirt roads with twin wagon ruts,
// tier 2 dressed cobblestone/flagstone highways with stone curbs, river crossings, and sepia dashed ink lines in fog memory.
// Baked per (tier, linkMask, variant, memory, river, R, sq) into a small offscreen canvas whose (ox, oy) is the tile centre,
// with cubic splines entering every hex edge strictly perpendicular so adjacent tiles join seamlessly without seams.
import type { Point } from '../../camera.ts';
import { neighbourIndexOf } from '../projection.ts';
import type { MapScene } from '../scene.ts';
import { DIRECTION_ANGLES, alpha, bucket, makeCanvas, spriteCache, stream } from './kit.ts';
import { flagsFor } from './terrain.ts';

type RoadSprite = { canvas: HTMLCanvasElement; ox: number; oy: number };
type Cubic = { p0: Point; c0: Point; c1: Point; p1: Point };

const cache = spriteCache<RoadSprite>(360);
const INK = '#4A3420';
const EDGE_REACH = .875;

function evalCubic(c: Cubic, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * c.p0.x + 3 * u * u * t * c.c0.x + 3 * u * t * t * c.c1.x + t * t * t * c.p1.x,
    y: u * u * u * c.p0.y + 3 * u * u * t * c.c0.y + 3 * u * t * t * c.c1.y + t * t * t * c.p1.y,
  };
}
function tangentCubic(c: Cubic, t: number): Point {
  const u = 1 - t;
  const dx = 3 * u * u * (c.c0.x - c.p0.x) + 6 * u * t * (c.c1.x - c.c0.x) + 3 * t * t * (c.p1.x - c.c1.x);
  const dy = 3 * u * u * (c.c0.y - c.p0.y) + 6 * u * t * (c.c1.y - c.c0.y) + 3 * t * t * (c.p1.y - c.c1.y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

/** Smooth curves for a tile's link mask; edge endpoints and entry tangents stay exact so neighbouring tiles meet smoothly. */
function splinesFor(ox: number, oy: number, R: number, sq: number, links: readonly number[], variant: number, stub = false): { curves: Cubic[]; hub: Point | null } {
  const edge = (d: number, reach = EDGE_REACH): Point => {
    const a = DIRECTION_ANGLES[d];
    return { x: ox + Math.cos(a) * R * reach, y: oy + Math.sin(a) * R * reach * sq };
  };
  const rnd = stream(3301 + variant * 173 + links.reduce((m, d) => m | (1 << d), 0) * 31);
  if (stub) {
    // Half-segments from a city's shared hex edges straight into the city plaza.
    const hub = { x: ox, y: oy };
    return { curves: links.map(d => ({ p0: edge(d), c0: edge(d, .55), c1: edge(d, .25), p1: hub })), hub: null };
  }
  if (links.length === 0) {
    const j = (rnd() - .5) * R * .14;
    return {
      curves: [{ p0: { x: ox - R * .48, y: oy + j * sq }, c0: { x: ox - R * .18, y: oy - R * .08 * sq }, c1: { x: ox + R * .18, y: oy + R * .08 * sq }, p1: { x: ox + R * .48, y: oy - j * sq } }],
      hub: null,
    };
  }
  if (links.length === 1) {
    const d = links[0], a = DIRECTION_ANGLES[d];
    const hub = { x: ox - Math.cos(a) * R * .1, y: oy - Math.sin(a) * R * .1 * sq };
    return { curves: [{ p0: edge(d), c0: edge(d, .5), c1: edge(d, .15), p1: hub }], hub };
  }
  if (links.length === 2) {
    const [d0, d1] = links, p0 = edge(d0), p1 = edge(d1);
    const jx = (rnd() - .5) * R * .1, jy = (rnd() - .5) * R * .08 * sq;
    const c0 = { x: edge(d0, .38).x + jx, y: edge(d0, .38).y + jy };
    const c1 = { x: edge(d1, .38).x + jx, y: edge(d1, .38).y + jy };
    return { curves: [{ p0, c0, c1, p1 }], hub: null };
  }
  const hub = { x: ox + (rnd() - .5) * R * .08, y: oy + (rnd() - .5) * R * .06 * sq };
  return {
    curves: links.map(d => ({ p0: edge(d), c0: edge(d, .46), c1: { x: (edge(d, .2).x + hub.x) / 2, y: (edge(d, .2).y + hub.y) / 2 }, p1: hub })),
    hub,
  };
}

function traceCurves(g: CanvasRenderingContext2D, curves: readonly Cubic[]) {
  g.beginPath();
  for (const c of curves) { g.moveTo(c.p0.x, c.p0.y); g.bezierCurveTo(c.c0.x, c.c0.y, c.c1.x, c.c1.y, c.p1.x, c.p1.y); }
}

/** Samples points along a cubic curve at uniform parameter steps. */
function sampleCurve(c: Cubic, steps: number): { p: Point; t: Point; n: Point }[] {
  const out: { p: Point; t: Point; n: Point }[] = [];
  for (let i = 0; i <= steps; i++) {
    const s = i / steps, p = evalCubic(c, s), t = tangentCubic(c, s);
    out.push({ p, t, n: { x: -t.y, y: t.x } });
  }
  return out;
}

/** Tier 1 dirt road: earthy verge, ochre clay bed, twin parallel wagon ruts, dusty centre crown and pebble flecks. */
function paintDirtRoad(g: CanvasRenderingContext2D, curves: readonly Cubic[], hub: Point | null, R: number, sq: number, river: boolean, variant: number) {
  const rnd = stream(6011 + variant * 131);
  g.lineCap = 'round'; g.lineJoin = 'round';
  // 1. Soft earthen verge shadow & worn dirt shoulder.
  traceCurves(g, curves); g.strokeStyle = 'rgba(66,46,24,.34)'; g.lineWidth = Math.max(3, R * .3); g.stroke();
  if (hub) { g.beginPath(); g.ellipse(hub.x, hub.y, R * .19, R * .16 * sq, 0, 0, Math.PI * 2); g.fillStyle = 'rgba(66,46,24,.28)'; g.fill(); }
  // 2. Main trodden clay roadbed.
  traceCurves(g, curves); g.strokeStyle = '#AA804E'; g.lineWidth = Math.max(2.2, R * .21); g.stroke();
  if (hub) { g.beginPath(); g.ellipse(hub.x, hub.y, R * .15, R * .13 * sq, 0, 0, Math.PI * 2); g.fillStyle = '#B8905C'; g.fill(); }
  // 3. Sunlit dusty centre.
  traceCurves(g, curves); g.strokeStyle = '#C9A46E'; g.lineWidth = Math.max(1.5, R * .13); g.stroke();
  // 4. Twin parallel wagon ruts (车辙) + faint grassy crown between them.
  const rutOffset = R * .054;
  for (const c of curves) {
    const samples = sampleCurve(c, 12);
    for (const side of [-1, 1]) {
      g.beginPath();
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i], x = s.p.x + s.n.x * rutOffset * side, y = s.p.y + s.n.y * rutOffset * side;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.strokeStyle = 'rgba(84,54,26,.62)'; g.lineWidth = Math.max(.9, R * .028); g.stroke();
    }
    // Scattered verge pebbles and grass flecks.
    for (let i = 2; i < samples.length - 1; i += 3) {
      const s = samples[i], side = i % 2 ? 1 : -1, dist = R * (.12 + rnd() * .05);
      g.beginPath(); g.arc(s.p.x + s.n.x * dist * side, s.p.y + s.n.y * dist * side, Math.max(.8, R * .018), 0, Math.PI * 2);
      g.fillStyle = rnd() < .5 ? 'rgba(92,66,36,.55)' : 'rgba(232,212,168,.55)'; g.fill();
    }
  }
  traceCurves(g, curves); g.strokeStyle = 'rgba(235,215,168,.42)'; g.lineWidth = Math.max(.8, R * .026); g.stroke();
  // 5. Timber plank bridge across a river tile.
  if (river && curves.length) {
    const mid = sampleCurve(curves[0], 8)[4], ang = Math.atan2(mid.t.y, mid.t.x);
    g.save(); g.translate(mid.p.x, mid.p.y); g.rotate(ang);
    const len = R * .34, hw = R * .12;
    g.fillStyle = '#8F6438'; g.strokeStyle = '#3A2412'; g.lineWidth = Math.max(1, R * .022);
    g.fillRect(-len / 2, -hw, len, hw * 2); g.strokeRect(-len / 2, -hw, len, hw * 2);
    for (let k = -2; k <= 2; k++) { g.beginPath(); g.moveTo(k * len * .18, -hw); g.lineTo(k * len * .18, hw); g.strokeStyle = 'rgba(54,34,16,.55)'; g.lineWidth = Math.max(.8, R * .015); g.stroke(); }
    g.strokeStyle = '#5A3A1C'; g.lineWidth = Math.max(1.2, R * .032);
    g.beginPath(); g.moveTo(-len * .52, -hw); g.lineTo(len * .52, -hw); g.moveTo(-len * .52, hw); g.lineTo(len * .52, hw); g.stroke();
    g.restore();
  }
}

/** Tier 2 stone highway: dark curbs, mortar bed, individual bevelled flagstones, junction cobbles and arched stone river bridges. */
function paintStoneRoad(g: CanvasRenderingContext2D, curves: readonly Cubic[], hub: Point | null, R: number, sq: number, river: boolean, variant: number) {
  const rnd = stream(7027 + variant * 197);
  const stones = ['#DED3BA', '#CFC3A6', '#D6CAAE', '#C3B699'];
  g.lineCap = 'round'; g.lineJoin = 'round';
  // 1. Roadbed drop shadow + dressed dark stone curb.
  traceCurves(g, curves); g.strokeStyle = 'rgba(34,26,18,.42)'; g.lineWidth = Math.max(3.8, R * .34); g.stroke();
  traceCurves(g, curves); g.strokeStyle = '#5E5346'; g.lineWidth = Math.max(3, R * .28); g.stroke();
  // 2. Limestone mortar base.
  traceCurves(g, curves); g.strokeStyle = '#9F937C'; g.lineWidth = Math.max(2.2, R * .22); g.stroke();
  if (hub) {
    g.beginPath(); g.ellipse(hub.x, hub.y, R * .2, R * .17 * sq, 0, 0, Math.PI * 2);
    g.fillStyle = '#5E5346'; g.fill();
    g.beginPath(); g.ellipse(hub.x, hub.y, R * .16, R * .135 * sq, 0, 0, Math.PI * 2);
    g.fillStyle = '#D6CAAE'; g.fill();
    g.strokeStyle = 'rgba(66,56,44,.5)'; g.lineWidth = Math.max(.8, R * .018); g.stroke();
  }
  // 3. Individual staggered flagstones along each curve.
  const slabLen = R * .125, slabWid = R * .085;
  for (const c of curves) {
    const approx = Math.hypot(c.p1.x - c.p0.x, c.p1.y - c.p0.y) * 1.15;
    const count = Math.max(4, Math.min(14, Math.round(approx / (R * .14))));
    const samples = sampleCurve(c, count);
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1], b = samples[i];
      const mx = (a.p.x + b.p.x) / 2, my = (a.p.y + b.p.y) / 2, ang = Math.atan2(b.p.y - a.p.y, b.p.x - a.p.x);
      g.save(); g.translate(mx, my); g.rotate(ang);
      for (const row of [-1, 1]) {
        const stagger = row > 0 ? slabLen * .2 : -slabLen * .12;
        const w = slabLen * (.85 + rnd() * .24), h = slabWid * (.86 + rnd() * .16), y = row * slabWid * .54 - h / 2;
        g.fillStyle = stones[Math.floor(rnd() * stones.length)];
        g.strokeStyle = 'rgba(58,48,36,.58)'; g.lineWidth = Math.max(.7, R * .014);
        g.beginPath(); g.roundRect(-w / 2 + stagger, y, w, h, Math.max(.8, R * .018)); g.fill(); g.stroke();
        // Sunlit bevel edge on each stone.
        g.strokeStyle = 'rgba(255,250,236,.48)'; g.lineWidth = Math.max(.6, R * .012);
        g.beginPath(); g.moveTo(-w * .38 + stagger, y + h * .2); g.lineTo(w * .32 + stagger, y + h * .2); g.stroke();
      }
      g.restore();
    }
    // Bright outer curb trim lines.
    const curb = R * .12;
    for (const side of [-1, 1]) {
      g.beginPath();
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i], x = s.p.x + s.n.x * curb * side, y = s.p.y + s.n.y * curb * side;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.strokeStyle = side < 0 ? 'rgba(255,248,230,.38)' : 'rgba(42,34,24,.45)'; g.lineWidth = Math.max(.8, R * .02); g.stroke();
    }
  }
  // 4. Dressed stone bridge parapets when crossing a river.
  if (river && curves.length) {
    const mid = sampleCurve(curves[0], 8)[4], ang = Math.atan2(mid.t.y, mid.t.x);
    g.save(); g.translate(mid.p.x, mid.p.y); g.rotate(ang);
    const len = R * .4, hw = R * .145;
    g.fillStyle = '#D9CEB6'; g.strokeStyle = '#3A2E22'; g.lineWidth = Math.max(1, R * .022);
    for (const side of [-1, 1]) {
      g.beginPath(); g.roundRect(-len / 2, side * hw - R * .03, len, R * .06, R * .02); g.fill(); g.stroke();
      for (const post of [-.45, 0, .45]) {
        g.fillStyle = '#EFE6D2'; g.fillRect(post * len - R * .03, side * hw - R * .04, R * .06, R * .08); g.strokeRect(post * len - R * .03, side * hw - R * .04, R * .06, R * .08);
      }
      g.fillStyle = '#D9CEB6';
    }
    g.restore();
  }
}

/** Remembered road in fog: hand-drawn dashed sepia ink along the same smooth curves (tier 2 gets double-lined cartography dashes). */
function paintMemoryRoad(g: CanvasRenderingContext2D, curves: readonly Cubic[], tier: 1 | 2, R: number) {
  g.lineCap = 'round'; g.lineJoin = 'round';
  traceCurves(g, curves);
  if (tier >= 2) {
    g.setLineDash([R * .2, R * .12]);
    g.strokeStyle = alpha(INK, .82); g.lineWidth = Math.max(2, R * .11); g.stroke();
    g.strokeStyle = 'rgba(226,208,172,.75)'; g.lineWidth = Math.max(.9, R * .038); g.stroke();
  } else {
    g.setLineDash([R * .15, R * .12]);
    g.strokeStyle = alpha(INK, .76); g.lineWidth = Math.max(1.2, R * .068); g.stroke();
  }
  g.setLineDash([]);
}

function roadSprite(tier: 1 | 2, links: readonly number[], memory: boolean, river: boolean, variant: number, R: number, sq: number, stub = false): RoadSprite {
  const mask = links.reduce((m, d) => m | (1 << d), 0), v = variant % 2;
  return cache.get(`${stub ? 's' : 'r'}|${tier}|${mask}|${memory ? 1 : 0}|${river ? 1 : 0}|${v}|${R}|${sq}`, () => {
    const w = R * 2.3, h = R * 2.3 * sq + R * .3, ox = w / 2, oy = h / 2;
    const { canvas, context: g } = makeCanvas(w, h);
    const { curves, hub } = splinesFor(ox, oy, R, sq, links, v, stub);
    if (memory) paintMemoryRoad(g, curves, tier, R);
    else if (tier >= 2) paintStoneRoad(g, curves, hub, R, sq, river, v);
    else paintDirtRoad(g, curves, hub, R, sq, river, v);
    return { canvas, ox, oy };
  });
}

export type RoadDrawArgs = {
  context: CanvasRenderingContext2D; centers: readonly Point[]; onscreen(p: Point): boolean;
  scene: MapScene; radius: number; squash: number; dpr: number;
};

/** Draws every known road tile plus short connecting stubs into neighbouring city plazas. */
export function drawRoadsPainted(d: RoadDrawArgs): void {
  const { context: g, centers, radius, scene, squash, dpr } = d;
  if (!scene.roads?.length) return;
  const R = bucket(radius * dpr), k = radius / R, flags = flagsFor(scene);
  const byIndex = new Map(scene.roads.map(road => [road.index, road]));
  const blit = (sprite: RoadSprite, p: Point) => g.drawImage(sprite.canvas, p.x - sprite.ox * k, p.y - sprite.oy * k, sprite.canvas.width * k, sprite.canvas.height * k);
  // 1. Road tiles.
  for (const road of scene.roads) {
    const p = centers[road.index];
    if (!d.onscreen(p)) continue;
    const memory = road.memory || Boolean(flags.fog[road.index]);
    const sprite = roadSprite(road.tier, road.links, memory, flags.rivers.has(road.index), road.index, R, squash);
    blit(sprite, p);
  }
  // 2. City connectors: plug neighbouring road arms seamlessly into the city plaza.
  const drawCityStubs = (index: number, memory: boolean) => {
    const p = centers[index];
    if (!d.onscreen(p)) return;
    const tier1: number[] = [], tier2: number[] = [];
    for (let dir = 0; dir < 6; dir++) {
      const other = neighbourIndexOf(scene, index, dir);
      if (other < 0) continue;
      const road = byIndex.get(other);
      if (!road) continue;
      if (road.tier >= 2) tier2.push(dir); else tier1.push(dir);
    }
    if (tier1.length) blit(roadSprite(1, tier1, memory, false, index, R, squash, true), p);
    if (tier2.length) blit(roadSprite(2, tier2, memory, false, index, R, squash, true), p);
  };
  for (const city of scene.cities) drawCityStubs(city.index, Boolean(flags.fog[city.index]));
  for (const city of scene.rememberedCities) drawCityStubs(city.index, true);
}
