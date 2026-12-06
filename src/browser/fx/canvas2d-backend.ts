// Thin Canvas 2D playback backend consuming game-kit's deterministic FxDrawList.
// Handles all 8 closed primitives (glow, ellipse, arc, polygon, polyline, quadCurve, rect, flash)
// and both blend modes ('normal' | 'add') with zero third-party runtime dependencies.
import { clamp01 } from './vendor/easing.ts';
import type { FxBlendMode, FxDrawItem, FxDrawList, FxStrokeStyle } from './vendor/types.ts';

export interface FxViewport {
  width: number;
  height: number;
}

export interface Canvas2dFxOptions {
  /** Overall opacity multiplier (default 1). */
  alpha?: number;
  /** Whether to draw full-viewport `flash` primitives (default true; set false for local map overlays). */
  renderFlash?: boolean;
  /** Optional upper cap for `flash` alpha (e.g. 0.28 inside compact stages). */
  maxFlashAlpha?: number;
}

/** Minimal Canvas 2D surface needed to render FxDrawList (satisfied by CanvasRenderingContext2D and Node stubs). */
export type FxCanvas2DContext = Pick<
  CanvasRenderingContext2D,
  | 'save'
  | 'restore'
  | 'translate'
  | 'scale'
  | 'beginPath'
  | 'closePath'
  | 'moveTo'
  | 'lineTo'
  | 'quadraticCurveTo'
  | 'arc'
  | 'ellipse'
  | 'fill'
  | 'stroke'
  | 'fillRect'
  | 'strokeRect'
  | 'createRadialGradient'
  | 'globalAlpha'
  | 'globalCompositeOperation'
  | 'fillStyle'
  | 'strokeStyle'
  | 'lineWidth'
  | 'lineCap'
  | 'lineJoin'
>;

function parseHexRgb(hex: string): [number, number, number] {
  if (!hex || hex[0] !== '#' || hex.length !== 7) return [255, 255, 255];
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return [255, 255, 255];
  return [r, g, b];
}

function toComposite(blend: FxBlendMode): GlobalCompositeOperation {
  return blend === 'add' ? 'lighter' : 'source-over';
}

function applyStroke(ctx: FxCanvas2DContext, stroke: FxStrokeStyle, baseAlpha: number): boolean {
  const alpha = clamp01(baseAlpha * stroke.alpha);
  if (alpha <= 0 || stroke.width <= 0) return false;
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = stroke.cap ?? 'butt';
  ctx.lineJoin = stroke.join ?? 'miter';
  return true;
}

function drawPrimitive(
  ctx: FxCanvas2DContext,
  item: FxDrawItem,
  viewport: FxViewport,
  baseAlpha: number,
  options: Canvas2dFxOptions,
): boolean {
  switch (item.kind) {
    case 'glow': {
      const rx = item.radius;
      const ry = item.radiusY ?? item.radius;
      const alpha = clamp01(baseAlpha * item.alpha);
      if (rx <= 0 || ry <= 0 || alpha <= 0) return false;
      const [r, g, b] = parseHexRgb(item.color);
      const elliptical = Math.abs(ry - rx) > 1e-4;
      if (elliptical) {
        ctx.save();
        ctx.translate(item.x, item.y);
        ctx.scale(1, ry / rx);
      }
      const cx = elliptical ? 0 : item.x;
      const cy = elliptical ? 0 : item.y;
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rx);
      grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
      if (item.falloff === 'soft') {
        grad.addColorStop(0.4, `rgba(${r},${g},${b},0.5)`);
      }
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, rx, 0, Math.PI * 2);
      ctx.fill();
      if (elliptical) ctx.restore();
      return true;
    }

    case 'ellipse': {
      if (item.rx <= 0 || item.ry <= 0 || (!item.fill && !item.stroke)) return false;
      let drew = false;
      ctx.beginPath();
      ctx.ellipse(item.x, item.y, item.rx, item.ry, item.rotation ?? 0, 0, Math.PI * 2);
      if (item.fill) {
        const alpha = clamp01(baseAlpha * item.fill.alpha);
        if (alpha > 0) {
          ctx.globalAlpha = alpha;
          ctx.fillStyle = item.fill.color;
          ctx.fill();
          drew = true;
        }
      }
      if (item.stroke && applyStroke(ctx, item.stroke, baseAlpha)) {
        ctx.stroke();
        drew = true;
      }
      return drew;
    }

    case 'arc': {
      const span = item.endAngle - item.startAngle;
      if (item.rx <= 0 || item.ry <= 0 || Math.abs(span) < 1e-6) return false;
      if (!applyStroke(ctx, item.stroke, baseAlpha)) return false;
      ctx.beginPath();
      ctx.ellipse(
        item.x,
        item.y,
        item.rx,
        item.ry,
        item.rotation ?? 0,
        item.startAngle,
        item.endAngle,
        span < 0,
      );
      ctx.stroke();
      return true;
    }

    case 'polygon': {
      if (item.points.length < 3 || (!item.fill && !item.stroke)) return false;
      let drew = false;
      ctx.beginPath();
      ctx.moveTo(item.points[0]![0], item.points[0]![1]);
      for (let i = 1; i < item.points.length; i++) {
        ctx.lineTo(item.points[i]![0], item.points[i]![1]);
      }
      ctx.closePath();
      if (item.fill) {
        const alpha = clamp01(baseAlpha * item.fill.alpha);
        if (alpha > 0) {
          ctx.globalAlpha = alpha;
          ctx.fillStyle = item.fill.color;
          ctx.fill();
          drew = true;
        }
      }
      if (item.stroke && applyStroke(ctx, item.stroke, baseAlpha)) {
        ctx.stroke();
        drew = true;
      }
      return drew;
    }

    case 'polyline': {
      if (item.points.length < 2) return false;
      if (!applyStroke(ctx, item.stroke, baseAlpha)) return false;
      ctx.beginPath();
      ctx.moveTo(item.points[0]![0], item.points[0]![1]);
      for (let i = 1; i < item.points.length; i++) {
        ctx.lineTo(item.points[i]![0], item.points[i]![1]);
      }
      ctx.stroke();
      return true;
    }

    case 'quadCurve': {
      if (!applyStroke(ctx, item.stroke, baseAlpha)) return false;
      ctx.beginPath();
      ctx.moveTo(item.x0, item.y0);
      ctx.quadraticCurveTo(item.cx, item.cy, item.x1, item.y1);
      ctx.stroke();
      return true;
    }

    case 'rect': {
      if (item.width <= 0 || item.height <= 0 || (!item.fill && !item.stroke)) return false;
      let drew = false;
      if (item.fill) {
        const alpha = clamp01(baseAlpha * item.fill.alpha);
        if (alpha > 0) {
          ctx.globalAlpha = alpha;
          ctx.fillStyle = item.fill.color;
          ctx.fillRect(item.x, item.y, item.width, item.height);
          drew = true;
        }
      }
      if (item.stroke && applyStroke(ctx, item.stroke, baseAlpha)) {
        ctx.strokeRect(item.x, item.y, item.width, item.height);
        drew = true;
      }
      return drew;
    }

    case 'flash': {
      if (options.renderFlash === false || viewport.width <= 0 || viewport.height <= 0) return false;
      const capped = options.maxFlashAlpha !== undefined
        ? Math.min(item.alpha, options.maxFlashAlpha)
        : item.alpha;
      const alpha = clamp01(baseAlpha * capped);
      if (alpha <= 0) return false;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = item.color;
      ctx.fillRect(0, 0, viewport.width, viewport.height);
      return true;
    }
  }
}

/**
 * Render an already z-sorted FxDrawList onto a Canvas 2D context.
 * Preserves host context state via save/restore and returns the count of primitives drawn.
 */
export function renderFxDrawList(
  ctx: FxCanvas2DContext,
  drawList: FxDrawList,
  viewport: FxViewport,
  options: Canvas2dFxOptions = {},
): number {
  const baseAlpha = clamp01(options.alpha ?? 1);
  if (drawList.items.length === 0 || baseAlpha <= 0) return 0;

  let drawn = 0;
  let activeComposite: GlobalCompositeOperation | null = null;
  ctx.save();
  try {
    for (const item of drawList.items) {
      const composite = toComposite(item.blend);
      if (composite !== activeComposite) {
        ctx.globalCompositeOperation = composite;
        activeComposite = composite;
      }
      if (drawPrimitive(ctx, item, viewport, baseAlpha, options)) {
        drawn++;
      }
    }
  } finally {
    ctx.restore();
  }
  return drawn;
}
