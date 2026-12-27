import { cells } from './registry.ts';
import { makeCanvas, spriteCache } from './kit.ts';
import { inkWashCanvas } from './works.ts';
import type { ArtProp, ArtTile, MapArt } from './map-art.ts';

import { artUrl } from './registry.ts';
export { artUrl };
export const atlasCells = new Map(cells.map(cell => [cell.id, cell]));
const images = new Map<string, HTMLImageElement>();
const base = '/map-art/blender/';
export function texture(name: string) { return images.get(name); }
export function stamp(g: CanvasRenderingContext2D, id: string, x: number, y: number, size: number) {
  const cell = atlasCells.get(id)!;
  const image = texture(cell.atlas);
  if (!image) return false;
  const scale = size / cell.w;
  g.drawImage(image, cell.x, cell.y, cell.w, cell.h, x - cell.ax * scale, y - cell.ay * scale, size, cell.h * scale);
  return true;
}

// Compose only from the public scene. Source light stays northwest on every piece.
function prop(tile: ArtTile, R: number): ArtProp | undefined {
  const { biome, variant: v, alt, coast } = tile;
  const pick = v + 4 * alt;

  if (!tile.landmark && biome === 'ocean' && !tile.lake && !(coast && pick === 2)) return null;
  if (!tile.landmark && biome === 'grassland' && !tile.hill && !tile.peak && !pick) return null;
  const { canvas, context: g } = makeCanvas(2.6 * R, 2.9 * R);
  const ox = canvas.width / 2, oy = 1.83 * R;
  let ok = true;
  function mark(name: string, x: number, y: number, size: number) {
    if (!stamp(g, name, ox + x * R, oy + y * R, R * size)) ok = false;
  }
  if (tile.landmark) {
    mark(tile.landmark, 0, .07, 2.46);
  } else if (biome === 'volcano') {
    mark(['fireMountain', 'caldera', 'lavaCone', 'cinder'][v], 0, .08, 2.96);
    mark(['charred', 'charredFork', 'ember', 'basalt'][v], alt ? .48 : -.48, .32, 1.02);
  } else if (tile.peak || biome === 'mountain') {
    const peaks = ['summit', 'summitTwin', 'summitWest', 'summitEast'];
    const ridges = ['ridge', 'ridgeTwin', 'mesa', 'spur'];
    mark((tile.peak ? peaks : ridges)[v], 0, .14, tile.peak ? 3.12 : 2.74);
    if (!tile.peak && alt) mark(['pine', 'spruceDark', 'boulders', 'snag'][v], -.45, .31, 1.09);
  } else {
    if (tile.hill) {
      const pair = biome === 'snow' ? ['snowHill', 'snowRidge'] : biome === 'desert' ? ['duneHill', 'duneRidge'] : ['hill', 'foothills'];
      mark(pair[alt], 0, .12, 2.72);
    }
    if (biome === 'forest') {
      const clump = ['copse', 'glade', 'thicket', 'spinney', 'pinewood', 'mixedWood', 'pinewood', 'spinney'][pick];
      const left = ['oak', 'oakWide', 'linden', 'lindenGold', 'pine', 'pineBlue', 'firTall', 'spruce'][pick];
      const right = ['groveOak', 'linden', 'autumn', 'fir', 'spruceDark', 'firTall', 'pineBlue', 'fir'][pick];
      mark(clump, 0, -.09, tile.woods ? 2.52 : 2.24);
      if (tile.woods) {
        mark(left, -.48, .23, 1.46);
        mark(right, .45, .25, 1.39);
      } else mark(alt ? 'sage' : 'bush', -.38, .3, 1.04);
    } else if (biome === 'snow') {
      mark('drift', -.21, .27, 1);
      mark(['cedar', 'cedarTall', 'iceRock', 'cedarTwin'][v], .14, .12, v === 2 ? 1.13 : 1.72);
    } else if (biome === 'desert') {
      mark('dune', -.2, .16, 1.16);
      const dry = ['sandstone', 'cactus', 'dead', 'pad', 'saguaro', 'deadFork', 'sage', 'snag'];
      mark(coast && v < 2 ? (alt ? 'palm' : 'palmPair') : dry[pick], .18, .07, 1.51);
    } else if (tile.lake) mark(alt ? 'lilypads' : 'reeds', .15, .15, .96);
    else if (biome === 'ocean') mark('reef', 0, .08, 1.27);
    else if (pick) {
      const fields = ['bush', 'flowers', 'rocks', 'oak', 'berry', 'flowers', 'boulders', 'linden'];
      mark(coast && v === 3 ? 'palmYoung' : fields[pick], (alt ? 1 : -1) * .25, .17, v === 3 ? 1.56 : .98);
    }
  }
  return ok ? { canvas, ox, oy } : undefined;
}

const optional = new Set(['landmarks-atlas', 'works-districts-atlas']);
const pending = new Set<string>();
const works = spriteCache<NonNullable<ArtProp>>(96);
export function releaseAtlas() { images.clear(); pending.clear(); works.clear(); }

/** Called only for public, projected sites. Keep the procedural fallback until decode succeeds. */
export function requestAtlas(name: 'landmarks-atlas' | 'works-districts-atlas', ready: () => void) {
  if (pending.has(name) || images.has(name)) return;
  pending.add(name);
  const image = new Image();
  image.src = artUrl(base + name + '.webp');
  void image.decode().then(() => {
    if (pending.has(name) && tickets.get(name) === image) { images.set(name, image); ready(); }
  }, () => console.warn('Missing map texture', name)).finally(() => {
    if (tickets.get(name) === image) tickets.delete(name);
  });
  tickets.set(name, image);
}
const tickets = new Map<string, HTMLImageElement>();

export function workSprite(id: string, R: number, memory: boolean) {
  const cell = atlasCells.get(id);
  if (!cell || !texture(cell.atlas)) return;
  return works.get([id, R, memory].join('|'), () => {
    const size = Math.ceil(R * (cell.w === 384 ? 2.28 : 2.06));
    const { canvas, context } = makeCanvas(size, size);
    const ox = size / 2, oy = size * cell.ay / cell.h;
    stamp(context, id, ox, oy, size);
    return { canvas: memory ? inkWashCanvas(canvas, true) : canvas, ox, oy };
  });
}
export async function blenderArt(active: () => boolean): Promise<MapArt> {
  pending.clear();
  const names = [...new Set(cells.map(c => c.atlas).filter(name => !optional.has(name))), 'paper-tile', ...['grass', 'forest', 'desert', 'snow', 'water', 'rock'].map(k => 'ground/' + k)];
  await Promise.all(names.map(async name => {
    if (images.has(name)) return;
    const image = new Image();
    image.src = artUrl(base + name + '.webp');
    try { await image.decode(); if (active()) images.set(name, image); }
    catch { console.warn('Missing map texture', name); }
  }));
  return {
    id: 'blender',
    get landmarks() { return images.has('landmarks-atlas'); },
    propKey: t => [t.biome, t.variant, t.alt, +t.peak, +t.hill, +t.lake, +!!t.woods, +!!t.coast, t.landmark].join('/'),
    prop,
    inked(t, R) {
      const sprite = prop(t, R);
      return sprite && { ...sprite, canvas: inkWashCanvas(sprite.canvas, !!t.landmark) };
    },
    coastEdge(g, r, R, shore, ends) {
      const edge = (i: number, y: number) => (i ? 1 : -1) * (ends[i] === 'open' ? .67 : .5 + .8 / R + (ends[i] === 'bay' ? -1 : 1) * y / Math.sqrt(3));
      g.save(); g.scale(r, r); g.beginPath();
      g.moveTo(edge(0, -.6), -.6); g.lineTo(edge(1, -.6), -.6);
      g.lineTo(edge(1, .6), .6); g.lineTo(edge(0, .6), .6); g.closePath(); g.clip();
      const drawn = stamp(g, 'coast-' + shore, 0, 0, 1.55);
      g.restore();
      return drawn;
    },
  };
}
export function textureBytes() {
  let bytes = 0;
  for (const image of images.values()) bytes += image.naturalWidth * image.naturalHeight * 4;
  return bytes;
}
