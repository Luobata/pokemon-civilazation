import { indexToHex, neighbors } from '../core/hex.ts';
import type { GridSize, Hex, MapShape } from '../core/hex.ts';

export const HEX_RADIUS = 22;
/** Pixel space is an unbounded plane: rounding never wraps (callers fold columns with canonicalHex). */
const PIXEL_PLANE = { width: 0 };
export type Point = { x: number; y: number };
export type Camera = Point & { zoom: number };
/**
 * ui-25d: vertical squash of world space (1 = flat top-down map; the 2.5D renderer uses 0.75). Every world point (tile
 * centres, animation positions, camera fitting) goes through `hexToWorld`, so one factor keeps them all consistent.
 */
let tilt = 1;
export function setMapTilt(value: number): void { tilt = value > 0 && value <= 1 ? value : 1; }
export function mapTilt(): number { return tilt; }
const flatWorld = (hex: Hex): Point => ({ x: Math.sqrt(3) * HEX_RADIUS * (hex.q + hex.r / 2), y: HEX_RADIUS * 1.5 * hex.r });
export function hexToWorld(hex: Hex): Point {
  const point = flatWorld(hex);
  return tilt === 1 ? point : { x: point.x, y: point.y * tilt };
}
export function worldToHex(world: Point): Hex {
  // Hex cells are the nearest-centre regions of the unsquashed plane: undo the tilt first.
  const point = tilt === 1 ? world : { x: world.x, y: world.y / tilt };
  const r = point.y / (HEX_RADIUS * 1.5);
  const q = point.x / (Math.sqrt(3) * HEX_RADIUS) - r / 2;
  let rq = Math.round(q), rr = Math.round(r);
  const rs = Math.round(-q - r);
  const dq = Math.abs(rq - q), dr = Math.abs(rr - r), ds = Math.abs(rs + q + r);
  if (dq > dr && dq > ds) rq = -rr - rs;
  else if (dr > ds) rr = -rq - rs;
  const rounded = { q: rq, r: rr };
  // Resolve exact edges/vertices by r then q, independent of cube-round ties.
  return [rounded, ...neighbors(rounded, PIXEL_PLANE)].sort((a, b) => {
    const pa = flatWorld(a), pb = flatWorld(b);
    const difference = (pa.x - point.x) ** 2 + (pa.y - point.y) ** 2
      - (pb.x - point.x) ** 2 - (pb.y - point.y) ** 2;
    return Math.abs(difference) < 1e-7 ? a.r - b.r || a.q - b.q : difference;
  })[0];
}
/** World-space width of one copy of the map: shifting a tile by `width` columns (same row) moves it this far right. */
export function mapSpan(size: MapShape): number { return Math.sqrt(3) * HEX_RADIUS * size.width; }
/**
 * v22 wrapping maps are drawn as side-by-side copies. Screen-x shifts of every copy that may touch a
 * viewport `viewportWidth` pixels wide (`pad` px of overhang for badges and banners); `[0]` on a flat map.
 */
export function copyShifts(size: MapShape, camera: Camera, viewportWidth: number, pad: number): number[] {
  if (!size.wrap || !(size.width > 0)) return [0];
  const span = mapSpan(size) * camera.zoom;
  const first = Math.floor((-pad - camera.x) / span) - 1, last = Math.ceil((viewportWidth + pad - camera.x) / span);
  const shifts: number[] = [];
  for (let k = first; k <= last; k++) {
    const left = camera.x + k * span;
    if (left + span + pad >= 0 && left - pad <= viewportWidth) shifts.push(k * span);
  }
  return shifts;
}
/** A tile's screen point; on a wrapping map, the copy nearest the viewport centre (overlay anchors, tests). */
export function tileToScreen(hex: Hex, camera: Camera, size: MapShape, viewportWidth: number): Point {
  const point = toScreen(hexToWorld(hex), camera);
  if (!size.wrap || !(size.width > 0)) return point;
  const span = mapSpan(size) * camera.zoom;
  return { x: point.x + Math.round((viewportWidth / 2 - point.x) / span) * span, y: point.y };
}
export function toScreen(point: Point, camera: Camera): Point {
  return { x: point.x * camera.zoom + camera.x, y: point.y * camera.zoom + camera.y };
}
export function toWorld(point: Point, camera: Camera): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}
export function fitCamera(size: GridSize, width: number, height: number): Camera {
  const mapWidth = Math.sqrt(3) * HEX_RADIUS * (size.width + 0.5);
  const mapHeight = HEX_RADIUS * (1.5 * (size.height - 1) + 2) * tilt;
  const zoom = Math.min((width - 36) / mapWidth, (height - 36) / mapHeight);
  return { zoom, x: (width - mapWidth * zoom) / 2 + Math.sqrt(3) * HEX_RADIUS / 2 * zoom,
    y: (height - mapHeight * zoom) / 2 + HEX_RADIUS * tilt * zoom };
}
/**
 * Fits what the viewer has explored (`known[index]` truthy) with about a tile and a half of margin, never closer than `maxZoom`
 * and never wider than the whole map (or, on a wrapping map, than one turn of it: `minZoom`). On a wrapping map the columns are
 * unrolled around `anchor` (the viewer's capital or first unit), so an explored area that straddles the seam is framed as one
 * piece. Falls back to the whole map when nothing is known. A new game's dozen known tiles fill about half of the canvas.
 */
export function fitKnownCamera(size: MapShape & GridSize, known: readonly unknown[], anchor: Hex | null, width: number, height: number, maxZoom = 2.6): Camera {
  const whole = fitCamera(size, width, height), span = mapSpan(size), origin = anchor ? hexToWorld(anchor).x : null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let index = 0; index < known.length; index++) {
    if (!known[index]) continue;
    const world = hexToWorld(indexToHex(index, size));
    const x = size.wrap && origin !== null ? world.x - Math.round((world.x - origin) / span) * span : world.x;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (world.y < minY) minY = world.y;
    if (world.y > maxY) maxY = world.y;
  }
  if (minX === Infinity) return whole;
  const margin = HEX_RADIUS * 3, boxWidth = maxX - minX + margin * 2, boxHeight = maxY - minY + margin * 2 * tilt;
  const zoom = Math.max(whole.zoom, minZoom(size, width), Math.min(maxZoom, (width - 36) / boxWidth, (height - 36) / boxHeight));
  return { zoom, x: width / 2 - (minX + maxX) / 2 * zoom, y: height / 2 - (minY + maxY) / 2 * zoom };
}
/** Highest zoom (wheel, pinch, + / −). */
export const MAX_ZOOM = 4;
/**
 * Lowest zoom for the wheel, pinch and + / −: on a wrapping map the viewport never shows more than one turn of the world, so no
 * land is seen twice (a small map on a wide screen therefore cannot be zoomed out far). The whole-map fit (F) may go below it.
 */
export function minZoom(size: MapShape, viewportWidth: number): number {
  return size.wrap && size.width > 0 ? Math.max(0.25, Math.min(MAX_ZOOM, viewportWidth / mapSpan(size))) : 0.25;
}
export function zoomAt(camera: Camera, point: Point, factor: number, min = 0.25): void {
  const anchor = toWorld(point, camera);
  camera.zoom = Math.max(min, Math.min(MAX_ZOOM, camera.zoom * factor));
  camera.x = point.x - anchor.x * camera.zoom;
  camera.y = point.y - anchor.y * camera.zoom;
}
/**
 * Edge panning (shell/input.ts installCameraPan): the camera step direction, -1 / 0 / 1 per axis, for a pointer within `margin` px
 * of the viewport's edge. Positive moves the camera origin right / down, i.e. shows what lies left / above.
 */
export function edgePanDirection(point: Point, viewport: { width: number; height: number }, margin = 4): Point {
  return { x: point.x <= margin ? 1 : point.x >= viewport.width - 1 - margin ? -1 : 0, y: point.y <= margin ? 1 : point.y >= viewport.height - 1 - margin ? -1 : 0 };
}
