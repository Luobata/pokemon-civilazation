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
import type { MapScene, SceneCity, SceneUnit, UnitMarkIdentity } from '../scene.ts';
import { lensToneColor } from '../lens.ts';
import { districtArt, improvementArt } from './works.ts';
import type { WorkArt } from './works.ts';
import type { SceneLens } from '../lens.ts';
import { drawFogPainted, drawNightShade, fillChart } from './fog.ts';
import { fillPaper } from './paper.ts';
import { DIRECTION_ANGLES, EDGE_CORNERS, SERIF, addHex, alpha, bucket, corner, darken, hexPath, lighten } from './kit.ts';
import { drawBasePainted } from './terrain.ts';
import { MEDALLION, TOWN, medallionFrame, plate, townSprite, typeBadge, yieldRow } from './tokens.ts';
import { drawIcon } from '../../map-icons.ts';
import { loadMapArt, mapArtKey } from './map-art.ts';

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

export type PaintedBackend = {
  render(scene: MapScene, camera: Camera, frame?: AnimationFrame, view?: PlayerView): RenderStats;
  invalidate(): void;
  pick(point: Point, camera: Camera): Hex;
  lift(hex: Hex): number;
};

type Ctx = Draw & { dpr: number; typeOf(unit: UnitMarkIdentity): TypeId | null };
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

/** One unit as a medallion flag. `p` is the tile centre (or an animated position). */
type MedallionMarks = { spent?: boolean; hostile?: boolean; enraged?: boolean; status?: string; rank?: number; promotable?: boolean; hp?: { current: number; max: number };
  /** v27 ⑤: a Max raid boss (halo behind the medallion, shield pips over it, HP arc in the phase colour). */
  max?: SceneUnit['max']; /** v27 ②: an exhausted wild Pokémon (grey sprite, sweat-drop mark). */ exhausted?: boolean;
  /** v28 §1-A: standing order mark above the medallion. */ stance?: SceneUnit['stance']; dug?: number };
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
  if (o.max) maxHalo(g, c, m, o.max.phase);
  const frame = medallionFrame({ ownerId: unit.ownerId, color: ownerColor(unit.ownerId), hostile: Boolean(o.hostile), spent: Boolean(o.spent) }, mb);
  g.drawImage(frame, c.x - MEDALLION.cx * m, c.y - MEDALLION.cy * m, frame.width * k, frame.height * k);
  const box = Math.round(m * 1.62), smoothing = g.imageSmoothingEnabled;
  g.imageSmoothingEnabled = false;
  if (unit.kind === 'pokemon') {
    if (o.exhausted) { g.save(); g.filter = 'grayscale(1) brightness(.9)'; }
    if (!drawSpeciesSprite(g, unit.speciesId, Math.round(c.x - box / 2), Math.round(c.y - box * .56), box)) disc(g, c.x, c.y, m * .5, '#B9A57E', '?');
    if (o.exhausted) { g.restore(); drawIcon(g, 'exhausted', c.x + m * .78, c.y - m * .9, Math.max(11, m * .7)); }
  } else {
    const role = ROLE_POKEMON[unit.role];
    drawSpriteFile(g, role.sprite, Math.round(c.x - box / 2), Math.round(c.y - box * .55), box);
    if (unit.role === 'settler' && unit.escortId) drawSpeciesSprite(g, unit.escortId, Math.round(c.x - m * 1.25), Math.round(c.y), Math.round(m * .8));
  }
  g.imageSmoothingEnabled = smoothing;
  // Badges: type (or logistics role) lower right, done ✓ lower left, status / enraged upper left, rank and promotion on the right.
  const badge = m * .34;
  if (unit.kind === 'pokemon') {
    const type = d.typeOf(unit);
    if (type) { const rb = bucket(badge * d.dpr), sprite = typeBadge(type, rb), kb = badge / rb; g.drawImage(sprite, c.x + m * .74 - sprite.width * kb / 2, c.y + m * .72 - sprite.height * kb / 2, sprite.width * kb, sprite.height * kb); }
  } else disc(g, c.x + m * .74, c.y + m * .72, badge, '#F2C14E', ROLE_MARK[unit.role], OUTLINE);
  if (o.spent) disc(g, c.x - m * .74, c.y + m * .72, badge * .9, '#4A4136', '✓', '#E8DFC8');
  if (o.status) disc(g, c.x - m * .74, c.y - m * .74, badge, '#9A4FC0', o.status, '#FFF8E6', '#2A1636');
  if (o.enraged) disc(g, c.x - m * 1.08, c.y - m * .12, badge * .9, '#C0473E', '!');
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
  if (o.hp) {
    // Health as an arc under the ring.
    const r = m * 1.12, from = Math.PI * 5 / 6, sweep = Math.PI * 2 / 3, share = Math.max(0, Math.min(1, o.hp.current / o.hp.max));
    g.lineCap = 'round';
    g.beginPath(); g.arc(c.x, c.y, r, from, from - sweep, true); g.strokeStyle = 'rgba(20,14,8,.9)'; g.lineWidth = Math.max(4, m * .24); g.stroke();
    g.beginPath(); g.arc(c.x, c.y, r, from, from - sweep * share, true);
    g.strokeStyle = o.max ? (o.max.phase === 2 ? MAX_COLORS.phaseTwo : MAX_COLORS.pink) : share * 2 < 1 ? '#E0604F' : '#7FD08A'; g.lineWidth = Math.max(2, m * .13); g.stroke();
  }
  if (o.max) maxPips(g, c, m, o.max);
  if (o.stance) stanceMark(g, c, m, o.stance, o.dug ?? 0);
}
/** v28 §1-A: a small mark on the medallion's crown — a brass shield with one pip per round dug in, an open eye, or "Zz". */
function stanceMark(g: CanvasRenderingContext2D, c: Point, m: number, stance: NonNullable<SceneUnit['stance']>, dug: number) {
  const x = c.x, y = c.y - m * 1.16, s = Math.max(6, m * .42);
  g.save();
  g.lineJoin = 'round'; g.lineCap = 'round';
  if (stance === 'fortify') {
    g.beginPath(); g.moveTo(x - s * .8, y - s * .7); g.lineTo(x + s * .8, y - s * .7); g.lineTo(x + s * .8, y); g.quadraticCurveTo(x + s * .7, y + s * .75, x, y + s); g.quadraticCurveTo(x - s * .7, y + s * .75, x - s * .8, y); g.closePath();
    g.fillStyle = dug ? '#D7AE58' : '#8C7650'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1.2, s * .18); g.stroke();
    for (let k = 0; k < dug; k++) { g.beginPath(); g.arc(x + (k - (dug - 1) / 2) * s * .55, y - s * .08, Math.max(1.2, s * .17), 0, Math.PI * 2); g.fillStyle = OUTLINE; g.fill(); }
  } else if (stance === 'alert') {
    disc(g, x, y, s * .95, '#E7C35A', '');
    g.beginPath(); g.moveTo(x - s * .62, y); g.quadraticCurveTo(x, y - s * .55, x + s * .62, y); g.quadraticCurveTo(x, y + s * .55, x - s * .62, y); g.closePath();
    g.fillStyle = '#FFF8E6'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = Math.max(1, s * .14); g.stroke();
    g.beginPath(); g.arc(x, y, s * .2, 0, Math.PI * 2); g.fillStyle = OUTLINE; g.fill();
  } else {
    g.font = `800 ${Math.round(s * 1.15)}px ${SERIF}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineWidth = Math.max(2, s * .3); g.strokeStyle = 'rgba(24,14,6,.85)'; g.strokeText('Zz', x, y);
    g.fillStyle = '#E8E2FF'; g.fillText('Zz', x, y);
  }
  g.restore();
}
/** The boss medallion is larger (the flat map draws the boss at 1.5×). */
const MAX_MEDALLION_SCALE = 1.35;

function drawUnits(d: Ctx, frame: AnimationFrame, camera: Camera) {
  const { context: g, centers, radius, scene } = d, posed = new Set(frame.poses.map(pose => pose.unit.id));
  const pokemonTiles = new Set(scene.units.filter(item => item.unit.kind === 'pokemon').map(item => item.index));
  const drawItem = (item: SceneUnit) => {
    const shared = item.unit.kind !== 'pokemon' && pokemonTiles.has(item.index), base = centers[item.index];
    const p = shared ? { x: base.x + radius * .62, y: base.y + radius * .3 } : base;
    medallion(d, item.unit, p, { spent: item.actionLeft === 0 && !item.stance, hostile: item.hostile, enraged: item.enraged, status: item.status, rank: item.rank, promotable: item.promotable, hp: item.hp,
      max: item.max, exhausted: item.exhausted, stance: item.stance, dug: item.dug }, shared ? .6 : item.max ? MAX_MEDALLION_SCALE : 1);
  };
  // Back to front, so a nearer flag overlaps the one behind it.
  for (const item of [...scene.units].sort((a, b) => a.index - b.index)) if (!posed.has(item.unit.id)) drawItem(item);
  for (const pose of frame.poses) {
    const s = toScreen(pose.position, camera), point = { x: s.x + d.shift, y: s.y };
    if (!d.onscreen(point)) continue;
    const posedItem = scene.units.find(item => item.unit.id === pose.unit.id), hp = posedItem?.hp;
    if (pose.alpha !== undefined || pose.grey) {
      g.save(); g.globalAlpha = Math.max(0, Math.min(1, pose.alpha ?? 1));
      if (pose.grey) g.filter = 'grayscale(1) brightness(.8)';
      medallion(d, pose.unit, point); g.restore();
      continue;
    }
    medallion(d, pose.unit, point, { hp, max: posedItem?.max }, pose.scale ?? (posedItem?.max ? MAX_MEDALLION_SCALE : 1));
    if (pose.evolution && pose.evolution.white > 0 && pose.unit.kind === 'pokemon') {
      const m = medallionRadius(radius) * (pose.scale ?? 1), c = medallionCentre(point, radius), box = Math.round(m * 1.62);
      g.save(); g.globalAlpha = Math.min(1, pose.evolution.white);
      drawPokemonSilhouette(g, pose.unit.speciesId, Math.round(c.x - box / 2), Math.round(c.y - box * .56), box);
      g.restore();
    }
  }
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
    const { town } = townSprite({ color: ownerColor(city.ownerId), population: city.population ?? 3, capital: city.capital, wonders: city.wonders ?? 0 }, R, squash);
    g.drawImage(town, p.x - TOWN.ox * radius, p.y - TOWN.oy * radius, town.width * k, town.height * k);
  }
}
/** Phase 4: cities out of sight, as last seen — the town drawn faint on the chart (its banner says when it was seen). */
function drawRememberedCities(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d, R = bucket(radius * d.dpr), k = radius / R;
  if (!scene.rememberedCities.length) return;
  g.save(); g.globalAlpha = .5;
  for (const city of scene.rememberedCities) {
    const p = centers[city.index];
    if (!d.onscreen(p)) continue;
    const { town } = townSprite({ color: ownerColor(city.ownerId), population: 3, capital: city.capital, wonders: 0 }, R, squash);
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
  const { context: g, centers, radius, scene, squash } = d, R = bucket(radius * d.dpr), k = radius / R;
  g.save(); g.globalAlpha = level; g.globalCompositeOperation = 'lighter';
  for (const city of scene.cities) {
    const p = centers[city.index];
    if (!d.onscreen(p)) continue;
    const { lights } = townSprite({ color: ownerColor(city.ownerId), population: city.population ?? 3, capital: city.capital, wonders: city.wonders ?? 0 }, R, squash);
    g.drawImage(lights, p.x - TOWN.ox * radius, p.y - TOWN.oy * radius, lights.width * k, lights.height * k);
  }
  g.restore();
}

/** Ribbon banner: civ emblem, population medallion, name in serif, capital star / wonder crown, HP bar when damaged. */
function cityBanner(d: Ctx, city: SceneCity, p: Point) {
  // The name stays at 12 CSS px or more at every zoom (fidelity pass); the ribbon grows to fit it.
  const g = d.context, radius = d.radius, h = Math.max(20, Math.min(26, radius * .64)), color = ownerColor(city.ownerId), nameSize = Math.max(12, Math.round(h * .6));
  g.font = `700 ${nameSize}px ${SERIF}`;
  const nameWidth = g.measureText(city.name).width, extra = (city.capital ? h * .8 : 0) + (city.wonders ? h * .8 : 0);
  const pop = city.population !== undefined ? h * .95 : 0, width = h * .9 + pop + nameWidth + extra + h * .7;
  const left = p.x - width / 2 + h * .25, top = p.y - radius - h * .5;
  // Tails behind the body.
  for (const side of [-1, 1]) {
    const x = side < 0 ? left - h * .15 : left + width - h * .25;
    g.beginPath(); g.moveTo(x, top + h * .2); g.lineTo(x + side * h * .55, top + h * .25); g.lineTo(x + side * h * .32, top + h * .62); g.lineTo(x + side * h * .55, top + h * 1.0); g.lineTo(x, top + h * .95); g.closePath();
    g.fillStyle = darken(color, .4); g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 1; g.stroke();
  }
  g.beginPath(); g.roundRect(left, top, width, h, h * .28);
  const body = g.createLinearGradient(0, top, 0, top + h);
  body.addColorStop(0, lighten(color, .12)); body.addColorStop(.55, darken(color, .12)); body.addColorStop(1, darken(color, .42));
  g.fillStyle = body; g.fill();
  g.strokeStyle = OUTLINE; g.lineWidth = 2; g.stroke();
  g.beginPath(); g.roundRect(left + 1.5, top + 1.5, width - 3, h - 3, h * .22); g.strokeStyle = alpha(city.selected ? '#FFF0B0' : BRASS, city.selected ? 1 : .8); g.lineWidth = city.selected ? 1.6 : 1; g.stroke();
  // Emblem: a brass-rimmed civ disc with the number, hanging over the left end.
  const ex = left + h * .1, ey = top + h / 2, er = h * .62;
  g.beginPath(); g.arc(ex, ey, er, 0, Math.PI * 2);
  const emblem = g.createRadialGradient(ex - er * .3, ey - er * .35, er * .1, ex, ey, er);
  emblem.addColorStop(0, lighten(color, .35)); emblem.addColorStop(1, darken(color, .3));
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
  // v28 §1-D: the governor's vermilion seal hanging under the right end (faint while the governor travels).
  if (city.governor) {
    const s = h * .78, x = left + width - s * .9, y = top + h * .78;
    g.save(); g.globalAlpha = city.governor.arrived ? 1 : .55;
    g.beginPath(); g.roundRect(x, y, s, s, s * .18); g.fillStyle = '#B8322A'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 1.4; g.stroke();
    g.beginPath(); g.roundRect(x + 2, y + 2, s - 4, s - 4, s * .12); g.strokeStyle = 'rgba(255,236,214,.85)'; g.lineWidth = 1; g.stroke();
    g.fillStyle = '#FFF1DE'; g.font = `800 ${Math.round(s * .62)}px ${SERIF}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(city.governor.mark, x + s / 2, y + s * .54);
    g.restore(); g.textAlign = 'left';
  }
  if (city.wonders) {
    const x = cursor + h * .35, r = h * .32;
    g.beginPath(); g.moveTo(x - r, ey + r * .6); g.lineTo(x - r, ey - r * .4); g.lineTo(x - r * .45, ey); g.lineTo(x, ey - r * .7); g.lineTo(x + r * .45, ey); g.lineTo(x + r, ey - r * .4); g.lineTo(x + r, ey + r * .6); g.closePath();
    g.fillStyle = '#F6D46A'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 1; g.stroke();
  }
  if (city.hp && city.hp.current < city.hp.max) {
    const barTop = top + h + 2, barLeft = left + h * .6, barWidth = width - h * .9;
    g.fillStyle = 'rgba(20,14,8,.9)'; g.beginPath(); g.roundRect(barLeft, barTop, barWidth, 5, 2.5); g.fill();
    g.fillStyle = city.hp.current * 2 < city.hp.max ? '#E0604F' : '#7FD08A'; g.beginPath(); g.roundRect(barLeft + 1, barTop + 1, (barWidth - 2) * city.hp.current / city.hp.max, 3, 1.5); g.fill();
  }
}

function drawYields(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d, all = scene.layers.yields && radius >= YIELD_MIN_RADIUS;
  if (!all && radius < 10) return;
  const r = Math.max(4.5, Math.min(8.5, radius * .19)), rb = bucket(r * d.dpr), k = r / rb, fog = new Set(scene.fog);
  for (const row of scene.yields) {
    const p = centers[row.index];
    if (!d.onscreen(p) || (!all && !row.inFocus) || (fog.has(row.index) && !row.inFocus)) continue;
    const sprite = yieldRow(row.yields, rb);
    if (!sprite) continue;
    g.save(); if (!row.workable) g.globalAlpha = .45;
    g.drawImage(sprite, p.x - sprite.width * k / 2, p.y + radius * .55 * squash - sprite.height * k / 2, sprite.width * k, sprite.height * k);
    g.restore();
  }
  for (const index of scene.workedTiles) {
    const p = centers[index];
    if (!d.onscreen(p)) continue;
    hexPath(g, p.x, p.y, radius * .92, squash); g.strokeStyle = 'rgba(245,207,98,.75)'; g.lineWidth = Math.max(1.5, radius * .05); g.stroke();
    disc(g, p.x - radius * .52, p.y - radius * .38 * squash, Math.max(5, radius * .16), '#F5CF62', '民', OUTLINE);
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
    const c = medallionCentre(p, radius), r = medallionRadius(radius) * 1.28, capture = target.mode === 'capture', color = capture ? '#F2B441' : '#FF6B5E';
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
    const p = centers[scene.selectedUnit], c = medallionCentre(p, radius), r = medallionRadius(radius) * 1.2;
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
/**
 * v28 §1-B: roads as trodden dirt lines from the tile centre towards each neighbouring road or city (level 2 with stone edges);
 * a remembered road is a firm ink dash on the chart. A lone road tile is a short track mark.
 */
function drawRoads(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d;
  if (!scene.roads?.length) return;
  g.save(); g.lineCap = 'round'; g.lineJoin = 'round';
  for (const road of scene.roads) {
    const p = centers[road.index];
    if (!d.onscreen(p)) continue;
    const links = road.links.length ? road.links : [0, 3];
    const ends = links.map(direction => { const angle = DIRECTION_ANGLES[direction]; return { x: p.x + Math.cos(angle) * radius * .87, y: p.y + Math.sin(angle) * radius * .87 * squash }; });
    const trace = () => { g.beginPath(); for (const end of ends) { g.moveTo(p.x, p.y); g.lineTo(end.x, end.y); } };
    if (road.memory) {
      trace(); g.setLineDash([radius * .16, radius * .12]); g.strokeStyle = 'rgba(74,48,26,.78)'; g.lineWidth = Math.max(1.2, radius * .07); g.stroke(); g.setLineDash([]);
      continue;
    }
    if (road.tier >= 2) { trace(); g.strokeStyle = 'rgba(70,62,52,.8)'; g.lineWidth = Math.max(3, radius * .26); g.stroke(); }
    trace(); g.strokeStyle = road.tier >= 2 ? '#B9AC93' : 'rgba(139,101,62,.88)'; g.lineWidth = Math.max(2, radius * (road.tier >= 2 ? .18 : .16)); g.stroke();
    trace(); g.strokeStyle = road.tier >= 2 ? 'rgba(232,224,204,.6)' : 'rgba(214,180,128,.55)'; g.lineWidth = Math.max(1, radius * .05);
    g.setLineDash(road.tier >= 2 ? [radius * .1, radius * .08] : []); g.stroke(); g.setLineDash([]);
  }
  g.restore();
}
/** v28 §1-C: fertile soil as fine speckles (ash grey / river-silt brown), drawn under the plates. */
function drawSoil(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d;
  for (const item of scene.disasters?.soil ?? []) {
    const p = centers[item.index];
    if (!d.onscreen(p)) continue;
    g.fillStyle = item.source === 'ash' ? 'rgba(52,46,42,.62)' : 'rgba(118,84,44,.62)';
    for (let k = 0; k < 4 + item.food * 3; k++) {
      const a = (item.index * 37 + k * 83) % 360 * Math.PI / 180, r = radius * (.2 + ((item.index * 13 + k * 29) % 50) / 100);
      g.beginPath(); g.arc(p.x + Math.cos(a) * r, p.y + Math.sin(a) * r * squash, Math.max(1, radius * .035), 0, Math.PI * 2); g.fill();
    }
  }
}
const DISASTER_GLYPHS = { eruption: '火', flood: '洪', blizzard: '雪', sandstorm: '沙' } as const;
/** v28 §1-C: storms as a pale (snow) or rust (sand) veil with flakes / wind streaks; announced disasters as red hatching. Under the units. */
function drawDisasters(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d;
  const ledger = scene.disasters;
  if (!ledger || (!ledger.storms.length && !ledger.warnings.length)) return;
  g.save();
  for (const item of ledger.storms) {
    const p = centers[item.index];
    if (!d.onscreen(p)) continue;
    const snow = item.kind === 'blizzard';
    g.save(); hexPath(g, p.x, p.y, radius * .98, squash); g.clip();
    g.fillStyle = snow ? 'rgba(236,244,255,.58)' : 'rgba(176,104,38,.42)'; g.fillRect(p.x - radius, p.y - radius, radius * 2, radius * 2);
    g.lineCap = 'round';
    for (let k = 0; k < 10; k++) {
      const x = p.x + radius * (((item.index * 17 + k * 41) % 100) / 100 - .5) * 1.7, y = p.y + radius * (((item.index * 29 + k * 53) % 100) / 100 - .5) * 1.5 * squash;
      g.beginPath();
      if (snow) { const r = radius * .075; g.strokeStyle = 'rgba(255,255,255,.95)'; g.lineWidth = Math.max(1.2, radius * .04); for (let a = 0; a < 3; a++) { const t = a * Math.PI / 3; g.moveTo(x - Math.cos(t) * r, y - Math.sin(t) * r); g.lineTo(x + Math.cos(t) * r, y + Math.sin(t) * r); } }
      else { g.strokeStyle = k % 2 ? 'rgba(92,52,18,.7)' : 'rgba(246,214,160,.75)'; g.lineWidth = Math.max(1.4, radius * .05); g.moveTo(x - radius * .3, y + radius * .04); g.quadraticCurveTo(x, y - radius * .06, x + radius * .3, y - radius * .02); }
      g.stroke();
    }
    g.restore();
    hexPath(g, p.x, p.y, radius * .96, squash); g.strokeStyle = snow ? 'rgba(120,150,190,.85)' : 'rgba(120,64,20,.85)'; g.lineWidth = Math.max(1.2, radius * .05); g.stroke();
  }
  for (const item of ledger.warnings) {
    const p = centers[item.index];
    if (!d.onscreen(p)) continue;
    g.save(); hexPath(g, p.x, p.y, radius * .96, squash); g.clip();
    g.fillStyle = 'rgba(214,58,46,.16)'; g.fillRect(p.x - radius, p.y - radius, radius * 2, radius * 2);
    g.strokeStyle = 'rgba(196,42,34,.55)'; g.lineWidth = Math.max(1, radius * .05);
    g.beginPath(); for (let k = -4; k <= 4; k++) { const o = k * radius * .28; g.moveTo(p.x + o - radius, p.y + radius); g.lineTo(p.x + o + radius, p.y - radius); } g.stroke();
    g.restore();
    hexPath(g, p.x, p.y, radius * .96, squash); g.strokeStyle = 'rgba(176,30,26,.85)'; g.lineWidth = Math.max(1.5, radius * .06); g.stroke();
  }
  g.restore();
}
/** v28 §1-C: the alarm disc of an announced disaster and the glyph of a storm, on the centre tile, above the units (never hidden by one). */
function drawDisasterMarks(d: Ctx) {
  const { context: g, centers, radius, scene, squash } = d;
  const ledger = scene.disasters;
  if (!ledger) return;
  const marks = [...ledger.warnings.filter(item => item.center).map(item => ({ index: item.index, kind: item.kind, alarm: true })),
    ...ledger.storms.filter(item => item.center).map(item => ({ index: item.index, kind: item.kind, alarm: false }))];
  g.save(); g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const mark of marks) {
    const p = centers[mark.index];
    if (!d.onscreen(p)) continue;
    const r = Math.max(10, radius * .3), x = p.x - radius * .46, y = p.y - radius * .5 * squash;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2);
    g.fillStyle = mark.alarm ? '#D7443A' : mark.kind === 'blizzard' ? '#5E86B8' : '#A2602A'; g.fill(); g.strokeStyle = OUTLINE; g.lineWidth = 2; g.stroke();
    g.font = `700 ${Math.round(r * 1.1)}px ${SERIF}`; g.fillStyle = '#FFF4E0'; g.fillText(DISASTER_GLYPHS[mark.kind], x, y + r * .05);
    if (mark.alarm) {
      g.beginPath(); g.arc(x + r * .85, y - r * .8, r * .42, 0, Math.PI * 2); g.fillStyle = '#FFF4E0'; g.fill(); g.strokeStyle = '#8E1F18'; g.lineWidth = 1.5; g.stroke();
      g.font = `800 ${Math.round(r * .6)}px ${SERIF}`; g.fillStyle = '#B4231B'; g.fillText('!', x + r * .85, y - r * .78);
    }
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
    const work = painted ? districtArt(item.kind, color, R, squash, item.memory) : null;
    g.save();
    if (work) {
      if (item.progress !== undefined) g.globalAlpha = .6;
      art(work, p);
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
    const work = painted ? improvementArt(item.kind, item.index, R, squash, item.dim) : null;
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
    disc(g, p.x + radius * .42, p.y - radius * .46 * squash, r, darken(lensToneColor(lens, pin.tone), .1), pin.text, '#FFF8E6');
  }
  g.restore();
}
function drawBanners(d: Ctx) {
  for (const city of d.scene.cities) if (d.onscreen(d.centers[city.index])) cityBanner(d, city, d.centers[city.index]);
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
  const glow = new Path2D();
  for (const item of all) for (const tile of scene.tiles) {
    if (!tile.visible || !tile.biome) continue;
    const p = item.centers[tile.index];
    if (!item.onscreen(p)) continue;
    for (let direction = 0; direction < 6; direction++) {
      const other = neighbourIndexOf(scene, tile.index, direction);
      if (other < 0 || scene.tiles[other].visible) continue;
      const [a, b] = EDGE_CORNERS[direction], angle = DIRECTION_ANGLES[direction], inset = radius * .1;
      const pa = corner(p, radius, squash, a), pb = corner(p, radius, squash, b), nx = -Math.cos(angle) * inset, ny = -Math.sin(angle) * squash * inset;
      glow.moveTo(pa.x + nx, pa.y + ny); glow.lineTo(pb.x + nx, pb.y + ny);
    }
  }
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
    if (chart.length) fillChart(g, chart, radius, squash, copies[0][0]);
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

export function createPaintedRenderer(canvas: HTMLCanvasElement, options: RendererOptions = {}): PaintedBackend {
  // The authored map art (map-art.ts) loads in the background; the procedural props stand in until it is installed.
  void loadMapArt();
  const caching = options.cacheLayers ?? true, chunks = createChunkCache();
  let fog: LayerCache | null = null, generation = 0, lastView = '', zeros = new Float32Array(0);
  return {
    invalidate() { generation++; chunks.clear(); },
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
      const centers = scene.tiles.map(tile => toScreen(tile.world, camera));
      const onscreen = (p: Point) => p.x >= -radius * 1.5 && p.x <= width + radius * 1.5 && p.y >= -radius * 1.5 && p.y <= height + radius * 2;
      const span = scene.wrap ? mapSpan(scene) * camera.zoom : 0;
      const copies = copyShifts(scene, camera, width, radius * 4).map(shift => ({ shift, centers: shift === 0 ? centers : centers.map(p => ({ x: p.x + shift, y: p.y })) }));
      const budget = { particles: PARTICLE_CAP }, typeOf = typeReader(view);
      const all: Ctx[] = copies.map(copy => ({ context, width, height, radius, centers: copy.centers, onscreen, scene, shift: copy.shift, span, budget, squash, liftAt: () => 0, dpr, typeOf }));
      const indexOf = (hex: Hex) => hexToIndex(hex, scene);
      const viewKey = `${generation}|${mapArtKey()}|painted${squash}|${deviceWidth}x${deviceHeight}@${dpr}|${camera.x},${camera.y},${camera.zoom}`;
      const settled = viewKey === lastView;
      lastView = viewKey;
      const baseArgs = (target: CanvasRenderingContext2D) => ({ context: target, scene: baseScene, lifts: zeros, radius, zoom: camera.zoom, squash, copies: copies.map(copy => copy.centers), width, height, ownerColor });
      const terrainKey = `${scene.tiles.map(tile => tile.biome ?? '-').join(',')}|${scene.terrain ? `${scene.terrain.hills.length}.${scene.terrain.rivers.length}.${scene.terrain.landmarks.length}` : ''}|${scene.territoryEdges.map(edge => `${edge.index}.${edge.direction}.${edge.ownerId}`).join(',')}`;
      // Night (phase 6): once it has fully fallen (no fade playing), its out-of-sight shade on the blank paper and the sheet's margins
      // is baked into the terrain chunks — `night` on the base scene means "bake it" — so panning at night costs no more than by day.
      const bakedNight = scene.night && frame.night === undefined;
      const baseScene = bakedNight === scene.night ? scene : nightless(scene);
      let baseStat: LayerStat;
      if (caching) {
        baseStat = chunks.draw({ context, scene: baseScene, lifts: zeros, camera, squash, dpr, shifts: copies.map(copy => copy.shift), width, height, shakeX, shakeY,
          key: `${generation}|painted|${mapArtKey()}|${scene.seed}|n${bakedNight ? 1 : 0}|${terrainKey}`, settled, ownerColor, paint: drawBasePainted, fogReach: { rows: 3, cols: 2 } });
        if (baseStat === 'direct') drawBasePainted(baseArgs(context));
      } else { drawBasePainted(baseArgs(context)); baseStat = 'off'; }

      // The parchment chart sits right on the terrain: remembered towns, badges and districts read as notes drawn on it.
      let fogStat: RenderStats['fog'] = 'none';
      const nightNow = Math.round(nightLevel(scene, frame) * 100) / 100;
      if (scene.fog.length || (nightNow > 0 && !bakedNight)) {
        const night = nightNow;
        const paint = (target: CanvasRenderingContext2D) => {
          const args = { context: target, scene, radius, squash, copies: copies.map(copy => copy.centers), onscreen, ownerColor, night };
          drawFogPainted(args); drawNightShade(args, !bakedNight);
        };
        const key = `${viewKey}|${scene.fog.join(',')}|${terrainKey.length}|${night}|${bakedNight ? 1 : 0}`;
        if (!caching) { paint(context); fogStat = 'off'; }
        else if (fog?.key === key) { blit(context, fog.canvas, dpr, shakeX, shakeY); fogStat = 'hit'; }
        else if (!settled) { paint(context); fogStat = 'direct'; }
        else { fog = cachedLayer(fog, key, deviceWidth, deviceHeight, dpr, target => { target.imageSmoothingEnabled = true; paint(target); }).cache; blit(context, fog.canvas, dpr, shakeX, shakeY); fogStat = 'miss'; }
      }
      // Sight changes fade in: over tiles just explored the cloud, over tiles just come into sight the parchment, fading out.
      if (frame.reveal?.length) drawRevealFades(context, scene, frame.reveal, copies.map(copy => copy.centers), onscreen, radius, squash);
      // Reused pixel-icon layers keep their crisp (unsmoothed) scaling.
      context.imageSmoothingEnabled = true;
      for (const item of all) drawSoil(item);
      for (const item of all) drawRoads(item);
      context.imageSmoothingEnabled = false;
      const far = camera.zoom < FAR_ZOOM;
      if (!far) {
        // Improvements and districts get painted plates; resource badges, faith marks and construction signs are reused as they are.
        const rest = { ...scene, improvements: [], districts: [] };
        for (const item of all) drawFeatures({ ...item, scene: rest });
        context.imageSmoothingEnabled = true;
        for (const item of all) drawPlates(item);
      }
      context.imageSmoothingEnabled = true;
      if (scene.lens) drawLens(all, scene.lens);
      for (const item of all) drawTradeRoutes(item);
      for (const item of all) drawCities(item);
      for (const item of all) drawRememberedCities(item);
      // Another lens than 产出 is its own view of the map: the selection's yields wait until it is turned off.
      if (!far && (!scene.lens || scene.lens.id === 'yields')) for (const item of all) drawYields(item);
      for (const item of all) drawWeather(item, frame);
      for (const item of all) drawDisasters(item);
      const night = drawNight(all, frame);
      if (night > 0) for (const item of all) drawTownLights(item, night);
      for (const item of all) drawGhosts(item, camera.zoom);
      for (const item of all) drawUnits(item, frame, camera);
      for (const item of all) drawDisasterMarks(item);
      // City banners over the flags (city names stay readable); they sit low enough to cover only the rim of a flag above.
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
