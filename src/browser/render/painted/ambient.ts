import { usesAtlas } from './map-art.ts';
import { neighbourIndexOf } from '../projection.ts';
import { DIRECTION_ANGLES } from './kit.ts';
import { sharedEdge } from './wash.ts';
// docs/design/art-gameplay-next.md phase 2 (A6): the animated painted map — a separate dynamic layer drawn over the cached
// terrain chunks and parchment fog without ever invalidating either cache.
// - Water shimmer: gentle sunlit (or moonlit) glints along visible coast, shallow, ocean and lake tiles.
// - Drifting cloud shadows: pre-baked soft cumulus shadows moving slowly across world space.
// - Chimney & volcano smoke: pre-baked soft puffs rising lazily from cities (dark smoke + embers on damaged cities),
//   volcano craters and power plant stacks.
// Only runs when `frame.ambient` is supplied (绘卷 theme + 移动动画 on + prefers-reduced-motion off). Zero per-frame gradients.
import { hexToIndex } from '../../../core/hex.ts';
import { toWorld, worldToHex } from '../../camera.ts';
import type { Camera, Point } from '../../camera.ts';
import type { MapScene } from '../scene.ts';
import { dab, makeCanvas, noise, stream } from './kit.ts';
import { flagsFor, groundKind } from './terrain.ts';

type PuffTone = 'hearth' | 'ash' | 'soot';
const puffs = new Map<PuffTone, HTMLCanvasElement>();
function puffSprite(tone: PuffTone): HTMLCanvasElement {
  const existing = puffs.get(tone);
  if (existing) return existing;
  const size = 64, { canvas, context: g } = makeCanvas(size, size), c = size / 2;
  const color = tone === 'hearth' ? '#F8F0DC' : tone === 'ash' ? '#70635A' : '#2E2520';
  dab(g, c, c, c * .92, c * .82, color, tone === 'hearth' ? .62 : .72);
  dab(g, c - c * .18, c - c * .14, c * .52, c * .46, color, .5);
  dab(g, c + c * .2, c + c * .12, c * .46, c * .4, color, .45);
  puffs.set(tone, canvas);
  return canvas;
}

const clouds: HTMLCanvasElement[] = [];
function cloudSprite(variant: number): HTMLCanvasElement {
  if (!clouds.length) {
    for (let v = 0; v < 3; v++) {
      const w = 180, h = 110, { canvas, context: g } = makeCanvas(w, h), rnd = stream(8111 + v * 353);
      for (let k = 0; k < 7; k++) {
        const x = w * (.26 + rnd() * .48), y = h * (.3 + rnd() * .4), rx = 28 + rnd() * 26, ry = 18 + rnd() * 16;
        dab(g, x, y, rx, ry, '#1C140C', .42);
      }
      clouds.push(canvas);
    }
  }
  return clouds[variant % clouds.length];
}

export type AmbientCopy = {
  centers: readonly Point[]; onscreen(p: Point): boolean; shift: number;
};
export type AmbientArgs = {
  context: CanvasRenderingContext2D; scene: MapScene; copies: readonly AmbientCopy[];
  radius: number; squash: number; width: number; height: number; camera: Camera;
  /** Ambient clock in milliseconds; callers omit it when motion is disabled. */
  time: number; night: number;
};

/** Hook A (ground level, after terrain/fog, before plates/cities/units): gentle wave glints on visible water tiles. */
export function drawWaterShimmer(a: AmbientArgs): void {
  const { context: g, scene, copies, radius, squash, time, night } = a;
  if (scene.lens || radius < 10) return;
  const flags = flagsFor(scene), bright = new Path2D(), soft = new Path2D();
  const s = time * .0017;
  for (const copy of copies) for (const tile of scene.tiles) {
    if (!tile.visible || tile.biome !== 'ocean') continue;
    const p = copy.centers[tile.index];
    if (!copy.onscreen(p)) continue;
    const kind = groundKind(scene, flags, tile.index);
    if (usesAtlas()) for (const d of flags.coast.get(tile.index) ?? []) {
      const shore = neighbourIndexOf(scene, tile.index, d);
      if (flags.rivers.has(shore)) continue;
      // A periodic travelling wave in world space. Only the sea tile owns this edge.
      const u = Math.cos(DIRECTION_ANGLES[d]), v = Math.sin(DIRECTION_ANGLES[d]);
      const phase = 2*Math.PI*(tile.world.x/Math.sqrt(3)/22+.866*u/Math.sqrt(3))*Math.round(scene.width/6)/scene.width
        + (tile.world.y/22 + .866*v*squash)*.73 - s;
      const crest = Math.cos(phase), along = .15*Math.sin(phase);
      const depth = .65 + .04*crest + .012*noise(sharedEdge(tile.index, shore), 0);
      const x = p.x + (u*depth-v*along)*radius, y = p.y + (v*depth+u*along)*radius*squash;
      const target = crest > .38 ? bright : soft;
      target.moveTo(x+v*.21*radius, y-u*.21*radius*squash);
      target.quadraticCurveTo(x-u*.05*radius, y-v*.05*radius*squash, x-v*.21*radius, y+u*.21*radius*squash);
    }
    const count = kind === 'deep' ? 1 : 2;
    for (let k = 0; k < count; k++) {
      const seed = tile.index * 19 + k * 7;
      const wave = Math.sin(s + noise(seed, 1) * Math.PI * 2);
      if (wave < .18) continue;
      const gx = p.x + (noise(seed, 2) - .5) * radius * 1.15 + Math.sin(s * .6 + seed) * radius * .06;
      const gy = p.y + (noise(seed, 3) - .5) * radius * .92 * squash;
      const len = radius * (.12 + (wave - .18) * .18);
      const target = wave > .65 ? bright : soft;
      target.moveTo(gx - len, gy);
      target.quadraticCurveTo(gx, gy - radius * .035, gx + len, gy);
    }
  }
  g.save();
  g.lineCap = 'round';
  const hi = night > .5 ? 'rgba(206,230,255,' : 'rgba(255,252,236,';
  g.strokeStyle = `${hi}${(.24 * (1 - night * .35)).toFixed(3)})`;
  g.lineWidth = Math.max(1, radius * .035); g.stroke(soft);
  g.strokeStyle = `${hi}${(.52 * (1 - night * .35)).toFixed(3)})`;
  g.lineWidth = Math.max(1.1, radius * .042); g.stroke(bright);
  g.restore();
}

/** Draws a gentle stream of pre-baked smoke puffs rising from (x, y) and drifting with the prevailing wind. */
function drawPlume(g: CanvasRenderingContext2D, sprite: HTMLCanvasElement, x: number, y: number, radius: number, squash: number,
  time: number, seed: number, count: number, reach: number, baseSize: number, maxAlpha: number, speed: number) {
  for (let k = 0; k < count; k++) {
    const phase = (k / count + time * speed + noise(seed, 1)) % 1;
    const env = Math.sin(phase * Math.PI);
    if (env <= .02) continue;
    const px = x + phase * radius * reach * .52 + Math.sin(phase * 5.2 + seed) * radius * .05;
    const py = y - phase * radius * reach * squash;
    const size = radius * baseSize * (.55 + phase * .95);
    g.globalAlpha = env * maxAlpha;
    g.drawImage(sprite, px - size / 2, py - size / 2, size, size * .86);
  }
}

/** Hook B (atmosphere, after cities/disasters/night, before banners/selection): drifting cloud shadows and chimney / volcano smoke. */
export function drawAmbientSky(a: AmbientArgs): void {
  const { context: g, scene, copies, radius, squash, width, height, camera, time, night } = a;
  const hearth = puffSprite('hearth'), ash = puffSprite('ash'), soot = puffSprite('soot');
  g.save();
  // 1. Rising smoke plumes: cities (gentle hearth smoke; dark smoke + glowing embers when damaged), volcanoes and power plants.
  if (radius >= 12) {
    for (const copy of copies) {
      // Volcanoes in sight.
      for (const tile of scene.tiles) {
        if (!tile.visible || tile.biome !== 'volcano') continue;
        const p = copy.centers[tile.index];
        if (!copy.onscreen(p)) continue;
        drawPlume(g, ash, p.x, p.y - radius * .54 * squash, radius, squash, time, tile.index * 13, 4, .95, .44, .46 * (1 - night * .3), .00017);
      }
      // Cities in sight.
      for (const city of scene.cities) {
        const p = copy.centers[city.index];
        if (!copy.onscreen(p)) continue;
        const damaged = (city.damage ?? 0) > 0;
        if (damaged) {
          const heavy = (city.damage ?? 0) >= .45;
          drawPlume(g, soot, p.x - radius * .14, p.y - radius * .24 * squash, radius, squash, time, city.index * 29, heavy ? 5 : 3, .88, .4, heavy ? .62 : .44, .00024);
          // Rising ember sparks on heavily damaged cities.
          if (heavy) {
            g.globalAlpha = .82;
            for (let e = 0; e < 3; e++) {
              const phase = (e / 3 + time * .00045 + noise(city.index, e)) % 1;
              const ex = p.x + (noise(city.index + e, 2) - .5) * radius * .5 + phase * radius * .18;
              const ey = p.y - radius * (.12 + phase * .65) * squash;
              g.beginPath(); g.arc(ex, ey, Math.max(1.1, radius * .03), 0, Math.PI * 2);
              g.fillStyle = e % 2 ? '#FFE07A' : '#FF7230'; g.fill();
            }
          }
        } else {
          drawPlume(g, hearth, p.x - radius * .22, p.y - radius * .26 * squash, radius, squash, time, city.index * 17, 2, .52, .24, .32 * (1 - night * .35), .00014);
          if ((city.population ?? 3) >= 7) {
            drawPlume(g, hearth, p.x + radius * .26, p.y - radius * .2 * squash, radius, squash, time, city.index * 23 + 5, 2, .48, .22, .28 * (1 - night * .35), .00013);
          }
        }
      }
      // Completed visible power plants: light cooling-stack wisps.
      if (!scene.lens) for (const district of scene.districts) {
        if (district.kind !== 'powerPlantDistrict' || district.memory || district.progress !== undefined) continue;
        const p = copy.centers[district.index];
        if (!copy.onscreen(p)) continue;
        drawPlume(g, hearth, p.x - radius * .36, p.y - radius * .72 * squash, radius, squash, time, district.index * 31, 3, .62, .26, .34 * (1 - night * .3), .00016);
      }
    }
  }
  // 2. Slowly drifting cloud shadows anchored in world space; O(1) tile lookup per cloud (instead of clipping all visible hexes).
  if (!scene.lens) {
    const cell = 420 * camera.zoom;
    if (cell >= 60) {
      const driftX = time * .011 * camera.zoom, driftY = time * .0038 * camera.zoom;
      const col0 = Math.floor((-camera.x - driftX) / cell) - 1, col1 = Math.ceil((width - camera.x - driftX) / cell) + 1;
      const row0 = Math.floor((-camera.y - driftY) / cell) - 1, row1 = Math.ceil((height - camera.y - driftY) / cell) + 1;
      g.globalAlpha = night > .5 ? .11 : .18;
      for (let row = row0; row <= row1; row++) for (let col = col0; col <= col1; col++) {
        const h = Math.imul(col * 73856093 ^ row * 19349663 ^ scene.seed, 2654435761) >>> 0;
        if ((h % 100) >= 58) continue;
        const jx = ((h >>> 8) % 1000) / 1000, jy = ((h >>> 18) % 1000) / 1000;
        const sx = camera.x + (col + jx) * cell + driftX, sy = camera.y + (row + jy) * cell + driftY;
        const scale = (.75 + ((h >>> 4) % 10) * .065) * camera.zoom;
        const sprite = cloudSprite(h % 3), cw = sprite.width * scale * 1.35, ch = sprite.height * scale * 1.35 * squash;
        if (sx + cw < -40 || sx - cw > width + 40 || sy + ch < -40 || sy - ch > height + 40) continue;
        // Draw only when the cloud centre sits over a visible explored tile (keeps unexplored blank paper and fog chart clean).
        const under = hexToIndex(worldToHex(toWorld({ x: sx, y: sy }, camera)), scene);
        if (under === null || !scene.tiles[under]?.visible || !scene.tiles[under]?.biome) continue;
        g.drawImage(sprite, sx - cw / 2, sy - ch / 2, cw, ch);
      }
    }
  }
  g.restore();
}
