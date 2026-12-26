// Blender film is 18 × 14 units, shifted 2.5 units east. The ground is already
// projected at asin(.8) so the source and destination need ONE uniform scale.
import { dab, makeCanvas, spriteCache } from './kit.ts';
import type { ArtTown } from './map-art.ts';
import { TOWN } from './tokens.ts';
import type { MapScene, SceneCity } from '../scene.ts';
import { neighbourIndexOf } from '../projection.ts';

export const citadelTier = (population: number) => population >= 8 ? 3 : population >= 5 ? 2 : 1;
const HEX = 5.718, ORIGIN_X = 6.5, ORIGIN_Y = 7;
const images = new Map<number, HTMLImageElement>();
const sprites = spriteCache<ArtTown>(48);

export async function loadCitadels(): Promise<void> {
  await Promise.all([1, 2, 3].map(async tier => {
    const image = new Image();
    image.src = `/citadels/new${tier}.webp`;
    await image.decode();
    images.set(tier, image);
  }));
}

export function citadelSprite(scene: MapScene, city: SceneCity, R: number): ArtTown | undefined {
  // A foreign or remembered town has no disclosed census. Keep its existing artwork.
  if (city.population === undefined) return;
  const tier = citadelTier(city.population), image = images.get(tier);
  if (!image) return;
  const east = neighbourIndexOf(scene, city.index, 0);
  const bridge = scene.tiles[east]?.visible && scene.terrain?.rivers.some(r => r.index === east && r.links.includes(4))
    && !scene.territoryEdges.some(e => e.index === city.index && e.direction === 0);
  const damage = (city.damage ?? 0) >= .45 ? 2 : city.damage ? 1 : 0;
  return sprites.get(`${tier}|${R}|${!!bridge}|${damage}`, () => {
    const { canvas: town, context: g } = makeCanvas(R * (bridge ? 3.4 : TOWN.width), R * TOWN.height);
    const x = R * TOWN.ox, y = R * TOWN.oy, u = R / HEX;
    g.translate(x, y);
    // The road is part of the town, ending at the original painted lane's SW endpoint.
    g.save(); g.scale(u, u); g.lineCap = 'round';
    for (const [width, color] of [[.8, '#79563698'], [.59, '#D7AF78'], [.22, '#E8C690']] as const) {
      g.beginPath(); g.moveTo(0, 2.7); g.bezierCurveTo(0, 4.6, -2.8, 3.9, -5.26, 3.32);
      if (bridge) { g.moveTo(3.2, 1.4); g.quadraticCurveTo(4.2, 3.1, 5.6, 2.65); }
      g.strokeStyle = color; g.lineWidth = width;
      g.stroke();
    }
    g.restore();
    // Body and short cast shadow are premasked together. The detached bridge
    // starts beyond x=5, in the transparent gap after the last tree.
    const w = bridge ? 18 : ORIGIN_X + 5;
    g.drawImage(image, 0, 0, image.naturalWidth * w / 18, image.naturalHeight,
      -ORIGIN_X * u, -ORIGIN_Y * u, w * u, 14 * u);
    if (damage) dab(g, -.22 * R, -.08 * R, .46 * R, .38 * R, '#261509', damage === 2 ? .65 : .38);
    const { canvas: lights, context: l } = makeCanvas(town.width, town.height);
    dab(l, x, y, .82 * R, .55 * R, '#FFA040', .18);
    for (const dx of [-.43, 0, .43]) dab(l, x + R * dx, y + R * (dx ? .2 : .44), R * .13, R * .1, '#FFBD50', .68);
    return { town, lights };
  });
}
