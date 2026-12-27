// Blender film is 18 × 14 units, shifted 2.5 units east. The ground is already
// projected at asin(.8) so the source and destination need ONE uniform scale.
import { artUrl, stamp } from './atlas.ts';
import { mapArtKey, usesAtlas } from './map-art.ts';
import { inkWashCanvas } from './works.ts';
import { DIRECTION_ANGLES } from './kit.ts';
import { dab, makeCanvas, spriteCache } from './kit.ts';
import type { ArtTown } from './map-art.ts';
import { TOWN } from './tokens.ts';
import type { MapScene, SceneCity } from '../scene.ts';
import { neighbourIndexOf } from '../projection.ts';

export const citadelTier = (population: number) => population >= 8 ? 3 : population >= 5 ? 2 : 1;
const HEX = 5.718, ORIGIN_X = 6.5, ORIGIN_Y = 7;
const images = new Map<number, HTMLImageElement | HTMLCanvasElement>();
const sprites = spriteCache<ArtTown>(48);

const pending = new Map<number, Promise<void>>();
let redraw = () => {};
// Register the frame callback without requesting any tier until its public city is on screen.
export function loadCitadels(ready: () => void = redraw) {
  redraw = ready;
  return Promise.all(pending.values());
}
// At MAX_ZOOM and DPR 2 the whole 18-unit film spans < 600 device pixels.
// Preserve the exact film ratio and crop coordinates. Keep one source decode
// in flight on touch devices, within the 10 MiB transient reserve.
let mobileQueue = Promise.resolve();
async function decodeTier(tier: number, mobile: boolean) {
  const image = new Image();
  image.src = artUrl(`/citadels/new${tier}.webp`);
  try { await image.decode(); }
  catch { console.warn('Missing miniature', tier); return; }
  if (mobile) {
    const { canvas, context } = makeCanvas(image.naturalWidth / 2, image.naturalHeight / 2);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    images.set(tier, canvas);
  } else images.set(tier, image);
  redraw();
}
function requestTier(tier: number) {
  if (pending.has(tier)) return;
  const mobile = matchMedia('(pointer: coarse)').matches;
  const task = mobile ? (mobileQueue = mobileQueue.then(() => decodeTier(tier, true))) : decodeTier(tier, false);
  pending.set(tier, task);
}
export const cityBytes = () => [...images.values()].reduce((sum, im) => sum + im.width * im.height * 4, 0);
export function eastBridge(scene: MapScene, index: number) {
  const east = neighbourIndexOf(scene, index, 0);
  return scene.tiles[east]?.visible && scene.terrain?.rivers.some(r => r.index === east && r.links.includes(4))
    && !scene.territoryEdges.some(e => e.index === index && e.direction === 0);
}
export function rememberedCitadelSprite(scene: MapScene, city: SceneCity & { round: number }, R: number) {
  return citadelSprite(scene, city, R, true)?.town;
}
export function citadelSprite(scene: MapScene, city: SceneCity, R: number, memory = false): ArtTown | undefined {
  const tile = scene.tiles[city.index];
  if (!tile?.biome || tile.biome === 'ocean' || (!memory && !tile.visible)) return;
  const tier = city.population === undefined ? (city.era === 'late' ? 3 : city.era === 'middle' ? 2 : 1) : citadelTier(city.population);
  const image = images.get(tier);
  if (!image) { requestTier(tier); return; }
  const bridge = !memory && eastBridge(scene, city.index);
  const coast = DIRECTION_ANGLES.reduce((mask, _, d) => scene.tiles[neighbourIndexOf(scene, city.index, d)]?.biome === 'ocean' ? mask | 1 << d : mask, 0);
  const water = !memory && (scene.terrain?.rivers.find(r => r.index === city.index)?.links[0]
    ?? DIRECTION_ANGLES.findIndex((_, d) => (coast & 1 << d) !== 0 || scene.terrain?.rivers.some(r => r.index === neighbourIndexOf(scene, city.index, d) && scene.tiles[r.index].visible)));
  const damage = memory ? 0 : (city.damage ?? 0) >= .45 ? 2 : city.damage ? 1 : 0;
  return sprites.get(`${tier}|${R}|${!!bridge}|${damage}|${tile.biome}|${coast}|${water}|${city.ownerId}|${memory}|${mapArtKey()}`, () => {
    const { canvas: town, context: g } = makeCanvas(R * (bridge ? 3.4 : TOWN.width), R * TOWN.height);
    const x = R * TOWN.ox, y = R * TOWN.oy, u = R / HEX;
    g.translate(x, y);
    if (usesAtlas()) {
      g.save(); g.scale(1, .8);
      stamp(g, tile.biome!, 0, 0, 2.14 * R);
      if (tile.biome === 'forest' || tile.biome === 'grassland') {
        for (const a of [2.6, 3.4, 4, 5.3, .48, .91]) stamp(g, 'bush', Math.cos(a)*R*.79, Math.sin(a)*R*.79, R*.52);
      }
      DIRECTION_ANGLES.forEach((angle, d) => {
        if (!(coast & 1 << d)) return;
        g.save(); g.rotate(angle - Math.PI / 2);
        stamp(g, d >= 1 && d <= 3 ? 'sun' : 'shade', 0, R * .85, 1.08 * R);
        g.restore();
      });
      g.restore();
    }
    // Body and short cast shadow are premasked together. The detached bridge
    // starts beyond x=5, in the transparent gap after the last tree.
    const w = bridge ? 18 : ORIGIN_X + 5;
    g.drawImage(image, 0, 0, image.width * w / 18, image.height,
      -ORIGIN_X * u, -ORIGIN_Y * u, w * u, 14 * u);
    if (damage) dab(g, -.22 * R, -.08 * R, .46 * R, .38 * R, '#261509', damage === 2 ? .65 : .38);
    const { canvas: lights, context: l } = makeCanvas(town.width, town.height);
    if (memory) return { town: inkWashCanvas(town), lights };
    if (city.ownerId !== null) {
      const flag = ['#16705b', '#ad342d', '#57438e', '#a36116'][city.ownerId % 4];
      g.save(); g.translate(-.54*R, -.24*R); g.scale(R, R);
      g.fillStyle = '#372412'; g.fillRect(-.021, -.58, .042, .66);
      g.beginPath(); g.moveTo(0, -.58); g.lineTo(.38, -.54); g.lineTo(.29, -.44); g.lineTo(.38, -.32); g.lineTo(0, -.35); g.closePath();
      g.fillStyle = flag; g.fill(); g.lineWidth = .026; g.strokeStyle = '#ffda83'; g.stroke();
      g.fillStyle = '#fff3c4';
      for (let i = 0; i <= city.ownerId % 4; i++) g.fillRect(.045 + i*.055, -.49, .03, .09);
      g.restore();
    }
    if (water !== false && water >= 0) {
      const a = DIRECTION_ANGLES[water], cx = x + Math.cos(a)*R*.87, cy = y + Math.sin(a)*R*.69;
      for (let i = 0; i < 4; i++) dab(l, cx + R*.027*(i%2), cy + i*R*.043, R*(.17-.03*i), .025*R, '#FFCF76', .73-.12*i);
    }
    dab(l, x, y, .82 * R, .55 * R, '#FFA040', .18);
    for (const dx of [-.43, 0, .43]) dab(l, x + R * dx, y + R * (dx ? .2 : .44), R * .13, R * .1, '#FFBD50', .68);
    return { town, lights };
  });
}
