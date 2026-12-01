import { expect, test } from 'vitest';
import { MAX_ZOOM, edgePanDirection, fitCamera, fitKnownCamera, hexToWorld, mapSpan, minZoom, worldToHex, toWorld, toScreen, zoomAt } from '../../src/browser/camera.ts';
import { hexToIndex, indexToHex } from '../../src/core/hex.ts';

test('hex center round trips across positive and negative coordinates', () => {
  for (let q = -10; q < 10; q++) for (let r = -10; r < 10; r++) {
    expect(worldToHex(hexToWorld({ q, r }))).toEqual({ q, r });
  }
});
test('edge/vertex ties use r then q', () => {
  const a = hexToWorld({ q: 0, r: 0 }), b = hexToWorld({ q: 1, r: 0 }), c = hexToWorld({ q: 1, r: -1 });
  expect(worldToHex({ x: (a.x + b.x) / 2, y: 0 })).toEqual({ q: 0, r: 0 });
  expect(worldToHex({ x: (a.x + b.x + c.x) / 3, y: (a.y + b.y + c.y) / 3 })).toEqual({ q: 1, r: -1 });
});
test('zoom keeps pointer anchored and clamps zoom', () => {
  const camera = { x: 20, y: 40, zoom: 1 }; const point = { x: 100, y: 200 };
  const world = toWorld(point, camera); zoomAt(camera, point, 2);
  expect(toScreen(world, camera)).toEqual(point);
  zoomAt(camera, point, 100); expect(camera.zoom).toBe(4);
  zoomAt(camera, point, .0001); expect(camera.zoom).toBe(.25);
});

// docs/design/fullscreen-map.md: framing the explored area, the wrap-map zoom floor and edge panning.
const flat = { width: 30, height: 20 }, wrap = { width: 30, height: 20, wrap: true as const };
/** A tile mask with the given indexes known. */
const knownMask = (size: { width: number; height: number }, indexes: readonly number[]) => {
  const mask: (string | null)[] = Array.from({ length: size.width * size.height }, () => null);
  for (const index of indexes) mask[index] = 'grassland';
  return mask;
};
/** Indexes within `radius` rings of a centre tile (offset rows, no wrap), like a new game's sight. */
const disc = (size: { width: number; height: number }, centre: number, radius: number) => {
  const c = indexToHex(centre, size), out: number[] = [];
  for (let q = -radius; q <= radius; q++) for (let r = Math.max(-radius, -q - radius); r <= Math.min(radius, -q + radius); r++) {
    const index = hexToIndex({ q: c.q + q, r: c.r + r }, size);
    if (index !== null) out.push(index);
  }
  return out;
};
const centreWorld = (camera: { x: number; y: number; zoom: number }, width: number, height: number) => toWorld({ x: width / 2, y: height / 2 }, camera);

test('minZoom: a wrapping map never shows more than one turn of the world; a flat map keeps the old floor', () => {
  expect(minZoom(flat, 1520)).toBe(.25);
  expect(minZoom(wrap, 1520)).toBeCloseTo(1520 / mapSpan(wrap));
  // At the floor the viewport is exactly one map span wide.
  expect(1520 / minZoom(wrap, 1520)).toBeCloseTo(mapSpan(wrap));
  // A small map on a wide screen is not capped below one turn (no duplicate land), only at the zoom ceiling.
  const small = { width: 24, wrap: true as const }, largest = { width: 56, wrap: true as const };
  expect(minZoom(small, 1920) * mapSpan(small)).toBeCloseTo(1920);
  expect(minZoom(small, 99_999)).toBe(MAX_ZOOM);
  expect(minZoom(largest, 100)).toBe(.25);
  const camera = { x: 0, y: 0, zoom: 2 };
  zoomAt(camera, { x: 10, y: 10 }, .01, 1.3);
  expect(camera.zoom).toBe(1.3);
});

test('fitKnownCamera: a new game\'s known tiles fill the middle of the canvas, closer than the whole-map fit', () => {
  const capital = 10 * 30 + 15, known = disc(flat, capital, 2), width = 1520, height = 1010;
  const camera = fitKnownCamera(flat, knownMask(flat, known), indexToHex(capital, flat), width, height);
  expect(camera.zoom).toBeGreaterThan(fitCamera(flat, width, height).zoom * 1.5);
  expect(camera.zoom).toBeLessThanOrEqual(2.6);
  // Centred on the explored disc (its centre is the capital), and every known tile is on screen with room to spare.
  const centre = centreWorld(camera, width, height), capitalWorld = hexToWorld(indexToHex(capital, flat));
  expect(centre.x).toBeCloseTo(capitalWorld.x);
  expect(centre.y).toBeCloseTo(capitalWorld.y);
  for (const index of known) {
    const p = toScreen(hexToWorld(indexToHex(index, flat)), camera);
    expect(p.x).toBeGreaterThan(40); expect(p.x).toBeLessThan(width - 40);
    expect(p.y).toBeGreaterThan(40); expect(p.y).toBeLessThan(height - 40);
  }
  // The explored area covers a large part of the canvas (tile centres; the hexes reach a tile further).
  const xs = known.map(index => toScreen(hexToWorld(indexToHex(index, flat)), camera).x);
  expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(width * .25);
});

test('fitKnownCamera: nothing known falls back to the whole map; a large known area never goes below the floors', () => {
  expect(fitKnownCamera(flat, knownMask(flat, []), null, 1280, 800)).toEqual(fitCamera(flat, 1280, 800));
  const everything = knownMask(flat, Array.from({ length: 600 }, (_, index) => index));
  expect(fitKnownCamera(flat, everything, null, 1280, 800).zoom).toBeCloseTo(fitCamera(flat, 1280, 800).zoom);
  const all = fitKnownCamera(wrap, everything, { q: 0, r: 0 }, 1280, 800);
  expect(all.zoom).toBeGreaterThanOrEqual(minZoom(wrap, 1280) - 1e-9);
});

test('fitKnownCamera: on a wrapping map an explored area across the seam is framed as one piece around the anchor', () => {
  // Known: the last two and first two columns of row 10, anchored on column 0.
  const row = 10, known = [row * 30 + 28, row * 30 + 29, row * 30, row * 30 + 1], anchor = indexToHex(row * 30, wrap);
  const camera = fitKnownCamera(wrap, knownMask(wrap, known), anchor, 1520, 1010);
  const centre = centreWorld(camera, 1520, 1010), a = hexToWorld(indexToHex(row * 30, wrap)), b = hexToWorld(indexToHex(row * 30 + 29, wrap));
  // Halfway between column 0 and the copy of column 29 just west of it, not in the middle of the map.
  expect(centre.x).toBeCloseTo((a.x + b.x - mapSpan(wrap)) / 2);
  expect(camera.zoom).toBe(2.6);
  // Without wrapping the same tiles span the whole width.
  expect(fitKnownCamera(flat, knownMask(flat, known), anchor, 1520, 1010).zoom).toBeLessThan(1.5);
});

test('edgePanDirection: only the outer few pixels pan, towards that edge', () => {
  const viewport = { width: 1920, height: 1080 };
  expect(edgePanDirection({ x: 960, y: 540 }, viewport)).toEqual({ x: 0, y: 0 });
  expect(edgePanDirection({ x: 0, y: 540 }, viewport)).toEqual({ x: 1, y: 0 });
  expect(edgePanDirection({ x: 1919, y: 540 }, viewport)).toEqual({ x: -1, y: 0 });
  expect(edgePanDirection({ x: 960, y: 2 }, viewport)).toEqual({ x: 0, y: 1 });
  expect(edgePanDirection({ x: 960, y: 1079 }, viewport)).toEqual({ x: 0, y: -1 });
  expect(edgePanDirection({ x: 0, y: 1079 }, viewport)).toEqual({ x: 1, y: -1 });
  expect(edgePanDirection({ x: 5, y: 540 }, viewport)).toEqual({ x: 0, y: 0 });
  expect(edgePanDirection({ x: 12, y: 540 }, viewport, 12)).toEqual({ x: 1, y: 0 });
});
