// ui-painted (docs/design/ui-painted.md): the painted theme's map backend. Same interface as the Canvas 2D backend (render, pick,
// lift, invalidate) and the same scene; a gently tilted ground plane (world y × PAINTED_TILT, no elevation, so picking is the flat
// inversion), illustrated terrain cached as world-space chunks (chunks25d.ts with the painted painter), a parchment fog layer
// cached like the flat map's, and painted tokens. Overlays that read well in any style (resource badges, districts, weather,
// trade routes, go-to routes, combat and event effects, debug) reuse the Canvas 2D layer functions.
import { drawSpeciesSprite, drawSpriteFile } from '../sprite-draw.ts';
import { contentForView } from '../../../content/units.ts';
import type { TypeId } from '../../../content/species.ts';
import { hexToIndex } from '../../../core/hex.ts';
import type { Hex } from '../../../core/hex.ts';
import type { PlayerView } from '../../../core/model.ts';
import { ROLE_POKEMON } from '../../../content/roles.ts';
import { HEX_RADIUS, copyShifts, mapSpan, mapTilt, toScreen, toWorld, worldToHex } from '../../camera.ts';
import type { Camera, Point } from '../../camera.ts';
import { drawPokemonSilhouette } from '../../sprites.ts';
import { EMPTY_FRAME } from '../animation.ts';
import type { AnimationFrame, RevealFade } from '../animation.ts';
import { DISTRICT_COLORS, MAX_COLORS, PARTICLE_CAP, YIELD_MIN_RADIUS, blit, cachedLayer, drawDebug, drawEffects, drawFeatures, drawGoTo, drawTradeRoutes, drawWeather, ownerColor } from '../overlays.ts';
import type { Draw, LayerCache, LayerStat, RenderStats, RendererOptions } from '../overlays.ts';
import { createChunkCache } from '../chunks25d.ts';
import { neighbourIndexOf } from '../projection.ts';
import { buildScene, type MapRenderInput, type MapScene, type SceneCity, type SceneUnit, type UnitMarkIdentity } from '../scene.ts';
import { lensToneColor } from '../lens.ts';
import { districtArt, improvementArt } from './works.ts';
import type { WorkArt } from './works.ts';
import type { SceneLens } from '../lens.ts';
import { drawAmbientSky, drawWaterShimmer } from './ambient.ts';
import { drawFogPainted, drawNightShade, fillChart } from './fog.ts';
import { drawSheetEdge, fillPaper } from './paper.ts';
import { DIRECTION_ANGLES, EDGE_CORNERS, SERIF, addHex, alpha, bucket, corner, darken, hexPath, lighten, makeCanvas, spriteCache } from './kit.ts';
import { drawBasePainted } from './terrain.ts';
import { MEDALLION, TOWN, medallionFrame, plate, rememberedTownSprite, townSprite, typeBadge, yieldRow } from './tokens.ts';
import type { TownLook } from './tokens.ts';
import { drawIcon } from '../../map-icons.ts';
import { citadelSprite, rememberedCitadelSprite } from './citadel.ts';
import { counters, mobileCache } from './mobile.ts';
import { roadLinks } from './wash.ts';
import { workSprite } from './atlas.ts';
import { requestSiteArt, loadMapArt, mapArtKey, usesAtlas } from './map-art.ts';

const ROLE_MARK = { settler: '拓', builder: '工', trader: '商' } as const;
/**
 * Below this zoom the painted map is an overview (docs/design/fullscreen-map.md): tile yields, worked-tile marks, resource and
 * spawn badges, faith marks, construction signs and the improvement / district plates are left out; terrain, borders, towns, city
 * banners, units, weather and everything about the current selection stay.
 */
export const FAR_ZOOM = .7;
/** At or above this zoom a remembered unit carries its 「第 N 轮」 label (art-gameplay-next.md phase 1). */
export const GHOST_LABEL_ZOOM = 1.6;
const OUTLINE = '#22170D', BRASS = '#E2BE6E';

/** Camera motion, poses and the ambient clock do not change the public map. The view
 * is replaced on commands. Take a value snapshot of UI inputs (including mutable
 * arrays) so a changed lens, selection, route or inspector never reuses old marks. */
export function paintedSceneCache() {
  let previous: PlayerView | undefined, key = '', scene: MapScene | undefined;
  return (input: MapRenderInput & { camera?: Camera; animation?: AnimationFrame }) => {
    const { view, ...ui } = input;
    delete ui.camera; delete ui.animation;
    const next = mapTilt() + JSON.stringify(ui);
    if (!scene || previous !== view || next !== key) {
      previous = view; key = next; scene = buildScene({ view, ...ui });
    }
    return scene;
  };
}

export type PaintedBackend = {
  render(scene: MapScene, camera: Camera, frame?: AnimationFrame, view?: PlayerView): RenderStats;
  invalidate(): void;
  pick(point: Point, camera: Camera): Hex;
  lift(hex: Hex): number;
};

type Bounds = Point & { halfWidth: number; halfHeight: number };
type Ctx = Draw & { viewer?: number; dpr: number; miniature: boolean; occupied: Bounds[]; northFlags: Map<number, number>; typeOf(unit: UnitMarkIdentity): TypeId | null };
/** Medallion radius (CSS px) for a tile radius. */
const medallionRadius = (radius: number) => Math.max(11, Math.min(25, radius * .5));
/** The medallion centre sits a little above the tile centre; its pole stands on the front of the tile. */
const medallionCentre = (p: Point, radius: number) => ({ x: p.x, y: p.y - radius * .28 });

function disc(g: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string, text: string, ink = '#FFF8E6', ring = OUTLINE) {
  g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = fill; g.fill();
  g.strokeStyle = ring; g.lineWidth = Math.max(1, r * .2); g.stroke();
  if (!text) return;
  g.fillStyle = ink; g.font = `800 ${Math.max(9, Math.round(r * 1.25))}px ${SERIF}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, x, y + r * .06);
}

// Repeated text markers are static. Keep them in the same bounded sprite pool as
// the shields and draw them at device resolution, above the current unit sprite.
const marks = spriteCache<HTMLCanvasElement>(48);
function stampMark(d: Ctx, x: number, y: number, r: number, mark: '✓' | '民') {
  const { dpr } = d, half = Math.ceil(Math.max(r + 2, 8) * dpr);
  const sprite = marks.get(mark + '|' + r + '|' + dpr, () => {
    const { canvas, context } = makeCanvas(2 * half, 2 * half);
    context.setTransform(dpr, 0, 0, dpr, half, half);
    if (mark === '✓') disc(context, 0, 0, r, '#4A4136', mark, '#E8DFC8');
    else disc(context, 0, 0, r, '#F5CF62', mark, OUTLINE);
    return canvas;
  });
  d.context.drawImage(sprite, (Math.round(x * dpr) - half) / dpr, (Math.round(y * dpr) - half) / dpr, 2 * half / dpr, 2 * half / dpr);
}

/** One unit as a medallion flag. `p` is the tile centre (or an animated position). */
type MedallionMarks = { spent?: boolean; hostile?: boolean; enraged?: boolean; status?: string; rank?: number; promotable?: boolean; hp?: { current: number; max: number };
  /** v27 ⑤: a Max raid boss (halo behind the medallion, shield pips over it, HP arc in the phase colour). */
  max?: SceneUnit['max']; /** v27 ②: an exhausted wild Pokémon (grey sprite, sweat-drop mark). */ exhausted?: boolean;
};
/** v27 ⑤ on the medallion: a red-pink Dynamax halo (stacked translucent rings, no shadowBlur; purple-tinged in phase two). */
function maxHalo(g: CanvasRenderingContext2D, c: Point, m: number, phase: 1 | 2) {
  g.save();
  for (const [index, scale] of [1.62, 1.42, 1.24].entries()) {
    g.globalAlpha = .28 + index * .12;
    g.beginPath(); g.arc(c.x, c.y, m * scale, 0, Math.PI * 2);
    g.fillStyle = index === 2 && phase === 2 ? MAX_COLORS.phaseTwo : index === 0 ? MAX_COLORS.red : MAX_COLORS.pink; g.fill();
  }
  g.globalAlpha = 1;
  g.beginPath(); g.arc(c.x, c.y, m * 1.62, 0, Math.PI * 2);
  g.strokeStyle = phase === 2 ? MAX_COLORS.phaseTwo : MAX_COLORS.pink; g.lineWidth = Math.max(2, m * .12); g.stroke();
  g.restore();
}
/** v27 ⑤ on the medallion: shield pips as small hexagon studs along the medallion's upper rim (standing filled, broken dark). */
function maxPips(g: CanvasRenderingContext2D, c: Point, m: number, max: NonNullable<SceneUnit['max']>) {
  if (max.shieldMax <= 0) return;
  const pip = Math.max(3.5, m * .2), step = Math.min(.42, 1.6 / Math.max(1, max.shieldMax - 1)), r = m * 1.32;
  for (let index = 0; index < max.shieldMax; index++) {
    const angle = -Math.PI / 2 + (index - (max.shieldMax - 1) / 2) * step, x = c.x + Math.cos(angle) * r, y = c.y + Math.sin(angle) * r;
    g.beginPath();
    for (let side = 0; side < 6; side++) { const a = (side * 60 - 30) * Math.PI / 180; if (side) g.lineTo(x + Math.cos(a) * pip, y + Math.sin(a) * pip); else g.moveTo(x + Math.cos(a) * pip, y + Math.sin(a) * pip); }
    g.closePath(); g.fillStyle = index < max.shields ? MAX_COLORS.shield : '#2A1A22'; g.fill();
    g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, pip * .3); g.stroke();
  }
}
function medallion(d: Ctx, unit: UnitMarkIdentity, p: Point, o: MedallionMarks = {}, scale = 1) {
  if (!d.onscreen(p)) return;
  const g = d.context, m = medallionRadius(d.radius) * scale, mb = bucket(m * d.dpr), k = m / mb, c = medallionCentre(p, d.radius * scale);
  const extent = m * (o.max ? 1.65 : o.hostile ? 1.5 : 1.14);
  d.occupied.push({ ...c, halfWidth: extent, halfHeight: Math.max(extent, m * 1.16 + (o.hp ? 7 : 0)) });
  if (o.max) maxHalo(g, c, m, o.max.phase);
  const relation = unit.ownerId === d.viewer ? 'self' : o.hostile ? 'hostile' : unit.ownerId === null ? 'wild' : 'peace';
  const frame = medallionFrame({ ownerId: unit.ownerId, relation, spent: Boolean(o.spent) }, mb);
  const rim = o.hostile ? .82 : .92;
  g.drawImage(frame, c.x - MEDALLION.cx * m * rim, c.y - MEDALLION.cy * m * rim, frame.width * k * rim, frame.height * k * rim);
  const box = Math.round(m * 1.93), smoothing = g.imageSmoothingEnabled;
  g.imageSmoothingEnabled = false;
  if (unit.kind === 'pokemon') {
    if (o.exhausted) { g.save(); g.filter = 'grayscale(1) brightness(.9)'; }
    if (!drawSpeciesSprite(g, unit.speciesId, Math.round(c.x - box / 2), Math.round(c.y - box * .56), box)) disc(g, c.x, c.y, m * .5, '#B9A57E', '?', OUTLINE);
    if (o.exhausted) { g.restore(); drawIcon(g, 'exhausted', c.x + m * .78, c.y - m * .9, Math.max(11, m * .7)); }
  } else {
    const role = ROLE_POKEMON[unit.role];
    drawSpriteFile(g, role.sprite, Math.round(c.x - box / 2), Math.round(c.y - box * .55), box);
    if (unit.role === 'settler' && unit.escortId) drawSpeciesSprite(g, unit.escortId, Math.round(c.x - m * 1.25), Math.round(c.y), Math.round(m * .8));
  }
  g.imageSmoothingEnabled = smoothing;
  // Badges: type (or logistics role) lower right, done ✓ lower left, status / enraged upper left, rank and promotion on the right.
  const badge = m * .29;
  if (unit.kind === 'pokemon') {
    const type = d.typeOf(unit);
    if (type) { const rb = bucket(badge * d.dpr), sprite = typeBadge(type, rb), kb = badge / rb; g.drawImage(sprite, c.x + m * .74 - sprite.width * kb / 2, c.y + m * .72 - sprite.height * kb / 2, sprite.width * kb, sprite.height * kb); }
  } else disc(g, c.x + m * .74, c.y + m * .72, badge, '#F2C14E', ROLE_MARK[unit.role], OUTLINE);
  if (o.spent) stampMark(d, c.x - m * .74, c.y + m * .72, badge * .9, '✓');
  if (o.status) disc(g, c.x - m * .74, c.y - m * .74, badge, '#71378F', o.status, '#FFF8E6', '#2A1636');
  if (o.enraged) disc(g, c.x - m * 1.08, c.y - m * .12, badge * .9, '#992E29', '!');
  if (o.promotable) {
    const q = { x: c.x + m * 1.1, y: c.y - m * .18 }, r = badge * .95;
    disc(g, q.x, q.y, r, '#F2C14E', '');
    g.beginPath(); g.moveTo(q.x - r * .5, q.y + r * .3); g.lineTo(q.x, q.y - r * .45); g.lineTo(q.x + r * .5, q.y + r * .3); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.5, r * .3); g.stroke();
  }
  for (let i = 0; i < (o.rank ?? 0); i++) {
    const x = c.x + m * 1.1, y = c.y + m * (.6 - i * .28), w = m * .36;
    g.beginPath(); g.moveTo(x - w / 2, y); g.lineTo(x, y - w * .42); g.lineTo(x + w / 2, y);
    g.strokeStyle = OUTLINE; g.lineWidth = Math.max(3, m * .2); g.lineCap = 'round'; g.stroke();
    g.strokeStyle = '#F2C14E'; g.lineWidth = Math.max(1.5, m * .1); g.stroke();
  }
  if (o.hp) drawHealth(g, o.hp, c.x - m, c.y + m * 1.08, 2 * m);
  if (o.max) maxPips(g, c, m, o.max);
}
/** The boss medallion is larger (the flat map draws the boss at 1.5×). */
const MAX_MEDALLION_SCALE = 1.35;

// On the two northern tiles the small second flag belongs on the OUTSIDE
// shoulder. Leave a population-sized gap even at 1× without changing hit tests.
const populationRadius = (radius: number) => Math.max(7, Math.min(12, radius * .26));
function flagPoint(d: Ctx, index: number, shared = false): Point {
  const p = d.centers[index], side = d.northFlags.get(index);
  if (shared) return { x: p.x + (side ?? 1) * d.radius * .62, y: p.y + d.radius * (side ? .08 : .3) };
  if (!side) return p;
  const clearance = populationRadius(d.radius) + 2 + medallionRadius(d.radius) * 1.12;
  const offset = Math.min(d.radius * .21, Math.max(0, clearance - Math.sqrt(3) * d.radius / 2));
  return { x: p.x + side * offset, y: p.y };
}

// The public unit list is immutable for the lifetime of one built scene. Poses
// stay frame-local, including when the same list crosses the wrap seam.
const unitLayouts = new WeakMap<SceneUnit[], { ordered: SceneUnit[]; front: Map<number, SceneUnit>; counts: Map<number, number> }>();
function drawUnits(d: Ctx, frame: AnimationFrame, camera: Camera) {
  const { context: g, radius, scene } = d, posed = new Set(frame.poses.map(pose => pose.unit.id));
  let layout = unitLayouts.get(scene.units);
  if (!layout) {
    const ordered = [...scene.units].sort((a, b) => a.index - b.index);
    const front = new Map<number, SceneUnit>(), counts = new Map<number, number>();
    for (const item of ordered) {
      counts.set(item.index, (counts.get(item.index) ?? 0) + 1);
      const current = front.get(item.index);
      if (!current || item.selected || (!current.selected && item.unit.kind === 'pokemon')) front.set(item.index, item);
    }
    // The selected token uses the primary slot, including a selected civilian.
    ordered.sort((a, b) => a.index - b.index || Number(front.get(a.index) === a) - Number(front.get(b.index) === b));
    layout = { ordered, front, counts };
    unitLayouts.set(scene.units, layout);
  }
  const { ordered, front, counts } = layout;
  const drawItem = (item: SceneUnit) => {
    const shared = front.get(item.index) !== item;
    const p = flagPoint(d, item.index, shared);
    medallion(d, item.unit, p, { spent: item.actionLeft === 0, hostile: item.hostile, enraged: item.enraged, status: item.status, rank: item.rank, promotable: item.promotable, hp: item.hp,
      max: item.max, exhausted: item.exhausted }, shared ? .6 : item.max ? MAX_MEDALLION_SCALE : 1);
    const count = counts.get(item.index)!;
    if (!shared && count > 1 && d.onscreen(p)) {
      const c = medallionCentre(p, radius), m = medallionRadius(radius);
      const x = Math.round(c.x + m * .86), y = Math.round(c.y - m * .9);
      g.save(); g.beginPath(); g.roundRect(x - 12, y - 8, 24, 16, 6);
      g.fillStyle = '#143b32'; g.fill(); g.strokeStyle = '#f4d18a'; g.lineWidth = 1.5; g.stroke();
      g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#fff7d5'; g.font = '800 12px system-ui';
      g.fillText(`×${count}`, x, y); g.restore();
    }
  };
  // Back to front, so a nearer flag overlaps the one behind it.
  for (const item of ordered) if (!posed.has(item.unit.id)) drawItem(item);
  for (const pose of frame.poses) {
    const s = toScreen(pose.position, camera), point = { x: s.x + d.shift, y: s.y };
    if (!d.onscreen(point)) continue;
    const posedItem = scene.units.find(item => item.unit.id === pose.unit.id), hp = posedItem?.hp;
    const marks: MedallionMarks = posedItem ? {
      hostile: posedItem.hostile, spent: posedItem.actionLeft === 0, status: posedItem.status,
      rank: posedItem.rank, promotable: posedItem.promotable, exhausted: posedItem.exhausted,
      max: posedItem.max, enraged: posedItem.enraged, hp,
    } : {};
    if (pose.alpha !== undefined || pose.grey) {
      g.save(); g.globalAlpha = Math.max(0, Math.min(1, pose.alpha ?? 1));
      if (pose.grey) g.filter = 'grayscale(1) brightness(.8)';
      medallion(d, pose.unit, point, marks); g.restore();
      continue;
    }
    medallion(d, pose.unit, point, marks, pose.scale ?? (posedItem?.max ? MAX_MEDALLION_SCALE : 1));
    if (pose.evolution && pose.evolution.white > 0 && pose.unit.kind === 'pokemon') {
      const m = medallionRadius(radius) * (pose.scale ?? 1), c = medallionCentre(point, radius), box = Math.round(m * 1.93);
      g.save(); g.globalAlpha = Math.min(1, pose.evolution.white);
      drawPokemonSilhouette(g, pose.unit.speciesId, Math.round(c.x - box / 2), Math.round(c.y - box * .56), box);
      g.restore();
    }
  }
}

/** Visual town parameters (population, era, capital, wonders, damage); foreign cities infer a plausible tier from era without leaking hidden pop. */
function cityTownLook(city: SceneCity): TownLook {
  const era = city.era ?? 'early';
  const population = city.population ?? (city.capital ? (era === 'late' ? 11 : era === 'middle' ? 6 : 3) : (era === 'late' ? 7 : era === 'middle' ? 4 : 2));
  return { color: ownerColor(city.ownerId), population, capital: city.capital, wonders: city.wonders ?? 0, era, damage: city.damage ?? 0 };
}
function liveTown(d: Ctx, city: SceneCity, R: number) {
  return (d.miniature ? citadelSprite(d.scene, city, R) : undefined) ?? townSprite(cityTownLook(city), R, d.squash);
}
function drawCities(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d, R = bucket(radius * d.dpr), k = radius / R;
  for (const city of scene.cities) {
    const p = centers[city.index];
    if (!d.onscreen(p)) continue;
    if (city.selected) {
      g.beginPath(); g.ellipse(p.x, p.y + radius * .06 * squash, radius * .95, radius * .7 * squash, 0, 0, Math.PI * 2);
      g.strokeStyle = 'rgba(255,214,110,.35)'; g.lineWidth = radius * .16; g.stroke();
      g.strokeStyle = '#F5CF62'; g.lineWidth = Math.max(2, radius * .05); g.stroke();
    }
    const { town } = liveTown(d, city, R);
    g.drawImage(town, p.x - TOWN.ox * radius, p.y - TOWN.oy * radius, town.width * k, town.height * k);
  }
}
/** Phase 4 / Phase 2: cities out of sight, as last seen — washed into parchment-and-sepia ink on the chart. */
function drawRememberedCities(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d, R = bucket(radius * d.dpr), k = radius / R;
  if (!scene.rememberedCities.length) return;
  g.save(); g.globalAlpha = .82;
  for (const city of scene.rememberedCities) {
    const p = centers[city.index];
    if (!d.onscreen(p)) continue;
    const town = (d.miniature ? rememberedCitadelSprite(scene, city, R) : undefined) ?? rememberedTownSprite(cityTownLook(city), R, squash);
    g.drawImage(town, p.x - TOWN.ox * radius, p.y - TOWN.oy * radius, town.width * k, town.height * k);
  }
  g.restore();
}
/**
 * Phase 4: other civilizations' units out of sight where last seen — a faded flag. Since docs/design/art-gameplay-next.md phase 1 the
 * 「第 N 轮」 under it shows only in the close view (GHOST_LABEL_ZOOM), on the tile under the mouse or the inspected tile; the tooltip
 * and the tile panel always say it.
 */
function drawGhosts(d: Ctx, zoom: number) {
  const { context: g, centers, radius, scene } = d;
  if (!scene.ghosts.length) return;
  const size = Math.max(10, Math.min(13, radius * .3)), near = zoom >= GHOST_LABEL_ZOOM;
  for (const ghost of scene.ghosts) {
    const p = centers[ghost.index];
    if (!d.onscreen(p)) continue;
    g.save(); g.globalAlpha = .45;
    medallion(d, ghost.unit, p, {}, .85);
    g.restore();
    if (!near && ghost.index !== scene.hover && ghost.index !== scene.inspected) continue;
    const label = `第${ghost.round}轮`, y = p.y + radius * .5;
    g.save();
    g.font = `700 ${size}px ${SERIF}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
    g.lineWidth = Math.max(2.5, size * .3); g.strokeStyle = 'rgba(24,14,6,.75)'; g.strokeText(label, p.x, y);
    g.fillStyle = '#F2E2BC'; g.fillText(label, p.x, y);
    g.restore();
  }
}
function drawTownLights(d: Ctx, level: number) {
  const { context: g, centers, radius, scene } = d, R = bucket(radius * d.dpr), k = radius / R;
  g.save(); g.globalAlpha = level; g.globalCompositeOperation = 'lighter';
  for (const city of scene.cities) {
    const p = centers[city.index];
    if (!d.onscreen(p)) continue;
    const { lights } = liveTown(d, city, R);
    g.drawImage(lights, p.x - TOWN.ox * radius, p.y - TOWN.oy * radius, lights.width * k, lights.height * k);
  }
  g.restore();
}

function freeLabel(d: Ctx, box: Bounds) {
  return box.x - box.halfWidth >= 3 && box.x + box.halfWidth <= d.width - 3
    && box.y - box.halfHeight >= 3 && box.y + box.halfHeight <= d.height - 3
    && !d.occupied.some(other => Math.abs(box.x - other.x) < box.halfWidth + other.halfWidth
      && Math.abs(box.y - other.y) < box.halfHeight + other.halfHeight);
}

function healthBar(g: CanvasRenderingContext2D, city: SceneCity, x: number, y: number, width: number) {
  if (!city.hp) return;
  drawHealth(g, city.hp, x, y, width);
}

// Units and banners are composited after night and clouds. Align both backing edges to CSS pixels.
function drawHealth(g: CanvasRenderingContext2D, hp: { current: number; max: number }, x: number, y: number, width: number) {
  const ratio = Math.max(0, Math.min(1, hp.current / hp.max));
  x = Math.round(x); y = Math.round(y); width = Math.round(width);
  g.save();
  g.fillStyle = '#1E1912'; g.beginPath(); g.roundRect(x, y, width, 7, 3.5); g.fill();
  if (ratio < .25) { g.strokeStyle = '#FFE066'; g.lineWidth = 1; g.stroke(); }
  if (ratio > 0) {
    g.fillStyle = ratio <= .5 ? '#F06454' : '#6AD97E';
    g.beginPath(); g.roundRect(x + 1, y + 1, Math.max(3, (width - 2) * ratio), 5, 2.5); g.fill();
  }
  g.restore();
}

/** Reserve the gap between northern flags first. At the top edge use the shoulders, never the gate. */
function compactLabel(d: Ctx, city: SceneCity, p: Point, color: string) {
  const g = d.context, radius = d.radius, r = populationRadius(radius);
  const bar = city.hp ? 8 : 0;
  const x = Math.max(r + 5, Math.min(d.width - r - 5, p.x));
  const north = p.y - radius * .96 - r - bar - Math.min(2, Math.max(0, radius - 23));
  if (p.x < 0 || p.x > d.width || p.y < 0 || p.y > d.height) return;
  const slots = [
    { x, y: north }, { x, y: north - r }, { x, y: p.y - radius * .8 },
    ...[-1, 1].map(side => ({ x: p.x + side * (radius * .86 + r), y: Math.max(r + 5, p.y - radius * .35) })),
    { x, y: Math.max(r + 5, p.y - radius * .45) },
  ];
  const anchor = slots.find(point => freeLabel(d, { x: point.x, y: point.y + bar / 2, halfWidth: r + 1, halfHeight: r + 1 + bar / 2 }));
  if (!anchor) return;
  d.occupied.push({ x: anchor.x, y: anchor.y + bar / 2, halfWidth: r + 2, halfHeight: r + 2 + bar / 2 });
  disc(g, anchor.x, anchor.y, r, darken(color, .52), '', undefined, OUTLINE);
  g.beginPath(); g.arc(anchor.x, anchor.y, r - 1, 0, Math.PI * 2);
  g.strokeStyle = city.selected ? '#FFF0B0' : BRASS; g.lineWidth = 1.5; g.stroke();
  g.font = `800 ${Math.max(10, Math.round(r * 1.25))}px ${SERIF}`;
  g.fillStyle = '#FFF8E6'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(city.population === undefined ? (city.ownerId === null ? '爪' : String(city.ownerId + 1)) : String(city.population), anchor.x, anchor.y + .5, 1.55 * r);
  healthBar(g, city, anchor.x - r, anchor.y + r + 1, r * 2);
}

/** Ribbon banner: civ emblem, population medallion, name in serif, capital star / wonder crown, HP bar when damaged. */
function cityBanner(d: Ctx, city: SceneCity, p: Point) {
  // The name stays at 12 CSS px or more at every zoom (fidelity pass); the ribbon grows to fit it.
  const critical = city.hp && city.hp.current < city.hp.max * .3;
  const g = d.context, radius = d.radius, h = Math.max(20, Math.min(26, radius * .64)), color = critical ? '#f02d29' : ownerColor(city.ownerId), nameSize = Math.max(12, Math.round(h * .6));
  g.font = `700 ${nameSize}px ${SERIF}`;
  const nameWidth = g.measureText(city.name).width, extra = (city.capital ? h * .8 : 0) + (city.wonders ? h * .8 : 0);
  const pop = city.population !== undefined ? h * .95 : 0, width = h * .9 + pop + nameWidth + extra + h * .7;
  const damaged = !!city.hp;
  const left = p.x - width / 2 + h * .25, top = p.y - radius - h - (damaged ? 8 : 2);
  const box = { x: p.x, y: top + h * .5, halfWidth: width / 2 + h * .6, halfHeight: h * .64 + (damaged ? 5 : 1) };
  if (critical || !freeLabel(d, box)) {
    if (!city.hp) { compactLabel(d, city, p, color); return; }
    // Own cities always keep a legible name and defense bar. Prefer an empty shoulder.
    if (p.x < 0 || p.x > d.width || p.y < 0 || p.y > d.height) return;
    const label = critical ? `⚠ ${city.name} ${city.hp.current}` : city.name;
    const w = Math.ceil(g.measureText(label).width) + 16;
    const x = Math.max(w / 2 + 4, Math.min(d.width - w / 2 - 4, p.x));
    const y = Math.max(18, Math.min(d.height - 20, p.y - radius - 14));
    const spots = [{ x, y }, { x, y: p.y + radius + 15 }, { x: x - w * .6, y }, { x: x + w * .6, y }];
    const options = spots.map(point => ({ ...point, halfWidth: w / 2 + 2, halfHeight: 16 }));
    let pos = options.find(option => freeLabel(d, option));
    // When both rows of neighbours are occupied, clear the actual medal and HP bounds.
    // Prefer the closest free edge in the city's column, including at the map seam.
    if (!pos) {
      const { halfWidth, halfHeight } = options[0];
      for (const other of d.occupied) {
        if (Math.abs(other.x - x) >= halfWidth + other.halfWidth) continue;
        for (const side of [-1, 1]) {
          const edge = other.y + side * (other.halfHeight + halfHeight + 1);
          const distance = Math.abs(edge - p.y);
          if (distance < radius + halfHeight || (pos && distance >= Math.abs(pos.y - p.y))) continue;
          const candidate = { x, y: edge, halfWidth, halfHeight };
          if (freeLabel(d, candidate)) pos = candidate;
        }
      }
    }
    pos ??= options[0];
    d.occupied.push(pos);
    g.save(); g.beginPath(); g.roundRect(pos.x - w / 2, pos.y - 13, w, 27, 6);
    g.fillStyle = critical ? '#b51f24' : '#153f35'; g.fill();
    g.strokeStyle = critical ? '#ffb18a' : '#efd08e'; g.lineWidth = 1.5; g.stroke();
    g.fillStyle = '#fff6db'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, pos.x, pos.y - 4);
    healthBar(g, city, pos.x - w / 2 + 4, pos.y + 5, w - 8);
    g.restore(); return;
  }
  d.occupied.push(box);
  // Tails behind the body.
  for (const side of [-1, 1]) {
    const x = side < 0 ? left - h * .15 : left + width - h * .25;
    g.beginPath(); g.moveTo(x, top + h * .2); g.lineTo(x + side * h * .55, top + h * .25); g.lineTo(x + side * h * .32, top + h * .62); g.lineTo(x + side * h * .55, top + h * 1.0); g.lineTo(x, top + h * .95); g.closePath();
    g.fillStyle = darken(color, .4); g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 1; g.stroke();
  }
  g.beginPath(); g.roundRect(left, top, width, h, h * .28);
  const body = g.createLinearGradient(0, top, 0, top + h);
  body.addColorStop(0, darken(color, .46)); body.addColorStop(.55, darken(color, .55)); body.addColorStop(1, darken(color, .64));
  g.fillStyle = body; g.fill();
  g.strokeStyle = OUTLINE; g.lineWidth = 2; g.stroke();
  g.beginPath(); g.roundRect(left + 1.5, top + 1.5, width - 3, h - 3, h * .22); g.strokeStyle = alpha(city.selected ? '#FFF0B0' : BRASS, city.selected ? 1 : .8); g.lineWidth = city.selected ? 1.6 : 1; g.stroke();
  // Emblem: a brass-rimmed civ disc with the number, hanging over the left end.
  const ex = left + h * .1, ey = top + h / 2, er = h * .62;
  g.beginPath(); g.arc(ex, ey, er, 0, Math.PI * 2);
  const emblem = g.createRadialGradient(ex - er * .3, ey - er * .35, er * .1, ex, ey, er);
  emblem.addColorStop(0, darken(color, .44)); emblem.addColorStop(1, darken(color, .62));
  g.fillStyle = emblem; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 2; g.stroke();
  g.beginPath(); g.arc(ex, ey, er - 2, 0, Math.PI * 2); g.strokeStyle = BRASS; g.lineWidth = 1.4; g.stroke();
  g.fillStyle = '#FFF8E6'; g.font = `800 ${Math.round(er * 1.05)}px ${SERIF}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(city.ownerId === null ? '爪' : String(city.ownerId + 1), ex, ey + er * .06);
  let cursor = left + h * .85;
  if (city.population !== undefined) {
    const cx = cursor + h * .42, r = h * .38;
    g.beginPath(); g.arc(cx, ey, r, 0, Math.PI * 2); g.fillStyle = '#FBF1D8'; g.fill(); g.strokeStyle = BRASS; g.lineWidth = 1.2; g.stroke();
    g.fillStyle = '#2A1C0E'; g.font = `800 ${Math.round(h * .52)}px ${SERIF}`; g.fillText(String(city.population), cx, ey + h * .03);
    cursor += pop;
  }
  g.font = `700 ${nameSize}px ${SERIF}`; g.textAlign = 'left';
  g.lineJoin = 'round'; g.lineWidth = Math.max(2, h * .16); g.strokeStyle = 'rgba(24,14,6,.85)'; g.strokeText(city.name, cursor + h * .12, ey + h * .04);
  g.fillStyle = '#FFF8E6'; g.fillText(city.name, cursor + h * .12, ey + h * .04);
  cursor += nameWidth + h * .3;
  const star = (x: number, y: number, r: number, fill: string) => {
    g.beginPath();
    for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, s = i % 2 ? r * .45 : r; g.lineTo(x + Math.cos(a) * s, y + Math.sin(a) * s); }
    g.closePath(); g.fillStyle = fill; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 1; g.stroke();
  };
  if (city.capital) { star(cursor + h * .35, ey, h * .36, '#F6D46A'); cursor += h * .8; }
  if (city.wonders) {
    const x = cursor + h * .35, r = h * .32;
    g.beginPath(); g.moveTo(x - r, ey + r * .6); g.lineTo(x - r, ey - r * .4); g.lineTo(x - r * .45, ey); g.lineTo(x, ey - r * .7); g.lineTo(x + r * .45, ey); g.lineTo(x + r, ey - r * .4); g.lineTo(x + r, ey + r * .6); g.closePath();
    g.fillStyle = '#F6D46A'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 1; g.stroke();
  }
  healthBar(g, city, left + h * .6, top + h + 2, width - h * .9);
}

function drawYields(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d, all = scene.layers.yields && radius >= YIELD_MIN_RADIUS;
  if (!all && radius < 10) return;
  const lowRows = new Set(scene.units.map(item => item.index));
  for (const city of scene.cities) lowRows.add(neighbourIndexOf(scene, city.index, 0));
  const r = Math.max(4.5, Math.min(8.5, radius * .19)), rb = bucket(r * d.dpr), k = r / rb, fog = new Set(scene.fog);
  // Paint the worked-tile outline under the coins, especially at the bridge.
  for (const index of scene.workedTiles) {
    const p = centers[index];
    if (!d.onscreen(p)) continue;
    hexPath(g, p.x, p.y, radius * .92, squash); g.strokeStyle = 'rgba(245,207,98,.75)'; g.lineWidth = Math.max(1.5, radius * .05); g.stroke();
  }
  for (const row of scene.yields) {
    const p = centers[row.index];
    if (!d.onscreen(p) || (!all && !row.inFocus) || (fog.has(row.index) && !row.inFocus)) continue;
    const sprite = yieldRow(row.yields, rb, row.workable);
    if (!sprite) continue;
    const side = d.northFlags.get(row.index);
    const x = p.x + (side ?? 0) * radius * .15;
    const y = p.y + radius * (side ? .65 : lowRows.has(row.index) ? .87 : .55) * squash;
    const halfWidth = sprite.width * k / 2, halfHeight = sprite.height * k / 2;
    d.occupied.push({ x, y, halfWidth, halfHeight });
    g.drawImage(sprite, x - halfWidth, y - halfHeight, sprite.width * k, sprite.height * k);
  }
  for (const index of scene.workedTiles) {
    const p = centers[index];
    if (!d.onscreen(p)) continue;
    stampMark(d, p.x - radius * .52, p.y - radius * .38 * squash, Math.max(5, radius * .16), '民');
  }
}

function edgeSegments(d: Draw, edges: readonly { index: number; direction: number }[], inset = 0): [Point, Point][] {
  const out: [Point, Point][] = [];
  for (const edge of edges) {
    const p = d.centers[edge.index];
    if (!d.onscreen(p)) continue;
    const [a, b] = EDGE_CORNERS[edge.direction], angle = DIRECTION_ANGLES[edge.direction], pa = corner(p, d.radius, d.squash, a), pb = corner(p, d.radius, d.squash, b);
    const nx = -Math.cos(angle) * inset * d.radius, ny = -Math.sin(angle) * d.squash * inset * d.radius;
    out.push([{ x: pa.x + nx, y: pa.y + ny }, { x: pb.x + nx, y: pb.y + ny }]);
  }
  return out;
}
function strokeAll(g: CanvasRenderingContext2D, segments: readonly [Point, Point][], passes: readonly { color: string; width: number; dash?: number[] }[]) {
  if (!segments.length) return;
  const path = new Path2D();
  for (const [a, b] of segments) { path.moveTo(a.x, a.y); path.lineTo(b.x, b.y); }
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const pass of passes) { g.setLineDash(pass.dash ?? []); g.strokeStyle = pass.color; g.lineWidth = pass.width; g.stroke(path); }
  g.setLineDash([]);
}
/** Move range (soft wash and a glowing cyan contour), attack reach (dashed red), targets and district sites. */
function drawInteraction(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d;
  const fill = (indexes: readonly number[], color: string) => {
    g.beginPath(); let any = false;
    for (const index of indexes) if (d.onscreen(centers[index])) { addHex(g, centers[index].x, centers[index].y, radius * .97, squash); any = true; }
    if (any) { g.fillStyle = color; g.fill(); }
  };
  // Phase 5: with a sight-blocking rule, the part of the sight disc hidden behind peaks, volcanoes or forests is shaded (hatched).
  if (scene.sightShadow.length) {
    g.save();
    g.beginPath(); for (const index of scene.sightShadow) if (d.onscreen(centers[index])) addHex(g, centers[index].x, centers[index].y, radius * .98, squash);
    g.fillStyle = 'rgba(28,18,10,.34)'; g.fill(); g.clip();
    g.beginPath();
    for (const index of scene.sightShadow) {
      const p = centers[index];
      if (!d.onscreen(p)) continue;
      for (let k = -2; k <= 2; k++) { const o = k * radius * .38; g.moveTo(p.x - radius + o, p.y + radius * squash); g.lineTo(p.x + radius + o, p.y - radius * squash); }
    }
    g.strokeStyle = 'rgba(255,236,200,.16)'; g.lineWidth = Math.max(1, radius * .035); g.stroke();
    g.restore();
  }
  // Phase 4: what the selected unit sees — a thin dashed ivory outline under the move and attack outlines, a little outside the hex
  // edges, so it still shows next to a move outline that follows the same edges.
  strokeAll(g, edgeSegments(d, scene.sightEdges, -.11), [{ color: 'rgba(20,12,6,.5)', width: Math.max(2.6, radius * .075) },
    { color: 'rgba(255,244,214,.85)', width: Math.max(1.2, radius * .04), dash: [radius * .2, radius * .14] }]);
  fill(scene.attackArea, 'rgba(229,85,74,.1)');
  fill(scene.reachable, 'rgba(160,236,255,.16)');
  strokeAll(g, edgeSegments(d, scene.attackEdges, .04), [{ color: 'rgba(30,8,6,.75)', width: Math.max(4, radius * .14) }, { color: '#FF7A66', width: Math.max(2, radius * .07), dash: [radius * .28, radius * .16] }]);
  strokeAll(g, edgeSegments(d, scene.moveEdges, .04), [{ color: 'rgba(120,226,255,.22)', width: Math.max(7, radius * .3) }, { color: 'rgba(12,36,48,.7)', width: Math.max(4, radius * .14) },
    { color: '#8FE9FF', width: Math.max(2.4, radius * .085) }, { color: 'rgba(255,255,255,.85)', width: Math.max(.8, radius * .025) }]);
  for (const target of scene.targets) {
    const p = centers[target.index];
    if (!d.onscreen(p)) continue;
    const c = medallionCentre(flagPoint(d, target.index), radius), r = medallionRadius(radius) * 1.28, capture = target.mode === 'capture', color = capture ? '#F2B441' : '#FF6B5E';
    g.beginPath(); g.arc(c.x, c.y, r, 0, Math.PI * 2); g.strokeStyle = 'rgba(20,10,6,.8)'; g.lineWidth = Math.max(4, r * .2); g.stroke();
    g.setLineDash([r * .5, r * .28]); g.strokeStyle = target.pending ? '#FFF8E6' : color; g.lineWidth = Math.max(2, r * .1); g.stroke(); g.setLineDash([]);
    for (let q = 0; q < 4; q++) {
      const a = Math.PI / 4 + q * Math.PI / 2;
      g.beginPath(); g.moveTo(c.x + Math.cos(a) * r * .82, c.y + Math.sin(a) * r * .82); g.lineTo(c.x + Math.cos(a) * r * 1.18, c.y + Math.sin(a) * r * 1.18);
      g.strokeStyle = color; g.lineWidth = Math.max(2, r * .12); g.stroke();
    }
    disc(g, c.x - r * .8, c.y + r * .8, Math.max(6, r * .3), color, capture ? '球' : '×', '#20140A');
  }
  for (const site of scene.placement) {
    const p = centers[site.index];
    if (!d.onscreen(p)) continue;
    hexPath(g, p.x, p.y, radius * .94, squash);
    g.fillStyle = site.legal ? 'rgba(242,193,78,.16)' : 'rgba(155,56,51,.12)'; g.fill();
    g.strokeStyle = site.selected ? '#FFF8E6' : site.legal ? '#F2C14E' : '#A66B65'; g.lineWidth = site.selected ? 3 : site.legal ? 2 : 1; g.stroke();
  }
}
function drawSelection(d: Ctx, frame: AnimationFrame) {
  const { context: g, centers, radius, scene, squash } = d;
  if (scene.selectedUnit !== null && !frame.poses.length && d.onscreen(centers[scene.selectedUnit])) {
    const p = centers[scene.selectedUnit], c = medallionCentre(flagPoint(d, scene.selectedUnit), radius), r = medallionRadius(radius) * 1.2;
    g.beginPath(); g.ellipse(p.x, p.y + radius * .5 * squash, radius * .62, radius * .62 * squash * .55, 0, 0, Math.PI * 2);
    g.strokeStyle = 'rgba(255,214,110,.5)'; g.lineWidth = radius * .1; g.stroke();
    g.beginPath(); g.arc(c.x, c.y, r, 0, Math.PI * 2);
    g.strokeStyle = 'rgba(255,214,110,.35)'; g.lineWidth = r * .32; g.stroke();
    g.strokeStyle = OUTLINE; g.lineWidth = r * .14; g.stroke();
    g.strokeStyle = '#F7D36A'; g.lineWidth = r * .08; g.stroke();
  }
  if (scene.inspected !== null && d.onscreen(centers[scene.inspected])) {
    const p = centers[scene.inspected];
    hexPath(g, p.x, p.y, radius * .96, squash); g.fillStyle = 'rgba(255,248,226,.14)'; g.fill();
    g.strokeStyle = OUTLINE; g.lineWidth = 5; g.stroke(); g.strokeStyle = '#FFF0C4'; g.lineWidth = 2.5; g.stroke();
  }
  if (scene.cursor !== null && d.onscreen(centers[scene.cursor])) {
    const p = centers[scene.cursor];
    // A dark underlay keeps the dashed cursor readable on the light blank paper (phase 6) as well as on the land.
    hexPath(g, p.x, p.y, radius * .96, squash); g.strokeStyle = 'rgba(28,16,40,.7)'; g.lineWidth = 4; g.stroke();
    g.setLineDash([5, 3]); g.strokeStyle = '#C6A4FF'; g.lineWidth = 2.2; g.stroke(); g.setLineDash([]);
  }
}
function drawSites(d: Ctx) {
  const { context: g, centers, radius } = d;
  g.save();
  for (const site of d.scene.constructionSites) {
    const p = centers[site.index];
    if (!d.onscreen(p)) continue;
    const x = p.x - radius * .46, y = p.y + radius * .36, r = Math.max(10, radius * .32);
    g.beginPath();
    if (site.category === 'district') g.roundRect(x - r, y - r, r * 2, r * 2, 3);
    else { g.moveTo(x, y - r * 1.25); g.lineTo(x + r * 1.2, y + r); g.lineTo(x - r * 1.2, y + r); g.closePath(); }
    g.fillStyle = '#192B27'; g.fill();
    g.strokeStyle = ownerColor(site.ownerId); g.lineWidth = 2; g.stroke();
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#FFF8E6';
    g.font = `700 ${Math.max(10, Math.round(r))}px ${SERIF}`;
    g.fillText('施', x, y + (site.category === 'district' ? 0 : .26 * r));
  }
  g.restore();
}

/**
 * Improvements and districts. Since docs/design/art-gameplay-next.md phase 2 (sample) the kinds in works.ts are painted into the
 * ground — rows of berry bushes, a mine with its cart, boats and a net, a cluster of district buildings — with an ink version on the
 * remembered chart; the rest keep the parchment plate with their icon (improvements) or the tinted lot with a seal (districts).
 * Under a lens every kind shows as its plate (the lens is a diagram of the map, the plate is its symbol).
 */
function drawPlates(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d;
  const blit = (sprite: HTMLCanvasElement, x: number, y: number, k: number) => g.drawImage(sprite, x - sprite.width * k / 2, y - sprite.height * k / 2, sprite.width * k, sprite.height * k);
  const R = bucket(radius * d.dpr), kR = radius / R, painted = !scene.lens;
  const art = (item: WorkArt, p: Point) => g.drawImage(item.canvas, p.x - item.ox * kR, p.y - item.oy * kR, item.canvas.width * kR, item.canvas.height * kR);
  for (const item of scene.districts) {
    const p = centers[item.index];
    if (!d.onscreen(p)) continue;
    const color = item.ownerId === null ? '#8C8576' : DISTRICT_COLORS[item.kind];
    const work = painted ? (usesAtlas() ? workSprite(item.kind, R, item.memory) : undefined) ?? districtArt(item.kind, color, R, squash, item.memory) : null;
    g.save();
    if (work) {
      if (item.progress !== undefined) g.globalAlpha = .6;
      if (item.ownerId === null) g.filter = 'saturate(0.18)';
      art(work, p);
      g.filter = 'none';
      g.globalAlpha = 1;
      const r = Math.max(9, radius * .46), cy = p.y - radius * .08;
      if (item.progress !== undefined) {
        g.beginPath(); g.arc(p.x, cy, r * 1.22, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * item.progress / 100);
        g.strokeStyle = color; g.lineWidth = Math.max(2.5, r * .2); g.lineCap = 'round'; g.stroke();
      }
      if (item.ownerId === null) disc(g, p.x + r * .9, cy + r * .8, Math.max(6, r * .34), '#5A5348', '停');
      g.restore();
      continue;
    }
    g.globalAlpha = item.memory ? .6 : item.progress !== undefined ? .75 : 1;
    g.beginPath(); g.ellipse(p.x, p.y + radius * .12 * squash, radius * .82, radius * .6 * squash, 0, 0, Math.PI * 2);
    g.fillStyle = alpha(color, .32); g.fill(); g.strokeStyle = alpha(darken(color, .3), .8); g.lineWidth = Math.max(1.5, radius * .05); g.stroke();
    const r = Math.max(9, radius * .46), rb = bucket(r * d.dpr), k = r / rb, cy = p.y - radius * .08;
    blit(plate(color, rb), p.x, cy, k);
    g.imageSmoothingEnabled = false;
    drawIcon(g, item.kind, p.x, cy, r * 1.45);
    g.imageSmoothingEnabled = true;
    if (item.progress !== undefined) {
      g.globalAlpha = 1;
      g.beginPath(); g.arc(p.x, cy, r * 1.22, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * item.progress / 100);
      g.strokeStyle = color; g.lineWidth = Math.max(2.5, r * .2); g.lineCap = 'round'; g.stroke();
    }
    if (item.ownerId === null) disc(g, p.x + r * .9, cy + r * .8, Math.max(6, r * .34), '#5A5348', '停');
    g.restore();
  }
  for (const item of scene.improvements) {
    const p = centers[item.index];
    if (!d.onscreen(p)) continue;
    const work = painted ? (usesAtlas() ? workSprite(item.kind, R, item.dim) : undefined) ?? improvementArt(item.kind, item.index, R, squash, item.dim) : null;
    if (work) {
      g.save();
      art(work, p);
      if (item.damaged) {
        // Pillaged: the work scorched dark, with the damage mark on it.
        g.globalAlpha = .55; g.globalCompositeOperation = 'multiply';
        g.beginPath(); g.ellipse(p.x, p.y + radius * .05 * squash, radius * .62, radius * .46 * squash, 0, 0, Math.PI * 2); g.fillStyle = '#5A2A1E'; g.fill();
        g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
        g.imageSmoothingEnabled = false;
        drawIcon(g, 'damaged', p.x, p.y - radius * .1, Math.max(10, radius * .36));
      }
      g.restore();
      continue;
    }
    const r = Math.max(6, radius * .24), rb = bucket(r * d.dpr), k = r / rb, x = p.x - radius * .5, y = p.y + radius * .18 * squash;
    g.save();
    if (item.dim) g.globalAlpha = .7;
    blit(plate(item.damaged ? '#8E3A30' : '#9A7438', rb), x, y, k);
    g.imageSmoothingEnabled = false;
    drawIcon(g, item.kind, x, y, r * 1.5, item.damaged ? .5 : 1);
    if (item.damaged) drawIcon(g, 'damaged', x, y, r * 1.2);
    g.restore();
  }
}
/**
 * docs/design/art-gameplay-next.md phase 1, an information lens (render/lens.ts): a paper veil fades the map under it, then each tone
 * is a watercolour wash — a translucent fill with the pigment pooled darker along the edge where the wash meets another tone or bare
 * paper — and the lens's pins on top. Cities, units, banners and the selection are drawn after it and stay in full colour.
 */
function drawLens(all: readonly Ctx[], lens: SceneLens) {
  const d = all[0];
  if (!d) return;
  const { context: g, radius, squash, scene } = d;
  g.save();
  g.fillStyle = 'rgba(240,227,196,.46)'; g.fillRect(-8, -8, d.width + 16, d.height + 16);
  const toneAt = new Map(lens.washes.map(item => [item.index, item.tone]));
  const fills = new Map<string, Path2D>(), edges = new Map<string, Path2D>();
  const inset = radius * .08;
  for (const item of all) for (const wash of lens.washes) {
    const p = item.centers[wash.index];
    if (!item.onscreen(p)) continue;
    let fill = fills.get(wash.tone), edge = edges.get(wash.tone);
    if (!fill) { fill = new Path2D(); fills.set(wash.tone, fill); }
    if (!edge) { edge = new Path2D(); edges.set(wash.tone, edge); }
    addHex(fill, p.x, p.y, radius * 1.005, squash);
    for (let direction = 0; direction < 6; direction++) {
      const other = neighbourIndexOf(scene, wash.index, direction);
      if (other >= 0 && toneAt.get(other) === wash.tone) continue;
      const [a, b] = EDGE_CORNERS[direction], angle = DIRECTION_ANGLES[direction], nx = -Math.cos(angle) * inset, ny = -Math.sin(angle) * squash * inset;
      const pa = corner(p, radius, squash, a), pb = corner(p, radius, squash, b);
      edge.moveTo(pa.x + nx, pa.y + ny); edge.lineTo(pb.x + nx, pb.y + ny);
    }
  }
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const [tone, path] of fills) { g.fillStyle = alpha(lensToneColor(lens, tone), .5); g.fill(path); }
  for (const [tone, path] of edges) {
    const color = lensToneColor(lens, tone);
    g.strokeStyle = alpha(color, .35); g.lineWidth = Math.max(3, radius * .2); g.stroke(path);
    g.strokeStyle = alpha(darken(color, .22), .85); g.lineWidth = Math.max(1.2, radius * .055); g.stroke(path);
  }
  for (const item of all) for (const pin of lens.pins) {
    const p = item.centers[pin.index];
    if (!item.onscreen(p)) continue;
    const r = Math.max(9, radius * .3);
    disc(g, p.x + radius * .42, p.y - radius * .46 * squash, r, darken(lensToneColor(lens, pin.tone), .62), pin.text, '#FFF8E6');
  }
  g.restore();
}
function drawBanners(d: Ctx) {
  for (const own of [true, false]) for (const city of d.scene.cities) {
    if (!!city.hp === own && d.onscreen(d.centers[city.index])) cityBanner(d, city, d.centers[city.index]);
  }
  // Phase 4: a remembered city's banner, a little faded. Phase 1 (art-gameplay-next.md): the name only — the round it was last seen
  // is in the tooltip and the tile panel.
  if (!d.scene.rememberedCities.length) return;
  d.context.save(); d.context.globalAlpha = .82;
  for (const city of d.scene.rememberedCities) if (d.onscreen(d.centers[city.index])) cityBanner(d, city, d.centers[city.index]);
  d.context.restore();
}
/**
 * Night (docs/design/fullscreen-map.md phases 3 and 6): a light blue wash over everything, one cool darkening over everything out
 * of sight (fog.ts drawNightShade, cached with the fog layer) and a warm lantern glow just inside the edge of sight — so at night
 * in sight > remembered > blank paper reads at a glance. One overlay per frame however many wrapped copies are drawn.
 */
const nightLevel = (scene: MapScene, frame: AnimationFrame) => Math.max(0, Math.min(1, frame.night ?? (scene.night ? 1 : 0)));
function drawNight(all: readonly Ctx[], frame: AnimationFrame) {
  const d = all[0];
  if (!d) return 0;
  const level = nightLevel(d.scene, frame);
  if (level <= 0) return 0;
  const { context: g, scene, radius, squash } = d;
  g.save(); g.globalAlpha = level;
  // The light wash over everything; the remembered chart's extra darkness is part of the fog layer (fog.ts, `night`), which is
  // cached while the camera holds still, and the unexplored cloud is dark already.
  g.fillStyle = 'rgba(14,22,58,.24)'; g.fillRect(-8, -8, d.width + 16, d.height + 16);
  // The edge of sight: the sides of visible tiles that face a tile out of sight, a little inside the visible tile.
  const glow = new Path2D(), moonlight = usesAtlas() ? new Path2D() : null;
  for (const item of all) for (const tile of scene.tiles) {
    if (!tile.visible || !tile.biome) continue;
    const p = item.centers[tile.index];
    if (!item.onscreen(p)) continue;
    if (moonlight) addHex(moonlight, p.x, p.y, radius + .4, squash);
    for (let direction = 0; direction < 6; direction++) {
      const other = neighbourIndexOf(scene, tile.index, direction);
      if (other < 0 || scene.tiles[other].visible) continue;
      const [a, b] = EDGE_CORNERS[direction], angle = DIRECTION_ANGLES[direction], inset = radius * .1;
      const pa = corner(p, radius, squash, a), pb = corner(p, radius, squash, b), nx = -Math.cos(angle) * inset, ny = -Math.sin(angle) * squash * inset;
      glow.moveTo(pa.x + nx, pa.y + ny); glow.lineTo(pb.x + nx, pb.y + ny);
    }
  }
  // The wash on visible land keeps the darker forest canopies distinct from chart ink.
  if (moonlight) { g.fillStyle = 'rgba(255,235,177,.05)'; g.fill(moonlight); }
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.strokeStyle = 'rgba(255,184,92,.2)'; g.lineWidth = Math.max(4, radius * .2); g.stroke(glow);
  g.strokeStyle = 'rgba(255,212,140,.42)'; g.lineWidth = Math.max(1.2, radius * .05); g.stroke(glow);
  g.restore();
  return level;
}

/** The reveal fade (animation.ts revealTrack): the old look of each changed tile drawn at the fade's remaining opacity. */
function drawRevealFades(g: CanvasRenderingContext2D, scene: MapScene, fades: readonly RevealFade[], copies: readonly Point[][], onscreen: (p: Point) => boolean, radius: number, squash: number) {
  g.save();
  for (const fade of fades) {
    if (fade.alpha <= 0) continue;
    g.globalAlpha = fade.alpha;
    const blank: Point[] = [], chart: Point[] = [];
    for (const centres of copies) {
      for (const index of fade.explored) if (onscreen(centres[index])) blank.push(centres[index]);
      for (const index of fade.visible) if (onscreen(centres[index])) chart.push(centres[index]);
    }
    // Remembered tiles come into sight from under the chart; explored tiles are drawn out of the blank paper.
    if (chart.length) fillChart(g, chart, radius, squash, copies[0][0], scene);
    if (blank.length) fillPaper(g, scene, blank, radius, squash, copies[0][0]);
  }
  g.restore();
}

const nightlessCache = new WeakMap<MapScene, MapScene>();
/** The scene with `night` off, for the base while the night is still fading in (one copy per scene, so the base's caches hold). */
function nightless(scene: MapScene): MapScene {
  let copy = nightlessCache.get(scene);
  if (!copy) { copy = { ...scene, night: false }; nightlessCache.set(scene, copy); }
  return copy;
}

const typeCache = new WeakMap<PlayerView, (unit: UnitMarkIdentity) => TypeId | null>();
function typeReader(view: PlayerView | undefined): (unit: UnitMarkIdentity) => TypeId | null {
  if (!view) return () => null;
  let reader = typeCache.get(view);
  if (!reader) {
    const content = contentForView(view);
    reader = unit => unit.kind === 'pokemon' ? content.species[unit.speciesId]?.typeId ?? null : null;
    typeCache.set(view, reader);
  }
  return reader;
}

// 64-bit FNV-1a over canonical public layer inputs. A view is immutable between commands.
function hash(data: unknown) {
  const text = JSON.stringify(data);
  let hi = 0xcbf29ce4, lo = 0x84222325;
  for (let i = 0; i < text.length; i++) {
    lo = (lo ^ text.charCodeAt(i)) >>> 0;
    const product = lo * 435;
    hi = (Math.imul(hi, 435) + (lo << 8) + Math.floor(product / 4294967296)) >>> 0;
    lo = product >>> 0;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}
const signatures = new WeakMap<PlayerView | MapScene, { terrain: string; fog: string }>();
function signaturesFor(scene: MapScene, view?: PlayerView) {
  const source = view ?? scene, known = signatures.get(source);
  if (known) return known;
  const built = [...scene.improvements, ...scene.districts, ...scene.cities, ...scene.rememberedCities].map(it => it.index);
  const terrain = hash([scene.seed, scene.width, scene.height, !!scene.wrap, view?.playerId, scene.tiles.map(t => t.biome),
    scene.terrain, scene.coastEdges, scene.territoryEdges, built, [...roadLinks(scene)]]);
  const result = { terrain, fog: hash(scene.fog) };
  signatures.set(source, result);
  return result;
}
export function createPaintedRenderer(canvas: HTMLCanvasElement, options: RendererOptions = {}): PaintedBackend {
  // The authored map art (map-art.ts) loads in the background; the procedural props stand in until it is installed.
  void loadMapArt();
  const caching = options.cacheLayers ?? true, chunks = createChunkCache(), mobile = mobileCache();
  // Scratch coordinates are owned by this renderer. Reproject every point on
  // every frame, without allocating a new object per tile per wrapped copy.
  const projected: Point[][] = [];
  function project(scene: MapScene, camera: Camera, slot: number, shift: number) {
    const points = projected[slot] ??= [];
    const { x, y, zoom } = camera;
    points.length = scene.tiles.length;
    for (let i = 0; i < points.length; i++) {
      const p = points[i] ??= { x: 0, y: 0 }, world = scene.tiles[i].world;
      p.x = world.x * zoom + x + shift;
      p.y = world.y * zoom + y;
    }
    return points;
  }
  let phone = false;
  let fog: LayerCache | null = null, generation = 0, lastGeometry = '', zeros = new Float32Array(0);
  return {
    invalidate() { generation++; chunks.clear(); mobile.clear(); fog = null; },
    pick(point, camera) { return worldToHex(toWorld(point, camera)); },
    lift() { return 0; },
    render(scene, camera, frame = EMPTY_FRAME, view) {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('当前浏览器不支持 Canvas 2D。');
      const width = canvas.clientWidth, height = canvas.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
      const deviceWidth = Math.round(width * dpr), deviceHeight = Math.round(height * dpr);
      if (canvas.width !== deviceWidth) canvas.width = deviceWidth;
      if (canvas.height !== deviceHeight) canvas.height = deviceHeight;
      const shakeX = Math.round((frame.shake?.x ?? 0) * dpr), shakeY = Math.round((frame.shake?.y ?? 0) * dpr);
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, deviceWidth, deviceHeight);
      context.setTransform(dpr, 0, 0, dpr, shakeX, shakeY);
      context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
      const radius = HEX_RADIUS * camera.zoom, squash = mapTilt();
      if (zeros.length !== scene.tiles.length) zeros = new Float32Array(scene.tiles.length);
      const centers = project(scene, camera, 0, 0);
      const onscreen = (p: Point) => p.x >= -radius * 1.5 && p.x <= width + radius * 1.5 && p.y >= -radius * 1.5 && p.y <= height + radius * 2;
      const span = scene.wrap ? mapSpan(scene) * camera.zoom : 0;
      const copies = copyShifts(scene, camera, width, radius * 4).map((shift, i) => ({ shift, centers: shift === 0 ? centers : project(scene, camera, i + 1, shift) }));
      if (usesAtlas()) {
        const inView = ({ index }: { index: number }) => scene.tiles[index]?.biome && copies.some(copy => onscreen(copy.centers[index]));
        if (scene.terrain?.landmarks.some(inView)) requestSiteArt('landmarks-atlas');
        if (!scene.lens && camera.zoom >= FAR_ZOOM && (scene.improvements.some(inView) || scene.districts.some(inView))) requestSiteArt('works-districts-atlas');
      }
      const budget = { particles: PARTICLE_CAP }, typeOf = typeReader(view);
      const occupied: Bounds[] = [], miniature = options.citadels?.() ?? false;
      const northFlags = new Map<number, number>();
      for (const city of scene.cities) {
        if (city.population === undefined) continue;
        northFlags.set(neighbourIndexOf(scene, city.index, 2), -1);
        northFlags.set(neighbourIndexOf(scene, city.index, 1), 1);
      }
      const all: Ctx[] = copies.map(copy => ({ viewer: view?.playerId, occupied, miniature, northFlags, context, width, height, radius, centers: copy.centers, onscreen, scene, shift: copy.shift, span, budget, squash, liftAt: () => 0, dpr, typeOf }));
      const indexOf = (hex: Hex) => hexToIndex(hex, scene);
      // Arrival of a texture is a settled frame even with reduced motion and no further ticks.
      const geometry = `${squash}|${deviceWidth}x${deviceHeight}@${dpr}|${camera.x},${camera.y},${camera.zoom}`;
      const viewKey = `${generation}|${mapArtKey()}|${geometry}`;
      const settled = geometry === lastGeometry;
      lastGeometry = geometry;
      const baseArgs = (target: CanvasRenderingContext2D) => ({ context: target, scene: baseScene, lifts: zeros, radius, zoom: camera.zoom, squash, copies: copies.map(copy => copy.centers), width, height, ownerColor });
      const signature = signaturesFor(scene, view);
      // Night (phase 6): once it has fully fallen (no fade playing), its out-of-sight shade on the blank paper and the sheet's margins
      // is baked into the terrain chunks — `night` on the base scene means "bake it" — so panning at night costs no more than by day.
      const bakedNight = scene.night && frame.night === undefined;
      const terrainKey = `${generation}|${mapArtKey()}|${signature.terrain}|n${+bakedNight}`;
      const baseScene = bakedNight === scene.night ? scene : nightless(scene);
      let baseStat: LayerStat;
      if (caching) {
        const small = Math.min(width, height) <= 600 && matchMedia('(pointer: coarse)').matches;
        if (phone !== small) { mobile.clear(); chunks.clear(); phone = small; }
        // The shared desktop chunk guard is narrower than the deckled side margins.
        // Complete the paper underneath them without expanding a single 2.5D chunk.
        if (!phone && !scene.wrap && usesAtlas() && (centers[0].x > -radius*3 || centers.at(-1)!.x < width+radius*3)) {
          drawSheetEdge(context, scene, centers[0], radius, squash, { left: 0, right: width, top: 0, bottom: height }, bakedNight);
        }
        baseStat = (phone ? mobile : chunks).draw({ context, scene: baseScene, lifts: zeros, camera, squash, dpr, shifts: copies.map(copy => copy.shift), width, height, shakeX, shakeY,
          key: phone ? terrainKey + signature.fog : terrainKey, settled, ownerColor, paint: drawBasePainted, fogReach: { rows: 3, cols: 2 } });
        if (baseStat === 'direct') drawBasePainted(baseArgs(context));
      } else { drawBasePainted(baseArgs(context)); baseStat = 'off'; }

      // The parchment chart sits right on the terrain: remembered towns, badges and districts read as notes drawn on it.
      let fogStat: RenderStats['fog'] = 'none';
      const nightNow = Math.round(nightLevel(scene, frame) * 100) / 100;
      if (scene.fog.length || (nightNow > 0 && !bakedNight)) {
        const night = nightNow;
        const paint = (target: CanvasRenderingContext2D) => {
          const args = { context: target, scene, radius, squash, copies: copies.map(copy => copy.centers), onscreen, ownerColor, night };
          if (phone) counters.fogRedraws++;
          drawFogPainted(args); drawNightShade(args, !bakedNight);
        };
        const key = `${viewKey}|${signature.fog}|${terrainKey}|${night}|${bakedNight ? 1 : 0}`;
        if (!caching) { paint(context); fogStat = 'off'; }
        else if (fog?.key === key) { blit(context, fog.canvas, dpr, shakeX, shakeY); fogStat = 'hit'; }
        else if (!settled) { paint(context); fogStat = 'direct'; }
        else { fog = cachedLayer(fog, key, deviceWidth, deviceHeight, dpr, target => { target.imageSmoothingEnabled = true; paint(target); }).cache; blit(context, fog.canvas, dpr, shakeX, shakeY); fogStat = 'miss'; }
      }
      // Sight changes fade in: over tiles just explored the cloud, over tiles just come into sight the parchment, fading out.
      if (frame.reveal?.length) drawRevealFades(context, scene, frame.reveal, copies.map(copy => copy.centers), onscreen, radius, squash);
      // Phase 2 (A6): dynamic ambient water shimmer over the cached terrain without touching terrain or fog caches.
      const ambientTime = frame.ambient;
      if (ambientTime !== undefined) {
        drawWaterShimmer({ context, scene, copies: all, radius, squash, width, height, camera, time: ambientTime, night: nightNow });
      }
      // Reused pixel-icon layers keep their crisp (unsmoothed) scaling.
      context.imageSmoothingEnabled = false;
      const far = camera.zoom < FAR_ZOOM;
      if (!far) {
        const rest = { ...scene, improvements: [], districts: [], constructionSites: [] };
        for (const item of all) drawFeatures({ ...item, scene: rest });
        context.imageSmoothingEnabled = true;
        for (const item of all) drawPlates(item);
      }
      context.imageSmoothingEnabled = true;
      if (scene.lens) drawLens(all, scene.lens);
      if (usesAtlas() && (scene.lens?.id === 'territory' || scene.inspected !== null)) {
        context.save(); context.setLineDash([radius*.10, radius*.09]); context.lineWidth = Math.max(1, radius*.034);
        const sides = new Map(scene.territoryEdges.map(e => [e.index*6+e.direction, e.ownerId]));
        for (const e of scene.territoryEdges) {
          const other = neighbourIndexOf(scene, e.index, e.direction);
          const opposite = sides.get(other*6+(e.direction+3)%6);
          if (opposite === undefined || opposite === e.ownerId) continue;
          if (scene.lens?.id !== 'territory' && scene.inspected !== e.index && scene.inspected !== other) continue;
          const crossing = scene.terrain?.rivers.some(it => it.index === e.index && it.links.includes(e.direction));
          for (const { centers } of all) {
            const p = centers[e.index];
            if (!onscreen(p)) continue;
            const [a,b] = EDGE_CORNERS[e.direction].map(i => corner(p, radius*.91, squash, i));
            context.strokeStyle = lighten(ownerColor(e.ownerId ?? null), .45); context.beginPath(); context.moveTo(a.x,a.y);
            if (crossing) { context.lineTo(a.x*.68+b.x*.32, a.y*.68+b.y*.32); context.moveTo(a.x*.32+b.x*.68, a.y*.32+b.y*.68); }
            context.lineTo(b.x,b.y); context.stroke();
          }
        }
        context.restore();
      }
      for (const item of all) drawTradeRoutes(item);
      for (const item of all) drawCities(item);
      for (const item of all) drawRememberedCities(item);
      // Another lens than 产出 is its own view of the map: the selection's yields wait until it is turned off.
      if (!far && scene.layers.yields && (!scene.lens || scene.lens.id === 'yields')) for (const item of all) drawYields(item);
      for (const item of all) drawWeather(item, frame);
      const night = drawNight(all, frame);
      if (night > 0) for (const item of all) drawTownLights(item, night);
      // Phase 2 (A6): chimney smoke, volcano plumes and slowly drifting cloud shadows above the map, below banners and selection.
      if (ambientTime !== undefined) {
        drawAmbientSky({ context, scene, copies: all, radius, squash, width, height, camera, time: ambientTime, night });
      }
      // External sites carry only public category and faction. Paint after the wash for contrast.
      if (!far && scene.constructionSites.length) for (const item of all) drawSites(item);
      for (const item of all) drawGhosts(item, camera.zoom);
      for (const item of all) drawUnits(item, frame, camera);
      // Use actual projected positions (including animated flags and seam copies) in both art modes.
      if (!far) for (const item of all) for (const badge of scene.badges) {
        const p = item.centers[badge.index], r = Math.max(12, radius * .66) * .56 + (badge.luxury ? 4 : 1);
        if (onscreen(p)) occupied.push({ x: p.x, y: p.y - radius * .5, halfWidth: r, halfHeight: r });
      }
      for (const item of all) drawBanners(item);
      for (const item of all) drawInteraction(item);
      for (const item of all) drawGoTo(item);
      for (const item of all) drawSelection(item, frame);
      if (scene.debug.overlay !== 'none') for (const item of all) drawDebug(item);
      context.imageSmoothingEnabled = false;
      for (const item of all) drawEffects(item, frame, indexOf, camera);
      return { base: baseStat, fog: fogStat, shake: { x: shakeX, y: shakeY }, far };
    },
  };
}
