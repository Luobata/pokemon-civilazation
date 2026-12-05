// docs/design/art-gameplay-next.md phase 2 (sample): improvements and districts painted into the ground instead of floating plates.
// Same idiom as terrain.ts and tokens.ts: procedural strokes baked once per kind / variant / size bucket into a small canvas whose
// (ox, oy) is the tile centre, then blitted per frame. A remembered tile gets the ink version: the same art washed over with
// parchment so it reads as a note on the chart. No `filter`, no `shadowBlur`.
//
// The sample covers three improvements (树果田 berry farm, 矿坑 mine, 渔场 fishery) and two districts (研究所区 research,
// 道馆区 gym); every other kind keeps its plate until the sample is approved.
import type { DistrictId } from '../../../content/districts.ts';
import type { ImprovementId } from '../../../content/improvements.ts';
import { alpha, dab, darken, lighten, makeCanvas, mix, spriteCache, stream } from './kit.ts';

export type WorkArt = { canvas: HTMLCanvasElement; ox: number; oy: number };
const OUTLINE = '#22170D', PARCHMENT = '#D8C49A';
const INK_LINE = (s: number) => Math.max(1, s * .05);
const cache = spriteCache<WorkArt>(160);

export const PAINTED_IMPROVEMENTS: ReadonlySet<ImprovementId> = new Set<ImprovementId>(['berryFarm', 'mine', 'fishery']);
export const PAINTED_DISTRICTS: ReadonlySet<DistrictId> = new Set<DistrictId>(['researchDistrict', 'gymDistrict']);

/** The remembered look: the art washed with parchment and its darks pulled to sepia ink. */
function inked(art: WorkArt): WorkArt {
  const { canvas, context: g } = makeCanvas(art.canvas.width, art.canvas.height);
  g.drawImage(art.canvas, 0, 0);
  g.globalCompositeOperation = 'source-atop';
  g.fillStyle = alpha(PARCHMENT, .62); g.fillRect(0, 0, canvas.width, canvas.height);
  g.globalCompositeOperation = 'multiply';
  g.fillStyle = alpha('#8C6A44', .35); g.fillRect(0, 0, canvas.width, canvas.height);
  g.globalCompositeOperation = 'destination-in';
  g.drawImage(art.canvas, 0, 0);
  return { canvas, ox: art.ox, oy: art.oy };
}

// ---------- Improvements ----------

/** 树果田: a tilled plot of furrows with rows of berry bushes and a low wattle fence on the near side. */
function berryFarm(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(4111 + variant * 97), w = R * 1.18, h = R * .9 * sq, top = oy - h * .48;
  // The plot: a soft-edged earth parallelogram, a little skewed like a field on a slope.
  const skew = R * .12;
  const plot = new Path2D();
  plot.moveTo(ox - w / 2 + skew, top); plot.lineTo(ox + w / 2 + skew, top); plot.lineTo(ox + w / 2 - skew, top + h); plot.lineTo(ox - w / 2 - skew, top + h); plot.closePath();
  g.save();
  g.lineJoin = 'round'; g.strokeStyle = alpha('#5A3F22', .55); g.lineWidth = Math.max(1.5, R * .05); g.stroke(plot);
  const earth = g.createLinearGradient(ox, top, ox, top + h);
  earth.addColorStop(0, '#B48A57'); earth.addColorStop(1, '#8E6638');
  g.fillStyle = earth; g.fill(plot);
  g.clip(plot);
  const rows = 4;
  for (let k = 0; k < rows; k++) {
    const t = (k + .5) / rows, y = top + h * t, x0 = ox - w / 2 + skew * (1 - 2 * t) - R * .02, x1 = ox + w / 2 + skew * (1 - 2 * t) + R * .02;
    // Furrow shadow under each row.
    g.beginPath(); g.moveTo(x0, y + h * .07); g.lineTo(x1, y + h * .07); g.strokeStyle = alpha('#5E4024', .55); g.lineWidth = Math.max(1, h * .07); g.stroke();
    // Bushes along the row: overlapping dark-then-light discs, berries dotted on top.
    const count = 6, step = (x1 - x0) / count;
    for (let i = 0; i < count; i++) {
      const bx = x0 + step * (i + .5) + (rnd() - .5) * step * .2, by = y - h * .02, r = Math.min(step * .5, R * .1) * (.9 + rnd() * .25);
      g.beginPath(); g.arc(bx, by, r + Math.max(.8, R * .015), 0, Math.PI * 2); g.fillStyle = '#1F3A1C'; g.fill();
      g.beginPath(); g.arc(bx, by, r, 0, Math.PI * 2); g.fillStyle = '#3F7A34'; g.fill();
      g.beginPath(); g.arc(bx - r * .25, by - r * .3, r * .58, 0, Math.PI * 2); g.fillStyle = '#79B04A'; g.fill();
      const berry = k % 2 ? '#4C6BD0' : '#E0504A';
      for (let b = 0; b < 2; b++) { g.beginPath(); g.arc(bx + (rnd() - .5) * r * 1.1, by + (rnd() - .4) * r * .9, Math.max(.9, r * .2), 0, Math.PI * 2); g.fillStyle = berry; g.fill(); }
    }
  }
  g.restore();
  // A wattle fence along the near edge: posts and two rails.
  const fy = top + h + R * .02, fx0 = ox - w / 2 - skew - R * .02, fx1 = ox + w / 2 - skew + R * .02;
  g.lineCap = 'round';
  g.strokeStyle = '#5A3A1E'; g.lineWidth = Math.max(1, R * .035);
  for (let k = 0; k <= 6; k++) { const x = fx0 + (fx1 - fx0) * k / 6; g.beginPath(); g.moveTo(x, fy); g.lineTo(x, fy - R * .14); g.stroke(); }
  g.strokeStyle = '#9A7444'; g.lineWidth = Math.max(1, R * .025);
  for (const dy of [.05, .11]) { g.beginPath(); g.moveTo(fx0, fy - R * dy); g.lineTo(fx1, fy - R * dy); g.stroke(); }
}

/** 矿坑: a timbered adit cut into a rock face, a spoil heap, and rails running out to a loaded cart. */
function mine(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number) {
  const rock = { light: '#D9C6A0', mid: '#9C8566', dark: '#584A3B' };
  // The rock face behind the entrance.
  const fx = ox - R * .12, fy = oy + R * .08 * sq, fw = R * .95, fh = R * .62;
  dab(g, fx + fw * .15, fy + R * .04, fw * .6, R * .14 * sq, '#1A140C', .45);
  const face = new Path2D();
  face.moveTo(fx - fw / 2, fy); face.quadraticCurveTo(fx - fw * .42, fy - fh * .8, fx - fw * .08, fy - fh); face.quadraticCurveTo(fx + fw * .3, fy - fh * 1.02, fx + fw * .5, fy - fh * .35);
  face.lineTo(fx + fw / 2, fy); face.closePath();
  g.lineJoin = 'round'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.5, R * .04); g.stroke(face);
  const fill = g.createLinearGradient(fx - fw / 2, fy - fh, fx + fw / 2, fy);
  fill.addColorStop(0, rock.light); fill.addColorStop(.6, rock.mid); fill.addColorStop(1, rock.dark);
  g.fillStyle = fill; g.fill(face);
  // The adit: a dark arch with a timber frame.
  const ax = fx - fw * .05, ay = fy, aw = R * .34, ah = R * .38;
  g.beginPath(); g.moveTo(ax - aw / 2, ay); g.lineTo(ax - aw / 2, ay - ah * .6); g.quadraticCurveTo(ax, ay - ah * 1.15, ax + aw / 2, ay - ah * .6); g.lineTo(ax + aw / 2, ay); g.closePath();
  g.fillStyle = '#1B130C'; g.fill();
  g.strokeStyle = '#6B4524'; g.lineWidth = Math.max(1.5, R * .055); g.lineCap = 'square';
  g.beginPath(); g.moveTo(ax - aw / 2, ay); g.lineTo(ax - aw / 2, ay - ah * .72); g.lineTo(ax + aw / 2, ay - ah * .72); g.lineTo(ax + aw / 2, ay); g.stroke();
  g.strokeStyle = alpha('#C79A5E', .8); g.lineWidth = Math.max(1, R * .018);
  g.beginPath(); g.moveTo(ax - aw / 2 - R * .015, ay - ah * .72 - R * .015); g.lineTo(ax + aw / 2 + R * .015, ay - ah * .72 - R * .015); g.stroke();
  // Spoil heap to the right.
  const hx = ox + R * .42, hy = oy + R * .2 * sq;
  dab(g, hx + R * .05, hy + R * .02, R * .26, R * .08 * sq, '#1A140C', .4);
  g.beginPath(); g.moveTo(hx - R * .24, hy); g.quadraticCurveTo(hx - R * .05, hy - R * .3, hx + R * .22, hy); g.closePath();
  g.fillStyle = '#7A6650'; g.fill(); g.strokeStyle = alpha(OUTLINE, .7); g.lineWidth = Math.max(1, R * .02); g.stroke();
  for (const [dx, dy, r] of [[-.08, -.08, .035], [.04, -.12, .03], [.1, -.04, .028], [-.02, -.03, .03]] as const) { g.beginPath(); g.arc(hx + dx * R, hy + dy * R, r * R, 0, Math.PI * 2); g.fillStyle = '#A88F70'; g.fill(); }
  // Rails from the adit towards the near side, with sleepers.
  const r0 = { x: ax, y: ay }, r1 = { x: ox + R * .2, y: oy + R * .55 * sq };
  g.lineCap = 'round';
  for (let k = 0; k <= 5; k++) {
    const t = k / 5, x = r0.x + (r1.x - r0.x) * t, y = r0.y + (r1.y - r0.y) * t, half = R * (.07 + t * .05);
    g.beginPath(); g.moveTo(x - half, y); g.lineTo(x + half, y); g.strokeStyle = '#6B4A2A'; g.lineWidth = Math.max(1, R * .03); g.stroke();
  }
  for (const side of [-1, 1]) {
    g.beginPath(); g.moveTo(r0.x + side * R * .06, r0.y); g.lineTo(r1.x + side * R * .11, r1.y); g.strokeStyle = '#4A4A50'; g.lineWidth = Math.max(1, R * .02); g.stroke();
  }
  // The cart halfway down, heaped with ore.
  const cx = r0.x + (r1.x - r0.x) * .62, cy = r0.y + (r1.y - r0.y) * .62, cw = R * .26, ch = R * .14;
  g.beginPath(); g.moveTo(cx - cw / 2, cy - ch); g.lineTo(cx + cw / 2, cy - ch); g.lineTo(cx + cw * .4, cy - R * .02); g.lineTo(cx - cw * .4, cy - R * .02); g.closePath();
  g.fillStyle = '#7C5634'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .025); g.stroke();
  g.beginPath(); g.moveTo(cx - cw * .42, cy - ch); g.quadraticCurveTo(cx, cy - ch - R * .12, cx + cw * .42, cy - ch); g.closePath(); g.fillStyle = '#8E8C94'; g.fill();
  g.beginPath(); g.arc(cx + R * .02, cy - ch - R * .04, R * .025, 0, Math.PI * 2); g.fillStyle = '#9FD8E8'; g.fill();
  for (const side of [-1, 1]) { g.beginPath(); g.arc(cx + side * cw * .28, cy, R * .035, 0, Math.PI * 2); g.fillStyle = '#2A2420'; g.fill(); }
}

/** 渔场: a ring net with cork floats, two small boats with sails, and a few ripples. Drawn on the water. */
function fishery(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(7717 + variant * 53);
  // Ripples.
  g.lineCap = 'round';
  for (let k = 0; k < 4; k++) {
    const x = ox + (rnd() - .5) * R * 1.1, y = oy + (rnd() - .5) * R * .8 * sq, l = R * (.12 + rnd() * .1);
    g.beginPath(); g.moveTo(x - l, y); g.quadraticCurveTo(x, y - R * .04, x + l, y); g.strokeStyle = alpha('#EAF8FF', .7); g.lineWidth = Math.max(1, R * .025); g.stroke();
  }
  // The net: an ellipse of floats with a faint mesh inside.
  const nx = ox - R * .12, ny = oy + R * .12 * sq, rx = R * .42, ry = R * .42 * sq * .62;
  g.save();
  g.beginPath(); g.ellipse(nx, ny, rx, ry, 0, 0, Math.PI * 2); g.fillStyle = alpha('#1E5A6E', .25); g.fill(); g.clip();
  g.strokeStyle = alpha('#F4EAD0', .45); g.lineWidth = Math.max(.8, R * .012);
  for (let k = -5; k <= 5; k++) { const o = k * rx * .22; g.beginPath(); g.moveTo(nx + o - rx, ny - ry); g.lineTo(nx + o + rx, ny + ry); g.moveTo(nx + o - rx, ny + ry); g.lineTo(nx + o + rx, ny - ry); g.stroke(); }
  g.restore();
  g.beginPath(); g.ellipse(nx, ny, rx, ry, 0, 0, Math.PI * 2); g.strokeStyle = alpha('#F4EAD0', .75); g.lineWidth = Math.max(1, R * .02); g.stroke();
  for (let k = 0; k < 12; k++) {
    const a = k / 12 * Math.PI * 2, x = nx + Math.cos(a) * rx, y = ny + Math.sin(a) * ry;
    g.beginPath(); g.arc(x, y, Math.max(1.2, R * .035), 0, Math.PI * 2); g.fillStyle = k % 2 ? '#E8B04A' : '#D2553E'; g.fill();
    g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.6, R * .01); g.stroke();
  }
  // Two boats: a hull, a mast and a triangular sail (one larger at the back right, one small at the front).
  const boat = (x: number, y: number, s: number, flip: boolean) => {
    dab(g, x + s * .1, y + s * .1, s * .7, s * .16 * sq, '#0E2A36', .4);
    const d = flip ? -1 : 1;
    g.beginPath(); g.moveTo(x - s * .55 * d, y - s * .12); g.lineTo(x + s * .55 * d, y - s * .12); g.quadraticCurveTo(x + s * .42 * d, y + s * .12, x + s * .25 * d, y + s * .14);
    g.lineTo(x - s * .32 * d, y + s * .14); g.quadraticCurveTo(x - s * .5 * d, y + s * .08, x - s * .55 * d, y - s * .12); g.closePath();
    const hull = g.createLinearGradient(x, y - s * .12, x, y + s * .14);
    hull.addColorStop(0, '#B07A46'); hull.addColorStop(1, '#6A4424');
    g.fillStyle = hull; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = INK_LINE(s); g.stroke();
    g.beginPath(); g.moveTo(x - s * .5 * d, y - s * .12); g.lineTo(x + s * .5 * d, y - s * .12); g.strokeStyle = '#E2C08A'; g.lineWidth = Math.max(1, s * .04); g.stroke();
    g.beginPath(); g.moveTo(x, y - s * .12); g.lineTo(x, y - s * .95); g.strokeStyle = '#4A3018'; g.lineWidth = Math.max(1, s * .05); g.stroke();
    g.beginPath(); g.moveTo(x + s * .03 * d, y - s * .92); g.quadraticCurveTo(x + s * .5 * d, y - s * .55, x + s * .45 * d, y - s * .2); g.lineTo(x + s * .03 * d, y - s * .2); g.closePath();
    const sail = g.createLinearGradient(x, y - s, x + s * .5 * d, y);
    sail.addColorStop(0, '#FFF8E6'); sail.addColorStop(1, '#D9C8A2');
    g.fillStyle = sail; g.fill(); g.strokeStyle = alpha(OUTLINE, .85); g.lineWidth = INK_LINE(s) * .8; g.stroke();
  };
  boat(ox + R * .42, oy - R * .2 * sq, R * .42, false);
  boat(ox + R * .18, oy + R * .5 * sq, R * .3, true);
}

function improvementPainter(kind: ImprovementId): ((g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) => void) | null {
  if (kind === 'berryFarm') return berryFarm;
  if (kind === 'mine') return mine;
  if (kind === 'fishery') return fishery;
  return null;
}

/** The painted improvement for a tile radius bucket R (device px), or null for kinds still drawn as plates. */
export function improvementArt(kind: ImprovementId, variant: number, R: number, sq: number, memory: boolean): WorkArt | null {
  const painter = improvementPainter(kind);
  if (!painter) return null;
  const v = variant % 2;
  if (memory) return cache.get(`imp-ink|${kind}|${v}|${R}|${sq}`, () => inked(improvementArt(kind, v, R, sq, false)!));
  return cache.get(`imp|${kind}|${v}|${R}|${sq}`, () => {
    const w = R * 2.4, h = R * 2.2, ox = w / 2, oy = h * .58;
    const { canvas, context: g } = makeCanvas(w, h);
    painter(g, ox, oy, R, sq, v);
    return { canvas, ox, oy };
  });
}

// ---------- Districts ----------

type Building = { x: number; y: number; draw: () => void };
/** A small building: cream walls, a roof in the district colour (lit on the left), a door and a window. */
function block(g: CanvasRenderingContext2D, x: number, y: number, s: number, roof: string, wide = 1) {
  const hw = s * .5 * wide;
  dab(g, x + s * .4, y + s * .04, s * .9 * wide, s * .26, '#140E08', .42);
  g.beginPath(); g.moveTo(x + hw, y); g.lineTo(x + hw + s * .3, y - s * .18); g.lineTo(x + hw + s * .3, y - s * .7); g.lineTo(x + hw, y - s * .54); g.closePath();
  g.fillStyle = '#B79B72'; g.fill();
  g.beginPath(); g.rect(x - hw, y - s * .54, hw * 2, s * .54);
  const wall = g.createLinearGradient(x - hw, y - s * .54, x + hw, y);
  wall.addColorStop(0, '#FBEFD6'); wall.addColorStop(1, '#D8C098');
  g.fillStyle = wall; g.fill();
  g.beginPath(); g.moveTo(x - hw - s * .06, y - s * .5); g.lineTo(x - hw + s * .22, y - s * .92); g.lineTo(x + hw + s * .32, y - s * .92); g.lineTo(x + hw + s * .36, y - s * .66); g.lineTo(x + hw + s * .04, y - s * .5); g.closePath();
  const tile = g.createLinearGradient(x - hw, y - s * .92, x + hw, y - s * .5);
  tile.addColorStop(0, lighten(roof, .28)); tile.addColorStop(1, darken(roof, .22));
  g.fillStyle = tile; g.fill(); g.strokeStyle = darken(roof, .45); g.lineWidth = Math.max(1, s * .05); g.lineJoin = 'round'; g.stroke();
  g.fillStyle = '#5A3A22'; g.beginPath(); g.roundRect(x - s * .08, y - s * .26, s * .16, s * .26, [s * .08, s * .08, 0, 0]); g.fill();
  g.fillStyle = '#4A5868'; g.fillRect(x + hw * .45, y - s * .4, s * .13, s * .12); if (wide > 1.2) g.fillRect(x - hw * .7, y - s * .4, s * .13, s * .12);
}
/** 研究所区: an observatory with a slotted dome and a telescope, a long lab hall, a reading house, all with sky-blue roofs. */
function research(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, color: string): Building[] {
  const roof = mix(color, '#2E6F8E', .45), s = R * .36;
  return [
    { x: ox - R * .42, y: oy - R * .1 * sq, draw: () => block(g, ox - R * .42, oy - R * .1 * sq, s * .86, roof) },
    { x: ox + R * .38, y: oy + R * .02 * sq, draw: () => block(g, ox + R * .38, oy + R * .02 * sq, s * .8, roof, 1.6) },
    { x: ox - R * .05, y: oy + R * .3 * sq, draw: () => {
      const x = ox - R * .05, y = oy + R * .3 * sq, r = s * .62;
      dab(g, x + r * .5, y + r * .06, r * 1.4, r * .4, '#140E08', .45);
      // Drum, then the dome with its open slot and the telescope poking out.
      g.beginPath(); g.rect(x - r, y - r * .9, r * 2, r * .9);
      const drum = g.createLinearGradient(x - r, 0, x + r, 0);
      drum.addColorStop(0, '#F5E8CC'); drum.addColorStop(1, '#BFA57E');
      g.fillStyle = drum; g.fill(); g.strokeStyle = alpha(OUTLINE, .6); g.lineWidth = Math.max(1, r * .05); g.stroke();
      g.beginPath(); g.arc(x, y - r * .9, r * 1.02, Math.PI, 0); g.closePath();
      const dome = g.createRadialGradient(x - r * .4, y - r * 1.5, r * .1, x, y - r * .9, r * 1.1);
      dome.addColorStop(0, lighten(roof, .55)); dome.addColorStop(.6, roof); dome.addColorStop(1, darken(roof, .35));
      g.fillStyle = dome; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, r * .06); g.stroke();
      g.beginPath(); g.moveTo(x - r * .1, y - r * 1.9); g.lineTo(x + r * .1, y - r * 1.9); g.lineTo(x + r * .14, y - r * .95); g.lineTo(x - r * .14, y - r * .95); g.closePath(); g.fillStyle = '#1E2A36'; g.fill();
      g.save(); g.translate(x, y - r * 1.45); g.rotate(-.75);
      g.fillStyle = '#C9A24E'; g.fillRect(-r * .08, -r * .9, r * .16, r * .9); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, r * .04); g.strokeRect(-r * .08, -r * .9, r * .16, r * .9);
      g.restore();
      g.fillStyle = '#5A3A22'; g.beginPath(); g.roundRect(x - r * .16, y - r * .45, r * .32, r * .45, [r * .16, r * .16, 0, 0]); g.fill();
    } },
  ];
}
/** 道馆区: an oval arena with a banded roof ring in the district red, a pennant, and two small houses beside it. */
function gym(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, color: string): Building[] {
  const roof = mix(color, '#B8403A', .35), s = R * .34;
  return [
    { x: ox + R * .5, y: oy - R * .18 * sq, draw: () => block(g, ox + R * .5, oy - R * .18 * sq, s * .78, roof) },
    { x: ox - R * .55, y: oy + R * .02 * sq, draw: () => block(g, ox - R * .55, oy + R * .02 * sq, s * .72, darken(roof, .1)) },
    { x: ox, y: oy + R * .24 * sq, draw: () => {
      const x = ox + R * .04, y = oy + R * .24 * sq, rx = R * .5, ry = R * .5 * sq * .62, wall = R * .2;
      dab(g, x + rx * .25, y + ry * .2, rx * 1.15, ry * .7, '#140E08', .45);
      // Outer wall (front half visible), arena floor, then the roof ring on the far half and the near rim.
      g.beginPath(); g.ellipse(x, y - wall, rx, ry, 0, 0, Math.PI); g.lineTo(x - rx, y - wall); g.ellipse(x, y, rx, ry, 0, Math.PI, 0, true); g.closePath();
      const side = g.createLinearGradient(x - rx, 0, x + rx, 0);
      side.addColorStop(0, '#F3E4C4'); side.addColorStop(1, '#AF936A');
      g.fillStyle = side; g.fill(); g.strokeStyle = alpha(OUTLINE, .7); g.lineWidth = Math.max(1, R * .02); g.stroke();
      for (let k = 1; k < 8; k++) { const a = Math.PI * k / 8, px = x - Math.cos(a) * rx; g.beginPath(); g.moveTo(px, y - wall + Math.sin(a) * ry); g.lineTo(px, y + Math.sin(a) * ry - wall * .25); g.strokeStyle = alpha('#7A5F40', .5); g.lineWidth = Math.max(1, R * .015); g.stroke(); }
      g.beginPath(); g.ellipse(x, y - wall, rx, ry, 0, 0, Math.PI * 2); g.fillStyle = darken(roof, .15); g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .025); g.stroke();
      g.beginPath(); g.ellipse(x, y - wall, rx * .68, ry * .62, 0, 0, Math.PI * 2); g.fillStyle = '#C9B07E'; g.fill();
      // The field: a capture-ball style centre line and circle.
      g.beginPath(); g.moveTo(x - rx * .66, y - wall); g.lineTo(x + rx * .66, y - wall); g.strokeStyle = alpha('#FFF6E0', .85); g.lineWidth = Math.max(1, R * .018); g.stroke();
      g.beginPath(); g.ellipse(x, y - wall, rx * .16, ry * .16, 0, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.ellipse(x, y - wall, rx, ry, 0, .1, Math.PI - .1); g.strokeStyle = lighten(roof, .35); g.lineWidth = Math.max(1, R * .03); g.stroke();
      // Pennant on the far rim.
      const px = x - rx * .5, py = y - wall - ry * .82;
      g.beginPath(); g.moveTo(px, py); g.lineTo(px, py - R * .42); g.strokeStyle = '#3A2A18'; g.lineWidth = Math.max(1, R * .02); g.stroke();
      g.beginPath(); g.moveTo(px, py - R * .42); g.lineTo(px + R * .22, py - R * .35); g.lineTo(px, py - R * .27); g.closePath(); g.fillStyle = lighten(roof, .1); g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.8, R * .012); g.stroke();
    } },
  ];
}

/** The painted district for a tile radius bucket R (device px), or null for kinds still drawn as plates. `color` is the district's. */
export function districtArt(kind: DistrictId, color: string, R: number, sq: number, memory: boolean): WorkArt | null {
  if (!PAINTED_DISTRICTS.has(kind)) return null;
  if (memory) return cache.get(`dis-ink|${kind}|${color}|${R}|${sq}`, () => inked(districtArt(kind, color, R, sq, false)!));
  return cache.get(`dis|${kind}|${color}|${R}|${sq}`, () => {
    const w = R * 2.4, h = R * 2.4, ox = w / 2, oy = h * .62;
    const { canvas, context: g } = makeCanvas(w, h);
    // The district's ground: a paved yard in a faint wash of the district colour, so the cluster sits on its own lot.
    g.beginPath(); g.ellipse(ox, oy + R * .08 * sq, R * .86, R * .62 * sq, 0, 0, Math.PI * 2);
    const yard = g.createRadialGradient(ox - R * .2, oy - R * .1 * sq, R * .1, ox, oy, R * .86);
    yard.addColorStop(0, mix('#E4D3AE', color, .18)); yard.addColorStop(1, mix('#A88C62', color, .22));
    g.fillStyle = alpha(mix('#C9B58C', color, .2), .92); g.fill();
    g.fillStyle = yard; g.fill();
    g.strokeStyle = alpha(darken(color, .35), .55); g.lineWidth = Math.max(1, R * .03); g.stroke();
    const buildings = kind === 'researchDistrict' ? research(g, ox, oy, R, sq, color) : gym(g, ox, oy, R, sq, color);
    for (const item of buildings.sort((a, b) => a.y - b.y)) item.draw();
    return { canvas, ox, oy };
  });
}
