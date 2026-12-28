// Map canvas pointer, hover tooltip, keyboard navigation, and global hotkey controllers.
import { hexToIndex } from '../../core/hex.ts';
import type { PlayerView } from '../../core/model.ts';
import { neighbourIndexOf } from '../render/projection.ts';
import { edgePanDirection, HEX_RADIUS, tileToScreen, zoomAt } from '../camera.ts';
import type { Camera, Point } from '../camera.ts';
import { previewSummary, targetPreviews } from '../target-preview.ts';
import { describeTile, tileSummary } from '../tile-info.ts';
import { stepKeyboardHex } from './game-shell.ts';

export function localCanvasPoint(canvas: HTMLCanvasElement, event: { clientX: number; clientY: number }): Point {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

/**
 * Painted portraits float above the ground. Mirror painted/backend's flagPoint and
 * medallion geometry here, in CSS pixels. Never change the ground inverse projection.
 * Only live, visible units participate. The last painted row wins overlapping disks.
 */
export function portraitAt(point: Point, view: PlayerView, camera: Camera, selected?: number | null) {
  const r = HEX_RADIUS * camera.zoom, radius = Math.max(11, Math.min(25, r * .5));
  const north = new Map<number, number>();
  for (const city of view.economy.cities) {
    const index = hexToIndex(city.position, view.map)!;
    north.set(neighbourIndexOf(view.map, index, 2), -1);
    north.set(neighbourIndexOf(view.map, index, 1), 1);
  }
  const pokemon = new Set(view.units.filter(u => u.kind === 'pokemon').map(u => hexToIndex(u.position, view.map)));
  const selectedUnit = view.units.find(unit => unit.id === selected);
  const selectedIndex = selectedUnit && hexToIndex(selectedUnit.position, view.map);
  const raid = view.expansion?.raids?.active;
  let hit: { index: number; id: number; own: boolean } | null = null;
  for (const unit of view.units) {
    const index = hexToIndex(unit.position, view.map)!;
    if (hit && hit.index > index) continue;
    // Use the copy nearest the pointer, including at either end of the wrap seam.
    const p = tileToScreen(unit.position, camera, view.map, point.x * 2);
    const side = north.get(index), shared = selectedIndex === index ? unit.id !== selected : unit.kind !== 'pokemon' && pokemon.has(index);
    const scale = shared ? .6 : raid?.unitId === unit.id && raid.max?.shields != null ? 1.35 : 1;
    const clearance = Math.max(7, Math.min(12, r * .26)) + 2 + radius * 1.12;
    const offset = Math.min(r * .21, Math.max(0, clearance - Math.sqrt(3) * r / 2));
    const x = p.x + (shared ? (side ?? 1) * r * .62 : (side ?? 0) * offset);
    const y = p.y + (shared ? r * (side ? .08 : .3) : 0) - r * scale * .28;
    if (Math.hypot(point.x - x, point.y - y) <= radius * scale) {
      hit = { index, id: unit.id, own: unit.ownerId === view.playerId };
    }
  }
  return hit;
}

export type MapPointerOptions = {
  canvas: HTMLCanvasElement;
  camera: Camera;
  getView: () => PlayerView | null;
  pickIndex: (point: Point, view: PlayerView) => number | null;
  isBusy?: () => boolean;
  /** Lowest zoom the wheel and pinch may reach (camera.ts `minZoom`); 0.25 when absent. */
  minZoom?: () => number;
  onDragStart?: () => void;
  onPan: () => void;
  onZoom: () => void;
  onClick: (index: number | null, point: Point) => void;
  onHover?: (event: PointerEvent, point: Point, index: number | null, dragging: boolean) => void;
  onLeave?: () => void;
  onContextMenu?: (event: MouseEvent, point: Point, index: number | null) => void;
};

/** Installs pointer pan/click, wheel zoom, two-finger pinch zoom, hover, and optional contextmenu handlers on a map canvas. */
export function installMapPointerControls(options: MapPointerOptions): void {
  const { canvas, camera, getView, pickIndex } = options;
  let drag: { start: Point; last: Point; moved: boolean } | null = null;
  // Touch pinch: two active touch pointers zoom around their midpoint and pan with it. A pinch never ends in a click.
  const touches = new Map<number, Point>();
  let pinch: { distance: number; mid: Point } | null = null;
  const pinchFrame = () => {
    const [a, b] = [...touches.values()];
    return { distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  const releaseTouch = (event: PointerEvent) => {
    touches.delete(event.pointerId);
    if (touches.size < 2) pinch = null;
  };

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const point = localCanvasPoint(canvas, event);
    if (event.pointerType === 'touch') {
      touches.set(event.pointerId, point);
      if (touches.size === 2) {
        pinch = pinchFrame();
        if (drag && !drag.moved) options.onDragStart?.();
        drag = null;
        canvas.setPointerCapture(event.pointerId);
        return;
      }
      if (touches.size > 2) return;
    }
    drag = { start: point, last: point, moved: false };
    canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener('pointerleave', () => {
    options.onLeave?.();
  });

  canvas.addEventListener('pointermove', event => {
    const point = localCanvasPoint(canvas, event);
    if (event.pointerType === 'touch' && touches.has(event.pointerId)) {
      touches.set(event.pointerId, point);
      if (pinch && touches.size >= 2) {
        const next = pinchFrame();
        camera.x += next.mid.x - pinch.mid.x;
        camera.y += next.mid.y - pinch.mid.y;
        options.onPan();
        zoomAt(camera, next.mid, next.distance / pinch.distance, options.minZoom?.());
        options.onZoom();
        pinch = next;
        return;
      }
      if (touches.size > 1) return;
    }
    const view = getView();
    const dragging = Boolean(drag?.moved);
    if (options.onHover) {
      const index = !dragging && view ? pickIndex(point, view) : null;
      options.onHover(event, point, index, dragging);
    }
    if (!drag) return;
    // A finger wobbles more than a mouse: touch needs a slightly larger move before a tap turns into a pan.
    if (Math.hypot(point.x - drag.start.x, point.y - drag.start.y) > (event.pointerType === 'touch' ? 8 : 4)) {
      if (!drag.moved) options.onDragStart?.();
      drag.moved = true;
    }
    if (drag.moved) {
      camera.x += point.x - drag.last.x;
      camera.y += point.y - drag.last.y;
      options.onPan();
    }
    drag.last = point;
  });

  canvas.addEventListener('pointercancel', event => { releaseTouch(event); drag = null; });

  canvas.addEventListener('pointerup', event => {
    const wasPinching = event.pointerType === 'touch' && (pinch !== null || touches.size > 1);
    releaseTouch(event);
    if (wasPinching) { drag = null; return; }
    const click = drag && !drag.moved;
    drag = null;
    options.onLeave?.();
    if (!click || options.isBusy?.()) return;
    const view = getView();
    if (!view) return;
    const point = localCanvasPoint(canvas, event);
    options.onClick(pickIndex(point, view), point);
  });

  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    zoomAt(camera, localCanvasPoint(canvas, event), Math.exp(-event.deltaY * .001), options.minZoom?.());
    options.onZoom();
  }, { passive: false });

  if (options.onContextMenu) {
    canvas.addEventListener('contextmenu', event => {
      event.preventDefault();
      // A touch long press fires contextmenu while the finger is still down: its pointerup must not also count as a tap.
      drag = null;
      if (options.isBusy?.()) return;
      const view = getView();
      if (!view) return;
      const point = localCanvasPoint(canvas, event);
      options.onContextMenu!(event, point, pickIndex(point, view));
    });
  }
}

export type MapTooltipController = {
  hide(): void;
  resetKey(): void;
  update(event: PointerEvent, point: Point, index: number | null, dragging: boolean): void;
};

export function createMapTooltip(options: {
  canvas: HTMLCanvasElement;
  tooltip: HTMLElement;
  getView: () => PlayerView | null;
  getSelected: () => number | null;
  isGoToMode: () => boolean;
  goToSuffix: (view: PlayerView, unitId: number, index: number) => string;
  /** Hovering with an own unit selected (not in go-to mode): e.g. how many unexplored tiles moving there reveals; '' for none. */
  moveSuffix?: (view: PlayerView, unitId: number, index: number) => string;
}): MapTooltipController {
  const { canvas, tooltip } = options;
  let tooltipKey: string | null = null;
  const hide = () => { tooltip.hidden = true; tooltipKey = null; };
  return {
    hide,
    resetKey() { tooltipKey = null; },
    update(event, point, index, dragging) {
      const view = options.getView();
      if (event.pointerType !== 'mouse' || dragging || !view || index === null) { hide(); return; }
      const selected = options.getSelected();
      const goToMode = options.isGoToMode();
      const key = `${index}:${selected}:${goToMode}:${view.commandSeq}`;
      if (key !== tooltipKey) {
        const preview = previewSummary(targetPreviews(view, selected, index));
        const suffix = selected === null ? '' : goToMode ? options.goToSuffix(view, selected, index) : options.moveSuffix?.(view, selected, index) ?? '';
        tooltip.textContent = tileSummary(describeTile(view, index)) + (preview ? ` · ${preview}` : '') + suffix;
        tooltipKey = key;
      }
      tooltip.hidden = false;
      const x = Math.min(point.x + 16, canvas.clientWidth - tooltip.offsetWidth - 8);
      const y = point.y + 18 + tooltip.offsetHeight > canvas.clientHeight ? point.y - tooltip.offsetHeight - 10 : point.y + 18;
      tooltip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
    },
  };
}

export function installMapKeyboardControls(options: {
  canvas: HTMLCanvasElement;
  camera: Camera;
  getView: () => PlayerView;
  isBusy: () => boolean;
  getSelected: () => number | null;
  getCursor: () => number | null;
  targeting: () => boolean;
  isBlocked: () => boolean;
  onCursorChange: (nextIndex: number) => void;
  onActivate: (index: number, confirmSelection: boolean) => void;
  onEscape: () => void;
  onFit: () => void;
  onFrame: () => void;
  minZoom?: () => number;
}): void {
  const { canvas, camera } = options;
  let cursorMoved = false;
  const resetCursor = () => { cursorMoved = false; };
  canvas.addEventListener('blur', resetCursor);
  canvas.addEventListener('pointerdown', resetCursor);
  canvas.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || options.isBlocked()) return;
    // Shift + arrows pan the camera (installCameraPan); plain arrows move the tile cursor.
    if (event.shiftKey && event.key.startsWith('Arrow')) return;
    if (options.isBusy()) return;
    const view = options.getView();
    const selectedUnit = view.units.find(unit => unit.id === options.getSelected());
    const current = options.getCursor() ?? (selectedUnit ? hexToIndex(selectedUnit.position, view.map) : null);
    const initialUnit = view.units.find(unit => unit.ownerId === view.playerId && unit.kind === 'pokemon')
      ?? view.units.find(unit => unit.ownerId === view.playerId);
    const initialPosition = initialUnit?.position ?? view.economy.cities[0]?.position;
    const fallback = current ?? (initialPosition ? hexToIndex(initialPosition, view.map) : null);
    if (fallback === null) return;
    const stepped = stepKeyboardHex(fallback, event.key, view.map);
    if (stepped !== null) {
      event.preventDefault();
      cursorMoved = true;
      options.onCursorChange(stepped);
    } else if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      && (cursorMoved || options.targeting())) {
      event.preventDefault();
      if (event.repeat) return;
      resetCursor();
      options.onActivate(fallback, true);
    } else if (event.key === 'Escape') {
      resetCursor();
      event.preventDefault();
      options.onEscape();
    } else if (event.key === '+' || event.key === '=' || event.key === '-') {
      event.preventDefault();
      zoomAt(camera, { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }, event.key === '-' ? .9 : 1.1, options.minZoom?.());
      options.onFrame();
    } else if (event.key.toLowerCase() === 'f') {
      event.preventDefault();
      options.onFit();
    }
  });
}

export function installGlobalHotkeys(options: {
  canvas: HTMLCanvasElement;
  showYields: HTMLInputElement;
  getView: () => PlayerView;
  isBusy: () => boolean;
  hasIdleUnits: (view: PlayerView) => boolean;
  onEscape: () => void;
  onEndTurn: (force: boolean) => void;
  turnBlocked: () => boolean;
  onCycleUnit: (step: 1 | -1) => void;
  onSelectCity: (cityId: number | null) => void;
  onOpenResearch: () => void;
  onOpenHelp: () => void;
  onFrame: () => void;
}): void {
  document.addEventListener('keydown', event => {
    const target = event.target as HTMLElement | null;
    if (event.defaultPrevented || event.isComposing || target?.isContentEditable || target?.closest('input, select, textarea, [role="textbox"]')) return;
    // Hotkeys act on the map: not behind an open screen or dialog (Esc and Tab are handled by screens.ts).
    if (document.querySelector('dialog[open]') || !document.querySelector<HTMLElement>('#screen-host')!.hidden) return;
    if (event.key === 'Escape' && target !== options.canvas && !target?.closest('#combat-card') && !document.querySelector('#unit-action-bar .unit-action-menu')) {
      options.onEscape();
      return;
    }
    if (event.key === 'Enter' && !event.altKey && !event.shiftKey) {
      const force = event.ctrlKey || event.metaKey;
      if (event.repeat && target?.closest('#end-turn')) { event.preventDefault(); return; }
      if (options.turnBlocked() || (!force && target?.closest('button, a, summary, [role="button"], [role="menuitem"]'))) return;
      event.preventDefault();
      if (!event.repeat && !options.isBusy()) options.onEndTurn(force);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === ',' || event.key === '.') {
      if (!options.hasIdleUnits(options.getView())) return;
      event.preventDefault();
      if (!options.isBusy()) options.onCycleUnit(event.key === ',' ? -1 : 1);
    } else if (event.key.toLowerCase() === 'c') {
      event.preventDefault();
      options.onSelectCity(options.getView().economy.cities[0]?.id ?? null);
      document.querySelector<HTMLElement>('#city-select')?.focus();
    } else if (event.key.toLowerCase() === 'y') {
      event.preventDefault();
      options.showYields.checked = !options.showYields.checked;
      // The change listener remembers the choice and redraws.
      options.showYields.dispatchEvent(new Event('change'));
    } else if (['r', 't'].includes(event.key.toLowerCase())) {
      event.preventDefault();
      options.onOpenResearch();
    } else if (event.key === '?') {
      event.preventDefault();
      options.onOpenHelp();
    }
  });
}

/**
 * True when the page fills the screen: the Fullscreen API (the toolbar's 全屏 button) or the browser's own full-screen mode (F11,
 * reported as `display-mode: fullscreen`). Window size is not used: a maximised window or a test browser whose `screen` equals
 * its viewport is still a window, and there the screen edge belongs to the tabs, the taskbar and the other monitors.
 */
export function pageIsFullscreen(): boolean {
  return Boolean(document.fullscreenElement) || window.matchMedia?.('(display-mode: fullscreen)').matches === true;
}

/**
 * Continuous camera panning for the desktop map: Shift + arrow keys while held, and the pointer resting on the screen's edge
 * while the page is full screen (in a window the edge belongs to the browser's tabs and the desktop). One rAF loop moves the
 * camera at `speed` CSS px per second while either source is active; nothing runs otherwise.
 */
export function installCameraPan(options: { camera: Camera; isBlocked: () => boolean; onPan: () => void; speed?: number }): void {
  const { camera } = options, speed = options.speed ?? 1100, held = new Set<string>();
  let edge: Point = { x: 0, y: 0 }, last = 0, running = false;
  const direction = (): Point => ({
    x: (held.has('ArrowLeft') ? 1 : 0) - (held.has('ArrowRight') ? 1 : 0) || edge.x,
    y: (held.has('ArrowUp') ? 1 : 0) - (held.has('ArrowDown') ? 1 : 0) || edge.y,
  });
  const step = (now: number) => {
    const d = direction();
    if (!d.x && !d.y || options.isBlocked()) { running = false; return; }
    const dt = Math.min(50, now - last) / 1000;
    last = now;
    camera.x += d.x * speed * dt; camera.y += d.y * speed * dt;
    options.onPan();
    requestAnimationFrame(step);
  };
  const start = () => { if (!running) { running = true; last = performance.now(); requestAnimationFrame(step); } };
  document.addEventListener('keydown', event => {
    if (!event.shiftKey || !event.key.startsWith('Arrow') || event.ctrlKey || event.metaKey || event.altKey) return;
    if ((event.target as HTMLElement | null)?.matches('input, select, textarea, [contenteditable="true"]') || options.isBlocked()) return;
    event.preventDefault();
    held.add(event.key); start();
  });
  document.addEventListener('keyup', event => { if (event.key === 'Shift') held.clear(); else held.delete(event.key); });
  window.addEventListener('blur', () => { held.clear(); edge = { x: 0, y: 0 }; });
  document.addEventListener('pointermove', event => {
    // Not while dragging (a drag pans already), and not over the open side panel, whose scrollbar sits on the right edge.
    const over = event.target instanceof Element ? event.target : null;
    const card = document.querySelector('.context-drawer.has-selection')?.getBoundingClientRect();
    const atCardEdge = card && event.clientX >= card.left && event.clientY >= card.top && event.clientY <= card.bottom;
    if (event.pointerType !== 'mouse' || event.buttons || !pageIsFullscreen() || atCardEdge || over?.closest('#context-drawer')) { edge = { x: 0, y: 0 }; return; }
    edge = edgePanDirection({ x: event.clientX, y: event.clientY }, { width: window.innerWidth, height: window.innerHeight });
    if (edge.x || edge.y) start();
  });
  document.documentElement.addEventListener('pointerleave', () => { edge = { x: 0, y: 0 }; });
}
