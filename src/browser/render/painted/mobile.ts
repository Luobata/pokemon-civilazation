import type { ChunkFrame } from '../chunks25d.ts';
import type { Point } from '../../camera.ts';
import { copyShifts, HEX_RADIUS } from '../../camera.ts';
import { cityBytes } from './citadel.ts';
import { textureBytes } from './atlas.ts';
import { drawBasePainted, GROUND } from './terrain.ts';
import { addHex, makeCanvas, spriteBytes } from './kit.ts';

const MiB = 1024 * 1024;
export const maxChunkBytes = 36 * MiB;
const side = 448, chunkBytes = side * side * 4;
type Tile = { x: number; y: number; key: string };
type Gesture = { active: boolean; focus?: Point; schedule: () => void };
const gestures = new WeakMap<HTMLCanvasElement, Gesture>();
/** Observe the game's pointer stream. Camera math and hit testing remain owned by input.ts. */
export function trackPinch(canvas: HTMLCanvasElement, redraw: () => void) {
  const points = new Map<number, Point>();
  let queued = false;
  const gesture: Gesture = { active: false, schedule() {
    if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; redraw(); }); }
  } };
  gestures.set(canvas, gesture);
  function read(event: PointerEvent) {
    if (event.pointerType !== 'touch') return;
    if (event.type === 'pointerup' || event.type === 'pointercancel') points.delete(event.pointerId);
    else if (event.type === 'pointerdown' || points.has(event.pointerId)) points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (points.size >= 2) {
      const [a,b] = points.values(), box = canvas.getBoundingClientRect();
      gesture.focus = { x: (a.x+b.x)/2-box.left, y: (a.y+b.y)/2-box.top };
      gesture.active = true;
    } else if (gesture.active) { gesture.active = false; gesture.schedule(); }
  }
  for (const type of ['pointerdown','pointermove','pointerup','pointercancel'] as const) canvas.addEventListener(type, read, { passive: true });
}

export const counters = { bytes: 0, peak: 0, chunkBuilds: 0, frontRebuilds: 0, fogRedraws: 0, transitions: 0, trips: 0, pending: 0 };
function dispose(canvas: HTMLCanvasElement) { canvas.width = canvas.height = 0; }

/** Rectangular world chunks need no overlapping guards in memory. The painter includes all neighbours reaching the tile. */
export function mobileCache() {
  const lru = new Map<string, HTMLCanvasElement>();
  let front: CanvasRenderingContext2D | undefined, snapshot: HTMLCanvasElement | undefined;
  let zoom = 0, x = 0, y = 0, identity = '', filling = false, transitioning = false;
  let remaining: Tile[] = [];
  function reset() {
    for (const c of lru.values()) dispose(c);
    lru.clear(); counters.bytes = 0;
    if (snapshot) dispose(snapshot);
    snapshot = undefined; filling = transitioning = false; remaining = []; counters.pending = 0;
  }
  function clear() {
    reset();
    if (front) dispose(front.canvas);
    front = undefined; identity = '';
  }
  function draw(f: ChunkFrame) {
    const { context, camera, dpr, scene, squash } = f;
    const { width, height } = context.canvas, sx = Math.round(camera.x*dpr), sy = Math.round(camera.y*dpr);
    const key = f.key + '|' + dpr + '|' + width + 'x' + height;
    const gesture = gestures.get(context.canvas);
    const signed = key === identity;
    if (!signed) clear();
    identity = key;
    const blit = (source: HTMLCanvasElement, factor = 1, dx = 0, dy = 0) => {
      context.save(); context.setTransform(factor, 0, 0, factor, dx+f.shakeX, dy+f.shakeY);
      if (factor !== 1) context.imageSmoothingQuality = 'low';
      context.drawImage(source, 0, 0); context.restore();
    };
    // Include the HUD and species images, all sprite caches, and 10 MiB transient headroom.
    // Multiple city tiers can remain decoded at once after a load.
    const overhead = cityBytes() + textureBytes() + Math.max(spriteBytes(), 17*MiB) + 27*MiB + 6*128*128*4;
    const screen = width*height*4;
    const needsSnapshot = gesture?.active || transitioning || filling;
    const budget = Math.min(maxChunkBytes, 145*MiB - overhead - (needsSnapshot ? 4 : 3)*screen);
    const trim = (limit: number) => {
      while (lru.size && lru.size*chunkBytes > limit) {
        const oldest = lru.keys().next().value!;
        dispose(lru.get(oldest)!); lru.delete(oldest);
      }
      counters.bytes = lru.size*chunkBytes;
    };
    trim(budget);
    if (budget < chunkBytes || (filling && budget < 2*chunkBytes)) { clear(); counters.trips++; return 'direct' as const; }
    const fits = 4*screen + counters.bytes + overhead < 145*MiB;
    // The exposed ring when zooming out can reach beyond every resident chunk.
    // Underpaint only that ring, from this observer's public tile colours.
    function backing(target: CanvasRenderingContext2D, factor: number) {
      const left = sx-x*factor, top = sy-y*factor;
      if (left <= 0 && top <= 0 && left+width*factor >= width && top+height*factor >= height) return;
      const r = HEX_RADIUS*camera.zoom*dpr;
      const paths = new Map<string, Path2D>();
      for (const shift of f.shifts) for (const t of scene.tiles) {
        const px = sx+(t.world.x*camera.zoom+shift)*dpr, py = sy+t.world.y*camera.zoom*dpr;
        if (px < -r || py < -r || px > width+r || py > height+r) continue;
        if (px-r > left && py-r > top && px+r < left+width*factor && py+r < top+height*factor) continue;
        const color = t.biome ? GROUND[t.biome].base : '#A48C62';
        let path = paths.get(color);
        if (!path) { path = new Path2D(); paths.set(color, path); }
        addHex(path, px, py, r+1.4, squash);
      }
      target.save(); target.resetTransform();
      for (const [color, path] of paths) { target.fillStyle = color; target.fill(path); }
      target.restore();
    }
    if (front && gesture?.active && fits && !filling) {
      const factor = camera.zoom/zoom;
      backing(context, factor);
      // Zooming out exposes a ring outside the captured screen. Use neighbouring
      // world chunks already visited on the drag before laying down the front.
      context.save();
      // The snapshot replaces the interior. Clip off that overlap before sampling any chunks.
      context.resetTransform();
      context.beginPath();
      context.rect(0, 0, width, height);
      context.rect(sx - x*factor + f.shakeX, sy - y*factor + f.shakeY, width*factor, height*factor);
      context.clip('evenodd');
      context.imageSmoothingQuality = 'low';
      context.setTransform(factor, 0, 0, factor, sx + f.shakeX, sy + f.shakeY);
      for (const [key, image] of lru) {
        const [i,j] = key.split(',').map(Number);
        if ((i+1)*side*factor+sx < 0 || i*side*factor+sx > width || (j+1)*side*factor+sy < 0 || j*side*factor+sy > height) continue;
        context.drawImage(image, i*side, j*side);
      }
      context.restore();
      blit(front.canvas, factor, sx - x*factor, sy - y*factor);
      transitioning = true; counters.transitions++;
      return 'hit' as const;
    }
    if (gesture?.active && !fits) { counters.trips++; transitioning = false; return 'direct' as const; }
    const changed = !front || x !== sx || y !== sy || zoom !== camera.zoom;
    if (!changed && !filling) { transitioning = false; blit(front!.canvas); return 'hit' as const; }
    if (changed) {
      const useSnapshot = transitioning && fits && !!front && !!gesture;
      if (zoom !== camera.zoom || filling) reset();
      if (useSnapshot) {
        snapshot = front!.canvas;
        front = undefined;
        filling = true;
      }
      front ??= makeCanvas(width, height).context;
      front.clearRect(0, 0, width, height);
      if (snapshot) {
        const factor = camera.zoom/zoom;
        backing(front, factor);
        front.drawImage(snapshot, sx-x*factor, sy-y*factor, width*factor, height*factor);
      }
      x = sx; y = sy; zoom = camera.zoom; transitioning = false;
      counters.frontRebuilds++;
      remaining = [];
      for (let j = Math.floor(-y/side); j*side < height-y; j++) for (let i = Math.floor(-x/side); i*side < width-x; i++) {
        remaining.push({ x: i*side, y: j*side, key: i+','+j });
      }
      if (filling && gesture?.focus) {
        const focus = gesture.focus;
        const distance = (tile: Tile) => Math.hypot(x+tile.x+side/2-focus.x*dpr, y+tile.y+side/2-focus.y*dpr);
        remaining.sort((a,b) => distance(a)-distance(b));
      }
    }
    const target = front!, start = performance.now();
    while (remaining.length) {
      const tile = remaining.shift()!;
      let image = lru.get(tile.key);
      if (image) lru.delete(tile.key);
      else {
        trim(budget-chunkBytes);
        const part = makeCanvas(side, side);
        image = part.canvas;
        part.context.scale(dpr, dpr);
        // A chunk may extend beyond this viewport. Include copies touching the entire chunk.
        const shifts = copyShifts(scene, { ...camera, x: -tile.x/dpr }, side/dpr, HEX_RADIUS*zoom*4);
        const copies = shifts.map(shift => scene.tiles.map(t => ({
          x: t.world.x*zoom+shift-tile.x/dpr, y: t.world.y*zoom-tile.y/dpr,
        })));
        drawBasePainted({ context: part.context, scene, copies, lifts: f.lifts, radius: HEX_RADIUS*zoom, zoom,
          squash, width: side/dpr, height: side/dpr, ownerColor: f.ownerColor });
        counters.chunkBuilds++;
      }
      lru.set(tile.key, image); counters.bytes = lru.size*chunkBytes; counters.peak = Math.max(counters.peak, counters.bytes);
      target.clearRect(tile.x+x, tile.y+y, side, side);
      target.drawImage(image, tile.x+x, tile.y+y);
      if (filling && performance.now()-start >= 8) break;
    }
    counters.pending = remaining.length;
    if (remaining.length) gesture?.schedule();
    else if (snapshot) { dispose(snapshot); snapshot = undefined; filling = false; }
    blit(target.canvas);
    return 'miss' as const;
  }
  return { draw, clear };
}
