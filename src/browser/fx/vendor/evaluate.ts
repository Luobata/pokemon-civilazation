import { clamp01, ease, lerp } from "./easing.ts";
import { hash, rand } from "./hash.ts";
import {
  DEFAULT_PALETTES,
  materialOf,
  paletteOf,
  particleOf,
  pickFamily,
  resolveRecipe,
} from "./resolve.ts";
import {
  FX_SCHEMA_VERSION,
  type AnchorPoint,
  type FxBlendMode,
  type FxDrawItem,
  type FxDrawList,
  type FxEvalContext,
  type FxLayerSpec,
  type FxOutcomeEvent,
  type MaterialSpec,
  type MergedVfxBundle,
  type PaletteTuple,
  type ParticleKind,
  type Point2D,
  type ProjectileFamily,
} from "./types.ts";

const STAR_FX: Record<number, number> = { 1: 1, 2: 1.12, 3: 1.38 };

function subMatches(on: string | string[], sub: string): boolean {
  return Array.isArray(on) ? on.includes(sub) : on === sub || on === "*";
}

function rotatePoint(
  cx: number,
  cy: number,
  lx: number,
  ly: number,
  rot: number,
): Point2D {
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return [cx + lx * c - ly * s, cy + lx * s + ly * c];
}

function emitGlow(
  out: FxDrawItem[],
  x: number,
  y: number,
  radius: number,
  color: string,
  alpha: number,
  layer: number,
  opts?: { radiusY?: number; falloff?: "soft" | "linear"; blend?: FxBlendMode },
): void {
  const a = clamp01(alpha);
  if (radius <= 0 || a <= 0.005) return;
  const item: FxDrawItem = {
    kind: "glow",
    x,
    y,
    radius,
    color,
    alpha: a,
    falloff: opts?.falloff ?? "soft",
    blend: opts?.blend ?? "add",
    layer,
  };
  if (opts?.radiusY !== undefined) item.radiusY = opts.radiusY;
  out.push(item);
}

/** Expand one particle into one or two fixed geometric draw primitives. */
function emitParticle(
  out: FxDrawItem[],
  kind: ParticleKind,
  x: number,
  y: number,
  size: number,
  color: string,
  alpha: number,
  rot: number,
  layer: number,
): void {
  const a = clamp01(alpha);
  if (a <= 0.01 || size <= 0) return;

  switch (kind) {
    case "ember":
    case "flame":
    case "mote":
    case "spark":
      out.push({
        kind: "rect",
        x: x - size / 2,
        y: y - size / 2,
        width: size,
        height: size,
        fill: { color, alpha: a },
        blend: "add",
        layer,
      });
      return;
    case "droplet":
      out.push({
        kind: "ellipse",
        x,
        y,
        rx: size * 0.6,
        ry: size * 0.6,
        fill: { color, alpha: a },
        blend: "normal",
        layer,
      });
      return;
    case "bubble":
      out.push({
        kind: "ellipse",
        x,
        y,
        rx: size * 0.6,
        ry: size * 0.6,
        stroke: { color, alpha: a, width: 1.5 },
        blend: "normal",
        layer,
      });
      return;
    case "arc": {
      const pts: Point2D[] = [[x, y]];
      let px = x;
      let py = y;
      for (let i = 0; i < 4; i++) {
        px += (Math.cos(rot + i * 1.7) * size) / 3;
        py += (Math.sin(rot + i * 2.3) * size) / 3;
        pts.push([px, py]);
      }
      out.push({
        kind: "polyline",
        points: pts,
        stroke: { color, alpha: a, width: 2 },
        blend: "add",
        layer,
      });
      return;
    }
    case "leaf":
      out.push({
        kind: "ellipse",
        x,
        y,
        rx: size,
        ry: size * 0.45,
        rotation: rot,
        fill: { color, alpha: a },
        blend: "normal",
        layer,
      });
      return;
    case "shard":
      out.push({
        kind: "polygon",
        points: [
          rotatePoint(x, y, -size * 0.3, 0, rot),
          rotatePoint(x, y, 0, -size, rot),
          rotatePoint(x, y, size * 0.3, 0, rot),
          rotatePoint(x, y, 0, size * 0.4, rot),
        ],
        fill: { color, alpha: a },
        blend: "normal",
        layer,
      });
      return;
    case "slash":
      out.push({
        kind: "polygon",
        points: [
          rotatePoint(x, y, -size, -1, rot),
          rotatePoint(x, y, size, -2, rot),
          rotatePoint(x, y, size * 0.6, 2, rot),
          rotatePoint(x, y, -size, 1, rot),
        ],
        fill: { color, alpha: a },
        blend: "normal",
        layer,
      });
      return;
    case "debris":
      out.push({
        kind: "polygon",
        points: [
          rotatePoint(x, y, -size / 2, -size / 3, rot),
          rotatePoint(x, y, size / 2, -size / 2, rot),
          rotatePoint(x, y, size / 3, size / 2, rot),
          rotatePoint(x, y, -size / 2, size / 3, rot),
        ],
        fill: { color, alpha: a },
        blend: "normal",
        layer,
      });
      return;
    case "wisp":
      out.push({
        kind: "ellipse",
        x,
        y,
        rx: size,
        ry: size * 1.2,
        fill: { color, alpha: a },
        blend: "add",
        layer,
      });
      return;
    case "gust":
      out.push({
        kind: "arc",
        x,
        y,
        rx: size,
        ry: size,
        startAngle: rot,
        endAngle: rot + 2.2,
        stroke: { color, alpha: a, width: 2 },
        blend: "normal",
        layer,
      });
      return;
    case "ring":
    case "impact_ring":
      out.push({
        kind: "ellipse",
        x,
        y,
        rx: size,
        ry: size * 0.55,
        stroke: { color, alpha: a, width: 2.5 },
        blend: "normal",
        layer,
      });
      return;
    case "dust":
      out.push({
        kind: "ellipse",
        x,
        y,
        rx: size,
        ry: size,
        fill: { color, alpha: a },
        blend: "normal",
        layer,
      });
      return;
    case "sparkle":
    default:
      out.push({
        kind: "polygon",
        points: [
          [x, y - size * 1.6],
          [x + size * 0.4, y],
          [x, y + size * 1.6],
          [x - size * 0.4, y],
        ],
        fill: { color, alpha: a },
        blend: "add",
        layer,
      });
      out.push({
        kind: "polygon",
        points: [
          [x - size * 1.6, y],
          [x, y + size * 0.4],
          [x + size * 1.6, y],
          [x, y - size * 0.4],
        ],
        fill: { color, alpha: a },
        blend: "add",
        layer,
      });
  }
}

interface BurstInput {
  x: number;
  y: number;
  k: number;
  raw?: number;
  seed: number;
  dir: number;
  pal: PaletteTuple;
  material?: Partial<MaterialSpec>;
  layer: number;
}

interface BurstOpts {
  life?: number;
  cone?: number;
  gravity?: number;
  scale?: number;
  alpha?: number;
}

/** Deterministic closed-form particle burst matching PokeTactics `burst()`. */
function emitBurst(
  out: FxDrawItem[],
  it: BurstInput,
  kind: ParticleKind,
  count: number,
  radius: number,
  opts: BurstOpts = {},
): void {
  const mat = it.material || {};
  const life = opts.life || 1;
  for (let i = 0; i < count; i++) {
    const r1 = rand(it.seed, i, 1);
    const r2 = rand(it.seed, i, 2);
    const r3 = rand(it.seed, i, 3);
    const ang =
      opts.cone != null ? it.dir + (r1 - 0.5) * opts.cone : r1 * Math.PI * 2;
    const sp = radius * (0.45 + 0.75 * r2);
    const k = clamp01(((it.raw ?? it.k) / life) * (0.7 + 0.5 * r3));
    const d = sp * ease("easeOutCubic", k);
    const g = (mat.gravity || opts.gravity || 0) * 0.0006 * radius * k * k * 60;
    const x = it.x + Math.cos(ang) * d;
    const y = it.y + Math.sin(ang) * d * 0.75 + g;
    const baseSize = mat.size ? lerp(mat.size[0], mat.size[1], r3) : 3;
    const size = baseSize * (opts.scale || 1);
    emitParticle(
      out,
      kind,
      x,
      y,
      size * (1 - 0.4 * k),
      it.pal[r2 < 0.5 ? 1 : 2],
      (1 - k) * (opts.alpha || 1),
      ang + k * 4 * (r3 - 0.5),
      it.layer,
    );
  }
}

function hexPoints(x: number, y: number, r: number): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i < 6; i++) {
    const ang = Math.PI / 6 + (i * Math.PI) / 3;
    pts.push([x + Math.cos(ang) * r, y + Math.sin(ang) * r]);
  }
  return pts;
}

/** Sample a dashed quadratic curve into polyline dashes for backend-agnostic rendering. */
function emitDashedQuadCurve(
  out: FxDrawItem[],
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  dashOn: number,
  dashOff: number,
  dashOffset: number,
  stroke: { color: string; alpha: number; width: number },
  blend: FxBlendMode,
  layer: number,
): void {
  const steps = 48;
  const samples: Array<{ x: number; y: number; dist: number }> = [];
  let total = 0;
  let prevX = x0;
  let prevY = y0;
  for (let i = 0; i <= steps; i++) {
    const q = i / steps;
    const iq = 1 - q;
    const x = iq * iq * x0 + 2 * iq * q * cx + q * q * x1;
    const y = iq * iq * y0 + 2 * iq * q * cy + q * q * y1;
    if (i > 0) total += Math.hypot(x - prevX, y - prevY);
    samples.push({ x, y, dist: total });
    prevX = x;
    prevY = y;
  }
  if (total <= 1e-3) return;

  const pointAt = (d: number): Point2D => {
    const target = Math.max(0, Math.min(total, d));
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1]!;
      const b = samples[i]!;
      if (target <= b.dist || i === samples.length - 1) {
        const span = Math.max(1e-6, b.dist - a.dist);
        const f = (target - a.dist) / span;
        return [lerp(a.x, b.x, f), lerp(a.y, b.y, f)];
      }
    }
    return [x1, y1];
  };

  const period = dashOn + dashOff;
  const phase = ((dashOffset % period) + period) % period;
  let cursor = -phase;
  while (cursor < total) {
    const segStart = Math.max(0, cursor);
    const segEnd = Math.min(total, cursor + dashOn);
    if (segEnd - segStart > 0.5) {
      const subSteps = Math.max(2, Math.ceil((segEnd - segStart) / 4));
      const pts: Point2D[] = [];
      for (let j = 0; j <= subSteps; j++) {
        pts.push(pointAt(lerp(segStart, segEnd, j / subSteps)));
      }
      out.push({ kind: "polyline", points: pts, stroke, blend, layer });
    }
    cursor += period;
  }
}

interface FxShapePayload {
  shape: string;
  x: number;
  y: number;
  fy?: number;
  bx?: number;
  by?: number;
  size: number;
  k: number;
  raw: number;
  pal: PaletteTuple;
  seed: number;
  count: number;
  dir: number;
  particle: ParticleKind;
  material?: MaterialSpec;
  alpha?: number;
  grow?: number;
  frame?: number;
  layer: number;
}

function emitDecal(out: FxDrawItem[], it: FxShapePayload): void {
  const pal = it.pal;
  const grow = it.grow ?? 1;
  const S = it.size * grow;
  const a = clamp01(it.alpha ?? 1);
  if (a <= 0.01) return;

  switch (it.shape) {
    case "spikes": {
      const n = it.count || 6;
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: it.size * 0.9,
        ry: it.size * 0.3,
        fill: { color: "#14100a", alpha: 0.35 * a },
        blend: "normal",
        layer: it.layer,
      });
      for (let i = 0; i < n; i++) {
        const ox = (rand(it.seed, i) - 0.5) * it.size * 1.4;
        const oy = (rand(it.seed, i, 2) - 0.5) * it.size * 0.35;
        const h = S * (0.35 + 0.35 * rand(it.seed, i, 3));
        const w = h * 0.4;
        out.push({
          kind: "polygon",
          points: [
            [it.x + ox - w, it.y + oy],
            [it.x + ox, it.y + oy - h],
            [it.x + ox + w, it.y + oy],
          ],
          fill: { color: pal[3], alpha: a },
          blend: "normal",
          layer: it.layer,
        });
        out.push({
          kind: "polygon",
          points: [
            [it.x + ox - w * 0.2, it.y + oy - h * 0.2],
            [it.x + ox, it.y + oy - h],
            [it.x + ox + w * 0.5, it.y + oy - h * 0.1],
          ],
          fill: { color: pal[1], alpha: a },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "vines": {
      for (let i = 0; i < 5; i++) {
        const ang = (i / 5) * Math.PI * 2 + rand(it.seed, i);
        out.push({
          kind: "quadCurve",
          x0: it.x + Math.cos(ang) * S,
          y0: it.y + Math.sin(ang) * S * 0.35,
          cx: it.x + Math.cos(ang + 0.8) * S * 0.6,
          cy: it.y - S * 0.5,
          x1: it.x + Math.cos(ang + 1.6) * S * 0.3,
          y1: it.y + Math.sin(ang + 1.6) * S * 0.12,
          stroke: { color: pal[2], alpha: a, width: 3 },
          blend: "normal",
          layer: it.layer,
        });
        out.push({
          kind: "ellipse",
          x: it.x + Math.cos(ang + 0.8) * S * 0.6,
          y: it.y - S * 0.45,
          rx: 4,
          ry: 2,
          rotation: ang,
          fill: { color: pal[1], alpha: a },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "puddle":
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * 0.9,
        ry: S * 0.32,
        fill: { color: pal[2], alpha: 0.55 * a },
        stroke: { color: pal[1], alpha: 0.7 * a, width: 2 },
        blend: "normal",
        layer: it.layer,
      });
      return;
    case "scorch":
      emitGlow(out, it.x, it.y, S, pal[3], 0.6 * a, it.layer, {
        radiusY: S * 0.35,
        falloff: "linear",
        blend: "normal",
      });
      return;
    case "crack": {
      for (let i = 0; i < 6; i++) {
        let ang = rand(it.seed, i) * Math.PI * 2;
        let x = it.x;
        let y = it.y;
        const pts: Point2D[] = [[x, y]];
        for (let j = 1; j <= 3; j++) {
          ang += rand(it.seed, i, j) - 0.5;
          x += Math.cos(ang) * S * 0.3;
          y += Math.sin(ang) * S * 0.12;
          pts.push([x, y]);
        }
        out.push({
          kind: "polyline",
          points: pts,
          stroke: { color: pal[3], alpha: 0.9 * a, width: 2.5 },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "shockwave": {
      const k = it.k;
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * (0.2 + k),
        ry: S * (0.2 + k) * 0.32,
        stroke: {
          color: pal[1],
          alpha: clamp01((1 - k) * 0.95 * a),
          width: 6 * (1 - k) + 2,
        },
        blend: "normal",
        layer: it.layer,
      });
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * (0.1 + k * 0.7),
        ry: S * (0.1 + k * 0.7) * 0.32,
        stroke: {
          color: pal[0],
          alpha: clamp01((1 - k) * 0.6 * a),
          width: 2,
        },
        blend: "normal",
        layer: it.layer,
      });
      return;
    }
    case "ring_decal":
    default:
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * 0.8,
        ry: S * 0.28,
        fill: { color: pal[2], alpha: 0.15 * a },
        stroke: { color: pal[1], alpha: 0.75 * a, width: 2.5 },
        blend: "normal",
        layer: it.layer,
      });
  }
}

function emitFork(out: FxDrawItem[], it: FxShapePayload): void {
  const pal = it.pal;
  const k = it.k;
  const reach = clamp01(k * 2.5);
  const alpha = clamp01(1 - Math.max(0, (k - 0.45) / 0.55));
  const roll = Math.floor((it.frame || 0) / 2);
  const tx = it.bx ?? it.x;
  const ty = it.by ?? it.y;
  const bx = lerp(it.x, tx, reach);
  const by = lerp(it.y, ty, reach);

  const bolt = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    segs: number,
    jag: number,
    salt: number,
  ): Point2D[] => {
    const pts: Point2D[] = [[x0, y0]];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    for (let i = 1; i < segs; i++) {
      const q = i / segs;
      const j = (rand(it.seed, salt, i, roll) - 0.5) * jag;
      pts.push([x0 + dx * q + nx * j, y0 + dy * q + ny * j]);
    }
    pts.push([x1, y1]);
    return pts;
  };

  const main = bolt(it.x, it.y, bx, by, 9, 26, 0);
  const strokeBolt = (pts: Point2D[], w: number): void => {
    const passes: Array<[number, string, number]> = [
      [w * 3, pal[2], 0.35],
      [w, pal[1], 0.95],
      [Math.max(1, w * 0.4), "#ffffff", 1],
    ];
    for (const [ww, c, al] of passes) {
      out.push({
        kind: "polyline",
        points: pts,
        stroke: {
          color: c,
          alpha: clamp01(al * alpha),
          width: ww,
          cap: "round",
          join: "round",
        },
        blend: "add",
        layer: it.layer,
      });
    }
  };

  strokeBolt(main, 3);
  for (const [fromIdx, salt] of [
    [3, 1],
    [6, 2],
  ] as const) {
    if (main.length <= fromIdx) continue;
    const [x0, y0] = main[fromIdx]!;
    const ang = Math.atan2(by - it.y, bx - it.x) + (salt === 1 ? 0.7 : -0.6);
    const L = Math.hypot(bx - it.x, by - it.y) * 0.3;
    strokeBolt(
      bolt(x0, y0, x0 + Math.cos(ang) * L, y0 + Math.sin(ang) * L, 4, 14, salt + 2),
      1.6,
    );
  }

  if (reach >= 1) {
    emitGlow(out, tx, ty, it.size * 0.8, pal[1], alpha * 0.8, it.layer);
  }
}

function emitFxShape(out: FxDrawItem[], it: FxShapePayload): void {
  const { pal, k } = it;
  const S = it.size;

  switch (it.shape) {
    case "converge":
    case "spiral":
    case "sparks": {
      for (let i = 0; i < it.count; i++) {
        const a0 =
          rand(it.seed, i) * Math.PI * 2 + (it.shape === "spiral" ? k * 4 : 0);
        const r = S * (1 - k) * (0.6 + 0.6 * rand(it.seed, i, 7)) + 4;
        emitParticle(
          out,
          it.particle || "sparkle",
          it.x + Math.cos(a0) * r,
          it.y + Math.sin(a0) * r * 0.7,
          3 + 2 * k,
          pal[i % 2 ? 1 : 2],
          0.4 + 0.6 * k,
          a0,
          it.layer,
        );
      }
      emitGlow(out, it.x, it.y, S * 0.35 * k + 4, pal[0], 0.3 + 0.5 * k, it.layer);
      return;
    }
    case "glow":
      emitGlow(out, it.x, it.y, S * (0.4 + 0.4 * k), pal[1], 0.2 + 0.5 * k, it.layer);
      return;
    case "ring":
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * (0.3 + k),
        ry: S * (0.3 + k) * 0.55,
        stroke: { color: pal[1], alpha: clamp01(1 - k), width: 3 + 3 * (1 - k) },
        blend: "normal",
        layer: it.layer,
      });
      return;
    case "burst":
      emitGlow(out, it.x, it.y, S * (0.3 + 0.5 * k), pal[0], 0.9 * (1 - k), it.layer);
      emitBurst(out, it, it.particle || "sparkle", it.count, S * 1.3);
      return;
    case "flash":
      emitGlow(
        out,
        it.x,
        it.y,
        S * (0.6 + 0.8 * k),
        "#ffffff",
        0.95 * (1 - k),
        it.layer,
      );
      return;
    case "slash_arc": {
      const sweep = Math.PI * 0.9;
      const r = S * 0.62;
      const a0 =
        (it.dir || 0) - Math.PI / 2 - sweep / 2 + (rand(it.seed) - 0.5) * 0.8;
      const head = a0 + sweep * clamp01(k * 1.6);
      const tail = a0 + sweep * clamp01((k - 0.25) * 1.6);
      const startAngle = Math.max(a0, tail);
      const endAngle = Math.max(a0 + 0.01, head);
      const passes: Array<[number, string, number]> = [
        [10, pal[2], 0.55],
        [5, pal[1], 0.9],
        [2, pal[0], 1],
      ];
      for (const [wdt, col, al] of passes) {
        out.push({
          kind: "arc",
          x: it.x,
          y: it.y,
          rx: r,
          ry: r * 0.7,
          startAngle,
          endAngle,
          stroke: {
            color: col,
            alpha: clamp01(al * (1 - k * 0.7)),
            width: wdt,
            cap: "round",
          },
          blend: "add",
          layer: it.layer,
        });
      }
      return;
    }
    case "cross": {
      const L = S * (0.4 + 0.5 * k);
      for (const ang of [0.6, -0.6]) {
        out.push({
          kind: "polyline",
          points: [
            [it.x - Math.cos(ang) * L, it.y - Math.sin(ang) * L],
            [it.x + Math.cos(ang) * L, it.y + Math.sin(ang) * L],
          ],
          stroke: {
            color: pal[1],
            alpha: clamp01(1 - k),
            width: 6 * (1 - k) + 1,
            cap: "round",
          },
          blend: "add",
          layer: it.layer,
        });
      }
      return;
    }
    case "shards":
    case "splash":
    case "petals": {
      const kind: ParticleKind =
        it.shape === "shards"
          ? "debris"
          : it.shape === "splash"
            ? it.particle || "droplet"
            : "leaf";
      emitBurst(out, it, kind, it.count, S * 1.4, { gravity: 300 });
      return;
    }
    case "dust":
      emitBurst(out, { ...it, raw: it.k }, "dust", it.count, S, { alpha: 0.5 });
      return;
    case "streak": {
      const ux = Math.cos(it.dir);
      const uy = Math.sin(it.dir);
      for (let i = 0; i < 3; i++) {
        const off = (i - 1) * 7;
        const q = clamp01(k * 1.4 - i * 0.1);
        const x0 = it.x - ux * S * (0.6 - q * 0.4) - uy * off;
        const y0 = it.y - uy * S * (0.6 - q * 0.4) + ux * off;
        out.push({
          kind: "polyline",
          points: [
            [x0, y0],
            [x0 + ux * S * 0.9, y0 + uy * S * 0.9],
          ],
          stroke: {
            color: pal[i === 1 ? 0 : 1],
            alpha: clamp01((1 - q) * 0.85),
            width: i === 1 ? 3 : 2,
            cap: "round",
          },
          blend: "add",
          layer: it.layer,
        });
      }
      return;
    }
    case "ribbon": {
      const tx = it.bx ?? it.x + Math.cos(it.dir) * S;
      const ty = it.by ?? it.y + Math.sin(it.dir) * S;
      const mx = (it.x + tx) / 2;
      const my = Math.min(it.y, ty) - S * 0.4;
      out.push({
        kind: "quadCurve",
        x0: it.x,
        y0: it.y,
        cx: mx,
        cy: my,
        x1: lerp(it.x, tx, clamp01(k * 1.6)),
        y1: lerp(it.y, ty, clamp01(k * 1.6)),
        stroke: {
          color: pal[1],
          alpha: clamp01(1 - k),
          width: 4 * (1 - k * 0.5),
          cap: "round",
        },
        blend: "add",
        layer: it.layer,
      });
      return;
    }
    case "heal_plus":
    case "sparkle_up": {
      for (let i = 0; i < it.count; i++) {
        const r1 = rand(it.seed, i);
        const r2 = rand(it.seed, i, 3);
        const kk = clamp01(k * 1.2 - r2 * 0.3);
        const x = it.x + (r1 - 0.5) * S * 1.2;
        const y = it.y + S * 0.4 - kk * S * 1.3;
        if (it.shape === "heal_plus") {
          const z = 4 + 3 * r2;
          const a = clamp01(1 - kk);
          if (a > 0.01) {
            out.push({
              kind: "rect",
              x: x - z,
              y: y - z / 3,
              width: z * 2,
              height: z / 1.5,
              fill: { color: pal[2], alpha: a },
              blend: "normal",
              layer: it.layer,
            });
            out.push({
              kind: "rect",
              x: x - z / 3,
              y: y - z,
              width: z / 1.5,
              height: z * 2,
              fill: { color: pal[2], alpha: a },
              blend: "normal",
              layer: it.layer,
            });
          }
        } else {
          emitParticle(out, "sparkle", x, y, 3, pal[1], 1 - kk, 0, it.layer);
        }
      }
      return;
    }
    case "ring_rise": {
      for (let i = 0; i < 2; i++) {
        const kk = (k + i * 0.5) % 1;
        out.push({
          kind: "ellipse",
          x: it.x,
          y: (it.fy ?? it.y) - kk * S * 1.4,
          rx: S * 0.55,
          ry: S * 0.18,
          stroke: {
            color: pal[1],
            alpha: clamp01((1 - kk) * 0.9),
            width: 2.5,
          },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "shield_dome": {
      const a = clamp01(
        (it.alpha ?? 1) *
          (k < 0.15 ? k / 0.15 : 1 - Math.max(0, (k - 0.6) / 0.4)),
      );
      const y = it.fy ?? it.y;
      const cy = y - S * 0.5;
      const rx = S * 0.75;
      const ryTop = S * 0.85;
      const ryBot = S * 0.2;
      const domePts: Point2D[] = [];
      const segs = 24;
      for (let i = 0; i <= segs; i++) {
        const ang = Math.PI + (i / segs) * Math.PI;
        domePts.push([it.x + Math.cos(ang) * rx, cy + Math.sin(ang) * ryTop]);
      }
      for (let i = 1; i < segs; i++) {
        const ang = (i / segs) * Math.PI;
        domePts.push([it.x + Math.cos(ang) * rx, cy + Math.sin(ang) * ryBot]);
      }
      out.push({
        kind: "polygon",
        points: domePts,
        fill: { color: pal[2], alpha: a * 0.18 },
        stroke: { color: pal[1], alpha: a, width: 2.5 },
        blend: "normal",
        layer: it.layer,
      });
      for (let i = 0; i < 6; i++) {
        const ang = Math.PI + ((i + 0.5) / 6) * Math.PI;
        out.push({
          kind: "polyline",
          points: [
            [it.x, cy - ryTop],
            [it.x + Math.cos(ang) * rx, cy + Math.sin(ang) * ryTop],
          ],
          stroke: { color: pal[0], alpha: a * 0.35, width: 1 },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "fork":
      emitFork(out, it);
      return;
    case "stream": {
      const bx = it.bx ?? it.x;
      const by = it.by ?? it.y;
      const n = it.count || 12;
      const bow = Math.min(60, Math.hypot(bx - it.x, by - it.y) * 0.25);
      for (let i = 0; i < n; i++) {
        const q = k * 1.6 - (i / n) * 0.7;
        if (q < 0 || q > 1) continue;
        const wob = Math.sin(i * 2.3 + q * 6) * 8 * (1 - q);
        const x = lerp(it.x, bx, q);
        const y = lerp(it.y, by, q) - Math.sin(Math.PI * q) * bow + wob;
        emitGlow(out, x, y, 7 + 3 * (1 - q), pal[1], 0.45, it.layer);
        emitParticle(
          out,
          i % 3 ? "mote" : it.particle || "sparkle",
          x,
          y,
          4 + 3 * (1 - q),
          pal[i % 2 ? 2 : 1],
          0.95 * (1 - Math.abs(q - 0.5) * 0.5),
          q * 6,
          it.layer,
        );
      }
      emitGlow(
        out,
        bx,
        by,
        it.size * 0.6 * clamp01(k * 2),
        pal[1],
        0.5 * (1 - k),
        it.layer,
      );
      return;
    }
    case "tether": {
      const bx = it.bx ?? it.x;
      const by = it.by ?? it.y;
      const alpha = clamp01(1 - k);
      emitDashedQuadCurve(
        out,
        it.x,
        it.y,
        (it.x + bx) / 2,
        Math.min(it.y, by) - 30,
        bx,
        by,
        8,
        6,
        -k * 60,
        { color: pal[1], alpha, width: 3 },
        "add",
        it.layer,
      );
      return;
    }
    case "hop_arc": {
      const bx = it.bx ?? it.x;
      const by = it.by ?? it.y;
      const reach = clamp01(k * 1.8);
      const mx = (it.x + bx) / 2;
      const my = Math.min(it.y, by) - 46;
      const pts: Point2D[] = [];
      for (let i = 0; i <= 12; i++) {
        const q = (i / 12) * reach;
        const iq = 1 - q;
        pts.push([
          iq * iq * it.x + 2 * iq * q * mx + q * q * bx,
          iq * iq * it.y + 2 * iq * q * my + q * q * by,
        ]);
      }
      out.push({
        kind: "polyline",
        points: pts,
        stroke: {
          color: pal[1],
          alpha: clamp01(1 - k * 0.8),
          width: 3,
          cap: "round",
        },
        blend: "add",
        layer: it.layer,
      });
      return;
    }
    case "hex_dome": {
      const a = clamp01(
        (it.alpha ?? 1) *
          (k < 0.12 ? k / 0.12 : 1 - Math.max(0, (k - 0.65) / 0.35)),
      );
      const R =
        S * 0.95 * (k < 0.12 ? 0.6 + 0.4 * ease("easeOutBack", k / 0.12) : 1);
      const cy = (it.fy ?? it.y) - R * 0.95;
      for (let ring = 0; ring < 3; ring++) {
        for (let i = 0; i < 6 + ring * 2; i++) {
          const ang = Math.PI + ((i + 0.5) / (6 + ring * 2)) * Math.PI;
          const rr = R * (0.45 + ring * 0.28);
          const hx = it.x + Math.cos(ang) * rr;
          const hy = cy + Math.sin(ang) * rr * 0.95 + R * 0.35;
          const lit = (Math.sin(it.raw * 9 + i + ring * 2) + 1) / 2;
          out.push({
            kind: "polygon",
            points: hexPoints(hx, hy, R * 0.17),
            fill: { color: pal[2], alpha: clamp01(a * (0.1 + 0.18 * lit)) },
            stroke: { color: pal[0], alpha: clamp01(a * 0.85), width: 1.5 },
            blend: "add",
            layer: it.layer,
          });
        }
      }
      out.push({
        kind: "ellipse",
        x: it.x,
        y: cy + R * 0.35,
        rx: R * 1.05,
        ry: R * 0.3,
        stroke: { color: pal[1], alpha: a, width: 2.5 },
        blend: "add",
        layer: it.layer,
      });
      return;
    }
    case "thorn_shell": {
      const a = clamp01(
        (it.alpha ?? 1) * (1 - Math.max(0, (k - 0.6) / 0.4)),
      );
      const R = S * 0.6;
      const cy = (it.fy ?? it.y) - S * 0.45;
      const grow = ease("easeOutBack", clamp01(k * 3));
      for (let i = 0; i < 12; i++) {
        const ang = (i / 12) * Math.PI * 2 + it.raw * 1.5;
        const x0 = it.x + Math.cos(ang) * R;
        const y0 = cy + Math.sin(ang) * R * 0.75;
        const x1 = it.x + Math.cos(ang) * (R + 14 * grow);
        const y1 = cy + Math.sin(ang) * (R + 14 * grow) * 0.75;
        out.push({
          kind: "polygon",
          points: [
            [x0 + Math.cos(ang + 1.57) * 4, y0 + Math.sin(ang + 1.57) * 3],
            [x1, y1],
            [x0 - Math.cos(ang + 1.57) * 4, y0 - Math.sin(ang + 1.57) * 3],
          ],
          fill: { color: pal[2], alpha: a },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "cross_glyph": {
      const kk = ease("easeOutBack", clamp01(k * 2.5));
      const a = clamp01(1 - Math.max(0, (k - 0.55) / 0.45));
      const z = Math.max(0, S * 0.32 * kk);
      const y = it.y - k * S * 0.6;
      if (z > 0.1 && a > 0.01) {
        out.push({
          kind: "rect",
          x: it.x - z,
          y: y - z / 3,
          width: z * 2,
          height: z / 1.5,
          fill: { color: pal[2], alpha: a },
          stroke: { color: pal[0], alpha: a, width: 2 },
          blend: "normal",
          layer: it.layer,
        });
        out.push({
          kind: "rect",
          x: it.x - z / 3,
          y: y - z,
          width: z / 1.5,
          height: z * 2,
          fill: { color: pal[2], alpha: a },
          stroke: { color: pal[0], alpha: a, width: 2 },
          blend: "normal",
          layer: it.layer,
        });
      }
      emitGlow(out, it.x, y, z * 2.2, pal[1], 0.5 * a, it.layer);
      return;
    }
    case "motes_rise": {
      const n = it.count || 10;
      for (let i = 0; i < n; i++) {
        const r1 = rand(it.seed, i);
        const r2 = rand(it.seed, i, 4);
        const kk = clamp01(k * 1.3 - r2 * 0.3);
        const x = it.x + Math.sin(r1 * 6 + kk * 5) * S * 0.45;
        const y = (it.fy ?? it.y + S * 0.5) - kk * S * 1.6;
        emitGlow(out, x, y, 8, pal[1], (1 - kk) * 0.5, it.layer);
        emitParticle(
          out,
          "mote",
          x,
          y,
          4 + 2 * r2,
          pal[i % 2 ? 1 : 0],
          1 - kk,
          0,
          it.layer,
        );
      }
      return;
    }
    case "cleanse_spiral": {
      for (let i = 0; i < 14; i++) {
        const q = clamp01(k * 1.4 - (i / 14) * 0.4);
        const ang = q * 9 + i * 0.45;
        const r = S * 0.55 * (1 - q * 0.5);
        emitParticle(
          out,
          "sparkle",
          it.x + Math.cos(ang) * r,
          (it.fy ?? it.y) - q * S * 1.5 + Math.sin(ang) * r * 0.3,
          2.5,
          pal[0],
          1 - q,
          0,
          it.layer,
        );
      }
      for (let i = 0; i < 6; i++) {
        const q = clamp01(k * 1.5 - 0.2);
        const ang = rand(it.seed, i) * Math.PI * 2;
        emitParticle(
          out,
          "dust",
          it.x + Math.cos(ang) * S * 0.3 * (1 + q),
          it.y + Math.sin(ang) * S * 0.2 + q * q * 30,
          2.5,
          "#4a3a58",
          0.8 * (1 - q),
          0,
          it.layer,
        );
      }
      return;
    }
    case "energy_orbs": {
      for (let i = 0; i < 3; i++) {
        const ang = it.raw * 8 + i * 2.09;
        const r = S * 0.6 * (1 - ease("easeInQuad", k));
        const x = it.x + Math.cos(ang) * r;
        const y = it.y + Math.sin(ang) * r * 0.45;
        emitGlow(out, x, y, 7 + 4 * (1 - k), pal[1], 0.95, it.layer);
        emitParticle(out, "arc", x, y, 10, pal[0], 0.7, ang * 3, it.layer);
      }
      if (k > 0.75) {
        emitGlow(
          out,
          it.x,
          it.y,
          S * 0.7 * (k - 0.75) * 4,
          pal[0],
          (1 - k) * 4 * 0.6,
          it.layer,
        );
      }
      return;
    }
    case "shout_rings": {
      for (let i = 0; i < 3; i++) {
        const q = k * 1.4 - i * 0.18;
        if (q < 0 || q > 1) continue;
        const r = S * (0.35 + q * 0.9);
        for (const side of [0, Math.PI]) {
          out.push({
            kind: "arc",
            x: it.x,
            y: it.y,
            rx: r,
            ry: r * 0.75,
            startAngle: side - 0.6,
            endAngle: side + 0.6,
            stroke: {
              color: pal[1],
              alpha: clamp01(1 - q),
              width: 4 * (1 - q) + 1.5,
              cap: "round",
            },
            blend: "normal",
            layer: it.layer,
          });
        }
      }
      return;
    }
    case "mark": {
      const kk = ease("easeOutCubic", clamp01(k * 2.2));
      const R = S * (0.75 - 0.3 * kk);
      const a = clamp01(1 - Math.max(0, (k - 0.6) / 0.4));
      const rot = (1 - kk) * 1.2;
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: R,
        ry: R,
        stroke: { color: pal[2], alpha: a, width: 2.5 },
        blend: "normal",
        layer: it.layer,
      });
      for (let i = 0; i < 4; i++) {
        const ang = rot + ((i + 1) * Math.PI) / 2;
        out.push({
          kind: "polyline",
          points: [
            [it.x + Math.cos(ang) * R * 0.55, it.y + Math.sin(ang) * R * 0.55],
            [it.x + Math.cos(ang) * R * 1.3, it.y + Math.sin(ang) * R * 1.3],
          ],
          stroke: { color: pal[2], alpha: a, width: 2.5 },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "buff_arrows": {
      for (let i = 0; i < 3; i++) {
        const q = clamp01(k * 1.3 - i * 0.15);
        const x = it.x + (i - 1) * S * 0.35;
        const y = (it.fy ?? it.y) - q * S * 1.3;
        out.push({
          kind: "polyline",
          points: [
            [x - 7, y + 6],
            [x, y - 2],
            [x + 7, y + 6],
          ],
          stroke: {
            color: pal[1],
            alpha: clamp01(1 - q),
            width: 3,
            join: "round",
          },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "stun_stars": {
      for (let i = 0; i < 4; i++) {
        const ang = it.raw * 10 + (i * Math.PI) / 2;
        emitParticle(
          out,
          "sparkle",
          it.x + Math.cos(ang) * S * 0.45,
          it.y - S * 0.45 + Math.sin(ang) * S * 0.12,
          4,
          pal[0],
          1 - k,
          0,
          it.layer,
        );
      }
      return;
    }
    case "rune_circle": {
      const a = clamp01(
        Math.min(1, it.raw * 4) * (1 - Math.max(0, (it.raw - 0.8) / 0.2)),
      );
      const rot = it.raw * 3;
      const stroke = { color: pal[1], alpha: clamp01(a * 0.9), width: 2.5 };
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S,
        ry: S * 0.34,
        stroke,
        blend: "normal",
        layer: it.layer,
      });
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * 0.72,
        ry: S * 0.72 * 0.34,
        stroke,
        blend: "normal",
        layer: it.layer,
      });
      const starPts: Point2D[] = [];
      for (let i = 0; i <= 6; i++) {
        const ang = (i * 4 * Math.PI) / 6 + rot;
        starPts.push([
          it.x + Math.cos(ang) * S * 0.72,
          it.y + Math.sin(ang) * S * 0.72 * 0.34,
        ]);
      }
      out.push({
        kind: "polyline",
        points: starPts,
        stroke,
        blend: "normal",
        layer: it.layer,
      });
      return;
    }
    case "ring_expand": {
      const kk = ease("easeOutCubic", it.raw);
      const a = it.alpha ?? 1;
      out.push({
        kind: "ellipse",
        x: it.x,
        y: it.y,
        rx: S * (0.3 + kk),
        ry: S * (0.3 + kk) * 0.34,
        fill: { color: pal[2], alpha: clamp01(0.22 * (1 - kk) * a) },
        blend: "normal",
        layer: it.layer,
      });
      for (const [f, w] of [
        [1, 6],
        [0.72, 3],
      ] as const) {
        out.push({
          kind: "ellipse",
          x: it.x,
          y: it.y,
          rx: S * (0.2 + kk * f),
          ry: S * (0.2 + kk * f) * 0.34,
          stroke: {
            color: pal[f === 1 ? 1 : 0],
            alpha: clamp01((1 - kk) * a),
            width: w * (1 - kk) + 1.5,
          },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "debris": {
      const n = it.count || 10;
      for (let i = 0; i < n; i++) {
        const r1 = rand(it.seed, i);
        const r2 = rand(it.seed, i, 2);
        const q = clamp01(it.raw * (0.9 + 0.3 * r2));
        const ang = r1 * Math.PI * 2;
        const d = S * (0.4 + 0.8 * r2) * q;
        const x = it.x + Math.cos(ang) * d;
        const y =
          it.y +
          Math.sin(ang) * d * 0.34 -
          Math.sin(Math.PI * q) * S * (0.5 + r2 * 0.6);
        emitParticle(
          out,
          "debris",
          x,
          y,
          3 + 4 * r2,
          pal[i % 2 ? 2 : 3],
          1 - q * 0.7,
          q * 8 + r1 * 6,
          it.layer,
        );
      }
      return;
    }
    case "vines_grow": {
      const grow = ease("easeOutBack", clamp01(it.raw * 5));
      const a = clamp01(
        Math.max(it.alpha ?? 1, 1 - Math.max(0, (it.raw - 0.7) / 0.3)),
      );
      for (let i = 0; i < 5; i++) {
        const ang = (i / 5) * Math.PI * 2 + rand(it.seed, i);
        const bx = it.x + Math.cos(ang) * S * 0.55;
        const by = it.y + Math.sin(ang) * S * 0.18;
        const h = S * (0.7 + 0.5 * rand(it.seed, i, 3)) * grow;
        const lean = (it.x - bx) * 0.6;
        const cx = bx + lean * 0.2 + 10 * Math.sin(i);
        const cy = by - h * 0.6;
        const x1 = bx + lean;
        const y1 = by - h;
        out.push({
          kind: "quadCurve",
          x0: bx,
          y0: by,
          cx,
          cy,
          x1,
          y1,
          stroke: { color: pal[3], alpha: a, width: 5, cap: "round" },
          blend: "normal",
          layer: it.layer,
        });
        out.push({
          kind: "quadCurve",
          x0: bx,
          y0: by,
          cx,
          cy,
          x1,
          y1,
          stroke: { color: pal[2], alpha: a, width: 3, cap: "round" },
          blend: "normal",
          layer: it.layer,
        });
        out.push({
          kind: "ellipse",
          x: bx + lean * 0.6,
          y: by - h * 0.62,
          rx: Math.max(0, 5 * grow),
          ry: Math.max(0, 2.5 * grow),
          rotation: ang,
          fill: { color: pal[1], alpha: a },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "shove": {
      const dir = it.dir || 0;
      const ux = Math.cos(dir);
      const uy = Math.sin(dir);
      for (let i = 0; i < 5; i++) {
        const off = (i - 2) * 9;
        const q = clamp01(k * 1.6 - i * 0.06);
        const x0 = it.x - ux * S * 0.9 - uy * off;
        const y0 = it.y - uy * S * 0.9 + ux * off;
        out.push({
          kind: "polyline",
          points: [
            [x0 + ux * S * q, y0 + uy * S * q],
            [x0 + ux * S * (q + 0.7), y0 + uy * S * (q + 0.7)],
          ],
          stroke: {
            color: pal[i % 2 ? 1 : 0],
            alpha: clamp01((1 - q) * 0.9),
            width: 3,
            cap: "round",
          },
          blend: "add",
          layer: it.layer,
        });
      }
      emitBurst(
        out,
        {
          ...it,
          dir: dir + Math.PI,
          material: { gravity: 60, size: [3, 7] },
          pal: DEFAULT_PALETTES.GROUND!,
        },
        "dust",
        8,
        S * 0.9,
        { cone: 1.4, alpha: 0.6 },
      );
      return;
    }
    case "pierce_line": {
      const dir = it.dir || 0;
      const ux = Math.cos(dir);
      const uy = Math.sin(dir);
      const L = S * 2.2;
      const reach = clamp01(k * 3);
      const x0 = it.x - ux * L * 0.5;
      const y0 = it.y - uy * L * 0.5;
      const x1 = x0 + ux * L * reach;
      const y1 = y0 + uy * L * reach;
      const passes: Array<[number, string, number]> = [
        [10, pal[2], 0.45],
        [4, pal[1], 0.9],
        [1.5, pal[0], 1],
      ];
      for (const [w, c, al] of passes) {
        out.push({
          kind: "polyline",
          points: [
            [x0, y0],
            [x1, y1],
          ],
          stroke: {
            color: c,
            alpha: clamp01(al * (1 - k)),
            width: w,
            cap: "round",
          },
          blend: "add",
          layer: it.layer,
        });
      }
      return;
    }
    case "execute_slash": {
      const L = S * 0.9;
      for (const [ang, lag] of [
        [-0.8, 0],
        [0.8, 0.12],
      ] as const) {
        const q = clamp01((k - lag) * 3);
        if (q <= 0) continue;
        const x0 = it.x - Math.cos(ang) * L;
        const y0 = it.y - Math.sin(ang) * L;
        const x1 = x0 + Math.cos(ang) * 2 * L * q;
        const y1 = y0 + Math.sin(ang) * 2 * L * q;
        const passes: Array<[number, string, number]> = [
          [12, pal[2], 0.5],
          [5, pal[1], 0.9],
          [2, "#ffffff", 1],
        ];
        for (const [w, c, al] of passes) {
          out.push({
            kind: "polyline",
            points: [
              [x0, y0],
              [x1, y1],
            ],
            stroke: {
              color: c,
              alpha: clamp01(al * (1 - k)),
              width: w,
              cap: "round",
            },
            blend: "add",
            layer: it.layer,
          });
        }
      }
      if (k > 0.25) {
        emitGlow(
          out,
          it.x,
          it.y,
          S * (k - 0.25) * 2,
          "#ffffff",
          (1 - k) * 0.9,
          it.layer,
        );
      }
      return;
    }
    case "multi_hit": {
      const n = it.count || 4;
      for (let i = 0; i < n; i++) {
        const q = clamp01(k * n * 0.75 - i * 0.6);
        if (q <= 0 || q >= 1) continue;
        const ox = (rand(it.seed, i) - 0.5) * S * 0.9;
        const oy = (rand(it.seed, i, 2) - 0.5) * S * 0.6;
        emitGlow(
          out,
          it.x + ox,
          it.y + oy,
          S * 0.35 * (1 - q) + 4,
          pal[0],
          1 - q,
          it.layer,
        );
        const ang = rand(it.seed, i, 3) * Math.PI;
        out.push({
          kind: "polyline",
          points: [
            [it.x + ox - Math.cos(ang) * S * 0.3, it.y + oy - Math.sin(ang) * S * 0.3],
            [it.x + ox + Math.cos(ang) * S * 0.3, it.y + oy + Math.sin(ang) * S * 0.3],
          ],
          stroke: { color: pal[1], alpha: clamp01(1 - q), width: 3 },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "bite": {
      const close = ease("easeInCubic", clamp01(k * 2.2));
      const gap = S * 0.55 * (1 - close);
      const a = clamp01(1 - Math.max(0, (k - 0.55) / 0.45));
      for (const side of [-1, 1]) {
        const y = it.y + side * (gap + 4);
        const pts: Point2D[] = [[it.x - S * 0.5, y]];
        for (let i = 0; i <= 5; i++) {
          pts.push([
            it.x - S * 0.5 + i * S * 0.2,
            y - side * (i % 2 ? 0 : 12),
          ]);
        }
        pts.push([it.x + S * 0.5, y + side * 6]);
        pts.push([it.x - S * 0.5, y + side * 6]);
        out.push({
          kind: "polygon",
          points: pts,
          fill: { color: pal[0], alpha: a },
          stroke: { color: pal[3], alpha: a, width: 2 },
          blend: "normal",
          layer: it.layer,
        });
      }
      return;
    }
    case "claw": {
      for (let i = 0; i < 3; i++) {
        const q = clamp01(k * 2.4 - i * 0.12);
        const off = (i - 1) * S * 0.22;
        const x0 = it.x - S * 0.45 + off;
        const y0 = it.y - S * 0.5;
        out.push({
          kind: "polyline",
          points: [
            [x0, y0],
            [x0 + S * 0.7 * q, y0 + S * q],
          ],
          stroke: {
            color: pal[1],
            alpha: clamp01(1 - k),
            width: 4,
            cap: "round",
          },
          blend: "add",
          layer: it.layer,
        });
      }
      return;
    }
    default:
      emitDecal(out, {
        ...it,
        grow: ease("easeOutBack", clamp01(it.raw * 4)),
        alpha: it.alpha ?? 1,
      });
  }
}

function emitProjectile(
  out: FxDrawItem[],
  bundle: MergedVfxBundle,
  ctx: FxEvalContext,
  family: ProjectileFamily,
  layer: FxLayerSpec,
  s: number,
  pal: PaletteTuple,
  A: AnchorPoint,
  B: AnchorPoint,
  type: string,
): void {
  const spec = bundle.projectiles[family] || {};
  const scaleA = A.scale ?? 1;
  const scaleB = B.scale ?? 1;
  const isCast = !!ctx.isCast;
  const actionSeed = ctx.actionSeed ?? 0;
  const size =
    ((layer.size || spec.size || 9) * (scaleA + scaleB)) / 2 * (isCast ? 1.25 : 1);
  const particle = particleOf(bundle, "@type", type);
  const travel = Math.max(1e-3, ctx.anchors.impact - ctx.anchors.release);
  const u = clamp01((s - ctx.anchors.release) / travel);

  if (family === "beam") {
    const reach = ease("easeOutCubic", clamp01(u * 1.6));
    const fade =
      s > ctx.anchors.impact
        ? clamp01(1 - (s - ctx.anchors.impact) / 0.14)
        : 1;
    const width =
      (spec.width || 9) * (isCast ? 1.5 : 1) * (0.8 + 0.2 * Math.sin(s * 40));
    const bx = lerp(A.x, B.x, reach);
    const by = lerp(A.y, B.y, reach);
    const beamSeed = hash(actionSeed);
    const dx = bx - A.x;
    const dy = by - A.y;
    const len = Math.hypot(dx, dy) || 1;
    const segs = 8;
    const pts: Point2D[] = [[A.x, A.y]];
    for (let i = 1; i <= segs; i++) {
      const q = i / segs;
      const wob =
        i < segs
          ? (rand(beamSeed, i, Math.floor(fade * 10)) - 0.5) * width * 0.5
          : 0;
      pts.push([
        A.x + dx * q - (dy / len) * wob,
        A.y + dy * q + (dx / len) * wob,
      ]);
    }
    const passes: Array<[number, string, number]> = [
      [width * 2.4, pal[2], 0.35],
      [width, pal[1], 0.8],
      [width * 0.4, pal[0], 1],
    ];
    for (const [w, c, a] of passes) {
      out.push({
        kind: "polyline",
        points: pts,
        stroke: {
          color: c,
          alpha: clamp01(a * fade),
          width: w,
          cap: "round",
        },
        blend: "add",
        layer: 6,
      });
    }
    emitGlow(out, bx, by, width * 2.5, pal[1], 0.8 * fade, 6);
    return;
  }

  if (s > ctx.anchors.impact) return;
  const count = family === "volley" ? spec.count || 3 : 1;
  const actionPhase =
    typeof actionSeed === "number" ? actionSeed : hash(actionSeed) % 1000;
  const footA = A.footY ?? A.y + 24;
  const footB = B.footY ?? B.y + 24;

  for (let j = 0; j < count; j++) {
    const lag = family === "volley" ? j * (spec.stagger || 0.06) : 0;
    if (s < ctx.anchors.release + lag) continue;
    const uj = clamp01(
      (s - ctx.anchors.release - lag) / Math.max(1e-3, travel - lag),
    );
    const lateral = family === "volley" ? (j - (count - 1) / 2) * 14 : 0;
    const pos = (q: number): Point2D => {
      const e =
        family === "arc" ? q : ease("easeInQuad", q * 0.6 + 0.4 * q * q);
      let x = lerp(A.x, B.x, e);
      let y = lerp(A.y, B.y, e);
      const dx = B.x - A.x;
      const dy = B.y - A.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      if (family === "arc") {
        y -= Math.sin(Math.PI * q) * (spec.arc || 0.45) * len * 0.6;
      }
      if (family === "homing") {
        const w =
          Math.sin(q * Math.PI * 2 + actionPhase) *
          (spec.wobble || 26) *
          (1 - q);
        x += nx * w;
        y += ny * w;
      }
      if (family === "ground") {
        x = lerp(A.x, B.x, q);
        y = lerp(footA, footB, q) - 6;
      }
      x += nx * lateral * (1 - q);
      y += ny * lateral * (1 - q);
      return [x, y];
    };

    const [x, y] = pos(uj);
    const trail: Point2D[] = [];
    for (let q = 1; q <= 5; q++) {
      const qq = uj - q * 0.045;
      if (qq < 0) break;
      trail.push(pos(qq));
    }
    const angle = Math.atan2(B.y - A.y, B.x - A.x);

    for (let i = trail.length - 1; i >= 0; i--) {
      const [tx, ty] = trail[i]!;
      const f = 1 - (i + 1) / (trail.length + 1);
      emitParticle(
        out,
        family === "ground" ? "dust" : particle,
        tx,
        ty,
        size * 0.6 * f + 1,
        pal[i % 2 ? 2 : 1],
        0.6 * f,
        angle + i,
        6,
      );
    }
    emitGlow(out, x, y, size * 2.2, pal[1], 0.75, 6);
    out.push({
      kind: "ellipse",
      x,
      y,
      rx: size * 1.25,
      ry: size * 0.75,
      rotation: angle,
      fill: { color: pal[2], alpha: 1 },
      blend: "normal",
      layer: 6,
    });
    const [coreX, coreY] = rotatePoint(x, y, size * 0.2, 0, angle);
    out.push({
      kind: "ellipse",
      x: coreX,
      y: coreY,
      rx: size * 0.65,
      ry: size * 0.4,
      rotation: angle,
      fill: { color: pal[0], alpha: 1 },
      blend: "normal",
      layer: 6,
    });
    if (family === "homing" || particle === "arc") {
      emitParticle(out, "arc", x, y, size * 2, pal[0], 0.8, s * 30, 6);
    }
  }
}

/**
 * Pure deterministic frame evaluation: (bundle, recipeId, context, time) -> FxDrawList.
 * Always emits strictly the 8 fixed geometric primitives defined in fx-draw-list.v1.schema.json.
 */
export function evaluateFxFrame(
  bundle: MergedVfxBundle,
  recipeId: string,
  ctx: FxEvalContext,
  time: number,
): FxDrawList {
  const resolved = resolveRecipe(bundle, recipeId);
  const type = ctx.type || "NORMAL";
  const actionSeed = ctx.actionSeed ?? 0;
  const isSecondary = !!ctx.secondary;
  const starFx = ctx.ult && !isSecondary ? (STAR_FX[ctx.star ?? 1] ?? 1) : 1;
  const familyPicked =
    ctx.family ?? pickFamily(bundle, recipeId, type, false);
  const projFamily: ProjectileFamily =
    familyPicked === "melee" ? "straight" : familyPicked;

  const anchorTimes: Record<string, number> = {
    start: ctx.anchors.start,
    anticipation: ctx.anchors.start,
    release: ctx.anchors.release,
    impact: ctx.anchors.impact,
    recover: ctx.anchors.impact,
    end: ctx.anchors.end,
  };

  const groundOut: FxDrawItem[] = [];
  const vfxOut: FxDrawItem[] = [];
  let shakeAmp = 0;

  resolved.layers.forEach((layer, li) => {
    if (isSecondary && layer.layer !== "impact") return;

    interface LayerInstance {
      t0: number;
      from: AnchorPoint;
      tgt: AnchorPoint;
      outcome: FxOutcomeEvent | null;
      seed: number;
    }

    let instances: LayerInstance[];
    if (layer.on) {
      instances = (ctx.outcomes || [])
        .filter((o) => subMatches(layer.on!, o.sub))
        .map((o, idx) => ({
          t0: o.t + (o.delay || 0) + (layer.offset || 0),
          tgt: o.target ?? ctx.target,
          from:
            layer.from === "origin" && o.origin
              ? o.origin
              : layer.from === "target"
                ? ctx.target
                : ctx.actor,
          outcome: o,
          seed: hash(actionSeed, li, o.seq ?? idx),
        }));
    } else {
      instances = [
        {
          t0:
            (anchorTimes[layer.at || "impact"] ?? ctx.anchors.impact) +
            (layer.offset || 0),
          tgt: ctx.target,
          from: ctx.actor,
          outcome: null,
          seed: hash(actionSeed, li),
        },
      ];
    }

    for (const inst of instances) {
      let dur =
        layer.duration ||
        (layer.at === "anticipation"
          ? ctx.anchors.release - ctx.anchors.start
          : 0.35);
      if (layer.layer === "projectile") {
        dur =
          ctx.anchors.impact -
          ctx.anchors.release +
          (projFamily === "beam" ? 0.14 : 0);
      }
      if (!layer.on && layer.at === "anticipation" && layer.layer !== "ground") {
        dur = Math.max(0.05, ctx.anchors.release - ctx.anchors.start);
      }

      const age = time - inst.t0;
      if (age < 0 || age > dur) continue;
      const k = age / Math.max(1e-3, dur);
      const pal = paletteOf(bundle, layer.palette, type);
      const size =
        (layer.size || 30) *
        (isSecondary ? 0.6 : 1) *
        (ctx.ko ? 1.15 : 1) *
        (inst.outcome ? 0.85 : 1) *
        starFx;
      const seed = inst.seed;

      const S = inst.from;
      const D = inst.tgt;
      const actorScale = ctx.actor.scale ?? 1;
      const fromScale = S.scale ?? 1;
      const tgtScale = D.scale ?? 1;

      const onActor =
        layer.target === "actor" ||
        (!inst.outcome &&
          (layer.layer === "charge" ||
            (layer.layer === "aura" && layer.at === "anticipation")));
      const bodyUnit =
        layer.target === "actor" ? ctx.actor : onActor ? ctx.actor : D;
      const bodyScale = bodyUnit.scale ?? 1;

      switch (layer.layer) {
        case "charge": {
          const isRune = layer.shape === "rune_circle";
          const x = isRune ? ctx.actor.x : S.x;
          const y = isRune
            ? (ctx.actor.footY ?? ctx.actor.y + 24) - 2
            : S.y;
          const sc = isRune ? actorScale : fromScale;
          emitFxShape(vfxOut, {
            shape: layer.shape,
            x,
            y,
            size: size * sc,
            k: ease(layer.curve || "easeInQuad", k),
            raw: k,
            pal,
            seed,
            count: layer.count || 10,
            dir: Math.atan2(D.y - S.y, D.x - S.x),
            particle: particleOf(bundle, layer.particle, type),
            layer: isRune ? 1 : 6,
          });
          break;
        }
        case "aura": {
          emitFxShape(vfxOut, {
            shape: layer.shape,
            x: bodyUnit.x,
            y: bodyUnit.y,
            fy: bodyUnit.footY ?? bodyUnit.y + 24,
            size: size * bodyScale,
            k,
            raw: k,
            pal,
            seed,
            count: layer.count || 6,
            dir: Math.atan2(D.y - S.y, D.x - S.x),
            particle: particleOf(bundle, layer.particle, type),
            alpha: layer.alpha ?? 1,
            layer: 6,
          });
          break;
        }
        case "link": {
          const A = layer.from === "target" && !inst.outcome ? D : S;
          const B =
            layer.to === "actor"
              ? ctx.actor
              : layer.from === "target" && !inst.outcome
                ? S
                : D;
          const avgScale = ((A.scale ?? 1) + (B.scale ?? 1)) / 2;
          emitFxShape(vfxOut, {
            shape: layer.shape,
            x: A.x,
            y: A.y,
            bx: B.x,
            by: B.y,
            size: size * avgScale,
            k: ease(layer.curve || "linear", k),
            raw: k,
            pal,
            seed,
            count: layer.count || 10,
            dir: Math.atan2(B.y - A.y, B.x - A.x),
            particle: particleOf(bundle, layer.particle, type),
            frame: Math.floor(time * 30),
            layer: 6,
          });
          break;
        }
        case "projectile": {
          const layerFam =
            layer.family && layer.family !== "@type"
              ? layer.family
              : projFamily;
          emitProjectile(
            vfxOut,
            bundle,
            ctx,
            layerFam,
            layer,
            time,
            pal,
            S,
            D,
            type,
          );
          break;
        }
        case "trail": {
          if (layer.shape === "dust") {
            const footY = D.footY ?? D.y + 24;
            emitFxShape(vfxOut, {
              shape: "dust",
              x: D.x,
              y: footY,
              size: 30 * tgtScale,
              k,
              raw: k,
              pal: paletteOf(bundle, "GROUND", "GROUND"),
              seed,
              count: layer.count || 8,
              dir: Math.atan2(D.y - S.y, D.x - S.x),
              particle: "dust",
              layer: 6,
            });
          } else if (layer.shape === "streak" || layer.shape === "ribbon") {
            emitFxShape(vfxOut, {
              shape: layer.shape,
              x: S.x,
              y: S.y,
              bx: D.x,
              by: D.y,
              size: size * fromScale,
              k: ease(layer.curve || "easeOutQuad", k),
              raw: k,
              pal,
              seed,
              count: layer.count || 6,
              dir: Math.atan2(D.y - S.y, D.x - S.x),
              particle: particleOf(bundle, layer.particle, type),
              layer: 6,
            });
          }
          // `afterimage` is driven by host sprite ghosts; intentional no-op here for PokeTactics parity.
          break;
        }
        case "impact": {
          const c = onActor ? S : D;
          const cScale = c.scale ?? 1;
          let dir = Math.atan2(c.y - S.y, c.x - S.x);
          if (inst.outcome?.displacementFrom && inst.outcome?.displacementTo) {
            const o0 = inst.outcome.displacementFrom;
            const o1 = inst.outcome.displacementTo;
            if (Math.hypot(o1.x - o0.x, o1.y - o0.y) > 1) {
              dir = Math.atan2(o1.y - o0.y, o1.x - o0.x);
            }
          }
          if (
            (!inst.outcome && !Number.isFinite(dir)) ||
            (Math.abs(c.x - S.x) < 1 && Math.abs(c.y - S.y) < 1)
          ) {
            dir = ctx.team ? Math.PI / 2 : -Math.PI / 2;
          }
          const count = Math.round(
            (layer.count || 10) *
              (isSecondary ? 0.5 : 1) *
              (ctx.crit || ctx.ko ? 1.4 : 1) *
              (starFx >= 1.3 ? 1.5 : 1),
          );
          emitFxShape(vfxOut, {
            shape: layer.shape,
            x: c.x,
            y: c.y,
            size: size * cScale,
            k: ease(layer.curve || "easeOutQuad", k),
            raw: k,
            pal,
            seed,
            dir,
            count,
            particle: particleOf(bundle, layer.particle, type),
            material: materialOf(bundle, type),
            layer: 6,
          });
          break;
        }
        case "ground": {
          const anchor = layer.target === "actor" ? ctx.actor : D;
          const fScale = anchor.scale ?? 1;
          const footY = anchor.footY ?? anchor.y + 24;
          const zLayer =
            layer.shape === "vines_grow" || layer.shape === "debris" ? 6 : 1;
          emitFxShape(groundOut, {
            shape: layer.shape,
            x: anchor.x,
            y: footY - 4,
            size: size * fScale,
            k: ease(layer.curve || "easeOutQuad", k),
            raw: k,
            pal,
            seed,
            dir: Math.atan2(D.y - S.y, D.x - S.x),
            count: layer.count || 6,
            particle: particleOf(bundle, layer.particle, type),
            alpha: (layer.alpha ?? 1) * clamp01((1 - k) / 0.3),
            layer: zLayer,
          });
          break;
        }
        case "screen": {
          if (layer.shape === "flash" && !isSecondary) {
            const alpha = clamp01((layer.alpha ?? 0.3) * (1 - k));
            if (alpha > 0.005) {
              vfxOut.push({
                kind: "flash",
                color: pal[1],
                alpha,
                blend: "normal",
                layer: 8,
              });
            }
          } else if (layer.shape === "tint" && !isSecondary) {
            const alpha = clamp01((layer.alpha ?? 0.2) * Math.sin(Math.PI * k));
            if (alpha > 0.005) {
              vfxOut.push({
                kind: "flash",
                color: pal[2],
                alpha,
                blend: "normal",
                layer: 8,
              });
            }
          } else if (layer.shape === "shake" && !isSecondary) {
            const amp = (layer.intensity ?? 1) * 6 * (1 - k);
            shakeAmp = Math.max(shakeAmp, amp);
          }
          break;
        }
      }
    }
  });

  // Preserve PokeTactics ordering: ground items first, then vfx items, stably sorted by layer.
  const combined = [...groundOut, ...vfxOut];
  const items = combined
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.layer - b.item.layer || a.index - b.index)
    .map((entry) => entry.item);

  const cameraShake =
    shakeAmp > 0.3
      ? {
          x: Math.sin(time * 97.3) * shakeAmp,
          y: Math.cos(time * 83.1) * shakeAmp * 0.6,
          amplitude: shakeAmp,
        }
      : { x: 0, y: 0, amplitude: 0 };

  return {
    schema_version: FX_SCHEMA_VERSION,
    recipe: recipeId,
    time,
    cameraShake,
    items,
  };
}
