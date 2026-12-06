// docs/design/art-gameplay-next.md phase 2 (A2): every improvement (10) and district (5) painted into the ground instead of
// floating plates. Same idiom as terrain.ts and tokens.ts: procedural strokes baked once per kind / variant / size bucket into a
// small canvas whose (ox, oy) is the tile centre, then blitted per frame. Remembered tiles get the ink version: the same art washed
// over with parchment and pulled toward sepia ink so it reads as a note on the chart. No `filter`, no `shadowBlur`.
import type { DistrictId } from '../../../content/districts.ts';
import { DISTRICT_IDS } from '../../../content/districts.ts';
import type { ImprovementId } from '../../../content/improvements.ts';
import { IMPROVEMENT_IDS } from '../../../content/improvements.ts';
import { alpha, dab, darken, lighten, makeCanvas, mix, spriteCache, stream } from './kit.ts';

export type WorkArt = { canvas: HTMLCanvasElement; ox: number; oy: number };
const OUTLINE = '#22170D', PARCHMENT = '#D8C49A';
const INK_LINE = (s: number) => Math.max(1, s * .05);
const cache = spriteCache<WorkArt>(320);

export const PAINTED_IMPROVEMENTS: ReadonlySet<ImprovementId> = new Set<ImprovementId>(IMPROVEMENT_IDS);
export const PAINTED_DISTRICTS: ReadonlySet<DistrictId> = new Set<DistrictId>(DISTRICT_IDS);

/** Washes a painted sprite into the cartographer's parchment-and-sepia ink look (shared by remembered works and cities). */
export function inkWashCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const { canvas, context: g } = makeCanvas(source.width, source.height);
  g.drawImage(source, 0, 0);
  g.globalCompositeOperation = 'source-atop';
  g.fillStyle = alpha(PARCHMENT, .62); g.fillRect(0, 0, canvas.width, canvas.height);
  g.globalCompositeOperation = 'multiply';
  g.fillStyle = alpha('#8C6A44', .35); g.fillRect(0, 0, canvas.width, canvas.height);
  g.globalCompositeOperation = 'destination-in';
  g.drawImage(source, 0, 0);
  return canvas;
}
function inked(art: WorkArt): WorkArt {
  return { canvas: inkWashCanvas(art.canvas), ox: art.ox, oy: art.oy };
}

/** Shared sailboat helper (used by fishery, pearlBed and harborDistrict). */
function drawSailboat(g: CanvasRenderingContext2D, x: number, y: number, s: number, sq: number, flip: boolean, sailTint = '#FFF8E6') {
  dab(g, x + s * .1, y + s * .1, s * .7, s * .16 * sq, '#0E2A36', .4);
  const d = flip ? -1 : 1;
  g.beginPath();
  g.moveTo(x - s * .55 * d, y - s * .12); g.lineTo(x + s * .55 * d, y - s * .12);
  g.quadraticCurveTo(x + s * .42 * d, y + s * .12, x + s * .25 * d, y + s * .14);
  g.lineTo(x - s * .32 * d, y + s * .14); g.quadraticCurveTo(x - s * .5 * d, y + s * .08, x - s * .55 * d, y - s * .12);
  g.closePath();
  const hull = g.createLinearGradient(x, y - s * .12, x, y + s * .14);
  hull.addColorStop(0, '#B07A46'); hull.addColorStop(1, '#6A4424');
  g.fillStyle = hull; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = INK_LINE(s); g.stroke();
  g.beginPath(); g.moveTo(x - s * .5 * d, y - s * .12); g.lineTo(x + s * .5 * d, y - s * .12);
  g.strokeStyle = '#E2C08A'; g.lineWidth = Math.max(1, s * .04); g.stroke();
  g.beginPath(); g.moveTo(x, y - s * .12); g.lineTo(x, y - s * .95);
  g.strokeStyle = '#4A3018'; g.lineWidth = Math.max(1, s * .05); g.stroke();
  g.beginPath();
  g.moveTo(x + s * .03 * d, y - s * .92); g.quadraticCurveTo(x + s * .5 * d, y - s * .55, x + s * .45 * d, y - s * .2);
  g.lineTo(x + s * .03 * d, y - s * .2); g.closePath();
  const sail = g.createLinearGradient(x, y - s, x + s * .5 * d, y);
  sail.addColorStop(0, sailTint); sail.addColorStop(1, darken(sailTint, .16));
  g.fillStyle = sail; g.fill(); g.strokeStyle = alpha(OUTLINE, .85); g.lineWidth = INK_LINE(s) * .8; g.stroke();
}

/** Shared small orchard/garden tree with shaded crown and optional fruit dots. */
function drawFruitTree(g: CanvasRenderingContext2D, x: number, y: number, r: number, sq: number, canopy: readonly [string, string, string], berries: readonly string[], rnd: () => number) {
  dab(g, x + r * .32, y + r * .06, r * 1.1, r * .42 * sq, '#1A140C', .42);
  // Trunk.
  g.fillStyle = '#6B4626'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.8, r * .08);
  g.beginPath(); g.moveTo(x - r * .22, y); g.lineTo(x - r * .13, y - r * .85); g.lineTo(x + r * .13, y - r * .85); g.lineTo(x + r * .24, y); g.closePath();
  g.fill(); g.stroke();
  // Layered crown lobes: dark shadow base, mid body, sunlit upper-left highlight.
  const cy = y - r * 1.18;
  const lobes: readonly [number, number, number][] = [[-.44, .1, .68], [.44, .12, .64], [0, -.32, .76], [0, .14, .72]];
  g.fillStyle = canopy[0];
  for (const [dx, dy, k] of lobes) { g.beginPath(); g.arc(x + dx * r, cy + dy * r, r * k + Math.max(1, r * .08), 0, Math.PI * 2); g.fill(); }
  g.fillStyle = canopy[1];
  for (const [dx, dy, k] of lobes) { g.beginPath(); g.arc(x + (dx - .06) * r, cy + (dy - .06) * r, r * k * .92, 0, Math.PI * 2); g.fill(); }
  g.fillStyle = canopy[2];
  for (const [dx, dy, k] of [[-.32, -.22, .42], [.08, -.46, .46], [.32, -.12, .32]] as const) {
    g.beginPath(); g.arc(x + dx * r, cy + dy * r, r * k, 0, Math.PI * 2); g.fill();
  }
  for (let i = 0; i < 4; i++) {
    const a = rnd() * Math.PI * 2, d = r * (.2 + rnd() * .55);
    g.beginPath(); g.arc(x + Math.cos(a) * d, cy + Math.sin(a) * d * .78, Math.max(1.1, r * .13), 0, Math.PI * 2);
    g.fillStyle = berries[i % berries.length]; g.fill();
  }
}

// ---------- Improvements (all 10) ----------

/** 树果田: a tilled plot of furrows with rows of berry bushes and a low wattle fence on the near side. */
function berryFarm(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(4111 + variant * 97), w = R * 1.2, h = R * .9 * sq, top = oy - h * .48;
  const skew = R * (variant ? -.11 : .12);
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
    g.beginPath(); g.moveTo(x0, y + h * .07); g.lineTo(x1, y + h * .07); g.strokeStyle = alpha('#5E4024', .55); g.lineWidth = Math.max(1, h * .07); g.stroke();
    const count = 6, step = (x1 - x0) / count;
    for (let i = 0; i < count; i++) {
      const bx = x0 + step * (i + .5) + (rnd() - .5) * step * .2, by = y - h * .02, r = Math.min(step * .5, R * .1) * (.9 + rnd() * .25);
      g.beginPath(); g.arc(bx, by, r + Math.max(.8, R * .015), 0, Math.PI * 2); g.fillStyle = '#1F3A1C'; g.fill();
      g.beginPath(); g.arc(bx, by, r, 0, Math.PI * 2); g.fillStyle = '#3F7A34'; g.fill();
      g.beginPath(); g.arc(bx - r * .25, by - r * .3, r * .58, 0, Math.PI * 2); g.fillStyle = '#79B04A'; g.fill();
      const berry = (k + variant) % 2 ? '#4C6BD0' : '#E0504A';
      for (let b = 0; b < 2; b++) { g.beginPath(); g.arc(bx + (rnd() - .5) * r * 1.1, by + (rnd() - .4) * r * .9, Math.max(.9, r * .2), 0, Math.PI * 2); g.fillStyle = berry; g.fill(); }
    }
  }
  g.restore();
  const fy = top + h + R * .02, fx0 = ox - w / 2 - skew - R * .02, fx1 = ox + w / 2 - skew + R * .02;
  g.lineCap = 'round';
  g.strokeStyle = '#5A3A1E'; g.lineWidth = Math.max(1, R * .035);
  for (let k = 0; k <= 6; k++) { const x = fx0 + (fx1 - fx0) * k / 6; g.beginPath(); g.moveTo(x, fy); g.lineTo(x, fy - R * .14); g.stroke(); }
  g.strokeStyle = '#9A7444'; g.lineWidth = Math.max(1, R * .025);
  for (const dy of [.05, .11]) { g.beginPath(); g.moveTo(fx0, fy - R * dy); g.lineTo(fx1, fy - R * dy); g.stroke(); }
}

/** 矿坑: a broad rock cliff with a timbered adit, wooden hoist frame, spoil heap, and rails running down to a loaded ore cart. */
function mine(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const flip = variant ? -1 : 1;
  const rock = { light: '#D9C6A0', mid: '#9C8566', dark: '#584A3B' };
  const fx = ox - R * .12 * flip, fy = oy + R * .06 * sq, fw = R * 1.12, fh = R * .74;
  dab(g, fx + fw * .12, fy + R * .05, fw * .62, R * .16 * sq, '#1A140C', .45);
  const face = new Path2D();
  face.moveTo(fx - fw / 2, fy); face.quadraticCurveTo(fx - fw * .44, fy - fh * .82, fx - fw * .06, fy - fh);
  face.quadraticCurveTo(fx + fw * .32, fy - fh * 1.02, fx + fw * .5, fy - fh * .36);
  face.lineTo(fx + fw / 2, fy); face.closePath();
  g.lineJoin = 'round'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.5, R * .04); g.stroke(face);
  const fill = g.createLinearGradient(fx - fw / 2, fy - fh, fx + fw / 2, fy);
  fill.addColorStop(0, rock.light); fill.addColorStop(.58, rock.mid); fill.addColorStop(1, rock.dark);
  g.fillStyle = fill; g.fill(face);
  // Rock facet creases so the cliff reads as carved stone.
  g.strokeStyle = alpha(rock.dark, .45); g.lineWidth = Math.max(1, R * .022);
  g.beginPath(); g.moveTo(fx - fw * .26, fy - fh * .72); g.lineTo(fx - fw * .14, fy - fh * .36);
  g.moveTo(fx + fw * .22, fy - fh * .78); g.lineTo(fx + fw * .34, fy - fh * .28); g.stroke();
  // The adit: a dark arch with a sturdy timber frame.
  const ax = fx - fw * .04 * flip, ay = fy, aw = R * .36, ah = R * .4;
  g.beginPath(); g.moveTo(ax - aw / 2, ay); g.lineTo(ax - aw / 2, ay - ah * .6);
  g.quadraticCurveTo(ax, ay - ah * 1.15, ax + aw / 2, ay - ah * .6); g.lineTo(ax + aw / 2, ay); g.closePath();
  g.fillStyle = '#1B130C'; g.fill();
  g.strokeStyle = '#6B4524'; g.lineWidth = Math.max(1.5, R * .055); g.lineCap = 'square';
  g.beginPath(); g.moveTo(ax - aw / 2, ay); g.lineTo(ax - aw / 2, ay - ah * .72); g.lineTo(ax + aw / 2, ay - ah * .72); g.lineTo(ax + aw / 2, ay); g.stroke();
  g.strokeStyle = alpha('#C79A5E', .85); g.lineWidth = Math.max(1, R * .018);
  g.beginPath(); g.moveTo(ax - aw / 2 - R * .015, ay - ah * .72 - R * .015); g.lineTo(ax + aw / 2 + R * .015, ay - ah * .72 - R * .015); g.stroke();
  // Timber hoist headframe rising above the cliff shoulder (stays visible above any standing unit medallion).
  const wx = fx - fw * .32 * flip, wy = fy - fh * .62;
  g.strokeStyle = '#5A3A1E'; g.lineWidth = Math.max(1.2, R * .034); g.lineCap = 'round';
  g.beginPath(); g.moveTo(wx - R * .12, wy + R * .22); g.lineTo(wx, wy - R * .16); g.lineTo(wx + R * .12, wy + R * .22);
  g.moveTo(wx - R * .09, wy + R * .02); g.lineTo(wx + R * .09, wy + R * .02); g.stroke();
  g.beginPath(); g.arc(wx, wy - R * .12, R * .065, 0, Math.PI * 2); g.strokeStyle = '#3B3632'; g.lineWidth = Math.max(1, R * .022); g.stroke();
  // Spoil heap on the far side.
  const hx = ox + R * .48 * flip, hy = oy + R * .22 * sq;
  dab(g, hx + R * .05, hy + R * .02, R * .28, R * .09 * sq, '#1A140C', .4);
  g.beginPath(); g.moveTo(hx - R * .26, hy); g.quadraticCurveTo(hx - R * .05, hy - R * .32, hx + R * .24, hy); g.closePath();
  g.fillStyle = '#7A6650'; g.fill(); g.strokeStyle = alpha(OUTLINE, .7); g.lineWidth = Math.max(1, R * .02); g.stroke();
  for (const [dx, dy, r] of [[-.08, -.08, .035], [.04, -.12, .03], [.1, -.04, .028], [-.02, -.03, .03]] as const) {
    g.beginPath(); g.arc(hx + dx * R, hy + dy * R, r * R, 0, Math.PI * 2); g.fillStyle = '#A88F70'; g.fill();
  }
  // Rails running outward toward the near-right rim (so cart stays readable even beside a unit).
  const r0 = { x: ax, y: ay }, r1 = { x: ox + R * .32 * flip, y: oy + R * .62 * sq };
  g.lineCap = 'round';
  for (let k = 0; k <= 5; k++) {
    const t = k / 5, x = r0.x + (r1.x - r0.x) * t, y = r0.y + (r1.y - r0.y) * t, half = R * (.07 + t * .055);
    g.beginPath(); g.moveTo(x - half, y); g.lineTo(x + half, y); g.strokeStyle = '#6B4A2A'; g.lineWidth = Math.max(1, R * .03); g.stroke();
  }
  for (const side of [-1, 1]) {
    g.beginPath(); g.moveTo(r0.x + side * R * .06, r0.y); g.lineTo(r1.x + side * R * .11, r1.y); g.strokeStyle = '#4A4A50'; g.lineWidth = Math.max(1, R * .02); g.stroke();
  }
  const cx = r0.x + (r1.x - r0.x) * .68, cy = r0.y + (r1.y - r0.y) * .68, cw = R * .27, ch = R * .14;
  g.beginPath(); g.moveTo(cx - cw / 2, cy - ch); g.lineTo(cx + cw / 2, cy - ch); g.lineTo(cx + cw * .4, cy - R * .02); g.lineTo(cx - cw * .4, cy - R * .02); g.closePath();
  g.fillStyle = '#7C5634'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .025); g.stroke();
  g.beginPath(); g.moveTo(cx - cw * .42, cy - ch); g.quadraticCurveTo(cx, cy - ch - R * .12, cx + cw * .42, cy - ch); g.closePath(); g.fillStyle = '#8E8C94'; g.fill();
  g.beginPath(); g.arc(cx + R * .02, cy - ch - R * .04, R * .028, 0, Math.PI * 2); g.fillStyle = '#9FD8E8'; g.fill();
  for (const side of [-1, 1]) { g.beginPath(); g.arc(cx + side * cw * .28, cy, R * .035, 0, Math.PI * 2); g.fillStyle = '#2A2420'; g.fill(); }
}

/** 渔场: a ring net with cork floats, two small boats with sails, and ripples on the water. */
function fishery(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(7717 + variant * 53), flip = variant === 1;
  g.lineCap = 'round';
  for (let k = 0; k < 4; k++) {
    const x = ox + (rnd() - .5) * R * 1.1, y = oy + (rnd() - .5) * R * .8 * sq, l = R * (.12 + rnd() * .1);
    g.beginPath(); g.moveTo(x - l, y); g.quadraticCurveTo(x, y - R * .04, x + l, y); g.strokeStyle = alpha('#EAF8FF', .7); g.lineWidth = Math.max(1, R * .025); g.stroke();
  }
  const d = flip ? -1 : 1;
  const nx = ox - R * .14 * d, ny = oy + R * .12 * sq, rx = R * .42, ry = R * .42 * sq * .62;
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
  drawSailboat(g, ox + R * .42 * d, oy - R * .2 * sq, R * .42, sq, flip);
  drawSailboat(g, ox + R * .18 * d, oy + R * .5 * sq, R * .3, sq, !flip);
}

/** 观测站: a raised stone terrace, a small timber-and-stone watchtower with brass spyglass, explorer's canvas tent and wind vane. */
function observatoryCamp(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const d = variant ? -1 : 1;
  // Stone base pad.
  dab(g, ox + R * .06, oy + R * .18 * sq, R * .78, R * .46 * sq, '#1A140C', .34);
  g.beginPath(); g.ellipse(ox, oy + R * .14 * sq, R * .72, R * .46 * sq, 0, 0, Math.PI * 2);
  const pad = g.createRadialGradient(ox - R * .16, oy, R * .08, ox, oy + R * .14 * sq, R * .74);
  pad.addColorStop(0, '#D4CBB8'); pad.addColorStop(1, '#8D8272');
  g.fillStyle = pad; g.fill(); g.strokeStyle = alpha(OUTLINE, .6); g.lineWidth = Math.max(1, R * .026); g.stroke();
  // Explorer's canvas tent on the side.
  const tx = ox - R * .4 * d, ty = oy + R * .22 * sq, ts = R * .34;
  dab(g, tx + ts * .2, ty + ts * .08, ts * .75, ts * .24 * sq, '#1A140C', .38);
  g.beginPath(); g.moveTo(tx - ts * .58, ty); g.lineTo(tx - ts * .08, ty - ts * .82); g.lineTo(tx + ts * .58, ty - ts * .12); g.lineTo(tx + ts * .16, ty + ts * .14); g.closePath();
  const tent = g.createLinearGradient(tx - ts * .5, ty - ts * .8, tx + ts * .5, ty);
  tent.addColorStop(0, '#F5E7C6'); tent.addColorStop(1, '#C4AE84');
  g.fillStyle = tent; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .026); g.lineJoin = 'round'; g.stroke();
  g.beginPath(); g.moveTo(tx - ts * .16, ty + ts * .04); g.lineTo(tx - ts * .08, ty - ts * .46); g.lineTo(tx + ts * .08, ty + ts * .1); g.closePath();
  g.fillStyle = '#3B2B1C'; g.fill();
  // Watchtower with brass-rimmed observation cupola & spyglass.
  const cx = ox + R * .18 * d, cy = oy + R * .12 * sq, tw = R * .36, th = R * .72;
  dab(g, cx + tw * .4, cy + R * .05, tw * .9, R * .18 * sq, '#1A140C', .44);
  g.beginPath(); g.moveTo(cx - tw * .52, cy); g.lineTo(cx - tw * .42, cy - th); g.lineTo(cx + tw * .42, cy - th); g.lineTo(cx + tw * .52, cy); g.closePath();
  const stone = g.createLinearGradient(cx - tw * .5, 0, cx + tw * .5, 0);
  stone.addColorStop(0, '#EDE2CA'); stone.addColorStop(.62, '#BFB29B'); stone.addColorStop(1, '#847866');
  g.fillStyle = stone; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.2, R * .03); g.stroke();
  // Timber deck balcony.
  g.fillStyle = '#7A5430'; g.fillRect(cx - tw * .64, cy - th - R * .07, tw * 1.28, R * .1);
  g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .022); g.strokeRect(cx - tw * .64, cy - th - R * .07, tw * 1.28, R * .1);
  // Slate-blue mini observatory dome + poking brass spyglass.
  const dr = tw * .52, dy = cy - th - R * .07;
  g.beginPath(); g.arc(cx, dy, dr, Math.PI, 0); g.closePath();
  const dome = g.createRadialGradient(cx - dr * .35, dy - dr * .5, dr * .1, cx, dy, dr * 1.05);
  dome.addColorStop(0, '#8BC4DA'); dome.addColorStop(.55, '#477E9B'); dome.addColorStop(1, '#26485D');
  g.fillStyle = dome; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .026); g.stroke();
  g.save(); g.translate(cx + dr * .1 * d, dy - dr * .55); g.rotate(.62 * d);
  g.fillStyle = '#E0B75A'; g.fillRect(-R * .045, -R * .34, R * .09, R * .34);
  g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.9, R * .018); g.strokeRect(-R * .045, -R * .34, R * .09, R * .34);
  g.restore();
  // Door + small warm lantern window.
  g.fillStyle = '#4A311C'; g.beginPath(); g.roundRect(cx - tw * .16, cy - R * .18, tw * .32, R * .18, [tw * .16, tw * .16, 0, 0]); g.fill();
  g.fillStyle = '#F6D06B'; g.fillRect(cx - tw * .1, cy - th * .56, tw * .2, R * .11);
  // Wind vane pole beside the terrace.
  const vx = ox + R * .58 * d, vy = oy + R * .14 * sq;
  g.strokeStyle = '#4A3A28'; g.lineWidth = Math.max(1, R * .024);
  g.beginPath(); g.moveTo(vx, vy); g.lineTo(vx, vy - R * .48); g.stroke();
  g.beginPath(); g.moveTo(vx, vy - R * .46); g.lineTo(vx + R * .2 * d, vy - R * .4); g.lineTo(vx, vy - R * .33); g.closePath();
  g.fillStyle = '#5BA2BF'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.8, R * .014); g.stroke();
}

/** 牧场: a split-rail pasture corral, a terracotta-roofed wooden barn with hayloft, golden hay bales and a water trough. */
function ranch(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const d = variant ? -1 : 1;
  // Worn pasture turf inside the paddock.
  g.beginPath(); g.ellipse(ox + R * .04 * d, oy + R * .16 * sq, R * .76, R * .5 * sq, 0, 0, Math.PI * 2);
  const turf = g.createRadialGradient(ox, oy + R * .1 * sq, R * .1, ox, oy + R * .16 * sq, R * .78);
  turf.addColorStop(0, '#C9B372'); turf.addColorStop(.68, '#95AA52'); turf.addColorStop(1, alpha('#6C8C3A', 0));
  g.fillStyle = turf; g.fill();
  // Back fence arc.
  const fx = ox + R * .05 * d, fy = oy + R * .16 * sq, rx = R * .72, ry = R * .46 * sq;
  const fenceArc = (from: number, to: number) => {
    for (const dy of [.13, .06]) {
      g.beginPath(); g.ellipse(fx, fy - R * dy, rx, ry, 0, from, to);
      g.strokeStyle = '#9C7346'; g.lineWidth = Math.max(1, R * .026); g.stroke();
    }
    const posts = 6;
    for (let k = 0; k <= posts; k++) {
      const a = from + (to - from) * k / posts, px = fx + Math.cos(a) * rx, py = fy + Math.sin(a) * ry;
      g.beginPath(); g.moveTo(px, py + R * .01); g.lineTo(px, py - R * .17);
      g.strokeStyle = '#5A3A1E'; g.lineWidth = Math.max(1.2, R * .034); g.lineCap = 'round'; g.stroke();
    }
  };
  fenceArc(Math.PI * 1.05, Math.PI * 1.95);
  // Barn with gambrel roof on the upper-left side.
  const bx = ox - R * .28 * d, by = oy + R * .04 * sq, bw = R * .56, bh = R * .44;
  dab(g, bx + bw * .25, by + R * .05, bw * .78, R * .16 * sq, '#1A140C', .42);
  // Barn side wall.
  g.beginPath(); g.moveTo(bx + bw * .45, by); g.lineTo(bx + bw * .74, by - bh * .22); g.lineTo(bx + bw * .74, by - bh * .88); g.lineTo(bx + bw * .45, by - bh * .68); g.closePath();
  g.fillStyle = '#9E4032'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .024); g.lineJoin = 'round'; g.stroke();
  // Barn front wall.
  g.beginPath(); g.moveTo(bx - bw * .45, by); g.lineTo(bx + bw * .45, by); g.lineTo(bx + bw * .45, by - bh * .68);
  g.lineTo(bx + bw * .26, by - bh * 1.05); g.lineTo(bx, by - bh * 1.2); g.lineTo(bx - bw * .26, by - bh * 1.05); g.lineTo(bx - bw * .45, by - bh * .68); g.closePath();
  g.fillStyle = '#C95440'; g.fill(); g.stroke();
  // Gambrel roof slope.
  g.beginPath(); g.moveTo(bx, by - bh * 1.22); g.lineTo(bx + bw * .3, by - bh * 1.4); g.lineTo(bx + bw * .56, by - bh * 1.24);
  g.lineTo(bx + bw * .78, by - bh * .88); g.lineTo(bx + bw * .48, by - bh * .68); g.lineTo(bx + bw * .26, by - bh * 1.05); g.closePath();
  const roof = g.createLinearGradient(bx, by - bh * 1.4, bx + bw * .78, by - bh * .7);
  roof.addColorStop(0, '#E3C998'); roof.addColorStop(1, '#A38354');
  g.fillStyle = roof; g.fill(); g.stroke();
  // White X-braced barn doors + hayloft window.
  const dw = bw * .44, dh = bh * .48;
  g.fillStyle = '#7A2E24'; g.fillRect(bx - dw / 2, by - dh, dw, dh);
  g.strokeStyle = '#F6ECD4'; g.lineWidth = Math.max(1, R * .024);
  g.strokeRect(bx - dw / 2, by - dh, dw, dh);
  g.beginPath(); g.moveTo(bx - dw / 2, by - dh); g.lineTo(bx + dw / 2, by); g.moveTo(bx + dw / 2, by - dh); g.lineTo(bx - dw / 2, by); g.stroke();
  g.fillStyle = '#3B2818'; g.fillRect(bx - bw * .12, by - bh * .96, bw * .24, bh * .22);
  // Golden hay bales + wooden water trough in the paddock.
  const hx = ox + R * .34 * d, hy = oy + R * .12 * sq;
  for (const [dx, dy] of [[0, 0], [.14 * d, .04], [.07 * d, -.1]] as const) {
    const x = hx + dx * R, y = hy + dy * R;
    g.fillStyle = '#E5BE5E'; g.strokeStyle = '#7E5E24'; g.lineWidth = Math.max(.9, R * .02);
    g.beginPath(); g.roundRect(x - R * .1, y - R * .09, R * .2, R * .12, R * .03); g.fill(); g.stroke();
  }
  const wx = ox + R * .14 * d, wy = oy + R * .32 * sq;
  g.fillStyle = '#6D4A28'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.9, R * .02);
  g.fillRect(wx - R * .16, wy - R * .07, R * .32, R * .11); g.strokeRect(wx - R * .16, wy - R * .07, R * .32, R * .11);
  g.fillStyle = '#5EB2C8'; g.fillRect(wx - R * .13, wy - R * .05, R * .26, R * .05);
  // Front fence arc closing the corral.
  fenceArc(Math.PI * .08, Math.PI * .92);
}

/** 甜蜜蜂巢: a flower-ringed forest clearing with stacked golden straw skeps & wooden apiary boxes, honey jars and blossoms. */
function honeyHive(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(5323 + variant * 71), d = variant ? -1 : 1;
  // Sunlit mossy clearing + wildflower dots.
  g.beginPath(); g.ellipse(ox, oy + R * .12 * sq, R * .78, R * .54 * sq, 0, 0, Math.PI * 2);
  const meadow = g.createRadialGradient(ox - R * .12, oy, R * .08, ox, oy + R * .12 * sq, R * .78);
  meadow.addColorStop(0, '#B8D466'); meadow.addColorStop(.72, '#7AA844'); meadow.addColorStop(1, alpha('#4E7A30', 0));
  g.fillStyle = meadow; g.fill();
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2 + rnd() * .3, dist = R * (.44 + rnd() * .26);
    g.beginPath(); g.arc(ox + Math.cos(a) * dist, oy + R * .12 * sq + Math.sin(a) * dist * sq * .68, Math.max(1.2, R * .038), 0, Math.PI * 2);
    g.fillStyle = ['#FFF4A8', '#F498B0', '#F8C64E', '#FFFDF0'][k % 4]; g.fill();
  }
  // Small flowering blossom tree framing the back corner.
  drawFruitTree(g, ox - R * .44 * d, oy - R * .04 * sq, R * .26, sq, ['#23441E', '#4F8A3A', '#8CC452'], ['#FFF2A8', '#F6A8C0'], rnd);
  // Timber apiary stand with two wooden Langstroth hive boxes + golden dome skep.
  const skep = (x: number, y: number, r: number) => {
    dab(g, x + r * .3, y + r * .1, r * 1.1, r * .35 * sq, '#1A140C', .42);
    // Legs.
    g.strokeStyle = '#5A3A1E'; g.lineWidth = Math.max(1, r * .14);
    g.beginPath(); g.moveTo(x - r * .55, y + r * .08); g.lineTo(x - r * .55, y - r * .2); g.moveTo(x + r * .55, y + r * .08); g.lineTo(x + r * .55, y - r * .2); g.stroke();
    // Golden coiled straw dome.
    g.beginPath(); g.moveTo(x - r * .72, y - r * .18); g.quadraticCurveTo(x - r * .72, y - r * 1.45, x, y - r * 1.55);
    g.quadraticCurveTo(x + r * .72, y - r * 1.45, x + r * .72, y - r * .18); g.closePath();
    const gold = g.createLinearGradient(x - r * .7, y - r * 1.4, x + r * .7, y);
    gold.addColorStop(0, '#FCE07A'); gold.addColorStop(.55, '#E4A838'); gold.addColorStop(1, '#A46A1A');
    g.fillStyle = gold; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, r * .11); g.stroke();
    // Straw coil ribs.
    g.strokeStyle = alpha('#7A4A12', .62); g.lineWidth = Math.max(.9, r * .08);
    for (const k of [.48, .82, 1.15]) {
      const hw = r * (.72 - k * .22);
      g.beginPath(); g.moveTo(x - hw, y - r * k); g.quadraticCurveTo(x, y - r * (k - .1), x + hw, y - r * k); g.stroke();
    }
    // Dark arched hive entrance + honey drip.
    g.fillStyle = '#2B1A0C'; g.beginPath(); g.arc(x, y - r * .22, r * .18, Math.PI, 0); g.fill();
    g.fillStyle = '#F6B82C'; g.beginPath(); g.arc(x + r * .28, y - r * .58, r * .11, 0, Math.PI * 2); g.fill();
  };
  const hiveBox = (x: number, y: number, s: number) => {
    dab(g, x + s * .25, y + s * .08, s * .8, s * .25 * sq, '#1A140C', .4);
    g.fillStyle = '#E8CA82'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, s * .07);
    g.fillRect(x - s * .42, y - s * .75, s * .84, s * .65); g.strokeRect(x - s * .42, y - s * .75, s * .84, s * .65);
    g.beginPath(); g.moveTo(x - s * .42, y - s * .42); g.lineTo(x + s * .42, y - s * .42); g.stroke();
    // Sloped hive lid.
    g.beginPath(); g.moveTo(x - s * .52, y - s * .72); g.lineTo(x, y - s * .98); g.lineTo(x + s * .52, y - s * .72); g.closePath();
    g.fillStyle = '#C86A36'; g.fill(); g.stroke();
    // Golden honeycomb band.
    g.fillStyle = '#F4B632'; g.fillRect(x - s * .24, y - s * .64, s * .48, s * .14);
  };
  hiveBox(ox + R * .32 * d, oy - R * .02 * sq, R * .34);
  skep(ox - R * .06 * d, oy + R * .26 * sq, R * .25);
  skep(ox + R * .36 * d, oy + R * .38 * sq, R * .2);
}

/** 珍珠贝场: bamboo aquaculture rafts with floating buoys, glowing submerged oyster baskets, and a moored diving skiff. */
function pearlBed(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const d = variant ? -1 : 1;
  // Translucent shallow lagoon gleam under the beds.
  dab(g, ox - R * .08 * d, oy + R * .08 * sq, R * .72, R * .48 * sq, '#90F0E4', .3);
  // Submerged shimmering pearl clusters.
  for (const [dx, dy] of [[-.32, .12], [-.14, .28], [.08, .08], [-.24, -.12], [.18, .26]] as const) {
    const px = ox + dx * R * d, py = oy + dy * R * sq;
    g.beginPath(); g.ellipse(px, py, R * .12, R * .08 * sq, 0, 0, Math.PI * 2);
    g.fillStyle = alpha('#1C5A6A', .35); g.fill();
    g.beginPath(); g.arc(px, py - R * .01, Math.max(1.8, R * .048), 0, Math.PI * 2);
    const pearl = g.createRadialGradient(px - R * .015, py - R * .025, R * .005, px, py, R * .05);
    pearl.addColorStop(0, '#FFFFFF'); pearl.addColorStop(.55, '#F8E4F0'); pearl.addColorStop(1, '#B8C4D8');
    g.fillStyle = pearl; g.fill(); g.strokeStyle = alpha('#5A6878', .6); g.lineWidth = Math.max(.7, R * .012); g.stroke();
  }
  // Bamboo aquaculture raft grid.
  const raft = (cx: number, cy: number, w: number, h: number) => {
    g.save(); g.translate(cx, cy); g.rotate(-.16 * d);
    g.strokeStyle = '#6A4E2A'; g.lineWidth = Math.max(1.4, R * .042); g.lineCap = 'round';
    for (let i = -1; i <= 1; i++) {
      g.beginPath(); g.moveTo(-w / 2, i * h * .45); g.lineTo(w / 2, i * h * .45); g.stroke();
      g.beginPath(); g.moveTo(i * w * .45, -h / 2); g.lineTo(i * w * .45, h / 2); g.stroke();
    }
    g.strokeStyle = '#D4B46A'; g.lineWidth = Math.max(.9, R * .022);
    for (let i = -1; i <= 1; i++) {
      g.beginPath(); g.moveTo(-w / 2, i * h * .45); g.lineTo(w / 2, i * h * .45); g.stroke();
      g.beginPath(); g.moveTo(i * w * .45, -h / 2); g.lineTo(i * w * .45, h / 2); g.stroke();
    }
    for (const sx of [-.48, .48]) for (const sy of [-.48, .48]) {
      g.beginPath(); g.arc(sx * w, sy * h, Math.max(1.5, R * .044), 0, Math.PI * 2);
      g.fillStyle = '#F6F0DC'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.7, R * .014); g.stroke();
    }
    g.restore();
  };
  raft(ox - R * .22 * d, oy - R * .06 * sq, R * .54, R * .34 * sq);
  raft(ox + R * .06 * d, oy + R * .26 * sq, R * .48, R * .3 * sq);
  // Moored pearl-diving skiff on the side.
  drawSailboat(g, ox + R * .44 * d, oy - R * .08 * sq, R * .36, sq, variant === 0, '#FCEEF6');
}

/** 树果林: a cultivated orchard of lush full-canopy fruit trees inside a low stone border, with wooden harvest baskets. */
function berryGrove(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(6131 + variant * 89);
  // Lush orchard clearing with a neat stone-curb border.
  g.beginPath(); g.ellipse(ox, oy + R * .12 * sq, R * .8, R * .54 * sq, 0, 0, Math.PI * 2);
  const soil = g.createRadialGradient(ox - R * .15, oy, R * .08, ox, oy + R * .12 * sq, R * .8);
  soil.addColorStop(0, '#96C252'); soil.addColorStop(.75, '#689A3C'); soil.addColorStop(1, '#4C762E');
  g.fillStyle = soil; g.fill();
  g.strokeStyle = alpha('#8C7E66', .85); g.lineWidth = Math.max(1.5, R * .045); g.setLineDash([R * .14, R * .04]); g.stroke(); g.setLineDash([]);
  // Five full orchard trees arranged in an orderly staggered grove, sorted back-to-front.
  const spots: readonly [number, number, number][] = [
    [-.38, -.16, .24], [.28, -.18, .25], [0, .06, .27], [-.44, .28, .24], [.36, .26, .25],
  ];
  const palette: readonly [string, string, string] = variant ? ['#1C3C22', '#3A8242', '#78C45E'] : ['#1E3E1C', '#468836', '#86C64C'];
  const berries = variant ? ['#E6586A', '#F4C648', '#8B6CE0'] : ['#E8564A', '#F2B840', '#5878E0'];
  for (const [dx, dy, r] of spots) drawFruitTree(g, ox + dx * R, oy + dy * R * sq + R * .14, r * R, sq, palette, berries, rnd);
  // Two wooden harvest crates overflowing with berries at the front.
  for (const [dx, dy, col] of [[-.12, .44, '#E8564A'], [.12, .46, '#F2B840']] as const) {
    const cx = ox + dx * R, cy = oy + dy * R * sq;
    g.fillStyle = '#8A5E34'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.9, R * .02);
    g.fillRect(cx - R * .1, cy - R * .09, R * .2, R * .12); g.strokeRect(cx - R * .1, cy - R * .09, R * .2, R * .12);
    for (let b = -1; b <= 1; b++) { g.beginPath(); g.arc(cx + b * R * .05, cy - R * .1, R * .032, 0, Math.PI * 2); g.fillStyle = col; g.fill(); }
  }
}

/** 进化石矿场: an open-air stepped stone quarry pit with a wooden derrick crane, dressed blocks and sparkling evolution-stone crystals. */
function stoneQuarry(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const d = variant ? -1 : 1;
  // Concentric stepped excavation terraces descending into the quarry pit.
  const tiers: readonly [number, number, string, string][] = [
    [.82, .56, '#C8B89A', '#7A6C58'],
    [.62, .42, '#A9997F', '#625646'],
    [.4, .27, '#7B6F5E', '#3E362C'],
  ];
  for (let i = 0; i < tiers.length; i++) {
    const [rx, ry, light, dark] = tiers[i], ty = oy + (R * .06 + i * R * .06) * sq;
    g.beginPath(); g.ellipse(ox - R * .06 * d, ty, rx * R, ry * R * sq, 0, 0, Math.PI * 2);
    const step = g.createLinearGradient(ox - rx * R, ty - ry * R * sq, ox + rx * R, ty + ry * R * sq);
    step.addColorStop(0, dark); step.addColorStop(.55, light); step.addColorStop(1, lighten(light, .14));
    g.fillStyle = step; g.fill();
    g.strokeStyle = alpha(OUTLINE, .65); g.lineWidth = Math.max(1, R * .025); g.stroke();
  }
  // Sparkling evolution-stone crystal cluster jutting from the inner ledge.
  const crystal = (cx: number, cy: number, s: number, tint: string) => {
    g.beginPath(); g.moveTo(cx - s * .42, cy); g.lineTo(cx - s * .22, cy - s * 1.15); g.lineTo(cx + s * .08, cy - s * 1.45);
    g.lineTo(cx + s * .42, cy - s * .95); g.lineTo(cx + s * .34, cy); g.closePath();
    const grad = g.createLinearGradient(cx - s * .4, cy - s * 1.4, cx + s * .4, cy);
    grad.addColorStop(0, '#FFFFFF'); grad.addColorStop(.45, tint); grad.addColorStop(1, darken(tint, .35));
    g.fillStyle = grad; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.9, R * .02); g.stroke();
  };
  crystal(ox - R * .18 * d, oy + R * .22 * sq, R * .19, '#76D8EE');
  crystal(ox - R * .02 * d, oy + R * .28 * sq, R * .14, '#F6C25A');
  // Dressed cut stone blocks stacked on the near-right lip.
  for (const [dx, dy] of [[.44, .22], [.58, .26], [.5, .11]] as const) {
    const bx = ox + dx * R * d, by = oy + dy * R * sq, w = R * .18, h = R * .12;
    g.fillStyle = '#DDD2BC'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.9, R * .018);
    g.fillRect(bx - w / 2, by - h, w, h); g.strokeRect(bx - w / 2, by - h, w, h);
  }
  // Wooden derrick crane standing on the upper rim with hanging rope.
  const kx = ox + R * .36 * d, ky = oy - R * .12 * sq;
  g.strokeStyle = '#5E3D1E'; g.lineWidth = Math.max(1.4, R * .04); g.lineCap = 'round';
  g.beginPath(); g.moveTo(kx, ky + R * .16); g.lineTo(kx, ky - R * .54);
  g.moveTo(kx, ky - R * .48); g.lineTo(kx - R * .5 * d, ky - R * .64);
  g.moveTo(kx + R * .22 * d, ky + R * .12); g.lineTo(kx, ky - R * .34); g.stroke();
  g.strokeStyle = '#D8C49A'; g.lineWidth = Math.max(.9, R * .018);
  g.beginPath(); g.moveTo(kx - R * .48 * d, ky - R * .62); g.lineTo(kx - R * .48 * d, ky - R * .12); g.stroke();
  g.fillStyle = '#D2C6B0'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.8, R * .016);
  g.fillRect(kx - R * .56 * d, ky - R * .12, R * .16, R * .11); g.strokeRect(kx - R * .56 * d, ky - R * .12, R * .16, R * .11);
}

/** 种植园: terraced exotic rare-berry garden rows with a terracotta veranda pavilion and stone walkway. */
function plantation(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) {
  const rnd = stream(8821 + variant * 67), d = variant ? -1 : 1;
  // Terraced estate plot.
  const w = R * 1.24, h = R * .92 * sq, top = oy - h * .44;
  g.beginPath(); g.roundRect(ox - w / 2, top, w, h, R * .14);
  const soil = g.createLinearGradient(ox, top, ox, top + h);
  soil.addColorStop(0, '#9E7B48'); soil.addColorStop(1, '#755630');
  g.fillStyle = soil; g.fill();
  g.strokeStyle = alpha('#4A3620', .65); g.lineWidth = Math.max(1.2, R * .035); g.stroke();
  // Central stone estate walkway.
  g.fillStyle = '#D8C7A2'; g.fillRect(ox - R * .07, top + R * .04, R * .14, h - R * .08);
  // Orderly exotic trellis rows on left and right, dotted with bright golden/magenta rare berries.
  for (const side of [-1, 1]) {
    for (let row = 0; row < 3; row++) {
      const rx = ox + side * R * .34, ry = top + h * (.3 + row * .26);
      g.strokeStyle = '#6A4A28'; g.lineWidth = Math.max(1, R * .022);
      g.beginPath(); g.moveTo(rx - R * .22, ry); g.lineTo(rx + R * .22, ry); g.stroke();
      for (let i = -1; i <= 1; i++) {
        const bx = rx + i * R * .15, br = R * .095;
        g.beginPath(); g.arc(bx, ry - R * .03, br + R * .014, 0, Math.PI * 2); g.fillStyle = '#1E3C26'; g.fill();
        g.beginPath(); g.arc(bx, ry - R * .03, br, 0, Math.PI * 2); g.fillStyle = '#3B8458'; g.fill();
        g.beginPath(); g.arc(bx - br * .22, ry - R * .05, br * .52, 0, Math.PI * 2); g.fillStyle = '#78C478'; g.fill();
        g.beginPath(); g.arc(bx + (rnd() - .5) * br * .6, ry - R * .03, Math.max(1.1, br * .3), 0, Math.PI * 2);
        g.fillStyle = (row + i + variant) % 2 ? '#F6C648' : '#E262A4'; g.fill();
      }
    }
  }
  // Small terracotta-roofed drying pavilion / manor veranda at the upper terrace edge.
  const px = ox + R * .22 * d, py = top + R * .14, ps = R * .34;
  dab(g, px + ps * .3, py + ps * .06, ps * 1.1, ps * .28 * sq, '#1A140C', .42);
  g.fillStyle = '#F7EAD0'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .024);
  g.fillRect(px - ps * .68, py - ps * .46, ps * 1.36, ps * .46); g.strokeRect(px - ps * .68, py - ps * .46, ps * 1.36, ps * .46);
  // Veranda arches.
  g.fillStyle = '#5A3A20';
  for (let a = -1; a <= 1; a++) { g.beginPath(); g.roundRect(px + a * ps * .38 - ps * .11, py - ps * .28, ps * .22, ps * .28, [ps * .11, ps * .11, 0, 0]); g.fill(); }
  // Terracotta hipped roof.
  g.beginPath(); g.moveTo(px - ps * .82, py - ps * .44); g.lineTo(px - ps * .46, py - ps * .82); g.lineTo(px + ps * .46, py - ps * .82); g.lineTo(px + ps * .82, py - ps * .44); g.closePath();
  const roof = g.createLinearGradient(px, py - ps * .84, px, py - ps * .44);
  roof.addColorStop(0, '#E07C4A'); roof.addColorStop(1, '#A64628');
  g.fillStyle = roof; g.fill(); g.stroke();
}

const IMPROVEMENT_PAINTERS: Record<ImprovementId, (g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, variant: number) => void> = {
  berryFarm, mine, fishery, observatoryCamp, ranch, honeyHive, pearlBed, berryGrove, stoneQuarry, plantation,
};

/** The painted improvement for a tile radius bucket R (device px). All 10 improvement kinds are painted. */
export function improvementArt(kind: ImprovementId, variant: number, R: number, sq: number, memory: boolean): WorkArt {
  const v = Math.abs(variant) % 2;
  if (memory) return cache.get(`imp-ink|${kind}|${v}|${R}|${sq}`, () => inked(improvementArt(kind, v, R, sq, false)));
  return cache.get(`imp|${kind}|${v}|${R}|${sq}`, () => {
    const w = R * 2.4, h = R * 2.2, ox = w / 2, oy = h * .58;
    const { canvas, context: g } = makeCanvas(w, h);
    IMPROVEMENT_PAINTERS[kind](g, ox, oy, R, sq, v);
    return { canvas, ox, oy };
  });
}

// ---------- Districts (all 5) ----------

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
      g.beginPath(); g.ellipse(x, y - wall, rx, ry, 0, 0, Math.PI); g.lineTo(x - rx, y - wall); g.ellipse(x, y, rx, ry, 0, Math.PI, 0, true); g.closePath();
      const side = g.createLinearGradient(x - rx, 0, x + rx, 0);
      side.addColorStop(0, '#F3E4C4'); side.addColorStop(1, '#AF936A');
      g.fillStyle = side; g.fill(); g.strokeStyle = alpha(OUTLINE, .7); g.lineWidth = Math.max(1, R * .02); g.stroke();
      for (let k = 1; k < 8; k++) { const a = Math.PI * k / 8, px = x - Math.cos(a) * rx; g.beginPath(); g.moveTo(px, y - wall + Math.sin(a) * ry); g.lineTo(px, y + Math.sin(a) * ry - wall * .25); g.strokeStyle = alpha('#7A5F40', .5); g.lineWidth = Math.max(1, R * .015); g.stroke(); }
      g.beginPath(); g.ellipse(x, y - wall, rx, ry, 0, 0, Math.PI * 2); g.fillStyle = darken(roof, .15); g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .025); g.stroke();
      g.beginPath(); g.ellipse(x, y - wall, rx * .68, ry * .62, 0, 0, Math.PI * 2); g.fillStyle = '#C9B07E'; g.fill();
      g.beginPath(); g.moveTo(x - rx * .66, y - wall); g.lineTo(x + rx * .66, y - wall); g.strokeStyle = alpha('#FFF6E0', .85); g.lineWidth = Math.max(1, R * .018); g.stroke();
      g.beginPath(); g.ellipse(x, y - wall, rx * .16, ry * .16, 0, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.ellipse(x, y - wall, rx, ry, 0, .1, Math.PI - .1); g.strokeStyle = lighten(roof, .35); g.lineWidth = Math.max(1, R * .03); g.stroke();
      const px = x - rx * .5, py = y - wall - ry * .82;
      g.beginPath(); g.moveTo(px, py); g.lineTo(px, py - R * .42); g.strokeStyle = '#3A2A18'; g.lineWidth = Math.max(1, R * .02); g.stroke();
      g.beginPath(); g.moveTo(px, py - R * .42); g.lineTo(px + R * .22, py - R * .35); g.lineTo(px, py - R * .27); g.closePath(); g.fillStyle = lighten(roof, .1); g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.8, R * .012); g.stroke();
    } },
  ];
}

/** 港口 (drawn directly on coastal ocean): stone seawall quay, timber piers on pilings, striped lighthouse, warehouse and moored sailboat. */
function harbor(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, color: string) {
  const roof = mix(color, '#2E788E', .4);
  // Water ripples under the piers.
  g.lineCap = 'round';
  for (const [dx, dy, len] of [[-.52, .38, .18], [.34, .46, .2], [-.1, .56, .16], [.54, -.04, .15]] as const) {
    g.beginPath(); g.moveTo(ox + (dx - len) * R, oy + dy * R * sq); g.quadraticCurveTo(ox + dx * R, oy + (dy - .05) * R * sq, ox + (dx + len) * R, oy + dy * R * sq);
    g.strokeStyle = alpha('#EAF8FF', .65); g.lineWidth = Math.max(1, R * .024); g.stroke();
  }
  // L-shaped stone quay deck (raised above the water with stone side skirt).
  const quay = new Path2D();
  quay.moveTo(ox - R * .72, oy - R * .24 * sq); quay.lineTo(ox + R * .26, oy - R * .28 * sq);
  quay.lineTo(ox + R * .28, oy + R * .08 * sq); quay.lineTo(ox - R * .22, oy + R * .12 * sq);
  quay.lineTo(ox - R * .24, oy + R * .48 * sq); quay.lineTo(ox - R * .74, oy + R * .44 * sq); quay.closePath();
  // Dark water shadow + stone side skirt.
  g.save(); g.translate(0, R * .11); g.fillStyle = '#5E5346'; g.fill(quay); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .024); g.stroke(quay); g.restore();
  const stone = g.createLinearGradient(ox - R * .7, oy - R * .3 * sq, ox + R * .3, oy + R * .45 * sq);
  stone.addColorStop(0, '#DFD2B6'); stone.addColorStop(1, '#AE9C7C');
  g.fillStyle = stone; g.fill(quay); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.1, R * .026); g.stroke(quay);
  // Wooden pier jetty extending toward the right.
  const jx = ox + R * .24, jy = oy - R * .06 * sq, jw = R * .54, jh = R * .2 * sq;
  for (let p = 0; p < 4; p++) {
    const px = jx + (p + .5) * jw / 4;
    g.strokeStyle = '#4B321C'; g.lineWidth = Math.max(1.2, R * .036);
    g.beginPath(); g.moveTo(px, jy + jh); g.lineTo(px, jy + jh + R * .12); g.stroke();
  }
  g.fillStyle = '#A87C4C'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .022);
  g.fillRect(jx, jy, jw, jh); g.strokeRect(jx, jy, jw, jh);
  for (let k = 1; k < 6; k++) { const px = jx + jw * k / 6; g.beginPath(); g.moveTo(px, jy); g.lineTo(px, jy + jh); g.strokeStyle = alpha('#5A3A1E', .55); g.lineWidth = Math.max(.8, R * .014); g.stroke(); }
  // Harbormaster warehouse on the back quay.
  block(g, ox - R * .12, oy - R * .02 * sq, R * .34, roof, 1.55);
  // Striped coastal lighthouse at the far-left headland of the quay.
  const lx = ox - R * .52, ly = oy + R * .14 * sq, lw = R * .24, lh = R * .88;
  dab(g, lx + lw * .45, ly + R * .04, lw * 1.1, R * .16 * sq, '#140E08', .45);
  g.beginPath(); g.moveTo(lx - lw * .52, ly); g.lineTo(lx - lw * .3, ly - lh); g.lineTo(lx + lw * .3, ly - lh); g.lineTo(lx + lw * .52, ly); g.closePath();
  g.save(); g.clip();
  g.fillStyle = '#FAF1DC'; g.fillRect(lx - lw, ly - lh, lw * 2, lh);
  g.fillStyle = '#C6483A'; g.fillRect(lx - lw, ly - lh * .76, lw * 2, lh * .22); g.fillRect(lx - lw, ly - lh * .34, lw * 2, lh * .22);
  g.fillStyle = alpha('#1A140C', .22); g.fillRect(lx + lw * .08, ly - lh, lw, lh);
  g.restore();
  g.beginPath(); g.moveTo(lx - lw * .52, ly); g.lineTo(lx - lw * .3, ly - lh); g.lineTo(lx + lw * .3, ly - lh); g.lineTo(lx + lw * .52, ly); g.closePath();
  g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.1, R * .028); g.stroke();
  // Lantern room (warm glowing beacon) + dome cap.
  g.fillStyle = '#FFE88A'; g.fillRect(lx - lw * .34, ly - lh - R * .14, lw * .68, R * .14);
  g.strokeRect(lx - lw * .34, ly - lh - R * .14, lw * .68, R * .14);
  g.beginPath(); g.moveTo(lx - lw * .44, ly - lh - R * .14); g.lineTo(lx, ly - lh - R * .32); g.lineTo(lx + lw * .44, ly - lh - R * .14); g.closePath();
  g.fillStyle = darken(roof, .15); g.fill(); g.stroke();
  // Cargo sailboat moored along the pier.
  drawSailboat(g, ox + R * .36, oy + R * .36 * sq, R * .42, sq, true);
}

/** 发电厂: industrial brick-and-stone turbine hall with sawtooth amber roof, twin cooling stacks and brass dynamo coils. */
function powerPlant(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, color: string): Building[] {
  const roof = mix(color, '#C48A2C', .4);
  return [
    // Two tapered brick/stone stacks behind the hall.
    { x: ox - R * .4, y: oy - R * .16 * sq, draw: () => {
      for (const [dx, h] of [[-.44, .92], [-.18, .78]] as const) {
        const sx = ox + dx * R, sy = oy - R * .12 * sq, sw = R * .2, sh = R * h;
        dab(g, sx + sw * .4, sy + R * .04, sw * .9, R * .14 * sq, '#140E08', .4);
        g.beginPath(); g.moveTo(sx - sw * .55, sy); g.lineTo(sx - sw * .34, sy - sh); g.lineTo(sx + sw * .34, sy - sh); g.lineTo(sx + sw * .55, sy); g.closePath();
        const brick = g.createLinearGradient(sx - sw * .5, 0, sx + sw * .5, 0);
        brick.addColorStop(0, '#D4B996'); brick.addColorStop(.6, '#9B8268'); brick.addColorStop(1, '#665444');
        g.fillStyle = brick; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .026); g.stroke();
        g.fillStyle = '#3B3026'; g.fillRect(sx - sw * .38, sy - sh - R * .03, sw * .76, R * .06);
        g.fillStyle = lighten(roof, .15); g.fillRect(sx - sw * .38, sy - sh * .78, sw * .76, R * .06);
      }
    } },
    // Main turbine hall with sawtooth roof.
    { x: ox + R * .06, y: oy + R * .2 * sq, draw: () => {
      const hx = ox + R * .04, hy = oy + R * .22 * sq, hw = R * .54, hh = R * .44;
      dab(g, hx + hw * .25, hy + R * .05, hw * 1.2, R * .18 * sq, '#140E08', .44);
      // Right 3D face.
      g.beginPath(); g.moveTo(hx + hw, hy); g.lineTo(hx + hw + R * .18, hy - R * .12); g.lineTo(hx + hw + R * .18, hy - hh - R * .12); g.lineTo(hx + hw, hy - hh); g.closePath();
      g.fillStyle = '#9E8566'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .024); g.lineJoin = 'round'; g.stroke();
      // Front masonry wall.
      g.fillStyle = '#E6D6B6'; g.fillRect(hx - hw, hy - hh, hw * 2, hh); g.strokeRect(hx - hw, hy - hh, hw * 2, hh);
      // Tall industrial arched windows glowing warm amber.
      for (let i = -1; i <= 1; i++) {
        g.fillStyle = '#F6CE64'; g.beginPath(); g.roundRect(hx + i * hw * .56 - R * .08, hy - hh * .74, R * .16, hh * .44, [R * .08, R * .08, 0, 0]); g.fill();
        g.strokeStyle = '#5A442C'; g.lineWidth = Math.max(.8, R * .016); g.stroke();
      }
      // Twin-peak sawtooth roof in district amber.
      for (const side of [-1, 0]) {
        const x0 = hx + side * hw, x1 = x0 + hw;
        g.beginPath(); g.moveTo(x0, hy - hh); g.lineTo(x0 + hw * .36, hy - hh - R * .26); g.lineTo(x1 + R * .16, hy - hh - R * .12); g.lineTo(x1, hy - hh); g.closePath();
        const tile = g.createLinearGradient(x0, hy - hh - R * .26, x1, hy - hh);
        tile.addColorStop(0, lighten(roof, .28)); tile.addColorStop(1, darken(roof, .22));
        g.fillStyle = tile; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .024); g.stroke();
      }
    } },
    // Brass dynamo coil & lightning spire on the right side.
    { x: ox + R * .58, y: oy + R * .34 * sq, draw: () => {
      const tx = ox + R * .54, ty = oy + R * .34 * sq;
      g.strokeStyle = '#5C4424'; g.lineWidth = Math.max(1.2, R * .034);
      g.beginPath(); g.moveTo(tx - R * .1, ty); g.lineTo(tx, ty - R * .56); g.lineTo(tx + R * .1, ty); g.stroke();
      for (const k of [.18, .3, .42]) {
        g.strokeStyle = '#D99E3C'; g.lineWidth = Math.max(1.2, R * .035);
        g.beginPath(); g.moveTo(tx - R * .1, ty - R * k); g.lineTo(tx + R * .1, ty - R * k); g.stroke();
      }
      g.beginPath(); g.arc(tx, ty - R * .6, R * .075, 0, Math.PI * 2);
      g.fillStyle = '#FFF09E'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(.9, R * .02); g.stroke();
    } },
  ];
}

/** 花园: formal botanical terrace with manicured hedges, radial paths around a central fountain, and a jade-glass conservatory pavilion. */
function garden(g: CanvasRenderingContext2D, ox: number, oy: number, R: number, sq: number, color: string): Building[] {
  const jade = mix(color, '#3C9E74', .45);
  return [
    // Formal trimmed hedge beds & radial stone paths around a fountain.
    { x: ox, y: oy - R * .2 * sq, draw: () => {
      // Radial footpaths.
      g.strokeStyle = '#E8DAB6'; g.lineWidth = Math.max(1.8, R * .09); g.lineCap = 'round';
      g.beginPath(); g.moveTo(ox - R * .68, oy + R * .1 * sq); g.lineTo(ox + R * .68, oy + R * .1 * sq);
      g.moveTo(ox, oy - R * .36 * sq); g.lineTo(ox, oy + R * .52 * sq); g.stroke();
      // Four symmetrical manicured hedge quadrants dotted with blooms.
      for (const [dx, dy, bloom] of [[-.38, -.1, '#F6A4B8'], [.38, -.1, '#F8DA6A'], [-.38, .3, '#C2A0EE'], [.38, .3, '#F48C7A']] as const) {
        const hx = ox + dx * R, hy = oy + dy * R * sq;
        g.beginPath(); g.ellipse(hx, hy, R * .22, R * .13 * sq, 0, 0, Math.PI * 2);
        g.fillStyle = '#387A42'; g.fill(); g.strokeStyle = '#1E4624'; g.lineWidth = Math.max(.9, R * .02); g.stroke();
        g.beginPath(); g.ellipse(hx - R * .03, hy - R * .02, R * .15, R * .08 * sq, 0, 0, Math.PI * 2);
        g.fillStyle = '#6AB85A'; g.fill();
        for (const [bx, by] of [[-.07, -.01], [.06, .02], [0, -.04]] as const) {
          g.beginPath(); g.arc(hx + bx * R, hy + by * R, Math.max(1.2, R * .032), 0, Math.PI * 2); g.fillStyle = bloom; g.fill();
        }
      }
    } },
    // Arched jade-glass botanical conservatory at the back.
    { x: ox, y: oy - R * .02 * sq, draw: () => {
      const cx = ox, cy = oy - R * .02 * sq, rw = R * .48, rh = R * .44;
      dab(g, cx + rw * .2, cy + R * .04, rw * 1.15, R * .16 * sq, '#140E08', .4);
      // Cream stone plinth wall.
      g.fillStyle = '#F2E6CA'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .022);
      g.fillRect(cx - rw, cy - rh * .38, rw * 2, rh * .38); g.strokeRect(cx - rw, cy - rh * .38, rw * 2, rh * .38);
      // Arched glass-and-iron roof dome.
      g.beginPath(); g.arc(cx, cy - rh * .38, rw * .96, Math.PI, 0); g.closePath();
      const glass = g.createRadialGradient(cx - rw * .35, cy - rh * 1.05, rw * .08, cx, cy - rh * .38, rw);
      glass.addColorStop(0, lighten(jade, .65)); glass.addColorStop(.55, lighten(jade, .22)); glass.addColorStop(1, darken(jade, .22));
      g.fillStyle = glass; g.fill(); g.strokeStyle = '#2A5644'; g.lineWidth = Math.max(1.1, R * .028); g.stroke();
      // Conservatory iron ribs.
      for (const k of [-.45, 0, .45]) {
        g.beginPath(); g.moveTo(cx + k * rw, cy - rh * .38); g.quadraticCurveTo(cx + k * rw * .7, cy - rh * 1.25, cx, cy - rh * 1.34);
        g.strokeStyle = alpha('#F6F0DC', .7); g.lineWidth = Math.max(.8, R * .018); g.stroke();
      }
      // Door arch.
      g.fillStyle = '#2B4C3C'; g.beginPath(); g.roundRect(cx - R * .09, cy - rh * .32, R * .18, rh * .32, [R * .09, R * .09, 0, 0]); g.fill();
    } },
    // Central stone fountain pool in the foreground courtyard.
    { x: ox, y: oy + R * .32 * sq, draw: () => {
      const fx = ox, fy = oy + R * .3 * sq, rx = R * .24, ry = R * .15 * sq;
      g.beginPath(); g.ellipse(fx, fy, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = '#DDD0B4'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .022); g.stroke();
      g.beginPath(); g.ellipse(fx, fy, rx * .76, ry * .72, 0, 0, Math.PI * 2);
      g.fillStyle = '#5DC4D4'; g.fill();
      g.strokeStyle = '#F2FDFF'; g.lineWidth = Math.max(1, R * .025);
      g.beginPath(); g.moveTo(fx, fy); g.lineTo(fx, fy - R * .16); g.stroke();
      g.beginPath(); g.arc(fx, fy - R * .16, R * .045, 0, Math.PI * 2); g.fillStyle = '#F2FDFF'; g.fill();
    } },
  ];
}

/** The painted district for a tile radius bucket R (device px). All 5 district kinds are painted. */
export function districtArt(kind: DistrictId, color: string, R: number, sq: number, memory: boolean): WorkArt {
  if (memory) return cache.get(`dis-ink|${kind}|${color}|${R}|${sq}`, () => inked(districtArt(kind, color, R, sq, false)));
  return cache.get(`dis|${kind}|${color}|${R}|${sq}`, () => {
    const w = R * 2.4, h = R * 2.4, ox = w / 2, oy = h * .62;
    const { canvas, context: g } = makeCanvas(w, h);
    if (kind === 'harborDistrict') {
      harbor(g, ox, oy, R, sq, color);
      return { canvas, ox, oy };
    }
    // Land districts sit on their own paved yard washed gently with the district colour.
    g.beginPath(); g.ellipse(ox, oy + R * .08 * sq, R * .86, R * .62 * sq, 0, 0, Math.PI * 2);
    const yard = g.createRadialGradient(ox - R * .2, oy - R * .1 * sq, R * .1, ox, oy, R * .86);
    yard.addColorStop(0, mix('#E4D3AE', color, .18)); yard.addColorStop(1, mix('#A88C62', color, .22));
    g.fillStyle = alpha(mix('#C9B58C', color, .2), .92); g.fill();
    g.fillStyle = yard; g.fill();
    g.strokeStyle = alpha(darken(color, .35), .55); g.lineWidth = Math.max(1, R * .03); g.stroke();
    const buildings = kind === 'researchDistrict' ? research(g, ox, oy, R, sq, color)
      : kind === 'gymDistrict' ? gym(g, ox, oy, R, sq, color)
      : kind === 'powerPlantDistrict' ? powerPlant(g, ox, oy, R, sq, color)
      : garden(g, ox, oy, R, sq, color);
    for (const item of buildings.sort((a, b) => a.y - b.y)) item.draw();
    return { canvas, ox, oy };
  });
}

/**
 * Phase 4 (G5, v28): 3-tier rampaging Pokémon nest painted directly on the ground.
 * Tier 1: mossy wild burrow; Tier 2: briar-wrapped twin-hollow lair; Tier 3: craggy glowing boss cavern.
 */
export function nestArt(tier: 1 | 2 | 3, R: number, sq: number): WorkArt {
  return cache.get(`nest|t${tier}|${R}|${sq}`, () => {
    const w = R * 2.4, h = R * 2.4, ox = w / 2, oy = h * .62;
    const { canvas, context: g } = makeCanvas(w, h);
    const scale = tier === 1 ? .74 : tier === 2 ? .92 : 1.08;
    // Scorched / churned earthen den clearing with faint crimson-violet wild aura.
    g.beginPath();
    g.ellipse(ox, oy + R * .1 * sq, R * .74 * scale, R * .5 * sq * scale, 0, 0, Math.PI * 2);
    const soil = g.createRadialGradient(ox, oy + R * .06 * sq, R * .08, ox, oy + R * .1 * sq, R * .76 * scale);
    soil.addColorStop(0, tier === 3 ? '#3A1C24' : tier === 2 ? '#4E2C26' : '#5E4632');
    soil.addColorStop(.68, tier === 3 ? '#6E323A' : '#7C5D40');
    soil.addColorStop(1, alpha('#5E4632', 0));
    g.fillStyle = soil; g.fill();

    if (tier >= 2) {
      // Wild miasma ring around mature nests.
      g.beginPath();
      g.ellipse(ox, oy + R * .08 * sq, R * .66 * scale, R * .44 * sq * scale, 0, 0, Math.PI * 2);
      g.strokeStyle = tier === 3 ? alpha('#D94B64', .68) : alpha('#C85448', .48);
      g.lineWidth = Math.max(1.5, R * (tier === 3 ? .06 : .04));
      g.stroke();
    }

    // Back rock / briar mound silhouette.
    const mw = R * .54 * scale, mh = R * (tier === 1 ? .34 : tier === 2 ? .48 : .64);
    dab(g, ox + R * .06, oy + R * .12 * sq, mw * 1.12, R * .18 * sq, '#160E0B', .46);
    g.beginPath();
    g.moveTo(ox - mw, oy + R * .1 * sq);
    if (tier === 3) {
      g.lineTo(ox - mw * .82, oy - mh * .72);
      g.lineTo(ox - mw * .38, oy - mh * 1.08);
      g.lineTo(ox - mw * .06, oy - mh * .86);
      g.lineTo(ox + mw * .26, oy - mh * 1.14);
      g.lineTo(ox + mw * .72, oy - mh * .68);
      g.lineTo(ox + mw, oy + R * .1 * sq);
    } else if (tier === 2) {
      g.quadraticCurveTo(ox - mw * .8, oy - mh * .92, ox - mw * .12, oy - mh * .95);
      g.quadraticCurveTo(ox + mw * .68, oy - mh * .9, ox + mw, oy + R * .1 * sq);
    } else {
      g.quadraticCurveTo(ox - mw * .55, oy - mh * 1.02, ox, oy - mh * .98);
      g.quadraticCurveTo(ox + mw * .6, oy - mh * .95, ox + mw, oy + R * .1 * sq);
    }
    g.closePath();
    const rock = g.createLinearGradient(ox - mw * .5, oy - mh, ox + mw * .5, oy + R * .1 * sq);
    rock.addColorStop(0, tier === 3 ? '#5E4B56' : tier === 2 ? '#786250' : '#8A7358');
    rock.addColorStop(1, tier === 3 ? '#2B1F28' : '#463529');
    g.fillStyle = rock; g.fill();
    g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.1, R * .028); g.lineJoin = 'round'; g.stroke();

    // Dark cavern mouth.
    const cw = mw * (tier === 3 ? .52 : .44), ch = mh * (tier === 3 ? .54 : .52);
    g.beginPath();
    g.arc(ox, oy + R * .08 * sq, cw, Math.PI, 0);
    g.lineTo(ox + cw, oy + R * .1 * sq);
    g.lineTo(ox - cw, oy + R * .1 * sq);
    g.closePath();
    g.fillStyle = '#180E12'; g.fill();
    g.strokeStyle = tier === 3 ? '#B4384E' : OUTLINE; g.lineWidth = Math.max(1, R * .024); g.stroke();

    // Tier-specific landmarks: twigs (T1), twisting briars + side den (T2), glowing eyes + violet crystals (T3).
    if (tier === 1) {
      g.strokeStyle = '#4B321E'; g.lineWidth = Math.max(1, R * .025); g.lineCap = 'round';
      for (const [x1, y1, x2, y2] of [[-.52, .12, -.28, -.06], [.32, -.04, .54, .1], [-.18, -.26, .16, -.3]] as const) {
        g.beginPath(); g.moveTo(ox + x1 * R, oy + y1 * R * sq); g.lineTo(ox + x2 * R, oy + y2 * R * sq); g.stroke();
      }
    } else if (tier === 2) {
      g.strokeStyle = '#3B2028'; g.lineWidth = Math.max(1.3, R * .032); g.lineCap = 'round';
      for (const side of [-1, 1]) {
        g.beginPath();
        g.moveTo(ox + side * mw * .95, oy + R * .16 * sq);
        g.bezierCurveTo(ox + side * mw * .65, oy - mh * .3, ox + side * mw * .9, oy - mh * .72, ox + side * mw * .35, oy - mh * .94);
        g.stroke();
      }
      // Small crimson thorn buds
      g.fillStyle = '#D9534F';
      for (const [bx, by] of [[-.58, -.12], [.55, -.16], [-.28, -.42], [.34, -.38]] as const) {
        g.beginPath(); g.arc(ox + bx * R, oy + by * R, Math.max(1.4, R * .04), 0, Math.PI * 2); g.fill();
      }
    } else {
      // Glowing eyes deep inside the Tier 3 boss cavern
      const ey = oy - ch * .32;
      g.fillStyle = '#FF5A52';
      g.beginPath(); g.ellipse(ox - cw * .32, ey, Math.max(1.8, R * .055), Math.max(1.2, R * .035), .2, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.ellipse(ox + cw * .32, ey, Math.max(1.8, R * .055), Math.max(1.2, R * .035), -.2, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#FFF3B0';
      g.beginPath(); g.arc(ox - cw * .3, ey, Math.max(1, R * .022), 0, Math.PI * 2); g.fill();
      g.beginPath(); g.arc(ox + cw * .3, ey, Math.max(1, R * .022), 0, Math.PI * 2); g.fill();
      // Jagged crimson-violet energy shards flanking the cavern
      g.fillStyle = '#C94468'; g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, R * .022);
      for (const [sx, sh] of [[-.58, .38], [.56, .42], [0, .52]] as const) {
        const bx = ox + sx * R, by = oy - mh * (sx === 0 ? .88 : .1);
        g.beginPath(); g.moveTo(bx - R * .07, by); g.lineTo(bx, by - sh * R); g.lineTo(bx + R * .07, by); g.closePath();
        g.fill(); g.stroke();
      }
    }
    return { canvas, ox, oy };
  });
}

