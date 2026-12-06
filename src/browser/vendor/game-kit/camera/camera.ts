/**
 * Pure 2D camera math: world/screen transforms, anchor-preserving zoom,
 * bounds fitting, edge-pan detection, deterministic hit-shake, and priority focus shots.
 * Zero DOM or renderer dependencies.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface Camera2D {
  /** Screen-space origin offset X (pixels). */
  x: number;
  /** Screen-space origin offset Y (pixels). */
  y: number;
  /** Uniform zoom scale factor (> 0). */
  zoom: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface Bounds2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ZoomBounds {
  minZoom?: number;
  maxZoom?: number;
}

export interface FitBoundsOptions extends ZoomBounds {
  /** Uniform viewport margin in pixels on each side (default `18`). */
  padding?: number;
}

export interface DecayShakeOptions {
  /** X oscillation half-cycles across the duration (default `7`, matching `cos(t * PI * 7)`). */
  freqX?: number;
  /** Y oscillation half-cycles across the duration (default `5`, matching `sin(t * PI * 5 + 1)`). */
  freqY?: number;
  /** Phase offset for Y oscillation in radians (default `1`). */
  phaseY?: number;
  /** Vertical amplitude ratio relative to X (default `0.6`). */
  yScale?: number;
}

export interface FocusShot {
  /** Start simulation time (seconds). */
  t0: number;
  /** End simulation time (seconds). */
  t1: number;
  /** Higher priority wins when multiple shots overlap. */
  priority: number;
  /** Target focus point in stage coordinates. */
  focus: Point2D;
  /** Target zoom multiplier (e.g. `1.25`). */
  zoom: number;
  /** Optional ease-in window in seconds (default `0.18`). */
  fadeIn?: number;
  /** Optional ease-out window in seconds (default `0.3`). */
  fadeOut?: number;
  /** Optional pull factor toward focus point (default `0.85`). */
  pull?: number;
  /** Optional backdrop dim strength (`0..1`). */
  dim?: number;
  /** Dim start simulation time (defaults to `t0`). */
  dimFrom?: number;
  /** Dim end simulation time (defaults to `t1`). */
  dimTo?: number;
  /** Optional shot label for caller inspection. */
  kind?: string;
}

export interface ShakeImpulse {
  /** Simulation time when the hit occurred (seconds). */
  at: number;
  /** Peak amplitude in pixels. */
  amplitude: number;
  /** Decay duration in seconds (default `0.3`). */
  decay?: number;
}

export interface FocusCameraState {
  /** Blended focus center in stage coordinates. */
  fx: number;
  fy: number;
  zoom: number;
  shakeX: number;
  shakeY: number;
  dim: number;
  kind: string | null;
}

export interface EvaluateFocusCameraOptions {
  /** Playback time (seconds) driving shake oscillation so frozen hitstop frames still tremble. */
  playbackTime?: number;
  /** Hit/impact shake impulses. */
  shakes?: readonly ShakeImpulse[];
  /** Maximum combined shake amplitude in pixels (default `12`). */
  maxShake?: number;
  /** Minimum amplitude threshold below which shake snaps to 0 (default `0.3`). */
  shakeThreshold?: number;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function easeInOutQuad(x: number): number {
  const t = clamp01(x);
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

export function clampZoom(zoom: number, minZoom = 0.25, maxZoom = 4): number {
  return Math.max(minZoom, Math.min(maxZoom, zoom));
}

export function worldToScreen(point: Point2D, camera: Camera2D): Point2D {
  return {
    x: point.x * camera.zoom + camera.x,
    y: point.y * camera.zoom + camera.y,
  };
}

export function screenToWorld(point: Point2D, camera: Camera2D): Point2D {
  return {
    x: (point.x - camera.x) / camera.zoom,
    y: (point.y - camera.y) / camera.zoom,
  };
}

export function panCamera(camera: Camera2D, dx: number, dy: number): Camera2D {
  return { x: camera.x + dx, y: camera.y + dy, zoom: camera.zoom };
}

/**
 * Pure anchor-preserving zoom around `screenPoint`: the world coordinate currently under
 * `screenPoint` stays at `screenPoint` after zooming.
 */
export function zoomAtPoint(
  camera: Camera2D,
  screenPoint: Point2D,
  factor: number,
  bounds: ZoomBounds = {},
): Camera2D {
  const anchor = screenToWorld(screenPoint, camera);
  const zoom = clampZoom(
    camera.zoom * factor,
    bounds.minZoom ?? 0.25,
    bounds.maxZoom ?? 4,
  );
  return {
    zoom,
    x: screenPoint.x - anchor.x * zoom,
    y: screenPoint.y - anchor.y * zoom,
  };
}

export function centerCameraOn(
  worldPoint: Point2D,
  viewport: ViewportSize,
  zoom: number,
): Camera2D {
  return {
    zoom,
    x: viewport.width / 2 - worldPoint.x * zoom,
    y: viewport.height / 2 - worldPoint.y * zoom,
  };
}

/**
 * Fits a world-space axis-aligned bounding box inside a viewport with padding and optional zoom clamps.
 */
export function fitBounds(
  bounds: Bounds2D,
  viewport: ViewportSize,
  options: FitBoundsOptions = {},
): Camera2D {
  const padding = options.padding ?? 18;
  const availW = Math.max(1, viewport.width - padding * 2);
  const availH = Math.max(1, viewport.height - padding * 2);
  const boxW = Math.max(1e-6, bounds.maxX - bounds.minX);
  const boxH = Math.max(1e-6, bounds.maxY - bounds.minY);
  const rawZoom = Math.min(availW / boxW, availH / boxH);
  const minZoom = options.minZoom ?? 0;
  const maxZoom = options.maxZoom ?? Infinity;
  const zoom = Math.max(minZoom, Math.min(maxZoom, rawZoom));
  const center: Point2D = {
    x: (bounds.minX + bounds.maxX) / 2,
    y: (bounds.minY + bounds.maxY) / 2,
  };
  return centerCameraOn(center, viewport, zoom);
}

/** Linearly interpolates between two camera poses with `t` clamped to `[0, 1]`. */
export function lerpCamera(from: Camera2D, to: Camera2D, t: number): Camera2D {
  const k = clamp01(t);
  return {
    x: from.x + (to.x - from.x) * k,
    y: from.y + (to.y - from.y) * k,
    zoom: from.zoom + (to.zoom - from.zoom) * k,
  };
}

/**
 * Edge-pan direction (`-1`, `0`, or `1` per axis) when a pointer is within `margin` px
 * of the viewport border. Positive moves the camera origin right/down (revealing left/top).
 */
export function edgePanDirection(
  pointer: Point2D,
  viewport: ViewportSize,
  margin = 4,
): Point2D {
  return {
    x: pointer.x <= margin ? 1 : pointer.x >= viewport.width - 1 - margin ? -1 : 0,
    y: pointer.y <= margin ? 1 : pointer.y >= viewport.height - 1 - margin ? -1 : 0,
  };
}

/**
 * Deterministic decaying screen-shake offset at `elapsed` within `[0, duration)`.
 * Returns `null` outside the window or when `amplitude <= 0`.
 */
export function decayShake(
  elapsed: number,
  duration: number,
  amplitude: number,
  options: DecayShakeOptions = {},
): Point2D | null {
  if (elapsed < 0 || elapsed >= duration || duration <= 0 || amplitude <= 0) {
    return null;
  }
  const t = elapsed / duration;
  const fall = amplitude * (1 - t);
  const freqX = options.freqX ?? 7;
  const freqY = options.freqY ?? 5;
  const phaseY = options.phaseY ?? 1;
  const yScale = options.yScale ?? 0.6;
  return {
    x: fall * Math.cos(t * Math.PI * freqX),
    y: fall * yScale * Math.sin(t * Math.PI * freqY + phaseY),
  };
}

/** Picks the stronger of two shake offsets by Euclidean magnitude. */
export function strongestShake(
  a: Point2D | null | undefined,
  b: Point2D | null | undefined,
): Point2D | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return Math.hypot(b.x, b.y) > Math.hypot(a.x, a.y) ? b : a;
}

/**
 * Priority-blended focus camera with optional dim and playback-driven hit shake
 * (generalized from PokeTactics `cameraAt`).
 */
export function evaluateFocusCamera(
  shots: readonly FocusShot[],
  simTime: number,
  viewport: ViewportSize,
  options: EvaluateFocusCameraOptions = {},
): FocusCameraState {
  let best: FocusShot | null = null;
  let bestW = 0;

  for (const shot of shots) {
    if (simTime < shot.t0 || simTime > shot.t1) continue;
    const fadeIn = shot.fadeIn ?? 0.18;
    const fadeOut = shot.fadeOut ?? 0.3;
    const inK = fadeIn > 0 ? clamp01((simTime - shot.t0) / fadeIn) : 1;
    const outK = fadeOut > 0 ? clamp01((shot.t1 - simTime) / fadeOut) : 1;
    const w = easeInOutQuad(Math.min(inK, outK));
    if (
      !best ||
      shot.priority > best.priority ||
      (shot.priority === best.priority && w > bestW)
    ) {
      best = shot;
      bestW = w;
    }
  }

  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  let fx = cx;
  let fy = cy;
  let zoom = 1;
  let dim = 0;
  let kind: string | null = null;

  if (best) {
    const pull = best.pull ?? 0.85;
    fx = cx + (best.focus.x - cx) * (bestW * pull);
    fy = cy + (best.focus.y - cy) * (bestW * pull);
    zoom = 1 + (best.zoom - 1) * bestW;
    kind = best.kind ?? null;

    if (best.dim && best.dim > 0) {
      const dimFrom = best.dimFrom ?? best.t0;
      const dimTo = best.dimTo ?? best.t1;
      if (simTime >= dimFrom && simTime <= dimTo) {
        const dk = Math.min(
          clamp01((simTime - dimFrom) / 0.1),
          clamp01((dimTo - simTime) / 0.2),
        );
        dim = best.dim * dk;
      }
    }
  }

  const maxShake = options.maxShake ?? 12;
  const shakeThreshold = options.shakeThreshold ?? 0.3;
  const playbackTime = options.playbackTime ?? simTime;
  let amp = 0;

  for (const impulse of options.shakes ?? []) {
    const decay = impulse.decay ?? 0.3;
    if (decay <= 0 || impulse.amplitude <= 0) continue;
    const age = simTime - impulse.at;
    if (age < 0 || age >= decay) continue;
    amp = Math.max(amp, impulse.amplitude * (1 - age / decay));
  }
  amp = Math.min(amp, maxShake);

  const shakeX = amp > shakeThreshold ? Math.sin(playbackTime * 97.3) * amp : 0;
  const shakeY =
    amp > shakeThreshold ? Math.cos(playbackTime * 83.1) * amp * 0.6 : 0;

  return { fx, fy, zoom, shakeX, shakeY, dim, kind };
}
